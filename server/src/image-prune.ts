// 历史图片瘦身：发请求前把历史里较早的图片块换成文字占位，会话记录本身不动。
import type { ImagePruneSettings } from "../../shared/types.ts";

export const DEFAULT_IMAGE_PRUNE_KEEP = 3;
export const IMAGE_PRUNE_KEEP_MIN = 1;
export const IMAGE_PRUNE_KEEP_MAX = 20;
export const IMAGE_PRUNE_PLACEHOLDER = "[此处曾有一张图片，已省略]";

export const DEFAULT_IMAGE_PRUNE_SETTINGS: ImagePruneSettings = {
  enabled: false,
  keep: DEFAULT_IMAGE_PRUNE_KEEP,
  models: [],
};

/** 补齐默认值并钳制保留张数：enabled 默认关，keep 默认 3、范围 1–20，models 去空去重。 */
export function normalizeImagePrune(raw: unknown): ImagePruneSettings {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Partial<ImagePruneSettings> : {};
  const rawKeep = typeof input.keep === "number" && Number.isFinite(input.keep)
    ? Math.trunc(input.keep)
    : DEFAULT_IMAGE_PRUNE_KEEP;
  const keep = Math.min(IMAGE_PRUNE_KEEP_MAX, Math.max(IMAGE_PRUNE_KEEP_MIN, rawKeep));
  const models = Array.isArray(input.models)
    ? [...new Set(input.models.filter((value): value is string => typeof value === "string").map((value) => value.trim()).filter(Boolean))]
    : [];
  return { enabled: input.enabled === true, keep, models };
}

/** 这次请求是否应当做历史图片瘦身：开关打开，且 models 为空（全部）或包含当前模型 ref。 */
export function imagePruneApplies(settings: ImagePruneSettings | undefined | null, modelRef: string): boolean {
  if (!settings?.enabled) return false;
  const models = Array.isArray(settings.models) ? settings.models : [];
  return models.length === 0 || models.includes(modelRef);
}

type ContentBlock = { type?: unknown; [key: string]: unknown };
type PrunableMessage = { content?: unknown; [key: string]: unknown };

/**
 * 从历史末尾往前数 image 块，保留最近 keep 张真图，更早的 image 块原地替换为文字占位。
 * 不修改输入的消息对象；没有需要替换的图片时原样返回输入数组。
 */
export function pruneHistoryImages<M>(
  messages: readonly M[],
  options: { keep?: number } = {},
): M[] {
  const keep = normalizeImagePrune({ keep: options.keep }).keep;
  let remaining = keep;
  let changed = false;
  const next = messages.slice();
  const items = messages as unknown as readonly PrunableMessage[];
  for (let i = items.length - 1; i >= 0; i--) {
    const message = items[i]!;
    const content = message.content;
    if (!Array.isArray(content)) continue;
    let blocks: ContentBlock[] | undefined;
    for (let j = content.length - 1; j >= 0; j--) {
      const block = content[j] as ContentBlock | undefined;
      if (!block || typeof block !== "object" || block.type !== "image") continue;
      if (remaining > 0) {
        remaining -= 1;
        continue;
      }
      if (!blocks) blocks = content.slice() as ContentBlock[];
      blocks[j] = { type: "text", text: IMAGE_PRUNE_PLACEHOLDER };
      changed = true;
    }
    if (blocks) {
      next[i] = { ...message, content: blocks } as unknown as M;
    }
  }
  return changed ? next : (messages as unknown as M[]);
}
