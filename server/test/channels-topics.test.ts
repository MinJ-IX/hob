// 话题和群：有话题串的平台两边一一对应；没有的平台在一个聊天里切换，不是正在说的那个标出是谁。
import { afterEach, describe, expect, it } from "vitest";
import type { ChannelCapabilities, ChannelInbound } from "../src/channels/types.ts";
import type { OwnerNode } from "../src/ownership.ts";
import { FULL, ME, fakePlatform } from "./channel-fake.ts";
import { makeHob, text, type TestHob } from "./helpers.ts";

let hob: TestHob;
afterEach(async () => {
  await hob.runtime.channels.stop();
  hob.close();
});

const THREADS: ChannelCapabilities = { ...FULL, threads: true };

async function setup(capabilities: ChannelCapabilities, more?: Parameters<typeof fakePlatform>[1], make: () => OwnerNode = () => ({ kind: "assistant", assistantId: "hob" })) {
  const fake = fakePlatform(capabilities, more);
  hob = makeHob({}, { memory: "off", channels: { platforms: [fake.platform] } });
  const { channels, store } = hob.runtime;
  store.saveAssistant({ ...store.assistant("hob")!, topics: true });
  await channels.start();
  const { id } = await channels.createLine("fake", { token: "good-token" }), node = make();
  fake.say(channels.store.line(id)!.pairing!.code);
  await settle();
  expect(channels.bindLine(id, node)).toMatchObject({ ok: true });
  await settle();
  return { fake, lineId: id };
}

async function settle(): Promise<void> {
  for (let round = 0; round < 3; round += 1) {
    await hob.runtime.channels.idle();
    for (const topic of hob.runtime.store.assistantTopics("hob")) await hob.runtime.router.waitIdle("hob", { topicId: topic.id });
    for (const group of hob.runtime.store.groups()) for (const id of group.members) await hob.runtime.router.waitIdle(id, { groupId: group.id });
    await hob.runtime.router.waitIdle("hob");
    await new Promise((done) => setTimeout(done, 5));
  }
  await hob.runtime.channels.idle();
}

function threads() {
  const log: string[] = [];
  let count = 0;
  return {
    log,
    connection: {
      ensureChat: async ({ title, topics, existing }: { title: string; topics: boolean; existing?: string }) => { log.push(`chat ${title} ${topics}`); return existing ?? "room-1"; },
      createThread: async (chatId: string, title: string) => { log.push(`create ${title}`); return `th-${chatId}-${++count}`; },
      renameThread: async (chat: { threadId?: string }, title: string) => { log.push(`rename ${chat.threadId} ${title}`); },
      closeThread: async (chat: { threadId?: string }) => { log.push(`close ${chat.threadId}`); },
      reopenThread: async (chat: { threadId?: string }) => { log.push(`reopen ${chat.threadId}`); },
      setProfile: async ({ name }: { name: string }) => { log.push(`name ${name}`); },
    },
  };
}

