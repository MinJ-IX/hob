// 从聊天软件里和助手说话：回复发回去、卡片在聊天里答、断线不丢、命令。平台是假的，Hob 是真的一整套。
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Item } from "../../shared/types.ts";
import type { ChannelCapabilities } from "../src/channels/types.ts";
import { ChannelManager } from "../src/channels/manager.ts";
import { assistantFilesDir } from "../src/config.ts";
import { createApp } from "../src/http.ts";
import { FULL, PLAIN, fakePlatform } from "./channel-fake.ts";
import { call, makeHob, text, waitFor, type MakeHobOptions, type TestHob } from "./helpers.ts";
import { readFileSync } from "./stored-files.ts";

let hob: TestHob;
let push: ReturnType<typeof vi.spyOn>;
afterEach(async () => {
  await hob.runtime.channels.stop();
  hob.close();
  vi.restoreAllMocks();
});

type Fake = ReturnType<typeof fakePlatform>;

async function setup(capabilities: ChannelCapabilities, more?: Parameters<typeof fakePlatform>[1], options: MakeHobOptions = {}): Promise<{ fake: Fake; lineId: string }> {
  const fake = fakePlatform(capabilities, more);
  hob = makeHob({}, { memory: "off", ...options, channels: { platforms: [fake.platform], ...options.channels } });
  push = vi.spyOn(hob.runtime.push, "send");
  const { channels } = hob.runtime;
  await channels.start();
  const { id } = await channels.createLine("fake", { token: "good-token" });
  channels.bindLine(id, { kind: "assistant", assistantId: "hob" });
  fake.say(channels.store.line(id)!.pairing!.code);
  await settle();
  fake.sent.length = 0;
  return { fake, lineId: id };
}

/** 模型说完、收发都办完。 */
async function settle(): Promise<void> {
  for (let round = 0; round < 3; round += 1) {
    await hob.runtime.channels.idle();
    await hob.runtime.router.waitIdle("hob");
    await new Promise((done) => setTimeout(done, 5));
  }
  await hob.runtime.channels.idle();
}

const items = () => hob.runtime.router.items("hob").items;
/** 回一句，顺便记下模型看到的最后一条用户消息。 */
const seen: string[] = [];
const reply = (said: string) => (context: { messages: { role: string; content: unknown }[] }) => {
  seen.push(JSON.stringify(context.messages.findLast((message) => message.role === "user")?.content));
  return fauxAssistantMessage(said);
};

const FORM = [
  "定下来我去订。", "",
  '<card title="订船">',
  '<choice name="when" label="哪一班" options="上午|下午" required />',
  '<input name="phone" label="电话" required />',
  "<button primary submit>订</button>",
  "</card>",
].join("\n");

