// 设置登记表：把设置页的每一块登记在一处，HTTP 接口与主助手设置工具共用校验、保存与生效动作。
import {
  BACKGROUND_MODEL_CATEGORIES,
  BACKGROUND_MODEL_FALLBACK,
  BACKGROUND_MODEL_LABELS,
  BACKGROUND_SWITCHES,
  backgroundSettings,
  savedBackgroundModel,
} from "../../shared/background.ts";
import {
  BACKUP_CATEGORIES,
  DEFAULT_BACKUP_SETTINGS,
  isBackupClockTime,
  isBackupRetentionCount,
} from "../../shared/backup.ts";
import {
  CLEANUP_DISK_FREE_MAX,
  CLEANUP_DISK_FREE_MIN,
  CLEANUP_JOB_DAYS_MAX,
  CLEANUP_JOB_DAYS_MIN,
  CLEANUP_JOB_MAX_GB_MAX,
  cleanupSettings,
} from "../../shared/cleanup.ts";
import { FEED_DAILY_LIMITS, FEED_SEARCH_BUDGETS, feedSettings } from "../../shared/feed.ts";
import { setLocale, t } from "../../shared/i18n.ts";
import { PROACTIVE_DAILY_LIMITS, PROACTIVE_INTERVALS, proactiveSettings } from "../../shared/proactive.ts";
import { isCustomSearchProvider, KEYED_SEARCH_PROVIDERS, SEARCH_PROVIDERS, type BuiltinSearchProviderName, type SearchProviderName, type SearchProviderSetting } from "../../shared/search.ts";
import type {
  BackupSaveBody,
  BackupSettings,
  BackupTestResult,
  ClaudeCodeSettings,
  ClaudeCodeView,
  DesktopProxyPreset,
  DesktopProxyPresetView,
  DesktopTestResult,
  DesktopView,
  EmbeddingSettingsSaved,
  EmbeddingTestResult,
  ImageSettingsSaved,
  ImageTestResult,
  MemoryConfig,
  ModelThinkingSaved,
  ProviderSettings,
  ProvidersView,
  Rule,
  Settings,
  SettingsFile,
  SettingsPatch,
  ThinkingLevel,
  TokenPrice,
  UsagePriceSaved,
} from "../../shared/types.ts";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { claudeStatus } from "./claude-status.ts";
import { cacheDir } from "./config.ts";
import { checkDesktopUrl } from "./desktop.ts";
import {
  deleteProxyPresetSecret,
  hasForbiddenProxyCredentialKey,
  normalizeDesktopProxyCredentials,
  normalizeDesktopProxyPreset,
  normalizeDesktopProxyPresets,
  normalizeProxyPresetId,
  proxyPresetSecretKey,
  writeProxyCredentials,
} from "./desktop-proxy.ts";
import { checkEmbeddingSettings, embed, embeddingKey, embeddingModel, EMBEDDING_KEY_SECRET } from "./embedding.ts";
import { bindProblem, nodeTitle } from "./channels/binding.ts";
import { adoptFolders, missingFolders } from "./computers/adopt.ts";
import { newId } from "./ids.ts";
import { checkImageSettings, generateImage, imageConfigured, imageKey, IMAGE_KEY_SECRET } from "./image.ts";
import { kiokuConnection, saveKiokuConnection, KiokuService } from "./memory/providers/kioku-client.ts";
import { loreConnection, saveLoreConnection, testLoreConnection } from "./memory/providers/lore.ts";
import { checkModelsPatch, fitThinking, SHARED_PROVIDER, thinkingLevelsOf } from "./models.ts";
import { applyNetworkProxy } from "./network-proxy.ts";
import { requireOwnKeys } from "./quota.ts";
import { inspectOpenAISearchStatus } from "./openai-search.ts";
import { isListableProviderApi, PROVIDER_APIS } from "./providers.ts";
import {
  OAUTH_ONLY_BUILTIN_PROVIDERS,
  isCommandConfigString,
  isDisguisedSubscriptionOAuthToken,
  isReservedProviderId,
  normalizedOriginOf,
} from "./oauth-policy.ts";
import { sanitizeErrorSummary, sanitizeModelErrorMessage } from "./text.ts";
import type { HobRuntime } from "./runtime.ts";
import { isHostHome } from "./user-context.ts";
import { givenSearch, WebSearch } from "./search.ts";
import { readSecrets, writeSecret } from "./secrets.ts";
import { checkApiKeyHeader } from "./custom-search.ts";
import { sameNode, type OwnerNode } from "./ownership.ts";
import { nodeById, type ConfirmAsk } from "./setup-cards.ts";
import { generalSkillsDir, skillViews } from "./skills.ts";
import { THINKING_LEVELS } from "../../shared/thinking.ts";

export type SettingsAreaId =
  | "account"
  | "multi-user"
  | "general"
  | "appearance"
  | "rules"
  | "passwords"
  | "channels"
  | "remote-access"
  | "computers"
  | "push"
  | "providers"
  | "models"
  | "memory"
  | "image"
  | "knowledge"
  | "search"
  | "skills"
  | "desktop"
  | "apps"
  | "work"
  | "webhooks"
  | "storage"
  | "usage"
  | "background"
  | "about";

export interface SettingsAreaContext {
  runtime: HobRuntime;
  home: string;
  releaseSessions: () => void;
}

function emitSettingsChanged(ctx: SettingsAreaContext): void {
  ctx.runtime.bus.emit({ type: "settings", settings: ctx.runtime.settings.get() });
}

export class SettingsActionError extends Error {
  constructor(message: string, readonly status = 400, readonly code?: string) {
    super(message);
  }
}

/** 影响整台机器、或者会读写机器上任意目录的设置，一台服务器装多个用户时只有机器主人能改。网页和助手的工具都走到这里。 */
export function requireHost(home: string): void {
  if (!isHostHome(home)) throw new SettingsActionError("此项由服务方统一设置，当前账号无权修改。", 403, "forbidden.host_setting");
}

export interface SettingsFieldSpec {
  name: string;
  label: string;
  type: "string" | "number" | "boolean" | "enum" | "object" | "array";
  description: string;
  options?: string[] | ((ctx: SettingsAreaContext) => Promise<string[]> | string[]);
}

export interface SettingsSecretSpec {
  /** request_secret 工具用的字段名，支持精确匹配或前缀（如 key:<providerId>）。 */
  field: string;
  label: string;
  description: string;
  prefix?: boolean;
}

export interface UIOnlyActionSpec {
  id: string;
  area: SettingsAreaId;
  keywords: string[];
  label: string;
  where: string;
  reason: string;
}

export interface SettingsUpdateOutcome {
  changed: string[];
  details: string[];
  effectiveNote: string;
  testResult?: string;
  /** 要先请用户点头的那部分：还没做，工具拿它出一张确认卡 */
  confirm?: ConfirmAsk;
}

export interface SettingsArea {
  id: SettingsAreaId;
  name: string;
  summary: string;
  where: string;
  editable: boolean;
  /** 对应的 Settings 顶层键（用于测试防漏）。 */
  settingsKeys?: (keyof Settings)[];
  fields: SettingsFieldSpec[];
  secrets?: SettingsSecretSpec[];
  notes?: string[];
  read: (ctx: SettingsAreaContext) => Promise<{
    values: unknown;
    dynamicOptions?: Record<string, string[]>;
    secrets?: { field: string; label: string; configured: boolean; description: string }[];
  }>;
  update?: (ctx: SettingsAreaContext, changes: Record<string, unknown>, options?: { probeConversation?: boolean }) => Promise<SettingsUpdateOutcome>;
  test?: (ctx: SettingsAreaContext) => Promise<string | undefined>;
}

/**
 * 只在界面上做的事：做了撤不回，或者会让用户登不进来。
 * 统一登记在这里，不散在各工具里；助手要改时一律拒绝并指明界面位置。
 */
export const UI_ONLY_ACTIONS: UIOnlyActionSpec[] = [
  {
    id: "password",
    area: "general",
    keywords: ["password", "oldPassword", "newPassword", "loginPassword", "密码", "登录密码"],
    label: "修改登录密码",
    where: "设置 → 通用设置 → 登录密码",
    reason: "改登录密码需要验证当前密码，改错会导致无法登录，只能在设置页由用户亲自操作。",
  },
  {
    id: "backupRestore",
    area: "storage",
    keywords: ["restore", "backupRestore", "stageRestore", "恢复", "从备份恢复"],
    label: "从备份恢复",
    where: "设置 → 存储与备份 → 恢复",
    reason: "从备份恢复会覆盖现有对话、设置和应用数据，只能在设置页由用户确认类别后操作。",
  },
  {
    id: "storageCleanup",
    area: "storage",
    keywords: ["cleanupNow", "runCleanup", "cleanNow", "立即清理", "立即执行清理"],
    label: "立即执行清理",
    where: "设置 → 存储与备份 → 立即清理",
    reason: "立即清理会直接删除磁盘上的工作目录与缓存文件，无法撤回，请在设置页手动触发。",
  },
  {
    id: "migrateHome",
    area: "about",
    keywords: ["home", "dataDir", "migrate", "migrateHome", "数据目录", "迁移数据目录"],
    label: "迁移数据目录",
    where: "设置 → 关于（查看当前数据目录；迁移需先停止 Hob，移动目录后调整 HOB_HOME 再启动）",
    reason: "数据目录在运行期间不能由助手迁移，只能在停服后调整目录与启动配置。",
  },
  {
    id: "removeProvider",
    area: "providers",
    keywords: ["deleteProvider", "removeProvider", "delete", "remove", "删除服务商"],
    label: "删除服务商",
    where: "设置 → 服务商 → 点进对应服务商 → 删除",
    reason: "删除服务商会连带清除已保存的 API Key 并使依赖它的模型不可用，请在设置页手动删除。",
  },
];

const CONFLICT_ERROR = "设置已在别处修改，已刷新";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function assertObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new SettingsActionError(`${label}格式无效：应为对象。`, 400);
  }
  return value as Record<string, unknown>;
}

function unknownKeysError(area: SettingsArea, keys: string[]): string {
  const allowed = area.fields.map((field) => field.name);
  return `「${area.name}」不支持字段 ${keys.join("、")}。可用字段：${allowed.length ? allowed.join("、") : "无（此项只读）"}。请先用 show_settings("${area.id}") 查看说明。`;
}

export function findUIOnlyAction(areaId: SettingsAreaId, changes: Record<string, unknown>): UIOnlyActionSpec | undefined {
  for (const spec of UI_ONLY_ACTIONS) {
    if (spec.area !== areaId) continue;
    for (const key of Object.keys(changes)) {
      const lower = key.toLowerCase();
      if (spec.keywords.some((kw) => lower === kw.toLowerCase() || lower.includes(kw.toLowerCase()))) {
        return spec;
      }
    }
  }
  const actionVal = typeof changes.action === "string" ? changes.action.toLowerCase() : "";
  if (actionVal) {
    for (const spec of UI_ONLY_ACTIONS) {
      if (spec.area === areaId && spec.keywords.some((kw) => actionVal.includes(kw.toLowerCase()))) {
        return spec;
      }
    }
  }
  // 跨区保底：明确属于界面独占操作的键即使填错 area 也按界面独占拒绝并指路
  const globalKeywords: Array<{ id: string; words: string[] }> = [
    { id: "password", words: ["password", "oldpassword", "newpassword", "loginpassword", "密码", "登录密码"] },
    { id: "backupRestore", words: ["backuprestore", "stagerestore", "从备份恢复"] },
    { id: "storageCleanup", words: ["cleanupnow", "runcleanup", "cleannow", "立即清理", "立即执行清理"] },
    { id: "migrateHome", words: ["migratehome", "迁移数据目录"] },
    { id: "removeProvider", words: ["deleteprovider", "removeprovider", "删除服务商"] },
  ];
  for (const key of Object.keys(changes)) {
    const lower = key.toLowerCase();
    const hit = globalKeywords.find((g) => g.words.some((w) => lower.includes(w)));
    if (hit) return UI_ONLY_ACTIONS.find((spec) => spec.id === hit.id);
  }
  return undefined;
}

/* ---------------- HTTP 与工具共用的写入与生效动作 ---------------- */

async function probeModel(
  ctx: SettingsAreaContext,
  ref: string,
  thinking: ThinkingLevel,
): Promise<void> {
  const piRuntime = await ctx.runtime.pi.runtime();
  const model = await ctx.runtime.pi.model(ref);
  await ctx.runtime.providers.assertAuthorizedForModel(model.provider);
  const info = ctx.runtime.models.find(ref);
  const effective = fitThinking(thinkingLevelsOf(info), thinking);
  const knownSecrets = ctx.runtime.providers.collectKnownSecrets(model.provider);
  try {
    const result = await piRuntime.completeSimple(
      model,
      { messages: [{ role: "user", content: "Hi", timestamp: Date.now() }] },
      {
        maxTokens: 8,
        ...(effective === "off" ? {} : { reasoning: effective }),
        signal: AbortSignal.timeout(15_000),
        disableContinuation: true,
      } as Parameters<typeof piRuntime.completeSimple>[2],
    );
    if (result.stopReason === "error" || result.stopReason === "aborted") {
      throw new Error(
        sanitizeModelErrorMessage(result.errorMessage || "请求未完成。", {
          providerId: model.provider,
          knownSecrets,
        }),
      );
    }
  } catch (error) {
    throw new Error(
      sanitizeModelErrorMessage(error instanceof Error ? error.message : String(error), {
        providerId: model.provider,
        knownSecrets,
      }),
    );
  }
}

export async function applySettingsPatch(
  ctx: SettingsAreaContext,
  revision: number,
  patch: SettingsPatch,
  options: { probeConversation?: boolean } = {},
): Promise<SettingsFile> {
  const { runtime } = ctx;
  const email = patch.push?.email;
  if (typeof email === "string" && email.trim() && !EMAIL_RE.test(email.trim())) {
    throw new SettingsActionError("邮箱格式无效", 400);
  }
  if (["proxy", "noProxy"].some((key) => patch.general?.[key as "proxy"] !== undefined && patch.general[key as "proxy"] !== runtime.settings.settings.general[key as "proxy"])) requireHost(ctx.home);
  if (typeof email === "string" && email.trim() !== runtime.settings.settings.push.email) requireHost(ctx.home);
  await checkModelsPatch(patch, runtime.settings.settings.models, runtime.models);

  // 对话模型防锁死检查：改成新模型之前，先真发一次最短请求；不通就不保存
  if (options.probeConversation && patch.models) {
    const prevConv = runtime.settings.settings.models.conversation;
    if (patch.models.roster && !patch.models.conversation) {
      const stillInRoster = patch.models.roster.some((entry) => entry.ref === prevConv.ref);
      if (!stillInRoster) {
        throw new SettingsActionError(`不能把当前默认对话模型「${prevConv.ref}」从可用名单里移除：请同时指定新的 conversation 模型，或先更换默认对话模型。`, 400);
      }
    }
    if (patch.models.conversation) {
      const nextConv = patch.models.conversation;
      if (nextConv.ref !== prevConv.ref || nextConv.thinking !== prevConv.thinking) {
        try {
          await probeModel(ctx, nextConv.ref, nextConv.thinking);
        } catch (error) {
          const reason = sanitizeErrorSummary(error, { fallback: "模型连通检查失败。" });
          throw new SettingsActionError(`对话模型 ${nextConv.ref} 连通检查未通过，已取消保存：${reason}`, 400);
        }
      }
    }
  }

  const previous = runtime.settings.settings;
  const hadLocale = previous.general.locale !== undefined;
  const prevCleanupEnabled = Boolean(previous.cleanup?.enabled);
  const next = runtime.settings.patch(revision, patch);
  if (!next) throw new SettingsActionError(CONFLICT_ERROR, 409);
  const timezoneChanged = previous.general.timezone !== next.settings.general.timezone;
  const previousBackground = backgroundSettings(previous.general);
  const nextBackground = backgroundSettings(next.settings.general);

  if (patch.cleanup !== undefined) {
    const nextCleanupEnabled = Boolean(next.settings.cleanup?.enabled);
    runtime.cleanup.noteSettingsChanged({ becameEnabled: !prevCleanupEnabled && nextCleanupEnabled });
  }
  if (next.settings.general.locale) setLocale(next.settings.general.locale);
  if (!hadLocale && next.settings.general.locale) runtime.initializeLocale(next.settings.general.locale);
  if (previous.general.proxy !== next.settings.general.proxy || previous.general.noProxy !== next.settings.general.noProxy) {
    applyNetworkProxy(next.settings.general.proxy, next.settings.general.noProxy);
    await Promise.all(runtime.plugins.store.list().map((plugin) => runtime.plugins.reload(plugin.id)));
  }
  if (!isDeepStrictEqual(previous.models, next.settings.models)) ctx.releaseSessions();
  if (previous.work.maxJobs !== next.settings.work.maxJobs) runtime.jobs.pump();
  // routines.reload 读回全部定时；首页推荐的 reload 同步扫描会话材料。
  // 只在调度依赖改变时执行，模型等配置由下一轮刷新读取。
  if (timezoneChanged) runtime.routines.reload();
  runtime.proactive.reload();
  runtime.feed.reload();
  if (timezoneChanged || previousBackground.homeSuggestions !== nextBackground.homeSuggestions) runtime.homeSuggestions.reload();
  runtime.backup.reload();
  runtime.cleanup.reload();
  if (previousBackground.followUp && !nextBackground.followUp) runtime.router.clearAllSuggestions();
  emitSettingsChanged(ctx);
  return next;
}

export function updateGlobalRules(ctx: SettingsAreaContext, rulesInput: unknown): { rules: Rule[] } {
  if (
    !Array.isArray(rulesInput)
    || rulesInput.some((rule) => !rule || typeof (rule as { text?: unknown }).text !== "string" || !(rule as { text: string }).text.trim()
      || ((rule as { id?: unknown }).id !== undefined && (typeof (rule as { id?: unknown }).id !== "string" || !(rule as { id: string }).id.trim())))
  ) {
    throw new SettingsActionError("规则格式无效，文字不能为空", 400);
  }
  const changedAt = new Date().toISOString();
  const existing = new Map(ctx.runtime.store.globalRules().map((rule) => [rule.id, rule]));
  const rules: Rule[] = (rulesInput as { id?: string; text: string }[]).map((rule) => {
    const previous = rule.id ? existing.get(rule.id) : undefined;
    const text = rule.text.trim();
    return {
      id: rule.id ?? newId("r-"),
      text,
      changedAt: previous && previous.text === text ? previous.changedAt : changedAt,
    };
  });
  ctx.runtime.store.saveGlobalRules(rules);
  ctx.runtime.bus.emit({ type: "rules" });
  return { rules };
}

