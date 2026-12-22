// Jev 第一层浏览器小循环：观察 → SystemOne 选择 → 执行 → 再观察，直到 DONE / BLOCKED / 预算耗尽 / 出错。
// v2：预算拆分（步数/决策次数/连续无进展/总时长）、滚动不算页面变化、BLOCKED 自动滚动扫描、
// 内部页识别、DONE 确定性 check、详细诊断与每步延迟/置信度。
import type { Page } from "playwright-core";
import type { Assistant } from "../../../shared/types.ts";
import type { HobRuntime } from "../runtime.ts";
import {
  chooseJevAction,
  fieldContext,
  generateJevFieldText,
  type JevCheck,
  type JevDecision,
  type JevDecisionConfig,
  type JevHistoryItem,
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
export const JEV_DEFAULT_TIMEOUT_SEC = 180;
export const JEV_DEFAULT_MAX_NO_PROGRESS = 5;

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
  latency_ms?: number;
  action_ms?: number;
  outcome?: string;
  max_probability?: number;
  new_tab?: boolean;
}

export type JevReasonCode =
  | "done"
  | "no_actions"
  | "all_disabled"
  | "all_covered"
  | "no_progress"
  | "repeated_action"
  | "budget_steps"
  | "budget_decisions"
  | "budget_time"
  | "internal_page"
  | "error";

export interface JevLoopBaseResult {
  goal: string;
  steps: JevLoopStep[];
  finalUrl: string;
  finalTitle: string;
  elapsed_ms: number;
  decisions: number;
  pageChanges: number;
  scrolls: number;
  finalText?: string;
  lastOutcome?: string;
  diagnostics?: string;
  code?: JevReasonCode;
}

export type JevLoopResult =
  | (JevLoopBaseResult & { status: "done" })
  | (JevLoopBaseResult & { status: "blocked" | "max_steps" | "error"; reason: string });

