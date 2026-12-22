// 后台功能单独调一次模型的用量：推荐提问、首页推荐、话题起名、头像标志物、视图模型这几处不走会话文件，
// 服务商回的 usage 在这里追加一行（system/background-usage.jsonl），消耗页按来源分开算。
// 动态用它自己的会话文件统计，主动联系是主对话里带 proactive 标记的一轮，都不进这个文件。
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import type { UsageSource } from "../../shared/types.ts";
import { systemDir } from "./config.ts";

/** 记在这个文件里的来源：都是单独调 completeSimple 的。 */
export type BackgroundUsageSource = Extract<UsageSource, "chat" | "follow-up" | "home" | "topic-name" | "look" | "avatar-cast" | "vision">;

export interface BackgroundUsageRecord {
  at: string;
  source: BackgroundUsageSource;
  assistantId: string;
  provider: string;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export function backgroundUsageFile(home: string): string {
  return join(systemDir(home), "background-usage.jsonl");
}

function tokens(message: AssistantMessage): { provider: string; model: string; input: number; output: number; cacheRead: number; cacheWrite: number } | undefined {
  const usage = message.usage;
  if (!usage) return undefined;
  const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);
  const record = { provider: message.provider, model: message.model, input: num(usage.input), output: num(usage.output), cacheRead: num(usage.cacheRead), cacheWrite: num(usage.cacheWrite) };
  if (!record.provider || !record.model) return undefined;
  if (!record.input && !record.output && !record.cacheRead && !record.cacheWrite) return undefined;
  return record;
}

/** 把一次后台调用的用量追加到文件里；写不进去只记日志，不挡这一轮。 */
export function recordBackgroundUsage(home: string, source: BackgroundUsageSource, assistantId: string, message: AssistantMessage, at: Date = new Date()): void {
  const used = tokens(message);
  if (!used) return;
  const record: BackgroundUsageRecord = { at: at.toISOString(), source, assistantId, ...used };
  try {
    const file = backgroundUsageFile(home);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(record)}\n`);
  } catch (error) {
    console.error("记录后台用量失败：", error instanceof Error ? error.message : String(error));
  }
}

/**
 * 调一次模型并把用量记到来源上。home 不给（单元测试直接调生成函数）就不记。
 * 返回原始回复，调用方照旧看 stopReason / 正文。
 */
export async function completeWithUsage(
  // 第三项各家调用点传的是 pi 引擎的 SimpleStreamOptions，形状随版本变；这里只转手，不碰内容
  runtime: { completeSimple: (model: Model<any>, context: Context, options?: any) => Promise<AssistantMessage> },
  model: Model<any>,
  context: Context,
  options: any,
  usage: { home?: string; source: BackgroundUsageSource; assistantId?: string },
): Promise<AssistantMessage> {
  const response = await runtime.completeSimple(model, context, options);
  if (usage.home && usage.assistantId) recordBackgroundUsage(usage.home, usage.source, usage.assistantId, response);
  return response;
}
