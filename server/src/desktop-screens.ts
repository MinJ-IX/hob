import { randomInt } from "node:crypto";
import type {
  DesktopLoginIsolation,
  DesktopScreen,
  DesktopScreenKind,
  DesktopScreenMeta,
  DesktopScreenOwner,
  DesktopScreenProxyInfo,
  DesktopScreenProxySource,
  Iso,
  Job,
  Place,
} from "../../shared/types.ts";
import { userDb } from "./db.ts";
import { DesktopHttpError } from "./desktop.ts";
import {
  buildRuntimeProxyUrl,
  deleteScreenProxySecret,
  DESKTOP_LOCALE_CAPABILITY,
  DESKTOP_PROXY_CAPABILITY,
  hasProxyCredentials,
  normalizeDesktopLang,
  normalizeDesktopTimezone,
  normalizeProxyPresetId,
  proxyPresetSecretKey,
  readProxyCredentials,
  remoteProxyMetaEqual,
  sanitizeDesktopScreenProxyInfo,
  screenProxySecretKey,
  toRemoteDesktopProxyMeta,
  UPGRADE_DESKTOP_LOCALE_ERROR,
  UPGRADE_DESKTOP_PROXY_ERROR,
  writeProxyCredentials,
  type DesktopProxyCredentials,
  type ProxyRedactInput,
  type RemoteDesktopProxyMeta,
} from "./desktop-proxy.ts";
import {
  activeDesktopScreenConnections,
  clearFilledSecrets,
  desktopProfile,
  desktopScreenUsers,
  type DesktopToolSession,
} from "./desktop-tools.ts";
import { clearLoginScreenCache } from "./login.ts";
import { needsDesktopUpdate } from "./desktop-version.ts";
import { placeOf, sessionKey } from "./place.ts";
import type { HobRuntime } from "./runtime.ts";

export const SCREEN_ID_RE = /^[a-z0-9-]{1,64}$/;
export const MULTI_SCREEN_CAPABILITIES = ["screen-delete", "screen-isolation", "screen-ephemeral"] as const;
export const DESKTOP_KEEP_RUNNING_CAPABILITY = "screen-keep-running";
export const DESKTOP_DEFAULT_PROXY_CAPABILITY = "screen-default-proxy";
export const DESKTOP_PROMOTE_CAPABILITY = "screen-promote";
export const UPGRADE_DESKTOP_IMAGE_ERROR = "当前云桌面镜像版本不支持多屏幕或独立登录，请升级 hob-desktop 镜像。";
export const PROXY_REQUIRES_ISOLATION_ERROR = "共享登录屏不能配置本屏独立代理；如需让主屏或共享登录屏走代理，请在「设置 → 云桌面」修改默认出口代理。";
export const UPGRADE_DESKTOP_KEEP_RUNNING_ERROR = "当前云桌面镜像版本不支持屏幕保持运行，请升级 hob-desktop 镜像。";
export const UPGRADE_DESKTOP_DEFAULT_PROXY_ERROR = "当前云桌面镜像版本不支持云桌面默认出口代理，请升级 hob-desktop 镜像。";
export const UPGRADE_DESKTOP_PROMOTE_ERROR = "当前云桌面镜像版本不支持将临时屏幕转为长期屏幕，请升级 hob-desktop 镜像。";

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const ORPHAN_EPHEMERAL_STALE_MS = 5 * 60_000;
const LIVE_JOB_STATUSES = new Set<Job["status"]>(["queued", "running", "waiting"]);

export class DesktopScreenError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DesktopScreenError";
  }
}

export interface StoredDesktopScreen {
  id: string;
  assistantId: string;
  /** primary 仅在 status="deleting" 时作为归档助手主屏的 tombstone 出现 */
  kind: DesktopScreenKind;
  name?: string;
  purpose?: string;
  loginIsolation: DesktopLoginIsolation;
  owner?: DesktopScreenOwner;
  /** 预留多 desktopd 实例池扩展点，当前缺省 */
  instanceId?: string;
  /** 仅保存脱敏代理元信息，永不含用户名与密码 */
  proxy?: DesktopScreenProxyInfo;
  proxySource?: DesktopScreenProxySource;
  timezone?: string;
  lang?: string;
  status: "active" | "deleting";
  createdAt: Iso;
  deletingSince?: Iso;
  /** 归档助手等强制清理路径落盘 tombstone 时标记，重连补删时附带 ?force=1 */
  forceDelete?: boolean;
}

const SCREENS = "system/desktop-screens.json";

interface DesktopScreensFile {
  version: 1;
  screens: StoredDesktopScreen[];
  sessionBindings: Record<string, string>;
  keepRunning?: Record<string, boolean>;
}

export interface CreateDesktopScreenInput {
  assistantId: string;
  kind: "named" | "ephemeral";
  name?: string;
  purpose?: string;
  loginIsolation?: DesktopLoginIsolation;
  /** 引用「设置 → 云桌面」中的命名代理预设 ID（与 proxy 二选一） */
  proxyPresetId?: string;
  /** 脱敏后的代理信息（与 proxyPresetId 二选一） */
  proxy?: DesktopScreenProxyInfo;
  /** 未指定代理时跟随默认，或显式选择直连 */
  proxySource?: DesktopScreenProxySource;
  /** 仅受保护 HTTP 路径可选传入（工具层禁止），用于 named 屏单屏独立认证代理 */
  proxyCredentials?: DesktopProxyCredentials;
  timezone?: string;
  lang?: string;
  owner?: DesktopScreenOwner;
  instanceId?: string;
}

export interface PromoteDesktopScreenInput {
  name: string;
  purpose?: string | null;
  assistantId?: string;
}

export interface UpdateDesktopScreenPatch {
  name?: string;
  purpose?: string | null;
  /** 传预设 ID 切换到该预设；传 null 清除代理；省略保持不变 */
  proxyPresetId?: string | null;
  /** 传脱敏代理对象切换为直接代理；传 null 清除代理；省略保持不变 */
  proxy?: DesktopScreenProxyInfo | null;
  /** 设为 default 跟随默认出口，设为 direct 明确直连 */
  proxySource?: DesktopScreenProxySource;
  /** 仅受保护 HTTP 路径可选传入，用于 named 屏独立认证代理凭据 */
  proxyCredentials?: DesktopProxyCredentials | null;
  /** 传 IANA 时区覆盖；传 null 清除回退全局；省略保持不变 */
  timezone?: string | null;
  /** 传 BCP 47 语言标签；传 null 清除回退默认；省略保持不变 */
  lang?: string | null;
}

export interface UpdateDesktopScreenOptions {
  signal?: AbortSignal;
}

export interface UpdateDesktopScreenResult {
  meta: DesktopScreenMeta;
  envChanged: boolean;
  restarted: boolean;
  effectiveTiming: "immediate_restarted" | "next_start" | "immediate_metadata";
  restartError?: string;
}

export interface ProxyPresetReferenceSummary {
  screens: DesktopScreenMeta[];
  jobs: Job[];
}

export interface DeleteDesktopScreenOptions {
  /** 仅限 cleanupAssistant 归档助手时允许删除主屏 */
  allowPrimary?: boolean;
  /** 允许释放当前操作者自己的接管锁（UI 删除自己正在接管的屏幕时传入） */
  allowReleaseClient?: string;
  /** 内部清理路径（归档助手等）跳过常规占用与能力拒绝 */
  force?: boolean;
  /** 仅对 ephemeral 临时屏生效：在通过全部占用/接管/登录卡校验后，允许级联停止并清理该屏的一次性托管应用（严禁放宽主屏与长期屏保护） */
  allowStopEphemeralApps?: boolean;
  /** 忽略指定任务自身（任务结束自动销毁自有临时屏时使用） */
  ignoreJobId?: string;
  /** 忽略指定会话自身（会话主动关闭自己当前所在屏前的预检使用） */
  ignoreSession?: DesktopToolSession;
}

export interface DeleteDesktopScreenResult {
  deleted: true;
  remoteDeleted: boolean;
}

export interface DesktopFileLimits {
  maxFileBytes: number;
  maxScreenFilesBytes: number;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function charLength(value: string): number {
  return [...value].length;
}

function trimTitle(value: string): string {
  return [...value.replace(/[\r\n]+/g, " ").trim()].slice(0, 64).join("");
}

function toMeta(
  record: StoredDesktopScreen,
  resolvedProxy?: DesktopScreenProxyInfo,
  keepRunning = false,
): DesktopScreenMeta {
  const proxy = resolvedProxy ?? (record.proxy ? { ...record.proxy } : undefined);
  return {
    id: record.id,
    assistantId: record.assistantId,
    kind: record.kind,
    ...(record.name !== undefined ? { name: record.name } : {}),
    ...(record.purpose !== undefined ? { purpose: record.purpose } : {}),
    loginIsolation: record.loginIsolation,
    ...(keepRunning && record.kind !== "ephemeral" ? { keepRunning: true } : {}),
    ...(record.owner !== undefined ? { owner: cloneOwner(record.owner) } : {}),
    ...(record.instanceId !== undefined ? { instanceId: record.instanceId } : {}),
    ...(record.proxySource !== undefined ? { proxySource: record.proxySource } : {}),
    ...(proxy !== undefined ? { proxy } : {}),
    ...(record.timezone !== undefined ? { timezone: record.timezone } : {}),
    ...(record.lang !== undefined ? { lang: record.lang } : {}),
    createdAt: record.createdAt,
  };
}

function cloneOwner(owner: DesktopScreenOwner): DesktopScreenOwner {
  if (owner.kind === "job") {
    return { kind: "job", jobId: owner.jobId, ...(owner.title ? { title: owner.title } : {}) };
  }
  return {
    kind: "session",
    sessionKey: owner.sessionKey,
    place: {
      ...(owner.place.groupId ? { groupId: owner.place.groupId } : {}),
      ...(owner.place.topicId ? { topicId: owner.place.topicId } : {}),
    },
  };
}

function isValidStoredOwner(raw: unknown): raw is DesktopScreenOwner {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  if (obj.kind === "job") {
    return typeof obj.jobId === "string" && obj.jobId.length > 0 && (obj.title === undefined || typeof obj.title === "string");
  }
  if (obj.kind === "session") {
    if (typeof obj.sessionKey !== "string" || !obj.sessionKey || !obj.place || typeof obj.place !== "object") return false;
    const place = obj.place as Record<string, unknown>;
    return (place.groupId === undefined || typeof place.groupId === "string")
      && (place.topicId === undefined || typeof place.topicId === "string");
  }
  return false;
}

function isValidStoredScreen(raw: unknown): raw is StoredDesktopScreen {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== "string" || !SCREEN_ID_RE.test(obj.id)) return false;
  if (typeof obj.assistantId !== "string" || !obj.assistantId) return false;
  if (obj.kind !== "primary" && obj.kind !== "named" && obj.kind !== "ephemeral") return false;
  if (obj.loginIsolation !== "shared" && obj.loginIsolation !== "isolated") return false;
  if (obj.status !== "active" && obj.status !== "deleting") return false;
  if (obj.kind === "primary" && obj.status !== "deleting") return false;
  if (typeof obj.createdAt !== "string" || !obj.createdAt) return false;
  if (obj.name !== undefined && typeof obj.name !== "string") return false;
  if (obj.purpose !== undefined && typeof obj.purpose !== "string") return false;
  if (obj.instanceId !== undefined && typeof obj.instanceId !== "string") return false;
  if (obj.deletingSince !== undefined && typeof obj.deletingSince !== "string") return false;
  if (obj.forceDelete !== undefined && typeof obj.forceDelete !== "boolean") return false;
  if (obj.owner !== undefined && !isValidStoredOwner(obj.owner)) return false;
  if (obj.timezone !== undefined) {
    try { normalizeDesktopTimezone(obj.timezone); } catch { return false; }
  }
  if (obj.lang !== undefined) {
    try { normalizeDesktopLang(obj.lang); } catch { return false; }
  }
  if (obj.proxy !== undefined) {
    try { sanitizeDesktopScreenProxyInfo(obj.proxy); } catch { return false; }
  }
  return true;
}

