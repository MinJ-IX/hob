import { t } from "../../../shared/i18n.ts";
import { briefCompactionError } from "../text.ts";
import type { CompactionFailureInfo, CompactionReason } from "./guard.ts";

export { briefCompactionError };

/** 状态行显示的压缩中提示（不写入对话时间线，A51）。 */
export function compactionStartActivityLabel(): string {
  return t("正在压缩上下文…");
}

export type CompactionNoticeInput =
  | {
      outcome: "success";
      mode: "model" | "fallback";
      reason?: CompactionReason;
      /** 是否为后台闲置自动整理。 */
      isIdle?: boolean;
      /** 当前回合是否为定时任务（routine）触发。 */
      isRoutineTurn?: boolean;
      /** 同一会话在模型摘要恢复成功前，是否已提示过兜底摘要。 */
      fallbackAlreadyNotified?: boolean;
    }
  | {
      outcome: "failure";
      reason?: CompactionReason;
      /** 是否为后台闲置自动整理（false 且 reason=manual 表示用户主动压缩）。 */
      isIdle?: boolean;
      /** 扩展侧记录的结构化失败信息（如有）。 */
      failure?: CompactionFailureInfo;
      /** 未被扩展消费的原始错误文本（如外部报错）。 */
      rawError?: string;
      /** 是否为主动取消（用户点停止 / 会话关闭）。 */
      abortedByUser?: boolean;
      /** 同一断路器冷却窗口是否已经提示过。 */
      breakerAlreadyNotified?: boolean;
    };

/**
 * 判断一次压缩结束时是否应在对话时间线留一行提示，并返回对应文案（A51）：
 * - routine（常规阈值整理、闲置整理、定时任务回合）的模型摘要成功不刷屏，返回 undefined；
 * - 常规触发的兜底摘要在模型摘要恢复成功前只在第一次留一行，避免连续失败刷屏；非 routine 兜底仍留一行；
 * - 非主动取消的失败按实际原因留一行说明（超时、服务商临时故障、反缩水、兜底失败、断路器首次告警）；
 * - overflow 失败由 reportTurnFailure（#78 统一提示）承接，此处返回 undefined 避免重复刷两条。
 */
export function decideCompactionNotice(input: CompactionNoticeInput): string | undefined {
  if (input.outcome === "success") {
    const isRoutine =
      Boolean(input.isIdle) ||
      Boolean(input.isRoutineTurn) ||
      input.reason === "threshold" ||
      input.reason === undefined;
    if (input.mode === "fallback") {
      if (isRoutine && input.fallbackAlreadyNotified) return undefined;
      return t("摘要生成未成功，已改用简版摘要整理较早的对话，细节请以当前文件和实际状态为准。");
    }
    // routine 的成功压缩不刷屏：仅在状态行显示「正在压缩上下文…」
    if (isRoutine) return undefined;

    if (input.reason === "overflow") {
      return t("对话已达到上下文上限，已自动整理较早内容并继续。");
    }
    return t("已整理较早的对话内容。");
  }

  // 失败分支
  if (input.abortedByUser) return undefined;
  // overflow 失败由 router.reportTurnFailure 统一给出上下文上限提示，避免重复
  if (input.reason === "overflow") return undefined;

  const kind = input.failure?.kind;
  const blockReason = input.failure?.blockReason;

  // 静默门禁与结构性无操作不打扰用户
  if (kind === "user_aborted" || kind === "session_closed" || kind === "structural_no_op") {
    return undefined;
  }
  if (kind === "gate_blocked") {
    if (blockReason === "circuit_breaker" && !input.breakerAlreadyNotified) {
      return t("对话内容仍然较长，自动整理已暂时暂停，原对话内容已保留。可更换上下文更大的模型，或创建新话题继续。");
    }
    return undefined;
  }

  const manualUser = input.reason === "manual" && !input.isIdle;
  if (kind === "timeout") {
    return manualUser
      ? t("压缩上下文超时未能完成，原对话内容已保留。")
      : t("自动整理超时未能完成，原对话内容已保留。");
  }
  if (kind === "anti_growth") {
    return manualUser
      ? t("压缩上下文后未能缩减内容，原对话内容已保留。")
      : t("自动整理后未能缩减内容，原对话内容已保留。可更换上下文更大的模型，或创建新话题继续。");
  }
  if (kind === "fallback_failed") {
    return manualUser
      ? t("压缩上下文未能完成，原对话内容已保留。")
      : t("自动整理和简版摘要均未能缩减内容，原对话内容已保留。可更换上下文更大的模型，或创建新话题继续。");
  }

  const raw = input.failure?.message ?? input.rawError;
  if (!raw) return undefined;

  if (manualUser) {
    return t("压缩上下文未能完成（{error}），原对话内容已保留。", {
      error: briefCompactionError(raw),
    });
  }

  if (kind === "provider_error") {
    return t("自动整理对话未能完成（{error}），原对话内容已保留，稍后会再试。", {
      error: briefCompactionError(raw),
    });
  }

  return t("自动整理对话未能完成（{error}），原对话内容已保留。可更换上下文更大的模型，或创建新话题继续。", {
    error: briefCompactionError(raw),
  });
}
