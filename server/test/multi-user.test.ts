// 自己部署的多用户服务器：主人在「设置 → 多用户」管人、定共用；没动过时他配了什么大家就用什么。
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { MultiUserView } from "../../shared/accounts.ts";
import { loadConfig } from "../src/config.ts";
import { openGateway, type Gateway } from "../src/gateway.ts";
import { hashPassword } from "../src/password.ts";
import { PiHost } from "../src/pi.ts";
import { fakeHosted } from "./hosted-fake.ts";

const desktops = vi.hoisted(() => ({ max: 0, problem: undefined as string | undefined }));
vi.mock("../src/sandbox/index.ts", async (original) => ({ ...await original<typeof import("../src/sandbox/index.ts")>(), openDesktops: async () => ({ desktops: [], ...desktops }) }));

const BASE = "http://hob.test", BIG = "hob-faux/big", SMALL = "hob-faux/small", TWIN = "hob-twin/big";
let home: string, gateway: Gateway, stopping: AbortController, owner: string, mia: { id: string; cookie: string }, peer = 0;
const faux = fauxProvider({ provider: "hob-faux", models: [{ id: "big", name: "Big" }, { id: "small", name: "Small" }] });
const twin = fauxProvider({ provider: "hob-twin", models: [{ id: "big", name: "Big too" }] });

