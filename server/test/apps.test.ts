// 应用：路由（三种地址方式）、登录握手、cookie 删改、访问密钥（带密钥的链接、填密钥、换密钥、限速）、Origin 检查、进程守护、工具返回、通知限流、谁能打开的确认。
// 不碰真实模型；应用进程是几行 node 脚本，端口都在 127.0.0.1。
import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { appsResponse } from "../src/apps-serve.ts";
import { appScriptTools, appTools } from "../src/apps-tools.ts";
import { AppHost, deriveAppId, type AppRecord } from "../src/apps.ts";
import { answerApproval } from "../src/actions.ts";
import { deliverApprovalAnswer } from "../src/approval-answer.ts";
import { createApp, crossOrigin } from "../src/http.ts";
import { attachWebSockets } from "../src/main.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { createRuntime } from "../src/runtime.ts";
import type { AppAccess, Approval } from "../../shared/types.ts";
import { makeHob, text, waitFor, type TestHob } from "./helpers.ts";
import { existsSync, fileOf, readFileSync, rmSync, writeFileSync } from "./stored-files.ts";

const HOB = "http://127.0.0.1:31877";
const APPS = "http://127.0.0.1:31878";
let hob: TestHob;
let work: string;

beforeEach(() => {
  hob = makeHob();
  hob.runtime.apps.hobPort = 31877;
  hob.runtime.apps.recordOrigin(new Request(`${HOB}/`, { headers: { host: "127.0.0.1:31877" } }));
  work = mkdtempSync(join(tmpdir(), "hob-apps-work-"));
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await hob.runtime.apps.close();
  hob.close();
  rmSync(work, { recursive: true, force: true });
});

const get = (url: string, headers: Record<string, string> = {}) => new Request(url, { headers });
const serve = (request: Request, listener: "hob" | "apps" = "apps") => appsResponse(hob.runtime, request, listener, "10.0.0.1");
/** 填密钥的表单 */
const postKey = (action: string, fields: Record<string, string>, headers: Record<string, string> = {}) => new Request(`${APPS}${action}`, {
  method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(fields).toString(),
});

type ToolResult = { content: { type: string; text: string }[]; isError?: boolean };
async function run(name: string, args: Record<string, unknown>, cwd = work, place?: { groupId?: string; topicId?: string }): Promise<ToolResult> {
  const tool = appTools(hob.runtime, "hob", place, cwd).find((item) => item.name === name)!;
  return (await tool.execute("test", args as never, undefined as never, undefined as never, undefined as never)) as ToolResult;
}
const textOf = (result: ToolResult) => result.content.map((part) => part.text).join("\n");

/** 会话文件里 [hob-event] 那几段的正文（去掉【现在】前缀）。 */
function events(file: string): string[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      const entry = JSON.parse(line) as { type?: string; customType?: string; content?: unknown };
      if (entry.type !== "custom_message" || entry.customType !== "hob.event" || typeof entry.content !== "string") return [];
      const at = entry.content.indexOf("[hob-event] ");
      return at < 0 ? [] : [entry.content.slice(at + "[hob-event] ".length)];
    });
}

/** 一个静态网页应用（dir 里有 index.html），id 就是名字。 */
async function staticSite(id: string, opts: { access?: AppAccess } = {}): Promise<AppRecord> {
  const dir = join(work, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.html"), "<h1>hi</h1>");
  const result = await run("start_app", { name: id, summary: "静态网页", dir, web: true });
  expect(result.isError).toBeFalsy();
  const rec = hob.runtime.apps.get(id)!;
  if (opts.access) hob.runtime.apps.setAccess(rec, opts.access);
  return rec;
}

/** 一个会回显请求 cookie 的程序：回的 JSON 里有它收到的 cookie 和路径，并设置了 Hob 的两个 cookie 名和 sess 一个 cookie。 */
function echoProgram(id: string): string {
  const dir = join(work, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "server.js"), [
    "require('http').createServer((q, r) => {",
    "  r.setHeader('set-cookie', ['hob=evil; Path=/', 'Hob-App-x=evil; Path=/', 'sess=1; Path=/']);",
    "  r.setHeader('content-type', 'application/json');",
    "  r.end(JSON.stringify({ cookie: q.headers.cookie ?? null, url: q.url }));",
    "}).listen(Number(process.env.PORT), '127.0.0.1');",
  ].join("\n"));
  return dir;
}

