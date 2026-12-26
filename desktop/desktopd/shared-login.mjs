import fs from "node:fs";
import path from "node:path";

const STORE_VERSION = 1;
const COOKIE_LIMIT = 4096;

// 反爬 / WAF / 单次挑战实例绑定 Cookie（仅对当前 IP / TLS 会话 / 挑战有效），禁止跨屏同步。
const NON_SYNCABLE_COOKIE_NAMES = new Set([
  "cf_clearance",
  "__cf_bm",
  "__cfruid",
  "_cfuvid",
  "__cfwaitingroom",
  "__cflb",
  "_abck",
  "bm_sz",
  "bm_sv",
  "bm_mi",
  "ak_bmsc",
  "_px",
  "_px2",
  "_px3",
  "_pxde",
  "_pxvid",
  "_pxhd",
  "pxcts",
  "datadome",
  "aws-waf-token",
  "reese84",
]);

const NON_SYNCABLE_COOKIE_PREFIXES = [
  "cf_chl_",
  "__cf_chl_",
  "incap_ses_",
  "visid_incap_",
  "nlbi_",
];

export function isNonSyncableCookie(cookie) {
  if (!cookie || typeof cookie !== "object" || typeof cookie.name !== "string") return false;
  const name = cookie.name.toLowerCase();
  if (NON_SYNCABLE_COOKIE_NAMES.has(name)) return true;
  return NON_SYNCABLE_COOKIE_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function isSyncableCookie(cookie) {
  return Boolean(validCookie(cookie)) && !isNonSyncableCookie(cookie);
}

export function filterSyncableCookies(cookies) {
  return (cookies ?? []).filter(isSyncableCookie);
}

function validCookieRef(cookie) {
  return Boolean(
    cookie
      && typeof cookie === "object"
      && typeof cookie.name === "string"
      && cookie.name.length <= 4096
      && typeof cookie.domain === "string"
      && typeof cookie.path === "string"
      && !isNonSyncableCookie(cookie),
  );
}

function toCookieRef(cookie) {
  return {
    name: cookie.name,
    domain: cookie.domain,
    path: cookie.path,
    ...(cookie.partitionKey ? { partitionKey: cookie.partitionKey } : {}),
  };
}

export function filterSyncableCookieRefs(cookies) {
  return (cookies ?? []).filter(validCookieRef).map(toCookieRef);
}

function cookieKey(cookie) {
  return [cookie.name, cookie.domain, cookie.path, cookie.partitionKey ?? ""].join("\u0000");
}

export function changedCookies(previous, current) {
  const before = new Map(filterSyncableCookies(previous).map((cookie) => [cookieKey(cookie), JSON.stringify(cookie)]));
  return filterSyncableCookies(current).filter((cookie) => before.get(cookieKey(cookie)) !== JSON.stringify(cookie));
}

export function removedCookies(previous, current) {
  const after = new Set(filterSyncableCookies(current).map((cookie) => cookieKey(cookie)));
  return filterSyncableCookies(previous).filter((cookie) => !after.has(cookieKey(cookie))).map(toCookieRef);
}

export function withoutCookies(current, removed) {
  const keys = new Set(filterSyncableCookieRefs(removed).map((cookie) => cookieKey(cookie)));
  return filterSyncableCookies(current).filter((cookie) => !keys.has(cookieKey(cookie))).map((cookie) => ({ ...cookie }));
}

export function refreshAllowed(history, now) {
  return history.filter((at) => now - at < 60_000).length < 3;
}

export function cookieSite(cookie) {
  return typeof cookie?.domain === "string" ? cookie.domain.replace(/^\./, "").toLowerCase() : "";
}

export function pageMatchesCookieSite(url, site) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return !!site && (host === site || host.endsWith(`.${site}`));
  } catch {
    return false;
  }
}

export function hasPendingCookiePush(pending) {
  return Boolean(pending && (pending.cookies?.size > 0 || pending.removed?.size > 0));
}

/**
 * 将屏幕忙碌期间错过的跨屏 Cookie 变更与删除按 cookieKey 合并为最终态（纯函数）。
 * 同一键「先删后增」保留新增，「先增后删」保留删除，并自动过滤不可同步的反爬/WAF Cookie。
 */
export function queuePendingCookiePush(pending, cookies = [], removed = []) {
  const nextCookies = new Map(pending?.cookies ?? []);
  const nextRemoved = new Map(pending?.removed ?? []);
  const nextSites = new Set(pending?.sites ?? []);
  for (const cookie of filterSyncableCookies(cookies)) {
    const key = cookieKey(cookie);
    nextRemoved.delete(key);
    nextCookies.set(key, { ...cookie });
    const site = cookieSite(cookie);
    if (site) nextSites.add(site);
  }
  for (const ref of filterSyncableCookieRefs(removed)) {
    const key = cookieKey(ref);
    nextCookies.delete(key);
    nextRemoved.set(key, ref);
    const site = cookieSite(ref);
    if (site) nextSites.add(site);
  }
  return { cookies: nextCookies, removed: nextRemoved, sites: nextSites };
}

/**
 * 在目标屏恢复空闲时解析延迟推入队列，跳过目标屏忙碌期间刚刚本地修改或删除的同名 Cookie 键。
 */
