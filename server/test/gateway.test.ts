// 多用户的入口：真起一个端口，两个人各用各的，进不到对方那里；停用踢下线；没人用时停掉，到点再加载。
import { createHmac } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxProvider } from "@earendil-works/pi-ai";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import type { AppRecord } from "../src/apps.ts";
import { OWNER_ID } from "../src/auth/accounts.ts";
import { assistantFilesDir, parseMultiUserAndApps } from "../src/config.ts";
import { appHostUser, openGateway, publicRoute, type Gateway } from "../src/gateway.ts";
import { startHob } from "../src/main.ts";
import { hashPassword } from "../src/password.ts";
import { PiHost } from "../src/pi.ts";
import { SandboxService } from "../src/sandbox/service.ts";
import { runInUserContext } from "../src/user-context.ts";
import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import { issueCardTicket } from "../src/card-page.ts";
import { userDb } from "../src/db.ts";
import { waitFor } from "./helpers.ts";
import { fakeHosted } from "./hosted-fake.ts";

const admin = fakeHosted();
const APPS = "http://{app}--{user}.apps.test";
let home: string, port: number, base: string, gateway: Gateway, server: ReturnType<typeof serve>, now = Date.now();
const stopping = new AbortController();
const createPi = (userHome: string) => new PiHost({ home: userHome, engineDir: join(userHome, "system", "engine"), nativeProviders: [fauxProvider({ provider: "hob-faux", models: [{ id: "faux-1", contextWindow: 200_000 }] }).provider] });

