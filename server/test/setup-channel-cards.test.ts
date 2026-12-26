// 主助手在对话里帮用户接聊天渠道：填令牌或扫码在卡上做，接好了卡自己收尾；凭据不经过模型。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CardRecord, ChannelSetup } from "../../shared/types.ts";
import { answerCard } from "../src/actions.ts";
import { publicCardRecord } from "../src/cards.ts";
import { recordCard } from "../src/channels/cards.ts";
import { cardDrafts } from "../src/channels/content.ts";
import type { ChannelLoginStep } from "../src/channels/types.ts";
import { createApp } from "../src/http.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { checkContext } from "./channel-check.ts";
import { FULL, ME, fakePlatform } from "./channel-fake.ts";
import { makeHob, type TestHob } from "./helpers.ts";

let hob: TestHob, told: string[], said: string[], later: number;
afterEach(async () => {
  await hob.runtime.channels.stop();
  await hob.runtime.plugins.close();
  hob.close();
  vi.restoreAllMocks();
});
beforeEach(() => { told = []; said = []; later = 0; });

async function setup(more?: Parameters<typeof fakePlatform>[1]) {
  const fake = fakePlatform(FULL, more);
  hob = makeHob({}, { memory: "off", channels: { platforms: [fake.platform], now: () => Date.now() + later } });
  vi.spyOn(hob.runtime.router, "deliverCardAnswer").mockImplementation(async (id) => { told.push(hob.runtime.store.card(id)!.pendingDelivery!.text); });
  await hob.runtime.channels.start();
  const { store } = hob.runtime;
  store.saveAssistant({ ...store.assistant("hob")!, id: "chef", name: "厨子", primary: false, topics: true });
  const app = createApp(hob.runtime, { home: hob.home });
  const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await app.request(path, { method, headers: { "content-type": "application/json", cookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as any };
  };
  return { fake, api };
}

const use = async (name: string, params: object) => {
  const tool = buildRouterTools(hob.runtime, "hob").find((item) => item.name === name)!;
  const result = await tool.execute("t", params as never, undefined as never, undefined as never, undefined as never) as { content: { text: string }[]; terminate?: boolean };
  const text = result.content.map((part) => part.text).join("");
  said.push(text);
  return { text, end: result.terminate === true };
};
const cards = (): CardRecord[] => hob.runtime.store.cards();
const openCard = () => cards().find(({ status }) => status === "open")!;
const setupOf = (id: string) => hob.runtime.store.card(id)!.setup as ChannelSetup;
const press = (card: CardRecord, kind: string) => answerCard(hob.runtime, card.id, { action: { kind } });
const lines = () => hob.runtime.channels.store.lines();
const idle = () => hob.runtime.channels.idle();

it("填令牌、配对，卡自己完成并告诉助手；凭据不进卡片、回话和工具返回；聊天里只给「打开 Hob」", async () => {
  const { fake, api } = await setup();
  expect((await use("connect_channel", { platform: "纸鹤" })).end).toBe(true);
  const card = openCard();
  expect(card.setup).toMatchObject({ kind: "channel", platform: "fake", platformName: "纸鹤", node: { kind: "assistant", assistantId: "hob" } });
  const chat = recordCard(publicCardRecord(card) as CardRecord);
  expect(chat.login).toBe(true);
  const drafts = JSON.stringify(await cardDrafts(chat, checkContext(FULL, true)));
  expect(drafts).toContain("打开 Hob");
  expect(drafts).not.toContain("取消");

  const made = await api("POST", "/api/channels", { card: card.id, platform: "nope", values: { token: "good-token" } });
  expect(made.status).toBe(201);
  const { id } = made.body.line;
  expect(setupOf(card.id).line).toBe(id);
  expect(made.body.line.node).toEqual({ kind: "assistant", assistantId: "hob" });
  expect(told).toEqual([]);
  expect((await api("POST", "/api/channels", { card: card.id, values: { token: "good-token" } })).status).toBe(409);
  expect(lines()).toHaveLength(1);

  fake.say(lines()[0]!.pairing!.code);
  await idle();
  await vi.waitFor(() => expect(told).toHaveLength(1));
  expect(told[0]).toContain(`纸鹤接好了：机器人 纸鹤机器人（线路 ${id}），接着「`);
  expect(setupOf(card.id)).toMatchObject({ outcome: "joined", botName: "纸鹤机器人" });
  expect(JSON.stringify([cards(), told, said])).not.toContain("good-token");
  hob.runtime.channels.changed();
  expect(told).toHaveLength(1);
});

it("扫码平台：同一张卡只有一次登录，过了 10 分钟要重新开始；登好直接完成", async () => {
  const steps: ChannelLoginStep[] = [];
  let started = 0, cancelled = 0;
  const login = {
    start: async () => { started += 1; return { sessionId: `p-${started}`, step: { kind: "qr" as const, qrUrl: "https://login.example/abc" } }; },
    poll: async () => steps.shift() ?? { kind: "qr" as const, qrUrl: "https://login.example/abc" },
    cancel: async () => { cancelled += 1; },
  };
  const { api } = await setup({ platform: { login, config: [] } });
  await use("connect_channel", { platform: "fake" });
  const card = openCard().id, start = (more: object = {}) => api("POST", "/api/channels/login/start", { card, ...more });
  const [a, b] = await Promise.all([start(), start()]);
  expect(a.body.sessionId).toBe(b.body.sessionId);
  expect((await start()).body).toEqual(a.body);
  expect(started).toBe(1);

  await api("POST", `/api/channels/login/${a.body.sessionId}/cancel`);
  later = 11 * 60_000;
  expect(await start()).toEqual({ status: 410, body: { error: "二维码已过期，请点击「重新开始」。" } });
  const fresh = await start({ again: true });
  expect(fresh.body.sessionId).not.toBe(a.body.sessionId);
  expect((await start({ again: true })).body.sessionId).not.toBe(fresh.body.sessionId);
  expect([started, cancelled]).toEqual([3, 2]);

  const last = (await start()).body.sessionId;
  steps.push({ kind: "done", botName: "纸鹤机器人", secrets: { session: "sess-secret" }, owner: { ...ME, chatId: "chat-1" } });
  const done = await api("GET", `/api/channels/login/${last}`);
  expect(done.body.line.node).toEqual({ kind: "assistant", assistantId: "hob" });
  await vi.waitFor(() => expect(told).toHaveLength(1));
  expect(setupOf(card)).toMatchObject({ outcome: "joined", line: done.body.line.id });
  expect(JSON.stringify([cards(), told, said])).not.toContain("sess-secret");
  expect((await start({ again: true })).status).toBe(409);
});

it("两台设备一起等扫码结果：平台只给一次凭据，也只问一次", async () => {
  let asked = 0, release = () => {};
  const scanned = new Promise<void>((done) => { release = done; });
  const { api } = await setup({ platform: { config: [], login: {
    start: async () => ({ sessionId: "p", step: { kind: "qr" as const, qrUrl: "https://login.example/abc" } }),
    poll: async () => { asked += 1; if (asked > 1) return { kind: "error" as const, message: "已经用过" }; await scanned; return { kind: "done" as const, botName: "纸鹤机器人", owner: { ...ME, chatId: "chat-1" } }; },
  } } });
  await use("connect_channel", { platform: "fake" });
  const { sessionId } = (await api("POST", "/api/channels/login/start", { card: openCard().id })).body;
  const both = [api("GET", `/api/channels/login/${sessionId}`), api("GET", `/api/channels/login/${sessionId}`)];
  await vi.waitFor(() => expect(asked).toBe(1));
  release();
  for (const { body } of await Promise.all(both)) expect(body.line.botName).toBe("纸鹤机器人");
  expect(asked).toBe(1);
  expect(lines()).toHaveLength(1);
});

it("取消把线路和凭据删干净；重发时旧卡作废、线路带过来；设置里删掉线路卡也收尾", async () => {
  const { api } = await setup();
  await use("connect_channel", { platform: "fake" });
  const first = openCard();
  await api("POST", "/api/channels", { card: first.id, values: { token: "good-token" } });
  await press(first, "cancel");
  expect(lines()).toEqual([]);
  expect(setupOf(first.id).outcome).toBe("cancelled");
  expect(told).toEqual(["用户取消了接入纸鹤，填过的凭据已经清掉。"]);
  expect((await api("POST", "/api/channels", { card: first.id, values: { token: "good-token" } })).status).toBe(409);

  await use("connect_channel", { platform: "fake" });
  const old = openCard();
  const { id } = (await api("POST", "/api/channels", { card: old.id, values: { token: "good-token" } })).body.line;
  expect((await use("connect_channel", { platform: "fake", to: "chef" })).end).toBe(true);
  expect(setupOf(old.id).outcome).toBe("replaced");
  const next = openCard();
  expect(next.setup).toMatchObject({ line: id, nodeName: "厨子" });
  expect(lines()).toMatchObject([{ id, node: { kind: "assistant", assistantId: "chef" } }]);

  await api("DELETE", `/api/channels/${id}`);
  await vi.waitFor(() => expect(told).toHaveLength(2));
  expect(setupOf(next.id).outcome).toBe("removed");
  expect(told[1]).toBe("接入纸鹤时，用户在设置里删掉了这条线路，没有接成。");
});

it("对话被占着不发卡；发卡以后才被占的，接好了说明还没接上", async () => {
  const { fake, api } = await setup();
  expect((await use("connect_channel", { platform: "nope" })).text).toContain("fake（纸鹤）");
  expect((await use("connect_channel", { platform: "fake", to: "nobody" })).text).toContain("chef（厨子）");
  await use("connect_channel", { platform: "fake", to: "chef" });
  const card = openCard();
  const other = await hob.runtime.channels.createLine("fake", { token: "good-token" });
  hob.runtime.channels.bindLine(other.id, { kind: "assistant", assistantId: "chef" });
  const { id } = (await api("POST", "/api/channels", { card: card.id, values: { token: "good-token" } })).body.line;
  fake.say(hob.runtime.channels.store.line(id)!.pairing!.code);
  await idle();
  await vi.waitFor(() => expect(told).toHaveLength(1));
  expect(told[0]).toContain("但还没有接到「厨子」");

  const refused = await use("connect_channel", { platform: "fake", to: "chef" });
  expect(refused).toMatchObject({ end: false, text: expect.stringContaining(other.id) });
  expect(cards().filter(({ status }) => status === "open")).toEqual([]);
});

describe("设置块", () => {
  const change = (changes: object) => use("update_settings", { area: "channels", changes });

  it("停用、改名、换接直接生效，改名不重连", async () => {
    const { fake } = await setup();
    const { id } = await hob.runtime.channels.createLine("fake", { token: "good-token" });
    const before = fake.connects;
    await change({ id, name: " 家里的 " });
    expect(hob.runtime.channels.lineView(id).name).toBe("家里的");
    expect(fake.connects).toBe(before);
    expect((await change({ id, name: "长".repeat(41) })).text).toContain("40");
    await change({ id, name: "", to: "chef" });
    expect(hob.runtime.channels.lineView(id)).toMatchObject({ node: { kind: "assistant", assistantId: "chef" } });
    expect(hob.runtime.channels.lineView(id).name).toBeUndefined();
    await change({ id, disabled: true });
    expect(hob.runtime.channels.lineView(id).status.state).toBe("disabled");
    const shown = (await use("show_settings", { area: "channels" })).text;
    expect(shown).toContain("厨子");
    expect(shown).not.toContain("good-token");
    const other = await hob.runtime.channels.createLine("fake", { token: "good-token" });
    expect((await change({ id: other.id, to: "chef" })).text).toContain(id);
  });

  it("接管下级话题和删除要用户确认", async () => {
    await setup();
    const { channels } = hob.runtime;
    const a = await channels.createLine("fake", { token: "good-token" }), b = await channels.createLine("fake", { token: "good-token" });
    const { topic } = await hob.runtime.assistantTopics.create("chef", { title: "做汤" });
    channels.bindLine(b.id, { kind: "assistantTopic", assistantId: "chef", topicId: topic.id });
    expect((await use("connect_channel", { platform: "fake", to: "chef" })).text).toContain("做汤");

    expect((await change({ id: a.id, to: "chef" })).end).toBe(true);
    expect(channels.lineView(b.id).node).toBeDefined();
    await press(openCard(), "confirm");
    expect(channels.lineView(a.id).node).toEqual({ kind: "assistant", assistantId: "chef" });
    expect(channels.lineView(b.id).node).toBeUndefined();
    expect(told[0]).toContain("已经改接「厨子」");

    expect((await change({ id: a.id, remove: true })).end).toBe(true);
    expect(lines()).toHaveLength(2);
    await press(openCard(), "confirm");
    expect(lines()).toHaveLength(1);
    expect(told[1]).toContain("已经删除");
  });
});
