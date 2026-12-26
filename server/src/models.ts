// 模型名单：从引擎的模型注册表拿可用的聊天模型，解析每个角色 / 每个任务用哪个模型。
import type { Model } from "@earendil-works/pi-ai";
import type {
  Assistant,
  AssistantTopic,
  BackgroundModelCategory,
  CompactionMode,
  Group,
  GroupDefaultModel,
  GroupMemberModel,
  InheritedGroupModel,
  ModelInfo,
  ModelPick,
  ModelSettings,
  Place,
  RosterEntry,
  SettingsPatch,
  ThinkingLevel,
  ThinkingLevelMapSetting,
  TopicConfigView,
  TopicOverrides,
} from "../../shared/types.ts";
import {
  BACKGROUND_MODEL_CATEGORIES,
  BACKGROUND_MODEL_FALLBACK,
  BACKGROUND_MODEL_LABELS,
  compactionModeOf,
  isBackgroundModelCategory,
  savedBackgroundModel,
} from "../../shared/background.ts";
import { readGroupDefaultModel, readGroupMemberModel } from "../../shared/group-models.ts";
import { t } from "../../shared/i18n.ts";
import { contextText, scoresOf, scoreSummary } from "../../shared/model-note.ts";
import {
  THINKING_LEVELS,
  THINKING_TEXT,
  THINKING_TEXT_MAX,
  isThinkingLevel,
  normalizeThinkingMap,
  thinkingPlan,
} from "../../shared/thinking.ts";
import type { PiHost } from "./pi.ts";
import { visionModelRef } from "./vision.ts";
import { admin, ownKeysOf } from "./quota.ts";
import { isHostHome } from "./user-context.ts";

// 思考档的规则（档位、默认范围、默认字符、规整）在 shared/thinking.ts：前后端和假后端共用一份。
export { THINKING_LEVELS, isThinkingLevel };

/** 共用模型在用的人那边的服务商 id（oauth-policy.ts 的 RESERVED_PROVIDER_IDS 里留着，别人不能起这个名）。 */
export const SHARED_PROVIDER = "hob-shared";
export const isShared = (ref: string): boolean => ref.startsWith(`${SHARED_PROVIDER}/`);

/** 保存自定义思考档前的校验：不合法就报错（http 回 400），界面原样显示原因。 */
export function checkThinkingMap(raw: unknown): ThinkingLevelMapSetting {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("思考档格式无效：应为「档位: 字符」的对象。");
  }
  const input = raw as Record<string, unknown>;
  const map: ThinkingLevelMapSetting = {};
  for (const [key, value] of Object.entries(input)) {
    if (!isThinkingLevel(key)) throw new Error(`思考档无效：可选值为 ${THINKING_LEVELS.join("、")}。`);
    if (value === null) {
      map[key] = null;
      continue;
    }
    if (typeof value !== "string") throw new Error(`「${THINKING_TEXT[key]}」这一档的字符无效。`);
    // 空串 = 按服务商协议的默认，不算错
    const text = value.trim();
    if (text.length > THINKING_TEXT_MAX) {
      throw new Error(`「${THINKING_TEXT[key]}」这一档的字符最多 ${THINKING_TEXT_MAX} 个字。`);
    }
    map[key] = text;
  }
  if (map.off === null) throw new Error("「关闭」这一档不能删。");
  return map;
}

/** 这个模型能用哪些思考档（Hob 按设置算出来的）：不会推理的模型只有 off。 */
export function thinkingLevelsOf(model: ModelInfo | undefined): ThinkingLevel[] {
  return model?.thinkingLevels ?? ["off"];
}

/** 想要的档模型没有时往下取最近的一档；一档都没有才是 off。 */
export function fitThinking(levels: ThinkingLevel[], wants: ThinkingLevel): ThinkingLevel {
  const rank = THINKING_LEVELS.indexOf(wants);
  return [...levels].reverse().find((level) => THINKING_LEVELS.indexOf(level) <= rank) ?? "off";
}

/** 这一轮（对话或任务）的思考档：设置里的档这个模型没有，就往下取最近的一档。 */
export function thinkingForPick(pick: ModelPick, catalog: ModelCatalog): ThinkingLevel {
  return fitThinking(thinkingLevelsOf(catalog.current(pick.ref)), pick.thinking);
}