describe("说话", () => {
  it("回复里的卡片写坏了要重写：前面写好的先发，等的时候一直显示正在输入，写好了再发剩下的", async () => {
    const { fake } = await setup(PLAIN);
    let done = () => {};
    const rewriting = new Promise<void>((resolve) => { done = resolve; }), card = (name: string) => `<card title="浇水"><input name="pots" label="盆数" type="number"/><calc name="${name}" value="{pots*2}"/><stat label="杯数" value="{${name}}"/></card>`;
    hob.faux.setResponses([reply(`算好了。${card("and")}`), async () => { await rewriting; return fauxAssistantMessage(card("cups")); }] as never);
    fake.say("要浇多少水");
    const { typing } = hob.runtime.channels.outbox as unknown as { typing: Map<string, unknown> };
    await waitFor(() => hob.faux.state.callCount === 2);
    await hob.runtime.router.waitIdle("hob");
    await waitFor(() => fake.sent.length === 1);
    expect([typing.size, fake.texts()]).toEqual([1, ["算好了。"]]);
    done();
    await waitFor(() => fake.sent.length > 1);
    expect(fake.texts().slice(1).join("\n")).toContain("杯数");
    expect(typing.size).toBe(0);
  });

  it("回复发回聊天，两边都标出来自哪；模型知道用户在哪说的；网页推送让路。换到网页上说，回复就留在网页，那一句事实也没有了", async () => {
    const { fake } = await setup(FULL);
    hob.faux.setResponses([reply("明早有雾，**晚点**再出发。"), reply("好的")] as never);
    fake.say("明早能骑车吗");
    await settle();
    expect(fake.texts()).toEqual(["明早有雾，**晚点**再出发。"]);
    expect(fake.sent[0]!.chat).toEqual({ chatId: "chat-1" });
    expect(fake.typing.length).toBeGreaterThan(0);
    expect(items().map((item) => [item.kind, item.via])).toEqual([["user", "fake"], ["assistant", "fake"]]);
    expect(seen.at(-1)).toContain("用户在 纸鹤 的私聊里发来这条，你的回复会发到那里。回复里的卡片在那里照样能用");
    expect(await push.mock.results.at(-1)?.value).toEqual({ sent: 0, removed: 0, skipped: "channel" });

    hob.runtime.channels.onWeb({ kind: "assistant", assistantId: "hob" });
    await hob.runtime.router.send("hob", { text: "在网页上问" });
    await settle();
    expect(fake.sent).toHaveLength(1);
    expect(seen.at(-1)).not.toContain("纸鹤");
    expect(items().at(-1)!.via).toBeUndefined();
  });

  it("平台重复推同一条只算一次；别人发的不理；回复某条时带上原话；附件存进来，取不到就说一声", async () => {
    const { fake } = await setup(FULL, { connection: { download: async (ref) => { if (ref === "lost") throw new Error("文件过期了"); return Readable.from([Buffer.from("第一站：码头")]); } } });
    hob.faux.setResponses([text("路线排好了，一共四站。"), text("好"), text("收到")]);
    fake.say("帮我排路线", { messageId: "m1" });
    fake.say("帮我排路线", { messageId: "m1" });
    fake.say("我也要", { from: { userId: "u-2" } });
    await settle();
    expect(items().filter((item) => item.kind === "user")).toHaveLength(1);
    fake.say("第三站换掉", { replyTo: fake.sent[0]!.id });
    await settle();
    expect(items().findLast((item) => item.kind === "user")).toMatchObject({ quote: { itemId: items()[1]!.id, text: "路线排好了，一共四站。" } });
    fake.say("", { files: [{ ref: "route.txt", name: "route.txt" }, { ref: "lost", name: "map.png" }] });
    await settle();
    const [file] = (items().findLast((item) => item.kind === "user") as { files: string[] }).files;
    expect(file).toContain("files/uploads/");
    expect(fake.texts()).toContain("附件接收失败：map.png（文件过期了）");
  });

  it("在哪问就在哪答：群里问的回到群里，连同卡片、文件和答完卡片以后的话；助手自己主动说的只发主人的私聊", async () => {
    const { fake } = await setup(FULL);
    const hall = { chat: { chatId: "hall" }, private: false }, chats = () => fake.sent.map((message) => message.chat.chatId);
    const note = join(hob.home, "files/uploads/plan.txt");
    mkdirSync(dirname(note), { recursive: true });
    writeFileSync(note, "周六上午集合");
    hob.faux.setResponses([call("send_file", { path: note }), reply(FORM), reply("订好了")] as never);
    fake.say("帮大家订船", hall);
    await settle();
    expect(seen.at(-1)).toContain("用户在 纸鹤 的群里发来这条，你的回复会发到那里。");
    expect(fake.sent.some((message) => message.file?.name === "plan.txt")).toBe(true);
    fake.press("上午");
    await settle();
    fake.press("✎ 电话");
    await settle();
    fake.say("555 0100", hall);
    await settle();
    fake.press("订");
    await settle();
    expect(fake.texts().at(-1)).toBe("订好了");
    expect(seen.at(-1)).toContain("纸鹤 的群里发来这条");
    expect(new Set(chats())).toEqual(new Set(["hall"]));

    // 定时、任务做完这些不是用户叫起来的
    fake.sent.length = 0;
    hob.faux.setResponses([reply("体检报告出来了")] as never);
    await hob.runtime.router.event("hob", "定时任务到点了");
    await settle();
    expect(seen.at(-1)).toContain("你的回复会发到用户的 纸鹤 的私聊里。");
    expect([fake.texts(), chats()]).toEqual([["体检报告出来了"], ["chat-1"]]);

    // 正在答群里的，私聊里又来一句：各回各的
    fake.sent.length = 0;
    hob.faux.setResponses([() => { fake.say("私下问"); return fauxAssistantMessage("群里的答案"); }, text("私下的答案")] as never);
    fake.say("群里问", hall);
    await settle();
    expect(fake.sent.map((message) => [message.text, message.chat.chatId])).toEqual([["群里的答案", "hall"], ["私下的答案", "chat-1"]]);
  });

  it("附件太大的不收，收到一半就停，不留半个文件，并说清原因", async () => {
    let given = 0;
    const endless = async function* () { for (const part = Buffer.alloc(1024 * 1024); given < 1000; given += 1) yield part; };
    const { fake } = await setup(FULL, { connection: { download: async () => endless() } });
    const send = async () => { given = 0; fake.say("", { files: [{ ref: "big", name: "big.bin" }] }); await settle(); return [given, fake.texts().at(-1)] as const; };
    const [read, said] = await send();
    expect(read).toBe(100);
    expect(said).toBe("附件接收失败：big.bin（超过 100 MB，请到 Hob 网页上传）");
    expect(items()).toEqual([]);
    expect(readdirSync(assistantFilesDir(hob.home, "hob", "uploads"))).toEqual([]);
  });

  it("没回出来的原因也发过去", async () => {
    const { fake } = await setup(PLAIN);
    hob.faux.setResponses(Array.from({ length: 6 }, () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "400 余额不足" })));
    fake.say("在吗");
    await settle();
    expect(fake.texts()).toHaveLength(1);
    expect(fake.texts()[0]).toContain("回复失败：");
    expect(fake.texts()[0]).toContain("余额不足");
  });
});

