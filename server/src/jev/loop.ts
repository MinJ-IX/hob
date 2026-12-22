// Jev 第一层浏览器小循环：观察 → SystemOne 选择 → 执行 → 再观察，直到 DONE / BLOCKED / 步数上限 / 出错。
// 完成时交主模型核对；受阻、出错或步数耗尽时把已执行步骤与当前页面交给主模型继续（第二层兜底）。
import type { Page } from "playwright-core";
import type { HobRuntime } from "../runtime.ts";
import {
  chooseJevAction,
  fieldContext,
  generateJevFieldText,
  type JevDecision,
  type JevDecisionConfig,
  type JevHistoryItem,
  type JevTextFieldResult,
  type JevTextConfig,
} from "./model.ts";
import {
  JevActionError,
  JevPageDriver,
  StalePageError,
  type JevAction,
  type JevDriver,
  type JevSnapshot,
} from "./snapshot.ts";

export const JEV_DEFAULT_MAX_STEPS = 60;
export const JEV_MAX_MAX_STEPS = 120;

export interface JevLoopStep extends JevHistoryItem {
  step: number;
  action: string;
  kind: string;
  choice: string;
  text?: string | null;
  page_changed: boolean | null;
  url?: string;
  operation?: string;
  target?: string | null;
  probability?: number;
  confidence?: number;
}

export interface JevLoopBaseResult {
  goal: string;
  steps: JevLoopStep[];
  finalUrl: string;
  finalTitle: string;
}

export type JevLoopResult =
  | (JevLoopBaseResult & { status: "done" })
  | (JevLoopBaseResult & { status: "blocked" | "max_steps" | "error"; reason: string });

