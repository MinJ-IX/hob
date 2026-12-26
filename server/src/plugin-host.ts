import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readSecrets } from "./secrets.ts";
import { pluginOAuthLoggedIn, pluginOAuthNeedsRelogin, pluginOAuthProvider, type PluginOAuthConfig } from "./plugin-oauth.ts";
import { McpOAuthAuthorizationRequiredError } from "@earendil-works/pi-mcp/oauth";
import { JSON_RPC_ERROR_CODES, McpAbortError, McpAuthRequiredError, McpClient, McpError, McpHttpError, McpTimeoutError, PipeTransport, StdioTransport, StreamableHttpTransport, limitMcpContent, normalizeMcpInputSchema, toLlmContent, validateMcpServerConfig, type CallToolResult, type McpServerConfigResult, type Tool } from "@earendil-works/pi-mcp";
import type { Card, CardActionRequest, CardActionResult } from "../../shared/cards.ts";
import type { CredentialProviderCapabilities, CredentialProviderReport, CredentialProviderStatus, PluginCredentialRole, PluginLoginRole, PluginToolLoginPollResult, PluginToolLoginStartResult, PluginToolLoginStatus, PluginToolLoginView } from "../../shared/types.ts";
import { t } from "../../shared/i18n.ts";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { cardTitle, validateCard } from "simple-intelligent-ui";
import type { PluginCardSettlement } from "./cards.ts";
import { buildElicitationCard, extractUrlElicitationsFromError, parseElicitationRequest, resolveElicitationAction, type McpElicitationResult, type ParsedMcpElicitation } from "./mcp-elicitation.ts";
import { pauseToolTimeoutForUser, pausableTimer } from "./tool-timeout.ts";
import type { TSchema } from "typebox";
import { resolvePluginMcp, validatePluginValues } from "./plugin-config.ts";
import { PluginHooks } from "./plugin-hooks.ts";
import type { PluginSourcesOptions } from "./plugin-sources.ts";
import { BUILTIN_SOURCE, PluginStore, type InstalledPlugin } from "./plugin-store.ts";
import { proxyEnvironment, type ProxyEnvironmentSettings } from "./network-proxy.ts";
import { memoryRegistry, type MemoryRegistry } from "./memory/registry.ts";
import { runInSandbox, sandboxFor } from "./sandbox/index.ts";
import { scrubSubprocessEnv } from "./subprocess-env.ts";
import { createBuiltinVaultTransport } from "./vault-mcp.ts";

export type PluginConnectionStatus = "pending_config" | "connecting" | "idle" | "connected" | "needs_login" | "needs_relogin" | "error";
export interface PluginServiceState { pluginId: string; name: string; status: PluginConnectionStatus; missing?: string[]; error?: string; tools: Tool[]; toolErrors?: { name: string; reason: string }[]; oauth?: { declared: boolean; loggedIn: boolean }; login?: { roles: PluginLoginRole[]; status?: PluginToolLoginStatus } }
export interface CredentialProvider { pluginId: string; providerName: string; service: string; tool: string; role: PluginCredentialRole; /** 这个工具声明了 passkeys: true */ passkeys?: boolean }
export interface CallCredentialOptions { signal?: AbortSignal; /** 本次凭据调用的独立超时（毫秒），0 或不传则沿用服务默认超时 */ timeoutMs?: number }
export interface ReadyCredentialProvider extends CredentialProvider { capabilities: CredentialProviderCapabilities }
export interface CredentialProviderInspection {
  ready: ReadyCredentialProvider[];
  unavailable: CredentialProviderReport[];
  requestedFailure?: CredentialProviderReport;
}

/** 单个凭据提供者列表查询的默认独立超时（毫秒）：避免慢库或挂起库拖死其他提供者。 */
export const CREDENTIAL_QUERY_TIMEOUT_MS = 10_000;

/** 清洗凭据错误文案：去除潜在凭据、令牌、私钥块与多行堆栈，限制长度，绝不向模型或界面泄漏秘密。 */
export function sanitizeCredentialError(raw: string, extraRedactions: readonly string[] = []): string {
  let text = raw;
  for (const value of extraRedactions) {
    if (value) text = text.replaceAll(value, "[已隐藏]");
  }
  text = text
    .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, "[已隐藏]")
    .replace(/otpauth:\/\/[^\s"'`]+/gi, "[已隐藏]")
    .replace(/(Bearer\s+)\S+/gi, "$1[已隐藏]")
    .replace(/((?:password|passwd|secret|totp|token|api[_-]?key|bw_session|session[_-]?key|keyvalue|private[_-]?key)\s*[:=]\s*)(?:\[已隐藏\](?=[\s,;}\]]|$)|"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi, "$1[已隐藏]");
  const firstLine = text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
  const compact = firstLine.replace(/\s+/g, " ").trim();
  if (!compact) return "凭据提供者暂时不可用";
  return compact.length > 200 ? `${compact.slice(0, 199)}…` : compact;
}

/** 把凭据提供者的异常或错误文本归一化为有限状态分类与脱敏原因。 */
export function classifyCredentialError(
  error: unknown,
  redact?: (text: string) => string,
): { status: CredentialProviderStatus; reason: string } {
  const cause = error instanceof Error ? (error as Error & { cause?: unknown }).cause : undefined;
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const isTimeout = error instanceof McpTimeoutError
    || cause instanceof McpTimeoutError
    || (error instanceof Error && (error.name === "McpTimeoutError" || error.name === "CredentialTimeoutError"))
    || /timed out|timeout|查询超时|请求超时/i.test(raw);
  const redacted = redact ? redact(raw) : raw;
  const reason = sanitizeCredentialError(redacted);
  if (isTimeout) return { status: "timeout", reason };
  if (/\bvault\s+is\s+locked\b|\bis\s+locked\b|\blocked\b.{0,20}\bvault\b|已锁定|请先解锁|unlock\s+(?:your\s+)?vault|BW_SESSION/i.test(raw)) {
    return { status: "locked", reason };
  }
  if (
    error instanceof McpOAuthAuthorizationRequiredError
    || cause instanceof McpOAuthAuthorizationRequiredError
    || error instanceof McpAuthRequiredError
    || cause instanceof McpAuthRequiredError
    || (error instanceof McpHttpError && error.status === 401)
    || (cause instanceof McpHttpError && cause.status === 401)
    || /not logged in|未登录|还没登录|需要重新登录|login required|unauthenticated|session expired|登录已失效/i.test(raw)
  ) {
    return { status: "needs_login", reason };
  }
  if (
    (error instanceof McpHttpError && error.status === 403)
    || (cause instanceof McpHttpError && cause.status === 403)
    || /unauthorized|forbidden|permission denied|access denied|无权访问|没有权限/i.test(raw)
  ) {
    return { status: "unauthorized", reason };
  }
  return { status: "failed", reason };
}

/**
 * 凭据工具的角色声明：老写法是字符串（`"list"`），带通行密钥的写法是对象（`{ role: "secret", passkeys: true }`）。
 * 不是这两种、或者角色不认识的，当作没声明。
 */
export function credentialDeclaration(value: unknown): { role: PluginCredentialRole; passkeys?: boolean } | undefined {
  const role = typeof value === "string" ? value : isObject(value) ? value.role : undefined;
  if (role !== "list" && role !== "secret" && role !== "generate" && role !== "save" && role !== "delete") return undefined;
  return { role, ...(isObject(value) && value.passkeys === true ? { passkeys: true } : {}) };
}
export interface LoginToolProvider { pluginId: string; service: string; tool: string; role: PluginLoginRole }
type ActiveCallContext = {
  onElicitation: PluginElicitationHandler;
  /** 这张卡了结（答复、过期、取消）后叫一声：任务用它结束等待 */
  onElicitationDone?: () => void;
  signal?: AbortSignal;
  /** 这次 tools/call 的超时：表单卡挂着时停表 */
  timer: ReturnType<typeof pausableTimer>;
};
type PendingElicitation = {
  pluginId: string;
  service: string;
  /** 这张卡是这条连接上那次调用发起的 */
  connection: Connection;
  elicitationId?: string;
  parsed: ParsedMcpElicitation;
  resolve: (result: McpElicitationResult) => void;
};
/** 一条实际连接（一个 MCP 客户端：stdio 进程或一条 HTTP 会话），同一时刻最多跑一次调用。 */
type Connection = {
  service: Service;
  client?: McpClient;
  retry?: NodeJS.Timeout;
  retryCount?: number;
  /** 正在进行的调用（最多一个）：插件在这条连接上发来的确认请求就是它发起的 */
  active?: ActiveCallContext;
  /** 这条连接被一次调用占着（不管这次调用能不能出卡） */
  busy: boolean;
  onIdle?: Set<() => void>;
  idle?: NodeJS.Timeout;
  connecting?: Promise<void>;
  closing?: Promise<void>;
  kind?: "stdio" | "http";
  keepAlive?: boolean;
  requestTimeoutMs?: number;
  stopped: boolean;
  hadCredentials?: boolean;
  /** 并发时临时多开、专门跑一次调用的连接，闲下来就关掉 */
  spare: boolean;
};
/** 插件服务（插件 + 服务名）：状态、工具列表、登录、配置打码每个服务一份，连接按并发开几条。 */
type Service = {
  pluginId: string;
  name: string;
  state: PluginServiceState;
  raw?: unknown;
  conns: Connection[];
  /** 第一条连接：负责服务的连接状态、重试和闲置停止，插件页看到的工具列表也来自它 */
  primary?: Connection;
  stopped: boolean;
  /** 服务声明了 singleConnection：只开主连接，同时来的调用排队 */
  single: boolean;
  /** 排队用：前一个调用结束时 resolve，下一个才能开始 */
  queue: Promise<void>;
};
export const PLUGIN_IDLE_MS = 10 * 60 * 1000;
/** 多开的连接闲着多久关掉：够覆盖同一轮里接连几次调用，又不让多出来的进程一直占着内存。 */
export const PLUGIN_SPARE_IDLE_MS = 60 * 1000;
/** 启动握手（initialize）单独的默认超时：不挤占之后每次工具调用的 timeout。 */
export const PLUGIN_START_TIMEOUT_MS = 120 * 1000;
type Transport = StdioTransport | PipeTransport | StreamableHttpTransport;
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const LOGIN_ROLES = new Set<PluginLoginRole>(["status", "start", "poll", "logout"]);

function loginToolsIn(tools: Tool[]): Partial<Record<PluginLoginRole, Tool>> {
  const found: Partial<Record<PluginLoginRole, Tool>> = {};
  for (const tool of tools) {
    const meta = isObject(tool._meta) ? tool._meta : undefined;
    const role = meta?.["hob/login"];
    if (typeof role === "string" && LOGIN_ROLES.has(role as PluginLoginRole) && !found[role as PluginLoginRole]) {
      found[role as PluginLoginRole] = tool;
    }
  }
  return found;
}

function parseLoginPayload(
  response: { content?: { type: string; text?: string }[]; structuredContent?: unknown; isError?: boolean },
  redact: (text: string) => string,
  fallbackError: string,
): Record<string, unknown> {
  const text = (response.content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n")
    .trim();
  if (response.isError) {
    const structuredMessage = isObject(response.structuredContent) && typeof response.structuredContent.message === "string"
      ? response.structuredContent.message.trim()
      : "";
    throw new Error(redact(text || structuredMessage || fallbackError));
  }
  if (isObject(response.structuredContent)) return response.structuredContent;
  if (text) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (isObject(parsed)) return parsed;
    } catch { /* ignore non-JSON text */ }
  }
  return {};
}

