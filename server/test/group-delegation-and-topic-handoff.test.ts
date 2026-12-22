import { describe, expect, it, vi } from "vitest";
import { buildSystemPrompt } from "../src/prompt.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { nowBlock } from "../src/now.ts";
import { todosBusy } from "../src/todos.ts";
import { itemsToExportMessages, formatConversationMarkdown } from "../../shared/export-markdown.ts";
import { call, makeHob, text, waitFor } from "./helpers.ts";

function setupTeam() {
  const hob = makeHob({}, { memory: "off" });
  const primary = hob.runtime.store.assistant("hob")!;
  const save = (id: string, name: string, duty: string, extra: Record<string, unknown> = {}) => {
    hob.runtime.store.saveAssistant({
      ...primary,
      id,
      name,
      duty,
      primary: false,
      pinned: false,
      ...extra,
    });
  };
  save("po", "产品负责人", "统筹产品方案");
  save("dev", "工程师", "开发与修复");
  save("legal", "法务", "合同与合规审查");
  save("finance", "财务", "预算与报销审批");
  save("planner", "行程规划", "安排行程", { topics: { enabledAt: new Date().toISOString() } });
  const group = hob.runtime.groups.create({
    name: "产品交付群",
    purpose: "负责产品迭代与发布",
    ownerId: "po",
    members: ["po", "dev"],
  });
  return { hob, group };
}

function findTool(hob: ReturnType<typeof makeHob>, assistantId: string, name: string, place?: { groupId?: string; topicId?: string }) {
  return buildRouterTools(hob.runtime, assistantId, place).find((tool) => tool.name === name);
}