function infoOf(model: Model<any>, settings: ModelSettings): ModelInfo {
  const ref = `${model.provider}/${model.id}`;
  const reasoning = Boolean(model.reasoning);
  const userCustom = settings.thinking?.[ref];
  const pluginMap =
    userCustom === undefined && model.provider.startsWith("plugin-") && model.thinkingLevelMap
      ? (model.thinkingLevelMap as ThinkingLevelMapSetting)
      : undefined;
  const plan = thinkingPlan(model.id, reasoning, userCustom ?? pluginMap, model.api);
  return {
    ref,
    provider: model.provider,
    id: model.id,
    name: model.name || model.id,
    reasoning,
    thinkingLevels: plan.levels,
    input: model.input.filter((kind): kind is "text" | "image" => kind === "text" || kind === "image"),
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    cost: { input: model.cost?.input ?? 0, output: model.cost?.output ?? 0 },
  };
}

/** 有凭据可用的聊天模型，缓一小会儿（设置页和每次分派任务都要看它）。 */
export class ModelCatalog {
  private list: ModelInfo[] = [];
  /** 管理员排在第一个的共用模型 */
  private firstShared?: string;
  /** 服务方给共用模型写的用途，按模型的引用 */
  sharedUses: Record<string, Pick<ModelInfo, "note" | "scores">> = {};
  private loadedAt = 0;
  private loading?: Promise<void>;
  private generation = 0;
  /** 按服务商记录不可刷新 OAuth 的最晚可用时间戳（ms），越过阈值时立即隐藏并令缓存失效。 */
  private usableUntilByProvider = new Map<string, number>();
  private nextExpiryAt = Number.POSITIVE_INFINITY;
  /** 由 ProviderService 注入，查询当前各服务商的可用截止时间（不刷新 OAuth 才返回有限值）。 */
  providerUsability?: () => Promise<Map<string, number>>;
  /** 可覆盖时钟（默认 Date.now，供冻结时钟单测验证临界点）。 */
  now: () => number = () => Date.now();

  constructor(
    private readonly pi: PiHost,
    /** 每次现读设置：思考档只看 Hob 自己的设置，不看引擎注册表里自带的映射 */
    private readonly settings: () => ModelSettings,
  ) {}

  /** 服务商变了：递增代际，丢弃在途旧加载，下一次 get() 重新拉。 */
  reset(): void {
    this.generation += 1;
    this.list = [];
    this.loadedAt = 0;
    this.usableUntilByProvider = new Map();
    this.nextExpiryAt = Number.POSITIVE_INFINITY;
    this.loading = undefined;
  }

  private isModelCurrentlyUsable(model: ModelInfo, currentNow: number): boolean {
    const deadline = this.usableUntilByProvider.get(model.provider);
    if (deadline !== undefined && currentNow >= deadline) return false;
    return true;
  }

  find(ref: string): ModelInfo | undefined {
    const found = this.list.find((model) => model.ref === ref);
    if (!found) return undefined;
    return this.isModelCurrentlyUsable(found, this.now()) ? found : undefined;
  }

  /**
   * 设置里选着的这个，现在实际用哪个。共用模型归管理员挑，换供应商、下架时选着它的人没做错什么，也没法自己修：
   * 换成现在还提供的第一个（对话里会说一声，见 Router 的 noteSwap）。自己填 Key 的删掉了就是没有，不替他换成别的花钱；
   * 管理员不让他用自己的 Key 时，他原来选的也换成共用的第一个，让用了自己恢复。
   */
  current(ref: string): ModelInfo | undefined {
    return this.find(ref) ?? ((isShared(ref) || !ownKeysOf(this.pi.home)) && this.firstShared ? this.find(this.firstShared) : undefined);
  }

  async get(maxAgeMs = 30_000): Promise<ModelInfo[]> {
    const currentNow = this.now();
    if (
      this.list.length &&
      currentNow - this.loadedAt < maxAgeMs &&
      currentNow < this.nextExpiryAt
    ) {
      return this.list;
    }
    if (!this.loading) {
      const gen = this.generation;
      const run = this.load(gen).finally(() => {
        if (this.loading === run) this.loading = undefined;
      });
      this.loading = run;
    }
    await this.loading;
    const afterNow = this.now();
    return this.list.filter((model) => this.isModelCurrentlyUsable(model, afterNow));
  }

