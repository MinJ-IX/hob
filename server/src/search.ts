import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createSearchProvider } from "@juicesharp/rpiv-web-tools/providers/factory.ts";
import { GitHubInterceptor } from "@juicesharp/rpiv-web-tools/providers/interceptors/github.ts";
import { join, resolve } from "node:path";
import { isCustomSearchProvider, type SearchSettings, type SearchProviderSetting } from "../../shared/search.ts";
import { provided as givenBy } from "../../shared/service.ts";
import type { ProviderSettings } from "../../shared/types.ts";
import type { ProxyEnvironmentSettings } from "./network-proxy.ts";
import { createOpenAISearchProvider } from "./openai-search.ts";
import { createDeepSeekSearchProvider } from "./deepseek-search.ts";
import { inContainers } from "./sandbox/workspace.ts";
import { fetchPage } from "./page-text.ts";
import { createWebRouterSearchProvider } from "./webrouter-search.ts";
import { createCustomSearchProvider } from "./custom-search.ts";
import { readSecrets } from "./secrets.ts";

export type SearchClient = ReturnType<typeof createSearchProvider>;
type Factory = (name: string, credentials: { apiKey?: string; baseUrl?: string }) => SearchClient;

function safeError(error: unknown, keys: string[]): string {
  let message = error instanceof Error ? error.message : String(error);
  for (const key of keys.filter(Boolean)) message = message.split(key).join("[已隐藏]");
  return message;
}

export interface SearchResult {
  providers: string[];
  errors: { provider: string; error: string }[];
  /** sources 是哪几家搜到的；管理员提供的不说 */
  results: { title: string; url: string; snippet: string; sources?: string[] }[];
}

/** 管理员提供的联网搜索（auth/shared-search.ts）：自己一家都没启用、或者启用的都失败时用它。拿到 home 就能问，和 userDb(home) 一个用法。 */
export interface GivenSearch {
  available: () => boolean;
  /** 数次数的才有：今天用了几次，没有 perDay 是不限 */
  today?: () => Promise<{ used: number; perDay?: number }>;
  search: (query: string, depth: "fast" | "deep", max: number) => Promise<SearchResult>;
}
const given = new Map<string, GivenSearch>();
export function shareSearch(home: string, search: GivenSearch | undefined): void {
  if (search) given.set(resolve(home), search); else given.delete(resolve(home));
}
export const givenSearch = (home: string): GivenSearch | undefined => {
  const search = given.get(resolve(home));
  return search?.available() ? search : undefined;
};
/** 能不能联网搜索：自己启用了服务商，或者有管理员提供的。 */
export const canSearch = (home: string, settings: SearchSettings): boolean => settings.some((provider) => provider.enabled) || Boolean(givenSearch(home));

