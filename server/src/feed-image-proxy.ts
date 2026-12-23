import { LRUCache } from "./lru-cache.ts";

/** 超过这个大小的图不进缓存（照常转发给浏览器，只是下次还要回源）。 */
export const IMAGE_CACHE_MAX_BYTES = 2 * 1024 * 1024;
/** 拉图超时（毫秒）。 */
export const IMAGE_FETCH_TIMEOUT_MS = 10_000;
/** 校验通过后允许透传给浏览器的响应头。 */
const PASS_HEADERS = ["content-type", "content-length", "cache-control", "etag", "last-modified"];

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

/** 去源站拉这张图：成功且不超过缓存上限时写入缓存。 */
async function fetchFromOrigin(url: string, fetchImpl: typeof fetch): Promise<ImageFetchResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), IMAGE_FETCH_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, { signal: controller.signal, redirect: "follow", headers: upstreamHeaders(url) });
    const contentType = response.headers.get("content-type") ?? undefined;
    if (!response.ok) {
      return { ok: false, status: response.status, error: `源站返回 ${response.status}` };
    }
    const type = contentType ?? "";
    if (type && !type.startsWith("image/")) {
      return { ok: false, status: 415, error: `源站返回的不是图片（${type}）` };
    }
    const buffer = new Uint8Array(await response.arrayBuffer());
    return { ok: true, status: response.status, contentType, body: buffer, fromCache: false };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") return { ok: false, status: 504, error: "源站超时" };
    return { ok: false, status: 502, error: error instanceof Error ? error.message : "拉图失败" };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 动态卡片外链图的代理取图：内存 LRU 缓存（不写磁盘），缓存未命中时带浏览器头回源。
 * @param cache 本进程共享的图片缓存（启动即空，重启即清）。
 */
export async function proxyFeedImage(
  url: string,
  cache: LRUCache<string, { body: Uint8Array; contentType?: string }>,
  fetchImpl: typeof fetch = fetch,
): Promise<ImageFetchResult> {
  const hit = cache.get(url);
  if (hit) return { ok: true, status: 200, contentType: hit.contentType, body: hit.body, fromCache: true };
  const result = await fetchFromOrigin(url, fetchImpl);
  if (result.ok && result.body.byteLength <= IMAGE_CACHE_MAX_BYTES) {
    cache.set(url, { body: result.body, contentType: result.contentType });
  }
  return result;
}

/**
 * 校验代理目标：只接受 http/https，拒绝私网/本机地址（SSRF 防护）。
 * 返回 null 表示不通过，error 说明原因。
 */
export function validateProxyTarget(raw: string): { url: string } | { error: string } {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { error: "网址格式不对" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { error: "只接受 http 或 https" };
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") ||
    host === "::1" || host.endsWith(".internal")
  ) {
    return { error: "不接受内网地址" };
  }
  if (/^10\./.test(host) || /^192\.168\./.test(host) || /^127\./.test(host) || /^169\.254\./.test(host)) {
    return { error: "不接受内网地址" };
  }
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return { error: "不接受内网地址" };
  if (/^0\./.test(host) || host === "0.0.0.0") return { error: "不接受内网地址" };
  // IPv6 内网段：fc00::/7（唯一本地）、fe80::/10（链路本地）、::1 已在上面挡掉
  if (host.includes(":")) {
    const v6 = host.toLowerCase();
    if (/^f[cd][0-9a-f]{2}:/.test(v6) || /^fe[89ab][0-9a-f]:/.test(v6) || /^f[cd][0-9a-f]{1,2}$/.test(v6.split(":")[0] ?? "")) {
      return { error: "不接受内网地址" };
    }
  }
  return { url: parsed.toString() };
}
