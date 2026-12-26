// 登录和自己的账号的接口（只在打开多用户时有）；管理别人在 multi-user.ts。出错都带 code，程序看它；error 是给用户看的话。
import { Hono, type Context } from "hono";
import { t } from "../../../shared/i18n.ts";
import { staff } from "../../../shared/service.ts";
import type { AppSession, AuthInfo, Can, Device, Me, SignUp } from "../../../shared/accounts.ts";
import { smallBody } from "./attempt-limit.ts";
import { admin } from "../quota.ts";
import { CLIENT_IP_HEADER, cookieOf, OWNER_ID, type Account, type Accounts, type AppLogin, type Identity } from "./accounts.ts";

export interface AuthRoutesHost {
  accounts: Accounts;
  version: string;
  providers: () => AuthInfo["providers"];
  signUp: () => SignUp;
  mailReady: boolean;
  /** 填 false 就是关掉了密码登录 */
  password?: boolean;
  /** 有一份注册关着也能进的邮箱名单，而且用密码注册也算数 */
  listed?: boolean;
  /** 注销：停掉这个人的服务，账号和数据目录一起删 */
  remove: (userId: string) => Promise<void>;
  /** 设置里哪几页有东西可看 */
  can: (account: Account) => Omit<Can, "hostSettings">;
  extras?: AccountExtras;
}

/** 接别的实现时账号这里多出来的几处，见 gateway.ts 的 Hosted */
export interface AccountExtras {
  /** 多出来的地址。/api/auth/ 下面的不用登录，别的都要 */
  paths: string[];
  routes: (app: Hono<AuthEnv>, accounts: Accounts) => void;
  /** 登录前（/api/auth/info）、登录后（/api/me）回答里多出来的几项；同名的盖掉原来的，can 是合在一起 */
  info: () => object;
  me: (identity: Identity) => object;
  /** 自己的错误码怎么跟人说 */
  explain: (code: string) => { status: number; code: string; error: string } | undefined;
  /** App 从系统登录带来的请求体里自己认的几项，写进交给账号库的请求头，插件的钩子从那里读 */
  appSignIn?: (headers: Headers, body: Record<string, unknown>) => void;
}

const APP_LOGIN_COOKIE = "hob-app-login";
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
/** 同一个邮箱从很多地址一起试密码：按邮箱再限一道。 */
const EMAIL_LIMIT = { max: 20, seconds: 15 * 60 };
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type AuthEnv = { Variables: { me: Identity } };
export type AuthContext = Context<AuthEnv>;
type Ctx = AuthContext;

export const fail = (c: Ctx, status: number, code: string, error: string) => c.json({ error, code }, status as 400);
export const body = async <T extends object>(c: Ctx): Promise<Partial<T>> => {
  const value: unknown = await c.req.json().catch(() => undefined);
  return value && typeof value === "object" && !Array.isArray(value) ? value as Partial<T> : {};
};
export const limited = (c: Ctx, retryAfter: number) => c.json({ error: t("操作过于频繁，请在 {seconds} 秒后重试。", { seconds: retryAfter }), code: "auth.rate_limited", retryAfter }, 429);
export const text = (value: unknown, max = 200): string => (typeof value === "string" ? value.trim().slice(0, max) : "");