function parseLoginStatus(
  response: { content?: { type: string; text?: string }[]; structuredContent?: unknown; isError?: boolean },
  redact: (text: string) => string,
): PluginToolLoginStatus {
  const data = parseLoginPayload(response, redact, "查询登录状态失败");
  if (typeof data.signedIn !== "boolean") throw new Error("插件登录状态工具返回格式无效");
  return {
    signedIn: data.signedIn,
    ...(data.optional === true ? { optional: true } : {}),
    ...(typeof data.startLabel === "string" && data.startLabel.trim() ? { startLabel: redact(data.startLabel.trim()) } : {}),
    ...(typeof data.account === "string" && data.account ? { account: redact(data.account) } : {}),
    ...(typeof data.detail === "string" && data.detail ? { detail: redact(data.detail) } : {}),
  };
}

function isHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function parseLoginStart(
  response: { content?: { type: string; text?: string }[]; structuredContent?: unknown; isError?: boolean },
  redact: (text: string) => string,
): PluginToolLoginStartResult {
  const data = parseLoginPayload(response, redact, "启动登录失败");
  if (data.kind === "done") return { kind: "done" };
  if (data.kind === "device_code") {
    if (typeof data.url !== "string" || !data.url || typeof data.userCode !== "string" || !data.userCode) {
      throw new Error("插件设备码登录缺少验证网址或验证码");
    }
    const url = data.url.trim();
    if (!isHttpUrl(url)) {
      throw new Error("插件登录验证网址必须是 http(s) 地址");
    }
    const expiresAt = typeof data.expiresAt === "string" && data.expiresAt
      ? data.expiresAt
      : typeof data.expiresAt === "number" && Number.isFinite(data.expiresAt)
        ? new Date(data.expiresAt > 1e12 ? data.expiresAt : data.expiresAt * 1000).toISOString()
        : undefined;
    const interval = typeof data.interval === "number" && Number.isFinite(data.interval) && data.interval > 0
      ? data.interval
      : undefined;
    return {
      kind: "device_code",
      url,
      userCode: data.userCode,
      ...(expiresAt ? { expiresAt } : {}),
      ...(interval !== undefined ? { interval } : {}),
    };
  }
  throw new Error("插件登录启动返回了不支持的类型");
}

function parseLoginPoll(
  response: { content?: { type: string; text?: string }[]; structuredContent?: unknown; isError?: boolean },
  redact: (text: string) => string,
): PluginToolLoginPollResult {
  const data = parseLoginPayload(response, redact, "查询登录结果失败");
  if (data.state !== "pending" && data.state !== "done" && data.state !== "error") {
    throw new Error("插件登录轮询返回格式无效");
  }
  return {
    state: data.state,
    ...(typeof data.message === "string" && data.message ? { message: redact(data.message) } : {}),
  };
}

/**
 * Owns the connections of every enabled, configured service. All sessions share them, but a connection runs at
 * most one tool call at a time: a call that arrives while they are all busy gets another connection, so a
 * server's elicitation request always belongs to the one call running on that connection.
 */
