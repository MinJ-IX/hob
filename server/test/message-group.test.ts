import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Assistant, Group, GroupItem } from "../../shared/types.ts";
import { answerApproval } from "../src/actions.ts";
import { buildSystemPrompt } from "../src/prompt.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { createRuntime, type HobRuntime } from "../src/runtime.ts";
import { call, makeHob, text, waitFor, type TestHob } from "./helpers.ts";
import { existsSync, fileOf, readFileSync, writeFileSync } from "./stored-files.ts";

const ISO = "2026-11-08T02:00:00.000Z";

function addAssistant(hob: TestHob, id: string, name: string, duty: string): Assistant {
  const base = hob.runtime.store.assistant("hob")!;
  const assistant: Assistant = { ...base, id, name, duty, primary: false, pinned: false, sprite: "page" };
  hob.runtime.store.saveAssistant(assistant);
  return assistant;
}

/** 三人群：Hob、服务器、写作；群主默认是「服务器」，测主助手当群主的另建。 */
function setup(ownerId = "ops"): { hob: TestHob; group: Group } {
  const hob = makeHob({}, { memory: "off" });
  addAssistant(hob, "ops", "服务器", "机器");
  addAssistant(hob, "write", "写作", "周报");
  const group = hob.runtime.groups.create({
    name: "运维",
    purpose: "机器上的事",
    ownerId,
    members: ["hob", "ops", "write"],
  });
  return { hob, group };
}

/** 综合里的一条用户消息：不经过模型，直接写进时间线。 */
function appendUser(hob: TestHob, gid: string, text: string, id: string): GroupItem {
  const item: GroupItem = { kind: "user", speaker: "user", id, at: ISO, text };
  hob.runtime.store.appendGroupItem(gid, item);
  return item;
}

function toolOf(hob: TestHob, name: string, gid?: string) {
  const tool = buildRouterTools(hob.runtime, "hob", gid ? { groupId: gid } : undefined).find((item) => item.name === name);
  if (!tool) throw new Error(`没有这个工具：${name}`);
  return tool;
}

const textOf = (result: Awaited<ReturnType<ReturnType<typeof toolOf>["execute"]>>) => (result.content[0] as { text: string }).text;
const isError = (result: { isError?: boolean }) => Boolean(result.isError);

/** 主助手单聊里收到的事件（系统消息）。 */
async function events(hob: TestHob, assistantId = "hob"): Promise<string[]> {
  const state = await hob.runtime.router.ensure(assistantId);
  return state.manager!.getEntries()
    .filter((entry) => entry.type === "custom_message" && entry.customType === "hob.event")
    .map((entry) => {
      const content = (entry as { content?: string | { type: string; text?: string }[] }).content;
      if (typeof content === "string") return content;
      return (content ?? []).map((block) => block.text ?? "").join("");
    });
}

/** 群会话文件的最后一条用户输入（去掉「现在时间」那段）。 */
function inputBody(hob: TestHob, gid: string, assistantId: string): string {
  const file = fileOf(hob.runtime.store.groupMemberLog(gid, assistantId));
  if (!existsSync(file)) return "";
  const texts = readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        const entry = JSON.parse(line) as { type?: string; message?: { role?: string; content?: unknown } };
        if (entry.type !== "message" || entry.message?.role !== "user") return [];
        const content = entry.message.content;
        if (typeof content === "string") return [content];
        if (!Array.isArray(content)) return [];
        return [content.filter((block) => block?.type === "text").map((block) => block.text).join("")];
      } catch {
        return [];
      }
    });
  const last = texts.at(-1) ?? "";
  return last.slice(last.indexOf("\n\n") + 2);
}

