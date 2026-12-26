// 飞书：对着一个假的开放平台跑。假服务器按官方文档的限制检查每张卡片，不认识的属性、超了的数量都照真的那样拒收。
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { feishuPlatform } from "../src/channels/feishu.ts";
import { cardDrafts } from "../src/channels/content.ts";
import { cardView, cardPlan } from "../src/channels/card-chat.ts";
import { checkContent, checkContext, sampleCard, SAMPLE_CARDS } from "./channel-check.ts";
import { makeHob, text, type MakeHobOptions, type TestHob } from "./helpers.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const USER = "ou_lin", BOT = "ou_bot", CHAT = "oc_private";

// ---------- 长连接的帧（protobuf），和 Hob 里的那份各写各的 ----------

const varint = (value: number): number[] => (value < 128 ? [value] : [(value % 128) | 128, ...varint(Math.floor(value / 128))]);
const bytes = (id: number, data: Buffer | string) => Buffer.concat([Buffer.from([...varint(id * 8 + 2), ...varint(Buffer.byteLength(data))]), Buffer.from(data as string)]);
const headerOf = (key: string, value: string) => bytes(5, Buffer.concat([bytes(1, key), bytes(2, value)]));
const eventFrame = (id: string, payload: Buffer, sum = 1, seq = 0) => Buffer.concat([
  Buffer.from([8, ...varint(300), 16, 7, 24, ...varint(9), 32, 1]), headerOf("type", "event"), headerOf("message_id", id), headerOf("sum", String(sum)), headerOf("seq", String(seq)), bytes(8, payload),
]);
function readFrame(data: Buffer): { headers: Record<string, string>; payload: string; numbers: Record<number, number> } {
  const out = { headers: {} as Record<string, string>, payload: "", numbers: {} as Record<number, number> };
  const walk = (part: Buffer, found: (id: number, value: number | Buffer) => void) => {
    let at = 0;
    const number = () => { let value = 0; for (let scale = 1; ; scale *= 128) { const byte = part[at++]!; value += (byte & 127) * scale; if (byte < 128) return value; } };
    while (at < part.length) { const key = number(); if (key % 8 === 0) found(key >> 3, number()); else { const size = number(); found(key >> 3, part.subarray(at, at += size)); } }
  };
  walk(data, (id, value) => {
    if (typeof value === "number") out.numbers[id] = value;
    else if (id === 8) out.payload = value.toString();
    else if (id === 5) { const pair: string[] = []; walk(value, (_, text) => pair.push(text.toString())); out.headers[pair[0]!] = pair[1]!; }
  });
  return out;
}

// ---------- 卡片的限制 ----------

/** 每种组件文档里有的属性（只列 Hob 会用的组件） */
const ALLOWED: Record<string, string[]> = {
  markdown: ["content"], plain_text: ["content"], column_set: ["flex_mode", "columns"], column: ["width", "elements"], form: ["name", "elements"],
  button: ["text", "type", "behaviors", "name", "form_action_type", "confirm"],
  checker: ["name", "checked", "text"], input: ["name", "width", "placeholder", "default_value", "max_length", "input_type", "rows", "auto_resize"],
  select_static: ["name", "width", "placeholder", "options", "initial_index"], multi_select_static: ["name", "width", "placeholder", "options", "selected_values"],
  date_picker: ["name", "width", "placeholder", "initial_date"], picker_time: ["name", "width", "placeholder", "initial_time"], picker_datetime: ["name", "width", "placeholder", "initial_datetime"],
};
const all = (value: any): any[] => (value && typeof value === "object" ? [...(value.tag ? [value] : []), ...Object.values(value).flatMap(all)] : []);

function checkCard(card: any): void {
  if (card.schema !== "2.0" || !card.body.elements.length) throw new Error("card is empty");
  const items = all(card.body);
  if (items.length > 200) throw new Error(`too many elements: ${items.length}`);
  const names = items.flatMap((item) => item.name ?? []);
  if (new Set(names).size < names.length) throw new Error("duplicate name");
  for (const item of items) for (const key of Object.keys(item)) if (!["tag", "element_id"].includes(key) && !ALLOWED[item.tag]?.includes(key)) throw new Error(`${item.tag}: unknown property ${key}`);
  const forms = card.body.elements.filter((item: any) => item.tag === "form"), inside = all(forms);
  if (items.filter((item) => item.tag === "form").length !== forms.length) throw new Error("form must be at the root");
  for (const item of items) {
    if (/picker|select|input|checker/.test(item.tag) && !inside.includes(item)) throw new Error(`${item.tag} is out of the form`);
    if (item.tag === "input" && (item.max_length > 1000 || item.default_value?.length > 1000)) throw new Error("input is too long");
    if (item.placeholder?.content.length > 100) throw new Error("placeholder is too long");
    if (item.tag === "plain_text" && !item.content) throw new Error("empty text");
    if (item.confirm && item.form_action_type !== "submit") throw new Error("confirm only works on submit buttons");
    if (item.options && !item.options.length) throw new Error("no options");
  }
  if (forms.length && !inside.some((item) => item.form_action_type === "submit")) throw new Error("form needs a submit button");
}

