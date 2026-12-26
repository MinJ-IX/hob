// 登录和账号的接口（shared/accounts.ts 的形状），加上网址里带进来的几种状态：重设密码、从 App 来登录。
import { currentLocale } from "../../shared/i18n.ts";
import type { AuthInfo, DeviceView, LoginLink, Me } from "../../shared/accounts.ts";
import { req } from "./api.ts";

export interface AccountApi {
  info(): Promise<AuthInfo>;
  signIn(email: string, password: string): Promise<void>;
  signUp(email: string, password: string, name: string): Promise<{ verify: boolean }>;
  forgot(email: string): Promise<void>;
  reset(token: string, password: string): Promise<void>;
  social(provider: string): Promise<{ url: string }>;
  approveApp(): Promise<{ redirect: string }>;
  logout(): Promise<void>;
  rename(name: string): Promise<void>;
  deleteAccount(password: string): Promise<void>;
  devices(): Promise<DeviceView[]>;
  endDevice(id: string): Promise<void>;
  links(): Promise<LoginLink[]>;
  /** 去那一家登录，回来就绑好了 */
  link(provider: string, password: string): Promise<{ url: string }>;
  unlink(provider: string, password: string): Promise<void>;
}

/** 多用户时才有账号这回事；没有邮箱的（微信、飞书来的）是空字符串，所以看有没有这一项。 */
export const hasAccount = (me: Me | null | undefined): boolean => me?.email !== undefined;

/** 能不能改影响整台机器的设置（网络代理、备份、本机的登录）。单机和旧服务器没有这一说，都能。 */
export const canHost = (me: Me | null | undefined): boolean => me?.can?.hostSettings !== false;

/** 能不能用自己的服务商和 Key；旧服务器没有这一说，都能。 */
export const canUseOwnKeys = (me: Me | null | undefined): boolean => me?.can?.ownKeys !== false;

