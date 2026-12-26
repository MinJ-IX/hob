// 服务商：设置里只放不敏感的白名单字段，Key 与全部请求头存 HOB_HOME/system/secrets.json，OAuth 存 engine/auth.json（0600），任何接口都不回显明文。
// 内置服务商（引擎自带模型目录）只填 Key 或准入 OAuth；兼容接口带上地址、协议和模型列表，严格分区注册进引擎。
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import type { Credential, OAuthCredential } from "@earendil-works/pi-ai";
import { getApiProvider, getApiProviders } from "@earendil-works/pi-ai/compat";
import * as builtinProviderCatalog from "@earendil-works/pi-ai/providers/all";
import type { ModelRuntime, ProviderConfig, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import type {
  CustomProviderSettings,
  DiscoveredModels,
  ModelInfo,
  ModelThinkingView,
  ProviderApi,
  ProviderImportResultItem,
  ProviderImportView,
  ProviderModelSetting,
  ProviderOAuthErrorCode,
  ProviderOAuthStatus,
  ProviderSettings,
  ProviderView,
  ProvidersView,
  RosterEntry,
  ThinkingLevelMapSetting,
} from "../../shared/types.ts";
import {
  evaluateOAuthCredential,
  hasRequiredOAuthRefreshFields,
  isValidOAuthCredential,
  localPiDir,
  oauthStatusFromCredential,
  sanitizeModelPublicExtra,
  sanitizeProviderPublicExtra,
  scanProviderImports,
  splitAuthHeaders,
  type ProviderImportCandidate,
  type SourceFileFingerprint,
} from "./imports.ts";
import { DEFAULT_CONTEXT, DEFAULT_MAX_TOKENS, startMaxTokens } from "../../shared/model-defaults.ts";
import { t } from "../../shared/i18n.ts";
import { guessModelScores } from "../../shared/model-note.ts";
import { sharedName } from "../../shared/service.ts";
import { thinkingPlan } from "../../shared/thinking.ts";
import { fitThinking, SHARED_PROVIDER, type ModelCatalog } from "./models.ts";
import { isHostHome } from "./user-context.ts";
import {
  BLOCKED_SUBSCRIPTION_OAUTH_PROVIDERS,
  CUSTOM_UNSUPPORTED_APIS,
  MAX_DISPLAY_EXPIRES_MS,
  OAUTH_ONLY_BUILTIN_PROVIDERS,
  OAUTH_REFRESH_THRESHOLD_MS,
  STATIC_OAUTH_PROVIDERS,
  checkOAuthAdmission,
  createSafeRedirectFetch,
  escapeSdkConfigLiteral,
  escapeSdkHeaders,
  isAllowedImportEnvVar,
  isCommandConfigString,
  isControlledBedrockBaseUrl,
  isDisguisedSubscriptionOAuthToken,
  isModelUrlWithinProviderTarget,
  isReservedProviderId,
  isVertexPlaceholderApiKey,
  normalizedOriginOf,
  normalizedTargetOf,
  validateProviderBaseUrl,
  writeRegularFileAtomic,
} from "./oauth-policy.ts";
import type { PiHost, RequestTargetVerification } from "./pi.ts";
import type { ProviderPluginManager } from "./provider-plugins.ts";
import { readSecrets, writeSecret, writeSecretsBatch } from "./secrets.ts";
import type { SettingsStore } from "./settings.ts";
import {
  classifyOAuthFailure,
  collectErrorChainText,
  containsSensitiveFragment,
  oauthFailureErrorCode,
  oauthReloginHint,
  sanitizeModelErrorMessage,
} from "./text.ts";

export const PROVIDER_APIS: ProviderApi[] = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
];

/** 兼容接口能列模型的协议：OpenAI 系打 /models，Anthropic 系打 /v1/models，Google 打 /models。 */
const LISTABLE: ProviderApi[] = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"];

export function isListableProviderApi(api: string): boolean {
  return LISTABLE.includes(api as ProviderApi);
}

const DISCOVER_TIMEOUT_MS = 15_000;
const IMPORT_PREVIEW_TTL_MS = 10 * 60 * 1000;
const MAX_IMPORT_PREVIEWS = 32;
const SLUG = /^[a-z0-9][a-z0-9._-]*$/;

const STATIC_BUILTIN_PROVIDERS = builtinProviderCatalog.builtinProviders();
const STATIC_BUILTIN_BY_ID = new Map(STATIC_BUILTIN_PROVIDERS.map((p) => [p.id.toLowerCase(), p]));

/** pi-ai / pi-coding-agent 静态内置服务商 ID 全集（含阻断的 google-ai-ultra）。 */
export const STATIC_SDK_BUILTIN_IDS: ReadonlySet<string> = new Set([
  ...STATIC_BUILTIN_PROVIDERS.map((p) => p.id.toLowerCase()),
  "google-ai-ultra",
]);

/** 检验旧版 secrets.json 中保存的两层请求头是否全部为可安全迁移的非命令型字面量（损坏 JSON、命令型或伪装订阅令牌均判为不合规并保持隔离）。 */
function inspectLegacyHeadersSecret(
  rawProviderHeadersStr: string | undefined,
  rawModelHeadersStr: string | undefined,
  provider: ProviderSettings,
): { hasRaw: boolean; valid: boolean; invalid: boolean } {
  const provRaw = rawProviderHeadersStr?.trim() ?? "";
  const modelRaw = rawModelHeadersStr?.trim() ?? "";
  const hasRaw = Boolean(provRaw || modelRaw);
  if (!hasRaw) return { hasRaw: false, valid: false, invalid: false };
  if (provider.kind !== "custom") {
    return { hasRaw: true, valid: false, invalid: true };
  }

  let validCount = 0;
  if (provRaw) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(provRaw);
    } catch {
      return { hasRaw: true, valid: false, invalid: true };
    }
    if (!isRecord(parsed)) return { hasRaw: true, valid: false, invalid: true };
    for (const v of Object.values(parsed)) {
      if (typeof v !== "string" || isCommandConfigString(v) || isDisguisedSubscriptionOAuthToken(v)) {
        return { hasRaw: true, valid: false, invalid: true };
      }
      validCount += 1;
    }
  }

  if (modelRaw) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(modelRaw);
    } catch {
      return { hasRaw: true, valid: false, invalid: true };
    }
    if (!isRecord(parsed)) return { hasRaw: true, valid: false, invalid: true };
    const validModelIds = new Set(provider.models.map((m) => m.id));
    for (const [modelId, rawHdrs] of Object.entries(parsed)) {
      if (!isRecord(rawHdrs)) return { hasRaw: true, valid: false, invalid: true };
      for (const v of Object.values(rawHdrs)) {
        if (typeof v !== "string" || isCommandConfigString(v) || isDisguisedSubscriptionOAuthToken(v)) {
          return { hasRaw: true, valid: false, invalid: true };
        }
        if (validModelIds.has(modelId)) validCount += 1;
      }
    }
  }

  return { hasRaw: true, valid: validCount > 0, invalid: validCount === 0 };
}

/** secrets.json 里一个服务商的 Key 叫什么。 */
export function providerKeyName(id: string): string {
  return `provider:${id}`;
}

/** secrets.json 里一个服务商的全部请求头叫什么（JSON 对象）。 */
export function providerHeadersSecretName(id: string): string {
  return `provider-headers:${id}`;
}

/** secrets.json 里一个服务商的模型级全部请求头叫什么（按模型 id 分组的 JSON 对象）。 */
export function providerModelHeadersSecretName(id: string): string {
  return `provider-model-headers:${id}`;
}

/** secrets.json 里一个服务商的凭据绑定元数据（providerId / kind / origin / target / api / modelApis / generation）。 */
export function providerBindingSecretName(id: string): string {
  return `provider-binding:${id}`;
}

/** 标记已完成历史普通 Key 到凭据绑定的一次性可信迁移（避免恢复或后续孤儿秘密触发自动补签）。 */
export const LEGACY_BINDINGS_MIGRATED_KEY = "_meta:providerBindingsMigrated";

export type CredentialBindingKind = "api_key" | "oauth" | "headers" | "none";

export interface ProviderCredentialBinding {
  providerId: string;
  kind: "builtin" | "custom";
  /** 绑定时的凭据类别（用于核对 auth.json / secrets.json 实际使用路径一致性） */
  credKind: CredentialBindingKind;
  origin?: string;
  /** 规范化完整接收目标（origin + 租户路径 + 规范化查询） */
  target?: string;
  /** 主协议 */
  api?: string;
  /** 模型 ID -> 有效协议路由表 */
  modelApis?: Record<string, string>;
  /** 持久身份代际（正整数 >= 1，必填；换凭据/换目标递增，防止旧代际或孤儿凭据生效） */
  generation: number;
}

