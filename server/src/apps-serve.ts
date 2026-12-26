import { timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { getMimeType } from "hono/utils/mime";
import { currentLocale, t } from "../../shared/i18n.ts";
import { newVisitorId, VISITOR_COOKIE, VISITOR_TTL_SECONDS } from "./app-stats.ts";
import { clientAddress } from "./auth/attempt-limit.ts";
import { metered } from "./bounds.ts";
import { APP_ID_RE, forwardedPrefix, requestOrigin, type AppRecord } from "./apps.ts";
import { COOKIE, validCookie } from "./auth/cookie.ts";
import { relayFetch } from "./network-proxy.ts";
import type { HobRuntime } from "./runtime.ts";
import { realInside, streamChecked } from "./sandbox/workspace.ts";

/**
 * 应用的请求入口，两个端口共用（见 docs/architecture.md「应用」）：
 * - 应用主机名（apps.url 的 {app} 子域名，或固定域名）：应用 id 从主机名取，或者从路径 /<id>/ 取；
 * - 应用端口：路径 /<id>/；
 * - Hob 端口：只有 sameOrigin 的 /apps/<id>/ 和 /apps-auth 归应用，其余返回 undefined 交给 Hob 自己的路由。
 * 返回 undefined 的请求才是 Hob 的。ip 是连接的对端地址（填密钥的限速用；过了反代时 X-Forwarded-For 优先）。
 */
export async function appsResponse(runtime: HobRuntime, request: Request, listener: "hob" | "apps", ip?: string): Promise<Response | undefined> {
  const apps = runtime.apps;
  const cfg = runtime.config.apps;
  const url = new URL(request.url);
  const host = request.headers.get("host") ?? url.host;
  const byHost = cfg.url ? matchHost(cfg.url, host) : undefined;
  if (byHost?.id) return serveApp(runtime, byHost.id, url.pathname, request, "origin", false, ip);
  if (byHost || listener === "apps") {
    const route = pathRoute(url.pathname);
    if (route && apps.get(route.id)) return serveApp(runtime, route.id, route.rest, request, "origin", route.redirect, ip);
    // 应用页面里写了从根算起的地址（fetch("/api/data")、<img src="/x.png">），请求跑出了 /<id>/：
    // 按 Referer 认出是哪个应用的页面发的，307 带回它的前缀下（方法和请求体不变，登录照常在那里检查）
    const from = refererApp(runtime, request);
    if (from) return new Response(null, { status: 307, headers: { location: `/${from}${url.pathname}${url.search}`, "cache-control": "no-store" } });
    if (route) return serveApp(runtime, route.id, route.rest, request, "origin", route.redirect, ip);
    if (byHost) return text(404, t("这个地址没有页面。"));
    return text(404, t("应用端口只提供应用，地址形如 /<应用 id>/。"));
  }
  if (listener === "hob") {
    if (cfg.sameOrigin) {
      const m = /^\/apps\/([a-z0-9][a-z0-9-]*)(\/.*)?$/.exec(url.pathname);
      if (m) return serveApp(runtime, m[1]!, m[2] ?? "/", request, "same", !m[2], ip);
    }
    if (url.pathname === "/apps-auth") return authStart(runtime, request, url);
    // 只认登录了的请求：没登录的人能随便填 Host / X-Forwarded-Host，记下来就能把应用的登录跳转和令牌引到别的网站
    if (validCookie(runtime.config, cookieValue(request, COOKIE))) apps.recordOrigin(request);
  }
  return undefined;
}

/** 这个主机名是哪个应用的；应用不存在、或者主机名不归应用管就没有。domain 不带端口。 */
export function appOfDomain(runtime: HobRuntime, domain: string): AppRecord | undefined {
  const { url } = runtime.config.apps;
  const id = url && matchHost(url.replace(/:\d+(?=\/|$)/, ""), domain)?.id;
  return id ? runtime.apps.get(id) : undefined;
}

/** apps.url 的主机名对得上 Host 时：带 {app} 就取出 id（第一段按模板前后缀切），固定域名只表示「归应用管」。 */
function matchHost(template: string, hostHeader: string): { id?: string } | undefined {
  const [hostname, port] = splitHost(hostHeader);
  const tplHost = template.replace(/^https?:\/\//, "").split("/")[0]!;
  const tplName = tplHost.replace(/:\d+$/, "");
  const tplPort = /:(\d+)$/.exec(tplHost)?.[1];
  if (tplPort && port !== tplPort) return undefined;
  if (!template.includes("{app}")) return hostname === tplName.toLowerCase() ? {} : undefined;
  const firstTpl = tplName.split(".")[0]!;
  const rest = tplName.slice(firstTpl.length);
  if (!hostname.endsWith(rest)) return undefined;
  const first = hostname.slice(0, hostname.length - rest.length);
  const [pre, post] = firstTpl.split("{app}") as [string, string];
  if (first.length < pre.length + post.length || !first.startsWith(pre) || !first.endsWith(post)) return undefined;
  const id = first.slice(pre.length, first.length - post.length);
  return APP_ID_RE.test(id) ? { id } : undefined;
}

function splitHost(header: string): [string, string | undefined] {
  const m = /^(.*?)(?::(\d+))?$/.exec(header.toLowerCase());
  return [m?.[1] ?? header.toLowerCase(), m?.[2]];
}

/** Referer 是某个应用的页面（/<id>/...）时返回这个应用的 id。 */
function refererApp(runtime: HobRuntime, request: Request): string | undefined {
  const referer = request.headers.get("referer");
  if (!referer || !URL.canParse(referer)) return undefined;
  const route = pathRoute(new URL(referer).pathname);
  return route && runtime.apps.get(route.id) ? route.id : undefined;
}

/** /<id>、/<id>/...：返回应用 id 和应用内的路径；只写 /<id> 的重定向到带斜杠的地址。 */
function pathRoute(pathname: string): { id: string; rest: string; redirect?: boolean } | undefined {
  const m = /^\/([a-z0-9][a-z0-9-]*)(\/.*)?$/.exec(pathname);
  if (!m || !APP_ID_RE.test(m[1]!)) return undefined;
  if (m[2] === undefined) return { id: m[1]!, rest: "/", redirect: true };
  return { id: m[1]!, rest: m[2] };
}

function cookieValue(request: Request, name: string): string | undefined {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(`${name}=`)) return trimmed.slice(name.length + 1);
  }
  return undefined;
}