export class PluginHost {
  readonly store: PluginStore;
  /** 插件在清单里声明的钩子：到点由 router / jobs / pi 叫 */
  readonly hooks = new PluginHooks(this);
  private services = new Map<string, Service>();
  private reloads = new Map<string, Promise<void>>();
  private redactionValues = new Map<string, string[]>();
  private knownCredentialPlugins = new Set<string>();
  private pendingElicitations = new Map<string, PendingElicitation>();
  private channelListeners = new Map<string, Set<(event: "connected" | Record<string, unknown>) => void>>();
  private closed = false;
  migrationErrors: string[] = [];
  memory: MemoryRegistry = memoryRegistry;
  onToolsChanged?: (assistantIds?: string[]) => void;
  /** 结算插件出的卡（答复以外的结局：过期、取消、服务端通知完成），runtime 接上 actions 的 settlePluginCard。 */
  settleCard?: (cardId: string, settlement: PluginCardSettlement) => void;
  constructor(home: string, private readonly proxySettings: () => ProxyEnvironmentSettings = () => ({ proxy: "", noProxy: "" }), private readonly idleMs = PLUGIN_IDLE_MS, private readonly spareIdleMs = PLUGIN_SPARE_IDLE_MS, private readonly retryBaseDelayMs = 1000, private readonly startTimeoutMs = PLUGIN_START_TIMEOUT_MS, sourceOptions?: PluginSourcesOptions) { this.store = new PluginStore(home, proxySettings, process.env.HOB_PLUGIN_OFFICIAL_URL, sourceOptions); }
  private paths(id: string, profiles?: { name: string; config: Record<string, unknown> }[]) {
    const rawPluginRoot = join(this.store.home, "plugins", id);
    let plugin_root = rawPluginRoot;
    try {
      // macOS 的 /var/folders、/tmp 或用户软链的 HOB_HOME 下，让 Node ESM 脚本的 process.argv[1] 与 import.meta.url 一致
      plugin_root = realpathSync(rawPluginRoot);
    } catch {
      // 单元测试或目录未创建时退回原路径
    }
    return { root: fileURLToPath(new URL("../../", import.meta.url)), plugin_root, plugin_data: join(this.store.home, "plugin-data", id), ...(profiles ? { profiles } : {}) };
  }
  /** 只有来源是自带（BUILTIN_SOURCE）的密码库在 Hob 进程里跑，外部源装来的同名插件仍走子进程或沙箱。 */
  private isBuiltinVault(id: string): boolean {
    if (id !== "vault") return false;
    try {
      return this.store.get(id).source === BUILTIN_SOURCE;
    } catch {
      return false;
    }
  }
  private pluginKeepAlive(id: string): boolean {
    if (this.isBuiltinVault(id)) return true;
    if (this.store.isKeepAlive(id)) return true;
    try {
      return this.store.runMode(id) === "resident";
    } catch {
      return true;
    }
  }
  private key(id: string, name: string): string { return JSON.stringify([id, name]); }
  states(id?: string): PluginServiceState[] {
    return [...this.services.values()].filter(c => !id || c.pluginId === id).map(c => structuredClone(c.state));
  }
  binDirsForAssistant(assistantId: string): string[] {
    const dirs: string[] = [];
    for (const plugin of this.store.list()) {
      if (!plugin.enabled || (plugin.assistants && !plugin.assistants.includes(assistantId))) continue;
      const dir = this.store.binDir(plugin.id);
      if (dir) dirs.push(dir);
    }
    return dirs;
  }
  credentialProviders(assistantId: string, role?: PluginCredentialRole): CredentialProvider[] {
    const providers: CredentialProvider[] = [];
    for (const plugin of this.store.list()) {
      if (!plugin.enabled || (plugin.assistants && !plugin.assistants.includes(assistantId))) continue;
      providers.push(...this.providersForPlugin(plugin.id, role));
    }
    return providers;
  }
  credentialProvidersForPlugin(pluginId: string, role?: PluginCredentialRole): CredentialProvider[] {
    return this.providersForPlugin(pluginId, role);
  }
  credentialRolesForPlugin(pluginId: string): PluginCredentialRole[] {
    return [...new Set(this.providersForPlugin(pluginId).map(provider => provider.role))];
  }
  /** 这个凭据插件有没有开「代填两步验证码」：Hob 用存着的密钥算出验证码填进页面前先看它。 */
  fillsTotp(pluginId: string): boolean {
    return this.store.fillTotp(pluginId);
  }
  /** 这个凭据插件有没有开「使用通行密钥」：Hob 用存着的通行密钥登录、给网站注册新的以前先看它。 */
  usesPasskeys(pluginId: string): boolean {
    return this.store.usePasskeys(pluginId);
  }
  /** 这个凭据插件的 list、secret、save 三个角色都声明了 `passkeys: true`（能列出、取出、存回通行密钥）。 */
  supportsPasskeys(pluginId: string): boolean {
    return (["list", "secret", "save"] as PluginCredentialRole[]).every((role) => this.providersForPlugin(pluginId, role).some((provider) => provider.passkeys));
  }
  private isKnownCredentialPlugin(plugin: InstalledPlugin): boolean {
    if (this.knownCredentialPlugins.has(plugin.id)) return true;
    if (plugin.id === "vault" || plugin.id === "bitwarden") return true;
    if (plugin.fillTotp !== undefined || plugin.usePasskeys !== undefined) return true;
    for (const service of this.services.values()) {
      if (service.pluginId !== plugin.id) continue;
      if (service.state.tools.some((tool) => Boolean(credentialDeclaration(isObject(tool._meta) ? tool._meta["hob/credentials"] : undefined)))) {
        this.knownCredentialPlugins.add(plugin.id);
        return true;
      }
    }
    try {
      const { manifest } = this.store.files(plugin.id);
      const ext = isObject(manifest.extensions) ? manifest.extensions["com.hob.plugins"] : undefined;
      if (isObject(ext) && ext.credentials === true) return true;
    } catch { /* manifest 不可读时忽略 */ }
    return false;
  }
  private capabilitiesForPlugin(pluginId: string): CredentialProviderCapabilities {
    return {
      canList: this.providersForPlugin(pluginId, "list").length > 0,
      canSecret: this.providersForPlugin(pluginId, "secret").length > 0,
      canSave: this.providersForPlugin(pluginId, "save").length > 0,
      fillTotp: this.fillsTotp(pluginId),
      usePasskeys: this.usesPasskeys(pluginId),
      supportsPasskeys: this.supportsPasskeys(pluginId),
    };
  }
  /**
   * 检视当前助手有权访问的凭据提供者：区分就绪可查、未配置、未登录、已锁定、已关闭、连接异常；
   * 绝不披露当前助手无权访问的插件（显式指定无权插件时只返回脱敏的 unauthorized 状态，不泄漏真实名称或详情）。
   */
  inspectCredentialProviders(assistantId: string, options: { providerId?: string } = {}): CredentialProviderInspection {
    const requestedId = options.providerId?.trim() || undefined;
    const allPlugins = this.store.list();
    if (requestedId) {
      const target = allPlugins.find((item) => item.id === requestedId);
      if (!target) {
        return {
          ready: [],
          unavailable: [],
          requestedFailure: { provider: requestedId, providerName: requestedId, status: "unavailable", reason: "指定的凭据来源不可用。" },
        };
      }
      if (target.assistants && !target.assistants.includes(assistantId)) {
        return {
          ready: [],
          unavailable: [],
          requestedFailure: { provider: requestedId, providerName: requestedId, status: "unauthorized", reason: "当前助手无权访问指定的凭据来源。" },
        };
      }
    }
    const ready: ReadyCredentialProvider[] = [];
    const unavailable: CredentialProviderReport[] = [];
    const plugins = requestedId
      ? allPlugins.filter((item) => item.id === requestedId)
      : allPlugins.filter((item) => (!item.assistants || item.assistants.includes(assistantId)) && this.isKnownCredentialPlugin(item));

    for (const plugin of plugins) {
      const providerName = this.displayName(plugin.id);
      const capabilities = this.capabilitiesForPlugin(plugin.id);
      if (!plugin.enabled) {
        unavailable.push({
          provider: plugin.id,
          providerName,
          status: "disabled",
          capabilities,
          reason: `${providerName} 已关闭，如需使用请到「插件 → ${providerName}」启用。`,
        });
        continue;
      }
      const pluginServices = [...this.services.values()].filter((service) => service.pluginId === plugin.id);
      if (!pluginServices.length) {
        unavailable.push({
          provider: plugin.id,
          providerName,
          status: "unavailable",
          capabilities,
          reason: `${providerName} 服务尚未启动。`,
        });
        continue;
      }
      for (const service of pluginServices) {
        const status = service.state.status;
        if (status === "pending_config") {
          unavailable.push({
            provider: plugin.id,
            providerName,
            service: service.name,
            status: "unconfigured",
            capabilities,
            reason: `${providerName} 尚未完成配置，请到「插件 → ${providerName}」填写必填配置。`,
          });
          continue;
        }
        if (status === "needs_login" || status === "needs_relogin") {
          unavailable.push({
            provider: plugin.id,
            providerName,
            service: service.name,
            status: "needs_login",
            capabilities,
            reason: `${providerName}${status === "needs_relogin" ? "需要重新登录" : "尚未登录"}，请到「插件 → ${providerName}」完成登录。`,
          });
          continue;
        }
        if (status === "error") {
          const classified = service.state.error
            ? classifyCredentialError(new Error(service.state.error), (text) => this.redact(plugin.id, text))
            : { status: "unavailable" as const, reason: `${providerName} 当前不可用。` };
          const mappedStatus: CredentialProviderStatus = classified.status === "failed" ? "unavailable" : classified.status;
          unavailable.push({
            provider: plugin.id,
            providerName,
            service: service.name,
            status: mappedStatus,
            capabilities,
            reason: mappedStatus === "locked"
              ? `${providerName} 已锁定，请先解锁后再重试。`
              : mappedStatus === "needs_login"
                ? `${providerName} 尚未登录或登录已失效，请到「插件 → ${providerName}」完成登录。`
                : `${providerName} 当前不可用：${classified.reason}`,
          });
          continue;
        }
        if (service.state.login?.status?.signedIn === false) {
          const loginErr = service.state.login.status.error;
          const classified = loginErr ? classifyCredentialError(new Error(loginErr), (text) => this.redact(plugin.id, text)) : undefined;
          const mappedStatus: CredentialProviderStatus = classified?.status === "locked" ? "locked" : "needs_login";
          unavailable.push({
            provider: plugin.id,
            providerName,
            service: service.name,
            status: mappedStatus,
            capabilities,
            reason: mappedStatus === "locked"
              ? `${providerName} 已锁定，请先解锁后再重试。`
              : `${providerName} 尚未登录，请到「插件 → ${providerName}」完成登录。`,
          });
          continue;
        }
        const listTools = service.state.tools.filter((tool) => {
          const meta = isObject(tool._meta) ? tool._meta : undefined;
          const decl = credentialDeclaration(meta?.["hob/credentials"]);
          return decl?.role === "list";
        });
        if (!listTools.length) {
          if (status === "connecting") {
            unavailable.push({
              provider: plugin.id,
              providerName,
              service: service.name,
              status: "unavailable",
              capabilities,
              reason: `${providerName} 正在连接，请稍后重试。`,
            });
          } else if (requestedId) {
            unavailable.push({
              provider: plugin.id,
              providerName,
              service: service.name,
              status: "unavailable",
              capabilities,
              reason: `${providerName} 当前没有可用的凭据列表工具。`,
            });
          }
          continue;
        }
        const enabledListTools = listTools.filter((tool) => plugin.tools[tool.name]?.enabled !== false);
        if (!enabledListTools.length) {
          unavailable.push({
            provider: plugin.id,
            providerName,
            service: service.name,
            status: "disabled",
            capabilities,
            reason: `${providerName} 的凭据列表工具已关闭。`,
          });
          continue;
        }
        this.knownCredentialPlugins.add(plugin.id);
        for (const tool of enabledListTools) {
          const meta = isObject(tool._meta) ? tool._meta : undefined;
          const decl = credentialDeclaration(meta?.["hob/credentials"])!;
          ready.push({
            pluginId: plugin.id,
            providerName,
            service: service.name,
            tool: tool.name,
            role: decl.role,
            passkeys: decl.passkeys,
            capabilities,
          });
        }
      }
    }
    const requestedFailure = requestedId && ready.length === 0
      ? (unavailable[0] ?? { provider: requestedId, providerName: this.displayName(requestedId), status: "unavailable", reason: "指定的凭据来源当前不可用。" })
      : undefined;
    return { ready, unavailable, ...(requestedFailure ? { requestedFailure } : {}) };
  }
  private providersForPlugin(pluginId: string, role?: PluginCredentialRole): CredentialProvider[] {
    const plugin = this.store.list().find(item => item.id === pluginId);
    if (!plugin?.enabled) return [];
    const providers: CredentialProvider[] = [];
    for (const service of this.services.values()) {
      if (service.pluginId !== plugin.id || !["connected", "idle", "connecting"].includes(service.state.status)) continue;
      for (const tool of service.state.tools) {
        const meta = isObject(tool._meta) ? tool._meta : undefined;
        const value = credentialDeclaration(meta?.["hob/credentials"]);
        if (!value || (role && value.role !== role)) continue;
        if (plugin.tools[tool.name]?.enabled === false) continue;
        this.knownCredentialPlugins.add(plugin.id);
        providers.push({ pluginId: plugin.id, providerName: this.displayName(plugin.id), service: service.name, tool: tool.name, role: value.role, passkeys: value.passkeys });
      }
    }
    return providers;
  }
  /**
   * 当前助手是否至少有一个已启用且有权访问的凭据提供者（包含未配置、未登录、异常或部分工具关闭的状态，
   * 绝不把无权访问的插件算在内）。这样 login 入口与 prepareLogin 在来源未就绪时仍走完整诊断，不会退回普通自己登录卡。
   */
  hasCredentialProvider(assistantId: string): boolean {
    if (this.credentialProviders(assistantId, "list").length > 0 && this.credentialProviders(assistantId, "secret").length > 0) {
      return true;
    }
    return this.store.list().some((plugin) =>
      plugin.enabled
      && (!plugin.assistants || plugin.assistants.includes(assistantId))
      && this.isKnownCredentialPlugin(plugin),
    );
  }
  hasPasswordGenerator(assistantId: string): boolean {
    return this.credentialProviders(assistantId, "list").length > 0
      && this.credentialProviders(assistantId, "secret").length > 0
      && this.credentialProviders(assistantId, "generate").length > 0
      && this.credentialProviders(assistantId, "save").length > 0;
  }
  async callCredential(
    provider: CredentialProvider,
    args: Record<string, unknown>,
    signalOrOptions?: AbortSignal | CallCredentialOptions,
  ): Promise<Record<string, unknown>> {
    const options: CallCredentialOptions = signalOrOptions && typeof (signalOrOptions as AbortSignal).aborted === "boolean"
      ? { signal: signalOrOptions as AbortSignal }
      : (signalOrOptions as CallCredentialOptions | undefined) ?? {};
    const timeoutMs = options.timeoutMs !== undefined && options.timeoutMs > 0 ? options.timeoutMs : 0;
    const controller = timeoutMs > 0 ? new AbortController() : undefined;
    const onExternalAbort = () => controller?.abort(options.signal?.reason);
    if (controller && options.signal) {
      if (options.signal.aborted) controller.abort(options.signal.reason);
      else options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    try {
      const callPromise = this.call(provider.pluginId, provider.service, provider.tool, args, controller?.signal ?? options.signal);
      let response: CallToolResult;
      if (timeoutMs > 0 && controller) {
        // 独立单库超时：即使 acquire / ensureConnected 挂住也能在时限内及时返回，不拖死其他提供者
        callPromise.catch(() => {});
        response = await Promise.race([
          callPromise,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              timedOut = true;
              controller.abort("Credential query timed out");
              reject(new McpTimeoutError(timeoutMs));
            }, timeoutMs);
            timer.unref();
          }),
        ]);
      } else {
        response = await callPromise;
      }
      if (response.isError) {
        const message = (response.content ?? []).filter((block) => block.type === "text").map((block) => block.text ?? "").join(" ").trim() || "凭据工具调用失败";
        throw new Error(sanitizeCredentialError(this.redact(provider.pluginId, message)));
      }
      if (!isObject(response.structuredContent)) throw new Error("凭据工具没有返回结构化结果");
      return response.structuredContent;
    } catch (error) {
      if (timedOut || error instanceof McpTimeoutError) throw error;
      const raw = error instanceof Error ? error.message : String(error);
      throw new Error(sanitizeCredentialError(this.redact(provider.pluginId, raw)), { cause: error });
    } finally {
      if (timer) clearTimeout(timer);
      if (controller && options.signal) options.signal.removeEventListener("abort", onExternalAbort);
    }
  }
  private findLoginTool(pluginId: string, role: PluginLoginRole, service?: string): { service: Service; tool: Tool } | undefined {
    const plugin = this.store.list().find(item => item.id === pluginId);
    if (!plugin?.enabled) return undefined;
    for (const slot of this.services.values()) {
      if (slot.pluginId !== pluginId || (service && slot.name !== service)) continue;
      if (!["connected", "idle", "connecting"].includes(slot.state.status)) continue;
      const tool = loginToolsIn(slot.state.tools)[role];
      if (tool) return { service: slot, tool };
    }
    return undefined;
  }
  loginView(pluginId: string): PluginToolLoginView | undefined {
    const plugin = this.store.list().find(item => item.id === pluginId);
    if (!plugin?.enabled) return undefined;
    for (const service of this.services.values()) {
      if (service.pluginId !== pluginId || !service.state.login) continue;
      return {
        service: service.name,
        roles: [...service.state.login.roles],
        ...(service.state.login.status ? { status: { ...service.state.login.status } } : {}),
      };
    }
    return undefined;
  }
  private setLoginStatus(service: Service, status: PluginToolLoginStatus): void {
    const roles = (Object.keys(loginToolsIn(service.state.tools)) as PluginLoginRole[]);
    service.state.login = { roles, status };
    this.rememberTools(service);
  }
  private notifyToolsChanged(pluginId: string): void {
    const plugin = this.store.list().find((item) => item.id === pluginId);
    this.onToolsChanged?.(plugin?.assistants ? [...plugin.assistants] : undefined);
  }
  // 登录、退出会改变插件能给出的工具（没登录时可能只有登录工具），重新列一次
  private async relistTools(service: Service): Promise<void> {
    const client = service.primary?.client;
    if (!client) return;
    try {
      const tools = await client.listTools({ timeoutMs: service.primary?.requestTimeoutMs });
      if (service.primary?.client !== client || JSON.stringify(tools) === JSON.stringify(service.state.tools)) return;
      service.state.tools = tools;
      this.notifyToolsChanged(service.pluginId);
    } catch { /* 列不出来就保留原来的工具，下次重连再列 */ }
  }
  private async refreshLoginStatus(pluginId: string, service: string, fallbackSignedIn: boolean): Promise<PluginToolLoginStatus | undefined> {
    const slot = this.services.get(this.key(pluginId, service));
    if (!slot) return undefined;
    await this.relistTools(slot);
    const statusTarget = this.findLoginTool(pluginId, "status", service);
    if (statusTarget) {
      try {
        return await this.loginStatus(pluginId, service);
      } catch {
        const fallback: PluginToolLoginStatus = { signedIn: fallbackSignedIn };
        this.setLoginStatus(statusTarget.service, fallback);
        return fallback;
      }
    }
    if (slot.state.login) {
      const fallback: PluginToolLoginStatus = { signedIn: fallbackSignedIn };
      slot.state.login = { ...slot.state.login, status: fallback };
      this.rememberTools(slot);
      return fallback;
    }
    return undefined;
  }
  async loginStatus(pluginId: string, service?: string): Promise<PluginToolLoginStatus> {
    const target = this.findLoginTool(pluginId, "status", service);
    if (!target) throw new Error("这个插件没有声明登录状态工具");
    try {
      const response = await this.call(pluginId, target.service.name, target.tool.name, {});
      const status = parseLoginStatus(response, (text) => this.redact(pluginId, text));
      this.setLoginStatus(target.service, status);
      return status;
    } catch (error) {
      const message = this.redact(pluginId, error instanceof Error ? error.message : String(error));
      this.setLoginStatus(target.service, { signedIn: false, error: message });
      throw new Error(message, { cause: error });
    }
  }
  async loginStart(pluginId: string, service?: string): Promise<PluginToolLoginStartResult> {
    const target = this.findLoginTool(pluginId, "start", service);
    if (!target) throw new Error("这个插件没有声明开始登录工具");
    const response = await this.call(pluginId, target.service.name, target.tool.name, {});
    const result = parseLoginStart(response, (text) => this.redact(pluginId, text));
    if (result.kind === "done") {
      await this.refreshLoginStatus(pluginId, target.service.name, true);
    }
    return result;
  }
  async loginPoll(pluginId: string, service?: string): Promise<PluginToolLoginPollResult> {
    const target = this.findLoginTool(pluginId, "poll", service);
    if (!target) throw new Error("这个插件没有声明登录轮询工具");
    const response = await this.call(pluginId, target.service.name, target.tool.name, {});
    const result = parseLoginPoll(response, (text) => this.redact(pluginId, text));
    if (result.state === "done") {
      await this.refreshLoginStatus(pluginId, target.service.name, true);
    }
    return result;
  }
  async loginLogout(pluginId: string, service?: string): Promise<{ ok: true; status?: PluginToolLoginStatus }> {
    const target = this.findLoginTool(pluginId, "logout", service);
    if (!target) throw new Error("这个插件没有声明退出登录工具");
    const response = await this.call(pluginId, target.service.name, target.tool.name, {});
    parseLoginPayload(response, (text) => this.redact(pluginId, text), "退出登录失败");
    const status = await this.refreshLoginStatus(pluginId, target.service.name, false);
    return { ok: true, ...(status ? { status } : {}) };
  }
  setToolErrors(id: string, service: string, errors: { name: string; reason: string }[]): void {
    const state = this.services.get(this.key(id, service))?.state;
    if (!state) return;
    if (errors.length) state.toolErrors = errors;
    else delete state.toolErrors;
  }
  async start(): Promise<void> { await Promise.all(this.store.list().map(p => this.reload(p.id, true))); }
  /** starting：Hob 刚启动，不是有人改了配置或要重新连接 */
  async reload(id: string, starting = false): Promise<void> {
    const previous = this.reloads.get(id) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(() => this.reloadPlugin(id, starting));
    this.reloads.set(id, next);
    try { await next; } finally { if (this.reloads.get(id) === next) this.reloads.delete(id); }
  }
  async syncRunMode(id: string): Promise<void> {
    const previous = this.reloads.get(id) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      if (this.closed) return;
      const plugin = this.store.get(id);
      if (!plugin.enabled) return;
      const keepAlive = this.pluginKeepAlive(id);
      const matched = [...this.services.values()].filter((service) => service.pluginId === id);
      if (!matched.length) {
        await this.reloadPlugin(id);
        return;
      }
      await Promise.all(matched.map(async (service) => {
        const connection = service.primary;
        if (!connection || connection.stopped || service.stopped || this.closed) return;
        connection.keepAlive = keepAlive;
        if (keepAlive) {
          if (connection.idle) {
            clearTimeout(connection.idle);
            connection.idle = undefined;
          }
          if (connection.closing) await connection.closing;
          if (connection.stopped || service.stopped || this.closed) return;
          if (service.state.status === "idle" || (service.state.status === "error" && connection.retry)) {
            if (connection.retry) {
              clearTimeout(connection.retry);
              connection.retry = undefined;
            }
            await this.connect(connection);
          }
        } else {
          this.armIdle(connection);
        }
      }));
    });
    this.reloads.set(id, next);
    try { await next; } finally { if (this.reloads.get(id) === next) this.reloads.delete(id); }
  }
  private createService(pluginId: string, name: string, state: PluginServiceState, raw?: unknown): Service {
    return { pluginId, name, state, ...(raw === undefined ? {} : { raw }), conns: [], stopped: false, single: isObject(raw) && raw.singleConnection === true, queue: Promise.resolve() };
  }
  private async reloadPlugin(id: string, starting = false): Promise<void> {
    await this.stopPlugin(id);
    if (this.closed) return;
    const plugin = this.store.get(id);
    if (!plugin.enabled) return;
    let files: ReturnType<PluginStore["files"]>;
    let values: ReturnType<PluginStore["values"]> = {};
    try { files = this.store.files(id); values = plugin.profiles ? {} : this.store.values(id); }
    catch (error) {
      const reason = this.redact(id, error instanceof Error ? error.message : String(error));
      this.services.set(this.key(id, id), this.createService(id, id, { pluginId: id, name: id, status: "error", error: reason, tools: [] }));
      return;
    }
    const { mcp, config } = files;
    if (!isObject(mcp.mcpServers)) throw new Error("mcpServers 必须是对象");
    if (!Object.keys(mcp.mcpServers).length) return;
    const profileValues = plugin.profiles ? this.store.completeProfiles(id) : undefined;
    const missing = plugin.profiles
      ? (profileValues!.length ? [] : plugin.profiles.length ? [...new Set(plugin.profiles.flatMap(profile => this.store.profileMissing(id, profile.id)))] : Object.entries(config).filter(([, field]) => field.required).map(([key]) => key))
      : validatePluginValues(config, values);
    if (missing.length) {
      for (const [name, entry] of Object.entries(mcp.mcpServers)) this.services.set(this.key(id, name), this.createService(id, name, { pluginId: id, name, status: "pending_config", missing, tools: [], ...(isObject(entry) && typeof entry.url === "string" ? { oauth: { declared: isObject(entry.oauth), loggedIn: false } } : {}) }, entry));
      return;
    }
    try {
      for (const key of plugin.secretCommands ?? []) {
        const command = values[key];
        if (typeof command !== "string" || !command.startsWith("!")) throw new Error(`配置项 ${key} 的命令无效`);
        try { values[key] = (await runInSandbox(this.store.home, "/bin/sh", ["-c", command.slice(1)], { timeoutMs: 10_000, maxBytes: 64 * 1024, cwd: this.store.home, env: scrubSubprocessEnv(process.env, this.memory, { home: this.store.home, userTools: false }) })).stdout.toString().trim(); }
        catch { throw new Error(`配置项 ${key} 的取值命令执行失败`); }
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      for (const name of Object.keys(mcp.mcpServers)) this.services.set(this.key(id, name), this.createService(id, name, { pluginId: id, name, status: "error", error: reason, tools: [] }));
      return;
    }
    this.redactionValues.set(id, Object.entries(config).flatMap(([key, field]) => field.sensitive && typeof values[key] === "string" && values[key] ? [values[key] as string] : []).concat((profileValues ?? []).flatMap(profile => Object.entries(profile.config).filter(([key]) => config[key]?.sensitive && typeof profile.config[key] === "string" && profile.config[key]).map(([, value]) => value as string))));
    const resolved = resolvePluginMcp(mcp, config, plugin.profiles ? {} : values, this.paths(id, profileValues));
    if (!isObject(resolved.mcpServers)) throw new Error("mcpServers 必须是对象");
    await Promise.all(Object.entries(resolved.mcpServers).map(async ([name, raw]) => {
      if (isObject(raw) && raw.enabled === false) return;
      const service = this.createService(id, name, { pluginId: id, name, status: "connecting", tools: [] }, raw);
      this.services.set(this.key(id, name), service);
      const known = starting ? this.knownTools(service) : undefined;
      if (known) { Object.assign(service.state, known, { status: "idle" }); this.addConn(service, false).kind = "stdio"; return; }
      await this.connect(this.addConn(service, false));
    }));
  }
  // 每个人各用一个容器时，光是有哪些工具就要先替他开一个容器、把每个插件的程序跑一遍，才加载就占着。
  // 所以记下上次连上时的工具和登录状态：插件的版本和配置没变就先用着，真要用时才启动。要一直连着的、替聊天软件收消息的照旧连。
  private toolsFile(): string { return join(this.store.home, "cache/plugin-tools.json"); }
  private readToolsFile(): Record<string, { mark: string; state: Pick<PluginServiceState, "tools" | "login"> }> {
    try { return JSON.parse(readFileSync(this.toolsFile(), "utf8")); } catch { return {}; }
  }
  private toolsMark(service: Service): string { return createHash("sha256").update(JSON.stringify([this.store.get(service.pluginId).version, service.raw])).digest("hex"); }
  private knownTools(service: Service): Pick<PluginServiceState, "tools" | "login"> | undefined {
    if (sandboxFor(this.store.home).kind === "local" || this.pluginKeepAlive(service.pluginId)) return undefined;
    const known = this.readToolsFile()[this.key(service.pluginId, service.name)];
    return known?.mark === this.toolsMark(service) ? known.state : undefined;
  }
  private rememberTools(service: Service): void {
    if (this.isBuiltinVault(service.pluginId)) return;
    if (sandboxFor(this.store.home).kind === "local") return;
    const all = this.readToolsFile(), key = this.key(service.pluginId, service.name), before = JSON.stringify(all[key]);
    const { tools, login } = service.state;
    if (service.primary?.kind === "stdio" && !tools.some((tool) => isObject(tool._meta) && tool._meta["hob/channel"] !== undefined)) all[key] = { mark: this.toolsMark(service), state: { tools, ...(login ? { login } : {}) } };
    else delete all[key];
    if (JSON.stringify(all[key]) === before) return;
    // 记不下来只是下次启动要多连一次，不算插件的错
    try { mkdirSync(dirname(this.toolsFile()), { recursive: true }); writeFileSync(this.toolsFile(), JSON.stringify(all)); } catch (error) { console.error("没有记下插件的工具", error); }
  }
  oauthTarget(id: string, service: string): { home: string; id: string; service: string; url: string; config: PluginOAuthConfig } {
    const { mcp, config } = this.store.files(id);
    const values = this.store.values(id);
    const resolved = resolvePluginMcp(mcp, config, values, this.paths(id));
    const server = isObject(resolved.mcpServers) ? resolved.mcpServers[service] : undefined;
    if (!isObject(server) || typeof server.url !== "string") throw new Error(`插件服务 ${id}/${service} 不是远程服务`);
    const oauth = isObject(server.oauth) ? server.oauth as PluginOAuthConfig : {};
    return { home: this.store.home, id, service, url: server.url, config: oauth };
  }
  /** 服务下新开一条连接；非多开的那条就是主连接（连接状态、重试、闲置停止都归它）。 */
  private addConn(service: Service, spare: boolean): Connection {
    const connection: Connection = { service, stopped: false, spare, busy: false };
    if (!spare) {
      connection.keepAlive = this.pluginKeepAlive(service.pluginId);
      service.primary = connection;
    }
    service.conns.push(connection);
    return connection;
  }
  private dropConn(service: Service, connection: Connection): void {
    const index = service.conns.indexOf(connection);
    if (index >= 0) service.conns.splice(index, 1);
    if (service.primary === connection) service.primary = undefined;
    connection.stopped = true;
    if (connection.idle) clearTimeout(connection.idle);
    connection.idle = undefined;
    if (connection.retry) clearTimeout(connection.retry);
    connection.retry = undefined;
  }
  private async closeClient(connection: Connection): Promise<void> {
    if (connection.closing) { await connection.closing; return; }
    const client = connection.client;
    connection.client = undefined;
    if (!client) return;
    connection.closing = client.close().catch(() => {}).finally(() => {
      if (connection.closing) connection.closing = undefined;
    });
    await connection.closing;
  }
  private scheduleRetry(connection: Connection): void {
    const { service } = connection;
    if (connection.stopped || service.stopped || this.closed || connection.retry) return;
    // 沙箱开着、里面的程序自己起不来（少装了东西、没配对）：越等越久，不然隔半分钟一次，沙箱永远闲不下来，占着名额。用到时照样马上连
    const sandbox = sandboxFor(this.store.home);
    const longest = sandbox.kind === "container" && sandbox.running ? 30 * 60_000 : 30_000;
    const delay = Math.min(this.retryBaseDelayMs * 2 ** Math.min(connection.retryCount ?? 0, 11), longest);
    connection.retryCount = (connection.retryCount ?? 0) + 1;
    connection.retry = setTimeout(() => {
      connection.retry = undefined;
      void this.connect(connection);
    }, delay);
    connection.retry.unref();
  }
  private armIdle(connection: Connection): void {
    if (connection.idle) clearTimeout(connection.idle);
    connection.idle = undefined;
    const { service } = connection;
    if (connection.stopped || service.stopped || this.closed) return;
    if (connection.spare) {
      // 多开的连接只服务一次并发调用：忙完先留着（同一轮里常常接着还要用），没人用就关
      if (!connection.client || connection.busy) return;
      connection.idle = setTimeout(() => void this.stopSpare(connection), this.spareIdleMs);
      connection.idle.unref();
      return;
    }
    // 主连接：stdio 服务闲置一会儿关掉本地进程，工具列表留着
    if (connection.keepAlive || connection.kind !== "stdio" || !connection.client || connection.busy || service.state.status !== "connected") return;
    connection.idle = setTimeout(() => void this.stopIdle(connection), this.idleMs);
    connection.idle.unref();
  }
  private async stopIdle(connection: Connection): Promise<void> {
    connection.idle = undefined;
    const { service } = connection;
    if (connection.stopped || service.stopped || this.closed || connection.keepAlive || connection.kind !== "stdio" || connection.busy || service.state.status !== "connected") {
      this.armIdle(connection);
      return;
    }
    service.state.status = "idle";
    await this.closeClient(connection);
  }
  /** 多开的连接闲下来了：从池里拿掉并关掉，下次并发再开。 */
  private async stopSpare(connection: Connection): Promise<void> {
    connection.idle = undefined;
    if (connection.stopped) return;
    if (connection.busy || connection.connecting) { this.armIdle(connection); return; }
    const { service } = connection;
    if (service.stopped || this.closed) return;
    this.dropConn(service, connection);
    await this.closeClient(connection);
  }
  private async connect(connection: Connection): Promise<void> {
    const { service } = connection;
    if (connection.stopped || service.stopped || this.closed) return;
    if (connection.connecting) return connection.connecting;
    const task = connection.spare ? this.connectSpare(connection) : this.connectPrimary(connection);
    connection.connecting = task;
    try { await task; } finally { if (connection.connecting === task) connection.connecting = undefined; }
  }
  /** 渠道插件：听它推来的东西，以及它的服务（重新）连上了。返回取消。 */
  onChannel(pluginId: string, listener: (event: "connected" | Record<string, unknown>) => void): () => void {
    const listeners = this.channelListeners.get(pluginId) ?? new Set();
    this.channelListeners.set(pluginId, listeners.add(listener));
    return () => { listeners.delete(listener); };
  }
  private tellChannel(pluginId: string, event: "connected" | Record<string, unknown>): void {
    for (const listener of this.channelListeners.get(pluginId) ?? []) listener(event);
  }
  private newClient(connection: Connection, startTimeoutMs: number, requestTimeoutMs: number): McpClient {
    const { service } = connection;
    connection.requestTimeoutMs = requestTimeoutMs;
    const client = new McpClient({
      name: "Hob",
      version: "1.0",
      capabilities: { elicitation: { form: {}, url: {} } },
      requestTimeoutMs: startTimeoutMs,
    });
    connection.client = client;
    client.setRequestHandler("elicitation/create", (params, { signal }) => this.handleElicitation(connection, params, signal));
    client.onNotification("notifications/elicitation/complete", (params) => this.handleElicitationComplete(connection, params));
    client.onNotification("notifications/hob/channel", (params) => { if (isObject(params)) this.tellChannel(service.pluginId, params); });
    client.onClose(() => this.handleConnectionClosed(connection, client));
    return client;
  }
  private handleConnectionClosed(connection: Connection, client: McpClient): void {
    if (connection.stopped || this.closed || connection.client !== client) return;
    const { service } = connection;
    connection.client = undefined;
    if (connection.idle) clearTimeout(connection.idle);
    connection.idle = undefined;
    this.cancelElicitationsForConnection(connection, t("这项确认已失效，请让助手重新发起。"));
    if (connection.spare) {
      // 多开的连接断了不影响服务本身，这次调用自己拿错误
      this.dropConn(service, connection);
      return;
    }
    // 沙箱停了（重启、内存不够、后台停的）：没人在用就不去重连，不然又替他开一个，占着别人的名额。用到时再连
    if (connection.kind === "stdio" && this.knownTools(service)) { service.state.status = "idle"; return; }
    service.state.status = "error";
    service.state.error = "MCP 连接已断开";
    delete service.state.login;
    this.scheduleRetry(connection);
  }
  private makeTransport(service: Service, parsed: Extract<McpServerConfigResult, { kind: "stdio" | "http" }>): Transport {
    // 自带密码库在 Hob 进程里直连，不启子进程、不碰用户沙箱
    if (parsed.kind === "stdio" && this.isBuiltinVault(service.pluginId)) {
      return createBuiltinVaultTransport(this.store.home);
    }
    const sandbox = sandboxFor(this.store.home);
    const env = parsed.kind === "stdio" ? {
      ...parsed.config.env,
      ...proxyEnvironment(scrubSubprocessEnv(process.env, this.memory, { home: this.store.home }), this.proxySettings()),
    } : undefined;
    return parsed.kind === "stdio"
      ? sandbox.kind === "local"
        ? new StdioTransport({ command: parsed.config.command, args: parsed.config.args, cwd: parsed.config.cwd, inheritEnv: false, env })
        : new PipeTransport({ open: async ({ onStdout, onStderr }) => {
            const child = sandbox.spawn(parsed.config.command, parsed.config.args ?? [], { cwd: parsed.config.cwd ?? this.store.home, env: env!, stdin: "pipe" });
            child.stdout!.on("data", onStdout);
            child.stderr!.on("data", onStderr);
            // 没起来的原因（比如沙箱名额满了）和程序自己写的报错放在一处，页面上才看得到
            const exited = new Promise<void>((done, fail) => { child.on("error", (error) => { onStderr(Buffer.from(`${error.message}\n`)); fail(error); }); child.on("close", () => done()); });
            return { write: (data) => { child.stdin!.write(data); }, closeStdin: () => { child.stdin!.end(); }, close: () => { child.kill("SIGKILL"); }, exited };
          } })
      : new StreamableHttpTransport({ url: parsed.config.url, headers: parsed.config.headers, authProvider: pluginOAuthProvider(this.oauthTarget(service.pluginId, service.name)) });
  }
  /**
   * 多开的连接：只为一个并发调用而开，连上就够了（工具列表、登录状态、连接状态都算主连接那份），
   * 连不上就把它从池里拿掉，原因照样告诉调用方。
   */
  private async connectSpare(connection: Connection): Promise<void> {
    const { service } = connection;
    if (connection.stopped || service.stopped || this.closed) return;
    const parsed = validateMcpServerConfig(service.name, service.raw);
    if (parsed.kind === "invalid") {
      this.dropConn(service, connection);
      throw new Error(this.redact(service.pluginId, parsed.error));
    }
    connection.kind = parsed.kind;
    const startTimeoutMs = this.resolveStartTimeoutMs(parsed.config.startTimeout);
    const requestTimeoutMs = (parsed.config.timeout ?? 15) * 1000;
    const client = this.newClient(connection, startTimeoutMs, requestTimeoutMs);
    const transport = this.makeTransport(service, parsed);
    let connecting = true;
    try {
      await client.connect(transport);
      connecting = false;
      if (connection.stopped || service.stopped || this.closed) {
        this.dropConn(service, connection);
        await this.closeClient(connection);
      }
    } catch (error) {
      if (connection.client === client) connection.client = undefined;
      this.dropConn(service, connection);
      await this.closeClient(connection);
      throw new Error(this.redact(service.pluginId, this.describeConnectError(error, transport, connecting ? startTimeoutMs : undefined)), { cause: error });
    }
  }
  private resolveStartTimeoutMs(raw: unknown): number {
    return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw * 1000 : this.startTimeoutMs;
  }
  /** 本地服务启动就退出时，原因在它的 stderr 里；只取最后几行；启动超时单独写明等了多久，和调用超时分开。 */
  private describeConnectError(error: unknown, transport: Transport, startupTimeoutMs?: number): string {
    const stderr = "stderr" in transport ? transport.stderr.trim().split("\n").slice(-5).join("\n").slice(-600) : "";
    let message: string;
    if (startupTimeoutMs !== undefined && error instanceof McpTimeoutError) {
      const waited = startupTimeoutMs >= 1000
        ? `${Number((startupTimeoutMs / 1000).toFixed(2))} 秒`
        : `${startupTimeoutMs}ms`;
      message = `插件启动超时（等了 ${waited}）`;
    } else {
      message = error instanceof Error ? error.message : String(error);
    }
    // 起来就退出的，英文那句只是「连接断了」，有用的是它自己说的
    return stderr ? `${/connection closed/i.test(message) ? "插件没有启动起来" : message}：${stderr}` : message;
  }
  private async connectPrimary(connection: Connection): Promise<void> {
    const { service } = connection;
    const state = service.state;
    if (connection.stopped || service.stopped || this.closed) return;
    // 连接前记下工具列表和是否处于未登录态；只有助手可见工具清单真的变了才通知会话
    const prevTools = JSON.stringify(state.tools);
    // 断线（error）时工具不再给新开的会话，重连上以后也要通知，那段时间开的会话才拿得到工具
    const wasUnexposed = state.status === "needs_login" || state.status === "needs_relogin" || state.status === "error";
    state.status = "connecting"; delete state.error;
    const parsed = validateMcpServerConfig(service.name, service.raw);
    if (parsed.kind === "invalid") { state.status = "error"; state.error = this.redact(service.pluginId, parsed.error); this.scheduleRetry(connection); return; }
    connection.kind = parsed.kind;
    const startTimeoutMs = this.resolveStartTimeoutMs(parsed.config.startTimeout);
    const requestTimeoutMs = (parsed.config.timeout ?? 15) * 1000;
    const client = this.newClient(connection, startTimeoutMs, requestTimeoutMs);
    let hadCredentials = false;
    let transport: Transport | undefined;
    let connecting = true;
    try {
      if (parsed.kind === "http") {
        connection.hadCredentials = hadCredentials = pluginOAuthLoggedIn(this.oauthTarget(service.pluginId, service.name));
        state.oauth = { declared: isObject(service.raw) && isObject((service.raw as Record<string, unknown>).oauth), loggedIn: hadCredentials };
      }
      transport = this.makeTransport(service, parsed);
      await client.connect(transport);
      connecting = false;
      const tools = await client.listTools({ timeoutMs: requestTimeoutMs });
      if (connection.stopped || this.closed) { await this.closeClient(connection); return; }
      state.tools = tools; connection.retryCount = 0;
      if (tools.some((tool) => Boolean(credentialDeclaration(isObject(tool._meta) ? tool._meta["hob/credentials"] : undefined)))) {
        this.knownCredentialPlugins.add(service.pluginId);
      }
      const loginTools = loginToolsIn(tools);
      const loginRoles = Object.keys(loginTools) as PluginLoginRole[];
      if (loginRoles.length) {
        let loginStatus: PluginToolLoginStatus | undefined;
        if (loginTools.status) {
          try {
            const response = await client.callTool(loginTools.status.name, {}, { timeoutMs: requestTimeoutMs });
            if (connection.stopped || this.closed) { await this.closeClient(connection); return; }
            loginStatus = parseLoginStatus(response, (text) => this.redact(service.pluginId, text));
          } catch (error) {
            if (connection.stopped || this.closed) { await this.closeClient(connection); return; }
            loginStatus = { signedIn: false, error: this.redact(service.pluginId, error instanceof Error ? error.message : String(error)) };
          }
        }
        state.login = { roles: loginRoles, ...(loginStatus ? { status: loginStatus } : {}) };
      } else {
        delete state.login;
      }
      // 有的服务不登录也能列出工具（如 Gmail），没登录就不算连上：工具留着给插件页看，不交给助手
      if (state.oauth?.declared && !hadCredentials) {
        state.status = "needs_login"; state.error = undefined;
        await this.closeClient(connection);
        if (!wasUnexposed && prevTools !== "[]") this.notifyToolsChanged(service.pluginId);
      } else {
        state.status = "connected";
        this.rememberTools(service);
        this.armIdle(connection);
        this.tellChannel(service.pluginId, "connected");
        if (JSON.stringify(tools) !== prevTools || (wasUnexposed && tools.length > 0)) {
          this.notifyToolsChanged(service.pluginId);
        }
      }
    } catch (error) {
      if (connection.stopped || this.closed) return;
      const authError = error instanceof McpOAuthAuthorizationRequiredError || error instanceof McpAuthRequiredError || (error instanceof McpHttpError && (error.status === 401 || error.status === 403));
      state.status = authError ? (hadCredentials || (parsed.kind === "http" && pluginOAuthNeedsRelogin(this.oauthTarget(service.pluginId, service.name))) ? "needs_relogin" : "needs_login") : "error";
      const message = transport ? this.describeConnectError(error, transport, connecting ? startTimeoutMs : undefined) : (error instanceof Error ? error.message : String(error));
      state.error = state.status === "needs_login" ? undefined : this.redact(service.pluginId, message);
      if (connection.client === client) connection.client = undefined;
      await client.close().catch(() => {});
      this.scheduleRetry(connection);
    }
  }
  displayName(id: string): string {
    try { const { manifest } = this.store.files(id); return typeof manifest.displayName === "string" ? manifest.displayName : typeof manifest.name === "string" ? manifest.name : id; }
    catch { return id; }
  }
  redact(id: string, message: string): string {
    for (const value of this.redactionValues.get(id) ?? []) message = message.replaceAll(value, "[已隐藏]");
    for (const [key, raw] of Object.entries(readSecrets(this.store.home))) {
      if (key.startsWith(`plugin:${id}:config:`) || key.startsWith(`plugin:${id}:profile:`)) {
        const value: unknown = JSON.parse(raw);
        const items = Array.isArray(value) ? value : [value];
        for (const item of items) if (typeof item === "string" && item) message = message.replaceAll(item, "[已隐藏]");
      }
      if (!key.startsWith(`plugin:${id}:oauth:`)) continue;
      const stored = JSON.parse(raw) as { tokens?: { access_token?: string; refresh_token?: string } };
      for (const token of [stored.tokens?.access_token, stored.tokens?.refresh_token]) if (token) message = message.replaceAll(token, "[已隐藏]");
    }
    return message;
  }
  /** 把一条空闲连接拿来给这次调用用；都在忙就另开一条，这样一条连接上最多只有一个调用，确认请求分得清。 */
  private pickConn(service: Service): Connection {
    // 正在关（闲置停掉的主连接、多开的连接）的也算空闲：ensureConnected 会等它关完再把主连接拉起来
    const free = service.conns.find(conn => !conn.stopped && !conn.busy && !conn.connecting);
    if (free) return free;
    const target = `插件服务 ${service.pluginId}/${service.name}`;
    if (!service.primary) throw new Error(service.state.error ?? `${target} 未连接`);
    // 声明只用一条连接的服务一个进程／会话也不能多开：调用已经在 takeTurn 里排过队，这里只可能是就绪的主连接
    if (service.single) throw new Error(`${target} 已经在忙（这个服务只允许一条连接）`);
    return this.addConn(service, true);
  }
  /**
   * 声明了只开一条连接的服务按先来后到排队：前一个调用结束时把位置让给下一个。
   * 排队不算 MCP 超时（计时在拿到连接之后才开始），排队期间调用方放弃就退出队列、把位置让给后面的人。
   */
  private takeTurn(service: Service, signal?: AbortSignal): Promise<() => void> {
    const previous = service.queue;
    let release!: () => void;
    const mine = new Promise<void>((resolve) => { release = resolve; });
    service.queue = previous.then(() => mine);
    return new Promise<() => void>((resolve, reject) => {
      const onAbort = () => {
        signal?.removeEventListener("abort", onAbort);
        release();
        reject(new McpAbortError());
      };
      if (signal?.aborted) { onAbort(); return; }
      signal?.addEventListener("abort", onAbort, { once: true });
      void previous.then(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve(release);
      });
    });
  }
  private async acquire(service: Service, signal?: AbortSignal): Promise<{ connection: Connection; release: () => void }> {
    if (service.stopped || this.closed) throw new Error(`插件服务 ${service.pluginId}/${service.name} 未连接`);
    const release = service.single ? await this.takeTurn(service, signal) : () => {};
    try {
      if (service.stopped || this.closed) throw new Error(`插件服务 ${service.pluginId}/${service.name} 未连接`);
      const connection = this.pickConn(service);
      connection.busy = true;
      try {
        await this.ensureConnected(connection);
        return { connection, release };
      } catch (error) {
        connection.busy = false;
        if (connection.spare) {
          this.dropConn(service, connection);
          void this.closeClient(connection);
        }
        throw error;
      }
    } catch (error) {
      release();
      throw error;
    }
  }
  private async ensureConnected(connection: Connection): Promise<void> {
    const { service } = connection;
    const target = `${service.pluginId}/${service.name}`;
    if (connection.closing) await connection.closing;
    if (connection.stopped || service.stopped || this.closed) throw new Error(`插件服务 ${target} 未连接`);
    if (connection.spare) {
      if (!connection.client) await this.connect(connection);
      if (!connection.client || connection.stopped) throw new Error(`插件服务 ${target} 未连接`);
      return;
    }
    if (service.state.status === "idle" || service.state.status === "connecting" || (service.state.status === "error" && connection.retry)) {
      if (connection.retry) {
        clearTimeout(connection.retry);
        connection.retry = undefined;
      }
      await this.connect(connection);
    }
    if (service.state.status !== "connected" || !connection.client) throw new Error(service.state.error ?? `插件服务 ${target} 未连接`);
  }
  private async presentElicitation(
    connection: Connection,
    parsed: ParsedMcpElicitation,
    active: ActiveCallContext,
    requestSignal?: AbortSignal,
  ): Promise<McpElicitationResult> {
    if (requestSignal?.aborted || active.signal?.aborted) return { action: "cancel" };
    const pluginId = connection.service.pluginId;
    const service = connection.service.name;
    const pluginName = this.displayName(pluginId);
    const card = buildElicitationCard(parsed, pluginName, (text) => this.redact(pluginId, text));
    const validation = validateCard(card, { mode: "plugin" });
    if (!validation.ok) {
      throw new McpError(JSON_RPC_ERROR_CODES.invalidParams, `Elicitation card invalid: ${validation.error.error}`);
    }
    const resumeTimeout = pauseToolTimeoutForUser(active.signal);
    active.timer.pause();
    try {
      const cardId = await active.onElicitation({ pluginId, pluginName, service, elicitation: true, card: validation.value.card });
      try {
        if (requestSignal?.aborted || active.signal?.aborted) {
          this.settleCard?.(cardId, { unavailable: requestSignal?.aborted ? t("这项确认已取消") : t("这次操作已取消") });
          return { action: "cancel" };
        }
        return await new Promise<McpElicitationResult>((resolve) => {
          let settled = false;
          const finish = (result: McpElicitationResult) => {
            if (settled) return;
            settled = true;
            requestSignal?.removeEventListener("abort", onRequestAbort);
            active.signal?.removeEventListener("abort", onCallAbort);
            this.pendingElicitations.delete(cardId);
            resolve(result);
          };
          const onRequestAbort = () => {
            this.settleCard?.(cardId, { unavailable: t("这项确认已取消") });
            finish({ action: "cancel" });
          };
          const onCallAbort = () => {
            this.settleCard?.(cardId, { unavailable: t("这次操作已取消") });
            finish({ action: "cancel" });
          };
          this.pendingElicitations.set(cardId, {
            pluginId,
            service,
            connection,
            ...(parsed.mode === "url" && parsed.elicitationId ? { elicitationId: parsed.elicitationId } : {}),
            parsed,
            resolve: finish,
          });
          requestSignal?.addEventListener("abort", onRequestAbort, { once: true });
          active.signal?.addEventListener("abort", onCallAbort, { once: true });
        });
      } finally {
        active.onElicitationDone?.();
      }
    } finally {
      resumeTimeout();
      active.timer.resume();
    }
  }
  private async handleElicitation(connection: Connection, params: unknown, requestSignal: AbortSignal): Promise<McpElicitationResult> {
    const parsed = parseElicitationRequest(params);
    // MCP 2025-11-25 的 elicitation/create 载荷不带父 tools/call 的 id，所以一条连接同一时刻只跑一次调用（见 pickConn/acquire），
    // 这条连接上正在跑的那次就是发起它的调用。没有在跑的调用（插件空闲时乱发、或这次调用不出卡）就礼貌拒绝。
    const active = connection.active && !connection.active.signal?.aborted ? connection.active : undefined;
    if (!active) return { action: "decline" };
    return this.presentElicitation(connection, parsed, active, requestSignal);
  }
  private handleElicitationComplete(connection: Connection, params: unknown): void {
    const elicitationId = isObject(params) && typeof params.elicitationId === "string" ? params.elicitationId.trim() : "";
    if (!elicitationId) return;
    for (const [cardId, entry] of [...this.pendingElicitations]) {
      if (entry.connection !== connection || entry.elicitationId !== elicitationId) continue;
      this.pendingElicitations.delete(cardId);
      this.settleCard?.(cardId, { result: { action: { tag: "button", elicitation_action: "accept" }, buttonText: t("已完成") } });
      entry.resolve({ action: "accept" });
    }
  }
  answerElicitation(cardId: string, input: CardActionRequest): { found: false } | { found: true; ok: false; errors: Record<string, string> } | { found: true; ok: true; cardResult: CardActionResult } {
    const pending = this.pendingElicitations.get(cardId);
    if (!pending) return { found: false };
    const outcome = resolveElicitationAction(pending.parsed, input);
    if (!outcome.ok) return { found: true, ok: false, errors: outcome.errors };
    this.pendingElicitations.delete(cardId);
    pending.resolve(outcome.mcpResult);
    return { found: true, ok: true, cardResult: outcome.cardResult };
  }
  private cancelElicitationsForConnection(connection: Connection, reason: string): void {
    for (const [cardId, entry] of [...this.pendingElicitations]) {
      if (entry.connection !== connection) continue;
      this.pendingElicitations.delete(cardId);
      this.settleCard?.(cardId, { unavailable: reason });
      entry.resolve({ action: "cancel" });
    }
  }
  cancelElicitationsForPlugin(pluginId: string, reason: string): void {
    for (const [cardId, entry] of [...this.pendingElicitations]) {
      if (entry.pluginId !== pluginId) continue;
      this.pendingElicitations.delete(cardId);
      this.settleCard?.(cardId, { unavailable: reason });
      entry.resolve({ action: "cancel" });
    }
  }
  async call(id: string, service: string, tool: string, args: Record<string, unknown>, signal?: AbortSignal, options?: { onElicitation?: PluginElicitationHandler; onElicitationDone?: () => void }): Promise<CallToolResult> {
    const slot = this.services.get(this.key(id, service));
    if (!slot) throw new Error(`插件服务 ${id}/${service} 未连接`);
    const { connection, release } = await this.acquire(slot, signal);
    const client = connection.client;
    if (!client) {
      connection.busy = false;
      release();
      throw new Error(slot.state.error ?? `插件服务 ${id}/${service} 未连接`);
    }
    const hadCredentials = connection.hadCredentials === true;
    // 超时照服务配置的秒数算，但表单卡挂着时停表：用户填表的时间不算插件响应慢。McpClient 自己的计时停不掉，这里自己计、把它的关掉。
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true });
    const timeoutMs = connection.requestTimeoutMs ?? client.options.requestTimeoutMs ?? 0;
    const timer = pausableTimer(timeoutMs, () => controller.abort("Request timed out"));
    const callContext: ActiveCallContext | undefined = options?.onElicitation ? { onElicitation: options.onElicitation, onElicitationDone: options.onElicitationDone, signal, timer } : undefined;
    connection.active = callContext;
    if (connection.idle) clearTimeout(connection.idle);
    connection.idle = undefined;
    const MAX_URL_ELICITATION_RETRIES = 3;
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          return await client.callTool(tool, args, { signal: controller.signal, timeoutMs: 0 });
        } catch (error) {
          if (timer.expired) throw new McpTimeoutError(timeoutMs);
          const urlElicitations = callContext && attempt < MAX_URL_ELICITATION_RETRIES
            ? extractUrlElicitationsFromError(error)
            : [];
          if (!urlElicitations.length || !callContext) throw error;
          for (const elicit of urlElicitations) {
            const outcome = await this.presentElicitation(connection, elicit, callContext);
            if (outcome.action !== "accept") {
              const name = this.displayName(id);
              const text = outcome.action === "decline"
                ? t("用户拒绝了 {plugin} 的外部确认。", { plugin: name })
                : t("用户取消了 {plugin} 的外部确认。", { plugin: name });
              return { content: [{ type: "text", text }], isError: true };
            }
          }
        }
      }
    }
    catch (error) {
      const authError = error instanceof McpOAuthAuthorizationRequiredError || (error instanceof McpHttpError && (error.status === 401 || error.status === 403));
      const reason = this.redact(id, error instanceof Error ? error.message : String(error));
      // 状态和错误归主连接：多开的连接出问题不影响整个服务
      if (!connection.spare) {
        if (authError) slot.state.status = hadCredentials ? "needs_relogin" : "needs_login";
        slot.state.error = reason;
      }
      const name = this.displayName(id);
      const message = authError
        ? `${name} ${hadCredentials ? "需要重新登录" : "还没登录"}：请用户到「插件 → ${name}」点「${hadCredentials ? "重新连接" : "连接"}」。服务返回：${reason}`
        : reason;
      throw new Error(message, { cause: error });
    } finally {
      timer.stop();
      signal?.removeEventListener("abort", abort);
      connection.active = undefined;
      connection.busy = false;
      for (const resolve of connection.onIdle ?? []) resolve();
      connection.onIdle?.clear();
      this.armIdle(connection);
      // 只开一条连接的服务：把位置让给排着的下一个调用
      release();
    }
  }
  async stopPlugin(id: string): Promise<void> {
    this.cancelElicitationsForPlugin(id, t("这项确认已失效，请让助手重新发起。"));
    const closing: Promise<void>[] = [];
    let hadTools = false;
    for (const [key, service] of this.services) {
      if (service.pluginId !== id) continue;
      if (service.state.tools.length > 0 && ["connected", "idle", "connecting"].includes(service.state.status)) hadTools = true;
      service.stopped = true;
      this.services.delete(key);
      for (const connection of [...service.conns]) {
        this.dropConn(service, connection);
        if (connection.client || connection.closing) {
          closing.push((async () => {
            if (connection.busy) await new Promise<void>(resolve => (connection.onIdle ??= new Set()).add(resolve));
            await this.closeClient(connection);
          })());
        }
      }
    }
    if (!this.closed && hadTools) this.notifyToolsChanged(id);
    await Promise.all(closing);
    this.redactionValues.delete(id);
  }
  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.reloads.values()].map(task => task.catch(() => {})));
    await Promise.all([...new Set([...this.services.values()].map(c => c.pluginId))].map(id => this.stopPlugin(id)));
  }
}

