import { describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { parseReply, classifyCard, cardHasActionButtons, cardIsInteractive, cardIsLive, cardIsQuickChoice, cardNeedsRecord } from "simple-intelligent-ui";
import { deriveItems } from "../src/router.ts";
import { makeHob, text, waitFor } from "./helpers.ts";
import { fileOf, readFileSync, writeFileSync } from "./stored-files.ts";

const HALF_FORM = '<card title="位置"><choice name="x" options="东|西"/><inp';

describe("426-1: 写到一半或损坏的交互卡不能变成可交的卡", () => {
  it("假模型输出写到一半的卡，分别以 length、aborted、error、正常结束落定，单聊都不建交互记录也不推等待操作通知", async () => {
    for (const stopReason of ["length", "aborted", "error", "stop"] as const) {
      const hob = makeHob({}, { memory: "off" });
      try {
        const push = vi.spyOn(hob.runtime.push, "send").mockResolvedValue({ sent: 1, removed: 0 });
        hob.faux.setResponses([fauxAssistantMessage(HALF_FORM, { stopReason, ...(stopReason === "error" ? { errorMessage: "upstream reset" } : {}) })]);
        await hob.runtime.router.send("hob", { text: "帮我安排一下" });
        await hob.runtime.router.waitIdle("hob");
        await waitFor(() => hob.runtime.router.items("hob").items.some((item) => item.kind === "assistant" && !item.streaming));

        const page = hob.runtime.router.items("hob");
        const reply = page.items.find((item) => item.kind === "assistant");
        if (!reply || reply.kind !== "assistant") throw new Error(`stopReason=${stopReason}: 没找到回复`);
        // 已经写出的展示/文字内容仍在回复里
        expect(reply.text, stopReason).toContain("位置");
        // 不建可交互的卡片记录
        expect(hob.runtime.store.cards(), stopReason).toEqual([]);
        expect(page.cards ?? [], stopReason).toEqual([]);
        expect((reply.cards ?? []).filter(Boolean), stopReason).toEqual([]);
        // 不推「等待你的操作」通知
        const cardPushes = push.mock.calls.filter((call) => String((call[0] as { body?: string }).body ?? "").includes("等待你的操作"));
        expect(cardPushes, stopReason).toEqual([]);

        // 原因记进下一轮的写法反馈
        await waitFor(() => {
          const lines = readFileSync(fileOf(hob.runtime.store.routerLog("hob")), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
          return lines.some((entry) => entry.type === "custom_message" && entry.customType === "hob.context");
        });
        const contexts = readFileSync(fileOf(hob.runtime.store.routerLog("hob")), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
          .filter((entry) => entry.type === "custom_message" && entry.customType === "hob.context");
        expect(contexts.at(-1)?.content, stopReason).toContain("只读");
      } finally {
        hob.close();
      }
    }
  });

  it("群聊里输出写到一半的卡（length / aborted / 正常未闭合），同样不建交互记录也不推等待操作通知", async () => {
    for (const stopReason of ["length", "aborted", "stop"] as const) {
      const hob = makeHob({}, { memory: "off" });
      try {
        const grp = hob.runtime.groups.create({ name: "调度群", purpose: "排班", ownerId: "hob", members: ["hob"] });
        const push = vi.spyOn(hob.runtime.push, "send").mockResolvedValue({ sent: 1, removed: 0 });
        hob.faux.setResponses([fauxAssistantMessage(HALF_FORM, { stopReason })]);
        await hob.runtime.groups.send(grp.id, { text: "定一下位置" });
        await waitFor(() => hob.runtime.groups.items(grp.id).items.some((item) => item.kind === "assistant" && !item.streaming));
        await waitFor(() => hob.runtime.groups.summary(grp.id).busy.length === 0);

        const page = hob.runtime.groups.items(grp.id);
        const reply = page.items.find((item) => item.kind === "assistant");
        if (!reply || reply.kind !== "assistant") throw new Error(`group stopReason=${stopReason}: 没找到回复`);
        expect(reply.text, stopReason).toContain("位置");
        expect(hob.runtime.store.cards(), stopReason).toEqual([]);
        expect(page.cards ?? [], stopReason).toEqual([]);
        expect((reply.cards ?? []).filter(Boolean), stopReason).toEqual([]);
        const cardPushes = push.mock.calls.filter((call) => String((call[0] as { body?: string }).body ?? "").includes("等待你的操作"));
        expect(cardPushes, stopReason).toEqual([]);
      } finally {
        hob.close();
      }
    }
  });

  it("单选后跟被解析错误丢弃的字段（如密码框或空 choice），不能降成可立即作答的快捷提问", async () => {
    const cases = [
      '<card title="环境"><choice name="env" options="测试|正式" /><input name="pwd" label="口令" type="password" /></card>',
      '<card title="环境"><choice name="env" options="测试|正式" /><choice name="region" label="机房" /></card>',
      '<card title="确认"><choice name="env" options="测试|正式" /><button></button></card>',
    ];
    for (const body of cases) {
      const hob = makeHob({}, { memory: "off" });
      try {
        const push = vi.spyOn(hob.runtime.push, "send").mockResolvedValue({ sent: 1, removed: 0 });
        hob.faux.setResponses([text(body)]);
        await hob.runtime.router.send("hob", { text: "帮我确认" });
        await hob.runtime.router.waitIdle("hob");
        await waitFor(() => hob.runtime.router.items("hob").items.some((item) => item.kind === "assistant" && !item.streaming));

        expect(hob.runtime.store.cards(), body).toEqual([]);
        const cardPushes = push.mock.calls.filter((call) => String((call[0] as { body?: string }).body ?? "").includes("等待你的操作"));
        expect(cardPushes, body).toEqual([]);
      } finally {
        hob.close();
      }
    }
  });

  it("对照：正常闭合快捷提问可点；只漏展示属性的卡照样可交互；两张卡里只有最后一张断了时第一张照常", async () => {
    // 1. 正常闭合的快捷提问
    {
      const hob = makeHob({}, { memory: "off" });
      try {
        hob.faux.setResponses([text('<card title="位置"><choice name="x" options="东|西" /></card>')]);
        await hob.runtime.router.send("hob", { text: "选方向" });
        await hob.runtime.router.waitIdle("hob");
        await waitFor(() => hob.runtime.router.items("hob").items.some((item) => item.kind === "assistant" && !item.streaming));
        const page = hob.runtime.router.items("hob");
        const reply = page.items.find((item) => item.kind === "assistant");
        if (!reply || reply.kind !== "assistant") throw new Error("没找到回复");
        expect(reply.cards).toHaveLength(1);
        expect(reply.cards![0]).toMatch(/^c-/);
        const record = hob.runtime.store.card(reply.cards![0]!)!;
        expect(cardIsQuickChoice(record.card)).toBe(true);
        expect(record.status).toBe("open");
      } finally {
        hob.close();
      }
    }

    // 2. 只漏展示属性（生造图标、不认识的属性、不认识的 tone）的卡照样可交互
    {
      const hob = makeHob({}, { memory: "off" });
      try {
        hob.faux.setResponses([text('<card title="选场地" theme="dark"><item icon="unicorn" title="礼堂" badge="推荐" tone="neon" /><choice name="venue" options="礼堂|展厅" /><button primary submit>定下来</button></card>')]);
        await hob.runtime.router.send("hob", { text: "选场地" });
        await hob.runtime.router.waitIdle("hob");
        await waitFor(() => hob.runtime.router.items("hob").items.some((item) => item.kind === "assistant" && !item.streaming));
        const page = hob.runtime.router.items("hob");
        const reply = page.items.find((item) => item.kind === "assistant");
        if (!reply || reply.kind !== "assistant") throw new Error("没找到回复");
        expect(reply.cards).toHaveLength(1);
        expect(reply.cards![0]).toMatch(/^c-/);
        expect(cardIsInteractive(hob.runtime.store.card(reply.cards![0]!)!.card)).toBe(true);
      } finally {
        hob.close();
      }
    }

    // 3. 一条回复里两张卡、只有最后一张断了：第一张照常建记录，第二张只读
    {
      const hob = makeHob({}, { memory: "off" });
      try {
        const twoCards = [
          '<card title="第一步"><choice name="step1" options="甲|乙" /></card>',
          "",
          '<card title="第二步"><choice name="step2" options="丙|丁" /><inp',
        ].join("\n");
        hob.faux.setResponses([text(twoCards)]);
        await hob.runtime.router.send("hob", { text: "分两步" });
        await hob.runtime.router.waitIdle("hob");
        await waitFor(() => hob.runtime.router.items("hob").items.some((item) => item.kind === "assistant" && !item.streaming));
        const page = hob.runtime.router.items("hob");
        const reply = page.items.find((item) => item.kind === "assistant");
        if (!reply || reply.kind !== "assistant") throw new Error("没找到回复");
        expect(reply.cards).toHaveLength(2);
        expect(reply.cards![0]).toMatch(/^c-/);
        expect(reply.cards![1]).toBeNull();
        expect(hob.runtime.store.cards()).toHaveLength(1);
        expect(hob.runtime.store.card(reply.cards![0]!)?.card.header?.title).toBe("第一步");
      } finally {
        hob.close();
      }
    }
  });

  it("同一回复逐字符截断，流式、写完（length/aborted/stop）、重载和群聊的段数与能否操作一致", async () => {
    const full = '先看下：\n\n<card title="选择"><choice name="dir" options="东|西" /><input name="note" label="备注" /><button primary submit>提交</button></card>';
    // 选取覆盖各阶段的关键截断点（卡片开头前、标题内、第一个字段后、半截标签、末尾缺闭合、完整闭合）
    const cutPoints = [
      full.indexOf("<card") + 2,
      full.indexOf("选择") + 1,
      full.indexOf("<input") + 4,
      full.indexOf("</card>"),
      full.length,
    ];
    for (const cut of cutPoints) {
      const sample = full.slice(0, cut);
      const streamed = parseReply(sample, { streaming: true });
      const settled = parseReply(sample, { streaming: false });
      const cardSegs = settled.segments.filter((s) => s.type === "card");
      const allComplete = cut === full.length;

      // 逐字符未闭合截断：流式阶段卡片是 streaming=true（前端只读）；落定时未闭合的也不该激活
      if (!allComplete) {
        for (const seg of streamed.segments) {
          if (seg.type === "card") expect(seg.streaming).toBe(true);
        }
        // 单聊与群聊以 length / aborted / stop 落定，未闭合截断均不可操作
        for (const stopReason of ["length", "aborted", "stop"] as const) {
          const hob = makeHob({}, { memory: "off" });
          try {
            const grp = hob.runtime.groups.create({ name: "对照群", purpose: "测截断", ownerId: "hob", members: ["hob"] });
            hob.faux.setResponses([fauxAssistantMessage(sample, { stopReason })]);
            await hob.runtime.router.send("hob", { text: "测试" });
            await hob.runtime.router.waitIdle("hob");
            const dmPage = hob.runtime.router.items("hob");
            const dmReply = dmPage.items.find((item) => item.kind === "assistant");
            const dmParsed = dmReply && dmReply.kind === "assistant" ? parseReply(dmReply.text) : { segments: [] };
            expect(dmParsed.segments.length, `cut=${cut} stop=${stopReason}`).toBe(settled.segments.length);
            expect((dmReply?.kind === "assistant" ? dmReply.cards ?? [] : []).filter(Boolean), `dm cut=${cut} stop=${stopReason}`).toEqual([]);
            const rawEntries = readFileSync(fileOf(hob.runtime.store.routerLog("hob")), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
            const reloaded = deriveItems(rawEntries.filter((entry) => entry.type !== "session")).find((item) => item.kind === "assistant");
            expect(reloaded?.kind === "assistant" ? parseReply(reloaded.text).segments.length : 0, `reload cut=${cut} stop=${stopReason}`).toBe(settled.segments.length);
            expect((reloaded?.kind === "assistant" ? reloaded.cards ?? [] : []).filter(Boolean), `reload cards cut=${cut} stop=${stopReason}`).toEqual([]);

            hob.faux.setResponses([fauxAssistantMessage(sample, { stopReason })]);
            await hob.runtime.groups.send(grp.id, { text: "测试" });
            await waitFor(() => hob.runtime.groups.items(grp.id).items.some((item) => item.kind === "assistant" && !item.streaming));
            await waitFor(() => hob.runtime.groups.summary(grp.id).busy.length === 0);
            const grpPage = hob.runtime.groups.items(grp.id);
            const grpReply = grpPage.items.find((item) => item.kind === "assistant");
            const grpParsed = grpReply && grpReply.kind === "assistant" ? parseReply(grpReply.text) : { segments: [] };
            expect(grpParsed.segments.length, `grp cut=${cut} stop=${stopReason}`).toBe(settled.segments.length);
            expect((grpReply?.kind === "assistant" ? grpReply.cards ?? [] : []).filter(Boolean), `grp cut=${cut} stop=${stopReason}`).toEqual([]);
          } finally {
            hob.close();
          }
        }
      } else {
        expect(cardSegs).toHaveLength(1);
        expect(cardNeedsRecord(cardSegs[0]!.card)).toBe(true);
      }
    }
  });
});

describe("426-2: 链接按钮和回话按钮分开", () => {
  it("覆盖四种组合：纯链接、带字段、地址缺协议、url 与 submit 冲突", async () => {
    // 1. 纯合法链接：不建记录、不算交互、无 issue
    const pureLink = parseReply('<card title="文档"><button url="https://example.org/">阅读</button></card>');
    expect(pureLink.issues).toEqual([]);
    const pureSeg = pureLink.segments[0]!;
    if (pureSeg.type !== "card") throw new Error("expected card");
    expect(cardNeedsRecord(pureSeg.card)).toBe(false);
    expect(cardIsInteractive(pureSeg.card)).toBe(false);

    // 2. 合法链接 + 字段：字段按活卡片处理，链接不当作提交/动作按钮
    const linkWithField = parseReply('<card title="反馈"><input name="note" label="备注" /><button url="https://example.org/">查看说明</button></card>');
    expect(linkWithField.issues).toEqual([]);
    const fieldSeg = linkWithField.segments[0]!;
    if (fieldSeg.type !== "card") throw new Error("expected card");
    expect(cardIsLive(fieldSeg.card)).toBe(true);
    expect(cardIsInteractive(fieldSeg.card)).toBe(false);
    expect(cardNeedsRecord(fieldSeg.card)).toBe(true);

    // 3. 地址缺协议（无效地址）：保留链接意图，记 invalid_url，绝不降成普通动作按钮
    const badPure = parseReply('<card title="文档"><button url="example.org">阅读</button></card>');
    expect(badPure.issues.some((i) => i.code === "invalid_url")).toBe(true);
    const badPureSeg = badPure.segments[0]!;
    if (badPureSeg.type !== "card") throw new Error("expected card");
    expect(cardNeedsRecord(badPureSeg.card)).toBe(false);
    expect(cardIsInteractive(badPureSeg.card)).toBe(false);
    expect(badPureSeg.card.body.elements[0]).toMatchObject({ tag: "button", text: "阅读", invalid_url: "example.org" });

    // 地址缺协议 + 字段：链接不变成提交按钮
    const badWithField = parseReply('<card title="反馈"><input name="note" label="备注" /><button url="example.org">阅读</button></card>');
    expect(badWithField.issues.some((i) => i.code === "invalid_url")).toBe(true);
    const badFieldSeg = badWithField.segments[0]!;
    if (badFieldSeg.type !== "card") throw new Error("expected card");
    expect(cardIsLive(badFieldSeg.card)).toBe(true);
    expect(cardIsInteractive(badFieldSeg.card)).toBe(false);

    // 4. url 和 submit 冲突：记 issue，按链接处理（不带 form_action_type），和渲染一致
    const conflictPure = parseReply('<card title="文档"><button url="https://example.org/" submit>阅读</button></card>');
    expect(conflictPure.issues.some((i) => i.code === "button_url_submit_conflict")).toBe(true);
    const conflictPureSeg = conflictPure.segments[0]!;
    if (conflictPureSeg.type !== "card") throw new Error("expected card");
    expect(cardNeedsRecord(conflictPureSeg.card)).toBe(false);
    expect(cardIsInteractive(conflictPureSeg.card)).toBe(false);
    expect(conflictPureSeg.card.body.elements[0]).toEqual({
      tag: "button",
      text: "阅读",
      behaviors: [{ type: "open_url", default_url: "https://example.org/" }],
    });

    // url + submit 冲突同时带字段：因为按钮类型冲突被改，交互部分只读不建记录
    const hob = makeHob({}, { memory: "off" });
    try {
      hob.faux.setResponses([text('<card title="确认"><choice name="x" options="甲|乙" /><button url="https://example.org/" submit>确认</button></card>')]);
      await hob.runtime.router.send("hob", { text: "请确认" });
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => hob.runtime.router.items("hob").items.some((item) => item.kind === "assistant" && !item.streaming));
      expect(hob.runtime.store.cards()).toEqual([]);
    } finally {
      hob.close();
    }
  });
});

describe("426-3: 大小写统一入口与记录来源核对", () => {
  it("大写 <CARD> 和代码块里的大写 <CARD> 流式与写完都能识别，单聊和群聊都存 source（itemId、cardIndex、digest）", async () => {
    const upper = '<CARD title="大标签"><button primary>选择</button></CARD>';
    const fencedUpper = ["```xml", '<CARD title="围栏大标签"><button primary>确认</button></CARD>', "```"].join("\n");

    const parsedFenced = parseReply(fencedUpper);
    expect(parsedFenced.segments).toHaveLength(1);
    expect(parsedFenced.segments[0]?.type).toBe("card");

    const hob = makeHob({}, { memory: "off" });
    try {
      hob.faux.setResponses([text(upper)]);
      await hob.runtime.router.send("hob", { text: "给张卡" });
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => hob.runtime.router.items("hob").items.some((item) => item.kind === "assistant" && item.cards?.length));
      const dmReply = hob.runtime.router.items("hob").items.find((item) => item.kind === "assistant");
      if (!dmReply || dmReply.kind !== "assistant") throw new Error("没找到单聊回复");
      const dmCardId = dmReply.cards?.[0];
      expect(dmCardId).toMatch(/^c-/);
      const dmRecord = hob.runtime.store.card(dmCardId!)!;
      expect(dmRecord.source).toEqual({
        itemId: dmReply.id,
        cardIndex: 0,
        digest: expect.any(String),
      });
      expect(dmRecord.source!.digest.length).toBeGreaterThanOrEqual(8);

      // 群聊同样存 source（itemId 为群条目 g-N）
      const grp = hob.runtime.groups.create({ name: "大写群", purpose: "测试", ownerId: "hob", members: ["hob"] });
      hob.faux.setResponses([text(`前面一句。\n\n<card title="展示"><stat label="A" value="1" /></card>\n\n${upper}`)]);
      await hob.runtime.groups.send(grp.id, { text: "来两张卡" });
      await waitFor(() => hob.runtime.groups.items(grp.id).items.some((item) => item.kind === "assistant" && !item.streaming));
      await waitFor(() => hob.runtime.groups.summary(grp.id).busy.length === 0);
      const grpReply = hob.runtime.groups.items(grp.id).items.find((item) => item.kind === "assistant");
      if (!grpReply || grpReply.kind !== "assistant") throw new Error("没找到群回复");
      expect(grpReply.cards).toHaveLength(2);
      expect(grpReply.cards![0]).toBeNull();
      const grpRecord = hob.runtime.store.card(grpReply.cards![1]!)!;
      expect(grpRecord.source).toEqual({
        itemId: grpReply.id,
        cardIndex: 1,
        digest: expect.any(String),
      });
    } finally {
      hob.close();
    }
  });

  it("写 hob.item.update 前中断后重载：只有来源消息 id、位置和原文摘要全对上才补关联，对不上不猜", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const cardText = '<card title="恢复卡"><button primary>继续</button></card>';
      hob.faux.setResponses([text(cardText)]);
      await hob.runtime.router.send("hob", { text: "测试恢复" });
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => hob.runtime.router.items("hob").items.some((item) => item.kind === "assistant" && item.cards?.length));

      const beforeReply = hob.runtime.router.items("hob").items.find((item) => item.kind === "assistant");
      if (!beforeReply || beforeReply.kind !== "assistant") throw new Error("没找到回复");
      const recordId = beforeReply.cards![0]!;
      const saved = hob.runtime.store.card(recordId)!;
      expect(saved.source?.itemId).toBe(beforeReply.id);

      // 模拟写 hob.item.update 前进程退出：删掉会话文件里的 hob.item.update，重新读页面
      const file = fileOf(hob.runtime.store.routerLog("hob"));
      const stripped = readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line && !line.includes("hob.item.update"))
        .join("\n") + "\n";
      writeFileSync(file, stripped);
      hob.runtime.router.disposeAll();

      const recoveredPage = hob.runtime.router.items("hob");
      const recoveredReply = recoveredPage.items.find((item) => item.kind === "assistant");
      if (!recoveredReply || recoveredReply.kind !== "assistant") throw new Error("重载后没找到回复");
      expect(recoveredReply.cards).toEqual([recordId]);
      expect(recoveredPage.cards?.map((c) => c.id)).toContain(recordId);

      // 篡改记录里的 digest：对不上就不再补关联
      hob.runtime.store.saveCard({ ...saved, source: { ...saved.source!, digest: "mismatch-digest" } });
      hob.runtime.router.disposeAll();
      const mismatchedPage = hob.runtime.router.items("hob");
      const mismatchedReply = mismatchedPage.items.find((item) => item.kind === "assistant");
      if (!mismatchedReply || mismatchedReply.kind !== "assistant") throw new Error("没找到回复");
      expect((mismatchedReply.cards ?? []).filter(Boolean)).toEqual([]);
    } finally {
      hob.close();
    }
  });
});