const ask = async (method: string, path: string, cookie?: string, body?: unknown) => {
  const response = await gateway.fetch(new Request(`${BASE}${path}`, { method, headers: { host: "hob.test", "accept-language": "zh-CN", origin: BASE, "content-type": "application/json", ...(cookie ? { cookie } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), `10.1.0.${peer = (peer % 250) + 1}`);
  return { status: response.status, body: await response.json().catch(() => undefined) as any, cookie: response.headers.getSetCookie().map((item) => item.split(";")[0]).join("; ") };
};
const PAGE = "/api/multi-user";
const view = async (): Promise<MultiUserView> => (await ask("GET", PAGE, owner)).body;
const change = (body: unknown) => ask("PATCH", PAGE, owner, body);
const settings = async (cookie: string) => (await ask("GET", "/api/settings", cookie)).body;
const save = async (cookie: string, patch: object) => expect((await ask("PUT", "/api/settings", cookie, { revision: (await settings(cookie)).revision, patch })).status).toBe(200);
const models = async (cookie: string): Promise<string[]> => (await ask("GET", "/api/models", cookie)).body.models.map((item: any) => item.ref);
const join_ = async (email: string) => {
  const { cookie } = await ask("POST", "/api/auth/sign-up", undefined, { email, password: "member-password" });
  return { cookie, id: (await ask("GET", "/api/me", cookie)).body.id as string };
};

const open = async (extra: object = {}, config?: ReturnType<typeof loadConfig>) => {
  stopping = new AbortController();
  gateway = await openGateway({
    home, webDir: join(home, "web"), port: 1, shutdownSignal: stopping.signal, sandboxProblem: async () => undefined, ...extra,
    createPi: (at) => new PiHost({ home: at, engineDir: join(at, "system", "engine"), nativeProviders: at === home ? [faux.provider, twin.provider] : [] }),
    config: config ?? { host: "127.0.0.1", port: 1, passwordHash: hashPassword("owner-password"), cookieSecret: "s", apps: { sameOrigin: false, port: false }, multiUser: { url: BASE, ownerEmail: "owner@example.com" } },
    runtimeOptions: { fetchImpl: async () => new Response("{}", { status: 404 }) },
  });
  owner = (await ask("POST", "/api/auth/sign-in", undefined, { email: "owner@example.com", password: "owner-password" })).cookie;
};

beforeAll(async () => {
  process.env.HOB_PLUGIN_OFFICIAL_URL = "http://127.0.0.1:1/index.json";
  home = realpathSync(mkdtempSync(join(tmpdir(), "hob-multi-")));
  await open();
  await save(owner, { models: { roster: [BIG, SMALL, TWIN].map((ref) => ({ ref, note: "" })), conversation: { ref: BIG, thinking: "off" }, work: { ref: SMALL, thinking: "off" } } });
  await vi.waitFor(async () => expect((await view()).models.filter((item) => item.shared)).toHaveLength(2));
  await change({ signUp: "open" });
  mia = await join_("mia@example.com");
}, 60_000);
afterAll(async () => { stopping.abort(); await gateway?.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

describe("设置 → 多用户", () => {
  it("只有主人有；别人打每一条都是「接口不存在」", async () => {
    expect((await ask("GET", "/api/me", owner)).body.can.multiUser).toBe(true);
    expect((await ask("GET", "/api/me", mia.cookie)).body.can.multiUser).toBeUndefined();
    const { user, release } = await gateway.pool.acquire(mia.id);
    release();
    const mine = user.app.routes.filter(({ path }) => path.startsWith(PAGE));
    expect(new Set(mine.map(({ method, path }) => `${method} ${path}`)).size).toBe(5);
    for (const { method, path } of mine) expect((await ask(method, path.replace(":id", mia.id), mia.cookie, method === "GET" ? undefined : { disabled: false })).status, `${method} ${path}`).toBe(404);
  });

  it("没动过：注册默认关着；主人对话和任务用的模型直接给大家用，主人换了模型大家跟着换", async () => {
    const first = await view();
    expect(first).toMatchObject({ signUp: "open", total: 1, ways: { search: { on: true, ready: false }, image: { on: true, ready: false }, embedding: { on: true, ready: false } } });
    // 云桌面开不了时说原因，能开就不说
    expect(first.desktopProblem).toBeUndefined();
    desktops.problem = "内核太旧";
    expect((await view()).desktopProblem).toBe("内核太旧");
    desktops.problem = undefined;
    expect(first.models.map(({ ref, shared }) => [ref, shared])).toEqual([[BIG, true], [SMALL, true], [TWIN, false]]);
    expect(first.users.map(({ id, email }) => [id, email])).toEqual([[mia.id, "mia@example.com"]]);
    expect(await models(mia.cookie)).toEqual(["hob-shared/shared/big", "hob-shared/shared/small"]);
    const { models: hers } = (await settings(mia.cookie)).settings;
    expect([hers.conversation.ref, hers.work.ref]).toEqual(["hob-shared/shared/big", "hob-shared/shared/small"]);

    await save(owner, { models: { work: { ref: TWIN, thinking: "off" } } });
    // 两家的模型同名：后一个的编号加数字，不带服务商的名字
    await vi.waitFor(async () => expect(await models(mia.cookie)).toEqual(["hob-shared/shared/big", "hob-shared/shared/big-2"]));
    await save(owner, { models: { work: { ref: SMALL, thinking: "off" } } });
    await vi.waitFor(async () => expect(await models(mia.cookie)).toEqual(["hob-shared/shared/big", "hob-shared/shared/small"]));
  });

  it("主人自己挑过以后以他挑的为准，换自己的模型不影响大家；没有的模型不收", async () => {
    expect((await change({ models: [SMALL, "hob-faux/none"] })).status).toBe(400);
    const { body } = await change({ models: [SMALL] });
    expect(body.models.filter((item: any) => item.shared).map((item: any) => item.ref)).toEqual([SMALL]);
    expect(await models(mia.cookie)).toEqual(["hob-shared/shared/small"]);
    await save(owner, { models: { conversation: { ref: TWIN, thinking: "off" } } });
    await new Promise((done) => setTimeout(done, 50));
    expect(await models(mia.cookie)).toEqual(["hob-shared/shared/small"]);
    await change({ models: [] });
    expect(await models(mia.cookie)).toEqual([]);
    await change({ models: [BIG, SMALL] });
  });

  it("联网搜索：主人配好就有，关掉就没有", async () => {
    const given = async () => (await ask("GET", "/api/search", mia.cookie)).body.given;
    expect(await given()).toBeUndefined();
    const providers = [{ name: "searxng", enabled: true, baseUrl: "http://127.0.0.1:1" }];
    expect((await ask("PUT", "/api/search", owner, { revision: (await settings(owner)).revision, providers })).status).toBe(200);
    // 这里不数次数
    expect([(await view()).ways.search, await given()]).toEqual([{ on: true, ready: true }, {}]);
    expect((await change({ search: false })).body.ways.search).toEqual({ on: false, ready: true });
    expect(await given()).toBeUndefined();
  });

  it("用户：停用、重设密码、删除；主人自己不行", async () => {
    const nico = await join_("nico@example.com");
    expect((await ask("GET", `${PAGE}?search=nico`, owner)).body).toMatchObject({ total: 1, users: [{ id: nico.id }] });
    expect((await ask("PATCH", `${PAGE}/users/${nico.id}`, owner, { disabled: true })).status).toBe(200);
    expect((await ask("GET", "/api/me", nico.cookie)).status).toBe(401);
    await ask("PATCH", `${PAGE}/users/${nico.id}`, owner, { disabled: false });
    expect((await ask("POST", `${PAGE}/users/${nico.id}/reset-link`, owner)).body.url).toMatch(/^http:\/\/hob\.test\/\?reset=/);
    expect((await ask("DELETE", `${PAGE}/users/${nico.id}`, owner)).body.total).toBe(1);
    for (const [method, path] of [["DELETE", ""], ["POST", "/reset-link"]] as const) expect((await ask(method, `${PAGE}/users/owner${path}`, owner)).status).toBe(400);
    expect(await ask("DELETE", `${PAGE}/users/nobody`, owner)).toMatchObject({ status: 404, body: { error: "该用户不存在。" } });
  });

  it("注册方式改得了，关着的进不来；写错不收", async () => {
    expect((await change({ signUp: "closed" })).body.signUp).toBe("closed");
    expect(await ask("POST", "/api/auth/sign-up", undefined, { email: "late@example.com", password: "member-password" })).toMatchObject({ status: 403, body: { code: "auth.sign_up_closed" } });
    for (const wrong of [{ signUp: "invite" }, { signUp: "all" }, { search: "on" }, { models: "big" }]) expect((await change(wrong)).status, JSON.stringify(wrong)).toBe(400);
  });

  it("重启以后都还在；这里不认识的设置经过一次保存还在；接了别的实现没有这一页", async () => {
    await change({ models: [SMALL] });
    stopping.abort(); await gateway.close();
    const file = join(home, "system", "config.json"), stored = JSON.parse(readFileSync(file, "utf8"));
    expect(stored.multiUser).toMatchObject({ signUp: "closed", sharedSearch: false, sharedModels: [{ id: "shared/small", ref: SMALL }] });
    const unknown = { limits: { jobs: 3 }, service: "Sample Cloud", signUp: "gated" };
    writeFileSync(file, JSON.stringify({ ...stored, multiUser: { ...stored.multiUser, ...unknown } }));
    await open({}, loadConfig(home));
    // 只有 open 算开放
    expect((await view()).signUp).toBe("closed");
    expect((await change({ search: true })).status).toBe(200);
    expect(JSON.parse(readFileSync(file, "utf8")).multiUser).toMatchObject({ ...unknown, sharedSearch: true });

    stopping.abort(); await gateway.close();
    await open({ hosted: fakeHosted().hosted }, loadConfig(home));
    expect((await ask("GET", "/api/me", owner)).body.can.multiUser).toBeUndefined();
    expect((await ask("GET", PAGE, owner)).status).toBe(404);
    expect(await models(mia.cookie)).toEqual([]);
  });
});
