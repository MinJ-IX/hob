// 第三方登录：本地起一个假的单点登录服务，走完整个流程；苹果和飞书各验自己特别的那一段。
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { APIError } from "better-auth/api";
import { exportJWK, SignJWT, type CryptoKey, type KeyObject } from "jose";
import { afterEach, beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import type { SignUp } from "../../shared/accounts.ts";
import { Accounts, CLIENT_IP_HEADER, cookieOf, OWNER_ID, type AccountsOptions } from "../src/auth/accounts.ts";
import { loginProviders } from "../src/auth/providers.ts";
import { authRoutes, type AccountExtras } from "../src/auth/routes.ts";
import { signUpRules } from "../src/auth/sign-up.ts";
import { hashPassword } from "../src/password.ts";

const URL_ = "https://hob.example.com";
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const p8 = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
const APPLE = { HOB_OAUTH_APPLE_ID: "com.example.web", HOB_OAUTH_APPLE_TEAM_ID: "TEAM", HOB_OAUTH_APPLE_KEY_ID: "KEY", HOB_OAUTH_APPLE_PRIVATE_KEY: p8.replace(/\n/g, "\\n"), HOB_OAUTH_APPLE_APP_ID: "com.example.app" };

/** 假的单点登录：下一次登录进来的是谁由测试定。 */
let sso: Server, issuer: string, person: Record<string, unknown> = {}, nonce: string | undefined;
const idToken = (claims: Record<string, unknown>, iss: string, aud: string, key: CryptoKey | KeyObject = rsa.privateKey) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(iss).setAudience(aud).setIssuedAt().setExpirationTime("5m").sign(key);
beforeAll(async () => {
  const jwks = { keys: [{ ...(await exportJWK(rsa.publicKey)), kid: "k1", alg: "RS256", use: "sig" }] };
  sso = createServer(async (req, res) => {
    const path = new URL(req.url!, issuer).pathname;
    const body = path === "/.well-known/openid-configuration"
      ? { issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, userinfo_endpoint: `${issuer}/me`, jwks_uri: `${issuer}/keys`, id_token_signing_alg_values_supported: ["RS256"] }
      : path === "/keys" ? jwks
      : path === "/token" ? { access_token: "provider-access-token", token_type: "Bearer", expires_in: 60, id_token: await idToken({ ...person, ...(nonce ? { nonce } : {}) }, issuer, "hob-client") }
      : person;
    res.setHeader("content-type", "application/json").end(JSON.stringify(body));
  });
  await new Promise<void>((done) => sso.listen(0, "127.0.0.1", done));
  issuer = `http://127.0.0.1:${(sso.address() as AddressInfo).port}`;
});
afterAll(() => { sso.close(); });
afterEach(() => { vi.unstubAllGlobals(); });

let peer = 0;
async function setup(env: Record<string, string>, signUp: SignUp = "closed", { more, extras }: { more?: AccountsOptions["more"]; extras?: AccountExtras } = {}) {
  const providers = loginProviders(env);
  const { listed, password } = signUpRules(providers.views, env);
  const accounts = await Accounts.open({ publicUrl: URL_, secret: "auth-secret-for-tests-0123456789", signUp: () => signUp, providers, password, ...(listed ? { listed } : {}), ...(more ? { more } : {}) });
  await accounts.ensureOwner({ email: "owner@example.com", name: "主人", passwordHash: hashPassword("owner-password") });
  const app = authRoutes({ accounts, version: "1", signUp: () => signUp, password, mailReady: false, providers: () => providers.views, remove: async () => undefined, can: () => ({}), ...(extras ? { extras } : {}) });
  const ask = async (method: string, path: string, options: { body?: unknown; cookie?: string } = {}) => {
    const response = await app.request(`${URL_}${path}`, {
      method, headers: { origin: URL_, "accept-language": "zh-CN", [CLIENT_IP_HEADER]: `198.51.100.${peer = (peer % 250) + 1}`, ...(options.body ? { "content-type": "application/json" } : {}), ...(options.cookie ? { cookie: options.cookie } : {}) },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    });
    const text = await response.text();
    let body: any;
    try { body = JSON.parse(text); } catch { /* 跳转没有正文 */ }
    return { status: response.status, body, location: response.headers.get("location") ?? "", cookie: response.headers.getSetCookie().map((item) => item.split(";")[0]).join("; ") };
  };
  /** 点登录按钮 → 去那一家 → 带着 code 跳回来。 */
  const through = async (provider: string, { cookie = "", link, ...extra }: { cookie?: string; app?: boolean; /** 不是登录，是绑到已经登录的账号上；写他的密码 */ link?: string } = {}) => {
    const start = await (link === undefined ? ask("POST", "/api/auth/social", { body: { provider, ...extra }, cookie }) : ask("POST", `/api/auth/links/${provider}`, { body: { password: link }, cookie }));
    expect(start.status, JSON.stringify(start.body)).toBe(200);
    const url = new URL(start.body.url);
    nonce = url.searchParams.get("nonce") ?? undefined;
    return { url, back: await ask("GET", `/api/auth/callback/${provider}?code=c-${randomUUID()}&state=${encodeURIComponent(url.searchParams.get("state")!)}`, { cookie: [cookie, start.cookie].filter(Boolean).join("; ") }) };
  };
  return { accounts, ask, through, close: () => accounts.close() };
}
const oidc = () => ({ HOB_OAUTH_OIDC_ID: "hob-client", HOB_OAUTH_OIDC_SECRET: "s", HOB_OAUTH_OIDC_ISSUER: `${issuer}/`, HOB_OAUTH_OIDC_NAME: "Acme" });

describe("配置", () => {
  it("填了哪家开哪家；漏填一项启动时就说缺哪个；私钥不对也说清楚", () => {
    expect(loginProviders({}).views).toEqual([]);
    expect(loginProviders({ ...APPLE, HOB_OAUTH_GITHUB_ID: "a", HOB_OAUTH_GITHUB_SECRET: "b", ...oidc() }).views).toEqual([
      { id: "apple", name: "Apple", kind: "apple", app: "com.example.app" }, { id: "github", name: "GitHub", kind: "github" }, { id: "oidc", name: "Acme", kind: "oidc" },
    ]);
    expect(() => loginProviders({ HOB_OAUTH_GOOGLE_ID: "a" })).toThrow("HOB_OAUTH_GOOGLE_SECRET");
    expect(() => loginProviders({ ...APPLE, HOB_OAUTH_APPLE_PRIVATE_KEY: "nope" })).toThrow("HOB_OAUTH_APPLE_PRIVATE_KEY");
  });
});

describe("谁能进来由环境变量定", () => {
  it("写错了启动时就说清楚；关掉密码要先有一家能证明邮箱的，不然主人进不来", () => {
    const github = loginProviders({ HOB_OAUTH_GITHUB_ID: "a", HOB_OAUTH_GITHUB_SECRET: "b" }).views, wechat = loginProviders({ HOB_OAUTH_WECHAT_ID: "a", HOB_OAUTH_WECHAT_SECRET: "b" }).views;
    expect(signUpRules([], {})).toEqual({ password: true, allowed: [] });
    expect(signUpRules([], { HOB_SIGN_UP: "open" })).toEqual({ password: true, allowed: [], mode: "open" });
    for (const HOB_SIGN_UP of ["invite", "gated", "yes"]) expect(() => signUpRules([], { HOB_SIGN_UP })).toThrow("只能是 closed（不开放注册）或 open（开放注册）");
    expect(() => signUpRules([], { HOB_ALLOWED_EMAILS: "lin@example.com, example" })).toThrow("「example」");
    expect(() => signUpRules([], { HOB_PASSWORD_LOGIN: "0" })).toThrow("未配置任何第三方登录");
    expect(() => signUpRules(wechat, { HOB_PASSWORD_LOGIN: "0" })).toThrow("微信和飞书");
    expect(signUpRules(github, { HOB_PASSWORD_LOGIN: "0" }).password).toBe(false);
    const { listed } = signUpRules([], { HOB_ALLOWED_EMAILS: "Lin@Example.com, @example.org" });
    expect(["lin@example.com", "LIN@example.com", "a@example.com", "b@example.org", "c@sub.example.org", "d@badexample.org"].map((email) => listed!(email))).toEqual([true, true, false, true, false, false]);
  });

  it("名单上的人注册关着也能进；对方没验证过邮箱的不算", async () => {
    const world = await setup({ ...oidc(), HOB_ALLOWED_EMAILS: "example.org" }, "closed");
    try {
      const reason = (back: { location: string }) => new URL(back.location, URL_).searchParams.get("error");
      person = { sub: "q-1", email: "stranger@example.com", email_verified: true, name: "外人" };
      expect(reason((await world.through("oidc")).back)).toBe("SIGN_UP_CLOSED");
      person = { sub: "q-2", email: "fake@example.org", email_verified: false, name: "没验证" };
      expect(reason((await world.through("oidc")).back)).toBe("SIGN_UP_CLOSED");
      person = { sub: "q-3", email: "ann@example.org", email_verified: true, name: "安" };
      const { back } = await world.through("oidc");
      expect((await world.ask("GET", "/api/me", { cookie: back.cookie })).body).toMatchObject({ email: "ann@example.org", role: "member" });
    } finally { world.close(); }
  });

  it("自己管的单点登录不标邮箱验证过：部署的人担保以后，名单和主人都认；同一家换了个人用同一个邮箱，进不了原来那个人的账号", async () => {
    const world = await setup({ ...oidc(), HOB_OAUTH_OIDC_TRUST_EMAIL: "1", HOB_PASSWORD_LOGIN: "0", HOB_ALLOWED_EMAILS: "example.org" }, "closed");
    try {
      const enter = async (sub: string, email: string) => { person = { sub, email, email_verified: false, name: sub }; const { back } = await world.through("oidc"); return { me: (await world.ask("GET", "/api/me", { cookie: back.cookie })).body, error: new URL(back.location, URL_).searchParams.get("error") }; };
      const owner = await enter("boss", "owner@example.com"), ann = await enter("ann", "ann@example.org");
      expect([owner.me.id, ann.me.email]).toEqual([OWNER_ID, "ann@example.org"]);
      expect((await enter("newcomer", "ann@example.org")).error).toBe("account_not_linked");
      expect((await enter("impostor", "owner@example.com")).error).toBe("account_not_linked");
      expect((await enter("ann", "ann@example.org")).me.id).toBe(ann.me.id);
      // 里面的人都是主人加的：不在名单上、注册关着也放行
      expect((await enter("kim", "kim@elsewhere.test")).me).toMatchObject({ email: "kim@elsewhere.test", role: "member" });
    } finally { world.close(); }
  });

  it("担保只对那一家从它那边跳回来的有效：用密码注册同样的邮箱照旧不让进", async () => {
    const world = await setup({ ...oidc(), HOB_OAUTH_OIDC_TRUST_EMAIL: "1" }, "closed");
    try {
      expect(await world.ask("POST", "/api/auth/sign-up", { body: { email: "kim@elsewhere.test", password: "member-password" } })).toMatchObject({ status: 403, body: { code: "auth.sign_up_closed" } });
    } finally { world.close(); }
  });

  it("对方没给 name 时依次用 preferred_username、username，都没有用邮箱前半段", async () => {
    const world = await setup(oidc(), "open");
    try {
      const named = async (sub: string, claims: object) => { person = { sub, email: `${sub}@example.com`, email_verified: true, ...claims }; const { back } = await world.through("oidc"); return (await world.ask("GET", "/api/me", { cookie: back.cookie })).body.name; };
      expect([await named("n1", { name: "安", preferred_username: "ann" }), await named("n2", { preferred_username: "ben", username: "b" }), await named("n3", { username: "cai" }), await named("n4", {})]).toEqual(["安", "ben", "cai", "n4"]);
    } finally { world.close(); }
  });

  it("地址填成发现文档的完整网址也认", async () => {
    const world = await setup({ ...oidc(), HOB_OAUTH_OIDC_ISSUER: `${issuer}/.well-known/openid-configuration` }, "open");
    try {
      person = { sub: "w-1", email: "w@example.com", email_verified: true, name: "文" };
      expect((await world.through("oidc")).back.location).toBe("/");
    } finally { world.close(); }
  });

  it("只留第三方登录：密码那几条路都关了，主人从对方那边登录回来还是主人", async () => {
    const world = await setup({ ...oidc(), HOB_PASSWORD_LOGIN: "0" });
    try {
      expect((await world.ask("GET", "/api/auth/info")).body).toMatchObject({ password: false, canResetPassword: false });
      for (const path of ["sign-in", "sign-up", "forgot", "reset", "app/password"]) {
        expect(await world.ask("POST", `/api/auth/${path}`, { body: { email: "owner@example.com", password: "owner-password" } })).toMatchObject({ status: 403, body: { code: "auth.password_off" } });
      }
      person = { sub: "o-1", email: "owner@example.com", email_verified: true, name: "主人" };
      const { back } = await world.through("oidc");
      expect((await world.ask("GET", "/api/me", { cookie: back.cookie })).body).toMatchObject({ id: OWNER_ID, role: "owner", hasPassword: false });
    } finally { world.close(); }
  });
});

describe("单点登录走一遍", () => {
  it("注册关着：带着原因回登录页，号没建；开着就建好并登录，第三方的令牌不留", async () => {
    const shut = await setup(oidc()), world = await setup(oidc(), "open");
    try {
      person = { sub: "p-1", email: "new@example.com", email_verified: true, name: "新人" };
      const refused = await shut.through("oidc", { app: true });
      expect(refused.url.origin).toBe(issuer);
      const reason = new URL(refused.back.location, URL_).searchParams;
      expect([reason.get("error"), reason.get("app-login")]).toEqual(["SIGN_UP_CLOSED", "1"]);
      expect((await shut.accounts.search({ limit: 10, offset: 0 })).total).toBe(1);

      const { back } = await world.through("oidc");
      expect([back.status, back.location]).toEqual([302, "/"]);
      const me = await world.ask("GET", "/api/me", { cookie: back.cookie });
      expect(me.body).toMatchObject({ email: "new@example.com", name: "新人", hasPassword: false, role: "member" });
      const rows = (world.accounts as unknown as { db: import("node:sqlite").DatabaseSync }).db.prepare("select * from account where providerId = 'oidc'").all();
      expect(rows).toHaveLength(1);
      expect(JSON.stringify(rows)).not.toContain("provider-access-token");
      expect(rows[0]).toMatchObject({ accessToken: null, idToken: null });
      // 再来一次还是同一个人
      const again = await world.through("oidc");
      expect((await world.ask("GET", "/api/me", { cookie: again.back.cookie })).body.id).toBe(me.body.id);
    } finally { world.close(); shut.close(); }
  });

  it("邮箱和已有账号一样：对方验证过才并进去，没验证的不行", async () => {
    const world = await setup(oidc());
    try {
      person = { sub: "p-2", email: "owner@example.com", email_verified: false, name: "冒充的" };
      const refused = await world.through("oidc");
      expect(new URL(refused.back.location, URL_).searchParams.get("error")).toBe("account_not_linked");
      person = { sub: "p-3", email: "owner@example.com", email_verified: true, name: "主人" };
      const { back } = await world.through("oidc");
      expect((await world.ask("GET", "/api/me", { cookie: back.cookie })).body).toMatchObject({ id: OWNER_ID, hasPassword: true });
    } finally { world.close(); }
  });
});

describe("绑定和解除", () => {
  const login = async (world: Awaited<ReturnType<typeof setup>>) => (await world.ask("POST", "/api/auth/sign-in", { body: { email: "owner@example.com", password: "owner-password" } })).cookie;
  const reason = (back: { location: string }) => { const query = new URL(back.location, URL_).searchParams; return [query.get("linked"), query.get("error")]; };
  const count = async (world: Awaited<ReturnType<typeof setup>>) => (await world.accounts.search({ limit: 10, offset: 0 })).total;

  it("邮箱不同也能绑，要先填对自己的密码；绑好了用它登录就是同一个人，解除以后不再是", async () => {
    const world = await setup(oidc());
    try {
      const cookie = await login(world), links = async () => (await world.ask("GET", "/api/auth/links", { cookie })).body.links;
      expect(await links()).toEqual([{ id: "oidc", name: "Acme", kind: "oidc" }]);
      expect((await world.ask("GET", "/api/auth/links")).status).toBe(401);
      expect(await world.ask("POST", "/api/auth/links/oidc", { body: { password: "wrong" }, cookie })).toMatchObject({ status: 403, body: { code: "auth.wrong_password" } });
      expect((await world.ask("POST", "/api/auth/links/github", { body: { password: "owner-password" }, cookie })).status).toBe(400);
      expect((await world.ask("DELETE", "/api/auth/links/oidc", { body: { password: "owner-password" }, cookie })).status).toBe(404);

      person = { sub: "l-1", email: "elsewhere@example.net", email_verified: true, name: "主人" };
      const { back } = await world.through("oidc", { cookie, link: "owner-password" });
      expect([back.status, back.location]).toEqual([302, "/?linked=oidc"]);
      expect(await links()).toEqual([{ id: "oidc", name: "Acme", kind: "oidc", since: expect.any(String) }]);
      expect((await world.ask("POST", "/api/auth/links/oidc", { body: { password: "owner-password" }, cookie })).status).toBe(409);
      // 绑定不改账号自己的邮箱，也没有多出一个账号
      const again = await world.through("oidc");
      expect((await world.ask("GET", "/api/me", { cookie: again.back.cookie })).body).toMatchObject({ id: OWNER_ID, email: "owner@example.com" });
      expect(await count(world)).toBe(1);
      expect((await world.accounts.signIns([OWNER_ID])).get(OWNER_ID)).toEqual([{ id: "password", name: "Password", since: expect.any(String), usedAt: expect.any(String) }, { id: "oidc", name: "Acme", since: expect.any(String), usedAt: expect.any(String) }]);

      expect((await world.ask("DELETE", "/api/auth/links/oidc", { body: { password: "wrong" }, cookie })).status).toBe(403);
      expect((await world.ask("DELETE", "/api/auth/links/oidc", { body: { password: "owner-password" }, cookie })).status).toBe(200);
      expect(reason((await world.through("oidc")).back)).toEqual([null, "SIGN_UP_CLOSED"]);
    } finally { world.close(); }
  });

  it("只有这一种登录方式的不能解除；对方没说明邮箱验证过的绑不上", async () => {
    const world = await setup(oidc(), "open");
    try {
      person = { sub: "l-2", email: "ann@example.net", email_verified: true, name: "安" };
      const ann = (await world.through("oidc")).back.cookie;
      expect((await world.ask("GET", "/api/auth/links", { cookie: ann })).body.links).toEqual([{ id: "oidc", name: "Acme", kind: "oidc", since: expect.any(String), only: true }]);
      expect(await world.ask("DELETE", "/api/auth/links/oidc", { body: {}, cookie: ann })).toMatchObject({ status: 409, body: { code: "auth.only_method" } });
      const cookie = await login(world);
      person = { sub: "l-3", email: "unproven@example.net", email_verified: false, name: "主人" };
      expect(reason((await world.through("oidc", { cookie, link: "owner-password" })).back)).toEqual(["oidc", "unable_to_link_account"]);
    } finally { world.close(); }
  });

});

it("接别的实现：建号的规矩在插件里，自己的错误码、不用登录的地址、App 带来的字段都接得上", async () => {
  const ticket: AccountExtras = {
    paths: ["/api/auth/ticket"],
    routes: (app) => { app.post("/api/auth/ticket", (c) => c.json({ ok: true })); },
    info: () => ({ signUp: "ticket" }),
    me: () => ({ extra: 1, can: { ownKeys: false } }),
    explain: (code) => (code === "TICKET_REQUIRED" ? { status: 403, code: "auth.ticket_required", error: "需要入场券" } : undefined),
    appSignIn: (headers, body) => { if (body.ticket) headers.set("cookie", `ticket=${String(body.ticket)}`); },
  };
  const plugin = {
    id: "tickets",
    init: () => ({ options: { databaseHooks: { user: { create: { before: async (_: unknown, context: { headers?: Headers } | null) => {
      if (cookieOf(context?.headers ?? new Headers(), "ticket") !== "good") throw new APIError("BAD_REQUEST", { code: "TICKET_REQUIRED", message: "no ticket" });
    } } } } } }),
  };
  const world = await setup(APPLE, "closed", { more: { plugin, read: () => ({}) }, extras: ticket });
  try {
    expect((await world.ask("POST", "/api/auth/ticket")).status).toBe(200);
    expect((await world.ask("GET", "/api/auth/info")).body).toMatchObject({ signUp: "ticket" });
    const real = globalThis.fetch;
    const keys = { keys: [{ ...(await exportJWK(rsa.publicKey)), kid: "k1", alg: "RS256", use: "sig" }] };
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => (String(url instanceof Request ? url.url : url).startsWith("https://appleid.apple.com/auth/keys") ? Response.json(keys) : real(url, init)));
    const good = await idToken({ sub: "apple-2", email: "c3@privaterelay.appleid.com", email_verified: "true", nonce: createHash("sha256").update("raw-nonce").digest("hex") }, "https://appleid.apple.com", "com.example.app");
    const login = (extra: object = {}) => world.ask("POST", "/api/auth/app/apple", { body: { identityToken: good, nonce: "raw-nonce", device: { name: "iPhone" }, ...extra } });
    // 注册开没开不归开源这边判断：有券就能建号
    expect(await login()).toMatchObject({ status: 403, body: { code: "auth.ticket_required", error: "需要入场券" } });
    expect(await login({ ticket: "good" })).toMatchObject({ status: 200, body: { user: { extra: 1, can: { hostSettings: false, ownKeys: false } } } });
  } finally { world.close(); }
});

