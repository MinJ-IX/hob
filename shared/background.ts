// 后台功能：开关默认值与模型选择辅助。
// 前后端共用：设置页写值、服务端在每个调用模型之前判断这一次要不要跑以及用哪个模型。
import type {
  BackgroundModelCategory,
  BackgroundModelSettings,
  BackgroundSettings,
  CompactionMode,
  GeneralSettings,
  ModelPick,
  ModelSettings,
} from "./types.ts";

export const DEFAULT_BACKGROUND: BackgroundSettings = {
  followUp: true,
  homeSuggestions: true,
  sedimentHint: true,
  topicName: true,
  lookEmblem: true,
};

/** 开关名：设置页一行一个，顺序也按这张表。 */
export const BACKGROUND_SWITCHES = ["followUp", "homeSuggestions", "sedimentHint", "topicName", "lookEmblem"] as const;

/** 能单独选模型的后台功能分类：设置页、校验、技能核对共用这份顺序。 */
export const BACKGROUND_MODEL_CATEGORIES = ["assist", "feed", "upkeep", "proactive"] as const satisfies readonly BackgroundModelCategory[];

/** 各后台分类的中文名称（日志、报错、工具摘要和技能核对共用）。 */
export const BACKGROUND_MODEL_LABELS: Record<BackgroundModelCategory, string> = {
  assist: "辅助",
  feed: "动态",
  upkeep: "整理",
  proactive: "主动联系",
};

/** 未单独选模型时各分类默认跟随的角色：辅助跟随对话模型，动态跟随任务执行模型，整理跟随当前会话模型。 */
export const BACKGROUND_MODEL_FALLBACK: Record<BackgroundModelCategory, "conversation" | "work" | "session"> = {
  assist: "conversation",
  feed: "work",
  upkeep: "session",
  proactive: "conversation",
};

export function isBackgroundModelCategory(value: unknown): value is BackgroundModelCategory {
  return typeof value === "string" && (BACKGROUND_MODEL_CATEGORIES as readonly string[]).includes(value);
}

/** 从模型设置里读压缩方式：只有明确写了 basic 才是基础压缩，其余（含旧设置文件缺这个字段）都是智能压缩。 */
export function compactionModeOf(models: Pick<ModelSettings, "compaction">): CompactionMode {
  return models.compaction === "basic" ? "basic" : "smart";
}

/** 从 ModelSettings 读出某个后台分类已选的模型（兼容旧的 suggest 字段，并入 assist）。 */
export function savedBackgroundModel(
  models: Pick<ModelSettings, "background" | "suggest">,
  category: BackgroundModelCategory,
): ModelPick | undefined {
  const pick = models.background?.[category] ?? (category === "assist" ? models.suggest : undefined);
  return pick?.ref?.trim() ? { ref: pick.ref.trim(), thinking: pick.thinking } : undefined;
}

/** 列出全部已单独选模型的后台分类（已合并旧 suggest）。 */
export function configuredBackgroundModels(
  models: Pick<ModelSettings, "background" | "suggest">,
): BackgroundModelSettings {
  const out: BackgroundModelSettings = {};
  for (const category of BACKGROUND_MODEL_CATEGORIES) {
    const pick = savedBackgroundModel(models, category);
    if (pick) out[category] = pick;
  }
  return out;
}

/** 把局部补丁（background 或旧 suggest）合并到已有后台模型配置上；ref 为空或 null 表示清空为跟随默认模型。 */
export function mergeBackgroundModels(
  current: Pick<ModelSettings, "background" | "suggest">,
  patch: Pick<Partial<ModelSettings>, "background" | "suggest">,
): BackgroundModelSettings | undefined {
  const next: BackgroundModelSettings = configuredBackgroundModels(current);
  const patchBg = patch.background && typeof patch.background === "object" && !Array.isArray(patch.background) ? patch.background : undefined;
  const hasExplicitAssist = Boolean(patchBg && Object.prototype.hasOwnProperty.call(patchBg, "assist"));
  if (!hasExplicitAssist && patch.suggest !== undefined) {
    const raw = patch.suggest as ModelPick | null;
    if (raw?.ref?.trim()) next.assist = { ref: raw.ref.trim(), thinking: raw.thinking };
    else delete next.assist;
  }
  if (patchBg) {
    for (const [key, raw] of Object.entries(patchBg)) {
      if (!isBackgroundModelCategory(key)) continue;
      const pick = raw as ModelPick | null | undefined;
      if (pick?.ref?.trim()) next[key] = { ref: pick.ref.trim(), thinking: pick.thinking };
      else delete next[key];
    }
  }
  return Object.keys(next).length ? next : undefined;
}

/** 旧设置没有 background、或只有其中几项时：缺的按开，认不出的值退回开。 */
export function backgroundSettings(general: Pick<GeneralSettings, "background">): BackgroundSettings {
  const saved = general.background as Partial<BackgroundSettings> | undefined;
  const pick = (key: keyof BackgroundSettings): boolean => (typeof saved?.[key] === "boolean" ? saved[key] : DEFAULT_BACKGROUND[key]);
  return {
    followUp: pick("followUp"),
    homeSuggestions: pick("homeSuggestions"),
    sedimentHint: pick("sedimentHint"),
    topicName: pick("topicName"),
    lookEmblem: pick("lookEmblem"),
  };
}
