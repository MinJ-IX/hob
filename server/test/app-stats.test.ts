// 应用的访问数据：页面和接口分开计数、访客 cookie、跨天去重、30 天以前的桶丢掉、5xx 记出错、删除时一起删、show_app 那一行。
// 不碰真实模型；应用是静态网页或几行 node 脚本，端口都在 127.0.0.1。
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppStatsStore, dayKey, shiftDay, VISITOR_COOKIE } from "../src/app-stats.ts";
import { appsResponse } from "../src/apps-serve.ts";
import { appTools } from "../src/apps-tools.ts";
import type { AppRecord } from "../src/apps.ts";
import { assistantDir } from "../src/config.ts";
import type { AppDayStats } from "../../shared/types.ts";
import { makeHob, type TestHob } from "./helpers.ts";
import { existsSync, readFileSync, rmSync, writeFileSync } from "./stored-files.ts";

const HOB = "http://127.0.0.1:31877";
const APPS = "http://127.0.0.1:31878";
const TZ = "Asia/Shanghai";
let hob: TestHob;
let work: string;

beforeEach(() => {
  hob = makeHob();
  hob.runtime.apps.hobPort = 31877;
  hob.runtime.apps.recordOrigin(new Request(`${HOB}/`, { headers: { host: "127.0.0.1:31877" } }));
  work = mkdtempSync(join(tmpdir(), "hob-app-stats-"));
});

afterEach(async () => {
  await hob.runtime.apps.close();
  hob.close();
  rmSync(work, { recursive: true, force: true });
});

const get = (url: string, headers: Record<string, string> = {}) => new Request(url, { headers });
const serve = (request: Request) => appsResponse(hob.runtime, request, "apps");
const page = (url: string, headers: Record<string, string> = {}) => serve(get(url, { "sec-fetch-dest": "document", accept: "text/html", ...headers }));

type ToolResult = { content: { type: string; text: string }[]; isError?: boolean };
async function run(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const tool = appTools(hob.runtime, "hob", undefined, work).find((item) => item.name === name)!;
  return (await tool.execute("test", args as never, undefined as never, undefined as never, undefined as never)) as ToolResult;
}
const textOf = (result: ToolResult) => result.content.map((part) => part.text).join("\n");

/** 一个公开的静态网页应用：文件都在它的目录里。 */
async function staticSite(id: string, files: Record<string, string> = { "index.html": "<h1>hi</h1>" }): Promise<AppRecord> {
  const dir = join(work, id);
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  const result = await run("start_app", { name: id, summary: "静态网页", dir, web: true });
  expect(result.isError).toBeFalsy();
  const rec = hob.runtime.apps.get(id)!;
  hob.runtime.apps.setAccess(rec, "public");
  return rec;
}

/** 一个回了 500 的程序：/ 正常，/boom 回 500。 */
function brokenProgram(id: string): string {
  const dir = join(work, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "server.js"), [
    "require('http').createServer((q, r) => {",
    "  if (q.url === '/boom') { r.statusCode = 500; r.end('bad'); return; }",
    "  r.setHeader('content-type', 'text/html');",
    "  r.end('<h1>ok</h1>');",
    "}).listen(Number(process.env.PORT), '127.0.0.1');",
  ].join("\n"));
  return dir;
}

/** 一个回显 cookie 的程序：回的 JSON 里有它收到的 cookie，并试图种一个 hob-app-vid。 */
function echoProgram(id: string): string {
  const dir = join(work, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "server.js"), [
    "require('http').createServer((q, r) => {",
    "  r.setHeader('set-cookie', ['hob-app-vid=evil; Path=/', 'sess=1; Path=/']);",
    "  r.setHeader('content-type', 'text/html');",
    "  r.end(JSON.stringify({ cookie: q.headers.cookie ?? null }));",
    "}).listen(Number(process.env.PORT), '127.0.0.1');",
  ].join("\n"));
  return dir;
}

const statsFile = (appId: string) => join(assistantDir(hob.home, "hob"), "app-stats", `${appId}.json`);
const stored = (appId: string) => JSON.parse(readFileSync(statsFile(appId), "utf8")) as AppDayStats[];