export function pluginToolName(pluginId: string, toolName: string): string {
  return `${pluginId}_${toolName}`.replace(/[^A-Za-z0-9_-]/g, "_");
}

export function pluginToolDisplayNames(host: PluginHost): Record<string, string> {
  const names: Record<string, string> = Object.create(null);
  for (const plugin of host.store.list()) {
    try {
      const { mcp } = host.store.files(plugin.id);
      if (isObject(mcp.mcpServers)) {
        const services = Object.keys(mcp.mcpServers);
        for (const service of services) names[service.replaceAll("-", "_")] = service;
        if (services.length === 1) names[`plugin:${pluginToolName(plugin.id, "")}`] = services[0];
      }
    } catch { /* A broken plugin cannot supply display names. */ }
    for (const service of host.states(plugin.id)) for (const tool of service.tools) {
      if (!visibleToModel(tool)) continue;
      const name = pluginToolName(plugin.id, tool.name);
      names[name] ??= `${service.name} · ${tool.name}`;
    }
  }
  return names;
}

export type PluginCardHandler = (card: { pluginId: string; pluginName: string; service: string; callbackTool?: string; card: Card }) => void | Promise<void>;
export type PluginCardErrorHandler = (pluginId: string, message: string) => void | Promise<void>;
/** 插件要用户确认时出一张卡，返回卡片 id；插件那边把它了结（答复、过期、取消）后再调 onElicitationDone。 */
export type PluginElicitationHandler = (payload: { pluginId: string; pluginName: string; service: string; elicitation: true; card: Card }) => Promise<string>;
export interface PluginToolOptions {
  onCard?: PluginCardHandler;
  onCardError?: PluginCardErrorHandler;
  onElicitation?: PluginElicitationHandler;
  onElicitationDone?: () => void;
}

