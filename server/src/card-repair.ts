import { isAbnormalStopReason, parseReply, repairReply, type ReplySegment } from "simple-intelligent-ui";
import type { Place } from "../../shared/types.ts";
import { completeWithUsage } from "./background-usage.ts";
import { assistantForPlace, backgroundModelPick } from "./models.ts";
import { CARD_CHEATSHEET_ZH } from "./prompt.ts";
import type { HobRuntime } from "./runtime.ts";
import { textOfContent } from "./transcript.ts";

type CardSegment = Extract<ReplySegment, { type: "card" }>;

const REPAIR_TIMEOUT_MS = 45_000;
const REPAIR_SYSTEM_PROMPT = `你刚给用户写了一条回复，里面有一张卡片没写对，用户还没看到完整的样子。照要求只重写那一张卡片。\n\n${CARD_CHEATSHEET_ZH}`;

/**
 * 写完的回复里坏到用户看得出来的卡片（第几张，从 0 数）：半截标签把卡片截断了、字段按钮降成只读、组件原文露成了字。
 * 用户按停或出错收尾的不修：那一轮本来就没写完。
 */
export function degradedCards(text: string, stopReason?: string): number[] {
  if (isAbnormalStopReason(stopReason)) return [];
  const cards = parseReply(text).segments.filter((segment): segment is CardSegment => segment.type === "card");
  return cards.flatMap((card, index) => (card.degraded ? [index] : []));
}

/**
 * 让写这条回复的助手用「整理」模型（没单独选时跟随该对话的对话模型）把坏掉的卡片逐张重写，换回原文里原来的位置，前后的文字不动。
 * 返回修好后的全文；一张也没修成（没配模型、调用失败、重写的还是坏的）返回 null，调用方照原文显示。
 */
export async function repairCards(runtime: HobRuntime, assistantId: string, text: string, indices: readonly number[], place?: Place): Promise<string | null> {
  const assistant = runtime.store.assistant(assistantId);
  if (!assistant || !indices.length) return null;
  await runtime.models.get();
  const settings = runtime.settings.settings.models;
  const effective = assistantForPlace(runtime.store, assistant, place, runtime.models, settings);
  const picked = backgroundModelPick("upkeep", settings, runtime.models, { assistant: effective, thinking: "off" });
  if (!picked) return null;
  const model = await runtime.pi.model(picked.ref);
  const piRuntime = await runtime.pi.runtime();
  const { reply, repaired } = await repairReply(
    text,
    async (prompt) => {
      try {
        const response = await completeWithUsage(
          piRuntime,
          model,
          {
            systemPrompt: REPAIR_SYSTEM_PROMPT,
            messages: [{ role: "user", content: `你上一条回复的原文：\n\n${text}\n\n${prompt}`, timestamp: Date.now() }],
          },
          { reasoning: "off", maxTokens: 8000, signal: AbortSignal.timeout(REPAIR_TIMEOUT_MS), disableContinuation: true } as unknown as Parameters<typeof piRuntime.completeSimple>[2],
          { home: runtime.home, source: "chat", assistantId },
        );
        if (response.stopReason === "error" || response.stopReason === "aborted") return null;
        return textOfContent(response.content);
      } catch (error) {
        console.error("重写卡片失败：", error instanceof Error ? error.message : String(error));
        return null;
      }
    },
    { indices },
  );
  return repaired.length ? reply : null;
}