/** better-auth 的错误码换成我们的；没列出来的一律当成「没成功」，原因写进日志，不把英文原句给用户。 */
function explain(code: string | undefined, status: number): { status: number; code: string; error: string } {
  switch (code) {
    case "INVALID_EMAIL_OR_PASSWORD": return { status: 401, code: "auth.wrong_password", error: t("邮箱或密码不正确") };
    case "INVALID_EMAIL": return { status: 400, code: "auth.invalid_email", error: t("邮箱格式不正确") };
    case "PASSWORD_TOO_SHORT": return { status: 400, code: "auth.weak_password", error: t("密码至少 8 位") };
    case "PASSWORD_TOO_LONG": return { status: 400, code: "auth.weak_password", error: t("密码最多 128 位") };
    case "EMAIL_NOT_VERIFIED": return { status: 403, code: "auth.email_unverified", error: t("邮箱尚未验证。验证邮件已重新发送，请点击邮件中的链接完成验证。") };
    case "ACCOUNT_DISABLED": return { status: 403, code: "auth.disabled", error: t("账号已停用，请联系{admin}。", { admin: admin() }) };
    case "SIGN_UP_CLOSED": return { status: 403, code: "auth.sign_up_closed", error: t("未开放注册") };
    case "USER_ALREADY_EXISTS":
    case "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL": return { status: 409, code: "auth.email_taken", error: t("该邮箱已注册，请直接登录") };
    case "INVALID_TOKEN":
    case "TOKEN_EXPIRED": return { status: 400, code: "auth.link_expired", error: t("链接已失效，请重新申请") };
    case "CREDENTIAL_ACCOUNT_NOT_FOUND": return { status: 400, code: "auth.no_password", error: t("此账号尚未设置密码，请通过「忘记密码」设置") };
    default: return { status: status >= 400 && status < 600 ? status : 500, code: "auth.failed", error: t("操作未完成，请重试") };
  }
}

