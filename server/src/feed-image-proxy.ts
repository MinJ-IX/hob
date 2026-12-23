import { LRUCache } from "./lru-cache.ts";
import { lookup } from "node:dns/promises";

/** 超过这个大小的图不进缓存（照常转发给浏览器，只是下次还要回源）。 */
export const IMAGE_CACHE_MAX_BYTES = 2 * 1024 * 1024;
/** 拉图硬上限：源站响应超过这个字节就直接断开，不缓存也不透传（防回源吃爆内存）。 */
export const IMAGE_FETCH_MAX_BYTES = 25 * 1024 * 1024;
/** 拉图超时（毫秒）。 */
export const IMAGE_FETCH_TIMEOUT_MS = 10_000;
/** 重定向最多跟几跳，每跳都重新做 SSRF 校验。 */
const MAX_REDIRECTS = 5;

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

export type ImageFetchResult =
  | { ok: true; status: number; contentType?: string; body: Uint8Array; fromCache: boolean }
  | { ok: false; status: number; error: string };

/** 浏览器代理请求要带的头：回源时伪装成正常访问，绕过大部分防盗链。 */
function upstreamHeaders(pageUrl: string): Record<string, string> {
  const page = new URL(pageUrl);
  return {
    "user-agent": UA,
    accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
    referer: `${page.protocol}//${page.host}/`,
  };
}

// ---------- IP 规范化与私网判定 ----------

/** 把 IPv4 的各种写法（十进制整数、0x 十六进制、0 开头八进制、点分各段异进制）统一成 32 位整数；解析不了返回 null。 */
export function parseIpv4Literal(host: string): number | null {
  const h = host.trim().toLowerCase();
  if (!/^[0-9a-fx.]+$/.test(h)) return null;
  const parts = h.split(".");
  if (parts.length === 1) {
    // 纯整数：十进制、0x 十六进制、0 开头八进制
    const n = parts[0];
    let value: number;
    if (/^0x[0-9a-f]+$/.test(n)) value = parseInt(n.slice(2), 16);
    else if (/^0[0-7]+$/.test(n)) value = parseInt(n.slice(1), 8);
    else if (/^\d+$/.test(n)) value = parseInt(n, 10);
    else return null;
    return Number.isFinite(value) && value >= 0 && value <= 0xffffffff ? value : null;
  }
  if (parts.length !== 4) return null;
  let out = 0;
  for (const part of parts) {
    let value: number;
    if (/^0x[0-9a-f]+$/.test(part)) value = parseInt(part.slice(2), 16);
    else if (/^0[0-7]+$/.test(part)) value = parseInt(part.slice(1), 8);
    else if (/^\d+$/.test(part)) value = parseInt(part, 10);
    else return null;
    if (!Number.isFinite(value) || value < 0 || value > 255) return null;
    out = (out << 8) | value;
  }
  return out >>> 0;
}

