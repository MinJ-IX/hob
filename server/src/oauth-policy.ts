// 凭据安全边界与订阅 OAuth 准入策略（单一事实来源，供 imports / providers / pi / backup-restore / secrets 共用）。
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { refuseInside } from "./network-proxy.ts";

/** pi-ai 的 OAuth 自动刷新阈值：剩余 ≤ 5 分钟即触发刷新。 */
export const OAUTH_REFRESH_THRESHOLD_MS = 5 * 60 * 1000;

/** 合法毫秒级 OAuth 到期时间戳下限（2000-01-01T00:00:00Z），拒绝 0、负数与秒级时间戳。 */
export const MIN_VALID_OAUTH_EXPIRES_MS = Date.UTC(2000, 0, 1);

/** 超过公元 3000 年的 expires 仅对已识别静态提供商（如 OpenRouter）视为无过期时间哨兵。 */
export const MAX_DISPLAY_EXPIRES_MS = Date.UTC(3000, 0, 1);

/** 引擎 auth.json 统一文件字节上限（pi.ts、imports.ts、backup-restore.ts 共用）。 */
export const MAX_ENGINE_AUTH_BYTES = 256 * 1024;

/** secrets.json 与 settings.json 单独上限。 */
export const MAX_SECRETS_BYTES = 2 * 1024 * 1024;
export const MAX_SETTINGS_BYTES = 2 * 1024 * 1024;

/** 已识别使用远期哨兵（如 Number.MAX_SAFE_INTEGER）的静态 OAuth 提供商。 */
export const STATIC_OAUTH_PROVIDERS: ReadonlySet<string> = new Set([
  "openrouter",
]);

/** 仅支持 OAuth、不支持 API Key 的内置服务商（拒绝在 PUT/导入/恢复/密钥卡中保存无意义 API Key）。 */
export const OAUTH_ONLY_BUILTIN_PROVIDERS: ReadonlySet<string> = new Set([
  "google-ai-ultra",
  "openai-codex",
]);

/**
 * 明确阻断的订阅 OAuth 服务商：即使白名单配置也不可开启。
 * - google-ai-ultra：上游客户端仅获 Google 批准供 pi 使用
 * - anthropic：官方条款限制第三方产品代存/中转 Claude 订阅登录
 */
export const BLOCKED_SUBSCRIPTION_OAUTH_PROVIDERS: ReadonlySet<string> = new Set([
  "google-ai-ultra",
  "anthropic",
]);

/**
 * 默认关闭的订阅类 OAuth 服务商：须逐家核实授权边界后通过白名单显式开启。
 */
export const GATED_SUBSCRIPTION_OAUTH_PROVIDERS: ReadonlySet<string> = new Set([
  "openai",
  "openai-codex",
  "github-copilot",
  "kimi-coding",
  "meta",
  "xai",
]);

/** 非订阅类内置 OAuth 服务商（与订阅 OAuth 区分对待：OpenRouter 为静态凭据，Radius 为企业网关）。 */
export const NON_SUBSCRIPTION_BUILTIN_OAUTH_PROVIDERS: ReadonlySet<string> = new Set([
  "openrouter",
  "radius",
]);

/** 插件/系统保留的服务商 ID，禁止自定义/内置手动配置或导入覆盖。 */
export const RESERVED_PROVIDER_IDS: ReadonlySet<string> = new Set([
  "claude-bridge",
  "hob-shared",
]);

/** 静态保留的服务商 ID 前缀（覆盖 PUT、导入、恢复、加载与发现）。 */
export const RESERVED_PROVIDER_PREFIXES = ["plugin-"] as const;

/** 判定服务商 ID 是否属于静态保留的插件或系统标识。 */
export function isReservedProviderId(id: string): boolean {
  const lower = id.trim().toLowerCase();
  return (
    RESERVED_PROVIDER_IDS.has(lower) ||
    RESERVED_PROVIDER_PREFIXES.some((prefix) => lower.startsWith(prefix))
  );
}

/**
 * 判定一个字符串是否包含 SDK 会识别为阻断订阅 OAuth 身份的令牌特征。
 * 对应 pi-ai `anthropic-messages.js` 的 `isOAuthToken(apiKey) => apiKey.includes("sk-ant-oat")`。
 * 正常的 Anthropic API Key（如 `sk-ant-api03-...`）不受影响。
 */
export function isDisguisedSubscriptionOAuthToken(value: unknown): boolean {
  if (typeof value !== "string") return false;
  return /sk-ant-oat/i.test(value);
}

/**
 * 与 `server/src/boot.ts` `INHERITED_MODEL_ENV` 重叠的 10 个常用服务商环境变量：
 * Hob 启动隔离时会主动清除它们，预览阶段不提供注定失败的勾选授权框，而是提示导入后手动填写。
 */
export const BOOT_STRIPPED_IMPORT_ENV_VARS: ReadonlySet<string> = new Set([
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "DEEPSEEK_API_KEY",
  "OPENROUTER_API_KEY",
  "MISTRAL_API_KEY",
  "GROQ_API_KEY",
  "XAI_API_KEY",
  "KIMI_API_KEY",
]);

/** 判定变量名是否属于启动时已按隔离策略清除的继承环境变量。 */
export function isBootStrippedImportEnvVar(name: string): boolean {
  return BOOT_STRIPPED_IMPORT_ENV_VARS.has(name.trim());
}

/**
 * 导入时允许在用户逐项明确同意后读取的宿主环境变量白名单（不含 boot.ts 已清除的 10 个变量）。
 * 绝不包含 HOB_*、GITHUB_TOKEN、AWS_SECRET_ACCESS_KEY 等宿主敏感变量。
 */
export const ALLOWED_IMPORT_ENV_VARS: ReadonlySet<string> = new Set([
  "ZAI_API_KEY",
  "MOONSHOT_API_KEY",
  "MINIMAX_API_KEY",
  "DASHSCOPE_API_KEY",
  "VOLCENGINE_API_KEY",
  "CEREBRAS_API_KEY",
  "HUGGINGFACE_API_KEY",
  "HF_TOKEN",
  "TOGETHER_API_KEY",
  "PERPLEXITY_API_KEY",
  "COHERE_API_KEY",
  "FIREWORKS_API_KEY",
  "SILICONFLOW_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "CEREBRAS_KEY",
  "VENICE_API_KEY",
  "NOVITA_API_KEY",
  "BAILIAN_API_KEY",
  "ZHIPU_API_KEY",
]);

