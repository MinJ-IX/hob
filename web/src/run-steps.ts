// 执行过程的纯函数：每一步的动作和对象、时间和用时的格式、柱子怎么并、思考和事件怎么排成一列。
// 页面组件（RunStage / RunSteps）只管画，逻辑都在这里，好单测。
import { t } from "../../shared/i18n.ts";
import type { JobStep } from "../../shared/types.ts";
import type { IconName } from "./icons.tsx";
import { DESKTOP } from "../../shared/computers.ts";

/** 柱子和列表的颜色类别：命令正文色、读取灰、修改/写入强调色、搜索进行中色、提交结果绿。 */
export type StepKind = "run" | "read" | "edit" | "write" | "search" | "list" | "web" | "done" | "think" | "say" | "other";

export interface StepLabel {
  kind: StepKind;
  /** 动作：读取 / 运行 / 修改 … */
  verb: string;
  icon: IconName;
  /** 对象：路径、命令、搜索词；没有就是空串 */
  obj: string;
  /** 对象用等宽字（路径、命令、网址） */
  mono: boolean;
}

interface ToolSpec {
  verb: () => string;
  icon: IconName;
  kind: StepKind;
  /** args 里哪个字段是对象 */
  field?: string;
  mono?: boolean;
}

const TOOL: Record<string, ToolSpec> = {
  bash: { verb: () => t("运行"), icon: "term", kind: "run", field: "command", mono: true },
  read: { verb: () => t("读取"), icon: "doc", kind: "read", field: "path", mono: true },
  ls: { verb: () => t("查看目录"), icon: "folder", kind: "list", field: "path", mono: true },
  edit: { verb: () => t("修改"), icon: "edit", kind: "edit", field: "path", mono: true },
  write: { verb: () => t("写入"), icon: "file", kind: "write", field: "path", mono: true },
  grep: { verb: () => t("搜索"), icon: "search", kind: "search", field: "pattern" },
  find: { verb: () => t("查找"), icon: "search", kind: "search", field: "pattern" },
  web_search: { verb: () => t("搜索"), icon: "search", kind: "search", field: "query" },
  web_fetch: { verb: () => t("打开网页"), icon: "globe", kind: "web", field: "url", mono: true },
  browser_open: { verb: () => t("打开网页"), icon: "globe", kind: "web", field: "url", mono: true },
  generate_image: { verb: () => t("生成图片"), icon: "image", kind: "other", field: "prompt" },
  report: { verb: () => t("提交结果"), icon: "check", kind: "done" },
  ask_user: { verb: () => t("询问用户"), icon: "info", kind: "other", field: "title" },
};

/** 按后端语义分类和内置工具名决定步骤图标；老步骤没有 toolCategory，保留记忆工具名前缀兜底。 */
export function toolStepIcon(step: Pick<JobStep, "name" | "toolCategory">): IconName {
  if (step.toolCategory === "memory") return "mem";
  const name = step.name ?? "";
  // 历史数据（本次改动前落盘的步骤）没有 toolCategory 字段，仍按三家记忆工具名前缀认出来
  if (/^(memory|lore|kioku)_/.test(name)) return "mem";
  return TOOL[name]?.icon ?? "more";
}

/** 一步的动作、图标和对象。认不出的工具用它的服务端标题（已经是一句中文）做对象。 */
export function stepLabel(step: JobStep): StepLabel {
  if (step.kind === "thinking") return { kind: "think", verb: t("思考"), icon: "bulb", obj: (step.text ?? "").trim().split("\n")[0] ?? "", mono: false };
  if (step.kind === "text") return { kind: "say", verb: t("说"), icon: "chat", obj: (step.text ?? "").trim().split("\n")[0] ?? "", mono: false };
  // 服务端标题里带着复制什么、到哪里，动作词单独摆出来
  if (step.name === "copy_files") return { kind: "other", verb: t("复制"), icon: "file", obj: (step.title ?? "").replace(/^(复制|Copy) /, ""), mono: false };
  const spec = TOOL[step.name ?? ""];
  if (!spec) {
    const title = step.title ?? step.name ?? "";
    return { kind: "other", verb: t("调用"), icon: toolStepIcon(step), obj: title.replace(/^调用 /, ""), mono: false };
  }
  const raw = spec.field ? step.args?.[spec.field] : undefined;
  // 没有对象字段的工具（提交结果）只写动作，不拿标题重复一遍
  const obj = !spec.field ? "" : typeof raw === "string" && raw ? raw : (step.title ?? "");
  return { kind: spec.kind, verb: spec.verb(), icon: spec.icon, obj, mono: Boolean(spec.mono) };
}

