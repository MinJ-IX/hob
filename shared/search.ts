export const SEARCH_PROVIDERS = ["searxng", "exa", "tavily", "brave", "serper", "jina", "firecrawl", "perplexity", "youcom", "ollama", "openai", "deepseek", "webrouter"] as const;
export type BuiltinSearchProviderName = typeof SEARCH_PROVIDERS[number];
export const CUSTOM_SEARCH_PREFIX = "custom:";
export type CustomSearchProviderName = `${typeof CUSTOM_SEARCH_PREFIX}${string}`;
export type SearchProviderName = BuiltinSearchProviderName | CustomSearchProviderName;
/** 自定义服务商：name 形如 custom:<标识>，地址、请求与响应字段都由用户填写。 */
export function isCustomSearchProvider(name: string): name is CustomSearchProviderName {
  return new RegExp(`^${CUSTOM_SEARCH_PREFIX}[A-Za-z0-9_-]+$`).test(name);
}
/** 不用 API Key 的服务商：不接受、不保存它们的 Key。 */
export const KEYLESS_SEARCH_PROVIDERS: readonly BuiltinSearchProviderName[] = ["webrouter"];
export const KEYED_SEARCH_PROVIDERS = SEARCH_PROVIDERS.filter((name) => !KEYLESS_SEARCH_PROVIDERS.includes(name));
export const DEFAULT_OPENAI_SEARCH_BASE_URL = "https://api.openai.com/v1";
export const DEFAULT_OPENAI_SEARCH_MODEL = "gpt-4.1-mini";
export const DEFAULT_CUSTOM_SEARCH_BODY = '{"query":"{query}","count":{count}}';
export interface SearchProviderSetting {
  name: SearchProviderName;
  enabled: boolean;
  baseUrl?: string;
  /** 仅 openai：复用「设置 → 服务商」中的 provider id；为空表示使用本页独立配置 */
  providerId?: string;
  /** 仅 openai：调用 Responses API 的模型名；为空时使用默认轻量模型 */
  model?: string;
  /** 仅自定义服务商：显示名称 */
  label?: string;
  /** 仅自定义服务商：请求方式，默认 GET；服务地址可用 {query}、{count} 占位 */
  method?: "GET" | "POST";
  /** 仅自定义服务商：POST 请求体模板（JSON），可用 {query}、{count} 占位 */
  body?: string;
  /** 仅自定义服务商：API Key 放在哪个请求头，默认 Authorization */
  apiKeyHeader?: string;
  /** 仅自定义服务商：Key 前缀，默认 Authorization 用 "Bearer "，其他请求头留空 */
  apiKeyPrefix?: string;
  /** 仅自定义服务商：结果数组在响应 JSON 里的路径（点号分隔），留空时自动识别 */
  responsePath?: string;
  /** 仅自定义服务商：每条结果里标题字段的路径，默认 title */
  titlePath?: string;
  /** 仅自定义服务商：每条结果里链接字段的路径，默认 url */
  urlPath?: string;
  /** 仅自定义服务商：每条结果里摘要字段的路径，默认 snippet */
  snippetPath?: string;
}
export type SearchSettings = SearchProviderSetting[];
export interface SearchProviderView extends SearchProviderSetting {
  keyConfigured: boolean;
  resolvedProviderMissing?: boolean;
  standaloneKeyConfigured?: boolean;
}
export interface SearchView {
  providers: SearchProviderView[];
  /** 管理员提供的联网搜索，没有自己启用的就用它：数次数的才有 used，没有 perDay 是不限 */
  given?: { used?: number; perDay?: number };
}

export function defaultSearch(): SearchSettings {
  return SEARCH_PROVIDERS.map((name) => ({ name, enabled: false }));
}

export function normalizeSearch(raw: unknown): SearchSettings {
  const entries = Array.isArray(raw) ? raw : [];
  const result: SearchSettings = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const name = (entry as { name?: unknown }).name;
    if (typeof name !== "string") continue;
    if (!SEARCH_PROVIDERS.includes(name as BuiltinSearchProviderName) && !isCustomSearchProvider(name)) continue;
    if (result.some((p) => p.name === name)) continue;
    const text = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value.trim() : undefined;
    const base: SearchProviderSetting = {
      name: name as SearchProviderName,
      enabled: entry.enabled === true,
      ...(text(entry.baseUrl) ? { baseUrl: text(entry.baseUrl) } : {}),
    };
    if (name === "openai") {
      if (text(entry.providerId)) base.providerId = text(entry.providerId);
      if (text(entry.model)) base.model = text(entry.model);
    }
    if (isCustomSearchProvider(name)) {
      if (text(entry.label)) base.label = text(entry.label);
      if (entry.method === "POST") base.method = "POST";
      if (text(entry.body)) base.body = text(entry.body);
      if (text(entry.apiKeyHeader)) base.apiKeyHeader = text(entry.apiKeyHeader);
      if (typeof entry.apiKeyPrefix === "string") base.apiKeyPrefix = entry.apiKeyPrefix;
      if (text(entry.responsePath)) base.responsePath = text(entry.responsePath);
      if (text(entry.titlePath)) base.titlePath = text(entry.titlePath);
      if (text(entry.urlPath)) base.urlPath = text(entry.urlPath);
      if (text(entry.snippetPath)) base.snippetPath = text(entry.snippetPath);
    }
    result.push(base);
  }
  return [...result, ...defaultSearch().filter((p) => !result.some((entry) => entry.name === p.name))];
}