interface Reply { status: number; body: any; text: string; headers: Record<string, string | string[] | undefined>; cookie: string }
/** 用 http 模块发：要能自己写 Host。 */
function ask(method: string, path: string, options: { body?: unknown; headers?: Record<string, string>; cookie?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers: { host: new URL(base).host, "accept-language": "zh-CN", ...(body ? { "content-type": "application/json", origin: base } : {}), ...(options.cookie ? { cookie: options.cookie } : {}), ...options.headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json: unknown;
        try { json = JSON.parse(text); } catch { /* 不是 JSON */ }
        resolve({ status: res.statusCode!, body: json, text, headers: res.headers, cookie: (res.headers["set-cookie"] ?? []).map((item) => item.split(";")[0]).join("; ") });
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}
const signIn = (email: string, password: string) => ask("POST", "/api/auth/sign-in", { body: { email, password } });


interface Person { id: string; cookie: string }
let owner: Person, a: Person, b: Person;
async function enrol(email: string): Promise<Person> {
  const joined = await ask("POST", "/api/auth/sign-up", { body: { email, password: "member-password" } });
  return { id: (await ask("GET", "/api/me", { cookie: joined.cookie })).body.id, cookie: joined.cookie };
}

const rename = async (who: Person, name: string) => {
  const reply = await ask("PATCH", "/api/assistants/hob", { cookie: who.cookie, body: { name } });
  expect(reply.status, reply.text).toBe(200);
};
const change = async (who: Person, patch: object) => {
  const { revision } = (await ask("GET", "/api/settings", { cookie: who.cookie })).body;
  const reply = await ask("PUT", "/api/settings", { cookie: who.cookie, body: { revision, patch } });
  expect(reply.status, reply.text).toBe(200);
};

const events = (cookie: string, origin = base) => {
  const messages: any[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/events/ws?clientId=c1`, { headers: { cookie, origin } });
  const state = { messages, ws, status: 0, closed: false };
  ws.on("open", () => { state.status = 101; });
  ws.on("message", (data) => messages.push(JSON.parse(String(data))));
  ws.on("unexpected-response", (_, response) => { state.status = response.statusCode!; });
  ws.on("close", () => { state.closed = true; });
  ws.on("error", () => undefined);
  return state;
};

beforeAll(async () => {
  // 不去下载官方插件源
  process.env.HOB_PLUGIN_OFFICIAL_URL = "http://127.0.0.1:1/index.json";
  home = mkdtempSync(join(tmpdir(), "hob-gateway-"));
  // 先占一个端口，知道公开地址再建网关
  let handler: (request: Request, remote: string | undefined) => Promise<Response> = async () => new Response("starting", { status: 503 });
  server = serve({ fetch: (request, env) => handler(request, env.incoming.socket.remoteAddress), port: 0, hostname: "127.0.0.1" });
  await new Promise<void>((done) => (server.listening ? done() : server.once("listening", done)));
  port = (server.address() as AddressInfo).port;
  base = `http://hob.test:${port}`;
  mkdirSync(join(home, "web"), { recursive: true });
  writeFileSync(join(home, "web", "index.html"), "<title>Hob page</title>");
  gateway = await openGateway({
    home, webDir: join(home, "web"), port, shutdownSignal: stopping.signal, createPi, sandboxProblem: async () => undefined, hosted: admin.hosted,
    config: { host: "127.0.0.1", port, passwordHash: hashPassword("owner-password"), cookieSecret: "server-secret", apps: { sameOrigin: false, port: false, url: APPS }, multiUser: { url: base, ownerEmail: "owner@example.com", signUp: "open" } },
    runtimeOptions: { fetchImpl: async () => new Response("{}", { status: 404 }) },
    now: () => now,
  });
  handler = gateway.fetch;
  server.on("upgrade", gateway.upgrade);
  owner = { id: OWNER_ID, cookie: (await signIn("owner@example.com", "owner-password")).cookie };
  a = await enrol("a@example.com");
  b = await enrol("b@example.com");
}, 60_000);
afterAll(async () => {
  gateway?.disconnect();
  stopping.abort();
  server?.close();
  await gateway?.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const personal = (who: Person) => runInUserContextOf(who.id);
async function runInUserContextOf(id: string) {
  const { user, release } = await gateway.pool.acquire(id);
  return { runtime: user.runtime, release, in: <T>(fn: () => T): T => runInUserContext(user.runtime.context, fn) };
}

describe("认人", () => {
  it("网页谁都能打开；接口没登录是 401；伪造别人那份服务的 Cookie 没用", async () => {
    expect((await ask("GET", "/")).text).toContain("Hob page");
    expect(await ask("GET", "/api/bootstrap")).toMatchObject({ status: 401, body: { code: "auth.required" } });
    expect((await ask("GET", "/api/plugins/oauth/callback?code=c&state=s")).text).toContain("hob://plugin-oauth?code=c&amp;state=s");
    const { user, release } = await gateway.pool.acquire(a.id);
    release();
    expect((await ask("GET", "/api/bootstrap", { cookie: `hob=${user.cookie}` })).status).toBe(401);
    // B 登录着，又带上 A 那份服务的 Cookie：还是 B
    await rename(a, "只属于甲");
    const seen = await ask("GET", "/api/bootstrap", { cookie: `${b.cookie}; hob=${user.cookie}` });
    expect(seen.status).toBe(200);
    expect(seen.text).not.toContain("只属于甲");
  });

  it("账号库没有回应时答 503，不说成没登录；恢复以后接着用", async () => {
    const { internalAdapter } = (gateway.accounts as unknown as { ctx: { internalAdapter: { findSession: unknown } } }).ctx, real = internalAdapter.findSession;
    internalAdapter.findSession = async () => { throw new Error("connect ECONNREFUSED"); };
    try {
      for (const path of ["/api/bootstrap", "/api/me"]) expect(await ask("GET", path, { cookie: a.cookie }), path).toMatchObject({ status: 503, body: { code: "unavailable" } });
      expect((await ask("GET", "/api/bootstrap")).status).toBe(401);
    } finally { internalAdapter.findSession = real; }
    expect((await ask("GET", "/api/me", { cookie: a.cookie })).status).toBe(200);
    expect((await ask("GET", "/api/me", { cookie: "better-auth.session_token=made-up" })).status).toBe(401);
  });

  it("别的网站发来的改动不收，实时连接也不让连", async () => {
    expect(await ask("POST", "/api/logout", { cookie: a.cookie, headers: { origin: "http://evil.test" } })).toMatchObject({ status: 403, body: { code: "auth.wrong_origin" } });
    const bad = events(a.cookie, "http://evil.test"), stranger = events("");
    await waitFor(() => bad.status > 0 && stranger.status > 0);
    expect([bad.status, stranger.status]).toEqual([403, 401]);
  });

  it("两个人交错地改和读，数据、设置、语言各是各的", async () => {
    await Promise.all([a, b].map((who, index) => change(who, { general: { locale: index ? "en" : "zh-CN" } })));
    const names = ["甲的助手", "乙的助手"];
    await Promise.all([a, b].map((who, index) => rename(who, names[index]!)));
    const boots = await Promise.all([a, b, a, b].map((who) => ask("GET", "/api/bootstrap", { cookie: who.cookie })));
    boots.forEach((boot, index) => {
      expect(boot.text).toContain(names[index % 2]);
      expect(boot.text).not.toContain(names[(index + 1) % 2]);
    });
    const wrong = await Promise.all([a, b].map((who) => ask("PATCH", "/api/assistants/nobody", { cookie: who.cookie, body: {} })));
    expect(wrong.map((reply) => reply.body.error)).toEqual(["助手不存在", expect.stringMatching(/^[\x20-\x7e]+$/)]);
    expect(existsSync(join(home, "users", a.id, "assistants"))).toBe(true);
  });

  it("实时消息只到自己那里", async () => {
    const mine = events(a.cookie), theirs = events(b.cookie);
    await waitFor(() => mine.status === 101 && theirs.status === 101);
    await ask("PATCH", "/api/assistants/hob", { cookie: a.cookie, body: { rule: { text: "回答写短一点" } } });
    await waitFor(() => mine.messages.some((message) => JSON.stringify(message).includes('"profile"')));
    expect(JSON.stringify(theirs.messages)).not.toContain('"profile"');
    mine.ws.close(); theirs.ws.close();
  });
});

describe("不登录就能进来的", () => {
  it("应用的主机名里写着是谁的：私有的先登录，登录的是别人就打不开，握手的令牌只由主人那份服务发", async () => {
    const his = await personal(a);
    try {
      his.in(() => {
        const assistantId = his.runtime.store.assistants()[0]!.id;
        const dir = join(assistantFilesDir(his.runtime.home, assistantId), "garden");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "index.html"), "garden page");
        his.runtime.apps.save({ id: "garden", name: "Garden", summary: "", assistantId, dir, web: true, access: "private", running: true, status: "running", since: new Date().toISOString(), createdAt: new Date().toISOString(), autostart: false } satisfies AppRecord);
      });
      const host = `garden--${a.id}.apps.test`;
      const first = await ask("GET", "/", { headers: { host, accept: "text/html" } });
      expect(first.status).toBe(302);
      const auth = new URL(first.headers.location as string);
      expect(auth.origin).toBe(base);
      const path = `${auth.pathname}${auth.search}`;
      // 没登录：去登录页，登录后回来
      expect((await ask("GET", path)).headers.location).toContain("/?next=");
      expect(await ask("GET", path, { cookie: b.cookie })).toMatchObject({ status: 403, text: "此应用仅限所有者访问。" });
      const back = new URL((await ask("GET", path, { cookie: a.cookie })).headers.location as string);
      expect(back.host).toBe(host);
      const opened = await ask("GET", `${back.pathname}${back.search}`, { headers: { host } });
      expect(opened.status).toBe(302);
      expect(await ask("GET", "/", { headers: { host }, cookie: opened.cookie })).toMatchObject({ status: 200, text: "garden page" });
      // 同名应用换一个人的主机名就没有
      expect((await ask("GET", "/", { headers: { host: `garden--${b.id}.apps.test` }, cookie: opened.cookie })).status).toBe(404);
      expect((await ask("GET", "/", { headers: { host: "garden--unobody12345.apps.test" } })).status).toBe(404);
      // 反向代理来问能不能签证书：只有 Hob 自己和确实有的应用
      const mayIssue = async (domain: string) => (await ask("GET", `/api/tls-check?domain=${domain}`)).status;
      expect(await Promise.all([new URL(base).hostname, host, `nothing--${a.id}.apps.test`, `garden--${b.id}.apps.test`, "garden--unobody12345.apps.test", "elsewhere.test", ""].map(mayIssue))).toEqual([200, 200, 404, 404, 404, 404, 404]);
      his.in(() => his.runtime.apps.remove(his.runtime.apps.get("garden")!));
    } finally { his.release(); }
  });

  it("Webhook 地址里带着是谁的，发到别人的地址上不认", async () => {
    const his = await personal(a);
    try {
      const made = await ask("POST", "/api/webhooks", { cookie: a.cookie, body: { name: "到货", assistantId: his.runtime.store.assistants()[0]!.id, delivery: "message", instruction: "记一下" } });
      expect(made.status, made.text).toBeLessThan(300);
      const { url, secret } = made.body.credential ?? made.body;
      expect(url).toMatch(new RegExp(`^${base}/u/${a.id}/api/webhooks/in/`));
      const path = new URL(url).pathname;
      const send = (to: string, key: string) => ask("POST", to, { body: { item: "番茄苗" }, headers: { origin: "", authorization: `Bearer ${key}` } });
      expect((await send(path, "wrong")).status).toBe(401);
      expect((await send(path.replace(a.id, b.id), secret)).status).toBeGreaterThanOrEqual(400);
      expect((await send(path.replace(`/u/${a.id}`, ""), secret)).status).toBe(401);
      expect((await send(path, secret)).status).toBeLessThan(300);
      await his.in(() => his.runtime.router.waitIdle(his.runtime.store.assistants()[0]!.id));
    } finally { his.release(); }
  });
});

it("不看登录的路只有这几条，别的接口带上用户 id 也进不去", () => {
  const to = (method: string, path: string) => publicRoute(method, new URL(`/u/u1${path}`, "http://hob.test").pathname)?.path;
  expect(publicRoute("GET", "/u/u1/api/card-view/ticket")).toEqual({ userId: "u1", path: "/api/card-view/ticket" });
  for (const method of ["GET", "POST", "PATCH"]) expect(to(method, "/api/card-view/ticket")).toBe("/api/card-view/ticket");
  for (const method of ["GET", "POST", "PUT"]) expect(to(method, "/api/channels/hook/line/events")).toBe("/api/channels/hook/line/events");
  expect(to("POST", "/api/webhooks/in/wh_1")).toBe("/api/webhooks/in/wh_1");
  for (const [method, path] of [
    ["DELETE", "/api/card-view/ticket"], ["GET", "/api/card-view/ticket/more"], ["GET", "/api/webhooks/in/wh_1"], ["POST", "/api/webhooks/in/wh_1/rotate"],
    ["GET", "/api/channels"], ["POST", "/api/channels/hook"], ["GET", "/api/channels/hook/line/../../../settings"], ["GET", "/api/channels/hook/line/%2e%2e/%2e%2e/%2e%2e/settings"], ["GET", "/api/settings"],
  ] as const) expect(to(method, path), `${method} ${path}`).toBeUndefined();
});

describe("停下和再起来", () => {
  // 默认开着的巡查和动态随时可能到点，先关掉，只看这里安排的事
  beforeAll(async () => { for (const who of [a, b]) await change(who, { general: { proactive: { enabled: false }, feed: { enabled: false } } }); });

  it("没人用时停掉，再来时加载回来，数据都在；开着页面的不停；主人一直在", async () => {
    const page = events(b.cookie);
    await waitFor(() => page.status === 101);
    now += 11 * 60_000;
    await gateway.pool.tick();
    expect(gateway.pool.loadedIds()).toContain(b.id);
    expect(gateway.pool.loadedIds()).toContain(OWNER_ID);
    expect(gateway.pool.loadedIds()).not.toContain(a.id);
    expect((await ask("GET", "/api/bootstrap", { cookie: a.cookie })).text).toContain("甲的助手");
    page.ws.close();
    await waitFor(() => page.closed);
  });

  it("停着的人到点前加载起来，过了点没事又停掉", async () => {
    const at = new Date(now + 3 * 3600_000);
    await gateway.pool.unload(a.id);
    await gateway.accounts.setWake(a.id, at);
    await gateway.pool.tick();
    expect(gateway.pool.loadedIds()).not.toContain(a.id);
    now = at.getTime() - 60_000;
    await gateway.pool.tick();
    expect(gateway.pool.loadedIds()).toContain(a.id);
    now = at.getTime() + 5 * 60_000;
    await gateway.pool.tick();
    expect(gateway.pool.loadedIds()).not.toContain(a.id);
  });

  it("同时来几个请求只加载一份；停到一半来的请求等停完再加载", async () => {
    await gateway.pool.unload(a.id);
    const replies = await Promise.all([1, 2, 3].map(() => ask("GET", "/api/bootstrap", { cookie: a.cookie })));
    expect(replies.map((reply) => reply.status)).toEqual([200, 200, 200]);
    const stopping = gateway.pool.unload(a.id);
    expect((await ask("GET", "/api/bootstrap", { cookie: a.cookie })).status).toBe(200);
    await stopping;
  });

  it("聊天线路：平台推到网址的照停，来了消息再加载；要一直连着才收得到消息的不停", async () => {
    // 假的聊天平台：board 推到网址，plain 要自己连出去问
    const said: string[] = [];
    const chatServer = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        if (request.url === "/post") said.push(body);
        setTimeout(() => response.end(JSON.stringify(request.url!.startsWith("/updates") ? [] : { id: `m${said.length}`, name: "机器人", key: "k" })), request.url!.startsWith("/updates") ? 50 : 0);
      });
    });
    await new Promise<void>((done) => chatServer.listen(0, "127.0.0.1", done));
    const api = `http://127.0.0.1:${(chatServer.address() as AddressInfo).port}`, fixtures = fileURLToPath(new URL("./fixtures/channels/", import.meta.url));
    const text = (text: string) => ({ tag: "markdown", content: text });
    let his = await personal(a);
    try {
      const { home: hisHome, channels, plugins, store } = his.runtime;
      const { url, plain, page } = await his.in(async () => {
        for (const id of ["board", "plain"]) {
          cpSync(join(fixtures, id), join(hisHome, "plugins", id), { recursive: true });
          writeFileSync(join(hisHome, "plugins", id, "mcp.json"), JSON.stringify({ mcpServers: { chat: { command: process.execPath, args: [join(fixtures, id, "server.mjs")] } } }));
        }
        userDb(hisHome).write("system/plugins.json", { plugins: ["board", "plain"].map((id) => ({ id, version: "1.0.0", source: "custom", enabled: true, tools: {}, config: {} })) });
        await plugins.start();
        const { id } = await channels.createLine("board", { api, secret: "s" });
        await waitFor(() => channels.lineView(id).status.state === "online");
        const { pairing: _, ...line } = channels.store.line(id)!;
        channels.store.saveLine({ ...line, owner: { userId: "bo", chatId: "hall" }, node: { kind: "assistant", assistantId: store.assistants()[0]!.id } });
        store.saveCard({ id: "c-1", card: { body: { elements: [text("去哪玩"), { tag: "button", text: "海边" }] } }, status: "open", owner: { type: "assistant", assistantId: store.assistants()[0]!.id }, at: new Date().toISOString() } as never);
        return { url: channels.lineView(id).webhook!, plain: (await channels.createLine("plain", { api, token: "token-1" })).id, page: channels.cardUrl(issueCardTicket(his.runtime, { id: "c-1" })!)! };
      });
      expect(url).toMatch(new RegExp(`^${base}/u/${a.id}/api/channels/hook/`));
      expect(await ask("GET", "/api/channels", { cookie: a.cookie })).toMatchObject({ body: { fixedUrl: true, baseUrl: base } });
      expect((await ask("PUT", "/api/channels/public-url", { cookie: a.cookie, body: { url: "https://elsewhere.test" } })).status).toBe(400);
      const { t, u } = Object.fromEntries(new URL(page).searchParams);
      expect(await ask("GET", `/u/${u}/api/card-view/${t}`)).toMatchObject({ status: 200, body: { record: { id: "c-1" } } });
      his.release();

      const later = async () => { now += 11 * 60_000; await gateway.pool.tick(); return gateway.pool.loadedIds().includes(a.id); };
      expect(await later()).toBe(true);
      expect((await ask("PATCH", `/api/channels/${plain}`, { cookie: a.cookie, body: { disabled: true } })).status).toBe(200);
      expect(await later()).toBe(false);

      const event = JSON.stringify({ type: "said", id: "e1", room: "hall", who: "bo", text: "周末去哪" });
      const pushed = await fetch(url.replace(base, `http://127.0.0.1:${port}`), { method: "POST", headers: { signature: createHmac("sha256", "s").update(event).digest("hex") }, body: event });
      expect(pushed.status).toBe(200);
      his = await personal(a);
      const assistantId = his.runtime.store.assistants()[0]!.id;
      await waitFor(() => his.runtime.router.items(assistantId, { limit: 5 }).items.some((item) => item.kind === "user" && item.text === "周末去哪" && item.via === "board"));
      // 没配模型，回不出来的原因也发回聊天里
      await waitFor(() => said.length > 0);
      for (const { id } of his.runtime.channels.store.lines()) await his.in(() => his.runtime.channels.deleteLine(id));
    } finally {
      his.release();
      chatServer.closeAllConnections();
      chatServer.close();
    }
  });

  it("先扣着的人：账号的事能做，助手、应用、Webhook、电脑、实时连接、签证书都进不去，也不给他建目录；放开以后马上能用", async () => {
    const c = await enrol("waiting@example.com"), dir = gateway.pool.homeOf(c.id);
    await admin.hold(c.id, true);
    expect((await ask("GET", "/api/me", { cookie: c.cookie })).body).toMatchObject({ held: true });
    expect((await ask("GET", "/api/auth/devices", { cookie: c.cookie })).status).toBe(200);
    for (const [method, path] of [["GET", "/api/bootstrap"], ["GET", "/api/settings"], ["GET", "/api/events"], ["POST", "/api/push/subscribe"], ["POST", "/api/assistants/hob/messages"]] as const) {
      expect(await ask(method, path, { cookie: c.cookie, ...(method === "POST" ? { body: {} } : {}) }), path).toMatchObject({ status: 403, body: { code: "account.held", error: "账号还不能用" } });
    }
    expect((await ask("POST", `/u/${c.id}/api/webhooks/in/x`, { body: {} })).status).toBe(404);
    expect((await ask("GET", "/", { headers: { host: `shop--${c.id}.apps.test` } })).status).toBe(404);
    expect((await ask("GET", `/api/tls-check?domain=shop--${c.id}.apps.test`)).status).toBe(404);
    const live = events(c.cookie);
    await waitFor(() => live.closed || live.status > 0);
    expect(live.status).toBe(403);
    const computer = new WebSocket(`ws://127.0.0.1:${port}/u/${c.id}/api/computers/link`), refused = new Promise<number>((done) => { computer.on("unexpected-response", (_, response) => done(response.statusCode!)); computer.on("error", () => undefined); });
    expect(await refused).toBe(403);
    await expect(gateway.pool.acquire(c.id)).rejects.toThrow();
    expect(existsSync(dir)).toBe(false);

    expect(admin.state.started).not.toContain(c.id);
    expect(admin.state.visited).not.toContain(c.id);
    await admin.hold(c.id, false);
    expect((await ask("GET", "/api/bootstrap", { cookie: c.cookie })).status).toBe(200);
    expect(existsSync(dir)).toBe(true);
    expect(admin.state.started).toContain(c.id);
    await waitFor(() => admin.state.visited.includes(c.id));
    await admin.manage.removeUser(c.id);
  });

  it("停用：连着的马上断开，服务停掉，应用和接口都进不去；删掉以后目录也没了", async () => {
    const page = events(b.cookie);
    const stream = new Promise<void>((done, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, path: "/api/events", headers: { cookie: b.cookie } }, (res) => { res.on("data", () => undefined); res.on("close", done); });
      req.on("error", reject);
      req.end();
    });
    await waitFor(() => page.status === 101);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(gateway.pool.loadedIds()).toContain(b.id);
    await admin.manage.patchUser(b.id, { disabled: true });
    await stream;
    await waitFor(() => page.closed);
    expect(gateway.pool.loadedIds()).not.toContain(b.id);
    expect((await ask("GET", "/api/bootstrap", { cookie: b.cookie })).status).toBe(401);
    expect((await ask("GET", "/", { headers: { host: `x--${b.id}.apps.test` } })).status).toBe(404);
    await expect(gateway.pool.acquire(b.id)).rejects.toThrow("已停用");
    expect(existsSync(join(home, "users", b.id))).toBe(true);
    await admin.manage.removeUser(b.id);
    expect(existsSync(join(home, "users", b.id))).toBe(false);
  });

  it("从没登录过的人也停得掉、删得掉；沙箱服务连不上时停用照样算数，删除要报错、账号还在", async () => {
    const signed = async (email: string) => {
      await ask("POST", "/api/auth/sign-up", { body: { email, password: "member-password" } });
      return (await gateway.accounts.search({ text: email, limit: 1, offset: 0 })).accounts[0]!.id;
    };
    const ids = [await signed("never@example.com"), await signed("later@example.com")];
    for (const id of ids) expect(existsSync(join(home, "users", id))).toBe(false);
    const service = new SandboxService({ runDir: join(home, "sandbox-run"), dataRoot: home, max: 1, diskFloor: 0, limits: { memoryMb: 512, cpus: 1, pids: 100 }, runtime: { start: async () => { throw new Error("这里不开沙箱"); } } });
    await service.listen();
    process.env.HOB_SANDBOX_SOCKET = service.socketPath;
    try {
      await admin.manage.patchUser(ids[0]!, { disabled: true });
      await admin.manage.removeUser(ids[0]!);
      expect(await gateway.accounts.get(ids[0]!)).toBeUndefined();
      await service.close();
      mkdirSync(join(home, "users", ids[1]!), { recursive: true });
      await admin.manage.patchUser(ids[1]!, { disabled: true });
      await expect(admin.manage.removeUser(ids[1]!)).rejects.toThrow();
      expect((await gateway.accounts.get(ids[1]))?.disabled).toBe(true);
    } finally { delete process.env.HOB_SANDBOX_SOCKET; }
  });
});

