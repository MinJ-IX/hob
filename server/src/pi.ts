import {
  createAgentSession,
  createBashTool,
  createExtensionRuntime,
  createToolSearchExtension,
  DefaultResourceLoader,
  ModelRuntime,
  type SessionManager,
  SettingsManager,
  type LoadExtensionsResult,
  type ResourceLoader,
} from "@earendil-works/pi-coding-agent";
import {
  createAssistantMessageEventStream,
  isContextOverflow,
  type Api,
  type AuthOperationOptions,
  type Context,
  type Credential,
  type CredentialInfo,
  type CredentialStore,
  type Model,
  type OAuthCredential,
  type Provider,
} from "@earendil-works/pi-ai";
import type { AgentSession, ExtensionFactory, Skill, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import type { SessionLog } from "./session-log.ts";
import { pathToFileURL } from "node:url";
import type { ClaudeCodeSettings, CompactionMode, MemoryProvider, ProviderOAuthErrorCode } from "../../shared/types.ts";
import { claudeStatus } from "./claude-status.ts";
import { currentUserContext, defaultUserContext } from "./user-context.ts";
import type { ThinkingLevel } from "./config.ts";
import { isValidOAuthCredential } from "./imports.ts";
import { noModelNote, SHARED_PROVIDER } from "./models.ts";
import { ownKeysOf } from "./quota.ts";
import { bundledPluginEntry } from "./memory/plugin-entry.ts";
import { memoryRegistry, type MemoryRegistry } from "./memory/registry.ts";
import { stripEmptyToolArgs } from "./tool-args.ts";
import { limitToolCalls } from "./tool-timeout.ts";
import { repeatFailureGuard, type RepeatFailureLog } from "./tool-repeat.ts";
import { retryStalledModel } from "./model-stall.ts";
import { wrapReasoningFallback } from "./reasoning-fallback.ts";
import { CONTEXT_OVERFLOW_ERROR, isTinyLengthOverflow, wouldClampToTinyOutput } from "./context-overflow.ts";
import {
  applyCompactionPolicyToSettings,
  CompactionGuard,
  ContextPruneController,
  createCompactionExtension,
  createReadToolOutputTool,
  formatSpillTrailer,
  modelKeyOf,
  READ_TOOL_OUTPUT_TOOL_NAME,
  SPILL_PREVIEW_CHARS,
  spillFilePath,
  type CompactionGuardOptions,
  type ContextPruneOptions,
  type CompactionPreHookPayload,
} from "./compaction/index.ts";
import {
  classifyOAuthFailure,
  collectErrorChainText,
  containsSensitiveFragment,
  oauthFailureErrorCode,
  oauthReloginHint,
  redactSensitiveText,
  sanitizeModelErrorMessage,
  type OAuthFailureKind,
  plainError,
} from "./text.ts";
import {
  MAX_ENGINE_AUTH_BYTES,
  OAUTH_ONLY_BUILTIN_PROVIDERS,
  assertNotSymlink,
  checkOAuthAdmission,
  createSafeRedirectFetch,
  isCommandConfigString,
  isControlledBedrockBaseUrl,
  isDisguisedSubscriptionOAuthToken,
  isReservedProviderId,
  isVertexPlaceholderApiKey,
  normalizedTargetOf,
  readRegularFileBounded,
  writeRegularFileAtomic,
  type AtomicFileWriteHooks,
} from "./oauth-policy.ts";
import { sandboxFor } from "./sandbox/index.ts";
import { sandboxBashTool, sandboxFileTools } from "./sandbox/session-tools.ts";
import { computerTools, copyFilesTool, type SessionComputers } from "./computers/session-tools.ts";
import { protectedFileTools } from "./write-protection.ts";

export { bundledPluginEntry };

export interface PiHostOptions {
  /** Hob 数据根目录（HOB_HOME）；缺省时按 engineDir 向上两级回退兼容旧测试 */
  home?: string;
  /** Hob 自己的引擎目录（凭据、资源、记忆），通常在 HOB_HOME/system/engine */
  engineDir: string;
  /** 运行时记忆注册表/管理器（默认回退全局只读 memoryRegistry，createRuntime 会注入 runtime.memory） */
  memory?: MemoryRegistry;
  /** 引擎的模型配置（内置服务商的思考档写成 modelOverrides）；缺省 HOB_HOME/engine/models.json */
  modelsPath?: string | null;
  /** 测试注入的假 provider */
  nativeProviders?: Provider[];
  /** 服务商套进引擎（设 Key、注册兼容接口），引擎建好、拿到之前调一次 */
  configure?: (runtime: ModelRuntime) => Promise<void>;
  /** 引擎的重试预算：不给就是三次、间隔 2 秒起；测试把间隔调小，失败用例不用干等 */
  retry?: { maxRetries?: number; baseDelayMs?: number };
  /** 显式开放白名单内的订阅 OAuth 服务商（默认关闭；google-ai-ultra 与 anthropic 永远阻断） */
  allowedSubscriptionOAuth?: ReadonlySet<string>;
  /** 压缩策略与断路器/超时覆盖（默认按模型上下文窗口自适应）。 */
  compaction?: CompactionGuardOptions;
  /** 无 LLM 瘦身策略与提示缓存门控覆盖。 */
  prune?: ContextPruneOptions;
}

export interface OpenSessionOptions {
  log: SessionLog;
  /** 已经打开的 SessionManager；传入时不再把同一份会话重读一遍。 */
  sessionManager?: SessionManager;
  cwd: string;
  model: string;
  thinking: ThinkingLevel;
  systemPrompt: () => string;
  tools: string[];
  customTools: ToolDefinition<any, any>[];
  writeGuard?: { home: string; roots: () => string[] };
  /** 插件钩子（PluginHooks.extensions）：before 排在工具结果落盘前，after 排在后 */
  hooks?: { before: ExtensionFactory; after: ExtensionFactory };
  /** 每次执行 bash 前注入会话级环境（云桌面 CLI 连接信息）。 */
  bashSpawnHook?: (context: { command: string; cwd: string; env: NodeJS.ProcessEnv }) => { command: string; cwd: string; env: NodeJS.ProcessEnv };
  /** 这一轮用哪个记忆提供者：决定加载哪个捆绑插件（off = 两个都不加载） */
  memory?: MemoryProvider;
  /** 只加载工具搜索；插件连接由 Hob 共享。 */
  toolSearch?: boolean;
  /** 任务使用的技能；对话会话不加载。 */
  skills?: Skill[];
  disabledSkills?: string[];
  /** 用户接进来的电脑：命令和文件工具能在那里执行 */
  computers?: SessionComputers;
  /** 会话打开时快照好的项目指令文件（通常仅绑定工作目录根的 AGENTS.md） */
  agentsFiles?: Array<{ path: string; content: string }>;
  /** Router 大结果落盘目录；任务不传。 */
  spillDir?: string;
  /** Router 单轮连续做事超过阈值时在工具返回末尾附客观事实；任务不传。 */
  turnProgressFact?: {
    minElapsedMs?: number;
    minCalls?: number;
    repeatMs?: number;
    repeatCalls?: number;
    now?: () => number;
  };
  /** 工具和模型各自的无响应时限；每次调用时读取当前设置。 */
  stall?: { milliseconds: () => number; onRetry: () => void };
  /** 本会话的压缩策略与断路器/超时覆盖（与 PiHostOptions.compaction 合并）。 */
  compaction?: CompactionGuardOptions;
  /** 本会话的无 LLM 瘦身策略覆盖（与 PiHostOptions.prune 合并）。 */
  prune?: ContextPruneOptions;
  /** 返回 true 表示宿主侧会话已关闭/销毁，压缩直接中止不兜底。 */
  isSessionClosed?: () => boolean;
  /** 压缩前回调（通知记忆插件提前保存将被压掉的内容）。 */
  onBeforeCompact?: (payload: CompactionPreHookPayload) => void | Promise<void>;
  /** 解析本次压缩使用的摘要模型（A21：「整理」upkeep 分类；返回 undefined 则用当前会话模型）。 */
  resolveSummaryModel?: (sessionModel: Model<any>) => Model<any> | undefined | Promise<Model<any> | undefined>;
  /** 读取当前压缩方式（每次判断时现读）：基础压缩时回到引擎原生行为，切换对已打开的会话生效。 */
  compactionMode?: () => CompactionMode;
  /** 读取当前用户时区，用于摘要时间锚定日期（A26）。 */
  getTimezone?: () => string | undefined;
}

export interface OpenedSession {
  session: AgentSession;
  manager: SessionManager;
  compactionGuard: CompactionGuard;
  pruneController: ContextPruneController;
}

/**
 * 兼容接口（GPT、DeepSeek、GLM 走的都是这条）不传「这次调用出错了」，只有 Anthropic 的接口带 is_error，
 * 所以失败要写在文字里，模型才看得出来这回事没办成。
 */
const FAILED_PREFIX = "调用失败：";

/** 读文件的工具：出错就是「文件不存在」这类，模型看得懂，不用再加开头。 */
const PLAIN_FAILURE_TOOLS = new Set(["read", "edit", "write", "save_skill", "review_job"]);

/** 不认识的参数原样报错：静默丢掉会让模型以为做到了（比如把检查脚本写在 create_routine 顶层，建出没有检查的定时任务）。 */
function strictSchema(schema: any): any {
  if (Array.isArray(schema)) return schema.map(strictSchema);
  if (!schema || typeof schema !== "object") return schema;
  const out: any = {};
  for (const [key, value] of Object.entries(schema)) out[key] = key === "properties" ? Object.fromEntries(Object.entries(value as object).map(([k, v]) => [k, strictSchema(v)])) : (value && typeof value === "object" ? strictSchema(value) : value);
  if (out.type === "object" && out.properties && out.additionalProperties === undefined) out.additionalProperties = false;
  return out;
}

/** Hob 自己定义的工具参数一律严格；插件工具（带 namespace）用服务给的 schema，不动。 */
export function strictTools(tools: ToolDefinition<any, any>[]): ToolDefinition<any, any>[] {
  return tools.map((tool) => tool.namespace ? tool : { ...tool, parameters: strictSchema(tool.parameters) });
}

/**
 * 给会话装自定义工具时统一包一层：返回 isError 的，或者直接抛异常的，发给模型的文字前面加「调用失败：」。
 * 抛出去的话引擎自己把异常文字做成错误结果，不经过这里，模型就看不到这回事没办成。
 * 引擎自带工具的报错不动，各工具只写自己的原因。
 */
export function toolFailureText(tools: ToolDefinition<any, any>[]): ToolDefinition<any, any>[] {
  return tools.map((tool) => {
    if (PLAIN_FAILURE_TOOLS.has(tool.name)) return tool;
    return {
      ...tool,
      execute: async (...args: Parameters<typeof tool.execute>) => {
        let result: Awaited<ReturnType<typeof tool.execute>>;
        try {
          result = await tool.execute(...args);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return { content: [{ type: "text" as const, text: `${FAILED_PREFIX}${message}` }], details: undefined, isError: true };
        }
        if (!result.isError) return result;
        let marked = false;
        const content = result.content.map((block) => {
          if (marked || block.type !== "text") return block;
          marked = true;
          return { ...block, text: `${FAILED_PREFIX}${block.text}` };
        });
        return { ...result, content };
      },
    };
  });
}

/**
 * pi 的 AgentSession 在构建时就把系统提示词算进缓存，之后 ResourceLoader 现读 store 也用不上，
 * 所以要每轮开始前调一次：重设一遍当前工具集会让它按 loader 重算提示词，下一轮生效。
 */
export function refreshSystemPrompt(session: AgentSession, tools = session.getActiveToolNames()): void {
  session.setActiveToolsByName(tools);
}

const requireFromHere = createRequire(import.meta.url);

function emptyLoader(systemPrompt: () => string, agentsFiles: Array<{ path: string; content: string }> = []): ResourceLoader {
  const frozenAgents = agentsFiles.map((file) => ({ ...file }));
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: frozenAgents }),
    // 每轮现读 store：换了规矩/记忆下一轮就生效
    getSystemPrompt: () => systemPrompt(),
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
}

