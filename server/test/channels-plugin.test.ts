// 渠道插件：两个差别很大的示例，各配一个假的平台服务器。Hob 这边一行平台专用的代码都没有。
import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { cpSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cardDrafts } from "../src/channels/content.ts";
import { cardView, pressCard } from "../src/channels/card-chat.ts";
import { channelDeclaration, pluginChannel } from "../src/channels/plugin.ts";
import type { ChannelConnection, ChannelInbound, ChannelLineContext, ChannelPlatform, ChannelStatus } from "../src/channels/types.ts";
import { pluginConfig } from "../src/plugin-config.ts";
import { pluginToolsForAssistant } from "../src/plugin-host.ts";
import { checkContent, checkContext, livePort, sampleCard, SAMPLE_CARDS } from "./channel-check.ts";
import { makeHob } from "./helpers.ts";
import { writeFileSync } from "./stored-files.ts";

const FIXTURES = fileURLToPath(new URL("./fixtures/channels/", import.meta.url));

/** 假的平台服务器：路径 → 处理；抛出的错误当 400 返回。 */
async function platform(routes: Record<string, (body: any, request: { headers: Record<string, unknown>; url: URL }) => unknown>): Promise<{ url: string; close(): Promise<void> }> {
  const server: Server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", async () => {
      const url = new URL(request.url!, "http://x");
      try {
        const result = await routes[url.pathname]!(body ? JSON.parse(body) : undefined, { headers: { ...request.headers, raw: body }, url });
        response.end(JSON.stringify(result ?? {}));
      } catch (error) {
        response.statusCode = 400;
        response.end((error as Error).message);
      }
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise((done) => { server.closeAllConnections(); server.close(() => done()); }) };
}

let hob: ReturnType<typeof makeHob>;
let api: Awaited<ReturnType<typeof platform>>;
let connection: ChannelConnection | undefined;
beforeEach(() => { hob = makeHob(); });
afterEach(async () => {
  await connection?.stop();
  connection = undefined;
  await hob.runtime.plugins.close();
  hob.close();
  await api.close();
});

async function install(id: string): Promise<ChannelPlatform> {
  mkdirSync(join(hob.home, "plugins"), { recursive: true });
  cpSync(join(FIXTURES, id), join(hob.home, "plugins", id), { recursive: true });
  writeFileSync(join(hob.home, "plugins", id, "mcp.json"), JSON.stringify({ mcpServers: { chat: { command: process.execPath, args: [join(FIXTURES, id, "server.mjs")] } } }));
  writeFileSync(join(hob.home, "system/plugins.json"), JSON.stringify({ plugins: [{ id, version: "1.0.0", source: "custom", enabled: true, tools: {}, config: {} }] }));
  await hob.runtime.plugins.start();
  return pluginChannel(hob.runtime.plugins, id, channelDeclaration(JSON.parse(readFileSync(join(FIXTURES, id, "plugin.json"), "utf8")))!);
}

function line(config: Record<string, string>, secrets: Record<string, string>) {
  const events: ChannelInbound[] = [], statuses: ChannelStatus[] = [];
  const context: ChannelLineContext = {
    id: "line-1", config, secrets, state: {}, webhookUrl: "https://hob.example/api/channels/hook/line-1",
    saveState: (patch) => { Object.assign(context.state, patch); }, inbound: (event) => { events.push(event); }, status: (status) => { statuses.push(status); },
  };
  return { context, events, statuses };
}