  private async load(gen: number): Promise<void> {
    const runtime = await this.pi.runtime();
    const [models, usability] = await Promise.all([
      runtime.getAvailableOfType("chat"),
      this.providerUsability ? this.providerUsability().catch(() => new Map<string, number>()) : Promise.resolve(new Map<string, number>()),
    ]);
    // 在途加载期间若发生 reset()（服务商变更、重导、删除等），丢弃旧结果避免回填
    if (gen !== this.generation) return;
    const currentNow = this.now();
    const first = models.find((model) => model.provider === SHARED_PROVIDER);
    this.firstShared = first && `${first.provider}/${first.id}`;
    const nextList = models
      .map((model) => infoOf(model, this.settings()))
      .map((info) => ({ ...info, ...this.sharedUses[info.ref] }))
      .filter((model) => {
        const deadline = usability.get(model.provider);
        return deadline === undefined || currentNow < deadline;
      })
      .sort((a, b) => a.ref.localeCompare(b.ref));
    let earliest = Number.POSITIVE_INFINITY;
    for (const deadline of usability.values()) {
      if (Number.isFinite(deadline) && deadline > currentNow && deadline < earliest) {
        earliest = deadline;
      }
    }
    this.usableUntilByProvider = usability;
    this.nextExpiryAt = earliest;
    this.list = nextList;
    this.loadedAt = currentNow;
  }
}

/** 用途：分数和说明，用户自己填过的优先。 */
export function noteOf(entry: RosterEntry, catalog: ModelCatalog): string {
  const info = catalog.current(entry.ref);
  const note = entry.note.trim() || info?.note;
  return [scoreSummary(scoresOf(entry, info)), ...(info?.input.includes("image") ? ["可查看图片"] : []), ...(info ? [`上下文 ${contextText(info.contextWindow)}`] : []), ...(note ? [`补充：${note}`] : [])].join(" · ");
}

/** 助手的名字：注册表里有名字就用，没有就用 ref。 */
export function nameOf(ref: string, catalog: ModelCatalog): string {
  return catalog.current(ref)?.name ?? ref;
}

export function groupModelPick(
  assistant: Assistant,
  group: Group | undefined,
  catalog: ModelCatalog,
  settings: ModelSettings,
  overrides?: TopicOverrides,
): GroupMemberModel {
  const ov = overrides ?? group?.overrides;
  const isTopic = Boolean(group?.parentId || overrides !== undefined);
  type Candidate = readonly [GroupMemberModel["source"], ModelPick | undefined];
  const candidates: readonly Candidate[] = [
    ...(isTopic ? ([["topicMember", readGroupMemberModel(ov?.memberModels?.[assistant.id])]] as const) : []),
    ["member", readGroupMemberModel(group?.memberModels?.[assistant.id])],
    ...(isTopic ? ([["topic", readGroupDefaultModel(ov?.models)]] as const) : []),
    ["group", readGroupDefaultModel(group?.models)],
    ["assistant", assistant.models?.conversation],
    ["global", settings.conversation],
  ];
  const allowed = allowedRefs(settings.roster, assistant);

  const choose = (start: number): { source: GroupMemberModel["source"]; pick: ModelPick } => {
    const found = candidates
      .slice(start)
      .find(
        ([, pick]) =>
          pick &&
          catalog.current(pick.ref) &&
          allowed.includes(pick.ref),
      );
    const source = found?.[0] ?? "global";
    let pick = found?.[1] ?? settings.conversation;
    try {
      const effective = { ...assistant, models: { ...assistant.models, work: pick } };
      pick = jobModel({ settings, assistant: effective, catalog }).model;
    } catch { /* 没有可用模型时保留设置里的值供界面显示 */ }
    return { source, pick };
  };
  const chosen = choose(0);
  const inherited = choose(1);
  return {
    ...chosen,
    inherited: {
      source: (inherited.source === "topicMember" ? "global" : inherited.source) as InheritedGroupModel["source"],
      pick: inherited.pick,
    },
  };
}

/** 群/话题默认层的模型解析（用于 GroupProfile.defaultModel 展示成员默认模型及其继承来源）。 */
export function groupDefaultModelPick(
  group: Group,
  overrides: TopicOverrides | undefined,
  catalog: ModelCatalog,
  _settings: ModelSettings,
): GroupDefaultModel {
  const ov = overrides ?? group.overrides;
  const isTopic = Boolean(group.parentId || overrides !== undefined);
  const fit = (raw: ModelPick | undefined): ModelPick | undefined => {
    if (!raw) return undefined;
    const info = catalog.current(raw.ref);
    if (!info) return undefined;
    return { ref: info.ref, thinking: fitThinking(thinkingLevelsOf(info), raw.thinking) };
  };
  const groupPick = fit(readGroupDefaultModel(group.models));
  const topicPick = isTopic ? fit(readGroupDefaultModel(ov?.models)) : undefined;
  if (topicPick) {
    return {
      source: "topic",
      pick: topicPick,
      ...(groupPick ? { inherited: { source: "group", pick: groupPick } } : {}),
    };
  }
  if (groupPick) return { source: "group", pick: groupPick };
  return { source: "eachMember" };
}