describe("打开多用户的条件", () => {
  const parse = (multiUser: unknown, apps: unknown = {}, env: NodeJS.ProcessEnv = {}) => parseMultiUserAndApps({ multiUser, apps }, env);
  const on = { url: "https://hob.example.com", ownerEmail: "Owner@example.com" };

  it("缺地址、缺主人邮箱、应用地址没写是谁的，都不启动并说清怎么改", () => {
    expect(parse(undefined)).toEqual({ apps: { sameOrigin: false } });
    expect(parse(on)).toEqual({ apps: { sameOrigin: false, port: false }, multiUser: { url: on.url, ownerEmail: "owner@example.com" } });
    // 不认识的键和不认识的注册方式原样留着
    expect(parse({ ...on, signUp: "gated", limits: { jobs: 1 }, sharedSearch: "yes" }).multiUser).toEqual({ url: on.url, ownerEmail: "owner@example.com", signUp: "gated", limits: { jobs: 1 } });
    expect(parse(undefined, {}, { HOB_MULTI_USER: "1", HOB_PUBLIC_URL: "https://hob.example.com/", HOB_OWNER_EMAIL: "o@example.com" }).multiUser?.url).toBe("https://hob.example.com");
    expect(() => parse({ ...on, url: "hob.example.com" })).toThrow("HOB_PUBLIC_URL");
    expect(() => parse({ ...on, ownerEmail: "" })).toThrow("HOB_OWNER_EMAIL");
    expect(() => parse(on, { url: "https://{app}.apps.example.net" })).toThrow("{user}");
    expect(() => parse(on, { url: "https://{app}{user}.apps.example.net" })).toThrow("分隔");
    expect(() => parse(on, { url: "https://{app}--{user}.hob.example.com" })).toThrow("Cookie");
    expect(() => parse(on, { sameOrigin: true })).toThrow("sameOrigin");
    expect(() => parse(undefined, { url: "https://{app}--{user}.apps.example.net" })).toThrow("{user}");
    expect(parse(on, { url: "https://{app}--{user}.apps.example.net" }).apps.url).toContain("{user}");
  });

  it("应用主机名认得出是谁的", () => {
    const template = "https://{app}--{user}.apps.example.net";
    expect(appHostUser(template, "my--shop--uabc.apps.example.net:443")).toBe("uabc");
    expect(appHostUser(template, "hob.example.com")).toBeUndefined();
    expect(appHostUser(template, "x--uabc.apps.example.net.evil.test")).toBeUndefined();
  });

  it("没有沙箱时不启动，数据目录的锁也放开", async () => {
    const other = mkdtempSync(join(tmpdir(), "hob-nosandbox-"));
    mkdirSync(join(other, "system"), { recursive: true });
    writeFileSync(join(other, "system", "config.json"), JSON.stringify({ passwordHash: hashPassword("x"), cookieSecret: "s", multiUser: { url: "http://hob.test", ownerEmail: "o@example.com", signUp: "open" } }));
    try {
      await expect(startHob({ home: other, port: 0, createPi })).rejects.toThrow("沙箱");
      const hob = await startHob({ home: other, port: 0, createPi, sandboxProblem: async () => undefined, closeGraceMs: 200 });
      expect((await fetch(`http://127.0.0.1:${hob.port}/api/auth/info`).then((res) => res.json()))).toMatchObject({ mode: "multi" });
      await hob.close();
    } finally { rmSync(other, { recursive: true, force: true }); }
  });
});