describe("群/群话题向群外助手转交（message_assistant）", () => {
  it("权限与防错拦截：非群主无权、换群主后拦截、禁转群成员、禁转主助手、禁回转 handover.by", async () => {
    const { hob, group } = setupTeam();
    try {
      const topic = hob.runtime.groups.createTopic(group.id, "合同审阅", "po");

      // 普通成员会话不激活 message_assistant
      const memberSession = await hob.runtime.router.ensure("dev", { groupId: topic.id });
      expect(memberSession.session!.getActiveToolNames()).not.toContain("message_assistant");

      // 群主会话激活 message_assistant
      const ownerSession = await hob.runtime.router.ensure("po", { groupId: topic.id });
      expect(ownerSession.session!.getActiveToolNames()).toContain("message_assistant");

      const ownerTool = findTool(hob, "po", "message_assistant", { groupId: topic.id })!;

      // 禁转本群成员
      const toMember = await ownerTool.execute("c1", { assistantId: "dev", note: "改一下页面" }) as { isError?: boolean; content: { text: string }[] };
      expect(toMember.isError).toBe(true);
      expect(toMember.content[0]!.text).toContain("本群成员");

      // 禁转主助手
      const toPrimary = await ownerTool.execute("c2", { assistantId: "hob", note: "帮我处理一下" }) as { isError?: boolean; content: { text: string }[] };
      expect(toPrimary.isError).toBe(true);
      expect(toPrimary.content[0]!.text).toContain("主助手");

      // 禁回转给当前 handover 的发起助手（防 A -> 群 -> A 死循环）
      const handoverTopic = hob.runtime.groups.handOver(group.id, "合规评估", "legal", { text: "帮我评估一下风险", files: [] }).topic;
      const handoverTool = findTool(hob, "po", "message_assistant", { groupId: handoverTopic.id })!;
      const backToCaller = await handoverTool.execute("c3", { assistantId: "legal", note: "转回去" }) as { isError?: boolean; content: { text: string }[] };
      expect(backToCaller.isError).toBe(true);
      expect(backToCaller.content[0]!.text).toContain("report_back");

      // 换群主后，旧工具引用实时拦截
      hob.runtime.groups.update(group.id, { ownerId: "dev" });
      const afterDemote = await ownerTool.execute("c4", { assistantId: "finance", note: "查预算" }) as { isError?: boolean; content: { text: string }[] };
      expect(afterDemote.isError).toBe(true);
      expect(afterDemote.content[0]!.text).toContain("只有群主");
    } finally {
      hob.close();
    }
  });

  it("群话题转交群外助手全链路：落卡、忙闲/待办/nowBlock隔离、结果回流、已关话题自动重开、幂等与导出", async () => {
    const { hob, group } = setupTeam();
    try {
      const topic = hob.runtime.groups.createTopic(group.id, "供应商协议", "po");
      let legalReceived = "";
      let topicReceived = "";
      let topicCallCount = 0;
      hob.faux.setResponses([
        (ctx) => {
          legalReceived = JSON.stringify(ctx.messages.findLast((m) => m.role === "user")?.content ?? "");
          return text("协议审查无阻塞风险，可签署。");
        },
        (ctx) => {
          topicCallCount += 1;
          topicReceived = JSON.stringify(ctx.messages.findLast((m) => m.role === "user")?.content ?? "");
          return text("收到法务结论，已在话题内更新。");
        },
      ]);

      // 转交前在群话题内设待办，验证交接后清空
      const updateTodos = findTool(hob, "po", "update_todos", { groupId: topic.id })!;
      await updateTodos.execute("td", { items: [{ text: "确认违约金条款", status: "doing" }] });

      const tool = findTool(hob, "po", "message_assistant", { groupId: topic.id })!;
      const res = await tool.execute("c1", { assistantId: "legal", note: "请审查供应商协议第 5 条" }) as { terminate?: boolean };
      expect(res.terminate).toBe(true);

      const allDelegations = hob.runtime.store.delegations();
      expect(allDelegations).toHaveLength(1);
      const dg = allDelegations[0]!;
      expect(dg.from).toBe("po");
      expect(dg.to).toBe("legal");
      expect(dg.fromGroupId).toBe(topic.id);
      expect(dg.fromTopicId).toBeUndefined();

      // 群时间线落卡，group.items 返回 delegations，摘要包含交给法务
      const page = hob.runtime.groups.items(topic.id);
      expect(page.items.some((item) => item.kind === "delegation" && item.delegationId === dg.id)).toBe(true);
      expect(page.delegations).toEqual(expect.arrayContaining([expect.objectContaining({ id: dg.id, fromGroupId: topic.id })]));
      expect(hob.runtime.groups.summary(topic.id).last?.text).toContain("法务");

      // 群与单聊忙闲/待办/nowBlock 严格隔离
      expect(hob.runtime.groups.summary(topic.id).busy).toContain("po");
      expect(nowBlock(hob.runtime, "po", { groupId: topic.id })).toContain("转交中：法务");
      expect(nowBlock(hob.runtime, "po", { groupId: group.id })).toContain("话题动态");
      expect(nowBlock(hob.runtime, "po")).not.toContain("转交中");
      expect(todosBusy(hob.runtime, "po", { groupId: topic.id })).toBe(true);
      expect(todosBusy(hob.runtime, "po")).toBe(false);

      // 导出 Markdown 包含群转交卡片且不报错
      const md = formatConversationMarkdown({
        title: "供应商协议",
        exportedAt: "2026-12-22 10:00",
        messages: itemsToExportMessages(page.items, {
          defaultAssistantName: "Hob",
          assistantName: (id) => hob.runtime.store.assistant(id)?.name,
          formatTime: (iso) => iso,
          job: (id) => hob.runtime.store.job(id),
          approval: (id) => hob.runtime.store.approval(id),
          card: (id) => hob.runtime.store.card(id),
          delegation: (id) => hob.runtime.store.delegation(id),
          draft: (id) => hob.runtime.store.draft(id),
          topic: (id) => hob.runtime.store.group(id),
        }),
      });
      expect(md).toContain("转交给「法务」");
      expect(md).toContain("请审查供应商协议第 5 条");

      // 模拟群话题在法务处理期间被关闭，结果回来后应自动重开并落 info note
      hob.runtime.groups.closeByUser(topic.id, "暂缓");
      await waitFor(() => Boolean(hob.runtime.store.delegation(dg.id)?.reportedAt));
      // 等群主针对该转交结果的回复完全落入时间线后再测幂等，避免竞态
      await waitFor(() =>
        hob.runtime.groups.items(topic.id).items.some(
          (i) => i.kind === "assistant" && i.speaker === "po" && !i.streaming && i.text.includes("收到法务结论"),
        ),
      );

      expect(legalReceived).toContain("转自群「产品交付群」话题「供应商协议」的「产品负责人」");
      expect(legalReceived).toContain("确认违约金条款");
      expect(topicReceived).toContain("协议审查无阻塞风险");
      const reopened = hob.runtime.store.group(topic.id)!;
      expect(reopened.closedAt).toBeUndefined();
      expect(hob.runtime.groups.items(topic.id).items.some((i) => i.kind === "note" && i.text.includes("话题已重新打开"))).toBe(true);
      expect(hob.runtime.router.items("po").items).toHaveLength(0);

      // 幂等防重：再次触发 deliverEvent 使用相同 deliveryId 不会重复投递也不再唤醒模型
      const beforeCount = hob.runtime.groups.items(topic.id).items.length;
      const beforeCalls = topicCallCount;
      await hob.runtime.groups.deliverEvent(topic.id, "po", "重复的结果", "", {
        deliveryId: `delegation:${dg.id}`,
      });
      expect(hob.runtime.groups.items(topic.id).items.length).toBe(beforeCount);
      expect(topicCallCount).toBe(beforeCalls);
    } finally {
      hob.close();
    }
  });

  it("退回（hand_back）、中途 report_back 与用户接管（takeOver）都回到原群话题", async () => {
    const { hob, group } = setupTeam();
    try {
      const topic = hob.runtime.groups.createTopic(group.id, "差旅报销", "po");
      hob.faux.setResponses([
        call("hand_back", { text: "报销 500 元", reason: "超出法务范围" }),
        text("已收到退回"),
        text("补充报销凭证已核验"),
        text("已收到补充进展"),
        text("用户接手已记录"),
      ]);

      const dg = await hob.runtime.delegations.start("po", "legal", "核验报销单", [], undefined, undefined, { fromGroupId: topic.id });
      await waitFor(() => Boolean(hob.runtime.store.delegation(dg.id)?.reportedAt));
      expect(hob.runtime.store.delegation(dg.id)?.status).toBe("returned");
      expect(hob.runtime.router.items("po").items).toHaveLength(0);

      // 关掉话题后，群外助手在单聊里 report_back 应重开原话题并投回群话题
      hob.runtime.groups.closeByUser(topic.id, "暂时结束");
      const rbTool = findTool(hob, "legal", "report_back")!;
      const rbRes = await rbTool.execute("rb", { text: "补充发现一张发票缺少抬头" }) as { content: { text: string }[] };
      expect(rbRes.content[0]!.text).toContain("产品交付群");
      await waitFor(() => hob.runtime.groups.items(topic.id).items.some((item) => item.kind === "note" && item.text.includes("缺少抬头")));
      expect(hob.runtime.store.group(topic.id)?.closedAt).toBeUndefined();
      expect(hob.runtime.router.items("po").items).toHaveLength(0);

      // 用户接管 takeOver 回到原群话题
      hob.runtime.store.saveDelegation({
        id: "dg-takeover",
        from: "po",
        to: "finance",
        fromGroupId: topic.id,
        text: "审批差旅费",
        status: "running",
        createdAt: new Date().toISOString(),
        jobIds: [],
      });
      hob.runtime.delegations.takeOver("finance");
      await waitFor(() => Boolean(hob.runtime.store.delegation("dg-takeover")?.reportedAt));
      expect(hob.runtime.store.delegation("dg-takeover")?.status).toBe("takenOver");
      expect(hob.runtime.router.items("po").items).toHaveLength(0);
    } finally {
      hob.close();
    }
  });

  it("服务重启 recover()、retry() 与已归档群容错", async () => {
    const { hob, group } = setupTeam();
    try {
      const topic = hob.runtime.groups.createTopic(group.id, "上线审批", "po");
      hob.runtime.groups.closeByUser(topic.id, "先关");
      hob.runtime.store.saveDelegation({
        id: "dg-restart",
        from: "po",
        to: "legal",
        fromGroupId: topic.id,
        text: "审核上线公告",
        status: "running",
        createdAt: new Date().toISOString(),
        jobIds: [],
      });
      hob.faux.setResponses([text("已收到重启中断通知")]);
      hob.runtime.delegations.recover();
      await waitFor(() => hob.runtime.store.group(topic.id)?.closedAt === undefined);
      expect(hob.runtime.store.delegation("dg-restart")?.status).toBe("interrupted");
      expect(hob.runtime.router.items("po").items).toHaveLength(0);

      // retry 透传 fromGroupId
      hob.faux.setResponses([text("重转完成"), text("群收到重转结果")]);
      const retried = await hob.runtime.delegations.retry(hob.runtime.store.delegation("dg-restart")!);
      expect(retried.fromGroupId).toBe(topic.id);
      await waitFor(() => Boolean(hob.runtime.store.delegation(retried.id)?.reportedAt));

      // 已归档群容错：不卡死也不报错
      hob.runtime.store.saveDelegation({
        id: "dg-archived",
        from: "po",
        to: "legal",
        fromGroupId: "g-missing",
        text: "查归档",
        status: "done",
        createdAt: new Date().toISOString(),
        jobIds: [],
        pendingResult: "已完成",
      });
      hob.runtime.delegations.recover();
      expect(hob.runtime.store.delegation("dg-archived")?.reportedAt).toBeTruthy();
    } finally {
      hob.close();
    }
  });

  it("目标多话题助手将群/单聊转交搬入话题后，交接条目保留 from.delegationId 且结果照常回流", async () => {
    const { hob, group } = setupTeam();
    try {
      const groupTopic = hob.runtime.groups.createTopic(group.id, "差旅规划", "po");
      hob.faux.setResponses([
        call("open_topic", { title: "机票酒店核对", note: "需要按预算细化行程方案" }),
        text("行程话题内已完成预算核对。"),
        text("群话题已收到行程规划结论。"),
      ]);

      const dgGroup = await hob.runtime.delegations.start("po", "planner", "安排下周出差行程", [], undefined, undefined, {
        fromGroupId: groupTopic.id,
      });
      await waitFor(() => Boolean(hob.runtime.store.delegation(dgGroup.id)?.reportedAt));

      const updatedGroupDg = hob.runtime.store.delegation(dgGroup.id)!;
      expect(updatedGroupDg.toTopicId).toBeTruthy();
      expect(updatedGroupDg.fromGroupId).toBe(groupTopic.id);

      const groupTargetItems = hob.runtime.router.items("planner", {}, { topicId: updatedGroupDg.toTopicId }).items;
      const groupHandoffItem = groupTargetItems.find((item) => item.kind === "user" && item.forwardedFrom);
      expect(groupHandoffItem).toMatchObject({
        kind: "user",
        from: { assistantId: "po", name: "产品负责人", delegationId: dgGroup.id },
        forwardedFrom: { assistantId: "planner" },
      });

      await waitFor(() =>
        hob.runtime.groups.items(groupTopic.id).items.some(
          (i) => i.kind === "assistant" && i.speaker === "po" && !i.streaming && i.text.includes("群话题已收到行程规划结论"),
        ),
      );
      expect(hob.runtime.router.items("po").items).toHaveLength(0);

      // 单聊转交被目标多话题助手搬入话题同样保留 from.delegationId
      hob.faux.setResponses([
        call("open_topic", { title: "单聊行程跟进", note: "跟进改签与退费" }),
        text("改签方案已整理。"),
        text("单聊已收到改签方案。"),
      ]);
      const dgDirect = await hob.runtime.delegations.start("po", "planner", "处理改签事宜");
      await waitFor(() => Boolean(hob.runtime.store.delegation(dgDirect.id)?.reportedAt));

      const updatedDirectDg = hob.runtime.store.delegation(dgDirect.id)!;
      expect(updatedDirectDg.toTopicId).toBeTruthy();
      const directTargetItems = hob.runtime.router.items("planner", {}, { topicId: updatedDirectDg.toTopicId }).items;
      const directHandoffItem = directTargetItems.find((item) => item.kind === "user" && item.forwardedFrom);
      expect(directHandoffItem).toMatchObject({
        kind: "user",
        from: { assistantId: "po", name: "产品负责人", delegationId: dgDirect.id },
        forwardedFrom: { assistantId: "planner" },
      });
    } finally {
      hob.close();
    }
  });
});