function appCookieName(id: string): string {
  return `hob-app-${id}`;
}

/** 访问密钥的 cookie：凭它打开 key 档位的应用（见 keyEntry）。 */
function keyCookieName(id: string): string {
  return `hob-app-key-${id}`;
}

/** 请求的公开地址（协议、主机、路径）：过了反代时协议取 X-Forwarded-Proto。url 换过时（比如去掉了 hob_key）按它算。 */
function publicUrl(request: Request, url = new URL(request.url), mode: "origin" | "same" = "origin"): URL {
  const origin = requestOrigin(request, mode)?.origin ?? url.origin;
  const prefix = mode === "same" ? forwardedPrefix(request.headers.get("x-forwarded-prefix")) : "";
  return new URL(`${origin}${prefix}${url.pathname}${url.search}`);
}

/** 应用在这个方式下的根路径：独立端口和另一个域名是 /<id>/，子域名是 /，同源是 <prefix>/apps/<id>/。访问密钥 cookie 的 Path 和 .hob/key 的地址都按它算。 */
function appBase(runtime: HobRuntime, rec: AppRecord, mode: "origin" | "same", prefix = ""): string {
  if (mode === "same") return `${prefix}/apps/${rec.id}/`;
  return runtime.config.apps.url?.includes("{app}") ? "/" : `/${rec.id}/`;
}