export interface JevLoopOptions {
  runtime: Pick<HobRuntime, "pi" | "settings" | "models" | "home">;
  assistantId: string;
  /** 已叠加群/话题/助手覆盖的生效助手模型视图；用于 TYPE_TEXT 回退到正确的助手对话模型。 */
  assistant?: Assistant;
  /** 桌面工具封装的当前屏幕/接管校验；每轮决策前确认屏幕没被切走或接管。 */
  verifyCurrent?: () => void;
  page?: Page;
  driver?: JevDriver;
  decision: JevDecisionConfig;
  textConfig?: JevTextConfig;
  goal: string;
  maxSteps?: number;
  /** 总时长上限（秒），默认 180。 */
  timeoutSec?: number;
  /** 决策次数上限，默认 maxSteps * 2。 */
  maxDecisions?: number;
  /** 连续无变化次数上限，默认 5。 */
  maxNoProgress?: number;
  /** 测试可注入时钟（毫秒）。 */
  now?: () => number;
  signal?: AbortSignal;
  choose?: (config: JevDecisionConfig, snapshot: JevSnapshot, goal: string, history: JevHistoryItem[]) => Promise<JevDecision>;
  generateText?: typeof generateJevFieldText;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const INTERNAL_URL_RE = /^(?:chrome|edge|about|devtools|view-source|chrome-extension|moz-extension|opera|brave|vivaldi|arc):/i;

/** chrome://、edge://、about:、devtools://、view-source: 等浏览器内部页无法用网页操作推进。 */
export function isInternalUrl(url: string): boolean {
  return INTERNAL_URL_RE.test((url ?? "").trim());
}

/** 确定性 DONE 核对（url_contains / text_contains / element_exists / value_equals）。 */
export function evaluateJevCheck(
  snapshot: JevSnapshot,
  check: JevCheck,
): { ok: boolean; detail: string } {
  const wanted = check.value ?? "";
  if (check.type === "url_contains") {
    const ok = snapshot.url.includes(wanted);
    return { ok, detail: ok ? `url 包含「${wanted}」` : `url「${snapshot.url}」不包含「${wanted}」` };
  }
  if (check.type === "text_contains") {
    const ok = snapshot.text.toLowerCase().includes(wanted.toLowerCase());
    return { ok, detail: ok ? `可见文本包含「${wanted}」` : `可见文本不包含「${wanted}」` };
  }
  if (check.type === "element_exists") {
    const elements = snapshot.actions.filter((a) => a.node !== undefined);
    const ok = wanted
      ? elements.some((a) => `${a.role ?? ""} ${a.label}`.toLowerCase().includes(wanted.toLowerCase()))
      : elements.length > 0;
    return { ok, detail: ok ? `存在元素「${wanted || "任意交互元素"}」` : `未找到元素「${wanted}」` };
  }
  if (check.type === "value_equals") {
    const elements = snapshot.actions.filter((a) => a.node !== undefined);
    const candidates = check.target ? elements.filter((a) => a.id === check.target) : elements;
    const ok = candidates.some((a) => (a.value ?? a.current_value ?? "") === wanted);
    return { ok, detail: ok ? `字段值等于「${wanted}」` : `没有字段的值等于「${wanted}」` };
  }
  return { ok: false, detail: `不支持的 check 类型：${String((check as { type?: unknown }).type)}` };
}

function stepSummary(steps: JevLoopStep[]): string[] {
  return steps.map((step) => {
    const bits = [`${step.step}. ${step.action}`, `(${step.kind})`];
    if (step.operation) bits.push(`操作 ${step.operation}`);
    if (typeof step.text === "string" && step.text) bits.push(`填写「${step.text}」`);
    if (step.new_tab) bits.push("新标签页");
    if (step.outcome) bits.push(`结果 ${step.outcome}`);
    else if (step.page_changed === false) bits.push("页面未变化");
    if (typeof step.latency_ms === "number") bits.push(`latency ${step.latency_ms}ms`);
    if (typeof step.action_ms === "number") bits.push(`动作 ${step.action_ms}ms`);
    if (typeof step.confidence === "number") {
      const maxP = typeof step.max_probability === "number" ? step.max_probability : step.probability;
      bits.push(`confidence ${step.confidence.toFixed(2)}${typeof maxP === "number" ? ` (p ${maxP.toFixed(2)})` : ""}`);
    }
    if (step.url) bits.push(`页面 ${step.url}`);
    return bits.join(" ");
  });
}

function totalsLine(result: JevLoopResult): string {
  return `总耗时 ${Math.round(result.elapsed_ms)}ms，步数 ${result.steps.length}，页面变化 ${result.pageChanges} 次，滚动 ${result.scrolls} 次，决策 ${result.decisions} 次。`;
}

/** 给主模型的交接文本：完成时附页面证据请主模型核对；受阻/出错/超预算时给出已做步骤和当前页面供接着干。 */
export function formatJevResult(result: JevLoopResult): string {
  const steps = result.steps.length ? stepSummary(result.steps) : ["（还没有执行任何步骤）"];
  const page = `${result.finalTitle || "（无标题）"} · ${result.finalUrl || "（未知页面）"}`;
  if (result.status === "done") {
    const excerpt = (result.finalText ?? "").replace(/\s+/g, " ").trim().slice(0, 1500);
    return [
      `Jev 第一层已完成目标：${result.goal}`,
      `当前页面：${page}`,
      "页面证据：",
      `- 最终 URL：${result.finalUrl || "（未知）"}`,
      `- 标题：${result.finalTitle || "（无标题）"}`,
      `- 最后一步结果：${result.lastOutcome ?? "（无操作步骤）"}`,
      `- 可见文本节选：${excerpt || "（空）"}`,
      `执行步骤（${result.steps.length} 步）：`,
      ...steps,
      totalsLine(result),
      ...(result.diagnostics ? [`诊断：${result.diagnostics}`] : []),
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
    totalsLine(result),
    ...(result.code ? [`原因代码：${result.code}`] : []),
    ...(result.diagnostics ? [`诊断：${result.diagnostics}`] : []),
    "请主模型基于以上进度和当前页面继续完成目标，不要重复已经成功的步骤；必要时用 playwright-cli 或其他现有浏览器工具接手。",
  ].join("\n");
}

function snapshotDiagnostics(snapshot: JevSnapshot | undefined): string {
  if (!snapshot) return "无页面快照";
  const elements = snapshot.actions.filter((a) => a.node !== undefined);
  const offscreen = elements.filter((a) => a.in_viewport === false).length;
  const covered = elements.filter((a) => a.covered === true).length;
  const disabled = elements.filter((a) => a.disabled === true).length;
  const actionable = elements.filter((a) => !a.disabled && !a.covered).length;
  return `候选=${elements.length} 可操作=${actionable} 视口外=${offscreen} 遮挡=${covered} 禁用=${disabled} 滚动 y=${snapshot.scroll?.y ?? 0}/${snapshot.scroll?.height ?? snapshot.h} url=${snapshot.url}`;
}

function classifyBlocked(snapshot: JevSnapshot): { code: JevReasonCode; reason: string } {
  const elements = snapshot.actions.filter((a) => a.node !== undefined);
  if (elements.length === 0) return { code: "no_actions", reason: "当前页面没有可操作的交互元素。" };
  if (elements.every((a) => a.disabled === true)) {
    return { code: "all_disabled", reason: "当前页面的候选控件全部处于 disabled 状态。" };
  }
  const actionable = elements.filter((a) => !a.disabled && !a.covered);
  const covered = elements.filter((a) => a.covered === true);
  if (actionable.length === 0 && covered.length > 0) {
    return { code: "all_covered", reason: "当前页面的候选控件全部被遮挡。" };
  }
  return { code: "no_actions", reason: "Jev 判断当前页面没有可继续推进的操作。" };
}

function hasScanCandidates(snapshot: JevSnapshot): boolean {
  return snapshot.actions.some(
    (a) => a.node !== undefined && !a.disabled && (a.in_viewport === false || a.covered === true),
  );
}

function decisionLatency(decision: JevDecision, wallMs: number): number {
  return typeof decision.latency_ms === "number" && Number.isFinite(decision.latency_ms)
    ? decision.latency_ms
    : wallMs;
}

function maxProbability(decision: JevDecision): number {
  const values = Object.values(decision.probabilities ?? {}).filter((n) => typeof n === "number" && Number.isFinite(n));
  if (!values.length) return decision.confidence;
  return Math.max(...values, decision.confidence);
}

/** 稳定的动作去重 key：kind + node + fill 文本 / select 值；scroll 按方向。 */
function actionKey(action: JevAction, text?: string): string {
  if (action.kind === "scroll") return `scroll:${(action.delta ?? 0) >= 0 ? "down" : "up"}`;
  const node = action.node ?? action.id;
  if (action.kind === "fill") return `fill:${node}:${text ?? ""}`;
  if (action.kind === "select") return `select:${node}:${action.value ?? ""}`;
  return `${action.kind}:${node}`;
}

export async function runJevLoop(options: JevLoopOptions): Promise<JevLoopResult> {
  const maxSteps = Math.max(1, Math.min(JEV_MAX_MAX_STEPS, Math.trunc(options.maxSteps ?? JEV_DEFAULT_MAX_STEPS)));
  const maxDecisions = Math.max(1, Math.trunc(options.maxDecisions ?? maxSteps * 2));
  const maxNoProgress = Math.max(1, Math.trunc(options.maxNoProgress ?? JEV_DEFAULT_MAX_NO_PROGRESS));
  const timeoutSec = Math.max(0.001, Number.isFinite(options.timeoutSec) ? Number(options.timeoutSec) : JEV_DEFAULT_TIMEOUT_SEC);
  const timeoutMs = Math.round(timeoutSec * 1000);
  const now = options.now ?? (() => Date.now());
  const started = now();
  const choose = options.choose ?? chooseJevAction;
  const generateText = options.generateText ?? generateJevFieldText;
  const driver: JevDriver = options.driver ?? await JevPageDriver.connect(options.page as Page);
  const consumeNewTab = () => driver.consumeNewTab?.() ?? false;
  const steps: JevLoopStep[] = [];
  let snapshot: JevSnapshot | undefined;
  let decisions = 0;
  let staleRetries = 0;
  let pageChanges = 0;
  let scrolls = 0;
  let noProgress = 0;
  let lastOutcome: string | undefined;
  const feedback: JevHistoryItem[] = [];
  const triedNoChange = new Set<string>();
  const warnedRepeated = new Set<string>();

  const result = (
    status: JevLoopResult["status"],
    reason?: string,
    code?: JevReasonCode,
  ): JevLoopResult => {
    const base: JevLoopBaseResult = {
      goal: options.goal,
      steps,
      finalUrl: snapshot?.url ?? "",
      finalTitle: snapshot?.title ?? "",
      elapsed_ms: Math.max(0, now() - started),
      decisions,
      pageChanges,
      scrolls,
      finalText: snapshot?.text ?? "",
      lastOutcome,
      diagnostics: snapshotDiagnostics(snapshot),
      code: code ?? (status === "done" ? "done" : "error"),
    };
    return status === "done" ? { ...base, status } : { ...base, status, reason: reason ?? "未知原因" };
  };

  const internalPageResult = (): JevLoopResult => result(
    "blocked",
    `当前是浏览器内部页面（${snapshot?.url ?? "未知"}），Jev 无法操作；请主模型先用浏览器工具 open 到一个真实网页再交给 Jev。`,
    "internal_page",
  );

  const remainingMs = () => timeoutMs - (now() - started);
  const budgetTime = () => result("blocked", `总耗时达到上限 ${Math.round(timeoutMs / 1000)} 秒，Jev 停手交回主模型。`, "budget_time");
  const pageScrollable = (s: JevSnapshot) => (s.scroll?.height ?? s.h ?? 0) > (s.h || 0) + 2;
  try {
    snapshot = await driver.observe();
    consumeNewTab();
    if (isInternalUrl(snapshot.url)) return internalPageResult();
    let scanned = false;
    let reselectUsed = false;
    while (true) {
      options.signal?.throwIfAborted();
      options.verifyCurrent?.();
      if (remainingMs() <= 0) return budgetTime();
      if (steps.length >= maxSteps) {
        return result("max_steps", `已执行 ${steps.length} 步，达到上限 ${maxSteps} 步。`, "budget_steps");
      }
      if (staleRetries >= maxDecisions) {
        return result("blocked", "页面反复变化或连续重试次数过多，Jev 停手交回主模型。", "budget_decisions");
      }
      if (decisions >= maxDecisions) {
        return result("blocked", `决策次数达到上限 ${maxDecisions} 次，Jev 停手交回主模型。`, "budget_decisions");
      }
      if (isInternalUrl(snapshot.url)) return internalPageResult();
      decisions += 1;
      const decisionStarted = now();
      let decision: JevDecision;
      try {
        decision = await choose(
          { ...options.decision, timeoutMs: Math.max(1, remainingMs()) },
          snapshot,
          options.goal,
          [...steps, ...feedback],
        );
      } catch (error) {
        if (remainingMs() <= 0) return budgetTime();
        return result("error", `Jev 决策失败：${errorMessage(error)}`, "error");
      }
      if (remainingMs() <= 0) return budgetTime();
      const selected = decision.choice;
      const latencyMs = decisionLatency(decision, now() - decisionStarted);
      if (selected === "DONE" || selected === "BLOCKED") {
        try {
          if (!(await driver.fresh(snapshot))) {
            staleRetries += 1;
            snapshot = await driver.observe();
            consumeNewTab();
            continue;
          }
        } catch (error) {
          staleRetries += 1;
          try {
            snapshot = await driver.observe();
            consumeNewTab();
            continue;
          } catch (observeError) {
            return result("error", `Jev 读取页面失败：${errorMessage(observeError)}`, "error");
          }
        }
        if (selected === "DONE") {
          if (decision.check) {
            const verdict = evaluateJevCheck(snapshot, decision.check);
            if (!verdict.ok) {
              feedback.push({
                action: "CHECK_FAILED",
                kind: "check",
                note: `DONE check failed (${decision.check.type}): ${verdict.detail}. Keep working until it holds.`,
                page_changed: false,
              });
              continue;
            }
          }
          return result("done", undefined, "done");
        }
        // BLOCKED：若页面可滚动且还有视口外/被遮挡候选，先自动滚动扫描（向下最多 3 屏，必要时向上），再问一次
        if (!scanned && hasScanCandidates(snapshot) && pageScrollable(snapshot)) {
          scanned = true;
          const stepDelta = Math.max(300, Math.round((snapshot.h || 600) * 0.85));
          const scrollStep = async (delta: number): Promise<"moved" | "stopped" | "internal" | "error"> => {
            const beforeY = snapshot?.scroll?.y ?? 0;
            const scrollAction: JevAction = {
              id: delta > 0 ? "scan_scroll_down" : "scan_scroll_up",
              kind: "scroll",
              label: delta > 0 ? "Scroll down" : "Scroll up",
              delta,
            };
            try {
              await driver.act(scrollAction, snapshot as JevSnapshot);
              scrolls += 1;
            } catch (error) {
              if (!(error instanceof StalePageError)) return "stopped";
            }
            try {
              snapshot = await driver.observe();
              consumeNewTab();
            } catch {
              return "error";
            }
            if (isInternalUrl(snapshot.url)) return "internal";
            return (snapshot.scroll?.y ?? 0) !== beforeY ? "moved" : "stopped";
          };
          let anyMoved = false;
          for (let i = 0; i < 3; i += 1) {
            if (!((snapshot.scroll?.y ?? 0) + (snapshot.h || 0) < (snapshot.scroll?.height ?? 0) - 2)) break;
            const resultOfScroll = await scrollStep(stepDelta);
            if (resultOfScroll === "internal") return internalPageResult();
            if (resultOfScroll === "error") return result("error", "Jev 自动滚动后读取页面失败", "error");
            if (resultOfScroll !== "moved") break;
            anyMoved = true;
          }
          if (!anyMoved && (snapshot.scroll?.y ?? 0) > 0) {
            for (let i = 0; i < 3; i += 1) {
              if ((snapshot.scroll?.y ?? 0) <= 0) break;
              const resultOfScroll = await scrollStep(-stepDelta);
              if (resultOfScroll === "internal") return internalPageResult();
              if (resultOfScroll === "error") return result("error", "Jev 自动滚动后读取页面失败", "error");
              if (resultOfScroll !== "moved") break;
              anyMoved = true;
            }
          }
          if (anyMoved) {
            feedback.push({
              action: "AUTO_SCROLL_SCAN",
              kind: "scroll",
              note: "Server auto-scrolled the page to scan off-screen/covered candidates; re-evaluate the current page.",
              page_changed: null,
            });
            continue;
          }
        }
        const classification = classifyBlocked(snapshot);
        return result("blocked", classification.reason, classification.code);
      }
      const action: JevAction | undefined = snapshot.actions.find((item) => item.id === selected);
      if (!action) return result("error", `Jev 返回了页面上不存在的操作：${selected}`, "error");
      if (action.node !== undefined && (action.disabled || action.covered)) {
        const why = action.disabled ? "disabled (⊗)" : "covered (⊘)";
        if (!reselectUsed) {
          reselectUsed = true;
          feedback.push({
            action: "INVALID_TARGET",
            kind: "check",
            note: `Chosen target ${selected} is ${why}; it was not executed. Choose an actionable target.`,
            page_changed: false,
          });
          continue;
        }
        return result(
          "blocked",
          `模型连续选到不可操作的目标 ${selected}（${why}），没有执行。`,
          action.disabled ? "all_disabled" : "all_covered",
        );
      }
      scanned = false;
      let text: string | undefined;
      let key = "";
      if (action.kind === "fill") {
        const node = action.node ?? action.id;
        const prefix = `fill:${node}:`;
        for (const tried of triedNoChange) {
          if (tried.startsWith(prefix)) {
            key = tried;
            break;
          }
        }
      } else {
        key = actionKey(action);
      }
      if (key && triedNoChange.has(key)) {
        // 页面可能在上一轮 no change 后异步更新或晚到新标签页：先重新观察，真的变了就继续，不误拦。
        let refreshed: JevSnapshot;
        try {
          refreshed = await driver.observe();
        } catch (error) {
          return result("error", `Jev 重新观察页面失败：${errorMessage(error)}`, "error");
        }
        const switchedTab = consumeNewTab();
        const changed = switchedTab || refreshed.url !== snapshot.url || refreshed.fingerprint !== snapshot.fingerprint;
        snapshot = refreshed;
        if (changed) {
          triedNoChange.clear();
          warnedRepeated.clear();
          continue;
        }
        if (!warnedRepeated.has(key)) {
          warnedRepeated.add(key);
          feedback.push({
            action: "REPEATED_ACTION",
            kind: "check",
            note: `Action ${action.label} (${selected} / ${key}) was already tried since the last page change and produced no change; it was not executed. Choose a different target or return DONE/BLOCKED.`,
            page_changed: false,
          });
          continue;
        }
        return result(
          "blocked",
          `模型重复选择已试过且页面无变化的操作 ${action.label}（${selected} / ${key}），没有执行，Jev 停手交回主模型。`,
          "repeated_action",
        );
      }
      if (action.kind === "fill") {
        try {
          if (!(await driver.fresh(snapshot))) {
            staleRetries += 1;
            snapshot = await driver.observe();
            consumeNewTab();
            continue;
          }
        } catch (error) {
          staleRetries += 1;
          snapshot = await driver.observe();
          consumeNewTab();
          continue;
        }
        if (remainingMs() <= 0) return budgetTime();
        const context = fieldContext(options.goal, action, snapshot, steps);
        try {
          const generated = await generateText(
            options.runtime,
            options.assistantId,
            context,
            options.textConfig,
            options.assistant,
            Math.max(1, remainingMs()),
          );
          text = generated.text;
        } catch (error) {
          if (remainingMs() <= 0) return budgetTime();
          return result("error", `Jev 生成输入文本失败：${errorMessage(error)}`, "error");
        }
        // 文本生成可能耗掉剩余预算：执行动作前再查一次，避免超时后仍操作页面。
        if (remainingMs() <= 0) return budgetTime();
        key = actionKey(action, text);
      }
      const actStarted = now();
      try {
        await driver.act(action, snapshot, text);
      } catch (error) {
        if (error instanceof StalePageError) {
          staleRetries += 1;
          snapshot = await driver.observe();
          consumeNewTab();
          continue;
        }
        if (error instanceof JevActionError && (error.code === "covered" || error.code === "disabled" || error.code === "hidden")) {
          if (!reselectUsed) {
            reselectUsed = true;
            feedback.push({
              action: "INVALID_TARGET",
              kind: "check",
              note: `Action failed: ${error.message}; page was re-observed, choose another actionable target.`,
              page_changed: false,
            });
            try {
              snapshot = await driver.observe();
              consumeNewTab();
            } catch (observeError) {
              return result("error", `Jev 重新观察页面失败：${errorMessage(observeError)}`, "error");
            }
            continue;
          }
          return result(
            "blocked",
            `目标不可操作（${error.message}），没有执行，Jev 停手交回主模型。`,
            error.code === "disabled" ? "all_disabled" : error.code === "covered" ? "all_covered" : "no_actions",
          );
        }
        if (error instanceof JevActionError && error.code === "select_unconfirmed") {
          return result("error", error.message, "error");
        }
        if (error instanceof JevActionError && error.code === "text_missing") {
          return result("error", "Text helper returned no valid field value; nothing typed.", "error");
        }
        return result("error", `Jev 执行操作失败：${errorMessage(error)}`, "error");
      }
      const actionMs = Math.max(0, now() - actStarted);
      if (action.kind === "scroll") scrolls += 1;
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
          latency_ms: latencyMs,
          action_ms: actionMs,
          max_probability: maxProbability(decision),
          page_changed: null,
          url: previous.url,
        });
        return result("error", `操作后读取页面失败：${errorMessage(error)}`, "error");
      }
      let newTab = consumeNewTab();
      let urlChanged = next.url !== previous.url;
      let fingerprintChanged = next.fingerprint !== previous.fingerprint;
      let pageChanged = urlChanged || fingerprintChanged || newTab;
      if (!pageChanged && (action.kind === "click" || action.kind === "select") && driver.waitForNewPage) {
        const waitMs = Math.min(1200, Math.max(0, remainingMs()));
        const opened = waitMs > 0 ? await driver.waitForNewPage(waitMs) : false;
        if (opened) {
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
              latency_ms: latencyMs,
              action_ms: actionMs,
              max_probability: maxProbability(decision),
              page_changed: null,
              url: previous.url,
            });
            return result("error", `操作后读取页面失败：${errorMessage(error)}`, "error");
          }
          newTab = consumeNewTab() || newTab;
          urlChanged = next.url !== previous.url;
          fingerprintChanged = next.fingerprint !== previous.fingerprint;
          pageChanged = urlChanged || fingerprintChanged || newTab;
        }
      }
      let outcome: string;
      if (action.kind === "scroll") {
        outcome = urlChanged ? "navigated" : fingerprintChanged ? "page changed" : "scroll";
      } else if (urlChanged) {
        outcome = "navigated";
      } else if (fingerprintChanged) {
        outcome = "page changed";
      } else {
        outcome = "no change";
      }
      if (pageChanged) pageChanges += 1;
      const scrollMoved = action.kind === "scroll"
        ? (next.scroll?.y ?? 0) !== (previous.scroll?.y ?? 0)
        : false;
      if (action.kind === "scroll") {
        noProgress = scrollMoved ? 0 : noProgress + 1;
      } else if (outcome === "no change") {
        noProgress += 1;
      } else {
        noProgress = 0;
      }
      if (pageChanged || newTab) {
        triedNoChange.clear();
        warnedRepeated.clear();
      } else if (action.kind !== "scroll" && outcome === "no change") {
        triedNoChange.add(key);
      }
      lastOutcome = outcome;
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
        latency_ms: latencyMs,
        action_ms: actionMs,
        outcome,
        max_probability: maxProbability(decision),
        page_changed: pageChanged,
        url: next.url,
        ...(newTab ? { new_tab: true } : {}),
      });
      feedback.length = 0;
      staleRetries = 0;
      reselectUsed = false;
      snapshot = next;
      // 动作已执行且已记录步骤/刷新页面后再判断超时，交接信息保持最新。
      if (remainingMs() <= 0) return budgetTime();
      if (isInternalUrl(snapshot.url)) return internalPageResult();
      if (noProgress >= maxNoProgress) {
        return result(
          "blocked",
          `连续 ${noProgress} 步页面没有变化，没有进展，交回主模型接着处理。`,
          "no_progress",
        );
      }
    }
  } catch (error) {
    return result("error", errorMessage(error), "error");
  } finally {
    await driver.close().catch(() => {});
  }
}