describe("同群话题直接互转（open_topic）与防死循环", () => {
  it("同群话题互转与拆新话题：综合落只读 note 且不唤醒综合模型、禁转自己、目标重开、防死循环与用户重置", async () => {
    const { hob, group } = setupTeam();
    try {
      const topicA = hob.runtime.groups.createTopic(group.id, "需求梳理", "po");
      const topicB = hob.runtime.groups.createTopic(group.id, "接口联调", "po");
      const topicC = hob.runtime.groups.createTopic(group.id, "性能压测", "po");
      const topicD = hob.runtime.groups.createTopic(group.id, "灰度发布", "po");
      hob.runtime.groups.closeByUser(topicB.id, "已暂停");

      const deliverSpy = vi.spyOn(hob.runtime.groups, "deliverEvent");
      const toolA = findTool(hob, "po", "open_topic", { groupId: topicA.id })!;

      // 禁转自己
      const selfRes = await toolA.execute("s1", { topic: topicA.id, note: "转给自己" }) as { isError?: boolean };
      expect(selfRes.isError).toBe(true);

      // A -> B（已关闭自动重开），综合落只读 note 且不调用 deliverEvent(group.id, ...)
      hob.faux.setResponses([text("B 收到"), text("A 收到回传")]);
      const aToB = await toolA.execute("s2", { topic: topicB.id, note: "接口字段已定，请联调" }) as { terminate?: boolean };
      expect(aToB.terminate).toBe(true);
      expect(hob.runtime.store.group(topicB.id)?.closedAt).toBeUndefined();
      expect(deliverSpy.mock.calls.some(([gid]) => gid === group.id)).toBe(false);
      expect(hob.runtime.groups.items(group.id).items.some((item) => item.kind === "note" && item.text === "话题「需求梳理」转到了话题「接口联调」" && item.targetGroupId === topicB.id)).toBe(true);
      expect(hob.runtime.groups.items(topicA.id).items.some((item) => item.kind === "note" && item.text === "转到了话题「接口联调」" && item.targetGroupId === topicB.id)).toBe(true);

      // 模拟 B 在收到来自 A 的自动链路回合中：允许一次回传 B -> A
      vi.spyOn(hob.runtime.router, "turnOrigin").mockImplementation((_aid, place) => {
        if (place?.groupId === topicB.id) return { userInitiated: false, bypassBusy: false, externalDriven: false, topicHandoffChain: [topicA.id] };
        if (place?.groupId === topicA.id) return { userInitiated: false, bypassBusy: false, externalDriven: false, topicHandoffChain: [topicA.id, topicB.id] };
        if (place?.groupId === topicC.id) return { userInitiated: false, bypassBusy: false, externalDriven: false, topicHandoffChain: [topicA.id, topicB.id, topicC.id] };
        return { userInitiated: true, bypassBusy: true, externalDriven: false };
      });

      const toolB = findTool(hob, "po", "open_topic", { groupId: topicB.id })!;
      const bToA = await toolB.execute("s3", { topic: topicA.id, note: "联调已通过，回传给你" }) as { terminate?: boolean };
      expect(bToA.terminate).toBe(true);

      // 再次 A -> B（chain=[A,B]，目标 B 已出现且不是单次返回）应拦截
      const aToBAgain = await toolA.execute("s4", { topic: topicB.id, note: "再来一次" }) as { isError?: boolean; content: { text: string }[] };
      expect(aToBAgain.isError).toBe(true);
      expect(aToBAgain.content[0]!.text).toContain("死循环");

      // 达到 3 跳上限（chain=[A,B,C] -> D）应拦截
      const toolC = findTool(hob, "po", "open_topic", { groupId: topicC.id })!;
      const cToD = await toolC.execute("s5", { topic: topicD.id, note: "转去灰度" }) as { isError?: boolean; content: { text: string }[] };
      expect(cToD.isError).toBe(true);
      expect(cToD.content[0]!.text).toContain("上限");

      // 用户在 A 新发消息重置链路后，A 可以再次转出
      vi.mocked(hob.runtime.router.turnOrigin).mockReturnValue({ userInitiated: true, bypassBusy: true, externalDriven: false });
      const afterReset = await toolA.execute("s6", { title: "新拆话题", note: "把压测单独拆出去" }) as { terminate?: boolean };
      expect(afterReset.terminate).toBe(true);
      expect(deliverSpy.mock.calls.some(([gid]) => gid === group.id)).toBe(false);
    } finally {
      hob.close();
    }
  });
});

