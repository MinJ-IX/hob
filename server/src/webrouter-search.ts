import { tmpdir } from "node:os";
import { proxyEnvironment, type ProxyEnvironmentSettings } from "./network-proxy.ts";
import { runInSandbox } from "./sandbox/index.ts";
import { inContainers } from "./sandbox/workspace.ts";

/**
 * 免 Key 的联网搜索：通过 uvx 运行 WebRouter（https://github.com/Nimbleway/webrouter）的命令行。
 * 子进程只拿到下面白名单里的环境变量，用户环境里的 API Key 不会传进去。
 * 查询先发给 Nimble，失败或没有结果时换 WebRouter 顺序里的下一个免 Key 后端。
 */
// 版本钉死：uvx 每次都装同一个审过的版本，不跟着上游发新版走；升级前先重新审查上游包。
export const WEBROUTER_PACKAGE = "webrouter==0.19.0";
const MAX_QUERY_CHARS = 2000;
const ENV_ALLOWLIST = [
  "PATH", "HOME", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "SYSTEMROOT",
  // Windows：uv 在这里找缓存和托管的 Python。
  "LOCALAPPDATA", "APPDATA", "USERPROFILE",
  "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy",
  "NO_PROXY", "no_proxy", "SSL_CERT_FILE",
  // Docker 镜像把 uv 的缓存和 Python 放在 /data 下。
  "UV_CACHE_DIR", "UV_PYTHON_INSTALL_DIR",
];

// 报错会进到对话里，所以不带命令行的 stderr 或 error.message：两者都可能带出搜索词或后端的响应。
export const WEBROUTER_ERRORS = {
  missingUv: "WebRouter 需要 uv（uvx）：安装方法见 https://docs.astral.sh/uv/",
  timeout: "WebRouter 搜索超时。",
  failed: "WebRouter 搜索失败：请确认 uv 能下载 webrouter，且网络可用。",
  invalidOutput: "WebRouter 返回的内容无法解析。",
} as const;

export interface WebRouterResultItem { title: string; url: string; snippet: string }

type ExecFile = (
  file: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; maxBuffer: number; windowsHide: boolean; signal?: AbortSignal },
  callback: (error: (Error & { code?: unknown }) | null, stdout: string) => void,
) => unknown;

export function webRouterEnv(
  source: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  if (platform !== "win32") {
    for (const name of ENV_ALLOWLIST) if (source[name] !== undefined) env[name] = source[name];
    return env;
  }
  // Windows 的变量名不分大小写，但 proxyEnvironment 返回普通对象，会保留 Path、SystemRoot、Https_Proxy 这样的写法。
  // 所以按大小写不敏感匹配，每个变量只传一份。完全同名的优先：「通用」里设置的 HTTPS_PROXY 会盖过继承来的 Https_Proxy。
  for (const name of new Set(ENV_ALLOWLIST.map((n) => n.toUpperCase()))) {
    const key = [name, name.toLowerCase()].find((k) => source[k] !== undefined)
      ?? Object.keys(source).find((k) => k.toUpperCase() === name && source[k] !== undefined);
    if (key !== undefined) env[name] = source[key];
  }
  return env;
}

export function webRouterArgs(query: string, maxResults: number): string[] {
  return [
    "--python", ">=3.11", "--from", WEBROUTER_PACKAGE,
    "webrouter", "search", "-n", String(maxResults), "--no-data-apis",
    "--", query,
  ];
}

export function parseWebRouterOutput(stdout: string, maxResults: number): WebRouterResultItem[] {
  const data = JSON.parse(stdout) as { results?: unknown };
  if (!data || !Array.isArray(data.results)) throw new Error("invalid output");
  const items: WebRouterResultItem[] = [];
  for (const raw of data.results) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    if (typeof entry.url !== "string" || !/^https?:\/\//i.test(entry.url)) continue;
    const snippet = [entry.description, entry.content].find((v) => typeof v === "string" && v.trim()) as string | undefined;
    items.push({ title: typeof entry.title === "string" && entry.title.trim() ? entry.title.trim() : entry.url, url: entry.url, snippet: snippet?.trim() ?? "" });
    if (items.length >= maxResults) break;
  }
  return items;
}

export class WebRouterSearchProvider {
  readonly name = "webrouter";
  readonly label = "WebRouter";
  readonly envVar = "";

  constructor(
    private readonly execFile: ExecFile,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly proxy: ProxyEnvironmentSettings = { proxy: "", noProxy: "" },
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  search(query: string, maxResults = 8, signal?: AbortSignal): Promise<{ query: string; results: WebRouterResultItem[] }> {
    const trimmed = query.trim();
    if (!trimmed) return Promise.reject(new Error("搜索词不能为空。"));
    const clipped = Array.from(trimmed).slice(0, MAX_QUERY_CHARS).join("");
    const count = Number.isFinite(maxResults) ? Math.max(1, Math.min(20, Math.floor(maxResults))) : 8;
    return new Promise((resolve, reject) => {
      this.execFile(
        "uvx",
        webRouterArgs(clipped, count),
        // 在临时目录里运行，不在 Hob 或项目目录：子进程旁边不会有 .env 文件。
        { cwd: tmpdir(), env: webRouterEnv(proxyEnvironment(this.env, this.proxy), this.platform), maxBuffer: 4 * 1024 * 1024, windowsHide: true, ...(signal ? { signal } : {}) },
        (error, stdout) => {
          if (error) {
            if (error.code === "ENOENT") reject(new Error(WEBROUTER_ERRORS.missingUv));
            else if (error.name === "AbortError" || signal?.aborted) reject(new Error(WEBROUTER_ERRORS.timeout));
            else reject(new Error(WEBROUTER_ERRORS.failed));
            return;
          }
          try { resolve({ query: clipped, results: parseWebRouterOutput(stdout, count) }); }
          catch { reject(new Error(WEBROUTER_ERRORS.invalidOutput)); }
        },
      );
    });
  }
}

/** 单机在本机跑；服务器版在这个用户的沙箱里下载和运行，那里有自己的 PATH 和上网的代理，本机的变量不带进去。 */
const runFor = (home: string): ExecFile => (file, args, { cwd, env, maxBuffer, signal }, callback) => {
  runInSandbox(home, file, args, { cwd, env: inContainers() ? {} : env, timeoutMs: 60_000, maxBytes: maxBuffer, ...(signal ? { signal } : {}) })
    .then(({ stdout }) => callback(null, stdout.toString("utf8")), (error: Error) => callback(error, ""));
};

/** proxy 是「设置 → 通用」里的代理：和 Hob 启动的其他子进程一样，先加上代理变量，再按白名单过滤。 */
export function createWebRouterSearchProvider(home: string, proxy?: ProxyEnvironmentSettings): WebRouterSearchProvider {
  return new WebRouterSearchProvider(runFor(home), process.env, proxy);
}