export function authRoutes(host: AuthRoutesHost): Hono<AuthEnv> {
  const { accounts, extras } = host;
  const app = new Hono<AuthEnv>();
  // 出错了怎么答，由网关统一管
  app.onError((error) => { throw error; });
  const missKey = (who: string) => `login-miss:${who.toLowerCase()}`;
  const byEmail = {
    /** 要等几秒：不知道窗口还剩多少，往多了说 */
    wait: async (who: string) => (Number(await accounts.kv.get(missKey(who))) >= EMAIL_LIMIT.max ? EMAIL_LIMIT.seconds : 0),
    miss: (who: string) => accounts.kv.increment(missKey(who), EMAIL_LIMIT.seconds),
    clear: (who: string) => accounts.kv.delete(missKey(who)),
  };
  const explained = (code: string | undefined, status: number) => (code ? extras?.explain(code) : undefined) ?? explain(code, status);
  const refuse = (c: Ctx, problem: ReturnType<typeof explain>) => fail(c, problem.status, problem.code, problem.error);

  /** 转给 better-auth，把 Cookie 带回来；成功时回 ok，失败时换成我们的错误。 */
  const forward = async (c: Ctx, path: string, payload: object, headers = c.req.raw.headers): Promise<{ ok: boolean; response: Response; result: Response }> => {
    const result = await accounts.handle(path, headers, payload);
    for (const cookie of result.headers.getSetCookie()) c.header("set-cookie", cookie, { append: true });
    if (result.ok) return { ok: true, response: c.json({ ok: true }), result };
    const detail = await result.clone().json().catch(() => ({})) as { code?: string };
    if (result.status === 429) return { ok: false, response: limited(c, Number(result.headers.get("x-retry-after") ?? 60)), result };
    const problem = explained(detail.code, result.status);
    if (problem.code === "auth.failed") console.error(`账号接口 ${path} 失败：${result.status} ${detail.code ?? ""}`);
    return { ok: false, response: refuse(c, problem), result };
  };

  const signIn = async (c: Ctx, email: string, password: string) => {
    const wait = await byEmail.wait(email);
    if (wait) return { ok: false as const, response: limited(c, wait) };
    const sent = await forward(c, "/sign-in/email", { email, password });
    if (sent.result.status === 401) await byEmail.miss(email);
    else if (sent.ok) await byEmail.clear(email);
    return sent;
  };

  const me = async (identity: Identity): Promise<Me & { ok: true }> => {
    const { account } = identity, more = extras?.me(identity) as { can?: Partial<Can> } | undefined;
    return { ok: true, id: account.id, name: account.name, email: account.email, hasPassword: await accounts.hasPassword(account.id), role: account.role, ...more, can: { hostSettings: account.id === OWNER_ID, ...host.can(account), ...more?.can } };
  };

  // ---------- 不用登录 ----------

  app.use(smallBody);

  app.get("/api/auth/info", (c) => c.json({
    mode: "multi", serverVersion: host.version, password: host.password !== false, signUp: host.signUp(), canResetPassword: host.mailReady && host.password !== false, providers: host.providers(),
    ...(host.listed ? { listed: true } : {}), ...extras?.info(),
  } satisfies AuthInfo));

  if (host.password === false) {
    for (const path of ["sign-in", "sign-up", "forgot", "reset", "app/password"]) app.post(`/api/auth/${path}`, (c) => fail(c, 403, "auth.password_off", t("此服务器未启用密码登录，请选择其他登录方式。")));
  }

  app.post("/api/auth/sign-in", async (c) => {
    const input = await body<{ email: string; password: string }>(c);
    return (await signIn(c, text(input.email), typeof input.password === "string" ? input.password : "")).response;
  });

  app.post("/api/auth/sign-up", async (c) => {
    const input = await body<{ email: string; password: string; name: string }>(c);
    const email = text(input.email);
    if (!EMAIL.test(email)) return fail(c, 400, "auth.invalid_email", t("邮箱格式不正确"));
    const refused = accounts.signUpRefusal(email);
    if (refused) return refuse(c, explained(refused, 403));
    const sent = await forward(c, "/sign-up/email", { email, password: typeof input.password === "string" ? input.password : "", name: text(input.name, 60) || email.split("@")[0], callbackURL: "/" });
    // 要验证邮箱时注册完还没登录：告诉页面去提示查收邮件
    return sent.ok ? c.json({ ok: true, verify: host.mailReady }) : sent.response;
  });

  app.post("/api/auth/forgot", async (c) => {
    if (!host.mailReady) return fail(c, 400, "auth.no_mail", t("此服务器未配置邮件发送，请联系{admin}获取重设链接。", { admin: staff() }));
    // 有没有这个邮箱都回一样的话
    return (await forward(c, "/request-password-reset", { email: text((await body<{ email: string }>(c)).email) })).response;
  });

  app.post("/api/auth/reset", async (c) => {
    const input = await body<{ token: string; password: string }>(c);
    return (await forward(c, "/reset-password", { token: text(input.token), newPassword: typeof input.password === "string" ? input.password : "" })).response;
  });

  app.post("/api/auth/social", async (c) => {
    const input = await body<{ provider: string; app: boolean; next: string }>(c);
    const provider = text(input.provider, 60);
    // 跳回来以后接着原来要做的：把登录交给 App，或回到要登录才能开的应用
    const back = new URLSearchParams({ ...(input.app === true ? { "app-login": "1" } : {}), ...(input.next ? { next: text(input.next, 2000) } : {}) }).toString();
    if (!host.providers().some((item) => item.id === provider)) return fail(c, 400, "auth.unknown_provider", t("未启用此登录方式"));
    const sent = await forward(c, "/sign-in/social", { provider, callbackURL: back ? `/?${back}` : "/", errorCallbackURL: `/?auth-error=1${back ? `&${back}` : ""}`, disableRedirect: true });
    return sent.ok ? c.json({ url: (await sent.result.json() as { url: string }).url }) : sent.response;
  });

  // 第三方登录跳回来、点邮件里的验证链接：浏览器直接打开，原样交给 better-auth
  const passThrough = async (c: Ctx, path: string) => {
    const query = new URL(c.req.url).search;
    const form = c.req.method === "POST" ? Object.fromEntries(new URLSearchParams(await c.req.text())) : undefined;
    return accounts.handle(`${path}${query}`, c.req.raw.headers, form);
  };
  app.on(["GET", "POST"], "/api/auth/callback/:provider", async (c) => {
    const provider = c.req.param("provider"), response = await passThrough(c, `/callback/${encodeURIComponent(provider)}`);
    // 登录的人看不出为什么，部署的人要看得到怎么改
    if (response.headers.get("location")?.includes("error=account_not_linked")) console.error(`从 ${provider} 登录没成：这个邮箱已经有账号，但 ${provider} 没说明邮箱验证过，或者那个账号绑的是 ${provider} 里的另一个人。${provider === "oidc" ? "单点登录是你自己管的、邮箱都可信，就填 HOB_OAUTH_OIDC_TRUST_EMAIL=1。" : ""}`);
    return response;
  });
  app.get("/api/auth/verify-email", (c) => passThrough(c, "/verify-email"));

  // ---------- App 登录 ----------

  const appLoginView = async (login: AppLogin): Promise<AppSession> => ({
    token: login.token, expiresAt: login.expiresAt.toISOString(), deviceId: login.sessionId,
    user: await me({ account: login.account, sessionId: login.sessionId, setCookies: [], fromApp: false }),
  });

  /** 上一步登录开的是网页会话：换成 App 自己的，网页那个马上收掉。 */
  const appSignIn = async (c: Ctx, sent: { ok: false; response: Response } | { ok: boolean; response: Response; result: Response }, device: Device | undefined): Promise<Response> => {
    if (!sent.ok || !("result" in sent)) return sent.response;
    const signed = await accounts.identify(new Headers({ authorization: `Bearer ${sent.result.headers.get("set-auth-token") ?? ""}` }));
    const login = signed && await accounts.appLogin(signed.account.id, device ?? {});
    if (signed) await accounts.endSessions(signed.account.id, signed.sessionId);
    if (!login) return fail(c, 401, "auth.failed", t("操作未完成，请重试"));
    return new Response(JSON.stringify(await appLoginView(login)), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
  };

  app.post("/api/auth/app/password", async (c) => {
    const input = await body<{ email: string; password: string; device: Device }>(c);
    const email = text(input.email);
    return appSignIn(c, await signIn(c, email, typeof input.password === "string" ? input.password : ""), input.device);
  });

  // iPhone 上的「通过 Apple 登录」：App 直接拿到苹果签的身份，不用打开网页
  app.post("/api/auth/app/apple", async (c) => {
    const input = await body<{ identityToken: string; nonce: string; name: string; device: Device }>(c);
    if (!host.providers().some((item) => item.id === "apple")) return fail(c, 400, "auth.unknown_provider", t("未启用此登录方式"));
    const headers = new Headers(c.req.raw.headers);
    extras?.appSignIn?.(headers, input);
    const name = text(input.name, 60);
    const sent = await forward(c, "/sign-in/social", { provider: "apple", idToken: { token: text(input.identityToken, 8000), nonce: text(input.nonce), ...(name ? { user: { name: { firstName: name } } } : {}) } }, headers);
    // 这里的令牌是苹果给的，不是「链接失效」
    if (sent.result.status === 401) return fail(c, 401, "auth.failed", t("操作未完成，请重试"));
    return appSignIn(c, sent, input.device);
  });

  // App 打开系统的登录窗口：记下它的 challenge，去网页登录；登录好以后网页调 approve，跳回 App
  app.get("/api/auth/app/start", (c) => {
    const challenge = c.req.query("challenge") ?? "";
    const state = c.req.query("state") ?? "";
    if (!CHALLENGE.test(challenge) || !/^[\w.~-]{1,200}$/.test(state)) return fail(c, 400, "auth.bad_request", t("登录请求不完整，请从 App 重新登录"));
    const value = Buffer.from(JSON.stringify({ challenge, state, at: Date.now() })).toString("base64url");
    c.header("set-cookie", `${APP_LOGIN_COOKIE}=${value}; Path=/api/auth; HttpOnly; SameSite=Lax; Max-Age=900${accounts.secure ? "; Secure" : ""}`);
    const provider = c.req.query("provider");
    return c.redirect(`/?app-login=1${provider ? `&provider=${encodeURIComponent(provider)}` : ""}`);
  });

  app.post("/api/auth/app/token", async (c) => {
    const input = await body<{ code: string; verifier: string; device: Device }>(c);
    const login = await accounts.exchangeAppCode(text(input.code), text(input.verifier), input.device ?? {});
    return login ? c.json(await appLoginView(login), 200, { "cache-control": "no-store" }) : fail(c, 400, "auth.link_expired", t("登录已过期，请重新登录"));
  });

  // ---------- 要登录 ----------

  app.use("*", async (c, next) => {
    if (c.req.path.startsWith("/api/auth/") && extras?.paths.includes(c.req.path)) return next();
    const identity = await accounts.identify(c.req.raw.headers);
    if (!identity) return fail(c, 401, "auth.required", t("未登录"));
    for (const cookie of identity.setCookies) c.header("set-cookie", cookie, { append: true });
    c.set("me", identity);
    return next();
  });

  /** 已经登录的人再输一次自己的密码：错多了也要等，免得借一台没锁的设备慢慢试。 */
  const checkOwnPassword = async (c: Ctx, password: unknown, wrong: string): Promise<Response | undefined> => {
    const { id } = c.get("me").account;
    const wait = await byEmail.wait(id);
    if (wait) return limited(c, wait);
    if (typeof password === "string" && await accounts.checkPassword(id, password)) { await byEmail.clear(id); return undefined; }
    await byEmail.miss(id);
    return fail(c, 403, "auth.wrong_password", wrong);
  };

  app.get("/api/me", async (c) => c.json(await me(c.get("me"))));

  app.post("/api/logout", async (c) => {
    const { account, sessionId } = c.get("me");
    await accounts.endSessions(account.id, sessionId);
    c.header("set-cookie", `${accounts.sessionCookie}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${accounts.secure ? "; Secure" : ""}`, { append: true });
    return c.json({ ok: true });
  });

  app.post("/api/password", async (c) => {
    const { account, sessionId } = c.get("me");
    const input = await body<{ old: string; new: string }>(c);
    if (!(await accounts.hasPassword(account.id))) return refuse(c, explain("CREDENTIAL_ACCOUNT_NOT_FOUND", 400));
    const refused = await checkOwnPassword(c, input.old, t("旧密码不正确"));
    if (refused) return refused;
    const next = typeof input.new === "string" ? input.new : "";
    if (next.length < 8 || next.length > 128) return refuse(c, explain(next.length < 8 ? "PASSWORD_TOO_SHORT" : "PASSWORD_TOO_LONG", 400));
    await accounts.changePassword(account.id, next, sessionId);
    return c.json({ ok: true });
  });

  // ---------- 第三方登录的绑定 ----------

  /** 多一种或少一种登录方式，和改密码一样要本人确认；没有密码的人不问 */
  const confirmed = async (c: Ctx, password: unknown): Promise<Response | undefined> =>
    (await accounts.hasPassword(c.get("me").account.id) ? checkOwnPassword(c, password, t("密码不正确")) : undefined);

  app.get("/api/auth/links", async (c) => c.json({ links: await accounts.links(c.get("me").account.id) }));

  app.post("/api/auth/links/:provider", async (c) => {
    const provider = c.req.param("provider"), link = (await accounts.links(c.get("me").account.id)).find(({ id }) => id === provider);
    if (!link || link.since) return link ? fail(c, 409, "auth.already_linked", t("已绑定，请刷新页面")) : fail(c, 400, "auth.unknown_provider", t("未启用此登录方式"));
    const refused = await confirmed(c, (await body<{ password: string }>(c)).password);
    if (refused) return refused;
    const back = `/?linked=${encodeURIComponent(provider)}`;
    const sent = await forward(c, "/link-social", { provider, callbackURL: back, errorCallbackURL: `${back}&auth-error=1`, disableRedirect: true });
    return sent.ok ? c.json({ url: (await sent.result.json() as { url: string }).url }) : sent.response;
  });

  // ponytail: 同时解除两家会一家都不剩；只会发生在自己手里，用「忘记密码」能进来
  app.delete("/api/auth/links/:provider", async (c) => {
    const { id } = c.get("me").account, provider = c.req.param("provider"), link = (await accounts.links(id)).find((item) => item.id === provider);
    if (!link?.since) return fail(c, 404, "auth.not_linked", t("未绑定，请刷新页面"));
    if (link.only) return fail(c, 409, "auth.only_method", t("这是唯一的登录方式，无法解除绑定"));
    const refused = await confirmed(c, (await body<{ password: string }>(c)).password);
    if (refused) return refused;
    await accounts.unlink(id, provider);
    return c.json({ ok: true });
  });

  extras?.routes(app, accounts);

  app.patch("/api/account", async (c) => {
    const name = text((await body<{ name: string }>(c)).name, 60);
    if (!name) return fail(c, 400, "auth.bad_request", t("名字不能为空"));
    await accounts.update(c.get("me").account.id, { name });
    return c.json({ ok: true });
  });

  app.delete("/api/account", async (c) => {
    const { account } = c.get("me");
    if (account.id === OWNER_ID) return fail(c, 400, "auth.owner", t("服务所有者不能注销账号"));
    const password = (await body<{ password: string }>(c)).password;
    const refused = await confirmed(c, password);
    if (refused) return refused;
    await host.remove(account.id);
    return c.json({ ok: true });
  });

  app.get("/api/auth/devices", async (c) => c.json({ devices: await accounts.devices(c.get("me").account.id, c.get("me").sessionId) }));
  app.delete("/api/auth/devices/:id", async (c) => (await accounts.endSessions(c.get("me").account.id, c.req.param("id"))
    ? c.json({ ok: true })
    : fail(c, 404, "auth.no_device", t("此设备已退出登录"))));

  app.post("/api/auth/web-session", async (c) => c.json(await accounts.webSession(c.get("me").account.id, c.get("me").sessionId), 200, { "cache-control": "no-store" }));

  app.post("/api/auth/app/approve", async (c) => {
    const { account, sessionId } = c.get("me");
    const raw = cookieOf(c.req.raw.headers, APP_LOGIN_COOKIE);
    let pending: { challenge: string; state: string; at: number } | undefined;
    try { pending = raw ? JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) : undefined; } catch { /* 坏了当没有 */ }
    if (!pending || !CHALLENGE.test(pending.challenge) || Date.now() - pending.at > 15 * 60_000) return fail(c, 400, "auth.link_expired", t("登录已过期，请从 App 重新登录"));
    const code = await accounts.createAppCode(account.id, pending.challenge);
    c.header("set-cookie", `${APP_LOGIN_COOKIE}=; Path=/api/auth; Max-Age=0`, { append: true });
    // 为了这次登录 App 才开的网页会话，用完就收；原来就登录着的不动
    const current = (await accounts.devices(account.id, sessionId)).find((device) => device.current);
    if (current && Date.parse(current.createdAt) > pending.at) await accounts.endSessions(account.id, sessionId);
    return c.json({ redirect: `hob://auth?code=${code}&state=${encodeURIComponent(pending.state)}` });
  });

  app.all("*", (c) => fail(c, 404, "not_found", t("接口不存在")));
  return app;
}

/** 这些地址归账号管，不进任何一个用户自己的服务。 */
export function isAuthPath(pathname: string): boolean {
  return /^\/api\/auth\//.test(pathname) || ["/api/me", "/api/login", "/api/logout", "/api/password", "/api/account"].includes(pathname);
}

export { CLIENT_IP_HEADER };