async function hobCookie(): Promise<string> {
  const app = createApp(hob.runtime, { home: hob.home });
  const response = await app.request(`${HOB}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
  return response.headers.get("set-cookie")!.split(";")[0]!;
}

describe("应用的地址方式（路由）", () => {
  it("应用端口：路径 /<id>/；私有应用跳到 Hob 的登录握手，公开的直接给页面", async () => {
    await staticSite("site");
    const denied = await serve(get(`${APPS}/site/`));
    expect(denied!.status).toBe(302);
    expect(denied!.headers.get("location")).toBe(`${HOB}/apps-auth?app=site&next=${encodeURIComponent(`${APPS}/site/`)}`);
    hob.runtime.apps.setAccess(hob.runtime.apps.get("site")!, "public");
    const page = await serve(get(`${APPS}/site/`));
    expect(page!.status).toBe(200);
    expect(await page!.text()).toBe("<h1>hi</h1>");
  });

  it("没登录的请求改不了记下的 Hob 地址：伪造的 Host / X-Forwarded-Host 不会把登录跳转引到别的网站", async () => {
    await staticSite("site");
    await serve(get(`${HOB}/`, { host: "evil.example", "x-forwarded-host": "evil.example" }), "hob");
    const denied = await serve(get(`${APPS}/site/`));
    expect(denied!.headers.get("location")).toMatch(new RegExp(`^${HOB}/apps-auth`));
    await serve(get(`${HOB}/`, { host: "hob.lan:31877", cookie: await hobCookie() }), "hob");
    expect(hob.runtime.apps.hobBase()).toBe("http://hob.lan:31877");
  });

  it("Hob 端口上的应用路径不归应用管：不是 sameOrigin 时 /apps/<id>/ 还是 Hob 的（undefined）", async () => {
    await staticSite("site", { access: "public" });
    expect(await serve(get(`${HOB}/apps/site/`), "hob")).toBeUndefined();
  });

  it("{app} 子域名：主机名第一段取出 id，带连字符也对（my-app-apps.example.com → my-app）", async () => {
    hob.runtime.config.apps.url = "https://{app}-apps.example.com";
    await staticSite("my-app", { access: "public" });
    const page = await serve(get("https://my-app-apps.example.com/"), "hob");
    expect(page!.status).toBe(200);
    expect(await page!.text()).toBe("<h1>hi</h1>");
    // 应用的主机名上不提供 Hob 的页面
    expect((await serve(get("https://my-app-apps.example.com/api/me"), "hob"))!.status).toBe(404);
    // 别的主机名不归应用管：交给 Hob
    expect(await serve(get("https://hob.example.com/"), "hob")).toBeUndefined();
  });

  it("页面里写了从根算起的地址（/api/data）：按 Referer 307 带回这个应用的前缀下，方法不变；没有 Referer 照旧 404", async () => {
    await staticSite("site", { access: "public" });
    const moved = await serve(new Request(`${APPS}/api/data?x=1`, { method: "POST", headers: { referer: `${APPS}/site/index.html` }, body: "{}" }));
    expect(moved!.status).toBe(307);
    expect(moved!.headers.get("location")).toBe("/site/api/data?x=1");
    expect((await serve(get(`${APPS}/logo.png`, { referer: `${APPS}/site/` })))!.headers.get("location")).toBe("/site/logo.png");
    // 应用自己的路径不受影响；Referer 不是应用页面、或者没有 Referer 的照旧
    expect((await serve(get(`${APPS}/site/`, { referer: `${APPS}/site/` })))!.status).toBe(200);
    expect((await serve(get(`${APPS}/api/data`, { referer: `${APPS}/nope/` })))!.status).toBe(404);
    expect((await serve(get(`${APPS}/api/data`)))!.status).toBe(404);
  });

  it("固定域名：应用在 /<id>/ 下；Hob 的主机名不走应用", async () => {
    hob.runtime.config.apps.url = "https://apps.example.com";
    await staticSite("site", { access: "public" });
    expect((await serve(get("https://apps.example.com/site/"), "hob"))!.status).toBe(200);
    expect(await serve(get("https://hob.example.com/site/"), "hob")).toBeUndefined();
  });

  it("sameOrigin：Hob 端口上的 /apps/<id>/ 归应用；私有的要 Hob 登录，没登录就去登录页", async () => {
    hob.runtime.config.apps.sameOrigin = true;
    await staticSite("site");
    const loggedOut = await serve(get(`${HOB}/apps/site/`), "hob");
    expect(loggedOut!.headers.get("location")).toBe("/");
    const cookie = await hobCookie();
    const inside = await serve(get(`${HOB}/apps/site/`, { cookie }), "hob");
    expect(inside!.status).toBe(200);
    expect(await inside!.text()).toBe("<h1>hi</h1>");
  });

  it.each(["", "/a/b"])("同源应用在 %s 下补尾斜杠、去密钥、填密钥和回跳都使用外部地址", async (prefix) => {
    hob.runtime.config.apps.sameOrigin = true;
    const rec = await staticSite("site", { access: "key" });
    const origin = "https://console.example:8443";
    const headers = { host: "internal:31877", "x-forwarded-host": "console.example:8443, proxy", "x-forwarded-proto": "https", "x-forwarded-prefix": prefix };
    const request = (path: string) => serve(get(`${HOB}${path}`, headers), "hob");
    hob.runtime.apps.recordOrigin(get(HOB, headers));
    const base = `${origin}${prefix}/apps/site/`;
    expect(hob.runtime.apps.address(rec).url).toBe(base);
    const slash = await request("/apps/site?view=day");
    expect(slash!.status).toBe(302);
    expect(slash!.headers.get("location")).toBe(`${prefix}/apps/site/?view=day`);
    expect(slash!.headers.get("cache-control")).toBe("no-store");
    expect((await request("/apps/unknown"))!.status).toBe(404);
    const shared = await request(`/apps/site/?view=day&hob_key=${rec.key}`);
    expect(new URL(shared!.headers.get("location")!, origin).href).toBe(`${base}?view=day`);
    expect(shared!.headers.get("set-cookie")?.includes(`Path=${prefix}/apps/site/;`)).toBe(true);
    const login = new URL((await request("/apps/site/?view=day"))!.headers.get("location")!, origin);
    expect(login.origin + login.pathname).toBe(`${base}.hob/key`);
    expect(login.searchParams.get("next")).toBe(`${base}?view=day`);
    const posted = await serve(postKey("/apps/site/.hob/key", { key: rec.key!, next: `${base}?view=day` }, headers), "hob");
    expect(posted!.headers.get("location")).toBe(`${base}?view=day`);
  });

  it.each(["", "/a/b"])("%s 下独立域应用保留自己的 Host，Hob 登录的 next 使用外部主机", async (prefix) => {
    hob.runtime.config.apps.url = "https://apps.example";
    await staticSite("site");
    const headers = { host: "internal:31877", "x-forwarded-host": "console.example:8443, proxy", "x-forwarded-proto": "https", "x-forwarded-prefix": prefix };
    const base = `https://console.example:8443${prefix}`;
    hob.runtime.apps.recordOrigin(get(HOB, headers));
    const site = "https://apps.example/site/?view=day";
    const denied = await serve(get(`${HOB}/site/?view=day`, { ...headers, host: "apps.example" }), "hob");
    const path = `/apps-auth?app=site&next=${encodeURIComponent(site)}`;
    expect(denied!.headers.get("location")).toBe(base + path);
    const login = await serve(get(HOB + path, headers), "hob");
    expect(login!.headers.get("location")).toBe(`${prefix}/?next=${encodeURIComponent(base + path)}`);
    const granted = await serve(get(HOB + path, { ...headers, cookie: await hobCookie() }), "hob");
    const finish = await serve(get(granted!.headers.get("location")!), "hob");
    expect(finish!.headers.get("location")).toBe(site);
  });

  it("无效的转发主机回退 Host，合法的 IPv6 和非默认端口可用", () => {
    for (const [external, expected] of [["bad/host", "internal:31877"], ["bad:99999", "internal:31877"], ["[::1]:8443", "[::1]:8443"]]) {
      hob.runtime.apps.recordOrigin(get(HOB, { host: "internal:31877", "x-forwarded-host": external!, "x-forwarded-proto": "https" }));
      expect(hob.runtime.apps.hobBase()).toBe(`https://${expected}`);
    }
  });

  it("地址算法：没配 apps.url 时直连端口；反代后面（X-Forwarded-Proto: https）说明原因，不猜", async () => {
    await staticSite("site");
    expect(hob.runtime.apps.address(hob.runtime.apps.get("site")!)).toEqual({ url: `${APPS}/site/` });
    hob.runtime.apps.recordOrigin(new Request("http://hob.example.com/", { headers: { host: "hob.example.com", "x-forwarded-proto": "https" } }));
    const address = hob.runtime.apps.address(hob.runtime.apps.get("site")!);
    expect(address.url).toBeUndefined();
    expect(address.unavailable).toContain("apps.url");
  });

  it("应用端口：默认 Hob 端口 + 1；同源时不写就不开；端口关了又没配地址就说打不开", async () => {    expect(hob.runtime.apps.appsPort).toBe(31878);
    hob.runtime.config.apps.sameOrigin = true;
    expect(hob.runtime.apps.appsPort).toBe(false);
    await staticSite("same");
    expect(hob.runtime.apps.address(hob.runtime.apps.get("same")!)).toEqual({ url: `${HOB}/apps/same/` });
    hob.runtime.config.apps.sameOrigin = false;
    hob.runtime.config.apps.port = false;
    expect(hob.runtime.apps.address(hob.runtime.apps.get("same")!).unavailable).toContain("false");
    // 反代带的主机名优先：应用地址按用户实际打开 Hob 用的主机名算
    hob.runtime.apps.recordOrigin(new Request("http://127.0.0.1:30148/", { headers: { host: "127.0.0.1:30148", "x-forwarded-host": "hob.lan:30148" } }));
    expect(hob.runtime.apps.hobBase()).toBe("http://hob.lan:30148");
  });

  it("设置 → 应用：报出现在的方式、端口和地址，探测地址指到/.hob/ping", async () => {
    // 还没有带网页的应用：没有地址，也没有探测地址
    expect(hob.runtime.apps.settings()).toEqual({ mode: "port", port: 31878 });
    await staticSite("site");
    expect(hob.runtime.apps.settings()).toEqual({ mode: "port", port: 31878, url: `${APPS}/site/`, probe: `${APPS}/site/.hob/ping` });

    hob.runtime.config.apps.url = "https://{app}.apps.example.com";
    expect(hob.runtime.apps.settings()).toMatchObject({ mode: "subdomain", template: "https://{app}.apps.example.com", url: "https://site.apps.example.com/", probe: "https://site.apps.example.com/.hob/ping" });

    hob.runtime.config.apps.url = "https://apps.example.com";
    expect(hob.runtime.apps.settings()).toMatchObject({ mode: "domain", url: "https://apps.example.com/site/" });

    // 同源：应用放在 Hob 自己的地址下，不开应用端口
    hob.runtime.config.apps.url = undefined;
    hob.runtime.config.apps.sameOrigin = true;
    expect(hob.runtime.apps.settings()).toEqual({ mode: "same", url: `${HOB}/apps/site/`, probe: `${HOB}/apps/site/.hob/ping` });

    // 地址算不出来时照实说，并带上端口没开的原因
    hob.runtime.config.apps.sameOrigin = false;
    hob.runtime.config.apps.port = false;
    hob.runtime.apps.listenError = "应用端口 31878 被占用";
    const closed = hob.runtime.apps.settings();
    expect(closed).toMatchObject({ mode: "port", portError: "应用端口 31878 被占用" });
    expect(closed.url).toBeUndefined();
    expect(closed.unavailable).toContain("31878 被占用");
  });
});