/** 自定义或模型级覆写不允许使用的协议（Bedrock 拒绝自定义 fetch 且会触发 AWS 隐式凭据链）。 */
export const CUSTOM_UNSUPPORTED_APIS: ReadonlySet<string> = new Set([
  "bedrock-converse-stream",
]);

/** 判定是否为 Google Vertex 占位符 Key（SDK 会把此类值视为缺失并悄悄回退到本地 ADC）。 */
export function isVertexPlaceholderApiKey(value: unknown): boolean {
  if (typeof value !== "string") return true;
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (trimmed === "gcp-vertex-credentials" || trimmed === "<authenticated>") return true;
  return /^<[^>]+>$/.test(trimmed);
}

/** 判定 URL 是否为受控的标准 Amazon Bedrock HTTPS 端点（无 userinfo/query/fragment）。 */
export function isControlledBedrockBaseUrl(raw: string | undefined): boolean {
  if (!raw?.trim()) return false;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "https:") return false;
    if (url.username || url.password || url.search || url.hash) return false;
    return /^bedrock-runtime(?:-fips)?\.[a-z0-9-]+\.amazonaws\.com(?:\.cn)?$/i.test(url.hostname);
  } catch {
    return false;
  }
}

/** 解析额外允许的订阅 OAuth 白名单（默认空集；硬阻断列表永远优先）。 */
export function allowedSubscriptionOAuthSet(
  explicit?: ReadonlySet<string>,
  env: NodeJS.ProcessEnv = process.env,
): ReadonlySet<string> {
  if (explicit) {
    const out = new Set<string>();
    for (const id of explicit) {
      const clean = id.trim().toLowerCase();
      if (clean && !BLOCKED_SUBSCRIPTION_OAUTH_PROVIDERS.has(clean)) out.add(clean);
    }
    return out;
  }
  const raw = env.HOB_ALLOWED_SUBSCRIPTION_OAUTH?.trim() ?? "";
  if (!raw) return new Set<string>();
  const out = new Set<string>();
  for (const part of raw.split(",")) {
    const clean = part.trim().toLowerCase();
    if (clean && !BLOCKED_SUBSCRIPTION_OAUTH_PROVIDERS.has(clean)) out.add(clean);
  }
  return out;
}

export type OAuthAdmissionDecision =
  | { allowed: true; category: "non-subscription" | "subscription-whitelisted" | "custom" }
  | { allowed: false; reason: "blocked-subscription" | "subscription-disabled" };

/**
 * 判定一个服务商 ID 是否允许导入或使用 OAuth 凭据。
 * - 硬阻断：google-ai-ultra / anthropic（无论内置还是同名自定义、恢复、发现一律禁止）
 * - 默认关闭的订阅 OAuth：openai / openai-codex / github-copilot / kimi-coding / meta / xai
 *   以及任何 SDK 标记 `isSubscription === true` 的内置 OAuth（仅白名单显式开放）
 * - OpenRouter / Radius 单独作为非订阅 OAuth 放行
 * - 非内置纯自定义服务商（不与内置/阻断名单重名）按纯自定义规则放行
 */
export function checkOAuthAdmission(
  providerId: string,
  options: {
    kind?: "builtin" | "custom";
    isSubscriptionBuiltin?: boolean;
    allowedSubscriptionOAuth?: ReadonlySet<string>;
    env?: NodeJS.ProcessEnv;
  } = {},
): OAuthAdmissionDecision {
  const id = providerId.trim().toLowerCase();
  if (BLOCKED_SUBSCRIPTION_OAUTH_PROVIDERS.has(id)) {
    return { allowed: false, reason: "blocked-subscription" };
  }
  if (GATED_SUBSCRIPTION_OAUTH_PROVIDERS.has(id) || options.isSubscriptionBuiltin) {
    const allowlist = allowedSubscriptionOAuthSet(options.allowedSubscriptionOAuth, options.env);
    if (allowlist.has(id)) {
      return { allowed: true, category: "subscription-whitelisted" };
    }
    return { allowed: false, reason: "subscription-disabled" };
  }
  if (NON_SUBSCRIPTION_BUILTIN_OAUTH_PROVIDERS.has(id) || options.kind === "builtin") {
    return { allowed: true, category: "non-subscription" };
  }
  return { allowed: true, category: "custom" };
}

/** 判定环境变量名是否在导入允许白名单内（永远排除 HOB_*、AWS_*、GITHUB_* 等敏感宿主变量）。 */
export function isAllowedImportEnvVar(name: string, extraAllowlist?: ReadonlySet<string>): boolean {
  const trimmed = name.trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) return false;
  if (
    trimmed.startsWith("HOB_") ||
    trimmed.startsWith("AWS_") ||
    trimmed.startsWith("GITHUB_") ||
    trimmed.startsWith("GH_") ||
    trimmed.startsWith("SSH_") ||
    trimmed.startsWith("NPM_") ||
    trimmed.startsWith("DOCKER_")
  ) {
    return false;
  }
  return ALLOWED_IMPORT_ENV_VARS.has(trimmed) || Boolean(extraAllowlist?.has(trimmed));
}

/** 判定一个配置值是否是 pi 命令型配置（`!...`）。 */
export function isCommandConfigString(value: unknown): boolean {
  if (typeof value !== "string") return false;
  return value.startsWith("!") || value.trimStart().startsWith("!");
}

/**
 * 将字面量转义为 pi-coding-agent `resolve-config-value.js` 不会二次求值的形式：
 * - 所有 `$` 写成 `$$`（阻止 `$ENV` / `${ENV}` 宿主环境变量读取与转义歧义）
 * - 若原值以 `!` 开头，前面加 `$` 写成 `$!`（阻止 shell 命令执行）
 * 经 SDK `resolveConfigValue` 解析后精确还原为原始字面量。
 */