/** 本群覆盖有效时只影响这次选模，不改助手档案；成员在群里对话和任务用同一个模型。 */
export function assistantInGroup(
  assistant: Assistant,
  group: Group | undefined,
  catalog: ModelCatalog,
  settings: ModelSettings,
  parent?: Group,
): Assistant {
  if (!group) return assistant;
  const base = parent ?? group;
  const overrides = parent || group.parentId ? (group.overrides ?? {}) : undefined;
  const pick = groupModelPick(assistant, base, catalog, settings, overrides).pick;
  return { ...assistant, models: { ...assistant.models, conversation: pick, work: pick } };
}

/** 助手话题的模型解析：topic → assistant → global 逐键叠加，返回生效值与继承来源。 */
export function assistantTopicModelPick(
  assistant: Assistant,
  topic: AssistantTopic | undefined,
  catalog: ModelCatalog,
  settings: ModelSettings,
  key: "conversation" | "work",
): TopicConfigView["models"]["conversation"] {
  type Candidate = readonly ["topic" | "assistant" | "global", ModelPick | undefined];
  const candidates: readonly Candidate[] = [
    ...(topic ? ([["topic", topic.overrides?.models?.[key]]] as const) : []),
    ["assistant", assistant.models?.[key]],
    ["global", settings[key]],
  ];
  const choose = (start: number): { source: "topic" | "assistant" | "global"; pick: ModelPick } => {
    const found = candidates
      .slice(start)
      .find(
        ([, pick]) =>
          pick &&
          catalog.current(pick.ref) &&
          (key !== "work" || allowedRefs(settings.roster, assistant).includes(pick.ref)),
      );
    const source = found?.[0] ?? "global";
    let pick = found?.[1] ?? settings[key];
    if (key === "work") {
      try {
        const effective = { ...assistant, models: { ...assistant.models, work: pick } };
        pick = jobModel({ settings, assistant: effective, catalog }).model;
      } catch { /* 没有可用模型时保留设置里的值供界面显示 */ }
    } else {
      const info = catalog.current(pick.ref);
      if (info) pick = { ref: info.ref, thinking: fitThinking(thinkingLevelsOf(info), pick.thinking) };
    }
    return { source, pick };
  };
  const chosen = choose(0);
  const inherited = choose(topic ? 1 : 0);
  return {
    ...chosen,
    inherited: { source: inherited.source, pick: inherited.pick },
  };
}

/** 本助手话题覆盖有效时只影响这次选模，不改助手档案。 */
export function assistantInTopic(
  assistant: Assistant,
  topic: AssistantTopic | undefined,
  catalog: ModelCatalog,
  settings: ModelSettings,
): Assistant {
  if (!topic) return assistant;
  const conversation = assistantTopicModelPick(assistant, topic, catalog, settings, "conversation").pick;
  const work = assistantTopicModelPick(assistant, topic, catalog, settings, "work").pick;
  return { ...assistant, models: { ...assistant.models, conversation, work } };
}

/** 按会话地址解析生效的模型视图（群/群话题、助手话题、主对话/单聊）。 */
export function assistantForPlace(
  store: { group(id: string): Group | undefined; assistantTopic(aid: string, tid: string): AssistantTopic | undefined },
  assistant: Assistant,
  place: Place | undefined,
  catalog: ModelCatalog,
  settings: ModelSettings,
): Assistant {
  if (place?.groupId) {
    const group = store.group(place.groupId);
    const parent = group?.parentId ? store.group(group.parentId) : undefined;
    return assistantInGroup(assistant, group, catalog, settings, parent);
  }
  if (place?.topicId) {
    const topic = store.assistantTopic(assistant.id, place.topicId);
    return assistantInTopic(assistant, topic, catalog, settings);
  }
  return assistant;
}

/** 这个助手能派的模型 ref：缺省名单全部。 */
export function allowedRefs(roster: RosterEntry[], assistant: Assistant): string[] {
  const inRoster = new Set(roster.map((entry) => entry.ref));
  const allowed = assistant.models?.allowed?.length ? assistant.models.allowed : roster.map((entry) => entry.ref);
  return allowed.filter((ref) => inRoster.has(ref));
}

