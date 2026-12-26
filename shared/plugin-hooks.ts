// 插件钩子：插件在助手工作的固定时刻被叫到。清单（plugin.json 的 extensions["com.hob.plugins"].hooks）里声明，
// 处理程序是插件自己 MCP 服务的一个工具。类型和说明文字前后端共用。
import { t } from "./i18n.ts";

export const PLUGIN_HOOK_EVENTS = ["session.start", "turn.start", "tool.before", "tool.after", "turn.end", "job.start", "job.end", "compact.before", "user.wait"] as const;
export type PluginHookEvent = (typeof PLUGIN_HOOK_EVENTS)[number];
/** 会话为什么打开：全新、重启后续上、压缩后重开 */
export type PluginHookSessionReason = "new" | "resume" | "compacted";
/** 一轮怎么结束的：正常、出错、被停 */
export type PluginHookTurnOutcome = "done" | "error" | "stopped";

/** 清单里的一项 */
export interface PluginHookDeclaration {
  event: PluginHookEvent;
  /** 处理程序在插件的哪个服务里（mcp.json 的服务名） */
  service: string;
  /** 那个服务里的哪个工具 */
  tool: string;
  /** 超时毫秒：默认 3000，最多 10000 */
  timeoutMs?: number;
  /** tool.before / tool.after 只对这些工具名触发；不写就对所有工具 */
  match?: string[];
  /** tool.before 专用：检查失败（超时、报错、返回格式不对）时不许执行。默认 allow */
  onError?: "allow" | "deny";
  /** tool.after 专用：返回的 context 接在工具结果后面给模型看。写了才会等它跑完；不写就只通知，不耽误下一步 */
  reply?: boolean;
  /** 同一个工具既当钩子又给模型用 */
  alsoTool?: boolean;
}

export const PLUGIN_HOOK_DEFAULT_TIMEOUT_MS = 3000;
export const PLUGIN_HOOK_MAX_TIMEOUT_MS = 10_000;
/** context 每个钩子最多这么多字，超过截断并写明 */
export const PLUGIN_HOOK_CONTEXT_MAX_CHARS = 4000;

/** 这个会话在哪：助手的主对话、助手的话题、群（含群话题） */
export interface PluginHookPlace { kind: "assistant" | "topic" | "group"; id: string }

export interface PluginHookJob {
  id: string;
  title: string;
  /** job.end 时带：done / stuck / stopped / failed */
  status?: string;
}

/** 每个事件都带的字段 */
export interface PluginHookBase {
  event: PluginHookEvent;
  /** 触发时间 */
  at: string;
  assistant: { id: string; name: string };
  place: PluginHookPlace;
  /** 在任务的工作会话里触发时带；job.start / job.end 一定有 */
  job?: PluginHookJob;
}

export interface PluginHookSessionStart extends PluginHookBase { event: "session.start"; reason: PluginHookSessionReason }
/**
 * 这一轮的话送给模型之前。from 说这一轮是谁引起的：用户说的话，还是 Hob 送来的事（任务做完了、定时到点、任务的说明）。
 * 单聊里 text 是用户的原话；群里和任务里是这一轮送给模型的整段话。
 */
export interface PluginHookTurnStart extends PluginHookBase { event: "turn.start"; from: "user" | "hob"; text: string }
/** 工具执行前，参数已经定了 */
export interface PluginHookToolBefore extends PluginHookBase { event: "tool.before"; tool: { name: string; args: Record<string, unknown> } }
/** 工具执行后。result 是返回给模型的文字（最多 4000 字） */
export interface PluginHookToolAfter extends PluginHookBase { event: "tool.after"; tool: { name: string; args: Record<string, unknown> }; isError: boolean; result: string }
/** 一轮结束 */
export interface PluginHookTurnEnd extends PluginHookBase { event: "turn.end"; from: "user" | "hob"; text: string; reply: string; outcome: PluginHookTurnOutcome; error?: string }
export interface PluginHookJobStart extends PluginHookBase { event: "job.start"; job: PluginHookJob & { instruction: string } }
export interface PluginHookJobEnd extends PluginHookBase { event: "job.end"; job: PluginHookJob & { status: string; summary?: string; reason?: string } }
export interface PluginHookCompactBefore extends PluginHookBase { event: "compact.before" }
/** 有事等用户确认：助手的提问、登录、插件或回复里要用户点的卡片。同一张卡只通知一次 */
export interface PluginHookUserWait extends PluginHookBase { event: "user.wait"; wait: { id: string; kind: "question" | "login" | "card"; title: string; detail?: string; options?: string[] } }

