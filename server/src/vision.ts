// 视图模型：主模型（对话或任务）不支持图片输入时，把图片交给单独选的视图模型转成文字描述，
// 主模型只读描述。设置里没选或不可用时返回 undefined，调用方保持原来的「看不了图」行为。
import type { ImageContent } from "@earendil-works/pi-ai";
import { resizeImage } from "@earendil-works/pi-coding-agent";
import { THINKING_LEVELS } from "../../shared/thinking.ts";
import type { ModelSettings } from "../../shared/types.ts";
import { completeWithUsage } from "./background-usage.ts";
import type { ModelCatalog } from "./models.ts";
import type { HobRuntime } from "./runtime.ts";
import { textOfContent } from "./transcript.ts";

type VisionRuntime = Pick<HobRuntime, "pi" | "home" | "settings" | "models">;

const VISION_PROMPT = "请仔细看这些图片，用中文把每张图片的内容客观、具体地描述出来（按顺序标注「图片 1」「图片 2」……），包括关键文字、数字、界面元素、人物动作和场景细节；只描述看到的内容，不要猜测或补全看不清的部分。";

/** 视图模型转写结果：成功带描述文字，失败带原因；没选视图模型或没有图片时整个结果是 undefined。 */
export type VisionDescription = { ok: true; text: string } | { ok: false; error: string };

/** 拼成给主模型看的文本：成功带标签，失败带原因。 */
export function formatVisionDescription(description: VisionDescription): string {
  return description.ok ? `[视图模型图片描述]\n${description.text}` : `（视图模型描述图片失败：${description.error}）`;
}

/** 设置里的视图模型：没设、不在名单或服务商不可用时都算没有。 */
export function visionModelRef(settings: ModelSettings, catalog: ModelCatalog): string | undefined {
  const ref = settings.vision?.ref;
  if (!ref) return undefined;
  const info = catalog.find(ref);
  return info?.input.includes("image") ? ref : undefined;
}

/** 视图模型的思考档：按设置里的档，模型没有这一档就往下取最近的一档。 */
function visionThinking(settings: ModelSettings, catalog: ModelCatalog, ref: string) {
  const levels = catalog.find(ref)?.thinkingLevels ?? ["off"];
  const rank = THINKING_LEVELS.indexOf(settings.vision?.thinking ?? "off");
  return [...levels].reverse().find((level) => THINKING_LEVELS.indexOf(level) <= rank) ?? "off";
}

/**
 * 把图片交给视图模型转成文字描述。没有可用视图模型或没有图片返回 undefined；
 * 调用失败返回 { ok: false, error }，不抛错，调用方按失败处理并照常继续。
 */
export async function describeImages(
  runtime: VisionRuntime,
  assistantId: string | undefined,
  images: ImageContent[],
  options: { timeoutMs?: number; maxTokens?: number } = {},
): Promise<VisionDescription | undefined> {
  if (!images.length) return undefined;
  const ref = visionModelRef(runtime.settings.settings.models, runtime.models);
  if (!ref) return undefined;
  try {
    const model = await runtime.pi.model(ref);
    const piRuntime = await runtime.pi.runtime();
    const blocks: Array<{ type: "text"; text: string } | ImageContent> = [{ type: "text", text: VISION_PROMPT }];
    for (const image of images) {
      const resized = await resizeImage(Buffer.from(image.data, "base64"), image.mimeType, { maxWidth: 1568, maxHeight: 1568, maxBytes: 1_000_000, jpegQuality: 85 }).catch(() => null);
      blocks.push(resized ? { type: "image", data: resized.data, mimeType: resized.mimeType } : image);
    }
    const response = await completeWithUsage(
      piRuntime,
      model,
      { messages: [{ role: "user", content: blocks, timestamp: Date.now() }] },
      { reasoning: visionThinking(runtime.settings.settings.models, runtime.models, ref), maxTokens: options.maxTokens ?? 1024, signal: AbortSignal.timeout(options.timeoutMs ?? 60_000), disableContinuation: true } as unknown as Parameters<typeof piRuntime.completeSimple>[2],
      { home: runtime.home, source: "vision", assistantId },
    );
    if (response.stopReason === "error" || response.stopReason === "aborted") {
      const reason = response.errorMessage || (response.stopReason === "aborted" ? "超时没有回答" : "模型没有给出回答");
      return { ok: false, error: reason };
    }
    const text = textOfContent(response.content).trim();
    return text ? { ok: true, text } : { ok: false, error: "模型没有给出图片描述" };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