describe("断线", () => {
  it("发不出去的存着，重启以后也接着发，已经发出去的那几条不重发；这期间推送照常", async () => {
    const { fake, lineId } = await setup(PLAIN);
    const long = Array.from({ length: 12 }, (_, index) => `第 ${index + 1} 站：沿河走到下一座桥，看看水位牌。`).join("\n\n");
    hob.faux.setResponses([text(long), text("第二条")]);
    const send = fake.line;
    fake.say("说说路线");
    await waitFor(() => fake.sent.length > 0);
    fake.broken = "网络断了 good-token";
    send.status({ state: "error", detail: "网络断了 good-token" });
    await settle();
    const before = fake.sent.length, waiting = hob.runtime.channels.lineView(lineId);
    expect(waiting).toMatchObject({ status: { state: "error", detail: "网络断了 [已隐藏]" } });
    fake.say("再来一条");
    await settle();
    expect(hob.runtime.channels.lineView(lineId).waiting).toBeGreaterThan(0);
    expect((await push.mock.results.at(-1)?.value).skipped).not.toBe("channel");

    // 换一个进程：同一份数据重新开
    await hob.runtime.channels.stop();
    fake.broken = undefined;
    const again = new ChannelManager(hob.runtime, { platforms: [fake.platform] });
    await again.start();
    await again.idle();
    const all = fake.texts();
    expect(all.length).toBeGreaterThan(before);
    expect(new Set(all).size).toBe(all.length);
    expect(all.join("\n")).toContain("第 12 站");
    expect(all.at(-1)).toBe("第二条");
    expect(again.lineView(lineId).waiting).toBeUndefined();
    await again.stop();
  });

  it("连着但这一条发不出去：隔一会儿再试，先补一条推送；试完了留着，用户再开口时发，还不行就停下并记住原因；在网页上看过的不再补发", async () => {
    let now = Date.now();
    const { fake, lineId } = await setup(PLAIN, {}, { channels: { now: () => now } });
    fake.broken = "消息太长";
    hob.faux.setResponses([text("水位正常"), text("又一条"), text("第三条")]);
    fake.say("看看水位");
    await settle();
    expect(push).toHaveBeenLastCalledWith({ title: "Hob", body: "水位正常", url: "/?a=hob" }, "assistant:hob");
    expect(hob.runtime.channels.lineView(lineId).waiting).toBe(1);
    for (let round = 0; round < 8; round += 1) {
      now += 4 * 3600_000;
      hob.runtime.channels.queue(lineId, () => hob.runtime.channels.outbox.deliver(lineId));
      await hob.runtime.channels.idle();
    }
    // 重新连上不算，要等他开口
    fake.line.status({ state: "connecting" });
    fake.line.status({ state: "online" });
    await settle();
    expect(hob.runtime.channels.lineView(lineId).waiting).toBe(1);
    fake.broken = undefined;
    fake.say("在吗");
    await waitFor(() => fake.sent.length === 2);
    expect(fake.texts()).toEqual(["又一条", expect.stringMatching(/^\d+\/\d+ \d\d:\d\d\n水位正常$/)]);
    expect(hob.runtime.channels.lineView(lineId).waiting).toBeUndefined();
    fake.sent.length = 0;

    fake.broken = "消息太长";
    fake.say("再看看");
    await settle();
    hob.runtime.channels.outbox.seenOnWeb({ kind: "assistant", assistantId: "hob" });
    fake.broken = undefined;
    fake.line.status({ state: "connecting" });
    fake.line.status({ state: "online" });
    await settle();
    expect(fake.sent).toEqual([]);
  });

  it("用户开口时补发还是不行：不再试，记下原因", async () => {
    let now = Date.now();
    const { fake, lineId } = await setup(PLAIN, {}, { channels: { now: () => now } });
    fake.broken = "消息太长";
    hob.faux.setResponses([text("水位正常")]);
    fake.say("看看水位");
    await settle();
    for (let round = 0; round < 8; round += 1) {
      now += 4 * 3600_000;
      hob.runtime.channels.queue(lineId, () => hob.runtime.channels.outbox.deliver(lineId));
      await hob.runtime.channels.idle();
    }
    fake.say("/help");
    await waitFor(() => !hob.runtime.channels.lineView(lineId).waiting);
    expect(readFileSync(`${hob.home}/system/channel-posts.json`, "utf8")).toContain('"failed": "消息太长"');
  });

  it("平台只让机器人回话、条数有限：攒下的不去撞，不算失败；用户开口先回他，再补以前的，几条文字并成一条、写明原来的时间，剩下的下次接着来，一条不丢", async () => {
    let now = Date.now();
    const { fake, lineId } = await setup({ maxText: 300, images: true, files: true }, {}, { channels: { now: () => now } });
    const { channels } = hob.runtime, node = { kind: "assistant" as const, assistantId: "hob" }, line = channels.store.line(lineId)!;
    const path = `${hob.home}/assistants/hob/work/记录.txt`;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "水位 1.2");
    const old = ["甲", "乙", "丙", "附件一", "丁", "戊", "附件二", "己", "庚"];
    fake.quota = 0;
    for (const [index, name] of old.entries()) {
      const base = { id: `old-${index}`, at: new Date(now + index).toISOString() };
      channels.outbox.repeat(line, node, (name.startsWith("附件") ? { ...base, kind: "file", name: `${name}.txt`, path, size: 9 } : { ...base, kind: "assistant", text: `${name}站水位正常。` }) as Item);
    }
    await settle();
    expect(channels.lineView(lineId)).toMatchObject({ waiting: 9, waitingFor: "你先说句话", status: { state: "online" } });
    // 每一条都补了推送：用户没有干等
    expect(push).toHaveBeenCalledTimes(9);

    now += 8 * 3600_000;
    fake.quota = 4;
    hob.faux.setResponses([text("今天两件事。"), text("没有了。")]);
    fake.say("今天有什么事");
    await waitFor(() => fake.sent.length === 4);
    await settle();
    const what = () => fake.sent.map((message) => message.file?.name ?? message.text.replace(/^\d+\/\d+ \d\d:\d\d\n/gm, ""));
    expect(what()).toEqual(["今天两件事。", "甲站水位正常。\n\n乙站水位正常。\n\n丙站水位正常。", expect.stringMatching(/^\d+\/\d+ \d\d:\d\d$/), "附件一.txt"]);
    expect(fake.sent[1]!.text).toMatch(/^\d+\/\d+ \d\d:\d\d\n甲站/);
    expect(channels.lineView(lineId).waiting).toBe(5);

    // 过多久、重新连上都不会把留着的耗掉
    for (let round = 0; round < 10; round += 1) {
      now += 4 * 3600_000;
      channels.queue(lineId, () => channels.outbox.deliver(lineId, true));
      await channels.idle();
    }
    expect(channels.lineView(lineId).waiting).toBe(5);

    fake.quota = 10;
    fake.say("还有吗");
    await waitFor(() => !channels.lineView(lineId).waiting);
    expect(what().slice(4)).toEqual(["没有了。", "丁站水位正常。\n\n戊站水位正常。", expect.any(String), "附件二.txt", "己站水位正常。\n\n庚站水位正常。"]);
  });
});

