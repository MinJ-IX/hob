// 线路：接口、配对、登录、凭据怎么存、绑定、平台推来的消息、插件带来的平台。
import { cpSync, mkdirSync, readFileSync as readPlain } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChannelsView } from "../../shared/types.ts";
import type { ChannelLoginStep } from "../src/channels/types.ts";
import { ChannelManager } from "../src/channels/manager.ts";
import { userDb } from "../src/db.ts";
import { createApp } from "../src/http.ts";
import { FULL, ME, fakePlatform } from "./channel-fake.ts";
import { makeHob, text, waitFor, type TestHob } from "./helpers.ts";
import { writeFileSync } from "./stored-files.ts";

let hob: TestHob;
afterEach(async () => {
  await hob.runtime.channels.stop();
  await hob.runtime.plugins.close();
  hob.close();
  vi.restoreAllMocks();
});

async function setup(more?: Parameters<typeof fakePlatform>[1], now?: () => number) {
  const fake = fakePlatform(FULL, more);
  hob = makeHob({}, { memory: "off", channels: { platforms: [fake.platform], ...(now ? { now } : {}) } });
  await hob.runtime.channels.start();
  const app = createApp(hob.runtime, { home: hob.home });
  const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await app.request(path, { method, headers: { "content-type": "application/json", cookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as any };
  };
  return { fake, app, api };
}

it("加线路、改、停用、删；凭据不出接口，在库里是密文，报错里也遮住", async () => {
  const { fake, api, app } = await setup();
  expect((await app.request("/api/channels")).status).toBe(401);
  expect((await api("GET", "/api/channels")).body).toEqual({ platforms: [{ id: "fake", name: "纸鹤", config: fake.platform.config }], lines: [] });
  expect((await api("POST", "/api/channels/test", { platform: "fake", values: { token: "bad-token" } })).body).toEqual({ ok: false, error: "令牌 [已隐藏] 不对" });
  expect((await api("POST", "/api/channels/test", { platform: "fake", values: { token: "good-token" } })).body).toEqual({ ok: true, botName: "纸鹤机器人" });
  expect(await api("POST", "/api/channels", { platform: "nope", values: {} })).toEqual({ status: 400, body: { error: "聊天平台不存在：nope" } });
  expect(await api("POST", "/api/channels", { platform: "fake", values: { server: "a" } })).toEqual({ status: 400, body: { error: "请填写「令牌」。" } });
  // 填错的不存下来，不会多出一条坏线路
  expect(await api("POST", "/api/channels", { platform: "fake", values: { token: "bad-token" } })).toEqual({ status: 400, body: { error: "令牌 [已隐藏] 不对" } });
  expect(hob.runtime.channels.store.lines()).toEqual([]);
  const { status, body: { line } } = await api("POST", "/api/channels", { platform: "fake", values: { token: "good-token", server: "s1" } });
  expect(status).toBe(201);
  expect(line).toMatchObject({ platform: "fake", config: { server: "s1" }, secrets: { token: true }, botName: "纸鹤机器人", status: { state: "online" }, pairing: { code: expect.stringMatching(/^[A-Z2-9]{8}$/) } });
  expect(JSON.stringify((await api("GET", "/api/channels")).body)).not.toContain("good-token");
  expect(readPlain(join(hob.home, "system/hob.db")).includes("good-token")).toBe(false);
  // 凭据留空是不改；改了配置要重连
  await api("PATCH", `/api/channels/${line.id}`, { values: { server: "s2", token: "" } });
  expect([fake.connects, fake.line.config, fake.line.secrets]).toEqual([2, { server: "s2" }, { token: "good-token" }]);
  expect((await api("PATCH", `/api/channels/${line.id}`, { disabled: true })).body.line.status).toEqual({ state: "disabled" });
  expect((await api("PATCH", `/api/channels/${line.id}`, { disabled: false })).body.line.status.state).toBe("online");
  expect((await api("PUT", "/api/channels/public-url", { url: "hob.example" })).status).toBe(400);
  expect((await api("PUT", "/api/channels/public-url", { url: "https://hob.example/" })).body).toMatchObject({ publicUrl: "https://hob.example", baseUrl: "https://hob.example" });
  expect((await api("DELETE", `/api/channels/${line.id}`)).body).toEqual({ ok: true });
  expect((await api("DELETE", `/api/channels/${line.id}`)).status).toBe(404);
});

it("配对：码不对、过期都说清楚，群里发的不理；认了主人以后别人说话不理；重新配对换人", async () => {
  let now = Date.now();
  const { fake, api } = await setup({}, () => now);
  const { id } = await hob.runtime.channels.createLine("fake", { token: "good-token" });
  hob.runtime.channels.bindLine(id, null);
  const code = () => hob.runtime.channels.store.line(id)!.pairing!.code;
  const idle = () => hob.runtime.channels.idle();
  fake.say(code(), { private: false });
  fake.say("/start");
  fake.say("ABCD2345");
  await idle();
  // 八个汉字和八位配对码字数一样、字节数不一样
  fake.say("你好请问你是谁啊");
  await idle();
  now += 25 * 3600_000;
  fake.say(code());
  await idle();
  expect(fake.texts()).toEqual(["请发送 Hob 中显示的配对码以完成配对。", "配对码不正确，请核对 Hob 中显示的配对码后重新发送。", "请发送 Hob 中显示的配对码以完成配对。", "配对码已过期，请在 Hob 的「设置 → 渠道」中重新生成后发送。"]);
  await api("POST", `/api/channels/${id}/pairing`);
  fake.say(`/start ${code().toLowerCase()}`);
  await idle();
  expect(hob.runtime.channels.lineView(id)).toMatchObject({ owner: { ...ME, chatId: "chat-1" } });
  fake.say("在吗");
  await idle();
  expect(fake.texts().slice(4)).toEqual(["配对成功。请在 Hob 的「设置 → 渠道」中为该线路选择对话对象。", "该线路尚未选择对话对象，请在 Hob 的「设置 → 渠道」中选择。"]);
  expect((await api("DELETE", `/api/channels/${id}/owner`)).body.line.owner).toBeUndefined();
  fake.say(code(), { from: { userId: "u-2" }, chat: { chatId: "chat-2" } });
  await idle();
  expect(hob.runtime.channels.lineView(id).owner).toEqual({ userId: "u-2", chatId: "chat-2" });
});

it("绑定：一个对话一条线路；助手摘要带徽标，话题跟着；归档助手自动解绑", async () => {
  const { api } = await setup();
  const { store, channels } = hob.runtime;
  store.saveAssistant({ ...store.assistant("hob")!, id: "chef", name: "厨子", primary: false, topics: true });
  const [a, b] = [await channels.createLine("fake", { token: "good-token" }), await channels.createLine("fake", { token: "good-token" })];
  const node = { kind: "assistant", assistantId: "chef" };
  expect((await api("PUT", `/api/channels/${a.id}/binding`, { node: { kind: "assistant" } })).status).toBe(400);
  expect((await api("PUT", `/api/channels/${a.id}/binding`, { node })).body.line.node).toEqual(node);
  expect(await api("PUT", `/api/channels/${b.id}/binding`, { node })).toMatchObject({ status: 409, body: { error: "「厨子」已连接其他线路，请先解除连接。" } });
  const { topic } = await hob.runtime.assistantTopics.create("chef", { title: "做汤" });
  expect(topic.channel).toEqual({ platform: "fake", lineId: a.id, follow: true });
  expect(hob.runtime.router.summary(store.assistant("chef")!).channel).toEqual({ platform: "fake", lineId: a.id });
  expect((await api("POST", "/api/assistants/chef/archive")).status).toBe(200);
  expect(channels.lineView(a.id).node).toBeUndefined();
});

it("要登录的平台：扫码、验证码一步步走，登好就有线路和主人；重新登录换凭据，不丢绑定", async () => {
  const steps: ChannelLoginStep[] = [], values: unknown[] = [];
  let cancelled = 0;
  const login = {
    start: async (line: { secrets: Record<string, string> }) => { values.push(line.secrets); return { sessionId: "p-1", step: { kind: "qr" as const, qrUrl: "https://login.example/abc", message: "用手机扫" } }; },
    poll: async () => steps.shift()!,
    submit: async (_id: string, given: Record<string, string>) => { values.push(given); return steps.shift()!; },
    cancel: async () => { cancelled += 1; },
  };
  const { fake, api } = await setup({ platform: { login, config: [] } });
  const start = await api("POST", "/api/channels/login/start", { platform: "fake" });
  expect(start.body.step).toMatchObject({ kind: "qr", qrSvg: expect.stringContaining("<svg"), message: "用手机扫" });
  steps.push({ kind: "code", needsInput: { key: "code", label: "验证码" } }, { kind: "done", botName: "小纸鹤", secrets: { session: "sess-1" }, state: { cursor: 3 }, owner: { ...ME, chatId: "chat-1" } });
  expect((await api("GET", `/api/channels/login/${start.body.sessionId}`)).body.step.needsInput.label).toBe("验证码");
  const done = await api("POST", `/api/channels/login/${start.body.sessionId}/submit`, { values: { code: "42" } }), { id } = done.body.line;
  expect(done.body.line).toMatchObject({ owner: ME, botName: "纸鹤机器人" });
  expect(done.body.line.pairing).toBeUndefined();
  expect([fake.line.secrets, fake.line.state]).toEqual([{ session: "sess-1" }, { cursor: 3 }]);
  expect((await api("GET", `/api/channels/login/${start.body.sessionId}`)).status).toBe(404);
  hob.runtime.channels.bindLine(id, { kind: "assistant", assistantId: "hob" });

  const again = await api("POST", "/api/channels/login/start", { lineId: id });
  steps.push({ kind: "done", secrets: { session: "sess-2" } });
  const next = await api("GET", `/api/channels/login/${again.body.sessionId}`);
  expect(next.body.line).toMatchObject({ id, node: { kind: "assistant", assistantId: "hob" }, owner: ME });
  expect([fake.line.secrets, values]).toEqual([{ session: "sess-2" }, [{}, { code: "42" }, { session: "sess-1" }]]);
  const third = await api("POST", "/api/channels/login/start", { platform: "fake" });
  await api("POST", `/api/channels/login/${third.body.sessionId}/cancel`);
  expect(cancelled).toBe(1);
});

it("早先版本写下的线路缺字段：整页照常打开，缺凭据的写明要重新填写，填好接着用；别的线路不受影响", async () => {
  const { fake } = await setup();
  const { id } = await hob.runtime.channels.createLine("fake", { token: "good-token" });
  await hob.runtime.channels.stop();
  // 那时凭据另放，去处和话题串只记一个编号
  const db = userDb(hob.home), lines = db.read<{ lines: object[] }>("system/channels.json", { lines: [] }).lines, createdAt = "2026-01-05T08:00:00.000Z";
  const old = { platform: "fake", owner: { userId: "ann", chatId: "ann" }, createdAt };
  db.write("system/channels.json", { version: 1, lines: [...lines, { ...old, id: "ln-old", config: { server: "s1" } }, { ...old, id: "ln-bare" }, { ...old, id: "ln-gone", platform: "fax" }, null] });
  db.write("system/channel-map.json", { version: 1, destinations: { "a:old": "ln-old", "a:odd": null }, destinationSince: { "a:old": createdAt }, lines: { "ln-old": { threads: { "a:old:t": "77" }, messages: [], state: { offset: 5 } }, "ln-bare": null } });

  const again = hob.runtime.channels = new ChannelManager(hob.runtime, { platforms: [fake.platform] });
  await again.start();
  const refill = { state: "error", detail: "缺少「令牌」，请重新填写。" };
  expect(again.view().lines.map((line) => [line.id, line.secrets, line.status])).toEqual([
    [id, { token: true }, { state: "online" }], ["ln-old", { token: false }, refill], ["ln-bare", { token: false }, refill], ["ln-gone", {}, { state: "error", detail: "该平台的插件未安装或已停用。" }],
  ]);
  const node = { kind: "assistant", assistantId: "old" } as const;
  expect([again.store.destination(node), again.store.nodeOfThread("ln-old", "77"), again.store.state("ln-old")]).toEqual([{ to: "ln-old", since: createdAt }, "a:old:t", { offset: 5 }]);

  expect(await again.updateLine("ln-old", { values: { server: "s1", token: "good-token" } })).toMatchObject({ secrets: { token: true }, status: { state: "online" }, owner: { chatId: "ann" } });
});

it("平台推消息的网址不看登录，原样交给平台；别的线路、没有这个本事的平台是 404", async () => {
  const requests: unknown[] = [];
  const { api, app } = await setup({ connection: { webhook: async (request) => { requests.push(request); return { status: 202, headers: { "Content-Type": "text/html", "x-ok": "1", "set-cookie": "hob=evil" }, body: "<script>ok</script>" }; } } });
  const { id } = await hob.runtime.channels.createLine("fake", { token: "good-token" });
  expect(((await api("GET", "/api/channels")).body as ChannelsView).lines[0]!.webhook).toBe("");
  await api("PUT", "/api/channels/public-url", { url: "https://hob.example" });
  expect(((await api("GET", "/api/channels")).body as ChannelsView).lines[0]!.webhook).toBe(`https://hob.example/api/channels/hook/${id}`);
  const response = await app.request(`/api/channels/hook/${id}/events?x=1`, { method: "POST", headers: { "x-sign": "abc", cookie: "hob=mine" }, body: "{\"a\":1}" });
  // 这里是 Hob 自己的域名：插件回的网页不能执行，登录用的 Cookie 进不去也写不出来
  expect([response.status, await response.text(), Object.fromEntries(response.headers)]).toEqual([202, "<script>ok</script>", {
    "content-type": "text/html", "content-security-policy": "sandbox; default-src 'none'", "x-content-type-options": "nosniff",
  }]);
  expect((requests[0] as { headers: object }).headers).not.toHaveProperty("cookie");
  expect(requests).toEqual([{ method: "POST", path: "/events", query: { x: "1" }, headers: expect.objectContaining({ "x-sign": "abc" }), body: "{\"a\":1}" }]);
  expect((await app.request("/api/channels/hook/ln-none", { method: "POST" })).status).toBe(404);
  const huge = new ReadableStream({ pull: (stream) => stream.enqueue(new Uint8Array(1024 * 1024)) });
  expect((await app.request(`/api/channels/hook/${id}`, { method: "POST", body: huge, duplex: "half" } as RequestInit)).status).toBe(413);
  expect(requests).toHaveLength(1);
});

describe("插件带来的平台", () => {
  it("装好就能加线路、说话；停用插件线路就停，重新启用自己接上", async () => {
    const sent: string[] = [], updates = [{ id: 1, from: "ann", text: "" }];
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", async () => {
        const url = new URL(request.url!, "http://x");
        if (url.pathname === "/send") { sent.push(JSON.parse(body).text); return response.end(JSON.stringify({ id: `m${sent.length}` })); }
        if (url.pathname === "/me") return response.end(JSON.stringify({ name: "纸条机器人" }));
        await new Promise((done) => setTimeout(done, 20));
        response.end(JSON.stringify(updates.filter((item) => item.text && item.id > Number(url.searchParams.get("after")))));
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const { api } = await setup();
      const { plugins, channels } = hob.runtime, fixtures = fileURLToPath(new URL("./fixtures/channels/", import.meta.url));
      mkdirSync(join(hob.home, "plugins"), { recursive: true });
      cpSync(join(fixtures, "plain"), join(hob.home, "plugins/plain"), { recursive: true });
      writeFileSync(join(hob.home, "plugins/plain/mcp.json"), JSON.stringify({ mcpServers: { chat: { command: process.execPath, args: [join(fixtures, "plain/server.mjs")] } } }));
      writeFileSync(join(hob.home, "system/plugins.json"), JSON.stringify({ plugins: [{ id: "plain", version: "1.0.0", source: "custom", enabled: true, tools: {}, config: {} }] }));
      await plugins.start();
      expect(channels.view().platforms.map((platform) => platform.name)).toEqual(["纸鹤", "纸条"]);
      const { id } = await channels.createLine("plain", { api: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: "token-123456" });
      channels.bindLine(id, { kind: "assistant", assistantId: "hob" });
      await waitFor(() => channels.lineView(id).status.state === "online");
      hob.faux.setResponses([text("到了四封信")]);
      updates[0] = { id: 1, from: "ann", text: channels.store.line(id)!.pairing!.code };
      await waitFor(() => sent.length === 1);
      updates.push({ id: 2, from: "ann", text: "有信吗" });
      await waitFor(() => sent.length === 2);
      expect(sent[1]).toBe("到了四封信");

      expect((await api("PATCH", "/api/plugins/plain", { enabled: false })).status).toBe(200);
      await waitFor(() => channels.lineView(id).status.state === "error");
      expect(channels.lineView(id).status.detail).toBe("该平台的插件未安装或已停用。");
      expect(channels.view().platforms).toHaveLength(1);
      expect((await api("PATCH", "/api/plugins/plain", { enabled: true })).status).toBe(200);
      await waitFor(() => channels.lineView(id).status.state === "online");
      hob.faux.setResponses([text("又来一封")]);
      updates.push({ id: 3, from: "ann", text: "还有吗" });
      await waitFor(() => sent.length === 3);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