export type PluginAgentTool = Omit<ToolDefinition<any, any>, "execute"> & {
  execute(toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal, onUpdate?: Parameters<ToolDefinition<any, any>["execute"]>[3]): ReturnType<ToolDefinition<any, any>["execute"]>;
};

function visibleToModel(tool: Tool): boolean {
  const meta = tool._meta;
  // 渠道的收发由 Hob 叫，不是给助手用的工具
  if (meta?.["hob/channel"] !== undefined) return false;
  const ui = isObject(meta?.ui) ? meta.ui : undefined;
  const visibility = ui?.visibility;
  return !(Array.isArray(visibility) && visibility.every((item) => item !== "model"));
}

/** The same tool set is used for assistant, group, worker and future script calls. */
export function pluginToolsForAssistant(host: PluginHost, assistantId: string, reservedNames: ReadonlySet<string> = new Set(), options: PluginToolOptions = {}): PluginAgentTool[] {
  const result: PluginAgentTool[] = [];
  const used = new Set(reservedNames);
  for (const plugin of host.store.list()) {
    if (!plugin.enabled || (plugin.assistants && !plugin.assistants.includes(assistantId))) continue;
    const states = host.states(plugin.id).filter(state => ["connected", "idle", "connecting"].includes(state.status));
    // 钩子的处理程序不出现在模型的工具列表里（声明了 alsoTool 的除外）
    const hookOnly = host.hooks.hookOnlyTools(plugin.id);
    const visibleStates = states.map((state) => ({ ...state, tools: state.tools.filter((tool) => visibleToModel(tool) && !hookOnly.has(`${state.name}/${tool.name}`)) }));
    const count = visibleStates.reduce((n, state) => n + state.tools.length, 0);
    for (const state of visibleStates) {
      const errors: { name: string; reason: string }[] = [];
      for (const tool of state.tools) {
        if (!visibleToModel(tool)) continue;
        const setting = plugin.tools[tool.name];
        if (setting?.enabled === false) continue;
        const name = pluginToolName(plugin.id, tool.name);
        if (name.length > 64 || used.has(name)) {
          errors.push({ name: tool.name, reason: name.length > 64 ? `工具名称超过 64 字符：${name}` : `工具名称冲突：${name}` });
          continue;
        }
        used.add(name);
        result.push({
          name, label: `${plugin.id} · ${tool.title ?? tool.name}`,
          description: tool.description ?? "",
          parameters: normalizeMcpInputSchema(tool.inputSchema) as TSchema,
          namespace: { name: plugin.id },
          exposure: count > 10 ? "deferred" : "direct",
          annotations: tool.annotations,
          execute: async (_callId, args, signal) => {
            if (!isObject(args)) throw new Error("插件工具参数必须是对象");
            const response = await host.call(plugin.id, state.name, tool.name, args, signal, options.onElicitation ? { onElicitation: options.onElicitation, onElicitationDone: options.onElicitationDone } : undefined);
            if (response.isError) response.content = response.content.map(block => block.type === "text" ? { ...block, text: host.redact(plugin.id, block.text) } : block);
            const limited = await limitMcpContent(toLlmContent(response));
            const content = [...limited.content];
            const cardMeta = isObject(response._meta) ? response._meta["hob/card"] : undefined;
            if (cardMeta !== undefined) {
              const validation = validateCard(cardMeta, { mode: "plugin" });
              if (!validation.ok) {
                const reason = `${host.displayName(plugin.id)} 的卡片格式不对：${validation.error.error}`;
                await options.onCardError?.(plugin.id, reason);
                content.push({ type: "text", text: reason });
              } else {
                let card = validation.value.card;
                if (validation.value.unsupportedCount) {
                  card = {
                    ...card,
                    body: {
                      ...card.body,
                      elements: [...card.body.elements, { tag: "div", text: t("有 {count} 个组件 Hob 显示不了", { count: validation.value.unsupportedCount }) }],
                    },
                  };
                }
                const config = card.config as { callback_tool?: unknown } | undefined;
                if (options.onCard) {
                  await options.onCard({
                    pluginId: plugin.id,
                    pluginName: host.displayName(plugin.id),
                    service: state.name,
                    ...(typeof config?.callback_tool === "string" ? { callbackTool: config.callback_tool } : {}),
                    card,
                  });
                  content.push({ type: "text", text: `（${host.displayName(plugin.id)} 的卡片「${cardTitle(card) || "未命名"}」已显示给用户）` });
                }
              }
            }
            return {
              content,
              details: response.structuredContent,
              ...(response.structuredContent !== undefined ? { structuredContent: response.structuredContent as never } : {}),
              isError: response.isError,
            };
          },
        });
      }
      host.setToolErrors(plugin.id, state.name, errors);
    }
  }
  return result;
}