/** 还没登录时服务器按浏览器的语言说话；界面上可能手动切过，跟着界面。 */
export function call<T>(path: string, body?: unknown, method = body === undefined ? "GET" : "POST"): Promise<T> {
  return req<T>(`api/${path}`, {
    method,
    headers: { "accept-language": currentLocale(), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const id = encodeURIComponent;
const params = new URLSearchParams(typeof location === "undefined" ? "" : location.search);

const real: AccountApi = {
  info: () => call("auth/info"),
  signIn: (email, password) => call("auth/sign-in", { email, password }),
  signUp: (email, password, name) => call("auth/sign-up", { email, password, name }),
  forgot: (email) => call("auth/forgot", { email }),
  reset: (token, password) => call("auth/reset", { token, password }),
  social: (provider) => { const next = params.get("next"); return call("auth/social", { provider, app: authEntry.app, ...(next ? { next } : {}) }); },
  approveApp: () => call("auth/app/approve", {}),
  logout: () => call("logout", {}),
  rename: (name) => call("account", { name }, "PATCH"),
  deleteAccount: (password) => call("account", { password }, "DELETE"),
  devices: () => call<{ devices: DeviceView[] }>("auth/devices").then((view) => view.devices),
  endDevice: (device) => call(`auth/devices/${id(device)}`, undefined, "DELETE"),
  links: () => call<{ links: LoginLink[] }>("auth/links").then((view) => view.links),
  link: (provider, password) => call(`auth/links/${id(provider)}`, { password }),
  unlink: (provider, password) => call(`auth/links/${id(provider)}`, { password }, "DELETE"),
};

/* ---------- 演示数据（?mock=1&account=…） ---------- */

const MOCKED = params.get("mock") === "1";
/** login / register / reset / app 看登录页的几种样子；owner / member 看多用户的设置页，trial 是不能用自己的 Key 的普通用户；不写就是单机 */
const demo = MOCKED ? params.get("account") : null;
export const demoLogin = demo !== null && !["owner", "member", "trial"].includes(demo);

const role = demo === "member" || demo === "trial" ? "member" as const : "owner" as const;
export const demoMe: Me = { id: role === "owner" ? "owner" : "ut9c4v6h2ndse", name: role === "owner" ? "Robin" : "Jonas", ...(demo ? { email: role === "owner" ? "robin@example.com" : "jonas.lindqvist@example.com" } : {}), role, can: { hostSettings: role === "owner", ownKeys: demo !== "trial", ...(demo === "owner" ? { multiUser: true as const } : {}), } };

export const demoInfo: AuthInfo = {
  mode: "multi", serverVersion: "1.0.0", password: true, signUp: "open", canResetPassword: true,
  providers: [{ id: "apple", name: "Apple", kind: "apple" }, { id: "google", name: "Google", kind: "google" }, { id: "github", name: "GitHub", kind: "github" }],
};

function mock(): AccountApi {
  const ago = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString();
  const wait = <T>(value: T) => new Promise<T>((done) => setTimeout(() => done(value), 200));
  let links: LoginLink[] = [
    { id: "apple", name: "Apple", kind: "apple" },
    { id: "google", name: "Google", kind: "google", since: ago(300), email: "robin@example.com" },
    { id: "github", name: "GitHub", kind: "github" },
  ];
  let devices: DeviceView[] = [
    { id: "d1", kind: "web", name: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36", current: true, createdAt: ago(300), lastSeenAt: ago(0) },
    { id: "d2", kind: "ios", name: "Robin's iPhone · iPhone 17", current: false, createdAt: ago(120), lastSeenAt: ago(2) },
    { id: "d3", kind: "web", name: "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0", current: false, createdAt: ago(700), lastSeenAt: ago(90) },
  ];
  return {
    info: () => Promise.resolve(demoInfo),
    signIn: () => wait(undefined), signUp: () => wait({ verify: true }), forgot: () => wait(undefined), reset: () => wait(undefined),
    social: () => new Promise(() => undefined), approveApp: () => new Promise(() => undefined), logout: () => wait(undefined),
    rename: async (name) => { demoMe.name = name; }, deleteAccount: () => wait(undefined),
    devices: () => wait(devices), endDevice: async (device) => { devices = devices.filter((item) => item.id !== device); },
    links: () => wait(links), link: () => new Promise(() => undefined),
    unlink: async (provider) => { links = links.map((item) => (item.id === provider ? { id: item.id, name: item.name, kind: item.kind } : item)); },
  };
}

export const accountApi: AccountApi = MOCKED ? mock() : real;

/* ---------- 网址里带进来的状态 ---------- */

export interface AuthEntry {
  /** 重设密码的令牌（邮件或管理员给的链接） */
  reset?: string;
  /** 从 App 打开的登录：登录好以后要点一下「继续」才把登录交给 App */
  app: boolean;
  /** App 上点的是哪家第三方登录 */
  provider?: string;
  /** 从那一家回来：绑定好了，或者 failed 里是没绑成的原因 */
  linked?: string;
  /** 第三方登录、邮箱验证没成；有原因就是原因的代码 */
  failed: false | string;
}

export function readAuthEntry(search: string): AuthEntry {
  const query = new URLSearchParams(search);
  const text = (name: string) => query.get(name)?.trim() || undefined;
  const reset = text("reset"), provider = text("provider"), linked = text("linked");
  return { app: query.get("app-login") === "1", failed: text("error") ?? (query.has("auth-error") ? "failed" : false), ...(reset ? { reset } : {}), ...(provider ? { provider } : {}), ...(linked ? { linked } : {}) };
}

export const authEntry: AuthEntry = demoLogin
  ? { app: demo === "app", failed: false, ...(demo === "reset" ? { reset: "demo" } : {}) }
  : readAuthEntry(typeof location === "undefined" ? "" : location.search);

/** 用过的参数从网址里去掉：重设链接不留在历史里。 */
export function clearAuthEntry(): void {
  const url = new URL(location.href);
  for (const name of ["linked", "reset", "app-login", "provider", "auth-error", "error", "error_description"]) url.searchParams.delete(name);
  history.replaceState(history.state, "", url);
}

const LAST_USER_KEY = "hob.user";
/** 按用户记的界面状态；同一个浏览器换了人登录就清掉。 */
const PERSONAL_KEYS = ["hob.ui", "hob.groups.local", "hob.home.filter", "hob.home.order", "hob.push-prompt-dismissed"];

export function forgetPreviousUser(userId: string): boolean {
  const last = localStorage.getItem(LAST_USER_KEY);
  if (last === userId) return false;
  localStorage.setItem(LAST_USER_KEY, userId);
  if (last === null) return false;
  for (const key of PERSONAL_KEYS) localStorage.removeItem(key);
  return true;
}

/** User-Agent 说成人话：「Chrome · macOS」；认不出就原样给一小段。 */
export function deviceLabel(device: Pick<DeviceView, "kind" | "name">): string {
  if (device.kind === "ios") return device.name;
  const ua = device.name;
  const browser = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "";
  const system = /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "Windows" : /Mac OS X/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "";
  return [browser, system].filter(Boolean).join(" · ") || ua.slice(0, 40);
}