/** 展开 IPv6（含 :: 压缩），返回 8 组 16 位整数；解析不了返回 null。 */
function parseIpv6Literal(host: string): number[] | null {
  let h = host.trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  // IPv4-mapped / IPv4-compatible 尾段先转成两组 16 位
  let v4: number | null = null;
  const lastColon = h.lastIndexOf(":");
  const tail = h.slice(lastColon + 1);
  if (tail.includes(".")) {
    v4 = parseIpv4Literal(tail);
    if (v4 === null) return null;
    h = h.slice(0, lastColon + 1) + `${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const groups = h.split("::");
  if (groups.length > 2) return null;
  const parseGroup = (s: string): number[] | null => {
    if (s === "") return [];
    const items = s.split(":");
    const out: number[] = [];
    for (const item of items) {
      if (!/^[0-9a-f]{1,4}$/.test(item)) return null;
      out.push(parseInt(item, 16));
    }
    return out;
  };
  const head = parseGroup(groups[0]!);
  if (head === null) return null;
  const tailGroups = groups.length === 2 ? parseGroup(groups[1]!) : null;
  if (tailGroups === null) return null;
  const fill = 8 - head.length - tailGroups.length;
  if (fill < 0 || (groups.length === 1 && fill !== 0)) return null;
  const all = [...head, ...new Array(fill).fill(0), ...tailGroups];
  return all.length === 8 ? all : null;
}

/** 判断 32 位 IPv4（主机序整数）是否私网/保留段。 */
export function isPrivateIpv4(value: number): boolean {
  const a = (value >>> 24) & 0xff;
  const b = (value >>> 16) & 0xff;
  if (a === 0 || a === 10 || a === 127) return true; // 0/8、10/8、127/8
  if (a === 169 && b === 254) return true; // 链路本地
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
  if (a === 192 && b === 168) return true; // 192.168/16
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  if (a === 192 && b === 0 && ((value >>> 8) & 0xff) === 2) return true; // 192.0.2/24 测试段
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18/15 基准测试段
  return false;
}

/** 判断一个已解析的 IP 字符串（IPv4 或 IPv6）是否私网/本机。 */
export function isPrivateIp(ip: string): boolean {
  const h = ip.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (h.includes(":")) {
    const groups = parseIpv6Literal(h);
    if (!groups) return true; // 解析不了的 IPv6 一律当私网挡掉
    const zero = groups.every((g) => g === 0);
    if (zero) return true; // :: 未指定
    if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true; // ::1
    // IPv4-mapped / IPv4-compatible：按内嵌 IPv4 判
    const mapped = groups.slice(5).every((g) => g !== undefined);
    if (groups.slice(0, 5).every((g) => g === 0) && (groups[5] === 0 || groups[5] === 0xffff)) {
      const value = ((groups[6]! << 16) | groups[7]!) >>> 0;
      if (isPrivateIpv4(value)) return true;
    }
    void mapped;
    const first = groups[0]!;
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 唯一本地
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 链路本地
    return false;
  }
  const value = parseIpv4Literal(h);
  if (value === null) return true; // 解析不了的 IPv4 一律当私网挡掉
  return isPrivateIpv4(value);
}

/** 源站地址的 SSRF 校验结果。 */
export type TargetCheck = { ok: true; url: string } | { ok: false; error: string };

/** 解析 URL 并做基本协议校验（不做 DNS）。 */
export function validateProxyTarget(raw: string): TargetCheck {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, error: "网址格式不对" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { ok: false, error: "只接受 http 或 https" };
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return { ok: false, error: "不接受内网地址" };
  }
  if (host.includes(":") || /^\d/.test(host)) {
    // 字面 IP（含十进制/十六进制/八进制/IPv4-mapped IPv6 等非常规写法）：规范化后判定
    if (isPrivateIp(host)) return { ok: false, error: "不接受内网地址" };
  }
  return { ok: true, url: parsed.toString() };
}

/**
 * 在静态校验（validateProxyTarget）之上，再把域名走真实 DNS 解析成 IP 逐个判定：
 * 解析到私网地址也拒绝（防 DNS rebinding）。字面 IP 在静态校验里已规范化判定。
 */
export async function assertPublicUrl(raw: string): Promise<TargetCheck> {
  const base = validateProxyTarget(raw);
  if (!base.ok) return base;
  const parsed = new URL(base.url);
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host.includes(":") || /^\d/.test(host)) {
    // 字面 IP：静态校验已判过，直接放行
    return { ok: true, url: base.url };
  }
  let addresses: { address: string }[];
  try {
    addresses = await lookup(host, { all: true, verbatim: true });
  } catch {
    return { ok: false, error: "域名解析失败" };
  }
  if (addresses.length === 0) return { ok: false, error: "域名解析失败" };
  for (const { address } of addresses) {
    if (isPrivateIp(address)) return { ok: false, error: "不接受内网地址" };
  }
  return { ok: true, url: base.url };
}

/** 从响应体流式读入，超过 maxBytes 就中断并返回 null（不缓存也不透传）。 */
async function readBodyLimited(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** 带逐跳 SSRF 校验的回源：重定向改 manual，每一跳（含 DNS 解析）都重新校验。 */
async function fetchFromOrigin(url: string, fetchImpl: typeof fetch): Promise<ImageFetchResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), IMAGE_FETCH_TIMEOUT_MS);
  try {
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const check = await assertPublicUrl(current);
      if (!check.ok) return { ok: false, status: 400, error: check.error };
      const response = await fetchImpl(check.url, {
        signal: controller.signal,
        redirect: "manual",
        headers: upstreamHeaders(current),
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location) return { ok: false, status: 502, error: "源站重定向缺少目标" };
        try {
          current = new URL(location, current).toString();
        } catch {
          return { ok: false, status: 502, error: "源站重定向目标无效" };
        }
        continue;
      }
      const contentType = response.headers.get("content-type") ?? undefined;
      if (!response.ok) {
        return { ok: false, status: response.status, error: `源站返回 ${response.status}` };
      }
      const type = contentType ?? "";
      if (type && !type.startsWith("image/")) {
        return { ok: false, status: 415, error: `源站返回的不是图片（${type}）` };
      }
      const body = await readBodyLimited(response, IMAGE_FETCH_MAX_BYTES);
      if (body === null) {
        return { ok: false, status: 413, error: `源站响应超过 ${Math.floor(IMAGE_FETCH_MAX_BYTES / 1024 / 1024)}MB 上限` };
      }
      return { ok: true, status: response.status, contentType, body, fromCache: false };
    }
    return { ok: false, status: 508, error: "重定向次数过多" };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") return { ok: false, status: 504, error: "源站超时" };
    return { ok: false, status: 502, error: error instanceof Error ? error.message : "拉图失败" };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 动态卡片外链图的代理取图：内存 LRU 缓存（不写磁盘），缓存未命中时带浏览器头回源。
 * 同一 URL 的并发首次请求会合并成一次回源（in-flight 去重）。
 * @param cache 本进程共享的图片缓存（启动即空，重启即清）。
 */
export async function proxyFeedImage(
  url: string,
  cache: LRUCache<string, { body: Uint8Array; contentType?: string }>,
  fetchImpl: typeof fetch = fetch,
): Promise<ImageFetchResult> {
  const hit = cache.get(url);
  if (hit) return { ok: true, status: 200, contentType: hit.contentType, body: hit.body, fromCache: true };
  // in-flight 合并：同一 URL 并发首拉只回源一次，其余请求共享同一个 Promise
  const pending = inFlight.get(url);
  if (pending) return pending;
  const task = (async () => {
    const result = await fetchFromOrigin(url, fetchImpl);
    if (result.ok && result.body.byteLength <= IMAGE_CACHE_MAX_BYTES) {
      cache.set(url, { body: result.body, contentType: result.contentType });
    }
    return result;
  })();
  inFlight.set(url, task);
  try {
    return await task;
  } finally {
    inFlight.delete(url);
  }
}
const inFlight = new Map<string, Promise<ImageFetchResult>>();

/**
 * 校验代理目标：只接受 http/https，拒绝私网/本机地址（SSRF 防护，含 DNS 解析与 IP 规范化）。
 * 返回 { ok: false, error } 表示不通过。
 * @deprecated 兼容旧签名：仅做静态校验；端点实际走 assertPublicUrl。
 */
export function validateProxyTargetLegacy(raw: string): { url: string } | { error: string } {
  const result = validateProxyTarget(raw);
  return result.ok ? { url: result.url } : { error: result.error };
}