describe("426-4: 写完等用户的卡，这一轮就停", () => {
  it("单聊里同一条消息写了按钮卡又调多个工具：工具不执行、每个调用都给工具结果说明原因、这一轮结束", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const cardReply = '<card title="确认发布"><button primary>发布</button><button>取消</button></card>';
      hob.faux.setResponses([
        fauxAssistantMessage(
          [
            { type: "text", text: cardReply },
            fauxToolCall("set_rule", { text: "不应写入的规则" }),
            fauxToolCall("update_todos", { items: [{ text: "不应写入的待办", status: "todo" }] }),
          ],
          { stopReason: "toolUse" },
        ),
        text("如果第二轮跑了，这句话就会出现"),
      ]);
      await hob.runtime.router.send("hob", { text: "准备发布" });
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => hob.runtime.router.items("hob").items.some((item) => item.kind === "assistant" && item.cards?.length));

      // 第二轮没有开始
      expect(hob.faux.state.callCount).toBe(1);
      // 工具都没有执行
      expect(hob.runtime.store.rules("hob")).toEqual([]);
      expect(hob.runtime.store.state("hob").todos ?? []).toEqual([]);
      // 卡片照常建好且可操作
      const page = hob.runtime.router.items("hob");
      expect(page.cards).toHaveLength(1);
      expect(page.cards![0]?.status).toBe("open");
      // 时间线上没有误报工具执行失败
      expect(page.items.some((item) => item.kind === "note" && item.text.includes("执行失败"))).toBe(false);
      // 会话文件里每个 toolCall 都有对应的 toolResult，写明正在等用户回应卡片、未执行
      const entries = readFileSync(fileOf(hob.runtime.store.routerLog("hob")), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
      const toolResults = entries.filter((entry) => entry.type === "message" && entry.message?.role === "toolResult");
      expect(toolResults).toHaveLength(2);
      for (const tr of toolResults) {
        const resultText = tr.message.content.map((p: { text?: string }) => p.text ?? "").join("");
        expect(resultText).toContain("等");
        expect(resultText).toContain("没有执行");
      }
    } finally {
      hob.close();
    }
  });

  it("快捷提问卡同一条消息里调工具也会被挡住并停轮", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      hob.faux.setResponses([
        fauxAssistantMessage(
          [
            { type: "text", text: '<card title="选环境"><choice name="env" options="测试|正式" /></card>' },
            fauxToolCall("set_rule", { text: "不应写入" }),
          ],
          { stopReason: "toolUse" },
        ),
        text("不应进入第二轮"),
      ]);
      await hob.runtime.router.send("hob", { text: "选一下环境" });
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => hob.runtime.router.items("hob").items.some((item) => item.kind === "assistant" && item.cards?.length));

      expect(hob.faux.state.callCount).toBe(1);
      expect(hob.runtime.store.rules("hob")).toEqual([]);
    } finally {
      hob.close();
    }
  });

  it("群聊里成员同一条消息写了按钮卡又调工具：工具不执行、这一轮结束", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const grp = hob.runtime.groups.create({ name: "发布群", purpose: "发布确认", ownerId: "hob", members: ["hob"] });
      hob.faux.setResponses([
        fauxAssistantMessage(
          [
            { type: "text", text: '<card title="群里确认"><button primary>同意</button></card>' },
            fauxToolCall("set_rule", { text: "群里不应执行的规则" }),
          ],
          { stopReason: "toolUse" },
        ),
        text("群里不应进入第二轮"),
      ]);
      await hob.runtime.groups.send(grp.id, { text: "帮我确认下" });
      await waitFor(() => hob.runtime.groups.items(grp.id).items.some((item) => item.kind === "assistant" && !item.streaming));
      await waitFor(() => hob.runtime.groups.summary(grp.id).busy.length === 0);

      expect(hob.faux.state.callCount).toBe(1);
      expect(hob.runtime.store.group(grp.id)?.rules ?? []).toEqual([]);
      const grpPage = hob.runtime.groups.items(grp.id);
      expect(grpPage.cards).toHaveLength(1);
      expect(grpPage.cards![0]?.groupId).toBe(grp.id);
    } finally {
      hob.close();
    }
  });

  it("对照：纯展示卡和活卡片同一条消息里调工具不受影响，工具照常执行并继续下一轮", async () => {
    // 1. 纯展示卡 + 工具调用
    {
      const hob = makeHob({}, { memory: "off" });
      try {
        hob.faux.setResponses([
          fauxAssistantMessage(
            [
              { type: "text", text: '<card title="概览"><stat label="在线" value="12" /></card>' },
              fauxToolCall("set_rule", { text: "展示卡后的规则照常写入" }),
            ],
            { stopReason: "toolUse" },
          ),
          text("已把规则记下。"),
        ]);
        await hob.runtime.router.send("hob", { text: "看下概览" });
        await hob.runtime.router.waitIdle("hob");
        expect(hob.faux.state.callCount).toBe(2);
        expect(hob.runtime.store.rules("hob").map((r) => r.text)).toEqual(["展示卡后的规则照常写入"]);
      } finally {
        hob.close();
      }
    }

    // 2. 活卡片 + 工具调用
    {
      const hob = makeHob({}, { memory: "off" });
      try {
        hob.faux.setResponses([
          fauxAssistantMessage(
            [
              { type: "text", text: '<card title="检查清单"><toggle name="a" label="配置" /><toggle name="b" label="备份" /></card>' },
              fauxToolCall("set_rule", { text: "活卡片后的规则照常写入" }),
            ],
            { stopReason: "toolUse" },
          ),
          text("清单已备好。"),
        ]);
        await hob.runtime.router.send("hob", { text: "列个清单" });
        await hob.runtime.router.waitIdle("hob");
        expect(hob.faux.state.callCount).toBe(2);
        expect(hob.runtime.store.rules("hob").map((r) => r.text)).toEqual(["活卡片后的规则照常写入"]);
        expect(hob.runtime.store.cards()).toHaveLength(1);
      } finally {
        hob.close();
      }
    }
  });
});

