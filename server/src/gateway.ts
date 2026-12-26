// 多用户的入口（见 docs/architecture.md「多用户」）：认出请求是谁的，交给那个人自己的服务。
//
// 每个人的服务和单机的一模一样，只认自己签的 Cookie。所以这里认出人以后，把请求带来的凭证整个换成他那份服务的 Cookie；
// 没认出来的请求身上不会有任何一份服务的 Cookie，漏判了也是「未登录」，不会进到别人那里。
import type { IncomingMessage } from "node:http";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { Hono } from "hono";
import { localeFromBrowser, t, type Locale } from "../../shared/i18n.ts";
import type { HobEvent } from "../../shared/types.ts";
import { UserState } from "../../shared/user-state.ts";
import type { SharedWay } from "../../shared/accounts.ts";
import { AccountsUnavailable, Accounts, CLIENT_IP_HEADER, OWNER_ID, type Account, type AccountsMore, type Identity } from "./auth/accounts.ts";
import { clientAddress } from "./auth/attempt-limit.ts";
import { smtpMailer } from "./auth/mail.ts";
import { openKv } from "./shared-kv.ts";
import { loginProviders } from "./auth/providers.ts";
import { authRoutes, isAuthPath, type AccountExtras } from "./auth/routes.ts";
import { MultiUser } from "./auth/multi-user.ts";
import type { ManageHost } from "./auth/manage.ts";
import { SharedModels } from "./auth/shared-models.ts";
import { SharedSearch } from "./auth/shared-search.ts";
import { SharedServices } from "./auth/shared-services.ts";
import { ownerSharing, WAYS, type Sharing } from "./auth/sharing.ts";
import { signUpRules } from "./auth/sign-up.ts";
import { appOfDomain, appsResponse } from "./apps-serve.ts";
import { holding, metered } from "./bounds.ts";
import { systemDir, writeConfig, type HobConfig, type MultiUserConfig } from "./config.ts";
import { forgetRemote, remotePool } from "./db-remote.ts";
import { serveWeb } from "./http.ts";
import { guardGuestRequests } from "./network-proxy.ts";
import { handBackPluginOAuth } from "./plugin-oauth.ts";
import { embeddingModel, shareEmbedding } from "./embedding.ts";
import { shareImage } from "./image.ts";
import { shareSearch } from "./search.ts";
import type { HobRuntime } from "./runtime.ts";
import { endUserDesktop, openDesktops } from "./sandbox/index.ts";
import { readCurrentVersion } from "./update-check.ts";
import { runInUserContext, type UserContext } from "./user-context.ts";
import { UserPool, type LoadedUser, type UserPoolOptions } from "./user-pool.ts";

export interface GatewayOptions extends Pick<UserPoolOptions, "home" | "config" | "webDir" | "port" | "shutdownSignal" | "createPi" | "runtimeOptions" | "legacyModels" | "now"> {
  /** 用户的命令和应用有没有地方隔开跑；返回原因就是没有。没有时不许打开多用户：一个人的命令能读到所有人的数据 */
  sandboxProblem: () => Promise<string | undefined>;
  /** 接别的实现，见 hosted.ts */
  hosted?: Hosted;
}

/** 这里可以接另一套做法；不接就是主人在「设置 → 多用户」里管，他配了什么就给大家用什么。 */
export interface Hosted {
  accounts: AccountsMore;
  sharing: Sharing;
  extras: AccountExtras;
  /** 主人的服务加载好了、还没放人进来时给一次；回 Promise 就等它做完 */
  attach: (inside: GatewayInside) => void | Promise<void>;
  /** 要另外开的端口 */
  listen?: { hostname: string; port: number; fetch: (request: Request) => Response | Promise<Response> };
}