/** 这个助手能派、而且现在可用的模型 ref。 */
export function usableRefs(settings: ModelSettings, assistant: Assistant, catalog: ModelCatalog): string[] {
  return [...new Set(allowedRefs(settings.roster, assistant).flatMap((ref) => catalog.current(ref)?.ref ?? []))];
}

/** 不指定模型时用哪个：助手的默认任务模型 → 全局默认任务模型 → 名单里第一个可用的。 */
export function defaultWorkRef(
  settings: ModelSettings,
  assistant: Assistant,
  catalog: ModelCatalog,
): string | undefined {
  const usable = usableRefs(settings, assistant, catalog);
  const wanted = [assistant.models?.work?.ref, settings.work.ref].map((ref) => ref && catalog.current(ref)?.ref);
  return wanted.find((ref): ref is string => !!ref && usable.includes(ref)) ?? usable[0];
}

export class NoModelError extends Error {}

/** 一个模型都用不了时的说法：指到 设置 → 服务商 和 设置 → 模型。 */
export const NO_MODEL_NOTE =
  "尚未配置模型。请在「设置 → 服务商」中添加服务商，再到「设置 → 模型」选择模型";

function missingModel(): NoModelError {
  return new NoModelError(NO_MODEL_NOTE);
}

/** 同上，按是谁来说：别人用的是服务方给的模型，不叫他去配。 */
export const noModelNote = (home: string): string => (isHostHome(home) ? NO_MODEL_NOTE : ownKeysOf(home)
  ? t("模型服务暂不可用，请稍后再试。如仍无法使用，请联系{admin}，或在「设置 → 服务商」中添加自己的 API Key。", { admin: admin() })
  : t("模型服务暂不可用，请稍后再试。如仍无法使用，请联系{admin}。", { admin: admin() }));

/** Router 这一轮用哪个模型：助手自己的对话模型，没有就全局。 */
export function conversationPick(settings: ModelSettings, assistant: Assistant): ModelPick {
  const pick = assistant.models?.conversation ?? settings.conversation;
  if (!pick.ref) throw missingModel();
  return pick;
}

const GLOBAL_ASSISTANT_STUB = {} as Assistant;

export interface BackgroundModelOptions {
  /** 对应助手（已叠加群/话题覆盖时传 effective）；省略时退回全局默认模型 */
  assistant?: Assistant;
  /** 指定思考档（如短文本小调用传 "off"）；省略则沿用选中项或默认角色的 thinking */
  thinking?: ThinkingLevel;
  /** 思考档上限（如动态判断时收到 "low"）；未显式指定 thinking 时把思考档收至不超过此档 */
  maxThinking?: ThinkingLevel;
  /** 可覆盖退回警告日志（默认 console.warn，便于单测验证） */
  warn?: (message: string) => void;
}

function capThinking(level: ThinkingLevel, max: ThinkingLevel | undefined): ThinkingLevel {
  if (!max) return level;
  return THINKING_LEVELS.indexOf(level) <= THINKING_LEVELS.indexOf(max) ? level : max;
}

/**
 * 后台功能统一模型解析：
 * 1. 该分类单独选了模型且当前可用 -> 使用它；
 * 2. 单独选了但不可用（服务商已删或未配置 Key）-> 记一条告警日志，退回该分类的默认模型；
 * 3. 未单独选 -> 辅助跟随对话模型，动态跟随任务执行模型，整理跟随当前会话模型。
 * 默认模型同样未配置或不可用时返回 undefined。
 */