describe("访问次数和请求数", () => {
  it("打开页面算访问，接口和图片的请求只算请求", async () => {
    const rec = await staticSite("site", { "index.html": "<h1>hi</h1>", "data.json": "{}", "pic.png": "x" });
    await page(`${APPS}/site/`);
    await serve(get(`${APPS}/site/data.json`, { "sec-fetch-dest": "empty", accept: "application/json" }));
    await serve(get(`${APPS}/site/pic.png`, { accept: "image/png" }));
    // 没有 Sec-Fetch-Dest 时看 Accept：带 text/html 的还是页面
    await serve(get(`${APPS}/site/`, { accept: "text/html,application/xhtml+xml" }));
    // POST 不算打开页面
    await serve(new Request(`${APPS}/site/`, { method: "POST", headers: { "sec-fetch-dest": "document", accept: "text/html" } }));
    const stats = hob.runtime.apps.statsOf(rec);
    expect(stats.today.visits).toBe(2);
    expect(stats.today.requests).toBe(5);
    expect(stats.today.visitors).toBe(2);
    expect(stats.today.errors).toBe(0);
    expect(hob.runtime.apps.summary(rec).visitsToday).toBe(2);
  });

  it("5xx 记成出错；请求数照样加", async () => {
    brokenProgram("broken");
    const result = await run("start_app", { name: "broken", summary: "会 500", dir: join(work, "broken"), command: `${process.execPath} server.js`, web: true });
    expect(result.isError).toBeFalsy();
    const rec = hob.runtime.apps.get("broken")!;
    hob.runtime.apps.setAccess(rec, "public");
    expect((await page(`${APPS}/broken/`))!.status).toBe(200);
    expect((await serve(get(`${APPS}/broken/boom`)))!.status).toBe(500);
    const stats = hob.runtime.apps.statsOf(rec);
    expect(stats.today).toEqual({ visits: 1, visitors: 1, requests: 2, errors: 1 });
  });

  it("Hob 自己回的页面不算：填密钥页、hob_key 跳转、探测、没登录时的跳转", async () => {
    const rec = await staticSite("site");
    hob.runtime.apps.setAccess(rec, "key");
    // 填密钥的页由 Hob 自己回，不转给应用
    expect((await page(`${APPS}/site/.hob/key`))!.status).toBe(401);
    // 带密钥的链接：Hob 先 302 去掉 hob_key，也不转给应用
    const link = (await page(`${APPS}/site/?hob_key=${rec.key}`))!;
    expect(link.status).toBe(302);
    expect(link.headers.get("location")).toBe(`${APPS}/site/`);
    // 没登录、没密钥的人被跳去填密钥页
    expect((await page(`${APPS}/site/`))!.status).toBe(302);
    // 探测地址
    expect((await serve(get(`${APPS}/site/.hob/ping`)))!.status).toBe(200);
    expect(hob.runtime.apps.statsOf(rec).today).toEqual({ visits: 0, visitors: 0, requests: 0, errors: 0 });
  });
});

describe("访客 cookie", () => {
  it("第一次来种上，一年有效，Path 和应用别的 cookie 一样；同一个浏览器再来不加人数", async () => {
    const rec = await staticSite("site");
    const first = (await page(`${APPS}/site/`))!;
    const cookies = first.headers.getSetCookie();
    const vid = cookies.find((cookie) => cookie.startsWith(`${VISITOR_COOKIE}=`));
    expect(vid).toBeTruthy();
    expect(vid).toContain("Path=/");
    expect(vid).toContain("Max-Age=31536000");
    expect(vid).toContain("HttpOnly");
    const value = vid!.split(";")[0]!.split("=")[1]!;
    expect(value).toMatch(/^[0-9a-f]{32}$/);

    const again = (await page(`${APPS}/site/`, { cookie: `${VISITOR_COOKIE}=${value}` }))!;
    expect(again.headers.getSetCookie().some((cookie) => cookie.startsWith(VISITOR_COOKIE))).toBe(false);
    const stats = hob.runtime.apps.statsOf(rec);
    expect(stats.today.visits).toBe(2);
    expect(stats.today.visitors).toBe(1);
  });

  it("转发时两个方向都剥掉：应用收不到访客 cookie，应用自己种的同名 cookie 也发不出来", async () => {
    echoProgram("echo");
    const result = await run("start_app", { name: "echo", summary: "回显", dir: join(work, "echo"), command: `${process.execPath} server.js`, web: true });
    expect(result.isError).toBeFalsy();
    hob.runtime.apps.setAccess(hob.runtime.apps.get("echo")!, "public");
    const response = (await page(`${APPS}/echo/`, { cookie: `${VISITOR_COOKIE}=mine; other=1` }))!;
    expect(await response.json()).toEqual({ cookie: "other=1" });
    const cookies = response.headers.getSetCookie();
    expect(cookies.some((cookie) => cookie.toLowerCase().startsWith("hob-app-vid"))).toBe(false);
    expect(cookies).toContain("sess=1; Path=/");
  });

  it("登录了 Hob 的用户也算一个访客", async () => {
    hob.runtime.config.apps.sameOrigin = true;
    const rec = await staticSite("site");
    hob.runtime.apps.setAccess(rec, "public");
    const response = (await appsResponse(hob.runtime, get(`${HOB}/apps/site/`, { "sec-fetch-dest": "document", accept: "text/html", cookie: "hob=logged-in" }), "hob"))!;
    expect(response.status).toBe(200);
    expect(hob.runtime.apps.statsOf(rec).today).toMatchObject({ visits: 1, visitors: 1 });
  });
});