describe("边写边显示", () => {
  const SLOW = { tokensPerSecond: 60 }, para = (name: string) => `${name}：${"潮水退了再走。".repeat(12)}`;
  const LONG = [para("第一"), para("第二"), para("第三"), para("第四"), para("第五"), para("第六")].join("\n\n");

  it("能显示草稿的平台：同一个草稿越来越长，写完换成正式的一条；卡片没写完不露出标签", async () => {
    const drafts: [string, string][] = [];
    const { fake } = await setup(FULL, { connection: { draft: async (id, message) => { if (!message!.text.startsWith("正在思考")) drafts.push([id, message!.text]); } } }, SLOW);
    const text = `${para("第一")}\n\n${para("第二")}\n\n${FORM}`;
    hob.faux.setResponses([reply(text)] as never);
    fake.say("怎么走");
    await waitFor(() => fake.sent.length > 1);
    expect(drafts.length).toBeGreaterThan(1);
    expect(new Set(drafts.map(([id]) => id)).size).toBe(1);
    drafts.forEach(([, words], index) => { expect(words).not.toMatch(/<|options|undefined/); expect(words.length).toBeGreaterThanOrEqual(drafts[index - 1]?.[1].length ?? 1); });
    expect(text).toContain(drafts[0]![1]);
    expect(fake.sent[0]).toMatchObject({ draft: drafts[0]![0], text: `${para("第一")}\n\n${para("第二")}\n\n定下来我去订。` });
    expect(fake.sent[1]!.draft).toBeUndefined();
    expect(fake.sent[1]!.buttons).toBeTruthy();
  }, 20_000);

  it.each([["没有草稿", undefined], ["这个聊天里显示不了", async () => false as const], ["显示的时候出错", async () => { throw new Error("草稿发不出去"); }]])("%s：写完几段先发几段，不重不漏，一条回复最多提前发三次", async (_name, draft) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { fake, lineId } = await setup(FULL, draft ? { connection: { draft } } : {}, SLOW);
    hob.faux.setResponses([reply(LONG)] as never);
    fake.say("说详细点");
    await waitFor(() => fake.sent.length > 0);
    expect(items().at(-1)).toMatchObject({ kind: "user" });
    await hob.runtime.router.waitIdle("hob");
    await settle();
    expect(fake.texts().join("\n\n")).toBe(LONG);
    expect(fake.sent.length).toBeGreaterThan(1);
    expect(fake.sent.length).toBeLessThanOrEqual(4);
    expect(hob.runtime.channels.store.waiting(lineId)).toEqual([]);
    // 引用提前发出去的那一条，也知道说的是哪条回复
    expect(hob.runtime.channels.store.postByMessage(lineId, fake.sent[0]!.id)).toBe(hob.runtime.channels.store.postByMessage(lineId, fake.sent.at(-1)!.id));
  }, 20_000);

  it("助手自己开口的不边写边显示：写到最后可能决定不说", async () => {
    const drafts: string[] = [], { fake } = await setup(FULL, { connection: { draft: async (_id, message) => { drafts.push(message!.text); } } }, SLOW);
    hob.faux.setResponses([reply(`${para("想了想")}\n\nNO_REPLY`)] as never);
    await hob.runtime.router.event("hob", "定时任务到点了");
    await settle();
    expect([drafts, fake.sent]).toEqual([[], []]);
  }, 20_000);
});