export function resolveDeferredPush(pending, localChanged = [], localRemoved = []) {
  const localKeys = new Set([
    ...filterSyncableCookies(localChanged).map(cookieKey),
    ...filterSyncableCookieRefs(localRemoved).map(cookieKey),
  ]);
  const cookies = [];
  const removed = [];
  const sites = new Set();
  for (const [key, cookie] of pending?.cookies ?? []) {
    if (localKeys.has(key) || !isSyncableCookie(cookie)) continue;
    cookies.push({ ...cookie });
    const site = cookieSite(cookie);
    if (site) sites.add(site);
  }
  for (const [key, ref] of pending?.removed ?? []) {
    if (localKeys.has(key) || !validCookieRef(ref)) continue;
    const cleanRef = toCookieRef(ref);
    removed.push(cleanRef);
    const site = cookieSite(cleanRef);
    if (site) sites.add(site);
  }
  return { cookies, removed, sites };
}

export async function pushCookiesToBrowsers(source, browsers, cookies, setCookies, removed = []) {
  const syncCookies = filterSyncableCookies(cookies);
  const syncRemoved = filterSyncableCookieRefs(removed);
  if (!syncCookies.length && !syncRemoved.length) return;
  await Promise.all([...browsers.entries()].map(async ([profile, entry]) => {
    if (profile === source || !entry.settledOk || entry.stopping || entry.isolated) return;
    try {
      await setCookies(entry, syncCookies, syncRemoved);
    } catch {
      // One browser may be closing; the common snapshot still belongs to the source.
    }
  }));
}

function validCookie(cookie) {
  return cookie && typeof cookie === "object" && typeof cookie.name === "string" && cookie.name.length <= 4096
    && typeof cookie.value === "string" && typeof cookie.domain === "string" && typeof cookie.path === "string";
}

export function mergeCookies(current, incoming) {
  const merged = new Map();
  for (const cookie of [...(current ?? []), ...(incoming ?? [])]) {
    if (isSyncableCookie(cookie)) merged.set(cookieKey(cookie), { ...cookie });
  }
  return [...merged.values()].slice(-COOKIE_LIMIT);
}

export function sharedLoginPaths(dataDir) {
  const dir = path.join(dataDir, "shared-login");
  return { dir, cookies: path.join(dir, "cookies.json"), state: path.join(dir, "state.json") };
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return fallback;
    throw new Error(`共享登录数据损坏：${file}`);
  }
}

function atomicWrite(file, value) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

/**
 * Each desktop profile has its own X display and Chromium process. This store is
 * the small common part between them: a cookie snapshot and a first-use marker.
 */
export class SharedLoginStore {
  #paths;
  #queue = Promise.resolve();

  constructor(dataDir) {
    this.#paths = sharedLoginPaths(dataDir);
  }

  get paths() {
    return this.#paths;
  }

  #readCookies() {
    const value = readJson(this.#paths.cookies, { version: STORE_VERSION, cookies: [] });
    if (!value || value.version !== STORE_VERSION || !Array.isArray(value.cookies)) throw new Error(`共享登录 cookie 文件格式不对：${this.#paths.cookies}`);
    return mergeCookies([], value.cookies);
  }

  #readState() {
    const value = readJson(this.#paths.state, { version: STORE_VERSION, profiles: {} });
    if (!value || value.version !== STORE_VERSION || !value.profiles || typeof value.profiles !== "object") throw new Error(`共享登录状态文件格式不对：${this.#paths.state}`);
    return value;
  }

  #write(cookies, state) {
    fs.mkdirSync(this.#paths.dir, { recursive: true, mode: 0o700 });
    atomicWrite(this.#paths.cookies, { version: STORE_VERSION, cookies });
    atomicWrite(this.#paths.state, state);
  }

  #locked(task) {
    const next = this.#queue.then(task, task);
    this.#queue = next.catch(() => undefined);
    return next;
  }

  snapshot() {
    return this.#readCookies();
  }

  /** Merge a profile's pre-sync cookies once, or after a clean manual handoff, then return the common snapshot. */
  migrateProfile(profile, cookies) {
    return this.#locked(() => {
      const state = this.#readState();
      const known = state.profiles[profile] === true;
      const current = this.#readCookies();
      const filtered = filterSyncableCookies(cookies);
      const currentKeys = new Set(current.map((cookie) => cookieKey(cookie)));
      const incoming = !known ? filtered.filter((cookie) => !currentKeys.has(cookieKey(cookie))) : changedCookies(current, filtered);
      const merged = mergeCookies(current, incoming);
      state.profiles[profile] = true;
      this.#write(merged, state);
      return merged;
    });
  }

  /** Export changes made by a browser after a login or browser operation. */
  syncProfile(profile, cookies, removed = []) {
    return this.#locked(() => {
      const state = this.#readState();
      const current = withoutCookies(this.#readCookies(), removed);
      const merged = mergeCookies(current, filterSyncableCookies(cookies));
      state.profiles[profile] = true;
      this.#write(merged, state);
      return merged;
    });
  }

  /** Remove a deleted profile's sync tracking marker without touching shared cookies. */
  forgetProfile(profile) {
    return this.#locked(() => {
      const state = this.#readState();
      if (!Object.hasOwn(state.profiles, profile)) return false;
      delete state.profiles[profile];
      fs.mkdirSync(this.#paths.dir, { recursive: true, mode: 0o700 });
      atomicWrite(this.#paths.state, state);
      return true;
    });
  }
}