export type PluginHookPayload =
  | PluginHookSessionStart
  | PluginHookTurnStart
  | PluginHookToolBefore
  | PluginHookToolAfter
  | PluginHookTurnEnd
  | PluginHookJobStart
  | PluginHookJobEnd
  | PluginHookCompactBefore
  | PluginHookUserWait;

/** 钩子工具返回的：structuredContent，没有就取第一段文字当 JSON */
export interface PluginHookResult {
  /** session.start / turn.start：加进会话开头 / 这一轮的资料；写了 reply 的 tool.after：接在工具结果后面 */
  context?: string;
  /** tool.before：deny 就不执行 */
  decision?: "allow" | "deny";
  /** 拒绝的原因，讲给模型 */
  reason?: string;
}

/** 要不要看返回：要看的返回格式不对算失败，不看的返回什么都行 */
export function pluginHookReturns(hook: PluginHookDeclaration): boolean {
  return hook.event === "session.start" || hook.event === "turn.start" || hook.event === "tool.before" || (hook.event === "tool.after" && hook.reply === true);
}

/** 插件详情页「自动运行」里的一条 */
export interface PluginHookView extends PluginHookDeclaration {
  lastError?: { at: string; reason: string };
}

/** 事件的短名 */
export function pluginHookEventTitle(event: PluginHookEvent): string {
  switch (event) {
    case "session.start": return t("会话打开时");
    case "turn.start": return t("每轮开始前");
    case "tool.before": return t("工具执行前");
    case "tool.after": return t("工具执行后");
    case "turn.end": return t("每轮结束后");
    case "job.start": return t("任务开始时");
    case "job.end": return t("任务结束时");
    case "compact.before": return t("压缩对话前");
    case "user.wait": return t("等你确认时");
  }
}

const toolList = (names: string[]) => names.join(t("、"));

/** 一句话说明这条钩子什么时候运行、能做什么。安装确认和详情页都用它。 */
export function pluginHookDescription(hook: PluginHookDeclaration): string {
  const matched = hook.match && hook.match.length ? hook.match : undefined;
  switch (hook.event) {
    case "session.start":
      return t("会话打开时会收到通知，可以补充一段资料放进会话开头");
    case "turn.start":
      return t("每轮开始前会收到你说的话，可以补充一段资料给模型");
    case "tool.before":
      return (matched ? t("助手要执行 {tools} 之前会收到参数，可以拦下，或者先问你", { tools: toolList(hook.match!) }) : t("助手要执行任何工具之前都会收到参数，可以拦下，或者先问你"))
        + (hook.onError === "deny" ? t("；检查失败时也不执行") : "");
    case "tool.after":
      if (hook.reply) return matched ? t("助手执行完 {tools} 会收到结果，可以接一段话给助手", { tools: toolList(hook.match!) }) : t("助手执行完任何工具都会收到结果，可以接一段话给助手");
      return matched ? t("助手执行完 {tools} 会收到结果，只通知", { tools: toolList(hook.match!) }) : t("助手执行完任何工具都会收到结果，只通知");
    case "turn.end":
      return t("每轮结束会收到你说的话和助手的回复，只通知");
    case "job.start":
      return t("任务开始时会收到任务内容，只通知");
    case "job.end":
      return t("任务结束时会收到结果和状态，只通知");
    case "compact.before":
      return t("压缩对话之前会收到通知，只通知");
    case "user.wait":
      return t("有事等你确认时会收到问题和选项，只通知");
  }
}

/** 两条钩子算不算同一条：除了超时，每一项都一样才算。 */
export function pluginHookSignature(hook: PluginHookDeclaration): string {
  return JSON.stringify([hook.event, hook.service, hook.tool, [...(hook.match ?? [])].sort(), hook.onError ?? "allow", hook.alsoTool === true, hook.reply === true]);
}

