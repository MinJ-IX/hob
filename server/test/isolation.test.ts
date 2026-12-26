// 一台服务器上两个人互相看不见：把所有接口列出来，用乙的身份、带着甲的 id 一条条打；两个人同时读也不串。
// 也不能拖垮别人：发很大的东西、开很多连接、让 Hob 去取没完没了的内容、填一个算不完的正则。
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { fauxProvider } from "@earendil-works/pi-ai";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { OWNER_ID } from "../src/auth/accounts.ts";
import { holding } from "../src/bounds.ts";
import { issueCardTicket } from "../src/card-page.ts";
import { parseFeed } from "../src/feed-watch.ts";
import { fetchFeedLink } from "../src/feed.ts";
import { MAX_OPEN, openGateway, type Gateway } from "../src/gateway.ts";
import { hashPassword } from "../src/password.ts";
import { fetchPage } from "../src/page-text.ts";
import { PiHost } from "../src/pi.ts";
import { openOwnPort } from "../src/sandbox/public-address.ts";
import { urisMatchUrl } from "../src/uri-match.ts";
import { runInUserContext } from "../src/user-context.ts";
import type { LoadedUser } from "../src/user-pool.ts";
import { FULL, fakePlatform } from "./channel-fake.ts";

const BASE = "http://hob.test";
/** 不停往外发的，和专门去连外面的 */
const SKIP = /^\/api\/(events|desktop\/|plugins\/sources|plugins\/oauth|providers\/(test|discover))/;

interface Person { id: string; cookie: string; user: LoadedUser; mark: string; ids: string[]; line: string; hook: string; ticket: string }
let home: string, gateway: Gateway, a: Person, b: Person, ownerCookie: string;
const stopping = new AbortController();
let peer = 0;

async function ask(method: string, path: string, options: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const { body: given } = options, stream = given instanceof ReadableStream;
  const response = await gateway.fetch(new Request(`${BASE}${path}`, {
    method,
    headers: { host: "hob.test", "accept-language": "zh-CN", ...(method === "GET" ? {} : { origin: BASE, "content-type": "application/json" }), ...(options.cookie ? { cookie: options.cookie } : {}), ...options.headers },
    ...(given === undefined ? {} : { body: stream ? given : JSON.stringify(given), ...(stream ? { duplex: "half" } : {}) }),
  } as RequestInit), `10.0.0.${peer = (peer % 250) + 1}`);
  const text = await response.text();
  let body: any;
  try { body = JSON.parse(text); } catch { /* 不是 JSON */ }
  return { status: response.status, text, body, cookie: response.headers.getSetCookie().map((item) => item.split(";")[0]).join("; ") };
}

const ok = async (method: string, path: string, who: { cookie: string }, body?: unknown) => {
  const reply = await ask(method, path, { cookie: who.cookie, body });
  expect(reply.status, `${method} ${path} ${reply.text}`).toBeLessThan(300);
  return reply.body;
};