/** 入口里能用的东西。管账号要的那几项和 ManageHost 一样，可以直接 new Manage(inside) */
export interface GatewayInside extends ManageHost {
  home: string;
  version: string;
  /** 浏览器打开 Hob 用的地址，只有协议和主机 */
  publicUrl: string;
  pool: UserPool;
  owner: () => HobRuntime;
  config: () => MultiUserConfig;
  save: (patch: Partial<MultiUserConfig>) => void;
  /** 改了以后让正开着的人跟着换；不写是谁就是所有人。models 是给他用的模型，services 是搜索、图像生成、语义检索 */
  refresh: (what: "models" | "services", ids?: string[]) => Promise<void>;
  sharedModels: SharedModels;
  sharedSearch: SharedSearch;
  services: SharedServices;
  setWay: (what: SharedWay, on: boolean) => Promise<void>;
  /** 以主人的身份向他自己的服务发一条请求 */
  asOwner: (request: Request) => Promise<Response>;
}

export interface Gateway {
  owner: HobRuntime;
  accounts: Accounts;
  pool: UserPool;
  fetch: (request: Request, remote: string | undefined) => Promise<Response>;
  upgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
  broadcast: (event: HobEvent) => void;
  /** 断开所有实时连接（关端口之前） */
  disconnect: () => void;
  close: () => Promise<void>;
}

/** 还没认出是谁时，出错的话按浏览器的语言说。 */
const strangers: Record<Locale, UserContext> = { "zh-CN": { state: new UserState() }, en: { state: new UserState() } };
strangers.en.state.locale = "en";
const strangerOf = (acceptLanguage: string | null | undefined): UserContext => strangers[localeFromBrowser([acceptLanguage ?? "zh"])];

