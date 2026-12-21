import { DEFAULT_CUSTOM_SEARCH_BODY, type SearchProviderSetting } from "../../shared/search.ts";

export interface CustomSearchResultItem {
  title: string;
  url: string;
  snippet: string;
}

type Json = unknown;

function isObject(value: Json): value is Record<string, Json> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function readPath(value: Json, path: string): Json {
  let current: Json = value;
  for (const part of path.replace(/^\$\.?/, "").split(".").map((item) => item.trim()).filter(Boolean)) {
    if (Array.isArray(current)) current = current[Number(part)];
    else if (isObject(current)) current = current[part];
    else return undefined;
    if (current === undefined) return undefined;
  }
  return current;
}

function normalizeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/** 没填结果路径时，在响应 JSON 里找第一个带链接字段的对象数组。 */
function findResultArray(value: Json, depth = 0): Json[] | undefined {
  if (depth > 5) return undefined;
  if (Array.isArray(value)) {
    const first = value.find((item) => isObject(item));
    if (first && isObject(first) && ["url", "link", "href"].some((key) => typeof first[key] === "string")) return value;
    for (const item of value) {
      const found = findResultArray(item, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  if (!isObject(value)) return undefined;
  for (const key of ["results", "items", "data", "organic", "web", "hits", "search_results"]) {
    if (key in value) {
      const found = findResultArray(value[key], depth + 1);
      if (found) return found;
    }
  }
  for (const child of Object.values(value)) {
    const found = findResultArray(child, depth + 1);
    if (found) return found;
  }
  return undefined;
}

function textField(item: Json, path: string | undefined, fallbacks: string[]): string {
  if (path) {
    const value = readPath(item, path);
    return typeof value === "string" ? value.trim() : "";
  }
  for (const key of fallbacks) {
    const value = isObject(item) ? item[key] : undefined;
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

export function parseCustomSearchResults(data: Json, provider: SearchProviderSetting, maxResults: number): CustomSearchResultItem[] {
  const limit = Math.max(1, maxResults);
  const explicit = provider.responsePath?.trim();
  const raw = explicit ? readPath(data, explicit) : findResultArray(data);
  if (explicit && raw === undefined) throw new Error(`自定义搜索响应里找不到 ${explicit}。`);
  if (raw !== undefined && !Array.isArray(raw)) throw new Error(`自定义搜索响应里的 ${explicit} 不是数组。`);
  const list = Array.isArray(raw) ? raw : [];
  const items = new Map<string, CustomSearchResultItem>();
  for (const entry of list) {
    if (!isObject(entry)) continue;
    const url = normalizeHttpUrl(textField(entry, provider.urlPath?.trim(), ["url", "link", "href"]));
    if (!url || items.has(url)) continue;
    const title = textField(entry, provider.titlePath?.trim(), ["title", "name"]) || new URL(url).hostname;
    const snippet = textField(entry, provider.snippetPath?.trim(), ["snippet", "content", "description", "summary", "text"]);
    items.set(url, { title, url, snippet });
    if (items.size >= limit) break;
  }
  return [...items.values()];
}

function jsonEscaped(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}

const FORBIDDEN_API_KEY_HEADERS = new Set(["host", "content-length", "content-type", "connection", "transfer-encoding", "upgrade", "expect", "cookie", "accept"]);

/** API Key 请求头只能用普通自定义头名，不能拿 Host、Content-Type 之类协议头来放 Key。 */
export function checkApiKeyHeader(header: string): void {
  if (!/^[A-Za-z0-9-]+$/.test(header)) throw new Error("API Key 请求头名称无效，只能包含字母、数字和连字符。");
  if (FORBIDDEN_API_KEY_HEADERS.has(header.toLowerCase())) throw new Error(`API Key 请求头不能使用 ${header}。`);
}

function fillTemplate(template: string, query: string, count: number, escape: (value: string) => string): string {
  // 单次扫描替换，搜索词里带 {count} 之类字样也不会被二次改写
  return template.replace(/\{(query|count)\}/g, (_, key: string) => (key === "query" ? escape(query) : String(count)));
}

function errorDetail(rawText: string, apiKey: string): string {
  let detail = "";
  const trimmed = rawText.trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as { error?: { message?: unknown }; message?: unknown };
      const message = parsed?.error?.message ?? parsed?.message;
      if (typeof message === "string") detail = message.trim();
    } catch {
      detail = trimmed;
    }
  }
  if (detail && apiKey) detail = detail.split(apiKey).join("[已隐藏]");
  return detail.slice(0, 200);
}

export function buildCustomSearchRequest(provider: SearchProviderSetting, apiKey: string, query: string, count: number): { url: string; init: RequestInit } {
  const endpoint = provider.baseUrl?.trim();
  if (!endpoint) throw new Error("自定义搜索服务商未填写服务地址。");
  const method = provider.method === "POST" ? "POST" : "GET";
  const url = fillTemplate(endpoint, query, count, encodeURIComponent);
  const parsed = normalizeHttpUrl(url);
  if (!parsed) throw new Error("自定义搜索服务地址无效，仅支持 http 和 https。");
  if (method === "GET" && !endpoint.includes("{query}")) throw new Error("自定义搜索服务地址需要包含 {query} 占位符。");
  const headers: Record<string, string> = { Accept: "application/json" };
  let body: string | undefined;
  if (method === "POST") {
    const template = provider.body?.trim() || DEFAULT_CUSTOM_SEARCH_BODY;
    if (!template.includes("{query}") && !endpoint.includes("{query}")) throw new Error("自定义搜索的请求体或服务地址需要包含 {query} 占位符。");
    body = fillTemplate(template, query, count, jsonEscaped);
    try { JSON.parse(body); } catch { throw new Error("自定义搜索请求体不是有效的 JSON。"); }
    headers["Content-Type"] = "application/json";
  }
  if (apiKey) {
    const header = provider.apiKeyHeader?.trim() || "Authorization";
    checkApiKeyHeader(header);
    const prefix = provider.apiKeyPrefix !== undefined ? provider.apiKeyPrefix : header.toLowerCase() === "authorization" ? "Bearer " : "";
    headers[header] = `${prefix}${apiKey}`;
  }
  return { url: parsed, init: { method, headers, ...(body !== undefined ? { body } : {}) } };
}

export function createCustomSearchProvider(provider: SearchProviderSetting, apiKey = "") {
  return {
    name: provider.name,
    label: provider.label || "自定义搜索",
    envVar: "",
    async search(query: string, maxResults = 8, signal?: AbortSignal) {
      const trimmed = query.trim();
      if (!trimmed) throw new Error("搜索词不能为空。");
      const count = Number.isFinite(maxResults) ? Math.max(1, Math.min(20, Math.floor(maxResults))) : 8;
      const { url, init } = buildCustomSearchRequest(provider, apiKey, trimmed, count);
      const response = await fetch(url, { ...init, ...(signal ? { signal } : {}) });
      const rawText = await response.text();
      if (!response.ok) {
        const detail = errorDetail(rawText, apiKey);
        throw new Error(`自定义搜索返回 HTTP ${response.status}${detail ? `（${detail}）` : ""}`);
      }
      let data: Json;
      try { data = JSON.parse(rawText); } catch { throw new Error("自定义搜索响应不是有效的 JSON。"); }
      return { query: trimmed, results: parseCustomSearchResults(data, provider, count) };
    },
  };
}