describe("登录握手和 cookie", () => {
  it("正常走完：Hob 发令牌 → 应用源换 cookie → 带 cookie 能开；令牌只能用一次", async () => {
    const rec = await staticSite("site");
    const cookie = await hobCookie();
    const start = await serve(get(`${HOB}/apps-auth?app=site&next=${encodeURIComponent(`${APPS}/site/`)}`, { cookie }), "hob");
    expect(start!.status).toBe(302);
    const target = new URL(start!.headers.get("location")!);
    expect(`${target.origin}${target.pathname}`).toBe(`${APPS}/site/.hob/auth`);
    const token = target.searchParams.get("t")!;
    const finish = await serve(get(target.href));
    expect(finish!.status).toBe(302);
    expect(finish!.headers.get("location")).toBe(`${APPS}/site/`);
    const appCookie = finish!.headers.get("set-cookie")!;
    expect(appCookie.startsWith("hob-app-site=")).toBe(true);
    expect(appCookie).toContain("HttpOnly");
    const page = await serve(get(`${APPS}/site/`, { cookie: appCookie.split(";")[0]! }));
    expect(page!.status).toBe(200);
    // 同一个令牌再来一次：拒绝
    const reused = await serve(get(`${APPS}/site/.hob/auth?t=${token}&next=${encodeURIComponent(`${APPS}/site/`)}`));
    expect(reused!.status).toBe(403);
    expect(rec.id).toBe("site");
  });

  it("令牌过期（60 秒）拒绝；令牌绑定应用，拿来开别的应用拒绝", async () => {
    await staticSite("site");
    await staticSite("other");
    const cookie = await hobCookie();
    vi.useFakeTimers({ toFake: ["Date"] });
    const expired = await serve(get(`${HOB}/apps-auth?app=site&next=${encodeURIComponent(`${APPS}/site/`)}`, { cookie }), "hob");
    const tokenA = new URL(expired!.headers.get("location")!).searchParams.get("t")!;
    vi.advanceTimersByTime(61_000);
    expect((await serve(get(`${APPS}/site/.hob/auth?t=${tokenA}&next=${encodeURIComponent(`${APPS}/site/`)}`)))!.status).toBe(403);
    const bound = await serve(get(`${HOB}/apps-auth?app=site&next=${encodeURIComponent(`${APPS}/site/`)}`, { cookie }), "hob");
    const tokenB = new URL(bound!.headers.get("location")!).searchParams.get("t")!;
    expect((await serve(get(`${APPS}/other/.hob/auth?t=${tokenB}&next=${encodeURIComponent(`${APPS}/other/`)}`)))!.status).toBe(403);
  });

  it("没登录 Hob 不发令牌，跳到 Hob 的登录页并带上回来用的 next；next 不在应用地址上也拒绝", async () => {
    await staticSite("site");
    const handshake = `${HOB}/apps-auth?app=site&next=${encodeURIComponent(`${APPS}/site/`)}`;
    const noLogin = await serve(get(handshake), "hob");
    expect(noLogin!.headers.get("location")).toBe(`/?next=${encodeURIComponent(handshake)}`);
    const cookie = await hobCookie();
    const evil = await serve(get(`${HOB}/apps-auth?app=site&next=${encodeURIComponent("https://evil.example/")}`, { cookie }), "hob");
    expect(evil!.status).toBe(400);
  });

  it("停下的应用（静态网页也一样）地址打不开，说清状态", async () => {
    await staticSite("site", { access: "public" });
    hob.runtime.apps.stop(hob.runtime.apps.get("site")!);
    const down = await serve(get(`${APPS}/site/`));
    expect(down!.status).toBe(503);
    expect(await down!.text()).toContain("已停止");
  });

  it("ping：不要登录，允许 Hob 的源跨源读", async () => {
    await staticSite("site");
    const ping = await serve(get(`${APPS}/site/.hob/ping`, { origin: HOB }));
    expect(ping!.status).toBe(200);
    expect(ping!.headers.get("access-control-allow-origin")).toBe(HOB);
    expect(await ping!.json()).toEqual({ hob: true, app: "site" });
    const stranger = await serve(get(`${APPS}/site/.hob/ping`, { origin: "https://evil.example" }));
    expect(stranger!.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("转发给程序时删掉 Hob 的 cookie（hob 和 hob-app-*，请求和 Set-Cookie 两个方向），别的 cookie 照过", async () => {
    echoProgram("echo");
    const result = await run("start_app", { name: "echo", summary: "回显", dir: join(work, "echo"), command: `${process.execPath} server.js`, web: true });
    expect(result.isError).toBeFalsy();
    hob.runtime.apps.setAccess(hob.runtime.apps.get("echo")!, "public");
    const response = await serve(get(`${APPS}/echo/x?y=1`, { cookie: "hob=secret; hob-app-echo=mine; other=1" }));
    expect(response!.status).toBe(200);
    expect(await response!.json()).toEqual({ cookie: "other=1", url: "/x?y=1" });
    const setCookies = response!.headers.getSetCookie();
    expect(setCookies.some((cookie) => /^hob(-app-)?/i.test(cookie))).toBe(false);
    expect(setCookies).toContain("sess=1; Path=/");
  });
});

describe("Origin 检查", () => {
  it("跨源的改动请求拒绝；同源的放行；GET 不管", async () => {
    await staticSite("site");
    const app = createApp(hob.runtime, { home: hob.home });
    const cookie = await hobCookie();
    // 真的 HTTP 请求都带 Host；app.request 不会自己加，这里补上
    const headers = (origin?: string) => ({ cookie, host: "127.0.0.1:31877", "content-type": "application/json", ...(origin ? { origin } : {}) });
    const cross = await app.request(`${HOB}/api/apps/site/stop`, { method: "POST", headers: headers("https://evil.example") });
    expect(cross.status).toBe(403);
    expect(hob.runtime.apps.get("site")!.running).toBe(true);
    const same = await app.request(`${HOB}/api/apps/site/stop`, { method: "POST", headers: headers(HOB) });
    expect(same.status).toBe(200);
    const read = await app.request(`${HOB}/api/apps`, { headers: headers("https://evil.example") });
    expect(read.status).toBe(200);
  });

  it("crossOrigin：没有 Origin 的不管；Origin 的 host 对得上 Host 或 X-Forwarded-Host 的不算跨源", () => {
    expect(crossOrigin(undefined, ["127.0.0.1:30148"])).toBe(false);
    expect(crossOrigin("http://127.0.0.1:30148", ["127.0.0.1:30148"])).toBe(false);
    expect(crossOrigin("http://localhost:5173", ["127.0.0.1:30148", "localhost:5173"])).toBe(false);
    expect(crossOrigin("http://localhost:5173", ["127.0.0.1:30148"])).toBe(true);
    expect(crossOrigin("null", ["127.0.0.1:30148"])).toBe(true);
  });

  it("WebSocket 握手：跨源 403，同源照常连上", async () => {
    const server = createServer();
    attachWebSockets(server as never, hob.runtime);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;
    const cookie = await hobCookie();
    const cross = new WebSocket(`ws://127.0.0.1:${port}/api/events/ws`, { headers: { origin: "https://evil.example", cookie } });
    const error = await new Promise<string>((resolve) => cross.on("error", (e) => resolve(e.message)));
    expect(error).toContain("403");
    const same = new WebSocket(`ws://127.0.0.1:${port}/api/events/ws`, { headers: { origin: `http://127.0.0.1:${port}`, cookie } });
    await new Promise<void>((resolve, reject) => { same.on("open", () => resolve()); same.on("error", reject); });
    same.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
});

describe("进程守护", () => {
  it("崩溃后按退避重启；10 分钟内 4 次退出就停在出错，并把事情送给应用所在的会话", async () => {
    hob.runtime.apps.timing.restartDelaysMs = [5, 10, 20];
    const event = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
    mkdirSync(join(work, "flaky"));
    const result = await run("start_app", { name: "flaky", summary: "总是崩", dir: join(work, "flaky"), command: "echo boom >&2; exit 1" });
    expect(result.isError).toBeFalsy();
    await waitFor(() => hob.runtime.apps.get("flaky")?.status === "failed", 5_000);
    expect(hob.runtime.apps.restarts("flaky")).toBe(3);
    expect(hob.runtime.apps.get("flaky")!.running).toBe(false);
    const sent = event.mock.calls.find((call) => String(call[1]).includes("退出了"));
    expect(sent?.[0]).toBe("hob");
    expect(String(sent?.[1])).toMatch(/^应用「flaky」（flaky）退出了，10 分钟内重启 3 次都没起来，现在停着。最后一次退出码 1，最后 20 行输出：\n[\s\S]*boom/);
  });

  it("Hob 重启后目录没了的应用：按同样的退避重试，最后停在出错，事件里带 spawn 的原因", async () => {
    hob.runtime.apps.timing.restartDelaysMs = [5, 10, 20];
    const event = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
    const dir = join(work, "gone");
    mkdirSync(dir);
    await run("start_app", { name: "gone", summary: "目录会没", dir, command: `${process.execPath} -e "setInterval(() => {}, 1000)"` });
    await hob.runtime.apps.close();
    rmSync(dir, { recursive: true, force: true });
    await hob.runtime.apps.resume();
    await waitFor(() => hob.runtime.apps.get("gone")?.status === "failed", 5_000);
    expect(hob.runtime.apps.get("gone")!.running).toBe(false);
    const sent = event.mock.calls.find((call) => String(call[1]).includes("gone"));
    expect(String(sent?.[1])).toContain("最后一次没能启动");
    expect(String(sent?.[1])).toMatch(/ENOENT/);
  });

  it("输出只留最近 500 行", async () => {
    const dir = join(work, "logs");
    mkdirSync(dir);
    writeFileSync(join(dir, "log.js"), "for (let i = 0; i < 600; i++) console.log('l' + i); setInterval(() => {}, 1000);");
    await run("start_app", { name: "logs", summary: "输出很多", dir, command: `${process.execPath} log.js` });
    // 长度到 500 在进程吐到第 500 行时就成立了，那时后面几百行还没吐；
    // 等最后一行（l599）也到了再断言，不然断言赶在输出中途
    await waitFor(() => {
      const lines = hob.runtime.apps.logs("logs");
      return lines.length === 500 && lines.at(-1)?.text === "l599";
    }, 5_000);
    const lines = hob.runtime.apps.logs("logs").map((line) => line.text);
    expect(lines.at(-1)).toBe("l599");
    expect(lines[0]).toBe("l100");
  });

  it("关机杀掉子进程但保留「运行中」；下次启动（resume）再拉起来", async () => {
    const dir = join(work, "keep");
    mkdirSync(dir);
    writeFileSync(join(dir, "keep.js"), "setInterval(() => {}, 1000);");
    await run("start_app", { name: "keep", summary: "一直在", dir, command: `${process.execPath} keep.js` });
    expect(hob.runtime.apps.alive("keep")).toBe(true);
    await hob.runtime.apps.close();
    expect(hob.runtime.apps.alive("keep")).toBe(false);
    expect(hob.runtime.apps.get("keep")!.running).toBe(true);
    await hob.runtime.apps.resume();
    expect(hob.runtime.apps.alive("keep")).toBe(true);
  });
});

describe("自动启动", () => {
  const stay = (id: string) => {
    const dir = join(work, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "stay.js"), "setInterval(() => {}, 1000);");
    return { name: id, summary: "一直在", dir, command: `${process.execPath} stay.js` };
  };

  it("旧记录没有 autostart 时当作 true", async () => {
    await run("start_app", stay("legacy"));
    const file = join(hob.home, "assistants", "hob", "apps.json");
    const stored = JSON.parse(readFileSync(file, "utf8")) as AppRecord[];
    delete stored[0]!.autostart;
    writeFileSync(file, JSON.stringify(stored));
    const fresh = new AppHost(hob.runtime, async () => []);
    expect(fresh.get("legacy")!.autostart).toBe(true);
    expect(fresh.summary(fresh.get("legacy")!).autostart).toBe(true);
  });

  it("autostart 为假：Hob 重启后不拉起，记成已停止并写盘，不算出错、不发事件", async () => {
    const event = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
    await run("start_app", { ...stay("manual"), autostart: false });
    await run("start_app", stay("auto"));
    expect(hob.runtime.apps.alive("manual")).toBe(true);
    await hob.runtime.apps.close();
    await hob.runtime.apps.resume();
    expect(hob.runtime.apps.alive("auto")).toBe(true);
    expect(hob.runtime.apps.alive("manual")).toBe(false);
    const rec = hob.runtime.apps.get("manual")!;
    expect(rec.running).toBe(false);
    expect(rec.status).toBe("stopped");
    expect(event).not.toHaveBeenCalled();
    const stored = JSON.parse(readFileSync(join(hob.home, "assistants", "hob", "apps.json"), "utf8")) as AppRecord[];
    expect(stored.find((entry) => entry.id === "manual")).toMatchObject({ running: false, status: "stopped", autostart: false });
    // 用户要用时手动启动，照常起来
    await hob.runtime.apps.run(rec);
    expect(hob.runtime.apps.alive("manual")).toBe(true);
  });

  it("start_app 的 autostart：新建不填是 true，填了照填；重启不填保持原样，填了才改；返回里写明", async () => {
    const first = await run("start_app", { ...stay("pick"), autostart: false });
    expect(textOf(first)).toContain("不随 Hob 启动");
    expect(hob.runtime.apps.get("pick")!.autostart).toBe(false);
    const kept = await run("start_app", { ...stay("pick"), app: "pick" });
    expect(hob.runtime.apps.get("pick")!.autostart).toBe(false);
    expect(textOf(kept)).toContain("不随 Hob 启动");
    const changed = await run("start_app", { ...stay("pick"), app: "pick", autostart: true });
    expect(hob.runtime.apps.get("pick")!.autostart).toBe(true);
    expect(textOf(changed)).toContain("随 Hob 启动自动运行");
    const shown = await run("show_app", { app: "pick" });
    expect(textOf(shown)).toContain("随 Hob 启动：是");
    await run("start_app", { ...stay("pick"), app: "pick", autostart: false });
    expect(textOf(await run("show_app", { app: "pick" }))).toContain("随 Hob 启动：否");
    expect(textOf(await run("show_app", {}))).toContain("随 Hob 启动");
    await run("start_app", stay("plain"));
    expect(hob.runtime.apps.get("plain")!.autostart).toBe(true);
  });

  it("PUT /api/apps/:id/autostart：改记录并写盘；body 不是布尔就 400", async () => {
    await run("start_app", stay("toggle"));
    const app = createApp(hob.runtime, { home: hob.home });
    const cookie = await hobCookie();
    const put = (body: unknown) => ({ method: "PUT", headers: { cookie, host: "127.0.0.1:31877", "content-type": "application/json" }, body: JSON.stringify(body) });
    const bad = await app.request(`${HOB}/api/apps/toggle/autostart`, put({ autostart: "no" }));
    expect(bad.status).toBe(400);
    const ok = await app.request(`${HOB}/api/apps/toggle/autostart`, put({ autostart: false }));
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { app: { autostart: boolean } }).app.autostart).toBe(false);
    const stored = JSON.parse(readFileSync(join(hob.home, "assistants", "hob", "apps.json"), "utf8")) as AppRecord[];
    expect(stored.find((entry) => entry.id === "toggle")!.autostart).toBe(false);
  });
});

describe("归属", () => {
  const dirOf = (id: string) => {
    const dir = join(work, id);
    mkdirSync(dir, { recursive: true });
    return dir;
  };

  it("place 记在记录和 summary 里：主对话的没有 place，话题和群里的带 topicId / groupId", async () => {
    hob.runtime.store.saveAssistant({ ...hob.runtime.store.assistant("hob")!, topics: { enabledAt: new Date().toISOString() } });
    const topic = (await hob.runtime.assistantTopics.create("hob", { title: "测试", createdBy: "user" })).topic;
    await run("start_app", { name: "main", summary: "主对话", dir: dirOf("main"), command: "sleep 60" });
    await run("start_app", { name: "topic", summary: "话题", dir: dirOf("topic"), command: "sleep 60" }, work, { topicId: topic.id });
    const group = hob.runtime.groups.create({ name: "测试群", purpose: "测试", ownerId: "hob", members: ["hob"] });
    await run("start_app", { name: "group", summary: "群", dir: dirOf("group"), command: "sleep 60" }, work, { groupId: group.id });
    expect(hob.runtime.apps.get("main")!.place).toBeUndefined();
    expect(hob.runtime.apps.summary(hob.runtime.apps.get("main")!)).not.toHaveProperty("place");
    expect(hob.runtime.apps.summary(hob.runtime.apps.get("topic")!).place).toEqual({ topicId: topic.id });
    expect(hob.runtime.apps.summary(hob.runtime.apps.get("group")!).place).toEqual({ groupId: group.id });
  });

  it("群归档了：群和它话题里的应用归回建它的助手的主对话（写盘、推 app 事件），照常运行；别的群的不动", async () => {
    const base = hob.runtime.store.assistant("hob")!;
    hob.runtime.store.saveAssistant({ ...base, id: "ops", name: "运维", primary: false, sprite: "page" });
    const group = hob.runtime.groups.create({ name: "交付", purpose: "一起做", ownerId: "hob", members: ["hob", "ops"] });
    const topic = hob.runtime.groups.createTopic(group.id, "上线", "user");
    const other = hob.runtime.groups.create({ name: "另一个", purpose: "别的", ownerId: "hob", members: ["hob"] });
    await run("start_app", { name: "in-group", summary: "群里", dir: dirOf("in-group"), command: "sleep 60" }, work, { groupId: group.id });
    await run("start_app", { name: "in-topic", summary: "话题里", dir: dirOf("in-topic"), command: "sleep 60" }, work, { groupId: topic.id });
    await run("start_app", { name: "elsewhere", summary: "别的群", dir: dirOf("elsewhere"), command: "sleep 60" }, work, { groupId: other.id });
    const events: string[] = [];
    hob.runtime.bus.subscribe((event) => { if (event.type === "app") events.push(event.app.id); });
    await hob.runtime.groups.archive(group.id);
    const apps = hob.runtime.apps;
    expect(apps.get("in-group")!.place).toBeUndefined();
    expect(apps.get("in-topic")!.place).toBeUndefined();
    expect(apps.get("elsewhere")!.place).toEqual({ groupId: other.id });
    expect(events).toEqual(expect.arrayContaining(["in-group", "in-topic"]));
    expect(events).not.toContain("elsewhere");
    expect(apps.alive("in-group")).toBe(true);
    expect(apps.summary(apps.get("in-group")!)).not.toHaveProperty("place");
    const stored = JSON.parse(readFileSync(join(hob.home, "assistants", "hob", "apps.json"), "utf8")) as AppRecord[];
    expect(stored.find((entry) => entry.id === "in-group")).not.toHaveProperty("place");
    // 之后的出错事件去主对话（place 没有了）
    const event = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
    hob.runtime.apps.timing.restartDelaysMs = [5, 10, 20];
    const rec = apps.get("in-group")!;
    apps.stop(rec);
    rec.command = "exit 1";
    await apps.run(rec);
    await waitFor(() => apps.get("in-group")?.status === "failed", 5_000);
    expect(event.mock.calls.some((call) => call[0] === "hob" && call[3] === undefined && String(call[1]).includes("in-group"))).toBe(true);
  });
});

describe("start_app 的返回", () => {
  it("成功：地址、本机试用的 curl、对话里已发卡片；第一次启动落一张卡，重启不重复", async () => {
    echoProgram("echo2");
    const first = await run("start_app", { name: "echo2", summary: "回显", dir: join(work, "echo2"), command: `${process.execPath} server.js`, web: true });
    const text = textOf(first);
    expect(text).toContain(`地址 ${APPS}/echo2/`);
    expect(text).toMatch(/curl http:\/\/127\.0\.0\.1:\d+\/（直连程序，不用登录）/);
    expect(text).toContain("对话里已经发了这个应用的卡片");
    const itemId = hob.runtime.apps.get("echo2")!.itemId;
    expect(itemId).toBeTruthy();
    const again = await run("start_app", { name: "echo2", summary: "回显", dir: join(work, "echo2"), command: `${process.execPath} server.js`, web: true, app: "echo2" });
    expect(hob.runtime.apps.get("echo2")!.itemId).toBe(itemId);
    // 重启没发卡片，返回不能再说「已经发了」，要指给它在这个对话里出卡片的办法
    expect(textOf(again)).not.toContain("对话里已经发了这个应用的卡片");
    expect(textOf(again)).toContain("show_app 带 app 和 card");
  });

  it("开着云桌面时给助手一个带登录的地址自己打开看：只能用一次，不用登录的应用不给", async () => {
    const rec = await staticSite("look");
    const link = async () => /用这个地址：(\S+)（/.exec(textOf(await run("show_app", { app: "look" })))?.[1];
    expect(await link()).toBeUndefined();
    vi.spyOn(hob.runtime.desktop, "view").mockReturnValue({ enabled: true, url: "http://127.0.0.1:6080", tokenConfigured: true } as never);
    const url = (await link())!;
    const signedIn = await serve(get(url));
    expect(signedIn!.headers.get("location")).toBe(`${APPS}/look/`);
    expect((await serve(get(`${APPS}/look/`, { cookie: signedIn!.headers.get("set-cookie")!.split(";")[0]! })))!.status).toBe(200);
    expect((await serve(get(url)))!.status).toBe(403);
    hob.runtime.apps.setAccess(rec, "public");
    expect(await link()).toBeUndefined();
  });

  it("show_app 带 card：把应用卡片发到当前对话；不带就不发", async () => {
    const dir = join(work, "cardy");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "stay.js"), "setInterval(() => {}, 1000);");
    await run("start_app", { name: "cardy", summary: "一直在", dir, command: `${process.execPath} stay.js` });
    const appCards = () => hob.runtime.router.items("hob").items.filter((item) => item.kind === "app" && item.appId === "cardy").length;
    expect(appCards()).toBe(1);
    await run("show_app", { app: "cardy" });
    expect(appCards()).toBe(1);
    const shown = await run("show_app", { app: "cardy", card: true });
    expect(textOf(shown)).toContain("卡片已经发到这个对话");
    expect(appCards()).toBe(2);
  });

  it("网页起不来：15 秒内没响应说明原因和最后输出（进程还在跑 / 已退出两种）", async () => {
    hob.runtime.apps.timing.readyMs = 300;
    mkdirSync(join(work, "silent"));
    writeFileSync(join(work, "silent", "s.js"), "setInterval(() => {}, 1000);");
    const alive = await run("start_app", { name: "silent", summary: "不听端口", dir: join(work, "silent"), command: `${process.execPath} s.js`, web: true });
    expect(alive.isError).toBe(true);
    expect(textOf(alive)).toContain("没有响应，进程还在跑");
    mkdirSync(join(work, "dies"));
    const dies = await run("start_app", { name: "dies", summary: "直接退出", dir: join(work, "dies"), command: "echo oops; exit 3", web: true });
    expect(dies.isError).toBe(true);
    expect(textOf(dies)).toContain("进程已退出（退出码 3）");
    expect(textOf(dies)).toContain("oops");
  });

  it("没有网页也没有命令：不能启动，说清怎么改", async () => {
    const result = await run("start_app", { name: "empty", summary: "空", dir: work });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("command");
  });

  it("目录：没绑定工作目录的助手（工作目录在数据目录里）用相对路径能建；数据目录别处还是拒绝", async () => {
    const own = join(hob.home, "assistants", "hob", "work");
    mkdirSync(join(own, "ledger"), { recursive: true });
    writeFileSync(join(own, "ledger", "index.html"), "<h1>账</h1>");
    const ok = await run("start_app", { name: "ledger", summary: "记账", dir: "ledger", web: true }, own);
    expect(ok.isError).toBeFalsy();
    expect(hob.runtime.apps.get("ledger")!.dir).toBe(join(own, "ledger"));
    const outside = await run("start_app", { name: "data", summary: "数据目录", dir: "..", web: true }, own);
    expect(outside.isError).toBe(true);
    expect(textOf(outside)).toContain("应用目录不对");
  });

  it("换成公开或凭密钥：不直接改，发确认卡；用户选了才改，选先不就保持原样；换回只有我不用确认", async () => {
    const saved: Approval[] = [];
    const real = hob.runtime.store.saveApproval.bind(hob.runtime.store);
    vi.spyOn(hob.runtime.store, "saveApproval").mockImplementation((approval) => { saved.push(approval); real(approval); });
    await staticSite("pub1");
    const asked = await run("start_app", { name: "pub1", summary: "公开", dir: join(work, "pub1"), web: true, access: "public", app: "pub1" });
    expect(textOf(asked)).toContain("已请用户确认（任何拿到地址的人都能打开，不用登录），确认之前只有登录 Hob 的用户能打开。");
    expect(hob.runtime.apps.get("pub1")!.access).toBe("private");
    const card = saved.at(-1)!;
    expect(card.app).toEqual({ id: "pub1", access: "public" });
    expect(card.title).toContain("公开应用「pub1」吗？");
    expect((await answerApproval(hob.runtime, card.id, { key: "B" })).status).toBe(200);
    expect(hob.runtime.apps.get("pub1")!.access).toBe("private");
    await run("start_app", { name: "pub1", summary: "公开", dir: join(work, "pub1"), web: true, access: "public", app: "pub1" });
    const yes = saved.at(-1)!;
    expect((await answerApproval(hob.runtime, yes.id, { key: "A" })).status).toBe(200);
    expect(hob.runtime.apps.get("pub1")!.access).toBe("public");
    // 换成凭密钥同样走确认卡；确认后生成密钥，返回里说链接在应用页复制，不给密钥
    const keyed = await run("start_app", { name: "pub1", summary: "公开", dir: join(work, "pub1"), web: true, access: "key", app: "pub1" });
    expect(textOf(keyed)).toContain("已请用户确认（有访问密钥的人能打开），确认之前任何拿到地址的人都能打开，不用登录。");
    const keyCard = saved.at(-1)!;
    expect(keyCard.app).toEqual({ id: "pub1", access: "key" });
    expect(keyCard.title).toContain("让有访问密钥的人打开「pub1」吗？");
    expect((await answerApproval(hob.runtime, keyCard.id, { key: "A" })).status).toBe(200);
    expect(hob.runtime.apps.get("pub1")!.access).toBe("key");
    expect(hob.runtime.apps.get("pub1")!.key).toMatch(/^[A-Za-z0-9_-]{32}$/);
    // 已经是凭密钥再启动：不重复确认，返回写谁能打开和去哪里复制链接
    const again = await run("start_app", { name: "pub1", summary: "公开", dir: join(work, "pub1"), web: true, access: "key", app: "pub1" });
    expect(textOf(again)).toContain("有访问密钥的人能打开。");
    expect(textOf(again)).toContain("带密钥的链接在 Hob 的应用页复制，发给要用的人。");
    expect(textOf(again)).not.toContain(hob.runtime.apps.get("pub1")!.key!);
    // 换回只有我：不用确认，直接改；密钥留着
    const back = await run("start_app", { name: "pub1", summary: "公开", dir: join(work, "pub1"), web: true, access: "private", app: "pub1" });
    expect(saved.filter((approval) => approval.app?.id === "pub1" && approval.status === "pending")).toHaveLength(3);
    expect(hob.runtime.apps.get("pub1")!.access).toBe("private");
    expect(hob.runtime.apps.get("pub1")!.key).toBeTruthy();
    expect(textOf(back)).toContain("只有登录 Hob 的用户能打开。");
  });

  it("谁能打开的确认卡答完叫醒助手：选 A、选 B 的正文照实写，密钥不进事件；重复点和重启后重投不多投一次", async () => {
    const saved: Approval[] = [];
    const real = hob.runtime.store.saveApproval.bind(hob.runtime.store);
    vi.spyOn(hob.runtime.store, "saveApproval").mockImplementation((approval) => { saved.push(approval); real(approval); });
    await staticSite("gate");
    const file = fileOf(hob.runtime.store.routerLog("hob"));

    // B：先不用，访问方式没改
    await run("start_app", { name: "gate", summary: "静态网页", dir: join(work, "gate"), web: true, access: "key", app: "gate" });
    const cardB = saved.at(-1)!;
    expect(cardB.app).toEqual({ id: "gate", access: "key" });
    hob.faux.setResponses([text("好，先不改。")]);
    expect((await answerApproval(hob.runtime, cardB.id, { key: "B" })).status).toBe(200);
    await waitFor(() => events(file).length === 1);
    expect(events(file)[0]).toContain("用户选择了 B：先不用（确认卡「让有访问密钥的人打开「gate」吗？」）");
    expect(events(file)[0]).toContain("应用「gate」（gate）的访问方式没有改，还是只有登录 Hob 的用户能打开。");
    expect(hob.runtime.apps.get("gate")!.access).toBe("private");
    await hob.runtime.router.waitIdle("hob");
    const callsAfterB = hob.faux.state.callCount;
    expect((await answerApproval(hob.runtime, cardB.id, { key: "B" })).status).toBe(409);
    expect(hob.faux.state.callCount).toBe(callsAfterB);
    expect(events(file)).toHaveLength(1);

    // A：生成访问密钥，说清改成什么、链接去哪里拿；密钥本身不进事件
    await run("start_app", { name: "gate", summary: "静态网页", dir: join(work, "gate"), web: true, access: "key", app: "gate" });
    const cardA = saved.at(-1)!;
    hob.faux.setResponses([text("好，已改成凭密钥打开。")]);
    expect((await answerApproval(hob.runtime, cardA.id, { key: "A" })).status).toBe(200);
    await waitFor(() => events(file).length === 2);
    const rec = hob.runtime.apps.get("gate")!;
    expect(rec.access).toBe("key");
    expect(rec.key).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(events(file)[1]).toContain("用户选择了 A：生成访问密钥（确认卡「让有访问密钥的人打开「gate」吗？」）");
    expect(events(file)[1]).toContain("Hob 已把应用「gate」（gate）改成有访问密钥的人能打开，访问密钥已经生成。");
    expect(events(file)[1]).toContain("带密钥的链接在 Hob 的应用页复制");
    expect(events(file)[1]).not.toContain(rec.key!);
    await hob.runtime.router.waitIdle("hob");
    const callsAfterA = hob.faux.state.callCount;
    expect(events(file)).toHaveLength(2);

    // 重启后同一张卡再投一次（按 deliveryId 去重）：会话里不多一条，也不叫醒
    hob.runtime.router.disposeAll();
    const restarted = createRuntime({ home: hob.home, config: hob.runtime.config, pi: hob.runtime.pi });
    try {
      hob.faux.setResponses([text("不该多这一轮")]);
      const answered = restarted.store.approval(cardA.id)!;
      await deliverApprovalAnswer(restarted, cardA, answered, "用户选择了 A：生成访问密钥（重复投递）");
      await restarted.router.waitIdle("hob");
      expect(events(file)).toHaveLength(2);
      expect(hob.faux.state.callCount).toBe(callsAfterA);
    } finally {
      restarted.jobs.disposeAll();
      restarted.router.disposeAll();
      restarted.cleanup.stop();
      restarted.desktopControl.dispose();
      restarted.desktopEvents.stop();
    }
  });

  it("群成员会话里提的访问确认卡答完，事件的答复回到群会话", async () => {
    await staticSite("team");
    const grp = hob.runtime.groups.create({ name: "运营", purpose: "应用的事", ownerId: "hob", members: ["hob"] });
    await run("start_app", { name: "team", summary: "静态网页", dir: join(work, "team"), web: true, access: "public", app: "team" }, work, { groupId: grp.id });
    const approval = hob.runtime.store.pendingApprovals().find((item) => item.app?.id === "team")!;
    expect(approval.groupId).toBe(grp.id);
    hob.faux.setResponses([text("好，改成公开。")]);
    expect((await answerApproval(hob.runtime, approval.id, { key: "A" })).status).toBe(200);
    expect(hob.runtime.apps.get("team")!.access).toBe("public");
    const memberFile = fileOf(hob.runtime.store.groupMemberLog(grp.id, "hob"));
    await waitFor(() => existsSync(memberFile) && readFileSync(memberFile, "utf8").includes("用户选择了 A：公开"));
    const body = readFileSync(memberFile, "utf8");
    expect(body).toContain("用户选择了 A：公开（确认卡「公开应用「team」吗？」）");
    expect(body).toContain("Hob 已把应用「team」（team）改成任何拿到地址的人都能打开，不用登录。");
    expect(body).toContain("地址：");
    // 回到的是群会话，不进单聊
    expect(events(fileOf(hob.runtime.store.routerLog("hob")))).toEqual([]);
  });

  it("地址算不出来（反代后面没配 apps.url）：返回里照实说，不给猜的地址", async () => {
    hob.runtime.apps.recordOrigin(new Request("http://hob.example.com/", { headers: { host: "hob.example.com", "x-forwarded-proto": "https" } }));
    await staticSite("behind");
    const result = await run("start_app", { name: "behind", summary: "x", dir: join(work, "behind"), web: true, app: "behind" });
    expect(textOf(result)).toContain("用户那边的地址还没配好");
    expect(textOf(result)).toContain("apps.url");
  });
});