export function escapeSdkConfigLiteral(value: string): string {
  const escapedDollars = value.replaceAll("$", () => "$$");
  return escapedDollars.startsWith("!") ? `$${escapedDollars}` : escapedDollars;
}

/** 批量把 header map 的值转义为 SDK 字面量。 */
export function escapeSdkHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = escapeSdkConfigLiteral(v);
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * 服务商 baseUrl 允许出现的非秘密查询参数白名单。
 * 任何不在白名单内的参数（如 X-Amz-Signature、sessionId、privateToken、token、key 等）均直接拒绝。
 */
export const ALLOWED_BASE_URL_QUERY_PARAMS: ReadonlySet<string> = new Set([
  "api-version",
  "api_version",
  "version",
  "v",
  "alt",
  "region",
  "location",
  "deployment",
  "project",
  "format",
]);

/** 判定 URL 主机是否是本地回环地址（用于区分本地测试桩/本地模型与非本地明文 HTTP）。 */
export function isLocalHttpHost(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) return true;
  return false;
}

function canonicalizeSearchParams(url: URL): string {
  const entries = [...url.searchParams.entries()].sort((a, b) =>
    a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0]),
  );
  if (!entries.length) return "";
  const sp = new URLSearchParams();
  for (const [k, v] of entries) sp.append(k, v);
  return `?${sp.toString()}`;
}

function canonicalizePathname(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed || "/";
}

/** 校验并规范化服务商 baseUrl：只允许 http/https，禁止 userinfo、fragment 与非白名单查询参数。 */
export function validateProviderBaseUrl(raw: string): {
  baseUrl: string;
  origin: string;
  /** 规范化目标键（origin + 规范化租户路径 + 规范化查询） */
  target: string;
  pathname: string;
  url: URL;
} {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("请填写服务地址，如 http://127.0.0.1:8080/v1。");
  if (/[\u0000-\u001F\u007F\s]/.test(trimmed)) {
    throw new Error("服务地址无效：不能包含空白或控制字符。");
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("服务地址无效：需以 http:// 或 https:// 开头。");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("服务地址协议无效：仅支持 http:// 或 https://。");
  }
  if (url.username || url.password) {
    throw new Error("服务地址不能包含用户名或密码。");
  }
  if (url.hash) {
    throw new Error("服务地址不能包含片段（#）。");
  }
  refuseInside(url);
  for (const [param, value] of url.searchParams) {
    const cleanParam = param.trim().toLowerCase();
    if (!ALLOWED_BASE_URL_QUERY_PARAMS.has(cleanParam)) {
      throw new Error(`服务地址包含不允许的查询参数「${param}」，仅允许非秘密接口版本等参数。`);
    }
    if (value.length > 128 || isDisguisedSubscriptionOAuthToken(value)) {
      throw new Error("服务地址的查询参数值无效。");
    }
  }
  const pathname = canonicalizePathname(url.pathname);
  const search = canonicalizeSearchParams(url);
  const displayPath = pathname === "/" ? "" : pathname;
  const baseUrl = `${url.origin}${displayPath}${search}`;
  const target = `${url.origin}${pathname}${search}`;
  return { baseUrl, origin: url.origin, target, pathname, url };
}

/** 规范化 URL 的源（协议 + 主机 + 规范端口）；无效返回空串。 */
export function normalizedOriginOf(raw: string | undefined): string {
  if (!raw?.trim()) return "";
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    return url.origin;
  } catch {
    return "";
  }
}

/** 规范化 URL 的完整接收目标（origin + 租户路径 + 规范化查询）；无效返回空串。 */
export function normalizedTargetOf(raw: string | undefined): string {
  if (!raw?.trim()) return "";
  try {
    return validateProviderBaseUrl(raw).target;
  } catch {
    return "";
  }
}

/** 检查模型级 baseUrl 是否仍处于服务商的同源及租户路径范围内。 */
export function isModelUrlWithinProviderTarget(modelBaseUrl: string, providerBaseUrl: string): boolean {
  try {
    const prov = validateProviderBaseUrl(providerBaseUrl);
    const mod = validateProviderBaseUrl(modelBaseUrl);
    if (mod.origin !== prov.origin) return false;
    if (prov.pathname === "/") return true;
    return mod.pathname === prov.pathname || mod.pathname.startsWith(`${prov.pathname}/`);
  } catch {
    return false;
  }
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** 运行时请求与重定向额外允许的官方 SDK 传输控制参数（如 Anthropic ?beta=true、Gemini ?alt=sse），仍严禁凭据类或未知参数。 */
const ALLOWED_RUNTIME_REQUEST_QUERY_PARAMS = new Set([
  ...ALLOWED_BASE_URL_QUERY_PARAMS,
  "beta",
  "alt",
  "stream",
  "pagesize",
  "pagetoken",
  "limit",
  "after",
  "before",
]);
const ENTITY_HEADER_NAMES = new Set([
  "content-type",
  "content-length",
  "content-encoding",
  "content-language",
  "content-location",
  "transfer-encoding",
]);
const MAX_REDIRECT_BODY_BUFFER_BYTES = 16 * 1024 * 1024;

function isReplayableBodyInit(body: BodyInit | null | undefined): boolean {
  if (body === undefined || body === null) return true;
  if (typeof body === "string") return true;
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return true;
  if (body instanceof URLSearchParams || body instanceof Blob || body instanceof FormData) return true;
  return false;
}

function combineAbortSignals(a?: AbortSignal | null, b?: AbortSignal | null): AbortSignal | undefined {
  if (a && b) {
    if (typeof AbortSignal.any === "function") return AbortSignal.any([a, b]);
    return b.aborted ? b : a;
  }
  return b ?? a ?? undefined;
}

function assertUrlWithinTargetBoundary(
  url: URL,
  expected: ReturnType<typeof validateProviderBaseUrl>,
  isRedirectHop: boolean,
): void {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(
      isRedirectHop
        ? `${expected.origin} 返回了不安全的重定向协议，已拒绝继续请求。`
        : "请求目标协议不受支持。",
    );
  }
  if (url.username || url.password) {
    throw new Error(
      isRedirectHop
        ? `${expected.origin} 返回了包含认证信息的重定向，已拒绝继续请求。`
        : "请求目标不能包含用户名或密码。",
    );
  }
  if (expected.url.protocol === "https:" && url.protocol !== "https:") {
    throw new Error(
      isRedirectHop
        ? `${expected.origin} 返回了 HTTPS 降级重定向，已拒绝继续请求。`
        : `${expected.origin} 请求发生了 HTTPS 降级，已拒绝继续请求。`,
    );
  }
  if (url.origin !== expected.origin) {
    throw new Error(
      isRedirectHop
        ? `${expected.origin} 返回了跨域重定向，已拒绝携带凭据继续请求。`
        : `请求目标 ${url.origin} 与已确认的服务商目标 ${expected.origin} 不符，已拒绝发送请求。`,
    );
  }
  if (expected.pathname !== "/") {
    const hopPath = canonicalizePathname(url.pathname);
    if (hopPath !== expected.pathname && !hopPath.startsWith(`${expected.pathname}/`)) {
      throw new Error(
        isRedirectHop
          ? `${expected.origin} 返回了跨租户路径重定向，已拒绝携带凭据继续请求。`
          : `请求路径超出已确认的租户路径边界，已拒绝发送请求。`,
      );
    }
  }
  // 校验查询参数：重定向或首跳不得夹带非白名单敏感参数，也不得篡改已确认的路由参数
  for (const [param, value] of url.searchParams) {
    const clean = param.trim().toLowerCase();
    if (!ALLOWED_RUNTIME_REQUEST_QUERY_PARAMS.has(clean) || value.length > 128 || isDisguisedSubscriptionOAuthToken(value)) {
      throw new Error(
        isRedirectHop
          ? `${expected.origin} 返回了包含不允许查询参数的重定向，已拒绝继续请求。`
          : `请求包含不允许的查询参数「${param}」，已拒绝发送请求。`,
      );
    }
  }
  for (const [param, expectedVal] of expected.url.searchParams) {
    const actualVals = url.searchParams.getAll(param);
    if (actualVals.length > 0 && !actualVals.includes(expectedVal)) {
      throw new Error(
        isRedirectHop
          ? `${expected.origin} 返回了篡改路由参数的重定向，已拒绝继续请求。`
          : `请求路由参数「${param}」与已确认配置不符，已拒绝发送请求。`,
      );
    }
  }
}