const DEFAULT_TURN_FACT_MIN_ELAPSED_MS = 90_000;
const DEFAULT_TURN_FACT_MIN_CALLS = 4;
const DEFAULT_TURN_FACT_REPEAT_MS = 90_000;
const DEFAULT_TURN_FACT_REPEAT_CALLS = 4;

const TURN_DISPATCH_TOOLS = new Set([
  "start_job", "reply_job", "message_assistant", "message_group", "open_topic", "hand_back", "report_back",
]);
const TURN_META_TOOLS = new Set([
  ...TURN_DISPATCH_TOOLS,
  "stop_job", "check_job", "ask_user", "send_file", "react", "login",
  "fill_new_password", "close_topic", "update_todos", "set_rule", "remove_rule", "create_routine",
  "update_routine", "delete_routine", "show_webhook", "create_webhook", "update_webhook", "delete_webhook", "save_skill", "delete_skill", "review_job", "show_assistant",
  "show_group", "create_assistant", "update_assistant", "create_group", "update_group", "manage_topic",
  "set_avatar", "overview", "search_plugins", "search_market_apps", "install_market_app", "show_app_env", "update_app_env", "request_app_secrets", "tool_search", "show_settings", "update_settings", "request_secret", "connect_computer", "connect_channel",
]);

function formatTurnElapsed(ms: number): string {
  const totalSec = Math.max(1, Math.round(ms / 1000));
  if (totalSec >= 180) return `${Math.floor(totalSec / 60)} 分钟`;
  if (totalSec >= 60) {
    const minutes = Math.floor(totalSec / 60);
    const seconds = totalSec % 60;
    return seconds > 0 ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分钟`;
  }
  return `${totalSec} 秒`;
}

function isTurnMetaTool(name: string, memory: MemoryRegistry = memoryRegistry): boolean {
  return TURN_META_TOOLS.has(name) || memory.isTurnMetaTool(name);
}

function turnProgressFactExtension(
  config: NonNullable<OpenSessionOptions["turnProgressFact"]>,
  memory: MemoryRegistry = memoryRegistry,
): ExtensionFactory {
  const minElapsedMs = config.minElapsedMs ?? DEFAULT_TURN_FACT_MIN_ELAPSED_MS;
  const minCalls = config.minCalls ?? DEFAULT_TURN_FACT_MIN_CALLS;
  const repeatMs = config.repeatMs ?? DEFAULT_TURN_FACT_REPEAT_MS;
  const repeatCalls = config.repeatCalls ?? DEFAULT_TURN_FACT_REPEAT_CALLS;
  const now = config.now ?? Date.now;
  return (pi) => {
    let turnStart = 0;
    let workCalls = 0;
    let factShown = false;
    let lastFactCalls = 0;
    let lastFactElapsedMs = 0;
    const reset = () => {
      turnStart = now();
      workCalls = 0;
      factShown = false;
      lastFactCalls = 0;
      lastFactElapsedMs = 0;
    };
    pi.on("agent_start", async () => {
      reset();
    });
    pi.on("tool_result", async (event) => {
      if (TURN_DISPATCH_TOOLS.has(event.toolName) && !event.isError) {
        reset();
        return;
      }
      if (isTurnMetaTool(event.toolName, memory)) return;
      const current = now();
      if (!turnStart) turnStart = current;
      workCalls += 1;
      const elapsedMs = Math.max(0, current - turnStart);
      if (elapsedMs < minElapsedMs && workCalls < minCalls) return;
      const shouldRepeat = !factShown
        || (workCalls - lastFactCalls >= repeatCalls)
        || (elapsedMs - lastFactElapsedMs >= repeatMs);
      if (!shouldRepeat) return;
      factShown = true;
      lastFactCalls = workCalls;
      lastFactElapsedMs = elapsedMs;
      const fact = `（这一轮你已经自己连续执行了 ${workCalls} 次操作、耗时 ${formatTurnElapsed(elapsedMs)}，用户这段时间还没收到你的回复。）`;
      const content = [...event.content];
      let appended = false;
      for (let i = content.length - 1; i >= 0; i--) {
        const block = content[i];
        if (block.type === "text") {
          content[i] = { ...block, text: `${block.text.trimEnd()}\n\n${fact}` };
          appended = true;
          break;
        }
      }
      if (!appended) content.push({ type: "text" as const, text: fact });
      return { content };
    });
  };
}

const MAX_AUTH_BYTES = MAX_ENGINE_AUTH_BYTES;

/**
 * Hob 引擎专用 auth.json 存储（0700 私有目录 + 0600 独占随机临时文件 fsync 原子写 + 统一 256 KiB 读写上限 +
 * 符号链接/祖先链/非普通文件/损坏防护 + 进程内串行互斥 + CAS 写入/删除/回滚 + 授权与代际校验）：
 * 与本机 pi 的 ~/.pi/agent/auth.json 隔离，支持 pi-ai OAuth 自动 refresh 写回。
 */
export class EngineAuthStore implements CredentialStore {
  private chain: Promise<void> = Promise.resolve();
  private closing = false;
  private authorizer?: (providerId: string, credential: Credential) => boolean;
  private writeHooks?: AtomicFileWriteHooks;
  /** 在 SDK lazy.js 扁平化 cause 链前捕获受控 OAuth 刷新失败分类（短期 30 秒内有效）。 */
  private recentRefreshFailures = new Map<string, { kind: OAuthFailureKind; at: number }>();
  private readonly trustedBaseDir: string;

  constructor(
    readonly authPath: string,
    private readonly isOAuthAllowed: (providerId: string) => boolean = (providerId) =>
      checkOAuthAdmission(providerId).allowed,
    trustedBaseDir?: string,
  ) {
    this.trustedBaseDir = trustedBaseDir ?? dirname(dirname(authPath));
  }

  /** 绑定运行时授权与代际校验（由 ProviderService 注入，阻断孤儿条目、绑定失效与已超期自定义凭据）。 */
  setAuthorizer(fn: ((providerId: string, credential: Credential) => boolean) | undefined): void {
    this.authorizer = fn;
  }

  /** 测试用：注入写盘权限/fsync 故障钩子。 */
  setWriteHooks(hooks: AtomicFileWriteHooks | undefined): void {
    this.writeHooks = hooks;
  }

  /** 读取最近一次在 modify 刷新期间捕获的 OAuth 失败细分类（防 SDK lazyStream 丢掉 cause）。 */
  consumeRecentRefreshFailure(providerId: string): OAuthFailureKind | undefined {
    const id = providerId.trim().toLowerCase();
    const hit = this.recentRefreshFailures.get(id);
    if (!hit) return undefined;
    this.recentRefreshFailures.delete(id);
    if (Date.now() - hit.at > 30_000) return undefined;
    return hit.kind;
  }

  /** 仅供出口脱敏收集某服务商当前在 auth.json 中的已知敏感令牌（绝不返回给界面或日志）。 */
  peekStoredSecrets(providerId: string): string[] {
    try {
      const cred = this.readAllSync()[providerId];
      if (!cred) return [];
      const out: string[] = [];
      if (cred.type === "oauth") {
        if (typeof cred.access === "string" && cred.access.trim().length >= 6) out.push(cred.access.trim());
        if (typeof cred.refresh === "string" && cred.refresh.trim().length >= 6) out.push(cred.refresh.trim());
      } else if (cred.type === "api_key") {
        if (typeof cred.key === "string" && cred.key.trim().length >= 6) out.push(cred.key.trim());
      }
      return out;
    } catch {
      return [];
    }
  }

  /** 同步只读 auth.json 原始条目（仅供启动一次性旧版绑定迁移核验使用；文件不存在返回 {}，损坏/符号链接/超限返回 undefined）。 */
  readAllRawSync(): Record<string, Credential> | undefined {
    try {
      return this.readAllSync();
    } catch {
      return undefined;
    }
  }

  private readAllSync(): Record<string, Credential> {
    assertNotSymlink(dirname(this.authPath), "引擎目录", { trustedBaseDir: this.trustedBaseDir });
    const result = readRegularFileBounded(this.authPath, MAX_AUTH_BYTES, { trustedBaseDir: this.trustedBaseDir });
    if (result.status === "missing") return {};
    if (result.status === "error") {
      throw new Error("凭据存储文件（auth.json）不可安全读取，已中止操作。");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.content.replace(/^\uFEFF/, ""));
    } catch {
      throw new Error("凭据存储文件（auth.json）已损坏，已中止操作以防止覆盖现有凭据。");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("凭据存储文件（auth.json）格式无效，已中止操作以防止覆盖现有凭据。");
    }
    return parsed as Record<string, Credential>;
  }

  private assertPayloadWithinLimit(data: Record<string, Credential>): string {
    const serialized = `${JSON.stringify(data, null, 2)}\n`;
    const byteLength = Buffer.byteLength(serialized, "utf8");
    if (byteLength > MAX_AUTH_BYTES) {
      throw new Error(`凭据存储文件（auth.json）写入后将超过大小上限（${MAX_AUTH_BYTES} 字节），已拒绝写入。`);
    }
    return serialized;
  }

  private writeAllSync(data: Record<string, Credential>): void {
    const serialized = this.assertPayloadWithinLimit(data);
    writeRegularFileAtomic(this.authPath, serialized, {
      label: "引擎凭据文件（auth.json）",
      maxBytes: MAX_AUTH_BYTES,
      mode: 0o600,
      dirMode: 0o700,
      tmpPrefix: ".auth",
      trustedBaseDir: this.trustedBaseDir,
      hooks: this.writeHooks,
    });
  }

  private enqueue<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.closing) {
      return Promise.reject(new Error("服务正在关闭，已停止写入凭据。"));
    }
    signal?.throwIfAborted();
    const prev = this.chain;
    const op = (async () => {
      await prev.catch(() => {});
      if (this.closing) throw new Error("服务正在关闭，已停止写入凭据。");
      signal?.throwIfAborted();
      return fn();
    })();
    this.chain = op.then(() => undefined, () => undefined);
    return op;
  }

  private validateWritableCredential(providerId: string, next: Credential): void {
    const id = providerId.trim().toLowerCase();
    if (!id || isReservedProviderId(id)) {
      throw new Error(`服务商「${providerId}」属于系统或插件保留标识，禁止写入凭据。`);
    }
    if (next.type === "oauth") {
      if (!this.isOAuthAllowed(id)) {
        throw new Error(`服务商「${providerId}」的 OAuth 凭据未在允许名单内，已拒绝写入。`);
      }
      if (!isValidOAuthCredential(next, id)) {
        throw new Error(`服务商「${providerId}」的 OAuth 凭据格式或到期时间无效，已拒绝写入。`);
      }
      return;
    }
    if (next.type === "api_key") {
      if (OAUTH_ONLY_BUILTIN_PROVIDERS.has(id)) {
        throw new Error(`服务商「${providerId}」不支持 API Key 认证，已拒绝写入。`);
      }
      if (typeof next.key !== "string" || !next.key.trim() || isCommandConfigString(next.key)) {
        throw new Error("不支持命令型或无效的 API Key 配置。");
      }
      if (isDisguisedSubscriptionOAuthToken(next.key)) {
        throw new Error("检测到被禁用的订阅 OAuth 令牌特征，已拒绝写入。");
      }
      return;
    }
    throw new Error("不支持的凭据类型，已拒绝写入。");
  }

  private isCredentialUsable(providerId: string, cred: Credential | undefined): cred is Credential {
    if (!cred || typeof cred !== "object") return false;
    const id = providerId.trim().toLowerCase();
    if (!id || isReservedProviderId(id)) return false;
    if (cred.type === "oauth") {
      if (!this.isOAuthAllowed(id)) return false;
      if (!isValidOAuthCredential(cred, id)) return false;
    } else if (cred.type === "api_key") {
      if (OAUTH_ONLY_BUILTIN_PROVIDERS.has(id)) return false;
      if (
        typeof cred.key !== "string" ||
        cred.key.trim() === "" ||
        isCommandConfigString(cred.key) ||
        isDisguisedSubscriptionOAuthToken(cred.key)
      ) {
        return false;
      }
    } else {
      return false;
    }
    if (this.authorizer && !this.authorizer(providerId, cred)) {
      return false;
    }
    return true;
  }

  /** 校验 auth.json 当前是否可读且未损坏（批量导入预检使用）。 */
  async verifyReadable(): Promise<void> {
    await this.chain.catch(() => {});
    this.readAllSync();
  }

  /** 预检合并一批写入/删除后的最终完整格式化 auth.json UTF-8 字节长度不超过 256 KiB。 */
  async preflightWriteSize(updates: ReadonlyMap<string, Credential | undefined>): Promise<void> {
    await this.chain.catch(() => {});
    const projected = { ...this.readAllSync() };
    for (const [providerId, next] of updates) {
      if (next === undefined) {
        delete projected[providerId];
      } else {
        this.validateWritableCredential(providerId, next);
        projected[providerId] = structuredClone(next);
      }
    }
    this.assertPayloadWithinLimit(projected);
  }

  /** 停止接收新写入并等待所有进行中的持久化写盘完成。 */
  async beginShutdownAndDrain(): Promise<void> {
    this.closing = true;
    await this.chain.catch(() => {});
  }

  /** 等待当前已入队的写入完成（不关闭后续写入）。 */
  async drain(): Promise<void> {
    await this.chain.catch(() => {});
  }

  /** 原始读取（不做准入过滤，仅供受控快照与 CAS 比对使用）。 */
  async readRaw(providerId: string): Promise<Credential | undefined> {
    await this.chain.catch(() => {});
    const cred = this.readAllSync()[providerId];
    return cred ? structuredClone(cred) : undefined;
  }

  /** 仅在当前存储仍等于预期值时写入 next，避免覆盖快照后、写入前并发轮换出的新 OAuth 令牌。 */
  async writeIfUnchanged(
    providerId: string,
    expectedCurrent: Credential | undefined,
    next: Credential,
  ): Promise<boolean> {
    return this.enqueue(async () => {
      const all = this.readAllSync();
      const actual = all[providerId];
      if (JSON.stringify(actual) !== JSON.stringify(expectedCurrent)) {
        return false;
      }
      this.validateWritableCredential(providerId, next);
      all[providerId] = structuredClone(next);
      this.writeAllSync(all);
      return true;
    });
  }

  /** 仅在当前存储仍等于预期值时删除条目，避免误删并发轮换出的新 OAuth 令牌。 */
  async deleteIfUnchanged(
    providerId: string,
    expectedCurrent: Credential | undefined,
  ): Promise<boolean> {
    return this.enqueue(async () => {
      const result = readRegularFileBounded(this.authPath, MAX_AUTH_BYTES, { trustedBaseDir: this.trustedBaseDir });
      if (result.status === "missing") {
        return expectedCurrent === undefined;
      }
      const all = this.readAllSync();
      const actual = all[providerId];
      if (JSON.stringify(actual) !== JSON.stringify(expectedCurrent)) {
        return false;
      }
      if (!(providerId in all)) return true;
      delete all[providerId];
      this.writeAllSync(all);
      return true;
    });
  }

  /** 仅在当前存储仍等于预期写入值时回滚到 previous，避免覆盖并发轮换出的新 OAuth 令牌。 */
  async restoreIfUnchanged(
    providerId: string,
    expectedCurrent: Credential | undefined,
    previous: Credential | undefined,
  ): Promise<boolean> {
    return this.enqueue(async () => {
      const all = this.readAllSync();
      const actual = all[providerId];
      if (JSON.stringify(actual) === JSON.stringify(previous)) {
        return true;
      }
      if (JSON.stringify(actual) !== JSON.stringify(expectedCurrent)) {
        return false;
      }
      if (previous === undefined) {
        if (!(providerId in all)) return true;
        delete all[providerId];
      } else {
        all[providerId] = structuredClone(previous);
      }
      this.writeAllSync(all);
      return true;
    });
  }

  async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
    options?.signal?.throwIfAborted();
    await this.chain.catch(() => {});
    options?.signal?.throwIfAborted();
    const cred = this.readAllSync()[providerId];
    if (!this.isCredentialUsable(providerId, cred)) return undefined;
    return structuredClone(cred);
  }

  async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    options?.signal?.throwIfAborted();
    await this.chain.catch(() => {});
    options?.signal?.throwIfAborted();
    return Object.entries(this.readAllSync())
      .filter(([providerId, cred]) => this.isCredentialUsable(providerId, cred))
      .map(([providerId, cred]) => ({ providerId, type: cred.type }));
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    return this.enqueue(async () => {
      const all = this.readAllSync();
      const rawCurrent = all[providerId];
      const current = this.isCredentialUsable(providerId, rawCurrent) ? structuredClone(rawCurrent) : undefined;
      let next: Credential | undefined;
      try {
        next = await fn(current);
      } catch (error) {
        const kind = classifyOAuthFailure(collectErrorChainText(error));
        if (kind) {
          this.recentRefreshFailures.set(providerId.trim().toLowerCase(), { kind, at: Date.now() });
        }
        throw error;
      }
      this.recentRefreshFailures.delete(providerId.trim().toLowerCase());
      if (next === undefined) return current;
      this.validateWritableCredential(providerId, next);
      const cloned = structuredClone(next);
      all[providerId] = cloned;
      this.writeAllSync(all);
      return structuredClone(cloned);
    }, options?.signal);
  }

  async delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
    await this.enqueue(async () => {
      const result = readRegularFileBounded(this.authPath, MAX_AUTH_BYTES, { trustedBaseDir: this.trustedBaseDir });
      if (result.status === "missing") return;
      const all = this.readAllSync();
      if (!(providerId in all)) return;
      delete all[providerId];
      this.writeAllSync(all);
    }, options?.signal);
  }
}

export type RequestTargetVerification =
  | {
      ok: true;
      generation: number;
      /** 已确认的服务商目标（origin + 租户路径 + 路由查询参数），用于首跳与重定向边界复核。 */
      expectedTarget?: string;
      /** 是否为内置服务商（用于 Bedrock 受控分流）。 */
      isBuiltin?: boolean;
      /** Hob 存储中是否已有显式有效 API Key（用于阻止 Vertex ADC / Bedrock AWS 默认链回退）。 */
      hasExplicitApiKey?: boolean;
    }
  | { ok: false; reason: string };

interface ActiveBedrockGuard {
  providerId: string;
  generation: number;
  controller: AbortController;
  abortedByMutation: boolean;
  reason?: string;
}

/**
 * pi SDK 的宿主：模型运行时 + 会话工厂。不发现用户扩展、技能、AGENTS.md；
 * 扩展只有按记忆提供者挑出来的那一个捆绑插件。
 */
export class PiHost {
  /** Hob 数据根目录（HOB_HOME） */
  home: string;
  /** Hob 自己的引擎目录：凭据和资源都在 HOB_HOME 里，不碰任何别的工具。 */
  readonly engineDir: string;
  /** 运行时记忆注册表/管理器（与 runtime.memory 共用同一实例） */
  memory: MemoryRegistry;
  /** 引擎的模型配置：只读 Hob 自己写的那份（内置服务商的思考档），不读别的工具的 models.json。 */
  readonly modelsPath: string;
  /** 引擎的凭据文件（0600）：保存导入的 OAuth 凭据，与本机 pi 隔离。 */
  readonly authPath: string;
  /** 服务商套进引擎（设 Key、注册兼容接口）；引擎建好、返回之前调一次。 */
  configure?: (runtime: ModelRuntime) => Promise<void>;
  /** OAuth 刷新失败时的回调（携带结构化错误码与代际，通知 ProviderService 记录状态）。 */
  onOAuthRefreshFailure?: (
    providerId: string,
    message: string,
    errorCode?: ProviderOAuthErrorCode,
    generation?: number,
  ) => void;
  /** OAuth 调用成功时的回调（携带代际，防止旧请求清除新身份的失败状态）。 */
  onOAuthRefreshSuccess?: (providerId: string, generation?: number) => void;
  /** 查询服务商当前身份代际（用于并发请求回调核对）。 */
  getIdentityGeneration?: (providerId: string) => number;
  /** 核验在途请求模型与当前服务商目标、路由及身份代际一致（阻止旧会话模型与新身份混用及并发切换发包）。 */
  verifyRequestTarget?: (model: {
    provider: string;
    id: string;
    api: string;
    baseUrl?: string;
  }) => RequestTargetVerification;
  /** 收集当前服务商的已知秘密值，仅用于出口错误脱敏，永不外发。 */
  collectKnownSecrets?: (providerId: string) => Iterable<string>;
  private readonly authStore: EngineAuthStore;
  private activeBedrockGuards = new Map<string, Set<ActiveBedrockGuard>>();
  private runtimePromise?: Promise<ModelRuntime>;
  private claudeFactory?: ExtensionFactory;
  /** 外部记忆插件在 resources_discover 中注册的技能目录（按能力源标签分组）。 */
  private readonly externalSkills = new Map<string, string[]>();

  getExternalSkillPaths(tag: string): string[] {
    return this.externalSkills.get(tag) ?? [];
  }

  setExternalSkillPaths(tag: string, paths: string[]): void {
    this.externalSkills.set(tag, paths);
  }

  clearExternalSkillPaths(tag: string): void {
    this.externalSkills.delete(tag);
  }

  /** 兼容历史访问：读写外部技能目录。 */
  get loreSkillPaths(): string[] {
    return this.getExternalSkillPaths("lore");
  }

  set loreSkillPaths(paths: string[]) {
    this.setExternalSkillPaths("lore", paths);
  }

  constructor(private readonly options: PiHostOptions) {
    this.engineDir = options.engineDir;
    this.home = options.home ?? dirname(dirname(options.engineDir));
    this.memory = options.memory ?? memoryRegistry;
    this.modelsPath = options.modelsPath ?? join(this.engineDir, "models.json");
    this.authPath = join(this.engineDir, "auth.json");
    this.authStore = new EngineAuthStore(this.authPath, (providerId) =>
      checkOAuthAdmission(providerId, { allowedSubscriptionOAuth: options.allowedSubscriptionOAuth }).allowed,
    );
    this.configure = options.configure;
  }

  get allowedSubscriptionOAuth(): ReadonlySet<string> | undefined {
    return this.options.allowedSubscriptionOAuth;
  }

  /** 绑定 SDK authStore 的运行时授权与代际校验。 */
  setCredentialAuthorizer(fn: ((providerId: string, credential: Credential) => boolean) | undefined): void {
    this.authStore.setAuthorizer(fn);
  }

  /** 测试用：注入 auth.json 写盘钩子。 */
  setAuthWriteHooks(hooks: AtomicFileWriteHooks | undefined): void {
    this.authStore.setWriteHooks(hooks);
  }

  /** 校验引擎 auth.json 可安全读取（用于导入预检）。 */
  async verifyAuthStoreReadable(): Promise<void> {
    await this.authStore.verifyReadable();
  }

  /** 预检批量写入/删除后的完整 auth.json 字节长度不超过 256 KiB。 */
  async preflightAuthStoreWrite(updates: ReadonlyMap<string, Credential | undefined>): Promise<void> {
    await this.authStore.preflightWriteSize(updates);
  }

  /** 读取 Hob 引擎 auth.json 中保存的凭据（不存在时不主动建文件；未准入/未授权/超期凭据不返回）。 */
  async readStoredCredential(providerId: string): Promise<Credential | undefined> {
    return this.authStore.read(providerId);
  }

  /** 读取 Hob 引擎 auth.json 中的原始条目（仅供事务快照与 CAS 比对使用）。 */
  async readRawStoredCredential(providerId: string): Promise<Credential | undefined> {
    return this.authStore.readRaw(providerId);
  }

  /** 仅在未被并发轮换覆盖时写入 OAuth 凭据。 */
  async writeOAuthCredentialIfUnchanged(
    providerId: string,
    expectedCurrent: Credential | undefined,
    credential: OAuthCredential,
  ): Promise<boolean> {
    return this.authStore.writeIfUnchanged(providerId, expectedCurrent, structuredClone(credential));
  }

  /** 仅在未被并发轮换覆盖时删除某个服务商的 auth.json 条目。 */
  async deleteStoredCredentialIfUnchanged(
    providerId: string,
    expectedCurrent: Credential | undefined,
  ): Promise<boolean> {
    return this.authStore.deleteIfUnchanged(providerId, expectedCurrent);
  }

  /** 仅在未被并发轮换覆盖时恢复某个服务商的 auth.json 条目。 */
  async restoreStoredCredentialIfUnchanged(
    providerId: string,
    expectedCurrent: Credential | undefined,
    previous: Credential | undefined,
  ): Promise<boolean> {
    return this.authStore.restoreIfUnchanged(providerId, expectedCurrent, previous);
  }

  /** 将 OAuth 凭据原样写入 Hob 引擎 auth.json（原子写入并强制 0600 权限）。 */
  async writeOAuthCredential(providerId: string, credential: OAuthCredential): Promise<void> {
    await this.authStore.modify(providerId, async () => structuredClone(credential));
  }

  /** 删除 Hob 引擎 auth.json 中某个服务商的凭据。 */
  async deleteStoredCredential(providerId: string): Promise<void> {
    await this.authStore.delete(providerId);
  }

  /** 同步只读引擎 auth.json 原始条目（仅供启动期旧版平滑升级迁移核验；不可读/损坏返回 undefined）。 */
  readRawStoredCredentialsSync(): Record<string, Credential> | undefined {
    return this.authStore.readAllRawSync();
  }

  /** 在服务商开始修改/删除/导入时，立即中止该服务商所有在途原生 Bedrock 请求，封死流入口至 AWS send() 前的窗口。 */
  abortActiveBedrockRequests(providerId: string, reason?: string): void {
    const idLower = providerId.trim().toLowerCase();
    if (!idLower) return;
    const guards = this.activeBedrockGuards.get(idLower);
    if (!guards || !guards.size) return;
    const message =
      reason || `服务商「${providerId}」的配置或凭据在请求期间发生变化，已中止发送，请重新发送消息。`;
    for (const guard of [...guards]) {
      guard.abortedByMutation = true;
      guard.reason = message;
      if (!guard.controller.signal.aborted) {
        guard.controller.abort(new Error(message));
      }
    }
  }

  /** 关机或全局重置时中止全部在途原生 Bedrock 请求。 */
  abortAllActiveBedrockRequests(reason = "服务正在关闭，已中止模型请求。"): void {
    for (const providerId of [...this.activeBedrockGuards.keys()]) {
      this.abortActiveBedrockRequests(providerId, reason);
    }
  }

  /** 停止接收新凭据写入并等待所有进行中的 OAuth 刷新与持久化写盘完成，避免退出时丢失轮换后的 refresh token。 */
  async settleCredentialWrites(): Promise<void> {
    this.abortAllActiveBedrockRequests("服务正在关闭，已中止模型请求。");
    const runtime = this.runtimePromise ? await this.runtimePromise.catch(() => undefined) : undefined;
    await runtime?.settleCredentialWrites();
    await this.authStore.beginShutdownAndDrain();
  }

  private collectSecretsForRequest(
    providerId: string,
    options?: { apiKey?: string; headers?: Record<string, string | null> },
  ): string[] {
    const out: string[] = [];
    const push = (v: unknown) => {
      if (typeof v === "string" && v.trim().length >= 6) out.push(v.trim());
    };
    push(options?.apiKey);
    if (options?.headers) {
      for (const v of Object.values(options.headers)) push(v);
    }
    if (this.collectKnownSecrets) {
      for (const s of this.collectKnownSecrets(providerId)) push(s);
    }
    for (const s of this.authStore.peekStoredSecrets(providerId)) push(s);
    return out;
  }

  /**
   * 统一传输边界包装（覆盖全部服务商与 OAuth / 非 OAuth 流）：
   * - 发起前与每跳 fetch 前核验 (provider, modelId, api, target, generation)，拒绝旧会话混用新身份与切换中发包
   * - 阻断伪装为 API Key / 请求头的禁用订阅 OAuth 令牌、Vertex ADC 占位回退、宿主 Azure 端点覆盖与非法 Bedrock 调用
   * - 可信内置 Bedrock 仅在已确认显式 Bearer 凭据与受控端点时走原生 AWS handler（不传自定义 fetch）
   * - 为支持 fetch 的适配器注入含首跳与租户边界校验的受限重定向 fetch
   * - 所有流事件、result 与同步/异步 throw 离开传输层前按白名单重建错误消息并清除原始 SDK diagnostics
   */
  private wrapModelStreamBoundary<T extends ModelRuntime["streamSimple"] | ModelRuntime["stream"]>(
    runtime: ModelRuntime,
    nextStream: T,
  ): T {
    return ((model: Model<Api>, context: Context, options?: Parameters<ModelRuntime["streamSimple"]>[2]) => {
      const usingOAuth = runtime.isUsingOAuth(model.provider);
      const knownSecrets = this.collectSecretsForRequest(model.provider, options);

      const makeFailedMessage = (message: string, stopReason: "error" | "aborted") => ({
        role: "assistant" as const,
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason,
        errorMessage: message,
        timestamp: Date.now(),
      });

      const rebuildSafeErrorMessage = (
        src: {
          content?: any;
          api?: Api;
          provider?: string;
          model?: string;
          usage?: any;
          timestamp?: number;
          durationMs?: number;
        },
        safeMessage: string,
        stopReason: "error" | "aborted",
      ) => ({
        role: "assistant" as const,
        content: Array.isArray(src.content) ? src.content : [],
        api: src.api ?? model.api,
        provider: src.provider ?? model.provider,
        model: src.model ?? model.id,
        usage: src.usage ?? {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason,
        errorMessage: safeMessage,
        timestamp: typeof src.timestamp === "number" ? src.timestamp : Date.now(),
        ...(typeof src.durationMs === "number" ? { durationMs: src.durationMs } : {}),
        // 绝不透传 SDK 原始 diagnostics（可能携带原始 URL、响应体、stack 或内部凭据信息）
      });

      const failStream = (message: string, stopReason: "error" | "aborted" = "error") => {
        const output = createAssistantMessageEventStream();
        const failed = makeFailedMessage(message, stopReason);
        output.push({ type: "error", reason: stopReason, error: failed });
        output.end(failed);
        return output;
      };

      // 1. 校验请求模型与当前服务商目标、有效协议、绑定与代际一致（阻断旧会话模型混用新身份与切换中发包）
      const verification: RequestTargetVerification = this.verifyRequestTarget
        ? this.verifyRequestTarget({
            provider: model.provider,
            id: model.id,
            api: model.api,
            baseUrl: model.baseUrl,
          })
        : {
            ok: true,
            generation: this.getIdentityGeneration?.(model.provider) ?? 1,
            expectedTarget: normalizedTargetOf(model.baseUrl) || undefined,
            hasExplicitApiKey: Boolean(options?.apiKey?.trim()),
          };

      if (!verification.ok) {
        return failStream(verification.reason, "error");
      }
      const generation = verification.generation;

      // 2. 拦截显式传入的伪装订阅 OAuth 令牌
      const disguisedInKey = isDisguisedSubscriptionOAuthToken(options?.apiKey);
      const disguisedInHeaders = Boolean(
        options?.headers && Object.values(options.headers).some((v) => isDisguisedSubscriptionOAuthToken(v)),
      );
      if (disguisedInKey || disguisedInHeaders) {
        return failStream("检测到被禁用的订阅 OAuth 令牌特征，已拒绝发送请求。", "error");
      }

      // 3. 按传输能力分流：Bedrock / Vertex / Azure 宿主回退隔离
      const hasExplicitRequestKey = typeof options?.apiKey === "string" && options.apiKey.trim() !== "";
      const hasAnyConfirmedKey = hasExplicitRequestKey || Boolean(verification.hasExplicitApiKey);

      if (model.api === "google-vertex") {
        if (hasExplicitRequestKey && isVertexPlaceholderApiKey(options?.apiKey)) {
          return failStream("Google Vertex 禁止使用占位 API Key 触发本地 ADC 回退，请填写有效 API Key。", "error");
        }
        if (!hasAnyConfirmedKey) {
          return failStream("Google Vertex 缺少显式 API Key，已拒绝回退至本地 ADC 凭据。", "error");
        }
      }

      let safeOptions: Record<string, unknown> = { ...(options ?? {}) };
      let bedrockGuard: ActiveBedrockGuard | undefined;
      let cleanupBedrockGuard: () => void = () => {};

      if (model.api === "bedrock-converse-stream") {
        // Amazon Bedrock 适配器拒绝非 globalThis.fetch 的自定义 fetch；仅对受控内置 Bedrock + 显式 Bearer Key 放行原生 handler
        if (process.env.AWS_BEDROCK_SKIP_AUTH === "1") {
          return failStream("Amazon Bedrock 禁止跳过认证或使用隐式 AWS 凭据链，已拒绝请求。", "error");
        }
        if (!verification.isBuiltin || !isControlledBedrockBaseUrl(model.baseUrl)) {
          return failStream("Amazon Bedrock 仅支持受控内置端点与显式 Bearer API Key，已拒绝该配置。", "error");
        }
        if (!hasAnyConfirmedKey) {
          return failStream("Amazon Bedrock 缺少显式 Bearer API Key，已拒绝回退至本机 AWS 凭据链。", "error");
        }
        // 不传递自定义 fetch，确保走 AWS SDK 原生 handler，避免触发 "Custom fetch is not supported by the Amazon Bedrock adapter"
        delete safeOptions.fetch;

        // 为原生 AWS handler 建立与 beforeFetch 等价的并发切换守卫：
        // 1) 登记受控 AbortController，一旦该服务商启动任意 mutation 立刻中止在途请求（联动外部 signal）；
        // 2) 在 AWS client.send() 正前方的 onPayload hook 同步复核目标、受控端点、绑定与 generation。
        const bedrockController = new AbortController();
        const providerLower = model.provider.trim().toLowerCase();
        const guard: ActiveBedrockGuard = {
          providerId: providerLower,
          generation,
          controller: bedrockController,
          abortedByMutation: false,
        };
        bedrockGuard = guard;
        let guardSet = this.activeBedrockGuards.get(providerLower);
        if (!guardSet) {
          guardSet = new Set();
          this.activeBedrockGuards.set(providerLower, guardSet);
        }
        guardSet.add(guard);

        const callerSignal = options?.signal;
        const onCallerAbort = () => {
          if (!bedrockController.signal.aborted) {
            bedrockController.abort(callerSignal?.reason);
          }
        };
        if (callerSignal) {
          if (callerSignal.aborted) {
            onCallerAbort();
          } else {
            callerSignal.addEventListener("abort", onCallerAbort, { once: true });
          }
        }

        let cleaned = false;
        cleanupBedrockGuard = () => {
          if (cleaned) return;
          cleaned = true;
          if (callerSignal) {
            callerSignal.removeEventListener("abort", onCallerAbort);
          }
          const set = this.activeBedrockGuards.get(providerLower);
          if (set) {
            set.delete(guard);
            if (set.size === 0) this.activeBedrockGuards.delete(providerLower);
          }
        };

        const abortForGuard: (reason: string) => never = (reason) => {
          guard.abortedByMutation = true;
          guard.reason = reason;
          if (!bedrockController.signal.aborted) {
            bedrockController.abort(new Error(reason));
          }
          throw new Error(reason);
        };

        const recheckBedrockBeforeSend = (actualModel?: {
          provider?: string;
          id?: string;
          api?: string;
          baseUrl?: string;
        }) => {
          if (guard.abortedByMutation) {
            throw new Error(
              guard.reason ?? "服务商凭据或配置在请求期间已变更，已中止发送，请重新发送消息。",
            );
          }
          if (bedrockController.signal.aborted) return;
          const targetModel = {
            provider: actualModel?.provider ?? model.provider,
            id: actualModel?.id ?? model.id,
            api: actualModel?.api ?? model.api,
            baseUrl: actualModel?.baseUrl ?? model.baseUrl,
          };
          if (process.env.AWS_BEDROCK_SKIP_AUTH === "1") {
            abortForGuard("Amazon Bedrock 禁止跳过认证或使用隐式 AWS 凭据链，已拒绝请求。");
          }
          if (!isControlledBedrockBaseUrl(targetModel.baseUrl)) {
            abortForGuard("Amazon Bedrock 目标地址不受控，已中止发送请求。");
          }
          if (this.verifyRequestTarget) {
            const recheck = this.verifyRequestTarget(targetModel);
            if (!recheck.ok) {
              abortForGuard(recheck.reason);
            }
            if (recheck.generation !== generation) {
              abortForGuard("服务商凭据或配置在请求期间已变更，已中止发送，请重新发送消息。");
            }
            if (!recheck.isBuiltin || (!hasExplicitRequestKey && !recheck.hasExplicitApiKey)) {
              abortForGuard("Amazon Bedrock 缺少有效的受控凭据绑定，已中止发送请求。");
            }
          }
        };

        const origOnPayload = options?.onPayload;
        safeOptions = {
          ...safeOptions,
          signal: bedrockController.signal,
          onPayload: async (payload: unknown, payloadModel: Model<Api>) => {
            recheckBedrockBeforeSend(payloadModel);
            const nextPayload = origOnPayload ? await origOnPayload(payload, payloadModel) : undefined;
            recheckBedrockBeforeSend(payloadModel);
            return nextPayload;
          },
        };
      } else {
        // Azure OpenAI：固定已确认目标与部署名，阻断宿主 AZURE_OPENAI_* 环境变量覆盖
        if (model.api === "azure-openai-responses" && model.baseUrl) {
          try {
            const azureUrl = new URL(model.baseUrl);
            const cleanPath = azureUrl.pathname.replace(/\/+$/, "");
            safeOptions.azureBaseUrl = `${azureUrl.origin}${cleanPath === "/" ? "" : cleanPath}`;
            const apiVer = azureUrl.searchParams.get("api-version")?.trim();
            if (apiVer && !safeOptions.azureApiVersion) {
              safeOptions.azureApiVersion = apiVer;
            }
            if (!safeOptions.azureDeploymentName) {
              safeOptions.azureDeploymentName = model.id;
            }
          } catch {
            return failStream("Azure OpenAI 服务地址无效，已拒绝发送请求。", "error");
          }
        }

        const expectedTarget = verification.expectedTarget || normalizedTargetOf(model.baseUrl) || undefined;
        const wrappedFetch = createSafeRedirectFetch(options?.fetch ?? globalThis.fetch, {
          ...(expectedTarget ? { expectedTarget } : {}),
          beforeFetch: () => {
            if (!this.verifyRequestTarget) return;
            const recheck = this.verifyRequestTarget({
              provider: model.provider,
              id: model.id,
              api: model.api,
              baseUrl: model.baseUrl,
            });
            if (!recheck.ok) {
              throw new Error(recheck.reason);
            }
            if (recheck.generation !== generation) {
              throw new Error("服务商凭据或配置在请求期间已变更，已中止发送，请重新发送消息。");
            }
          },
        });
        safeOptions = {
          ...safeOptions,
          fetch: wrappedFetch,
        };
      }

      const sanitizeAssistantError = (errMsg: { stopReason: string; errorMessage?: string; provider: string; usage: any }): string => {
        const raw = errMsg.errorMessage ?? "";
        const freshSecrets = [...knownSecrets, ...this.authStore.peekStoredSecrets(model.provider)];
        // 保留上游上下文溢出识别语义，但绝不透传可能夹带秘密或路径的原始响应体
        if (isContextOverflow(errMsg as any)) {
          if (!containsSensitiveFragment(raw, freshSecrets) && raw.length <= 240) {
            const safeOverflow = redactSensitiveText(raw, freshSecrets);
            if (!safeOverflow.includes("[REDACTED")) return safeOverflow;
          }
          return "Your input exceeds the context window of this model.";
        }
        const capturedKind = this.authStore.consumeRecentRefreshFailure(model.provider);
        const oauthKind = capturedKind ?? classifyOAuthFailure(raw);
        if (oauthKind) {
          const hint = oauthReloginHint(model.provider, oauthKind);
          if (usingOAuth) {
            this.onOAuthRefreshFailure?.(model.provider, hint, oauthFailureErrorCode(oauthKind), generation);
          }
          return hint;
        }
        return sanitizeModelErrorMessage(raw, { providerId: model.provider, knownSecrets: freshSecrets });
      };

      // 上下文估算已超过模型窗口、pi-ai 会把 max_tokens 压到 1 时，直接按上下文溢出处理，
      // 不再发出只回 1 个 token 的空请求，交给上层触发 overflow 压缩。
      if (!options?.signal?.aborted && wouldClampToTinyOutput(model, context, options?.maxTokens)) {
        return failStream(CONTEXT_OVERFLOW_ERROR, "error");
      }

      // 将同步 nextStream 调用也纳入 try/catch，防止同步 throw 泄漏未脱敏异常
      let inner: ReturnType<ModelRuntime["streamSimple"]>;
      try {
        inner = (nextStream as ModelRuntime["streamSimple"])(
          model,
          context,
          safeOptions as Parameters<ModelRuntime["streamSimple"]>[2],
        );
      } catch (error) {
        cleanupBedrockGuard();
        if (bedrockGuard?.abortedByMutation) {
          return failStream(
            bedrockGuard.reason ?? "服务商凭据或配置在请求期间已变更，已中止发送，请重新发送消息。",
            "error",
          );
        }
        const raw = collectErrorChainText(error);
        const stopReason: "error" | "aborted" = options?.signal?.aborted ? "aborted" : "error";
        const probeMsg = makeFailedMessage(raw, stopReason);
        return failStream(sanitizeAssistantError(probeMsg), stopReason);
      }

      const output = createAssistantMessageEventStream();
      void (async () => {
        try {
          for await (const event of inner) {
            if (event.type === "error") {
              if (bedrockGuard?.abortedByMutation) {
                const safeMessage =
                  bedrockGuard.reason ?? "服务商凭据或配置在请求期间已变更，已中止发送，请重新发送消息。";
                const cleaned = rebuildSafeErrorMessage(event.error, safeMessage, "error");
                output.push({ type: "error", reason: "error", error: cleaned as any });
                output.end(cleaned as any);
                return;
              }
              const stopReason: "error" | "aborted" = event.reason === "aborted" ? "aborted" : "error";
              const safeMessage =
                event.reason === "error" || event.error.errorMessage
                  ? sanitizeAssistantError(event.error)
                  : "";
              const cleaned = rebuildSafeErrorMessage(event.error, safeMessage, stopReason);
              output.push({ type: "error", reason: stopReason, error: cleaned as any });
              output.end(cleaned as any);
              return;
            }
            if (event.type === "done" && usingOAuth) {
              this.onOAuthRefreshSuccess?.(model.provider, generation);
            }
            output.push(event);
          }
          const result = await inner.result();
          if (bedrockGuard?.abortedByMutation) {
            const safeMessage =
              bedrockGuard.reason ?? "服务商凭据或配置在请求期间已变更，已中止发送，请重新发送消息。";
            output.end(rebuildSafeErrorMessage(result, safeMessage, "error") as any);
            return;
          }
          if (isTinyLengthOverflow(result, model.contextWindow)) {
            output.end(rebuildSafeErrorMessage(result, CONTEXT_OVERFLOW_ERROR, "error") as any);
            return;
          }
          if (result.stopReason === "error" || (result.stopReason === "aborted" && result.errorMessage)) {
            const stopReason: "error" | "aborted" = result.stopReason === "aborted" ? "aborted" : "error";
            const safeMessage = sanitizeAssistantError(result);
            output.end(rebuildSafeErrorMessage(result, safeMessage, stopReason) as any);
            return;
          }
          if (usingOAuth && result.stopReason !== "aborted") {
            this.onOAuthRefreshSuccess?.(model.provider, generation);
          }
          output.end(result);
        } catch (error) {
          if (bedrockGuard?.abortedByMutation) {
            const safeMessage =
              bedrockGuard.reason ?? "服务商凭据或配置在请求期间已变更，已中止发送，请重新发送消息。";
            const failed = makeFailedMessage(safeMessage, "error");
            output.push({ type: "error", reason: "error", error: failed as any });
            output.end(failed as any);
            return;
          }
          const raw = collectErrorChainText(error);
          const stopReason: "error" | "aborted" = options?.signal?.aborted ? "aborted" : "error";
          const probeMsg = makeFailedMessage(raw, stopReason);
          const safeMessage = sanitizeAssistantError(probeMsg);
          const failed = rebuildSafeErrorMessage(probeMsg, safeMessage, stopReason);
          output.push({ type: "error", reason: stopReason, error: failed as any });
          output.end(failed as any);
        } finally {
          cleanupBedrockGuard();
        }
      })();
      return output;
    }) as T;
  }

  runtime(): Promise<ModelRuntime> {
    this.runtimePromise ??= (async () => {
      const engineParent = dirname(this.engineDir);
      assertNotSymlink(this.engineDir, "引擎目录", { trustedBaseDir: engineParent });
      mkdirSync(this.engineDir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(this.engineDir, 0o700);
      } catch {
        // ignore on non-POSIX filesystems
      }
      // 启动前清空/重置派生文件 models.json，防止外部/恢复带入的未校验模板、头或 Radius 网关先于设置校验进入 SDK
      if (this.modelsPath) {
        writeRegularFileAtomic(this.modelsPath, `${JSON.stringify({ providers: {} }, null, 2)}\n`, {
          label: "引擎模型配置文件（models.json）",
          mode: 0o600,
          dirMode: 0o700,
          tmpPrefix: ".models",
          trustedBaseDir: engineParent,
        });
      }
      const runtime = await ModelRuntime.create({
        credentials: this.authStore,
        modelsPath: this.modelsPath,
        allowModelNetwork: false,
        refreshOnCreate: false,
      });
      // 彻底屏蔽 SDK 隐式宿主环境变量与本地 ADC/AWS 凭据文件回退，受管服务商仅认 Hob 授权存储
      const runtimeInternal = runtime as unknown as {
        models: {
          authContext?: {
            env: (name: string) => Promise<string | undefined>;
            fileExists: (path: string) => Promise<boolean>;
          };
          refresh: (options?: { allowNetwork?: boolean; [key: string]: unknown }) => Promise<unknown>;
        };
      };
      runtimeInternal.models.authContext = {
        env: async () => undefined,
        fileExists: async () => false,
      };
      // 底层 models.refresh 与顶层 runtime.refresh 各自独立串行化（避免顶层调用底层时死锁），
      // 强制默认 allowNetwork=false，防止 registerProvider / setRuntimeApiKey / synchronizeCredentialState 并发互相覆盖。
      let modelsRefreshChain: Promise<void> = Promise.resolve();
      const baseModelsRefresh = runtimeInternal.models.refresh.bind(runtimeInternal.models);
      runtimeInternal.models.refresh = (refreshOptions = {}) => {
        const safeOptions = {
          ...refreshOptions,
          allowNetwork: refreshOptions.allowNetwork ?? false,
        };
        const prev = modelsRefreshChain;
        const run = prev.catch(() => undefined).then(() => baseModelsRefresh(safeOptions));
        modelsRefreshChain = run.then(() => undefined, () => undefined);
        return run;
      };
      let refreshChain: Promise<void> = Promise.resolve();
      const baseRefresh = runtime.refresh.bind(runtime);
      runtime.refresh = ((refreshOptions = {}) => {
        const safeOptions = {
          ...refreshOptions,
          allowNetwork: refreshOptions.allowNetwork ?? false,
        };
        const prev = refreshChain;
        const run = prev.catch(() => undefined).then(() => baseRefresh(safeOptions));
        refreshChain = run.then(() => undefined, () => undefined);
        return run;
      }) as ModelRuntime["refresh"];
      for (const provider of this.options.nativeProviders ?? []) runtime.registerNativeProvider(provider);
      if (this.configure) {
        await this.configure(runtime);
      } else {
        await runtime.refresh({ allowNetwork: false });
      }
      const baseStreamSimple = runtime.streamSimple.bind(runtime);
      runtime.streamSimple = this.wrapModelStreamBoundary(runtime, wrapReasoningFallback(baseStreamSimple));
      const baseStream = runtime.stream.bind(runtime);
      runtime.stream = this.wrapModelStreamBoundary(runtime, baseStream);
      return runtime;
    })();
    return this.runtimePromise;
  }

  /** 会话尚未打开时先注册桥的模型目录，之后会话复用同一扩展模块。 */
  async configureClaude(runtime: ModelRuntime, home: string, config: ClaudeCodeSettings | undefined): Promise<void> {
    // 用的是这台机器自己的 Claude Code 登录，桥的续接状态也是整个进程一份：一台服务器上的其他用户用不了
    if (currentUserContext() !== defaultUserContext) return;
    const status = config?.enabled ? await claudeStatus(home, config.executable || undefined) : undefined;
    if (!config?.enabled || !status?.found || !status.loggedIn || !status.executable) {
      this.claudeFactory = undefined;
      if (runtime.getRegisteredProviderConfig("claude-bridge") || runtime.getRegisteredNativeProvider("claude-bridge")) {
        runtime.unregisterProvider("claude-bridge");
      }
      return;
    }
    mkdirSync(this.engineDir, { recursive: true });
    writeFileSync(join(this.engineDir, "claude-bridge.json"), JSON.stringify({
      provider: { plan: config.plan, strictMcpConfig: true, autoMemoryEnabled: false, systemPromptPreset: "claude_code", pathToClaudeCodeExecutable: status.executable },
      askClaude: { enabled: false },
    }, null, 2) + "\n", { mode: 0o600 });
    const path = new URL("../../vendor/claude-bridge/src/index.ts", import.meta.url).href;
    const factory = (await import(path)).default as ExtensionFactory;
    // 桥只在进程里第一次加载时当场注册模型，之后的加载留到 session_start 才决定；Hob 每次改服务商都重新加载它，
    // 所以先清掉这个进程级标记，和上游 /reload 清标记是同一条路。会话和续接状态存在别的进程级表里，新实例照样接得上。
    (globalThis as Record<symbol, unknown>)[Symbol.for("claude-bridge:activeStreamSimple")] = undefined;
    const loader = new DefaultResourceLoader({
      cwd: home, agentDir: this.engineDir, settingsManager: SettingsManager.inMemory(),
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [factory],
    });
    await loader.reload();
    const loaded = loader.getExtensions();
    if (loaded.errors.length) throw new Error(`Claude Code 扩展加载失败：${loaded.errors[0].error}`);
    const registration = loaded.runtime.pendingProviderRegistrations.find((entry) => entry.name === "claude-bridge");
    if (!registration) throw new Error("Claude Code 扩展未注册模型。");
    runtime.registerProvider(registration.name, registration.config);
    this.claudeFactory = factory;
  }

  /** 通用外部技能发现入口：委托给具备 skillsCapability 的记忆提供者。 */
  async discoverExternalSkills(provider: MemoryProvider): Promise<string[]> {
    const capability = this.memory.activeSkillsCapability(provider);
    if (!capability) return [];
    return capability.discoverPaths(this);
  }

  /** 兼容既有测试与调用方：委托记忆提供者发现外部技能目录。 */
  async discoverLoreSkills(): Promise<void> {
    await this.discoverExternalSkills("lore");
  }

  async model(ref: string): Promise<Model<any>> {
    const runtime = await this.runtime();
    const slash = ref.indexOf("/");
    const provider = slash === -1 ? "" : ref.slice(0, slash);
    const id = slash === -1 ? ref : ref.slice(slash + 1);
    // 选着的共用模型被管理员撤掉了：用现在的第一个，和 ModelCatalog.current 一样
    const given = provider === SHARED_PROVIDER || !ownKeysOf(this.home);
    const model = provider ? runtime.getModel(provider, id) ?? (given ? runtime.getModels(SHARED_PROVIDER)[0] : undefined) : undefined;
    if (!model && given) throw plainError(noModelNote(this.home));
    if (!model) throw new Error(`无法使用模型 ${ref}：该模型的服务商已删除或未配置 Key。`);
    return model;
  }

  /**
   * 会话用的资源：只加载当前记忆提供者的那个捆绑插件。
   * 别的工具装的扩展、技能、提示词、主题一份都不加载（`noExtensions` 只放我们给的路径）。
   */
  private async resourceLoader(
    options: OpenSessionOptions,
    settingsManager: SettingsManager,
    compactionExtension?: ExtensionFactory,
  ): Promise<ResourceLoader> {
    const provider = options.memory ?? "off";
    const adapter = this.memory.get(provider);
    const home = this.home;
    const extSpec = adapter?.getExtensionSpec?.(home);
    const skillsCap = adapter?.skillsCapability;
    if (extSpec?.env) {
      for (const [key, value] of Object.entries(extSpec.env)) process.env[key] = value;
    }
    const base = new DefaultResourceLoader({
      cwd: options.cwd,
      agentDir: this.engineDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      additionalExtensionPaths: extSpec ? [extSpec.path] : [],
      // 按需工具通过 tool_search 加载，连接由 Hob 的插件宿主管理。
      extensionFactories: [
        ...(this.claudeFactory ? [this.claudeFactory] : []),
        ...(options.toolSearch ? [createToolSearchExtension()] : []),
        ...(options.hooks ? [options.hooks.before] : []),
        ...(options.spillDir ? [((pi) => {
          const SPILL_EXEMPT_TOOLS = new Set(["read", READ_TOOL_OUTPUT_TOOL_NAME, "show_assistant", "show_webhook", "create_webhook", "update_webhook"]);
          pi.on("tool_result", async (event) => {
            if (SPILL_EXEMPT_TOOLS.has(event.toolName)) return;
            const full = event.content.filter((block) => block.type === "text").map((block) => block.text).join("");
            if (full.length <= SPILL_PREVIEW_CHARS) return;
            const file = spillFilePath(options.spillDir!, event.toolCallId);
            try {
              mkdirSync(dirname(file), { recursive: true });
              writeFileSync(file, full);
            } catch (error) {
              console.error(`工具结果落盘失败：${file}`, error);
              return;
            }
            let first = true;
            const content = event.content.flatMap<(typeof event.content)[number]>((block) => {
              if (block.type !== "text") return [block];
              if (!first) return [];
              first = false;
              return [{ type: "text" as const, text: `${full.slice(0, SPILL_PREVIEW_CHARS)}${formatSpillTrailer(full.length, file)}` }];
            });
            return { content };
          });
        }) satisfies ExtensionFactory] : []),
        ...(options.hooks ? [options.hooks.after] : []),
        ...(options.turnProgressFact ? [turnProgressFactExtension(options.turnProgressFact, this.memory)] : []),
        ...(compactionExtension ? [compactionExtension] : []),
      ],
      extensionsOverride: (result) => this.memory.filterExtensions(result, provider, home),
    });
    await base.reload();
    // 系统提示词仍由我们每轮现读（DefaultResourceLoader 的提示词只在 reload 时算一次）
    return {
      ...emptyLoader(options.systemPrompt, options.agentsFiles),
      getExtensions: () => base.getExtensions(),
      getSkills: () => {
        if (!options.skills) return { skills: [], diagnostics: [] };
        const discovered = base.getSkills();
        const assistant = options.skills.filter((skill) => skill.sourceInfo.source === "assistant");
        const own = options.skills.filter((skill) => skill.sourceInfo.source === "hob");
        const common = options.skills.filter((skill) => skill.sourceInfo.source !== "assistant" && skill.sourceInfo.source !== "hob");
        const seen = new Set<string>();
        const skills = [...assistant, ...own, ...discovered.skills, ...common].filter((skill) => {
          if (skillsCap && discovered.skills.includes(skill) && options.disabledSkills?.includes(`${skillsCap.sourceTag}:${skill.name}`)) return false;
          if (seen.has(skill.name)) return false;
          seen.add(skill.name);
          return true;
        });
        return { skills, diagnostics: discovered.diagnostics };
      },
      extendResources: (paths) => {
        if (!skillsCap) return;
        this.setExternalSkillPaths(skillsCap.sourceTag, (paths.skillPaths ?? []).map((entry) => entry.path));
        base.extendResources({ skillPaths: paths.skillPaths });
      },
    };
  }

  async open(options: OpenSessionOptions): Promise<OpenedSession> {
    const model = await this.model(options.model);
    const manager = options.sessionManager ?? options.log.open(options.cwd);
    const compactionOptions: CompactionGuardOptions = {
      ...(this.options.compaction ?? {}),
      ...(options.compaction ?? {}),
    };
    const pruneOptions: ContextPruneOptions = {
      ...compactionOptions,
      ...(this.options.prune ?? {}),
      ...(options.prune ?? {}),
      ...(options.spillDir ? { spillDir: options.spillDir } : {}),
    };
    const settingsManager = SettingsManager.inMemory({ cacheWarming: "streaming", compaction: { enabled: true }, retry: { enabled: true, ...(this.options.retry ?? {}) } });
    applyCompactionPolicyToSettings(settingsManager, compactionOptions, options.compactionMode);
    const compactionGuard = new CompactionGuard(compactionOptions);
    compactionGuard.restoreFromEntries(manager.getEntries(), modelKeyOf(model));
    const pruneController = new ContextPruneController(pruneOptions);
    pruneController.restoreFromEntries(manager.getBranch(), modelKeyOf(model));
    let activeSession: AgentSession | undefined;
    let initialToolNames = new Set<string>();
    const compactionExtension = createCompactionExtension({
      guard: compactionGuard,
      pruneController,
      getStreamFn: () => activeSession?.agent.streamFunction,
      getRetrySettings: () => settingsManager.getRetrySettings(),
      getKnownSecrets: (providerId) => this.collectSecretsForRequest(providerId),
      getAvailableTools: () =>
        activeSession
          ? new Set(activeSession.agent.state.tools.map((tool) => tool.name))
          : initialToolNames,
      ...(options.spillDir ? { spillDir: options.spillDir } : {}),
      sessionManager: manager,
      refreshContext: () => {
        if (activeSession) {
          activeSession.agent.state.messages = manager.buildSessionProjection().messages;
        }
      },
      ...(options.isSessionClosed ? { isSessionClosed: options.isSessionClosed } : {}),
      ...(options.onBeforeCompact ? { onBeforeCompact: options.onBeforeCompact } : {}),
      ...(options.resolveSummaryModel ? { resolveSummaryModel: options.resolveSummaryModel } : {}),
      ...(options.compactionMode ? { getCompactionMode: options.compactionMode } : {}),
      ...(options.getTimezone ? { getTimezone: options.getTimezone } : {}),
    });
    const resourceLoader = await this.resourceLoader(options, settingsManager, compactionExtension);
    const provider = options.memory ?? "off";
    const adapter = this.memory.get(provider);
    const extSpec = adapter?.getExtensionSpec?.(this.home);
    const memoryTools = this.memory.allowedToolPatterns(provider);
    const includeReadToolOutput =
      options.tools.includes(READ_TOOL_OUTPUT_TOOL_NAME) &&
      !(options.customTools ?? []).some((tool) => tool.name === READ_TOOL_OUTPUT_TOOL_NAME);
    const sandbox = sandboxFor(this.home);
    const localTools = [
      // 容器模式下 bash 一定要换掉：引擎自带的那个在 Hob 本机跑
      ...(sandbox.kind === "container"
        ? options.tools.includes("bash") ? [sandboxBashTool(sandbox, options.cwd, options.bashSpawnHook)] : []
        : options.bashSpawnHook ? [createBashTool(options.cwd, { spawnHook: options.bashSpawnHook })] : []),
      ...(sandbox.kind === "container"
        ? sandboxFileTools(sandbox, options.cwd, options.tools.filter((name) => !options.customTools?.some((tool) => tool.name === name)), options.writeGuard)
        : options.writeGuard ? protectedFileTools(options.cwd, options.writeGuard.home, options.writeGuard.roots) : []),
      ...(includeReadToolOutput ? [createReadToolOutputTool(manager, { spillDir: options.spillDir })] : []),
      ...strictTools(options.customTools ?? []),
    ];
    const copies = Boolean(options.computers) && options.tools.includes("bash") && options.tools.includes("write");
    const customTools = options.computers
      ? [...computerTools(localTools, options.tools, options.cwd, options.computers), ...(copies ? [copyFilesTool(options.computers, sandbox, options.cwd, options.writeGuard)] : [])]
      : localTools;
    initialToolNames = new Set<string>(customTools.map((tool) => tool.name));
    // 本轮里每个失败调用的记录（工具名 + 清理后的参数）；新的一轮从零计
    const repeatFailures: RepeatFailureLog = new Map();
    const { session } = await createAgentSession({
      cwd: options.cwd,
      agentDir: this.engineDir,
      model,
      thinkingLevel: options.thinking,
      modelRuntime: await this.runtime(),
      resourceLoader,
      sessionManager: manager,
      settingsManager,
      tools: [...options.tools, ...memoryTools, ...(copies ? ["copy_files"] : [])],
      customTools: toolFailureText(customTools),
    });
    activeSession = session;
    session.subscribe((event) => {
      if (event.type === "agent_start") repeatFailures.clear();
    });
    const stall = options.stall;
    const agentState = session.agent.state;
    const descriptor = Object.getOwnPropertyDescriptor(agentState, "tools")!;
    Object.defineProperty(agentState, "tools", {
      ...descriptor,
      set(tools) {
        const cleaned = stripEmptyToolArgs(tools);
        const limited = stall ? limitToolCalls(cleaned, stall.milliseconds) : cleaned;
        descriptor.set!.call(agentState, repeatFailureGuard(limited, repeatFailures));
      },
    });
    agentState.tools = agentState.tools;
    const originalStream = session.agent.streamFunction;
    const retryStream = options.stall ? retryStalledModel(originalStream, options.stall.milliseconds, options.stall.onRetry) : originalStream;
    session.agent.streamFunction = (reqModel, context, request) => {
      if (request?.sessionId === session.agent.sessionId) {
        return retryStream(reqModel, context, request);
      }
      // 压缩与分支摘要不沿用会话的思考档，避免思考占用模型输出上限导致摘要写不完。
      const cleanRequest = session.isCompacting && request?.reasoning !== undefined
        ? { ...request, reasoning: undefined }
        : request;
      return originalStream(reqModel, context, cleanRequest);
    };
    // 保留 SDK 对运行时鉴权的标记：压缩摘要不应预解析凭据再传回同一运行时。
    // 1.5.2–1.10.0 的公开入口仍未导出这个标记函数，只能使用固定版本的内部文件。
    const sdkPackage = requireFromHere.resolve.paths("@earendil-works/pi-coding-agent")?.map(path => join(path, "@earendil-works/pi-coding-agent/package.json")).find(existsSync);
    if (!sdkPackage) throw new Error("找不到引擎包。");
    const { markRuntimeStreamFunction } = await import(pathToFileURL(join(dirname(sdkPackage), "dist/core/agent-session.js")).href);
    markRuntimeStreamFunction(session.agent.streamFunction, await this.runtime());
    // resources_discover 由 bindExtensions 触发；需要扩展绑定的记忆插件与按需工具走统一入口
    if (extSpec?.bindExtensions) {
      adapter?.skillsCapability?.clearCachedPaths(this);
      await session.bindExtensions({ mode: "print" });
    } else if (options.toolSearch || this.claudeFactory) {
      await session.bindExtensions({ mode: "print" });
    }
    // SDK 的 tools 同时决定注册白名单和初始激活集；deferred 工具要留在注册表里，
    // 但不能随白名单直接声明。搜索后 pi 仍允许按原名激活这些普通工具。
    const deferred = new Set((options.customTools ?? []).filter(tool => tool.exposure === "deferred").map(tool => tool.name));
    if (deferred.size) session.setActiveToolsByName(session.getActiveToolNames().filter(name => !deferred.has(name)));
    return { session, manager, compactionGuard, pruneController };
  }
}