describe("访问密钥", () => {
  const keyOf = (id: string) => hob.runtime.apps.get(id)!.key!;
  const keyCookie = (response: Response) => response.headers.get("set-cookie")!.split(";")[0]!;

  it("带密钥的链接：对得上就种这个应用自己的 cookie，302 回不带 hob_key 的地址；原来就有的查询参数留着", async () => {
    await staticSite("site", { access: "key" });
    const key = keyOf("site");
    expect(key).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(hob.runtime.apps.keyUrl(hob.runtime.apps.get("site")!)).toBe(`${APPS}/site/?hob_key=${key}`);
    const hit = await serve(get(`${APPS}/site/?x=1&hob_key=${key}`));
    expect(hit!.status).toBe(302);
    expect(hit!.headers.get("location")).toBe(`${APPS}/site/?x=1`);
    const cookie = hit!.headers.get("set-cookie")!;
    expect(cookie.startsWith("hob-app-key-site=")).toBe(true);
    expect(cookie).toContain("Path=/site/; HttpOnly; SameSite=Lax; Max-Age=2592000");
    expect(cookie).not.toContain("Secure");
    const page = await serve(get(`${APPS}/site/`, { cookie: keyCookie(hit!) }));
    expect(page!.status).toBe(200);
    expect(await page!.text()).toBe("<h1>hi</h1>");
    // https 时带 Secure
    const secure = await serve(get(`${APPS}/site/?hob_key=${key}`, { "x-forwarded-proto": "https" }));
    expect(secure!.headers.get("set-cookie")).toContain("; Secure");
  });

  it("cookie 的 Path 按方式取：子域名是 /，同源是 /apps/<id>/", async () => {
    hob.runtime.config.apps.url = "https://{app}-apps.example.com";
    await staticSite("sub", { access: "key" });
    const sub = await serve(get(`https://sub-apps.example.com/?hob_key=${keyOf("sub")}`), "hob");
    expect(sub!.headers.get("set-cookie")).toContain("Path=/; HttpOnly");
    hob.runtime.config.apps.url = undefined;
    hob.runtime.config.apps.sameOrigin = true;
    await staticSite("same", { access: "key" });
    const same = await serve(get(`${HOB}/apps/same/?hob_key=${keyOf("same")}`), "hob");
    expect(same!.headers.get("set-cookie")).toContain("Path=/apps/same/; HttpOnly");
    expect((await serve(get(`${HOB}/apps/same/`, { cookie: keyCookie(same!) }), "hob"))!.status).toBe(200);
  });

  it("没登录也没 cookie：不跳 Hob 的登录页，而是填密钥的页（经握手跳回来）；页上有应用名、输入框和按钮，表单 POST 到 .hob/key", async () => {
    await staticSite("site", { access: "key" });
    const denied = await serve(get(`${APPS}/site/page?x=1`));
    expect(denied!.status).toBe(302);
 expect(denied!.headers.get("location")).toBe(`${HOB}/apps-auth?app=site&next=${encodeURIComponent(`${APPS}/site/page?x=1`)}`);
    const back = await serve(get(denied!.headers.get("location")!), "hob");
    expect(back!.status).toBe(302);
    expect(back!.headers.get("location")).toBe(`${APPS}/site/.hob/key?next=${encodeURIComponent(`${APPS}/site/page?x=1`)}`);
    const page = await serve(get(back!.headers.get("location")!));
    expect(page!.status).toBe(401);
    expect(page!.headers.get("content-type")).toContain("text/html");
    const html = await page!.text();
    expect(html).toContain("<title>site</title>");
    expect(html).toContain("有访问密钥的人才能打开这个应用。");
    expect(html).toContain(`action="/site/.hob/key"`);
    expect(html).toContain("name=\"key\"");
    expect(html).toContain(`value="${APPS}/site/page?x=1"`);
    expect(html).not.toContain("密钥不对");
    expect(html).not.toContain("<script");
    // Hob 的地址还不知道时（没人打开过 Hob）：直接去填密钥的页
    hob.runtime.apps["origin"] = undefined;
    const direct = await serve(get(`${APPS}/site/`));
    expect(direct!.headers.get("location")).toBe(`${APPS}/site/.hob/key?next=${encodeURIComponent(`${APPS}/site/`)}`);
  });

  it("填密钥：错了回到这一页写「密钥不对」，同一个 IP 10 分钟内错 10 次回 429；对了种 cookie 跳回原来的页面", async () => {
    await staticSite("site", { access: "key" });
    const key = keyOf("site");
    const wrong = await serve(postKey("/site/.hob/key", { key: "nope", next: `${APPS}/site/page` }));
    expect(wrong!.status).toBe(401);
    expect(await wrong!.text()).toContain("密钥不对");
    // 大小写、长度不同都算错，不会报错
    expect((await serve(postKey("/site/.hob/key", { key: key.toUpperCase(), next: "" })))!.status).toBe(401);
    expect((await serve(postKey("/site/.hob/key", { key: key.slice(1), next: "" })))!.status).toBe(401);
    for (let i = 0; i < 6; i++) expect((await serve(postKey("/site/.hob/key", { key: `w${i}`, next: "" })))!.status).toBe(401);
    // 第 10 次错之前还是正常的：对的密钥种 cookie 跳回原来的页面；next 不在应用的源上就回应用首页
    const ok = await serve(postKey("/site/.hob/key", { key, next: `${APPS}/site/page?x=1#f` }));
    expect(ok!.status).toBe(302);
    expect(ok!.headers.get("location")).toBe(`${APPS}/site/page?x=1#f`);
    expect(ok!.headers.get("set-cookie")!.startsWith("hob-app-key-site=")).toBe(true);
    const evil = await serve(postKey("/site/.hob/key", { key, next: "https://evil.example/" }));
    expect(evil!.headers.get("location")).toBe(`${APPS}/site/`);
    // 错满 10 次（最后一次还是比较了才记上）就锁了：对的密钥也回 429，GET 也回 429；别的 IP 不受影响
    expect((await serve(postKey("/site/.hob/key", { key: "tenth", next: "" })))!.status).toBe(401);
    expect((await serve(postKey("/site/.hob/key", { key: "eleventh", next: "" })))!.status).toBe(429);
    const locked = await serve(postKey("/site/.hob/key", { key, next: `${APPS}/site/` }));
    expect(locked!.status).toBe(429);
    expect(await locked!.text()).toContain("试的次数太多");
    expect((await serve(get(`${APPS}/site/.hob/key`)))!.status).toBe(429);
    expect((await appsResponse(hob.runtime, postKey("/site/.hob/key", { key, next: `${APPS}/site/` }), "apps", "10.0.0.2"))!.status).toBe(302);
    // 过了反代按 X-Forwarded-For 分桶
    expect((await appsResponse(hob.runtime, postKey("/site/.hob/key", { key, next: `${APPS}/site/` }, { "x-forwarded-for": "203.0.113.5, 127.0.0.1" }), "apps", "10.0.0.1"))!.status).toBe(302);
  });

  it("换一个密钥：旧 cookie 和旧链接都失效，新链接能用；换回别的档位密钥留着，再换回来还是它", async () => {
    const rec = await staticSite("site", { access: "key" });
    const old = keyOf("site");
    const hit = await serve(get(`${APPS}/site/?hob_key=${old}`));
    const cookie = keyCookie(hit!);
    expect((await serve(get(`${APPS}/site/`, { cookie })))!.status).toBe(200);
    hob.runtime.apps.resetKey(rec);
    const fresh = keyOf("site");
    expect(fresh).not.toBe(old);
    expect(fresh).toMatch(/^[A-Za-z0-9_-]{32}$/);
    // 旧 cookie、旧链接都进不去了
    expect((await serve(get(`${APPS}/site/`, { cookie })))!.status).toBe(302);
    const stale = await serve(get(`${APPS}/site/?hob_key=${old}`));
    expect(stale!.status).toBe(302);
    expect(stale!.headers.get("location")).toBe(`${APPS}/site/`);
    expect(stale!.headers.get("set-cookie")).toBeNull();
    const again = await serve(get(`${APPS}/site/?hob_key=${fresh}`));
    expect((await serve(get(`${APPS}/site/`, { cookie: keyCookie(again!) })))!.status).toBe(200);
    // 换回只有我再换回来：密钥不变，发出去的链接照样能用
    hob.runtime.apps.setAccess(rec, "private");
    expect(rec.key).toBe(fresh);
    hob.runtime.apps.setAccess(rec, "key");
    expect(keyOf("site")).toBe(fresh);
  });

  it("登录了 Hob 的用户照握手进来，不用填密钥", async () => {
    await staticSite("site", { access: "key" });
    const cookie = await hobCookie();
    const start = await serve(get(`${HOB}/apps-auth?app=site&next=${encodeURIComponent(`${APPS}/site/`)}`, { cookie }), "hob");
    expect(start!.status).toBe(302);
    expect(start!.headers.get("location")).toContain("/site/.hob/auth?t=");
    const finish = await serve(get(start!.headers.get("location")!));
    expect((await serve(get(`${APPS}/site/`, { cookie: finish!.headers.get("set-cookie")!.split(";")[0]! })))!.status).toBe(200);
  });

  it("应用程序收不到 hob_key 参数和 hob-app-key-* cookie（请求和 Set-Cookie 两个方向）；/.hob/key 不转给应用", async () => {
    echoProgram("echo");
    const result = await run("start_app", { name: "echo", summary: "回显", dir: join(work, "echo"), command: `${process.execPath} server.js`, web: true });
    expect(result.isError).toBeFalsy();
    const rec = hob.runtime.apps.get("echo")!;
    hob.runtime.apps.setAccess(rec, "key");
    const key = keyOf("echo");
    // 带 hob_key 的请求先被 302 掉，不带 cookie 也一样：应用程序永远看不到这个参数
    const stripped = await serve(get(`${APPS}/echo/x?hob_key=${key}&y=1`, { cookie: `hob-app-key-echo=${hob.runtime.apps.keyCookieValue("echo", key)}` }));
    expect(stripped!.status).toBe(302);
    expect(stripped!.headers.get("location")).toBe(`${APPS}/echo/x?y=1`);
    const response = await serve(get(stripped!.headers.get("location")!, { cookie: `hob-app-key-echo=${hob.runtime.apps.keyCookieValue("echo", key)}; hob-app-echo=1; other=1` }));
    expect(response!.status).toBe(200);
    expect(await response!.json()).toEqual({ cookie: "other=1", url: "/x?y=1" });
    expect(response!.headers.getSetCookie().some((value) => /hob-app/i.test(value))).toBe(false);
    expect((await serve(get(`${APPS}/echo/.hob/key`)))!.status).toBe(401);
    expect((await serve(get(`${APPS}/echo/.hob/auth?t=x`)))!.status).toBe(403);
    // 私有和公开的应用：/.hob/key 没有这一页，也不转给应用
    hob.runtime.apps.setAccess(rec, "public");
    expect((await serve(get(`${APPS}/echo/.hob/key`)))!.status).toBe(404);
  });

  it("密钥不进 AppSummary、事件和工具返回：GET /api/apps、show_app、start_app 里都没有它", async () => {
    const rec = await staticSite("site", { access: "key" });
    const key = keyOf("site");
    expect(JSON.stringify(hob.runtime.apps.summary(rec))).not.toContain(key);
    const listed = await run("show_app", {});
    expect(textOf(listed)).toContain("谁能打开：有访问密钥的人");
    expect(textOf(listed)).not.toContain(key);
    const shown = await run("show_app", { app: "site" });
    expect(textOf(shown)).toContain("谁能打开：有访问密钥的人");
    expect(textOf(shown)).not.toContain(key);
    const started = await run("start_app", { name: "site", summary: "静态网页", dir: join(work, "site"), web: true, app: "site" });
    expect(textOf(started)).not.toContain(key);
    const app = createApp(hob.runtime, { home: hob.home });
    const cookie = await hobCookie();
    const list = await app.request(`${HOB}/api/apps`, { headers: { cookie } });
    expect(await list.text()).not.toContain(key);
  });

  it("接口：PUT /api/apps/:id/access 换到 key 时生成密钥；GET /api/apps/:id/key 给密钥和带密钥的链接；POST key/reset 换一个；没登录的拿不到", async () => {
    const rec = await staticSite("site");
    const app = createApp(hob.runtime, { home: hob.home });
    const headers = { cookie: await hobCookie(), host: "127.0.0.1:31877", "content-type": "application/json" };
    const put = async (body: unknown) => app.request(`${HOB}/api/apps/site/access`, { method: "PUT", headers, body: JSON.stringify(body) });
    expect((await put({ access: "bogus" })).status).toBe(400);
    expect((await put({ access: "key" })).status).toBe(200);
    expect(rec.access).toBe("key");
    expect(rec.key).toMatch(/^[A-Za-z0-9_-]{32}$/);
    const got = await app.request(`${HOB}/api/apps/site/key`, { headers });
    expect(await got.json()).toEqual({ key: rec.key, url: `${APPS}/site/?hob_key=${rec.key}` });
    expect((await app.request(`${HOB}/api/apps/site/key`)).status).toBe(401);
    expect((await app.request(`${HOB}/api/apps/site/key/reset`, { method: "POST" })).status).toBe(401);
    const old = rec.key!;
    const reset = await app.request(`${HOB}/api/apps/site/key/reset`, { method: "POST", headers });
    expect(reset.status).toBe(200);
    expect(rec.key).not.toBe(old);
    expect(await reset.json()).toEqual({ key: rec.key, url: `${APPS}/site/?hob_key=${rec.key}` });
    expect((await put({ access: "private" })).status).toBe(200);
    expect(rec.access).toBe("private");
    expect(rec.key).not.toBe(old);
  });
});