describe("一条线路拖不垮别人", () => {
  it("排不了版的内容退成纯文字，发一次就好，不会一直重试；一条回复最多画十几张图，多的写成文字", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { fake, lineId } = await setup(FULL), { channels, store } = hob.runtime, line = channels.store.line(lineId)!;
    const at = new Date().toISOString();
    store.saveCard({ id: "bad", owner: { assistantId: "hob" }, status: "open", createdAt: at, card: { header: { title: "坏卡片" } } } as never);
    channels.outbox.repeat(line, { kind: "assistant", assistantId: "hob" }, { kind: "card", id: "i-bad", at, cardId: "bad" });
    await settle();
    expect(fake.texts()).toEqual(["有新消息"]);
    expect(channels.store.waiting(lineId)).toEqual([]);
    fake.sent.length = 0;
    channels.outbox.repeat(line, { kind: "assistant", assistantId: "hob" }, { kind: "assistant", id: "i-many", at, text: Array.from({ length: 20 }, (_, index) => `<card title="第 ${index} 天"><text>晴</text></card>`).join("\n\n") } as Item);
    await settle();
    expect(fake.sent.filter((message) => message.file)).toHaveLength(12);
    expect(fake.texts().join("")).toContain("第 19 天");
  }, 30_000);

  it("一下子推来太多：排不下的不收，线路上写明；处理完接着能用", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { fake, lineId } = await setup(FULL), { channels } = hob.runtime, receive = vi.spyOn(channels.inbox, "receive");
    for (let index = 0; index < 20_000; index += 1) fake.say("在吗".repeat(100), { from: { userId: "stranger" } });
    fake.say("字".repeat(3_000_000));
    await settle();
    expect(receive.mock.calls.length).toBeLessThan(5000);
    expect(channels.lineView(lineId).status.notes).toEqual(["短时间内消息过多，部分消息未接收。"]);
    hob.faux.setResponses([text("在的")]);
    fake.say("还在吗");
    await settle();
    expect(fake.texts()).toEqual(["在的"]);
  }, 30_000);
});

