// 多用户的账号：注册、登录、设备、停用、App 换令牌。只起账号库和它的接口，不起任何人的服务。
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppSession, AuthInfo, Me, SignUp } from "../../shared/accounts.ts";
import { EN } from "../../shared/i18n-en.ts";
import "../src/i18n/en/index.ts";
import { Accounts, CLIENT_IP_HEADER, OWNER_ID } from "../src/auth/accounts.ts";
import type { Mailer } from "../src/auth/mail.ts";
import { Manage } from "../src/auth/manage.ts";
import { localKv } from "../src/shared-kv.ts";
import { authRoutes } from "../src/auth/routes.ts";
import { hashPassword } from "../src/password.ts";
import { refusal } from "./hosted-fake.ts";

const URL_ = "https://hob.example.com";
const OWNER = { email: "owner@example.com", password: "owner-password" };

/** 限速的计数整个进程共用：每次请求换一个地址，用例之间不互相影响 */
let ip = 0;
const nextIp = () => { ip += 1; return `203.0.${113 + (ip >> 8)}.${ip & 255}`; };

interface Reply<T> { status: number; body: T; cookie: string; setCookies: string[] }

function setup(options: { signUp?: SignUp; mail?: Mailer; listed?: (email: string) => boolean; signUpFixed?: boolean } = {}) {
  const state = { signUp: options.signUp ?? "open" as SignUp, unloaded: [] as string[], ended: [] as string[] };
  const ready = Accounts.open({ publicUrl: URL_, secret: "auth-secret-for-tests-0123456789", signUp: () => state.signUp, ...(options.mail ? { mail: options.mail } : {}), ...(options.listed ? { listed: options.listed } : {}) }).then(async (accounts) => {
    await accounts.ensureOwner({ email: OWNER.email, name: "主人", passwordHash: hashPassword(OWNER.password) });
    accounts.onSessionsEnded = (ids) => state.ended.push(...ids);
    const unload = async (id: string, { remove }: { remove?: boolean } = {}) => { state.unloaded.push(id); if (remove) await accounts.remove(id); };
    const service = { accounts, version: "9.9.9", signUp: () => state.signUp, mailReady: Boolean(options.mail) };
    const app = authRoutes({ ...service, providers: () => [], remove: (id) => unload(id, { remove: true }), can: () => ({}) });
    const admin = new Manage({ ...service, setSignUp: (mode) => { state.signUp = mode; }, signUpFixed: Boolean(options.signUpFixed), unload });
    return { accounts, app, admin };
  });
  const ask = async <T = Record<string, any>>(method: string, path: string, options: { body?: unknown; cookie?: string; bearer?: string; from?: string } = {}): Promise<Reply<T>> => {
    const { app } = await ready;
    const response = await app.request(`${URL_}${path}`, {
      method,
      headers: {
        origin: URL_, "accept-language": "zh-CN", [CLIENT_IP_HEADER]: options.from ?? nextIp(),
        ...(options.body === undefined ? {} : { "content-type": "application/json" }),
        ...(options.cookie ? { cookie: options.cookie } : {}),
        ...(options.bearer ? { authorization: `Bearer ${options.bearer}` } : {}),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    const setCookies = response.headers.getSetCookie();
    return { status: response.status, body: await response.json().catch(() => undefined) as T, setCookies, cookie: setCookies.map((item) => item.split(";")[0]).join("; ") };
  };
  const patch = async (id: string, input: object) => (await ready).admin.patchUser(id, input as Record<string, unknown>);
  /** 找人，和管理的人看到的一样 */
  const people = async (query: { text?: string; limit?: number; offset?: number } = {}) => { const { accounts, admin } = await ready, found = await accounts.search({ limit: 50, offset: 0, ...query }); return { users: await admin.views(found.accounts), total: found.total }; };
  const user = async (id: string) => (await people()).users.find((item) => item.id === id);
  const signIn = (email: string, password: string) => ask("POST", "/api/auth/sign-in", { body: { email, password } });
  return { state, ready, ask, patch, people, user, signIn };
}

let world: ReturnType<typeof setup>;
beforeEach(() => { world = setup(); });
afterEach(async () => { (await world.ready).accounts.close(); });

const signUp = (email: string, password = "member-password"): Promise<Reply<any>> => world.ask("POST", "/api/auth/sign-up", { body: { email, password, name: "新人" } });

describe("登录", () => {
  it("没登录能问登录方式；主人用单机时的密码登录，拿到自己是谁", async () => {
    expect((await world.ask<AuthInfo>("GET", "/api/auth/info")).body).toMatchObject({ mode: "multi", serverVersion: "9.9.9", signUp: "open", canResetPassword: false });
    expect(await world.ask("GET", "/api/me")).toMatchObject({ status: 401, body: { code: "auth.required" } });
    const owner = await world.signIn(OWNER.email.toUpperCase(), OWNER.password);
    expect(owner.status).toBe(200);
    // __Host- 开头的 Cookie 别的子域名盖不掉；网页脚本读不到
    expect(owner.setCookies[0]).toMatch(/^__Host-hob-session=.*HttpOnly.*Secure/i);
    expect((await world.ask<Me>("GET", "/api/me", { cookie: owner.cookie })).body).toMatchObject({ id: OWNER_ID, email: OWNER.email, role: "owner", can: { hostSettings: true } });
  });

  it("密码不对和没有这个邮箱说一样的话", async () => {
    const wrong = await world.signIn(OWNER.email, "not-the-password");
    const nobody = await world.signIn("nobody@example.com", "not-the-password");
    expect(wrong).toMatchObject({ status: 401, body: { code: "auth.wrong_password" } });
    expect(nobody).toMatchObject({ status: 401, body: wrong.body });
  });

  it("同一个地址连着试要等；换着地址试同一个邮箱也要等，对的密码也不收", async () => {
    const replies = [];
    for (let i = 0; i < 12; i++) replies.push((await world.ask("POST", "/api/auth/sign-in", { from: "198.51.100.7", body: { email: `x${i}@example.com`, password: "wrong-password" } })).status);
    expect(replies.at(-1)).toBe(429);
    for (let i = 0; i < 20; i++) await world.signIn(OWNER.email, "wrong-password");
    expect(await world.signIn(OWNER.email, OWNER.password)).toMatchObject({ status: 429, body: { code: "auth.rate_limited", retryAfter: expect.any(Number) } });
  });

  it("库里的令牌没有签名，拿到了也登不进来", async () => {
    const owner = await world.signIn(OWNER.email, OWNER.password);
    const { accounts } = await world.ready;
    const signed = decodeURIComponent(owner.cookie.split("=").slice(1).join("="));
    expect(await accounts.identify(new Headers({ authorization: `Bearer ${signed}` }))).toBeDefined();
    expect(await accounts.identify(new Headers({ authorization: `Bearer ${signed.split(".")[0]}` }))).toBeUndefined();
    expect(await accounts.identify(new Headers({ cookie: `${accounts.sessionCookie}=${signed.split(".")[0]}` }))).toBeUndefined();
  });

  it("改密码：别的设备都要重新登录，这一台不用", async () => {
    const here = await world.signIn(OWNER.email, OWNER.password), there = await world.signIn(OWNER.email, OWNER.password);
    expect(await world.ask("POST", "/api/password", { cookie: here.cookie, body: { old: "wrong-password", new: "another-password" } })).toMatchObject({ status: 403, body: { code: "auth.wrong_password" } });
    const changed = await world.ask("POST", "/api/password", { cookie: here.cookie, body: { old: OWNER.password, new: "another-password" } });
    expect(changed.status).toBe(200);
    expect((await world.ask("GET", "/api/me", { cookie: here.cookie })).status).toBe(200);
    expect((await world.ask("GET", "/api/me", { cookie: there.cookie })).status).toBe(401);
    expect(world.state.ended.length).toBeGreaterThan(0);
    expect((await world.signIn(OWNER.email, "another-password")).status).toBe(200);
  });
});

describe("注册", () => {
  it("开放注册：注册完就登录了；同一个邮箱不能注册第二次；关掉就谁都不能注册", async () => {
    const joined = await signUp("a@example.com");
    expect(joined.status).toBe(200);
    const me = (await world.ask<Me>("GET", "/api/me", { cookie: joined.cookie })).body;
    expect(me).toMatchObject({ email: "a@example.com", name: "新人", role: "member", can: { hostSettings: false } });
    expect(me.id).toMatch(/^u[a-z0-9]{11}$/);
    expect(await signUp("a@example.com")).toMatchObject({ status: 409, body: { code: "auth.email_taken" } });
    expect(await signUp("b@example.com", "short")).toMatchObject({ status: 400, body: { code: "auth.weak_password" } });
    const { admin } = await world.ready;
    expect(await refusal(() => admin.setSignUp("invite"))).toBe("bad_request");
    admin.setSignUp("closed");
    expect(await signUp("c@example.com")).toMatchObject({ status: 403, body: { code: "auth.sign_up_closed", error: "未开放注册" } });
    // 已经注册过的邮箱也这么回：试不出谁注册过
    expect(await signUp("a@example.com")).toMatchObject({ status: 403, body: { code: "auth.sign_up_closed" } });
  });

  it("配了发信：注册后先验证邮箱，点了链接才能登录；忘了密码能自己重设", async () => {
    (await world.ready).accounts.close();
    const sent: { kind: string; to: string; url: string }[] = [];
    world = setup({ signUp: "open", mail: { verifyEmail: async (to, url) => { sent.push({ kind: "verify", to, url }); }, resetPassword: async (to, url) => { sent.push({ kind: "reset", to, url }); } } });
    expect((await world.ask("POST", "/api/auth/sign-up", { body: { email: "a@example.com", password: "member-password" } })).body).toMatchObject({ ok: true, verify: true });
    expect(await world.signIn("a@example.com", "member-password")).toMatchObject({ status: 403, body: { code: "auth.email_unverified" } });
    const link = new URL(sent.find((mail) => mail.kind === "verify")!.url);
    const verified = await world.ask("GET", `${link.pathname}${link.search}`);
    expect(verified.status).toBe(302);
    expect((await world.ask("GET", "/api/me", { cookie: verified.cookie })).status).toBe(200);
    // 有没有这个邮箱都回一样
    expect(await world.ask("POST", "/api/auth/forgot", { body: { email: "nobody@example.com" } })).toMatchObject({ status: 200, body: { ok: true } });
    expect(await world.ask("POST", "/api/auth/forgot", { body: { email: "a@example.com" } })).toMatchObject({ status: 200, body: { ok: true } });
    const token = new URL(sent.find((mail) => mail.kind === "reset")!.url).searchParams.get("reset");
    expect((await world.ask("POST", "/api/auth/reset", { body: { token, password: "new-member-password" } })).status).toBe(200);
    expect((await world.ask("GET", "/api/me", { cookie: verified.cookie })).status).toBe(401);
    expect((await world.signIn("a@example.com", "new-member-password")).status).toBe(200);
    expect(await world.ask("POST", "/api/auth/reset", { body: { token, password: "once-more-password" } })).toMatchObject({ status: 400, body: { code: "auth.link_expired" } });
    // 管理的人帮他重设：链接只寄给本人，管理的人拿不到，不然就能登进去看他的对话
    const { id } = (await world.people({ text: "a@example.com" })).users[0]!;
    sent.length = 0;
    const { accounts, admin } = await world.ready;
    expect(await admin.resetLink(id)).toEqual({ sent: true });
    expect(sent).toEqual([{ kind: "reset", to: "a@example.com", url: expect.stringContaining("/?reset=") }]);
    // 微信、飞书来的没有邮箱
    const user = await accounts.get(id);
    vi.spyOn(accounts, "get").mockResolvedValue({ ...user!, email: "" });
    expect(await refusal(() => admin.resetLink(id))).toBe("no_email");
    expect(sent).toHaveLength(1);
  });

  it("名单上的邮箱注册关着也能用密码注册，但要先点验证邮件；没配发信时名单不算数，谁都能冒填", async () => {
    const listed = (email: string) => email.endsWith("@example.org"), sent: string[] = [];
    const mailed = setup({ signUp: "closed", listed, mail: { verifyEmail: async (_, url) => { sent.push(url); }, resetPassword: async () => undefined } });
    const join = (world: typeof mailed, email: string) => world.ask("POST", "/api/auth/sign-up", { body: { email, password: "a-long-password" } });
    expect((await join(mailed, "x@example.com")).body).toMatchObject({ code: "auth.sign_up_closed" });
    expect(sent).toEqual([]);
    expect((await join(mailed, "ann@example.org")).body).toEqual({ ok: true, verify: true });
    const signIn = () => mailed.ask("POST", "/api/auth/sign-in", { body: { email: "ann@example.org", password: "a-long-password" } });
    expect((await signIn()).body).toMatchObject({ code: "auth.email_unverified" });
    await mailed.ask("GET", new URL(sent[0]!).pathname + new URL(sent[0]!).search);
    expect((await signIn()).status).toBe(200);
    expect((await join(setup({ signUp: "closed", listed }), "ann@example.org")).body).toMatchObject({ code: "auth.sign_up_closed" });
  });

  it("几个进程共用限速：在一个上试错到头，另一个上也要等", async () => {
    const kv = localKv(), wrong = { email: OWNER.email, password: "wrong-password" };
    const both = await Promise.all([1, 2].map(async () => {
      const accounts = await Accounts.open({ publicUrl: URL_, secret: "auth-secret-for-tests-0123456789", signUp: () => "open", kv });
      return { accounts, app: authRoutes({ accounts, version: "1", signUp: () => "open", mailReady: false, providers: () => [], remove: async () => undefined, can: () => ({}) }) };
    }));
    const attempt = async (at: number, from: string) => (await both[at]!.app.request(`${URL_}/api/auth/sign-in`, { method: "POST", headers: { origin: URL_, "content-type": "application/json", [CLIENT_IP_HEADER]: from }, body: JSON.stringify(wrong) })).status;
    for (let i = 0; i < 20; i++) expect(await attempt(0, nextIp())).toBe(401);
    expect(await attempt(1, nextIp())).toBe(429);
    for (const { accounts } of both) accounts.close();
  });
});

describe("管理别人", () => {
  it("找人：按名字或邮箱，能翻页，新来的在前；列表里没有密码和令牌", async () => {
    await signUp("ann@example.com");
    await signUp("bob@example.com");
    const all = await world.people();
    expect(all).toMatchObject({ total: 3, users: [{ email: "bob@example.com" }, { email: "ann@example.com" }, { email: OWNER.email }] });
    expect(Object.keys(all.users[0]!).sort()).toEqual(["createdAt", "disabled", "email", "id", "name"]);
    expect(await world.people({ text: "ANN" })).toMatchObject({ total: 1, users: [{ email: "ann@example.com" }] });
    expect(await world.people({ text: "新人", limit: 1, offset: 1 })).toMatchObject({ total: 2, users: [{ email: "ann@example.com" }] });
  });

  it("停用马上生效：会话没了、服务停掉、登不进来；恢复后能登录", async () => {
    const member = await signUp("a@example.com");
    const { id } = (await world.ask<Me>("GET", "/api/me", { cookie: member.cookie })).body;
    expect(await world.patch(id, { disabled: true })).toMatchObject({ disabled: true });
    expect(world.state.unloaded).toEqual([id]);
    expect(world.state.ended.length).toBeGreaterThan(0);
    expect((await world.ask("GET", "/api/me", { cookie: member.cookie })).status).toBe(401);
    expect(await world.signIn("a@example.com", "member-password")).toMatchObject({ status: 403, body: { code: "auth.disabled" } });
    await world.patch(id, { disabled: false });
    expect((await world.signIn("a@example.com", "member-password")).status).toBe(200);
    await (await world.ready).admin.removeUser(id);
    expect(await world.user(id)).toBeUndefined();
    expect(await refusal(() => world.patch(id, { disabled: true }))).toBe("no_user");
  });

  it("主人停不掉、删不掉，也要不到他的重设链接", async () => {
    const { admin } = await world.ready;
    for (const work of [() => admin.patchUser(OWNER_ID, { disabled: true }), () => admin.removeUser(OWNER_ID), () => admin.resetLink(OWNER_ID)]) expect(await refusal(work)).toBe("owner");
    expect(world.state.unloaded).toEqual([]);
  });

  it("注册方式由环境变量定死时改不了", async () => {
    const world = setup({ signUp: "closed", signUpFixed: true });
    const { admin } = await world.ready;
    expect(await refusal(() => admin.setSignUp("open"))).toBe("sign_up_fixed");
  });

  it("没配发信时，管理的人拿到一个重设密码的链接", async () => {
    const member = await signUp("a@example.com");
    const { id } = (await world.ask<Me>("GET", "/api/me", { cookie: member.cookie })).body;
    expect(await world.ask("POST", "/api/auth/forgot", { body: { email: "a@example.com" } })).toMatchObject({ status: 400, body: { code: "auth.no_mail" } });
    const { url } = await (await world.ready).admin.resetLink(id) as { url: string };
    expect((await world.ask("POST", "/api/auth/reset", { body: { token: new URL(url).searchParams.get("reset"), password: "new-member-password" } })).status).toBe(200);
    expect((await world.signIn("a@example.com", "new-member-password")).status).toBe(200);
  });

  it("自己注销要密码；主人不能注销", async () => {
    const member = await signUp("a@example.com");
    const { id } = (await world.ask<Me>("GET", "/api/me", { cookie: member.cookie })).body;
    expect((await world.ask("DELETE", "/api/account", { cookie: member.cookie, body: {} })).status).toBe(403);
    expect((await world.ask("DELETE", "/api/account", { cookie: member.cookie, body: { password: "member-password" } })).status).toBe(200);
    expect(world.state.unloaded).toEqual([id]);
    expect((await world.signIn("a@example.com", "member-password")).status).toBe(401);
    const owner = await world.signIn(OWNER.email, OWNER.password);
    expect((await world.ask("DELETE", "/api/account", { cookie: owner.cookie, body: { password: OWNER.password } })).status).toBe(400);
  });
});

describe("App", () => {
  const device = { name: "Test phone", model: "iPhone 17", appVersion: "1.0.0" };

  it("用密码换令牌：只留 App 这一个会话，能认人，退出后作废", async () => {
    const { body, status } = await world.ask<AppSession>("POST", "/api/auth/app/password", { body: { email: OWNER.email, password: OWNER.password, device } });
    expect(status).toBe(200);
    expect(body).toMatchObject({ user: { id: OWNER_ID, role: "owner" }, deviceId: expect.any(String), expiresAt: expect.any(String) });
    const { devices } = (await world.ask("GET", "/api/auth/devices", { bearer: body.token })).body;
    expect(devices).toMatchObject([{ id: body.deviceId, kind: "ios", name: "Test phone · iPhone 17", current: true }]);
    expect((await world.ask("POST", "/api/logout", { bearer: body.token })).status).toBe(200);
    expect((await world.ask("GET", "/api/me", { bearer: body.token })).status).toBe(401);
  });

  it("走网页登录：跳回来的码配上 App 手里的 verifier 才能换，只能换一次", async () => {
    const verifier = "v".repeat(43), challenge = createHash("sha256").update(verifier).digest("base64url");
    expect((await world.ask("GET", "/api/auth/app/start?challenge=short&state=s1")).status).toBe(400);
    const start = await world.ask("GET", `/api/auth/app/start?challenge=${challenge}&state=s1`);
    expect(start.status).toBe(302);
    const signedIn = await world.signIn(OWNER.email, OWNER.password);
    const approve = await world.ask("POST", "/api/auth/app/approve", { cookie: `${start.cookie}; ${signedIn.cookie}`, body: {} });
    const back = new URL(approve.body.redirect);
    expect([back.protocol, back.searchParams.get("state")]).toEqual(["hob:", "s1"]);
    const code = back.searchParams.get("code");
    // 截到码的人没有 verifier；试错一次码就作废
    expect((await world.ask("POST", "/api/auth/app/token", { body: { code, verifier: "x".repeat(43), device } })).status).toBe(400);
    expect((await world.ask("POST", "/api/auth/app/token", { body: { code, verifier, device } })).status).toBe(400);
    // 为这次登录开的网页会话已经收掉
    expect((await world.ask("GET", "/api/me", { cookie: signedIn.cookie })).status).toBe(401);

    const again = await world.signIn(OWNER.email, OWNER.password);
    // 和 App 来要登录落在同一毫秒的，也是登录前就开着的
    const [name, value] = (await world.ask("GET", `/api/auth/app/start?challenge=${challenge}&state=s2`)).cookie.split("=");
    const at = Date.parse((await world.ask("GET", "/api/auth/devices", { cookie: again.cookie })).body.devices[0].createdAt);
    const pending = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(value!, "base64url").toString()), at })).toString("base64url");
    const second = await world.ask("POST", "/api/auth/app/approve", { cookie: `${name}=${pending}; ${again.cookie}`, body: {} });
    const token = await world.ask<AppSession>("POST", "/api/auth/app/token", { body: { code: new URL(second.body.redirect).searchParams.get("code"), verifier, device } });
    expect(token).toMatchObject({ status: 200, body: { user: { id: OWNER_ID } } });
    // 登录前就开着的网页会话不动
    expect((await world.ask("GET", "/api/me", { cookie: again.cookie })).status).toBe(200);
  });

  it("App 里内嵌网页的 Cookie 跟着这台设备：踢掉设备就一起失效，设备列表里不单列", async () => {
    const { body } = await world.ask<AppSession>("POST", "/api/auth/app/password", { body: { email: OWNER.email, password: OWNER.password, device } });
    const web = (await world.ask("POST", "/api/auth/web-session", { bearer: body.token })).body;
    const cookie = `${web.name}=${web.value}`;
    expect((await world.ask("GET", "/api/me", { cookie })).status).toBe(200);
    const browser = await world.signIn(OWNER.email, OWNER.password);
    expect((await world.ask("GET", "/api/auth/devices", { cookie: browser.cookie })).body.devices).toHaveLength(2);
    expect((await world.ask("DELETE", `/api/auth/devices/${body.deviceId}`, { cookie: browser.cookie })).status).toBe(200);
    expect((await world.ask("GET", "/api/me", { cookie })).status).toBe(401);
    expect((await world.ask("GET", "/api/me", { bearer: body.token })).status).toBe(401);
  });

  it("踢不到别人的设备", async () => {
    const member = await signUp("a@example.com");
    const owner = await world.ask<AppSession>("POST", "/api/auth/app/password", { body: { email: OWNER.email, password: OWNER.password, device } });
    expect((await world.ask("DELETE", `/api/auth/devices/${owner.body.deviceId}`, { cookie: member.cookie })).status).toBe(404);
    expect((await world.ask("GET", "/api/me", { bearer: owner.body.token })).status).toBe(200);
  });
});

it("英文浏览器看到英文错误", async () => {
  const { runInUserContext } = await import("../src/user-context.ts");
  const { UserState } = await import("../../shared/user-state.ts");
  const state = new UserState();
  state.locale = "en";
  const reply = await runInUserContext({ state }, () => world.signIn("nobody@example.com", "not-the-password"));
  expect(reply.body.error).toMatch(/^[\x20-\x7e]+$/);
});

it("登录和账号的每一句话都有英文", () => {
  const dir = join(import.meta.dirname, "../src");
  const files = [...readdirSync(join(dir, "auth")).map((name) => join(dir, "auth", name)), join(dir, "gateway.ts")];
  const said = files.flatMap((file) => [...readFileSync(file, "utf8").matchAll(/(?<![\w.])t\(("[^"]+")/g)].map((match) => JSON.parse(match[1]!) as string));
  expect(said.length).toBeGreaterThan(30);
  expect(said.filter((line) => !EN[line])).toEqual([]);
});
