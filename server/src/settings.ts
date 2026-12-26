// 界面可改的设置（数据库里的 system/settings.json），带 revision（写入走 CAS）。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ClaudeCodeSettings,
  DesktopProxyPreset,
  MemoryConfig,
  MemoryProvider,
  ModelPick,
  ModelSettings,
  ProviderSettings,
  RemoteAccessMode,
  RosterEntry,
  Settings,
  SettingsFile,
  SettingsPatch,
  Theme,
  ThinkingLevel,
  ThinkingLevelMapSetting,
  TokenPrice,
} from "../../shared/types.ts";
import { defaultSearch, normalizeSearch } from "../../shared/search.ts";
import { checkImageSettings, givenImage, normalizeImageSettings } from "./image.ts";
import { checkEmbeddingSettings, givenEmbedding, normalizeEmbeddingSettings } from "./embedding.ts";
import { checkThinkingMap, isThinkingLevel } from "./models.ts";
import { normalizeThinkingMap } from "../../shared/thinking.ts";
import type { ModelScores } from "../../shared/types.ts";
import { createDefaultMemoryAdapters, memoryRegistry, MemoryRegistry } from "./memory/registry.ts";
import { checkProvider } from "./providers.ts";
import { checkTimezone } from "./time.ts";
import { systemDir } from "./config.ts";
import { userDb } from "./db.ts";
import { ownKeysOf } from "./quota.ts";
import { checkPrice } from "./usage-prices.ts";
import { currentUserContext, runInUserContext } from "./user-context.ts";
import { checkProxy, DEFAULT_NO_PROXY, normalizeNoProxy, normalizeProxy } from "./network-proxy.ts";
import { normalizeDesktopProxyPreset, normalizeDesktopProxyPresets, normalizeStoredDesktopProxyPresets, normalizeProxyPresetId } from "./desktop-proxy.ts";
import { PROACTIVE_ACTION_LIMITS, DEFAULT_PROACTIVE, isClockTime, isProactiveDailyLimit, isProactiveInterval, proactiveSettings } from "../../shared/proactive.ts";
import { DEFAULT_FEED, feedSettings, isFeedDailyLimit, isFeedSearchBudget } from "../../shared/feed.ts";
import {
  BACKGROUND_MODEL_CATEGORIES,
  BACKGROUND_SWITCHES,
  DEFAULT_BACKGROUND,
  backgroundSettings,
  isBackgroundModelCategory,
  mergeBackgroundModels,
  savedBackgroundModel,
} from "../../shared/background.ts";
import {
  DEFAULT_BACKUP_SETTINGS,
  isBackupClockTime,
  isBackupRetentionCount,
  normalizeBackupSettings,
} from "../../shared/backup.ts";
import {
  CLEANUP_DISK_FREE_MAX,
  CLEANUP_DISK_FREE_MIN,
  CLEANUP_JOB_DAYS_MAX,
  CLEANUP_JOB_DAYS_MIN,
  CLEANUP_JOB_MAX_GB_MAX,
  DEFAULT_CLEANUP,
  cleanupSettings,
  isDiskFreeMinPercent,
  isJobWorkDays,
  isJobWorkMaxGb,
} from "../../shared/cleanup.ts";
import type { BackgroundModelSettings, BackgroundSettings, BackupSettings, CleanupSettings, FeedSettings, ProactiveSettings } from "../../shared/types.ts";
import { DEFAULT_AVATAR_SERIES, isAvatarSeriesId } from "../../shared/avatar-series.ts";
import type { Locale } from "../../shared/i18n.ts";

const FILE = "system/settings.json";
const THEMES: Theme[] = ["system", "light", "dark"];
const DEFAULT_CONVERSATION_THINKING: ThinkingLevel = "low";
const DEFAULT_WORK_THINKING: ThinkingLevel = "high";

/** config.json 里搬过来的旧模型设置。 */
export interface LegacyModels {
  conversation?: string;
  conversationThinking?: string;
  work?: string;
  workThinking?: string;
}