export interface SafeRedirectFetchOptions {
  maxHops?: number;
  /** 可选：已确认的服务商目标（origin + 租户路径 + 路由查询参数），覆盖首跳与所有重定向跳。 */
  expectedTarget?: string;
  /** 可选：每跳发起底层 fetch 前的同步复验（如复核服务商代际与路由未发生并发切换）。 */
  beforeFetch?: (url: URL, hop: number) => void;
}

/**
 * 为发现与真实请求统一包装受限重定向 fetch：
 * - 按 `new Request(input, init)` 合并语义保留 signal、method、headers 与可重放 body
 * - 严格仅把 301/302/303/307/308 视为重定向（绝不误伤 304），遵守调用方 redirect 模式
 * - 303 及 301/302(POST→GET) 按 Fetch 规范转换方法并清理实体头；307/308 保留原方法与可重放 body，不可重放流明确拒绝
 * - 逐跳（含首跳）校验协议、无 userinfo、不降级 HTTPS、同源、租户路径与路由参数边界，并释放中间响应体
 */
export function createSafeRedirectFetch(
  baseFetch: typeof fetch = globalThis.fetch,
  options: SafeRedirectFetchOptions = {},
): typeof fetch {
  const maxHops = options.maxHops ?? 3;
  const expectedBoundary = options.expectedTarget ? validateProviderBaseUrl(options.expectedTarget) : undefined;

  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const originalRequest = input instanceof Request ? input : undefined;
    const initialUrlStr =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    let currentUrl: URL;
    try {
      currentUrl = new URL(initialUrlStr);
    } catch {
      throw new Error("请求目标地址无效。");
    }
    if (currentUrl.protocol !== "http:" && currentUrl.protocol !== "https:") {
      throw new Error("请求目标协议不受支持。");
    }
    if (currentUrl.username || currentUrl.password) {
      throw new Error("请求目标不能包含用户名或密码。");
    }

    // 未显式指定 expectedTarget 时，仍从首跳推导出同源 + 协议保护边界
    const effectiveExpected = expectedBoundary;
    const initialOrigin = currentUrl.origin;
    const initialWasHttps = currentUrl.protocol === "https:";
    const callerRedirect: RequestRedirect = init?.redirect ?? originalRequest?.redirect ?? "follow";
    const mergedSignal = combineAbortSignals(originalRequest?.signal, init?.signal);

    // 合并首跳与后续跳的方法、头与 body 语义
    let method = (init?.method ?? originalRequest?.method ?? "GET").toUpperCase();
    const mergedHeaders = new Headers(originalRequest?.headers);
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        mergedHeaders.set(key, value);
      });
    }

    const hasExplicitInitBody = Boolean(init && "body" in init);
    let replayableBody: BodyInit | null | undefined = hasExplicitInitBody ? init!.body : undefined;
    let bodyIsReplayable = hasExplicitInitBody
      ? isReplayableBodyInit(init!.body)
      : !(originalRequest && originalRequest.body !== null);
    let requestBodyBackup: Request | undefined;

    for (let hop = 0; hop <= maxHops; hop += 1) {
      if (mergedSignal?.aborted) {
        throw mergedSignal.reason instanceof Error
          ? mergedSignal.reason
          : new DOMException("The operation was aborted.", "AbortError");
      }
      if (effectiveExpected) {
        assertUrlWithinTargetBoundary(currentUrl, effectiveExpected, hop > 0);
      }
      options.beforeFetch?.(currentUrl, hop);

      let response: Response;
      if (hop === 0 && originalRequest) {
        // 用 new Request(originalRequest, mergedInit) 严格对齐 Fetch 合并语义（确保 init.signal / headers / method 生效）
        const reqInit: RequestInit = {
          ...(init ?? {}),
          method,
          headers: mergedHeaders,
          ...(mergedSignal ? { signal: mergedSignal } : {}),
          redirect: "manual",
        };
        const hop0Req = new Request(originalRequest, reqInit);
        if (!hasExplicitInitBody && hop0Req.body !== null) {
          try {
            requestBodyBackup = hop0Req.clone();
          } catch {
            requestBodyBackup = undefined;
            bodyIsReplayable = false;
          }
        }
        response = await baseFetch(hop0Req);
      } else if (hop === 0) {
        // string/URL 首跳：尽量保留原始 init.headers 形态兼容调用方与测试桩，同时确保 signal 与 redirect=manual 生效
        const hop0Init: RequestInit = {
          ...(init ?? {}),
          method,
          ...(mergedSignal ? { signal: mergedSignal } : {}),
          redirect: "manual",
        };
        response = await baseFetch(currentUrl.toString(), hop0Init);
      } else {
        const hopInit: RequestInit = {
          ...(init ?? {}),
          method,
          headers: mergedHeaders,
          body: method === "GET" || method === "HEAD" ? undefined : replayableBody,
          ...(mergedSignal ? { signal: mergedSignal } : {}),
          redirect: "manual",
        };
        response = await baseFetch(currentUrl.toString(), hopInit);
      }

      const isRedirect = REDIRECT_STATUSES.has(response.status);
      if (!isRedirect) {
        if (requestBodyBackup?.body) {
          void requestBodyBackup.body.cancel().catch(() => {});
          requestBodyBackup = undefined;
        }
        return response;
      }

      // 遵守调用方 redirect 模式
      if (callerRedirect === "manual") {
        if (requestBodyBackup?.body) {
          void requestBodyBackup.body.cancel().catch(() => {});
          requestBodyBackup = undefined;
        }
        return response;
      }
      if (callerRedirect === "error") {
        void response.body?.cancel().catch(() => {});
        if (requestBodyBackup?.body) {
          void requestBodyBackup.body.cancel().catch(() => {});
          requestBodyBackup = undefined;
        }
        throw new Error(`${currentUrl.origin} 返回了重定向，已按调用方配置拒绝。`);
      }

      const location = response.headers.get("location")?.trim();
      void response.body?.cancel().catch(() => {});
      if (!location) {
        if (requestBodyBackup?.body) void requestBodyBackup.body.cancel().catch(() => {});
        throw new Error(`${currentUrl.origin} 返回了无效重定向，已拒绝继续请求。`);
      }

      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        if (requestBodyBackup?.body) void requestBodyBackup.body.cancel().catch(() => {});
        throw new Error(`${currentUrl.origin} 返回了无效重定向，已拒绝继续请求。`);
      }

      if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") {
        if (requestBodyBackup?.body) void requestBodyBackup.body.cancel().catch(() => {});
        throw new Error(`${currentUrl.origin} 返回了不安全的重定向协议，已拒绝继续请求。`);
      }
      if (nextUrl.username || nextUrl.password) {
        if (requestBodyBackup?.body) void requestBodyBackup.body.cancel().catch(() => {});
        throw new Error(`${currentUrl.origin} 返回了包含认证信息的重定向，已拒绝继续请求。`);
      }
      if ((initialWasHttps || currentUrl.protocol === "https:") && nextUrl.protocol !== "https:") {
        if (requestBodyBackup?.body) void requestBodyBackup.body.cancel().catch(() => {});
        throw new Error(`${currentUrl.origin} 返回了 HTTPS 降级重定向，已拒绝继续请求。`);
      }
      if (nextUrl.origin !== initialOrigin || nextUrl.origin !== currentUrl.origin) {
        if (requestBodyBackup?.body) void requestBodyBackup.body.cancel().catch(() => {});
        throw new Error(`${currentUrl.origin} 返回了跨域重定向，已拒绝携带凭据继续请求。`);
      }
      if (effectiveExpected) {
        try {
          assertUrlWithinTargetBoundary(nextUrl, effectiveExpected, true);
        } catch (err) {
          if (requestBodyBackup?.body) void requestBodyBackup.body.cancel().catch(() => {});
          throw err;
        }
      }
      if (hop === maxHops) {
        if (requestBodyBackup?.body) void requestBodyBackup.body.cancel().catch(() => {});
        throw new Error(`${currentUrl.origin} 重定向次数过多，已拒绝继续请求。`);
      }

      // Fetch 规范重定向方法/头/请求体转换
      const shouldConvertToGet =
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) && method === "POST");

      if (shouldConvertToGet) {
        method = "GET";
        replayableBody = undefined;
        bodyIsReplayable = true;
        if (requestBodyBackup?.body) {
          void requestBodyBackup.body.cancel().catch(() => {});
          requestBodyBackup = undefined;
        }
        for (const headerName of ENTITY_HEADER_NAMES) {
          mergedHeaders.delete(headerName);
        }
      } else {
        // 307/308 或非 POST 的 301/302：保持原方法与请求头，校验并重放 body
        if (requestBodyBackup) {
          try {
            const buf = await requestBodyBackup.arrayBuffer();
            requestBodyBackup = undefined;
            if (buf.byteLength > MAX_REDIRECT_BODY_BUFFER_BYTES) {
              throw new Error(`${currentUrl.origin} 返回了 ${response.status} 重定向，但请求体过大无法安全重放。`);
            }
            replayableBody = buf;
            bodyIsReplayable = true;
          } catch (err) {
            requestBodyBackup = undefined;
            if (err instanceof Error && /无法安全重放/.test(err.message)) throw err;
            throw new Error(`${currentUrl.origin} 返回了 ${response.status} 重定向，但请求体不可重放，已拒绝继续请求。`);
          }
        } else if (!bodyIsReplayable) {
          throw new Error(`${currentUrl.origin} 返回了 ${response.status} 重定向，但请求体不可重放，已拒绝继续请求。`);
        }
      }

      currentUrl = nextUrl;
    }

    throw new Error(`${currentUrl.origin} 重定向次数过多，已拒绝继续请求。`);
  }) as typeof fetch;
}