/** 等主助手单聊里出现符合条件的事件。 */
async function waitEvents(hob: TestHob, predicate: (lines: string[]) => boolean): Promise<string[]> {
  const started = Date.now();
  while (Date.now() - started < 10_000) {
    const lines = await events(hob);
    if (predicate(lines)) return lines;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("等到超时");
}

/** 主助手单聊里先说几句，给「最近的对话」用。 */
async function seedChat(hob: TestHob, lines: string[]): Promise<void> {
  hob.faux.setResponses(lines.map((line) => text(line)));
  for (const line of lines) {
    await hob.runtime.router.send("hob", { text: line });
    await hob.runtime.router.waitIdle("hob");
  }
}

describe("message_group", () => {
  it("非主助手交给群，群主看到实际交接人，结论回到该助手", async () => {
    const { hob, group } = setup();
    try {
      hob.faux.setResponses([text("我来核账"), text("收到结论")]);
      const handoff = buildRouterTools(hob.runtime, "write").find((tool) => tool.name === "message_group")!;
      await handoff.execute("handoff", { groupId: group.id, title: "核账", note: "核对两张票据" });
      const [topic] = hob.runtime.groups.topicsOf(group.id);
      await waitFor(() => inputBody(hob, topic.id, "ops").includes("[hob-event]"));
      const instructions = inputBody(hob, topic.id, "ops").split("[hob-event]")[1];
      expect(instructions).toContain("写作");
      expect(instructions).not.toContain("Hob");
      expect(() => hob.runtime.groups.closeByOwner(topic.id, "")).toThrow(/写作/);
      hob.runtime.groups.closeByOwner(topic.id, "合计 128 元");
      await waitFor(() => Boolean(hob.runtime.store.group(topic.id)?.handover?.deliveredAt));
      expect(await events(hob, "write")).toEqual([expect.stringContaining("合计 128 元")]);
      expect(await events(hob, "hob")).toEqual([]);
    } finally { hob.close(); }
  });

  it("助手接到委派再交给群，等群给出结论后才向最初的发起者汇报一次", async () => {
    const { hob, group } = setup();
    let restarted: HobRuntime | undefined;
    try {
      hob.faux.setResponses([
        call("message_group", { groupId: group.id, title: "核账", note: "请核对两张票据" }),
        text("已开始核账"),
        text("核对完成，合计 128 元"),
        text("收到，合计 128 元"),
      ]);
      const delegation = await hob.runtime.delegations.start("hob", "write", "请协调小组核对票据");
      await waitFor(() => hob.runtime.groups.topicsOf(group.id).length === 1);
      const [topic] = hob.runtime.groups.topicsOf(group.id);
      await waitFor(() => hob.runtime.groups.timeline(topic.id).some((item) => item.kind === "assistant" && item.text === "已开始核账"));
      await hob.runtime.router.waitIdle("write");
      expect(hob.runtime.store.delegation(delegation.id)?.status).toBe("running");
      expect(await events(hob, "hob")).toEqual([]);
      hob.runtime.router.disposeAll();
      restarted = createRuntime({ home: hob.home, config: hob.runtime.config, pi: hob.runtime.pi });
      const after = { ...hob, runtime: restarted };
      after.runtime.delegations.recover();
      after.runtime.groups.recoverHandovers();
      expect(after.runtime.store.delegation(delegation.id)?.status).toBe("running");
      after.runtime.groups.closeByOwner(topic.id, "合计 128 元");
      await waitFor(() => Boolean(after.runtime.store.delegation(delegation.id)?.reportedAt));
      expect(after.runtime.store.delegation(delegation.id)?.status).toBe("done");
      expect(await events(after, "hob")).toEqual([expect.stringContaining("合计 128 元")]);
      after.runtime.groups.reopen(topic.id);
      after.runtime.groups.closeByOwner(topic.id, "第二次关闭");
      after.runtime.groups.recoverHandovers();
      after.runtime.delegations.recover();
      expect(await events(after, "hob")).toHaveLength(1);
    } finally {
      restarted?.router.disposeAll();
      restarted?.jobs.disposeAll();
      restarted?.desktopEvents.stop();
      restarted?.desktopControl.dispose();
      hob.close();
    }
  });

  it.each(["投递前", "接手助手收到后"])("群话题的产出沿委派链交回，%s重启仍只交付一次", async (checkpoint) => {
    const { hob, group } = setup();
    let restarted: HobRuntime | undefined;
    try {
      const report = join(hob.home, "核账.csv");
      const image = join(hob.home, "图表.png");
      const ledger = join(hob.home, "账本.csv");
      const other = join(hob.home, "其他.csv");
      writeFileSync(report, "金额\n128\n");
      writeFileSync(ledger, "总计\n128\n");
      writeFileSync(other, "其他\n");
      writeFileSync(image, readFileSync(new URL("../../web/public/icons/favicon-32.png", import.meta.url)));
      hob.faux.setResponses([
        call("message_group", { groupId: group.id, title: "核账", note: "整理交付文件", files: [other] }),
        call("send_file", { path: report }), text("已交付核账表"), text("群里已复核"),
        call("send_file", { path: report }), text("核账表见附件"),
      ]);
      const delegation = await hob.runtime.delegations.start("hob", "write", "请小组整理交付文件");
      await waitFor(() => hob.runtime.groups.topicsOf(group.id).some((topic) => hob.runtime.groups.timeline(topic.id).some((item) => item.kind === "assistant" && item.text === "已交付核账表")));
      const [topic] = hob.runtime.groups.topicsOf(group.id);
      const sibling = hob.runtime.groups.createTopic(group.id, "其他事", "user");
      hob.runtime.groups.appendItem(sibling.id, "ops", { kind: "file", path: other, name: "其他.csv" });
      const drawing = hob.runtime.groups.appendItem(topic.id, "ops", { kind: "image", status: "pending", prompt: "图表", startedAt: ISO });
      hob.runtime.groups.updateImageItem(topic.id, drawing.id, { status: "done", path: image });
      hob.runtime.store.saveJob({ id: "t-ledger", assistantId: "ops", groupId: topic.id, title: "账本", instruction: "核对", status: "done", createdAt: ISO, activity: [], stats: { reads: 0, commands: 0, edits: 0 }, files: [report, ledger] });
      for (const status of ["failed", "stopped"] as const) {
        hob.runtime.store.saveJob({ id: `t-${status}`, assistantId: "ops", groupId: topic.id, title: "未交付的草稿", instruction: "核对", status, createdAt: ISO, activity: [], stats: { reads: 0, commands: 0, edits: 0 }, files: [other] });
      }
      if (checkpoint === "投递前") vi.spyOn(hob.runtime.router, "handoverResult").mockResolvedValue(false);
      else vi.spyOn(hob.runtime.delegations, "topicEnded").mockImplementation(() => {});

      hob.runtime.groups.closeByOwner(topic.id, "本次核账完成");
      if (checkpoint === "接手助手收到后") await waitFor(() => Boolean(hob.runtime.store.group(topic.id)?.handover?.deliveredAt));
      hob.runtime.groups.appendItem(topic.id, "ops", { kind: "file", path: other, name: "关闭后的文件" });
      hob.runtime.router.disposeAll();
      restarted = createRuntime({ home: hob.home, config: hob.runtime.config, pi: hob.runtime.pi });
      const after = { ...hob, runtime: restarted };
      restarted.delegations.recover();
      restarted.groups.recoverHandovers();
      await waitFor(() => Boolean(after.runtime.store.delegation(delegation.id)?.reportedAt));
      for (const assistant of ["write", "hob"]) {
        const results = (await events(after, assistant)).filter((line) => line.includes("本次核账完成"));
        expect(results).toHaveLength(1);
        expect(results[0].split("\n附件：")[1]).toBe([report, image, ledger].join("、"));
      }
      expect(restarted.router.items("hob").items.filter((item) => item.kind === "file")).toMatchObject([{ path: report }]);
      expect(readFileSync(report, "utf8")).toContain("128");
    } finally {
      restarted?.router.disposeAll();
      restarted?.jobs.disposeAll();
      restarted?.desktopEvents.stop();
      restarted?.desktopControl.dispose();
      hob.close();
    }
  });

  it("成员复核后没有再次 @ 群主，群主仍接着交付结论", async () => {
    const { hob, group } = setup();
    try {
      hob.faux.setResponses([
        text("@写作 请复核"), text("已复核，合计 128 元"),
        call("close_topic", { note: "复核完成，合计 128 元" }), text("复核完成，合计 128 元"),
      ]);
      await toolOf(hob, "message_group").execute("c", { groupId: group.id, title: "核账", note: "请复核后交回" });
      const [topic] = hob.runtime.groups.topicsOf(group.id);
      await waitFor(() => Boolean(hob.runtime.store.group(topic.id)?.handover?.deliveredAt));
      expect(await events(hob)).toEqual([expect.stringContaining("复核完成，合计 128 元")]);
      expect(hob.faux.state.callCount).toBe(4);
    } finally { hob.close(); }
  });

  it("复核成员还在等用户答复时先等待，回答后群主再收尾", async () => {
    const { hob, group } = setup();
    try {
      hob.faux.setResponses([
        text("@写作 请确认月份"), call("ask_user", { title: "记入哪一月？", options: [{ label: "本月" }, { label: "下月" }] }),
        text("已确认记入本月"), call("close_topic", { note: "已记入本月" }), text("已记入本月"),
      ]);
      await toolOf(hob, "message_group").execute("c", { groupId: group.id, title: "核账", note: "请确认月份后交回" });
      const [topic] = hob.runtime.groups.topicsOf(group.id);
      await waitFor(() => hob.runtime.store.approvals().some((a) => a.groupId === topic.id && a.status === "pending"));
      await hob.runtime.router.waitIdle("write", 10_000, { groupId: topic.id });
      const question = hob.runtime.store.approvals().find((a) => a.groupId === topic.id && a.assistantId === "write")!;
      expect(hob.runtime.store.group(topic.id)?.closedAt).toBeUndefined();
      expect(hob.faux.state.callCount).toBe(2);
      await answerApproval(hob.runtime, question.id, { key: "A" });
      await waitFor(() => Boolean(hob.runtime.store.group(topic.id)?.handover?.deliveredAt));
      expect(await events(hob)).toEqual([expect.stringContaining("已记入本月")]);
      expect(hob.faux.state.callCount).toBe(5);
    } finally { hob.close(); }
  });

  it("复核成员仅回复 NO_REPLY 时不误触发群主收尾", async () => {
    const { hob, group } = setup();
    try {
      hob.faux.setResponses([text("@写作 请复核"), text("NO_REPLY")]);
      await toolOf(hob, "message_group").execute("c", { groupId: group.id, title: "核账", note: "请复核后交回" });
      const [topic] = hob.runtime.groups.topicsOf(group.id);
      await waitFor(() => hob.faux.state.callCount >= 2);
      await hob.runtime.router.waitIdle("write", 10_000, { groupId: topic.id });
      await hob.runtime.router.waitIdle("ops", 10_000, { groupId: topic.id });
      expect(hob.runtime.store.group(topic.id)?.closedAt).toBeUndefined();
      expect(hob.faux.state.callCount).toBe(2);
    } finally { hob.close(); }
  });

  it("群交回送达后接手助手本轮模型失败，仍标记已送达并收敛原委派", async () => {
    const hob = makeHob({}, { memory: "off", retry: { maxRetries: 0, baseDelayMs: 1 } });
    try {
      addAssistant(hob, "ops", "服务器", "机器");
      addAssistant(hob, "write", "写作", "周报");
      const group = hob.runtime.groups.create({
        name: "运维",
        purpose: "机器上的事",
        ownerId: "ops",
        members: ["hob", "ops", "write"],
      });
      hob.faux.setResponses([
        call("message_group", { groupId: group.id, title: "核账", note: "核对票据" }),
        call("close_topic", { note: "合计 128 元" }),
        () => { throw new Error("上游模型超时"); },
        text("已知晓接手助手异常"),
      ]);
      const delegation = await hob.runtime.delegations.start("hob", "write", "去群里核对后汇报");
      await waitFor(() => {
        const current = hob.runtime.store.delegation(delegation.id);
        return Boolean(current?.reportedAt && current.status !== "running");
      });
      const [topic] = hob.runtime.groups.topicsOf(group.id);
      expect(hob.runtime.store.group(topic.id)?.handover?.deliveredAt).toBeTruthy();
      expect(hob.runtime.store.delegation(delegation.id)?.status).not.toBe("running");
      const lines = await events(hob, "hob");
      expect(lines).toEqual([expect.stringContaining("上游模型超时")]);
      expect(lines[0]).toContain("合计 128 元");
    } finally { hob.close(); }
  });

  it("群交回后接手助手还要确认，原委派等用户答完才收尾", async () => {
    const { hob, group } = setup();
    try {
      hob.faux.setResponses([
        call("message_group", { groupId: group.id, title: "核账", note: "核对票据" }),
        call("close_topic", { note: "合计 128 元" }),
        call("ask_user", { title: "合计 128 元，记入本月吗？", options: [{ label: "本月" }, { label: "下月" }] }),
        text("已记入本月"),
        text("本月入账 128 元"),
      ]);
      const delegation = await hob.runtime.delegations.start("hob", "write", "核对后问我记入哪个月");
      await waitFor(() => hob.runtime.store.delegation(delegation.id)?.status === "waiting");
      const [approvalId] = hob.runtime.store.delegation(delegation.id)!.approvalIds!;
      expect(hob.runtime.store.approval(approvalId)?.assistantId).toBe("write");
      expect(await events(hob, "hob")).toEqual([]);
      await answerApproval(hob.runtime, approvalId, { key: "A" });
      await waitFor(() => Boolean(hob.runtime.store.delegation(delegation.id)?.reportedAt));
      const lines = await events(hob, "hob");
      expect(lines).toEqual([expect.stringContaining("已记入本月")]);
      expect(lines[0]).toContain("合计 128 元");
    } finally { hob.close(); }
  });

  it.each(["archive", "talk"])("群仍在处理时归档，或用户在接手助手那里说了话，发起人只收到一次结果（%s）", async (action) => {
    const { hob, group } = setup();
    try {
      hob.faux.setResponses([
        call("message_group", { groupId: group.id, title: "核账", note: "核对票据" }),
        text("已接单"), text("收到"), text("收到"), text("收到"),
      ]);
      const delegation = await hob.runtime.delegations.start("hob", "write", "请协调核账");
      await waitFor(() => hob.runtime.groups.topicsOf(group.id).length === 1);
      const [topic] = hob.runtime.groups.topicsOf(group.id);
      await waitFor(() => inputBody(hob, topic.id, "ops").includes("[hob-event]"));
      await hob.runtime.router.waitIdle("write");
      if (action === "archive") {
        await hob.runtime.groups.archive(group.id);
      } else {
        await hob.runtime.router.send("write", { text: "周报写到哪了" });
        await hob.runtime.router.waitIdle("write");
        expect(hob.runtime.store.delegation(delegation.id)?.status).toBe("running");
        hob.runtime.groups.closeByOwner(topic.id, "合计 128 元");
        await waitFor(() => Boolean(hob.runtime.store.group(topic.id)?.handover?.deliveredAt));
      }
      await waitFor(() => Boolean(hob.runtime.store.delegation(delegation.id)?.reportedAt));
      expect(hob.runtime.store.delegation(delegation.id)?.status).toBe(action === "archive" ? "stuck" : "done");
      expect(await events(hob, "hob")).toEqual([expect.stringContaining(action === "archive" ? "归档" : "合计 128 元")]);
    } finally { hob.close(); }
  });

  it("非主助手交接时，综合提示使用交接方的名字", () => {
    const { hob, group } = setup();
    try {
      const { topic } = hob.runtime.groups.handOver(group.id, "打印机连不上", "ops", { text: "请检查打印机", files: [] });
      expect(topic.handover).toMatchObject({ by: "ops" });
      expect(hob.runtime.store.groupItems(group.id).find((item) => item.kind === "note" && item.text === "服务器 已将「打印机连不上」交由这个群处理")).toMatchObject({ speaker: "ops" });
    } finally {
      hob.close();
    }
  });

  it("把原话和前面几句交给群：开话题、转来的条目、群主那一轮、话题卡、综合那一行", async () => {
    const { hob, group } = setup();
    try {
      await seedChat(hob, ["先看下日报", "再看下这张图"]);
      hob.faux.setResponses([text("接手了")]);
      const result = await toolOf(hob, "message_group").execute("c", { groupId: group.id, title: "相册备份出错", note: "备份目录在 /vol/photo" });
      expect(isError(result)).toBe(false);
      const topic = hob.runtime.groups.topicsOf(group.id)[0]!;
      expect(textOf(result)).toBe(`已交给群「运维」：创建了话题「相册备份出错」（${topic.id}），群主「服务器」接手。有了结论会回到这里。`);
      expect(result).toMatchObject({ terminate: true });

      // 话题（群记录）上记着是主助手交来的
      expect(hob.runtime.store.group(topic.id)?.handover).toMatchObject({ by: "hob" });
      expect(hob.runtime.store.group(topic.id)?.handover?.at).toBeTruthy();

      // 第一条是转来的原话：用户原话 + 前面几句 + 备注，附件跟着带上
      const forwarded = hob.runtime.store.groupItems(topic.id).find((item) => item.kind === "user")!;
      expect(forwarded).toMatchObject({ speaker: "user", forwardedFrom: { assistantId: "hob" } });
      expect(forwarded.kind === "user" ? forwarded.text : "").toBe("备份目录在 /vol/photo");

      // 群主在话题里开了一轮，先看到转来的原话，再看到这条系统消息
      await waitFor(() => inputBody(hob, topic.id, "ops").includes("[hob-event]"));
      const body = inputBody(hob, topic.id, "ops");
      expect(body).toContain("备份目录在 /vol/photo");
      expect(body).toContain("[hob-event] 这个话题是 Hob 交给这个群的，上面是 Hob 写的交接说明。有成品文件要交回时，先用 send_file 发到本话题。完成后用 close_topic 写结论，结论和已交付的文件会转给 Hob，由它告诉用户。");

      // 主助手的对话里有话题卡；群的综合里有那一行
      expect(hob.runtime.router.items("hob").items.find((item) => item.kind === "topic" && item.topicId === topic.id)).toBeTruthy();
      expect(hob.runtime.store.groupItems(group.id).find((item) => item.kind === "note" && item.text === "Hob 已将「相册备份出错」交由这个群处理")).toMatchObject({ speaker: "hob" });
    } finally {
      hob.close();
    }
  });

  it("交给群时附件也带过去", async () => {
    const { hob, group } = setup();
    try {
      hob.faux.setResponses([text("看"), text("好"), text("接手了")]);
      await hob.runtime.router.send("hob", { text: "看这张截图" });
      await hob.runtime.router.waitIdle("hob");
      await hob.runtime.router.send("hob", { text: "列表页错位，见截图", files: ["/tmp/截图.png"] });
      await hob.runtime.router.waitIdle("hob");
      const result = await toolOf(hob, "message_group").execute("c", { groupId: group.id, title: "列表错位", note: "请检查列表页错位。", files: ["/tmp/截图.png"] });
      expect(isError(result)).toBe(false);
      const topic = hob.runtime.groups.topicsOf(group.id)[0]!;
      const forwarded = hob.runtime.store.groupItems(topic.id).find((item) => item.kind === "user")!;
      expect(forwarded).toMatchObject({ files: ["/tmp/截图.png"] });
    } finally {
      hob.close();
    }
  });

  it("报错：群不存在、填的是话题、就在这个群里、title 空或太长、备注超上限", async () => {
    const { hob, group } = setup();
    try {
      const topic = hob.runtime.groups.createTopic(group.id, "打印机连不上", "user");
      const missing = await toolOf(hob, "message_group").execute("c", { groupId: "g-none", title: "做事" });
      expect(isError(missing)).toBe(true);
      expect(textOf(missing)).toContain("没有这个群：g-none。现有的群：");
      expect(textOf(missing)).toContain(`运维（${group.id}）`);

      const asTopic = await toolOf(hob, "message_group").execute("c", { groupId: topic.id, title: "做事" });
      expect(isError(asTopic)).toBe(true);
      expect(textOf(asTopic)).toBe(`${topic.id} 是话题，不是群：groupId 填群 id，会在群里创建一个新话题。`);

      const here = await toolOf(hob, "message_group", group.id).execute("c", { groupId: group.id, title: "做事" });
      expect(isError(here)).toBe(true);
      expect(textOf(here)).toBe("你就在群「运维」里，不用交给它。");

      const empty = await toolOf(hob, "message_group").execute("c", { groupId: group.id, title: "  " });
      expect(isError(empty)).toBe(true);
      expect(textOf(empty)).toBe("title 和 topic 要填一个：创建新话题填 title，转到已有话题填 topic。");

      const long = await toolOf(hob, "message_group").execute("c", { groupId: group.id, title: "字".repeat(41) });
      expect(isError(long)).toBe(true);
      expect(textOf(long)).toBe("title 最多 40 字，现在 41 字：写成一句话，如「相册备份出错」。");

      const note = await toolOf(hob, "message_group").execute("c", { groupId: group.id, title: "做事", note: "字".repeat(401) });
      expect(isError(note)).toBe(false);
      expect(textOf(note)).toContain("已交给群");
      const emptyNote = await toolOf(hob, "message_group").execute("c", { groupId: group.id, title: "做事", note: "  " });
      expect(isError(emptyNote)).toBe(true);
      expect(textOf(emptyNote)).toBe("note 不能为空：写清交接说明后再调用一次。");

      // 报错之后什么都没开
      expect(hob.runtime.groups.topicsOf(group.id)).toHaveLength(2);
    } finally {
      hob.close();
    }
  });

  it("主助手建群时当群主：话题里的群主会话是主助手，能列待办、关话题，结论回到单聊", async () => {
    const { hob, group } = setup();
    try {
      await seedChat(hob, ["报销这件事要走群里", "两个人的活"]);
      // 综合里先放几条别的话：交给群时不能把它们当成原话转过去
      appendUser(hob, group.id, "综合里聊的是别的事：打印机换墨盒", "g-901");
      appendUser(hob, group.id, "还有，周五下午不在", "g-902");
      hob.faux.setResponses([text("接手了"), text("写完了"), text("收到结论")]);
      const created = await toolOf(hob, "create_group").execute("c", { name: "票据小组", purpose: "整理票据", members: ["hob", "write"], ownerId: "hob" });
      expect(isError(created)).toBe(false);
      const target = hob.runtime.store.groups().find((item) => item.name === "票据小组")!;
      expect(target).toMatchObject({ ownerId: "hob", members: ["hob", "write"] });

      await hob.runtime.router.send("hob", { text: "把这两张票据整理成一张表" });
      await hob.runtime.router.waitIdle("hob");
      const result = await toolOf(hob, "message_group").execute("c", { groupId: target.id, title: "整理票据", note: "把两张票据整理成一张表。" });
      expect(isError(result)).toBe(false);
      const topic = hob.runtime.groups.topicsOf(target.id)[0]!;

      // 转进话题的是单聊里的原话和前面几句，不是综合里那几条
      const forwarded = hob.runtime.store.groupItems(topic.id).find((item) => item.kind === "user")!;
      const forwardedText = forwarded.kind === "user" ? forwarded.text : "";
      expect(forwardedText).toBe("把两张票据整理成一张表。");

      // 群主会话是主助手：话题里能关话题
      const tools = buildRouterTools(hob.runtime, "hob", { groupId: topic.id }).map((item) => item.name);
      expect(tools).toContain("close_topic");
      await waitFor(() => inputBody(hob, topic.id, "hob").includes("[hob-event]"));

      const close = buildRouterTools(hob.runtime, "hob", { groupId: topic.id }).find((item) => item.name === "close_topic")!;
      const closed = await close.execute("c", { note: "整理成了一列，缺一张等用户补" });
      expect(isError(closed)).toBe(false);

      const lines = await waitEvents(hob, (all) => all.some((line) => line.includes("交给群「票据小组」的话题「整理票据」关了")));
      expect(lines.find((line) => line.includes("交给群「票据小组」"))).toContain("结论：整理成了一列，缺一张等用户补");
      await hob.runtime.router.waitIdle("hob");
    } finally {
      hob.close();
    }
  });
});

describe("话题的结论回到主助手", () => {
  it("群主带结论关：主助手收到写了结论的那条；关了的再开再关不再送", async () => {
    const { hob, group } = setup();
    try {
      await seedChat(hob, ["整理一下票据"]);
      hob.faux.setResponses([text("接手了"), text("收到结论")]);
      await toolOf(hob, "message_group").execute("c", { groupId: group.id, title: "整理票据", note: "请整理票据并回报结论。" });
      const topic = hob.runtime.groups.topicsOf(group.id)[0]!;
      await waitFor(() => inputBody(hob, topic.id, "ops").includes("[hob-event]"));

      const close = buildRouterTools(hob.runtime, "ops", { groupId: topic.id }).find((item) => item.name === "close_topic")!;
      expect(isError(await close.execute("c", { note: "整理成 6 行，合计 1224.50" }))).toBe(false);
      const lines = await waitEvents(hob, (all) => all.length > 0);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("交给群「运维」的话题「整理票据」关了。结论：整理成 6 行，合计 1224.50");
      // 送到的标记在主助手那一轮跑完才记（handoverResult 等这一轮），事件进会话时还没有
      await waitFor(() => Boolean(hob.runtime.store.group(topic.id)?.handover?.deliveredAt));
      expect(hob.runtime.store.group(topic.id)?.handover).toMatchObject({ result: expect.any(String), deliveredAt: expect.any(String) });
      await hob.runtime.router.waitIdle("hob");

      // 重新打开再关：不再送
      hob.runtime.groups.reopen(topic.id);
      expect(isError(await close.execute("c", { note: "又关了" }))).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await events(hob)).toHaveLength(1);
    } finally {
      hob.close();
    }
  });

  it("用户在界面上不写结论关：收到另一条", async () => {
    const { hob, group } = setup();
    try {
      await seedChat(hob, ["整理一下票据"]);
      hob.faux.setResponses([text("接手了"), text("收到结论")]);
      await toolOf(hob, "message_group").execute("c", { groupId: group.id, title: "整理票据", note: "请整理票据并回报结论。" });
      const topic = hob.runtime.groups.topicsOf(group.id)[0]!;
      await waitFor(() => inputBody(hob, topic.id, "ops").includes("[hob-event]"));

      hob.runtime.groups.closeByUser(topic.id, "");
      const lines = await waitEvents(hob, (all) => all.length > 0);
      expect(lines[0]).toContain("交给群「运维」的话题「整理票据」被用户关了，没有写结论。");
      await hob.runtime.router.waitIdle("hob");
    } finally {
      hob.close();
    }
  });

  it("用户写了结论关：收到带结论的那条", async () => {
    const { hob, group } = setup();
    try {
      await seedChat(hob, ["整理一下票据"]);
      hob.faux.setResponses([text("接手了"), text("收到结论")]);
      await toolOf(hob, "message_group").execute("c", { groupId: group.id, title: "整理票据", note: "请整理票据并回报结论。" });
      const topic = hob.runtime.groups.topicsOf(group.id)[0]!;
      await waitFor(() => inputBody(hob, topic.id, "ops").includes("[hob-event]"));
      hob.runtime.groups.closeByUser(topic.id, "我自己弄好了");
      const lines = await waitEvents(hob, (all) => all.length > 0);
      expect(lines[0]).toContain("交给群「运维」的话题「整理票据」关了。结论：我自己弄好了");
      await hob.runtime.router.waitIdle("hob");
    } finally {
      hob.close();
    }
  });

  it("主助手的会话出错时先记下，恢复后补送一次，不重复", async () => {
    const { hob, group } = setup();
    try {
      await seedChat(hob, ["整理一下票据"]);
      hob.faux.setResponses([text("接手了"), text("收到结论")]);
      await toolOf(hob, "message_group").execute("c", { groupId: group.id, title: "整理票据", note: "请整理票据并回报结论。" });
      const topic = hob.runtime.groups.topicsOf(group.id)[0]!;
      await waitFor(() => inputBody(hob, topic.id, "ops").includes("[hob-event]"));

      const ensure = vi.spyOn(hob.runtime.router, "ensure").mockRejectedValueOnce(new Error("模型不可用"));
      hob.runtime.groups.closeByUser(topic.id, "办完了");
      await waitFor(() => ensure.mock.calls.length > 0);
      expect(hob.runtime.store.group(topic.id)?.handover).toMatchObject({ result: expect.stringContaining("办完了") });
      expect(hob.runtime.store.group(topic.id)?.handover?.deliveredAt).toBeUndefined();

      // 进程重启：补送（先把上一次投递收尾）
      ensure.mockRestore();
      await new Promise((resolve) => setTimeout(resolve, 50));
      hob.faux.setResponses([text("收到结论")]);
      hob.runtime.groups.recoverHandovers();
      await waitFor(() => Boolean(hob.runtime.store.group(topic.id)?.handover?.deliveredAt));
      await hob.runtime.router.waitIdle("hob");
      expect((await events(hob)).filter((line) => line.includes("交给群「运维」"))).toHaveLength(1);

      // 已送过的再补一次也不重复（会话条目就是去重依据）
      const current = hob.runtime.store.group(topic.id)!;
      hob.runtime.store.saveGroup({ ...current, handover: { ...current.handover!, deliveredAt: undefined } });
      hob.runtime.groups.recoverHandovers();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect((await events(hob)).filter((line) => line.includes("交给群「运维」"))).toHaveLength(1);
    } finally {
      hob.close();
    }
  });

  it("主助手交来的话题，close_topic 不带 note 报错；别的话题照旧能不带 note 关", async () => {
    const { hob, group } = setup();
    try {
      await seedChat(hob, ["整理一下票据"]);
      hob.faux.setResponses([text("接手了")]);
      await toolOf(hob, "message_group").execute("c", { groupId: group.id, title: "整理票据", note: "请整理票据并回报结论。" });
      const topic = hob.runtime.groups.topicsOf(group.id)[0]!;
      await waitFor(() => inputBody(hob, topic.id, "ops").includes("[hob-event]"));
      const close = buildRouterTools(hob.runtime, "ops", { groupId: topic.id }).find((item) => item.name === "close_topic")!;
      const failed = await close.execute("c", {});
      expect(isError(failed)).toBe(true);
      expect(textOf(failed)).toBe("note 不能为空：这个话题是 Hob 交给这个群的，结论会转给 Hob，由它告诉用户；不做了的写明原因。");
      expect(hob.runtime.store.group(topic.id)?.closedAt).toBeUndefined();

      // 没列待办、也不是交来的话题：不带 note 照旧能关
      const plain = hob.runtime.groups.createTopic(group.id, "打印机连不上", "user");
      const plainClose = buildRouterTools(hob.runtime, "ops", { groupId: plain.id }).find((item) => item.name === "close_topic")!;
      expect(isError(await plainClose.execute("c", {}))).toBe(false);
      expect(hob.runtime.store.group(plain.id)?.closedAt).toBeTruthy();
    } finally {
      hob.close();
    }
  });
});