export interface JevLoopOptions {
  runtime: Pick<HobRuntime, "pi" | "settings" | "models" | "home">;
  assistantId: string;
  page?: Page;
  driver?: JevDriver;
  decision: JevDecisionConfig;
  textConfig?: JevTextConfig;
  goal: string;
  maxSteps?: number;
  signal?: AbortSignal;
  choose?: (config: JevDecisionConfig, snapshot: JevSnapshot, goal: string, history: JevHistoryItem[]) => Promise<JevDecision>;
  generateText?: typeof generateJevFieldText;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stepSummary(steps: JevLoopStep[]): string[] {
  return steps.map((step) => {
    const bits = [`${step.step}. ${step.action}`, `(${step.kind})`];
    if (step.operation) bits.push(`操作 ${step.operation}`);
    if (typeof step.text === "string" && step.text) bits.push(`填写「${step.text}」`);
    if (step.page_changed === false) bits.push("页面未变化");
    if (step.url) bits.push(`页面 ${step.url}`);
    return bits.join(" ");
  });
}

/** 给主模型的交接文本：完成时请主模型核对；受阻/出错/超步时给出已做步骤和当前页面供接着干。 */
export function formatJevResult(result: JevLoopResult): string {
  const steps = result.steps.length ? stepSummary(result.steps) : ["（还没有执行任何步骤）"];
  const page = `${result.finalTitle || "（无标题）"} · ${result.finalUrl || "（未知页面）"}`;
  if (result.status === "done") {
    return [
      `Jev 第一层已完成目标：${result.goal}`,
      `当前页面：${page}`,
      `执行步骤（${result.steps.length} 步）：`,
      ...steps,
      "请主模型核对当前页面，确认目标全部满足后再回复用户；有疑点可继续用浏览器工具检查。",
    ].join("\n");
  }
  const label = result.status === "blocked" ? "受阻停手" : result.status === "max_steps" ? "达到步数上限" : "出错停下";
  return [
    `Jev 第一层${label}，交回主模型接着处理：${result.reason}`,
    `目标：${result.goal}`,
    `当前页面：${page}`,
    `已执行步骤（${result.steps.length} 步）：`,
    ...steps,
    "请主模型基于以上进度和当前页面继续完成目标，不要重复已经成功的步骤；必要时用 playwright-cli 或其他现有浏览器工具接手。",
  ].join("\n");
}

export async function runJevLoop(options: JevLoopOptions): Promise<JevLoopResult> {
  const maxSteps = Math.max(1, Math.min(JEV_MAX_MAX_STEPS, Math.trunc(options.maxSteps ?? JEV_DEFAULT_MAX_STEPS)));
  const choose = options.choose ?? chooseJevAction;
  const generateText = options.generateText ?? generateJevFieldText;
  const driver: JevDriver = options.driver ?? await JevPageDriver.connect(options.page as Page);
  const steps: JevLoopStep[] = [];
  let snapshot: JevSnapshot | undefined;
  let pendingText: { key: string; text: string; helper: JevTextFieldResult } | undefined;
  let decisions = 0;
  let staleRetries = 0;
  const result = (status: JevLoopResult["status"], reason?: string): JevLoopResult => {
    const base: JevLoopBaseResult = {
      goal: options.goal,
      steps,
      finalUrl: snapshot?.url ?? "",
      finalTitle: snapshot?.title ?? "",
    };
    return status === "done" ? { ...base, status } : { ...base, status, reason: reason ?? "未知原因" };
  };
  try {
    snapshot = await driver.observe();
    while (true) {
      options.signal?.throwIfAborted();
      if (steps.length >= maxSteps) {
        return result("max_steps", `已执行 ${steps.length} 步，达到上限 ${maxSteps} 步。`);
      }
      if (decisions >= maxSteps * 2 || staleRetries >= maxSteps * 2) {
        return result("blocked", "页面反复变化或决策次数过多，Jev 停手交回主模型。");
      }
      decisions += 1;
      let decision: JevDecision;
      try {
        decision = await choose(options.decision, snapshot, options.goal, steps);
      } catch (error) {
        return result("error", `Jev 决策失败：${errorMessage(error)}`);
      }
      const selected = decision.choice;
      if (selected === "DONE" || selected === "BLOCKED") {
        try {
          if (!(await driver.fresh(snapshot))) {
            staleRetries += 1;
            snapshot = await driver.observe();
            continue;
          }
        } catch (error) {
          staleRetries += 1;
          try {
            snapshot = await driver.observe();
            continue;
          } catch (observeError) {
            return result("error", `Jev 读取页面失败：${errorMessage(observeError)}`);
          }
        }
        return selected === "DONE"
          ? result("done")
          : result("blocked", "Jev 判断当前页面没有可继续推进的操作。");
      }
      const action: JevAction | undefined = snapshot.actions.find((item) => item.id === selected);
      if (!action) return result("error", `Jev 返回了页面上不存在的操作：${selected}`);
      let text: string | undefined;
      if (action.kind === "fill") {
        try {
          if (!(await driver.fresh(snapshot))) {
            staleRetries += 1;
            snapshot = await driver.observe();
            continue;
          }
        } catch (error) {
          staleRetries += 1;
          snapshot = await driver.observe();
          continue;
        }
        const context = fieldContext(options.goal, action, snapshot, steps);
        const key = JSON.stringify(context);
        if (pendingText?.key === key) {
          text = pendingText.text;
        } else {
          try {
            const generated = await generateText(options.runtime, options.assistantId, context, options.textConfig);
            text = generated.text;
            pendingText = { key, text, helper: generated };
          } catch (error) {
            return result("error", `Jev 生成输入文本失败：${errorMessage(error)}`);
          }
        }
      }
      try {
        await driver.act(action, snapshot, text);
      } catch (error) {
        if (error instanceof StalePageError) {
          pendingText = undefined;
          staleRetries += 1;
          snapshot = await driver.observe();
          continue;
        }
        if (error instanceof JevActionError && error.code === "select_unconfirmed") {
          return result("error", error.message);
        }
        if (error instanceof JevActionError && error.code === "text_missing") {
          return result("error", "Text helper returned no valid field value; nothing typed.");
        }
        return result("error", `Jev 执行操作失败：${errorMessage(error)}`);
      }
      pendingText = undefined;
      const previous = snapshot;
      let next: JevSnapshot;
      try {
        next = await driver.observe();
      } catch (error) {
        steps.push({
          step: steps.length + 1,
          action: action.label,
          kind: action.kind,
          choice: selected,
          text: text ?? null,
          operation: decision.operation,
          target: decision.target,
          probability: decision.probabilities[selected],
          confidence: decision.confidence,
          page_changed: null,
          url: previous.url,
        });
        return result("error", `操作后读取页面失败：${errorMessage(error)}`);
      }
      steps.push({
        step: steps.length + 1,
        action: action.label,
        kind: action.kind,
        choice: selected,
        text: text ?? null,
        operation: decision.operation,
        target: decision.target,
        probability: decision.probabilities[selected],
        confidence: decision.confidence,
        page_changed: next.fingerprint !== previous.fingerprint,
        url: next.url,
      });
      snapshot = next;
      const repeated = steps.slice(-3);
      if (repeated.length === 3 && repeated.every((step) => step.page_changed === false && step.kind !== "wait")) {
        return result("blocked", "连续 3 步页面没有变化，没有进展，交回主模型接着处理。");
      }
    }
  } catch (error) {
    return result("error", errorMessage(error));
  } finally {
    await driver.close().catch(() => {});
  }
}