export function backgroundModelPick(
  category: BackgroundModelCategory,
  settings: ModelSettings,
  catalog: ModelCatalog,
  options: BackgroundModelOptions = {},
): ModelPick | undefined {
  const warn = options.warn ?? console.warn;
  const fallbackRole = BACKGROUND_MODEL_FALLBACK[category];
  const explicit = savedBackgroundModel(settings, category);
  if (explicit) {
    const info = catalog.current(explicit.ref);
    if (info) {
      const wanted = options.thinking ?? capThinking(explicit.thinking, options.maxThinking);
      return {
        ref: info.ref,
        thinking: fitThinking(thinkingLevelsOf(info), wanted),
      };
    }
    const fallbackLabel =
      fallbackRole === "work" ? "任务执行模型" : fallbackRole === "session" ? "当前会话模型" : "对话模型";
    warn(`[hob] 后台功能「${BACKGROUND_MODEL_LABELS[category]}」配置的模型 ${explicit.ref} 当前不可用，已退回${fallbackLabel}。`);
  }

  let fallback: ModelPick;
  if (fallbackRole === "work") {
    try {
      fallback = jobModel({ settings, assistant: options.assistant ?? GLOBAL_ASSISTANT_STUB, catalog }).model;
    } catch {
      return undefined;
    }
  } else {
    try {
      fallback = conversationPick(settings, options.assistant ?? GLOBAL_ASSISTANT_STUB);
    } catch (error) {
      if (error instanceof NoModelError) return undefined;
      throw error;
    }
  }
  const info = catalog.current(fallback.ref);
  if (!info) return undefined;
  const wanted = options.thinking ?? capThinking(fallback.thinking, options.maxThinking);
  return {
    ref: info.ref,
    thinking: fitThinking(thinkingLevelsOf(info), wanted),
  };
}

/**
 * 解析长对话压缩摘要模型：优先采用「设置 → 模型 → 后台功能 → 整理（upkeep）」里单独指定的可用模型；
 * 未单独指定或不可用时返回 undefined，调用方直接使用当前会话模型（避免覆写话题/群/任务自带模型）。
 */
export function resolveUpkeepSummaryModelRef(
  settings: ModelSettings,
  catalog: ModelCatalog,
  options: { warn?: (message: string) => void } = {},
): string | undefined {
  const explicit = savedBackgroundModel(settings, "upkeep");
  if (!explicit) return undefined;
  const info = catalog.current(explicit.ref);
  if (info) return info.ref;
  const warn = options.warn ?? console.warn;
  warn(`[hob] 后台功能「${BACKGROUND_MODEL_LABELS.upkeep}」配置的模型 ${explicit.ref} 当前不可用，已退回当前会话模型。`);
  return undefined;
}

/** 构造 PiHost.open 共用的压缩摘要选项（整理模型解析、压缩方式与会话时区），供 Router 与 Worker 复用。 */
export function compactionSummaryOptions<TModel>(runtime: {
  settings: { settings: { models: ModelSettings; general: { timezone?: string } } };
  models: ModelCatalog;
  pi: { model: (ref: string) => Promise<TModel> };
}): {
  resolveSummaryModel: (sessionModel: TModel) => Promise<TModel>;
  compactionMode: () => CompactionMode;
  getTimezone: () => string | undefined;
} {
  return {
    resolveSummaryModel: async (sessionModel) => {
      const ref = resolveUpkeepSummaryModelRef(runtime.settings.settings.models, runtime.models);
      if (!ref) return sessionModel;
      try {
        return await runtime.pi.model(ref);
      } catch {
        return sessionModel;
      }
    },
    compactionMode: () => compactionModeOf(runtime.settings.settings.models),
    getTimezone: () => runtime.settings.settings.general.timezone,
  };
}

export interface JobModelInput {
  settings: ModelSettings;
  assistant: Assistant;
  catalog: ModelCatalog;
  /** 助手分派任务时填的 model / thinking */
  requested?: { model?: string; thinking?: string };
  /** 任务带图片：所选模型不能看图就换一个能看的 */
  hasImages?: boolean;
}

export interface JobModelPick {
  model: ModelPick;
  modelReason?: string;
}

function thinkingFor(
  ref: string,
  settings: ModelSettings,
  role: { ref: string | undefined; thinking: ThinkingLevel },
  wants: ThinkingLevel | undefined,
  catalog: ModelCatalog,
): ThinkingLevel {
  const levels = thinkingLevelsOf(catalog.find(ref));
  // 角色指定的模型用角色的思考档；另选的模型用它自己在名单里的默认思考档
  const fallback =
    ref === role.ref
      ? role.thinking
      : (settings.roster.find((entry) => entry.ref === ref)?.thinking ?? role.thinking);
  // 填了模型没有的档不报错，往下取最近的一档（和设置里的默认档一样）
  return fitThinking(levels, wants ?? fallback);
}

/**
 * 分派任务时定模型：助手指定的优先，其次助手的默认任务模型，最后全局的。
 * 都要落在助手允许的范围里，并且当前可用。
 */