describe("426-5: 自动修复不能改变交互", () => {
  it("展示类宽容修复（# 标题、生造图标、漏写展示闭合标签、单卡代码围栏）不破坏交互", async () => {
    const fencedDisplayRepair = [
      "```xml",
      "<card>",
      "# 巡检确认",
      '<item icon="nonexistent" title="节点 A" value="正常" />',
      '<callout tone="warning">注意磁盘水位',
      '<choice name="act" options="扩容|观察" />',
      "<button primary submit>确定</button>",
      "</card>",
      "```",
    ].join("\n");
    const parsed = parseReply(fencedDisplayRepair);
    const seg = parsed.segments[0]!;
    if (seg.type !== "card") throw new Error("expected card");
    expect(seg.closed).toBe(true);
    expect(seg.interactionBroken).toBe(false);

    const hob = makeHob({}, { memory: "off" });
    try {
      hob.faux.setResponses([text(fencedDisplayRepair)]);
      await hob.runtime.router.send("hob", { text: "帮我确认" });
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => hob.runtime.router.items("hob").items.some((item) => item.kind === "assistant" && item.cards?.length));
      expect(hob.runtime.store.cards()).toHaveLength(1);
      expect(hob.runtime.store.cards()[0]?.card.header?.title).toBe("巡检确认");
    } finally {
      hob.close();
    }
  });

  it("自动修复改变了按钮类型、字段集合或数值对应位置时，交互部分只读并记 issue", async () => {
    const brokenCases: Array<{ name: string; markup: string; expectedIssue: string }> = [
      {
        name: "按钮同时写 url 和 action",
        markup: '<card title="审批"><input name="note" /><button url="https://example.org/" action="approve">通过</button></card>',
        expectedIssue: "button_url_submit_conflict",
      },
      {
        name: "未知容器吞掉内部字段",
        markup: '<card title="审批"><fieldset><input name="extra" label="补充" /></fieldset><choice name="ok" options="同意|拒绝" /></card>',
        expectedIssue: "unknown_tag",
      },
      {
        name: "趋势图 labels 与 values 数量对不上",
        markup: '<card title="预算审批"><trend labels="一月|二月|三月|四月" values="10|20|30" /><button primary>批准</button></card>',
        expectedIssue: "trend_labels_mismatch",
      },
      {
        name: "stat trend 有空位导致走势错位",
        markup: '<card title="指标确认"><stat label="日活" value="120" trend="100,,110,120" /><button primary>确认</button></card>',
        expectedIssue: "stat_trend_empty_slot",
      },
    ];

    // 票 427 以后趋势的空位原样保留成缺测（不再折叠），数值不会错位，交互照常
    const gap = parseReply('<card title="预算审批"><trend labels="一月|二月|三月|四月" values="10||20|30" /><button primary>批准</button></card>');
    const gapSeg = gap.segments[0]!;
    if (gapSeg.type !== "card") throw new Error("expected card");
    expect(gapSeg.interactionBroken).toBeFalsy();

    for (const tc of brokenCases) {
      const parsed = parseReply(tc.markup);
      const seg = parsed.segments[0]!;
      if (seg.type !== "card") throw new Error(`${tc.name}: expected card`);
      expect(seg.interactionBroken, tc.name).toBe(true);
      expect(parsed.issues.some((i) => i.code === tc.expectedIssue), tc.name).toBe(true);
      expect(parsed.issues.some((i) => i.code === "interaction_readonly"), tc.name).toBe(true);

      const hob = makeHob({}, { memory: "off" });
      try {
        hob.faux.setResponses([text(tc.markup)]);
        await hob.runtime.router.send("hob", { text: "请看" });
        await hob.runtime.router.waitIdle("hob");
        await waitFor(() => hob.runtime.router.items("hob").items.some((item) => item.kind === "assistant" && !item.streaming));
        expect(hob.runtime.store.cards(), tc.name).toEqual([]);
      } finally {
        hob.close();
      }
    }
  });
});