function compareCreated(a: StoredDesktopScreen, b: StoredDesktopScreen): number {
  return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

function activityMs(screen: DesktopScreen): number {
  if (!screen.lastActiveAt) return 0;
  const parsed = Date.parse(screen.lastActiveAt);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Hob 云桌面屏幕元数据唯一真相源：
 * - 为每个活跃助手隐式派生 primary 主屏（不落盘冗余）；
 * - 持久化管理 named / ephemeral 扩展屏、会话绑定与待补删 tombstone；
 * - 负责能力探测、配额护栏、429 空闲屏 LRU 休眠让位、重启恢复与归档清理。
 */
export class DesktopScreenManager {
  private readonly screens = new Map<string, StoredDesktopScreen>();
  /** 仅持久化长期屏（named）绑定；临时屏绑定仅存内存 */
  private readonly sessionBindings = new Map<string, string>();
  private readonly ephemeralSessionBindings = new Map<string, string>();
  /** 开启了「保持运行」的主屏/长期屏 ID 集合（持久化在 desktop-screens.json） */
  private readonly keepRunningScreens = new Set<string>();
  /** 按屏幕 ID 串行化 keepRunning 写请求，避免并发乱序 */
  private readonly keepRunningLocks = new Map<string, Promise<unknown>>();
  private readonly keepRunningVersion = new Map<string, number>();
  /** 按屏幕 ID 串行化 promote 请求，防止并发转正或竞态 */
  private readonly promoteLocks = new Map<string, Promise<unknown>>();
  private healthLoaded = false;
  private _capabilities?: string[];
  private _maxScreens?: number;
  private _fileLimits?: DesktopFileLimits;
  private _desktopVersion?: string;
  private _desktopNeedsUpdate?: boolean;
  private reconcileInFlight?: Promise<void>;
  private pendingReconcileScreens?: DesktopScreen[];
  private reconcileQueued = false;

  constructor(
    private readonly runtime: HobRuntime,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    this.load();
  }

  private load(): void {
    try {
      const parsed = userDb(this.runtime.home).read<Partial<DesktopScreensFile> | undefined>(SCREENS, undefined);
      if (parsed?.version !== 1) return;
      if (Array.isArray(parsed.screens)) {
        for (const item of parsed.screens) {
          if (isValidStoredScreen(item)) {
            this.screens.set(item.id, {
              ...item,
              ...(item.owner ? { owner: cloneOwner(item.owner) } : {}),
              ...(item.proxy ? { proxy: sanitizeDesktopScreenProxyInfo(item.proxy) } : {}),
              ...(item.timezone !== undefined ? { timezone: normalizeDesktopTimezone(item.timezone) } : {}),
              ...(item.lang !== undefined ? { lang: normalizeDesktopLang(item.lang) } : {}),
            });
          }
        }
      }
      if (parsed.sessionBindings && typeof parsed.sessionBindings === "object") {
        for (const [key, value] of Object.entries(parsed.sessionBindings)) {
          if (typeof key === "string" && key && typeof value === "string" && SCREEN_ID_RE.test(value)) {
            this.sessionBindings.set(key, value);
          }
        }
      }
      if (parsed.keepRunning && typeof parsed.keepRunning === "object" && !Array.isArray(parsed.keepRunning)) {
        for (const [screenId, enabled] of Object.entries(parsed.keepRunning)) {
          if (SCREEN_ID_RE.test(screenId) && enabled === true) {
            const stored = this.screens.get(screenId);
            if (!stored || stored.kind !== "ephemeral") {
              this.keepRunningScreens.add(screenId);
            }
          }
        }
      }
    } catch (error) {
      console.error("读取云桌面屏幕注册表失败：", error instanceof Error ? error.message : String(error));
    }
  }

  private save(): void {
    const data: DesktopScreensFile = {
      version: 1,
      screens: [...this.screens.values()],
      sessionBindings: Object.fromEntries(this.sessionBindings.entries()),
      ...(this.keepRunningScreens.size > 0
        ? { keepRunning: Object.fromEntries([...this.keepRunningScreens].sort().map((id) => [id, true])) }
        : {}),
    };
    userDb(this.runtime.home).write(SCREENS, data);
  }

  private isDesktopConfigured(): boolean {
    const view = this.runtime.desktop.view();
    return Boolean(view.enabled && view.url && view.tokenConfigured);
  }

  private defaultProxyMeta(): DesktopScreenProxyInfo | undefined {
    const preset = this.runtime.desktop.defaultProxyPreset();
    return preset ? {
      protocol: preset.protocol,
      host: preset.host,
      port: preset.port,
      hasAuth: preset.hasAuth,
      presetId: preset.id,
      presetName: preset.name,
    } : undefined;
  }

  private proxySourceOf(meta: Pick<DesktopScreenMeta, "proxy" | "proxySource">): DesktopScreenProxySource {
    if (meta.proxySource === "default") return this.defaultProxyConfigured() ? "default" : "direct";
    return meta.proxySource ?? (meta.proxy ? "screen" : (this.defaultProxyConfigured() ? "default" : "direct"));
  }

  private defaultProxyConfigured(): boolean {
    return Boolean(this.runtime.desktop.defaultProxyPresetId());
  }

  private primaryMeta(assistantId: string): DesktopScreenMeta {
    const id = this.primaryScreenId(assistantId);
    return {
      id,
      assistantId,
      kind: "primary",
      loginIsolation: "shared",
      proxySource: this.defaultProxyConfigured() ? "default" : "direct",
      ...(this.defaultProxyMeta() ? { proxy: this.defaultProxyMeta() } : {}),
      ...(this.keepRunningScreens.has(id) ? { keepRunning: true } : {}),
    };
  }

  /** 沿用既有 desktopProfile(assistantId) 规则，保证单屏零迁移。 */
  primaryScreenId(assistantId: string): string {
    return desktopProfile(assistantId);
  }

  private resolveLiveProxyInfo(proxy: DesktopScreenProxyInfo | undefined): DesktopScreenProxyInfo | undefined {
    if (!proxy) return undefined;
    if (proxy.presetId) {
      const livePreset = this.runtime.desktop?.proxyPreset?.(proxy.presetId);
      if (livePreset) {
        return {
          protocol: livePreset.protocol,
          host: livePreset.host,
          port: livePreset.port,
          hasAuth: livePreset.hasAuth,
          presetId: livePreset.id,
          presetName: livePreset.name,
        };
      }
    }
    return { ...proxy };
  }

  private recordToMeta(record: StoredDesktopScreen): DesktopScreenMeta {
    const source = this.proxySourceOf(record);
    const proxy = source === "default"
      ? this.defaultProxyMeta()
      : source === "screen"
        ? this.resolveLiveProxyInfo(record.proxy)
        : undefined;
    return toMeta(
      { ...record, proxySource: source },
      proxy,
      record.kind !== "ephemeral" && this.keepRunningScreens.has(record.id),
    );
  }

  /** 全量活跃合法屏幕：隐式主屏 + 注册表中 active 的长期/临时屏。 */
  catalog(): DesktopScreenMeta[] {
    const assistants = this.runtime.store.assistants();
    const activeAssistants = new Set(assistants.map((a) => a.id));
    const primaries = assistants.map((a) => this.primaryMeta(a.id));
    const named: StoredDesktopScreen[] = [];
    const ephemeral: StoredDesktopScreen[] = [];
    for (const record of this.screens.values()) {
      if (record.status !== "active" || record.kind === "primary") continue;
      if (!activeAssistants.has(record.assistantId)) continue;
      if (record.kind === "named") named.push(record);
      else ephemeral.push(record);
    }
    named.sort(compareCreated);
    ephemeral.sort(compareCreated);
    return [...primaries, ...named.map((r) => this.recordToMeta(r)), ...ephemeral.map((r) => this.recordToMeta(r))];
  }

  /** 校验并返回单个活跃合法屏幕的元数据（deleting tombstone 或未知屏一律返回 undefined）。 */
  resolve(screenId: string): DesktopScreenMeta | undefined {
    if (!SCREEN_ID_RE.test(screenId)) return undefined;
    const stored = this.screens.get(screenId);
    if (stored && stored.kind !== "primary") {
      if (stored.status !== "active") return undefined;
      if (!this.runtime.store.assistant(stored.assistantId)) return undefined;
      return this.recordToMeta(stored);
    }
    const assistant = this.runtime.store.assistants().find((item) => this.primaryScreenId(item.id) === screenId);
    return assistant ? this.primaryMeta(assistant.id) : undefined;
  }

  /** 按「主屏 → 长期屏（创建时间）→ 临时屏（创建时间）」返回某助手名下屏幕。 */
  listForAssistant(assistantId: string): DesktopScreenMeta[] {
    if (!this.runtime.store.assistant(assistantId)) return [];
    const named: StoredDesktopScreen[] = [];
    const ephemeral: StoredDesktopScreen[] = [];
    for (const record of this.screens.values()) {
      if (record.status !== "active" || record.assistantId !== assistantId || record.kind === "primary") continue;
      if (record.kind === "named") named.push(record);
      else ephemeral.push(record);
    }
    named.sort(compareCreated);
    ephemeral.sort(compareCreated);
    return [this.primaryMeta(assistantId), ...named.map((r) => this.recordToMeta(r)), ...ephemeral.map((r) => this.recordToMeta(r))];
  }

  /** 有没有屏幕要一直开着 */
  keepsRunning(): boolean { return this.keepRunningScreens.size > 0; }

  isKeepRunning(screenId: string): boolean {
    const meta = this.resolve(screenId);
    return Boolean(meta && meta.kind !== "ephemeral" && this.keepRunningScreens.has(screenId));
  }

  /** 读取会话当前绑定的屏幕；目标不存在或归属不匹配时自动清掉失效绑定并回退主屏。 */
  sessionScreen(sessionKey: string, assistantId?: string): string {
    const inferred = assistantId ?? (sessionKey.includes("@") ? sessionKey.slice(0, sessionKey.indexOf("@")) : sessionKey);
    const fallback = inferred ? this.primaryScreenId(inferred) : "";
    const bound = this.ephemeralSessionBindings.get(sessionKey) ?? this.sessionBindings.get(sessionKey);
    if (!bound) return fallback;
    const meta = this.resolve(bound);
    const knownAssistant = inferred && this.runtime.store.assistant(inferred) ? inferred : undefined;
    if (!meta || (knownAssistant && meta.assistantId !== knownAssistant)) {
      this.ephemeralSessionBindings.delete(sessionKey);
      if (this.sessionBindings.delete(sessionKey)) this.save();
      return fallback;
    }
    return meta.id;
  }

  /** 绑定会话到某块合法屏幕：长期屏持久化，临时屏仅存内存，主屏清掉显式绑定。 */
  setSessionScreen(sessionKey: string, screenId: string): void {
    const meta = this.resolve(screenId);
    if (!meta) throw new DesktopScreenError(404, "screen_not_found", "屏幕不存在。");
    const inferred = sessionKey.includes("@") ? sessionKey.slice(0, sessionKey.indexOf("@")) : sessionKey;
    if (inferred && this.runtime.store.assistant(inferred) && meta.assistantId !== inferred) {
      throw new DesktopScreenError(400, "screen_owner_mismatch", "不能把会话绑定到其他助手的屏幕。");
    }
    if (meta.kind === "primary") {
      this.ephemeralSessionBindings.delete(sessionKey);
      if (this.sessionBindings.delete(sessionKey)) this.save();
      return;
    }
    if (meta.kind === "named") {
      this.ephemeralSessionBindings.delete(sessionKey);
      if (this.sessionBindings.get(sessionKey) !== meta.id) {
        this.sessionBindings.set(sessionKey, meta.id);
        this.save();
      }
      return;
    }
    this.ephemeralSessionBindings.set(sessionKey, meta.id);
    if (this.sessionBindings.delete(sessionKey)) this.save();
  }

  clearSessionScreen(sessionKey: string): void {
    this.ephemeralSessionBindings.delete(sessionKey);
    if (this.sessionBindings.delete(sessionKey)) this.save();
  }

  /** 同步 desktopd /api/health 返回的版本、能力集、最大并发屏幕上限与文件传输配额。 */
  updateHealth(health: { version?: unknown; capabilities?: unknown; maxScreens?: unknown; limits?: unknown }): void {
    this.healthLoaded = true;
    this._desktopVersion = typeof health.version === "string" && health.version.trim() ? health.version.trim() : undefined;
    this._desktopNeedsUpdate = needsDesktopUpdate(health.version);
    this._capabilities = Array.isArray(health.capabilities)
      ? health.capabilities.filter((item): item is string => typeof item === "string")
      : [];
    this._maxScreens = typeof health.maxScreens === "number" && Number.isFinite(health.maxScreens) && health.maxScreens > 0
      ? Math.floor(health.maxScreens)
      : undefined;
    if (health.limits && typeof health.limits === "object" && !Array.isArray(health.limits)) {
      const raw = health.limits as { maxFileBytes?: unknown; maxScreenFilesBytes?: unknown };
      const maxFileBytes = typeof raw.maxFileBytes === "number" && Number.isSafeInteger(raw.maxFileBytes) && raw.maxFileBytes > 0
        ? raw.maxFileBytes
        : undefined;
      const maxScreenFilesBytes = typeof raw.maxScreenFilesBytes === "number" && Number.isSafeInteger(raw.maxScreenFilesBytes) && raw.maxScreenFilesBytes > 0
        ? raw.maxScreenFilesBytes
        : undefined;
      this._fileLimits = maxFileBytes !== undefined && maxScreenFilesBytes !== undefined
        ? { maxFileBytes, maxScreenFilesBytes }
        : undefined;
    } else {
      this._fileLimits = undefined;
    }
  }

  resetHealth(): void {
    this.healthLoaded = false;
    this._capabilities = undefined;
    this._maxScreens = undefined;
    this._fileLimits = undefined;
    this._desktopVersion = undefined;
    this._desktopNeedsUpdate = undefined;
  }

  desktopVersionState(): { version?: string; needsUpdate?: boolean } {
    // 服务器给开的那个用哪个版本由服务器定，他自己更新不了，不提醒
    if (this.runtime.desktop.managed) return {};
    return {
      ...(this._desktopVersion !== undefined ? { version: this._desktopVersion } : {}),
      ...(this._desktopNeedsUpdate !== undefined ? { needsUpdate: this._desktopNeedsUpdate } : {}),
    };
  }

  capabilities(): string[] | undefined {
    return this._capabilities ? [...this._capabilities] : undefined;
  }

  maxScreens(): number | undefined {
    return this._maxScreens;
  }

  fileLimits(): DesktopFileLimits | undefined {
    return this._fileLimits ? { ...this._fileLimits } : undefined;
  }

  hasCapability(capability: string): boolean {
    return Boolean(this._capabilities?.includes(capability));
  }

  supportsMultiScreen(): boolean {
    return MULTI_SCREEN_CAPABILITIES.every((cap) => this.hasCapability(cap));
  }

  supportsScreenProxy(): boolean {
    return this.hasCapability(DESKTOP_PROXY_CAPABILITY);
  }

  supportsScreenLocale(): boolean {
    return this.hasCapability(DESKTOP_LOCALE_CAPABILITY);
  }

  supportsKeepRunning(): boolean {
    return this.hasCapability(DESKTOP_KEEP_RUNNING_CAPABILITY);
  }

  supportsScreenPromote(): boolean {
    return this.hasCapability(DESKTOP_PROMOTE_CAPABILITY);
  }

  /** 按所需能力集合校验 desktopd 镜像能力；缺项时明确提示升级，绝不静默降级。 */
  async ensureCapabilities(
    required: { multiScreen?: boolean; proxy?: boolean; defaultProxy?: boolean; locale?: boolean; promote?: boolean },
    signal?: AbortSignal,
  ): Promise<void> {
    if (!required.multiScreen && !required.proxy && !required.defaultProxy && !required.locale && !required.promote) return;
    if (!this.healthLoaded) {
      await this.refreshHealth(signal);
    }
    if (required.multiScreen && !this.supportsMultiScreen()) {
      throw new DesktopScreenError(409, "desktop_upgrade_required", UPGRADE_DESKTOP_IMAGE_ERROR);
    }
    if (required.proxy && !this.supportsScreenProxy()) {
      throw new DesktopScreenError(409, "desktop_upgrade_required", UPGRADE_DESKTOP_PROXY_ERROR);
    }
    if (required.defaultProxy && !this.hasCapability(DESKTOP_DEFAULT_PROXY_CAPABILITY)) {
      throw new DesktopScreenError(409, "desktop_upgrade_required", UPGRADE_DESKTOP_DEFAULT_PROXY_ERROR);
    }
    if (required.locale && !this.supportsScreenLocale()) {
      throw new DesktopScreenError(409, "desktop_upgrade_required", UPGRADE_DESKTOP_LOCALE_ERROR);
    }
    if (required.promote && !this.supportsScreenPromote()) {
      throw new DesktopScreenError(409, "desktop_upgrade_required", UPGRADE_DESKTOP_PROMOTE_ERROR);
    }
  }

  /** 校验当前 desktopd 镜像具备多屏幕与独立登录能力；能力不足时直接报错，不静默降级。 */
  async ensureMultiScreenSupported(signal?: AbortSignal): Promise<void> {
    await this.ensureCapabilities({ multiScreen: true }, signal);
  }

  /** 列出当前所有引用了指定代理预设的活跃屏幕与活跃/排队任务。 */
  findProxyPresetReferences(presetId: string): ProxyPresetReferenceSummary {
    const screens = this.catalog().filter((meta) => meta.kind !== "primary" && meta.proxy?.presetId === presetId);
    const jobs = this.runtime.store.jobs().filter(
      (job) => (LIVE_JOB_STATUSES.has(job.status) || this.runtime.jobs?.isActive(job.id))
        && job.desktop?.proxy?.presetId === presetId,
    );
    return { screens, jobs };
  }

  /** 返回当前正在运行且引用了指定代理预设的屏幕 ID 列表（用于提示需重启生效）。 */
  runningScreensForProxyPreset(presetId: string): DesktopScreenMeta[] {
    const runningIds = new Set(
      this.runtime.desktopEvents.screens.filter((screen) => screen.running).map((screen) => screen.id),
    );
    return this.catalog().filter(
      (meta) => meta.kind !== "primary" && meta.proxy?.presetId === presetId && runningIds.has(meta.id),
    );
  }

  /**
   * 为即将创建/唤醒的屏幕解析并校验代理运行时配置（严格 fail-closed，绝不静默改直连）：
   * - 预设缺失或认证凭据缺失时立即抛 409 错误；
   * - 返回仅含 4 个脱敏字段的 remoteProxy 与仅驻留内存的 runtimeProxyUrl。
   */
  resolveRuntimeProxyForMeta(meta: DesktopScreenMeta): {
    remoteProxy?: RemoteDesktopProxyMeta;
    runtimeProxyUrl?: string;
    proxySource: DesktopScreenProxySource;
    redactSecrets: ProxyRedactInput[];
  } {
    const source = this.proxySourceOf(meta);
    if (source === "direct") {
      return { proxySource: "direct", redactSecrets: [] };
    }
    let proxy = meta.proxy;
    if (source === "default") {
      const presetId = this.runtime.desktop.defaultProxyPresetId();
      const preset = presetId ? this.runtime.desktop.proxyPreset(presetId) : undefined;
      if (!preset) {
        throw new DesktopScreenError(
          409,
          "default_proxy_missing",
          `云桌面默认出口代理预设${presetId ? `「${presetId}」` : ""}不存在，已拒绝直连启动；请在「设置 → 云桌面」更换默认出口代理或选择直连。`,
        );
      }
      proxy = {
        protocol: preset.protocol,
        host: preset.host,
        port: preset.port,
        hasAuth: preset.hasAuth,
        presetId: preset.id,
        presetName: preset.name,
      };
    }
    if (!proxy) {
      throw new DesktopScreenError(409, "default_proxy_missing", "云桌面默认出口代理未配置，已拒绝直连启动；请在「设置 → 云桌面」选择直连或可用预设。");
    }
    if (meta.kind !== "primary" && source === "screen" && meta.loginIsolation !== "isolated") {
      throw new DesktopScreenError(400, "proxy_requires_isolation", PROXY_REQUIRES_ISOLATION_ERROR);
    }
    if (proxy.presetId) {
      const preset = source === "default" ? this.runtime.desktop.defaultProxyPreset() : this.runtime.desktop.proxyPreset(proxy.presetId);
      if (!preset) {
        const label = proxy.presetName ? `「${proxy.presetName}」（${proxy.presetId}）` : `「${proxy.presetId}」`;
        throw new DesktopScreenError(409, "proxy_preset_missing", `屏幕引用的出口代理预设${label}已不存在，已拒绝直连启动；请在「设置 → 云桌面」修复默认出口代理或屏幕配置。`);
      }
      const remoteProxy = toRemoteDesktopProxyMeta(preset);
      if (preset.hasAuth) {
        const creds = readProxyCredentials(this.runtime.home, proxyPresetSecretKey(preset.id));
        if (!creds) {
          throw new DesktopScreenError(409, "proxy_credentials_missing", `出口代理预设「${preset.name}」（${preset.id}）缺少认证凭据，已拒绝直连启动；请在「设置 → 云桌面」填写凭据后再试。`);
        }
        const runtimeProxyUrl = buildRuntimeProxyUrl(remoteProxy, creds);
        return { remoteProxy, runtimeProxyUrl, proxySource: source, redactSecrets: [runtimeProxyUrl, creds] };
      }
      return { remoteProxy, runtimeProxyUrl: buildRuntimeProxyUrl(remoteProxy), proxySource: source, redactSecrets: [] };
    }
    const remoteProxy = toRemoteDesktopProxyMeta(proxy);
    if (proxy.hasAuth) {
      const creds = readProxyCredentials(this.runtime.home, screenProxySecretKey(meta.id));
      if (!creds) {
        throw new DesktopScreenError(409, "proxy_credentials_missing", `屏幕 ${meta.id} 配置了需要认证的出口代理，但缺少凭据，已拒绝直连启动；请更新该屏幕代理配置。`);
      }
      const runtimeProxyUrl = buildRuntimeProxyUrl(remoteProxy, creds);
      return { remoteProxy, runtimeProxyUrl, proxySource: source, redactSecrets: [runtimeProxyUrl, creds] };
    }
    return { remoteProxy, runtimeProxyUrl: buildRuntimeProxyUrl(remoteProxy), proxySource: source, redactSecrets: [] };
  }

  /** 默认出口代理改变后，重启空闲且跟随默认的屏幕；被使用的屏幕保留到下次启动。 */
  async applyDefaultProxyChange(signal?: AbortSignal): Promise<{ restarted: string[]; deferred: string[]; errors: string[] }> {
    if (!this.isDesktopConfigured()) return { restarted: [], deferred: [], errors: [] };
    const health = await this.refreshHealth(signal);
    const users = desktopScreenUsers(this.runtime);
    const restarted: string[] = [];
    const deferred: string[] = [];
    const errors: string[] = [];
    for (const meta of this.catalog()) {
      if (this.proxySourceOf(meta) !== "default") continue;
      const live = (health.screens ?? this.runtime.desktopEvents.screens).find((screen) => screen.id === meta.id);
      if (!live?.running) continue;
      const busy = (live.viewers ?? 0) > 0
        || this.hasActiveJobOnScreen(meta.id)
        || activeDesktopScreenConnections(this.runtime, meta.id).length > 0
        || this.runtime.desktopControl.state("", meta.id).taken
        || this.hasPendingLoginApproval(meta.id)
        || (live.managedAppsRunning ?? 0) > 0
        || (users[meta.id]?.length ?? 0) > 0;
      if (busy) {
        deferred.push(meta.id);
        continue;
      }
      try {
        await this.runtime.desktop.request(`/api/screens/${encodeURIComponent(meta.id)}/stop`, { method: "POST", signal });
        await this.ensureScreenReady(meta.id, live.browserRunning ? "browser" : "screen", signal);
        restarted.push(meta.id);
      } catch (error) {
        errors.push(`${meta.id}：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { restarted, deferred, errors };
  }

  /** 是否已完成至少一次健康探测（用于工具展示镜像能力状态）。 */
  isHealthLoaded(): boolean {
    return this.healthLoaded;
  }

  /** 返回当前多屏逻辑配额上限。 */
  screenQuotas() {
    return this.quotas();
  }

  private async withKeepRunningLock<T>(screenId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.keepRunningLocks.get(screenId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    const tracked = run.then(() => undefined, () => undefined);
    this.keepRunningLocks.set(screenId, tracked);
    try {
      return await run;
    } finally {
      if (this.keepRunningLocks.get(screenId) === tracked) {
        this.keepRunningLocks.delete(screenId);
      }
    }
  }

  private keepRunningPayload(meta: DesktopScreenMeta, keepRunning: boolean): Record<string, unknown> {
    const remoteProxy = meta.proxy && this.supportsScreenProxy() ? toRemoteDesktopProxyMeta(meta.proxy) : undefined;
    return {
      keepRunning,
      isolated: meta.loginIsolation === "isolated",
      ephemeral: false,
      title: this.screenTitle(meta),
      ...(this.supportsScreenLocale() && meta.timezone !== undefined ? { timezone: meta.timezone } : {}),
      ...(this.supportsScreenLocale() && meta.lang !== undefined ? { lang: meta.lang } : {}),
      ...(remoteProxy ? { proxy: remoteProxy } : {}),
    };
  }

  /**
   * 为主屏或长期屏设置「保持运行」状态：
   * - 临时屏严格拒绝开启/修改；
   * - 旧镜像缺少 screen-keep-running 能力时返回明确 409 升级提示；
   * - 同屏写请求严格串行化，先同步落盘 desktopd 成功后再写入 Hob 注册表并广播。
   */
  async setScreenKeepRunning(
    screenId: string,
    keepRunning: boolean,
    signal?: AbortSignal,
  ): Promise<{ screenId: string; keepRunning: boolean }> {
    if (!SCREEN_ID_RE.test(screenId)) {
      throw new DesktopScreenError(400, "bad_screen_id", "屏幕 id 无效。");
    }
    if (typeof keepRunning !== "boolean") {
      throw new DesktopScreenError(400, "bad_request", "keepRunning 须为布尔值。");
    }
    return await this.withKeepRunningLock(screenId, async () => {
      signal?.throwIfAborted();
      const meta = this.resolve(screenId);
      if (!meta) {
        throw new DesktopScreenError(404, "screen_not_found", "屏幕不存在。");
      }
      if (meta.kind === "ephemeral") {
        throw new DesktopScreenError(409, "ephemeral_keep_running_forbidden", "临时屏幕不允许开启保持运行。");
      }
      if (!this.isDesktopConfigured()) {
        throw new DesktopScreenError(409, "desktop_not_configured", "云桌面尚未启用或未配置。");
      }
      const reqSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
        : AbortSignal.timeout(15_000);
      if (!this.healthLoaded) {
        await this.refreshHealth(reqSignal);
      }
      if (!this.supportsKeepRunning()) {
        throw new DesktopScreenError(409, "desktop_upgrade_required", UPGRADE_DESKTOP_KEEP_RUNNING_ERROR);
      }

      await this.runtime.desktop.request(`/api/screens/${encodeURIComponent(screenId)}/keep-running`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(this.keepRunningPayload(meta, keepRunning)),
        signal: reqSignal,
      });

      // 远端成功后复检本地是否刚被并发删除，防止写入僵尸状态
      const afterMeta = this.resolve(screenId);
      if (!afterMeta || afterMeta.kind === "ephemeral") {
        throw new DesktopScreenError(404, "screen_not_found", "屏幕不存在。");
      }

      this.keepRunningVersion.set(screenId, (this.keepRunningVersion.get(screenId) ?? 0) + 1);
      if (keepRunning) this.keepRunningScreens.add(screenId);
      else this.keepRunningScreens.delete(screenId);
      this.save();

      if (this.runtime.desktopEvents) {
        const existingScreen = this.runtime.desktopEvents.screens.find((item) => item.id === screenId);
        if (existingScreen) {
          this.runtime.desktopEvents.screens = this.runtime.desktopEvents.screens.map((item) =>
            item.id === screenId ? { ...item, keepRunning } : item,
          );
        }
        this.runtime.desktopEvents.emit();
      }
      return { screenId, keepRunning };
    });
  }

  /** 主动拉取一次 desktopd /api/health 刷新能力与上限缓存。 */
  async refreshHealth(signal?: AbortSignal): Promise<{ screens?: DesktopScreen[]; capabilities: string[]; maxScreens?: number; limits?: DesktopFileLimits; version?: string; needsUpdate: boolean }> {
    signal?.throwIfAborted();
    const response = await this.runtime.desktop.request("/api/health", { signal });
    signal?.throwIfAborted();
    const raw: unknown = await response.json();
    signal?.throwIfAborted();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("云桌面健康检查返回了无效响应。");
    }
    const data = raw as {
      version?: unknown;
      capabilities?: unknown;
      maxScreens?: unknown;
      limits?: unknown;
      screens?: unknown;
    };
    this.updateHealth({ version: data.version, capabilities: data.capabilities, maxScreens: data.maxScreens, limits: data.limits });
    return {
      screens: Array.isArray(data.screens) ? data.screens as DesktopScreen[] : undefined,
      capabilities: this.capabilities() ?? [],
      maxScreens: this._maxScreens,
      ...(this._fileLimits ? { limits: this.fileLimits() } : {}),
      ...this.desktopVersionState(),
      needsUpdate: this._desktopNeedsUpdate === true,
    };
  }

  pendingDeletions(): StoredDesktopScreen[] {
    return [...this.screens.values()].filter((record) => record.status === "deleting").map((record) => ({
      ...record,
      ...(record.owner ? { owner: cloneOwner(record.owner) } : {}),
    }));
  }

  private quotas() {
    const desktopMax = this._maxScreens ?? 6;
    return {
      namedPerAssistant: parsePositiveInt(this.env.HOB_MAX_NAMED_SCREENS_PER_ASSISTANT, 4),
      ephemeralPerAssistant: parsePositiveInt(this.env.HOB_MAX_EPHEMERAL_SCREENS_PER_ASSISTANT, 3),
      namedGlobal: parsePositiveInt(this.env.HOB_MAX_NAMED_SCREENS, 20),
      ephemeralGlobal: parsePositiveInt(this.env.HOB_MAX_EPHEMERAL_SCREENS, Math.min(desktopMax, 6)),
    };
  }

  private generateId(kind: "named" | "ephemeral"): string {
    const prefix = kind === "named" ? "sc-" : "ep-";
    const primaryIds = new Set(this.runtime.store.assistants().map((a) => this.primaryScreenId(a.id)));
    for (let attempt = 0; attempt < 64; attempt++) {
      let suffix = "";
      for (let i = 0; i < 8; i++) suffix += ID_ALPHABET[randomInt(0, ID_ALPHABET.length)];
      const id = `${prefix}${suffix}`;
      if (!this.screens.has(id) && !primaryIds.has(id)) return id;
    }
    throw new DesktopScreenError(500, "id_generation_failed", "无法生成唯一屏幕 ID，请稍后重试。");
  }

  private formatScreenSummary(record: StoredDesktopScreen): string {
    const label = record.name ? `「${record.name}」` : record.kind === "ephemeral" ? "临时屏幕" : "长期屏幕";
    const isolation = record.loginIsolation === "isolated" ? "独立登录" : "共享登录";
    const owner = record.owner?.kind === "job"
      ? `，任务 ${record.owner.title ? `「${record.owner.title}」` : record.owner.jobId}`
      : record.owner?.kind === "session"
        ? `，会话 ${record.owner.sessionKey}`
        : "";
    return `${label}（${record.id}，${isolation}${owner}）`;
  }

  /** 注册一块新的长期屏幕或临时屏幕（校验镜像能力、代理/时区/语言与隔离规则、名称/用途规范、助手存在和逻辑配额）。 */
  async createScreen(input: CreateDesktopScreenInput, signal?: AbortSignal): Promise<DesktopScreenMeta> {
    const assistant = this.runtime.store.assistant(input.assistantId);
    if (!assistant) {
      throw new DesktopScreenError(404, "assistant_not_found", "助手不存在。");
    }
    if (input.kind !== "named" && input.kind !== "ephemeral") {
      throw new DesktopScreenError(400, "invalid_kind", "屏幕类型只能是 named 或 ephemeral。");
    }
    if (input.loginIsolation !== undefined && input.loginIsolation !== "shared" && input.loginIsolation !== "isolated") {
      throw new DesktopScreenError(400, "invalid_isolation", "登录隔离方式只能是 shared 或 isolated。");
    }
    if (input.proxyPresetId !== undefined && input.proxy !== undefined) {
      throw new DesktopScreenError(400, "invalid_proxy_combo", "proxyPresetId 与 proxy 不能同时传入，请二选一。");
    }

    let resolvedProxy: DesktopScreenProxyInfo | undefined;
    let proxySource: DesktopScreenProxySource = input.proxySource ?? (this.defaultProxyConfigured() ? "default" : "direct");
    let presetDefaultTimezone: string | undefined;
    let presetDefaultLang: string | undefined;
    let directCredentials: DesktopProxyCredentials | undefined;

    const requestedPresetId = input.proxyPresetId ?? input.proxy?.presetId;
    if (requestedPresetId !== undefined) {
      let presetId: string;
      try {
        presetId = normalizeProxyPresetId(requestedPresetId);
      } catch (error) {
        throw new DesktopScreenError(400, "invalid_proxy_preset", error instanceof Error ? error.message : String(error));
      }
      const preset = this.runtime.desktop.proxyPreset(presetId);
      if (!preset) {
        throw new DesktopScreenError(
          404,
          "proxy_preset_not_found",
          `未找到出口代理预设「${presetId}」，已拒绝直连创建；请先在「设置 → 云桌面」添加该预设或选用已有预设。`,
        );
      }
      if (preset.hasAuth && !hasProxyCredentials(this.runtime.home, proxyPresetSecretKey(preset.id))) {
        throw new DesktopScreenError(
          409,
          "proxy_credentials_missing",
          `出口代理预设「${preset.name}」（${preset.id}）需要认证凭据，但尚未填写；请先在「设置 → 云桌面」或使用 request_secret(area="desktop", field="proxy:${preset.id}", reason="...") 填写凭据后再试。`,
        );
      }
      resolvedProxy = {
        protocol: preset.protocol,
        host: preset.host,
        port: preset.port,
        hasAuth: preset.hasAuth,
        presetId: preset.id,
        presetName: preset.name,
      };
      proxySource = "screen";
      presetDefaultTimezone = preset.defaultTimezone;
      presetDefaultLang = preset.defaultLang;
    } else if (input.proxy !== undefined) {
      try {
        resolvedProxy = sanitizeDesktopScreenProxyInfo(input.proxy);
      } catch (error) {
        throw new DesktopScreenError(400, "invalid_proxy", error instanceof Error ? error.message : String(error));
      }
      proxySource = "screen";
      if (resolvedProxy.hasAuth) {
        if (input.kind !== "named") {
          throw new DesktopScreenError(400, "proxy_auth_preset_required", "临时屏幕使用带认证代理时请通过命名代理预设引用，不能单独保存单屏凭据。");
        }
        if (!input.proxyCredentials || (!input.proxyCredentials.username && !input.proxyCredentials.password)) {
          throw new DesktopScreenError(400, "proxy_credentials_missing", "配置带认证出口代理时必须提供凭据或改用命名代理预设。");
        }
        directCredentials = input.proxyCredentials;
      }
    }

    let timezone: string | undefined;
    if (input.timezone !== undefined) {
      try {
        timezone = normalizeDesktopTimezone(input.timezone);
      } catch (error) {
        throw new DesktopScreenError(400, "invalid_timezone", error instanceof Error ? error.message : String(error));
      }
    } else if (presetDefaultTimezone) {
      timezone = presetDefaultTimezone;
    }

    let lang: string | undefined;
    if (input.lang !== undefined) {
      try {
        lang = normalizeDesktopLang(input.lang);
      } catch (error) {
        throw new DesktopScreenError(400, "invalid_lang", error instanceof Error ? error.message : String(error));
      }
    } else if (presetDefaultLang) {
      lang = presetDefaultLang;
    }

    if (proxySource !== "default" && proxySource !== "direct" && proxySource !== "screen") {
      throw new DesktopScreenError(400, "invalid_proxy_source", "proxySource 只能是 default、screen 或 direct。");
    }
    if (proxySource === "direct" && resolvedProxy) {
      throw new DesktopScreenError(400, "invalid_proxy_combo", "proxySource=direct 不能同时配置代理。");
    }
    if (resolvedProxy && input.loginIsolation === "shared") {
      throw new DesktopScreenError(400, "proxy_requires_isolation", PROXY_REQUIRES_ISOLATION_ERROR);
    }
    const loginIsolation: DesktopLoginIsolation = resolvedProxy
      ? "isolated"
      : (input.loginIsolation ?? "shared");

    await this.ensureCapabilities(
      {
        multiScreen: true,
        proxy: proxySource !== "direct",
        defaultProxy: proxySource === "default",
        locale: Boolean(timezone || lang),
      },
      signal,
    );

    let name: string | undefined;
    if (input.name !== undefined) {
      if (typeof input.name !== "string" || input.name.includes("\0")) {
        throw new DesktopScreenError(400, "invalid_name", "屏幕名称无效。");
      }
      const trimmed = input.name.trim();
      if (trimmed) {
        if (charLength(trimmed) > 40) {
          throw new DesktopScreenError(400, "invalid_name", "屏幕名称不能超过 40 字。");
        }
        name = trimmed;
      }
    }
    if (input.kind === "named" && !name) {
      throw new DesktopScreenError(400, "invalid_name", "长期屏幕名称须为 1–40 字。");
    }

    let purpose: string | undefined;
    if (input.purpose !== undefined) {
      if (typeof input.purpose !== "string" || input.purpose.includes("\0")) {
        throw new DesktopScreenError(400, "invalid_purpose", "屏幕用途说明无效。");
      }
      const trimmed = input.purpose.trim();
      if (trimmed) {
        if (charLength(trimmed) > 120) {
          throw new DesktopScreenError(400, "invalid_purpose", "屏幕用途说明不能超过 120 字。");
        }
        purpose = trimmed;
      }
    }

    const activeAssistants = new Set(this.runtime.store.assistants().map((a) => a.id));
    const activeRecords = [...this.screens.values()].filter(
      (record) => record.status === "active" && record.kind !== "primary" && activeAssistants.has(record.assistantId),
    );
    const quotas = this.quotas();
    if (input.kind === "named") {
      const assistantNamed = activeRecords.filter((r) => r.kind === "named" && r.assistantId === input.assistantId);
      if (assistantNamed.length >= quotas.namedPerAssistant) {
        const list = assistantNamed.map((r) => this.formatScreenSummary(r)).join("、");
        throw new DesktopScreenError(
          409,
          "quota_exceeded",
          `该助手的长期屏幕数量已达上限（${quotas.namedPerAssistant} 块），请复用或关闭现有屏幕：${list}。`,
        );
      }
      const globalNamed = activeRecords.filter((r) => r.kind === "named");
      if (globalNamed.length >= quotas.namedGlobal) {
        throw new DesktopScreenError(
          409,
          "quota_exceeded",
          `全局长期屏幕数量已达上限（${quotas.namedGlobal} 块），请先关闭不再使用的长期屏幕。`,
        );
      }
    } else {
      const assistantEphemeral = activeRecords.filter((r) => r.kind === "ephemeral" && r.assistantId === input.assistantId);
      if (assistantEphemeral.length >= quotas.ephemeralPerAssistant) {
        const list = assistantEphemeral.map((r) => this.formatScreenSummary(r)).join("、");
        throw new DesktopScreenError(
          409,
          "quota_exceeded",
          `该助手的并发临时屏幕数量已达上限（${quotas.ephemeralPerAssistant} 块），当前占用：${list}。`,
        );
      }
      const globalEphemeral = activeRecords.filter((r) => r.kind === "ephemeral");
      if (globalEphemeral.length >= quotas.ephemeralGlobal) {
        const list = globalEphemeral.map((r) => this.formatScreenSummary(r)).join("、");
        throw new DesktopScreenError(
          409,
          "quota_exceeded",
          `全局并发临时屏幕数量已达上限（${quotas.ephemeralGlobal} 块），当前占用：${list}。`,
        );
      }
    }

    const id = this.generateId(input.kind);
    if (directCredentials) {
      writeProxyCredentials(this.runtime.home, screenProxySecretKey(id), directCredentials);
    }
    const record: StoredDesktopScreen = {
      id,
      assistantId: input.assistantId,
      kind: input.kind,
      ...(name !== undefined ? { name } : {}),
      ...(purpose !== undefined ? { purpose } : {}),
      loginIsolation,
      ...(input.owner !== undefined ? { owner: cloneOwner(input.owner) } : {}),
      ...(input.instanceId !== undefined ? { instanceId: input.instanceId } : {}),
      ...(resolvedProxy !== undefined ? { proxy: resolvedProxy } : {}),
      ...(proxySource !== "direct" || input.proxySource !== undefined ? { proxySource } : {}),
      ...(timezone !== undefined ? { timezone } : {}),
      ...(lang !== undefined ? { lang } : {}),
      status: "active",
      createdAt: new Date().toISOString(),
    };
    this.screens.set(record.id, record);
    this.save();
    this.runtime.desktopEvents?.emit();
    return this.recordToMeta(record);
  }

  private async withPromoteLock<T>(screenId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.promoteLocks.get(screenId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    const tracked = run.then(() => undefined, () => undefined);
    this.promoteLocks.set(screenId, tracked);
    try {
      return await run;
    } finally {
      if (this.promoteLocks.get(screenId) === tracked) {
        this.promoteLocks.delete(screenId);
      }
    }
  }

  /**
   * 将临时云桌面屏幕（ephemeral）原地无损转为长期屏幕（named）：
   * - 保留屏幕 ID、隔离模式、代理、时区、语言、浏览器登录态与文件区，不重启浏览器；
   * - 先探测 desktopd 能力与调用远端 promote 接口（远端未启动过的临时屏允许 404 screen_not_found），成功后原子更新注册表；
   * - 迁移内存中的临时会话绑定至持久化 sessionBindings，并同步将关联后台任务的 desktop.mode 改为 named。
   */
  async promoteScreen(
    screenId: string,
    input: PromoteDesktopScreenInput,
    signal?: AbortSignal,
  ): Promise<DesktopScreenMeta> {
    if (!SCREEN_ID_RE.test(screenId)) {
      throw new DesktopScreenError(400, "bad_screen_id", "屏幕 id 无效。");
    }
    if (typeof input.name !== "string" || input.name.includes("\0")) {
      throw new DesktopScreenError(400, "invalid_name", "长期屏幕名称须为 1–40 字。");
    }
    const normalizedName = input.name.trim();
    if (!normalizedName || charLength(normalizedName) > 40) {
      throw new DesktopScreenError(400, "invalid_name", "长期屏幕名称须为 1–40 字。");
    }
    let normalizedPurpose: string | null | undefined;
    if (input.purpose !== undefined) {
      if (input.purpose === null || input.purpose === "") {
        normalizedPurpose = null;
      } else if (typeof input.purpose !== "string" || input.purpose.includes("\0")) {
        throw new DesktopScreenError(400, "invalid_purpose", "屏幕用途说明无效。");
      } else {
        const trimmed = input.purpose.trim();
        if (charLength(trimmed) > 120) {
          throw new DesktopScreenError(400, "invalid_purpose", "屏幕用途说明不能超过 120 字。");
        }
        normalizedPurpose = trimmed || null;
      }
    }

    return await this.withPromoteLock(screenId, async () => {
      signal?.throwIfAborted();
      const initialMeta = this.resolve(screenId);
      if (!initialMeta) {
        throw new DesktopScreenError(404, "screen_not_found", "屏幕不存在。");
      }
      if (initialMeta.kind !== "ephemeral") {
        throw new DesktopScreenError(
          409,
          "screen_not_ephemeral",
          initialMeta.kind === "primary" ? "默认主屏已是长期保留屏幕，无需转换。" : "该屏幕已是长期屏幕，无需转换。",
        );
      }
      if (input.assistantId && initialMeta.assistantId !== input.assistantId) {
        throw new DesktopScreenError(403, "screen_owner_mismatch", "不能转换其他助手的云桌面屏幕。");
      }
      const initialRecord = this.screens.get(screenId);
      if (!initialRecord || initialRecord.status !== "active" || initialRecord.kind !== "ephemeral") {
        throw new DesktopScreenError(404, "screen_not_found", "屏幕不存在。");
      }
      if (!this.isDesktopConfigured()) {
        throw new DesktopScreenError(409, "desktop_not_configured", "云桌面尚未启用或未配置。");
      }

      const reqSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
        : AbortSignal.timeout(15_000);
      await this.ensureCapabilities({ promote: true }, reqSignal);

      // await 后复检记录未被并发删除或转正
      const rechecked = this.screens.get(screenId);
      if (!rechecked || rechecked.status !== "active") {
        throw new DesktopScreenError(404, "screen_not_found", "屏幕不存在。");
      }
      if (rechecked.kind !== "ephemeral") {
        throw new DesktopScreenError(409, "screen_not_ephemeral", "该屏幕已是长期屏幕，无需转换。");
      }
      if (input.assistantId && rechecked.assistantId !== input.assistantId) {
        throw new DesktopScreenError(403, "screen_owner_mismatch", "不能转换其他助手的云桌面屏幕。");
      }

      const activeAssistants = new Set(this.runtime.store.assistants().map((a) => a.id));
      const activeNamed = [...this.screens.values()].filter(
        (record) => record.status === "active" && record.kind === "named" && activeAssistants.has(record.assistantId),
      );
      const quotas = this.quotas();
      const assistantNamed = activeNamed.filter((r) => r.assistantId === rechecked.assistantId);
      if (assistantNamed.length >= quotas.namedPerAssistant) {
        const list = assistantNamed.map((r) => this.formatScreenSummary(r)).join("、");
        throw new DesktopScreenError(
          409,
          "quota_exceeded",
          `该助手的长期屏幕数量已达上限（${assistantNamed.length}/${quotas.namedPerAssistant} 块），请先清理不再使用的长期屏幕：${list}。`,
        );
      }
      if (activeNamed.length >= quotas.namedGlobal) {
        throw new DesktopScreenError(
          409,
          "quota_exceeded",
          `全局长期屏幕数量已达上限（${activeNamed.length}/${quotas.namedGlobal} 块），请先清理不再使用的长期屏幕。`,
        );
      }

      try {
        await this.runtime.desktop.request(`/api/screens/${encodeURIComponent(screenId)}/promote`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: trimTitle(normalizedName) }),
          signal: reqSignal,
        });
      } catch (error) {
        if (!(error instanceof DesktopHttpError && error.status === 404 && error.code === "screen_not_found")) {
          throw error;
        }
      }

      // 远端成功后复检本地未被并发删除或改态
      const finalRecord = this.screens.get(screenId);
      if (!finalRecord || finalRecord.status !== "active") {
        throw new DesktopScreenError(409, "screen_deleted", "该屏幕在转换期间已被删除。");
      }
      if (finalRecord.kind !== "ephemeral") {
        return this.recordToMeta(finalRecord);
      }

      const prevOwner = finalRecord.owner ? cloneOwner(finalRecord.owner) : undefined;
      finalRecord.kind = "named";
      finalRecord.name = normalizedName;
      if (normalizedPurpose === null) {
        delete finalRecord.purpose;
      } else if (normalizedPurpose !== undefined) {
        finalRecord.purpose = normalizedPurpose;
      }
      delete finalRecord.owner;

      for (const [key, boundId] of [...this.ephemeralSessionBindings.entries()]) {
        if (boundId === screenId) {
          this.ephemeralSessionBindings.delete(key);
          this.sessionBindings.set(key, screenId);
        }
      }

      this.save();
      this.runtime.jobs?.onEphemeralScreenPromoted?.(screenId, prevOwner);
      if (this.runtime.desktopEvents) {
        const existingScreen = this.runtime.desktopEvents.screens.find((item) => item.id === screenId);
        if (existingScreen) {
          this.runtime.desktopEvents.screens = this.runtime.desktopEvents.screens.map((item) =>
            item.id === screenId ? { ...item, ephemeral: false } : item,
          );
        }
        this.runtime.desktopEvents.emit();
      }
      return this.recordToMeta(finalRecord);
    });
  }

  /**
   * 更新长期屏（named）的脱敏元数据与环境配置（代理、时区、语言）：
   * - 主屏与临时屏一律拒绝修改；
   * - 涉及环境变更时，严格要求无用户接管、无活跃任务、无活跃 CDP 连接、无待答登录卡、无运行中常驻应用与无观看者；
   * - 通过 PATCH /api/screens/:id/meta 同步脱敏配置（显式 null 表示清除，绝不传 proxyUrl 或 presetId）；
   * - 休眠态直接保存并明确下次启动生效；运行态空闲时自动停屏并按新配置重启生效（保留浏览器登录态）。
   */
  async updateScreen(
    screenId: string,
    patch: UpdateDesktopScreenPatch,
    options: UpdateDesktopScreenOptions = {},
  ): Promise<UpdateDesktopScreenResult> {
    const initialMeta = this.resolve(screenId);
    if (!initialMeta) {
      throw new DesktopScreenError(404, "screen_not_found", "屏幕不存在。");
    }
    if (initialMeta.kind === "primary") {
      throw new DesktopScreenError(400, "cannot_update_primary", "默认主屏沿用云桌面默认环境，不支持修改名称、代理、时区或语言。");
    }
    if (initialMeta.kind === "ephemeral") {
      throw new DesktopScreenError(409, "screen_ephemeral_immutable", "临时屏幕创建后环境与配置不可修改；如需不同代理、时区或语言，请新建临时屏幕。");
    }
    const initialRecord = this.screens.get(screenId);
    if (!initialRecord || initialRecord.status !== "active") {
      throw new DesktopScreenError(404, "screen_not_found", "屏幕不存在。");
    }
    if (patch.proxyPresetId !== undefined && patch.proxy !== undefined) {
      throw new DesktopScreenError(400, "invalid_proxy_combo", "proxyPresetId 与 proxy 不能同时传入，请二选一。");
    }
    if (patch.proxySource !== undefined && patch.proxySource !== "default" && patch.proxySource !== "screen" && patch.proxySource !== "direct") {
      throw new DesktopScreenError(400, "invalid_proxy_source", "proxySource 只能是 default、screen 或 direct。");
    }

    let nextName = initialRecord.name;
    if (patch.name !== undefined) {
      if (typeof patch.name !== "string" || patch.name.includes("\0")) {
        throw new DesktopScreenError(400, "invalid_name", "屏幕名称无效。");
      }
      const trimmed = patch.name.trim();
      if (!trimmed || charLength(trimmed) > 40) {
        throw new DesktopScreenError(400, "invalid_name", "长期屏幕名称须为 1–40 字。");
      }
      nextName = trimmed;
    }

    let nextPurpose = initialRecord.purpose;
    if (patch.purpose !== undefined) {
      if (patch.purpose === null || patch.purpose === "") {
        nextPurpose = undefined;
      } else if (typeof patch.purpose !== "string" || patch.purpose.includes("\0")) {
        throw new DesktopScreenError(400, "invalid_purpose", "屏幕用途说明无效。");
      } else {
        const trimmed = patch.purpose.trim();
        if (charLength(trimmed) > 120) {
          throw new DesktopScreenError(400, "invalid_purpose", "屏幕用途说明不能超过 120 字。");
        }
        nextPurpose = trimmed || undefined;
      }
    }

    const prevProxy = initialRecord.proxy;
    let nextProxy: DesktopScreenProxyInfo | undefined = prevProxy ? { ...prevProxy } : undefined;
    let nextProxySource: DesktopScreenProxySource = this.proxySourceOf(initialMeta);
    let nextDirectCredentials: DesktopProxyCredentials | null | undefined;
    let explicitProxyTouch = false;

    if (patch.proxySource !== undefined) {
      explicitProxyTouch = true;
      nextProxySource = patch.proxySource;
      if (nextProxySource !== "screen") {
        nextProxy = undefined;
        nextDirectCredentials = null;
      }
    }

    if (patch.proxyPresetId !== undefined) {
      explicitProxyTouch = true;
      if (patch.proxyPresetId === null || patch.proxyPresetId === "") {
        nextProxy = undefined;
        nextProxySource = patch.proxySource === "default" ? "default" : "direct";
        nextDirectCredentials = null;
      } else {
        if (initialRecord.loginIsolation !== "isolated") {
          throw new DesktopScreenError(400, "proxy_requires_isolation", PROXY_REQUIRES_ISOLATION_ERROR);
        }
        let presetId: string;
        try {
          presetId = normalizeProxyPresetId(patch.proxyPresetId);
        } catch (error) {
          throw new DesktopScreenError(400, "invalid_proxy_preset", error instanceof Error ? error.message : String(error));
        }
        const preset = this.runtime.desktop.proxyPreset(presetId);
        if (!preset) {
          throw new DesktopScreenError(
            404,
            "proxy_preset_not_found",
            `未找到出口代理预设「${presetId}」，已拒绝更新；请先在「设置 → 云桌面」添加该预设。`,
          );
        }
        if (preset.hasAuth && !hasProxyCredentials(this.runtime.home, proxyPresetSecretKey(preset.id))) {
          throw new DesktopScreenError(
            409,
            "proxy_credentials_missing",
            `出口代理预设「${preset.name}」（${preset.id}）需要认证凭据，但尚未填写；请先在「设置 → 云桌面」或使用 request_secret(area="desktop", field="proxy:${preset.id}", reason="...") 填写凭据后再试。`,
          );
        }
        nextProxy = {
          protocol: preset.protocol,
          host: preset.host,
          port: preset.port,
          hasAuth: preset.hasAuth,
          presetId: preset.id,
          presetName: preset.name,
        };
        nextProxySource = "screen";
        nextDirectCredentials = null;
      }
    } else if (patch.proxy !== undefined) {
      explicitProxyTouch = true;
      if (patch.proxy === null) {
        nextProxy = undefined;
        nextProxySource = patch.proxySource === "default" ? "default" : "direct";
        nextDirectCredentials = null;
      } else {
        if (initialRecord.loginIsolation !== "isolated") {
          throw new DesktopScreenError(400, "proxy_requires_isolation", PROXY_REQUIRES_ISOLATION_ERROR);
        }
        try {
          nextProxy = sanitizeDesktopScreenProxyInfo(patch.proxy);
        } catch (error) {
          throw new DesktopScreenError(400, "invalid_proxy", error instanceof Error ? error.message : String(error));
        }
        nextProxySource = "screen";
        if (nextProxy.presetId) {
          throw new DesktopScreenError(400, "invalid_proxy", "引用命名预设请使用 proxyPresetId，不要通过 proxy 对象传 presetId。");
        }
        if (nextProxy.hasAuth) {
          const hasNewCreds = Boolean(patch.proxyCredentials && (patch.proxyCredentials.username || patch.proxyCredentials.password));
          const hasExistingCreds = patch.proxyCredentials !== null && hasProxyCredentials(this.runtime.home, screenProxySecretKey(screenId));
          if (!hasNewCreds && !hasExistingCreds) {
            throw new DesktopScreenError(400, "proxy_credentials_missing", "配置带认证出口代理时必须提供凭据或改用命名代理预设。");
          }
          if (hasNewCreds) nextDirectCredentials = patch.proxyCredentials!;
        } else {
          nextDirectCredentials = null;
        }
      }
    } else if (patch.proxyCredentials !== undefined) {
      if (!prevProxy || prevProxy.presetId) {
        throw new DesktopScreenError(400, "invalid_proxy", "当前屏幕未配置独立单屏代理，不能直接修改单屏代理凭据。");
      }
      explicitProxyTouch = true;
      nextProxySource = "screen";
      if (patch.proxyCredentials === null) {
        nextProxy = { ...prevProxy, hasAuth: false };
        nextDirectCredentials = null;
      } else {
        nextProxy = { ...prevProxy, hasAuth: true };
        nextDirectCredentials = patch.proxyCredentials;
      }
    }

    let nextTimezone = initialRecord.timezone;
    let timezoneChanged = false;
    if (patch.timezone !== undefined) {
      if (patch.timezone === null || patch.timezone === "") {
        nextTimezone = undefined;
      } else {
        try {
          nextTimezone = normalizeDesktopTimezone(patch.timezone);
        } catch (error) {
          throw new DesktopScreenError(400, "invalid_timezone", error instanceof Error ? error.message : String(error));
        }
      }
      timezoneChanged = nextTimezone !== initialRecord.timezone;
    }

    let nextLang = initialRecord.lang;
    let langChanged = false;
    if (patch.lang !== undefined) {
      if (patch.lang === null || patch.lang === "") {
        nextLang = undefined;
      } else {
        try {
          nextLang = normalizeDesktopLang(patch.lang);
        } catch (error) {
          throw new DesktopScreenError(400, "invalid_lang", error instanceof Error ? error.message : String(error));
        }
      }
      langChanged = nextLang !== initialRecord.lang;
    }

    if (
      (patch.timezone !== undefined || patch.lang !== undefined)
      && patch.proxyPresetId === undefined
      && patch.proxy === undefined
      && patch.proxyCredentials === undefined
      && prevProxy?.presetId
    ) {
      nextProxy = this.resolveLiveProxyInfo(prevProxy);
    }

    const prevRemoteProxy = prevProxy ? toRemoteDesktopProxyMeta(prevProxy) : (initialRecord.proxySource === "default" ? (this.defaultProxyMeta() ? toRemoteDesktopProxyMeta(this.defaultProxyMeta()!) : null) : null);
    const effectiveNextProxy = nextProxySource === "default" ? this.defaultProxyMeta() : nextProxy;
    const nextRemoteProxy = effectiveNextProxy ? toRemoteDesktopProxyMeta(effectiveNextProxy) : null;
    const remoteProxyChanged = !remoteProxyMetaEqual(prevRemoteProxy, nextRemoteProxy);
    const proxyRefChanged = (prevProxy?.presetId ?? undefined) !== (nextProxy?.presetId ?? undefined);
    const proxySourceChanged = nextProxySource !== this.proxySourceOf(initialMeta);
    const titleChanged = nextName !== initialRecord.name;
    const envChanged = remoteProxyChanged
      || proxyRefChanged
      || proxySourceChanged
      || timezoneChanged
      || langChanged
      || nextDirectCredentials !== undefined
      || (explicitProxyTouch && Boolean(nextProxy?.presetId));

    const needsProxyCap = nextProxySource !== "direct" || Boolean(nextProxy || (prevProxy && patch.proxy !== undefined) || (prevProxy && patch.proxyPresetId !== undefined));
    const needsLocaleCap = Boolean(nextTimezone || nextLang || timezoneChanged || langChanged);

    let liveScreen: DesktopScreen | undefined;
    if (envChanged) {
      let health: { screens?: DesktopScreen[] };
      try {
        health = await this.refreshHealth(options.signal);
      } catch (error) {
        throw new DesktopScreenError(
          502,
          "desktop_unreachable",
          `无法连接云桌面服务以核验屏幕状态与镜像能力，暂不能修改代理、时区或语言：${error instanceof Error ? error.message : String(error)}`,
        );
      }
      await this.ensureCapabilities(
        { multiScreen: true, proxy: needsProxyCap, locale: needsLocaleCap },
        options.signal,
      );

      // await 后复检记录未被并发删除
      const rechecked = this.screens.get(screenId);
      if (!rechecked || rechecked.status !== "active" || rechecked.kind !== "named") {
        throw new DesktopScreenError(409, "screen_deleted", "该屏幕在更新期间已被删除。");
      }

      if (this.runtime.desktopControl.state("", screenId).taken) {
        throw new DesktopScreenError(409, "screen_taken", "用户正在接管该屏幕，请等交还后再修改代理、时区或语言。");
      }
      const activeJob = this.hasActiveJobOnScreen(screenId);
      if (activeJob) {
        throw new DesktopScreenError(409, "screen_in_use", `屏幕正在被任务「${activeJob.title}」使用，请等任务结束后再修改代理、时区或语言。`);
      }
      if (activeDesktopScreenConnections(this.runtime, screenId).length > 0) {
        throw new DesktopScreenError(409, "screen_in_use", "屏幕当前有正在连接的浏览器会话，请先结束后再修改代理、时区或语言。");
      }
      if (this.hasPendingLoginApproval(screenId)) {
        throw new DesktopScreenError(409, "screen_in_use", "屏幕上有待处理的登录确认卡，请先处理完再修改代理、时区或语言。");
      }

      liveScreen = (health.screens ?? this.runtime.desktopEvents.screens).find((s) => s.id === screenId);
      if ((liveScreen?.managedAppsRunning ?? 0) > 0) {
        const names = liveScreen?.managedAppNames?.length ? `（${liveScreen.managedAppNames.join("、")}）` : "";
        throw new DesktopScreenError(
          409,
          "screen_has_managed_apps",
          `屏幕上仍有 ${liveScreen!.managedAppsRunning} 个运行中的常驻应用${names}，请先停掉后再修改代理、时区或语言。`,
        );
      }
      if ((liveScreen?.viewers ?? 0) > 0) {
        throw new DesktopScreenError(409, "screen_busy", "当前有界面正在观看该屏幕，请等待空闲后再修改代理、时区或语言。");
      }
    }

    const wasRunning = Boolean(liveScreen?.running);
    const wasBrowserRunning = Boolean(liveScreen?.browserRunning);

    const remotePatch: Record<string, unknown> = {};
    if (titleChanged && nextName !== undefined) {
      remotePatch.title = trimTitle(nextName);
    }
    if (patch.timezone !== undefined) {
      remotePatch.timezone = nextTimezone ?? null;
    }
    if (patch.lang !== undefined) {
      remotePatch.lang = nextLang ?? null;
    }
    if (
      patch.proxyPresetId !== undefined
      || patch.proxy !== undefined
      || patch.proxyCredentials !== undefined
      || patch.proxySource !== undefined
      || remoteProxyChanged
    ) {
      remotePatch.proxy = nextRemoteProxy;
      if (patch.proxySource !== undefined) remotePatch.proxySource = nextProxySource;
    }

    let remoteStoppedByPatch = false;
    if (Object.keys(remotePatch).length > 0 && (envChanged || this.isDesktopConfigured())) {
      try {
        await this.runtime.desktop.request(`/api/screens/${encodeURIComponent(screenId)}/meta`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(remotePatch),
          signal: options.signal,
        });
        if (wasRunning && (remoteProxyChanged || proxySourceChanged || timezoneChanged || langChanged)) {
          remoteStoppedByPatch = true;
        }
      } catch (error) {
        if (error instanceof DesktopHttpError && error.status === 404) {
          // 长期屏从未在 desktopd 上启动过（磁盘无 profile/meta），跳过远端同步，首次 start 时带入新配置
        } else if (!envChanged) {
          // 仅改名称/用途时 desktopd 离线或旧镜像不支持 PATCH /meta，不阻断本地元数据保存
        } else {
          throw error;
        }
      }
    }

    // 若屏幕原先在运行中且只变更了凭据/预设指向（远端脱敏元信息未变，PATCH /meta 不会停屏），需显式停屏以便重建代理桥
    if (envChanged && wasRunning && !remoteStoppedByPatch) {
      await this.runtime.desktop.request(`/api/screens/${encodeURIComponent(screenId)}/stop`, {
        method: "POST",
        signal: options.signal,
      });
    }

    // 落盘前再次核对记录未被并发删除
    const finalRecord = this.screens.get(screenId);
    if (!finalRecord || finalRecord.status !== "active" || finalRecord.kind !== "named") {
      throw new DesktopScreenError(409, "screen_deleted", "该屏幕在更新期间已被删除。");
    }

    if (nextDirectCredentials === null || !nextProxy || nextProxy.presetId || !nextProxy.hasAuth) {
      deleteScreenProxySecret(this.runtime.home, screenId);
    } else if (nextDirectCredentials) {
      writeProxyCredentials(this.runtime.home, screenProxySecretKey(screenId), nextDirectCredentials);
    }

    finalRecord.name = nextName;
    if (nextPurpose !== undefined) finalRecord.purpose = nextPurpose;
    else delete finalRecord.purpose;
    if (nextProxySource === "default") delete finalRecord.proxy;
    else if (nextProxy !== undefined) finalRecord.proxy = nextProxy;
    else delete finalRecord.proxy;
    if (patch.proxySource !== undefined || nextProxySource !== "direct") finalRecord.proxySource = nextProxySource;
    else delete finalRecord.proxySource;
    if (nextTimezone !== undefined) finalRecord.timezone = nextTimezone;
    else delete finalRecord.timezone;
    if (nextLang !== undefined) finalRecord.lang = nextLang;
    else delete finalRecord.lang;

    this.save();
    this.runtime.desktopEvents?.emit();
    const updatedMeta = this.recordToMeta(finalRecord);

    if (!envChanged) {
      return {
        meta: updatedMeta,
        envChanged: false,
        restarted: false,
        effectiveTiming: "immediate_metadata",
      };
    }

    if (!wasRunning) {
      return {
        meta: updatedMeta,
        envChanged: true,
        restarted: false,
        effectiveTiming: "next_start",
      };
    }

    try {
      await this.ensureScreenReady(screenId, wasBrowserRunning ? "browser" : "screen", options.signal);
      return {
        meta: updatedMeta,
        envChanged: true,
        restarted: true,
        effectiveTiming: "immediate_restarted",
      };
    } catch (restartError) {
      return {
        meta: updatedMeta,
        envChanged: true,
        restarted: false,
        effectiveTiming: "next_start",
        restartError: restartError instanceof Error ? restartError.message : String(restartError),
      };
    }
  }

  private screenTitle(meta: DesktopScreenMeta): string {
    if (meta.name) return trimTitle(meta.name);
    const assistant = this.runtime.store.assistant(meta.assistantId);
    return trimTitle(assistant?.name || meta.id);
  }

  private isJobLive(jobId: string): boolean {
    if (this.runtime.jobs?.isActive(jobId)) return true;
    const job = this.runtime.store.job(jobId);
    return Boolean(job && LIVE_JOB_STATUSES.has(job.status));
  }

  activeJobOnScreen(screenId: string, ignoreJobId?: string): Job | undefined {
    return this.hasActiveJobOnScreen(screenId, ignoreJobId);
  }

  private hasActiveJobOnScreen(screenId: string, ignoreJobId?: string): Job | undefined {
    const activeWorkerJob = this.runtime.jobs?.activeJobUsingScreen?.(screenId, ignoreJobId);
    if (activeWorkerJob) return activeWorkerJob;
    for (const job of this.runtime.store.jobs()) {
      if (ignoreJobId && job.id === ignoreJobId) continue;
      if (!LIVE_JOB_STATUSES.has(job.status) && !this.runtime.jobs?.isActive(job.id)) continue;
      if (job.desktop?.screenId === screenId) return job;
      if (job.desktop?.mode === "primary" && this.primaryScreenId(job.assistantId) === screenId) return job;
    }
    const stored = this.screens.get(screenId);
    if (stored?.status === "active" && stored.owner?.kind === "job") {
      if ((!ignoreJobId || stored.owner.jobId !== ignoreJobId) && this.isJobLive(stored.owner.jobId)) {
        return this.runtime.store.job(stored.owner.jobId) ?? {
          id: stored.owner.jobId,
          assistantId: stored.assistantId,
          title: stored.owner.title ?? stored.owner.jobId,
          instruction: "",
          status: "running",
          createdAt: stored.createdAt,
          stats: { reads: 0, commands: 0, edits: 0 },
          activity: [],
        };
      }
    }
    return undefined;
  }

  hasPendingLoginApproval(screenId: string): boolean {
    for (const approval of this.runtime.store.pendingApprovals()) {
      if (approval.status !== "pending" || (!approval.login && !approval.browserHandoff)) continue;
      const target = approval.browserHandoff?.screenId ?? approval.login?.screenId ?? this.primaryScreenId(approval.assistantId);
      if (target === screenId) return true;
    }
    return false;
  }

  private describeScreenId(screenId: string): string {
    const meta = this.resolve(screenId);
    if (!meta) return screenId;
    if (meta.name) return `「${meta.name}」（${screenId}）`;
    const assistant = this.runtime.store.assistant(meta.assistantId);
    const label = meta.kind === "primary" ? `${assistant?.name ?? meta.assistantId}主屏` : "临时屏幕";
    return `${label}（${screenId}）`;
  }

  /**
   * 唤醒屏幕或启动屏幕内浏览器：
   * - 每次透传 { isolated, ephemeral, title } 以及按需附带 timezone / lang / 脱敏 proxy / 内存组装的 proxyUrl；
   * - 非主屏、独立登录屏、代理屏或时区/语言屏在旧 desktopd 上绝不静默降级，普通主屏保持兼容；
   * - 引用已删除代理预设或缺失凭据时严格 fail-closed 拒绝启动，绝不回退直连；
   * - 遇到 429 too_many_screens 时按 LRU 自动休眠 1 块完全空闲屏（仅休眠不删 profile）后重试一次。
   */
  async ensureScreenReady(
    screenId: string,
    kind: "screen" | "browser",
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const meta = this.resolve(screenId);
    if (!meta) throw new DesktopScreenError(404, "screen_not_found", "屏幕不存在。");

    const wantKeepRunning = meta.kind !== "ephemeral" && this.keepRunningScreens.has(screenId);
    await this.ensureCapabilities(
      {
        multiScreen: meta.kind !== "primary" || meta.loginIsolation === "isolated",
        proxy: this.proxySourceOf(meta) !== "direct",
        defaultProxy: this.proxySourceOf(meta) === "default",
        locale: Boolean(meta.timezone || meta.lang),
      },
      signal,
    );
    if (wantKeepRunning && !this.healthLoaded) {
      try {
        await this.refreshHealth(signal);
      } catch (error) {
        if (signal?.aborted) throw error;
      }
    }

    const runtimeProxy = this.resolveRuntimeProxyForMeta(meta);

    const path = kind === "browser"
      ? `/api/screens/${encodeURIComponent(screenId)}/browser/start`
      : `/api/screens/${encodeURIComponent(screenId)}/start`;
    const sendProxySource = this.hasCapability(DESKTOP_DEFAULT_PROXY_CAPABILITY)
      || runtimeProxy.proxySource === "default"
      || (runtimeProxy.proxySource === "direct" && meta.proxySource !== undefined);
    const bodyObj: Record<string, unknown> = {
      isolated: meta.loginIsolation === "isolated",
      ephemeral: meta.kind === "ephemeral",
      ...(meta.kind !== "ephemeral" && this.supportsKeepRunning() ? { keepRunning: this.isKeepRunning(screenId) } : {}),
      title: this.screenTitle(meta),
      ...(meta.timezone !== undefined ? { timezone: meta.timezone } : {}),
      ...(meta.lang !== undefined ? { lang: meta.lang } : {}),
      ...(sendProxySource ? { proxySource: runtimeProxy.proxySource, proxy: runtimeProxy.remoteProxy ?? null } : runtimeProxy.remoteProxy ? { proxy: runtimeProxy.remoteProxy } : {}),
      ...(runtimeProxy.runtimeProxyUrl ? { proxyUrl: runtimeProxy.runtimeProxyUrl } : {}),
    };
    const payload = JSON.stringify(bodyObj);
    const invoke = async (): Promise<Record<string, unknown>> => {
      const response = await this.runtime.desktop.request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: payload,
        redactSecrets: runtimeProxy.redactSecrets,
        // 桌面那头开浏览器最多自己等 30 秒，开不了沙箱还会再试一次；机器慢或跑在 gVisor 上时，第一次常常超过十秒
        signal: signal ?? AbortSignal.timeout(60_000),
      });
      const text = await response.text();
      if (!text.trim()) return {};
      try { return JSON.parse(text) as Record<string, unknown>; } catch { return {}; }
    };

    try {
      return await invoke();
    } catch (error) {
      if (error instanceof DesktopHttpError && error.status === 409 && error.code === "screen_config_conflict") {
        throw new DesktopScreenError(
          409,
          "screen_config_conflict",
          error.detail || "该屏幕正在运行，当前代理、凭据、时区或语言与运行中的配置不一致；请先停止或等待空闲后重启屏幕。",
        );
      }
      if (!(error instanceof DesktopHttpError) || (error.status !== 429 && error.code !== "too_many_screens")) {
        throw error;
      }
      const { victim, remoteScreens } = await this.pickIdleVictim(screenId, signal);
      if (!victim) {
        const running = this.runningScreenSummary(remoteScreens);
        throw new DesktopScreenError(
          429,
          "too_many_screens",
          `云桌面同时运行的屏幕已达上限，且当前运行中的屏幕均在使用中，无法自动休眠让位${running ? `（运行中：${running}）` : ""}。请先关闭或停止不再使用的屏幕后再试。`,
        );
      }
      // 仅休眠（stop），绝不删 profile
      await this.runtime.desktop.request(`/api/screens/${encodeURIComponent(victim.id)}/stop`, {
        method: "POST",
        signal,
      });
      try {
        return await invoke();
      } catch (retryError) {
        if (retryError instanceof DesktopHttpError && (retryError.status === 429 || retryError.code === "too_many_screens")) {
          const running = this.runningScreenSummary(remoteScreens);
          throw new DesktopScreenError(
            429,
            "too_many_screens",
            `自动休眠空闲屏幕 ${this.describeScreenId(victim.id)} 后仍达同时运行屏幕上限${running ? `（运行中：${running}）` : ""}，请稍后重试。`,
          );
        }
        throw retryError;
      }
    }
  }

  private runningScreenSummary(screens?: DesktopScreen[]): string {
    const list = (screens ?? this.runtime.desktopEvents.screens).filter((s) => s.running);
    return list.map((s) => {
      const base = this.describeScreenId(s.id);
      const reasons: string[] = [];
      if (s.keepRunning || this.isKeepRunning(s.id)) {
        reasons.push("保持运行");
      }
      if ((s.managedAppsRunning ?? 0) > 0) {
        const names = s.managedAppNames?.length ? `：${s.managedAppNames.join("、")}` : "";
        reasons.push(`常驻应用 ${s.managedAppsRunning} 个${names}`);
      }
      return reasons.length > 0 ? `${base}[${reasons.join("、")}]` : base;
    }).join("、");
  }

  /** 挑选 1 块运行中且完全空闲（无观看者、未开启保持运行、无常驻应用、无活跃任务/CDP、未被接管、无待答登录卡）的最久未活动屏幕。 */
  private async pickIdleVictim(
    targetScreenId: string,
    signal?: AbortSignal,
  ): Promise<{ victim?: DesktopScreen; remoteScreens: DesktopScreen[] }> {
    let remoteScreens: DesktopScreen[] | undefined;
    try {
      const health = await this.refreshHealth(signal);
      remoteScreens = health.screens;
    } catch {
      remoteScreens = undefined;
    }
    const candidatesSource = remoteScreens ?? this.runtime.desktopEvents.screens;
    const usersByScreen = desktopScreenUsers(this.runtime);
    const eligible = candidatesSource.filter((screen) => {
      if (!screen.running || screen.id === targetScreenId) return false;
      if (screen.viewers > 0) return false;
      if (screen.keepRunning || this.isKeepRunning(screen.id)) return false;
      if ((screen.managedAppsRunning ?? 0) > 0) return false;
      if (this.runtime.desktopControl.state("", screen.id).taken) return false;
      if ((usersByScreen[screen.id]?.length ?? 0) > 0) return false;
      if (this.hasActiveJobOnScreen(screen.id)) return false;
      if (this.hasPendingLoginApproval(screen.id)) return false;
      return true;
    });
    eligible.sort((a, b) => activityMs(a) - activityMs(b) || a.id.localeCompare(b.id));
    return { victim: eligible[0], remoteScreens: candidatesSource };
  }

  private clearBindingsForScreens(screenIds: Set<string>, assistantId?: string): boolean {
    let persistedChanged = false;
    for (const [key, value] of this.ephemeralSessionBindings) {
      if (screenIds.has(value) || (assistantId && (key === assistantId || key.startsWith(`${assistantId}@`)))) {
        this.ephemeralSessionBindings.delete(key);
      }
    }
    for (const [key, value] of this.sessionBindings) {
      if (screenIds.has(value) || (assistantId && (key === assistantId || key.startsWith(`${assistantId}@`)))) {
        this.sessionBindings.delete(key);
        persistedChanged = true;
      }
    }
    return persistedChanged;
  }

  private removeTombstone(screenId: string): void {
    const current = this.screens.get(screenId);
    if (!current || current.status !== "deleting") return;
    this.screens.delete(screenId);
    this.save();
  }

  private async tryDeleteRemote(screenId: string, force = false): Promise<boolean> {
    const path = `/api/screens/${encodeURIComponent(screenId)}${force ? "?force=1" : ""}`;
    try {
      await this.runtime.desktop.request(path, { method: "DELETE" });
      this.removeTombstone(screenId);
      return true;
    } catch (error) {
      if (error instanceof DesktopHttpError && error.status === 404) {
        this.removeTombstone(screenId);
        return true;
      }
      return false;
    }
  }

  /**
   * 校验屏幕当前是否可安全删除（不执行任何删除或状态变更）：
   * 1. 校验屏幕存在且非主屏（除非 allowPrimary）；
   * 2. 检查镜像删除能力（离线允许走 tombstone，旧镜像直接报错）；
   * 3. 校验无运行中常驻应用（除非对 ephemeral 屏显式传 allowStopEphemeralApps）、无活跃任务、无 CDP 占用、无待答登录卡、无他人接管。
   */
  async assertDeletable(screenId: string, options: DeleteDesktopScreenOptions = {}): Promise<DesktopScreenMeta> {
    let meta = this.resolve(screenId);
    if (!meta) {
      throw new DesktopScreenError(404, "screen_not_found", "屏幕不存在。");
    }
    if (meta.kind === "primary" && !options.allowPrimary) {
      throw new DesktopScreenError(409, "cannot_delete_primary", "默认主屏不能删除。");
    }

    if (!options.force) {
      let remoteScreens: DesktopScreen[] | undefined;
      if ((!this.healthLoaded || this.hasCapability("desktop-apps")) && this.isDesktopConfigured()) {
        try {
          remoteScreens = (await this.refreshHealth()).screens;
        } catch {
          // desktopd 离线或暂不可达：允许走离线 tombstone 队列，待重连后 reconcile 补删
        }
      }
      // await 之后重新解析，防止并发删除重复进入
      meta = this.resolve(screenId);
      if (!meta) {
        throw new DesktopScreenError(404, "screen_not_found", "屏幕不存在。");
      }
      if (meta.kind === "primary" && !options.allowPrimary) {
        throw new DesktopScreenError(409, "cannot_delete_primary", "默认主屏不能删除。");
      }
      if (this.healthLoaded && !this.hasCapability("screen-delete")) {
        throw new DesktopScreenError(409, "desktop_upgrade_required", UPGRADE_DESKTOP_IMAGE_ERROR);
      }

      const allowCascadeEphemeralApps = Boolean(options.allowStopEphemeralApps && meta.kind === "ephemeral");
      if (!allowCascadeEphemeralApps) {
        const liveScreen = (remoteScreens ?? this.runtime.desktopEvents.screens).find((s) => s.id === screenId);
        if ((liveScreen?.managedAppsRunning ?? 0) > 0) {
          const names = liveScreen?.managedAppNames?.length ? `（${liveScreen.managedAppNames.join("、")}）` : "";
          throw new DesktopScreenError(
            409,
            "screen_has_managed_apps",
            `屏幕上仍有 ${liveScreen!.managedAppsRunning} 个运行中的常驻应用${names}，请先停掉后再删除。`,
          );
        }
      }

      const activeJob = this.hasActiveJobOnScreen(screenId, options.ignoreJobId);
      if (activeJob) {
        throw new DesktopScreenError(409, "screen_in_use", `屏幕正在被任务「${activeJob.title}」使用，请等任务结束后再删除。`);
      }

      const connections = activeDesktopScreenConnections(this.runtime, screenId, {
        ignoreJobId: options.ignoreJobId,
        ignoreSession: options.ignoreSession,
      });
      if (connections.length > 0) {
        throw new DesktopScreenError(409, "screen_in_use", "屏幕当前有正在连接的浏览器会话，请先结束后再删除。");
      }

      if (this.hasPendingLoginApproval(screenId)) {
        throw new DesktopScreenError(409, "screen_in_use", "屏幕上有待处理的登录确认卡，请先处理完再删除。");
      }

      const control = this.runtime.desktopControl.state(options.allowReleaseClient ?? "", screenId);
      if (control.taken && (!options.allowReleaseClient || !control.mine)) {
        throw new DesktopScreenError(409, "screen_taken", "另一位用户正在接管该屏幕，请等对方交还后再删除。");
      }
    }

    return meta;
  }

  /**
   * 删除屏幕：
   * 1. 拒绝删除活跃助手主屏（除非 allowPrimary: true）；
   * 2. 检查镜像删除能力（离线允许落 deleting tombstone，已连旧镜像则诚实报错）；
   * 3. 校验无运行中常驻应用（ephemeral 传入 allowStopEphemeralApps 可级联停掉一次性应用）、无活跃任务、无 CDP 占用、无待答登录审批卡、无他人接管（允许释放当前操作者自己的锁）；
   * 4. 清理接管锁、内存脱敏凭据与会话绑定，写入 deleting tombstone 并广播事件；
   * 5. 尝试远程 DELETE /api/screens/:id（force 时带 ?force=1；200/404 清除 tombstone，离线/网络失败保留待重连补删）。
   */
  async deleteScreen(screenId: string, options: DeleteDesktopScreenOptions = {}): Promise<DeleteDesktopScreenResult> {
    const meta = await this.assertDeletable(screenId, options);
    const allowCascadeEphemeralApps = Boolean(options.allowStopEphemeralApps && meta.kind === "ephemeral");

    this.runtime.desktopControl.clearScreen(screenId);
    clearFilledSecrets(this.runtime, screenId);
    clearLoginScreenCache(this.runtime, screenId);
    deleteScreenProxySecret(this.runtime.home, screenId);
    this.clearBindingsForScreens(new Set([screenId]));
    this.keepRunningScreens.delete(screenId);
    this.keepRunningVersion.set(screenId, (this.keepRunningVersion.get(screenId) ?? 0) + 1);

    const now = new Date().toISOString();
    const existing = this.screens.get(screenId);
    const forceDelete = Boolean(options.force || allowCascadeEphemeralApps || existing?.forceDelete);
    const tombstone: StoredDesktopScreen = existing
      ? { ...existing, status: "deleting", deletingSince: existing.deletingSince ?? now, ...(forceDelete ? { forceDelete: true } : {}) }
      : {
          id: screenId,
          assistantId: meta.assistantId,
          kind: meta.kind,
          ...(meta.name !== undefined ? { name: meta.name } : {}),
          ...(meta.purpose !== undefined ? { purpose: meta.purpose } : {}),
          loginIsolation: meta.loginIsolation,
          ...(meta.owner !== undefined ? { owner: cloneOwner(meta.owner) } : {}),
          ...(meta.instanceId !== undefined ? { instanceId: meta.instanceId } : {}),
          status: "deleting",
          createdAt: meta.createdAt ?? now,
          deletingSince: now,
          ...(forceDelete ? { forceDelete: true } : {}),
        };
    this.screens.set(screenId, tombstone);
    this.save();
    this.runtime.desktopEvents?.emit();
    await this.runtime.router?.resetDeletedDesktopScreen?.(screenId);

    let remoteDeleted = false;
    if (this.hasCapability("screen-delete")) {
      remoteDeleted = await this.tryDeleteRemote(screenId, forceDelete);
    }
    return { deleted: true, remoteDeleted };
  }

  private isRouterSessionValid(assistantId: string, place: Place, activeAssistants: Set<string>): boolean {
    if (!activeAssistants.has(assistantId)) return false;
    if (place.groupId) {
      const group = this.runtime.store.group(place.groupId);
      return Boolean(group && group.members.includes(assistantId));
    }
    if (place.topicId) {
      return Boolean(this.runtime.store.assistantTopic(assistantId, place.topicId));
    }
    return true;
  }

  /**
   * 进程启动恢复（必须在 jobs.recover() 之后执行）：
   * - 清理所属助手已不存在的残留屏；
   * - 清理死亡/已完成任务的 ephemeral 屏；
   * - 仅保护归属匹配的待答 Router 登录审批卡对应的会话临时屏，并精确恢复其会话绑定（多待答按最新卡）；
   * - 无有效待答登录卡、已过期或归属已变化的临时屏标为 deleting（forceDelete），绝不无条件保留；
   * - 清理失效或跨助手错配的 sessionBindings，保留未完成的 deleting tombstone 等待 reconcile 补删。
   */
  recover(): void {
    const now = new Date().toISOString();
    const activeAssistants = new Set(this.runtime.store.assistants().map((a) => a.id));
    type PendingRouterLogin = {
      assistantId: string;
      sessionKey: string;
      createdAt: string;
      approvalId: string;
    };
    const pendingRouterLoginsByScreen = new Map<string, PendingRouterLogin[]>();
    for (const approval of this.runtime.store.pendingApprovals()) {
      if (approval.status !== "pending" || (!approval.login && !approval.browserHandoff) || approval.source !== "router") continue;
      const place = placeOf(approval);
      if (!this.isRouterSessionValid(approval.assistantId, place, activeAssistants)) continue;
      const screenId = approval.browserHandoff?.screenId ?? approval.login?.screenId ?? this.primaryScreenId(approval.assistantId);
      const sKey = sessionKey(approval.assistantId, place);
      const list = pendingRouterLoginsByScreen.get(screenId) ?? [];
      list.push({
        assistantId: approval.assistantId,
        sessionKey: sKey,
        createdAt: approval.createdAt ?? "",
        approvalId: approval.id,
      });
      pendingRouterLoginsByScreen.set(screenId, list);
    }

    let changed = false;
    const removedScreenIds = new Set<string>();
    const restoredBindings = new Map<string, { screenId: string; approvalAt: string; screenCreatedAt: string }>();
    const registerRestoredBinding = (sKey: string, screenId: string, approvalAt: string, screenCreatedAt: string) => {
      const current = restoredBindings.get(sKey);
      if (!current) {
        restoredBindings.set(sKey, { screenId, approvalAt, screenCreatedAt });
        return;
      }
      const cmp = approvalAt.localeCompare(current.approvalAt)
        || screenCreatedAt.localeCompare(current.screenCreatedAt)
        || screenId.localeCompare(current.screenId);
      if (cmp > 0) {
        restoredBindings.set(sKey, { screenId, approvalAt, screenCreatedAt });
      }
    };

    for (const [id, record] of this.screens) {
      if (record.status === "deleting") {
        if (!record.deletingSince) {
          record.deletingSince = now;
          changed = true;
        }
        continue;
      }
      if (!activeAssistants.has(record.assistantId)) {
        record.status = "deleting";
        record.deletingSince = now;
        record.forceDelete = true;
        removedScreenIds.add(id);
        changed = true;
        continue;
      }
      if (record.kind === "ephemeral") {
        if (record.owner?.kind === "job") {
          if (!this.isJobLive(record.owner.jobId)) {
            record.status = "deleting";
            record.deletingSince = now;
            record.forceDelete = true;
            removedScreenIds.add(id);
            changed = true;
            const job = this.runtime.store.job(record.owner.jobId);
            if (job?.desktop?.mode === "ephemeral" && job.desktop.screenId === id && !job.desktop.destroyedAt) {
              this.runtime.store.saveJob({ ...job, desktop: { ...job.desktop, destroyedAt: now } });
            }
          }
        } else {
          const candidates = (pendingRouterLoginsByScreen.get(id) ?? []).filter((item) => {
            if (item.assistantId !== record.assistantId) return false;
            if (record.owner?.kind === "session") {
              return item.sessionKey === record.owner.sessionKey;
            }
            return true;
          });
          if (candidates.length > 0) {
            for (const match of candidates) {
              registerRestoredBinding(match.sessionKey, id, match.createdAt, record.createdAt);
            }
          } else {
            record.status = "deleting";
            record.deletingSince = now;
            record.forceDelete = true;
            removedScreenIds.add(id);
            changed = true;
          }
        }
      }
    }

    this.ephemeralSessionBindings.clear();
    for (const [sKey, entry] of restoredBindings) {
      this.ephemeralSessionBindings.set(sKey, entry.screenId);
    }
    if (removedScreenIds.size > 0) {
      for (const removedId of removedScreenIds) {
        deleteScreenProxySecret(this.runtime.home, removedId);
      }
      if (this.clearBindingsForScreens(removedScreenIds)) {
        changed = true;
      }
    }
    for (const [key, screenId] of this.sessionBindings) {
      const meta = this.resolve(screenId);
      const inferred = key.includes("@") ? key.slice(0, key.indexOf("@")) : key;
      if (!meta || (inferred && activeAssistants.has(inferred) && meta.assistantId !== inferred)) {
        this.sessionBindings.delete(key);
        changed = true;
      }
    }
    for (const screenId of [...this.keepRunningScreens]) {
      const meta = this.resolve(screenId);
      if (!meta || meta.kind === "ephemeral") {
        this.keepRunningScreens.delete(screenId);
        changed = true;
      }
    }

    if (changed) {
      this.save();
      this.runtime.desktopEvents?.emit();
    }
    if (this.runtime.desktopEvents?.connected && (this.hasCapability("screen-delete") || this.supportsKeepRunning())) {
      void this.reconcile();
    }
  }

  /**
   * desktopd 连通后同步对账：
   * - 逐一补删 deleting tombstone；
   * - 清扫 desktopd 侧存在但 Hob 未知且已停止/超时的孤儿临时屏。
   */
  async reconcile(remoteScreens?: DesktopScreen[]): Promise<void> {
    if (remoteScreens) this.pendingReconcileScreens = remoteScreens;
    if (this.reconcileInFlight) {
      this.reconcileQueued = true;
      return this.reconcileInFlight;
    }
    this.reconcileInFlight = (async () => {
      do {
        this.reconcileQueued = false;
        const snapshot = this.pendingReconcileScreens;
        this.pendingReconcileScreens = undefined;
        await this.runReconcilePass(snapshot);
      } while (this.reconcileQueued);
    })().finally(() => {
      this.reconcileInFlight = undefined;
    });
    return this.reconcileInFlight;
  }

  private async runReconcilePass(remoteScreens?: DesktopScreen[]): Promise<void> {
    const activePrimaryIds = new Set(this.runtime.store.assistants().map((a) => this.primaryScreenId(a.id)));
    const deletedInThisPass = new Set<string>();

    if (this.hasCapability("screen-delete")) {
      const tombstones = [...this.screens.values()]
        .filter((record) => record.status === "deleting")
        .map((record) => ({ id: record.id, kind: record.kind, forceDelete: Boolean(record.forceDelete) }));
      for (const item of tombstones) {
        if (item.kind === "primary" && activePrimaryIds.has(item.id)) {
          // 同 ID 助手已重新活跃：丢弃过期主屏 tombstone，绝不误删现役主屏
          this.removeTombstone(item.id);
          continue;
        }
        if (await this.tryDeleteRemote(item.id, item.forceDelete)) {
          deletedInThisPass.add(item.id);
        }
      }
    }

    const observed = remoteScreens ?? this.runtime.desktopEvents.screens;

    // 同步主屏/长期屏的「保持运行」设置：跨 Hob 与 desktopd 各自重启保持一致
    if (this.supportsKeepRunning()) {
      const observedById = new Map(observed.map((screen) => [screen.id, screen]));
      for (const screenId of [...this.keepRunningScreens]) {
        if (this.keepRunningLocks.has(screenId)) continue;
        const meta = this.resolve(screenId);
        if (!meta || meta.kind === "ephemeral") continue;
        if (observedById.get(screenId)?.keepRunning === true) continue;
        const verBefore = this.keepRunningVersion.get(screenId) ?? 0;
        await this.withKeepRunningLock(screenId, async () => {
          if ((this.keepRunningVersion.get(screenId) ?? 0) !== verBefore) return;
          if (!this.keepRunningScreens.has(screenId)) return;
          const latestMeta = this.resolve(screenId);
          if (!latestMeta || latestMeta.kind === "ephemeral") return;
          await this.runtime.desktop.request(`/api/screens/${encodeURIComponent(screenId)}/keep-running`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(this.keepRunningPayload(latestMeta, true)),
            signal: AbortSignal.timeout(10_000),
          }).catch(() => undefined);
        });
      }

      let absorbed = false;
      for (const screen of observed) {
        if (screen.keepRunning !== true || screen.ephemeral) continue;
        if (this.keepRunningScreens.has(screen.id) || this.keepRunningLocks.has(screen.id)) continue;
        // 仅当本进程从未显式变更过该屏的 keepRunning 时才从 desktopd 吸收（如 Hob 重建数据目录而 desktopd 保留了设置）
        if ((this.keepRunningVersion.get(screen.id) ?? 0) > 0) continue;
        const meta = this.resolve(screen.id);
        if (!meta || meta.kind === "ephemeral") continue;
        this.keepRunningScreens.add(screen.id);
        absorbed = true;
      }
      if (absorbed) {
        this.save();
        this.runtime.desktopEvents?.emit();
      }
    }

    if (!this.hasCapability("screen-delete") || !observed.length) return;

    const knownIds = new Set<string>([...this.screens.keys(), ...activePrimaryIds, ...deletedInThisPass]);
    const usersByScreen = desktopScreenUsers(this.runtime);
    const nowMs = Date.now();
    for (const screen of observed) {
      if (!screen.ephemeral || knownIds.has(screen.id)) continue;
      if (screen.viewers > 0) continue;
      if ((screen.managedAppsRunning ?? 0) > 0) continue;
      if (this.runtime.desktopControl.state("", screen.id).taken) continue;
      if ((usersByScreen[screen.id]?.length ?? 0) > 0) continue;
      const stale = !screen.running
        || (screen.lastActiveAt !== null && nowMs - activityMs(screen) >= ORPHAN_EPHEMERAL_STALE_MS);
      if (!stale) continue;
      await this.runtime.desktop.request(`/api/screens/${encodeURIComponent(screen.id)}`, { method: "DELETE" })
        .catch(() => undefined);
    }
  }

  /**
   * 助手归档时清理该助手的主屏与全部扩展屏：
   * - 释放接管锁、内存脱敏凭据与会话绑定；
   * - 将主屏与扩展屏转入 deleting tombstone 并尝试远程删除；
   * - desktopd 离线或旧镜像时保留 tombstone，绝不阻断助手归档。
   */
  async cleanupAssistant(assistantId: string): Promise<void> {
    const primaryId = this.primaryScreenId(assistantId);
    const ownedRecords = [...this.screens.values()].filter((record) => record.assistantId === assistantId);
    const screenIds = new Set<string>([primaryId, ...ownedRecords.map((r) => r.id)]);

    let keepChanged = false;
    for (const id of screenIds) {
      this.runtime.desktopControl.clearScreen(id);
      clearFilledSecrets(this.runtime, id);
      clearLoginScreenCache(this.runtime, id);
      deleteScreenProxySecret(this.runtime.home, id);
      if (this.keepRunningScreens.delete(id)) {
        keepChanged = true;
        this.keepRunningVersion.set(id, (this.keepRunningVersion.get(id) ?? 0) + 1);
      }
    }
    const bindingsChanged = this.clearBindingsForScreens(screenIds, assistantId) || keepChanged;

    const desktopConfigured = this.isDesktopConfigured();
    if (!desktopConfigured && ownedRecords.length === 0) {
      if (bindingsChanged) this.save();
      return;
    }

    const now = new Date().toISOString();
    for (const record of ownedRecords) {
      record.status = "deleting";
      record.deletingSince ??= now;
      record.forceDelete = true;
    }
    if (desktopConfigured && !this.screens.has(primaryId)) {
      this.screens.set(primaryId, {
        id: primaryId,
        assistantId,
        kind: "primary",
        loginIsolation: "shared",
        status: "deleting",
        createdAt: now,
        deletingSince: now,
        forceDelete: true,
      });
    }

    this.save();
    this.runtime.desktopEvents?.emit();

    if (desktopConfigured && !this.healthLoaded) {
      try {
        await this.refreshHealth();
      } catch {
        // 离线时保留 tombstone，待重连后 reconcile 补删
      }
    }

    if (this.hasCapability("screen-delete")) {
      for (const id of screenIds) {
        if (this.screens.get(id)?.status === "deleting") {
          await this.tryDeleteRemote(id, true);
        }
      }
    }
  }
}