/** 允许系统级常见根别名（如 Darwin /tmp /var /etc 与 Linux /var/run 等），其余私有路径符号链接严格校验。 */
function isOsRootAlias(candidatePath: string): boolean {
  if (process.platform === "darwin") {
    return candidatePath === "/tmp" || candidatePath === "/var" || candidatePath === "/etc";
  }
  if (process.platform === "linux") {
    return candidatePath === "/var/run" || candidatePath === "/var/lock";
  }
  return false;
}

/** 标准操作系统顶层祖先目录（归 root 且允许标准系统权限，如 /、/tmp 01777、/var、/home、/Users 等）。 */
const TRUSTED_SYSTEM_ANCESTORS = new Set([
  "/",
  "/tmp",
  "/var",
  "/var/folders",
  "/var/tmp",
  "/private",
  "/private/tmp",
  "/private/var",
  "/private/var/folders",
  "/home",
  "/Users",
  "/opt",
  "/usr",
  "/etc",
  "/mnt",
  "/Volumes",
  "/data",
  "/run",
]);

/**
 * 判断 POSIX 目录权限/所有者是否不可信：
 * - 任意无 sticky 位的全局可写目录（0o002 且无 0o1000）一律拒绝
 * - 非当前用户且非 root 拥有的目录（即便 0755，其所有者也可替换目录内文件）在私有路径上拒绝
 * - 私有目录若对其他非本用户所属组可写，拒绝
 */