describe("应用发来的消息", () => {
  it("同一句 10 分钟内只送一次；每小时最多 20 条，超了落一行说明（只落一次）", async () => {
    await staticSite("news");
    const add = vi.spyOn(hob.runtime.router, "addItem").mockResolvedValue(undefined as never);
    hob.runtime.apps.relay("news", "same", false);
    hob.runtime.apps.relay("news", "same", false);
    for (let i = 0; i < 25; i++) hob.runtime.apps.relay("news", `m${i}`, false);
    const forwarded = add.mock.calls.filter((call) => (call[1] as { kind: string }).kind === "assistant");
    const notes = add.mock.calls.filter((call) => (call[1] as { kind: string }).kind === "note");
    expect(forwarded).toHaveLength(20);
    expect(notes).toHaveLength(1);
    expect(String((notes[0]![1] as { text: string }).text)).toContain("这一小时发的消息太多");
  });

  it("$notify / $handoff 是应用的工具：走 relay，$handoff 带交接的字样", async () => {
    const rec = await staticSite("tools");
    const relay = vi.spyOn(hob.runtime.apps, "relay");
    const list = await appScriptTools(hob.runtime, rec);
    const notify = list.find((tool) => tool.name === "$notify")!;
    await notify.execute("x", { text: "嗨" } as never, undefined, undefined, undefined as never);
    expect(relay).toHaveBeenLastCalledWith("tools", "嗨", false);
    const handoff = list.find((tool) => tool.name === "$handoff")!;
    await handoff.execute("x", { text: "请处理" } as never, undefined, undefined, undefined as never);
    expect(relay).toHaveBeenLastCalledWith("tools", "请处理", true);
  });

  it("别的语言的程序不经过 node 的 preload，直接发 HTTP 也能调 $handoff，助手那边收到", async () => {
    const dir = join(work, "plain");
    mkdirSync(dir, { recursive: true });
    // 只有 bash 和 curl，没有 node，也就没有 tools 全局对象；拿到的只有环境变量里的地址和令牌。
    writeFileSync(join(dir, "call.sh"), [
      "#!/bin/bash",
      "curl -sS -X POST \"$HOB_TOOLS_URL\" -H \"Authorization: Bearer $HOB_TOOLS_TOKEN\" -H \"content-type: application/json\" -d '{\"name\":\"$handoff\",\"args\":{\"text\":\"3 号货架的扫码枪连不上了\"}}' > reply.json",
      "while true; do sleep 1; done",
    ].join("\n"));
    const received = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
    const started = await run("start_app", { name: "现场登记", summary: "别的语言写的常驻程序", dir, command: "bash call.sh" });
    expect(started.isError).toBeFalsy();
    const reply = join(dir, "reply.json");
    // 重定向一打开文件就在了，curl 的返回要晚一点才写进去：等到有内容再读。
    await waitFor(() => existsSync(reply) && readFileSync(reply, "utf8").trim() !== "", 5_000);
    expect(JSON.parse(readFileSync(reply, "utf8"))).toEqual({ value: "已收到" });
    await waitFor(() => received.mock.calls.length > 0, 5_000);
    expect(received.mock.calls[0]![1]).toBe("应用「现场登记」交来：3 号货架的扫码枪连不上了");
  });
});