/** 比较访问密钥：长度不同直接算错（密钥的长度不是秘密），相同才逐字节比。 */
function keyMatches(key: string, given: string): boolean {
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(key, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** next 只认应用自己源上的地址，别的一律回应用首页。 */
function nextTarget(own: URL, action: string, next: string): string {
  let target = `${own.origin}${action.replace(/\/\.hob\/(key|auth)$/, "/")}`;
  try { if (new URL(next).origin === own.origin) target = next; } catch { /* 不合法就回应用首页 */ }
  return target;
}

function esc(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
}

async function serveApp(runtime: HobRuntime, id: string, rest: string, request: Request, mode: "origin" | "same", redirect = false, ip?: string): Promise<Response> {
  const apps = runtime.apps;
  const url = new URL(request.url);
  const rec = apps.get(id);
  const prefix = mode === "same" ? forwardedPrefix(request.headers.get("x-forwarded-prefix")) : "";
  if (!rec || (mode === "same" && !rec.web)) return text(404, t("没有这个应用。"));
  if (redirect) {
    const location = `${prefix}${url.pathname}/${url.search}`;
    if (mode === "same") return new Response(null, { status: 302, headers: { location, "cache-control": "no-store" } });
    return new Response(null, { status: 301, headers: { location } });
  }
  if (rest === "/.hob/ping") {
    // 探测用：不带登录态，只回答「这里是 Hob 的应用地址」；允许 Hob 自己的页面跨源读
    const origin = request.headers.get("origin");
    const headers: Record<string, string> = { "content-type": "application/json", "cache-control": "no-store" };
    if (origin && apps.hobOrigin && apps.hobOriginUrl() === origin) headers["access-control-allow-origin"] = origin;
    return new Response(JSON.stringify({ hob: true, app: id }), { headers });
  }
  if (rest === "/.hob/auth" && mode === "origin") return finishAuth(runtime, rec, request, url);
  // /.hob/key 不转给应用：只有 key 档位的应用有这一页
  if (rest === "/.hob/key") return rec.access === "key" ? keyEntry(runtime, rec, request, url, mode, ip, prefix) : text(404, t("没有这个页面。"));
  // 带密钥的链接：hob_key 对得上就种 cookie 再回到不带它的地址；对不上或应用不是 key 档位也一样先去掉它，应用程序收不到这个参数
  if (url.searchParams.has("hob_key")) {
    const given = url.searchParams.get("hob_key") ?? "";
    url.searchParams.delete("hob_key");
    const ok = rec.access === "key" && !!rec.key && keyMatches(rec.key, given);
    const location = mode === "same" ? `${prefix}${url.pathname}${url.search}` : publicUrl(request, url).href;
    return new Response(null, { status: 302, headers: { location, ...(ok ? { "set-cookie": keySetCookie(runtime, rec, request, mode, prefix) } : {}) } });
  }
  const loggedIn = mode === "same" ? validCookie(runtime.config, cookieValue(request, COOKIE)) : apps.validAppCookie(id, cookieValue(request, appCookieName(id)));
  const byKey = rec.access === "key" && apps.validKeyCookie(id, rec.key, cookieValue(request, keyCookieName(id)));
  if (rec.access !== "public" && !loggedIn && !byKey) {
    const base = apps.hobOrigin ? apps.hobBase() : undefined;
    if (rec.access === "key" && (mode === "same" || !base)) {
      // 没登录 Hob 的人直接去填密钥的页，不跳 Hob 的登录页（Hob 的地址知道时先走握手，登录了的人不用填密钥）
      const own = publicUrl(request, url, mode);
      return redirectTo(`${mode === "same" ? "" : own.origin}${appBase(runtime, rec, mode, prefix)}.hob/key?next=${encodeURIComponent(own.href)}`);
    }
    if (mode === "same") return redirectTo(prefix ? `${prefix}/` : "/");
    if (!base) return text(401, t("先打开 Hob 登录，再打开这个应用。"));
    return redirectTo(`${base}/apps-auth?app=${encodeURIComponent(id)}&next=${encodeURIComponent(publicUrl(request, url).href)}`);
  }
  if (!rec.running) return text(503, t("应用没在运行（{status}）。在 Hob 里看它的输出，或用 show_app 看原因。", { status: statusText(rec) }));
  // 打开页面才算访问：接口、图片、脚本的请求只记进请求数（见 docs/architecture.md「应用」）
  const page = rec.web && isPageRequest(request);
  const seen = page ? cookieValue(request, VISITOR_COOKIE) : undefined;
  const visitor = page ? seen ?? newVisitorId() : undefined;
  let response: Response;
  if (!rec.command) response = serveStatic(runtime.home, rec, rest);
  else if (!apps.alive(id)) return text(503, t("应用没在运行（{status}）。在 Hob 里看它的输出，或用 show_app 看原因。", { status: statusText(rec) }));
  else response = await proxy(runtime, rec, rest, request, url);
  apps.recordRequest(rec, { page, status: response.status, ...(visitor ? { visitor } : {}) });
  // 第一次来的浏览器种一个访客 cookie；应用看不到它（转发时和 hob-app-* 一起剥掉）
  return visitor && !seen ? withVisitorCookie(response, visitor, publicUrl(request).protocol === "https:") : response;
}

/** 打开页面的请求：GET，而且浏览器要的是网页（Sec-Fetch-Dest: document）；没带这个头时看 Accept 里有没有 text/html。 */
function isPageRequest(request: Request): boolean {
  if (request.method !== "GET") return false;
  const dest = request.headers.get("sec-fetch-dest");
  if (dest) return dest === "document";
  return (request.headers.get("accept") ?? "").includes("text/html");
}

/** 给响应加一个访客 cookie：Path 和应用自己的 cookie 一样，一年有效。 */
function withVisitorCookie(response: Response, visitor: string, secure: boolean): Response {
  const headers = new Headers(response.headers);
  headers.append("set-cookie", `${VISITOR_COOKIE}=${visitor}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${VISITOR_TTL_SECONDS}${secure ? "; Secure" : ""}`);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function statusText(rec: AppRecord): string {
  return rec.status === "failed" ? t("出错停下") : rec.status === "stopped" ? t("已停止") : t("正在重启");
}

/** 登录握手的第二步（应用源）：令牌对得上就换成应用自己的 cookie，再跳回原来的页面。 */
function finishAuth(runtime: HobRuntime, rec: AppRecord, request: Request, url: URL): Response {
  const apps = runtime.apps;
  if (!apps.consumeToken(rec.id, url.searchParams.get("t") ?? "")) {
    return text(403, t("登录链接已失效（仅限使用一次）。请返回 Hob 重新打开此应用。"));
  }
  const secure = publicUrl(request).protocol === "https:" ? "; Secure" : "";
  return new Response(null, {
    status: 302,
    headers: {
      location: nextTarget(publicUrl(request), url.pathname, url.searchParams.get("next") ?? ""),
      "set-cookie": `${appCookieName(rec.id)}=${apps.appCookieValue(rec.id)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${secure}`,
    },
  });
}

/** 访问密钥的 cookie：值是 HMAC(cookieSecret, 应用 id + 密钥)，Path 按方式取（见 appBase），30 天。 */
function keySetCookie(runtime: HobRuntime, rec: AppRecord, request: Request, mode: "origin" | "same", prefix = ""): string {
  const secure = publicUrl(request).protocol === "https:" ? "; Secure" : "";
  return `${keyCookieName(rec.id)}=${runtime.apps.keyCookieValue(rec.id, rec.key!)}; Path=${appBase(runtime, rec, mode, prefix)}; HttpOnly; SameSite=Lax; Max-Age=2592000${secure}`;
}

/**
 * /.hob/key：GET 是填密钥的页；POST 核对表单里的 key，对了种 cookie 跳回 next（原来的页面），错了回到这一页写「密钥不对」。
 * 同一个 IP 对同一个应用 10 分钟内错 10 次就回 429，不再比较。
 */
async function keyEntry(runtime: HobRuntime, rec: AppRecord, request: Request, url: URL, mode: "origin" | "same", ip: string | undefined, prefix = ""): Promise<Response> {
  const apps = runtime.apps;
  const action = `${prefix}${url.pathname}`;
  const client = clientAddress(request.headers, ip);
  const tooMany = t("试的次数太多，10 分钟后再试。");
  if (request.method === "POST") {
    // 没登录的人也能发到这里
    const form = await new Response(request.body && metered(`key:${client}`, request.body, 64 * 1024), { headers: { "content-type": request.headers.get("content-type") ?? "" } }).formData().catch(() => null);
    const next = String(form?.get("next") ?? "");
    if (apps.keyLocked(rec.id, client)) return keyPage(rec, action, next, tooMany, 429);
    if (!rec.key || !keyMatches(rec.key, String(form?.get("key") ?? "").trim())) {
      apps.noteWrongKey(rec.id, client);
      return keyPage(rec, action, next, t("密钥不对"), 401);
    }
    return new Response(null, { status: 302, headers: { location: nextTarget(publicUrl(request, url, mode), action, next), "set-cookie": keySetCookie(runtime, rec, request, mode, prefix) } });
  }
  const next = url.searchParams.get("next") ?? "";
  if (apps.keyLocked(rec.id, client)) return keyPage(rec, action, next, tooMany, 429);
  return keyPage(rec, action, next, undefined, 401);
}

/** 填访问密钥的页：照 Hob 登录页的样子（居中一张卡片、一个输入框一个按钮），不引外部资源；Hob 的界面语言决定文字。 */
function keyPage(rec: AppRecord, action: string, next: string, error: string | undefined, status: number): Response {
  const html = `<!doctype html>
<html lang="${currentLocale()}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(rec.name)}</title>
<style>
:root{color-scheme:light dark;--bg:#fff;--card:#fff;--side:#f6f6f4;--line:#ececea;--text:#18181a;--text2:#6d6d72;--text3:#a4a4a9;--field:#efefec;--sel:#eaeae6;--on:#18181a;--on-text:#fff}
@media (prefers-color-scheme:dark){:root{--bg:#151516;--card:#2c2c30;--side:#1b1b1d;--line:#262629;--text:#ececed;--text2:#a1a1a7;--text3:#6b6b71;--field:#232326;--sel:#2a2a2d;--on:#f1f1ef;--on-text:#151516}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--side);color:var(--text);font:14px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC","Noto Sans SC","Segoe UI",sans-serif}
.card{width:340px;max-width:calc(100vw - 32px);background:var(--card);border:1px solid var(--line);border-radius:18px;padding:24px 22px 20px;display:flex;flex-direction:column;align-items:center;text-align:center}
.tile{width:56px;height:56px;border-radius:16px;background:var(--field);color:var(--text2);display:grid;place-items:center}
.nm{font-size:17px;font-weight:600;margin:12px 0 0}
.ds{font-size:12.5px;color:var(--text3);margin:2px 0 0}
form{width:100%;margin-top:18px}
.field{display:block;background:var(--field);border-radius:10px;padding:9px 12px;margin-bottom:12px}
.field input{display:block;width:100%;border:0;outline:0;background:transparent;color:var(--text);font:14px/1.6 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.field input::placeholder{color:var(--text3)}
.btn{width:100%;height:38px;border:0;border-radius:11px;background:var(--on);color:var(--on-text);font-size:13px;font-weight:500;cursor:pointer}
.btn:active{opacity:.85}
.err{width:100%;margin:10px 0 0;padding:10px 12px;border-radius:10px;background:rgba(255,106,43,.1);color:#ff6a2b;font-size:13px;line-height:1.5;text-align:left}
.shake{animation:shake .24s}
@keyframes shake{0%,100%{transform:translateX(0)}25%{transform:translateX(-6px)}75%{transform:translateX(6px)}}
</style>
</head>
<body>
<main class="card">
  <div class="tile" aria-hidden="true"><svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg></div>
  <h1 class="nm">${esc(rec.name)}</h1>
  <p class="ds">${esc(t("有访问密钥的人才能打开这个应用。"))}</p>
  <form method="post" action="${esc(action)}">
    <input type="hidden" name="next" value="${esc(next)}">
    <label class="field${error ? " shake" : ""}"><input type="password" name="key" autocomplete="off" autofocus placeholder="${esc(t("访问密钥"))}"></label>
    <button class="btn" type="submit">${esc(t("打开"))}</button>
  </form>
  ${error ? `<p class="err">${esc(error)}</p>` : ""}
</main>
</body>
</html>`;
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      // 整页只有内联样式和表单：不许引外部资源、不许被别处嵌表单
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    },
  });
}