// ---------- 假服务器 ----------

interface Call { method: string; path: string; query: URLSearchParams; body: any; id?: string }

function fakeFeishu() {
  const calls: Call[] = [], sockets = new Set<WebSocket>(), uuids = new Map<string, string>(), answers = new Map<string, any>(), types = new Map<string, string>(), sequences = new Map<string, number>();
  let server: Server, count = 0, token = 0;
  const fake = {
    calls, sockets, types, url: "",
    /** 接下来几次请求直接断线 */
    drop: 0,
    /** 某个请求这样回；返回 undefined 就照常 */
    reply: {} as Record<string, (call: Call) => any>,
    /** 取令牌时这样拒绝 */
    refuse: undefined as { code: number; msg: string } | undefined,
    /** 每次查扫码结果给什么 */
    steps: [] as Record<string, unknown>[],
    expireToken: () => { token += 1; },
    /** 发出去、改过的消息，正文已经解开 */
    sent: () => calls.filter((call) => /^im\/v1\/messages(\/[^/]+(\/reply)?)?$/.test(call.path) && call.body?.content).map((call) => ({ ...call, kind: call.body.msg_type ?? "interactive", content: JSON.parse(call.body.content) })),
    texts: () => fake.sent().map(({ kind, content }) => (kind === "post" ? content.zh_cn.content[0][0].text : kind === "interactive" ? all(content.body).flatMap((item) => (item.tag === "markdown" ? item.content : [])).join("\n") : JSON.stringify(content))),
    push: (type: string, event: any, cut = false): string => {
      const id = `ev-${++count}`, payload = Buffer.from(JSON.stringify({ schema: "2.0", header: { event_id: id, event_type: type }, event }));
      const half = payload.length >> 1;
      for (const socket of sockets) for (const frame of cut ? [eventFrame(id, payload.subarray(0, half), 2, 0), eventFrame(id, payload.subarray(half), 2, 1)] : [eventFrame(id, payload)]) socket.send(frame);
      return id;
    },
    say: (words: string, message: any = {}, cut = false) => fake.push("im.message.receive_v1", {
      sender: { sender_id: { open_id: USER }, sender_type: "user" },
      message: { message_id: `om_in${++count}`, chat_id: CHAT, chat_type: "p2p", message_type: "text", content: JSON.stringify({ text: words }), ...message },
    }, cut),
    /** 按最近一张有这个按钮的卡，返回飞书收到的回话 */
    press: async (label: string, form?: Record<string, unknown>): Promise<any> => {
      const last = fake.sent().findLast(({ kind, content }) => kind === "interactive" && all(content.body).some((item) => item.tag === "button" && item.text.content === label))!;
      const button = all(last.content.body).find((item) => item.tag === "button" && item.text.content === label);
      const id = fake.push("card.action.trigger", {
        operator: { open_id: USER }, token: `c-${++count}`, action: { tag: "button", value: button.behaviors[0].value, ...(form ? { form_value: form } : {}) },
        context: { open_message_id: last.id ?? last.path.split("/")[3], open_chat_id: CHAT },
      });
      await until(() => answers.has(id));
      return answers.get(id);
    },
    start: async () => {
      server = createServer((request, response) => {
        const parts: Buffer[] = [];
        request.on("data", (part) => parts.push(part));
        request.on("end", async () => {
          const raw = Buffer.concat(parts), url = new URL(request.url!, "http://x"), type = request.headers["content-type"] ?? "";
          const send = (status: number, value: unknown, headers = {}) => { response.writeHead(status, headers); response.end(Buffer.isBuffer(value) ? value : JSON.stringify(value)); };
          const refuse = (code: number, msg: string) => send(400, { code, msg });
          const [, side = "", path = ""] = /^\/(feishu|lark)\/(?:open-apis\/)?(.*)$/.exec(url.pathname) ?? [];
          if (path === "oauth/v1/app/registration") {
            const body = Object.fromEntries(new URLSearchParams(raw.toString()));
            calls.push({ method: side, path, query: url.searchParams, body });
            if (body.action === "begin") return send(200, { device_code: "dev-1", verification_uri_complete: `${fake.url}/page?user_code=AB`, interval: 0.01, expires_in: 600 });
            const step = fake.steps.shift() ?? { error: "authorization_pending" };
            return send(step.error ? 400 : 200, step);
          }
          if (path === "callback/ws/endpoint") {
            const { AppID, AppSecret } = JSON.parse(raw.toString());
            if (AppID !== "cli_good" || AppSecret !== "good") return send(200, { code: 514, msg: "auth failed" });
            return send(200, { code: 0, msg: "ok", data: { URL: `${fake.url.replace("http", "ws")}/ws?service_id=9`, ClientConfig: { PingInterval: 120 } } });
          }
          if (path === "auth/v3/tenant_access_token/internal") {
            const { app_id: app, app_secret: secret } = JSON.parse(raw.toString());
            if (fake.refuse) return send(200, fake.refuse);
            // 国际版的应用，国内版不认得
            if (secret !== "good" || (app === "cli_lark") !== (side === "lark")) return send(200, { code: app === "cli_good" ? 10014 : 10003, msg: "invalid param" });
            return send(200, { code: 0, msg: "ok", tenant_access_token: `t-${token}`, expire: 7200 });
          }
          if (request.headers.authorization !== `Bearer t-${token}`) return refuse(99991663, "Invalid access token for authorization.");
          if (fake.drop > 0 && path !== "bot/v3/info") { fake.drop -= 1; request.socket.destroy(); return; }
          const body = type.startsWith("multipart") ? Object.fromEntries(await new Response(raw, { headers: { "content-type": type } }).formData()) : raw.length ? JSON.parse(raw.toString()) : undefined;
          const call: Call = { method: request.method!, path, query: url.searchParams, body };
          const custom = Object.entries(fake.reply).find(([key]) => `${call.method} ${path}`.startsWith(key))?.[1](call);
          if (custom) { calls.push(call); return send(custom.code ? 400 : 200, custom, custom.headers); }
          if (path === "bot/v3/info") return send(200, { code: 0, msg: "ok", bot: { app_name: "纸鹤", open_id: BOT } });
          if (/^im\/v1\/messages\/[^/]+\/resources\//.test(path)) { calls.push(call); return send(200, PNG, { "content-type": "image/png" }); }
          // 同一个 uuid 只发一条
          if (body?.uuid && uuids.has(body.uuid)) return send(200, { code: 0, data: { message_id: uuids.get(body.uuid), chat_id: CHAT } });
          calls.push(call);
          if (body?.content) {
            if (path.startsWith("im/") && raw.length > 30_000) return refuse(230025, "The length of the message content reaches its limit.");
            try { if (path.startsWith("im/") && (body.msg_type === "interactive" || call.method === "PATCH") && !body.content.startsWith('{"type":"card"')) checkCard(JSON.parse(body.content)); } catch (error) { return refuse(230099, `Failed to create card content: ${(error as Error).message}`); }
          }
          let target = path.split("/")[3];
          if (call.method === "PATCH" && path.startsWith("im/") && types.get(target!) !== "interactive") return refuse(230001, "message is not a card");
          if (call.method === "PUT" && path.startsWith("im/v1/messages/") && types.get(target!) === "interactive") return refuse(230054, "This operation is not supported for this message type.");
          if (path.startsWith("cardkit/")) {
            if (call.method === "POST") { checkCard(JSON.parse(body.data)); return send(200, { code: 0, data: { card_id: `ck_${++count}` } }); }
            if (body.card) checkCard(JSON.parse(body.card.data));
            // 每次的序号都要比上次大
            if (!(body.sequence > (sequences.get(target = path.split("/")[3]!) ?? 0))) return refuse(300317, "sequence number compare failed");
            sequences.set(target, body.sequence);
            return send(200, { code: 0, data: {} });
          }
          if (call.method !== "POST") return send(200, { code: 0, data: { chat_status: "normal" } });
          if (path === "im/v1/images") return send(200, { code: 0, data: { image_key: `img_${++count}` } });
          if (path === "im/v1/files") return send(200, { code: 0, data: { file_key: `file_${++count}` } });
          if (path === "im/v1/chats") return send(200, { code: 0, data: { chat_id: "oc_group" } });
          if (path.endsWith("/reactions")) return send(200, { code: 0, data: { reaction_id: `re_${++count}` } });
          call.id = `om_${++count}`;
          types.set(call.id, body.msg_type);
          if (body.uuid) uuids.set(body.uuid, call.id);
          send(200, { code: 0, data: { message_id: call.id, chat_id: CHAT } });
        });
      });
      new WebSocketServer({ server }).on("connection", (socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
        socket.on("message", (data: Buffer) => {
          const { headers, payload, numbers } = readFrame(data);
          if (headers.type !== "event") return;
          expect(numbers).toEqual({ 1: 300, 2: 7, 3: 9, 4: 1 });
          const { code, data: answer } = JSON.parse(payload);
          answers.set(headers.message_id!, code === 200 ? (answer ? JSON.parse(Buffer.from(answer, "base64").toString()) : {}) : { failed: code });
        });
      });
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    },
    stop: () => new Promise<void>((done) => { for (const socket of sockets) socket.terminate(); server.closeAllConnections(); server.close(() => done()); }),
    platform: () => feishuPlatform(["feishu", "lark"].map((side) => ({ open: `${fake.url}/${side}`, accounts: `${fake.url}/${side}` }))),
  };
  return fake;
}

let fake: ReturnType<typeof fakeFeishu>, hob: TestHob | undefined;
beforeEach(async () => { fake = fakeFeishu(); await fake.start(); });
afterEach(async () => {
  await hob?.runtime.channels.stop();
  hob?.close();
  hob = undefined;
  await fake.stop();
});

/** 等到条件成立；最多 5 秒。 */
async function until(check: () => unknown): Promise<void> {
  for (let tries = 0; !check(); tries += 1) {
    if (tries > 500) throw new Error(`等不到：${check}\n${JSON.stringify(fake.calls.slice(-6)).slice(0, 2000)}`);
    await new Promise((done) => setTimeout(done, 10));
  }
}

const SCANNED = { client_id: "cli_good", client_secret: "good", user_info: { open_id: USER, tenant_brand: "feishu" } };

async function setup(topics = false, more: MakeHobOptions = {}): Promise<string> {
  hob = makeHob({}, { memory: "off", ...more, channels: { platforms: [fake.platform()] } });
  const { channels, store } = hob.runtime;
  if (topics) store.saveAssistant({ ...store.assistant("hob")!, topics });
  await channels.start();
  fake.steps = [SCANNED];
  const { sessionId } = await channels.logins.start("feishu", {});
  const { id } = (await channels.logins.poll(sessionId)).line!;
  await until(() => channels.live(id)?.status.state === "online");
  channels.bindLine(id, { kind: "assistant", assistantId: "hob" });
  await channels.idle();
  await until(() => !topics || channels.store.line(id)!.chats);
  fake.calls.length = 0;
  return id;
}
const asked = () => hob!.runtime.router.items("hob").items.flatMap((item) => (item.kind === "user" ? [(item as { text: string }).text] : []));

it("每张示例卡都放得下，不丢内容，表单填完能交上去", async () => {
  expect(await checkContent(feishuPlatform().capabilities)).toMatchSnapshot();
}, 60_000);

it("每张示例卡真的发一遍，飞书都收", async () => {
  const platform = fake.platform(), state = { appId: "cli_good", open: `${fake.url}/feishu` };
  const conn = platform.connect({ id: "ln", config: {}, secrets: { secret: "good" }, state, saveState: () => {}, inbound: () => {}, status: () => {} });
  const refused: string[] = [];
  await Promise.all([false, true].flatMap((page) => SAMPLE_CARDS.map(async (card, index) => {
    const source = sampleCard(card, index);
    for (const draft of await cardDrafts(source, checkContext(platform.capabilities, page))) {
      await conn.send({ chat: { chatId: CHAT }, ...draft }).catch((error) => refused.push(`${index} ${cardPlan(source, cardView(source), platform.capabilities, page)}：${error.message}`));
    }
  })));
  expect(refused).toEqual([]);
}, 60_000);

it("扫码：没扫就等着，扫完存下凭据、认了主人、打个招呼；重新登录还用原来那个应用", async () => {
  hob = makeHob({}, { memory: "off", channels: { platforms: [fake.platform()] } });
  const { channels } = hob.runtime, { logins } = channels;
  await channels.start();
  const { sessionId, step } = await logins.start("feishu", {});
  expect(step).toMatchObject({ kind: "qr", message: expect.stringContaining("飞书扫码") });
  expect(fake.calls[0]).toMatchObject({ method: "feishu", body: { action: "begin", archetype: "PersonalAgent" } });
  fake.steps = [{ error: "authorization_pending" }, SCANNED];
  expect((await logins.poll(sessionId)).step.kind).toBe("qr");
  const { line } = await logins.poll(sessionId);
  expect(line).toMatchObject({ platform: "feishu", botName: "纸鹤", owner: { userId: USER, chatId: CHAT }, secrets: { secret: true } });
  expect(fake.sent().map(({ query, body, content }) => [query.get("receive_id_type"), body.receive_id, content.text])).toEqual([["open_id", USER, "已连接到 Hob。"]]);
  expect(channels.store.state(line!.id)).toMatchObject({ appId: "cli_good", open: `${fake.url}/feishu` });
  const { step: again } = await logins.start(undefined, {}, line!.id);
  expect(again.kind).toBe("qr");
});

it("扫码页面收得到要开的权限和要订的消息；取消、过期说清楚；国际版的账号去国际版那边等", async () => {
  const { login } = fake.platform(), line = { id: "ln", config: {}, secrets: {}, state: { appId: "cli_old" } };
  const { sessionId, step } = await login!.start(line);
  const page = new URL(step.qrUrl!);
  expect(Object.fromEntries(page.searchParams)).toMatchObject({ user_code: "AB", from: "sdk", tp: "sdk", name: "Hob", clientID: "cli_old" });
  expect(JSON.parse(gunzipSync(Buffer.from(page.searchParams.get("addons")!, "base64url")).toString())).toMatchObject({ callbacks: { items: ["card.action.trigger"] }, events: { items: { tenant: ["im.message.receive_v1"] } } });
  fake.steps = [{ user_info: { tenant_brand: "lark" } }, { client_id: "cli_lark", client_secret: "good", user_info: { open_id: USER, tenant_brand: "lark" } }];
  expect((await login!.poll(sessionId)).kind).toBe("qr");
  expect(await login!.poll(sessionId)).toMatchObject({ kind: "done", state: { appId: "cli_lark", open: `${fake.url}/lark` }, owner: { userId: USER } });
  expect(fake.calls.filter((call) => call.path.startsWith("oauth")).map((call) => call.method)).toEqual(["feishu", "feishu", "lark"]);
  for (const [error, message] of [["access_denied", "已在飞书中取消。"], ["expired_token", "二维码已过期，请点击「重新开始」。"]]) {
    const next = await login!.start(line);
    fake.steps = [{ error }];
    expect(await login!.poll(next.sessionId)).toEqual({ kind: "error", message });
  }
  // 飞书不让用的账号：当场说清楚，不接上一条发不出去的线路
  const refused = await login!.start(line);
  fake.steps = [SCANNED];
  fake.refuse = { code: 21001, msg: "Access denied due to platform policy." };
  expect(await login!.poll(refused.sessionId)).toEqual({ kind: "error", message: expect.stringContaining("在飞书中创建企业") });
  fake.refuse = undefined;
  const left = await login!.start(line), waiting = login!.poll(left.sessionId);
  await login!.cancel!(left.sessionId);
  await expect(waiting).rejects.toThrow();
});

it("已经有应用的：填好就接上，两边挨个找；没有主人就用配对码；填错说清楚去哪核对", async () => {
  hob = makeHob({}, { memory: "off", channels: { platforms: [fake.platform()] } });
  const { channels } = hob.runtime, platform = fake.platform();
  await channels.start();
  expect(await platform.test({ appId: "cli_lark", secret: "good" })).toEqual({ ok: true, botName: "纸鹤" });
  expect(await platform.test({ appId: "cli_good", secret: "bad" })).toEqual({ ok: false, error: "App ID 或 App Secret 无效，请在飞书开放平台核对。" });
  expect((await channels.logins.start("feishu", { appId: "cli_good" })).step).toMatchObject({ kind: "error", message: expect.stringContaining("同时填写") });
  const { line } = await channels.logins.start("feishu", { appId: "cli_good", secret: "good" });
  expect(line).toMatchObject({ botName: "纸鹤", pairing: { code: expect.any(String) } });
  await until(() => channels.live(line!.id)?.status.state === "online");
  fake.say(line!.pairing!.code);
  await until(() => channels.store.line(line!.id)!.owner);
  expect(channels.store.line(line!.id)!.owner).toEqual({ userId: USER, chatId: CHAT });
});

it("自己填的应用还没发布：先接上，好去飞书后台选长连接；发布以后问得到机器人是谁，群里点名才认得", async () => {
  hob = makeHob({}, { memory: "off", channels: { platforms: [fake.platform()] } });
  const { channels } = hob.runtime;
  await channels.start();
  expect(fake.platform().setup).toMatchSnapshot();
  fake.reply["GET bot/v3/info"] = () => ({ code: 11205, msg: "app do not have bot" });
  const id = (await channels.logins.start("feishu", { appId: "cli_good", secret: "good" })).line!.id;
  await until(() => channels.live(id)?.status.state === "online");
  expect(channels.lineView(id).botName).toBeUndefined();
  delete fake.reply["GET bot/v3/info"];
  fake.say(channels.store.line(id)!.pairing!.code);
  await until(() => channels.store.line(id)!.owner);
  expect(channels.lineView(id)).toMatchObject({ botName: "纸鹤", status: { state: "online" } });
});

it("一问一答：正文是富文本，特殊符号不会变成格式，表格和图片放在它原来的位置；等的时候贴一个打字的表情，回了就拿掉", async () => {
  await setup();
  hob!.faux.setResponses([text("## 结论\n\n**周六**去，见[天气](https://a.example/w)，3*4<5 & `a*b`。\n\n1. 带伞\n2. 带水\n\n|甲|乙|\n|-|-|\n|一|二|\n\n> 早点出门\n\n```sh\necho \"*\"\n```\n\n<at id=all></at>")]);
  fake.say("周末去哪", {}, true);
  await until(() => fake.sent().length);
  expect(asked()).toEqual(["周末去哪"]);
  expect(fake.sent()[0]).toMatchObject({ kind: "post", body: { receive_id: CHAT, uuid: expect.any(String) } });
  expect(fake.texts()[0]!.replace(/img_\d+/, "img_1")).toMatchSnapshot();
  await until(() => fake.calls.some((call) => call.method === "DELETE"));
  const [on, off] = fake.calls.filter((call) => call.path.includes("/reactions"));
  expect([on!.body, off!.path.startsWith(on!.path)]).toEqual([{ reaction_type: { emoji_type: "Typing" } }, true]);
});

it("助手给用户的话点表情：换成飞书自己的名字，没有的报错，由 Hob 当消息发", async () => {
  await setup();
  const { conn } = [...hob!.runtime.channels.store.lines()].map(({ id }) => hob!.runtime.channels.live(id)!)[0]!;
  await conn.react!("om_7", "❤️");
  expect(fake.calls.at(-1)).toMatchObject({ method: "POST", path: "im/v1/messages/om_7/reactions", body: { reaction_type: { emoji_type: "HEART" } } });
  await expect(conn.react!("om_7", "🛶")).rejects.toThrow("🛶");
});

it("卡片：表单一次填完交上来，漏填弹提示，原消息换成结果；提示过了时限就发一条", async () => {
  await setup();
  hob!.faux.setResponses([text('<card title="订座"><text>靠窗</text><input name="who" label="名字" required /><date name="day" label="哪天" /><choice name="seat" label="位置" options="窗边|里间" allow-custom /><choice name="more" label="另外要" options="蜡烛|插座" multiple /><toggle name="kid" label="有孩子" /><button submit variant="danger">就订这个</button><button url="https://a.example/menu">看菜单</button></card>'), text("订好了")]);
  fake.say("帮我订座");
  await until(() => fake.sent().length);
  expect(JSON.parse(fake.sent()[0]!.body.content.replace(/c-\w+(?=\.a0)/g, "c-1"))).toMatchSnapshot();
  const form = { f_who: "", f_day: "2026-03-05 +0800", f_seat: "__custom__", f_seat__custom: "门口", f_more: ["插座"], f_kid: true };
  expect(await fake.press("就订这个", form)).toEqual({ toast: { type: "info", content: expect.stringContaining("名字") } });
  expect(await fake.press("就订这个", { ...form, f_who: "小满" })).toEqual({});
  await until(() => fake.texts().includes("订好了"));
  const record = hob!.runtime.store.cards().at(-1)!;
  expect(record.result!.values).toMatchObject({ who: "小满", day: "2026-03-05", seat: "__custom__", seat__custom: "门口", more: ["插座"], kid: true });
  const done = fake.sent().find((call) => call.method === "PATCH")!;
  expect(all(done.content.body).filter((item) => item.behaviors?.[0].type === "callback")).toEqual([]);
  expect(await fake.press("就订这个")).toEqual({ toast: { type: "info", content: "该卡片已提交。" } });
});

it("只有输入项、没有按钮的一条多一个「保存」；按下先问一句的按钮放进表单里，飞书才会问", async () => {
  await setup();
  const { conn } = hob!.runtime.channels.live(hob!.runtime.channels.store.lines()[0]!.id)!;
  await conn.send({ chat: { chatId: CHAT }, text: "", blocks: [{ type: "field", token: "c-1.f0", field: { name: "night", kind: "toggle", label: "夜间静音", value: true } }] });
  const buttons = all(fake.sent()[0]!.content.body).filter((item) => item.tag === "button");
  expect(buttons).toMatchObject([{ text: { content: "保存" }, behaviors: [{ value: { token: "c-1.f0" } }], form_action_type: "submit" }]);
  await conn.send({ chat: { chatId: CHAT }, text: "", blocks: [{ type: "text", spans: [{ text: "删掉吗" }] }], buttons: [[{ label: "删", token: "c-2.a0", confirm: { title: "真的删？", text: "" } }]] });
  expect(fake.sent()[1]!.content.body.elements).toMatchObject([{ tag: "markdown" }, { tag: "form", elements: [{ columns: [{ elements: [{ confirm: { title: { content: "真的删？" }, text: { content: "删" } } }] }] }] }]);
});

it("发过的改成新内容：卡片和富文本各走各的接口", async () => {
  const id = await setup(), { conn } = hob!.runtime.channels.live(id)!, chat = { chatId: CHAT }, block = (words: string) => ({ type: "text" as const, spans: [{ text: words }] });
  const plain = await conn.send({ chat, text: "", blocks: [block("一")] }), withButton = await conn.send({ chat, text: "", blocks: [block("选")], buttons: [[{ label: "好", token: "c-1.a0" }]] });
  fake.calls.length = 0;
  await conn.edit!(plain.id, { chat, text: "", blocks: [{ type: "image", file: { name: "card.png", mime: "image/png", data: PNG }, alt: "", drawn: true }] });
  await conn.edit!(withButton.id, { chat, text: "", blocks: [block("选好了")] });
  expect(fake.sent().map(({ method, kind }) => [method, kind])).toEqual([["PATCH", "interactive"], ["PUT", "post"], ["PATCH", "interactive"]]);
  expect(fake.texts()[1]).toMatch(/^!\[\]\(img_\d+\)$/);
});

it("文件：图片当图片，视频当视频，别的当文件；飞书不收的图当文件", async () => {
  const id = await setup(), { conn } = hob!.runtime.channels.live(id)!, chat = { chatId: CHAT };
  const send = (name: string, mime: string) => conn.send({ chat, text: "", blocks: [], file: { name, mime, data: PNG } });
  await send("a.png", "image/png");
  await send("a.mp4", "video/mp4");
  await send("a.pdf", "application/pdf");
  fake.reply["POST im/v1/images"] = () => ({ code: 234011, msg: "Can't recognize the image format." });
  await send("b.png", "image/png");
  expect(fake.sent().map(({ kind, content }) => [kind, Object.keys(content)[0]])).toEqual([["image", "image_key"], ["media", "file_key"], ["file", "file_key"], ["file", "file_key"]]);
  expect(fake.calls.filter((call) => call.path === "im/v1/files").map((call) => [call.body.file_type, call.body.file_name])).toEqual([["mp4", "a.mp4"], ["stream", "a.pdf"], ["stream", "b.png"]]);
});

it("令牌过期自己换；被限流时按它说的时间等；断了再来，不会发两条", async () => {
  await setup();
  hob!.faux.setResponses([text("好的")]);
  fake.expireToken();
  let limited = false;
  fake.reply["POST im/v1/messages?"] = () => undefined;
  fake.reply["POST im/v1/messages"] = (call) => {
    if (call.path !== "im/v1/messages" || limited) return undefined;
    limited = true;
    fake.drop = 1;
    return { code: 99991400, msg: "request trigger frequency limit", headers: { "x-ogw-ratelimit-reset": "0.05" } };
  };
  fake.say("在吗");
  await until(() => fake.texts().filter((words) => words === "好的").length >= 2);
  await hob!.runtime.channels.idle();
  expect(fake.sent().filter((call) => call.id)).toHaveLength(1);
  expect(hob!.runtime.channels.store.waiting(hob!.runtime.channels.store.lines()[0]!.id)).toEqual([]);
});

it("收到的：富文本里的字、链接、图片、点名都读出来，附件存下来；别的群里只理点了名的；机器人发的不理", async () => {
  await setup();
  hob!.faux.setResponses([text("看到了"), text("在群里答")]);
  const mentions = [{ key: "@_user_1", id: { open_id: BOT }, name: "纸鹤" }, { key: "@_user_2", id: { open_id: "ou_he" }, name: "小禾" }];
  fake.say("", {
    message_type: "post", mentions,
    content: JSON.stringify({ title: "周报", content: [[{ tag: "at", user_id: "@_user_1" }, { tag: "text", text: " 给" }, { tag: "at", user_id: "@_user_2" }, { tag: "text", text: "看，见" }, { tag: "a", text: "表", href: "https://a.example/t" }], [{ tag: "img", image_key: "img_x" }], [{ tag: "code_block", language: "SHELL", text: "ls" }]] }),
  });
  await until(() => fake.texts().includes("看到了"));
  expect(hob!.runtime.router.items("hob").items[0]).toMatchObject({ kind: "user", text: "周报\n 给@小禾看，见[表](https://a.example/t)\n```shell\nls\n```", files: [{}] });
  expect(fake.calls.find((call) => call.path.includes("/resources/"))).toMatchObject({ path: expect.stringMatching(/\/resources\/img_x$/) });
  const group = { chat_id: "oc_work", chat_type: "group" };
  fake.say("随便聊聊", group);
  fake.say("@_user_1 你怎么看", { ...group, mentions });
  fake.push("im.message.receive_v1", { sender: { sender_id: { open_id: USER }, sender_type: "app" }, message: { message_id: "om_x", chat_id: CHAT, chat_type: "p2p", message_type: "text", content: '{"text":"别的机器人"}' } });
  await until(() => fake.texts().includes("在群里答"));
  expect(fake.sent().at(-1)!.body.receive_id).toBe("oc_work");
  expect(asked().slice(1)).toEqual(["你怎么看"]);
});

it("分话题的对话：建一个只有他和机器人的群，一个话题一串；群里不点名也理；他开的串是新话题；开头那条删了，话题关掉", async () => {
  const id = await setup(true), { channels, store, assistantTopics } = hob!.runtime;
  expect(channels.store.state(id)).toMatchObject({ group: { id: "oc_group", user: USER } });
  hob!.faux.setResponses([text("主对话里答"), text("晾一晚再装盆"), text("再晾一天")]);
  const group = { chat_id: "oc_group", chat_type: "group" };
  fake.say("在吗", group);
  await until(() => fake.texts().includes("主对话里答"));
  expect(fake.sent().at(-1)!.body).toMatchObject({ receive_id: "oc_group" });
  const main = fake.sent().at(-1)!.id!, thread = { ...group, thread_id: "omt_1", root_id: main, parent_id: main };
  fake.say("土要晾吗", thread);
  await until(() => fake.texts().includes("晾一晚再装盆"));
  expect(fake.sent().at(-1)).toMatchObject({ path: `im/v1/messages/${main}/reply`, body: { reply_in_thread: true } });
  const [topic] = store.assistantTopics("hob");
  const added = await assistantTopics.create("hob", { title: "换盆", createdBy: "user" });
  await until(() => fake.texts().includes("### 换盆"));
  const root = fake.sent().at(-1)!.id!;
  assistantTopics.rename("hob", added.topic.id, "春天换盆");
  await until(() => fake.sent().some((call) => call.method === "PUT" && call.path.endsWith(root)));
  fake.reply[`POST im/v1/messages/${main}/reply`] = () => ({ code: 230011, msg: "The message is recalled." });
  fake.say("还要多久", thread);
  await until(() => store.assistantTopic("hob", topic!.id)!.closedAt);
  // 重连以后还用那个群；群解散了就另建一个
  await channels.startLine(id);
  await until(() => channels.live(id)?.status.state === "online");
  await channels.idle();
  expect(fake.calls.filter((call) => call.path === "im/v1/chats")).toEqual([]);
  fake.reply["GET im/v1/chats/oc_group"] = () => ({ code: 232009, msg: "chat has been dissolved" });
  await channels.startLine(id);
  await until(() => fake.calls.some((call) => call.path === "im/v1/chats"));
});

it("长连接断了自己接上；凭据失效说清楚", async () => {
  const id = await setup(), { channels } = hob!.runtime;
  hob!.faux.setResponses([text("还在")]);
  const [old] = fake.sockets;
  old!.terminate();
  await until(() => fake.sockets.size && !fake.sockets.has(old!));
  fake.say("在吗");
  await until(() => fake.texts().includes("还在"));
  channels.store.saveLine({ ...channels.store.line(id)!, secrets: { secret: "bad" } });
  await channels.startLine(id);
  await until(() => channels.lineView(id).status.state === "error");
  expect(channels.lineView(id).status.detail).toBe("App ID 或 App Secret 无效，请在飞书开放平台核对。");
  // 旧记录里没有凭据：不去问飞书，直接说要重新登录
  channels.store.saveLine({ ...channels.store.line(id)!, secrets: {} });
  await channels.startLine(id);
  await until(() => channels.lineView(id).status.detail === "缺少飞书登录信息，请在「设置 → 渠道」中重新登录。");
});

const TRIP = ["先坐船", "再走栈桥", "最后看灯塔"].map((name) => `${name}，${"风大就改天。".repeat(18)}`).join("\n\n");
const cardkit = () => fake.calls.filter((call) => call.path.startsWith("cardkit/"));

it("边写边显示：一张卡片越写越长，写完在原处换成定稿并停掉打字的效果，不另发一条", async () => {
  await setup(false, { tokensPerSecond: 30 });
  hob!.faux.setResponses([text(TRIP)]);
  fake.say("怎么走");
  await until(() => cardkit().some((call) => call.method === "PATCH"));
  const [made, ...later] = cardkit(), last = later.at(-2)!;
  expect(JSON.parse(made!.body.data)).toMatchObject({ schema: "2.0", config: { streaming_mode: true }, body: { elements: [{ tag: "markdown", element_id: "writing" }] } });
  const grown = later.slice(0, -2);
  expect(grown.length).toBeGreaterThan(0);
  for (const call of grown) { expect(call).toMatchObject({ method: "PUT", path: expect.stringMatching(/\/elements\/writing\/content$/) }); expect(TRIP).toContain(call.body.content.slice(0, 30)); }
  expect(last.method).toBe("PUT");
  expect(JSON.parse(last.body.card.data).body.elements).toEqual([{ tag: "markdown", content: TRIP }]);
  expect(JSON.parse(later.at(-1)!.body.settings).config.streaming_mode).toBe(false);
  expect(fake.sent().map(({ kind, content }) => [kind, content.type])).toEqual([["interactive", "card"]]);
}, 30_000);

it("换不成定稿就把草稿撤回，照常发一条", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  await setup(false, { tokensPerSecond: 30 });
  fake.reply["PUT cardkit/v1/cards/"] = (call) => (call.body.card ? { code: 200860, msg: "card is too large" } : undefined);
  hob!.faux.setResponses([text(TRIP)]);
  fake.say("怎么走");
  await until(() => fake.calls.some((call) => call.method === "DELETE" && /^im\/v1\/messages\/[^/]+$/.test(call.path)));
  expect(fake.sent().map(({ kind }) => kind)).toEqual(["interactive", "post"]);
  expect(fake.sent().at(-1)!.content.zh_cn.content[0][0].text).toBe(TRIP);
}, 30_000);

it("旧的机器人没有卡片权限：线路上写明怎么补，回复写完几段发几段", async () => {
  const id = await setup(false, { tokensPerSecond: 30 });
  fake.reply["POST cardkit/"] = () => ({ code: 99991672, msg: "Access denied. One of the following scopes is required: [cardkit:card:write]" });
  hob!.faux.setResponses([text(TRIP), text("好")]);
  fake.say("怎么走");
  await until(() => fake.sent().filter(({ kind }) => kind === "post").length > 1);
  expect(hob!.runtime.channels.lineView(id).status.notes).toEqual([expect.stringContaining("cardkit:card:write")]);
  await hob!.runtime.router.waitIdle("hob");
  fake.say("好的");
  await until(() => fake.texts().includes("好"));
  expect(cardkit()).toHaveLength(1);
}, 30_000);