const json = (status: number, code: string, error: string): Response =>
  new Response(JSON.stringify({ error, code }), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const text = (status: number, message: string): Response => new Response(message, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

/** 从应用的主机名里取出是谁的；模板形如 https://{app}--{user}.apps.example.net。 */
export function appHostUser(template: string | undefined, host: string): string | undefined {
  if (!template) return undefined;
  const pattern = template.replace(/^https?:\/\//, "").split("/")[0]!.replace(/:\d+$/, "").toLowerCase()
    .replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace("{app}", "[a-z0-9-]+").replace("{user}", "([a-z0-9]+)");
  return new RegExp(`^${pattern}$`).exec(host.toLowerCase().replace(/:\d+$/, ""))?.[1];
}

/** 不看登录、靠地址认人的路，验票和验签由收的那边自己做：Webhook、聊天软件里打开的单张卡、聊天平台推来的消息。 */
const PUBLIC_ROUTES: { path: RegExp; methods?: string[] }[] = [
  { path: /^\/api\/webhooks\/in\/[^/]+$/, methods: ["POST"] },
  { path: /^\/api\/card-view\/[^/]+$/, methods: ["GET", "POST", "PATCH"] },
  { path: /^\/api\/channels\/hook\/[^/]+(\/.*)?$/ },
  { path: /^\/api\/computers\/pair$/, methods: ["POST"] },
  { path: /^\/api\/computers\/link$/, methods: ["UPGRADE"] },
];

/** `/u/<用户 id>/api/…` 里放行的那几条：是谁的，和交给他的服务的路径。 */
export function publicRoute(method: string, pathname: string): { userId: string; path: string } | undefined {
  const [, userId, path] = /^\/u\/([a-z0-9]+)(\/api\/.+)$/.exec(pathname) ?? [];
  if (!userId || !path) return undefined;
  return PUBLIC_ROUTES.some((route) => route.path.test(path) && (!route.methods || route.methods.includes(method))) ? { userId, path } : undefined;
}

/** 一条普通请求最多带多少；要整个读进内存再解开，比它自己占的还多。 */
const MAX_BODY = 16 * 1024 * 1024;
/** 传文件的几条不按上面那个来，加起来不超过 holding.max。 */
const UPLOAD = /^\/api\/(uploads|knowledge\/upload|plugins\/upload|desktop\/.+)$/;
/** 一个人同时在等的请求和开着的实时连接，最多这么多。 */
export const MAX_OPEN = 300;

export async function openGateway(options: GatewayOptions): Promise<Gateway> {
  const { home, webDir } = options;
  let config: HobConfig = options.config;
  const publicUrl = new URL(config.multiUser!.url);
  const problem = await options.sandboxProblem();
  if (problem) throw new Error(`无法启用多用户：${problem}`);

  guardGuestRequests();
  const providers = loginProviders();
  const { hosted } = options;
  // 接了别的实现时注册方式归它管，HOB_SIGN_UP 由它自己读
  const { mode: fixedSignUp, listed, allowed, password } = signUpRules(providers.views, hosted ? { ...process.env, HOB_SIGN_UP: undefined } : process.env);
  const signUp = () => fixedSignUp ?? (config.multiUser!.signUp === "open" ? "open" : "closed");
  const kv = await openKv();
  const smtpUrl = process.env.HOB_SMTP_URL?.trim();
  const accounts = await Accounts.open({
    file: join(systemDir(home), "accounts.db"),
    pool: await remotePool(),
    kv,
    publicUrl: publicUrl.origin,
    secret: process.env.HOB_AUTH_SECRET?.trim() || config.cookieSecret,
    signUp,
    password,
    ...(listed ? { listed } : {}),
    providers,
    ...(hosted ? { more: hosted.accounts } : {}),
    ...(smtpUrl ? { mail: smtpMailer(smtpUrl, process.env.HOB_MAIL_FROM?.trim() || `Hob <no-reply@${publicUrl.hostname}>`) } : {}),
  });

  if (listed && password && !smtpUrl) console.warn("HOB_ALLOWED_EMAILS 现在只对第三方登录起作用：没配发信（HOB_SMTP_URL），没法确认用密码注册的人真有那个邮箱，他们照旧按注册方式来。");

  /** 登录了但现在还不能用的原因；接了别的实现才会有 */
  const held = (account: Account) => hosted?.accounts.refuse(account);
  /** 不登录就能进来的（Webhook、应用）先看它：这个人在不在、有没有停用、能不能用。 */
  const known = async (id: string): Promise<boolean> => {
    const account = await accounts.get(id);
    return Boolean(account && !account.disabled && !held(account));
  };
  const save = (patch: Partial<MultiUserConfig>) => { config = { ...config, multiUser: { ...config.multiUser!, ...patch } }; writeConfig(home, config); };
  let owner: HobRuntime;
  const sharedModels: SharedModels = new SharedModels({ owner: () => owner, get sharing() { return sharing; } });
  /** 没接别的实现时，跟着主人的设置走 */
  const own = hosted ? undefined : ownerSharing({ owner: () => owner, config: () => config.multiUser!, save, shareable: () => sharedModels.shareable(), changed: () => refresh("models") });
  const sharing: Sharing = hosted?.sharing ?? own!;
  const sharedSearch = new SharedSearch({ owner: () => owner, sharing });
  const services = new SharedServices({ owner: () => owner, sharing });
  /** 换过没有：主人那边改了、开关动了都算 */
  const provided = () => JSON.stringify([sharedSearch.open(), services.open("image"), services.config("embedding"), services.open("embedding")]);
  const pool = new UserPool({
    ...options,
    active: async (id) => {
      const account = await accounts.get(id);
      if (!account || account.disabled || held(account)) return false;
      // 服务建起来时就要知道他有哪些上限、用谁的语义检索：晚一步，知识库会当成没有，把索引重建一遍
      if (id !== OWNER_ID) { const at = pool.homeOf(id); hosted?.accounts.starting(account, at); sharedSearch.attach(id, at); services.attach(id, at); }
      return true;
    },
    prepare: async (id, runtime) => {
      if (id === OWNER_ID) {
        owner = runtime;
        if (own) runtime.multiUser = new MultiUser({
          ...manage, allowed, sharing: own, shareable: () => sharedModels.shareable(), setWay, desktops: openDesktops,
          way: (what) => ({ on: own.on(what), ready: what === "search" ? sharedSearch.providers().length > 0 : Boolean(services.config(what)) }),
        }, runtime);
        // 主人自己在设置里启用第一家搜索、换了向量模型时，别人开着的会话也要跟上
        let before = provided();
        runtime.bus.subscribe((event) => {
          if (event.type !== "settings") return;
          void own?.relist();
          if (before !== provided()) { before = provided(); void refresh("services"); }
        });
        return;
      }
      indexed.set(runtime, embeddingNow(runtime));
      await sharedModels.attach(id, runtime);
    },
    setWake: (id, at) => accounts.setWake(id, at),
    dueWakes: (before) => accounts.dueWakes(before),
  });

  /** 他的知识库索引是按哪个向量模型建的 */
  const indexed = new WeakMap<HobRuntime, string>();
  const embeddingNow = (runtime: HobRuntime) => embeddingModel(runtime.settings.settings.knowledge?.embedding ?? { source: "off" });
  /** 给他用的模型或那几样服务改了：现在加载着的人马上照新的来，没加载的下次加载时自然是新的。 */
  const refresh = async (what: "models" | "services", ids = pool.loadedIds()): Promise<void> => {
    for (const id of ids) {
      const runtime = id === OWNER_ID ? undefined : await pool.peek(id);
      if (!runtime) continue;
      await runInUserContext(runtime.context, async () => {
        if (what === "models") await sharedModels.attach(id, runtime);
        else {
          if (indexed.get(runtime) !== embeddingNow(runtime)) { indexed.set(runtime, embeddingNow(runtime)); await runtime.knowledge.refreshIndexes(true); }
          // 能不能联网搜索、画图写在开着的会话里
          runtime.router.releaseSessions();
        }
        // 开着的页面重新取一遍：名单、用途说明、默认模型都可能变了
        runtime.bus.emit({ type: "settings", settings: runtime.settings.get() });
      });
    }
  };
  /** 记下谁什么时候来过，几分钟一次。 */
  const visited = new Map<string, number>();
  const visit = (id: string): void => {
    const now = Date.now();
    if (now - (visited.get(id) ?? 0) < 5 * 60_000) return;
    visited.set(id, now);
    void Promise.all([accounts.update(id, { seenAt: new Date(now) }), hosted?.accounts.visited(id)]).catch((error) => console.error("没能记下来过的人：", error));
  };

  /** 登录会话 → 它开着的连接；踢下线时断开。 */
  const connections = new Map<string, Set<() => void>>();
  const track = (sessionId: string, close: () => void): (() => void) => {
    const mine = connections.get(sessionId) ?? new Set();
    connections.set(sessionId, mine.add(close));
    return () => { if (mine.delete(close) && !mine.size && connections.get(sessionId) === mine) connections.delete(sessionId); };
  };
  accounts.onSessionsEnded = (ids) => { for (const id of ids) for (const close of [...(connections.get(id) ?? [])]) close(); };

  const unload = async (id: string, { remove = false } = {}): Promise<void> => {
    // 先停用再停服务：停的时候不会又被一个请求加载起来
    if (remove) await accounts.update(id, { disabled: true });
    await pool.unload(id);
    // 停用的也要停：他的桌面和里面登录着的网站不能接着开。停用已经算数了，桌面没停成只记下来；删号没停成要报错，不然会留下数据
    const ended = endUserDesktop(pool.homeOf(id), { remove });
    if (!remove) return ended.catch((error: unknown) => console.error(`停用了 ${id}，他的云桌面没有停下：`, error));
    await ended;
    // 刚停下时可能还有没写完的下载，删到一半目录又不空了，要多试几次
    await rm(pool.homeOf(id), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    for (const forget of [shareSearch, shareImage, shareEmbedding]) forget(pool.homeOf(id), undefined);
    await forgetRemote(id);
    await accounts.remove(id);
  };
  const version = readCurrentVersion();
  /** 设置里多出来的页 */
  const can = (account: Account) => (account.id === OWNER_ID && own ? { multiUser: true as const } : {});
  const auth = authRoutes({ accounts, version, signUp, password, mailReady: Boolean(smtpUrl), listed: Boolean(listed && password && smtpUrl), providers: () => providers.views, extras: hosted?.extras, remove: (id) => unload(id, { remove: true }), can });
  /** 管理别人要用到的 */
  const manage: ManageHost = { accounts, signUp, setSignUp: (signUp) => save({ signUp }), signUpFixed: Boolean(fixedSignUp), password, mailReady: Boolean(smtpUrl), unload };
  const setWay = async (what: SharedWay, on: boolean) => { save({ [WAYS[what]]: on }); await refresh("services"); };
  const site = new Hono();
  serveWeb(site, webDir);
  site.get("*", (c) => c.text("Hob 服务端正在运行。前端尚未构建：请执行 npm run build。"));

  /** 换成交给那个人自己的服务的请求：只带他那份 Cookie，地址按配置的公开地址算。 */
  const handOver = (request: Request, headers: Headers, user: LoadedUser, trusted: boolean, init: { url?: string; signal?: AbortSignal } = {}): Request => {
    const next = new Headers(headers);
    if (trusted) { next.set("cookie", `hob=${user.cookie}`); next.delete("authorization"); }
    else next.delete("cookie");
    next.set("x-forwarded-host", publicUrl.host);
    next.set("x-forwarded-proto", publicUrl.protocol.slice(0, -1));
    next.delete("x-forwarded-prefix");
    const url = init.url ?? request.url;
    const body = request.body && metered(trusted ? user.id : `open:${user.id}`, request.body, UPLOAD.test(new URL(url).pathname) ? Infinity : MAX_BODY);
    return new Request(url, { method: request.method, headers: next, signal: init.signal ?? request.signal, ...(body ? { body, duplex: "half" } : {}) } as RequestInit);
  };

  const open = new Map<string, number>();
  /** 占住这个人的服务，用完叫返回的 release；who 是算在谁头上，满了就没有。 */
  const enter = async (id: string, who = id): Promise<{ user: LoadedUser; release: () => void } | undefined> => {
    if ((open.get(who) ?? 0) >= MAX_OPEN) return undefined;
    open.set(who, (open.get(who) ?? 0) + 1);
    const leave = () => { const left = open.get(who)! - 1; if (left) open.set(who, left); else open.delete(who); };
    try {
      const { user, release } = await pool.acquire(id);
      return { user, release: () => { leave(); release(); } };
    } catch (error) { leave(); throw error; }
  };
  const tooMany = () => json(429, "too_many", t("并发请求过多，请稍后再试。"));

  /** 外面的人打开他的应用、推给他的消息另算在 who 头上，不占他自己的。 */
  const serveUser = async (id: string, run: (user: LoadedUser) => Promise<Response>, who = id): Promise<Response> => {
    const entered = await enter(id, who);
    if (!entered) return tooMany();
    try { return await runInUserContext(entered.user.runtime.context, () => run(entered.user)); }
    finally { entered.release(); }
  };

  /** 事件流一直开着：占住这个人的服务，被踢时断开。 */
  const serveEvents = async (request: Request, headers: Headers, identity: Identity): Promise<Response> => {
    const entered = await enter(identity.account.id);
    if (!entered) return tooMany();
    const { user, release } = entered;
    const kick = new AbortController();
    const untrack = track(identity.sessionId, () => kick.abort());
    const done = () => { untrack(); release(); };
    try {
      const response = await user.app.fetch(handOver(request, headers, user, true, { signal: AbortSignal.any([request.signal, kick.signal]) }));
      if (!response.body) { done(); return response; }
      return new Response(response.body.pipeThrough(new TransformStream({ flush: done, cancel: done } as Transformer)), response);
    } catch (error) { done(); throw error; }
  };

  /** 反向代理第一次见到一个主机名，签证书之前来问（deploy/server/compose.yaml）：只给 Hob 自己和确实有的应用签，不然谁都能把签发额度用光。 */
  const servesDomain = async (domain: string): Promise<boolean> => {
    if (domain === publicUrl.hostname) return true;
    const userId = appHostUser(config.apps.url, domain);
    if (!userId || !(await known(userId))) return false;
    const { user, release } = await pool.acquire(userId);
    try { return Boolean(appOfDomain(user.runtime, domain)); }
    finally { release(); }
  };
  /** 问过的记一分钟，没有的也记：它不用登录，又要把这个人的服务加载起来才知道。不记更久，刚做好的应用要马上打得开 */
  const answered = new Map<string, { until: number; answer: Promise<boolean> }>();
  const mayIssue = (domain: string): Promise<boolean> => {
    const old = answered.get(domain);
    if (old && old.until > Date.now()) return old.answer;
    if (answered.size >= 1000) answered.clear();
    const answer = servesDomain(domain);
    answered.set(domain, { until: Date.now() + 60_000, answer });
    answer.catch(() => answered.delete(domain));
    return answer;
  };

  const route = async (request: Request, remote: string | undefined): Promise<Response> => {
    const url = new URL(request.url);
    const headers = new Headers(request.headers);
    const address = clientAddress(request.headers, remote);
    headers.set(CLIENT_IP_HEADER, address);

    const appUser = appHostUser(config.apps.url, request.headers.get("host") ?? url.host);
    if (appUser) {
      if (!(await known(appUser))) return text(404, t("没有这个应用。"));
      return serveUser(appUser, async (user) => (await appsResponse(user.runtime, request, "apps", address)) ?? text(404, t("没有这个应用。")), `app:${appUser}`);
    }
    if (Number(request.headers.get("content-length")) > (UPLOAD.test(url.pathname) ? holding.max : MAX_BODY)) return json(413, "too_large", t("内容过大，未接收。"));

    if (url.pathname === "/api/tls-check") return new Response(null, { status: (await mayIssue(url.searchParams.get("domain") ?? "")) ? 200 : 404 });

    const direct = publicRoute(request.method, url.pathname);
    if (direct) {
      if (!(await known(direct.userId))) return json(404, "not_found", t("接口不存在"));
      return serveUser(direct.userId, async (user) => user.app.fetch(handOver(request, headers, user, false, { url: `${url.origin}${direct.path}${url.search}` })), `open:${direct.userId}`);
    }

    // 别的网站和用户的应用发来的改动一律不收；苹果登录是苹果的页面把结果 POST 回来的
    const origin = request.headers.get("origin");
    if (url.pathname.startsWith("/api/") && !["GET", "HEAD", "OPTIONS"].includes(request.method) && origin && origin !== publicUrl.origin && !url.pathname.startsWith("/api/auth/callback/")) {
      return json(403, "auth.wrong_origin", t("请通过 {url} 访问 Hob，当前地址不支持登录和修改。", { url: publicUrl.origin }));
    }
    if (isAuthPath(url.pathname) || hosted?.extras.paths.includes(url.pathname)) return auth.fetch(new Request(request, { headers }));
    const forApps = url.pathname === "/apps-auth";
    if (!forApps && !url.pathname.startsWith("/api/")) return site.fetch(request);

    const identity = await accounts.identify(headers);
    let response: Response;
    if (forApps) {
      // 打开应用的登录握手：要由应用的主人自己的服务发令牌
      const next = URL.parse(url.searchParams.get("next") ?? "");
      const ownerId = next ? appHostUser(config.apps.url, next.host) : undefined;
      if (!ownerId || !(await known(ownerId))) return text(404, t("没有这个应用。"));
      response = await serveUser(ownerId, async (user) => {
        const mine = identity?.account.id === ownerId;
        if (identity && !mine && user.runtime.apps.get(url.searchParams.get("app") ?? "")?.access !== "key") return text(403, t("此应用仅限所有者访问。"));
        return (await appsResponse(user.runtime, handOver(request, headers, user, mine), "hob", address)) ?? text(404, t("没有这个应用。"));
      }, `app:${ownerId}`);
    } else {
      if (!identity) return handBackPluginOAuth(request) ?? json(401, "auth.required", t("未登录"));
      const refusal = held(identity.account);
      if (refusal) return json(403, refusal.code, refusal.error);
      visit(identity.account.id);
      response = url.pathname === "/api/events" && request.method === "GET"
        ? await serveEvents(request, headers, identity)
        : await serveUser(identity.account.id, async (user) => user.app.fetch(handOver(request, headers, user, true)));
    }
    if (!identity?.setCookies.length) return response;
    const renewed = new Response(response.body, response);
    for (const cookie of identity.setCookies) renewed.headers.append("set-cookie", cookie);
    return renewed;
  };

  const connect = async (req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
    const refuse = (status: string) => { socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`); socket.destroy(); };
    const pathname = URL.parse(req.url ?? "/", "http://localhost")?.pathname;
    // 用户的电脑连上来：地址里写着是谁的，令牌由他自己的服务验
    const direct = publicRoute("UPGRADE", pathname ?? "");
    if (direct) {
      // 401 是「这台电脑已移除」，那边看到就不再连；停用的账号之后可能恢复，回 403 让它过一阵再试
      const account = await accounts.get(direct.userId);
      if (!account || account.disabled || held(account)) return refuse(account ? "403 Forbidden" : "401 Unauthorized");
      const entered = await enter(direct.userId, `open:${direct.userId}`);
      if (!entered) return refuse("429 Too Many Requests");
      if (socket.destroyed) return entered.release();
      socket.once("close", entered.release);
      return runInUserContext(entered.user.runtime.context, () => entered.user.runtime.computers.handle(req, socket, head));
    }
    if (pathname !== "/api/events/ws" && pathname !== "/api/desktop/vnc") return refuse("404 Not Found");
    // 握手不受 CORS 管：别的网站的页面不能借浏览器的 Cookie 连上来
    if (req.headers.origin && req.headers.origin !== publicUrl.origin) return refuse("403 Forbidden");
    const headers = new Headers();
    for (const name of ["cookie", "authorization", "user-agent"] as const) if (req.headers[name]) headers.set(name, req.headers[name]);
    const identity = await accounts.identify(headers);
    if (!identity) return refuse("401 Unauthorized");
    if (held(identity.account)) return refuse("403 Forbidden");
    const entered = await enter(identity.account.id);
    if (!entered) return refuse("429 Too Many Requests");
    const { user, release } = entered;
    const untrack = track(identity.sessionId, () => socket.destroy());
    const done = () => { untrack(); release(); };
    if (socket.destroyed) return done();
    socket.once("close", done);
    req.headers.cookie = `hob=${user.cookie}`;
    req.headers["x-forwarded-host"] = publicUrl.host;
    delete req.headers.authorization;
    runInUserContext(user.runtime.context, () => (pathname === "/api/events/ws" ? user.events : user.desktop).handle(req, socket, head));
  };

  try {
    await accounts.ensureOwner({ email: config.multiUser!.ownerEmail, name: "Hob", passwordHash: config.passwordHash });
    await pool.acquire(OWNER_ID);
    // 先算好给大家用哪些模型，再让别人进来
    await hosted?.attach({ ...manage, home, version, publicUrl: publicUrl.origin, pool, owner: () => owner, config: () => config.multiUser!, save, refresh, sharedModels, sharedSearch, services, setWay,
      asOwner: (request) => serveUser(OWNER_ID, async (user) => user.app.fetch(handOver(request, new Headers({ "content-type": "application/json" }), user, true))) });
    await own?.relist();
    // 上次停的时候手上有事的人，不等第一个整分钟
    void pool.tick().catch((error) => console.error("用户加载失败：", error));
    const timer = setInterval(() => void pool.tick().catch((error) => console.error("用户加载失败：", error)), 60_000);
    timer.unref();
    const relisting = setInterval(() => void own?.relist(), 10 * 60_000);
    relisting.unref();
    return {
      owner: owner!,
      accounts,
      pool,
      fetch: (request, remote) => runInUserContext(strangerOf(request.headers.get("accept-language")), async () => {
        try { return await route(request, remote); }
        catch (error) {
          console.error(`${request.method} ${new URL(request.url).pathname} 失败：`, error);
          if (error instanceof AccountsUnavailable) return json(503, "unavailable", t("服务暂时不可用，请稍后再试。"));
          return json(500, "internal", t("服务器出错，请稍后再试。"));
        }
      }),
      upgrade: (req, socket, head) => {
        socket.on("error", () => undefined);
        void connect(req, socket, head).catch((error) => { console.error("实时连接失败：", error); socket.destroy(); });
      },
      broadcast: (event) => pool.broadcast(event),
      disconnect: () => accounts.onSessionsEnded([...connections.keys()]),
      close: async () => {
        clearInterval(timer);
        clearInterval(relisting);
        await pool.close();
        accounts.close();
        await kv.close();
      },
    };
  } catch (error) {
    await pool.close();
    accounts.close();
    await kv.close();
    throw error;
  }
}
