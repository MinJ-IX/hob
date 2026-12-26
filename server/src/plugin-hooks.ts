// 插件钩子：插件在助手工作的固定时刻被叫到。清单里声明（见 shared/plugin-hooks.ts），处理程序是插件自己 MCP 服务的一个工具。
// 会话里的时机都从 extensions() 给的 pi 扩展来：主对话、话题、群成员、任务的会话打开时挂上，各处不用自己找位置叫；
// 任务开始结束、等用户确认这三个不在会话里，从事件总线听（watch）。
import type { ExtensionFactory, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { CallToolResult } from "@earendil-works/pi-mcp";
import { t } from "../../shared/i18n.ts";
import { stripNoReply } from "../../shared/no-reply.ts";
import { PLUGIN_HOOK_CONTEXT_MAX_CHARS, PLUGIN_HOOK_DEFAULT_TIMEOUT_MS, pluginHookReturns, pluginHookSignature, type PluginHookDeclaration, type PluginHookEvent, type PluginHookJob, type PluginHookPayload, type PluginHookPlace, type PluginHookResult, type PluginHookSessionReason, type PluginHookUserWait, type PluginHookView } from "../../shared/plugin-hooks.ts";
import { redactDeep } from "../../shared/redact.ts";
import type { Approval, Job, Place } from "../../shared/types.ts";
import type { Bus } from "./bus.ts";
import { cardIsInteractive, cardTitle } from "simple-intelligent-ui";
import { placeOf } from "./place.ts";
import { hookDeclarations } from "./plugin-config.ts";
import type { PluginElicitationHandler, PluginHost } from "./plugin-host.ts";
import type { Store } from "./store.ts";
import { pausableTimer } from "./tool-timeout.ts";

/** 插件给的资料在会话里的条目类型：给模型看，不在对话里显示 */
const CONTEXT_TYPE = "hob.plugin-context";
const USER_TYPE = "hob.user";

/** 一次触发在哪里：哪个助手、哪个会话、（任务的会话里）哪个任务 */
export interface HookScope {
  assistantId: string;
  place?: Place;
  job?: PluginHookJob;
}

/** 钩子要先问用户时，卡片出在哪、等的时候要不要停任务的表。和插件工具用的是同一套。 */
export interface HookCards {
  onElicitation?: PluginElicitationHandler;
  onElicitationDone?: () => void;
}

/** Place → 钩子里的 place：群的（含群话题）记群 id，话题记话题 id，其余记助手 id。 */
function hookPlace(assistantId: string, place: Place | undefined): PluginHookPlace {
  if (place?.groupId) return { kind: "group", id: place.groupId };
  if (place?.topicId) return { kind: "topic", id: place.topicId };
  return { kind: "assistant", id: assistantId };
}

interface ResolvedHook { pluginId: string; pluginName: string; hook: PluginHookDeclaration }

/** 各事件自己的字段：公共的那几项由 fire 按 scope 补 */
type Detail<P = PluginHookPayload> = P extends PluginHookPayload ? Omit<P, "at" | "assistant" | "place" | "job"> & Partial<Pick<P, "job">> : never;

const firstText = (result: CallToolResult): string => {
  const block = result.content.find((item) => item.type === "text");
  return block && block.type === "text" ? block.text.trim() : "";
};

/** 钩子工具的返回：structuredContent，没有就取第一段文字当 JSON。写得不对时说明哪里不对。 */
function hookResult(result: CallToolResult): { ok: true; value: PluginHookResult } | { ok: false; reason: string } {
  let raw: unknown = result.structuredContent;
  if (raw === undefined) {
    const text = firstText(result);
    if (!text) return { ok: false, reason: t("未返回内容") };
    try { raw = JSON.parse(text); }
    catch { return { ok: false, reason: t("返回内容不是 JSON：{text}", { text: JSON.stringify(text.slice(0, 120)) }) }; }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, reason: t("返回的必须是对象") };
  const value = raw as Record<string, unknown>;
  if (value.context !== undefined && typeof value.context !== "string") return { ok: false, reason: t("context 必须是字符串") };
  if (value.decision !== undefined && value.decision !== "allow" && value.decision !== "deny") return { ok: false, reason: t("decision 只能是 allow 或 deny") };
  if (value.reason !== undefined && typeof value.reason !== "string") return { ok: false, reason: t("reason 必须是字符串") };
  return {
    ok: true,
    value: {
      ...(typeof value.context === "string" && value.context.trim() ? { context: value.context } : {}),
      ...(value.decision === "deny" || value.decision === "allow" ? { decision: value.decision } : {}),
      ...(typeof value.reason === "string" && value.reason.trim() ? { reason: value.reason } : {}),
    },
  };
}

/** 插件给的资料放进提示时标明来自哪个插件，和用户的话分开；每个钩子最多 4000 字，超过截断并写明。 */
function contextBlock(hook: ResolvedHook, context: string): string {
  const truncated = context.length > PLUGIN_HOOK_CONTEXT_MAX_CHARS;
  const head = truncated
    ? `[来自插件「${hook.pluginName}」的资料，超过 ${PLUGIN_HOOK_CONTEXT_MAX_CHARS} 字，已截断]`
    : `[来自插件「${hook.pluginName}」的资料]`;
  return `\n\n${head}\n${truncated ? context.slice(0, PLUGIN_HOOK_CONTEXT_MAX_CHARS) : context}`;
}

export class PluginHooks {
  /** 每个插件每条钩子最近一次失败的原因（只在内存里，插件页看） */
  private failures = new Map<string, Map<string, { at: string; reason: string }>>();
  /** 助手的名字：运行时接好之前用 id 顶着 */
  private nameOf: (assistantId: string) => string = (id) => id;
  constructor(private readonly host: PluginHost) {}

  /** 这个插件里只当钩子用、不给模型看的工具（服务/工具）。声明了 alsoTool 的照常给模型。 */
  hookOnlyTools(pluginId: string): Set<string> {
    const out = new Set<string>();
    let hooks: PluginHookDeclaration[];
    try { hooks = hookDeclarations(this.host.store.files(pluginId).manifest); }
    catch { return out; }
    for (const hook of hooks) if (!hook.alsoTool) out.add(`${hook.service}/${hook.tool}`);
    return out;
  }

  /** 插件详情页「自动运行」里的清单 */
  view(pluginId: string): PluginHookView[] {
    let hooks: PluginHookDeclaration[];
    try { hooks = hookDeclarations(this.host.store.files(pluginId).manifest); }
    catch { return []; }
    const failures = this.failures.get(pluginId);
    return hooks.map((hook) => {
      const lastError = failures?.get(pluginHookSignature(hook));
      return { ...hook, ...(lastError ? { lastError } : {}) };
    });
  }

  /**
   * 挂到一个会话上的两个 pi 扩展：before 要排在结果落盘前面（插件收到的是工具原本的返回），
   * after 排在后面（补的那段话不会被落盘截掉）。
   */
  extensions(scope: HookScope, cards: HookCards = {}): { before: ExtensionFactory; after: ExtensionFactory } {
    /** 会话刚打开或刚压缩完，下一轮要先叫 session.start */
    let opened: PluginHookSessionReason | undefined = "new";
    let turn: { from: "user" | "hob"; text: string; reply: string; error?: string } | undefined;
    const notes = new Map<string, Promise<string>>();
    return {
      before: (pi) => {
        pi.on("before_agent_start", async (event, ctx) => {
          const entries = ctx.sessionManager.getEntries();
          const from = event.messageType === "user" && !scope.job ? "user" : "hob";
          let text = event.messageType === "user" ? event.prompt : plain(event.message.content);
          if (from === "user") {
            // 单聊里用户的原话就记在这一轮前面；群里没有这一条，用送给模型的整段
            for (let index = entries.length - 1; index >= 0; index--) {
              const entry = entries[index]!;
              if (entry.type === "message") break;
              if (entry.type !== "custom" || entry.customType !== USER_TYPE) continue;
              const said = (entry.data as { text?: unknown } | undefined)?.text;
              if (typeof said === "string") text = said;
              break;
            }
          }
          turn = { from, text, reply: "" };
          const reason = opened === "new" && entries.some((entry) => entry.type === "message") ? "resume" : opened;
          opened = undefined;
          const [first, now] = await Promise.all([
            reason ? this.fire(scope, { event: "session.start", reason }, ctx.signal) : undefined,
            this.fire(scope, { event: "turn.start", from, text }, ctx.signal),
          ]);
          const content = `${first?.context ?? ""}${now.context}`.trim();
          return content ? { message: { customType: CONTEXT_TYPE, content, display: false } } : undefined;
        });
        // 一轮里用户又插进来一句：这句也先问 turn.start，资料跟着排进这一轮
        pi.on("input", async (event, ctx) => {
          if (!event.streamingBehavior) return;
          const { context } = await this.fire(scope, { event: "turn.start", from: scope.job ? "hob" : "user", text: event.text }, ctx.signal);
          if (context) pi.sendMessage({ customType: CONTEXT_TYPE, content: context.trim(), display: false }, { deliverAs: "steer" });
        });
        pi.on("message_end", (event) => {
          if (event.message.role !== "assistant" || !turn) return;
          const said = stripNoReply(plain(event.message.content)).trim();
          if (said) turn.reply = said;
          turn.error = event.message.stopReason === "error" ? event.message.errorMessage || t("模型出错") : undefined;
        });
        pi.on("agent_settled", (event) => {
          const ended = turn;
          turn = undefined;
          if (!ended) return;
          void this.fire(scope, { event: "turn.end", from: ended.from, text: ended.text, reply: ended.reply, outcome: event.aborted ? "stopped" : ended.error ? "error" : "done", ...(ended.error && !event.aborted ? { error: ended.error } : {}) });
        });
        // 插件可能要先把什么存下来，等它跑完再压
        pi.on("session_before_compact", async () => { await this.fire(scope, { event: "compact.before" }); });
        pi.on("session_compact", () => { opened = "compacted"; });
        // Hob 自己的检查都过了才到这里；拒绝就不执行，原因讲给模型
        pi.on("tool_call", async (event, ctx) => {
          const reason = await this.beforeTool(scope, event.toolName, event.input as Record<string, unknown>, ctx.signal, cards);
          return reason ? { block: true, reason } : undefined;
        });
        pi.on("tool_result", (event, ctx) => {
          notes.set(event.toolCallId, this.afterTool(scope, event.toolName, event.input as Record<string, unknown>, event.isError, plain(event.content), ctx.signal));
        });
      },
      after: (pi) => {
        pi.on("tool_result", async (event) => {
          const note = await notes.get(event.toolCallId);
          notes.delete(event.toolCallId);
          return note ? { content: [...event.content, { type: "text" as const, text: note }] } : undefined;
        });
      },
    };
  }

  /** 脚本里用 tools.名字() 调的工具不经过会话，在这里照样先问、后通知，不然安全类插件一段脚本就绕过去了。 */
  guardTools(scope: HookScope, tools: ToolDefinition[], cards: HookCards = {}): ToolDefinition[] {
    return tools.map((tool) => ({ ...tool, execute: async (id, args, signal, ...rest) => {
      const input = args as Record<string, unknown>;
      const reason = await this.beforeTool(scope, tool.name, input, signal, cards);
      if (reason) return { content: [{ type: "text", text: reason }], details: undefined, isError: true };
      const result = await tool.execute(id, args, signal, ...rest);
      const note = await this.afterTool(scope, tool.name, input, result.isError === true, plain(result.content), signal);
      return note ? { ...result, content: [...result.content, { type: "text" as const, text: note }] } : result;
    } }));
  }

  /** 任务开始、结束和「等用户确认」：从事件总线听。只看听到以后的变化，重启前的不补。 */
  watch(bus: Bus, store: Store): () => void {
    this.nameOf = (id) => store.assistant(id)?.name ?? id;
    const jobs = new Set<string>();
    const waits = new Set<string>();
    const wait = (scope: HookScope, detail: PluginHookUserWait["wait"], open: boolean) => {
      if (!open) { waits.delete(detail.id); return; }
      if (waits.has(detail.id)) return;
      waits.add(detail.id);
      void this.fire(scope, { event: "user.wait", wait: detail });
    };
    return bus.subscribe((event) => {
      if (event.type === "job") {
        const { job } = event;
        const scope = jobScope(job);
        if (job.status === "running" && !jobs.has(job.id)) {
          jobs.add(job.id);
          void this.fire(scope, { event: "job.start", job: { ...scope.job!, instruction: job.instruction } });
        } else if (job.status !== "running" && job.status !== "waiting" && job.status !== "queued" && jobs.delete(job.id)) {
          void this.fire(scope, { event: "job.end", job: { ...scope.job!, status: job.status, ...(job.summary ? { summary: job.summary } : {}), ...(job.statusReason ? { reason: job.statusReason } : {}) } });
        }
      } else if (event.type === "approval") {
        const { approval } = event;
        // 任务问助手的问题先由助手答，不算等用户
        if (!asksUser(approval)) return;
        const options = (approval.questions?.flatMap((question) => question.options) ?? approval.options).map((option) => option.label);
        wait({ assistantId: approval.assistantId, place: placeOf(approval) }, {
          id: approval.id, kind: approval.login ? "login" : "question", title: approval.title,
          ...(approval.detail ? { detail: approval.detail } : {}), ...(options.length ? { options } : {}),
        }, approval.status === "pending");
      } else if (event.type === "card" && cardIsInteractive(event.card.card)) {
        const { card } = event;
        wait({ assistantId: card.owner.assistantId, place: placeOf(card) }, { id: card.id, kind: "card", title: cardTitle(card.card) }, card.status === "open");
      }
    });
  }

  private async beforeTool(scope: HookScope, name: string, args: Record<string, unknown>, signal: AbortSignal | undefined, cards: HookCards): Promise<string | undefined> {
    return (await this.fire(scope, { event: "tool.before", tool: { name, args } }, signal, name, cards)).denial;
  }

  /** 只通知的不等；要接一段话的等它跑完，返回那段话 */
  private async afterTool(scope: HookScope, name: string, args: Record<string, unknown>, isError: boolean, result: string, signal?: AbortSignal): Promise<string> {
    return (await this.fire(scope, { event: "tool.after", tool: { name, args }, isError, result: result.slice(0, PLUGIN_HOOK_CONTEXT_MAX_CHARS) }, signal, name)).context.trim();
  }

  /** 这个助手启用着的插件里，声明了这个事件的钩子；按插件 id 排 */
  private forEvent(assistantId: string, event: PluginHookEvent, toolName?: string): ResolvedHook[] {
    const out: ResolvedHook[] = [];
    // ponytail: 每次现读清单，插件装了几十个、工具调用很密时再加缓存
    for (const plugin of this.host.store.list()) {
      if (!plugin.enabled || (plugin.assistants && !plugin.assistants.includes(assistantId))) continue;
      let hooks: PluginHookDeclaration[];
      try { hooks = hookDeclarations(this.host.store.files(plugin.id).manifest); }
      catch { continue; }
      for (const hook of hooks) {
        if (hook.event !== event || (toolName && hook.match && !hook.match.includes(toolName))) continue;
        out.push({ pluginId: plugin.id, pluginName: this.host.displayName(plugin.id), hook });
      }
    }
    return out.sort((a, b) => a.pluginId.localeCompare(b.pluginId));
  }

  /** 一个事件的钩子一起跑，各算各的超时；谁出错谁跳过，不影响别的。只等要看返回的那些。 */
  private async fire(scope: HookScope, detail: Detail, signal?: AbortSignal, toolName?: string, cards: HookCards = {}): Promise<{ context: string; denial?: string }> {
    const hooks = this.forEvent(scope.assistantId, detail.event, toolName);
    if (!hooks.length) return { context: "" };
    const payload = redactDeep({
      at: new Date().toISOString(),
      assistant: { id: scope.assistantId, name: this.nameOf(scope.assistantId) },
      place: hookPlace(scope.assistantId, scope.place),
      ...(scope.job ? { job: scope.job } : {}),
      ...detail,
    }) as unknown as Record<string, unknown>;
    // 压缩前的只通知，但要等它存完；其余只通知的不耽误助手
    const awaited = hooks.filter(({ hook }) => pluginHookReturns(hook) || hook.event === "compact.before");
    for (const hook of hooks) if (!awaited.includes(hook)) void this.callOne(hook, payload);
    let context = "";
    const denials: string[] = [];
    const results = await Promise.all(awaited.map((hook) => this.callOne(hook, payload, signal, cards)));
    results.forEach((result, index) => {
      const hook = awaited[index]!;
      if (detail.event === "tool.before") {
        if (result?.decision === "deny") {
          denials.push(`插件「${hook.pluginName}」拦下了这次调用：${result.reason || "没有说明原因"}`);
        } else if (result === undefined && hook.hook.onError === "deny") {
          const failure = this.failures.get(hook.pluginId)?.get(pluginHookSignature(hook.hook))?.reason ?? t("无响应");
          denials.push(`插件「${hook.pluginName}」的检查失败了（${failure}），按它的设置这次不执行`);
        }
      } else if (result?.context) context += contextBlock(hook, result.context);
    });
    return { context, ...(denials.length ? { denial: denials.join("\n") } : {}) };
  }

  private async callOne(hook: ResolvedHook, payload: Record<string, unknown>, signal?: AbortSignal, cards: HookCards = {}): Promise<PluginHookResult | undefined> {
    const { pluginId, hook: decl } = hook;
    const timeoutMs = decl.timeoutMs ?? PLUGIN_HOOK_DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true });
    // 等插件（尤其是闲置休眠的服务被叫醒）也受这个超时管：中止不一定马上生效，到点就不等了
    let giveUp!: () => void;
    const expired = new Promise<never>((_resolve, reject) => { giveUp = () => reject(new Error(t("{ms} 毫秒内无响应", { ms: timeoutMs }))); });
    // 插件弹卡片问用户时停表：等用户的时间不算它慢
    const timer = pausableTimer(timeoutMs, () => { abort(); giveUp(); });
    const ask = cards.onElicitation && decl.event === "tool.before" ? {
      onElicitation: async (payload: Parameters<PluginElicitationHandler>[0]) => {
        timer.pause();
        try { return await cards.onElicitation!(payload); }
        catch (error) { timer.resume(); throw error; }
      },
      onElicitationDone: () => { timer.resume(); cards.onElicitationDone?.(); },
    } : undefined;
    try {
      const result = await Promise.race([this.host.call(pluginId, decl.service, decl.tool, payload, controller.signal, ask), expired]);
      if (result.isError) throw new Error(firstText(result) || t("工具返回错误"));
      const parsed = pluginHookReturns(decl) ? hookResult(result) : { ok: true as const, value: {} };
      if (!parsed.ok) throw new Error(parsed.reason);
      this.failures.get(pluginId)?.delete(pluginHookSignature(decl));
      return parsed.value;
    } catch (error) {
      // 这一轮被停了：不算插件的错
      if (!signal?.aborted || timer.expired) this.fail(hook, this.host.redact(pluginId, error instanceof Error ? error.message : String(error)));
      return undefined;
    } finally {
      timer.stop();
      signal?.removeEventListener("abort", abort);
    }
  }

  private fail(hook: ResolvedHook, reason: string): void {
    const entry = { at: new Date().toISOString(), reason: reason.slice(0, 500) };
    let byHook = this.failures.get(hook.pluginId);
    if (!byHook) this.failures.set(hook.pluginId, byHook = new Map());
    byHook.set(pluginHookSignature(hook.hook), entry);
    console.error(`插件 ${hook.pluginId} 的钩子 ${hook.hook.event}（${hook.hook.service}/${hook.hook.tool}）失败：${entry.reason}`);
  }
}

/** 任务会话和任务事件的 scope */
export function jobScope(job: Job): HookScope {
  return { assistantId: job.assistantId, place: placeOf(job), job: { id: job.id, title: job.title } };
}

/** 任务里的提问先交给助手；登录、浏览器里的确认、发布确认才是直接等用户。 */
function asksUser(approval: Approval): boolean {
  return approval.source === "router" || Boolean(approval.login ?? approval.browserUi ?? approval.browserHandoff ?? approval.appRelease);
}

function plain(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((block: { type?: unknown; text?: unknown }) => block?.type === "text" && typeof block.text === "string" ? [block.text] : []).join("\n");
}