describe("在聊天里答卡片", () => {
  it("有按钮的平台：选项点一下，要打字的问一句，改的都是原来那条；没填全提示；交上去以后模型收到，按钮收起来", async () => {
    const { fake } = await setup(FULL);
    hob.faux.setResponses([text(FORM), reply("订好了，下午两点码头见。")] as never);
    fake.say("帮我订船");
    await settle();
    expect(fake.sent).toHaveLength(2);
    const card = fake.sent[1]!, labels = () => card.buttons?.flat().map((button) => button.label);
    expect(labels()).toEqual(["上午", "下午", "✎ 电话", "订"]);
    fake.press("下午");
    await settle();
    expect(labels()).toEqual(["上午", "✓ 下午", "✎ 电话", "订"]);
    fake.press("订");
    await settle();
    expect(fake.notices.at(-1)).toBe("尚未填写：电话");
    fake.press("✎ 电话");
    await settle();
    expect(fake.sent.at(-1)!.text).toContain("请发送「电话」。");
    // 改主意了，取消以后这句话照常给助手；再点一次才真的填
    fake.press("取消");
    fake.press("✎ 电话");
    await settle();
    fake.say("555 0100");
    await settle();
    expect(labels()).toEqual(["上午", "✓ 下午", "✎ 电话：555 0100", "订"]);
    fake.press("订");
    await settle();
    expect(card.buttons).toBeUndefined();
    expect(card.text).toContain("下午");
    expect(seen.at(-1)).toContain("555 0100");
    expect(fake.sent.at(-1)!.text).toBe("订好了，下午两点码头见。");
    expect(items().filter((item) => item.kind === "user")).toHaveLength(1);
    // 老消息上的按钮再按，说清楚
    card.buttons = [[{ label: "订", token: `${items().flatMap((item) => ("cards" in item && item.cards) || []).find(Boolean)}.a0` }]];
    fake.press("订");
    await settle();
    expect(fake.notices.at(-1)).toBe("该卡片已提交。");
  });

  it("只有文字的平台：提问回复编号；自己写一句也算答案", async () => {
    const { fake } = await setup(PLAIN);
    const ask = (title: string) => call("ask_user", { title, options: [{ label: "早上" }, { label: "晚上" }] });
    hob.faux.setResponses([ask("什么时候浇花？"), ask("浇多少？"), reply("记下了"), text("不客气")] as never);
    fake.say("帮我安排浇花");
    await settle();
    expect(fake.sent[0]!.text).toMatch(/什么时候浇花？[\s\S]*1\. 早上[\s\S]*2\. 晚上/);
    fake.say("2");
    await settle();
    const [first] = hob.runtime.store.approvals();
    expect(first).toMatchObject({ status: "answered", chosen: "B" });
    // 接着又问一件：这回直接写自己的想法
    await waitFor(() => fake.sent.at(-1)!.text.includes("浇多少？"));
    fake.say("半桶就够");
    await settle();
    expect(hob.runtime.store.approvals().at(-1)).toMatchObject({ status: "answered", answerText: "半桶就够" });
    await waitFor(() => fake.texts().includes("记下了"));
    expect(seen.at(-1)).toContain("半桶就够");
    expect(items().filter((item) => item.kind === "user")).toHaveLength(1);
    fake.say("谢谢");
    await settle();
    expect(items().filter((item) => item.kind === "user")).toHaveLength(2);
  });

  it("在网页上答的，聊天里那条也变成答好的样子；之后的回复留在网页", async () => {
    const { fake } = await setup(FULL);
    hob.faux.setResponses([call("ask_user", { title: "先修哪一段？", questions: [{ title: "从哪边开始", options: [{ label: "东边" }, { label: "西边" }] }] }), text("开工")]);
    fake.say("修栅栏");
    await settle();
    const [question] = hob.runtime.store.approvals(), app = createApp(hob.runtime, { home: hob.home });
    const cookie = (await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) })).headers.get("set-cookie")!.split(";")[0]!;
    const sent = fake.sent.length;
    const answer = await app.request(`/api/approvals/${question!.id}`, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify({ answers: [{ key: "B" }] }) });
    expect([answer.status, await answer.text()]).toEqual([200, expect.any(String)]);
    await settle();
    expect(fake.sent[0]).toMatchObject({ text: expect.stringContaining("西边"), buttons: undefined });
    await waitFor(() => items().some((item) => item.kind === "assistant" && item.text === "开工"));
    await settle();
    expect(fake.sent).toHaveLength(sent);
  });
});

