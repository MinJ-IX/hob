// 一件事从开始到结束，在聊天软件里每一步长什么样：助手这一轮正在做什么、任务、转交、交给群、应用、新助手草稿、灰色提示、表情、停止、断线重连。
// 每条都跑两遍：内置平台一遍，插件带来的平台一遍。结果一样，才说明接新的聊天软件只写插件就够，不用改 Hob。
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Approval, Draft, Item, Job } from "../../shared/types.ts";
import type { ChannelCapabilities, ChannelConnection } from "../src/channels/types.ts";
import { writeSecret } from "../src/secrets.ts";
import { FULL, PLAIN, fakePlatform } from "./channel-fake.ts";
import { makeHob, text, waitFor, type TestHob } from "./helpers.ts";

let hob: TestHob;
let plugin = false;
afterEach(async () => {
  await hob.runtime.channels.stop();
  hob.close();
  vi.restoreAllMocks();
});

async function setup(capabilities: ChannelCapabilities, connection: Partial<ChannelConnection> = {}, longWaitMs?: number) {
  const fake = fakePlatform(capabilities, { connection, plugin });
  hob = makeHob({}, { memory: "off", channels: { platforms: [fake.platform], longWaitMs } });
  const { channels } = hob.runtime;
  await channels.start();
  const { id } = await channels.createLine("fake", { token: "good-token" });
  fake.say(channels.store.line(id)!.pairing!.code);
  await settle();
  fake.sent.length = 0;
  return { fake, lineId: id };
}