describe("只有文字、自己连出去收消息的平台", () => {
  it("收发、所有卡片的文字版都发得出去；进程断了自己接上，不重复收；凭据不进报错；工具不给助手", async () => {
    const sent: { to: string; text: string }[] = [], updates = [{ id: 1, from: "ann", text: "你好" }];
    let healthy = true;
    api = await platform({
      "/me": (_body, { headers }) => { if (headers.authorization !== "token-123456") throw new Error("令牌不对"); return { name: "纸条机器人" }; },
      "/send": (body) => { if (!healthy) throw new Error("在维护"); if (!body.text.trim() || body.text.length > 300) throw new Error("长度不对"); sent.push(body); return { id: `m${sent.length}` }; },
      "/updates": async (_body, { url }) => { await new Promise((done) => setTimeout(done, 20)); return updates.filter((item) => item.id > Number(url.searchParams.get("after"))); },
    });
    const plain = await install("plain");
    expect([plain.name, plain.config.map((field) => field.key)]).toEqual(["纸条", ["api", "token"]]);
    expect(await plain.test({ api: api.url, token: "token-123456" })).toEqual({ ok: true, botName: "纸条机器人" });
    expect(await plain.test({ api: api.url, token: "wrong-token" })).toEqual({ ok: false, error: "服务器返回 400：令牌不对（令牌 ••••••）" });

    const { context, events, statuses } = line({ api: api.url }, { token: "token-123456" });
    connection = plain.connect(context);
    expect(connection.edit).toBeUndefined();
    await connection.start();
    expect(statuses.at(-1)).toEqual({ state: "online", botName: "纸条机器人" });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toEqual({ kind: "message", chat: { chatId: "ann" }, private: true, from: { userId: "ann" }, messageId: "1", text: "你好" });

    await checkContent(plain.capabilities);
    let count = 0;
    for (const [index, card] of SAMPLE_CARDS.entries()) {
      for (const draft of await cardDrafts(sampleCard(card, index), checkContext(plain.capabilities, false))) { await connection.send({ chat: { chatId: "ann" }, ...draft }); count += 1; }
    }
    expect(sent).toHaveLength(count);
    healthy = false;
    await expect(connection.send({ chat: { chatId: "ann" }, text: "在吗", blocks: [] })).rejects.toThrow("服务器返回 400：在维护（令牌 ••••••）");

    updates.push({ id: 2, from: "ann", text: "断电" });
    await vi.waitFor(() => expect(events).toHaveLength(2));
    updates.push({ id: 3, from: "ann", text: "还在吗" });
    await vi.waitFor(() => expect(events.map((event) => event.kind === "message" && event.text)).toEqual(["你好", "断电", "还在吗"]), { timeout: 10_000 });
    expect(pluginToolsForAssistant(hob.runtime.plugins, "hob")).toEqual([]);
  }, 60_000);
});