function isUntrustedWritableDirStat(
  st: { mode: number; uid: number; gid?: number },
  dirPath: string,
  options: { privateScope?: boolean } = {},
): boolean {
  if (process.platform === "win32") return false;
  const worldWritable = (st.mode & 0o002) !== 0;
  const sticky = (st.mode & 0o1000) !== 0;
  if (worldWritable && !sticky) return true;

  if (typeof process.getuid === "function") {
    const myUid = process.getuid();
    const isSystemRoot = TRUSTED_SYSTEM_ANCESTORS.has(dirPath);
    if (st.uid !== myUid && st.uid !== 0) {
      // 其他非 root 用户拥有的目录：无论 0755 还是 0775，该用户均可篡改其下内容
      if (options.privateScope || !isSystemRoot || (st.mode & 0o022) !== 0) {
        return true;
      }
    }
    const groupWritable = (st.mode & 0o020) !== 0;
    if (groupWritable && !sticky) {
      if (st.uid === 0 && !isSystemRoot && options.privateScope) {
        return true;
      }
      if (
        st.uid === myUid &&
        options.privateScope &&
        typeof process.getgid === "function" &&
        typeof st.gid === "number" &&
        st.gid !== process.getgid()
      ) {
        return true;
      }
    }
  }
  return false;
}

function isInsidePath(parent: string, child: string): boolean {
  const normParent = process.platform === "win32" ? parent.toLowerCase() : parent;
  const normChild = process.platform === "win32" ? child.toLowerCase() : child;
  const rel = relative(normParent, normChild);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../");
}

function checkRealAncestorPermissions(realDirPath: string, label: string): void {
  const abs = resolve(realDirPath);
  const { root } = parse(abs);
  const parts = abs.slice(root.length).split(sep).filter(Boolean);
  let cur = root;
  for (const part of parts) {
    cur = join(cur, part);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        if (isOsRootAlias(cur)) continue;
        // 若解析后仍有未决符号链接，跳过至已解析段（realpath 已展开存在前缀）
        continue;
      }
      if (!st.isDirectory()) {
        throw new Error(`${label}所在祖先路径不是有效目录，已拒绝访问。`);
      }
      if (isUntrustedWritableDirStat(st, cur, { privateScope: false })) {
        throw new Error(`${label}位于不可信的可写目录中，已拒绝访问。`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }
}

/**
 * 校验目标路径的祖先链：
 * - 若调用方传入 `trustedBaseDir`（如配置根 HOB_HOME / HOB_HOME/system / 用户主目录）且目标位于其下，
 *   先对 `trustedBaseDir` 做 realpath 解析并核验解析后整条真实祖先链的目录类型与所有权/权限安全，
 *   再对 `trustedBaseDir` 之下的所有私有子目录与叶节点严格禁止符号链接、非目录与不可信可写权限；
 * - 未传 `trustedBaseDir` 时，整条祖先链除 OS 根级系统别名外禁止任何符号链接。
 */
export function assertSafeAncestorChain(
  targetPath: string,
  label: string,
  options: { checkTargetAsDir?: boolean; trustedBaseDir?: string } = {},
): void {
  const abs = resolve(targetPath);
  if (options.trustedBaseDir) {
    const baseAbs = resolve(options.trustedBaseDir);
    if (isInsidePath(baseAbs, abs)) {
      const realBase = resolveWithExistingRealpath(baseAbs);
      checkRealAncestorPermissions(realBase, label);
      const rel = relative(baseAbs, abs);
      const tailParts = rel ? rel.split(sep).filter(Boolean) : [];
      const limit = options.checkTargetAsDir ? tailParts.length : Math.max(0, tailParts.length - 1);
      let cur = realBase;
      for (let i = 0; i < limit; i += 1) {
        cur = join(cur, tailParts[i]!);
        try {
          const st = lstatSync(cur);
          if (st.isSymbolicLink()) {
            throw new Error(`${label}所在祖先路径包含符号链接，已拒绝访问。`);
          }
          if (!st.isDirectory()) {
            throw new Error(`${label}所在祖先路径不是有效目录，已拒绝访问。`);
          }
          if (isUntrustedWritableDirStat(st, cur, { privateScope: true })) {
            throw new Error(`${label}位于不可信的可写目录中，已拒绝访问。`);
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
          throw error;
        }
      }
      return;
    }
  }

  const { root } = parse(abs);
  const rel = abs.slice(root.length);
  const parts = rel.split(sep).filter(Boolean);
  const limit = options.checkTargetAsDir ? parts.length : Math.max(0, parts.length - 1);
  let cur = root;
  for (let i = 0; i < limit; i += 1) {
    cur = join(cur, parts[i]!);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        if (isOsRootAlias(cur)) continue;
        throw new Error(`${label}所在祖先路径包含符号链接，已拒绝访问。`);
      }
      if (!st.isDirectory()) {
        throw new Error(`${label}所在祖先路径不是有效目录，已拒绝访问。`);
      }
      if (isUntrustedWritableDirStat(st, cur, { privateScope: i === limit - 1 })) {
        throw new Error(`${label}位于不可信的可写目录中，已拒绝访问。`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        // 尚不存在的目录前缀留给后续创建，但已存在的父级均已完成校验
        return;
      }
      throw error;
    }
  }
}

export function isUnsupportedPosixPermError(error: unknown): boolean {
  if (process.platform === "win32") return true;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOSYS" || code === "ENOTSUP" || code === "EOPNOTSUPP";
}

function resolveWithExistingRealpath(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    // 若末段尚不存在，解析最近存在的祖先的 realpath 再拼回剩余段
    const tail: string[] = [];
    let cur = abs;
    while (true) {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      tail.unshift(basename(cur));
      cur = parent;
      try {
        return join(realpathSync(cur), ...tail);
      } catch {
        continue;
      }
    }
  }
}