export function updateDesktopSettings(
  ctx: SettingsAreaContext,
  input: { revision: number; url: string; enabled: boolean; token?: string; defaultProxyPresetId?: string | null },
): DesktopView {
  const { managed } = ctx.runtime.desktop;
  if (managed && !input.url.trim() && !input.token) {
    if (!managed.allowed) throw new SettingsActionError(t("当前账号无法使用云桌面。"), 403);
    if (!ctx.runtime.settings.setDesktop(input.revision, { url: "", enabled: false, off: !input.enabled })) throw new SettingsActionError(CONFLICT_ERROR, 409);
    ctx.releaseSessions();
    if (!input.enabled) void ctx.runtime.desktop.stop().catch((error) => console.error("云桌面没有停下：", error));
    ctx.runtime.desktopEvents.restart();
    emitSettingsChanged(ctx);
    return ctx.runtime.desktop.clientView();
  }
  requireHost(ctx.home);
  if (ctx.runtime.desktop.deployed) {
    throw new SettingsActionError("云桌面由部署配置，不能在此修改。", 403);
  }
  const url = checkDesktopUrl(input.url);
  const previousDefaultProxyPresetId = ctx.runtime.desktop.defaultProxyPresetId();
  const saved = ctx.runtime.settings.setDesktop(input.revision, {
    url,
    enabled: input.enabled,
    ...(input.defaultProxyPresetId !== undefined ? { defaultProxyPresetId: input.defaultProxyPresetId } : {}),
  });
  if (!saved) throw new SettingsActionError(CONFLICT_ERROR, 409);
  if (input.token !== undefined) writeSecret(ctx.home, "desktop:token", input.token);
  ctx.releaseSessions();
  ctx.runtime.desktopEvents.restart();
  if (previousDefaultProxyPresetId !== ctx.runtime.desktop.defaultProxyPresetId()) {
    void ctx.runtime.desktopScreens.applyDefaultProxyChange().catch((error) => {
      console.error("默认出口代理变更后的屏幕重启失败：", error instanceof Error ? error.message : String(error));
    });
  }
  emitSettingsChanged(ctx);
  return ctx.runtime.desktop.clientView();
}

function formatPresetReferenceList(ctx: SettingsAreaContext, presetId: string): string {
  const refs = ctx.runtime.desktopScreens.findProxyPresetReferences(presetId);
  const parts: string[] = [];
  if (refs.screens.length) {
    parts.push(`屏幕：${refs.screens.map((s) => `${s.name ? `「${s.name}」` : ""}${s.id}`).join("、")}`);
  }
  if (refs.jobs.length) {
    parts.push(`任务：${refs.jobs.map((j) => `「${j.title}」（${j.id}）`).join("、")}`);
  }
  return parts.join("；");
}

export interface UpsertDesktopProxyPresetInput {
  id: string;
  name: unknown;
  protocol: unknown;
  host: unknown;
  port: unknown;
  hasAuth?: unknown;
  username?: unknown;
  password?: unknown;
  clearCredentials?: unknown;
  defaultTimezone?: unknown;
  defaultLang?: unknown;
  revision?: number;
}

export function upsertDesktopProxyPreset(
  ctx: SettingsAreaContext,
  input: UpsertDesktopProxyPresetInput,
): {
  preset: DesktopProxyPresetView;
  proxyPresets: DesktopProxyPresetView[];
  revision: number;
  affectedRunningScreens: string[];
} {
  let id: string;
  try {
    id = normalizeProxyPresetId(input.id);
  } catch (error) {
    throw new SettingsActionError(error instanceof Error ? error.message : String(error), 400);
  }
  const existing = ctx.runtime.desktop.proxyPreset(id);
  const hasUserOrPass = input.username !== undefined || input.password !== undefined;
  const clearCredentials = input.clearCredentials === true;
  if (input.clearCredentials !== undefined && typeof input.clearCredentials !== "boolean") {
    throw new SettingsActionError("clearCredentials 须为布尔值。", 400);
  }
  if (
    (input.username !== undefined && typeof input.username !== "string")
    || (input.password !== undefined && typeof input.password !== "string")
  ) {
    throw new SettingsActionError("代理用户名和密码须为字符串。", 400);
  }
  if (clearCredentials && hasUserOrPass) {
    throw new SettingsActionError("不能同时清除凭据并传入新的用户名或密码。", 400);
  }
  if (input.hasAuth === false && hasUserOrPass) {
    const u = typeof input.username === "string" ? input.username.trim() : "";
    const p = typeof input.password === "string" ? input.password : "";
    if (u || p) {
      throw new SettingsActionError("hasAuth 为 false 时不能同时提供代理用户名或密码。", 400);
    }
  }

  let parsedCreds: { username: string; password: string } | undefined;
  if (hasUserOrPass) {
    const u = typeof input.username === "string" ? input.username.trim() : "";
    const p = typeof input.password === "string" ? input.password : "";
    if (u || p) {
      try {
        parsedCreds = normalizeDesktopProxyCredentials(input.username, input.password);
      } catch (error) {
        throw new SettingsActionError(error instanceof Error ? error.message : String(error), 400);
      }
    }
  }

  const effectiveHasAuth = clearCredentials
    ? false
    : parsedCreds
      ? true
      : typeof input.hasAuth === "boolean"
        ? input.hasAuth
        : (existing?.hasAuth ?? false);

  let preset: DesktopProxyPreset;
  try {
    preset = normalizeDesktopProxyPreset({
      id,
      name: input.name,
      protocol: input.protocol,
      host: input.host,
      port: input.port,
      hasAuth: effectiveHasAuth,
      ...(input.defaultTimezone !== undefined ? { defaultTimezone: input.defaultTimezone } : {}),
      ...(input.defaultLang !== undefined ? { defaultLang: input.defaultLang } : {}),
    });
  } catch (error) {
    throw new SettingsActionError(error instanceof Error ? error.message : String(error), 400);
  }

  const saved = ctx.runtime.settings.setDesktopProxyPreset(preset, input.revision);
  if (!saved) throw new SettingsActionError(CONFLICT_ERROR, 409);

  if (clearCredentials || !preset.hasAuth) {
    deleteProxyPresetSecret(ctx.home, preset.id);
  } else if (parsedCreds) {
    writeProxyCredentials(ctx.home, proxyPresetSecretKey(preset.id), parsedCreds);
  }

  emitSettingsChanged(ctx);
  ctx.runtime.desktopEvents?.emit();

  const proxyPresets = ctx.runtime.desktop.proxyPresetViews();
  const savedView = proxyPresets.find((item) => item.id === preset.id)!;
  const affectedRunningScreens = ctx.runtime.desktopScreens
    .runningScreensForProxyPreset(preset.id)
    .map((meta) => meta.id);
  return {
    preset: savedView,
    proxyPresets,
    revision: saved.revision,
    affectedRunningScreens,
  };
}

export function deleteDesktopProxyPreset(
  ctx: SettingsAreaContext,
  idInput: string,
  options: { force?: boolean } = {},
): { deleted: true; revision: number; proxyPresets: DesktopProxyPresetView[] } {
  let id: string;
  try {
    id = normalizeProxyPresetId(idInput);
  } catch (error) {
    throw new SettingsActionError(error instanceof Error ? error.message : String(error), 400);
  }
  const existing = ctx.runtime.desktop.proxyPreset(id);
  if (!existing) {
    throw new SettingsActionError(`出口代理预设不存在：${id}。`, 404);
  }

  const refs = ctx.runtime.desktopScreens.findProxyPresetReferences(id);
  if (!options.force && (refs.screens.length > 0 || refs.jobs.length > 0)) {
    const detail = formatPresetReferenceList(ctx, id);
    throw new SettingsActionError(
      `出口代理预设「${existing.name}」（${id}）正在被引用（${detail}），请先更换或关闭这些屏幕/任务后再删除，或传入 force=true 强制删除（强制删除后原屏幕不会降级为直连，将拒绝启动）。`,
      409,
    );
  }

  ctx.runtime.settings.removeDesktopProxyPreset(id);
  deleteProxyPresetSecret(ctx.home, id);
  emitSettingsChanged(ctx);
  ctx.runtime.desktopEvents?.emit();
  return {
    deleted: true,
    revision: ctx.runtime.settings.get().revision,
    proxyPresets: ctx.runtime.desktop.proxyPresetViews(),
  };
}

export function updateDesktopProxyPresets(
  ctx: SettingsAreaContext,
  revision: number,
  presetsInput: unknown,
  options: { forceDeleteReferenced?: boolean } = {},
): {
  proxyPresets: DesktopProxyPresetView[];
  revision: number;
  removedIds: string[];
  affectedRunningScreens: string[];
} {
  if (!Array.isArray(presetsInput)) {
    throw new SettingsActionError("proxyPresets 须为数组。", 400);
  }
  for (const item of presetsInput) {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const forbidden = hasForbiddenProxyCredentialKey(item as Record<string, unknown>);
      if (forbidden || "url" in (item as Record<string, unknown>)) {
        throw new SettingsActionError(
          "出口代理预设的用户名和密码不能写进 update_settings：请先保存不含凭据的预设，再用 request_secret(area=\"desktop\", field=\"proxy:<预设id>\", reason=\"...\") 请用户填写。",
          400,
        );
      }
    }
  }
  let normalized: DesktopProxyPreset[];
  try {
    normalized = normalizeDesktopProxyPresets(presetsInput);
  } catch (error) {
    throw new SettingsActionError(error instanceof Error ? error.message : String(error), 400);
  }

  const before = ctx.runtime.desktop.proxyPresets();
  const nextIds = new Set(normalized.map((item) => item.id));
  const removed = before.filter((item) => !nextIds.has(item.id));
  if (!options.forceDeleteReferenced) {
    for (const item of removed) {
      const refs = ctx.runtime.desktopScreens.findProxyPresetReferences(item.id);
      if (refs.screens.length > 0 || refs.jobs.length > 0) {
        const detail = formatPresetReferenceList(ctx, item.id);
        throw new SettingsActionError(
          `出口代理预设「${item.name}」（${item.id}）正在被引用（${detail}），不能直接移除；请先更换或关闭这些屏幕/任务后再删除。`,
          409,
        );
      }
    }
  }

  const saved = ctx.runtime.settings.setDesktopProxyPresets(revision, normalized);
  if (!saved) throw new SettingsActionError(CONFLICT_ERROR, 409);

  for (const item of removed) {
    deleteProxyPresetSecret(ctx.home, item.id);
  }
  for (const item of normalized) {
    if (!item.hasAuth) {
      deleteProxyPresetSecret(ctx.home, item.id);
    }
  }

  emitSettingsChanged(ctx);
  ctx.runtime.desktopEvents?.emit();

  const beforeMap = new Map(before.map((item) => [item.id, item]));
  const affectedSet = new Set<string>();
  for (const item of normalized) {
    const prev = beforeMap.get(item.id);
    if (prev && JSON.stringify(prev) !== JSON.stringify(item)) {
      for (const meta of ctx.runtime.desktopScreens.runningScreensForProxyPreset(item.id)) {
        affectedSet.add(meta.id);
      }
    }
  }

  return {
    proxyPresets: ctx.runtime.desktop.proxyPresetViews(),
    revision: saved.revision,
    removedIds: removed.map((item) => item.id),
    affectedRunningScreens: [...affectedSet],
  };
}