describe("按天存和去重", () => {
  it("同一个访客跨天只算一个人；今天只算今天的", () => {
    let now = new Date("2026-11-20T03:00:00Z");
    const store = new AppStatsStore(hob.home, () => TZ, () => now);
    const app = { id: "site", assistantId: "hob" };
    store.hit(app, { page: true, visitor: "abc", status: 200 });
    now = new Date("2026-11-21T03:00:00Z");
    store.hit(app, { page: true, visitor: "abc", status: 200 });
    store.hit(app, { page: true, visitor: "def", status: 200 });
    const stats = store.view(app);
    expect(stats.today).toEqual({ visits: 2, visitors: 2, requests: 2, errors: 0 });
    expect(stats.week).toEqual({ visits: 3, visitors: 2, requests: 3, errors: 0 });
    expect(stats.days.at(-1)!.visits).toBe(2);
    expect(stats.days.at(-2)!.visits).toBe(1);
    expect(stats.days).toHaveLength(14);
    store.close();
  });

  it("30 天以前的桶丢掉：读的时候不认，写回文件时删掉", () => {
    const now = new Date("2026-11-20T03:00:00Z");
    const store = new AppStatsStore(hob.home, () => TZ, () => now);
    const app = { id: "site", assistantId: "hob" };
    const today = dayKey(TZ, now);
    const bucket = (date: string, visits: number): AppDayStats => ({ date, visits, requests: visits, errors: 0, restarts: 0, visitors: [`v-${date}`] });
    mkdirSync(join(assistantDir(hob.home, "hob"), "app-stats"), { recursive: true });
    writeFileSync(statsFile("site"), JSON.stringify([bucket(shiftDay(today, -40), 9), bucket(shiftDay(today, -31), 7), bucket(shiftDay(today, -1), 3), bucket(today, 1)]));
    const stats = store.view(app);
    expect(stats.month.visits).toBe(4);
    expect(stats.days.at(-1)!.visits).toBe(1);
    store.hit(app, { page: false, status: 200 });
    store.close();
    const dates = stored("site").map((day) => day.date);
    expect(dates).toEqual([shiftDay(today, -1), today]);
  });

  it("先攒在内存里，flush 才写盘；Hob 退出时写一次", () => {
    const store = new AppStatsStore(hob.home, () => TZ, () => new Date("2026-11-20T03:00:00Z"));
    const app = { id: "site", assistantId: "hob" };
    store.hit(app, { page: true, visitor: "abc", status: 200 });
    expect(existsSync(statsFile("site"))).toBe(false);
    store.flush();
    expect(stored("site")[0]).toMatchObject({ date: "2026-11-20", visits: 1, requests: 1, errors: 0, restarts: 0 });
    expect(stored("site")[0]!.visitors).toHaveLength(1);
    expect(stored("site")[0]!.visitors[0]).not.toBe("abc");
    expect(stored("site")[0]!.lastVisitAt).toBe("2026-11-20T03:00:00.000Z");
    store.hit(app, { page: false, status: 502 });
    store.close();
    expect(stored("site")[0]).toMatchObject({ requests: 2, errors: 1 });
  });
});

describe("运行数据", () => {
  it("重启按天记在同一个文件里；7 天重启次数和这次运行了多久都对得上", async () => {
    const rec = await staticSite("site");
    hob.runtime.apps.appStats.restart(rec);
    hob.runtime.apps.appStats.restart(rec);
    expect(hob.runtime.apps.restarts("site")).toBe(2);
    expect(hob.runtime.apps.statsOf(rec).restartsWeek).toBe(2);
    hob.runtime.apps.appStats.flush();
    expect(stored("site")[0]).toMatchObject({ restarts: 2 });
  });
});

describe("删除应用", () => {
  it("统计文件跟着删掉", async () => {
    const rec = await staticSite("site");
    await page(`${APPS}/site/`);
    hob.runtime.apps.appStats.flush();
    expect(existsSync(statsFile("site"))).toBe(true);
    expect((await run("delete_app", { app: "site" })).isError).toBeFalsy();
    expect(existsSync(statsFile("site"))).toBe(false);
    expect(hob.runtime.apps.get("site")).toBeUndefined();
    expect(rec.id).toBe("site");
  });
});

describe("show_app", () => {
  it("返回里有数据那一行：访问、人数、今天、请求、最近一次访问、7 天重启", async () => {
    await staticSite("site");
    await page(`${APPS}/site/`);
    const text = textOf(await run("show_app", { app: "site" }));
    expect(text).toContain("数据：最近 7 天 1 次访问、1 个人，今天 1 次");
    expect(text).toContain("30 天里请求 1 次");
    expect(text).toContain("最近一次访问 刚刚");
    expect(text).toContain("7 天里重启过 0 次");
    expect(text).not.toContain("出错");
  });

  it("后台应用没有访问，只说重启；出错次数为 0 时不写", async () => {
    mkdirSync(join(work, "bg"));
    const started = await run("start_app", { name: "bg", summary: "后台", dir: join(work, "bg"), command: `${process.execPath} -e "setInterval(() => {}, 1000)"` });
    expect(started.isError).toBeFalsy();
    const text = textOf(await run("show_app", { app: "bg" }));
    expect(text).toContain("数据：7 天里重启过 0 次");
    expect(text).not.toContain("访问");
  });
});