describe("命令", () => {
  it("不进对话。选单点一下就换，原消息上勾跟着动；老消息上的按钮指的还是当时那一项", async () => {
    const { fake } = await setup(FULL, {}, { models: [{ id: "swift-1", reasoning: true }, { id: "deep-2", reasoning: true }], settings: { models: { roster: [{ ref: "hob-faux/swift-1", note: "" }, { ref: "hob-faux/deep-2", note: "" }], conversation: { ref: "hob-faux/swift-1", thinking: "low" }, work: { ref: "hob-faux/swift-1", thinking: "low" } } } as MakeHobOptions["settings"] });
    fake.say("/help");
    fake.say("/status@纸鹤机器人");
    fake.say("/model");
    await settle();
    expect(fake.sent[0]!.text).toContain("/model");
    expect(fake.sent[1]!.text).toContain("swift-1，思考：低");
    const menu = fake.sent[2]!, labels = () => menu.buttons?.flat().map((button) => button.label);
    expect(labels()).toEqual(["✓ swift-1", "deep-2"]);
    fake.press("deep-2");
    await settle();
    expect(labels()).toEqual(["swift-1", "✓ deep-2"]);
    expect(hob.runtime.store.assistant("hob")!.models?.conversation?.ref).toBe("hob-faux/deep-2");
    fake.say("/model swift 高");
    fake.say("/think 没有这档");
    await settle();
    expect(fake.sent.at(-2)!.text).toBe("已切换为 swift-1，思考：高。");
    expect(fake.sent.at(-1)!.text).toBe("没有该思考档。发送 /think 查看可用的思考档。");
    fake.say("/tasks");
    fake.say("/usage");
    fake.say("/stop");
    fake.say("/new 周末");
    await settle();
    expect(fake.texts().slice(-4)).toEqual(["当前没有进行中的事项。", expect.stringContaining("近 7 天："), "当前没有进行中的回复。", "该对话不支持话题。"]);
    expect(items()).toEqual([]);
    // 不认识的照普通消息
    hob.faux.setResponses([text("这是路径")]);
    fake.say("/etc/hosts 是什么");
    await settle();
    expect(fake.sent.at(-1)!.text).toBe("这是路径");
  });

  it("只有文字的平台：选单回复编号", async () => {
    const { fake } = await setup(PLAIN, {}, { models: [{ id: "swift-1" }, { id: "deep-2" }], settings: { models: { roster: [{ ref: "hob-faux/swift-1", note: "" }, { ref: "hob-faux/deep-2", note: "" }], conversation: { ref: "hob-faux/swift-1", thinking: "off" }, work: { ref: "hob-faux/swift-1", thinking: "off" } } } as MakeHobOptions["settings"] });
    fake.say("/model");
    await settle();
    fake.say("2");
    await settle();
    expect(fake.texts().at(-1)).toBe("已选：deep-2");
    expect(hob.runtime.store.assistant("hob")!.models?.conversation?.ref).toBe("hob-faux/deep-2");
    expect(items()).toEqual([]);
  });
});

it("掉线一阵还没好：推送一次", async () => {
  const { fake } = await setup(FULL, {}, { channels: { downNoticeMs: 20 } });
  push.mockClear();
  fake.line.status({ state: "error", detail: "登录失效了" });
  fake.line.status({ state: "error", detail: "登录失效了" });
  await new Promise((done) => setTimeout(done, 80));
  expect(push.mock.calls).toEqual([[{ title: "纸鹤 连接已断开", body: "登录失效了", url: "/#/settings/channels" }]]);
});