export class WebSearch {
  constructor(
    readonly home: string,
    readonly settings: () => SearchSettings,
    readonly factory: Factory = createSearchProvider,
    readonly keyOverrides: Record<string, string> = {},
    readonly modelProviders: () => ProviderSettings[] = () => [],
    /** 「设置 → 通用」的代理；只有通过子进程运行的 webrouter 需要它。 */
    readonly proxySettings: () => ProxyEnvironmentSettings | undefined = () => undefined,
  ) {}
  private keys() { return { ...readSecrets(this.home), ...this.keyOverrides }; }
  private client(provider: SearchProviderSetting, keys: Record<string, string>, depth: "fast" | "deep" = "fast"): SearchClient {
    if (provider.name === "openai" && this.factory === createSearchProvider) {
      return createOpenAISearchProvider(provider, this.modelProviders(), keys, depth) as SearchClient;
    }
    if (provider.name === "deepseek" && this.factory === createSearchProvider) {
      return createDeepSeekSearchProvider(keys["search:deepseek"]) as SearchClient;
    }
    if (provider.name === "webrouter" && this.factory === createSearchProvider) {
      return createWebRouterSearchProvider(this.home, this.proxySettings()) as unknown as SearchClient;
    }
    if (isCustomSearchProvider(provider.name) && this.factory === createSearchProvider) {
      return createCustomSearchProvider(provider, keys[`search:${provider.name}`]) as unknown as SearchClient;
    }
    return this.factory(provider.name, { apiKey: keys[`search:${provider.name}`], baseUrl: provider.baseUrl });
  }
  async search(query: string, depth: "fast" | "deep" = "fast", max = 8): Promise<SearchResult> {
    if (!query.trim()) throw new Error("搜索词不能为空。");
    const providers = this.settings().filter((p) => p.enabled);
    const count = Number.isFinite(max) ? Math.max(1, Math.min(20, Math.floor(max))) : 8;
    const provided = givenSearch(this.home);
    if (!providers.length) {
      if (provided) return provided.search(query, depth, count);
      throw new Error("未启用联网搜索服务商。");
    }
    const keys = this.keys();
    const errors: { provider: string; error: string }[] = [];
    const used: string[] = [];
    const merged = new Map<string, { title: string; url: string; snippet: string; sources: string[] }>();
    const run = async (p: SearchProviderSetting) => {
      try {
        // webrouter 首次运行时 uvx 要先下载，给它多一点时间。
        const timeoutMs = p.name === "openai" ? (depth === "deep" ? 45_000 : 30_000) : p.name === "webrouter" ? 30_000 : 15_000;
        const response = await this.client(p, keys, depth).search(query, count, AbortSignal.timeout(timeoutMs));
        return { p, response };
      } catch (error) { return { p, error: safeError(error, Object.values(keys)) }; }
    };
    const collect = (entry: Awaited<ReturnType<typeof run>>) => {
      if (entry.error !== undefined) { errors.push({ provider: entry.p.name, error: entry.error }); return false; }
      used.push(entry.p.name);
      for (const item of entry.response!.results) {
        if (!item.url) continue;
        const old = merged.get(item.url);
        if (old) {
          old.sources.push(entry.p.name);
          if (item.snippet.length > old.snippet.length) { old.snippet = item.snippet; old.title = item.title; }
        } else merged.set(item.url, { ...item, sources: [entry.p.name] });
      }
      return true;
    };
    if (depth === "deep") (await Promise.all(providers.map(run))).forEach(collect);
    else for (const provider of providers) if (collect(await run(provider))) break;
    if (!used.length && provided) {
      try {
        const found = await provided.search(query, depth, count);
        return { ...found, errors: [...errors, ...found.errors] };
      } catch (error) { errors.push({ provider: givenBy(), error: safeError(error, Object.values(keys)) }); }
    }
    if (!used.length) throw new Error(`联网搜索失败：${errors.map((e) => `${e.provider}: ${e.error}`).join("；")}`);
    return { providers: used, errors, results: [...merged.values()].slice(0, count) };
  }
  async fetch(url: string, raw = false) {
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw new Error("网址无效。"); }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("仅支持 http 和 https 网址。");
    if (!parsed.hostname) throw new Error("网址无效。");
    if (parsed.username || parsed.password) throw new Error("网页抓取不支持包含用户名或密码的网址。");
    const keys = this.keys();
    const signal = AbortSignal.timeout(15_000);
    try {
      // 它把仓库下到 Hob 这边再读，README 是个链接也照着读，指到哪读到哪。服务器版不用它：读网页，助手要整个仓库就在沙箱里自己下
      const remote = inContainers();
      if (remote) url = url.replace(/^https?:\/\/(?:www\.)?github\.com\/([^/]+\/[^/]+)\/blob\//i, "https://raw.githubusercontent.com/$1/");
      let result = remote ? null : await new GitHubInterceptor({ enabled: true, clonePath: join(this.home, "cache", "github") }).intercept(url, { raw, signal });
      if (!result) {
        const native = this.settings().find((p) => p.enabled && ["deepseek", "exa", "tavily", "jina", "firecrawl"].includes(p.name));
        const client = native ? this.client(native, keys) : undefined;
        result = client && "fetch" in client && typeof client.fetch === "function"
          ? await client.fetch(url, raw, signal)
          : await fetchPage(url, raw, signal);
      }
      if (!result) throw new Error("网页抓取未返回内容。");
      return { ...result, text: result.text.slice(0, 40_000), truncated: result.text.length > 40_000 };
    } catch (error) { throw new Error(safeError(error, Object.values(keys))); }
  }
}

/** 工具执行结果统一成模型看的文字：成功是 JSON，失败是原因。 */
function toolOutput(run: () => Promise<unknown>) {
  return async () => {
    try { return { content: [{ type: "text" as const, text: JSON.stringify(await run()) }], details: undefined }; }
    catch (error) { return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], details: undefined, isError: true }; }
  };
}

/** 只读网页的工具：动态的判断会话也会用，不要求先启用搜索服务商。 */
export function webFetchTool(service: WebSearch): ToolDefinition<any, any> {
  return {
    name: "web_fetch",
    label: "读取网页",
    description: "读取网页正文，最多返回 40000 字符。",
    parameters: Type.Object({ url: Type.String(), raw: Type.Optional(Type.Boolean()) }),
    execute: async (_id: string, p: any) => {
      const output = toolOutput(() => service.fetch(p.url, p.raw));
      return output();
    },
  };
}

export function searchTools(
  home: string,
  settings: () => SearchSettings,
  modelProviders: () => ProviderSettings[] = () => [],
  proxySettings: () => ProxyEnvironmentSettings | undefined = () => undefined,
): ToolDefinition<any, any>[] {
  if (!canSearch(home, settings())) return [];
  const service = new WebSearch(home, settings, undefined, {}, modelProviders, proxySettings);
  return [
    { name: "web_search", label: "联网搜索", description: "搜索互联网，返回结果、来源和服务商错误。", parameters: Type.Object({ query: Type.String(), depth: Type.Optional(Type.Union([Type.Literal("fast"), Type.Literal("deep")])), max: Type.Optional(Type.Number()) }), execute: async (_id, p: any) => toolOutput(() => service.search(p.query, p.depth, p.max))() },
    webFetchTool(service),
  ];
}