function isSubpathOrSame(a: string, b: string): boolean {
  return isInsidePath(a, b) || isInsidePath(b, a);
}

/**
 * 校验两个目录路径是否重合、相互包含或指向同一物理目录（结合词法路径、realpath 与文件身份 dev/ino，跨平台安全）。
 */
export function pathsOverlap(a: string, b: string): boolean {
  const lexA = resolve(a);
  const lexB = resolve(b);
  if (isSubpathOrSame(lexA, lexB)) return true;

  const realA = resolveWithExistingRealpath(lexA);
  const realB = resolveWithExistingRealpath(lexB);
  if (isSubpathOrSame(realA, realB)) return true;

  try {
    const stA = statSync(lexA);
    const stB = statSync(lexB);
    if (stA.dev === stB.dev && stA.ino === stB.ino) return true;
  } catch {
    // 任一侧不存在时按路径判定即可
  }
  return false;
}

export type SafeReadResult =
  | { status: "missing" }
  | { status: "ok"; content: string; bytes: number; mtimeMs: number; ino: number }
  | {
      status: "error";
      code: "symlink" | "not-regular" | "too-large" | "untrusted-dir" | "permission" | "io";
      message: string;
    };

/**
 * 通过非阻塞文件句柄安全限量读取普通文件：
 * - 校验整条祖先链无符号链接且不在不可信可写目录中
 * - 使用 `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` 防止符号链接与 FIFO 阻塞
 * - 用 `fstatSync(fd)` 确认是普通文件并复验 fd 与路径身份（dev/ino）一致
 * - 严格按块读最多 `maxBytes + 1` 字节，错误消息不回显完整磁盘路径
 */