function isCommandTool(tool: Tool): boolean {
  return isObject(tool._meta) && tool._meta["hob/command"] === true;
}

/** Hidden plugin tools explicitly tagged with _meta["hob/command"]: true are callable only via script-tools. */
export function pluginCommandToolsForAssistant(host: PluginHost, assistantId: string, reservedNames: ReadonlySet<string> = new Set()): (PluginAgentTool & { hidden: true })[] {
  const result: (PluginAgentTool & { hidden: true })[] = [];
  const used = new Set(reservedNames);
  for (const plugin of host.store.list()) {
    if (!plugin.enabled || (plugin.assistants && !plugin.assistants.includes(assistantId))) continue;
    const states = host.states(plugin.id).filter(state => ["connected", "idle", "connecting"].includes(state.status));
    for (const state of states) {
      for (const tool of state.tools) {
        if (visibleToModel(tool) || !isCommandTool(tool)) continue;
        const name = pluginToolName(plugin.id, tool.name);
        if (name.length > 64 || used.has(name)) continue;
        used.add(name);
        result.push({
          name,
          label: `${plugin.id} · ${tool.title ?? tool.name}`,
          description: tool.description ?? "",
          parameters: normalizeMcpInputSchema(tool.inputSchema) as TSchema,
          namespace: { name: plugin.id },
          exposure: "direct",
          annotations: tool.annotations,
          hidden: true,
          execute: async (_callId, args, signal) => {
            if (!isObject(args)) throw new Error("插件工具参数必须是对象");
            const response = await host.call(plugin.id, state.name, tool.name, args, signal);
            if (response.isError) response.content = response.content.map(block => block.type === "text" ? { ...block, text: host.redact(plugin.id, block.text) } : block);
            const limited = await limitMcpContent(toLlmContent(response));
            return {
              content: [...limited.content],
              details: response.structuredContent,
              ...(response.structuredContent !== undefined ? { structuredContent: response.structuredContent as never } : {}),
              isError: response.isError,
            };
          },
        });
      }
    }
  }
  return result;
}