export function jobModel(input: JobModelInput): JobModelPick {
  const { settings, assistant, catalog, requested } = input;
  const allowed = allowedRefs(settings.roster, assistant);
  if (!allowed.length) {
    throw new Error("该助手暂无可用模型。请在「设置 → 服务商」中添加服务商，再到「设置 → 模型」选择模型。");
  }
  const usable = usableRefs(settings, assistant, catalog);
  const listText = usable.length ? usable.join("、") : "（均不可用：服务商已删除或未配置 Key）";

  const wantedModel = requested?.model?.trim();
  if (wantedModel && !allowed.includes(wantedModel) && !usable.includes(wantedModel)) {
    throw new Error(`无法分派 ${wantedModel}：该助手可分派的模型为 ${listText}。`);
  }
  if (wantedModel && !catalog.current(wantedModel)) {
    throw new Error(
      `${wantedModel} 当前不可用（该模型的服务商已删除或未配置 Key）。可分派的模型为 ${listText}。`,
    );
  }

  const role = {
    ref: catalog.current(assistant.models?.work?.ref ?? settings.work.ref)?.ref,
    thinking: assistant.models?.work?.thinking ?? settings.work.thinking,
  };
  let ref = (wantedModel && catalog.current(wantedModel)?.ref) ?? defaultWorkRef(settings, assistant, catalog);
  if (!ref || !usable.includes(ref)) {
    if (!usable.length) throw new Error(`可分派的模型当前均不可用：${listText}。`);
    ref = usable[0];
  }

  const wants = settings.thinkingChoice === "fixed" ? undefined : requested?.thinking;
  if (wants !== undefined && !isThinkingLevel(wants)) {
    throw new Error(`思考档无效：可选值为 ${THINKING_LEVELS.join("、")}。`);
  }
  let thinking = thinkingFor(ref, settings, role, wants, catalog);

  let modelReason: string | undefined;
  if (input.hasImages) {
    const info = catalog.find(ref);
    if (!info?.input.includes("image") && !visionModelRef(settings, catalog)) {
      const withImage = usable.find((candidate) => catalog.find(candidate)?.input.includes("image"));
      if (!withImage) {
        throw new Error(
          `任务包含图片，但可分派的模型均不支持图片输入（${listText}）。请在「设置 → 模型」中添加支持图片输入的模型。`,
        );
      }
      modelReason = `任务包含图片，已更换为 ${nameOf(withImage, catalog)}`;
      ref = withImage;
      thinking = thinkingFor(ref, settings, role, wants, catalog);
    }
  }

  return { model: { ref, thinking }, ...(modelReason ? { modelReason } : {}) };
}

/** 设置里填的思考档只校验档位本身合法：模型没有这一档时不拒绝，用的时候往下收（见 fitThinking）。 */
function checkThinking(thinking: unknown): void {
  if (thinking === undefined) return;
  if (!isThinkingLevel(thinking)) throw new Error(`思考档无效：可选值为 ${THINKING_LEVELS.join("、")}。`);
}