/** 登录握手的第一步（Hob 端）：Hob 已登录，发一次性令牌（60 秒、绑定应用）跳到应用源；没登录先去 Hob 的登录页，登录后回到这里。有访问密钥的应用例外：没登录的人去应用那边的填密钥页。 */
function authStart(runtime: HobRuntime, request: Request, url: URL): Response {
  const rec = runtime.apps.get(url.searchParams.get("app") ?? "");
  if (!rec?.web) return text(404, t("没有这个应用。"));
  const address = runtime.apps.address(rec).url;
  if (!address) return text(409, t("这个应用还没有对外地址。"));
  let next: URL;
  try { next = new URL(url.searchParams.get("next") ?? ""); }
  catch { return text(400, t("next 地址不对。")); }
  if (next.origin !== new URL(address).origin) return text(400, t("next 不在这个应用的地址上。"));
  if (!validCookie(runtime.config, cookieValue(request, COOKIE))) {
    if (rec.access === "key") {
      const target = new URL(".hob/key", address);
      target.searchParams.set("next", next.href);
      return redirectTo(target.href);
    }
    const prefix = forwardedPrefix(request.headers.get("x-forwarded-prefix"));
    return redirectTo(`${prefix}/?next=${encodeURIComponent(publicUrl(request, url, "same").href)}`);
  }
  const target = new URL(".hob/auth", address);
  target.searchParams.set("t", runtime.apps.issueToken(rec.id));
  target.searchParams.set("next", next.href);
  return redirectTo(target.href);
}