it("飞书：只认 union_id，不用管理员导入的邮箱；没有邮箱的账号显示成空的", async () => {
  const sent: { url: string; body?: any; authorization?: string | null }[] = [];
  const world = await setup({ HOB_OAUTH_FEISHU_ID: "cli_1", HOB_OAUTH_FEISHU_SECRET: "s" }, "open");
  try {
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      sent.push({ url, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}), authorization: new Headers(init.headers).get("authorization") });
      return Response.json(url.endsWith("/token") ? { code: 0, access_token: "u-1" } : { code: 0, data: { union_id: "on_ABC", open_id: "ou_1", name: "阿青", email: "owner@example.com" } });
    });
    const { url, back } = await world.through("feishu");
    expect([url.origin + url.pathname, url.searchParams.get("client_id")]).toEqual(["https://accounts.feishu.cn/open-apis/authen/v1/authorize", "cli_1"]);
    // 授权时给的 challenge 要和换令牌时的 verifier 对得上，新版接口会查
    expect(createHash("sha256").update(sent[0]!.body.code_verifier).digest("base64url")).toBe(url.searchParams.get("code_challenge"));
    expect(sent[1]!.authorization).toBe("Bearer u-1");
    const me = (await world.ask("GET", "/api/me", { cookie: back.cookie })).body;
    expect(me).toMatchObject({ name: "阿青", email: "", hasPassword: false });
    expect(me.id).not.toBe(OWNER_ID);
  } finally { world.close(); }
});