describe("工具的可见性和 id", () => {
  it("开着执行命令的助手有四个工具；关掉执行命令就没有", async () => {
    const names = (cwd: string) => buildRouterTools(hob.runtime, "hob", undefined, cwd).map((tool) => tool.name);
    expect(names(work)).toEqual(expect.arrayContaining(["start_app", "stop_app", "show_app", "delete_app"]));
    const primary = hob.runtime.store.assistant("hob")!;
    hob.runtime.store.saveAssistant({ ...primary, abilities: { exec: false, write: true, image: true } });
    expect(names(work)).not.toContain("start_app");
  });

  it("id 由名字推出（小写字母数字连字符，≤48）；名字推不出来就随机；重名加序号", async () => {
    expect(deriveAppId("My App 2!")).toBe("my-app-2");
    expect(deriveAppId("每日打卡")).toMatch(/^app-[0-9a-f]{6}$/);
    expect(deriveAppId("a".repeat(80))).toHaveLength(48);
    await staticSite("site");
    expect(hob.runtime.apps.uniqueId("site")).toBe("site-2");
  });

  it("改谁能打开：改的是记录本身，界面拿到的 summary 和写回文件的一致", async () => {
    const rec = await staticSite("pub");
    hob.runtime.apps.setAccess(rec, "public");
    expect(hob.runtime.apps.summary(rec).web).toEqual({ access: "public" });
    const stored = JSON.parse(readFileSync(join(hob.home, "assistants", "hob", "apps.json"), "utf8")) as AppRecord[];
    expect(stored.find((entry) => entry.id === "pub")?.access).toBe("public");
    expect(stored.find((entry) => entry.id === "pub")).not.toHaveProperty("public");
  });

  it("老数据的 public 布尔值读进来换成 access：true 是 public，其余 private；下次保存就是新格式", async () => {
    await staticSite("old");
    const file = join(hob.home, "assistants", "hob", "apps.json");
    const now = new Date().toISOString();
    const base = { name: "x", summary: "", assistantId: "hob", dir: work, web: true, running: false, status: "stopped", since: now, createdAt: now };
    writeFileSync(file, JSON.stringify([{ ...base, id: "was-public", public: true }, { ...base, id: "was-private", public: false }, { ...base, id: "no-field" }]));
    const host = new AppHost(hob.runtime, async () => []);
    expect(host.get("was-public")?.access).toBe("public");
    expect(host.get("was-private")?.access).toBe("private");
    expect(host.get("no-field")?.access).toBe("private");
    expect(host.get("was-public")).not.toHaveProperty("public");
    host.setAccess(host.get("was-private")!, "private");
    const stored = JSON.parse(readFileSync(file, "utf8")) as AppRecord[];
    expect(stored.map((entry) => entry.access)).toEqual(["public", "private", "private"]);
    expect(JSON.stringify(stored)).not.toContain('"public":');
  });
});