/** 进行中那一行的大标题：正在运行命令 / 正在读取 …（说的是现在在干什么） */
export function nowLabel(kind: StepKind): string {
  switch (kind) {
    case "run": return t("正在运行命令");
    case "read": return t("正在读取");
    case "list": return t("正在查看目录");
    case "edit": return t("正在修改");
    case "write": return t("正在写入");
    case "search": return t("正在搜索");
    case "web": return t("正在打开网页");
    case "done": return t("正在提交结果");
    case "think": return t("正在思考");
    case "say": return t("正在回复");
    default: return t("正在调用工具");
  }
}

/** 时钟：一小时以内 mm:ss，超过 h:mm:ss。负数当 0。 */
export function fmtClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** 列表里的用时：12s / 1m58s；没有时长给空串。 */
export function fmtStepDur(ms: number | undefined): string {
  if (ms === undefined) return "";
  const s = Math.round(Math.max(0, ms) / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

/** 柱子高度的参照至少按这么长算：整个任务都很快时，几秒的一步不会顶满。 */
const BAR_FLOOR_S = 30;

/**
 * 柱子高度：按用时对数缩放，最矮 5px。用时和列表一样按整秒算，列表里都写 0s 的几步一样高；
 * 参照取最长那一步和 30 秒里大的那个。
 */
export function barHeight(ms: number, maxMs: number, max = 40): number {
  const sec = (value: number) => Math.round(Math.max(0, value) / 1000);
  const top = Math.max(sec(maxMs), BAR_FLOOR_S);
  return Math.max(5, Math.round((Math.log(sec(ms) + 1) / Math.log(top + 1)) * max));
}

export interface BarIn {
  /** 柱子在这一轮中的位置；思考态变成工具态时沿用，避免重新挂载。 */
  key: string;
  /** 对应步骤 id，点柱子时仍用它定位过程行。 */
  id: string;
  kind: StepKind;
  ms: number;
  running?: boolean;
  /** 这一步出错了：柱子标红 */
  bad?: boolean;
  label: string;
  ev?: false;
}
export interface EvIn {
  id: string;
  ev: true;
}

export type ProcRow = (
  | { type: "tool"; id: string; offsetMs: number; durMs?: number; running: boolean; step: JobStep; label: StepLabel }
  | { type: "think"; id: string; offsetMs: number; durMs?: number; running: boolean; text: string; label: StepLabel }
  | { type: "say"; id: string; offsetMs: number; durMs?: number; running: false; text: string; label: StepLabel }
  | { type: "event"; id: string; offsetMs: number; durMs?: undefined; running: false; text: string; label: string }
) & { live?: boolean };

/** 有动作标签的行（工具、思考、说话）：事件行没有标签 */
export type LabeledRow = Exclude<ProcRow, { type: "event" }>;

/**
 * 把 transcript 排成过程列表的行：工具一行；思考单独一行（用时取到下一行开始为止）；
 * 助手说的话一行；补充要求和 Hob 的提醒是居中的事件行。空的思考不出行。
 * live 为真（还在跑）时，末尾没有下文的思考标为正在进行。
 */
export function procRows(steps: JobStep[] | undefined, startedAt: string, live: boolean): ProcRow[] {
  const base = Date.parse(startedAt);
  const offset = (at: string) => Math.max(0, Date.parse(at) - base) || 0;
  const rows: ProcRow[] = [];
  for (const step of steps ?? []) {
    const offsetMs = offset(step.at);
    if (step.kind === "thinking") {
      const text = step.text?.trim();
      if (!text) continue;
      rows.push({ type: "think", id: step.id, offsetMs, running: false, text, label: stepLabel(step) });
      continue;
    }
    if (step.kind === "text") {
      if (step.from === "user") {
        rows.push({ type: "event", id: step.id, offsetMs, running: false, text: step.text ?? "", label: step.queued ? t("补充要求已交给任务，读到后接着做") : t("补充要求已送达") });
      } else if (step.from === "hob") {
        // Hob 送进去的提醒（超过预计时长）：带着分钟数的，按数字重新写一句
        const minutes = step.args?.minutes;
        const text = typeof minutes === "number" ? t("已运行 {minutes} 分钟，超过预计的 {expect} 分钟，已提醒任务整理结果", { minutes, expect: String(step.args?.expect ?? "") }) : (step.text ?? "");
        rows.push({ type: "event", id: step.id, offsetMs, running: false, text, label: "" });
      } else {
        rows.push({ type: "say", id: step.id, offsetMs, durMs: step.modelMs, running: false, text: step.text ?? "", label: stepLabel(step) });
      }
      continue;
    }
    // 一步的用时 = 模型想这一步的时间 + 执行时间：工具本身常常只跑几毫秒，时间多花在模型想上
    // 还在跑的按开始时间实时算（开始时间就是模型开始想它的时候），不用记下来的半截
    const durMs = step.running || (step.modelMs === undefined && step.durationMs === undefined) ? undefined : (step.modelMs ?? 0) + (step.durationMs ?? 0);
    rows.push({ type: "tool", id: step.id, offsetMs, durMs, running: Boolean(step.running), step, label: stepLabel(step) });
  }
  // 思考的时间已经算在紧接着的那一步里，不单独标；末尾没有下文的那段在跑时标正在进行，实时计时
  const last = rows.at(-1);
  if (live && last) last.live = true;
  if (live && last?.type === "think") last.running = true;
  return rows;
}

/** 一步用时的细分（模型想了多久、执行了多久），给悬停提示用；两样都知道才给。 */
export function stepSplit(step: JobStep): string | undefined {
  if (step.modelMs === undefined || step.durationMs === undefined) return undefined;
  return t("模型想了 {model} · 执行 {exec}", { model: fmtStepDur(step.modelMs), exec: fmtStepDur(step.durationMs) });
}

/** 一行的用时：已经结束的用记下来的时长；在跑的用总用时减去它开始的时间。 */
export function rowMs(row: ProcRow, elapsedMs: number): number | undefined {
  if (row.durMs !== undefined) return row.durMs;
  return row.running ? Math.max(0, elapsedMs - row.offsetMs) : undefined;
}

/** 工具步骤的柱子输入（思考、说话、事件不占柱子）；live 时末尾的空档显示为正在思考的柱子。 */
export function barsOf(rows: ProcRow[], elapsedMs: number, live = rows.some((row) => row.running || row.live)): (BarIn | EvIn)[] {
  const out: (BarIn | EvIn)[] = [];
  let barIndex = 0;
  let lastToolEnd = 0;
  for (const row of rows) {
    if (row.type === "tool") {
      const rawMs = rowMs(row, elapsedMs) ?? 0;
      // step.at 是模型开始想这一步的时刻；如果记录的时刻稍晚，沿用上一步结束处的时长，避免柱子往回缩。
      const ms = row.running ? Math.max(rawMs, elapsedMs - lastToolEnd) : rawMs;
      const label = row.label.obj ? `${row.label.verb} ${row.label.obj}` : row.label.verb;
      const split = stepSplit(row.step);
      out.push({ key: `bar-${barIndex++}`, id: row.id, kind: row.label.kind, ms, running: row.running, bad: Boolean(row.step.isError), label: split ? `${label}\n${split}` : label });
      lastToolEnd = Math.max(lastToolEnd, row.offsetMs + (row.durMs ?? ms));
    }
    else if (row.type === "event") out.push({ id: row.id, ev: true });
  }
  const last = rows.at(-1);
  if (live && !(last?.type === "tool" && last.running)) {
    out.push({ key: `bar-${barIndex}`, id: last?.id ?? "thinking", kind: "think", ms: Math.max(0, elapsedMs - lastToolEnd), running: true, label: t("正在思考") });
  }
  return out;
}

/** 正在做的那一步：在跑的工具，否则末尾在跑的思考，否则没有。 */
export function currentRow(rows: ProcRow[]): LabeledRow | undefined {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]!;
    if (row.type === "tool" && row.running) return row;
    if (row.type === "think" && row.running) return row;
  }
  return undefined;
}

/** 这一步用过云桌面：浏览器总在那里打开；接进来的电脑上的 playwright-cli 是那台电脑自己的浏览器。后面两种是以前的记录。 */
export const usedDesktop = (step: JobStep): boolean =>
  step.name === "browser" || step.computer?.id === DESKTOP
  || /^(browser|desktop)_/.test(step.name ?? "")
  || (step.name === "bash" && !step.computer && /(^|[\s;&|/(])playwright-cli\s/.test(String(step.args?.command ?? "")));