/** 读 HOB_HOME/system/config.json 里还没搬走的模型字段（启动在建 settings 之前调）。 */
export function readLegacyModels(home: string): LegacyModels | undefined {
  const file = join(systemDir(home), "config.json");
  if (!existsSync(file)) return undefined;
  let stored: Record<string, unknown>;
  try {
    stored = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch (error) {
    throw new Error(`读取 ${file} 失败：${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  const text = (key: string) => (typeof stored[key] === "string" ? String(stored[key]).trim() : undefined);
  const legacy: LegacyModels = {
    conversation: text("routerModel"),
    conversationThinking: text("routerThinking"),
    work: text("workerModel"),
    workThinking: text("workerThinking"),
  };
  return Object.values(legacy).some(Boolean) ? legacy : undefined;
}

/**
 * 一个模型都没配时的名单：只从 config.json 搬来的旧设置里取，没有就是空的（没有服务商时名单就是空的）。
 * 两个角色都用它，思考档沿用旧的默认（对话 low、任务执行 high）。
 */
export function seedModels(legacy?: LegacyModels): ModelSettings {
  const conversation = legacy?.conversation || legacy?.work || "";
  const work = legacy?.work || conversation;
  const refs = [...new Set([conversation, work].filter(Boolean))];
  return {
    roster: refs.map((ref) => ({ ref, note: "" })),
    conversation: {
      ref: conversation,
      thinking: isThinkingLevel(legacy?.conversationThinking) ? legacy!.conversationThinking! : DEFAULT_CONVERSATION_THINKING,
    },
    work: {
      ref: work,
      thinking: isThinkingLevel(legacy?.workThinking) ? legacy!.workThinking! : DEFAULT_WORK_THINKING,
    },
  };
}

export function systemTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export function defaultSettings(timezone = systemTimezone(), models: ModelSettings = seedModels()): Settings {
  return {
    general: { theme: "system", timezone, avatarBackground: true, avatarSeries: DEFAULT_AVATAR_SERIES, proxy: "", noProxy: DEFAULT_NO_PROXY, aboutYou: { name: "", language: "", notes: "" }, proactive: { ...DEFAULT_PROACTIVE }, feed: { ...DEFAULT_FEED }, background: { ...DEFAULT_BACKGROUND } },
    providers: [],
    models,
    image: { source: "off" },
    search: defaultSearch(),
    desktop: { url: "", enabled: false },
    claude: { enabled: false, plan: "pro", executable: "" },
    work: { maxJobs: 2, jobStallMinutes: 15, routerStallMinutes: 6 },
    push: { email: "" },
    backup: { ...DEFAULT_BACKUP_SETTINGS },
    cleanup: { ...DEFAULT_CLEANUP },
  };
}

function text(value: unknown, fallback: string): string {
  return typeof value === "string" ? value.trim() : fallback;
}

function int(value: unknown, fallback: number, min: number, max: number): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** 自定义思考档：键是模型 ref，值是这个模型的档位表；坏的项丢掉，不影响其他项。 */
function normalizeThinking(raw: unknown): Record<string, ThinkingLevelMapSetting> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, ThinkingLevelMapSetting> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const ref = key.trim();
    const clean = normalizeThinkingMap(value);
    if (ref && clean) out[ref] = clean;
  }
  return Object.keys(out).length ? out : undefined;
}

export function validScores(value: unknown): value is ModelScores {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const scores = value as Record<string, unknown>;
  return ["smart", "cost", "speed"].every((key) => typeof scores[key] === "number" && Number.isInteger(scores[key]) && (scores[key] as number) >= 0 && (scores[key] as number) <= 100);
}

/** 名单：去掉空的和重复的；角色必须在名单里，不在就退到角色的默认值。 */
function normalizeModels(raw: unknown, base: ModelSettings): ModelSettings {
  const input = (raw ?? {}) as Partial<ModelSettings>;
  let roster: RosterEntry[] = base.roster;
  if (Array.isArray(input.roster)) {
    roster = [];
    const seen = new Set<string>();
    for (const entry of input.roster) {
      const ref = typeof entry?.ref === "string" ? entry.ref.trim() : "";
      if (!ref || seen.has(ref)) continue;
      seen.add(ref);
      roster.push({
        ref,
        note: typeof entry.note === "string" ? entry.note.trim() : "",
        ...(validScores(entry.scores) ? { scores: { smart: entry.scores.smart, cost: entry.scores.cost, speed: entry.scores.speed } } : {}),
        ...(typeof entry.scoresConfirmed === "boolean" ? { scoresConfirmed: entry.scoresConfirmed } : {}),
        ...(isThinkingLevel(entry.thinking) ? { thinking: entry.thinking } : {}),
      });
    }
  }
  const pick = (value: unknown, fallback: ModelPick): ModelPick => {
    const raw = (value ?? {}) as Partial<ModelPick>;
    const ref = typeof raw.ref === "string" ? raw.ref.trim() : "";
    const usable = roster.some((entry) => entry.ref === ref) ? ref : roster.some((entry) => entry.ref === fallback.ref) ? fallback.ref : (roster[0]?.ref ?? "");
    return {
      ref: usable,
      thinking: isThinkingLevel(raw.thinking) ? raw.thinking : fallback.thinking,
    };
  };
  const conversation = pick(input.conversation, base.conversation);
  const work = pick(input.work, base.work);
  const normalizeBgPick = (value: unknown, fallbackThinking: ThinkingLevel): ModelPick | undefined => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const raw = value as Partial<ModelPick>;
    const ref = typeof raw.ref === "string" ? raw.ref.trim() : "";
    if (!ref || !roster.some((entry) => entry.ref === ref)) return undefined;
    return {
      ref,
      thinking: isThinkingLevel(raw.thinking) ? raw.thinking : fallbackThinking,
    };
  };
  const hasRawBg = input.background !== undefined && input.background !== null && typeof input.background === "object" && !Array.isArray(input.background);
  const rawBg = hasRawBg ? (input.background as Record<string, unknown>) : undefined;
  const background: BackgroundModelSettings = {};
  for (const category of BACKGROUND_MODEL_CATEGORIES) {
    const fallbackThinking: ThinkingLevel = category === "feed" ? work.thinking : "off";
    let chosen: ModelPick | undefined;
    if (rawBg) {
      if (Object.prototype.hasOwnProperty.call(rawBg, category)) {
        chosen = normalizeBgPick(rawBg[category], fallbackThinking);
      } else if (category === "assist" && input.suggest !== undefined) {
        chosen = normalizeBgPick(input.suggest, "off");
      }
    } else if (category === "assist" && input.suggest !== undefined) {
      chosen = normalizeBgPick(input.suggest, "off");
    } else {
      const prev = savedBackgroundModel(base, category);
      chosen = prev && roster.some((entry) => entry.ref === prev.ref) ? prev : undefined;
    }
    if (chosen) background[category] = chosen;
  }
  const suggest = background.assist;
  let vision: ModelPick | undefined;
  if (input.vision !== undefined) {
    vision = normalizeBgPick(input.vision, "off");
  } else if (base.vision && roster.some((entry) => entry.ref === base.vision!.ref)) {
    vision = base.vision;
  }
  const thinking = input.thinking === undefined ? undefined : normalizeThinking(input.thinking);
  return {
    roster,
    conversation,
    work,
    ...(suggest !== undefined ? { suggest } : {}),
    ...(Object.keys(background).length ? { background } : {}),
    ...(vision ? { vision } : {}),
    ...(input.thinkingChoice === "auto" || input.thinkingChoice === "fixed" ? { thinkingChoice: input.thinkingChoice } : {}),
    ...(input.compaction === "basic" ? { compaction: "basic" } : {}),
    ...(thinking ? { thinking } : {}),
    ...(Array.isArray(input.sharedSeen) && input.sharedSeen.length ? { sharedSeen: input.sharedSeen.filter((ref) => typeof ref === "string") } : {}),
  };
}

/** 服务商：不合法的一项丢掉（比如手改坏了文件）并输出脱敏告警，不影响其他项；Key 不在这里。 */
function normalizeProviders(raw: unknown): ProviderSettings[] {
  if (!Array.isArray(raw)) return [];
  const providers: ProviderSettings[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const id = typeof (entry as { id?: unknown } | undefined)?.id === "string" ? String((entry as { id: string }).id) : "";
    if (!id) continue;
    try {
      const provider = checkProvider(id, entry);
      if (seen.has(provider.id)) continue;
      seen.add(provider.id);
      providers.push(provider);
    } catch {
      const safeId = id.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64);
      console.warn(`[hob] 已跳过无效的服务商配置项「${safeId}」，请检查设置文件并在设置页重新配置。`);
    }
  }
  return providers;
}

/** 每百万 token 的单价的四项，键名固定。 */
function normalizePrices(raw: unknown): Record<string, TokenPrice> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const prices: Record<string, TokenPrice> = {};
  for (const [model, price] of Object.entries(raw as Record<string, unknown>)) {
    const id = model.trim();
    if (!id) continue;
    try {
      prices[id] = checkPrice(price);
    } catch {
      // 这一项坏了：跳过，不影响其他模型
    }
  }
  return prices;
}

/** 主动联系：格式不对的项退回已有的值（手改坏文件不影响启动）；旧设置里的 times 丢掉，用默认间隔。 */
function normalizeProactive(raw: unknown, base: ProactiveSettings): ProactiveSettings {
  const input = (raw ?? {}) as Partial<ProactiveSettings>;
  return {
    enabled: typeof input.enabled === "boolean" ? input.enabled : base.enabled,
    intervalMinutes: isProactiveInterval(input.intervalMinutes) ? input.intervalMinutes : base.intervalMinutes,
    actionLimit: typeof input.actionLimit === "number" && PROACTIVE_ACTION_LIMITS.includes(input.actionLimit) ? input.actionLimit : (base.actionLimit ?? 2),
    dailyLimit: isProactiveDailyLimit(input.dailyLimit) ? input.dailyLimit : base.dailyLimit,
    quietStart: isClockTime(input.quietStart) ? input.quietStart : base.quietStart,
    quietEnd: isClockTime(input.quietEnd) ? input.quietEnd : base.quietEnd,
  };
}

/** 首页动态：格式不对的项退回已有的值（手改坏文件不影响启动）。 */
function normalizeFeed(raw: unknown, base: FeedSettings): FeedSettings {
  const input = (raw ?? {}) as Partial<FeedSettings>;
  return {
    enabled: typeof input.enabled === "boolean" ? input.enabled : base.enabled,
    dailyLimit: isFeedDailyLimit(input.dailyLimit) ? input.dailyLimit : base.dailyLimit,
    searchBudget: isFeedSearchBudget(input.searchBudget) ? input.searchBudget : base.searchBudget,
  };
}

/** 后台功能：旧设置缺的项按开，认不出的值也按开；开关只有一个值的只有布尔。 */
function normalizeBackground(raw: unknown, base: BackgroundSettings): BackgroundSettings {
  const input = (raw ?? {}) as Partial<BackgroundSettings>;
  return {
    followUp: typeof input.followUp === "boolean" ? input.followUp : base.followUp,
    homeSuggestions: typeof input.homeSuggestions === "boolean" ? input.homeSuggestions : base.homeSuggestions,
    sedimentHint: typeof input.sedimentHint === "boolean" ? input.sedimentHint : base.sedimentHint,
    topicName: typeof input.topicName === "boolean" ? input.topicName : base.topicName,
    lookEmblem: typeof input.lookEmblem === "boolean" ? input.lookEmblem : base.lookEmblem,
  };
}

/** 定期清理：格式不对的项退回已有的值（手改坏文件不影响启动）。 */
function normalizeCleanup(raw: unknown, base: CleanupSettings): CleanupSettings {
  const input = (raw ?? {}) as Partial<CleanupSettings>;
  return {
    enabled: typeof input.enabled === "boolean" ? input.enabled : base.enabled,
    jobWorkDays: isJobWorkDays(input.jobWorkDays) ? input.jobWorkDays : base.jobWorkDays,
    jobWorkMaxGb: isJobWorkMaxGb(input.jobWorkMaxGb) ? input.jobWorkMaxGb : base.jobWorkMaxGb,
    diskFreeMinPercent: isDiskFreeMinPercent(input.diskFreeMinPercent)
      ? input.diskFreeMinPercent
      : base.diskFreeMinPercent,
    jobWork: typeof input.jobWork === "boolean" ? input.jobWork : base.jobWork,
    cache: typeof input.cache === "boolean" ? input.cache : base.cache,
    migrationBackups: typeof input.migrationBackups === "boolean"
      ? input.migrationBackups
      : base.migrationBackups,
  };
}

/** 把读到的（或补丁里的）内容规整成合法设置：不合法的项退回默认值，时区不合法直接报错。 */
function normalize(raw: unknown, base: Settings): Settings {
  const input = (raw ?? {}) as Partial<Settings>;
  const general = (input.general ?? {}) as Partial<Settings["general"]>;
  const about = (general.aboutYou ?? {}) as Partial<Settings["general"]["aboutYou"]>;
  const work = (input.work ?? {}) as Partial<Settings["work"]>;
  const push = (input.push ?? {}) as Partial<Settings["push"]>;
  const theme = text(general.theme, base.general.theme) as Theme;
  const rawSaveTo = general.passwordsSaveTo !== undefined ? general.passwordsSaveTo : base.general.passwordsSaveTo;
  const passwordsSaveTo = typeof rawSaveTo === "string" && rawSaveTo.trim() ? rawSaveTo.trim() : undefined;
  const prices = normalizePrices(input.usage?.prices);
  return {
    general: {
      theme: THEMES.includes(theme) ? theme : base.general.theme,
      ...(general.locale === "zh-CN" || general.locale === "en" ? { locale: general.locale as Locale } : base.general.locale ? { locale: base.general.locale } : {}),
      timezone: checkTimezone(text(general.timezone, "") || base.general.timezone),
      ...(passwordsSaveTo ? { passwordsSaveTo } : {}),
      avatarBackground: typeof general.avatarBackground === "boolean" ? general.avatarBackground : base.general.avatarBackground !== false,
      // 不认识的 id 原样留着（自己设计的系列被删、插件被卸载）：登记表看到它不在了会退回火苗并说清原因
      avatarSeries: typeof general.avatarSeries === "string" && general.avatarSeries.trim() ? general.avatarSeries : (base.general.avatarSeries ?? DEFAULT_AVATAR_SERIES),
      avatarAutoGenerate: typeof general.avatarAutoGenerate === "boolean" ? general.avatarAutoGenerate : base.general.avatarAutoGenerate !== false,
      proxy: normalizeProxy(general.proxy, base.general.proxy),
      noProxy: normalizeNoProxy(general.noProxy, base.general.noProxy),
      aboutYou: {
        name: text(about.name, base.general.aboutYou.name),
        language: text(about.language, base.general.aboutYou.language),
        notes: text(about.notes, base.general.aboutYou.notes),
      },
      proactive: normalizeProactive(general.proactive, proactiveSettings(base.general)),
      feed: normalizeFeed(general.feed, feedSettings(base.general)),
      background: normalizeBackground(general.background, backgroundSettings(base.general)),
    },
    models: normalizeModels(input.models, base.models),
    providers: normalizeProviders(input.providers ?? base.providers),
    image: normalizeImageSettings(input.image, base.image),
    knowledge: { embedding: normalizeEmbeddingSettings(input.knowledge?.embedding, base.knowledge?.embedding ?? { source: "off" }) },
    search: normalizeSearch(input.search ?? base.search),
    desktop: (() => {
      const proxyPresets = normalizeStoredDesktopProxyPresets(
        input.desktop?.proxyPresets !== undefined ? input.desktop.proxyPresets : base.desktop?.proxyPresets,
      );
      const rawDefaultProxyPresetId = input.desktop?.defaultProxyPresetId !== undefined
        ? input.desktop.defaultProxyPresetId
        : base.desktop?.defaultProxyPresetId;
      let defaultProxyPresetId: string | undefined;
      if (typeof rawDefaultProxyPresetId === "string" && rawDefaultProxyPresetId.trim()) {
        try { defaultProxyPresetId = normalizeProxyPresetId(rawDefaultProxyPresetId); } catch { /* 损坏的默认代理按直连读取，原设置仍可由用户修复 */ }
      }
      return {
        url: typeof input.desktop?.url === "string" ? input.desktop.url : (base.desktop?.url ?? ""),
        enabled: typeof input.desktop?.enabled === "boolean" ? input.desktop.enabled : (base.desktop?.enabled ?? false),
        ...(input.desktop?.off ?? base.desktop?.off ? { off: true } : {}),
        ...(proxyPresets.length ? { proxyPresets } : {}),
        ...(defaultProxyPresetId ? { defaultProxyPresetId } : {}),
      };
    })(),
    claude: {
      enabled: input.claude?.enabled === true,
      plan: input.claude?.plan === "max" ? "max" : "pro",
      executable: typeof input.claude?.executable === "string" ? input.claude.executable.trim() : "",
    },
    skills: { disabled: Array.isArray(input.skills?.disabled) ? input.skills.disabled.filter((v): v is string => typeof v === "string") : (base.skills?.disabled ?? []) },
    work: {
      maxJobs: int(work.maxJobs, base.work.maxJobs, 1, 8),
      jobStallMinutes: int(work.jobStallMinutes, base.work.jobStallMinutes, 1, 24 * 60),
      routerStallMinutes: int(work.routerStallMinutes, base.work.routerStallMinutes, 1, 24 * 60),
    },
    push: { email: text(push.email, base.push.email) },
    cleanup: normalizeCleanup(input.cleanup, cleanupSettings(base)),
    ...(Object.keys(prices).length ? { usage: { prices } } : {}),
    backup: normalizeBackupSettings(input.backup, base.backup ?? DEFAULT_BACKUP_SETTINGS),
    ...(input.tailscale === "serve" || input.tailscale === "funnel" ? { tailscale: input.tailscale } : {}),
  };
}

/**
 * 旧 config.json 里那几项搬到 settings.json：只在 settings.json 还不存在时读一次，
 * 之后 config.json 里再出现这些键也不会被读。
 */
function legacySeed(home: string): SettingsPatch {
  const file = join(systemDir(home), "config.json");
  if (!existsSync(file)) return {};
  let stored: Record<string, unknown>;
  try {
    stored = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch (error) {
    throw new Error(`读取 ${file} 失败：${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  const seed: SettingsPatch = {};
  const general: Partial<Settings["general"]> = {};
  if (typeof stored.theme === "string") general.theme = stored.theme as Theme;
  if (typeof stored.timezone === "string" && stored.timezone.trim()) general.timezone = stored.timezone.trim();
  if (Object.keys(general).length) seed.general = general;
  const work: Partial<Settings["work"]> = {};
  if (typeof stored.maxJobs === "number") work.maxJobs = stored.maxJobs;
  if (typeof stored.routerStallMs === "number") {
    work.routerStallMinutes = Math.max(1, Math.round(stored.routerStallMs / 60_000));
  }
  if (Object.keys(work).length) seed.work = work;
  return seed;
}

/**
 * 旧数据把「推荐提问」关掉记成 models.suggest = null。现在开关在 general.background，模型只记用哪个：
 * 遇到 null 就删掉（跟随对话模型），并把三个当时跟着它一起停的功能记成关。迁过要立刻落盘。
 */
function takeLegacySuggestOff(raw: unknown): boolean {
  const settings = raw as { general?: { background?: Record<string, unknown> }; models?: { suggest?: unknown } } | undefined;
  if (!settings?.models || settings.models.suggest !== null) return false;
  delete settings.models.suggest;
  settings.general = {
    ...(settings.general ?? {}),
    background: { ...(settings.general?.background ?? {}), followUp: false, homeSuggestions: false, topicName: false },
  };
  return true;
}

export interface SettingsStoreOptions {
  /** config.json 里还没搬走的模型设置 */
  legacyModels?: LegacyModels;
  /** 运行时记忆注册表/管理器（与 runtime.memory 共用同一实例，避免双轨分裂） */
  memory?: MemoryRegistry;
  /** 可注入自定义环境变量（未显式传 memory 时用于构造隔离的默认注册表） */
  env?: NodeJS.ProcessEnv;
}

export class SettingsStore {
  /** 这份设置是谁的。服务商的地址能不能用看设置的主人，别人的请求里读到（共用模型、共用搜索）也一样；按读的人核，主人在内网的服务商会被当成无效的跳过。 */
  private readonly context = currentUserContext();
  private file: SettingsFile;
  /** 没有 models 节时的兜底（迁移只发生一次，之后以 settings.json 为准） */
  private readonly base: Settings;
  private readonly memoryRegistry: MemoryRegistry;
  /** 用户在设置里选过的记忆提供者；没选过就是 undefined（由注册表按部署/配置自动选型） */
  private memoryProvider?: MemoryProvider;

  constructor(
    readonly home: string,
    options: SettingsStoreOptions = {},
  ) {
    this.memoryRegistry =
      options.memory ??
      (options.env ? new MemoryRegistry(createDefaultMemoryAdapters({ home, env: options.env })) : memoryRegistry);
    this.base = defaultSettings(systemTimezone(), seedModels(options.legacyModels));
    const db = userDb(home);
    if (!db.has(FILE)) {
      this.file = { revision: 1, settings: normalize(legacySeed(home), this.base) };
      this.write();
      return;
    }
    const stored = db.read<Partial<SettingsFile> & { memory?: { provider?: unknown } }>(FILE, {});
    if (this.memoryRegistry.isProvider(stored.memory?.provider)) this.memoryProvider = stored.memory.provider;
    // 旧版的「推荐提问模型：关闭」是一个 null：现在开关和模型分开，
    // 迁移成「推荐提问关」，首页推荐和话题起名当时也跟着它没跑，一并记成关。
    const migratedSuggestOff = takeLegacySuggestOff(stored.settings);
    const legacyLocale = !stored.settings?.general?.locale
      && (db.has("system/seeded.json") || db.has("rules.json"));
    const normalized = normalize(stored.settings, this.base);
    this.file = {
      revision: Number.isFinite(stored.revision) ? Number(stored.revision) : 1,
      settings: legacyLocale ? { ...normalized, general: { ...normalized.general, locale: "zh-CN" } } : normalized,
    };
    // 旧文件没有 models 节、旧安装还没有 locale，或者刚迁完 suggest：迁移结果立即落盘。
    if (!stored.settings?.models || legacyLocale || migratedSuggestOff) this.write();
  }

  private writeCandidate(candidate: SettingsFile, memoryProvider = this.memoryProvider): void {
    // 记忆提供者单独一个顶层键：没写过就不写，别把“没选过”写成“选了本地记忆”
    userDb(this.home).write(FILE, {
      ...candidate,
      ...(memoryProvider ? { memory: { provider: memoryProvider } } : {}),
    });
  }

  private write(): void {
    this.writeCandidate(this.file, this.memoryProvider);
  }

  /** 先原子落盘，成功后再发布到内存，避免落盘失败留下脏状态。 */
  private commit(nextFile: SettingsFile, nextMemoryProvider = this.memoryProvider): SettingsFile {
    this.writeCandidate(nextFile, nextMemoryProvider);
    this.file = nextFile;
    this.memoryProvider = nextMemoryProvider;
    return this.get();
  }

  /** 他自己存的那份，改设置都从它改起。平时用 settings。 */
  get own(): Settings {
    return runInUserContext(this.context, () => normalize(this.file.settings, this.base));
  }

  /**
   * 实际按哪份办。自己没配图像生成、语义检索的用管理员提供的；
   * 管理员没让他用自己的 Key 时，他自己填的服务商、搜索、图像生成、语义检索都不算，填过的还留着，让用了接着有效。
   */
  get(): SettingsFile {
    const own = this.own, ownKeys = ownKeysOf(this.home), embedding = own.knowledge?.embedding;
    return {
      revision: this.file.revision,
      settings: {
        ...own,
        ...(ownKeys ? {} : { providers: [], search: own.search.map((provider) => ({ ...provider, enabled: false })) }),
        image: ownKeys && own.image.source !== "off" ? own.image : { source: givenImage(this.home) ? "given" : "off" },
        knowledge: { embedding: ownKeys && embedding && embedding.source !== "off" ? embedding : givenEmbedding(this.home)?.settings() ?? { source: "off" } },
      },
    };
  }

  get settings(): Settings {
    return this.get().settings;
  }

  /** 记忆提供者 + 连接状态 + 本地记忆摘要（Token / API Key 从不返回）。 */
  memory(): MemoryConfig {
    return this.memoryRegistry.buildConfig(this.home, this.file.revision, this.memoryProvider);
  }

  /**
   * 改记忆提供者（同一份 revision 做 CAS）。选未配好的外部提供者 → 报错，绝不静默回退。
   */
  setMemoryProvider(revision: number, provider: unknown): MemoryConfig | undefined {
    if (revision !== this.file.revision) return undefined;
    if (!this.memoryRegistry.isProvider(provider)) {
      throw new Error(`记忆来源无效：可选值为 ${this.memoryRegistry.providerIds().join(", ")}。`);
    }
    const adapter = this.memoryRegistry.get(provider);
    if (!adapter?.isConfigured(this.home)) {
      throw new Error(adapter?.notConfiguredError?.() ?? "记忆来源尚未配置完成。");
    }
    const nextFile: SettingsFile = { ...this.file, revision: this.file.revision + 1 };
    this.commit(nextFile, provider);
    return this.memory();
  }

  /**
   * 按节合并：revision 不是当前的 → 不动，返回 undefined（调用方回 409）。
   */
  patch(revision: number, patch: SettingsPatch): SettingsFile | undefined {
    if (revision !== this.file.revision) return undefined;
    const current = this.own;
    const general = patch.general ?? {};
    const models = patch.models ?? {};
    if (general.proxy !== undefined) checkProxy(general.proxy);
    if (general.passwordsSaveTo !== undefined && typeof general.passwordsSaveTo !== "string") {
      throw new Error("新登录保存位置无效。");
    }
    if (general.avatarSeries !== undefined && !isAvatarSeriesId(general.avatarSeries)) {
      throw new Error("头像系列无效。");
    }
    if (general.proactive !== undefined) {
      const proactive = general.proactive as unknown as Record<string, unknown>;
      if (proactive.enabled !== undefined && typeof proactive.enabled !== "boolean") {
        throw new Error("主动联系开关无效。");
      }
      if (proactive.intervalMinutes !== undefined && !isProactiveInterval(proactive.intervalMinutes)) {
        throw new Error("主动联系的间隔只能是 30、60、120、240 分钟。");
      }
      if (proactive.actionLimit !== undefined && !PROACTIVE_ACTION_LIMITS.includes(proactive.actionLimit as number)) {
        throw new Error("每日主动任务上限只能是 0、1、2 或 4。");
      }
      if (proactive.dailyLimit !== undefined && !isProactiveDailyLimit(proactive.dailyLimit)) {
        throw new Error("每天最多主动联系的次数只能是 1、2、3、5 或 0（不限）。");
      }
      if (proactive.quietStart !== undefined && !isClockTime(proactive.quietStart)) {
        throw new Error("安静时段的开始时间要写成 HH:MM，例如 22:00。");
      }
      if (proactive.quietEnd !== undefined && !isClockTime(proactive.quietEnd)) {
        throw new Error("安静时段的结束时间要写成 HH:MM，例如 08:00。");
      }
    }
    if (general.feed !== undefined) {
      const feed = general.feed as unknown as Record<string, unknown>;
      if (feed.enabled !== undefined && typeof feed.enabled !== "boolean") {
        throw new Error("动态开关无效。");
      }
      if (feed.dailyLimit !== undefined && !isFeedDailyLimit(feed.dailyLimit)) {
        throw new Error("每天最多发几条动态只能是 3、5 或 10。");
      }
      if (feed.searchBudget !== undefined && !isFeedSearchBudget(feed.searchBudget)) {
        throw new Error("每日巡查搜索上限只能是 10、30、60 或 120。");
      }
    }
    if (general.background !== undefined) {
      const background = general.background as unknown as Record<string, unknown>;
      for (const key of BACKGROUND_SWITCHES) {
        if (background[key] !== undefined && typeof background[key] !== "boolean") throw new Error("后台功能的开关只能是开或关。");
      }
    }
    if (patch.cleanup !== undefined) {
      const cleanup = patch.cleanup as unknown as Record<string, unknown>;
      if (cleanup.enabled !== undefined && typeof cleanup.enabled !== "boolean") {
        throw new Error("自动清理开关无效。");
      }
      if (cleanup.jobWorkDays !== undefined && !isJobWorkDays(cleanup.jobWorkDays)) {
        throw new Error(`任务工作目录保留天数要填 ${CLEANUP_JOB_DAYS_MIN} 到 ${CLEANUP_JOB_DAYS_MAX} 之间的整数。`);
      }
      if (cleanup.jobWorkMaxGb !== undefined && !isJobWorkMaxGb(cleanup.jobWorkMaxGb)) {
        throw new Error(`工作目录合计上限要大于 0 且不超过 ${CLEANUP_JOB_MAX_GB_MAX} GB。`);
      }
      if (cleanup.diskFreeMinPercent !== undefined && !isDiskFreeMinPercent(cleanup.diskFreeMinPercent)) {
        throw new Error(`磁盘剩余下限要填 ${CLEANUP_DISK_FREE_MIN} 到 ${CLEANUP_DISK_FREE_MAX} 之间的整数。`);
      }
    }
    if (models.thinkingChoice !== undefined && models.thinkingChoice !== "auto" && models.thinkingChoice !== "fixed") {
      throw new Error("任务思考档选择方式无效：可选值为 auto 或 fixed。");
    }
    if (models.compaction !== undefined && models.compaction !== "smart" && models.compaction !== "basic") {
      throw new Error("压缩方式无效：可选值为 smart（智能压缩）或 basic（基础压缩）。");
    }
    if (Array.isArray(models.roster)) {
      for (const entry of models.roster) {
        if (entry?.scores !== undefined && !validScores(entry.scores)) throw new Error("模型分数须为 0–100 的整数。");
        if (entry?.scoresConfirmed !== undefined && typeof entry.scoresConfirmed !== "boolean") throw new Error("模型用途确认状态无效。");
      }
    }
    if (models.background !== undefined) {
      if (!models.background || typeof models.background !== "object" || Array.isArray(models.background)) {
        throw new Error("后台功能模型配置格式无效。");
      }
      for (const key of Object.keys(models.background)) {
        if (!isBackgroundModelCategory(key)) {
          throw new Error(`后台功能模型不支持字段 ${key}。可选：${BACKGROUND_MODEL_CATEGORIES.join("、")}。`);
        }
      }
    }
    if (models.vision !== undefined && models.vision !== null && (typeof models.vision !== "object" || Array.isArray(models.vision))) {
      throw new Error("视图模型配置格式无效。");
    }
    const nextBackground = mergeBackgroundModels(current.models, models);
    const merged = runInUserContext(this.context, () => normalize(
      {
        general: {
          ...current.general,
          ...general,
          aboutYou: { ...current.general.aboutYou, ...(general.aboutYou ?? {}) },
        },
        models: {
          roster: models.roster ?? current.models.roster,
          conversation: models.conversation ?? current.models.conversation,
          work: models.work ?? current.models.work,
          background: nextBackground ?? {},
          ...(models.vision !== undefined ? { vision: models.vision } : current.models.vision ? { vision: current.models.vision } : {}),
          thinkingChoice: models.thinkingChoice ?? current.models.thinkingChoice,
          compaction: models.compaction ?? current.models.compaction,
          ...((models.thinking ?? current.models.thinking) ? { thinking: models.thinking ?? current.models.thinking } : {}),
          sharedSeen: models.sharedSeen ?? current.models.sharedSeen,
        },
        // image / providers 不在这份补丁里（各走自己的接口），别把它们冲回默认
        image: current.image,
        knowledge: current.knowledge,
        search: current.search,
        desktop: current.desktop,
        claude: current.claude,
        skills: patch.skills ?? current.skills,
        providers: current.providers,
        work: { ...current.work, ...(patch.work ?? {}) },
        push: { ...current.push, ...(patch.push ?? {}) },
        cleanup: { ...cleanupSettings(current), ...(patch.cleanup ?? {}) },
        usage: current.usage,
        backup: current.backup,
        tailscale: current.tailscale,
      },
      current,
    ));
    return this.commit({ revision: this.file.revision + 1, settings: merged });
  }

  /** 保存远程访问模式（off 时移除字段，保持默认为空）。 */
  setTailscale(mode: RemoteAccessMode): SettingsFile {
    const next = { ...this.own };
    if (mode === "serve" || mode === "funnel") next.tailscale = mode;
    else delete next.tailscale;
    return this.commit({ revision: this.file.revision + 1, settings: next });
  }

  /**
   * 改图像生成配置（同一份 revision 做 CAS）。配置不合法直接抛错，界面显示原因。
   */
  setImage(revision: number, image: unknown): SettingsFile | undefined {
    if (revision !== this.file.revision) return undefined;
    const next = checkImageSettings(image);
    return this.commit({ revision: this.file.revision + 1, settings: { ...this.own, image: next } });
  }

  setEmbedding(revision: number, embedding: unknown): SettingsFile | undefined {
    if (revision !== this.file.revision) return undefined;
    const next = checkEmbeddingSettings(embedding);
    return this.commit({ revision: this.file.revision + 1, settings: { ...this.own, knowledge: { embedding: next } } });
  }

  setClaude(revision: number, claude: ClaudeCodeSettings): SettingsFile | undefined {
    if (revision !== this.file.revision) return undefined;
    if (typeof claude.enabled !== "boolean" || (claude.plan !== "pro" && claude.plan !== "max") || typeof claude.executable !== "string") throw new Error("Claude Code 设置无效。");
    return this.commit({ revision: this.file.revision + 1, settings: { ...this.own, claude: { ...claude, executable: claude.executable.trim() } } });
  }

  setDesktop(revision: number, desktop: { url: string; enabled: boolean; off?: boolean; proxyPresets?: DesktopProxyPreset[]; defaultProxyPresetId?: string | null }): SettingsFile | undefined {
    if (revision !== this.file.revision) return undefined;
    const prev = this.own.desktop ?? { url: "", enabled: false };
    const nextPresets = desktop.proxyPresets !== undefined
      ? normalizeDesktopProxyPresets(desktop.proxyPresets)
      : (prev.proxyPresets ? normalizeStoredDesktopProxyPresets(prev.proxyPresets) : []);
    const nextDesktop: NonNullable<Settings["desktop"]> = {
      url: desktop.url,
      enabled: desktop.enabled,
      ...(desktop.off ? { off: true } : {}),
      ...(nextPresets.length ? { proxyPresets: nextPresets } : {}),
      ...(desktop.defaultProxyPresetId === null
        ? {}
        : desktop.defaultProxyPresetId
          ? { defaultProxyPresetId: normalizeProxyPresetId(desktop.defaultProxyPresetId) }
          : prev.defaultProxyPresetId
            ? { defaultProxyPresetId: prev.defaultProxyPresetId }
            : {}),
    };
    return this.commit({ revision: this.file.revision + 1, settings: { ...this.own, desktop: nextDesktop } });
  }

  /** 批量替换云桌面出口代理预设（仅非敏感字段，凭据在 secrets.json）。 */
  setDesktopProxyPresets(revision: number, presets: unknown): SettingsFile | undefined {
    if (revision !== this.file.revision) return undefined;
    const normalized = normalizeDesktopProxyPresets(presets);
    const prev = this.own.desktop ?? { url: "", enabled: false };
    const nextDesktop: NonNullable<Settings["desktop"]> = {
      url: prev.url,
      enabled: prev.enabled,
      ...(normalized.length ? { proxyPresets: normalized } : {}),
      ...(prev.defaultProxyPresetId ? { defaultProxyPresetId: prev.defaultProxyPresetId } : {}),
    };
    return this.commit({ revision: this.file.revision + 1, settings: { ...this.own, desktop: nextDesktop } });
  }

  /** 新建或更新单个云桌面出口代理预设（同 id 原地替换，新的排到末尾；可选 revision 做 CAS）。 */
  setDesktopProxyPreset(presetInput: DesktopProxyPreset, revision?: number): SettingsFile | undefined {
    if (revision !== undefined && revision !== this.file.revision) return undefined;
    const preset = normalizeDesktopProxyPreset(presetInput);
    const prev = this.own.desktop ?? { url: "", enabled: false };
    const existing = normalizeStoredDesktopProxyPresets(prev.proxyPresets);
    const nextPresets = existing.some((item) => item.id === preset.id)
      ? existing.map((item) => (item.id === preset.id ? preset : item))
      : [...existing, preset];
    const normalized = normalizeDesktopProxyPresets(nextPresets);
    return this.commit({
      revision: this.file.revision + 1,
      settings: {
        ...this.own,
        desktop: {
          url: prev.url,
          enabled: prev.enabled,
          ...(normalized.length ? { proxyPresets: normalized } : {}),
          ...(prev.defaultProxyPresetId ? { defaultProxyPresetId: prev.defaultProxyPresetId } : {}),
        },
      },
    });
  }

  /** 删除指定 id 的出口代理预设；不存在返回 false。 */
  removeDesktopProxyPreset(id: string): boolean {
    const prev = this.own.desktop ?? { url: "", enabled: false };
    const existing = normalizeStoredDesktopProxyPresets(prev.proxyPresets);
    if (!existing.some((item) => item.id === id)) return false;
    const remaining = existing.filter((item) => item.id !== id);
    this.commit({
      revision: this.file.revision + 1,
      settings: {
        ...this.own,
        desktop: {
          url: prev.url,
          enabled: prev.enabled,
          ...(remaining.length ? { proxyPresets: remaining } : {}),
          ...(prev.defaultProxyPresetId ? { defaultProxyPresetId: prev.defaultProxyPresetId } : {}),
        },
      },
    });
    return true;
  }

  setSearch(revision: number, search: unknown): SettingsFile | undefined {
    if (revision !== this.file.revision) return undefined;
    if (!Array.isArray(search)) throw new Error("联网搜索配置无效。");
    return this.commit({ revision: this.file.revision + 1, settings: { ...this.own, search: normalizeSearch(search) } });
  }

  setBackup(revision: number, backup: unknown): SettingsFile | undefined {
    if (revision !== this.file.revision) return undefined;
    if (!backup || typeof backup !== "object" || Array.isArray(backup)) {
      throw new Error("备份设置无效。");
    }
    const raw = backup as Partial<BackupSettings>;
    if (raw.time !== undefined && !isBackupClockTime(raw.time)) {
      throw new Error("备份时间须写成 HH:MM（24 小时制），例如 04:00。");
    }
    if (raw.retention) {
      if (
        (raw.retention.keepDaily !== undefined && !isBackupRetentionCount(raw.retention.keepDaily)) ||
        (raw.retention.keepWeekly !== undefined && !isBackupRetentionCount(raw.retention.keepWeekly)) ||
        (raw.retention.keepMonthly !== undefined && !isBackupRetentionCount(raw.retention.keepMonthly))
      ) {
        throw new Error("保留份数须为 0–365 的整数。");
      }
    }
    if (raw.sftp?.port !== undefined && (!Number.isInteger(raw.sftp.port) || raw.sftp.port < 1 || raw.sftp.port > 65535)) {
      throw new Error("SSH 端口须为 1–65535 的整数。");
    }
    const next = normalizeBackupSettings(raw, this.own.backup ?? DEFAULT_BACKUP_SETTINGS);
    return this.commit({ revision: this.file.revision + 1, settings: { ...this.own, backup: next } });
  }

  /**
   * 存一个模型的自定义思考档（null = 恢复默认，只用默认规则）。不合法直接抛错，界面显示原因。
   * 存完模型名单缓存要重拉（ModelCatalog.reset()），引擎那边由服务商服务重新套一次。
   */
  setThinking(ref: string, levels: unknown): SettingsFile {
    const key = ref.trim();
    if (!key) throw new Error("未指定模型。");
    const models = { ...this.own.models };
    if (levels === null) {
      const next = { ...(models.thinking ?? {}) };
      delete next[key];
      if (Object.keys(next).length) models.thinking = next;
      else delete models.thinking;
    } else {
      models.thinking = { ...(models.thinking ?? {}), [key]: checkThinkingMap(levels) };
    }
    return this.commit({
      revision: this.file.revision + 1,
      settings: { ...this.own, models },
    });
  }

  /** 存一个模型的自定单价（price 为 null = 恢复默认）。不合法直接抛错，界面显示原因。 */
  setUsagePrice(revision: number, model: string, price: TokenPrice | null): SettingsFile | undefined {
    if (revision !== this.file.revision) return undefined;
    const id = model.trim();
    if (!id) throw new Error("未指定模型。");
    const prices = { ...(this.own.usage?.prices ?? {}) };
    if (price === null) delete prices[id];
    else prices[id] = checkPrice(price);
    const settings = { ...this.own };
    if (Object.keys(prices).length) settings.usage = { prices };
    else delete settings.usage;
    return this.commit({ revision: this.file.revision + 1, settings });
  }

  /** 新建或改一个服务商（Key 不在这里，见 secrets.json）。先落盘成功再发布内存状态。 */
  setProvider(provider: ProviderSettings): SettingsFile {
    // 改已有的原地替换（列表顺序不跳），新的排到最后
    const providers = this.own.providers;
    const next = providers.some((item) => item.id === provider.id)
      ? providers.map((item) => (item.id === provider.id ? provider : item))
      : [...providers, provider];
    return this.commit({
      revision: this.file.revision + 1,
      settings: { ...this.own, providers: next },
    });
  }

  /** 删服务商；不在里面就返回 false。先落盘成功再发布内存状态。 */
  removeProvider(id: string): boolean {
    const providers = this.own.providers;
    if (!providers.some((provider) => provider.id === id)) return false;
    this.commit({
      revision: this.file.revision + 1,
      settings: { ...this.own, providers: providers.filter((provider) => provider.id !== id) },
    });
    return true;
  }

  /** 原子更新受影响的服务商条目与思考档映射（供批量导入与精准回滚复用，先落盘再发布内存）。 */
  updateProvidersAndThinking(options: {
    upsertProviders?: ProviderSettings[];
    removeProviderIds?: readonly string[];
    thinkingPatch?: Record<string, ThinkingLevelMapSetting | undefined>;
  }): SettingsFile {
    const currentSettings = this.own;
    let providers = [...currentSettings.providers];
    if (options.removeProviderIds?.length) {
      const removeSet = new Set(options.removeProviderIds);
      providers = providers.filter((p) => !removeSet.has(p.id));
    }
    for (const provider of options.upsertProviders ?? []) {
      const idx = providers.findIndex((p) => p.id === provider.id);
      if (idx >= 0) providers[idx] = provider;
      else providers.push(provider);
    }
    const models = { ...currentSettings.models };
    if (options.thinkingPatch) {
      const nextThinking = { ...(models.thinking ?? {}) };
      for (const [ref, value] of Object.entries(options.thinkingPatch)) {
        if (value === undefined) delete nextThinking[ref];
        else nextThinking[ref] = value;
      }
      if (Object.keys(nextThinking).length) models.thinking = nextThinking;
      else delete models.thinking;
    }
    return this.commit({
      revision: this.file.revision + 1,
      settings: { ...currentSettings, providers, models },
    });
  }
}