async function settle(): Promise<void> {
  for (let round = 0; round < 3; round += 1) {
    await hob.runtime.channels.idle();
    await hob.runtime.router.waitIdle("hob");
    await new Promise((done) => setTimeout(done, 20));
  }
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const add = async (item: Record<string, unknown>) => { await hob.runtime.router.addItem("hob", item as never); await settle(); };
const labels = (message: { buttons?: { label: string }[][] }) => message.buttons?.flat().map((button) => button.label);

const JOB: Job = { id: "t-boat", assistantId: "hob", title: "查渡轮班次", instruction: "查", status: "running", createdAt: new Date().toISOString(), startedAt: new Date(Date.now() - 45_000).toISOString(), stats: { reads: 1, commands: 1, edits: 0 }, activity: [{ at: "", verb: "搜", text: "渡轮 时刻表" }] };
function job(patch: Partial<Job> = {}): Job {
  const next = { ...(hob.runtime.store.job(JOB.id) ?? JOB), ...patch };
  hob.runtime.store.saveJob(next);
  hob.runtime.bus.emit({ type: "job", job: next });
  return next;
}

describe.each([["内置平台", false], ["插件带来的平台", true]])("%s", (_kind, through) => {
  beforeEach(() => { plugin = through; JOB.startedAt = new Date(Date.now() - 45_000).toISOString(); });

  it("任务是一条会变的消息：状态、用时、当前步骤跟着走，完成后停在结果上；接着做的那一轮另起一条", async () => {
    const { fake } = await setup({ ...FULL, silent: true });
    job();
    await add({ kind: "job", jobId: JOB.id });
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]).toMatchObject({ text: expect.stringMatching(/任务：查渡轮班次[\s\S]*进行中 · 已用 \d+ 秒 · 2 次操作[\s\S]*搜索 渡轮 时刻表/), silent: true });
    expect(labels(fake.sent[0]!)).toContain("停止");

    const line = { at: "", verb: "跑" as const, text: "cd /tmp && node timetable.js" }, next = { ...hob.runtime.store.job(JOB.id)!, activity: [line], stats: { reads: 1, commands: 2, edits: 0 } };
    hob.runtime.store.saveJob(next);
    hob.runtime.bus.emit({ type: "activity", jobId: JOB.id, line, stats: next.stats });
    await waitFor(() => fake.sent[0]!.text.includes("node timetable.js"));
    expect(fake.sent[0]!.text).toContain("3 次操作");
    // 命令还在跑：最近几步和它最新的输出都看得到
    hob.runtime.store.saveJob({ ...next, activity: [...JOB.activity, line] });
    for (const rows of [["第一轮"], ["第一轮", "\u001b[32m第二轮\u001b[0m", "第三轮", ""]]) hob.runtime.bus.emit({ type: "job_step", jobId: JOB.id, step: { id: "s-1", kind: "tool", at: "", name: "bash", output: rows.join("\n") } });
    await waitFor(() => fake.sent[0]!.text.includes("第三轮"), 15_000);
    expect(fake.sent[0]!.text).toMatch(/· 搜索 渡轮 时刻表\n▸ 运行 node timetable\.js\n第二轮\n第三轮$/);

    job({ status: "stuck", statusReason: "对方网站打不开", durationMs: 80_000 });
    await waitFor(() => fake.sent[0]!.text.includes("受阻 · 用时 1 分 20 秒"));
    expect(fake.sent[0]!.text).toContain("对方网站打不开");
    expect(labels(fake.sent[0]!) ?? []).not.toContain("停止");

    job({ status: "running", startedAt: new Date().toISOString() });
    await add({ kind: "job", jobId: JOB.id, round: 1 });
    job({ status: "done", durationMs: 3000 });
    await waitFor(() => Boolean(fake.sent[1]?.text.includes("已完成")));
    expect(fake.sent).toHaveLength(2);
  }, 20_000);

  it("命令和输出里的密钥盖住再发；只发到这个任务所在的对话，线路改接别的对话、换了主人以后不再跟着变", async () => {
    const { fake, lineId } = await setup(FULL), { runtime } = hob, { channels, store } = runtime;
    writeSecret(hob.home, "provider:tide", "plain-looking-value-77");
    job({ activity: [{ at: "", verb: "跑", text: "curl -H 'Authorization: Bearer abcdef123456' https://tide.example/api?key=hunter2" }] });
    await add({ kind: "job", jobId: JOB.id });
    const print = (output: string) => runtime.bus.emit({ type: "job_step", jobId: JOB.id, step: { id: "s-1", kind: "tool", at: "", name: "bash", output } });
    print("TIDE_TOKEN=hunter2\n拿到 plain-looking-value-77 和 ghp_abcdefghij1234567890");
    await waitFor(() => fake.sent[0]!.text.includes("拿到"));
    expect(fake.sent[0]!.text).not.toMatch(/abcdef123456|hunter2|plain-looking|ghp_/);
    expect(fake.sent[0]!.text).toMatch(/TOKEN=••••••/);

    // 另一个助手接着另一条线路：那边什么也没有
    store.saveAssistant({ ...store.assistant("hob")!, id: "a-other", name: "灯塔", primary: false });
    const other = await channels.createLine("fake", { token: "good-token" });
    channels.bindLine(other.id, { kind: "assistant", assistantId: "a-other" });
    expect(channels.store.progressCards(other.id, "", () => true).size).toBe(0);
    channels.bindLine(lineId, null);
    const before = fake.sent[0]!.text;
    job({ status: "waiting" });
    await sleep(30);
    await settle();
    expect([fake.sent.length, fake.sent[0]!.text]).toEqual([1, before]);

    channels.bindLine(lineId, { kind: "assistant", assistantId: "hob" });
    channels.pairAgain(lineId, true);
    expect(channels.store.progressCards(lineId, "", () => true).size).toBe(0);
  }, 20_000);

  it("按「停止」停掉那个任务；连着改不成就不再改", async () => {
    const { fake } = await setup(FULL), stop = vi.spyOn(hob.runtime.jobs, "stop").mockImplementation(async () => { job({ status: "stopped", durationMs: 1000 }); });
    vi.spyOn(console, "error").mockImplementation(() => {});
    job();
    await add({ kind: "job", jobId: JOB.id });
    fake.press("停止");
    await waitFor(() => fake.sent[0]!.text.includes("已停止"));
    expect([stop.mock.calls[0]![0], fake.notices]).toEqual([JOB.id, ["已停止。"]]);
    fake.broken = "消息不在了";
    for (let index = 0; index < 5; index += 1) { job({ status: "done", durationMs: index * 60_000 }); await sleep(10); await settle(); }
    fake.broken = undefined;
    job({ status: "failed", durationMs: 1000 });
    await sleep(30);
    await settle();
    expect(fake.sent[0]!.text).toContain("已停止");
  });

  it("改不了消息的平台：任务只说一声开始了，底下没有编号，随口回个 1 不会停掉它", async () => {
    const { fake } = await setup(PLAIN), stop = vi.spyOn(hob.runtime.jobs, "stop");
    job();
    await add({ kind: "job", jobId: JOB.id });
    expect(fake.texts()).toEqual(["任务：查渡轮班次\n已开始。发送 /tasks 可查看进度或停止任务。"].map((want) => expect.stringMatching(new RegExp(want.replace("\n", "\\s+")))));
    hob.faux.setResponses([text("好")]);
    fake.say("1");
    await settle();
    expect(stop).not.toHaveBeenCalled();
    job({ status: "done" });
    await settle();
    expect(fake.sent).toHaveLength(2);
    job({ status: "running" });
    fake.say("/tasks");
    await settle();
    expect(fake.texts().slice(2).join("\n")).toMatch(/查渡轮班次[\s\S]*进行中 · 已用[\s\S]*搜索 渡轮 时刻表/);
  });

  it("回复还没开始写，先在它的位置写着正在做什么，回复来了接着用同一个草稿；决定不回了就拿掉", async () => {
    const drafts: [string, string | undefined][] = [];
    const { fake } = await setup(FULL, { draft: async (id, message) => { drafts.push([id, message?.text]); } });
    hob.faux.setResponses([async () => { await sleep(1500); return fauxAssistantMessage("九点有一班。"); }, async () => { await sleep(1500); return fauxAssistantMessage("NO_REPLY"); }] as never);
    fake.say("几点有船");
    await waitFor(() => fake.sent.length === 1);
    expect(drafts[0]).toEqual([expect.any(String), "正在思考…"]);
    expect(fake.sent[0]).toMatchObject({ text: "九点有一班。", draft: drafts[0]![0] });
    await settle();
    drafts.length = 0;
    fake.say("好的");
    await waitFor(() => drafts.some(([, words]) => words === undefined));
    expect(drafts[0]![1]).toBe("正在思考…");
  }, 20_000);

  it("灰色提示放在接下来那条回复的开头；没有回复就自己发一条，不响；记忆的不发", async () => {
    const { fake } = await setup({ ...FULL, silent: true });
    hob.faux.setResponses([async () => {
      await hob.runtime.router.addItem("hob", { kind: "note", icon: "routine", text: "定时任务「潮汐」已创建" } as never);
      await hob.runtime.router.addItem("hob", { kind: "note", icon: "memory", text: "记忆已更新" } as never);
      return fauxAssistantMessage("每天早上告诉你。");
    }] as never);
    fake.say("每天报一次潮汐");
    await settle();
    expect(fake.texts()).toEqual([expect.stringMatching(/^定时任务「潮汐」已创建\s+每天早上告诉你。$/)]);
    await add({ kind: "note", icon: "routine", text: "定时任务「潮汐」检查恢复正常" });
    await waitFor(() => fake.sent.length === 2);
    expect(fake.sent[1]).toMatchObject({ text: "定时任务「潮汐」检查恢复正常", silent: true });
  }, 20_000);

  const DRAFT: Draft = { id: "d-tide", assistantId: "hob", status: "pending", name: "潮汐员", sprite: "hob" as Draft["sprite"], duty: "看潮汐", dutyLong: "每天看潮汐，适合出海时提醒", routines: [], routinesText: "每天 7:00", askFirst: [], createdAt: new Date().toISOString() };
  it.each([["有按钮", FULL], ["只有文字", PLAIN]] as const)("新助手的草稿在聊天里就能建：%s", async (_name, caps) => {
    const { fake } = await setup(caps);
    hob.runtime.store.saveDraft(DRAFT);
    await add({ kind: "draft", draftId: DRAFT.id });
    expect(fake.texts().join("\n")).toMatch(/新助手：潮汐员[\s\S]*每天看潮汐，适合出海时提醒[\s\S]*每天 7:00/);
    if (caps === FULL) fake.press("创建"); else fake.say("1");
    await waitFor(() => hob.runtime.store.draft(DRAFT.id)!.status === "created");
    await settle();
    expect(hob.runtime.store.assistants().some(({ name }) => name === "潮汐员")).toBe(true);
    if (caps === FULL) expect(labels(fake.sent[0]!) ?? []).toEqual([]);
  });

  it("应用能打开、能停；没有话题串的平台，新话题点一下就切过去；没有回复在进行时，/stop 列出在跑的任务", async () => {
    const { fake, lineId } = await setup(FULL), { runtime } = hob, app = { id: "app-1", name: "潮汐表", summary: "", assistantId: "hob", status: "running", running: true, since: "", autostart: false, web: { access: "private" }, url: "https://tide.example" };
    vi.spyOn(runtime.apps, "get").mockReturnValue(app as never);
    vi.spyOn(runtime.apps, "list").mockReturnValue([app] as never);
    vi.spyOn(runtime.apps, "summary").mockImplementation(() => app as never);
    const stop = vi.spyOn(runtime.apps, "stop").mockImplementation(() => { app.status = "stopped"; app.running = false; });
    await add({ kind: "app", appId: app.id });
    expect([fake.sent[0]!.text, labels(fake.sent[0]!)]).toEqual([expect.stringContaining("应用：潮汐表"), ["打开", "停止"]]);
    fake.press("停止");
    await waitFor(() => fake.sent[0]!.text.includes("已停止"));
    expect(stop).toHaveBeenCalledTimes(1);

    runtime.store.saveAssistant({ ...runtime.store.assistant("hob")!, topics: true });
    const { topic } = await runtime.assistantTopics.create("hob", { title: "周末出海" });
    await add({ kind: "topic", topicId: topic.id });
    fake.press("切换到该话题");
    await waitFor(() => fake.sent.at(-1)!.text.includes("当前话题"));
    expect(runtime.channels.store.current(lineId)).toContain(topic.id);
    runtime.channels.store.setCurrent(lineId, undefined);

    job();
    fake.say("/stop");
    await settle();
    expect([fake.sent.at(-1)!.text, labels(fake.sent.at(-1)!)]).toEqual([expect.stringMatching(/查渡轮班次[\s\S]*进行中/), expect.arrayContaining(["停止「查渡轮班次」"])]);
  });

  it("助手只点了个表情：平台能点就点在那句话上，不能就发出来；图没画成说一声原因", async () => {
    const reacted: string[][] = [], { fake } = await setup(FULL, { react: async (id, emoji) => { if (emoji !== "👍") throw new Error("没有这个表情"); reacted.push([id, emoji]); } });
    hob.faux.setResponses([text("好")]);
    fake.say("我到码头了", { messageId: "m-9" });
    await settle();
    const { id } = hob.runtime.router.items("hob").items.find((item) => item.kind === "user")!;
    hob.runtime.router.react("hob", "👍", id);
    await settle();
    hob.runtime.router.react("hob", "🛶", id);
    await settle();
    expect([reacted, fake.texts().slice(1)]).toEqual([[["m-9", "👍"]], ["🛶"]]);
    await add({ kind: "image", prompt: "码头", startedAt: new Date().toISOString(), status: "failed", error: "额度用完了" });
    expect(fake.texts().at(-1)).toContain("图片生成失败：额度用完了");
  });

  const second = (id: string, name: string) => hob.runtime.store.saveAssistant({ ...hob.runtime.store.assistant("hob")!, id, name, primary: false });
  const ASK = (patch: Partial<Approval>): Approval => ({ id: "q-1", assistantId: "dev", title: "订哪一班？", options: [{ key: "A", label: "上午" }, { key: "B", label: "下午" }], status: "pending", source: "router", createdAt: new Date().toISOString(), ...patch });
  /** 说到一半停在那里的模型，放行以后才说完 */
  function held(...first: Parameters<typeof fauxAssistantMessage>[0][]) {
    let go = () => {};
    const gate = new Promise<void>((done) => { go = done; });
    hob.faux.setResponses([...first.map((content) => fauxAssistantMessage(content, { stopReason: "toolUse" })), async (_context: unknown, options?: { signal?: AbortSignal }) => { await Promise.race([gate, new Promise((done) => options?.signal?.addEventListener("abort", done))]); return fauxAssistantMessage("办好了。"); }, ...Array.from({ length: 6 }, () => text("NO_REPLY"))] as never);
    return go;
  }

  it("交给别的助手：交了什么、对方说的、正在做的一步都看得到；那边要问的问到这里来，只问一次；能停，停了能重新转交", async () => {
    const { fake } = await setup(FULL), { runtime } = hob;
    second("dev", "小木");
    held([fauxText("先看一眼目录。"), fauxToolCall("bash", { command: "ls" })]);
    await runtime.delegations.start("hob", "dev", "写一个小游戏\n单个文件就行");
    await waitFor(() => /第 \d 步|正在思考/.test(fake.sent[0]?.text ?? "") && fake.sent[0]!.text.includes("先看一眼目录。"), 15_000);
    expect(fake.sent[0]!.text).toMatch(/交给「小木」\**\n写一个小游戏\n进行中 · 已用 \d+ 秒.*\n先看一眼目录。\n▸ 正在思考…$/);
    expect(labels(fake.sent[0]!)).toContain("停止");

    await runtime.router.presentApproval(ASK({}));
    await waitFor(() => fake.sent.length === 2 && fake.sent[0]!.text.includes("等你处理"));
    expect([fake.sent[1]!.text, labels(fake.sent[1]!)]).toEqual([expect.stringMatching(/小木：[\s\S]*订哪一班？/), ["上午", "下午", "自己写"]]);

    // /tasks、/status 里也有它；停下来只停这一件
    fake.say("/tasks");
    await waitFor(() => fake.sent.length === 3);
    expect([fake.sent[2]!.text, labels(fake.sent[2]!)]).toEqual([expect.stringMatching(/交给「小木」[\s\S]*写一个小游戏[\s\S]*等你处理/), ["停止「小木」"]]);
    fake.press("停止「小木」");
    await waitFor(() => fake.sent[0]!.text.includes("已中断") && !labels(fake.sent[1]!)?.includes("上午"));
    expect(runtime.store.approval("q-1")!.status).toBe("expired");
    await waitFor(() => !runtime.router.isBusy("dev"));
    expect(labels(fake.sent[0]!)).toContain("重新转交");

    const before = fake.sent.length;
    held();
    fake.press("重新转交");
    await waitFor(() => fake.sent.slice(before).some((message) => message.text.includes("写一个小游戏")));
    await waitFor(() => !labels(fake.sent[0]!)?.includes("重新转交"));
    expect(runtime.store.delegations()).toHaveLength(2);
  }, 40_000);

  it("接手的助手派的任务要用户确认的，也问到这里来", async () => {
    const { fake } = await setup(FULL), { runtime } = hob, { store } = runtime;
    second("dev", "小木");
    const delegation = { id: "dg-1", from: "hob", to: "dev", text: "发布小游戏", createdAt: new Date().toISOString(), status: "running" as const, jobIds: [JOB.id], turnFinished: true };
    store.saveDelegation(delegation);
    store.saveJob({ ...JOB, assistantId: "dev", delegationId: "dg-1" });
    await add({ kind: "delegation", delegationId: "dg-1" });
    expect(fake.sent[0]!.text).toMatch(/进行中[\s\S]*查渡轮班次（进行中 · 已用 \d+ 秒 · 2 次操作）\n▸ 搜索 渡轮 时刻表/);
    store.saveApproval(ASK({ source: "job", jobId: JOB.id, title: "发布吗？" }));
    await runtime.router.addItem("dev", { kind: "question", approvalId: "q-1" } as never);
    await waitFor(() => fake.sent.length === 2);
    expect(fake.sent[1]!.text).toMatch(/小木：[\s\S]*发布吗？/);
  }, 20_000);

  it("转交进行中，用户在接手的助手那里说两句别的：这边的消息照样跟着变，做完照样收到结果", async () => {
    const { fake } = await setup(FULL), { runtime } = hob;
    second("dev", "小木");
    let finish = () => {};
    const gate = new Promise<void>((done) => { finish = done; });
    // 两个助手同时在回，谁先谁后不一定：各自看自己收到的是什么
    hob.faux.setResponses([async () => { await gate; return text("海报排好了"); }, ...Array.from({ length: 5 }, () => (context: { messages: unknown[] }) => text(JSON.stringify(context.messages.at(-1)).includes("海报排好了") ? "小木把海报排好了，可以去看。" : "在的"))] as never);
    await runtime.delegations.start("hob", "dev", "排一张海报");
    await waitFor(() => hob.faux.state.callCount === 1 && Boolean(fake.sent[0]?.text.includes("进行中")));
    for (const said of ["在吗", "周三有空吗"]) await runtime.router.send("dev", { text: said });
    await settle();
    expect(fake.sent[0]!.text).toContain("进行中");
    finish();
    await waitFor(() => fake.sent[0]!.text.includes("已完成") && fake.texts().some((said) => said.includes("小木把海报排好了")));
  }, 20_000);

  it("交给群的事：看得到群里谁在做什么，要你定的问过来；底下是停止，不是切换话题", async () => {
    const { fake } = await setup(FULL), { runtime } = hob;
    second("dev", "小木");
    const group = runtime.groups.create({ name: "画室", purpose: "画画", members: ["dev"], ownerId: "dev" } as never), { topic, item } = runtime.groups.handOver(group.id, "做海报", "hob", { text: "周五前要", files: [] });
    await add({ kind: "topic", topicId: topic.id });
    expect([fake.sent[0]!.text, labels(fake.sent[0]!)]).toEqual([expect.stringMatching(/交给群「画室」\**\n做海报\n进行中/), ["停止"]]);
    held();
    void runtime.groups.deliverEvent(topic.id, "dev", "交来一件事", item.id, { workDone: true, userInitiated: false, bypassBusy: false } as never);
    await waitFor(() => fake.sent[0]!.text.includes("▸ 小木：正在思考…"), 15_000);
    runtime.store.saveApproval(ASK({ groupId: topic.id, title: "用哪张底图？" }));
    runtime.groups.appendItem(topic.id, "dev", { kind: "question", approvalId: "q-1" } as never);
    await waitFor(() => fake.sent.length === 2);
    expect(fake.sent[1]!.text).toMatch(/小木：[\s\S]*用哪张底图？/);
    fake.press("停止");
    await waitFor(() => fake.sent[0]!.text.includes("已关闭"));
    expect(runtime.store.group(topic.id)!.closedAt).toBeTruthy();
  }, 30_000);

  it.each([["能改消息的接着改那一条", FULL], ["改不了的只说一次", PLAIN]] as const)("显示不了草稿的地方，等久了说一声还在处理：%s", async (_name, caps) => {
    const { fake } = await setup(caps, {}, 50);
    let finish = () => {};
    const gate = new Promise<void>((done) => { finish = done; });
    hob.faux.setResponses([async () => { await gate; return fauxAssistantMessage("九点有一班。"); }] as never);
    fake.say("几点有船");
    await waitFor(() => fake.sent.length === 1, 15_000);
    expect(fake.sent[0]!.text).toMatch(/仍在处理，发送 \/status 可查看进度，发送 \/stop 可停止。\s+正在思考…/);
    // 那句话看过了再回：先回的话，它会被改成用时
    finish();
    await waitFor(() => fake.sent.length === 2);
    await settle();
    expect(fake.sent[1]!.text).toBe("九点有一班。");
    expect(fake.sent[0]!.text).toMatch(caps === FULL ? /^用时 \d+ 秒$/ : /仍在处理/);
  }, 20_000);

  it("草稿是一条真消息的平台：编号由 Hob 记着交还给它；断了重连，把上次没收尾的拿掉，回复照常发", async () => {
    const calls: [string, string | undefined, string | undefined][] = [];
    const { fake, lineId } = await setup(FULL, { draft: async (id, message, shown) => { calls.push([id, message?.text, shown]); return message && !shown ? { id: `card-${id}` } : undefined; } });
    hob.faux.setResponses([async () => { await sleep(3000); return fauxAssistantMessage("九点有一班。"); }] as never);
    fake.say("几点有船");
    await waitFor(() => calls.length === 1);
    const [[id]] = calls as [[string]];
    await hob.runtime.channels.startLine(lineId);
    await waitFor(() => calls.some(([, words]) => words === undefined));
    expect(calls.find(([, words]) => words === undefined)).toEqual([id, undefined, `card-${id}`]);
    await waitFor(() => fake.sent.length === 1, 10_000);
    await settle();
    expect(fake.sent[0]!.text).toBe("九点有一班。");
    expect(hob.runtime.channels.store.drafts(lineId)).toEqual({});
  }, 20_000);

  it("不刷屏也不留错的：定时任务自己跑的不报；排队的写在等谁；删了的应用不再写运行中；停了回复说明还剩什么；别人转来的先说是什么事", async () => {
    const { fake } = await setup(FULL), { runtime } = hob, { store } = runtime;
    store.saveJob({ ...JOB, id: "t-daily", routineId: "r-1" });
    await add({ kind: "job", jobId: "t-daily" });
    expect(fake.sent).toEqual([]);
    store.saveJob({ ...JOB, id: "t-next", title: "订船票", status: "queued", after: [JOB.id] });
    job();
    await add({ kind: "job", jobId: "t-next" });
    expect(fake.sent[0]!.text).toContain("等「查渡轮班次」");

    let app: object | undefined = { id: "app-1", name: "潮汐表", summary: "", assistantId: "hob", status: "running", running: true };
    vi.spyOn(runtime.apps, "get").mockImplementation(() => app as never);
    vi.spyOn(runtime.apps, "summary").mockImplementation(() => app as never);
    await add({ kind: "app", appId: "app-1" });
    app = undefined;
    runtime.bus.emit({ type: "app_removed", id: "app-1" });
    await waitFor(() => fake.sent[1]!.text.includes("应用已删除"));
    expect(labels(fake.sent[1]!) ?? []).toEqual([]);

    held();
    fake.say("几点有船");
    await waitFor(() => runtime.router.isBusy("hob"));
    fake.say("/stop");
    await waitFor(() => fake.sent.length === 3);
    expect(fake.sent[2]!.text).toBe("已停止当前回复。仍有 3 项在进行，发送 /tasks 可查看和停止。");

    // 自己停的，不再跟一句「回复失败」
    await settle();
    expect(fake.sent).toHaveLength(3);
    second("dev", "小木");
    await add({ kind: "user", text: "帮我查潮汐\n越快越好", from: { assistantId: "dev", name: "小木", delegationId: "dg-9" } });
    await waitFor(() => fake.sent.length === 4);
    expect(fake.sent[3]!.text).toBe("「小木」转来：帮我查潮汐");
  }, 30_000);
});