export const PLUGIN_HOOK_FIELDS = ["event", "service", "tool", "timeoutMs", "match", "onError", "reply", "alsoTool"] as const;
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** 读清单里的 hooks 数组并校验；没写就是没有钩子。写错了抛出原因，安装和更新时给用户看。 */
export function parsePluginHooks(raw: unknown): PluginHookDeclaration[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error(t("extensions.com.hob.plugins.hooks 必须是数组"));
  const out: PluginHookDeclaration[] = [];
  const seen = new Set<string>();
  raw.forEach((item, index) => {
    const at = `hooks[${index}]`;
    if (!isRecord(item)) throw new Error(t("extensions.com.hob.plugins.hooks 中的每一项必须是对象"));
    for (const key of Object.keys(item)) if (!(PLUGIN_HOOK_FIELDS as readonly string[]).includes(key)) throw new Error(t("extensions.com.hob.plugins.{at} 不认识字段 {field}", { at, field: key }));
    const event = item.event;
    if (typeof event !== "string" || !(PLUGIN_HOOK_EVENTS as readonly string[]).includes(event)) throw new Error(t("extensions.com.hob.plugins.{at}.event 不认识：{event}", { at, event: String(event) }));
    const text = (key: "service" | "tool") => {
      const value = item[key];
      if (typeof value !== "string" || !value.trim()) throw new Error(t("extensions.com.hob.plugins.{at}.{key} 必须是非空字符串", { at, key }));
      return value.trim();
    };
    let timeoutMs: number | undefined;
    if (item.timeoutMs !== undefined) {
      if (typeof item.timeoutMs !== "number" || !Number.isInteger(item.timeoutMs) || item.timeoutMs <= 0 || item.timeoutMs > PLUGIN_HOOK_MAX_TIMEOUT_MS) {
        throw new Error(t("extensions.com.hob.plugins.{at}.timeoutMs 必须是 1 到 {max} 的整数", { at, max: PLUGIN_HOOK_MAX_TIMEOUT_MS }));
      }
      timeoutMs = item.timeoutMs;
    }
    let match: string[] | undefined;
    if (item.match !== undefined) {
      if (event !== "tool.before" && event !== "tool.after") throw new Error(t("extensions.com.hob.plugins.{at}.match 只用于 tool.before 和 tool.after", { at }));
      if (!Array.isArray(item.match) || !item.match.length || item.match.some((name) => typeof name !== "string" || !name.trim())) throw new Error(t("extensions.com.hob.plugins.{at}.match 必须是工具名数组", { at }));
      match = [...new Set(item.match.map((name) => (name as string).trim()))];
    }
    let onError: "allow" | "deny" | undefined;
    if (item.onError !== undefined) {
      if (event !== "tool.before") throw new Error(t("extensions.com.hob.plugins.{at}.onError 只用于 tool.before", { at }));
      if (item.onError !== "allow" && item.onError !== "deny") throw new Error(t("extensions.com.hob.plugins.{at}.onError 只能是 allow 或 deny", { at }));
      onError = item.onError;
    }
    if (item.reply !== undefined) {
      if (event !== "tool.after") throw new Error(t("extensions.com.hob.plugins.{at}.reply 只用于 tool.after", { at }));
      if (typeof item.reply !== "boolean") throw new Error(t("extensions.com.hob.plugins.{at}.reply 必须是布尔值", { at }));
    }
    if (item.alsoTool !== undefined && typeof item.alsoTool !== "boolean") throw new Error(t("extensions.com.hob.plugins.{at}.alsoTool 必须是布尔值", { at }));
    const hook: PluginHookDeclaration = {
      event: event as PluginHookEvent,
      service: text("service"),
      tool: text("tool"),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(match ? { match } : {}),
      ...(onError ? { onError } : {}),
      ...(item.reply === true ? { reply: true } : {}),
      ...(item.alsoTool === true ? { alsoTool: true } : {}),
    };
    const signature = pluginHookSignature(hook);
    if (seen.has(signature)) throw new Error(t("extensions.com.hob.plugins.hooks 里有重复的钩子：{at}", { at }));
    seen.add(signature);
    out.push(hook);
  });
  return out;
}

/** 界面上看清单里声明的钩子：写得不对的那部分当没有（安装时服务端会报出原因）。 */
export function pluginHooksOf(manifest: unknown): PluginHookDeclaration[] {
  if (!isRecord(manifest) || !isRecord(manifest.extensions)) return [];
  const hob = manifest.extensions["com.hob.plugins"];
  if (!isRecord(hob)) return [];
  try { return parsePluginHooks(hob.hooks); } catch { return []; }
}