export function readRegularFileBounded(
  filePath: string,
  maxBytes: number,
  options: { trustedBaseDir?: string } = {},
): SafeReadResult {
  const name = basename(filePath) || "file";
  try {
    assertSafeAncestorChain(filePath, `文件 ${name}`, { trustedBaseDir: options.trustedBaseDir });
  } catch (error) {
    const msg = error instanceof Error ? error.message : `文件 ${name} 所在目录不安全。`;
    const isLink = /符号链接/.test(msg);
    return {
      status: "error",
      code: isLink ? "symlink" : "untrusted-dir",
      message: msg,
    };
  }

  let fd: number | undefined;
  try {
    let lstBefore: ReturnType<typeof lstatSync>;
    try {
      lstBefore = lstatSync(filePath);
      if (lstBefore.isSymbolicLink()) {
        return { status: "error", code: "symlink", message: `拒绝读取符号链接文件：${name}。` };
      }
      if (!lstBefore.isFile()) {
        return { status: "error", code: "not-regular", message: `拒绝读取非普通文件：${name}。` };
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return { status: "missing" };
      if (code === "EACCES" || code === "EPERM") {
        return { status: "error", code: "permission", message: `没有权限读取文件：${name}。` };
      }
      throw error;
    }

    const flags =
      constants.O_RDONLY |
      (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0) |
      (typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0);
    fd = openSync(filePath, flags);
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return { status: "error", code: "not-regular", message: `拒绝读取非普通文件：${name}。` };
    }
    // 复验 fd 与路径对应同一文件身份（防 TOCTOU 替换）
    const lstAfter = lstatSync(filePath);
    if (lstAfter.isSymbolicLink() || !lstAfter.isFile() || lstAfter.dev !== st.dev || lstAfter.ino !== st.ino || lstBefore.dev !== st.dev || lstBefore.ino !== st.ino) {
      return { status: "error", code: "io", message: `文件 ${name} 在读取期间发生变化，已中止操作。` };
    }
    if (st.size > maxBytes) {
      return { status: "error", code: "too-large", message: `文件 ${name} 超过大小上限（${maxBytes} 字节）。` };
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(16 * 1024, maxBytes + 1);
    const scratch = Buffer.allocUnsafe(chunkSize);
    while (true) {
      const toRead = Math.min(scratch.length, maxBytes + 1 - total);
      if (toRead <= 0) break;
      const n = readSync(fd, scratch, 0, toRead, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        return { status: "error", code: "too-large", message: `文件 ${name} 超过大小上限（${maxBytes} 字节）。` };
      }
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    // 读后复核 fd 身份、长度与磁盘路径一致性（阻止提前 EOF / 截断读或读期间并发替换）
    const stEnd = fstatSync(fd);
    const lstEnd = lstatSync(filePath);
    if (
      !stEnd.isFile() ||
      stEnd.dev !== st.dev ||
      stEnd.ino !== st.ino ||
      stEnd.size !== st.size ||
      stEnd.mtimeMs !== st.mtimeMs ||
      total !== stEnd.size ||
      lstEnd.isSymbolicLink() ||
      !lstEnd.isFile() ||
      lstEnd.dev !== st.dev ||
      lstEnd.ino !== st.ino
    ) {
      return { status: "error", code: "io", message: `文件 ${name} 在读取期间发生变化或读取不完整，已中止操作。` };
    }
    return {
      status: "ok",
      content: Buffer.concat(chunks, total).toString("utf8"),
      bytes: total,
      mtimeMs: stEnd.mtimeMs,
      ino: stEnd.ino,
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { status: "missing" };
    if (code === "ELOOP") {
      return { status: "error", code: "symlink", message: `拒绝读取符号链接文件：${name}。` };
    }
    if (code === "EACCES" || code === "EPERM") {
      return { status: "error", code: "permission", message: `没有权限读取文件：${name}。` };
    }
    return { status: "error", code: "io", message: `无法安全读取文件：${name}。` };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

/** 校验路径自身及祖先链不能是符号链接或不可信目录（用于引擎目录 / 目标文件等敏感位置）。 */
export function assertNotSymlink(
  targetPath: string,
  label: string,
  options: { trustedBaseDir?: string } = {},
): void {
  assertSafeAncestorChain(targetPath, label, { trustedBaseDir: options.trustedBaseDir });
  // 当目标自身正好等于 trustedBaseDir（如 HOB_HOME 或 HOB_HOME/system）时，仅校验解析后真实目录安全性
  if (options.trustedBaseDir && resolve(targetPath) === resolve(options.trustedBaseDir)) {
    const realTarget = resolveWithExistingRealpath(targetPath);
    try {
      const st = lstatSync(realTarget);
      if (st.isDirectory() && isUntrustedWritableDirStat(st, realTarget, { privateScope: false })) {
        throw new Error(`${label}位于不可信的可写目录中，已拒绝访问。`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    return;
  }
  try {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`${label}是符号链接，已拒绝访问。`);
    }
    if (st.isDirectory() && isUntrustedWritableDirStat(st, resolve(targetPath), { privateScope: true })) {
      throw new Error(`${label}位于不可信的可写目录中，已拒绝访问。`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

/** 校验目标文件及其祖先链不是符号链接且目标为普通文件（或尚不存在）。 */
export function assertRegularFileOrMissing(
  filePath: string,
  label: string,
  options: { trustedBaseDir?: string } = {},
): void {
  assertSafeAncestorChain(filePath, label, { trustedBaseDir: options.trustedBaseDir });
  assertNotSymlink(dirname(filePath), `${label}所在目录`, { trustedBaseDir: options.trustedBaseDir });
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink()) {
      throw new Error(`${label}是符号链接，已拒绝访问。`);
    }
    if (!st.isFile()) {
      throw new Error(`${label}不是普通文件，已拒绝访问。`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

export interface AtomicFileWriteHooks {
  fchmodSync?: typeof fchmodSync;
  fsyncSync?: typeof fsyncSync;
  chmodSync?: typeof chmodSync;
  renameSync?: typeof renameSync;
}

/**
 * 统一的敏感文件原子写入：
 * - 先校验 UTF-8 字节长度上限
 * - 校验祖先链无符号链接/不可信可写目录，在 rename 之前收紧私有目录（如 0700）
 * - 以 O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW 创建随机独占 0600 临时文件
 * - 在 rename 之前完成 fchmod(0600) + fsync，避免 rename 成功后再抛权限错误导致事务状态失真
 * - 失败时仅清理本次实际创建成功的临时文件
 */
export function writeRegularFileAtomic(
  filePath: string,
  content: string,
  options: {
    label: string;
    maxBytes?: number;
    mode?: number;
    dirMode?: number;
    tmpPrefix?: string;
    trustedBaseDir?: string;
    hooks?: AtomicFileWriteHooks;
  },
): void {
  const mode = options.mode ?? 0o600;
  const payload = Buffer.from(content, "utf8");
  if (options.maxBytes !== undefined && payload.length > options.maxBytes) {
    throw new Error(`${options.label}超过大小上限（${options.maxBytes} 字节），已拒绝写入。`);
  }

  const fchmodFn = options.hooks?.fchmodSync ?? fchmodSync;
  const fsyncFn = options.hooks?.fsyncSync ?? fsyncSync;
  const chmodFn = options.hooks?.chmodSync ?? chmodSync;
  const renameFn = options.hooks?.renameSync ?? renameSync;

  const dir = dirname(filePath);
  const ancestorOpts = { trustedBaseDir: options.trustedBaseDir };
  assertSafeAncestorChain(filePath, options.label, ancestorOpts);
  assertNotSymlink(dir, `${options.label}所在目录`, ancestorOpts);
  try {
    const dirSt = lstatSync(dir);
    if (dirSt.isSymbolicLink() && !(options.trustedBaseDir && resolve(dir) === resolve(options.trustedBaseDir))) {
      throw new Error(`${options.label}所在目录是符号链接，已拒绝写入。`);
    }
    const checkSt = dirSt.isSymbolicLink() ? statSync(dir) : dirSt;
    if (!checkSt.isDirectory()) {
      throw new Error(`${options.label}所在目录不是文件夹，已拒绝写入。`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      mkdirSync(dir, { recursive: true, ...(options.dirMode !== undefined ? { mode: options.dirMode } : {}) });
    } else {
      throw error;
    }
  }
  if (options.dirMode !== undefined) {
    try {
      chmodFn(dir, options.dirMode);
    } catch (error) {
      if (!isUnsupportedPosixPermError(error)) {
        throw new Error(`无法收紧${options.label}所在目录权限，已中止写入。`, { cause: error });
      }
    }
  }
  assertRegularFileOrMissing(filePath, options.label, ancestorOpts);

  const prefix = options.tmpPrefix ?? `.${basename(filePath)}`;
  const tmp = join(dir, `${prefix}.${randomBytes(16).toString("hex")}.tmp`);
  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);

  let fd: number | undefined;
  let createdTmp = false;
  try {
    fd = openSync(tmp, flags, mode);
    createdTmp = true;
    let written = 0;
    while (written < payload.length) {
      written += writeSync(fd, payload, written, payload.length - written);
    }
    try {
      fchmodFn(fd, mode);
    } catch (error) {
      if (!isUnsupportedPosixPermError(error)) {
        throw new Error(`无法设置${options.label}文件权限，已中止写入。`, { cause: error });
      }
    }
    try {
      fsyncFn(fd);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (process.platform !== "win32" && code !== "ENOSYS") {
        throw new Error(`持久化${options.label}失败，已中止写入。`, { cause: error });
      }
    }
    closeSync(fd);
    fd = undefined;
    renameFn(tmp, filePath);
    createdTmp = false;
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure on error path
      }
    }
    if (createdTmp) {
      try {
        unlinkSync(tmp);
      } catch {
        // ignore unlink failure on error path
      }
    }
    throw error;
  }
}