/** 静态网页：目录里的文件，目录取 index.html；不许跑出应用目录。 */
function serveStatic(home: string, rec: AppRecord, rest: string): Response {
  let decoded: string;
  try { decoded = decodeURIComponent(rest); } catch { return text(400, t("路径不对。")); }
  const root = resolve(rec.dir);
  let file = resolve(root, `.${decoded}`);
  if (file !== root && !file.startsWith(`${root}${sep}`)) return text(404, t("没有这个文件。"));
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
  if (!existsSync(file) || !statSync(file).isFile()) return text(404, t("没有这个文件。"));
  const { size, body } = streamChecked(realInside(home, file));
  return new Response(body, { headers: { "content-type": getMimeType(file) ?? "application/octet-stream", "content-length": String(size), "cache-control": "no-cache" } });
}

/** Hob 自己的 cookie：登录态（hob）、私有应用在应用源上的登录态（hob-app-<id>）、访问密钥的 cookie（hob-app-key-<id>）和访客 id（hob-app-vid），都不许带到应用程序那里。 */
function isHobCookie(pair: string): boolean {
  const name = pair.trimStart().split("=", 1)[0]!.toLowerCase();
  return name === COOKIE || name.startsWith(`${COOKIE}-app-`);
}

/** 转发给应用进程：删掉 Hob 的 cookie（请求和 Set-Cookie 两个方向），请求不要压缩以免改写响应。 */
async function proxy(runtime: HobRuntime, rec: AppRecord, rest: string, request: Request, url: URL): Promise<Response> {
  const headers = new Headers(request.headers);
  const cookies = (request.headers.get("cookie") ?? "").split(";").map((part) => part.trim()).filter((part) => part && !isHobCookie(part));
  if (cookies.length) headers.set("cookie", cookies.join("; "));
  else headers.delete("cookie");
  headers.delete("accept-encoding");
  const own = publicUrl(request);
  headers.set("x-forwarded-host", own.host);
  headers.set("x-forwarded-proto", own.protocol.slice(0, -1));
  const bodyless = request.method === "GET" || request.method === "HEAD";
  try {
    const upstream = await relayFetch(`http://127.0.0.1:${runtime.apps.port(rec.id)}${rest}${url.search}`, {
      method: request.method,
      headers,
      body: bodyless ? undefined : request.body,
      redirect: "manual",
      signal: request.signal,
      // Node 的 fetch 发流式请求体必须声明 duplex（类型里没有这个字段）
      ...({ duplex: "half" } as object),
    });
    const out = new Headers(upstream.headers);
    out.delete("set-cookie");
    for (const cookie of upstream.headers.getSetCookie()) if (!isHobCookie(cookie)) out.append("set-cookie", cookie);
    out.delete("transfer-encoding");
    out.delete("connection");
    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: out });
  } catch (error) {
    return text(502, t("应用没有响应：{error}。在 Hob 里看它的输出。", { error: error instanceof Error ? error.message : String(error) }));
  }
}

function text(status: number, body: string): Response {
  return new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}

function redirectTo(location: string): Response {
  return new Response(null, { status: 302, headers: { location } });
}