export async function testDesktopConnection(ctx: SettingsAreaContext): Promise<DesktopTestResult> {
  try {
    const health = await (await ctx.runtime.desktop.request("/api/health")).json();
    if (health && typeof health === "object" && !Array.isArray(health)) {
      ctx.runtime.desktopScreens.updateHealth(health as Record<string, unknown>);
      const normalized = {
        ...(health as Record<string, unknown>),
        ...ctx.runtime.desktopScreens.desktopVersionState(),
      };
      return { ok: true, health: normalized as Extract<DesktopTestResult, { ok: true }>["health"] };
    }
    return { ok: false, error: "云桌面健康检查返回了无效响应。" };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function updateBackupSettings(ctx: SettingsAreaContext, body: BackupSaveBody): ReturnType<HobRuntime["backup"]["view"]> {
  requireHost(ctx.home);
  const saved = ctx.runtime.backup.saveConfig(body);
  if (!saved) throw new SettingsActionError(CONFLICT_ERROR, 409);
  emitSettingsChanged(ctx);
  return saved;
}

export async function testBackupConnection(
  ctx: SettingsAreaContext,
  draft?: { backup?: BackupSettings; secrets?: BackupSaveBody["secrets"] },
): Promise<BackupTestResult> {
  requireHost(ctx.home);
  return ctx.runtime.backup.testConnection(draft);
}

export async function updateModelThinking(
  ctx: SettingsAreaContext,
  refInput: string,
  levels: unknown,
): Promise<ModelThinkingSaved> {
  const ref = refInput.trim();
  if (!ref) throw new SettingsActionError("未指定模型。", 400);
  if (!(await ctx.runtime.providers.thinkingOf(ref))) {
    throw new SettingsActionError(`模型 ${ref} 不在已配置的服务商里。`, 400);
  }
  const next = ctx.runtime.settings.setThinking(ref, levels);
  await ctx.runtime.providers.apply();
  const thinking = await ctx.runtime.providers.thinkingOf(ref);
  if (!thinking) throw new SettingsActionError(`模型 ${ref} 不在已配置的服务商里。`, 400);
  emitSettingsChanged(ctx);
  return { settings: next, thinking };
}

export async function updateUsagePrice(
  ctx: SettingsAreaContext,
  revision: number,
  modelInput: string,
  price: TokenPrice | null,
): Promise<UsagePriceSaved> {
  const model = modelInput.trim();
  if (!model) throw new SettingsActionError("未指定模型。", 400);
  const next = ctx.runtime.settings.setUsagePrice(revision, model, price);
  if (!next) throw new SettingsActionError(CONFLICT_ERROR, 409);
  emitSettingsChanged(ctx);
  return { settings: next, price: await ctx.runtime.usage.priceOf(model) };
}

export async function updateClaudeSettings(
  ctx: SettingsAreaContext,
  revision: number,
  claude: ClaudeCodeSettings,
): Promise<ClaudeCodeView> {
  requireHost(ctx.home);
  const settings = ctx.runtime.settings.setClaude(revision, claude);
  if (!settings) throw new SettingsActionError("设置已更改，请刷新后重试。", 409);
  await ctx.runtime.providers.apply();
  ctx.releaseSessions();
  emitSettingsChanged(ctx);
  return {
    settings,
    status: await claudeStatus(ctx.home, settings.settings.claude?.executable || undefined),
  };
}

export async function updateProviderSetting(
  ctx: SettingsAreaContext,
  id: string,
  body: unknown,
  options: { probeConversation?: boolean } = {},
): Promise<ProvidersView> {
  // 先统一校验分区、协议、目标与凭据资格，任何非法请求在触发任何探测前即直接拒绝
  const validated = await ctx.runtime.providers.validateProviderUpdate(id, body);
  if (options.probeConversation) {
    const convRef = ctx.runtime.settings.settings.models.conversation.ref;
    if (convRef.startsWith(`${validated.next.id}/`)) {
      const modelId = convRef.slice(validated.next.id.length + 1);
      if (validated.next.kind === "custom") {
        if (!validated.next.models.some((m) => m.id === modelId)) {
          throw new SettingsActionError(
            `不能从服务商「${validated.next.id}」中移除当前默认对话模型「${modelId}」：请先在「模型」里更换默认对话模型。`,
            400,
          );
        }
        const destinationOrProtocolChanged =
          validated.willClearExistingAuth ||
          validated.modelEffectiveApiChanged(modelId);
        if (destinationOrProtocolChanged) {
          if (!validated.hasExplicitNewAuthForModel(modelId)) {
            // 绝不在保存前把旧凭据/旧注册探测到新目标、新协议或已清密状态，直接拒绝并引导先切默认模型或去设置页重新授权
            throw new SettingsActionError(
              `不能在不重新授权的情况下直接更改当前默认对话服务商「${validated.next.id}」的目标地址、协议、模型路由或清空凭据：请先在「模型」里切换默认对话模型，或在「设置 → 服务商」中重新填写凭据并保存。`,
              400,
            );
          }
          const modelProbeHeaders = validated.effectiveSubmittedHeadersForModel(modelId);
          try {
            await ctx.runtime.providers.probeIsolatedCustomCandidate({
              provider: validated.next,
              modelId,
              ...(validated.explicitKey ? { apiKey: validated.explicitKey } : {}),
              ...(modelProbeHeaders ? { headers: modelProbeHeaders } : {}),
            });
          } catch (error) {
            if (error instanceof SettingsActionError) throw error;
            const reason = sanitizeErrorSummary(error, { fallback: "连接检查失败。" });
            throw new SettingsActionError(`新配置无法连接当前对话模型 ${convRef}，已取消保存：${reason}`, 400);
          }
        }
      } else if (validated.kindChanged || (validated.willClearExistingAuth && !validated.explicitKey)) {
        throw new SettingsActionError(
          `不能在不重新授权的情况下直接更改当前默认对话服务商「${validated.next.id}」的类型或清空凭据：请先在「模型」里切换默认对话模型，或在「设置 → 服务商」中重新配置。`,
          400,
        );
      }
    }
  }
  const view = await ctx.runtime.providers.put(id, body);
  ctx.releaseSessions();
  emitSettingsChanged(ctx);
  return view;
}

export async function testProviderSetting(
  ctx: SettingsAreaContext,
  input: { kind?: unknown; id?: unknown; api?: unknown; baseUrl?: unknown; apiKey?: unknown },
): Promise<void> {
  await ctx.runtime.providers.testConnection(input);
}

export function updateMemoryProviderSetting(
  ctx: SettingsAreaContext,
  revision: number,
  provider: unknown,
): MemoryConfig {
  if (provider !== "local" && provider !== "off") requireHost(ctx.home);
  const next = ctx.runtime.settings.setMemoryProvider(revision, provider);
  if (!next) throw new SettingsActionError(CONFLICT_ERROR, 409);
  ctx.runtime.memory.onConfigChanged();
  ctx.releaseSessions();
  emitSettingsChanged(ctx);
  return next;
}

export function updateSearchSettings(
  ctx: SettingsAreaContext,
  revision: number,
  providers: unknown,
  keys?: Record<string, unknown>,
): SettingsFile {
  if (!Array.isArray(providers)) throw new SettingsActionError("联网搜索配置无效。", 400);
  for (const item of providers) {
    if (!item || typeof item !== "object") continue;
    const { name, apiKeyHeader } = item as { name?: unknown; apiKeyHeader?: unknown };
    if (typeof name === "string" && isCustomSearchProvider(name) && typeof apiKeyHeader === "string" && apiKeyHeader.trim()) {
      try { checkApiKeyHeader(apiKeyHeader.trim()); } catch (error) { throw new SettingsActionError(error instanceof Error ? error.message : String(error), 400); }
    }
  }
  const settings = ctx.runtime.settings.setSearch(revision, providers);
  if (!settings) throw new SettingsActionError(CONFLICT_ERROR, 409);
  if (keys) {
    for (const [name, value] of Object.entries(keys)) {
      if (typeof value !== "string") continue;
      if (!KEYED_SEARCH_PROVIDERS.includes(name as BuiltinSearchProviderName) && !isCustomSearchProvider(name)) continue;
      writeSecret(ctx.home, `search:${name}`, value.trim());
    }
  }
  // 删掉的自定义服务商连同密钥一起清掉，免得以后复用同名时旧 Key 被悄悄带给新地址
  const customNames = new Set<string>(settings.settings.search.map((p) => p.name).filter(isCustomSearchProvider));
  for (const secretKey of Object.keys(readSecrets(ctx.home))) {
    if (!secretKey.startsWith("search:custom:")) continue;
    if (!customNames.has(secretKey.slice("search:".length))) writeSecret(ctx.home, secretKey, "");
  }
  ctx.releaseSessions();
  emitSettingsChanged(ctx);
  return settings;
}

export async function testSearchProvider(
  ctx: SettingsAreaContext,
  input: { name?: string; baseUrl?: string; apiKey?: string; providerId?: string; model?: string; setting?: Record<string, unknown> },
): Promise<{ ok: true; count: number } | { ok: false; error: string }> {
  const saved = ctx.runtime.settings.settings.search.find((p) => p.name === input.name);
  const customPatch: Partial<SearchProviderSetting> = {};
  if (saved && isCustomSearchProvider(saved.name) && input.setting && typeof input.setting === "object") {
    const patch = input.setting;
    const has = (key: string) => Object.prototype.hasOwnProperty.call(patch, key);
    const text = (key: string) => typeof patch[key] === "string" ? (patch[key] as string).trim() || undefined : undefined;
    // 只覆盖这次传入的字段，没传的沿用已保存的值
    if (has("label")) customPatch.label = text("label");
    if (has("baseUrl")) customPatch.baseUrl = text("baseUrl");
    if (has("method")) customPatch.method = patch.method === "POST" ? "POST" : undefined;
    if (has("body")) customPatch.body = text("body");
    if (has("apiKeyHeader")) customPatch.apiKeyHeader = text("apiKeyHeader");
    if (has("apiKeyPrefix")) customPatch.apiKeyPrefix = typeof patch.apiKeyPrefix === "string" ? patch.apiKeyPrefix : undefined;
    if (has("responsePath")) customPatch.responsePath = text("responsePath");
    if (has("titlePath")) customPatch.titlePath = text("titlePath");
    if (has("urlPath")) customPatch.urlPath = text("urlPath");
    if (has("snippetPath")) customPatch.snippetPath = text("snippetPath");
  }
  const provider = saved && {
    ...saved,
    ...customPatch,
    ...(typeof input.baseUrl === "string" && !isCustomSearchProvider(saved.name) ? { baseUrl: input.baseUrl.trim() || undefined } : {}),
    ...(saved.name === "openai" && typeof input.providerId === "string" ? { providerId: input.providerId.trim() || undefined } : {}),
    ...(saved.name === "openai" && typeof input.model === "string" ? { model: input.model.trim() || undefined } : {}),
  };
  if (!provider) return { ok: false, error: "服务商不存在。" };
  // 改了服务地址或 Key 请求头又没重填 Key 时，不能拿已存的旧 Key 去测新地址
  if (saved && isCustomSearchProvider(saved.name) && !(typeof input.apiKey === "string" && input.apiKey.trim())) {
    const hasSavedKey = Boolean(readSecrets(ctx.home)[`search:${provider.name}`]);
    const addressChanged = (provider.baseUrl ?? "") !== (saved.baseUrl ?? "");
    const headerChanged = (provider.apiKeyHeader ?? "") !== (saved.apiKeyHeader ?? "");
    if (hasSavedKey && (addressChanged || headerChanged)) return { ok: false, error: "服务地址或 API Key 请求头已修改，请重新填写 API Key 后再测试。" };
  }
  try {
    const overrides = typeof input.apiKey === "string" && input.apiKey.trim()
      ? { [`search:${provider.name}`]: input.apiKey.trim() }
      : {};
    const result = await new WebSearch(
      ctx.home,
      () => [{ ...provider, enabled: true }],
      undefined,
      overrides,
      () => ctx.runtime.settings.settings.providers,
      () => ctx.runtime.settings.settings.general,
    ).search("hob");
    if (result.errors.length) return { ok: false, error: result.errors[0].error };
    // 自建的搜索连得上、底下的引擎却全被封了，回来的就是空的：当成通过，用户那边就一直搜不到东西
    return result.results.length ? { ok: true, count: result.results.length } : { ok: false, error: "已连接，但没有搜索到结果，可能是搜索引擎被限流或封禁。请更换搜索引擎或服务商后重试。" };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function updateEmbeddingSettings(
  ctx: SettingsAreaContext,
  revision: number,
  embedding: unknown,
  apiKey?: unknown,
): Promise<EmbeddingSettingsSaved> {
  const previous = embeddingModel(ctx.runtime.settings.settings.knowledge?.embedding ?? { source: "off" });
  const settings = ctx.runtime.settings.setEmbedding(revision, embedding);
  if (!settings) throw new SettingsActionError(CONFLICT_ERROR, 409);
  const keyChanged = typeof apiKey === "string" && Boolean(apiKey.trim());
  if (keyChanged) writeSecret(ctx.home, EMBEDDING_KEY_SECRET, String(apiKey).trim());
  if (previous !== embeddingModel(settings.settings.knowledge?.embedding ?? { source: "off" })) {
    await ctx.runtime.knowledge.refreshIndexes(true);
  } else if (keyChanged) {
    await ctx.runtime.knowledge.reindex();
  }
  emitSettingsChanged(ctx);
  return { settings, keyConfigured: Boolean(embeddingKey(ctx.home)) };
}

export async function testEmbeddingSettings(
  ctx: SettingsAreaContext,
  input: { embedding?: unknown; apiKey?: unknown },
): Promise<EmbeddingTestResult> {
  try {
    const config = input.embedding
      ? checkEmbeddingSettings(input.embedding)
      : ctx.runtime.settings.settings.knowledge?.embedding ?? { source: "off" };
    const key = typeof input.apiKey === "string" && input.apiKey.trim()
      ? input.apiKey.trim()
      : embeddingKey(ctx.home);
    const vectors = await embed(config, key, ["知识库连接测试"]);
    return { ok: true, dims: vectors[0]!.length };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function updateImageSettings(
  ctx: SettingsAreaContext,
  revision: number,
  image: unknown,
  apiKey?: unknown,
): ImageSettingsSaved {
  const settings = ctx.runtime.settings.setImage(revision, image);
  if (!settings) throw new SettingsActionError(CONFLICT_ERROR, 409);
  if (typeof apiKey === "string" && apiKey.trim()) {
    writeSecret(ctx.home, IMAGE_KEY_SECRET, apiKey.trim());
  }
  ctx.releaseSessions();
  emitSettingsChanged(ctx);
  return { settings, keyConfigured: Boolean(imageKey(ctx.home)) };
}

export async function testImageSettings(
  ctx: SettingsAreaContext,
  input: { image?: unknown; apiKey?: unknown },
): Promise<ImageTestResult> {
  let config;
  try {
    config = input.image ? checkImageSettings(input.image) : ctx.runtime.settings.settings.image;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (!imageConfigured(config)) {
    return {
      ok: false,
      error: "尚未配置图像生成：请在「设置 → 图像生成」中选择 OpenAI 兼容接口。",
    };
  }
  try {
    const path = await generateImage(
      {
        home: ctx.home,
        dir: join(cacheDir(ctx.home), "previews"),
        config,
        ...(typeof input.apiKey === "string" && input.apiKey.trim() ? { apiKey: input.apiKey.trim() } : {}),
      },
      { prompt: "一只橘猫，简笔画" },
    );
    return { ok: true, path };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/* ---------------- 18 块设置登记表 ---------------- */

const FIELD_LABELS: Record<string, string> = {
  timezone: "时区",
  proxy: "网络代理",
  noProxy: "不走代理的地址",
  aboutYou: "个人信息",
  theme: "主题",
  locale: "界面语言",
  avatarSeries: "头像系列",
  avatarBackground: "头像彩色圆底",
  rules: "全局规则",
  email: "推送联系邮箱",
  conversation: "默认对话模型",
  work: "默认任务模型",
  vision: "视图模型",
  suggest: "推荐提问模型",
  thinkingChoice: "任务思考档选择",
  roster: "可用模型名单",
  thinking: "自定义思考档",
  provider: "记忆提供者",
  kioku: "Kioku 连接",
  lore: "Lore 连接",
  source: "服务来源",
  baseUrl: "服务地址",
  model: "模型名称",
  size: "默认尺寸",
  providers: "联网搜索服务商",
  disabled: "停用的技能",
  enabled: "启用状态",
  url: "云桌面地址",
  proxyPresets: "出口代理预设",
  maxJobs: "最大并行任务数",
  jobStallMinutes: "任务无响应判定时间",
  routerStallMinutes: "助手无响应判定时间",
  cleanup: "自动清理",
  backup: "定期备份",
  prices: "模型自定义单价",
  proactive: "主动联系",
  feed: "首页动态",
  background: "后台功能开关",
  avatarAutoGenerate: "头像自动生成",
  claude: "Claude 订阅",
  computerName: "电脑名称",
  computerAssistants: "允许使用的助手",
  computerFolders: "工作目录",
  channelTarget: "对话对象",
  channelDisabled: "线路启停",
  channelName: "线路名称",
  remoteAccess: "远程访问",
};

function labelOf(key: string): string {
  return FIELD_LABELS[key] ?? key;
}

function checkAllowedKeys(area: SettingsArea, changes: Record<string, unknown>): void {
  const allowed = new Set(area.fields.map((field) => field.name));
  const bad = Object.keys(changes).filter((key) => !allowed.has(key));
  if (bad.length) throw new SettingsActionError(unknownKeysError(area, bad), 400);
}

const GENERAL_AREA: SettingsArea = {
  id: "general",
  name: "通用设置",
  summary: "时区、网络代理与个人信息。",
  where: "设置 → 通用设置",
  editable: true,
  settingsKeys: ["general"],
  fields: [
    { name: "timezone", label: "时区", type: "string", description: "IANA 时区名，如 Asia/Shanghai、America/New_York" },
    { name: "proxy", label: "网络代理", type: "string", description: "出站 HTTP/HTTPS 代理地址（http:// 或 https://），空字符串表示关闭" },
    { name: "noProxy", label: "不走代理的地址", type: "string", description: "逗号分隔的直连主机列表，如 localhost,127.0.0.1,::1" },
    { name: "aboutYou", label: "个人信息", type: "object", description: "对象 { name?, language?, notes? }，只写要改的项" },
  ],
  read: async (ctx) => {
    const g = ctx.runtime.settings.settings.general;
    return {
      values: {
        timezone: g.timezone,
        proxy: g.proxy,
        noProxy: g.noProxy,
        aboutYou: g.aboutYou,
      },
    };
  },
  update: async (ctx, changes) => {
    checkAllowedKeys(GENERAL_AREA, changes);
    const current = ctx.runtime.settings.settings.general;
    const patch: NonNullable<SettingsPatch["general"]> = {};
    const changed: string[] = [];
    const details: string[] = [];

    if ("timezone" in changes) {
      if (typeof changes.timezone !== "string") throw new SettingsActionError("时区必须填字符串。", 400);
      patch.timezone = changes.timezone;
    }
    if ("proxy" in changes) {
      if (typeof changes.proxy !== "string") throw new SettingsActionError("网络代理必须填字符串。", 400);
      patch.proxy = changes.proxy;
    }
    if ("noProxy" in changes) {
      if (typeof changes.noProxy !== "string") throw new SettingsActionError("不走代理的地址必须填字符串。", 400);
      patch.noProxy = changes.noProxy;
    }
    if ("aboutYou" in changes) {
      const raw = assertObject(changes.aboutYou, "个人信息");
      const allowedAbout = new Set(["name", "language", "notes"]);
      const badAbout = Object.keys(raw).filter((k) => !allowedAbout.has(k));
      if (badAbout.length) throw new SettingsActionError(`aboutYou 只支持 name、language、notes，不支持 ${badAbout.join("、")}。`, 400);
      patch.aboutYou = {};
      if ("name" in raw) {
        if (typeof raw.name !== "string") throw new SettingsActionError("称呼必须填字符串。", 400);
        patch.aboutYou.name = raw.name;
      }
      if ("language" in raw) {
        if (typeof raw.language !== "string") throw new SettingsActionError("语言偏好必须填字符串。", 400);
        patch.aboutYou.language = raw.language;
      }
      if ("notes" in raw) {
        if (typeof raw.notes !== "string") throw new SettingsActionError("个人信息备注必须填字符串。", 400);
        patch.aboutYou.notes = raw.notes;
      }
    }

    const next = await applySettingsPatch(ctx, ctx.runtime.settings.get().revision, { general: patch });
    const after = next.settings.general;
    if ("timezone" in patch && after.timezone !== current.timezone) {
      changed.push(labelOf("timezone"));
      details.push(`时区：${current.timezone} → ${after.timezone}`);
    }
    if ("proxy" in patch && after.proxy !== current.proxy) {
      changed.push(labelOf("proxy"));
      details.push(`网络代理：${current.proxy || "关闭"} → ${after.proxy || "关闭"}`);
    }
    if ("noProxy" in patch && after.noProxy !== current.noProxy) {
      changed.push(labelOf("noProxy"));
      details.push(`不走代理的地址：${after.noProxy}`);
    }
    if (patch.aboutYou) {
      const keys = Object.keys(patch.aboutYou).filter((k) => (after.aboutYou as Record<string, string>)[k] !== (current.aboutYou as Record<string, string>)[k]);
      if (keys.length) {
        changed.push(labelOf("aboutYou"));
        details.push(`个人信息已更新（${keys.join("、")}）`);
      }
    }
    return {
      changed,
      details,
      effectiveNote: "已立即生效。",
    };
  },
};

const APPEARANCE_AREA: SettingsArea = {
  id: "appearance",
  name: "外观",
  summary: "主题、界面语言与头像系列。",
  where: "设置 → 外观",
  editable: true,
  fields: [
    { name: "theme", label: "主题", type: "enum", description: "界面深浅主题", options: ["system", "light", "dark"] },
    { name: "locale", label: "界面语言", type: "enum", description: "界面文字语言", options: ["zh-CN", "en"] },
    {
      name: "avatarSeries",
      label: "头像系列",
      type: "string",
      description: "当前使用的头像系列 id",
      options: (ctx) => ctx.runtime.avatarSeries.list().filter((s) => s.design?.status !== "draft").map((s) => s.id),
    },
    { name: "avatarBackground", label: "头像彩色圆底", type: "boolean", description: "头像是否带彩色圆底" },
  ],
  notes: ["配色和界面样式仅保存在当前浏览器本地，不保存在服务端设置里。"],
  read: async (ctx) => {
    const g = ctx.runtime.settings.settings.general;
    const series = ctx.runtime.avatarSeries.list().filter((s) => s.design?.status !== "draft").map((s) => `${s.id}（${s.name}）`);
    return {
      values: {
        theme: g.theme,
        locale: g.locale ?? "zh-CN",
        avatarSeries: g.avatarSeries ?? "flame",
        avatarBackground: g.avatarBackground !== false,
      },
      dynamicOptions: { avatarSeries: series },
    };
  },
  update: async (ctx, changes) => {
    checkAllowedKeys(APPEARANCE_AREA, changes);
    const current = ctx.runtime.settings.settings.general;
    const patch: NonNullable<SettingsPatch["general"]> = {};
    if ("theme" in changes) {
      if (changes.theme !== "system" && changes.theme !== "light" && changes.theme !== "dark") {
        throw new SettingsActionError("主题可选值为 system、light 或 dark。", 400);
      }
      patch.theme = changes.theme;
    }
    if ("locale" in changes) {
      if (changes.locale !== "zh-CN" && changes.locale !== "en") {
        throw new SettingsActionError("界面语言可选值为 zh-CN 或 en。", 400);
      }
      patch.locale = changes.locale;
    }
    if ("avatarSeries" in changes) {
      if (typeof changes.avatarSeries !== "string" || !changes.avatarSeries.trim()) {
        throw new SettingsActionError("头像系列 id 不能为空。", 400);
      }
      patch.avatarSeries = changes.avatarSeries.trim();
    }
    if ("avatarBackground" in changes) {
      if (typeof changes.avatarBackground !== "boolean") {
        throw new SettingsActionError("头像彩色圆底必须填 true 或 false。", 400);
      }
      patch.avatarBackground = changes.avatarBackground;
    }
    const next = await applySettingsPatch(ctx, ctx.runtime.settings.get().revision, { general: patch });
    const after = next.settings.general;
    const changed: string[] = [];
    const details: string[] = [];
    if ("theme" in patch && after.theme !== current.theme) {
      changed.push(labelOf("theme"));
      details.push(`主题：${current.theme} → ${after.theme}`);
    }
    if ("locale" in patch && after.locale !== current.locale) {
      changed.push(labelOf("locale"));
      details.push(`界面语言：${current.locale ?? "zh-CN"} → ${after.locale}`);
    }
    if ("avatarSeries" in patch && after.avatarSeries !== current.avatarSeries) {
      changed.push(labelOf("avatarSeries"));
      details.push(`头像系列：${current.avatarSeries} → ${after.avatarSeries}`);
    }
    if ("avatarBackground" in patch && after.avatarBackground !== current.avatarBackground) {
      changed.push(labelOf("avatarBackground"));
      details.push(`头像彩色圆底：${after.avatarBackground ? "开启" : "关闭"}`);
    }
    return { changed, details, effectiveNote: "已立即生效。" };
  },
};

const RULES_AREA: SettingsArea = {
  id: "rules",
  name: "规则",
  summary: "所有助手和任务都遵守的全局规则。",
  where: "设置 → 规则",
  editable: true,
  fields: [
    { name: "rules", label: "全局规则", type: "array", description: "规则数组，每项为 { id?, text }（保留已有规则时带上 id）" },
  ],
  read: async (ctx) => ({
    values: { rules: ctx.runtime.store.globalRules() },
  }),
  update: async (ctx, changes) => {
    checkAllowedKeys(RULES_AREA, changes);
    if (!("rules" in changes)) throw new SettingsActionError("请提供 rules 数组。", 400);
    const before = ctx.runtime.store.globalRules();
    const saved = updateGlobalRules(ctx, changes.rules);
    return {
      changed: saved.rules.length !== before.length || JSON.stringify(saved.rules) !== JSON.stringify(before) ? [labelOf("rules")] : [],
      details: [`全局规则共 ${saved.rules.length} 条`],
      effectiveNote: "已立即生效。",
    };
  },
};

/** 对话在设置里用的 id */
const nodeId = (node: OwnerNode): string => ("topicId" in node ? node.topicId : node.kind === "group" ? node.groupId : node.assistantId);

const PASSWORDS_AREA: SettingsArea = {
  id: "passwords",
  name: "密码",
  summary: "用户存的网站登录：添加、修改、导入导出，以及代填两步验证码、使用通行密钥、哪些助手能用（只读）。",
  where: "设置 → 密码",
  editable: false,
  fields: [],
  notes: ["有哪些登录用密码库的 list_logins 查；要存一条新的用 save_login，它会出卡让用户自己填。改已有的、删除、导入导出和上面这些开关，请用户到设置页操作，密码不要发进对话。"],
  read: async () => ({ values: {} }),
};

const CHANNELS_AREA: SettingsArea = {
  id: "channels",
  name: "渠道",
  summary: "接进来的聊天软件：每条线路接着谁、在不在线、停用、改名、删除。",
  where: "设置 → 渠道",
  editable: true,
  fields: [
    { name: "id", label: "哪条线路", type: "string", description: "必填，照上面列出的线路 id" },
    { name: "to", label: "接到谁", type: "string", description: "助手、群或话题的 id；写 null 是先不接任何对话" },
    { name: "disabled", label: "停用", type: "boolean", description: "true 停用，false 启用" },
    { name: "name", label: "名称", type: "string", description: "显示的名称，最多 40 字，空字符串是改回机器人名" },
    { name: "remove", label: "删除", type: "boolean", description: "写 true：删除这条线路和它的凭据，会先出一张卡请用户确认；对话不受影响" },
  ],
  notes: ["接入新的聊天软件用 connect_channel 工具。", "令牌、App Secret 要换，或者要重新登录、重新配对时，请用户到「设置 → 渠道」里点开那条线路做，凭据不要发进对话。"],
  read: async ({ runtime }) => {
    const { publicUrl, lines, platforms } = runtime.channels.view();
    return { values: {
      publicUrl,
      lines: lines.map(({ id, platform, name, botName, node, disabled, owner, status, waitingFor }) =>
        ({ id, platform, name, botName, ...(node ? { to: nodeId(node), toName: nodeTitle(node, runtime.store) } : {}), disabled, paired: Boolean(owner), status, waitingFor })),
      platforms: platforms.map(({ id, name }) => ({ id, name })),
    } };
  },
  update: async ({ runtime }, changes) => {
    checkAllowedKeys(CHANNELS_AREA, changes);
    const { channels, store } = runtime;
    const line = channels.store.line(String(changes.id ?? ""));
    if (!line) throw new SettingsActionError(`没有 id 是「${String(changes.id ?? "")}」的线路。现有：${channels.store.lines().map(({ id }) => id).join("、") || "一条都没有，用 connect_channel 接入"}。`, 404);
    const shown = (one: typeof line) => one.name ?? one.botName ?? channels.platform(one.platform)?.name ?? one.platform;
    if (changes.remove) return {
      changed: [], details: [], effectiveNote: "",
      confirm: {
        action: "channels.remove", args: { id: line.id, name: shown(line) }, title: t("删除线路：{name}", { name: shown(line) }),
        lines: [t("将清除已保存的凭据，Hob 中的对话会保留。")], button: t("删除"), danger: true,
      },
    };
    if (changes.name !== undefined && typeof changes.name !== "string") throw new SettingsActionError("name 必须是字符串。");
    if (changes.disabled !== undefined && typeof changes.disabled !== "boolean") throw new SettingsActionError("disabled 必须填 true 或 false。");
    // 先把会出错的查完，免得改了一半
    const name = changes.name === undefined ? undefined : channels.lineName(changes.name);
    const changed: string[] = [], details: string[] = [];
    if (changes.to !== undefined) {
      const node = changes.to === null || changes.to === "null" ? null : nodeById(runtime, String(changes.to));
      if (node === undefined) throw new SettingsActionError(`没有 id 是「${String(changes.to)}」的助手、群或话题。助手：${store.assistants().map((one) => `${one.id}（${one.name}）`).join("、")}。群：${store.groups().filter(({ parentId }) => !parentId).map((one) => `${one.id}（${one.name}）`).join("、") || "没有"}。`);
      const problem = node ? bindProblem({ lineId: line.id, node, store, channelStore: channels.store }) : undefined;
      if (problem?.takeover) return {
        changed: [], details: [], effectiveNote: "",
        confirm: {
          action: "channels.bind", args: { id: line.id, node }, title: t("更换对话对象：{name}", { name: shown(line) }),
          lines: [t("以下话题单独连接的线路将解除，改为跟随「{name}」：", { name: nodeTitle(node!, store) }), ...problem.takeover.map((item) => `- ${item.name}`)], button: t("更换"),
        },
      };
      if (problem) {
        const taken = channels.store.lineByNode(node!);
        throw new SettingsActionError(taken ? `「${nodeTitle(node!, store)}」已经接着线路 ${taken.id}（${shown(taken)}）。先把那条线路换走（to 写别的对话或 null），或者接到别的对话。` : problem.error, problem.status);
      }
      const result = channels.bindLine(line.id, node);
      if (!result.ok) throw new SettingsActionError(result.error, result.status);
      if (!sameNode(line.node, node ?? undefined)) { changed.push(labelOf("channelTarget")); details.push(node ? `接到「${nodeTitle(node, store)}」` : "不接任何对话"); }
    }
    const disabled = changes.disabled === undefined || changes.disabled === Boolean(line.disabled) ? undefined : changes.disabled;
    const renamed = name === undefined || name === (line.name ?? "") ? undefined : name;
    if (disabled !== undefined || renamed !== undefined) {
      await channels.updateLine(line.id, { ...(disabled === undefined ? {} : { disabled }), ...(renamed === undefined ? {} : { name: renamed }) });
      if (disabled !== undefined) { changed.push(labelOf("channelDisabled")); details.push(disabled ? "已停用" : "已启用"); }
      if (renamed !== undefined) { changed.push(labelOf("channelName")); details.push(renamed ? `名称：${renamed}` : "名称改回机器人名"); }
    }
    return { changed, details, effectiveNote: changed.length ? "已立即生效。" : "" };
  },
};

const REMOTE_ACCESS_AREA: SettingsArea = {
  id: "remote-access",
  name: "远程访问",
  summary: "通过 Tailscale 在其他网络中打开 Hob：查看状态、开启（仅 Tailscale 网络或公网）或关闭。",
  where: "设置 → 远程访问",
  editable: true,
  settingsKeys: ["tailscale"],
  fields: [
    { name: "mode", label: "模式", type: "enum", options: ["off", "serve", "funnel"], description: "off（关闭）、serve（仅 Tailscale 网络）或 funnel（公网）" },
  ],
  notes: [
    "仅单用户模式可用；多用户服务器上的地址由管理员在启动配置里定死。",
    "切换为 serve 会直接生效；切换为 funnel 或 off 会先出一张确认卡请用户同意。",
  ],
  read: async ({ runtime }) => {
    if (runtime.config.multiUser) {
      throw new SettingsActionError("多用户模式不支持远程访问设置。", 404);
    }
    const view = await runtime.tailscale.view();
    return { values: view as unknown as Record<string, unknown> };
  },
  update: async ({ runtime }, changes) => {
    if (runtime.config.multiUser) {
      throw new SettingsActionError("多用户模式不支持远程访问设置。", 404);
    }
    checkAllowedKeys(REMOTE_ACCESS_AREA, changes);
    const mode = changes.mode;
    if (mode !== "off" && mode !== "serve" && mode !== "funnel") {
      throw new SettingsActionError("mode 必须填 off、serve 或 funnel。", 400);
    }
    if (mode === "funnel") {
      return {
        changed: [],
        details: [],
        effectiveNote: "",
        confirm: {
          action: "remote-access.set",
          args: { mode: "funnel" },
          title: t("开启远程访问（公网）"),
          lines: [t("开启后，公网上任何人都能打开 Hob 的登录页面，请确认登录密码足够安全。")],
          button: t("开启公网访问"),
        },
      };
    }
    if (mode === "off") {
      return {
        changed: [],
        details: [],
        effectiveNote: "",
        confirm: {
          action: "remote-access.set",
          args: { mode: "off" },
          title: t("关闭远程访问"),
          lines: [t("关闭后，通过该地址打开的 Hob 会断开。")],
          button: t("关闭"),
          danger: true,
        },
      };
    }
    const view = await runtime.tailscale.setMode("serve");
    if (view.problem) {
      const parts = [view.problem.text];
      if (view.problem.link) parts.push(`启用链接：${view.problem.link}`);
      if (view.problem.command) parts.push(`请运行：${view.problem.command}`);
      throw new SettingsActionError(parts.join("\n"), 400);
    }
    return {
      changed: [labelOf("remoteAccess")],
      details: [`远程访问已开启（仅 Tailscale 网络）：${view.url ?? ""}`],
      effectiveNote: "已立即生效。",
    };
  },
};

const COMPUTERS_AREA: SettingsArea = {
  id: "computers",
  name: "电脑",
  summary: "用户接进来的电脑：在不在线、叫什么、哪些助手能用、移除。",
  where: "设置 → 电脑",
  editable: true,
  fields: [
    { name: "id", label: "哪台电脑", type: "string", description: "必填，照上面列出的 id" },
    { name: "name", label: "名称", type: "string", description: "1–40 字" },
    { name: "assistants", label: "允许使用的助手", type: "array", description: "助手 id 的数组；全部助手都能用就写 null" },
    { name: "bindFolders", label: "查找并绑定工作目录", type: "boolean", description: "写 true：绑定在 Hob 这边、这边却没有的工作目录（missingFolders 是有几个），在这台电脑上找得到的改成绑定到它，路径不变。电脑要在线" },
    { name: "remove", label: "移除", type: "boolean", description: "写 true：把这台电脑从 Hob 移除，会先出一张卡请用户确认；电脑上的文件不受影响" },
  ],
  notes: ["接入新的电脑用 connect_computer 工具。"],
  read: async (ctx) => ({ values: {
    computers: ctx.runtime.computers.list().map(({ id, name, platform, online, lastSeenAt, assistants, folders }) => ({ id, name, platform, online, lastSeenAt, assistants: assistants ?? "全部", folders })),
    missingFolders: missingFolders(ctx.runtime),
  } }),
  update: async ({ runtime }, changes) => {
    checkAllowedKeys(COMPUTERS_AREA, changes);
    const before = runtime.computers.list().find(({ id }) => id === changes.id);
    if (!before) throw new SettingsActionError(`没有 id 是「${String(changes.id ?? "")}」的电脑。现有：${runtime.computers.list().map(({ id }) => id).join("、") || "一台都没有，用 connect_computer 接入"}。`, 404);
    if (changes.remove) return {
      changed: [], details: [], effectiveNote: "",
      confirm: {
        action: "computers.remove", args: { id: before.id, name: before.name }, title: t("移除电脑：{name}", { name: before.name }),
        lines: [t("移除后，助手无法再使用这台电脑，电脑上的文件不受影响。")], button: t("移除"), danger: true,
      },
    };
    if (Array.isArray(changes.assistants)) {
      const unknown = changes.assistants.filter((id) => typeof id !== "string" || !runtime.store.assistant(id));
      if (unknown.length) throw new SettingsActionError(`没有这些助手：${unknown.join("、")}。写助手的 id：${runtime.store.assistants().map(({ id, name }) => `${id}（${name}）`).join("、")}。`);
    }
    const changed: string[] = [], details: string[] = [];
    if (changes.name !== undefined || changes.assistants !== undefined) {
      const { name, assistants } = runtime.computers.update(before.id, { name: changes.name, assistants: changes.assistants })!;
      if (name !== before.name) { changed.push(labelOf("computerName")); details.push(`名称：${name}`); }
      if (String(assistants) !== String(before.assistants)) { changed.push(labelOf("computerAssistants")); details.push(`允许使用的助手：${assistants ? assistants.join("、") || "没有" : "全部"}`); }
    }
    if (changes.bindFolders) {
      const { moved, left } = await adoptFolders(runtime, before.id);
      if (moved) changed.push(labelOf("computerFolders"));
      details.push(`${moved} 个工作目录改成绑定到 ${before.id}${left ? `，还有 ${left} 个在这台电脑上没有找到` : ""}`);
    }
    return { changed, details, effectiveNote: changed.length ? "已立即生效。" : "" };
  },
};

const PUSH_AREA: SettingsArea = {
  id: "push",
  name: "通知",
  summary: "推送服务联系邮箱（VAPID subject）。",
  where: "设置 → 通知",
  editable: true,
  settingsKeys: ["push"],
  fields: [
    { name: "email", label: "推送联系邮箱", type: "string", description: "推送服务联系邮箱，空字符串表示使用默认值" },
  ],
  notes: ["本机推送开关和已订阅设备与当前浏览器绑定，请在「设置 → 通知」页面中操作。"],
  read: async (ctx) => ({
    values: { email: ctx.runtime.settings.settings.push.email },
  }),
  update: async (ctx, changes) => {
    checkAllowedKeys(PUSH_AREA, changes);
    if (!("email" in changes)) throw new SettingsActionError("请提供 email 字段。", 400);
    if (typeof changes.email !== "string") throw new SettingsActionError("邮箱必须填字符串。", 400);
    const before = ctx.runtime.settings.settings.push.email;
    const next = await applySettingsPatch(ctx, ctx.runtime.settings.get().revision, { push: { email: changes.email.trim() } });
    const after = next.settings.push.email;
    return {
      changed: after !== before ? [labelOf("email")] : [],
      details: after !== before ? [`推送联系邮箱：${before || "默认"} → ${after || "默认"}`] : [],
      effectiveNote: "已立即生效。",
    };
  },
};

const PROVIDERS_AREA: SettingsArea = {
  id: "providers",
  name: "服务商",
  summary: "内置模型服务商、兼容接口与 Claude 订阅配置。",
  where: "设置 → 服务商",
  editable: true,
  settingsKeys: ["providers", "claude"],
  fields: [
    { name: "id", label: "服务商 id", type: "string", description: "新增或修改服务商时的标识（小写字母、数字、点、短横线，如 my-proxy 或 deepseek）" },
    { name: "kind", label: "类型", type: "enum", description: "builtin（内置服务商）或 custom（兼容接口）", options: ["builtin", "custom"] },
    { name: "name", label: "显示名称", type: "string", description: "兼容接口的显示名称（kind=custom 时必填）" },
    { name: "api", label: "协议", type: "enum", description: "兼容接口的协议（kind=custom 时必填）", options: [...PROVIDER_APIS] },
    { name: "baseUrl", label: "服务地址", type: "string", description: "兼容接口的 baseUrl，如 http://127.0.0.1:8080/v1（kind=custom 时必填）" },
    { name: "models", label: "模型列表", type: "array", description: "兼容接口的模型数组，至少 1 个：{ id, name?, reasoning?, input?, contextWindow?, maxTokens? }" },
    { name: "claude", label: "Claude 订阅", type: "object", description: "改本机 Claude Code 订阅：{ enabled?, plan? (pro|max), executable? }" },
  ],
  secrets: [
    { field: "key:<providerId>", label: "服务商 API Key", description: "填某个服务商的 API Key（把 <providerId> 换成服务商 id，如 key:my-proxy 或 key:openai）", prefix: true },
  ],
  read: async (ctx) => {
    const view = await ctx.runtime.providers.view();
    const claudeCfg = ctx.runtime.settings.settings.claude ?? { enabled: false, plan: "pro" as const, executable: "" };
    const claude = await claudeStatus(ctx.home, claudeCfg.executable || undefined);
    const builtinById = new Map(view.builtin.map((b) => [b.id, b]));
    // 专用安全 DTO：只返回模型选择与配置状态所需最小字段，去掉本机可执行路径、邮箱与任意嵌套 extra
    const configured = view.providers.map((p) => ({
      id: p.id,
      kind: p.kind,
      keyConfigured: p.keyConfigured,
      ...(p.credentialReconfirmRequired ? { credentialReconfirmRequired: true } : {}),
      ...(p.kind === "custom"
        ? {
            name: p.name,
            api: p.api,
            origin: normalizedOriginOf(p.baseUrl),
            baseUrl: p.baseUrl,
            models: p.models.map((m) => ({
              id: m.id,
              ...(m.name ? { name: m.name } : {}),
              ...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
              ...(typeof m.extra?.api === "string" ? { api: m.extra.api } : {}),
            })),
          }
        : {}),
      ...(p.oauth
        ? {
            oauth: {
              loggedIn: p.oauth.loggedIn,
              expired: p.oauth.expired,
              ...(typeof p.oauth.canRefresh === "boolean" ? { canRefresh: p.oauth.canRefresh } : {}),
              ...(p.oauth.expiresAt ? { expiresAt: p.oauth.expiresAt } : {}),
              ...(p.oauth.usableUntil ? { usableUntil: p.oauth.usableUntil } : {}),
              ...(p.oauth.refreshFailed ? { refreshFailed: true } : {}),
              ...(p.oauth.errorCode ? { errorCode: p.oauth.errorCode } : {}),
            },
          }
        : {}),
    }));
    const safeClaude = {
      enabled: Boolean(claudeCfg.enabled),
      plan: claudeCfg.plan,
      executableConfigured: Boolean(claudeCfg.executable?.trim()),
    };
    const safeClaudeStatus = {
      found: claude.found,
      loggedIn: claude.loggedIn,
      ...(claude.version ? { version: claude.version } : {}),
      ...(claude.plan ? { plan: claude.plan } : {}),
      ...(claude.error ? { error: claude.error } : {}),
    };
    return {
      values: {
        configured,
        ...(view.given ? { given: `服务方已提供模型，无需添加服务商：${(view.models[SHARED_PROVIDER] ?? []).map(({ name }) => name).join("、") || "暂不可用"}。在「设置 → 模型」中选择。` } : {}),
        claude: safeClaude,
        claudeStatus: safeClaudeStatus,
      },
      dynamicOptions: {
        builtinProviders: view.builtin.map((b) => `${b.id}（${b.name}）`),
        api: [...PROVIDER_APIS],
      },
      secrets: view.providers
        .filter((p) => {
          if (p.oauth?.loggedIn) return false;
          if (p.kind === "builtin") {
            if (OAUTH_ONLY_BUILTIN_PROVIDERS.has(p.id)) return false;
            if (builtinById.get(p.id)?.supportsApiKey === false) return false;
          }
          return true;
        })
        .map((p) => ({
          field: `key:${p.id}`,
          label: p.kind === "custom" ? `服务商「${p.name}」的 API Key` : `内置服务商「${p.id}」的 API Key`,
          configured: p.keyConfigured,
          description: `使用 request_secret(area="providers", field="key:${p.id}", reason="...") 请用户填写`,
        })),
    };
  },
  update: async (ctx, changes, options) => {
    checkAllowedKeys(PROVIDERS_AREA, changes);
    if ("claude" in changes) {
      if (Object.keys(changes).length > 1) {
        throw new SettingsActionError("修改 Claude 订阅时只传 claude 一个字段；修改模型服务商时不要同时传 claude。", 400);
      }
      const raw = assertObject(changes.claude, "Claude 订阅");
      const current = ctx.runtime.settings.settings.claude ?? { enabled: false, plan: "pro" as const, executable: "" };
      const nextClaude: ClaudeCodeSettings = {
        enabled: typeof raw.enabled === "boolean" ? raw.enabled : current.enabled,
        plan: (raw.plan ?? current.plan) as "pro" | "max",
        executable: typeof raw.executable === "string" ? raw.executable : current.executable,
      };
      if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
        throw new SettingsActionError("Claude Code 设置无效。", 400);
      }
      if (raw.plan !== undefined && raw.plan !== "pro" && raw.plan !== "max") {
        throw new SettingsActionError("Claude Code 设置无效。", 400);
      }
      if (raw.executable !== undefined && typeof raw.executable !== "string") {
        throw new SettingsActionError("Claude Code 设置无效。", 400);
      }
      const saved = await updateClaudeSettings(ctx, ctx.runtime.settings.get().revision, nextClaude);
      return {
        changed: JSON.stringify(saved.settings.settings.claude) !== JSON.stringify(current) ? [labelOf("claude")] : [],
        details: [`Claude 订阅：${nextClaude.enabled ? "已启用" : "未启用"}（${nextClaude.plan}）`],
        effectiveNote: "已立即生效。",
        testResult: saved.status.found
          ? (saved.status.loggedIn ? "本机 Claude Code 已登录可用。" : "已找到 Claude Code，但尚未登录。")
          : "未在本机找到 Claude Code。",
      };
    }

    const id = typeof changes.id === "string" ? changes.id.trim().toLowerCase() : "";
    if (!id) throw new SettingsActionError("请指定服务商 id（如 my-proxy 或 deepseek）。", 400);
    const forbiddenHeaderPath = findProviderHeaderField(changes);
    if (forbiddenHeaderPath) {
      throw new SettingsActionError(
        `敏感请求头字段（${forbiddenHeaderPath}）不能通过 update_settings 传入，请在「设置 → 服务商」页面操作。`,
        400,
      );
    }
    const existing = ctx.runtime.settings.settings.providers.find((p) => p.id === id);
    const merged = existing
      ? { ...existing, ...changes, id }
      : { ...changes };
    delete (merged as Record<string, unknown>).claude;
    const existed = Boolean(existing);
    const view = await updateProviderSetting(ctx, id, merged, { probeConversation: options?.probeConversation });
    const saved = view.providers.find((p) => p.id === id);
    let testResult: string | undefined;
    if (saved) {
      if (saved.keyConfigured || saved.oauth?.loggedIn) {
        try {
          if (saved.kind === "custom") {
            if (isListableProviderApi(saved.api)) {
              const discovered = await ctx.runtime.providers.discover({ id: saved.id, api: saved.api, baseUrl: saved.baseUrl });
              testResult = `连通测试通过（接口返回 ${discovered.models.length} 个模型）。`;
            } else {
              testResult = "该协议不支持自动拉取模型列表，已跳过连通测试。";
            }
          } else {
            await ctx.runtime.providers.testConnection({ kind: "builtin", id: saved.id });
            testResult = "连通测试通过。";
          }
        } catch (error) {
          testResult = `连通测试未通过：${sanitizeErrorSummary(error, { fallback: "连接失败。" })}`;
        }
      } else {
        testResult = `尚未填写 API Key，请使用 request_secret(area="providers", field="key:${saved.id}", reason="...") 请用户填写。`;
      }
    }
    return {
      changed: [t("服务商「{name}」", { name: saved?.kind === "custom" ? saved.name : id })],
      details: [`${existed ? "已更新" : "已添加"}服务商 ${id}`],
      effectiveNote: "已立即生效。",
      testResult,
    };
  },
};

const MODELS_AREA: SettingsArea = {
  id: "models",
  name: "模型",
  summary: "默认对话/任务/后台功能模型、可用模型名单与思考档设置。",
  where: "设置 → 模型",
  editable: true,
  settingsKeys: ["models"],
  fields: [
    { name: "conversation", label: "默认对话模型", type: "object", description: "{ ref: \"provider/modelId\", thinking: \"off|minimal|low|medium|high|xhigh\" }" },
    { name: "work", label: "默认任务模型", type: "object", description: "{ ref: \"provider/modelId\", thinking: \"off|minimal|low|medium|high|xhigh\" }" },
    {
      name: "background",
      label: "后台功能模型",
      type: "object",
      description:
        "对象 { assist?（辅助：推荐提问、首页推荐、话题自动起名、头像标志物、头像构思；默认跟随对话模型）, feed?（动态：动态生成与挑选判断；默认跟随任务执行模型）, upkeep?（整理：长对话压缩摘要、修复卡片；默认跟随当前会话模型）, proactive?（主动联系：定期巡检各处状态并主动联系；默认跟随对话模型） }；每项为 { ref: \"\" | \"provider/modelId\", thinking?: \"off|minimal|low|medium|high|xhigh|max\" }，ref 留空或传 null 表示恢复默认跟随",
    },
    { name: "vision", label: "视图模型", type: "object", description: "可选 { ref: \"provider/modelId\", thinking?: \"off|minimal|low|medium|high|xhigh|max\" }；主模型（对话或任务）不支持图片输入时，先把图片交给视图模型转成文字描述；ref 留空或传 null 表示关闭（不启用）" },
    { name: "suggest", label: "推荐提问模型（旧字段）", type: "object", description: "旧字段，等同于 background.assist（辅助模型）；推荐改用 background" },
    { name: "thinkingChoice", label: "任务思考档选择", type: "enum", description: "auto（按任务选择）或 fixed（固定默认档）", options: ["auto", "fixed"] },
    { name: "compaction", label: "压缩方式", type: "enum", description: "smart（智能压缩：提前压缩长对话，先精简旧工具结果，用整理模型写摘要，闲置时自动整理）或 basic（基础压缩：上下文快满时才压缩，保留最近对话，用内置写法写摘要，不提前精简也不闲置整理）；改动对所有会话立即生效", options: ["smart", "basic"] },
    { name: "roster", label: "可用模型名单", type: "array", description: "数组 [{ ref, note?, thinking?, scores?, scoresConfirmed? }]" },
    { name: "thinking", label: "自定义思考档", type: "object", description: "对象 { \"provider/modelId\": { off?: ..., low?: ..., ... } | null }，值为 null 表示恢复默认" },
  ],
  read: async (ctx) => {
    const models = await ctx.runtime.models.get();
    const current = ctx.runtime.settings.settings.models;
    return {
      values: {
        conversation: current.conversation,
        work: current.work,
        background: {
          assist: savedBackgroundModel(current, "assist") ?? { ref: "", thinking: "off" },
          feed: savedBackgroundModel(current, "feed") ?? { ref: "", thinking: "off" },
          upkeep: savedBackgroundModel(current, "upkeep") ?? { ref: "", thinking: "off" },
          proactive: savedBackgroundModel(current, "proactive") ?? { ref: "", thinking: "off" },
        },
        vision: current.vision ?? { ref: "", thinking: "off" },
        thinkingChoice: current.thinkingChoice ?? "auto",
        compaction: current.compaction ?? "smart",
        roster: current.roster,
        ...(current.thinking ? { thinking: current.thinking } : {}),
      },
      dynamicOptions: {
        availableModels: models.map((m) => `${m.ref}（${m.name}，支持思考档：${m.thinkingLevels.join("/")}）`),
        thinkingLevels: [...THINKING_LEVELS],
      },
    };
  },
  update: async (ctx, changes, options) => {
    checkAllowedKeys(MODELS_AREA, changes);
    const current = ctx.runtime.settings.settings.models;
    const changed: string[] = [];
    const details: string[] = [];

    // thinking 单独允许 null（恢复某个模型默认思考档）
    const thinkingPatch = changes.thinking;
    const rest: Record<string, unknown> = { ...changes };
    delete rest.thinking;

    if (Object.keys(rest).length > 0) {
      const modelPatch: NonNullable<SettingsPatch["models"]> = {};
      if ("conversation" in rest) modelPatch.conversation = rest.conversation as typeof current.conversation;
      if ("work" in rest) modelPatch.work = rest.work as typeof current.work;
      if ("background" in rest) modelPatch.background = rest.background as typeof current.background;
      if ("vision" in rest) modelPatch.vision = rest.vision as typeof current.vision;
      if ("suggest" in rest) modelPatch.suggest = rest.suggest as typeof current.suggest;
      if ("thinkingChoice" in rest) modelPatch.thinkingChoice = rest.thinkingChoice as typeof current.thinkingChoice;
      if ("compaction" in rest) modelPatch.compaction = rest.compaction as typeof current.compaction;
      if ("roster" in rest) modelPatch.roster = rest.roster as typeof current.roster;
      const next = await applySettingsPatch(
        ctx,
        ctx.runtime.settings.get().revision,
        { models: modelPatch },
        { probeConversation: options?.probeConversation },
      );
      const after = next.settings.models;
      if ("conversation" in modelPatch && JSON.stringify(after.conversation) !== JSON.stringify(current.conversation)) {
        changed.push(labelOf("conversation"));
        details.push(`默认对话模型：${current.conversation.ref}（${current.conversation.thinking}） → ${after.conversation.ref}（${after.conversation.thinking}）`);
      }
      if ("work" in modelPatch && JSON.stringify(after.work) !== JSON.stringify(current.work)) {
        changed.push(labelOf("work"));
        details.push(`默认任务模型：${current.work.ref}（${current.work.thinking}） → ${after.work.ref}（${after.work.thinking}）`);
      }
      if ("background" in modelPatch || "suggest" in modelPatch) {
        for (const category of BACKGROUND_MODEL_CATEGORIES) {
          const prevPick = savedBackgroundModel(current, category);
          const nextPick = savedBackgroundModel(after, category);
          if (JSON.stringify(nextPick ?? null) === JSON.stringify(prevPick ?? null)) continue;
          const label = `${BACKGROUND_MODEL_LABELS[category]}模型`;
          const role = BACKGROUND_MODEL_FALLBACK[category];
          const fallbackText =
            role === "work" ? "跟随任务执行模型" : role === "session" ? "跟随当前会话模型" : "跟随对话模型";
          const afterText = nextPick
            ? category === "assist"
              ? nextPick.ref
              : `${nextPick.ref}（${nextPick.thinking}）`
            : fallbackText;
          changed.push(label);
          details.push(`${label}：${afterText}`);
        }
      }
      if ("vision" in modelPatch && (after.vision?.ref ?? "") !== (current.vision?.ref ?? "")) {
        changed.push(labelOf("vision"));
        details.push(`视图模型：${after.vision?.ref || "关闭"}`);
      }
      if ("thinkingChoice" in modelPatch && after.thinkingChoice !== current.thinkingChoice) {
        changed.push(labelOf("thinkingChoice"));
        details.push(`任务思考档：${after.thinkingChoice}`);
      }
      if ("compaction" in modelPatch && (after.compaction ?? "smart") !== (current.compaction ?? "smart")) {
        changed.push(labelOf("compaction"));
        details.push(`压缩方式：${after.compaction === "basic" ? "基础压缩" : "智能压缩"}`);
      }
      if ("roster" in modelPatch && JSON.stringify(after.roster) !== JSON.stringify(current.roster)) {
        changed.push(labelOf("roster"));
        details.push(`可用模型名单共 ${after.roster.length} 个`);
      }
    }

    if (thinkingPatch !== undefined) {
      const map = assertObject(thinkingPatch, "自定义思考档");
      for (const [ref, levels] of Object.entries(map)) {
        await updateModelThinking(ctx, ref, levels);
      }
      changed.push(labelOf("thinking"));
      details.push(`已更新自定义思考档：${Object.keys(map).join("、")}`);
    }

    return {
      changed,
      details,
      effectiveNote: "已立即生效，新会话或下轮对话起使用新配置。",
    };
  },
};

const MEMORY_AREA: SettingsArea = {
  id: "memory",
  name: "记忆",
  summary: "全局长期记忆提供者与 Kioku / Lore 服务连接配置。",
  where: "设置 → 记忆",
  editable: true,
  fields: [
    { name: "provider", label: "记忆提供者", type: "enum", description: "local（本地记忆）、kioku、lore 或 off（关闭）", options: ["local", "kioku", "lore", "off"] },
    { name: "kioku", label: "Kioku 连接", type: "object", description: "设置 Kioku 地址：{ baseUrl }" },
    { name: "lore", label: "Lore 连接", type: "object", description: "设置 Lore 地址：{ baseUrl }" },
  ],
  secrets: [
    { field: "kioku.apiKey", label: "Kioku API Key", description: "Kioku 服务的 API Key" },
    { field: "lore.token", label: "Lore Token", description: "Lore 服务的访问令牌" },
  ],
  read: async (ctx) => {
    const config = ctx.runtime.settings.memory();
    return {
      values: {
        provider: config.provider,
        kioku: {
          configured: config.kioku.configured,
          baseUrl: config.kioku.baseUrl,
          deployed: config.kioku.deployed,
          keyConfigured: config.kioku.keyConfigured,
        },
        lore: {
          configured: config.lore.configured,
          baseUrl: config.lore.baseUrl,
          tokenConfigured: config.lore.tokenConfigured,
        },
      },
      secrets: [
        { field: "kioku.apiKey", label: "Kioku API Key", configured: config.kioku.keyConfigured, description: "Kioku 服务的 API Key" },
        { field: "lore.token", label: "Lore Token", configured: config.lore.tokenConfigured, description: "Lore 服务的访问令牌" },
      ],
    };
  },
  update: async (ctx, changes) => {
    checkAllowedKeys(MEMORY_AREA, changes);
    const before = ctx.runtime.settings.memory();
    const changed: string[] = [];
    const details: string[] = [];
    let testResult: string | undefined;

    if ("kioku" in changes) {
      const kioku = assertObject(changes.kioku, "Kioku 连接");
      if ("apiKey" in kioku) {
        throw new SettingsActionError("密钥类字段 apiKey 不能写进 update_settings：请使用 request_secret(area=\"memory\", field=\"kioku.apiKey\", reason=\"...\")。", 400);
      }
      if (typeof kioku.baseUrl !== "string") throw new SettingsActionError("Kioku 地址必须填字符串。", 400);
      saveKiokuConnection(ctx.home, { baseUrl: kioku.baseUrl });
      ctx.runtime.memory.onConfigChanged();
      ctx.releaseSessions();
      emitSettingsChanged(ctx);
      changed.push(labelOf("kioku"));
      details.push(`Kioku 地址：${kioku.baseUrl}`);
      const conn = kiokuConnection(ctx.home);
      if (conn.configured) {
        const probe = await new KiokuService({ home: ctx.home }).probe({});
        testResult = probe.ok ? `Kioku 连接成功（${probe.baseUrl}）。` : `Kioku 连接测试未通过：${probe.reason}${probe.detail ? `（${probe.detail}）` : ""}`;
      } else {
        testResult = "Kioku 尚未填写 API Key，可用 request_secret(area=\"memory\", field=\"kioku.apiKey\", reason=\"...\") 请用户填写。";
      }
    }

    if ("lore" in changes) {
      const lore = assertObject(changes.lore, "Lore 连接");
      if ("token" in lore || "apiToken" in lore) {
        throw new SettingsActionError("密钥类字段 token 不能写进 update_settings：请使用 request_secret(area=\"memory\", field=\"lore.token\", reason=\"...\")。", 400);
      }
      if (typeof lore.baseUrl !== "string") throw new SettingsActionError("Lore 地址必须填字符串。", 400);
      saveLoreConnection(ctx.home, { baseUrl: lore.baseUrl });
      ctx.runtime.memory.onConfigChanged();
      ctx.releaseSessions();
      emitSettingsChanged(ctx);
      changed.push(labelOf("lore"));
      details.push(`Lore 地址：${lore.baseUrl}`);
      const conn = loreConnection(ctx.home);
      if (conn.configured) {
        const probe = await testLoreConnection(ctx.home, {});
        testResult = probe.ok ? `Lore 连接成功（${probe.baseUrl}）。` : `Lore 连接测试未通过：${probe.reason}`;
      } else {
        testResult = "Lore 尚未填写 Token，可用 request_secret(area=\"memory\", field=\"lore.token\", reason=\"...\") 请用户填写。";
      }
    }

    if ("provider" in changes) {
      const next = updateMemoryProviderSetting(ctx, ctx.runtime.settings.get().revision, changes.provider);
      if (next.provider !== before.provider) {
        changed.push(labelOf("provider"));
        details.push(`记忆提供者：${before.provider} → ${next.provider}`);
      }
    }

    return {
      changed,
      details,
      effectiveNote: "已立即生效，新会话按新记忆提供者启动。",
      ...(testResult ? { testResult } : {}),
    };
  },
};

const IMAGE_AREA: SettingsArea = {
  id: "image",
  name: "图像生成",
  summary: "图像生成开关、OpenAI 兼容接口地址、模型和默认尺寸。",
  where: "设置 → 图像生成",
  editable: true,
  settingsKeys: ["image"],
  fields: [
    { name: "source", label: "服务来源", type: "enum", description: "off（关闭）或 openai（OpenAI 兼容接口）", options: ["off", "openai"] },
    { name: "baseUrl", label: "服务地址", type: "string", description: "OpenAI 兼容接口地址，如 http://127.0.0.1:8080/v1" },
    { name: "model", label: "模型名称", type: "string", description: "图像模型名称，如 gpt-image-1" },
    { name: "size", label: "默认尺寸", type: "string", description: "可选，如 1024x1024、1536x1024、1024x1536、512x512，空串表示由接口决定" },
  ],
  secrets: [
    { field: "apiKey", label: "图像生成 API Key", description: "OpenAI 兼容生图接口的 API Key" },
  ],
  read: async (ctx) => {
    const img = ctx.runtime.settings.settings.image;
    const configured = Boolean(imageKey(ctx.home));
    return {
      values: { ...img, keyConfigured: configured, ...(img.source === "given" ? { given: "服务方已提供图像生成，无需配置；填了自己的就用自己的。" } : {}) },
      secrets: [{ field: "apiKey", label: "图像生成 API Key", configured, description: "OpenAI 兼容生图接口的 API Key" }],
    };
  },
  update: async (ctx, changes) => {
    checkAllowedKeys(IMAGE_AREA, changes);
    const current = ctx.runtime.settings.settings.image;
    const nextInput = {
      ...(current.source === "openai" ? current : { source: "off" }),
      ...changes,
    };
    const saved = updateImageSettings(ctx, ctx.runtime.settings.get().revision, nextInput);
    const after = saved.settings.settings.image;
    let testResult: string | undefined;
    if (after.source === "openai") {
      if (saved.keyConfigured) {
        const res = await testImageSettings(ctx, {});
        testResult = res.ok ? "生图连通测试通过。" : `生图连通测试未通过：${res.error}`;
      } else {
        testResult = "尚未填写图像生成 API Key，可用 request_secret(area=\"image\", field=\"apiKey\", reason=\"...\") 请用户填写。";
      }
    }
    return {
      changed: JSON.stringify(after) !== JSON.stringify(current) ? ["图像生成"] : [],
      details: [after.source === "off" ? "图像生成：关闭" : after.source === "given" ? "图像生成：使用服务方提供的" : `图像生成：${after.baseUrl}（模型 ${after.model}${after.size ? `，尺寸 ${after.size}` : ""}）`],
      effectiveNote: "已立即生效。",
      ...(testResult ? { testResult } : {}),
    };
  },
  test: async (ctx) => {
    const res = await testImageSettings(ctx, {});
    return res.ok ? "生图连通测试通过。" : `生图连通测试未通过：${res.error}`;
  },
};

const KNOWLEDGE_AREA: SettingsArea = {
  id: "knowledge",
  name: "知识库",
  summary: "知识库向量模型开关、OpenAI 兼容接口地址与模型。",
  where: "设置 → 知识库",
  editable: true,
  settingsKeys: ["knowledge"],
  fields: [
    { name: "source", label: "服务来源", type: "enum", description: "off（仅关键词查找）或 openai（OpenAI 兼容向量模型）", options: ["off", "openai"] },
    { name: "baseUrl", label: "服务地址", type: "string", description: "向量模型服务地址，如 http://127.0.0.1:8080/v1" },
    { name: "model", label: "模型名称", type: "string", description: "向量模型名称，如 text-embedding-3-small" },
  ],
  secrets: [
    { field: "apiKey", label: "向量模型 API Key", description: "向量模型接口的 API Key" },
  ],
  read: async (ctx) => {
    const emb = ctx.runtime.settings.settings.knowledge?.embedding ?? { source: "off" };
    const configured = Boolean(embeddingKey(ctx.home));
    return {
      values: { source: emb.source, ...(emb.source === "openai" ? { baseUrl: emb.baseUrl, model: emb.model } : {}), keyConfigured: configured, ...(emb.source === "given" ? { given: "服务方已提供语义检索，无需配置；填了自己的就用自己的。" } : {}) },
      secrets: [{ field: "apiKey", label: "向量模型 API Key", configured, description: "向量模型接口的 API Key" }],
    };
  },
  update: async (ctx, changes) => {
    checkAllowedKeys(KNOWLEDGE_AREA, changes);
    const current = ctx.runtime.settings.settings.knowledge?.embedding ?? { source: "off" };
    const nextInput = {
      ...(current.source === "openai" ? current : { source: "off" }),
      ...changes,
    };
    const saved = await updateEmbeddingSettings(ctx, ctx.runtime.settings.get().revision, nextInput);
    const after = saved.settings.settings.knowledge?.embedding ?? { source: "off" };
    let testResult: string | undefined;
    if (after.source === "openai") {
      if (saved.keyConfigured) {
        const res = await testEmbeddingSettings(ctx, {});
        testResult = res.ok ? `向量接口连通测试通过（${res.dims} 维）。` : `向量接口连通测试未通过：${res.error}`;
      } else {
        testResult = "尚未填写向量模型 API Key，可用 request_secret(area=\"knowledge\", field=\"apiKey\", reason=\"...\") 请用户填写。";
      }
    }
    return {
      changed: JSON.stringify(after) !== JSON.stringify(current) ? ["知识库向量模型"] : [],
      details: [after.source === "off" ? "向量模型：关闭（仅关键词查找）" : after.source === "given" ? "向量模型：使用服务方提供的" : `向量模型：${after.baseUrl}（${after.model}）`],
      effectiveNote: "已立即生效，知识库索引将按新配置更新。",
      ...(testResult ? { testResult } : {}),
    };
  },
  test: async (ctx) => {
    const res = await testEmbeddingSettings(ctx, {});
    return res.ok ? `向量接口连通测试通过（${res.dims} 维）。` : `向量接口连通测试未通过：${res.error}`;
  },
};

const SEARCH_AREA: SettingsArea = {
  id: "search",
  name: "联网搜索",
  summary: "联网搜索服务商启用状态、使用顺序与服务地址。",
  where: "设置 → 联网搜索",
  editable: true,
  settingsKeys: ["search"],
  fields: [
    {
      name: "providers",
      label: "联网搜索服务商",
      type: "array",
      description: `服务商数组，按优先级排序；每项为 { name (${SEARCH_PROVIDERS.join("|")} 或 custom:<自定义标识>), enabled, baseUrl?, providerId?, model?, label?, method? (GET|POST), body?, apiKeyHeader?, apiKeyPrefix?, responsePath?, titlePath?, urlPath?, snippetPath? }`,
      options: [...SEARCH_PROVIDERS],
    },
  ],
  secrets: [
    {
      field: "key:<providerName>",
      label: "搜索服务商 API Key",
      description: `填写某个搜索服务商的 API Key（把 <providerName> 换成 ${KEYED_SEARCH_PROVIDERS.join(" / ")}）`,
      prefix: true,
    },
  ],
  read: async (ctx) => {
    const keys = readSecrets(ctx.home);
    const modelProviders = ctx.runtime.settings.settings.providers;
    const list = ctx.runtime.settings.settings.search.map((p) => (
      p.name === "openai"
        ? { ...p, ...inspectOpenAISearchStatus(p, modelProviders, keys) }
        : { ...p, keyConfigured: Boolean(keys[`search:${p.name}`]) }
    ));
    const customSecrets = ctx.runtime.settings.settings.search
      .filter((p) => isCustomSearchProvider(p.name))
      .map((p) => ({
        field: `key:${p.name}`,
        label: `联网搜索「${p.label || p.name}」API Key`,
        configured: Boolean(keys[`search:${p.name}`]),
        description: `使用 request_secret(area="search", field="key:${p.name}", reason="...") 请用户填写`,
      }));
    return {
      values: { providers: list, ...(givenSearch(ctx.home) ? { given: "服务方提供了联网搜索，无需配置：一家都没启用时用它；启用了自己的先用自己的，都失败时再用它。" } : {}) },
      // webrouter 不用 Key，不列出它的密钥字段。
      secrets: [
        ...KEYED_SEARCH_PROVIDERS.map((name) => ({
          field: `key:${name}`,
          label: `联网搜索「${name}」API Key`,
          configured: Boolean(keys[`search:${name}`]),
          description: `使用 request_secret(area="search", field="key:${name}", reason="...") 请用户填写`,
        })),
        ...customSecrets,
      ],
    };
  },
  update: async (ctx, changes) => {
    checkAllowedKeys(SEARCH_AREA, changes);
    if (!("providers" in changes)) throw new SettingsActionError("请提供 providers 数组。", 400);
    const before = ctx.runtime.settings.settings.search;
    const saved = updateSearchSettings(ctx, ctx.runtime.settings.get().revision, changes.providers);
    const after = saved.settings.search;
    const enabled = after.filter((p) => p.enabled);
    const tests: string[] = [];
    for (const p of enabled) {
      const prev = before.find((item) => item.name === p.name);
      if (JSON.stringify(p) !== JSON.stringify(prev)) {
        const res = await testSearchProvider(ctx, { name: p.name });
        tests.push(res.ok ? `${p.name} 搜索测试通过（返回 ${res.count} 条）` : `${p.name} 搜索测试未通过：${res.error}`);
      }
    }
    return {
      changed: JSON.stringify(after) !== JSON.stringify(before) ? [labelOf("providers")] : [],
      details: [`已启用联网搜索：${enabled.length ? enabled.map((p) => p.name).join("、") : "无"}`],
      effectiveNote: "已立即生效。",
      ...(tests.length ? { testResult: tests.join("；") } : {}),
    };
  },
};

const SKILLS_AREA: SettingsArea = {
  id: "skills",
  name: "技能",
  summary: "停用或重新启用通用技能。",
  where: "设置 → 技能",
  editable: true,
  settingsKeys: ["skills"],
  fields: [
    { name: "disabled", label: "停用的技能", type: "array", description: "停用技能列表，每项写成 \"<source>:<name>\"（如 \"hob:daily-brief\"）" },
  ],
  read: async (ctx) => {
    const disabled = ctx.runtime.settings.settings.skills?.disabled ?? [];
    const memory = ctx.runtime.settings.memory();
    const cap = ctx.runtime.memory.activeSkillsCapability(memory.provider);
    const externalPaths = cap ? cap.getCachedPaths(ctx.runtime.pi) : [];
    const list = skillViews(ctx.home, disabled, externalPaths, ctx.runtime.userHome, cap?.sourceTag ?? "lore");
    return {
      values: {
        disabled,
        skills: list.map((s) => ({ key: `${s.source}:${s.name}`, title: s.title || s.name, enabled: s.enabled })),
      },
      dynamicOptions: {
        disabled: list.map((s) => `${s.source}:${s.name}`),
      },
    };
  },
  update: async (ctx, changes) => {
    checkAllowedKeys(SKILLS_AREA, changes);
    if (!("disabled" in changes) || !Array.isArray(changes.disabled) || !changes.disabled.every((item) => typeof item === "string")) {
      throw new SettingsActionError("disabled 必须是字符串数组，格式为 <source>:<name>。", 400);
    }
    const before = ctx.runtime.settings.settings.skills?.disabled ?? [];
    const next = await applySettingsPatch(ctx, ctx.runtime.settings.get().revision, { skills: { disabled: changes.disabled } });
    const after = next.settings.skills?.disabled ?? [];
    if (JSON.stringify(after) !== JSON.stringify(before)) {
      ctx.runtime.bus.emit({ type: "skills", assistantId: "hob" });
    }
    return {
      changed: JSON.stringify(after) !== JSON.stringify(before) ? [labelOf("disabled")] : [],
      details: [`已停用技能 ${after.length} 个`],
      effectiveNote: "已立即生效。",
    };
  },
};

const DESKTOP_AREA: SettingsArea = {
  id: "desktop",
  name: "云桌面",
  summary: "云桌面服务开关、服务地址、默认出口代理与每屏可选出口代理预设。",
  where: "设置 → 云桌面",
  editable: true,
  settingsKeys: ["desktop"],
  fields: [
    { name: "enabled", label: "启用状态", type: "boolean", description: "是否启用云桌面" },
    { name: "url", label: "云桌面地址", type: "string", description: "不含路径的 http:// 或 https:// 地址" },
    {
      name: "defaultProxyPresetId",
      label: "默认出口代理",
      type: "string",
      description: "主屏、共享登录屏和未显式选择直连的独立屏跟随的代理预设 ID；留空表示直连，引用不存在或缺少凭据时启动会拒绝",
    },
    {
      name: "proxyPresets",
      label: "出口代理预设",
      type: "array",
      description: "命名出口代理预设列表：{ id, name, protocol (http|https|socks5), host, port, hasAuth?, defaultTimezone?, defaultLang? }；严禁在此写用户名或密码，带认证预设保存后用 request_secret(area=\"desktop\", field=\"proxy:<id>\") 请用户填写凭据",
    },
  ],
  secrets: [
    { field: "token", label: "云桌面访问令牌", description: "云桌面服务的访问令牌" },
    { field: "proxy:<presetId>", label: "出口代理预设凭据", description: "填写指定出口代理预设的用户名与密码（把 <presetId> 换成预设 id，如 proxy:jp-exit）", prefix: true },
  ],
  read: async (ctx) => {
    const view = ctx.runtime.desktop.clientView();
    const presets = view.proxyPresets ?? [];
    return {
      values: view,
      secrets: [
        { field: "token", label: "云桌面访问令牌", configured: view.tokenConfigured, description: "云桌面服务的访问令牌" },
        ...presets.map((preset) => ({
          field: `proxy:${preset.id}`,
          label: `出口代理「${preset.name}」凭据`,
          configured: preset.credentialsConfigured,
          description: `使用 request_secret(area="desktop", field="proxy:${preset.id}", reason="...") 请用户填写代理用户名与密码`,
        })),
      ],
    };
  },
  update: async (ctx, changes) => {
    checkAllowedKeys(DESKTOP_AREA, changes);
    const before = ctx.runtime.desktop.clientView();
    const changed: string[] = [];
    const details: string[] = [];
    const notes: string[] = [];

    const wantsConnChange = "url" in changes || "enabled" in changes || "defaultProxyPresetId" in changes;
    let savedConn = before;
    if (wantsConnChange) {
      const url = "url" in changes ? changes.url : before.url;
      const enabled = "enabled" in changes ? changes.enabled : before.enabled;
      if (typeof url !== "string" || typeof enabled !== "boolean") {
        throw new SettingsActionError("云桌面配置无效。", 400);
      }
      const defaultProxyPresetId = "defaultProxyPresetId" in changes
        ? (changes.defaultProxyPresetId === null || changes.defaultProxyPresetId === "" ? null : changes.defaultProxyPresetId)
        : before.defaultProxyPresetId ?? null;
      if (defaultProxyPresetId !== null && typeof defaultProxyPresetId !== "string") {
        throw new SettingsActionError("默认出口代理须为预设 ID 或 null。", 400);
      }
      savedConn = updateDesktopSettings(ctx, {
        revision: ctx.runtime.settings.get().revision,
        url,
        enabled,
        defaultProxyPresetId,
      });
      if (savedConn.enabled !== before.enabled) changed.push(labelOf("enabled"));
      if (savedConn.url !== before.url) changed.push(labelOf("url"));
      if (savedConn.defaultProxyPresetId !== before.defaultProxyPresetId) changed.push(labelOf("defaultProxyPresetId"));
      details.push(`云桌面：${savedConn.enabled ? "已启用" : "未启用"}（${savedConn.url || "未填地址"}）`);
      details.push(`云桌面默认出口代理：${savedConn.defaultProxyPresetId ?? "直连"}`);
    }

    if ("proxyPresets" in changes) {
      const beforeJson = JSON.stringify(ctx.runtime.desktop.proxyPresets());
      const res = updateDesktopProxyPresets(ctx, ctx.runtime.settings.get().revision, changes.proxyPresets);
      const afterJson = JSON.stringify(ctx.runtime.desktop.proxyPresets());
      if (beforeJson !== afterJson) changed.push(labelOf("proxyPresets"));
      details.push(`出口代理预设：共 ${res.proxyPresets.length} 个`);
      const missingAuth = res.proxyPresets.filter((p) => p.hasAuth && !p.credentialsConfigured);
      if (missingAuth.length) {
        notes.push(
          ...missingAuth.map(
            (p) => `预设「${p.name}」（${p.id}）需要认证且尚未填写凭据，请用 request_secret(area="desktop", field="proxy:${p.id}", reason="...") 请用户填写。`,
          ),
        );
      }
    }

    if (savedConn.defaultProxyPresetId !== before.defaultProxyPresetId) {
      notes.push(`默认出口代理已更改，空闲屏幕会重启应用新设置；正在使用的屏幕将在下次启动时生效。`);
    }

    let testResult: string | undefined;
    if (wantsConnChange && savedConn.enabled) {
      if (savedConn.tokenConfigured) {
        const res = await testDesktopConnection(ctx);
        testResult = res.ok ? `云桌面连通测试通过（版本 ${res.health.version}）。` : `云桌面连通测试未通过：${res.error}`;
      } else {
        testResult = "尚未填写云桌面令牌，可用 request_secret(area=\"desktop\", field=\"token\", reason=\"...\") 请用户填写。";
      }
    }
    const combinedTest = [testResult, ...notes].filter(Boolean).join("\n");
    return {
      changed,
      details,
      effectiveNote: "已立即生效。",
      ...(combinedTest ? { testResult: combinedTest } : {}),
    };
  },
  test: async (ctx) => {
    const res = await testDesktopConnection(ctx);
    return res.ok ? `云桌面连通测试通过（版本 ${res.health.version}）。` : `云桌面连通测试未通过：${res.error}`;
  },
};

const APPS_AREA: SettingsArea = {
  id: "apps",
  name: "应用",
  summary: "应用对外访问方式与端口（只读）。",
  where: "设置 → 应用",
  editable: false,
  fields: [],
  notes: ["应用访问方式只能在启动配置 config.json 的 apps 段或环境变量里修改，修改后需重启 Hob；界面和工具都不能改。"],
  read: async (ctx) => ({ values: ctx.runtime.apps.settings() }),
};

const WEBHOOKS_AREA: SettingsArea = {
  id: "webhooks",
  name: "Webhook",
  summary: "入站 Webhook：别的程序往固定地址发请求，Hob 让指定助手起任务或收一条消息（只读总览；具体增删改请用 show_webhook / create_webhook / update_webhook / delete_webhook）。",
  where: "设置 → Webhook",
  editable: false,
  fields: [],
  notes: ["在用户当面对话的合规轮次里，助手可用 show_webhook / create_webhook / update_webhook / delete_webhook 查看、新建、修改、换密钥、调整助手级总并发上限或删除 Webhook；外部/Webhook 触发轮次禁止读取密钥或篡改配置。这里只返回脱敏后的总览、助手总并发上限与最近投递记录，不含密钥明文。"],
  read: async (ctx) => {
    const view = ctx.runtime.webhooks.snapshot();
    return {
      values: {
        webhooks: view.webhooks,
        assistantLimits: view.assistantLimits,
        assistantPendingRuns: view.assistantPendingRuns,
        defaultAssistantMaxPendingRuns: view.defaultAssistantMaxPendingRuns,
        recentAttempts: view.attempts.slice(0, 10),
      },
    };
  },
};

const WORK_AREA: SettingsArea = {
  id: "work",
  name: "任务",
  summary: "最大并行任务数与任务/助手无响应判定时间。",
  where: "设置 → 任务",
  editable: true,
  settingsKeys: ["work"],
  fields: [
    { name: "maxJobs", label: "最大并行任务数", type: "number", description: "同时运行的最大任务数，1 到 8 的整数" },
    { name: "jobStallMinutes", label: "任务无响应判定时间", type: "number", description: "任务无响应超时判定时间（分钟，1 到 1440）" },
    { name: "routerStallMinutes", label: "助手无响应判定时间", type: "number", description: "助手回复超时判定时间（分钟，1 到 1440）" },
  ],
  read: async (ctx) => ({ values: ctx.runtime.settings.settings.work }),
  update: async (ctx, changes) => {
    checkAllowedKeys(WORK_AREA, changes);
    const before = ctx.runtime.settings.settings.work;
    const patch: NonNullable<SettingsPatch["work"]> = {};
    for (const key of ["maxJobs", "jobStallMinutes", "routerStallMinutes"] as const) {
      if (key in changes) {
        if (typeof changes[key] !== "number" || !Number.isFinite(changes[key])) {
          throw new SettingsActionError(`${labelOf(key)}必须是数字。`, 400);
        }
        patch[key] = changes[key] as number;
      }
    }
    const next = await applySettingsPatch(ctx, ctx.runtime.settings.get().revision, { work: patch });
    const after = next.settings.work;
    const changed: string[] = [];
    const details: string[] = [];
    for (const key of ["maxJobs", "jobStallMinutes", "routerStallMinutes"] as const) {
      if (key in patch && after[key] !== before[key]) {
        changed.push(labelOf(key));
        details.push(`${labelOf(key)}：${before[key]} → ${after[key]}`);
      }
    }
    return { changed, details, effectiveNote: "已立即生效。" };
  },
};

const STORAGE_AREA: SettingsArea = {
  id: "storage",
  name: "存储与备份",
  summary: "自动清理策略与定期备份配置。",
  where: "设置 → 存储与备份",
  editable: true,
  settingsKeys: ["cleanup", "backup"],
  fields: [
    {
      name: "cleanup",
      label: "自动清理",
      type: "object",
      description: `对象 { enabled?, jobWorkDays? (${CLEANUP_JOB_DAYS_MIN}-${CLEANUP_JOB_DAYS_MAX}), jobWorkMaxGb? (<= ${CLEANUP_JOB_MAX_GB_MAX}), diskFreeMinPercent? (${CLEANUP_DISK_FREE_MIN}-${CLEANUP_DISK_FREE_MAX}), jobWork?, cache?, migrationBackups? }`,
    },
    {
      name: "backup",
      label: "定期备份",
      type: "object",
      description: `对象 { enabled?, time? ("HH:MM"), encrypt?, categories? (${BACKUP_CATEGORIES.join("|")}), includeAssistantWork?, includeJobWork?, targetType? (local|sftp|s3|webdav), local?, sftp?, s3?, webdav?, retention? }`,
    },
  ],
  secrets: [
    { field: "backup.password", label: "备份加密口令", description: "备份包加密口令" },
    { field: "backup.sshPassword", label: "SFTP SSH 密码", description: "SFTP 备份目标的 SSH 密码" },
    { field: "backup.sshKey", label: "SFTP SSH 私钥", description: "SFTP 备份目标的 SSH 私钥" },
    { field: "backup.s3AccessKey", label: "S3 Access Key", description: "S3 兼容存储的 Access Key" },
    { field: "backup.s3SecretKey", label: "S3 Secret Key", description: "S3 兼容存储的 Secret Key" },
    { field: "backup.webdavPassword", label: "WebDAV 密码", description: "WebDAV 备份目标的密码" },
  ],
  read: async (ctx) => {
    const cleanup = cleanupSettings(ctx.runtime.settings.settings);
    const backup = ctx.runtime.backup.view();
    return {
      values: {
        cleanup,
        backup: backup.settings,
        backupStatus: backup.status,
        secretsConfigured: backup.secretsConfigured,
      },
      secrets: [
        { field: "backup.password", label: "备份加密口令", configured: backup.secretsConfigured.password, description: "备份包加密口令" },
        { field: "backup.sshPassword", label: "SFTP SSH 密码", configured: backup.secretsConfigured.sshPassword, description: "SFTP 密码" },
        { field: "backup.sshKey", label: "SFTP SSH 私钥", configured: backup.secretsConfigured.sshKey, description: "SFTP 私钥" },
        { field: "backup.s3AccessKey", label: "S3 Access Key", configured: backup.secretsConfigured.s3AccessKey, description: "S3 Access Key" },
        { field: "backup.s3SecretKey", label: "S3 Secret Key", configured: backup.secretsConfigured.s3SecretKey, description: "S3 Secret Key" },
        { field: "backup.webdavPassword", label: "WebDAV 密码", configured: backup.secretsConfigured.webdavPassword, description: "WebDAV 密码" },
      ],
    };
  },
  update: async (ctx, changes) => {
    checkAllowedKeys(STORAGE_AREA, changes);
    const changed: string[] = [];
    const details: string[] = [];
    let testResult: string | undefined;

    if ("cleanup" in changes) {
      const raw = assertObject(changes.cleanup, "自动清理");
      const before = cleanupSettings(ctx.runtime.settings.settings);
      const next = await applySettingsPatch(ctx, ctx.runtime.settings.get().revision, { cleanup: raw as unknown as Settings["cleanup"] });
      const after = cleanupSettings(next.settings);
      if (JSON.stringify(after) !== JSON.stringify(before)) {
        changed.push(labelOf("cleanup"));
        details.push(`自动清理：${after.enabled ? "已开启" : "已关闭"}`);
      }
    }

    if ("backup" in changes) {
      const raw = assertObject(changes.backup, "定期备份");
      if ("secrets" in raw || "clearSecrets" in raw || "password" in raw) {
        throw new SettingsActionError("备份口令或密钥不能写进 update_settings：请使用 request_secret(area=\"storage\", field=\"backup.password\" 等, reason=\"...\")。", 400);
      }
      const before = ctx.runtime.backup.view().settings;
      const merged: BackupSettings = {
        ...before,
        ...raw,
        ...(raw.local ? { local: { ...before.local, ...assertObject(raw.local, "local") } } : {}),
        ...(raw.sftp ? { sftp: { ...before.sftp, ...assertObject(raw.sftp, "sftp") } } : {}),
        ...(raw.s3 ? { s3: { ...before.s3, ...assertObject(raw.s3, "s3") } } : {}),
        ...(raw.webdav ? { webdav: { ...before.webdav, ...assertObject(raw.webdav, "webdav") } } : {}),
        ...(raw.retention ? { retention: { ...before.retention, ...assertObject(raw.retention, "retention") } } : {}),
      } as BackupSettings;
      if (merged.time !== undefined && !isBackupClockTime(merged.time)) {
        throw new SettingsActionError("备份时间须写成 HH:MM（24 小时制），例如 04:00。", 400);
      }
      if (
        !isBackupRetentionCount(merged.retention.keepDaily)
        || !isBackupRetentionCount(merged.retention.keepWeekly)
        || !isBackupRetentionCount(merged.retention.keepMonthly)
      ) {
        throw new SettingsActionError("保留份数须为 0–365 的整数。", 400);
      }
      const saved = updateBackupSettings(ctx, { revision: ctx.runtime.settings.get().revision, backup: merged });
      if (JSON.stringify(saved.settings) !== JSON.stringify(before)) {
        changed.push(labelOf("backup"));
        details.push(`定期备份：${saved.settings.enabled ? `已启用（${saved.settings.time}，${saved.settings.targetType}）` : "已暂停"}`);
      }
      const test = await testBackupConnection(ctx);
      testResult = test.ok ? "备份目标连接测试通过。" : `备份目标连接测试未通过：${test.error}`;
    }

    return {
      changed,
      details,
      effectiveNote: "已立即生效。",
      ...(testResult ? { testResult } : {}),
    };
  },
  test: async (ctx) => {
    const res = await testBackupConnection(ctx);
    return res.ok ? "备份目标连接测试通过。" : `备份目标连接测试未通过：${res.error}`;
  },
};

const USAGE_AREA: SettingsArea = {
  id: "usage",
  name: "消耗",
  summary: "各模型每百万 token 的自定义单价。",
  where: "设置 → 消耗",
  editable: true,
  settingsKeys: ["usage"],
  fields: [
    { name: "prices", label: "模型自定义单价", type: "object", description: "对象 { \"<modelId>\": { input, output, cacheRead, cacheWrite } | null }；值为 null 表示恢复默认单价" },
  ],
  read: async (ctx) => ({
    values: {
      prices: ctx.runtime.settings.settings.usage?.prices ?? {},
    },
  }),
  update: async (ctx, changes) => {
    checkAllowedKeys(USAGE_AREA, changes);
    const prices = assertObject(changes.prices, "模型自定义单价");
    const entries = Object.entries(prices);
    if (!entries.length) throw new SettingsActionError("请提供至少一个模型的单价设置。", 400);
    for (const [model, price] of entries) {
      await updateUsagePrice(ctx, ctx.runtime.settings.get().revision, model, price as TokenPrice | null);
    }
    return {
      changed: [labelOf("prices")],
      details: [`已更新模型单价：${entries.map(([m]) => m).join("、")}`],
      effectiveNote: "已立即生效，消耗页将按新单价重新估算花费。",
    };
  },
};

const BACKGROUND_AREA: SettingsArea = {
  id: "background",
  name: "后台功能",
  summary: "主动联系、首页动态、推荐提问、首页推荐、沉淀提示、话题起名与头像自动生成开关。",
  where: "设置 → 后台功能",
  editable: true,
  fields: [
    { name: "proactive", label: "主动联系", type: "object", description: `对象 { enabled?, intervalMinutes? (${PROACTIVE_INTERVALS.join("|")}), dailyLimit? (${PROACTIVE_DAILY_LIMITS.join("|")}), actionLimit? (0|1|2|4), quietStart? ("HH:MM"), quietEnd? ("HH:MM") }` },
    { name: "feed", label: "首页动态", type: "object", description: `对象 { enabled?, dailyLimit? (${FEED_DAILY_LIMITS.join("|")}), searchBudget? (${FEED_SEARCH_BUDGETS.join("|")}) }` },
    { name: "background", label: "后台功能开关", type: "object", description: "对象 { followUp?（推荐提问）, homeSuggestions?（首页推荐）, sedimentHint?（任务结束提示沉淀技能）, topicName?（话题自动起名）, lookEmblem?（新建助手时选头像标志物） }（均为 true/false）" },
    { name: "avatarAutoGenerate", label: "头像自动生成", type: "boolean", description: "新建助手时若当前头像系列缺图是否自动生成" },
  ],
  read: async (ctx) => {
    const g = ctx.runtime.settings.settings.general;
    return {
      values: {
        proactive: proactiveSettings(g),
        feed: feedSettings(g),
        background: backgroundSettings(g),
        avatarAutoGenerate: g.avatarAutoGenerate !== false,
      },
    };
  },
  update: async (ctx, changes) => {
    checkAllowedKeys(BACKGROUND_AREA, changes);
    const current = ctx.runtime.settings.settings.general;
    const beforeProactive = proactiveSettings(current);
    const beforeFeed = feedSettings(current);
    const beforeBackground = backgroundSettings(current);
    const beforeAvatarAuto = current.avatarAutoGenerate !== false;

    const patch: NonNullable<SettingsPatch["general"]> = {};
    if ("proactive" in changes) {
      patch.proactive = { ...beforeProactive, ...assertObject(changes.proactive, "主动联系") } as typeof beforeProactive;
    }
    if ("feed" in changes) {
      patch.feed = { ...beforeFeed, ...assertObject(changes.feed, "首页动态") } as typeof beforeFeed;
    }
    if ("background" in changes) {
      const rawBg = assertObject(changes.background, "后台功能开关");
      const allowedBg = new Set<string>(BACKGROUND_SWITCHES);
      const badBg = Object.keys(rawBg).filter((k) => !allowedBg.has(k));
      if (badBg.length) throw new SettingsActionError(`background 不支持字段 ${badBg.join("、")}。可选：${BACKGROUND_SWITCHES.join("、")}。`, 400);
      patch.background = { ...beforeBackground, ...rawBg } as typeof beforeBackground;
    }
    if ("avatarAutoGenerate" in changes) {
      if (typeof changes.avatarAutoGenerate !== "boolean") throw new SettingsActionError("头像自动生成开关必须填 true 或 false。", 400);
      patch.avatarAutoGenerate = changes.avatarAutoGenerate;
    }

    const next = await applySettingsPatch(ctx, ctx.runtime.settings.get().revision, { general: patch });
    const after = next.settings.general;
    const afterProactive = proactiveSettings(after);
    const afterFeed = feedSettings(after);
    const afterBackground = backgroundSettings(after);
    const afterAvatarAuto = after.avatarAutoGenerate !== false;

    const changed: string[] = [];
    const details: string[] = [];
    if (JSON.stringify(afterProactive) !== JSON.stringify(beforeProactive)) {
      changed.push(labelOf("proactive"));
      details.push(`主动联系：${afterProactive.enabled ? "开" : "关"}`);
    }
    if (JSON.stringify(afterFeed) !== JSON.stringify(beforeFeed)) {
      changed.push(labelOf("feed"));
      details.push(`首页动态：${afterFeed.enabled ? "开" : "关"}`);
    }
    const bgLabels: Record<(typeof BACKGROUND_SWITCHES)[number], string> = {
      followUp: "推荐提问",
      homeSuggestions: "首页推荐",
      sedimentHint: "任务结束提示沉淀技能",
      topicName: "话题自动起名",
      lookEmblem: "新建助手时选头像标志物",
    };
    for (const key of BACKGROUND_SWITCHES) {
      if (afterBackground[key] !== beforeBackground[key]) {
        changed.push(bgLabels[key]);
        details.push(`${bgLabels[key]}：${beforeBackground[key] ? "开" : "关"} → ${afterBackground[key] ? "开" : "关"}`);
      }
    }
    if (afterAvatarAuto !== beforeAvatarAuto) {
      changed.push(labelOf("avatarAutoGenerate"));
      details.push(`头像自动生成：${afterAvatarAuto ? "开" : "关"}`);
    }
    return { changed, details, effectiveNote: "已立即生效。" };
  },
};

// 多用户时才有：登录这类事只能本人在界面上操作
const ACCOUNT_AREA: SettingsArea = {
  id: "account",
  name: "账号",
  summary: "多用户时自己的名字、登录密码、已登录的设备和注销（只读，单机没有这一块）。",
  where: "设置 → 账号",
  editable: false,
  fields: [],
  notes: ["改密码、绑定或解除第三方登录、让别的设备退出和注销账号都要用户本人在设置页操作。"],
  read: async () => ({ values: {} }),
};

const MULTI_USER_AREA: SettingsArea = {
  id: "multi-user",
  name: "多用户",
  summary: "几个人共用的服务器上，主人开关注册、管其他用户、定给他们用哪些模型和服务（只读，只有主人有）。",
  where: "设置 → 多用户",
  editable: false,
  fields: [],
  notes: ["这里的事会花主人的钱、影响别人的账号，要主人本人在设置页操作；可以告诉他在哪一块、怎么填。"],
  read: async () => ({ values: {} }),
};

const ABOUT_AREA: SettingsArea = {
  id: "about",
  name: "关于",
  summary: "Hob 版本与当前数据目录（只读）。",
  where: "设置 → 关于",
  editable: false,
  fields: [],
  notes: ["版本与数据目录为只读信息。"],
  read: async (ctx) => ({
    values: {
      version: ctx.runtime.update.currentVersion,
      home: ctx.home,
      ...(ctx.runtime.update.status() ? { update: ctx.runtime.update.status() } : {}),
    },
  }),
};

export const SETTINGS_AREAS: SettingsArea[] = [
  ACCOUNT_AREA,
  MULTI_USER_AREA,
  GENERAL_AREA,
  APPEARANCE_AREA,
  RULES_AREA,
  PASSWORDS_AREA,
  CHANNELS_AREA,
  REMOTE_ACCESS_AREA,
  COMPUTERS_AREA,
  PUSH_AREA,
  PROVIDERS_AREA,
  MODELS_AREA,
  MEMORY_AREA,
  IMAGE_AREA,
  KNOWLEDGE_AREA,
  SEARCH_AREA,
  SKILLS_AREA,
  DESKTOP_AREA,
  APPS_AREA,
  WORK_AREA,
  WEBHOOKS_AREA,
  STORAGE_AREA,
  USAGE_AREA,
  BACKGROUND_AREA,
  ABOUT_AREA,
];

const AREAS_BY_ID = new Map<SettingsAreaId, SettingsArea>(SETTINGS_AREAS.map((area) => [area.id, area]));

export function getSettingsArea(id: string): SettingsArea | undefined {
  return AREAS_BY_ID.get(id.trim() as SettingsAreaId);
}

export function listSettingsAreas(): Array<{ id: SettingsAreaId; name: string; summary: string; where: string; editable: boolean }> {
  return SETTINGS_AREAS.map((area) => ({
    id: area.id,
    name: area.name,
    summary: area.summary,
    where: area.where,
    editable: area.editable,
  }));
}

const SECRET_KEY_RE = /(?:^|[._])(?:key|apikey|token|password|secret|secrets|keys|sshkey|sshpassword|s3accesskey|s3secretkey|webdavpassword|clearsecrets)$|(?:Key|Token|Password|Secret|Secrets|Keys)$/;

function findSecretKeyInChanges(value: unknown, path = ""): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findSecretKeyInChanges(value[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return undefined;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const full = path ? `${path}.${k}` : k;
    if (SECRET_KEY_RE.test(k)) return full;
    const nested = findSecretKeyInChanges(v, full);
    if (nested) return nested;
  }
  return undefined;
}

/** 递归拦截 providers 区域变更中的任意 headers / clearHeaders / headersMode / clearKey 字段，防敏感请求头或凭据控制项经工具入参泄露。 */
function findProviderHeaderField(value: unknown, path = ""): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findProviderHeaderField(value[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return undefined;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const full = path ? `${path}.${k}` : k;
    const lower = k.toLowerCase();
    if (lower === "headers" || lower === "clearheaders" || lower === "headersmode" || lower === "clearkey") {
      return full;
    }
    const nested = findProviderHeaderField(v, full);
    if (nested) return nested;
  }
  return undefined;
}

export async function readSettingsArea(ctx: SettingsAreaContext, areaId: string): Promise<string> {
  const area = getSettingsArea(areaId);
  if (!area) {
    throw new SettingsActionError(`没有这个设置块：${areaId}。可用设置块：${SETTINGS_AREAS.map((a) => a.id).join("、")}。`, 404);
  }
  const data = await area.read(ctx);
  const uiOnly = UI_ONLY_ACTIONS.filter((item) => item.area === area.id);
  const lines: string[] = [
    `设置块：${area.name}（id: ${area.id}）`,
    `界面位置：${area.where}`,
    `说明：${area.summary}`,
    `能否用工具修改：${area.editable ? "可以" : "只读（不能用工具修改）"}`,
    "",
    "当前值：",
    JSON.stringify(data.values, null, 2),
  ];
  if (area.fields.length) {
    lines.push("", "可修改字段：");
    for (const field of area.fields) {
      const opts = data.dynamicOptions?.[field.name] ?? (Array.isArray(field.options) ? field.options : undefined);
      lines.push(`- ${field.name}（${field.label}，${field.type}）：${field.description}${opts?.length ? `；可选：${opts.join("、")}` : ""}`);
    }
  }
  if (data.dynamicOptions) {
    for (const [key, list] of Object.entries(data.dynamicOptions)) {
      if (area.fields.some((f) => f.name === key)) continue;
      lines.push("", `${key}：`, list.length ? list.map((item) => `- ${item}`).join("\n") : "- （暂无）");
    }
  }
  const secretList = data.secrets ?? area.secrets?.map((s) => ({ field: s.field, label: s.label, configured: false, description: s.description }));
  if (secretList?.length) {
    lines.push("", "密钥类字段（不显示值，要用 request_secret 请用户填）：");
    for (const s of secretList) {
      lines.push(`- ${s.field}（${s.label}）：${"configured" in s ? (s.configured ? "已配置" : "未配置") : ""} — ${s.description}`);
    }
  }
  if (uiOnly.length) {
    lines.push("", "只在界面上做的事（工具不提供）：");
    for (const item of uiOnly) {
      lines.push(`- ${item.label}：请在「${item.where}」操作（${item.reason}）`);
    }
  }
  if (area.notes?.length) {
    lines.push("", "说明：", ...area.notes.map((n) => `- ${n}`));
  }
  return lines.join("\n");
}

export async function updateSettingsArea(
  ctx: SettingsAreaContext,
  areaId: string,
  changes: Record<string, unknown>,
): Promise<SettingsUpdateOutcome & { area: SettingsArea }> {
  const area = getSettingsArea(areaId);
  if (!area) {
    throw new SettingsActionError(`没有这个设置块：${areaId}。可用设置块：${SETTINGS_AREAS.map((a) => a.id).join("、")}。`, 404);
  }
  const uiOnly = findUIOnlyAction(area.id, changes);
  if (uiOnly) {
    throw new SettingsActionError(`「${uiOnly.label}」只能在界面上操作：请用户前往「${uiOnly.where}」。${uiOnly.reason}`, 403);
  }
  const secretKey = findSecretKeyInChanges(changes);
  if (secretKey) {
    throw new SettingsActionError(
      `密钥、令牌、密码这类值不经过助手，不能写进 update_settings（收到字段 ${secretKey}）。请先用 show_settings("${area.id}") 查看对应的密钥字段名，再调用 request_secret 请用户自己填写。`,
      400,
    );
  }
  if (!area.editable || !area.update) {
    const note = area.notes?.[0] ?? "此项设置只能在启动配置或界面里查看，不能用工具修改。";
    throw new SettingsActionError(`「${area.name}」（${area.where}）不可通过工具修改：${note}`, 400);
  }
  checkArea(ctx, area.id, changes);
  const outcome = await area.update(ctx, changes, { probeConversation: true });
  return { ...outcome, area };
}

/** 要用自己的 Key 的几块 */
const OWN_KEY_AREAS = new Set<SettingsAreaId>(["providers", "search", "image", "knowledge"]);
/** 助手替用户改设置时，和网页一样先看他能不能改 */
function checkArea(ctx: SettingsAreaContext, id: SettingsAreaId, changes: Record<string, unknown>): void {
  if (OWN_KEY_AREAS.has(id)) requireOwnKeys(ctx.home);
  if (id === "memory" && ("kioku" in changes || "lore" in changes)) requireHost(ctx.home);
}

export interface ResolvedSecretField {
  area: SettingsArea;
  field: string;
  label: string;
  inputKind?: "secret" | "credentials";
}

export async function resolveSecretField(
  ctx: SettingsAreaContext,
  areaId: string,
  fieldInput: string,
): Promise<ResolvedSecretField> {
  const area = getSettingsArea(areaId);
  if (!area) {
    throw new SettingsActionError(`没有这个设置块：${areaId}。可用设置块：${SETTINGS_AREAS.map((a) => a.id).join("、")}。`, 404);
  }
  checkArea(ctx, area.id, { [fieldInput.trim().split(".")[0]!]: true });
  const field = fieldInput.trim();
  if (!field) {
    throw new SettingsActionError("field 不能为空：请照 show_settings 返回的密钥字段名填写。", 400);
  }
  if (!area.secrets?.length) {
    throw new SettingsActionError(`设置块「${area.name}」（${area.id}）没有需要通过密钥卡填写的字段。`, 400);
  }

  if (area.id === "providers") {
    const rawId = field.startsWith("key:") ? field.slice(4).trim().toLowerCase()
      : field.startsWith("provider:") ? field.slice(9).trim().toLowerCase()
      : "";
    if (!rawId) {
      throw new SettingsActionError("providers 的 field 请写成 key:<服务商id>，例如 key:my-proxy 或 key:openai。", 400);
    }
    if (isReservedProviderId(rawId)) {
      throw new SettingsActionError(`服务商「${rawId}」属于插件或系统保留标识，不能填写 API Key。`, 400);
    }
    const existing = ctx.runtime.settings.settings.providers.find((p) => p.id === rawId);
    const piRuntime = await ctx.runtime.pi.runtime();
    if (existing) {
      if (existing.kind === "builtin") {
        const builtin = piRuntime.getProvider(rawId);
        if (OAUTH_ONLY_BUILTIN_PROVIDERS.has(rawId) || !builtin?.auth.apiKey) {
          throw new SettingsActionError(`内置服务商「${rawId}」不支持 API Key 认证。`, 400);
        }
      }
      const label = existing.kind === "custom" ? `服务商「${existing.name}」的 API Key` : `服务商「${existing.id}」的 API Key`;
      return { area, field: `key:${rawId}`, label };
    }
    const builtin = piRuntime.getProvider(rawId);
    if (builtin && !isReservedProviderId(rawId)) {
      if (OAUTH_ONLY_BUILTIN_PROVIDERS.has(rawId) || !builtin.auth.apiKey) {
        throw new SettingsActionError(`内置服务商「${rawId}」不支持 API Key 认证。`, 400);
      }
      return { area, field: `key:${rawId}`, label: `服务商「${builtin.name}」的 API Key` };
    }
    throw new SettingsActionError(
      `未找到服务商「${rawId}」：如果是兼容接口，请先用 update_settings(area="providers", changes=...) 添加服务商，再调用 request_secret。`,
      400,
    );
  }

  if (area.id === "search") {
    const name = field.startsWith("key:") ? field.slice(4).trim() : field;
    const custom = ctx.runtime.settings.settings.search.find((p) => p.name === name && isCustomSearchProvider(p.name));
    if (!KEYED_SEARCH_PROVIDERS.includes(name as BuiltinSearchProviderName) && !custom) {
      const customNames = ctx.runtime.settings.settings.search.filter((p) => isCustomSearchProvider(p.name)).map((p) => `key:${p.name}`);
      throw new SettingsActionError(`search 的 field 请写成 key:<服务商名>，可选：${[...KEYED_SEARCH_PROVIDERS.map((n) => `key:${n}`), ...customNames].join("、")}。`, 400);
    }
    return { area, field: `key:${name}`, label: `联网搜索「${custom ? custom.label || name : name}」的 API Key` };
  }

  if (area.id === "storage") requireHost(ctx.home);
  if (area.id === "desktop") {
    if (field === "token") {
      requireHost(ctx.home);
      if (ctx.runtime.desktop.deployed) {
        throw new SettingsActionError("云桌面由部署配置，不能在此修改令牌。", 403);
      }
      return { area, field: "token", label: "云桌面访问令牌", inputKind: "secret" };
    }
    if (field.startsWith("proxy:")) {
      const rawId = field.slice("proxy:".length).trim().toLowerCase();
      let presetId: string;
      try {
        presetId = normalizeProxyPresetId(rawId);
      } catch {
        throw new SettingsActionError("出口代理凭据字段请写成 proxy:<预设id>（如 proxy:jp-exit）。", 400);
      }
      const preset = ctx.runtime.desktop.proxyPreset(presetId);
      if (!preset) {
        throw new SettingsActionError(
          `未找到出口代理预设「${presetId}」：请先在「设置 → 云桌面」或用 update_settings(area="desktop", changes={ proxyPresets: [...] }) 添加该预设，再调用 request_secret。`,
          400,
        );
      }
      return { area, field: `proxy:${preset.id}`, label: `出口代理「${preset.name}」凭据`, inputKind: "credentials" };
    }
    throw new SettingsActionError("「云桌面」支持的密钥字段为 token 或 proxy:<预设id>（如 proxy:jp-exit）。", 400);
  }
  if (area.id === "memory" && field === "kioku.apiKey" && ctx.runtime.settings.memory().kioku.deployed) {
    throw new SettingsActionError("Kioku 由部署配置，不能在此修改 API Key。", 403);
  }

  const matched = area.secrets.find((s) => !s.prefix && s.field === field);
  if (!matched) {
    throw new SettingsActionError(
      `「${area.name}」不支持密钥字段「${field}」。可用字段：${area.secrets.map((s) => s.field).join("、")}。`,
      400,
    );
  }
  return { area, field: matched.field, label: matched.label };
}

export async function saveSecretField(
  ctx: SettingsAreaContext,
  areaId: string,
  field: string,
  rawValue: string,
): Promise<{ label: string; testResult?: string }> {
  const value = rawValue.trim();
  if (!value) throw new SettingsActionError("请输入有效的值。", 400);
  const resolved = await resolveSecretField(ctx, areaId, field);

  if (areaId === "providers") {
    if (isCommandConfigString(rawValue)) {
      throw new SettingsActionError("不支持命令型 API Key 配置（!command）。", 400);
    }
    if (isDisguisedSubscriptionOAuthToken(rawValue)) {
      throw new SettingsActionError("检测到被禁用的订阅 OAuth 令牌特征，已拒绝作为 API Key 保存。", 400);
    }
    const providerId = resolved.field.slice(4);
    const existing = ctx.runtime.settings.settings.providers.find((p) => p.id === providerId);
    if (existing) {
      await updateProviderSetting(ctx, providerId, { ...existing, key: value });
    } else {
      await updateProviderSetting(ctx, providerId, { kind: "builtin", key: value });
    }
    const saved = ctx.runtime.settings.settings.providers.find((p) => p.id === providerId);
    let testResult: string | undefined;
    try {
      if (saved?.kind === "custom") {
        if (isListableProviderApi(saved.api)) {
          const discovered = await ctx.runtime.providers.discover({ id: saved.id, api: saved.api, baseUrl: saved.baseUrl });
          testResult = `连通测试通过（接口返回 ${discovered.models.length} 个模型）。`;
        } else {
          testResult = "该协议不支持自动拉取模型列表，已跳过连通测试。";
        }
      } else {
        await ctx.runtime.providers.testConnection({ kind: "builtin", id: providerId });
        testResult = "连通测试通过。";
      }
    } catch (error) {
      testResult = `连通测试未通过：${sanitizeErrorSummary(error, { fallback: "连接失败。" })}`;
    }
    return { label: resolved.label, testResult };
  }

  if (areaId === "image") {
    const current = ctx.runtime.settings.own.image;
    updateImageSettings(ctx, ctx.runtime.settings.get().revision, current, value);
    let testResult: string | undefined;
    if (current.source === "openai") {
      const res = await testImageSettings(ctx, {});
      testResult = res.ok ? "生图连通测试通过。" : `生图连通测试未通过：${res.error}`;
    }
    return { label: resolved.label, ...(testResult ? { testResult } : {}) };
  }

  if (areaId === "knowledge") {
    const current = ctx.runtime.settings.own.knowledge?.embedding ?? { source: "off" };
    await updateEmbeddingSettings(ctx, ctx.runtime.settings.get().revision, current, value);
    let testResult: string | undefined;
    if (current.source === "openai") {
      const res = await testEmbeddingSettings(ctx, {});
      testResult = res.ok ? `向量接口连通测试通过（${res.dims} 维）。` : `向量接口连通测试未通过：${res.error}`;
    }
    return { label: resolved.label, ...(testResult ? { testResult } : {}) };
  }

  if (areaId === "desktop") {
    if (resolved.field.startsWith("proxy:")) {
      const presetId = resolved.field.slice("proxy:".length);
      const preset = ctx.runtime.desktop.proxyPreset(presetId);
      if (!preset) {
        throw new SettingsActionError(`出口代理预设不存在：${presetId}。`, 404);
      }
      let parsed: { username?: unknown; password?: unknown };
      try {
        const obj = JSON.parse(rawValue) as unknown;
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
          throw new Error();
        }
        parsed = obj as { username?: unknown; password?: unknown };
      } catch {
        throw new SettingsActionError("代理凭据格式无效，请通过凭据表单填写用户名与密码。", 400);
      }
      let creds: { username: string; password: string };
      try {
        creds = normalizeDesktopProxyCredentials(parsed.username, parsed.password);
      } catch (error) {
        throw new SettingsActionError(error instanceof Error ? error.message : String(error), 400);
      }
      writeProxyCredentials(ctx.home, proxyPresetSecretKey(preset.id), creds);
      if (!preset.hasAuth) {
        ctx.runtime.settings.setDesktopProxyPreset({ ...preset, hasAuth: true });
      }
      emitSettingsChanged(ctx);
      ctx.runtime.desktopEvents?.emit();
      const running = ctx.runtime.desktopScreens.runningScreensForProxyPreset(preset.id).map((s) => s.id);
      const testResult = running.length
        ? `凭据已安全保存至本机密钥库。正在运行的屏幕（${running.join("、")}）需停止或重启后才会启用新凭据。`
        : "凭据已安全保存至本机密钥库（未执行外部代理连通探测）。";
      return { label: resolved.label, testResult };
    }
    const current = ctx.runtime.settings.settings.desktop ?? { url: "", enabled: false };
    updateDesktopSettings(ctx, { revision: ctx.runtime.settings.get().revision, url: current.url, enabled: current.enabled, token: value });
    let testResult: string | undefined;
    if (current.enabled && current.url) {
      const res = await testDesktopConnection(ctx);
      testResult = res.ok ? `云桌面连通测试通过（版本 ${res.health.version}）。` : `云桌面连通测试未通过：${res.error}`;
    }
    return { label: resolved.label, ...(testResult ? { testResult } : {}) };
  }

  if (areaId === "search") {
    const name = resolved.field.slice(4) as SearchProviderName;
    updateSearchSettings(ctx, ctx.runtime.settings.get().revision, ctx.runtime.settings.settings.search, { [name]: value });
    const res = await testSearchProvider(ctx, { name });
    const testResult = res.ok ? `搜索连通测试通过（返回 ${res.count} 条结果）。` : `搜索连通测试未通过：${res.error}`;
    return { label: resolved.label, testResult };
  }

  if (areaId === "memory") {
    if (resolved.field === "kioku.apiKey") {
      const conn = kiokuConnection(ctx.home);
      if (!conn.baseUrl) throw new SettingsActionError("请先设置 Kioku 的服务地址（baseUrl），再填写 API Key。", 400);
      saveKiokuConnection(ctx.home, { baseUrl: conn.baseUrl, apiKey: value });
      ctx.runtime.memory.onConfigChanged();
      ctx.releaseSessions();
      emitSettingsChanged(ctx);
      const probe = await new KiokuService({ home: ctx.home }).probe({});
      return {
        label: resolved.label,
        testResult: probe.ok ? `Kioku 连接测试通过（${probe.baseUrl}）。` : `Kioku 连接测试未通过：${probe.reason}${probe.detail ? `（${probe.detail}）` : ""}`,
      };
    }
    if (resolved.field === "lore.token") {
      const conn = loreConnection(ctx.home);
      if (!conn.baseUrl) throw new SettingsActionError("请先设置 Lore 的服务地址（baseUrl），再填写 Token。", 400);
      saveLoreConnection(ctx.home, { baseUrl: conn.baseUrl, token: value });
      ctx.runtime.memory.onConfigChanged();
      ctx.releaseSessions();
      emitSettingsChanged(ctx);
      const probe = await testLoreConnection(ctx.home, {});
      return {
        label: resolved.label,
        testResult: probe.ok ? `Lore 连接测试通过（${probe.baseUrl}）。` : `Lore 连接测试未通过：${probe.reason}`,
      };
    }
  }

  if (areaId === "storage") {
    const secretMap: Record<string, keyof NonNullable<BackupSaveBody["secrets"]>> = {
      "backup.password": "password",
      "backup.sshPassword": "sshPassword",
      "backup.sshKey": "sshKey",
      "backup.s3AccessKey": "s3AccessKey",
      "backup.s3SecretKey": "s3SecretKey",
      "backup.webdavPassword": "webdavPassword",
    };
    const keyName = secretMap[resolved.field];
    if (!keyName) throw new SettingsActionError(`不支持的备份密钥字段：${resolved.field}`, 400);
    const current = ctx.runtime.backup.view().settings;
    updateBackupSettings(ctx, {
      revision: ctx.runtime.settings.get().revision,
      backup: current,
      secrets: { [keyName]: value },
    });
    const test = await testBackupConnection(ctx);
    return {
      label: resolved.label,
      testResult: test.ok ? "备份目标连接测试通过。" : `备份目标连接测试未通过：${test.error}`,
    };
  }

  throw new SettingsActionError(`暂不支持保存 ${areaId}.${field}。`, 400);
}