describe("有自己卡片格式、把消息推到网址上的平台", () => {
  /** 平台只认自己的写法：多一个字段、少一个字段、图片没上传过，都退回来。 */
  const shapes: Record<string, string[]> = { line: ["runs"], heading: ["runs"], note: ["runs"], bullets: ["items", "from"], grid: ["head", "rows"], code: ["text"], fold: ["title", "inside"], rule: [], picture: ["key", "note"], input: ["id", "form", "label", "value", "options", "token"], bar: ["label", "done", "of"] };
  const verify = (section: Record<string, any>, uploads: string[]): void => {
    const { is, ...rest } = section, allowed = shapes[is];
    if (!allowed) throw new Error(`不认识 ${is}`);
    for (const key of Object.keys(rest)) if (!allowed.includes(key)) throw new Error(`${is} 没有 ${key}`);
    if (is === "picture" && !uploads.includes(rest.key)) throw new Error("图片没上传过");
    if (rest.runs?.some((run: { t: unknown }) => typeof run.t !== "string")) throw new Error("runs 不对");
    for (const child of [...(rest.inside ?? []), ...(rest.items ?? []).flat()]) verify(child, uploads);
  };

  it("所有卡片换成它的格式都收得下；填表、提交、改消息、弹提示走得通；签名不对不收", async () => {
    const posts = new Map<string, any>(), uploads: string[] = [], toasts: unknown[] = [], secret = "board-secret";
    const hmac = (body: string) => createHmac("sha256", secret).update(body).digest("hex");
    const signed = (handler: (body: any) => unknown) => (body: any, { headers }: { headers: Record<string, unknown> }) => { if (headers.signature !== hmac(String(headers.raw))) throw new Error("签名不对"); return handler(body); };
    const accept = (id: string, card: any) => {
      if (card.sections.length > 20) throw new Error("太长");
      for (const section of card.sections) verify(section, uploads);
      if (card.keys.flat().length > 12 || card.keys.some((row: unknown[]) => row.length > 3)) throw new Error("按钮太多");
      posts.set(id, card);
      return { id };
    };
    api = await platform({
      "/me": signed(() => ({ name: "板上机器人" })),
      "/upload": signed((body) => { if (Buffer.from(body.data, "base64").toString("base64") !== body.data) throw new Error("图片坏了"); uploads.push(`k${uploads.length}`); return { key: uploads.at(-1) }; }),
      "/post": signed((body) => accept(`p${posts.size}`, body.card)),
      "/replace": signed((body) => accept(body.id, body.card)),
      "/toast": signed((body) => { toasts.push(body); }),
    });
    const board = await install("board"), { context, events, statuses } = line({ api: api.url }, { secret });
    expect(board.name).toBe("公告板群聊");
    expect(await board.test({ api: api.url, secret })).toEqual({ ok: true, botName: "板上机器人" });
    connection = board.connect(context);
    await connection.start();
    expect(statuses.at(-1)).toEqual({ state: "online" });

    await checkContent(board.capabilities);
    const chat = { chatId: "hall" };
    for (const [index, card] of SAMPLE_CARDS.entries()) {
      for (const draft of await cardDrafts(sampleCard(card, index), checkContext(board.capabilities, true))) await connection.send({ chat, ...draft });
    }
    expect(uploads.length).toBeGreaterThan(20);

    const push = (event: Record<string, unknown>, signature?: string) => {
      const body = JSON.stringify({ room: "hall", who: "bo", ...event });
      return connection!.webhook!({ method: "POST", path: "", query: {}, headers: { signature: signature ?? hmac(body) }, body });
    };
    expect(await push({ type: "hello", challenge: "abc" })).toEqual({ status: 200, body: "abc" });
    expect(await push({ type: "said", id: "u1", text: "假的" }, "bad")).toEqual({ status: 401 });
    expect(events).toEqual([]);
    await push({ type: "said", id: "u1", text: "订个位" });
    expect(events.pop()).toMatchObject({ kind: "message", private: false, text: "订个位" });

    // 一张表单从头走到尾：缺了必填弹提示，补上提交，原来那条换成结果
    const port = livePort({ id: "c-book", record: { status: "open" }, card: { header: { title: "订位" }, body: { elements: [
      { tag: "input", name: "who", label: "名字", required: true }, { tag: "select_static", name: "seat", label: "座位", options: [{ text: "靠窗", value: "w" }, { text: "大厅", value: "h" }] },
      { tag: "button", text: "订", form_action_type: "submit" },
    ] } } });
    const show = async () => (await cardDrafts(port.card, checkContext(board.capabilities, true)))[0]!;
    const { id } = await connection.send({ chat, ...await show() });
    const [inputs, token] = [posts.get(id).sections.filter((section: { is: string }) => section.is === "input"), posts.get(id).keys[0][0].send];
    expect(inputs.map((input: { id: string; form: string }) => [input.id, input.form])).toEqual([["who", "text"], ["seat", "choice"]]);
    const press = async (values: Record<string, string>) => {
      await push({ type: "pressed", id, send: token, inputs: values, callback: "cb" });
      const event = events.pop()!;
      if (event.kind !== "action") throw new Error("不是按钮");
      const outcome = await pressCard(event.token, event.values, port, board.capabilities);
      if (outcome.notice) await connection!.notice!(event.callbackId!, outcome.notice);
      if (outcome.changed) await connection!.edit!(event.messageId, { chat, ...await show() });
    };
    await press({ seat: "h" });
    expect(toasts).toEqual([{ callback: "cb", text: "尚未填写：名字" }]);
    await press({ who: "小满", seat: "h" });
    expect(cardView(port.card).state).toBe("submitted");
    expect(posts.get(id).keys).toEqual([]);
    expect(JSON.stringify(posts.get(id))).toContain("小满");
  }, 60_000);
});

it("清单写得不对，说清哪里不对", () => {
  const declare = (channel: unknown) => channelDeclaration({ extensions: { "com.hob.plugins": { channel } } });
  expect(channelDeclaration({})).toBeUndefined();
  expect(() => declare({ capabilities: {} })).toThrow("maxText");
  expect(() => declare({ capabilities: { maxText: 100, buttons: true } })).toThrow("perRow");
  expect(() => declare({ capabilities: { maxText: 100 }, config: [{ key: "a" }] })).toThrow("title");
  expect(() => declare({ capabilities: { maxText: 100 }, pairingUrl: "javascript:{code}" })).toThrow("pairingUrl");
  // 装的时候就拦下来
  const channel = { capabilities: { maxText: "很多" } };
  expect(() => pluginConfig({ name: "bad", version: "1.0.0", extensions: { "com.hob.plugins": { channel } } }, { mcpServers: {} })).toThrow("maxText");
});

it("配对网址按清单里的写法拼，机器人名开头的 @ 去掉", () => {
  const declaration = channelDeclaration({ extensions: { "com.hob.plugins": { icon: "icon.svg", channel: { capabilities: { maxText: 100 }, pairingUrl: "https://chat.example/{bot}?start={code}" } } } })!;
  const platform = pluginChannel(hob.runtime.plugins, "x", { ...declaration, name: "某某" });
  expect([platform.icon, platform.pairingUrl!("@a bot", "AB2C")]).toEqual([true, "https://chat.example/a%20bot?start=AB2C"]);
});