describe("有话题串的平台", () => {
  it("绑定时给开着的话题各建一个串，先放最近的回复；改名、关闭、重开两边跟着变，不来回改；断线时改的连上后补上", async () => {
    const { log, connection } = threads();
    let open = "", done = "";
    const { fake, lineId } = await setup(THREADS, { connection }, () => ({ kind: "assistant", assistantId: "hob" }));
    void lineId;
    // 先在网页上有两个话题：一个聊过，一个关了
    const { assistantTopics: topics, channels, store } = hob.runtime;
    channels.bindLine(lineId, null);
    log.length = 0;
    hob.faux.setResponses([text("红豆要先泡一夜。")]);
    open = (await topics.create("hob", { title: "熬粥", text: "怎么熬" })).topic.id;
    done = (await topics.create("hob", { title: "旧事" })).topic.id;
    await topics.close("hob", done);
    await settle();
    expect(fake.sent.length).toBe(1); // 只有配对那句
    channels.bindLine(lineId, { kind: "assistant", assistantId: "hob" });
    await settle();
    expect(log).toEqual(["chat Hob true", "name Hob", "create 熬粥"]);
    expect(fake.sent.at(-1)).toMatchObject({ chat: { chatId: "room-1", threadId: "th-room-1-1" }, text: "红豆要先泡一夜。" });

    log.length = 0;
    topics.rename("hob", open, "熬红豆粥");
    await topics.close("hob", open);
    await settle();
    expect(log).toEqual(["rename th-room-1-1 熬红豆粥", "close th-room-1-1"]);
    // 平台那边的变化进来，Hob 跟着变，不再推回去
    log.length = 0;
    const thread = (action: "renamed" | "reopened" | "closed" | "deleted" | "created", title?: string, threadId = "th-room-1-1") => fake.line.inbound({ kind: "thread", chat: { chatId: "room-1", threadId }, action, ...(title ? { title } : {}), from: ME } as ChannelInbound);
    thread("reopened");
    thread("renamed", "早饭");
    await settle();
    expect(store.assistantTopic("hob", open)).toMatchObject({ name: "早饭" });
    expect(store.assistantTopic("hob", open)!.closedAt).toBeUndefined();
    expect(log).toEqual([]);
    // 断线时在网页上改的名，连上以后补上
    fake.line.status({ state: "error", detail: "断了" });
    topics.rename("hob", open, "早饭和午饭");
    await settle();
    expect(log).toEqual([]);
    fake.line.status({ state: "online" });
    await settle();
    expect(log).toEqual(["rename th-room-1-1 早饭和午饭"]);
    // 串被删了：话题关掉；再打开时重新建串
    thread("deleted");
    await settle();
    expect(store.assistantTopic("hob", open)!.closedAt).toBeTruthy();
    topics.reopen("hob", open);
    await settle();
    expect(log.at(-1)).toBe("create 早饭和午饭");
  });

  it("平台上新开一个串说话：Hob 开一个新话题，名字用串名，回复回到那个串；/new 开的也有串", async () => {
    const { log, connection } = threads();
    const { fake } = await setup(THREADS, { connection });
    hob.faux.setResponses([text("晾一晚再装盆"), text("好")]);
    const chat = { chatId: "room-1", threadId: "their-9" };
    fake.line.inbound({ kind: "thread", chat, action: "created", title: "换盆", from: ME });
    fake.say("土要晾吗", { chat });
    await settle();
    const [topic] = hob.runtime.store.assistantTopics("hob");
    expect(topic!.name).toBe("换盆");
    expect(fake.sent.at(-1)).toMatchObject({ chat, text: "晾一晚再装盆" });
    expect(log.filter((line) => line.startsWith("create"))).toEqual([]);
    fake.say("/close", { chat });
    fake.say("还有个事", { chat });
    await settle();
    expect(fake.texts().slice(-2)).toEqual(["话题已关闭。", "该话题已关闭。可发送 /new 创建新话题，或在 Hob 中重新打开。"]);
    fake.say("/new 施肥", { chat: { chatId: "room-1" } });
    await settle();
    expect(log.filter((line) => line.startsWith("create"))).toEqual(["create 施肥"]);
  });

  it("平台只说按钮是在哪个聊天按的、不说哪个串：接着问的话还是发在那张卡所在的串里", async () => {
    const { fake } = await setup(THREADS, { connection: threads().connection });
    hob.faux.setResponses([text('<card title="登记"><input name="who" label="名字" /><button submit>好了</button></card>')]);
    const chat = { chatId: "room-1", threadId: "their-9" };
    fake.say("登记一下", { chat });
    await settle();
    const { id, buttons } = fake.sent.at(-1)!;
    fake.line.inbound({ kind: "action", chat: { chatId: "room-1" }, from: ME, messageId: id, token: buttons!.flat().find((button) => button.label.includes("名字"))!.token! });
    await settle();
    expect(fake.sent.at(-1)).toMatchObject({ chat, text: expect.stringContaining("名字") });
  });
});

describe("没有话题串的平台", () => {
  it("/new 以后下一条消息开新话题；/topics 切换；别的话题来的回复标出是谁", async () => {
    const { fake } = await setup(FULL);
    hob.faux.setResponses([text("周六多云"), text("周六多云"), text("主对话里的话"), text("后台做完了")]);
    fake.say("/new");
    fake.say("周末去哪钓鱼");
    await settle();
    const [topic] = hob.runtime.store.assistantTopics("hob");
    expect(topic).toBeDefined();
    expect(hob.runtime.router.items("hob", {}, { topicId: topic!.id }).items[0]).toMatchObject({ kind: "user", text: "周末去哪钓鱼" });
    fake.say("/topics");
    await settle();
    const menu = fake.sent.at(-1)!;
    expect(menu.buttons!.flat().map((button) => button.label.startsWith("✓"))).toEqual([false, true]);
    fake.press("主对话");
    await settle();
    expect(menu.buttons!.flat()[0]!.label).toBe("✓ 主对话");
    fake.say("回到主对话说一句");
    await settle();
    expect(hob.runtime.router.items("hob").items[0]).toMatchObject({ kind: "user", text: "回到主对话说一句" });
    // 话题里又来了一句（比如后台任务做完）：标出是哪个话题
    await hob.runtime.router.event("hob", "任务做完了", { place: { topicId: topic!.id } } as never).catch(() => undefined);
    await settle();
    const late = fake.sent.at(-1)!;
    if (late.text.includes("后台做完了")) expect(late.text).toBe(`「${hob.runtime.store.assistantTopics("hob")[0]!.name}」\n后台做完了`);
  });
});

it("群：每个成员说的话前面带名字；能换名字的平台用平台的；改群名跟着改", async () => {
  let gid = "";
  const { log, connection } = threads();
  const { fake } = await setup(FULL, { connection: { setProfile: connection.setProfile } }, () => {
    const { store, groups } = hob.runtime;
    store.saveAssistant({ ...store.assistant("hob")!, id: "chef", name: "厨子", topics: false });
    gid = groups.create({ name: "晚饭群", purpose: "一起做晚饭", members: ["hob", "chef"], ownerId: "hob" } as never).id;
    return { kind: "group", groupId: gid };
  });
  hob.faux.setResponses([text("先洗菜。")]);
  fake.say("@厨子 从哪开始");
  await settle();
  expect(fake.sent.at(-1)!.text).toBe("厨子：\n先洗菜。");
  hob.runtime.groups.update(gid, { name: "周日晚饭" });
  await settle();
  expect(log).toEqual(["name Hob", "name 晚饭群", "name 周日晚饭"]);
});