/** 一个人的各种数据都放一点，每样里都带着他的记号。 */
async function person(email: string, mark: string): Promise<Person> {
  const { cookie } = await ask("POST", "/api/auth/sign-up", { body: { email, password: "member-password" } });
  const { id } = (await ask("GET", "/api/me", { cookie })).body;
  const { user } = await gateway.pool.acquire(id);
  const who: Person = { id, cookie, user, mark, ids: [], line: "", hook: "", ticket: "" };
  const { revision } = await ok("GET", "/api/settings", who);
  await ok("PUT", "/api/settings", who, { revision, patch: { general: { aboutYou: { name: mark }, proactive: { enabled: false }, feed: { enabled: false } } } });
  await ok("PUT", "/api/rules", who, { rules: [{ text: `${mark} 的规则` }] });
  await ok("PATCH", "/api/assistants/hob", who, { name: `${mark} 助手` });
  const group = await ok("POST", "/api/groups", who, { name: `${mark} 群`, purpose: "看看", members: ["hob"], ownerId: "hob" });
  const hook = await ok("POST", "/api/webhooks", who, { name: `${mark} 通知`, assistantId: "hob", delivery: "message", instruction: "记一下" });
  const shelf = await ok("POST", "/api/knowledge/collections", who, { name: `${mark} 资料` });
  const file = join(user.runtime.home, "assistants", "hob", "files", "note.txt");
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, `${mark} 的笔记`);
  const { line } = await ok("POST", "/api/channels", who, { platform: "fake", values: { token: "good-token", server: `${mark} 的机器人` } });
  await vi.waitFor(async () => expect((await ok("GET", "/api/channels", who)).lines[0].status.state).toBe("online"), 20_000);
  const card = `card-${id}`;
  user.runtime.store.saveCard({ id: card, owner: { kind: "assistant", assistantId: "hob" }, card: { type: "Card", body: [{ type: "Text", text: `${mark} 的卡片` }] }, createdAt: new Date().toISOString() } as never);
  Object.assign(who, { line: line.id, hook: hook.webhook.endpointId, ticket: issueCardTicket(user.runtime, { id: card }) });
  who.ids = [card, ...[JSON.stringify([group, hook, shelf, line])].flatMap((text) => [...text.matchAll(/"(?:id|endpointId)":"([^"]+)"/g)].map((match) => match[1]!))];
  return who;
}

/** 接口地址里的参数换成甲的 id：每个 id 各来一遍。 */
function paths(user: LoadedUser, ids: string[]): { method: string; path: string }[] {
  const seen = new Set<string>();
  for (const { method, path } of user.app.routes) {
    if (!path.startsWith("/api/") || path.includes("*") || SKIP.test(path) || !["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) continue;
    const filled = /:\w+/.test(path) ? ids.map((id) => path.replace(/:\w+(\{[^}]*\})?/g, encodeURIComponent(id))) : [path];
    for (const each of filled) seen.add(`${method} ${each}`);
  }
  return [...seen].map((line) => ({ method: line.split(" ")[0]!, path: line.slice(line.indexOf(" ") + 1) }));
}

beforeAll(async () => {
  process.env.HOB_PLUGIN_OFFICIAL_URL = "http://127.0.0.1:1/index.json";
  home = realpathSync(mkdtempSync(join(tmpdir(), "hob-isolation-")));
  gateway = await openGateway({
    home, webDir: join(home, "web"), port: 1, shutdownSignal: stopping.signal, sandboxProblem: async () => undefined,
    createPi: (userHome) => new PiHost({ home: userHome, engineDir: join(userHome, "system", "engine"), nativeProviders: [fauxProvider({ provider: "hob-faux", models: [{ id: "faux-1", contextWindow: 200_000 }] }).provider] }),
    config: { host: "127.0.0.1", port: 1, passwordHash: hashPassword("owner-password"), cookieSecret: "server-secret", apps: { sameOrigin: false, port: false }, multiUser: { url: BASE, ownerEmail: "owner@example.com", signUp: "open" } },
    runtimeOptions: {
      fetchImpl: async () => new Response("{}", { status: 404 }),
      channels: { platforms: [fakePlatform(FULL, { connection: { webhook: async ({ body }) => ({ status: 200, body: `收到 ${body}` }) } }).platform] },
    },
  });
  ownerCookie = (await ask("POST", "/api/auth/sign-in", { body: { email: "owner@example.com", password: "owner-password" } })).cookie;
  a = await person("a@example.com", "甲甲甲");
  b = await person("b@example.com", "乙乙乙");
}, 60_000);
afterAll(async () => {
  stopping.abort();
  await gateway?.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe("两个人互相看不见", () => {
  it("两个人同时把能读的都读一遍，谁的都没串到对方那里", async () => {
    const reads = paths(a.user, []).filter((item) => item.method === "GET");
    expect(reads.length).toBeGreaterThan(25);
    const seen = { [a.mark]: 0, [b.mark]: 0 };
    await Promise.all(reads.flatMap(({ path }) => [[a, b], [b, a]].map(async ([me, other]) => {
      const { text } = await ask("GET", path, { cookie: me!.cookie });
      expect(text.includes(other!.mark) || text.includes(other!.id), `${path} 里有别人的东西`).toBe(false);
      if (text.includes(me!.mark)) seen[me!.mark]! += 1;
    })));
    // 记号真的放进去了，上面那句才有意义
    expect(Math.min(...Object.values(seen))).toBeGreaterThan(3);
  });

  it("乙拿着甲的 id 打每一个接口：读不到甲的内容，也改不了甲的东西", async () => {
    expect(a.ids.length).toBeGreaterThan(2);
    const look = async () => JSON.stringify(await Promise.all(["/api/groups", "/api/rules", "/api/webhooks", "/api/knowledge", "/api/settings", "/api/channels"].map(async (path) => (await ok("GET", path, a)))));
    const before = await look();
    const note = join(a.user.runtime.home, "assistants", "hob", "files", "note.txt");
    for (const { method, path } of paths(b.user, a.ids)) {
      if (!path.includes(a.ids[0]!) && !a.ids.some((id) => path.includes(id))) continue;
      const reply = await ask(method, path, { cookie: b.cookie, ...(method === "GET" ? {} : { body: { name: "改掉", text: "改掉" } }) });
      expect(reply.text.includes(a.mark), `${method} ${path}`).toBe(false);
    }
    for (const path of [note, `${b.user.runtime.home}/../${a.id}/assistants/hob/files/note.txt`]) {
      expect((await ask("GET", `/api/files?path=${encodeURIComponent(path)}`, { cookie: b.cookie })).status).toBe(403);
    }
    expect((await ask("GET", `/api/files?path=${encodeURIComponent(note)}`, { cookie: a.cookie })).text).toContain(a.mark);
    expect(await look()).toBe(before);
  });
});

describe("碰得到整台机器的，只有机器主人能用", () => {
  it("网络代理、云桌面连接、Claude Code、备份：别人改不了，也看不到备份", async () => {
    const { revision, settings } = await ok("GET", "/api/settings", b);
    const refused = { status: 403, body: { code: "forbidden.host_setting", error: "此项由服务方统一设置，当前账号无权修改。" } };
    const target = { ...settings.backup, targetType: "local", local: { path: tmpdir() } };
    for (const [method, path, body] of [
      ["PUT", "/api/settings", { revision, patch: { general: { proxy: "http://10.0.0.1:8080" } } }],
      ["PUT", "/api/desktop", { revision, url: "http://10.0.0.1:8080", enabled: true }],
      ["PUT", "/api/claude", { revision, claude: { enabled: true, plan: "pro", executable: "/bin/sh" } }],
      ["PUT", "/api/backup", { revision, backup: target }],
      ["POST", "/api/backup/test", { backup: target }],
      ["POST", "/api/backup/run", {}],
      ["GET", "/api/backup/archives", undefined],
      ["GET", "/api/backup", undefined],
    ] as const) expect(await ask(method, path, { cookie: b.cookie, body }), `${method} ${path}`).toMatchObject(refused);
    // 自己的设置照改；页面把没变的代理一起交上来也行
    await ok("PUT", "/api/settings", b, { revision, patch: { general: { proxy: "", timezone: "Asia/Tokyo" } } });
    expect((await ok("GET", "/api/claude", b)).status).toEqual({ found: false, loggedIn: false });
    await ok("GET", "/api/backup", { cookie: ownerCookie });
  });

  it("工作目录：别人填什么都不行，填不存在的也看不出区别；机器主人照旧", async () => {
    const outside = mkdtempSync(join(tmpdir(), "hob-outside-"));
    try {
      const make = (cookie: string, cwd: string) => ask("POST", "/api/groups", { cookie, body: { name: "看目录", purpose: "看看", members: ["hob"], ownerId: "hob", cwd } });
      const replies = await Promise.all([outside, "/no/such/dir", "~", a.user.runtime.home, b.user.runtime.home].map((cwd) => make(b.cookie, cwd)));
      expect(new Set(replies.map((reply) => reply.body.error))).toEqual(new Set(["不支持绑定其他工作目录，文件统一保存在助手的工作目录中。"]));
      expect((await make(ownerCookie, outside)).status).toBeLessThan(300);
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });
});

it("替普通用户发的请求只连公网和他自己的端口：连不到服务器的内网，主人连着的连接也不能接着用", async () => {
  const seen: string[] = [];
  const inside = createServer((request, response) => {
    seen.push(request.url!);
    if (request.url === "/away") response.writeHead(302, { location: `http://127.0.0.2:${port}/moved` }).end();
    else response.setHeader("content-type", "application/json").end("{}");
  });
  await new Promise<void>((resolve) => inside.listen(0, "0.0.0.0", resolve));
  const { port } = inside.address() as AddressInfo;
  const as = <T>(who: Person, run: () => Promise<T>) => runInUserContext(who.user.runtime.context, run);
  const why = (error: { cause?: { code?: string } }) => error.cause?.code;
  try {
    const typed = { url: `http://127.0.0.1:${port}/index.json` };
    expect((await ask("POST", "/api/plugins/sources", { cookie: ownerCookie, body: typed })).body).toEqual({ error: "插件源索引无效" });
    expect(seen.splice(0)).toEqual(["/index.json"]);
    // 普通用户不能再加插件源；早先加的刷新时也只连公网
    expect((await ask("POST", "/api/plugins/sources", { cookie: b.cookie, body: typed })).body).toEqual({ error: "此项由服务方统一设置，当前账号无权修改。" });
    await expect(as(b, () => b.user.runtime.plugins.store.sources.add(typed.url))).rejects.toMatchObject({ cause: { code: "EHOBPRIVATE" } });
    // 模型服务的地址在填的时候就说
    expect((await ask("POST", "/api/providers/discover", { cookie: b.cookie, body: { api: "openai-completions", apiKey: "sk-test", baseUrl: "http://192.168.1.20:11434/v1" } })).body).toEqual({ error: "192.168.1.20 是内网或本机地址，不允许连接" });
    for (const host of ["127.0.0.1", "localhost", "[::1]", "[::ffff:127.0.0.1]", "2130706433", "0.0.0.0"]) {
      expect(await as(b, () => fetch(`http://${host}:${port}/`).then(() => "连上了", why)), host).toBe("EHOBPRIVATE");
    }
    const close = openOwnPort(b.user.runtime.home, port);
    expect((await as(b, () => fetch(`http://127.0.0.1:${port}/mine`))).status).toBe(200);
    expect(await as(a, () => fetch(`http://127.0.0.1:${port}/`).then(() => "连上了", why))).toBe("EHOBPRIVATE");
    expect(await as(b, () => fetch(`http://127.0.0.1:${port}/away`).then(() => "连上了", why))).toBe("EHOBPRIVATE");
    close();
    expect(await as(b, () => fetch(`http://127.0.0.1:${port}/`).then(() => "连上了", why))).toBe("EHOBPRIVATE");
    expect(seen).toEqual(["/mine", "/away"]);
  } finally { inside.closeAllConnections(); inside.close(); }
});

it("主人的 id 固定，别人的目录在 users/ 下", () => {
  expect(gateway.pool.homeOf(OWNER_ID)).toBe(home);
  expect(a.user.runtime.home).toBe(join(home, "users", a.id));
});

it("不用登录的那几条地址：别人的线路、卡片票、Webhook 换到自己名下打不开，也绕不到别的接口", async () => {
  const push = (who: string, path: string, body: unknown = "你好") => ask("POST", `/u/${who}${path}`, { body });
  expect(await push(a.id, `/api/channels/hook/${a.line}`)).toMatchObject({ status: 200, text: '收到 "你好"' });
  expect((await push(b.id, `/api/channels/hook/${a.line}`)).status).toBe(404);
  expect((await push(b.id, `/api/webhooks/in/${a.hook}`)).status).toBe(404);
  // 平台推来的带着浏览器的登录也一样：这条路只认地址，不认人
  expect((await ask("POST", `/u/${b.id}/api/channels/hook/${a.line}`, { cookie: a.cookie, body: {} })).status).toBe(404);

  expect((await ask("GET", `/u/${a.id}/api/card-view/${a.ticket}`)).text).toContain(`${a.mark} 的卡片`);
  expect((await ask("GET", `/u/${b.id}/api/card-view/${a.ticket}`)).status).toBe(410);
  const [body, signature] = a.ticket.split(".") as [string, string];
  const forged = Buffer.from(Buffer.from(body, "base64url").toString().replace(/card-\w+/, `card-${b.id}`)).toString("base64url");
  for (const ticket of [`${forged}.${signature}`, `${forged}.`, forged, "%00", "x.y"]) expect((await ask("GET", `/u/${a.id}/api/card-view/${ticket}`)).status, ticket).toBe(410);

  for (const path of [
    "/api/settings", "/api/channels", "/api/me", "/api/files?path=/etc/passwd", `/api/channels/hook/${a.line}/../../../settings`, `/api/channels/hook/%2e%2e/%2e%2e/settings`,
    "/api/card-view/x/../../settings", "/api/channels/hook/..%2f..%2fsettings", "//api/settings", "/api/webhooks",
  ]) for (const method of ["GET", "POST"]) {
    const reply = await ask(method, `/u/${a.id}${path}`, { cookie: b.cookie, ...(method === "GET" ? {} : { body: {} }) });
    expect(reply.text.includes(a.mark) || reply.text.includes("revision"), `${method} ${path} ${reply.text.slice(0, 80)}`).toBe(false);
  }
});

describe("一个人拖不垮大家", () => {
  /** 一直给，直到对方不要了；返回给了多少 */
  const endless = (chunk = new Uint8Array(256 * 1024).fill(32)) => {
    const flow = { sent: 0, body: new ReadableStream<Uint8Array>({ pull: (controller) => { flow.sent += chunk.length; if (flow.sent > 80 * 1024 * 1024) controller.close(); else controller.enqueue(chunk); } }) };
    return flow;
  };
  const MB = 1024 * 1024;

  it("太大的请求不收进内存：没登录的只收一点点，登录了的也有上限", async () => {
    const large = { email: "x@example.com", password: "x".repeat(100_000) };
    for (const path of ["sign-in", "sign-up", "app/password", "forgot", "invite"]) expect((await ask("POST", `/api/auth/${path}`, { body: large })).status, path).toBe(413);
    expect(await ask("PUT", "/api/rules", { cookie: b.cookie, body: {}, headers: { "content-length": String(20 * MB) } })).toMatchObject({ status: 413, body: { code: "too_large" } });
    expect((await ask("POST", "/api/uploads", { cookie: b.cookie, body: {}, headers: { "content-length": String(300 * MB) } })).status).toBe(413);
    // 不说有多大、一直发
    for (const [path, options, most] of [["/api/auth/sign-in", {}, 1], ["/api/rules", { cookie: b.cookie }, 20], [`/u/${b.id}/api/channels/hook/${b.line}`, {}, 20]] as const) {
      const flow = endless();
      expect((await ask(path === "/api/rules" ? "PUT" : "POST", path, { ...options, body: flow.body })).status, path).toBeGreaterThanOrEqual(400);
      expect(flow.sent, path).toBeLessThan(most * MB);
    }
    await ok("GET", "/api/rules", b);
    // 收到一半才发现收不下的，也说得出原因
    const usual = { ...holding }, send = () => {
      const form = new FormData();
      form.append("file", new File([new Uint8Array(3 * MB)], "big.bin"));
      const { body, headers } = new Response(form);
      return ask("POST", "/api/uploads?assistantId=hob", { cookie: b.cookie, body, headers: { "content-type": headers.get("content-type")! } });
    };
    try {
      holding.all = MB;
      expect(await send()).toMatchObject({ status: 503, body: { code: "busy", error: "服务器正在接收的内容过多，请稍后再试。" } });
      Object.assign(holding, { max: MB, all: 100 * MB });
      expect(await send()).toMatchObject({ status: 413 });
    } finally { Object.assign(holding, usual); }
    expect((await send()).status).toBe(200);
  });

  it("替他取的内容边收边数：没完没了的、压缩过的、同时来很多份的都会停下，停下以后照常能用；机器主人不受限", async () => {
    const bomb = gzipSync(Buffer.alloc(30 * MB));
    let sent = 0;
    const flood = function* () { for (; sent < 500 * MB; sent += MB) yield Buffer.alloc(MB); };
    const server = createServer((request, response) => {
      if (request.url === "/bomb") response.writeHead(200, { "content-encoding": "gzip" }).end(bomb);
      else if (request.url === "/small") response.end("好了");
      else Readable.from(flood()).pipe(response);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo, close = openOwnPort(b.user.runtime.home, port), usual = { ...holding };
    const get = (path: string) => runInUserContext(b.user.runtime.context, () => fetch(`http://127.0.0.1:${port}${path}`));
    holding.max = 10 * MB;
    try {
      await expect(get("/flood").then((response) => response.text())).rejects.toThrow("内容过大，接收已中止。");
      expect(sent).toBeLessThan(40 * MB);
      await expect(get("/bomb").then((response) => response.arrayBuffer())).rejects.toThrow("内容过大");
      const several = await Promise.allSettled(Array.from({ length: 4 }, () => get("/bomb").then((response) => response.arrayBuffer())));
      expect(several.every(({ status }) => status === "rejected")).toBe(true);
      // 每个人都没超，加起来超了也停
      Object.assign(holding, { max: 100 * MB, all: 20 * MB });
      await expect(get("/bomb").then((response) => response.arrayBuffer())).rejects.toThrow("服务器正在接收的内容过多");
      // 前面那些不再占着
      const small = await get("/small");
      expect([small.url, small.status, await small.text()]).toEqual([`http://127.0.0.1:${port}/small`, 200, "好了"]);
      expect((await fetch(`http://127.0.0.1:${port}/bomb`).then((response) => response.arrayBuffer())).byteLength).toBe(30 * MB);
    } finally { Object.assign(holding, usual); close(); server.closeAllConnections(); server.close(); }
  });

  it("别人写的网页、订阅和他自己填的正则，再绕也只占一小会儿", async () => {
    const pages: Record<string, string> = { "/text": "<".repeat(200_000), "/script": "<script".repeat(80_000), "/link": `<title>${"<meta property=og:title".repeat(20_000)}` };
    const server = createServer((request, response) => { response.writeHead(200, { "content-type": "text/html" }).end(pages[request.url!]); });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      for (const [what, run] of [
        ["网页", () => fetchPage(`${base}/text`, false)],
        ["网页里的脚本", () => fetchPage(`${base}/script`, false)],
        ["链接的标题和图", () => fetchFeedLink(`${base}/link`)],
        ["订阅", () => parseFeed("<item>".repeat(200_000))],
        ["网址匹配", () => urisMatchUrl([{ uri: "^(a+)+$", match: "regex" }], `${"a".repeat(28)}!`)],
      ] as [string, () => unknown][]) {
        const from = performance.now();
        await Promise.resolve().then(run).catch(() => {});
        expect(performance.now() - from, what).toBeLessThan(2500);
      }
    } finally { server.close(); }
  }, 60_000);

  it("同时开着的连接有上限，满了只挡他自己", async () => {
    const stop = new AbortController();
    const listen = () => gateway.fetch(new Request(`${BASE}/api/events`, { headers: { host: "hob.test", cookie: b.cookie }, signal: stop.signal }), "10.0.0.1");
    const opened = await Promise.all(Array.from({ length: MAX_OPEN }, listen));
    expect(new Set(opened.map((response) => response.status))).toEqual(new Set([200]));
    expect((await listen()).status).toBe(429);
    expect(await ask("GET", "/api/rules", { cookie: b.cookie })).toMatchObject({ status: 429, body: { code: "too_many" } });
    await ok("GET", "/api/rules", a);
    // 推给他的消息另算
    expect((await ask("POST", `/u/${b.id}/api/channels/hook/${b.line}`, { body: {} })).status).toBe(200);
    stop.abort();
    await Promise.all(opened.map((response) => response.text().catch(() => "")));
    await ok("GET", "/api/rules", b);
  });
});