/** 解析已存服务商 Key（仅底层辅助；所有业务/探测入口均应经由 ProviderService 绑定校验后再使用）。 */
export function providerKey(home: string, id: string): string {
  return readSecrets(home)[providerKeyName(id)]?.trim() ?? "";
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * 读取已存服务商级秘密请求头：
 * secrets.json 中仅保存经输入边界校验后的字面量（包括从 pi `$!x` 解出的合法前导 `!` 字面量），
 * 注册进 SDK 前统一走 `escapeSdkHeaders` 转义，因此此处不再按命令语法误丢合法字面量。
 */
function parseSecretHeaders(raw: string | undefined): Record<string, string> {
  if (!raw?.trim()) return {};
  try {
    const record = stringRecord(JSON.parse(raw)) ?? {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(record)) {
      if (!isDisguisedSubscriptionOAuthToken(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/** 读取已存模型级秘密请求头（保留合法字面量，仅拦截被禁用的伪装订阅令牌）。 */
function parseSecretModelHeaders(raw: string | undefined): Record<string, Record<string, string>> {
  if (!raw?.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return {};
    const out: Record<string, Record<string, string>> = {};
    for (const [modelId, value] of Object.entries(parsed)) {
      const headers = stringRecord(value);
      if (!headers) continue;
      const safe: Record<string, string> = {};
      for (const [k, v] of Object.entries(headers)) {
        if (!isDisguisedSubscriptionOAuthToken(v)) safe[k] = v;
      }
      if (Object.keys(safe).length) out[modelId] = safe;
    }
    return out;
  } catch {
    return {};
  }
}

export function effectiveModelApi(provider: CustomProviderSettings, model: ProviderModelSetting): string {
  return trim(model.extra?.api) || provider.api;
}

export function modelApisForProvider(provider: CustomProviderSettings): Record<string, string> {
  const out: Record<string, string> = {};
  for (const model of provider.models) {
    out[model.id] = effectiveModelApi(provider, model);
  }
  return out;
}

const VALID_CRED_KINDS = new Set<CredentialBindingKind>(["api_key", "oauth", "headers", "none"]);

export function parseCredentialBinding(raw: string | undefined): ProviderCredentialBinding | undefined {
  if (!raw?.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return undefined;
    if (parsed.kind !== "builtin" && parsed.kind !== "custom") return undefined;
    const providerId = typeof parsed.providerId === "string" && parsed.providerId.trim()
      ? parsed.providerId.trim().toLowerCase()
      : "";
    if (!providerId) return undefined;
    // 严格要求正整数持久代际，缺失或非正整数一律视为无效绑定
    const generation =
      typeof parsed.generation === "number" && Number.isInteger(parsed.generation) && parsed.generation >= 1
        ? parsed.generation
        : undefined;
    if (generation === undefined) return undefined;
    // 要求明确的凭据类别
    const credKind =
      typeof parsed.credKind === "string" && VALID_CRED_KINDS.has(parsed.credKind as CredentialBindingKind)
        ? (parsed.credKind as CredentialBindingKind)
        : undefined;
    if (!credKind) return undefined;
    if (parsed.kind === "builtin") {
      return {
        providerId,
        kind: "builtin",
        credKind,
        generation,
      };
    }
    const api = typeof parsed.api === "string" && parsed.api.trim() ? parsed.api.trim() : "";
    const origin = typeof parsed.origin === "string" && parsed.origin.trim() ? parsed.origin.trim() : "";
    const target = typeof parsed.target === "string" && parsed.target.trim() ? parsed.target.trim() : "";
    const modelApis = stringRecord(parsed.modelApis);
    if (!api || !origin || !target || !modelApis || !Object.keys(modelApis).length) {
      return undefined;
    }
    return {
      providerId,
      kind: "custom",
      credKind,
      origin,
      target,
      api,
      modelApis,
      generation,
    };
  } catch {
    return undefined;
  }
}

export function bindingForProvider(
  provider: ProviderSettings,
  generation = 1,
  credKind: CredentialBindingKind = "api_key",
): ProviderCredentialBinding {
  const safeGen = Number.isInteger(generation) && generation >= 1 ? generation : 1;
  if (provider.kind === "builtin") {
    return { providerId: provider.id, kind: "builtin", credKind, generation: safeGen };
  }
  return {
    providerId: provider.id,
    kind: "custom",
    credKind,
    origin: normalizedOriginOf(provider.baseUrl),
    target: normalizedTargetOf(provider.baseUrl),
    api: provider.api,
    modelApis: modelApisForProvider(provider),
    generation: safeGen,
  };
}

/**
 * 严格校验已存凭据绑定与当前服务商配置完全一致：
 * - 缺失、损坏、缺代际/缺凭据类别、半份绑定一律返回 false（绝不放行）；
 * - 必须同时匹配 providerId、kind、规范化源、含租户含义的完整目标路径、主协议与完整模型级有效路由；
 * - 若传入期望代际或凭据类别，同样强校验一致。
 */
export function bindingMatchesProvider(
  binding: ProviderCredentialBinding | undefined,
  provider: ProviderSettings,
  expected?: { credKind?: CredentialBindingKind; generation?: number },
): boolean {
  if (!binding) return false;
  if (!Number.isInteger(binding.generation) || binding.generation < 1) return false;
  if (binding.providerId !== provider.id.toLowerCase()) return false;
  if (binding.kind !== provider.kind) return false;
  if (expected?.credKind !== undefined && binding.credKind !== expected.credKind) return false;
  if (expected?.generation !== undefined && binding.generation !== expected.generation) return false;
  if (provider.kind === "custom") {
    const origin = normalizedOriginOf(provider.baseUrl);
    const target = normalizedTargetOf(provider.baseUrl);
    if (!origin || !target) return false;
    if (binding.origin !== origin) return false;
    if (binding.target !== target) return false;
    if (binding.api !== provider.api) return false;
    if (!binding.modelApis) return false;
    const expectedModels = modelApisForProvider(provider);
    const expectedEntries = Object.entries(expectedModels);
    if (Object.keys(binding.modelApis).length !== expectedEntries.length) return false;
    for (const [modelId, expectedApi] of expectedEntries) {
      if (binding.modelApis[modelId] !== expectedApi) return false;
    }
  }
  return true;
}

export function writeCredentialBinding(home: string, id: string, binding: ProviderCredentialBinding | undefined): void {
  writeSecret(home, providerBindingSecretName(id), binding ? JSON.stringify(binding) : "");
}

export function providerSecretHeaders(home: string, id: string): Record<string, string> {
  return parseSecretHeaders(readSecrets(home)[providerHeadersSecretName(id)]);
}

function serializeSecretHeaders(headers: Record<string, string> | undefined): string {
  const clean = stringRecord(headers);
  return clean ? JSON.stringify(clean) : "";
}

function serializeSecretModelHeaders(
  modelHeaders: Record<string, Record<string, string>> | undefined,
): string {
  const clean: Record<string, Record<string, string>> = {};
  for (const [modelId, headers] of Object.entries(modelHeaders ?? {})) {
    const valid = stringRecord(headers);
    if (valid) clean[modelId] = valid;
  }
  return Object.keys(clean).length ? JSON.stringify(clean) : "";
}

function mergeHeaders(
  base: Record<string, string> | undefined,
  override: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!base && !override) return undefined;
  const merged: Record<string, string> = { ...(base ?? {}) };
  for (const [name, value] of Object.entries(override ?? {})) {
    const lower = name.toLowerCase();
    for (const existing of Object.keys(merged)) {
      if (existing.toLowerCase() === lower) delete merged[existing];
    }
    merged[name] = value;
  }
  return Object.keys(merged).length ? merged : undefined;
}

function hasHeaderCaseInsensitive(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

/** 当前 pi 引擎已注册的协议列表。 */
export function supportedEngineApis(): string[] {
  return getApiProviders().map((provider) => provider.api);
}

/** 校验 pi 引擎是否认识该协议；不认识时给出可执行提示。 */
function assertEngineSupportsApi(runtime: ModelRuntime, providerId: string, api: string): void {
  if (getApiProvider(api)) return;
  const existing = runtime.getProvider(providerId);
  if (existing?.getModels().some((model) => model.api === api)) return;
  const supported = supportedEngineApis();
  const hint = supported.length
    ? `当前 pi 引擎支持的协议：${supported.join("、")}。请修改服务商「${providerId}」的协议，或先安装/启用提供该协议的 pi 扩展。`
    : `请检查服务商「${providerId}」的协议配置，或先安装/启用提供该协议的 pi 扩展。`;
  throw new Error(`注册服务商「${providerId}」失败：pi 引擎不支持协议「${api}」。${hint}`);
}

function assertEngineSupportsProvider(runtime: ModelRuntime, provider: ProviderSettings): void {
  if (provider.kind !== "custom") return;
  const checkedUrl = validateProviderBaseUrl(provider.baseUrl);
  const apis = [provider.api, ...provider.models.map((m) => trim(m.extra?.api)).filter(Boolean)];
  for (const api of apis) {
    if (CUSTOM_UNSUPPORTED_APIS.has(api)) {
      throw new Error(
        `注册服务商「${provider.id}」失败：协议「${api}」不支持安全自定义端点传输，请改用内置服务商（如 amazon-bedrock）配置显式 API Key。`,
      );
    }
    if (api === "pi-messages" && checkedUrl.url.search) {
      throw new Error(
        `注册服务商「${provider.id}」失败：协议「pi-messages」的服务地址不支持查询参数，请移除 URL 中的查询参数。`,
      );
    }
    assertEngineSupportsApi(runtime, provider.id, api);
  }
}

/** 保留基础 URL 中的合法查询参数，在 pathname 末尾追加接口路径（如 /models 或 /v1/models）。 */
function appendPathPreservingSearch(baseUrl: string, suffix: string): string {
  const url = new URL(baseUrl);
  const cleanBasePath = url.pathname.replace(/\/+$/, "");
  const cleanSuffix = suffix.startsWith("/") ? suffix : `/${suffix}`;
  url.pathname = `${cleanBasePath}${cleanSuffix}`;
  return url.toString();
}

/** 从提交的 body 中提取全部请求头（所有请求头默认按秘密存储），并禁止命令型请求头与伪装订阅令牌；记录显式提交的模型 ID（空对象可删除旧头）。 */
function extractSubmittedHeaders(raw: unknown): {
  providerHeadersSubmitted: boolean;
  providerHeaders?: Record<string, string>;
  modelHeadersSubmitted: boolean;
  submittedModelHeaderIds: Set<string>;
  modelHeaders?: Record<string, Record<string, string>>;
} {
  if (!isRecord(raw)) {
    return {
      providerHeadersSubmitted: false,
      modelHeadersSubmitted: false,
      submittedModelHeaderIds: new Set(),
    };
  }
  let providerHeadersSubmitted = false;
  let providerHeaders: Record<string, string> | undefined;
  const rawProviderHeaders = isRecord(raw.extra) && "headers" in raw.extra
    ? raw.extra.headers
    : ("headers" in raw ? raw.headers : undefined);
  if (rawProviderHeaders !== undefined) {
    providerHeadersSubmitted = true;
    const split = splitAuthHeaders(rawProviderHeaders, { literalOnly: true });
    if (split.hasCommandHeader) {
      throw new Error("请求头不支持命令型配置（!command）。");
    }
    if (split.hasBlockedSubscriptionToken) {
      throw new Error("请求头包含被禁用的订阅 OAuth 令牌特征，已拒绝保存。");
    }
    providerHeaders = split.secret;
  }

  let modelHeadersSubmitted = false;
  const submittedModelHeaderIds = new Set<string>();
  const modelHeaders: Record<string, Record<string, string>> = {};
  if (Array.isArray(raw.models)) {
    for (const entry of raw.models) {
      if (!isRecord(entry)) continue;
      const modelId = trim(entry.id);
      if (!modelId) continue;
      const rawModelHeaders = isRecord(entry.extra) && "headers" in entry.extra
        ? entry.extra.headers
        : ("headers" in entry ? entry.headers : undefined);
      if (rawModelHeaders === undefined) continue;
      modelHeadersSubmitted = true;
      submittedModelHeaderIds.add(modelId);
      const split = splitAuthHeaders(rawModelHeaders, { literalOnly: true });
      if (split.hasCommandHeader) {
        throw new Error(`模型「${modelId}」的请求头不支持命令型配置（!command）。`);
      }
      if (split.hasBlockedSubscriptionToken) {
        throw new Error(`模型「${modelId}」的请求头包含被禁用的订阅 OAuth 令牌特征，已拒绝保存。`);
      }
      if (split.secret) modelHeaders[modelId] = split.secret;
    }
  }
  return {
    providerHeadersSubmitted,
    ...(providerHeaders ? { providerHeaders } : {}),
    modelHeadersSubmitted,
    submittedModelHeaderIds,
    ...(Object.keys(modelHeaders).length ? { modelHeaders } : {}),
  };
}

function trim(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function checkModelList(raw: unknown, providerBaseUrl: string): ProviderModelSetting[] {
  if (!Array.isArray(raw) || !raw.length) throw new Error("兼容接口至少需要一个模型。");
  const models: ProviderModelSetting[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const item = (entry ?? {}) as Record<string, unknown>;
    const id = trim(item.id);
    if (!id) throw new Error("存在未填写 ID 的模型。");
    if (isCommandConfigString(id)) throw new Error("模型 ID 不支持命令型配置。");
    if (seen.has(id)) throw new Error(`模型重复：${id}。`);
    seen.add(id);

    // 禁止模型级 apiKey 混入公开配置或命令型值
    const rawModelApiKey = typeof item.apiKey === "string"
      ? item.apiKey
      : (isRecord(item.extra) && typeof item.extra.apiKey === "string" ? item.extra.apiKey : "");
    if (rawModelApiKey.trim()) {
      throw new Error(`模型「${id}」不允许在公开配置中携带 apiKey。`);
    }

    // 禁止模型级 baseUrl 指向不同源或跳出租户路径范围
    const rawModelBaseUrl = typeof item.baseUrl === "string"
      ? item.baseUrl.trim()
      : (isRecord(item.extra) && typeof item.extra.baseUrl === "string" ? item.extra.baseUrl.trim() : "");
    if (rawModelBaseUrl) {
      validateProviderBaseUrl(rawModelBaseUrl);
      if (!isModelUrlWithinProviderTarget(rawModelBaseUrl, providerBaseUrl)) {
        throw new Error(`模型「${id}」的服务地址不能跨源或跳出服务商路径范围。`);
      }
    }

    // 禁止模型级命令型请求头或伪装订阅令牌
    const rawModelHeaders = isRecord(item.extra) && "headers" in item.extra
      ? item.extra.headers
      : ("headers" in item ? item.headers : undefined);
    if (rawModelHeaders !== undefined) {
      const split = splitAuthHeaders(rawModelHeaders, { literalOnly: true });
      if (split.hasCommandHeader) {
        throw new Error(`模型「${id}」的请求头不支持命令型配置（!command）。`);
      }
      if (split.hasBlockedSubscriptionToken) {
        throw new Error(`模型「${id}」的请求头包含被禁用的订阅 OAuth 令牌特征，已拒绝保存。`);
      }
    }

    const name = trim(item.name);
    const input = Array.isArray(item.input)
      ? item.input.filter((kind): kind is "text" | "image" => kind === "text" || kind === "image")
      : [];
    const contextWindow = Number(item.contextWindow);
    const maxTokens = Number(item.maxTokens);
    const extra = sanitizeModelPublicExtra(item.extra);
    models.push({
      id,
      ...(name ? { name } : {}),
      ...(input.length ? { input } : {}),
      ...(typeof item.reasoning === "boolean" ? { reasoning: item.reasoning } : {}),
      ...(Number.isFinite(contextWindow) && contextWindow > 0 ? { contextWindow: Math.round(contextWindow) } : {}),
      ...(Number.isFinite(maxTokens) && maxTokens > 0 ? { maxTokens: Math.round(maxTokens) } : {}),
      ...(extra ? { extra } : {}),
    });
  }
  return models;
}

/** 一个服务商的设置：白名单清洗公开字段、静态保留标识校验、禁止命令型配置与带凭据 URL；不合法就抛错。 */
export function checkProvider(id: string, raw: unknown): ProviderSettings {
  const slug = trim(id).toLowerCase();
  if (!SLUG.test(slug)) throw new Error("服务商标识无效：只能包含小写字母、数字、点和短横线，如 my-proxy。");
  if (isReservedProviderId(slug)) {
    throw new Error(`服务商标识「${slug}」属于插件或系统保留标识，不可手动配置或覆盖。`);
  }
  const input = (raw ?? {}) as Record<string, unknown>;
  if (input.kind === "builtin") return { kind: "builtin", id: slug };
  if (input.kind !== "custom") throw new Error("服务商类型无效：可选值为内置服务商或兼容接口。");
  const name = trim(input.name);
  if (!name) throw new Error("请填写兼容接口名称，如「我的代理」。");
  const api = trim(input.api) as ProviderApi;
  if (!api) {
    throw new Error("请填写协议，如 openai-completions 或 anthropic-messages。");
  }
  if (isCommandConfigString(api)) {
    throw new Error("协议不支持命令型配置。");
  }
  const checkedUrl = validateProviderBaseUrl(trim(input.baseUrl));
  const rawHeaders = isRecord(input.extra) && "headers" in input.extra
    ? input.extra.headers
    : ("headers" in input ? input.headers : undefined);
  if (rawHeaders !== undefined) {
    const split = splitAuthHeaders(rawHeaders, { literalOnly: true });
    if (split.hasCommandHeader) {
      throw new Error("请求头不支持命令型配置（!command）。");
    }
    if (split.hasBlockedSubscriptionToken) {
      throw new Error("请求头包含被禁用的订阅 OAuth 令牌特征，已拒绝保存。");
    }
  }
  const extra = sanitizeProviderPublicExtra(input.extra);
  const custom: CustomProviderSettings = {
    kind: "custom",
    id: slug,
    name,
    api,
    baseUrl: checkedUrl.baseUrl,
    models: checkModelList(input.models, checkedUrl.baseUrl),
    ...(extra ? { extra } : {}),
  };
  return custom;
}

/** 按公开 DTO 字段白名单构造 ProviderView，绝不透传未声明字段或明文凭据。 */
function toPublicProviderView(
  provider: ProviderSettings,
  keyConfigured: boolean,
  oauth?: ProviderOAuthStatus,
  credentialReconfirmRequired?: boolean,
): ProviderView {
  if (provider.kind === "builtin") {
    return {
      kind: "builtin",
      id: provider.id,
      keyConfigured,
      ...(credentialReconfirmRequired ? { credentialReconfirmRequired: true } : {}),
      ...(oauth ? { oauth } : {}),
    };
  }
  const safeExtra = sanitizeProviderPublicExtra(provider.extra);
  const safeModels: ProviderModelSetting[] = provider.models.map((model) => {
    const safeModelExtra = sanitizeModelPublicExtra(model.extra);
    return {
      id: model.id,
      ...(model.name ? { name: model.name } : {}),
      ...(model.input?.length ? { input: [...model.input] } : {}),
      ...(typeof model.reasoning === "boolean" ? { reasoning: model.reasoning } : {}),
      ...(typeof model.contextWindow === "number" ? { contextWindow: model.contextWindow } : {}),
      ...(typeof model.maxTokens === "number" ? { maxTokens: model.maxTokens } : {}),
      ...(safeModelExtra ? { extra: safeModelExtra } : {}),
    };
  });
  return {
    kind: "custom",
    id: provider.id,
    name: provider.name,
    api: provider.api,
    baseUrl: provider.baseUrl,
    models: safeModels,
    ...(safeExtra ? { extra: safeExtra } : {}),
    keyConfigured,
    ...(credentialReconfirmRequired ? { credentialReconfirmRequired: true } : {}),
    ...(oauth ? { oauth } : {}),
  };
}

/** 兼容接口的模型 → 引擎要的模型配置：公开白名单字段透传，全部模型头从 secrets 合并并转义为 SDK 字面量，按模型级协议算思考档。 */
export function engineModels(
  provider: CustomProviderSettings,
  thinking: Record<string, ThinkingLevelMapSetting> | undefined,
  secretModelHeaders?: Record<string, Record<string, string>>,
): ProviderModelConfig[] {
  return provider.models.map((model) => {
    const reasoning = model.reasoning === true;
    const modelApi = trim(model.extra?.api) || provider.api;
    const plan = thinkingPlan(model.id, reasoning, thinking?.[`${provider.id}/${model.id}`], modelApi);
    const extra = sanitizeModelPublicExtra(model.extra) ?? {};
    const escapedHeaders = escapeSdkHeaders(secretModelHeaders?.[model.id]);
    return {
      ...extra,
      ...(escapedHeaders ? { headers: escapedHeaders } : {}),
      id: model.id,
      name: model.name?.trim() || model.id,
      input: model.input?.length ? model.input : ["text"],
      reasoning,
      contextWindow: model.contextWindow ?? DEFAULT_CONTEXT,
      maxTokens: model.maxTokens ?? DEFAULT_MAX_TOKENS,
      cost: { input: 0, output: 0 },
      ...(reasoning ? { thinkingLevelMap: plan.map } : {}),
    } as ProviderModelConfig;
  });
}

/** 从接口返回里挑出模型列表（OpenAI 和 Anthropic 都是 data[]，也认 models[]），并过滤可能回显已知敏感值的模型 ID/名称。 */
export function discoveredModels(
  body: unknown,
  knownSecrets?: Iterable<string>,
): { id: string; name?: string }[] {
  const record = (body ?? {}) as Record<string, unknown>;
  const list = Array.isArray(record.data) ? record.data : Array.isArray(record.models) ? record.models : [];
  const out: { id: string; name?: string }[] = [];
  const seen = new Set<string>();
  const isUnsafe = (value: string) =>
    containsSensitiveFragment(value, knownSecrets) || isDisguisedSubscriptionOAuthToken(value);

  for (const entry of list) {
    if (typeof entry === "string") {
      const id = entry.trim();
      if (id && !seen.has(id) && !isUnsafe(id)) {
        seen.add(id);
        out.push({ id });
      }
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    const id = trim(item.id) || trim(item.name) || trim(item.model);
    const rawName = trim(item.display_name) || trim(item.displayName) || trim(item.name);
    if (!id || seen.has(id) || isUnsafe(id) || (rawName && isUnsafe(rawName))) continue;
    seen.add(id);
    const name = rawName && rawName !== id ? rawName : undefined;
    out.push({ id, ...(name ? { name } : {}) });
  }
  return out;
}

/** 把网络/上游异常映射为安全本地化摘要（仅展示安全 origin，绝不透传完整路径、查询参数、上游原文或凭据）。 */
function mapNetworkError(origin: string, error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  if (/重定向|降级|跨域/.test(raw)) return raw;
  if (/timeout|timed out|abort/i.test(raw)) {
    return `无法连接 ${origin}：15 秒内未响应。`;
  }
  if (/ECONNREFUSED|connection refused/i.test(raw)) {
    return `无法连接 ${origin}：连接被拒绝。`;
  }
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(raw)) {
    return `无法连接 ${origin}：无法解析主机地址。`;
  }
  if (/CERT|TLS|SSL|UNABLE_TO_VERIFY|SELF_SIGNED/i.test(raw)) {
    return `无法连接 ${origin}：TLS 证书校验失败。`;
  }
  return `无法连接 ${origin}：网络请求失败。`;
}

/** 把内置服务商模型测试异常映射为安全摘要（绝不透传上游原文或密钥）。 */
function mapBuiltinTestError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  if (/重定向|降级|跨域/.test(raw)) return raw;
  if (/timeout|timed out|abort/i.test(raw)) return "请求超时：15 秒内未响应。";
  const status = /\b(401|403|404|429|500|502|503|504)\b/.exec(raw)?.[1];
  if (status === "401" || status === "403") return `认证失败（${status}），请检查 API Key 或凭据状态。`;
  if (status === "429") return "请求过于频繁（429），请稍后重试。";
  if (status) return `上游服务返回错误（${status}）。`;
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|fetch failed|network/i.test(raw)) return "无法连接到服务商，请检查网络或代理设置。";
  return "请求未完成，请检查凭据或服务商状态。";
}

export interface ProviderServiceOptions {
  home: string;
  settings: SettingsStore;
  pi: PiHost;
  catalog: ModelCatalog;
  /** models.dev 上这个模型单次最多能输出多少；不知道就是 undefined */
  outputLimit?: (modelId: string) => Promise<number | undefined>;
  /** 测试注入假服务器 */
  fetchImpl?: typeof fetch;
  /** 测试注入可控时钟（默认 Date.now） */
  now?: () => number;
}

export interface ImportFromLocalOptions {
  /** 必填：由 GET /api/providers/import 签发的短期一次性预览 ID */
  previewId: string;
  /** 用户逐项明确同意读取的白名单环境变量（按服务商 id 分组；键必须全在本次所选 ids 内） */
  allowEnv?: Record<string, readonly string[]>;
  /** 明确确认允许通过非本地 HTTP 发送凭据的服务商 id */
  confirmInsecureHttpIds?: readonly string[];
  /** 明确确认以无凭据（仅配置）覆盖已有已认证服务商的 id */
  confirmConfigOnlyIds?: readonly string[];
  /** 仅供测试注入隔离的 env */
  env?: NodeJS.ProcessEnv;
}

interface PreviewItemSnapshot {
  id: string;
  kind: "builtin" | "custom";
  api?: string;
  baseUrl?: string;
  target?: string;
  modelApis?: Record<string, string>;
  keyKind: string;
  envVars: string[];
  allowedEnvVars: string[];
  hasOAuth: boolean;
  exists: boolean;
  existingTarget?: string;
  selectable: boolean;
  insecureHttpWarning: boolean;
  configOnlyOverwrite: boolean;
}

interface ImportPreviewRecord {
  previewId: string;
  createdAt: number;
  expiresAt: number;
  settingsRevision: number;
  source: string;
  modelsFingerprint: SourceFileFingerprint;
  authFingerprint: SourceFileFingerprint;
  items: Map<string, PreviewItemSnapshot>;
}

export interface ValidatedProviderUpdate {
  next: ProviderSettings;
  existing: ProviderSettings | undefined;
  existingBinding: ProviderCredentialBinding | undefined;
  existingBindingValid: boolean;
  kindChanged: boolean;
  targetChanged: boolean;
  apiChanged: boolean;
  modelRouteChanged: boolean;
  /** 本次提交是否会导致清除整家服务商已有凭据（任一路由/目标/协议/种类变更或显式清密） */
  willClearExistingAuth: boolean;
  /** 指定模型（如当前默认对话模型）的有效路由是否发生变化 */
  modelEffectiveApiChanged: (modelId: string) => boolean;
  /** 本次提交为指定模型提供的合并新请求头（服务商级 + 该模型级） */
  effectiveSubmittedHeadersForModel: (modelId: string) => Record<string, string> | undefined;
  /** 本次提交是否为指定模型提供了显式新认证（显式新 Key 或合并到该模型的新请求头） */
  hasExplicitNewAuthForModel: (modelId: string) => boolean;
  explicitKey: string;
  clearKey: boolean;
  clearHeaders: boolean;
  headersMode: "replace" | "clear" | undefined;
  submittedHeaders: ReturnType<typeof extractSubmittedHeaders>;
  hasExplicitNewAuth: boolean;
}

interface OAuthFailureState {
  message: string;
  errorCode: ProviderOAuthErrorCode;
  generation: number;
}

/**
 * 服务商的读写与引擎接线：设置里只存公开白名单字段，Key 与全部请求头存 secrets.json，OAuth 存 engine/auth.json；
 * 每次变动（含外部 apply）串行套进引擎，并让模型名单缓存失效。
 */
export class ProviderService {
  /** 已经套进引擎的服务商（删掉或切换类型时先注销旧注册）。 */
  private applied = new Map<string, ProviderSettings["kind"]>();
  /** 上次成功写给引擎并刷新生效的 modelOverrides（内置服务商的思考档），没变就不重写。 */
  private appliedOverrides?: string;
  /** 最近一次 OAuth 尝试刷新失败的提示（按服务商 id，带结构化错误码与代际；仅在同代际成功、换凭据或删除后清除）。 */
  private oauthRefreshErrors = new Map<string, OAuthFailureState>();
  /** 每个服务商的凭据代际（写入/替换/删除/导入递增），防止旧请求或孤儿条目影响新状态。 */
  private identityGenerations = new Map<string, number>();
  /** 短期一次性导入预览快照（按 previewId 索引）。 */
  private importPreviews = new Map<string, ImportPreviewRecord>();
  private providerPlugins?: ProviderPluginManager;
  /** 正在执行切换/导入/删除的服务商 ID 集合：切换进行中拒绝并发流发包，防止旧模型对象混用新身份。 */
  private mutatingProviders = new Set<string>();
  /** 串行化全部修改与外部 apply 操作，避免并发导入/编辑/插件回调/价格回调互相踩踏。 */
  private mutationChain: Promise<void> = Promise.resolve();
  private closing = false;

  constructor(private readonly options: ProviderServiceOptions) {
    this.bootstrapBindingsAndLegacyMigration();
  }

  /**
   * 启动时同步持久化代际并执行一次性受限的老用户可信迁移：
   * - 仅对升级前已持久化落盘的 settings.json + secrets.json + engine/auth.json
   *   （零 `provider-binding:*` 且无 `_meta:providerBindingsMigrated` 标记）执行一次可信迁移，
   *   覆盖旧版 API Key、合规旧 OAuth、旧服务商级/模型级非命令型请求头及混合配置；
   * - 不合规旧 OAuth（禁用/未准入/过期/缺刷新字段）或含命令型/伪装令牌/损坏 JSON 的旧头不签发绑定，
   *   在状态视图中明确标为 `credentialReconfirmRequired`；
   * - 原子批量写入全部绑定与 `_meta:providerBindingsMigrated`（写盘失败不写 marker）；
   * - 绝不用于新 PUT 提交、恢复包或启动后手工写入的未绑定秘密。
   */
  private bootstrapBindingsAndLegacyMigration(): void {
    let secrets: Record<string, string>;
    try {
      secrets = readSecrets(this.options.home);
    } catch {
      return;
    }
    let hasAnyBinding = false;
    for (const [k, v] of Object.entries(secrets)) {
      if (!k.startsWith("provider-binding:")) continue;
      hasAnyBinding = true;
      const parsed = parseCredentialBinding(v);
      if (parsed) {
        const cur = this.identityGenerations.get(parsed.providerId) ?? 0;
        if (parsed.generation > cur) this.identityGenerations.set(parsed.providerId, parsed.generation);
      }
    }
    if (hasAnyBinding || secrets[LEGACY_BINDINGS_MIGRATED_KEY] === "1") {
      return;
    }

    const persistedProviders = this.settings.settings.providers;
    if (!persistedProviders.length) return;

    const legacyAuthMap = this.options.pi.readRawStoredCredentialsSync();
    // auth.json 损坏、符号链接或超限时安全中止本次迁移：绝不写迁移 marker，待修复后下次启动可重试
    if (legacyAuthMap === undefined) return;
    const currentNow = this.now();

    const updates: Record<string, string> = {};
    const migratedIds: string[] = [];
    let hasAnyLegacyMaterial = false;

    for (const provider of persistedProviders) {
      const idLower = provider.id.toLowerCase();
      if (isReservedProviderId(idLower)) continue;

      const rawKey = secrets[providerKeyName(provider.id)]?.trim() ?? "";
      const validKey =
        Boolean(rawKey) &&
        !(provider.kind === "builtin" && OAUTH_ONLY_BUILTIN_PROVIDERS.has(idLower)) &&
        !isCommandConfigString(rawKey) &&
        !isDisguisedSubscriptionOAuthToken(rawKey) &&
        !(provider.kind === "builtin" && idLower === "google-vertex" && isVertexPlaceholderApiKey(rawKey));
      const invalidKey = Boolean(rawKey) && !validKey;

      const hdrCheck = inspectLegacyHeadersSecret(
        secrets[providerHeadersSecretName(provider.id)],
        secrets[providerModelHeadersSecretName(provider.id)],
        provider,
      );

      const rawAuth = legacyAuthMap
        ? (legacyAuthMap[provider.id] ?? legacyAuthMap[idLower])
        : undefined;
      let validOAuth = false;
      let invalidOAuth = false;
      let validAuthApiKey = false;
      let invalidAuthApiKey = false;

      if (rawAuth !== undefined) {
        if (rawAuth.type === "oauth") {
          const builtinMeta = STATIC_BUILTIN_BY_ID.get(idLower);
          const hasOAuthAdapter = provider.kind === "builtin" && Boolean(builtinMeta?.auth?.oauth);
          const isSubscriptionBuiltin =
            provider.kind === "builtin" && builtinMeta?.auth?.oauth?.isSubscription === true;
          const admission = checkOAuthAdmission(provider.id, {
            kind: provider.kind,
            isSubscriptionBuiltin,
            allowedSubscriptionOAuth: this.options.pi.allowedSubscriptionOAuth,
          });
          const evaluated = evaluateOAuthCredential(
            provider.id,
            rawAuth as unknown as Record<string, unknown>,
            currentNow,
            { kind: provider.kind, canRefresh: hasOAuthAdapter },
          );
          if (admission.allowed && evaluated.kind === "valid") {
            validOAuth = true;
          } else {
            invalidOAuth = true;
          }
        } else if (rawAuth.type === "api_key") {
          const authKey = typeof rawAuth.key === "string" ? rawAuth.key.trim() : "";
          const ok =
            Boolean(authKey) &&
            !(provider.kind === "builtin" && OAUTH_ONLY_BUILTIN_PROVIDERS.has(idLower)) &&
            !isCommandConfigString(authKey) &&
            !isDisguisedSubscriptionOAuthToken(authKey) &&
            !(provider.kind === "builtin" && idLower === "google-vertex" && isVertexPlaceholderApiKey(authKey));
          if (ok) validAuthApiKey = true;
          else invalidAuthApiKey = true;
        } else {
          invalidOAuth = true;
        }
      }

      if (Boolean(rawKey) || hdrCheck.hasRaw || rawAuth !== undefined) {
        hasAnyLegacyMaterial = true;
      }

      // 存在任一不合规旧凭据时，拒绝签发绑定并保持隔离（界面标 credentialReconfirmRequired）
      if (invalidKey || hdrCheck.invalid || invalidOAuth || invalidAuthApiKey) {
        continue;
      }

      let credKind: CredentialBindingKind | undefined;
      if (validKey || validAuthApiKey) {
        credKind = "api_key";
      } else if (validOAuth) {
        credKind = "oauth";
      } else if (hdrCheck.valid) {
        credKind = "headers";
      }

      if (!credKind) continue;
      updates[providerBindingSecretName(provider.id)] = JSON.stringify(bindingForProvider(provider, 1, credKind));
      migratedIds.push(idLower);
    }

    if (migratedIds.length > 0 || hasAnyLegacyMaterial) {
      updates[LEGACY_BINDINGS_MIGRATED_KEY] = "1";
      try {
        writeSecretsBatch(this.options.home, updates);
        for (const idLower of migratedIds) {
          this.identityGenerations.set(idLower, 1);
        }
      } catch {
        // 迁移写盘失败时不写 marker、不更新内存代际，保持隔离
      }
    }
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  setProviderPlugins(manager: ProviderPluginManager): void {
    this.providerPlugins = manager;
  }

  /** 返回当前服务商的身份代际（与持久化绑定对齐，用于并发请求回调与缓存核对）。 */
  getIdentityGeneration(providerId: string): number {
    const id = providerId.toLowerCase();
    const cached = this.identityGenerations.get(id);
    if (cached !== undefined) return cached;
    try {
      const secrets = readSecrets(this.options.home);
      const parsed = parseCredentialBinding(secrets[providerBindingSecretName(providerId)] ?? secrets[providerBindingSecretName(id)]);
      if (parsed) {
        this.identityGenerations.set(id, parsed.generation);
        return parsed.generation;
      }
    } catch {
      // ignore read failure
    }
    return 1;
  }

  private beginProviderMutation(ids: Iterable<string>): void {
    for (const pid of ids) {
      const idLower = pid.trim().toLowerCase();
      if (!idLower) continue;
      this.mutatingProviders.add(idLower);
      this.options.pi.abortActiveBedrockRequests(
        pid,
        `服务商「${pid}」的配置或凭据在请求期间发生变化，已中止发送，请重新发送消息。`,
      );
    }
  }

  private endProviderMutation(ids: Iterable<string>): void {
    for (const pid of ids) {
      const idLower = pid.trim().toLowerCase();
      if (!idLower) continue;
      this.mutatingProviders.delete(idLower);
    }
  }

  private bumpIdentityGeneration(providerId: string): number {
    const id = providerId.toLowerCase();
    const next = this.getIdentityGeneration(id) + 1;
    this.identityGenerations.set(id, next);
    this.options.pi.abortActiveBedrockRequests(
      providerId,
      `服务商「${providerId}」的配置或凭据在请求期间发生变化，已中止发送，请重新发送消息。`,
    );
    return next;
  }

  recordOAuthRefreshFailure(
    providerId: string,
    message?: string,
    errorCode: ProviderOAuthErrorCode = "refresh_failed",
    generation?: number,
  ): void {
    const id = providerId.toLowerCase();
    const currentGen = this.getIdentityGeneration(id);
    if (generation !== undefined && generation !== currentGen) return;
    this.oauthRefreshErrors.set(id, {
      message: message || oauthReloginHint(id),
      errorCode,
      generation: currentGen,
    });
  }

  clearOAuthRefreshFailure(providerId: string, generation?: number): void {
    const id = providerId.toLowerCase();
    const currentGen = this.getIdentityGeneration(id);
    if (generation !== undefined && generation !== currentGen) return;
    this.oauthRefreshErrors.delete(id);
  }

  /** 停止接收新修改与外部 apply，并排空进行中的操作。 */
  async beginShutdownAndDrain(): Promise<void> {
    this.closing = true;
    this.options.pi.abortAllActiveBedrockRequests("服务正在关闭，已中止模型请求。");
    await this.mutationChain.catch(() => undefined);
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closing) {
      return Promise.reject(new Error("服务正在关闭，无法修改或刷新服务商配置。"));
    }
    const prev = this.mutationChain;
    const op = prev.catch(() => undefined).then(() => {
      if (this.closing) throw new Error("服务正在关闭，无法修改或刷新服务商配置。");
      return fn();
    });
    this.mutationChain = op.then(() => undefined, () => undefined);
    return op;
  }

  private get settings(): SettingsStore {
    return this.options.settings;
  }

  private pluginIds(): Set<string> {
    return new Set(this.providerPlugins?.registeredHobProviderIds() ?? []);
  }

  private isPluginOrReservedId(id: string): boolean {
    const lower = id.trim().toLowerCase();
    return isReservedProviderId(lower) || this.pluginIds().has(lower);
  }

  /** 检查某个服务商 ID 是否已被非插件用户设置占用（供插件启用前冲突拒绝）。 */
  hasConflictingConfiguredProvider(id: string): boolean {
    const lower = id.trim().toLowerCase();
    return this.settings.settings.providers.some((p) => p.id.toLowerCase() === lower);
  }

  /** 计算严格分区下的内置服务商目录（含 SDK 内置与测试注入的 nativeProviders，不含自定义扩展和插件）。 */
  private builtinCatalogMap(runtime: ModelRuntime): Map<string, ReturnType<ModelRuntime["getProviders"]>[number]> {
    const out = new Map<string, ReturnType<ModelRuntime["getProviders"]>[number]>();
    for (const provider of runtime.getProviders()) {
      const id = provider.id.toLowerCase();
      if (this.isPluginOrReservedId(id)) continue;
      // 仅由 custom extension 注册的非内置服务商不进入 builtin 分区
      if (runtime.getRegisteredProviderConfig(provider.id) && !STATIC_SDK_BUILTIN_IDS.has(id)) continue;
      out.set(provider.id, provider);
    }
    return out;
  }

  /** 校验 builtin / plugin / custom 严格 ID 分区。 */
  private assertValidPartition(runtime: ModelRuntime, provider: ProviderSettings): void {
    const id = provider.id.toLowerCase();
    if (this.isPluginOrReservedId(id)) {
      throw new Error(`服务商标识「${provider.id}」属于插件或系统保留标识，不可手动配置或覆盖。`);
    }
    const builtinMap = this.builtinCatalogMap(runtime);
    const isBuiltinId =
      builtinMap.has(provider.id) ||
      STATIC_SDK_BUILTIN_IDS.has(id) ||
      BLOCKED_SUBSCRIPTION_OAUTH_PROVIDERS.has(id);
    if (provider.kind === "custom" && isBuiltinId) {
      throw new Error(`服务商标识「${provider.id}」与内置服务商冲突，禁止作为兼容接口保存。`);
    }
    if (provider.kind === "builtin" && !builtinMap.has(provider.id)) {
      throw new Error(`未知的内置服务商「${provider.id}」。`);
    }
  }

  /** 判定内置服务商是否支持 API Key。 */
  private builtinSupportsApiKey(runtime: ModelRuntime, providerId: string): boolean {
    const id = providerId.trim().toLowerCase();
    if (OAUTH_ONLY_BUILTIN_PROVIDERS.has(id)) return false;
    const runtimeProvider = runtime.getProvider(providerId);
    if (!runtimeProvider) return false;
    return Boolean(runtimeProvider.auth.apiKey);
  }

  /** 判定某个内置服务商的 OAuth 是否获得准入。 */
  private isBuiltinOAuthAdmitted(runtime: ModelRuntime, providerId: string): boolean {
    const runtimeProvider = runtime.getProvider(providerId);
    if (!runtimeProvider?.auth.oauth) return false;
    return checkOAuthAdmission(providerId, {
      kind: "builtin",
      isSubscriptionBuiltin: runtimeProvider.auth.oauth.isSubscription === true,
      allowedSubscriptionOAuth: this.options.pi.allowedSubscriptionOAuth,
    }).allowed;
  }

  /**
   * 供 PiHost `EngineAuthStore` 回调的授权与代际检查：
   * - 阻止 auth.json 中的孤儿条目（不在 settings.providers 中）独立生效
   * - 要求 secrets.json 中存在完整且与当前设置、凭据类别和持久代际完全匹配的绑定元数据
   * - 校验 OAuth 准入、时间有效性与不可刷新凭据的 5 分钟阈值
   */
  authorizeStoredCredential(providerId: string, credential: Credential): boolean {
    const id = providerId.trim().toLowerCase();
    if (!id || this.isPluginOrReservedId(id)) return false;
    const provider = this.settings.settings.providers.find((p) => p.id.toLowerCase() === id);
    if (!provider) return false;

    let secrets: Record<string, string>;
    try {
      secrets = readSecrets(this.options.home);
    } catch {
      return false;
    }
    const binding = parseCredentialBinding(secrets[providerBindingSecretName(provider.id)]);
    const expectedCredKind: CredentialBindingKind = credential.type === "oauth" ? "oauth" : "api_key";
    const currentGen = this.getIdentityGeneration(provider.id);
    if (!bindingMatchesProvider(binding, provider, { credKind: expectedCredKind, generation: currentGen })) {
      return false;
    }

    if (credential.type === "oauth") {
      if (!isValidOAuthCredential(credential, id)) return false;
      const admission = checkOAuthAdmission(id, {
        kind: provider.kind,
        allowedSubscriptionOAuth: this.options.pi.allowedSubscriptionOAuth,
      });
      if (!admission.allowed) return false;
      const isStatic = STATIC_OAUTH_PROVIDERS.has(id) && credential.expires >= MAX_DISPLAY_EXPIRES_MS;
      if (isStatic) return true;
      const canRefresh =
        provider.kind === "builtin" &&
        hasRequiredOAuthRefreshFields(id, credential as unknown as Record<string, unknown>);
      if (!canRefresh) {
        const earliestUnusable = Math.max(0, credential.expires - OAUTH_REFRESH_THRESHOLD_MS);
        if (this.now() >= earliestUnusable) return false;
      }
      return true;
    }
    if (credential.type === "api_key") {
      if (provider.kind === "builtin" && OAUTH_ONLY_BUILTIN_PROVIDERS.has(id)) return false;
      if (provider.kind === "builtin" && id === "google-vertex" && isVertexPlaceholderApiKey(credential.key)) {
        return false;
      }
      return (
        typeof credential.key === "string" &&
        credential.key.trim() !== "" &&
        !isCommandConfigString(credential.key) &&
        !isDisguisedSubscriptionOAuthToken(credential.key)
      );
    }
    return false;
  }

  /**
   * 供 PiHost 传输边界在认证解析前与每跳 fetch 前同步复验：
   * - 切换进行中或服务关闭中直接拒绝发包
   * - 校验旧会话持有的 Model 对象（provider、modelId、有效协议、baseUrl 目标）与当前已确认设置一致
   * - 校验绑定有效性并返回当前代际、目标边界与显式 API Key 状态
   */
  verifyRequestTarget(model: {
    provider: string;
    id: string;
    api: string;
    baseUrl?: string;
  }): RequestTargetVerification {
    if (this.closing) {
      return { ok: false, reason: "服务正在关闭，已拒绝发送模型请求。" };
    }
    const idLower = model.provider.trim().toLowerCase();
    if (!idLower) {
      return { ok: false, reason: "未指定服务商，已拒绝发送请求。" };
    }
    if (this.mutatingProviders.has(idLower)) {
      return { ok: false, reason: `服务商「${model.provider}」正在切换配置或凭据，请稍候重新发送消息。` };
    }
    const generation = this.getIdentityGeneration(model.provider);
    if (this.isPluginOrReservedId(idLower)) {
      return {
        ok: true,
        generation,
        expectedTarget: normalizedTargetOf(model.baseUrl) || undefined,
        isBuiltin: false,
        hasExplicitApiKey: true,
      };
    }

    const configured = this.settings.settings.providers.find((p) => p.id.toLowerCase() === idLower);
    if (!configured) {
      // 未配置在 settings.providers 中的可能是测试注入的 native provider（如 hob-faux），
      // 或者是已删除的自定义服务商（其旧会话仍持有旧模型对象）或未配置的内置服务商测试调用。
      if (STATIC_SDK_BUILTIN_IDS.has(idLower)) {
        return {
          ok: true,
          generation,
          expectedTarget: normalizedTargetOf(model.baseUrl) || undefined,
          isBuiltin: true,
          hasExplicitApiKey: false,
        };
      }
      if (this.applied.has(model.provider)) {
        return { ok: false, reason: `服务商「${model.provider}」已移除，请重建会话。` };
      }
      return {
        ok: true,
        generation,
        expectedTarget: normalizedTargetOf(model.baseUrl) || undefined,
        isBuiltin: false,
        hasExplicitApiKey: false,
      };
    }

    let secrets: Record<string, string>;
    try {
      secrets = readSecrets(this.options.home);
    } catch {
      return { ok: false, reason: "密钥存储不可安全读取，已中止发送请求。" };
    }
    const binding = parseCredentialBinding(secrets[providerBindingSecretName(configured.id)]);
    const bindingOk = bindingMatchesProvider(binding, configured, { generation });
    const rawKey =
      bindingOk && binding?.credKind === "api_key"
        ? (secrets[providerKeyName(configured.id)]?.trim() ?? "")
        : "";
    const validBoundKey = Boolean(
      rawKey &&
      !isDisguisedSubscriptionOAuthToken(rawKey) &&
      !(model.api === "google-vertex" && isVertexPlaceholderApiKey(rawKey)),
    );

    if (configured.kind === "custom") {
      const modelSetting = configured.models.find((m) => m.id === model.id);
      if (!modelSetting) {
        return { ok: false, reason: `模型「${configured.id}/${model.id}」配置已变更或移除，请重建会话后再试。` };
      }
      const expectedApi = effectiveModelApi(configured, modelSetting);
      if (model.api !== expectedApi) {
        return { ok: false, reason: `模型「${configured.id}/${model.id}」的协议已变更，请重建会话后再试。` };
      }
      const expectedTarget = normalizedTargetOf(configured.baseUrl);
      const modelTarget = normalizedTargetOf(model.baseUrl);
      const modelExtraBase = trim(modelSetting.extra?.baseUrl);
      const allowedModelTarget = modelExtraBase ? normalizedTargetOf(modelExtraBase) : expectedTarget;
      if (!expectedTarget || !modelTarget || (modelTarget !== expectedTarget && modelTarget !== allowedModelTarget)) {
        return { ok: false, reason: `服务商「${configured.id}」的目标地址已变更，旧会话模型已失效，请重建会话后再试。` };
      }
      const hasAnyStored = Boolean(
        secrets[providerKeyName(configured.id)]?.trim() ||
        secrets[providerHeadersSecretName(configured.id)]?.trim() ||
        secrets[providerModelHeadersSecretName(configured.id)]?.trim(),
      );
      if (hasAnyStored && !bindingOk) {
        return { ok: false, reason: `服务商「${configured.id}」的凭据绑定已失效，请重新填写或重新导入后再试。` };
      }
      return {
        ok: true,
        generation,
        expectedTarget: allowedModelTarget || expectedTarget,
        isBuiltin: false,
        hasExplicitApiKey: validBoundKey,
      };
    }

    // builtin
    const hasAnyStored = Boolean(secrets[providerKeyName(configured.id)]?.trim());
    if (hasAnyStored && !bindingOk) {
      return { ok: false, reason: `内置服务商「${configured.id}」的凭据绑定已失效，请重新填写或重新导入后再试。` };
    }
    return {
      ok: true,
      generation,
      expectedTarget: normalizedTargetOf(model.baseUrl) || undefined,
      isBuiltin: true,
      hasExplicitApiKey: validBoundKey,
    };
  }

  /** 供 ModelCatalog 查询所有使用不可刷新 OAuth 的服务商的最晚可用时间戳（ms）。读取失败时不视为无限期有效。 */
  async providerUsabilityDeadlines(): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    let secrets: Record<string, string>;
    try {
      secrets = readSecrets(this.options.home);
    } catch {
      // secrets.json 不可读时保守把全部已配置服务商标为不可用，绝不误判为无限期有效
      for (const provider of this.settings.settings.providers) {
        out.set(provider.id, 0);
      }
      return out;
    }
    const runtime = await this.options.pi.runtime();
    for (const provider of this.settings.settings.providers) {
      const binding = parseCredentialBinding(secrets[providerBindingSecretName(provider.id)]);
      const bindingOk = bindingMatchesProvider(binding, provider, {
        generation: this.getIdentityGeneration(provider.id),
      });
      const hasBoundKey =
        bindingOk &&
        binding?.credKind === "api_key" &&
        Boolean(secrets[providerKeyName(provider.id)]?.trim()) &&
        !isDisguisedSubscriptionOAuthToken(secrets[providerKeyName(provider.id)]);
      if (hasBoundKey) continue;
      if (!bindingOk) continue;

      let rawCred: Credential | undefined;
      try {
        rawCred = await this.options.pi.readRawStoredCredential(provider.id);
      } catch {
        // 读取 auth.json 失败时不能丢失 deadline 把未知状态当无限期有效
        if (binding?.credKind === "oauth") {
          out.set(provider.id, 0);
        }
        continue;
      }
      if (rawCred?.type !== "oauth") continue;
      const id = provider.id.toLowerCase();
      if (!isValidOAuthCredential(rawCred, id)) {
        out.set(provider.id, 0);
        continue;
      }
      const isStatic = STATIC_OAUTH_PROVIDERS.has(id) && rawCred.expires >= MAX_DISPLAY_EXPIRES_MS;
      if (isStatic) continue;
      const hasAdapter = provider.kind === "builtin" && Boolean(runtime.getProvider(provider.id)?.auth.oauth);
      const canRefresh = hasAdapter && hasRequiredOAuthRefreshFields(id, rawCred as unknown as Record<string, unknown>);
      if (!canRefresh) {
        out.set(provider.id, Math.max(0, rawCred.expires - OAUTH_REFRESH_THRESHOLD_MS));
      }
    }
    return out;
  }

  /** 供 PiHost 出口错误脱敏收集某服务商当前的已知秘密值（绝不向外暴露）。 */
  collectKnownSecrets(providerId: string): string[] {
    const out: string[] = [];
    const push = (v: unknown) => {
      if (typeof v === "string" && v.trim().length >= 6) out.push(v.trim());
    };
    try {
      const secrets = readSecrets(this.options.home);
      push(secrets[providerKeyName(providerId)]);
      for (const v of Object.values(parseSecretHeaders(secrets[providerHeadersSecretName(providerId)]))) push(v);
      for (const hdrs of Object.values(parseSecretModelHeaders(secrets[providerModelHeadersSecretName(providerId)]))) {
        for (const v of Object.values(hdrs)) push(v);
      }
    } catch {
      // ignore secret read error when collecting redaction patterns
    }
    return out;
  }

  /**
   * 公共入口：在任何探测或提交前统一校验分区、模型级有效协议、目标变化、绑定状态与凭据资格。
   * 供 PUT /api/providers/:id 与 settings-areas update_settings 共用。
   */
  async validateProviderUpdate(id: string, body: unknown): Promise<ValidatedProviderUpdate> {
    const bodyObj = isRecord(body) ? body : {};
    const rawKey = typeof bodyObj.key === "string" ? bodyObj.key : "";
    if (isCommandConfigString(rawKey)) {
      throw new Error("不支持命令型 API Key 配置（!command）。");
    }
    if (isDisguisedSubscriptionOAuthToken(rawKey)) {
      throw new Error("检测到被禁用的订阅 OAuth 令牌特征，已拒绝作为 API Key 保存。");
    }
    const explicitKey = rawKey.trim();
    const clearKey = bodyObj.clearKey === true;
    const clearHeaders = bodyObj.clearHeaders === true;
    const headersMode =
      bodyObj.headersMode === "replace" || bodyObj.headersMode === "clear" ? bodyObj.headersMode : undefined;

    const submittedHeaders = extractSubmittedHeaders(body);
    const next = checkProvider(id, body);
    const runtime = await this.options.pi.runtime();
    this.assertValidPartition(runtime, next);
    if (next.kind === "custom") {
      assertEngineSupportsProvider(runtime, next);
      const usesVertex =
        next.api === "google-vertex" || next.models.some((m) => effectiveModelApi(next, m) === "google-vertex");
      if (usesVertex && explicitKey && isVertexPlaceholderApiKey(explicitKey)) {
        throw new Error("Google Vertex 禁止使用占位 API Key 触发本地 ADC 回退，请填写有效 API Key。");
      }
    } else if (explicitKey && !this.builtinSupportsApiKey(runtime, next.id)) {
      throw new Error(`内置服务商「${next.id}」不支持 API Key 认证，已拒绝保存 API Key。`);
    } else if (next.id === "google-vertex" && explicitKey && isVertexPlaceholderApiKey(explicitKey)) {
      throw new Error("Google Vertex 禁止使用占位 API Key 触发本地 ADC 回退，请填写有效 API Key。");
    } else if (BLOCKED_SUBSCRIPTION_OAUTH_PROVIDERS.has(next.id) && !this.builtinSupportsApiKey(runtime, next.id)) {
      throw new Error(`内置服务商「${next.id}」已禁用，无法配置。`);
    }

    const existing = this.settings.settings.providers.find((provider) => provider.id === next.id);
    const secrets = readSecrets(this.options.home);
    const existingBinding = parseCredentialBinding(secrets[providerBindingSecretName(next.id)]);
    const existingBindingValid = existing
      ? bindingMatchesProvider(existingBinding, existing, { generation: this.getIdentityGeneration(next.id) })
      : false;

    const kindChanged = Boolean(existing && existing.kind !== next.kind);
    const targetChanged = Boolean(
      existing?.kind === "custom" &&
      next.kind === "custom" &&
      normalizedTargetOf(existing.baseUrl) !== normalizedTargetOf(next.baseUrl),
    );
    const apiChanged = Boolean(
      existing?.kind === "custom" &&
      next.kind === "custom" &&
      existing.api !== next.api,
    );

    const existingModelApis = existing?.kind === "custom" ? modelApisForProvider(existing) : {};
    const nextModelApis = next.kind === "custom" ? modelApisForProvider(next) : {};
    let modelRouteChanged = false;
    if (existing?.kind === "custom" && next.kind === "custom") {
      for (const [modelId, nextApi] of Object.entries(nextModelApis)) {
        const prevApi = existingModelApis[modelId];
        if (prevApi !== undefined) {
          if (prevApi !== nextApi) {
            modelRouteChanged = true;
            break;
          }
        } else if (nextApi !== existing.api) {
          // 新增模型使用了与服务商原主协议不同的模型级协议
          modelRouteChanged = true;
          break;
        }
      }
    }

    const willClearExistingAuth = Boolean(
      kindChanged ||
      targetChanged ||
      apiChanged ||
      modelRouteChanged ||
      clearKey ||
      clearHeaders ||
      headersMode === "clear" ||
      headersMode === "replace",
    );

    const modelEffectiveApiChanged = (modelId: string): boolean => {
      if (!existing || existing.kind !== "custom" || next.kind !== "custom") return true;
      return existingModelApis[modelId] !== nextModelApis[modelId];
    };

    const effectiveSubmittedHeadersForModel = (modelId: string): Record<string, string> | undefined => {
      if (clearHeaders || headersMode === "clear") return undefined;
      const provHdrs = submittedHeaders.providerHeadersSubmitted ? submittedHeaders.providerHeaders : undefined;
      const modelHdrs = submittedHeaders.modelHeadersSubmitted ? submittedHeaders.modelHeaders?.[modelId] : undefined;
      return mergeHeaders(provHdrs, modelHdrs);
    };

    const hasExplicitNewAuthForModel = (modelId: string): boolean => {
      if (explicitKey) return true;
      const merged = effectiveSubmittedHeadersForModel(modelId);
      return Boolean(merged && Object.keys(merged).length > 0);
    };

    const hasExplicitNewAuth = Boolean(
      explicitKey ||
      (submittedHeaders.providerHeadersSubmitted && submittedHeaders.providerHeaders && Object.keys(submittedHeaders.providerHeaders).length > 0) ||
      (submittedHeaders.modelHeadersSubmitted && submittedHeaders.modelHeaders && Object.keys(submittedHeaders.modelHeaders).length > 0),
    );

    return {
      next,
      existing,
      existingBinding,
      existingBindingValid,
      kindChanged,
      targetChanged,
      apiChanged,
      modelRouteChanged,
      willClearExistingAuth,
      modelEffectiveApiChanged,
      effectiveSubmittedHeadersForModel,
      hasExplicitNewAuthForModel,
      explicitKey,
      clearKey,
      clearHeaders,
      headersMode,
      submittedHeaders,
      hasExplicitNewAuth,
    };
  }

  /**
   * 公共入口：核验一个已配置服务商（供 probeModel 等调用方使用）是否具有合法分区、完整有效绑定与未过期凭据。
   * 替代直接按 ID 裸读 secrets.json 的不安全写法。
   */
  async assertAuthorizedForModel(providerId: string): Promise<void> {
    const id = providerId.trim().toLowerCase();
    if (!id) throw new Error("未指定服务商。");
    const runtime = await this.options.pi.runtime();
    if (this.isPluginOrReservedId(id)) {
      if (runtime.getProvider(providerId)) return;
      throw new Error(`服务商「${providerId}」不可用。`);
    }
    // 测试注入的 nativeProviders（如 hob-faux）不在 settings.providers 中，直接按 runtime 确认
    const configured = this.settings.settings.providers.find((p) => p.id === providerId);
    if (!configured) {
      if (runtime.getRegisteredNativeProvider(providerId)) return;
      throw new Error(`服务商「${providerId}」未配置或已删除。`);
    }
    this.assertValidPartition(runtime, configured);
    const secrets = readSecrets(this.options.home);
    const rawKey = secrets[providerKeyName(configured.id)]?.trim() ?? "";
    const rawHeaders = parseSecretHeaders(secrets[providerHeadersSecretName(configured.id)]);
    const rawModelHeaders = parseSecretModelHeaders(secrets[providerModelHeadersSecretName(configured.id)]);
    const rawAuth = await this.options.pi.readRawStoredCredential(configured.id);
    const hasAnyStoredSecret = Boolean(
      rawKey ||
      Object.keys(rawHeaders).length > 0 ||
      Object.keys(rawModelHeaders).length > 0 ||
      rawAuth !== undefined,
    );
    const binding = parseCredentialBinding(secrets[providerBindingSecretName(configured.id)]);
    const expectedGeneration = this.getIdentityGeneration(configured.id);
    const bindingOk = bindingMatchesProvider(binding, configured, { generation: expectedGeneration });
    if (hasAnyStoredSecret && !bindingOk) {
      throw new Error(`服务商「${configured.id}」的凭据绑定与当前配置不符，旧凭据已禁用，请在设置页重新填写或重新导入。`);
    }
    if (rawKey && binding?.credKind !== "api_key") {
      throw new Error(`服务商「${configured.id}」的凭据绑定类型与已存 API Key 不符，旧凭据已禁用，请在设置页重新填写或重新导入。`);
    }
    if (rawKey && isDisguisedSubscriptionOAuthToken(rawKey)) {
      throw new Error(`服务商「${configured.id}」使用了被禁用的订阅 OAuth 令牌，已拒绝访问。`);
    }
    if (!rawKey && rawAuth?.type === "oauth") {
      if (!this.authorizeStoredCredential(configured.id, rawAuth)) {
        throw new Error(`服务商「${configured.id}」的 OAuth 凭据不可用、未获准入或已进入失效窗口，请重新导入。`);
      }
    }
  }

  /**
   * 使用完全隔离的传输客户端探测显式新身份（无历史注册、无 authStore/secrets 回退、无旧头、无宿主环境变量回退、强制受限重定向）。
   */
  async probeIsolatedCustomCandidate(options: {
    provider: CustomProviderSettings;
    modelId: string;
    apiKey?: string;
    headers?: Record<string, string>;
  }): Promise<void> {
    const setting = options.provider.models.find((m) => m.id === options.modelId);
    if (!setting) {
      throw new Error(`服务商「${options.provider.id}」中不存在模型「${options.modelId}」。`);
    }
    const modelApi = effectiveModelApi(options.provider, setting);
    if (CUSTOM_UNSUPPORTED_APIS.has(modelApi)) {
      throw new Error(`协议「${modelApi}」不支持安全自定义探测，请改用内置服务商配置。`);
    }
    const checkedUrl = validateProviderBaseUrl(options.provider.baseUrl);
    if (modelApi === "pi-messages" && checkedUrl.url.search) {
      throw new Error("协议「pi-messages」的服务地址不支持查询参数。");
    }
    if (modelApi === "google-vertex" && isVertexPlaceholderApiKey(options.apiKey)) {
      throw new Error("Google Vertex 探测必须提供有效 API Key，禁止触发本地 ADC 回退。");
    }
    const apiProvider = getApiProvider(modelApi);
    if (!apiProvider) {
      throw new Error(`当前 pi 引擎不支持协议「${modelApi}」。`);
    }
    if (isDisguisedSubscriptionOAuthToken(options.apiKey)) {
      throw new Error("检测到被禁用的订阅 OAuth 令牌特征，已拒绝探测。");
    }
    if (options.headers && Object.values(options.headers).some((v) => isDisguisedSubscriptionOAuthToken(v))) {
      throw new Error("请求头包含被禁用的订阅 OAuth 令牌特征，已拒绝探测。");
    }
    const knownSecrets: string[] = [];
    if (options.apiKey?.trim()) knownSecrets.push(options.apiKey.trim());
    for (const v of Object.values(options.headers ?? {})) {
      if (v.trim()) knownSecrets.push(v.trim());
    }
    const candidateModel = {
      ...(sanitizeModelPublicExtra(setting.extra) ?? {}),
      id: setting.id,
      name: setting.name?.trim() || setting.id,
      api: modelApi,
      provider: options.provider.id,
      baseUrl: options.provider.baseUrl,
      reasoning: setting.reasoning === true,
      input: setting.input?.length ? setting.input : (["text"] as ("text" | "image")[]),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: setting.contextWindow ?? DEFAULT_CONTEXT,
      maxTokens: setting.maxTokens ?? DEFAULT_MAX_TOKENS,
    };
    const safeFetch = createSafeRedirectFetch(this.options.fetchImpl ?? globalThis.fetch, {
      expectedTarget: checkedUrl.target,
    });
    const probeOptions: Record<string, unknown> = {
      ...(options.apiKey ? { apiKey: options.apiKey } : {}),
      ...(options.headers && Object.keys(options.headers).length ? { headers: options.headers } : {}),
      fetch: safeFetch,
      maxTokens: 8,
      signal: AbortSignal.timeout(DISCOVER_TIMEOUT_MS),
    };
    if (modelApi === "azure-openai-responses") {
      const cleanPath = checkedUrl.url.pathname.replace(/\/+$/, "");
      probeOptions.azureBaseUrl = `${checkedUrl.origin}${cleanPath === "/" ? "" : cleanPath}`;
      const apiVer = checkedUrl.url.searchParams.get("api-version")?.trim();
      if (apiVer) probeOptions.azureApiVersion = apiVer;
      probeOptions.azureDeploymentName = setting.id;
    }
    try {
      const stream = apiProvider.streamSimple(
        candidateModel as never,
        { messages: [{ role: "user", content: "Hi", timestamp: Date.now() }] } as never,
        probeOptions as never,
      );
      const result = await stream.result();
      if (result.stopReason === "error" || result.stopReason === "aborted") {
        throw new Error(
          sanitizeModelErrorMessage(result.errorMessage || "请求未完成。", {
            providerId: options.provider.id,
            knownSecrets,
          }),
        );
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(
        sanitizeModelErrorMessage(msg, { providerId: options.provider.id, knownSecrets }),
      );
    }
  }

  private async views(runtime: ModelRuntime): Promise<ProviderView[]> {
    const secrets = readSecrets(this.options.home);
    const currentNow = this.now();
    return Promise.all(
      this.settings.settings.providers.map(async (provider) => {
        const binding = parseCredentialBinding(secrets[providerBindingSecretName(provider.id)]);
        const expectedGen = this.getIdentityGeneration(provider.id);
        const bindingOk = bindingMatchesProvider(binding, provider, { generation: expectedGen });
        const rawKey = secrets[providerKeyName(provider.id)]?.trim() ?? "";
        const rawProviderHeadersStr = secrets[providerHeadersSecretName(provider.id)]?.trim() ?? "";
        const rawModelHeadersStr = secrets[providerModelHeadersSecretName(provider.id)]?.trim() ?? "";
        let rawAuth: Credential | undefined;
        let authReadFailed = false;
        try {
          rawAuth = await this.options.pi.readRawStoredCredential(provider.id);
        } catch {
          authReadFailed = true;
        }
        const hasAnyStoredSecret = Boolean(
          rawKey ||
          rawProviderHeadersStr ||
          rawModelHeadersStr ||
          rawAuth !== undefined,
        );

        if (!bindingOk) {
          return toPublicProviderView(provider, false, undefined, hasAnyStoredSecret || authReadFailed);
        }

        if (binding?.credKind === "api_key") {
          const keyConfigured =
            Boolean(rawKey) &&
            !isDisguisedSubscriptionOAuthToken(rawKey) &&
            !(provider.kind === "builtin" && !this.builtinSupportsApiKey(runtime, provider.id));
          if (keyConfigured) {
            return toPublicProviderView(provider, true);
          }
          return toPublicProviderView(provider, false, undefined, hasAnyStoredSecret || authReadFailed);
        }

        if (binding?.credKind !== "oauth") {
          const hasUnexpectedCred = Boolean(rawKey || rawAuth !== undefined || authReadFailed);
          return toPublicProviderView(provider, false, undefined, hasUnexpectedCred);
        }

        if (authReadFailed || rawAuth?.type !== "oauth") {
          return toPublicProviderView(provider, false, undefined, hasAnyStoredSecret || authReadFailed);
        }
        if (!isValidOAuthCredential(rawAuth, provider.id)) {
          return toPublicProviderView(provider, false, undefined, true);
        }
        // 二次核验准入边界（防止恢复或手工篡改 auth.json 绕过）
        const admission = checkOAuthAdmission(provider.id, {
          kind: provider.kind,
          isSubscriptionBuiltin:
            provider.kind === "builtin" && runtime.getProvider(provider.id)?.auth.oauth?.isSubscription === true,
          allowedSubscriptionOAuth: this.options.pi.allowedSubscriptionOAuth,
        });
        if (!admission.allowed) {
          return toPublicProviderView(provider, false, undefined, true);
        }
        const hasAdapter = provider.kind === "builtin" && Boolean(runtime.getProvider(provider.id)?.auth.oauth);
        const status = oauthStatusFromCredential(rawAuth, {
          now: currentNow,
          canRefresh: hasAdapter,
          providerId: provider.id,
        });
        const refreshError = this.oauthRefreshErrors.get(provider.id.toLowerCase());
        const oauth: ProviderOAuthStatus = {
          ...status,
          ...(refreshError
            ? {
                refreshFailed: true,
                errorCode: refreshError.errorCode,
                error: refreshError.message,
              }
            : {}),
        };
        return toPublicProviderView(provider, false, oauth);
      }),
    );
  }

  /** 一个服务商的每个模型现在用什么思考档（自定义或 Hob 的默认规则）。 */
  private thinkingViews(
    provider: string,
    models: { id: string; name: string; reasoning: boolean; api?: string; input?: ("text" | "image")[]; contextWindow?: number }[],
    thinking: Record<string, ThinkingLevelMapSetting> | undefined,
  ): ModelThinkingView[] {
    return models.map((model) => {
      const ref = `${provider}/${model.id}`;
      const custom = thinking?.[ref];
      const plan = thinkingPlan(model.id, model.reasoning, custom, model.api);
      return {
        ref,
        id: model.id,
        name: model.name,
        reasoning: model.reasoning,
        ...(model.input ? { input: model.input } : {}),
        ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
        levels: plan.levels.map((level) => ({ level, text: plan.chars[level] ?? "" })),
        custom: custom !== undefined,
      };
    });
  }

  /** 一个服务商的模型（兼容接口按模型级协议处理思考档，内置服务商用引擎目录）。 */
  private modelsOf(
    provider: ProviderSettings,
    runtime: ModelRuntime,
  ): { id: string; name: string; reasoning: boolean; api?: string; input?: ("text" | "image")[]; contextWindow?: number }[] {
    if (provider.kind === "custom") {
      return provider.models.map((model) => ({
        id: model.id,
        name: model.name?.trim() || model.id,
        reasoning: model.reasoning === true,
        input: model.input ?? ["text"],
        contextWindow: model.contextWindow ?? DEFAULT_CONTEXT,
        api: trim(model.extra?.api) || provider.api,
      }));
    }
    return (runtime.getProvider(provider.id)?.getModels() ?? []).map((model) => ({
      id: model.id,
      name: model.name || model.id,
      reasoning: Boolean(model.reasoning),
      input: model.input,
      contextWindow: model.contextWindow,
      api: model.api,
    }));
  }

  /** 一个模型现在的思考档（保存后回显给界面）。 */
  async thinkingOf(ref: string): Promise<ModelThinkingView | undefined> {
    const pluginSummary = this.providerPlugins?.providerSummaries();
    if (pluginSummary) {
      for (const list of Object.values(pluginSummary.models)) {
        const hit = list.find((view) => view.ref === ref);
        if (hit) return hit;
      }
    }
    const provider = this.settings.settings.providers.find((item) => ref.startsWith(`${item.id}/`));
    if (!provider) return undefined;
    const runtime = await this.options.pi.runtime();
    return this.thinkingViews(
      provider.id,
      this.modelsOf(provider, runtime),
      this.settings.settings.models.thinking,
    ).find((view) => view.ref === ref);
  }

  /** 全部服务商 + 引擎自带的服务商目录 + 每个服务商的模型和思考档 + 整份设置（前端要新 revision）。 */
  async view(): Promise<ProvidersView> {
    const runtime = await this.options.pi.runtime();
    const settings = this.settings.settings;
    const configuredIds = new Set(settings.providers.map((p) => p.id));
    const builtinMap = this.builtinCatalogMap(runtime);
    const builtin = [...builtinMap.values()]
      .map((provider) => {
        const supportsApiKey = this.builtinSupportsApiKey(runtime, provider.id);
        const supportsOAuth = this.isBuiltinOAuthAdmitted(runtime, provider.id);
        return {
          id: provider.id,
          name: provider.name,
          supportsApiKey,
          supportsOAuth,
        };
      })
      .filter((entry) => entry.supportsApiKey || entry.supportsOAuth || configuredIds.has(entry.id))
      .sort((a, b) => a.name.localeCompare(b.name));
    const models: Record<string, ModelThinkingView[]> = {};
    for (const provider of settings.providers) {
      models[provider.id] = this.thinkingViews(
        provider.id,
        this.modelsOf(provider, runtime),
        settings.models.thinking,
      );
    }
    const pluginSummary = this.providerPlugins?.providerSummaries();
    if (pluginSummary) {
      for (const [id, list] of Object.entries(pluginSummary.models)) {
        models[id] = list;
      }
    }
    const given = !isHostHome(this.options.home);
    if (given) models[SHARED_PROVIDER] = this.thinkingViews(SHARED_PROVIDER, this.modelsOf({ kind: "builtin", id: SHARED_PROVIDER }, runtime), settings.models.thinking);
    return {
      providers: await this.views(runtime),
      ...(given ? { given: { name: sharedName() } } : {}),
      ...(pluginSummary?.summaries.length ? { pluginProviders: pluginSummary.summaries } : {}),
      builtin,
      settings: this.settings.get(),
      models,
    };
  }

  /**
   * 非重入内部实现：供首次 `pi.runtime()` 初始化回调（`pi.configure`）及已在 `mutationChain` 队列内的调用方使用。
   */
  async applyTo(runtime: ModelRuntime): Promise<void> {
    await this.applyToRuntimeInternal(runtime);
  }

  private async applyToRuntimeInternal(runtime: ModelRuntime): Promise<void> {
    const providers = this.settings.settings.providers;
    const current = new Map(providers.map((provider) => [provider.id, provider.kind]));

    // 1. 先清理被删除或切换种类的旧注册与 runtime override
    for (const [id, oldKind] of this.applied) {
      const nextKind = current.get(id);
      if (nextKind === oldKind) continue;
      if (oldKind === "custom") {
        if (runtime.getRegisteredProviderConfig(id) || runtime.getRegisteredNativeProvider(id)) {
          runtime.unregisterProvider(id);
        }
      } else {
        await runtime.removeRuntimeApiKey(id);
      }
    }
    this.applied = current;

    const thinking = this.settings.settings.models.thinking;
    const secrets = readSecrets(this.options.home);
    const builtinMap = this.builtinCatalogMap(runtime);
    const customOAuthRefreshIds: string[] = [];
    const affectedIds = new Set<string>();

    // 2. 应用当前全部服务商
    for (const provider of providers) {
      const idLower = provider.id.toLowerCase();
      if (this.isPluginOrReservedId(idLower)) continue;
      const binding = parseCredentialBinding(secrets[providerBindingSecretName(provider.id)]);
      const expectedGen = this.getIdentityGeneration(provider.id);
      const bindingOk = bindingMatchesProvider(binding, provider, { generation: expectedGen });
      const rawKey =
        bindingOk && binding?.credKind === "api_key"
          ? (secrets[providerKeyName(provider.id)]?.trim() ?? "")
          : "";
      const key = isDisguisedSubscriptionOAuthToken(rawKey) ? "" : rawKey;

      if (provider.kind === "builtin") {
        if (runtime.getRegisteredProviderConfig(provider.id)) {
          runtime.unregisterProvider(provider.id);
        }
        if (key && this.builtinSupportsApiKey(runtime, provider.id)) {
          await runtime.setRuntimeApiKey(provider.id, key);
        } else {
          await runtime.removeRuntimeApiKey(provider.id);
        }
        affectedIds.add(provider.id);
        continue;
      }

      // 严格 ID 分区：禁止自定义服务商覆盖任何内置/阻断/保留服务商 ID
      if (
        builtinMap.has(provider.id) ||
        STATIC_SDK_BUILTIN_IDS.has(idLower) ||
        BLOCKED_SUBSCRIPTION_OAUTH_PROVIDERS.has(idLower)
      ) {
        continue;
      }

      assertEngineSupportsProvider(runtime, provider);
      const extra = sanitizeProviderPublicExtra(provider.extra) ?? {};
      const allowHeaders = bindingOk && binding?.credKind !== "none";
      const secretHeaders = allowHeaders ? parseSecretHeaders(secrets[providerHeadersSecretName(provider.id)]) : {};
      const secretModelHeaders = allowHeaders
        ? parseSecretModelHeaders(secrets[providerModelHeadersSecretName(provider.id)])
        : {};
      const escapedProviderHeaders = escapeSdkHeaders(Object.keys(secretHeaders).length ? secretHeaders : undefined);

      const wasUsingOAuth = runtime.isUsingOAuth(provider.id);
      if (runtime.getRegisteredProviderConfig(provider.id)) {
        runtime.unregisterProvider(provider.id);
      }

      let stored: Credential | undefined;
      if (!key && bindingOk && binding?.credKind === "oauth") {
        try {
          stored = await this.options.pi.readStoredCredential(provider.id);
        } catch {
          stored = undefined;
        }
      }
      const oauthAdmission = checkOAuthAdmission(provider.id, {
        kind: "custom",
        allowedSubscriptionOAuth: this.options.pi.allowedSubscriptionOAuth,
      });
      const useStoredOAuth = stored?.type === "oauth" && oauthAdmission.allowed;
      let customOAuth: ProviderConfig["oauth"] | undefined;
      if (useStoredOAuth) {
        // 纯自定义服务商不提供自动刷新端点，也绝不根据 extra.oauth 向任意地址发送 refresh token
        customOAuth = {
          name: provider.name,
          login: async () => {
            throw new Error(oauthReloginHint(provider.id, "expired_no_refresh"));
          },
          refreshToken: async () => {
            throw new Error(`OAuth refresh failed for ${provider.id}: custom provider has no refresh endpoint.`);
          },
          getApiKey: (cred) => cred.access,
        };
      }

      const escapedApiKey = key ? escapeSdkConfigLiteral(key) : "";
      const config: ProviderConfig = {
        ...extra,
        ...(escapedProviderHeaders ? { headers: escapedProviderHeaders } : {}),
        name: provider.name,
        baseUrl: provider.baseUrl,
        api: provider.api,
        ...(useStoredOAuth
          ? (customOAuth ? { oauth: customOAuth } : {})
          : escapedApiKey
            ? { apiKey: escapedApiKey }
            : extra.authHeader !== true
              ? { apiKey: "" }
              : {}),
        models: engineModels(provider, thinking, secretModelHeaders),
      } as ProviderConfig;
      runtime.registerProvider(provider.id, config);
      affectedIds.add(provider.id);
      if (useStoredOAuth || wasUsingOAuth) customOAuthRefreshIds.push(provider.id);
    }

    // 3. 先完成 bridge 与插件的注册/注销，再写 models.json 并串行刷新，避免并发回滚 modelOverrides
    await this.options.pi.configureClaude(runtime, this.options.home, this.settings.settings.claude);
    await this.providerPlugins?.applyTo(runtime);

    const overridesUpdated = await this.applyBuiltinThinking(runtime, affectedIds);
    if (!overridesUpdated && customOAuthRefreshIds.length) {
      const res = await runtime.refresh({ allowNetwork: false, providers: customOAuthRefreshIds });
      this.assertRefreshSucceeded(res, affectedIds);
    } else if (!overridesUpdated) {
      const res = await runtime.refresh({ allowNetwork: false, providers: [...affectedIds] });
      this.assertRefreshSucceeded(res, affectedIds);
    }

    // 4. 校验最终引擎状态：无 models.json 错误，且全部自定义服务商与模型路由、目标已实际生效
    const runtimeErr = runtime.getError();
    if (runtimeErr && /models\.json/i.test(runtimeErr)) {
      throw new Error("引擎读取模型配置文件失败，配置未能生效。");
    }
    for (const provider of providers) {
      if (provider.kind !== "custom") continue;
      const idLower = provider.id.toLowerCase();
      if (
        this.isPluginOrReservedId(idLower) ||
        builtinMap.has(provider.id) ||
        STATIC_SDK_BUILTIN_IDS.has(idLower) ||
        BLOCKED_SUBSCRIPTION_OAUTH_PROVIDERS.has(idLower)
      ) {
        continue;
      }
      const registered = runtime.getProvider(provider.id);
      if (!registered) {
        throw new Error(`服务商「${provider.id}」未在引擎中生效，请检查配置后重试。`);
      }
      const registeredModels = new Map(registered.getModels().map((m) => [m.id, m]));
      for (const model of provider.models) {
        const expectedApi = effectiveModelApi(provider, model);
        const expectedBaseUrl = trim(model.extra?.baseUrl) || provider.baseUrl;
        const actual = registeredModels.get(model.id);
        if (
          !actual ||
          actual.api !== expectedApi ||
          normalizedTargetOf(actual.baseUrl) !== normalizedTargetOf(expectedBaseUrl)
        ) {
          throw new Error(`服务商「${provider.id}」的模型「${model.id}」未按预期目标或协议在引擎中生效。`);
        }
      }
    }
  }

  private assertRefreshSucceeded(
    result: { aborted: boolean; errors: ReadonlyMap<string, Error> },
    affectedProviderIds: Iterable<string>,
  ): void {
    if (result.aborted) {
      throw new Error("引擎模型目录刷新已中止，配置未能生效。");
    }
    for (const pid of affectedProviderIds) {
      const err = result.errors.get(pid);
      if (err) {
        throw new Error(`服务商「${pid}」刷新失败：${sanitizeModelErrorMessage(err.message, { providerId: pid })}`);
      }
    }
  }

  /**
   * 内置服务商的思考档写进 HOB_HOME/system/engine/models.json（modelOverrides），写完显式非联网串行刷新。
   * 仅在刷新未中止、无受影响错误且最终生效后才缓存 `appliedOverrides`。
   */
  private async applyBuiltinThinking(runtime: ModelRuntime, affectedIds: Iterable<string>): Promise<boolean> {
    const providers: Record<string, { modelOverrides: Record<string, { thinkingLevelMap: unknown }> }> = {};
    const checkIds = new Set<string>(affectedIds);
    for (const provider of this.settings.settings.providers) {
      if (provider.kind !== "builtin") continue;
      const modelOverrides: Record<string, { thinkingLevelMap: unknown }> = {};
      for (const model of runtime.getProvider(provider.id)?.getModels() ?? []) {
        if (!model.reasoning) continue;
        const plan = thinkingPlan(
          model.id,
          true,
          this.settings.settings.models.thinking?.[`${provider.id}/${model.id}`],
          model.api,
        );
        modelOverrides[model.id] = { thinkingLevelMap: plan.map };
      }
      if (Object.keys(modelOverrides).length) {
        providers[provider.id] = { modelOverrides };
        checkIds.add(provider.id);
      }
    }
    const text = `${JSON.stringify({ providers }, null, 2)}\n`;
    if (text === this.appliedOverrides) return false;
    writeRegularFileAtomic(this.options.pi.modelsPath, text, {
      label: "引擎模型配置文件（models.json）",
      mode: 0o600,
      dirMode: 0o700,
      tmpPrefix: ".models",
      trustedBaseDir: dirname(this.options.pi.engineDir),
    });
    const refreshResult = await runtime.refresh({ allowNetwork: false });
    this.assertRefreshSucceeded(refreshResult, checkIds);
    // 校验刷新后 runtime 确实已采纳新的 modelOverrides，无配置解析错误后再缓存
    const configErr = runtime.getError();
    if (configErr && /models\.json/i.test(configErr)) {
      throw new Error("引擎读取模型思考档配置失败，配置未能生效。");
    }
    this.appliedOverrides = text;
    return true;
  }

  private async applyInternal(): Promise<void> {
    const runtime = await this.options.pi.runtime();
    await this.applyToRuntimeInternal(runtime);
    this.options.catalog.reset();
  }

  /**
   * 外部公开的生效入口：纳入与 put/remove/importFromLocal 同一串行 mutationChain 队列并受关机闸门管控。
   * 首次 `pi.runtime()` 初始化走 `pi.configure -> applyTo(runtime)`（非重入），不会发生死锁。
   */
  async apply(): Promise<void> {
    return this.runSerialized(() => this.applyInternal());
  }

  /**
   * 统一的事务回滚辅助：仅恢复受影响服务商的设置、secrets、auth（带 CAS）与刷新错误状态。
   * 若 auth 回滚遇到 CAS 未命中（并发轮换出新 OAuth 令牌）：保留轮换值、清除不匹配旧绑定并显式报告，绝不静默吞错。
   */
  private async rollbackTransaction(options: {
    affectedIds: readonly string[];
    prevProviders: Map<string, ProviderSettings | undefined>;
    prevThinkingPatch?: Record<string, ThinkingLevelMapSetting | undefined>;
    prevSecrets: Record<string, string>;
    prevAuth: Map<string, Credential | undefined>;
    writtenAuth: Map<string, Credential | undefined>;
    touchedAuthIds: ReadonlySet<string>;
    prevErrors: Map<string, OAuthFailureState | undefined>;
  }): Promise<string[]> {
    const rollbackIssues: string[] = [];

    // 1. 恢复设置（仅涉及 affectedIds 与受影响的 thinking 键）
    try {
      const upsertProviders: ProviderSettings[] = [];
      const removeProviderIds: string[] = [];
      for (const pid of options.affectedIds) {
        const prev = options.prevProviders.get(pid);
        if (prev) upsertProviders.push(prev);
        else removeProviderIds.push(pid);
      }
      this.settings.updateProvidersAndThinking({
        upsertProviders,
        removeProviderIds,
        ...(options.prevThinkingPatch ? { thinkingPatch: options.prevThinkingPatch } : {}),
      });
    } catch (err) {
      rollbackIssues.push(`设置回滚失败：${err instanceof Error ? err.message : String(err)}`);
    }

    // 2. 回滚 auth.json（CAS 保护不覆盖并发轮换出的新令牌；CAS 未命中或抛错均隔离旧绑定）
    const isolateBindingIds = new Set<string>();
    for (const pid of options.affectedIds) {
      if (!options.touchedAuthIds.has(pid)) continue;
      try {
        const restored = await this.options.pi.restoreStoredCredentialIfUnchanged(
          pid,
          options.writtenAuth.get(pid),
          options.prevAuth.get(pid),
        );
        if (!restored) {
          isolateBindingIds.add(pid);
          rollbackIssues.push(`服务商「${pid}」的 OAuth 令牌在失败回滚前已并发轮换，已保留新令牌并隔离旧绑定，请重新确认。`);
        }
      } catch (err) {
        isolateBindingIds.add(pid);
        rollbackIssues.push(`服务商「${pid}」凭据回滚失败，已隔离旧绑定以防误用：${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // 3. 递增代际并恢复刷新失败状态（先算新代际，使恢复后的有效绑定与新代际对齐）
    const nextGenByPid = new Map<string, number>();
    for (const pid of options.affectedIds) {
      const id = pid.toLowerCase();
      nextGenByPid.set(pid, this.bumpIdentityGeneration(id));
      const prevErr = options.prevErrors.get(id);
      if (prevErr) this.oauthRefreshErrors.set(id, prevErr);
      else this.oauthRefreshErrors.delete(id);
    }

    // 4. 回滚 secrets.json（对需隔离的服务商清除旧绑定；对可恢复的有效旧绑定更新到新代际）
    const secretUpdates: Record<string, string> = {};
    for (const pid of options.affectedIds) {
      const bindingKey = providerBindingSecretName(pid);
      for (const secretKey of [
        providerKeyName(pid),
        providerHeadersSecretName(pid),
        providerModelHeadersSecretName(pid),
        bindingKey,
      ]) {
        if (secretKey === bindingKey) {
          if (isolateBindingIds.has(pid)) {
            secretUpdates[secretKey] = "";
          } else {
            const prevProvider = options.prevProviders.get(pid);
            const prevBinding = parseCredentialBinding(options.prevSecrets[bindingKey]);
            const nextGen = nextGenByPid.get(pid) ?? this.getIdentityGeneration(pid);
            if (prevProvider && prevBinding && bindingMatchesProvider(prevBinding, prevProvider)) {
              secretUpdates[secretKey] = JSON.stringify({ ...prevBinding, generation: nextGen });
            } else {
              secretUpdates[secretKey] = options.prevSecrets[bindingKey] ?? "";
            }
          }
        } else {
          secretUpdates[secretKey] = options.prevSecrets[secretKey] ?? "";
        }
      }
    }
    try {
      writeSecretsBatch(this.options.home, secretUpdates);
    } catch (err) {
      rollbackIssues.push(`密钥文件回滚失败：${err instanceof Error ? err.message : String(err)}`);
    }

    // 5. 重新套用运行时状态
    try {
      await this.applyInternal();
    } catch (err) {
      rollbackIssues.push(`运行时状态回滚失败：${err instanceof Error ? err.message : String(err)}`);
    }

    return rollbackIssues;
  }

  /** 新加的、刚标上会推理的、把数清空的模型，没填「单次最多输出」就填一个起点，界面上看得到、能改。一直没填过的不动：有的服务商对超过上限的数直接报错。 */
  private async withMaxTokens(next: ProviderSettings, existing: ProviderSettings | undefined): Promise<ProviderSettings> {
    if (next.kind !== "custom") return next;
    const before = new Map((existing?.kind === "custom" ? existing.models : []).map((model) => [model.id, model]));
    return {
      ...next,
      models: await Promise.all(next.models.map(async (model) => {
        const old = before.get(model.id);
        if (model.maxTokens || (old && !old.maxTokens && (old.reasoning || !model.reasoning))) return model;
        const maxTokens = startMaxTokens(model.reasoning, await this.options.outputLimit?.(model.id));
        return maxTokens ? { ...model, maxTokens } : model;
      })),
    };
  }

  /**
   * 新建或修改一个服务商（统一预检、CAS 写入、运行时生效与失败回滚）：
   * - 换 Key（含同源换 Key）、切换 OAuth/Key、换协议、换源/租户路径、改模型级协议或旧绑定失效时，
   *   默认清除两层旧秘密头，仅在明确保留同一有效身份时才继承；
   * - `headersMode=replace` 彻底替换两层头，模型显式传空 `{}` 可删除对应模型头；
   * - 无论该 ID 当前是否在 settings 中，若存在无有效绑定的孤儿秘密/auth 且本次未显式传新 Key 或清密，
   *   禁止为其签发有效绑定，保持隔离等待明确确认。
   */
  async put(id: string, body: unknown): Promise<ProvidersView> {
    return this.runSerialized(async () => {
      const validated = await this.validateProviderUpdate(id, body);
      const next = await this.withMaxTokens(validated.next, validated.existing);
      const {
        existing,
        existingBinding,
        existingBindingValid,
        kindChanged,
        targetChanged,
        apiChanged,
        modelRouteChanged,
        explicitKey,
        clearKey,
        clearHeaders,
        headersMode,
        submittedHeaders,
      } = validated;

      const prevSecrets = readSecrets(this.options.home);
      const prevAuth = await this.options.pi.readRawStoredCredential(next.id);
      const prevError = this.oauthRefreshErrors.get(next.id.toLowerCase());
      const prevHasAnySecret = Boolean(
        prevSecrets[providerKeyName(next.id)]?.trim() ||
        prevSecrets[providerHeadersSecretName(next.id)]?.trim() ||
        prevSecrets[providerModelHeadersSecretName(next.id)]?.trim() ||
        prevAuth !== undefined,
      );

      const identityOrRouteChanged = kindChanged || targetChanged || apiChanged || modelRouteChanged;
      const untrustedPreviousState = Boolean(!existing || !existingBindingValid);
      const keepSameIdentity = Boolean(
        existing &&
        existingBindingValid &&
        !identityOrRouteChanged &&
        !explicitKey &&
        !clearKey,
      );

      // 构造待写入 secrets 批量更新
      const secretUpdates: Record<string, string> = {
        [LEGACY_BINDINGS_MIGRATED_KEY]: "1",
      };
      let shouldDeleteAuth = false;
      let shouldClearOAuthError = false;
      let shouldWriteValidBinding = true;

      if (explicitKey) {
        secretUpdates[providerKeyName(next.id)] = explicitKey;
        shouldDeleteAuth = prevAuth !== undefined;
        shouldClearOAuthError = true;
      } else if (clearKey || identityOrRouteChanged) {
        secretUpdates[providerKeyName(next.id)] = "";
        shouldDeleteAuth = prevAuth !== undefined;
        shouldClearOAuthError = true;
      } else if (untrustedPreviousState && prevHasAnySecret) {
        // 禁止按新 PUT（含删除后同 ID 重建或旧绑定失效）为无有效绑定的孤儿秘密/OAuth 补签绑定
        shouldWriteValidBinding = false;
        secretUpdates[providerBindingSecretName(next.id)] = "";
      }

      // 两层秘密请求头更新：
      // 换 Key、换身份/协议/目标、明确 clearHeaders / headersMode=clear / headersMode=replace，默认不继承旧两层头
      const resetBothHeaders = Boolean(
        clearHeaders ||
        headersMode === "clear" ||
        headersMode === "replace" ||
        !keepSameIdentity,
      );

      let nextProviderHeadersCount = 0;
      let nextModelHeadersCount = 0;
      if (resetBothHeaders) {
        const nextProviderHeaders = headersMode === "clear" || clearHeaders ? undefined : submittedHeaders.providerHeaders;
        const nextModelHeaders = headersMode === "clear" || clearHeaders ? undefined : submittedHeaders.modelHeaders;
        secretUpdates[providerHeadersSecretName(next.id)] = serializeSecretHeaders(nextProviderHeaders);
        secretUpdates[providerModelHeadersSecretName(next.id)] = serializeSecretModelHeaders(nextModelHeaders);
        nextProviderHeadersCount = Object.keys(nextProviderHeaders ?? {}).length;
        nextModelHeadersCount = Object.keys(nextModelHeaders ?? {}).length;
      } else {
        const currentProvHeaders = submittedHeaders.providerHeadersSubmitted
          ? (submittedHeaders.providerHeaders ?? {})
          : parseSecretHeaders(prevSecrets[providerHeadersSecretName(next.id)]);
        if (submittedHeaders.providerHeadersSubmitted) {
          secretUpdates[providerHeadersSecretName(next.id)] = serializeSecretHeaders(submittedHeaders.providerHeaders);
        }
        nextProviderHeadersCount = Object.keys(currentProvHeaders).length;

        const existingModelHeaders = parseSecretModelHeaders(prevSecrets[providerModelHeadersSecretName(next.id)]);
        const nextModelIds = next.kind === "custom" ? new Set(next.models.map((m) => m.id)) : new Set<string>();
        const pruned: Record<string, Record<string, string>> = {};
        for (const [modelId, hdrs] of Object.entries(existingModelHeaders)) {
          if (!nextModelIds.has(modelId)) continue;
          // 若本次显式提交了该模型的 headers（哪怕是 {}），以本次提交为准（空对象即删除）
          if (submittedHeaders.submittedModelHeaderIds.has(modelId)) continue;
          pruned[modelId] = hdrs;
        }
        if (submittedHeaders.modelHeadersSubmitted) {
          for (const [modelId, hdrs] of Object.entries(submittedHeaders.modelHeaders ?? {})) {
            if (nextModelIds.has(modelId)) pruned[modelId] = hdrs;
          }
        }
        if (submittedHeaders.modelHeadersSubmitted || next.kind === "custom") {
          secretUpdates[providerModelHeadersSecretName(next.id)] = serializeSecretModelHeaders(pruned);
        }
        nextModelHeadersCount = Object.keys(pruned).length;
      }

      const hasResultingHeaders = nextProviderHeadersCount > 0 || nextModelHeadersCount > 0;
      let nextCredKind: CredentialBindingKind;
      if (explicitKey) {
        nextCredKind = "api_key";
      } else if (keepSameIdentity && existingBinding && (existingBinding.credKind === "api_key" || existingBinding.credKind === "oauth")) {
        nextCredKind = existingBinding.credKind;
      } else {
        nextCredKind = hasResultingHeaders ? "headers" : "none";
      }

      // 预检 auth.json 可读（当需要操作 auth.json 时）
      if (shouldDeleteAuth) {
        await this.options.pi.verifyAuthStoreReadable();
      }

      const touchedAuthIds = new Set<string>();
      const writtenAuth = new Map<string, Credential | undefined>();
      const idLower = next.id.toLowerCase();
      this.beginProviderMutation([next.id]);
      try {
        const nextGeneration = keepSameIdentity
          ? this.getIdentityGeneration(next.id)
          : this.bumpIdentityGeneration(next.id);
        if (shouldWriteValidBinding) {
          secretUpdates[providerBindingSecretName(next.id)] = JSON.stringify(
            bindingForProvider(next, nextGeneration, nextCredKind),
          );
        }
        // 先删/写 auth（带 CAS），调用前先登记 touchedAuthIds 防止异常漏回滚
        if (shouldDeleteAuth) {
          touchedAuthIds.add(next.id);
          writtenAuth.set(next.id, undefined);
          const deleted = await this.options.pi.deleteStoredCredentialIfUnchanged(next.id, prevAuth);
          if (!deleted) {
            touchedAuthIds.delete(next.id);
            throw new Error(`服务商「${next.id}」的 OAuth 凭据在保存期间发生了并发轮换，请刷新后重试。`);
          }
        }
        writeSecretsBatch(this.options.home, secretUpdates);
        this.settings.setProvider(next);
        if (shouldClearOAuthError) this.oauthRefreshErrors.delete(idLower);
        await this.applyInternal();
      } catch (error) {
        const rollbackIssues = await this.rollbackTransaction({
          affectedIds: [next.id],
          prevProviders: new Map([[next.id, existing ? structuredClone(existing) : undefined]]),
          prevSecrets,
          prevAuth: new Map([[next.id, prevAuth]]),
          writtenAuth,
          touchedAuthIds,
          prevErrors: new Map([[idLower, prevError]]),
        });
        if (rollbackIssues.length) {
          const base = error instanceof Error ? error.message : String(error);
          throw new Error(`${base}（回滚提示：${rollbackIssues.join("；")}）`, { cause: error });
        }
        throw error;
      } finally {
        this.endProviderMutation([next.id]);
      }

      try {
        await this.seedInitialRoster(next);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`服务商「${next.id}」已保存并生效，但初始化默认模型名单失败：${reason}`, { cause: error });
      }
      return this.view();
    });
  }

  /** 还没有任何可用模型时，把刚保存的服务商模型自动加进可用模型，并补上未设置的默认对话/任务模型。 */
  private async seedInitialRoster(provider: ProviderSettings): Promise<void> {
    const current = this.settings.get();
    const prev = current.settings.models;
    const catalogModels = await this.options.catalog.get();
    const availableRefs = new Set(catalogModels.map((model) => model.ref));
    if (prev.roster.some((entry) => availableRefs.has(entry.ref))) return;
    const byId = new Map(catalogModels.filter((model) => model.provider === provider.id).map((model) => [model.id, model]));
    let picked: ModelInfo[] = [];
    if (provider.kind === "custom") {
      picked = provider.models.map((model) => byId.get(model.id)).filter((model): model is ModelInfo => Boolean(model));
    } else {
      const runtime = await this.options.pi.runtime();
      const first = this.modelsOf(provider, runtime)
        .map((model) => byId.get(model.id))
        .find((model): model is ModelInfo => Boolean(model));
      if (first) picked = [first];
    }
    if (!picked.length) return;
    const existingRefs = new Set(prev.roster.map((entry) => entry.ref));
    const added: RosterEntry[] = picked
      .filter((info) => !existingRefs.has(info.ref))
      .map((info) => ({
        ref: info.ref,
        note: "",
        scores: guessModelScores(info),
        scoresConfirmed: false,
        ...(info.reasoning ? { thinking: fitThinking(info.thinkingLevels, "medium") } : {}),
      }));
    if (!added.length) return;
    const roster = [...prev.roster, ...added];
    const firstRef = added[0]!.ref;
    const hasAvailable = (ref: string) => Boolean(ref) && availableRefs.has(ref);
    this.settings.patch(current.revision, {
      models: {
        roster,
        conversation: hasAvailable(prev.conversation.ref) ? prev.conversation : { ref: firstRef, thinking: prev.conversation.thinking },
        work: hasAvailable(prev.work.ref) ? prev.work : { ref: firstRef, thinking: prev.work.thinking },
      },
    });
  }

  private async scanLocalImports(
    options: {
      resolveEnvConsent?: Record<string, readonly string[]>;
      env?: NodeJS.ProcessEnv;
    } = {},
  ) {
    const runtime = await this.options.pi.runtime();
    const builtinMap = this.builtinCatalogMap(runtime);
    const pluginIds = this.pluginIds();
    const source = localPiDir(options.env ?? process.env);
    const builtinOAuthIds = new Set(
      [...builtinMap.values()].filter((provider) => Boolean(provider.auth.oauth)).map((provider) => provider.id),
    );
    const builtinApiKeyIds = new Set(
      [...builtinMap.values()]
        .filter((provider) => this.builtinSupportsApiKey(runtime, provider.id))
        .map((provider) => provider.id),
    );
    const builtinSubscriptionOAuthIds = new Set(
      [...builtinMap.values()]
        .filter((provider) => provider.auth.oauth?.isSubscription === true)
        .map((provider) => provider.id),
    );
    const allBuiltinIds = new Set<string>([...builtinMap.keys(), ...STATIC_SDK_BUILTIN_IDS]);
    const existingProviders = new Map<string, ProviderSettings>(
      this.settings.settings.providers.map((p) => [p.id, p]),
    );
    const existingViews = await this.views(runtime);
    const currentSecrets = readSecrets(this.options.home);
    const existingAuthenticatedIds = new Set<string>();
    for (const v of existingViews) {
      if (v.keyConfigured || v.oauth?.loggedIn || v.credentialReconfirmRequired) {
        existingAuthenticatedIds.add(v.id);
      }
    }
    for (const p of this.settings.settings.providers) {
      const pid = p.id;
      const hasKey = Boolean(currentSecrets[providerKeyName(pid)]?.trim());
      const hasProvHdr = Object.keys(parseSecretHeaders(currentSecrets[providerHeadersSecretName(pid)])).length > 0;
      const hasModelHdr = Object.keys(parseSecretModelHeaders(currentSecrets[providerModelHeadersSecretName(pid)])).length > 0;
      const hasRawAuth = (await this.options.pi.readRawStoredCredential(pid).catch(() => undefined)) !== undefined;
      if (hasKey || hasProvHdr || hasModelHdr || hasRawAuth) {
        existingAuthenticatedIds.add(pid);
      }
    }
    const scan = scanProviderImports({
      source,
      forbiddenDirs: [this.options.pi.engineDir, this.options.home],
      existing: new Set(existingProviders.keys()),
      existingProviders,
      existingAuthenticatedIds,
      builtinIds: allBuiltinIds,
      pluginIds,
      builtinOAuthIds,
      builtinApiKeyIds,
      builtinSubscriptionOAuthIds,
      allowedSubscriptionOAuth: this.options.pi.allowedSubscriptionOAuth,
      builtinModelCount: (id) => builtinMap.get(id)?.getModels().length ?? 0,
      ...(options.resolveEnvConsent ? { resolveEnvConsent: options.resolveEnvConsent } : {}),
      ...(options.env ? { env: options.env } : {}),
      now: () => this.now(),
    });
    return { source, ...scan, existingProviders };
  }

  private pruneExpiredImportPreviews(currentNow: number): void {
    for (const [key, entry] of this.importPreviews) {
      if (entry.expiresAt <= currentNow) this.importPreviews.delete(key);
    }
    while (this.importPreviews.size >= MAX_IMPORT_PREVIEWS) {
      const oldestKey = this.importPreviews.keys().next().value;
      if (!oldestKey) break;
      this.importPreviews.delete(oldestKey);
    }
  }

  private snapshotForCandidate(
    candidate: ProviderImportCandidate,
    existingProviders: ReadonlyMap<string, ProviderSettings>,
  ): PreviewItemSnapshot {
    const existing = existingProviders.get(candidate.item.id);
    const existingTarget = existing?.kind === "custom" ? normalizedTargetOf(existing.baseUrl) : undefined;
    const provider = candidate.provider;
    return {
      id: candidate.item.id,
      kind: candidate.item.kind,
      ...(candidate.item.api ? { api: candidate.item.api } : {}),
      ...(candidate.item.baseUrl ? { baseUrl: candidate.item.baseUrl } : {}),
      ...(candidate.item.baseUrl ? { target: normalizedTargetOf(candidate.item.baseUrl) } : {}),
      ...(provider?.kind === "custom" ? { modelApis: modelApisForProvider(provider) } : {}),
      keyKind: candidate.item.key,
      envVars: [...(candidate.item.envVars ?? [])],
      allowedEnvVars: [...(candidate.item.allowedEnvVars ?? [])],
      hasOAuth: Boolean(candidate.oauth || candidate.item.oauth?.loggedIn),
      exists: candidate.item.exists,
      ...(existingTarget ? { existingTarget } : {}),
      selectable: candidate.item.selectable,
      insecureHttpWarning: Boolean(candidate.item.insecureHttpWarning),
      configOnlyOverwrite: Boolean(candidate.item.configOnlyOverwrite),
    };
  }

  private fingerprintsEqual(a: SourceFileFingerprint, b: SourceFileFingerprint): boolean {
    return a.exists === b.exists && a.sha256 === b.sha256 && a.bytes === b.bytes;
  }

  /** 设置 → 服务商「从本机导入」的列表（预览模式：不求值宿主 process.env，签发短期一次性 previewId）。 */
  async importView(): Promise<ProviderImportView> {
    const currentNow = this.now();
    this.pruneExpiredImportPreviews(currentNow);
    const { source, candidates, modelsFingerprint, authFingerprint, sourceErrors, existingProviders } =
      await this.scanLocalImports();
    const previewId = randomBytes(16).toString("hex");
    const expiresAtMs = currentNow + IMPORT_PREVIEW_TTL_MS;
    const itemsMap = new Map<string, PreviewItemSnapshot>();
    for (const candidate of candidates) {
      itemsMap.set(candidate.item.id, this.snapshotForCandidate(candidate, existingProviders));
    }
    this.importPreviews.set(previewId, {
      previewId,
      createdAt: currentNow,
      expiresAt: expiresAtMs,
      settingsRevision: this.settings.get().revision,
      source,
      modelsFingerprint,
      authFingerprint,
      items: itemsMap,
    });
    return {
      previewId,
      expiresAt: new Date(expiresAtMs).toISOString(),
      source,
      items: candidates.map((candidate) => candidate.item),
      ...(sourceErrors.length ? { sourceErrors: sourceErrors.map((e) => e.message) } : {}),
    };
  }

  /**
   * 批量导入所选服务商：
   * 1. 校验短期一次性 previewId（绑定设置版本、两份来源指纹、目标、凭据类别、引用变量与覆盖范围）；
   * 2. 校验 allowEnv 仅包含本次所选 ID 且全部在白名单与预览声明的引用内，仅按选中 ID 与同意变量求值；
   * 3. 来源变动、损坏、授权变量缺失或身份变化时整批拒绝并提示重新预览；
   * 4. 校验非本地 HTTP 携密确认、仅配置覆盖确认、256 KiB auth.json 写入上限、分区、协议与 OAuth 准入；
   * 5. 串行提交（清空旧 Key / 旧 OAuth / 两层旧头，CAS 保护轮换令牌），任一步失败精准回滚且不吞错误。
   */
  async importFromLocal(ids: string[], importOptions: ImportFromLocalOptions): Promise<ProvidersView> {
    return this.runSerialized(async () => {
      const currentNow = this.now();
      this.pruneExpiredImportPreviews(currentNow);

      const previewId = typeof importOptions?.previewId === "string" ? importOptions.previewId.trim() : "";
      if (!previewId) {
        throw new Error("缺少导入预览标识（previewId），请重新预览后再导入。");
      }
      const preview = this.importPreviews.get(previewId);
      if (!preview || preview.expiresAt <= currentNow) {
        this.importPreviews.delete(previewId);
        throw new Error("导入预览已失效或已使用，请重新预览后再导入。");
      }

      const uniqueIds = [...new Set(ids.map((item) => item.trim()).filter(Boolean))];
      if (!uniqueIds.length) {
        throw new Error("请选择要导入的服务商。");
      }
      const selectedIdSet = new Set(uniqueIds);

      // 校验环境变量同意清单（先验请求参数与预览引用，此时绝不读取 process.env）
      const scopedAllowEnv: Record<string, readonly string[]> = {};
      if (importOptions.allowEnv) {
        for (const [targetId, vars] of Object.entries(importOptions.allowEnv)) {
          if (!selectedIdSet.has(targetId)) {
            throw new Error(`未选中的服务商「${targetId}」不能携带环境变量授权，请重新选择后再导入。`);
          }
          const previewItem = preview.items.get(targetId);
          for (const varName of vars) {
            if (!isAllowedImportEnvVar(varName)) {
              throw new Error(`环境变量 ${varName} 不在导入允许白名单内，已拒绝读取。`);
            }
            if (!previewItem || !previewItem.allowedEnvVars.includes(varName)) {
              throw new Error(`环境变量 ${varName} 与预览中服务商「${targetId}」的引用不符，请重新预览。`);
            }
          }
          if (vars.length) scopedAllowEnv[targetId] = [...new Set(vars)];
        }
      }

      // 校验设置版本未变动（变化则作废旧预览）
      if (this.settings.get().revision !== preview.settingsRevision) {
        this.importPreviews.delete(previewId);
        throw new Error("当前 Hob 服务商设置已在预览后发生变化，请重新预览核对目标后再导入。");
      }

      // 预校验目标 auth.json 未损坏且非符号链接
      await this.options.pi.verifyAuthStoreReadable();

      // 先在不求值任何环境变量的预览模式下比对来源文件指纹与全部选中项快照，再消费 previewId 并按授权求值
      const preScan = await this.scanLocalImports({ env: importOptions.env });
      if (preScan.sourceErrors.length > 0) {
        this.importPreviews.delete(previewId);
        throw new Error(`本机配置文件不可安全读取或已损坏（${preScan.sourceErrors[0]!.message}），请检查后重新预览。`);
      }
      if (
        preScan.source !== preview.source ||
        !this.fingerprintsEqual(preScan.modelsFingerprint, preview.modelsFingerprint) ||
        !this.fingerprintsEqual(preScan.authFingerprint, preview.authFingerprint)
      ) {
        this.importPreviews.delete(previewId);
        throw new Error("本机配置文件在预览后已发生变化，请重新预览核对目标后再导入。");
      }
      const preCandidateById = new Map(preScan.candidates.map((c) => [c.item.id, c]));
      for (const reqId of uniqueIds) {
        const previewItem = preview.items.get(reqId);
        const preCandidate = preCandidateById.get(reqId);
        if (!previewItem || !preCandidate) {
          this.importPreviews.delete(previewId);
          throw new Error(`服务商「${reqId}」不在本次预览范围内或已失效，请重新预览后再导入。`);
        }
        const preSnap = this.snapshotForCandidate(preCandidate, preScan.existingProviders);
        if (
          preSnap.kind !== previewItem.kind ||
          preSnap.api !== previewItem.api ||
          preSnap.target !== previewItem.target ||
          preSnap.keyKind !== previewItem.keyKind ||
          preSnap.hasOAuth !== previewItem.hasOAuth ||
          preSnap.exists !== previewItem.exists ||
          preSnap.existingTarget !== previewItem.existingTarget ||
          preSnap.selectable !== previewItem.selectable ||
          preSnap.insecureHttpWarning !== previewItem.insecureHttpWarning ||
          preSnap.configOnlyOverwrite !== previewItem.configOnlyOverwrite ||
          JSON.stringify(preSnap.modelApis ?? {}) !== JSON.stringify(previewItem.modelApis ?? {}) ||
          JSON.stringify(preSnap.envVars) !== JSON.stringify(previewItem.envVars) ||
          JSON.stringify(preSnap.allowedEnvVars) !== JSON.stringify(previewItem.allowedEnvVars)
        ) {
          this.importPreviews.delete(previewId);
          throw new Error(`服务商「${reqId}」的目标、协议、覆盖状态或风险标志与预览不一致，请重新预览后再导入。`);
        }
      }

      // 一次性消费：通过版本与来源指纹核对后作废，防止重放
      this.importPreviews.delete(previewId);

      // 仅当存在经校验的环境变量授权时，再按授权重新扫描求值，并二次核对来源指纹未漂移
      const resolvedScan = Object.keys(scopedAllowEnv).length
        ? await this.scanLocalImports({ resolveEnvConsent: scopedAllowEnv, env: importOptions.env })
        : preScan;

      if (resolvedScan.sourceErrors.length > 0) {
        throw new Error(`本机配置文件不可安全读取或已损坏（${resolvedScan.sourceErrors[0]!.message}），请检查后重新预览。`);
      }
      if (
        resolvedScan.source !== preview.source ||
        !this.fingerprintsEqual(resolvedScan.modelsFingerprint, preview.modelsFingerprint) ||
        !this.fingerprintsEqual(resolvedScan.authFingerprint, preview.authFingerprint)
      ) {
        throw new Error("本机配置文件在预览后已发生变化，请重新预览核对目标后再导入。");
      }

      const { candidates, existingProviders } = resolvedScan;
      const candidateById = new Map(candidates.map((c) => [c.item.id, c]));
      const confirmHttpSet = new Set(importOptions.confirmInsecureHttpIds ?? []);
      const confirmConfigOnlySet = new Set(importOptions.confirmConfigOnlyIds ?? []);
      const picked: ProviderImportCandidate[] = [];

      // 若选中的全部服务商均不可导入，汇总明确提示「没有可导入」并带上首条具体原因
      const anySelectable = uniqueIds.some((reqId) => {
        const p = preview.items.get(reqId);
        const c = candidateById.get(reqId);
        return Boolean(p?.selectable && c?.item.selectable && c.provider);
      });
      if (!anySelectable) {
        const firstNote = uniqueIds
          .map((reqId) => candidateById.get(reqId)?.item.note)
          .find((n): n is string => Boolean(n));
        throw new Error(firstNote ? `没有可导入的服务商（${firstNote}）` : "没有可导入的服务商。");
      }

      // Phase 1: 全量预校验所有选中项（不静默跳项降级，任何缺失/变更/未确认整批拒绝）
      const runtime = await this.options.pi.runtime();
      const plannedAuthUpdates = new Map<string, Credential | undefined>();
      for (const reqId of uniqueIds) {
        const previewItem = preview.items.get(reqId);
        const candidate = candidateById.get(reqId);
        if (!previewItem || !candidate) {
          throw new Error(`服务商「${reqId}」不在本次预览范围内或已失效，请重新预览后再导入。`);
        }
        if (!previewItem.selectable || !candidate.item.selectable || !candidate.provider) {
          throw new Error(candidate.item.note ?? `服务商「${reqId}」当前不可导入。`);
        }
        if (candidate.missingEnvVars?.length) {
          throw new Error(
            `服务商「${reqId}」已授权的环境变量 ${candidate.missingEnvVars.join("、")} 当前未设置，已中止整批导入（未清空旧值、未切换其他身份），请检查环境或重新预览。`,
          );
        }

        // 核对目标、协议、覆盖目标与凭据类别与预览一致（防止身份静默切换）
        const nextSnap = this.snapshotForCandidate(candidate, existingProviders);
        if (
          nextSnap.kind !== previewItem.kind ||
          nextSnap.api !== previewItem.api ||
          nextSnap.target !== previewItem.target ||
          nextSnap.keyKind !== previewItem.keyKind ||
          nextSnap.hasOAuth !== previewItem.hasOAuth ||
          nextSnap.exists !== previewItem.exists ||
          nextSnap.existingTarget !== previewItem.existingTarget ||
          JSON.stringify(nextSnap.modelApis ?? {}) !== JSON.stringify(previewItem.modelApis ?? {})
        ) {
          throw new Error(`服务商「${reqId}」的目标、协议或凭据身份与预览不一致，请重新预览后再导入。`);
        }

        const willCarryCredentials = Boolean(
          candidate.key ||
          candidate.oauth ||
          candidate.secretHeaders ||
          (candidate.secretModelHeaders && Object.keys(candidate.secretModelHeaders).length > 0),
        );

        // 非本地 HTTP 且实际将携带凭据时需显式确认
        if (willCarryCredentials && candidate.item.insecureHttpWarning && !confirmHttpSet.has(reqId)) {
          throw new Error(
            `服务商「${reqId}」使用非本地 HTTP 地址（${candidate.item.targetOrigin ?? candidate.item.baseUrl}）且将携带凭据，请显式确认风险或改用 HTTPS。`,
          );
        }

        // 覆盖已有已认证服务商但无可用凭据（仅配置覆盖）需显式确认
        if (candidate.item.configOnlyOverwrite && !willCarryCredentials && !confirmConfigOnlySet.has(reqId)) {
          throw new Error(
            `服务商「${reqId}」将覆盖已配置凭据的现有项但未携带新凭据，请勾选授权环境变量、提供凭据或明确选择仅配置覆盖后再导入。`,
          );
        }

        const validated = checkProvider(candidate.provider.id, candidate.provider);
        this.assertValidPartition(runtime, validated);
        if (validated.kind === "custom") {
          assertEngineSupportsProvider(runtime, validated);
        }
        // 注：candidate.key 是 imports.ts 已按 SDK 词法解析出的字面量（允许 $!x 解出的前导 !），
        // 原始 !command 输入已在预览与解析阶段归类为 key="command" 且 candidate.key 为 undefined。
        if (candidate.key && isDisguisedSubscriptionOAuthToken(candidate.key)) {
          throw new Error(`服务商「${validated.id}」的 Key 包含被禁用的订阅 OAuth 令牌特征，已拒绝导入。`);
        }
        if (candidate.oauth) {
          const admission = checkOAuthAdmission(validated.id, {
            kind: validated.kind,
            isSubscriptionBuiltin:
              validated.kind === "builtin" &&
              runtime.getProvider(validated.id)?.auth.oauth?.isSubscription === true,
            allowedSubscriptionOAuth: this.options.pi.allowedSubscriptionOAuth,
            env: importOptions.env,
          });
          if (!admission.allowed) {
            throw new Error(`服务商「${validated.id}」的 OAuth 凭据未在允许名单内，已拒绝导入。`);
          }
          const evalCheck = evaluateOAuthCredential(
            validated.id,
            candidate.oauth as unknown as Record<string, unknown>,
            this.now(),
            {
              kind: validated.kind,
              canRefresh: validated.kind === "builtin" && Boolean(runtime.getProvider(validated.id)?.auth.oauth),
            },
          );
          if (evalCheck.kind !== "valid") {
            throw new Error(evalCheck.note);
          }
          plannedAuthUpdates.set(validated.id, evalCheck.credential);
        } else {
          plannedAuthUpdates.set(validated.id, undefined);
        }
        picked.push(candidate);
      }

      // 预检合并全部条目后的完整格式化 auth.json 字节长度不超过 256 KiB
      await this.options.pi.preflightAuthStoreWrite(plannedAuthUpdates);

      // Phase 2: 事务快照（仅针对受影响的 ID 与受影响的 thinking 键）
      const affectedIds = picked.map((c) => c.item.id);
      const prevProviders = new Map<string, ProviderSettings | undefined>();
      const prevErrors = new Map<string, OAuthFailureState | undefined>();
      const prevAuth = new Map<string, Credential | undefined>();
      const writtenAuth = new Map<string, Credential | undefined>();
      const touchedAuthIds = new Set<string>();
      const prevThinkingSnapshot = this.settings.settings.models.thinking ?? {};
      const prevThinkingPatch: Record<string, ThinkingLevelMapSetting | undefined> = {};
      const nextThinkingPatch: Record<string, ThinkingLevelMapSetting | undefined> = {};

      for (const candidate of picked) {
        const pid = candidate.item.id;
        const prev = this.settings.settings.providers.find((p) => p.id === pid);
        prevProviders.set(pid, prev ? structuredClone(prev) : undefined);
        prevErrors.set(pid.toLowerCase(), this.oauthRefreshErrors.get(pid.toLowerCase()));
        prevAuth.set(pid, await this.options.pi.readRawStoredCredential(pid));
        for (const [ref, map] of Object.entries(candidate.thinking ?? {})) {
          prevThinkingPatch[ref] = prevThinkingSnapshot[ref] ? structuredClone(prevThinkingSnapshot[ref]) : undefined;
          nextThinkingPatch[ref] = map;
        }
      }
      const prevSecrets = readSecrets(this.options.home);

      // Phase 3: 串行提交（锁定变更态并立即中止在途原生 Bedrock 请求，调用前先登记 touchedAuthIds，再 CAS 写/删 auth.json、写 secrets/settings、生效）
      this.beginProviderMutation(affectedIds);
      try {
        const secretUpdates: Record<string, string> = {
          [LEGACY_BINDINGS_MIGRATED_KEY]: "1",
        };
        const upsertProviders: ProviderSettings[] = [];
        for (const candidate of picked) {
          const pid = candidate.item.id;
          const provider = candidate.provider!;
          const plannedAuth = plannedAuthUpdates.get(pid);
          const nextGen = this.bumpIdentityGeneration(pid);

          if (plannedAuth) {
            touchedAuthIds.add(pid);
            writtenAuth.set(pid, structuredClone(plannedAuth));
            const wrote = await this.options.pi.writeOAuthCredentialIfUnchanged(
              pid,
              prevAuth.get(pid),
              plannedAuth as OAuthCredential,
            );
            if (!wrote) {
              touchedAuthIds.delete(pid);
              throw new Error(`服务商「${pid}」的 OAuth 凭据在导入期间发生了并发轮换，请重新预览后再导入。`);
            }
            secretUpdates[providerKeyName(pid)] = "";
          } else {
            if (prevAuth.get(pid) !== undefined) {
              touchedAuthIds.add(pid);
              writtenAuth.set(pid, undefined);
              const deleted = await this.options.pi.deleteStoredCredentialIfUnchanged(pid, prevAuth.get(pid));
              if (!deleted) {
                touchedAuthIds.delete(pid);
                throw new Error(`服务商「${pid}」的 OAuth 凭据在导入期间发生了并发轮换，请重新预览后再导入。`);
              }
            }
            secretUpdates[providerKeyName(pid)] = candidate.key ?? "";
          }
          // 两层请求头全部覆写（不保留旧地址残留头）
          secretUpdates[providerHeadersSecretName(pid)] = serializeSecretHeaders(candidate.secretHeaders);
          secretUpdates[providerModelHeadersSecretName(pid)] = serializeSecretModelHeaders(candidate.secretModelHeaders);
          const hasImportedHeaders = Boolean(
            (candidate.secretHeaders && Object.keys(candidate.secretHeaders).length > 0) ||
            (candidate.secretModelHeaders && Object.keys(candidate.secretModelHeaders).length > 0),
          );
          const nextCredKind: CredentialBindingKind = plannedAuth
            ? "oauth"
            : candidate.key
              ? "api_key"
              : hasImportedHeaders
                ? "headers"
                : "none";
          secretUpdates[providerBindingSecretName(pid)] = JSON.stringify(
            bindingForProvider(provider, nextGen, nextCredKind),
          );
          upsertProviders.push(provider);
          this.oauthRefreshErrors.delete(pid.toLowerCase());
        }

        writeSecretsBatch(this.options.home, secretUpdates);
        this.settings.updateProvidersAndThinking({
          upsertProviders,
          ...(Object.keys(nextThinkingPatch).length ? { thinkingPatch: nextThinkingPatch } : {}),
        });
        await this.applyInternal();
      } catch (error) {
        // Phase 4: 精准回滚（CAS 保护不覆盖并发轮换出的新 OAuth 令牌，且绝不静默吞掉回滚错误）
        const rollbackIssues = await this.rollbackTransaction({
          affectedIds,
          prevProviders,
          ...(Object.keys(prevThinkingPatch).length ? { prevThinkingPatch } : {}),
          prevSecrets,
          prevAuth,
          writtenAuth,
          touchedAuthIds,
          prevErrors,
        });
        if (rollbackIssues.length) {
          const base = error instanceof Error ? error.message : String(error);
          throw new Error(`${base}（回滚提示：${rollbackIssues.join("；")}）`, { cause: error });
        }
        throw error;
      } finally {
        this.endProviderMutation(affectedIds);
      }

      const importResults: ProviderImportResultItem[] = picked.map((c) => ({
        id: c.item.id,
        ok: true,
        status: "imported" as const,
        ...(c.item.targetOrigin ? { targetOrigin: c.item.targetOrigin } : {}),
      }));
      const view = await this.view();
      return { ...view, importResults };
    });
  }

  /**
   * 删服务商：Key、两层请求头、绑定元数据与引擎 auth.json 中的 OAuth 凭据一起删；
   * 若前次删除中途失败残留孤儿秘密或 auth 条目，再次调用 remove(id) 可重试完成清理。
   */
  async remove(id: string): Promise<ProvidersView | undefined> {
    return this.runSerialized(async () => {
      const slug = trim(id).toLowerCase();
      if (!slug) return undefined;
      const existing = this.settings.settings.providers.find((p) => p.id === slug || p.id === id);
      const targetId = existing?.id ?? id;
      const prevSecrets = readSecrets(this.options.home);
      const prevAuth = await this.options.pi.readRawStoredCredential(targetId);
      const prevError = this.oauthRefreshErrors.get(targetId.toLowerCase());
      const hasOrphanSecret = Boolean(
        prevSecrets[providerKeyName(targetId)] !== undefined ||
        prevSecrets[providerHeadersSecretName(targetId)] !== undefined ||
        prevSecrets[providerModelHeadersSecretName(targetId)] !== undefined ||
        prevSecrets[providerBindingSecretName(targetId)] !== undefined,
      );
      const hasAnyState = Boolean(existing || hasOrphanSecret || prevAuth !== undefined || this.applied.has(targetId));
      if (!hasAnyState) return undefined;

      const touchedAuthIds = new Set<string>();
      const writtenAuth = new Map<string, Credential | undefined>();
      const targetLower = targetId.toLowerCase();
      this.beginProviderMutation([targetId]);
      try {
        if (prevAuth !== undefined) {
          touchedAuthIds.add(targetId);
          writtenAuth.set(targetId, undefined);
          const deleted = await this.options.pi.deleteStoredCredentialIfUnchanged(targetId, prevAuth);
          if (!deleted) {
            touchedAuthIds.delete(targetId);
            throw new Error(`服务商「${targetId}」的 OAuth 凭据在删除期间发生了并发轮换，请重试删除。`);
          }
        }
        writeSecretsBatch(this.options.home, {
          [providerKeyName(targetId)]: "",
          [providerHeadersSecretName(targetId)]: "",
          [providerModelHeadersSecretName(targetId)]: "",
          [providerBindingSecretName(targetId)]: "",
          [LEGACY_BINDINGS_MIGRATED_KEY]: "1",
        });
        if (existing) {
          this.settings.removeProvider(targetId);
        }
        this.bumpIdentityGeneration(targetId);
        this.oauthRefreshErrors.delete(targetLower);
        await this.applyInternal();
      } catch (error) {
        const rollbackIssues = await this.rollbackTransaction({
          affectedIds: [targetId],
          prevProviders: new Map([[targetId, existing ? structuredClone(existing) : undefined]]),
          prevSecrets,
          prevAuth: new Map([[targetId, prevAuth]]),
          writtenAuth,
          touchedAuthIds,
          prevErrors: new Map([[targetLower, prevError]]),
        });
        if (rollbackIssues.length) {
          const base = error instanceof Error ? error.message : String(error);
          throw new Error(`${base}（回滚提示：${rollbackIssues.join("；")}）`, { cause: error });
        }
        throw error;
      } finally {
        this.endProviderMutation([targetId]);
      }
      return this.view();
    });
  }

  /** 测试内置服务商使用实际模型请求；兼容接口使用模型列表（地址/协议变更或显式新 Key 时绝不携带旧凭据/旧头）。 */
  async testConnection(input: { kind?: unknown; id?: unknown; api?: unknown; baseUrl?: unknown; apiKey?: unknown }): Promise<void> {
    const id = trim(input.id).toLowerCase();
    const rawApiKey = typeof input.apiKey === "string" ? input.apiKey : "";
    if (isCommandConfigString(rawApiKey)) {
      throw new Error("不支持命令型 API Key 配置（!command）。");
    }
    if (isDisguisedSubscriptionOAuthToken(rawApiKey)) {
      throw new Error("检测到被禁用的订阅 OAuth 令牌特征，已拒绝测试连接。");
    }
    if (input.kind === "custom") {
      await this.discover(input);
      return;
    }
    if (input.kind !== "builtin" || !id) throw new Error("请选择内置服务商。");
    if (this.isPluginOrReservedId(id)) {
      throw new Error(`服务商标识「${id}」属于插件或系统保留标识，无法测试。`);
    }
    const runtime = await this.options.pi.runtime();
    const builtinMap = this.builtinCatalogMap(runtime);
    if (!builtinMap.has(id)) throw new Error("请选择内置服务商。");

    const explicitKey = rawApiKey.trim();
    if (explicitKey && !this.builtinSupportsApiKey(runtime, id)) {
      throw new Error(`内置服务商「${id}」不支持 API Key 认证。`);
    }

    const existingBuiltin = this.settings.settings.providers.find(
      (provider) => provider.id === id && provider.kind === "builtin",
    );
    const generation = this.getIdentityGeneration(id);
    const secrets = readSecrets(this.options.home);
    const binding = existingBuiltin ? parseCredentialBinding(secrets[providerBindingSecretName(id)]) : undefined;
    const bindingOk = Boolean(
      existingBuiltin && bindingMatchesProvider(binding, existingBuiltin, { generation }),
    );
    const savedKey =
      !explicitKey && bindingOk && binding?.credKind === "api_key" && this.builtinSupportsApiKey(runtime, id)
        ? (secrets[providerKeyName(id)]?.trim() ?? "")
        : "";
    if (savedKey && isDisguisedSubscriptionOAuthToken(savedKey)) {
      throw new Error("检测到被禁用的订阅 OAuth 令牌特征，已拒绝测试连接。");
    }
    const key = explicitKey || savedKey;

    let stored: Credential | undefined;
    if (!key && bindingOk && binding?.credKind === "oauth") {
      stored = await this.options.pi.readStoredCredential(id);
      if (stored?.type === "oauth" && !this.isBuiltinOAuthAdmitted(runtime, id)) {
        throw new Error(`服务商「${id}」的订阅 OAuth 凭据未在允许名单内，已禁止使用。`);
      }
    }
    const isOAuth = !explicitKey && stored?.type === "oauth";
    if (!explicitKey && existingBuiltin && !bindingOk) {
      throw new Error("凭据绑定与当前目标不符，旧凭据已禁用，请重新填写 API Key 或重新导入。");
    }

    const provider = runtime.getProvider(id);
    const model = provider?.getModels().find((item) => item.id && item.baseUrl && !item.baseUrl.includes("{"));
    if (!model) throw new Error("该服务商没有可用的测试模型或需要额外配置。");

    if (id === "google-vertex" || model.api === "google-vertex") {
      if (!key || isVertexPlaceholderApiKey(key)) {
        throw new Error("Google Vertex 测试必须提供有效 API Key，禁止触发本地 ADC 回退。");
      }
    }

    const isBedrock = id === "amazon-bedrock" || model.api === "bedrock-converse-stream";
    if (isBedrock) {
      if (!key || isOAuth) {
        throw new Error("Amazon Bedrock 测试需要显式 Bearer API Key，禁止回退宿主隐式 AWS 凭据链。");
      }
      if (process.env.AWS_BEDROCK_SKIP_AUTH === "1") {
        throw new Error("已设置 AWS_BEDROCK_SKIP_AUTH=1，拒绝测试 Amazon Bedrock 以防绕过显式认证。");
      }
      if (!isControlledBedrockBaseUrl(model.baseUrl)) {
        throw new Error("Amazon Bedrock 测试目标不在受控 AWS Bedrock 端点范围内，已拒绝发送请求。");
      }
    }

    const expectedModelTarget = normalizedTargetOf(model.baseUrl);
    const safeFetch = isBedrock
      ? undefined
      : createSafeRedirectFetch(this.options.fetchImpl ?? globalThis.fetch, {
          ...(expectedModelTarget ? { expectedTarget: expectedModelTarget } : {}),
        });

    const azurePinOptions: Record<string, unknown> = {};
    if (model.api === "azure-openai-responses" && model.baseUrl) {
      try {
        const u = new URL(model.baseUrl);
        const cleanPath = u.pathname.replace(/\/+$/, "");
        azurePinOptions.azureBaseUrl = `${u.origin}${cleanPath === "/" ? "" : cleanPath}`;
        const apiVer = u.searchParams.get("api-version")?.trim();
        if (apiVer) azurePinOptions.azureApiVersion = apiVer;
        azurePinOptions.azureDeploymentName = model.id;
      } catch {
        // invalid URL will fail validation downstream
      }
    }

    try {
      let result;
      if (explicitKey && runtime.isUsingOAuth(id)) {
        // 已绑定 OAuth 时测试显式新 Key：走完全隔离通道，绝不混入旧存储 OAuth 的 headers / baseUrl
        const apiProvider = getApiProvider(model.api);
        if (apiProvider) {
          const stream = apiProvider.streamSimple(
            model as never,
            { messages: [{ role: "user", content: "Hi", timestamp: Date.now() }] } as never,
            {
              apiKey: explicitKey,
              ...(safeFetch ? { fetch: safeFetch } : {}),
              ...azurePinOptions,
              maxTokens: 16,
              signal: AbortSignal.timeout(DISCOVER_TIMEOUT_MS),
            } as never,
          );
          result = await stream.result();
        } else {
          result = await runtime.completeSimple(
            model,
            { messages: [{ role: "user", content: "Hi", timestamp: Date.now() }] },
            {
              apiKey: explicitKey,
              ...(safeFetch ? { fetch: safeFetch } : {}),
              ...azurePinOptions,
              maxTokens: 16,
              signal: AbortSignal.timeout(DISCOVER_TIMEOUT_MS),
            } as never,
          );
        }
      } else {
        result = await runtime.completeSimple(
          model,
          { messages: [{ role: "user", content: "Hi", timestamp: Date.now() }] },
          {
            ...(key ? { apiKey: key } : {}),
            ...(safeFetch ? { fetch: safeFetch } : {}),
            ...azurePinOptions,
            maxTokens: 16,
            signal: AbortSignal.timeout(DISCOVER_TIMEOUT_MS),
          } as never,
        );
      }
      if (result.stopReason === "error" || result.stopReason === "aborted") {
        throw new Error(result.errorMessage || "请求未完成。");
      }
      if (isOAuth) this.clearOAuthRefreshFailure(id, generation);
    } catch (error) {
      const raw = collectErrorChainText(error);
      const oauthKind = isOAuth ? classifyOAuthFailure(raw) : undefined;
      if (isOAuth && oauthKind) {
        const hint = oauthReloginHint(id, oauthKind);
        this.recordOAuthRefreshFailure(id, hint, oauthFailureErrorCode(oauthKind), generation);
        throw new Error(hint);
      }
      throw new Error(`连接测试失败：${mapBuiltinTestError(error)}`);
    }
  }

  /**
   * 从兼容接口拉模型列表：
   * - 显式传入新 Key 时不混入旧秘密头；
   * - 仅当 id 对应已保存 custom 服务商、完整绑定有效且规范化目标（origin + 租户路径）与主协议一致时才携带已存凭据；
   * - OAuth 解析无结果或返回目的地不符时立即中止，删除旧 access 兜底；
   * - 拒绝跨域重定向与 HTTPS 降级；
   * - 所有错误仅展示安全 origin，过滤回显已知敏感值的模型名/ID。
   */
  async discover(input: { api?: unknown; baseUrl?: unknown; apiKey?: unknown; id?: unknown }): Promise<DiscoveredModels> {
    const api = trim(input.api) as ProviderApi;
    if (!api) {
      throw new Error("请先选择协议：OpenAI 兼容、Anthropic 兼容或 Google 兼容。");
    }
    const checkedUrl = validateProviderBaseUrl(trim(input.baseUrl));
    const baseUrl = checkedUrl.baseUrl;
    const safeOrigin = checkedUrl.origin;
    if (!LISTABLE.includes(api)) {
      throw new Error("该协议不支持获取模型列表，请手动填写模型 ID。");
    }
    const rawInputKey = typeof input.apiKey === "string" ? input.apiKey : "";
    if (isCommandConfigString(rawInputKey)) {
      throw new Error("不支持命令型 API Key 配置（!command）。");
    }
    if (isDisguisedSubscriptionOAuthToken(rawInputKey)) {
      throw new Error("检测到被禁用的订阅 OAuth 令牌特征，已拒绝请求。");
    }
    const explicitKey = rawInputKey.trim();
    const id = trim(input.id).toLowerCase();
    if (id && this.isPluginOrReservedId(id)) {
      throw new Error(`服务商标识「${id}」属于插件或系统保留标识，无法发现模型。`);
    }

    const startRevision = this.settings.get().revision;
    const startGeneration = id ? this.getIdentityGeneration(id) : undefined;
    const existing = id
      ? this.settings.settings.providers.find((provider) => provider.id === id && provider.kind === "custom")
      : undefined;
    const secrets = id ? readSecrets(this.options.home) : {};
    const binding = id ? parseCredentialBinding(secrets[providerBindingSecretName(id)]) : undefined;
    const canCarryStoredCredentials = Boolean(
      !explicitKey &&
      existing &&
      existing.kind === "custom" &&
      normalizedTargetOf(existing.baseUrl) === checkedUrl.target &&
      existing.api === api &&
      bindingMatchesProvider(binding, existing, { generation: startGeneration }),
    );

    const savedKey =
      canCarryStoredCredentials && binding?.credKind === "api_key"
        ? (secrets[providerKeyName(id)]?.trim() ?? "")
        : "";
    if (savedKey && isDisguisedSubscriptionOAuthToken(savedKey)) {
      throw new Error("已存凭据包含被禁用的订阅 OAuth 令牌特征，已拒绝请求。");
    }
    // 显式新 Key 测试绝不混入旧秘密头
    const savedSecretHeaders =
      canCarryStoredCredentials && binding?.credKind !== "none"
        ? parseSecretHeaders(secrets[providerHeadersSecretName(id)])
        : {};
    let key = explicitKey || savedKey;

    const storedOAuth =
      !key && canCarryStoredCredentials && binding?.credKind === "oauth"
        ? await this.options.pi.readStoredCredential(id)
        : undefined;
    let isOAuth = false;
    let oauthHeaders: Record<string, string> | undefined;
    const generation = startGeneration;

    if (!key && storedOAuth?.type === "oauth") {
      isOAuth = true;
      const admission = checkOAuthAdmission(id, {
        kind: "custom",
        allowedSubscriptionOAuth: this.options.pi.allowedSubscriptionOAuth,
      });
      if (!admission.allowed) {
        throw new Error(`服务商「${id}」的 OAuth 凭据未在允许名单内，已禁止使用。`);
      }
      try {
        const runtime = await this.options.pi.runtime();
        const resolved = await runtime.getAuth(id);
        if (!resolved) {
          throw new Error(`服务商「${id}」的 OAuth 凭据当前无法解析，请重新登录并重新导入。`);
        }
        // 校验返回的目的地与当前目标一致，防止凭据被带到不符的接收方
        if (resolved.auth.baseUrl) {
          const resolvedTarget = normalizedTargetOf(resolved.auth.baseUrl);
          if (!resolvedTarget || resolvedTarget !== checkedUrl.target) {
            throw new Error(`服务商「${id}」的凭据目标与当前地址不符，已拒绝发送请求。`);
          }
        }
        if (resolved.auth.apiKey) {
          if (isDisguisedSubscriptionOAuthToken(resolved.auth.apiKey)) {
            throw new Error("检测到被禁用的订阅 OAuth 令牌特征，已拒绝请求。");
          }
          key = resolved.auth.apiKey;
        }
        if (resolved.auth.headers) {
          oauthHeaders = stringRecord(resolved.auth.headers);
        }
        // 解析无有效凭据时立即中止，绝不回退裸读 storedOAuth.access
        if (!key && !(oauthHeaders && Object.keys(oauthHeaders).length > 0)) {
          throw new Error(`服务商「${id}」未解析出有效认证凭据，已中止请求。`);
        }
      } catch (error) {
        const raw = error instanceof Error ? error.message : String(error);
        const oauthKind = classifyOAuthFailure(raw);
        if (oauthKind) {
          const hint = oauthReloginHint(id, oauthKind);
          this.recordOAuthRefreshFailure(id, hint, oauthFailureErrorCode(oauthKind), generation);
          throw new Error(hint);
        }
        if (/目标与当前地址不符|无法解析|未解析出有效认证凭据|被禁用/.test(raw)) {
          throw new Error(raw);
        }
        throw new Error(`连接测试失败：${mapBuiltinTestError(error)}`);
      }
    }

    // 发网前复核并发版本与代际未漂移（防止在异步解析期间该服务商已被修改/切换凭据）
    if (id && canCarryStoredCredentials) {
      if (
        this.mutatingProviders.has(id) ||
        this.settings.get().revision !== startRevision ||
        this.getIdentityGeneration(id) !== startGeneration
      ) {
        throw new Error(`服务商「${id}」的配置或凭据在请求期间发生变化，已中止请求，请重试。`);
      }
    }

    const startUrl = appendPathPreservingSearch(baseUrl, api === "anthropic-messages" ? "/v1/models" : "/models");
    let headers: Record<string, string> = mergeHeaders(savedSecretHeaders, oauthHeaders) ?? {};
    if (api === "anthropic-messages") {
      if (!hasHeaderCaseInsensitive(headers, "anthropic-version")) {
        headers = { ...headers, "anthropic-version": "2023-06-01" };
      }
      if (key) headers = mergeHeaders(headers, { "x-api-key": key }) ?? {};
    } else if (api === "google-generative-ai") {
      if (key) headers = mergeHeaders(headers, { "x-goog-api-key": key }) ?? {};
    } else if (key) {
      headers = mergeHeaders(headers, { authorization: `Bearer ${key}` }) ?? {};
    }

    const safeFetch = createSafeRedirectFetch(this.options.fetchImpl ?? fetch, {
      expectedTarget: checkedUrl.target,
    });
    let response: Response;
    try {
      response = await safeFetch(startUrl, {
        headers,
        signal: AbortSignal.timeout(DISCOVER_TIMEOUT_MS),
      });
    } catch (error) {
      throw new Error(mapNetworkError(safeOrigin, error));
    }

    // 读取响应体，但绝不在错误分支把上游原文直接透传给调用方
    const text = await response.text().catch(() => "");
    const hasAuth =
      Boolean(key) ||
      Object.keys(savedSecretHeaders).length > 0 ||
      Boolean(oauthHeaders && Object.keys(oauthHeaders).length > 0) ||
      isOAuth;

    if (response.status === 401 || response.status === 403) {
      if (!hasAuth) {
        throw new Error(`${safeOrigin} 需要认证（${response.status}），请填写 API Key 后重试。`);
      }
      throw new Error(`${safeOrigin} 拒绝该认证凭据（${response.status}），请检查 API Key 或重新导入凭据。`);
    }
    if (response.status === 404 || response.status === 405 || response.status === 501) {
      throw new Error(`${safeOrigin} 未提供模型列表接口（${response.status}）：请手动填写模型 ID。`);
    }
    if (response.status === 429) {
      throw new Error(`${safeOrigin} 请求过于频繁（429），请稍后重试。`);
    }
    if (!response.ok) {
      throw new Error(`${safeOrigin} 返回状态码 ${response.status}。`);
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(`${safeOrigin} 返回的内容不是模型列表：请检查服务地址是否需要包含 /v1。`);
    }

    // 收集本次请求与该服务商的已知秘密，过滤响应中可能回显秘密的模型 ID / 名称
    const knownSecrets: string[] = [];
    if (key) knownSecrets.push(key);
    for (const v of Object.values(headers)) if (v) knownSecrets.push(v);
    if (storedOAuth?.type === "oauth") {
      if (storedOAuth.access) knownSecrets.push(storedOAuth.access);
      if (storedOAuth.refresh) knownSecrets.push(storedOAuth.refresh);
    }
    if (id) knownSecrets.push(...this.collectKnownSecrets(id));

    const models = discoveredModels(body, knownSecrets).map((model) =>
      api === "google-generative-ai" ? { ...model, id: model.id.replace(/^models\//, "") } : model,
    );
    if (!models.length) throw new Error(`${safeOrigin} 未返回可用模型：请手动填写模型 ID。`);
    if (isOAuth && id) this.clearOAuthRefreshFailure(id, generation);
    return { models };
  }
}