describe("426-6: 卡片分类统一入口 classifyCard", () => {
  it("一次遍历返回 display / live / quick_choice / question 四种分类，并和派生判断一致", () => {
    const cases: Array<{ markup: string; expected: ReturnType<typeof classifyCard> }> = [
      { markup: '<card title="展示"><stat label="A" value="1" /><button url="https://example.org/">看原文</button></card>', expected: "display" },
      { markup: '<card title="活卡"><toggle name="a" label="甲" /><toggle name="b" label="乙" /></card>', expected: "live" },
      { markup: '<card title="快捷"><choice name="x" options="东|西" /></card>', expected: "quick_choice" },
      { markup: '<card title="问题"><choice name="x" options="东|西" /><button primary submit>确认</button></card>', expected: "question" },
    ];
    for (const tc of cases) {
      const seg = parseReply(tc.markup).segments[0]!;
      if (seg.type !== "card") throw new Error("expected card");
      expect(classifyCard(seg.card)).toBe(tc.expected);
      expect(cardIsQuickChoice(seg.card)).toBe(tc.expected === "quick_choice");
      expect(cardIsLive(seg.card)).toBe(tc.expected === "live");
      expect(cardHasActionButtons(seg.card)).toBe(tc.expected === "question");
      expect(cardIsInteractive(seg.card)).toBe(tc.expected === "question" || tc.expected === "quick_choice");
      expect(cardNeedsRecord(seg.card)).toBe(tc.expected !== "display");
    }
  });
});