describe("同助手多话题互转（open_topic）与提示词", () => {
  it("多话题助手话题互转与拆新话题：主对话留只读 note 且不唤醒、禁转自己、防死循环", async () => {
    const { hob } = setupTeam();
    try {
      const a = (await hob.runtime.assistantTopics.create("planner", { title: "订机票" })).topic;
      const b = (await hob.runtime.assistantTopics.create("planner", { title: "订酒店" })).topic;
      const c = (await hob.runtime.assistantTopics.create("planner", { title: "租车" })).topic;

      const eventSpy = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
      const toolA = findTool(hob, "planner", "open_topic", { topicId: a.id })!;

      // 禁转自己
      const selfRes = await toolA.execute("m1", { topic: a.id, note: "转给自己" }) as { isError?: boolean };
      expect(selfRes.isError).toBe(true);

      // A -> B：主对话落只读 note 且不唤醒主对话
      const aToB = await toolA.execute("m2", { topic: b.id, note: "航班 10 点落地，请订附近酒店" }) as { terminate?: boolean };
      expect(aToB.terminate).toBe(true);
      expect(eventSpy.mock.calls.some(([, , , place]) => !place?.topicId)).toBe(false);
      expect(hob.runtime.router.items("planner").items.some((item) => item.kind === "note" && item.text === "话题「订机票」转到了话题「订酒店」" && item.targetTopicId === b.id)).toBe(true);
      expect(hob.runtime.router.items("planner", {}, { topicId: a.id }).items.some((item) => item.kind === "note" && item.text === "转到了话题「订酒店」" && item.targetTopicId === b.id)).toBe(true);

      // A -> B -> A 允许，A -> B -> A -> B 与 >= 3 跳拦截
      vi.spyOn(hob.runtime.router, "turnOrigin").mockImplementation((_aid, place) => {
        if (place?.topicId === b.id) return { userInitiated: false, bypassBusy: false, externalDriven: false, topicHandoffChain: [a.id] };
        if (place?.topicId === a.id) return { userInitiated: false, bypassBusy: false, externalDriven: false, topicHandoffChain: [a.id, b.id] };
        if (place?.topicId === c.id) return { userInitiated: false, bypassBusy: false, externalDriven: false, topicHandoffChain: [a.id, b.id, c.id] };
        return { userInitiated: true, bypassBusy: true, externalDriven: false };
      });
      const toolB = findTool(hob, "planner", "open_topic", { topicId: b.id })!;
      expect(((await toolB.execute("m3", { topic: a.id, note: "酒店已订好" })) as { terminate?: boolean }).terminate).toBe(true);
      expect(((await toolA.execute("m4", { topic: b.id, note: "再转回去" })) as { isError?: boolean }).isError).toBe(true);
      const toolC = findTool(hob, "planner", "open_topic", { topicId: c.id })!;
      expect(((await toolC.execute("m5", { title: "新话题", note: "超上限" })) as { isError?: boolean }).isError).toBe(true);
    } finally {
      hob.close();
    }
  });

  it("系统提示词正确列出群外助手与同群/同助手其他进行中话题", () => {
    const { hob, group } = setupTeam();
    try {
      const t1 = hob.runtime.groups.createTopic(group.id, "进行中甲", "po");
      const t2 = hob.runtime.groups.createTopic(group.id, "进行中乙", "po");
      const t3 = hob.runtime.groups.createTopic(group.id, "已关闭丙", "po");
      hob.runtime.groups.closeByUser(t3.id, "完了");

      const opts = { timezone: "Asia/Shanghai", aboutYou: { name: "", language: "", notes: "" }, memory: "off" as const };
      const ownerTopicPrompt = buildSystemPrompt(hob.runtime.store, "po", { ...opts, group: t1 });
      expect(ownerTopicPrompt).toContain("## 群外助手");
      expect(ownerTopicPrompt).toContain("法务（legal）");
      expect(ownerTopicPrompt).toContain("财务（finance）");
      expect(ownerTopicPrompt).not.toContain("Hob（hob）");
      expect(ownerTopicPrompt).not.toContain("工程师（dev）：");
      expect(ownerTopicPrompt).toContain("## 同群其他进行中话题");
      expect(ownerTopicPrompt).toContain(`「进行中乙」（${t2.id}）`);
      expect(ownerTopicPrompt).not.toContain(`「进行中甲」（${t1.id}）`);
      expect(ownerTopicPrompt).not.toContain(`「已关闭丙」（${t3.id}）`);

      // 普通成员不含群外助手与同群其他话题
      const memberTopicPrompt = buildSystemPrompt(hob.runtime.store, "dev", { ...opts, group: t1 });
      expect(memberTopicPrompt).not.toContain("## 群外助手");
      expect(memberTopicPrompt).not.toContain("## 同群其他进行中话题");
    } finally {
      hob.close();
    }
  });

  it("多话题助手话题提示词列出其他进行中话题（排除自己与已关闭）", async () => {
    const { hob } = setupTeam();
    try {
      const t1 = (await hob.runtime.assistantTopics.create("planner", { title: "订机票" })).topic;
      const t2 = (await hob.runtime.assistantTopics.create("planner", { title: "订酒店" })).topic;
      const t3 = (await hob.runtime.assistantTopics.create("planner", { title: "已取消" })).topic;
      await hob.runtime.assistantTopics.close("planner", t3.id, "取消了");
      const opts = { timezone: "Asia/Shanghai", aboutYou: { name: "", language: "", notes: "" }, memory: "off" as const };
      const p = buildSystemPrompt(hob.runtime.store, "planner", { ...opts, topicId: t1.id });
      expect(p).toContain("## 其他进行中话题");
      expect(p).toContain(`「订酒店」（${t2.id}）`);
      expect(p).not.toContain(`「订机票」（${t1.id}）`);
      expect(p).not.toContain(`「已取消」（${t3.id}）`);
    } finally {
      hob.close();
    }
  });
});