describe("message_assistant", () => {
  it("转过去的正文里带着前面几句对话", async () => {
    const { hob, group } = setup();
    try {
      void group;
      hob.faux.setResponses([text("一"), text("二"), text("三")]);
      for (const line of ["先把材料放到桌面", "标题按客户分开"]) {
        await hob.runtime.router.send("hob", { text: line });
        await hob.runtime.router.waitIdle("hob");
      }
      await hob.runtime.router.send("hob", { text: "把周报发出去" });
      await hob.runtime.router.waitIdle("hob");
      const result = await toolOf(hob, "message_assistant").execute("c", { assistantId: "write", note: "把周报发出去，并按客户分开标题。" });
      await waitFor(() => hob.runtime.store.delegations().length > 0);
      await hob.runtime.router.waitIdle("write");
      expect(isError(result)).toBe(false);
      const delegation = hob.runtime.store.delegations()[0]!;
      expect(delegation.text).toBe("把周报发出去，并按客户分开标题。");
    } finally {
      hob.close();
    }
  });
});

describe("主助手的提示词", () => {
  const settings = { timezone: "Asia/Shanghai", aboutYou: { name: "", language: "", notes: "" }, memory: "off" as const };

  it("有群时「群」一节写负责什么，后面接交给群那一段", () => {
    const { hob } = setup();
    try {
      const prompt = buildSystemPrompt(hob.runtime.store, "hob", settings);
      const group = hob.runtime.store.groups().find((item) => item.name === "运维")!;
      expect(prompt).toContain(`- 运维（${group.id}）：职责：机器上的事；群主 服务器；成员 Hob、服务器、写作`);
      expect(prompt).toContain("一件事要几个助手接力，又有管这类事的群，用 message_group 交给那个群：群里会创建一个话题，群主接手，按群里的分工安排成员，有了结论会回到你这里，这期间同一件事你这边不再另行分派。群里记着分工和本群的技能，成员在同一个话题里交接，彼此可以查看做到哪儿；一个个转给成员，这些都用不上。");
    } finally {
      hob.close();
    }
  });

  it("建群时挑群主那一段接在管理那一段后面", () => {
    const { hob } = setup();
    try {
      const prompt = buildSystemPrompt(hob.runtime.store, "hob", settings);
      expect(prompt).toContain("创建群时选择最能统筹的当群主：群主接没点名的消息和群里的定时任务，安排成员，最后给用户结论，要知道这件事要完成什么、能够理解各个成员的任务。成员里有职责就是统筹这类事的，让它担任群主；成员各管一摊、没有谁能看到全局的，你自己进群当群主。");
      // 接在 ADMIN_LINE 后面
      const admin = "助手、群和话题，你都能直接创建和修改，和用户在界面上操作一样。用户要你修改的，直接修改，完成后说一句修改了什么。你自己觉得该修改的，比如同类的事反复出现又没有合适的助手管、某个群缺了该在的成员，先跟用户说你的想法，用户同意了再修改。归档助手和群、助手能用的能力（运行命令、修改文件、生成图片），由用户在界面上操作。";
      expect(prompt.indexOf(admin)).toBeGreaterThan(-1);
      expect(prompt.indexOf("创建群时选择最能统筹的当群主")).toBe(prompt.indexOf(admin) + admin.length + 1);
    } finally {
      hob.close();
    }
  });
});