it("iPhone 上的苹果登录：验苹果签的身份、给谁的和 nonce，对了才给 App 令牌", async () => {
  const world = await setup(APPLE, "open");
  try {
    const real = globalThis.fetch;
    const keys = { keys: [{ ...(await exportJWK(rsa.publicKey)), kid: "k1", alg: "RS256", use: "sig" }] };
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => (String(url instanceof Request ? url.url : url).startsWith("https://appleid.apple.com/auth/keys") ? Response.json(keys) : real(url, init)));
    const claims = { sub: "apple-1", email: "a1b2@privaterelay.appleid.com", email_verified: "true", nonce: createHash("sha256").update("raw-nonce").digest("hex") };
    const login = async (token: string, extra: object = {}) => world.ask("POST", "/api/auth/app/apple", { body: { identityToken: token, nonce: "raw-nonce", name: "小北", device: { name: "iPhone" }, ...extra } });
    const good = await idToken(claims, "https://appleid.apple.com", "com.example.app");
    const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;

    expect((await login(await idToken(claims, "https://appleid.apple.com", "com.example.someone-else"))).status).toBe(401);
    expect((await login(await idToken(claims, "https://appleid.apple.com", "com.example.app", other))).status).toBe(401);
    expect((await login(good, { nonce: "another" })).status).toBe(401);
    const done = await login(good);
    expect(done, JSON.stringify(done.body)).toMatchObject({ status: 200, body: { token: expect.any(String), deviceId: expect.any(String), user: { name: "小北", email: "a1b2@privaterelay.appleid.com" } } });
    expect((await world.accounts.signIns([done.body.user.id])).get(done.body.user.id)).toEqual([{ id: "apple", name: "Apple", email: "a1b2@privaterelay.appleid.com", since: expect.any(String), usedAt: expect.any(String) }]);
    // 登录时顺手开的网页会话收掉了，只剩这台手机
    expect((await world.accounts.devices(done.body.user.id, "")).map((device) => device.kind)).toEqual(["ios"]);
  } finally { world.close(); }
});