/** PUT /api/settings 里 models 这一节的结构校验（可用性要现查，所以是异步的）。 */
export async function checkModelsPatch(
  patch: SettingsPatch,
  current: ModelSettings,
  catalog: ModelCatalog,
): Promise<void> {
  const next = patch.models;
  if (!next) return;
  await catalog.get();
  const currentRefs = new Set(current.roster.map((entry) => entry.ref));
  if (next.roster) {
    const seen = new Set<string>();
    for (const entry of next.roster) {
      const ref = typeof entry?.ref === "string" ? entry.ref.trim() : "";
      if (!ref) throw new Error("模型列表中存在空项。");
      if (seen.has(ref)) throw new Error(`模型列表中重复：${ref}。`);
      seen.add(ref);
      if (!catalog.find(ref) && !currentRefs.has(ref)) {
        throw new Error(`${ref} 当前不可用（该模型的服务商已删除或未配置 Key）。`);
      }
      checkThinking(entry.thinking);
    }
  }
  const rosterRefs = new Set((next.roster ?? current.roster).map((entry) => entry.ref));
  // 自定义思考档：走设置接口时也照规矩校验（界面用的是 /api/models/thinking）
  for (const [ref, levels] of Object.entries(next.thinking ?? {})) {
    if (!ref.trim()) throw new Error("思考档里存在空的模型项。");
    checkThinkingMap(levels);
  }
  // 只校补丁里真的改了的角色；只删名单里的模型时，角色会自动退到名单里的其他模型
  for (const [label, pick] of [
    ["对话", next.conversation],
    ["任务执行", next.work],
  ] as const) {
    if (!pick) continue;
    if (!pick.ref) throw new Error(`未选择${label}模型。`);
    if (!rosterRefs.has(pick.ref)) throw new Error(`${label}模型 ${pick.ref} 不在模型列表中。`);
    checkThinking(pick.thinking);
  }
  const checkBackgroundPick = (category: BackgroundModelCategory, pick: unknown) => {
    if (pick === undefined || pick === null) return;
    if (typeof pick !== "object" || Array.isArray(pick)) {
      throw new Error(`${BACKGROUND_MODEL_LABELS[category]}模型配置格式无效。`);
    }
    const raw = pick as Partial<ModelPick>;
    const ref = typeof raw.ref === "string" ? raw.ref.trim() : "";
    if (ref) {
      if (!rosterRefs.has(ref)) throw new Error(`${BACKGROUND_MODEL_LABELS[category]}模型 ${ref} 不在模型列表中。`);
      if (!catalog.find(ref)) throw new Error(`${BACKGROUND_MODEL_LABELS[category]}模型 ${ref} 当前不可用（该模型的服务商已删除或未配置 Key）。`);
    }
    checkThinking(raw.thinking);
  };
  if (next.suggest !== undefined && next.suggest !== null) {
    checkBackgroundPick("assist", next.suggest);
  }
  if (next.background !== undefined) {
    if (!next.background || typeof next.background !== "object" || Array.isArray(next.background)) {
      throw new Error("后台功能模型配置格式无效。");
    }
    for (const [key, pick] of Object.entries(next.background)) {
      if (!isBackgroundModelCategory(key)) {
        throw new Error(`后台功能模型不支持字段 ${key}。可选：${BACKGROUND_MODEL_CATEGORIES.join("、")}。`);
      }
      checkBackgroundPick(key, pick);
    }
  }
  if (next.vision !== undefined && next.vision !== null) {
    if (typeof next.vision !== "object" || Array.isArray(next.vision)) throw new Error("视图模型配置格式无效。");
    const raw = next.vision as Partial<ModelPick>;
    const ref = typeof raw.ref === "string" ? raw.ref.trim() : "";
    if (ref) {
      if (!rosterRefs.has(ref)) throw new Error(`视图模型 ${ref} 不在模型列表中。`);
      const info = catalog.find(ref);
      if (!info) throw new Error(`视图模型 ${ref} 当前不可用（该模型的服务商已删除或未配置 Key）。`);
      if (!info.input.includes("image")) throw new Error(`视图模型 ${ref} 不支持图片输入。`);
    }
    checkThinking(raw.thinking);
  }
}

/**
 * PATCH /api/assistants/:id 里的 models / abilities：不合法就抛错（http 回 400）。
 * models.allowed 为空数组 = 名单全部，等于没限制。
 */
export function checkAssistantModels(
  raw: { models?: Assistant["models"]; abilities?: Assistant["abilities"] },
  roster: RosterEntry[],
  catalog: ModelCatalog,
): { models?: Assistant["models"]; abilities?: Assistant["abilities"] } {
  const out: { models?: Assistant["models"]; abilities?: Assistant["abilities"] } = {};
  const rosterRefs = new Set(roster.map((entry) => entry.ref));
  if (raw.models) {
    const models: NonNullable<Assistant["models"]> = {};
    for (const key of ["conversation", "work"] as const) {
      const pick = raw.models[key];
      if (!pick) continue;
      const ref = typeof pick.ref === "string" ? pick.ref.trim() : "";
      if (!ref) continue; // 空 = 跟随全局
      if (!rosterRefs.has(ref)) throw new Error(`模型 ${ref} 不在模型列表中。`);
      if (!catalog.find(ref)) throw new Error(`模型 ${ref} 当前不可用（该模型的服务商已删除或未配置 Key）。`);
      checkThinking(pick.thinking);
      models[key] = { ref, thinking: pick.thinking };
    }
    if (raw.models.allowed) {
      const allowed = raw.models.allowed.map((ref) => String(ref));
      const unknown = allowed.filter((ref) => !rosterRefs.has(ref));
      if (unknown.length) throw new Error(`以下模型不在模型列表中：${unknown.join("、")}。`);
      models.allowed = allowed;
    }
    out.models = models;
  }
  if (raw.abilities) {
    out.abilities = {
      exec: raw.abilities.exec !== false,
      write: raw.abilities.write !== false,
      image: raw.abilities.image !== false,
    };
  }
  return out;
}
