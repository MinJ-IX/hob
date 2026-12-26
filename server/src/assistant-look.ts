// 助手的头像特征（标志物；代表色就是 sprite 里的颜色）：标志物缺的时候让模型选一个。
// 用全局的对话模型单独调一次（reasoning off，45 秒超时），不走助手自己的会话。
// 什么时候选：新建助手以后在后台选一次（助手指向的预设头像自带标志物就不调；不挡建助手；选失败不影响助手，
// 原因记在 faceError，设置页上看得到、能重试；没配对话模型时不写、不报错）；老助手不批量补，设置页上点「让模型写」；
// 改了职责不自动重选。用户写过的标志物不会被覆盖；点「重新写」才换。以后画头像的流程缺的时候调 write()。
// 标志物写在头像上（shared/faces.ts）：自定义头像原地改，预设头像换成一个新的自定义头像。
import { clampLookText, EMBLEM_MAX, lookOf, type AssistantLook } from "../../shared/look.ts";
import { t } from "../../shared/i18n.ts";
import type { Assistant, AssistantSummary } from "../../shared/types.ts";
import { updateAssistant } from "./actions.ts";
import { backgroundModelPick, noModelNote } from "./models.ts";
import { backgroundSettings } from "../../shared/background.ts";
import { completeWithUsage } from "./background-usage.ts";
import type { HobRuntime } from "./runtime.ts";
import { textOfContent } from "./transcript.ts";

/**
 * 选标志物的提示词（票里给的原文，不改字；真实评测后用户同意换成只写标志物的这一版，原来那段写气质的去掉了）。
 */
export const LOOK_PROMPT = `为一个助手选一个标志物。它只在给这个助手画头像时用：以后不管把它画成什么角色、什么画风，都带着同一个标志物，让人认得出是它。
助手叫「{name}」，职责：{duty}。{有详细职责时：详细职责：{dutyLong}}
选一个让人一眼联想到这份职责的小物件：一件单独的、常见的实物，形状简单，缩得很小也认得出。
标志物代表的是整份职责。详细职责里常会列出好几项具体的事（某个读数、某个步骤、某件工具），其中任何一项都只是一部分，别人看到它联想不到这个助手。先想这个助手照看的是什么、替人做成的是什么，再从这样东西本身或它最典型的产出里选。
输出一行，只输出这一行：标志物的中文名，2 到 6 个字。`;

/** 拼提示词：名字、职责、详细职责填进去（没有详细职责时那一段留空）。 */
export function lookPrompt(assistant: Pick<Assistant, "name" | "duty" | "dutyLong">): string {
  const dutyLong = assistant.dutyLong?.trim() ? `详细职责：${assistant.dutyLong.trim()}` : "";
  return LOOK_PROMPT.replace("{name}", () => assistant.name)
    .replace("{duty}", () => assistant.duty)
    .replace("{有详细职责时：详细职责：{dutyLong}}", () => dutyLong);
}

/** 行首的前缀：「标志物：」「第一行：」这类，连带前面的序号、项目符号和加粗符号。 */
const LINE_LABEL = /^(?:第[一二两12]\s*行|标志物)\s*[:：]\s*/;
const LEADING = /^[\*\-•>_\d.、\s]+/;
const QUOTES = /^[「『“"'‘(（*_]+|[」』”"'’)+*_]+$/g;
const TRAILING = /[。.!！,，;；:：、~～\s]+$/g;
/** 物件名里不会有的符号：模型在名字后面加了说明（「小铲子（花盆里那种）」）就从这里截。 */
const NOT_IN_NAME = /[/（(，,。；;：:、！!？?]/;

function stripLabel(line: string): string {
  let text = line.trim();
  for (;;) {
    const next = text.replace(LINE_LABEL, "").replace(LEADING, "");
    if (next === text) break;
    text = next;
  }
  return text;
}

/**
 * 解析模型的回答：取第一个非空行，去掉「标志物：」这类前缀和首尾的引号、标点；超过 6 个字截断，不算失败。
 * 没有内容算失败，原因里带上模型的回答。
 */
export function parseLookAnswer(text: string): { ok: false; error: string } | { ok: true; emblem: string } {
  const answer = text.trim().slice(0, 120) || t("空");
  const line = text.split(/\r?\n/).find((raw) => stripLabel(raw));
  if (!line) return { ok: false, error: t("写头像特征失败：模型没有给标志物（回答：{answer}）", { answer }) };
  const name = stripLabel(line).split(NOT_IN_NAME)[0]!.replace(QUOTES, "").replace(TRAILING, "").trim();
  const emblem = clampLookText(name, EMBLEM_MAX);
  if (!emblem) return { ok: false, error: t("写头像特征失败：模型没有给标志物（回答：{answer}）", { answer }) };
  return { ok: true, emblem };
}

export type LookWriteResult =
  | { ok: true; written: boolean; assistant: AssistantSummary; error?: string }
  | { ok: false; status: number; error: string };

export class AssistantLookManager {
  /** 新建助手以后要不要在后台选一次。测试里关掉：后台那一次会抢假模型排好的回答。 */
  autoWrite = true;
  private writing = new Set<string>();

  constructor(private readonly runtime: HobRuntime) {}

  isWriting(assistantId: string): boolean {
    return this.writing.has(assistantId);
  }

  /** 新建助手以后在后台选一次：开关关着就不选；预设头像自带标志物就不调；没配对话模型不写、不报错；选失败把原因记在 faceError。永远不抛。 */
  writeInBackground(assistantId: string): Promise<void> {
    if (!this.autoWrite) return Promise.resolve();
    if (!backgroundSettings(this.runtime.settings.settings.general).lookEmblem) return Promise.resolve();
    return this.write(assistantId, { background: true }).then(
      () => undefined,
      () => undefined,
    );
  }

  /**
   * 让模型选一个标志物。不点「重新写」时只在标志物缺的时候写（自定义头像没写过的）；
   * rewrite 换掉已经有的标志物。主助手没有标志物，没有可写的。没配对话模型：后台的那次悄悄跳过，设置页上点的回 400 说清原因。
   */
  async write(assistantId: string, options: { rewrite?: boolean; background?: boolean } = {}): Promise<LookWriteResult> {
    const { store, bus } = this.runtime;
    const assistant = store.assistant(assistantId);
    if (!assistant) return { ok: false, status: 404, error: t("助手不存在。") };
    // 主助手是整套头像的基准：没有标志物，不用调模型
    if (assistant.primary) return { ok: true, written: false, assistant: this.runtime.router.summary(assistant) };
    const current: AssistantLook = lookOf(assistant);
    if (current.emblem && options.rewrite !== true) return { ok: true, written: false, assistant: this.runtime.router.summary(assistant) };
    if (this.writing.has(assistantId)) return { ok: false, status: 409, error: t("这个助手的头像特征正在写。") };
    await this.runtime.models.get();
    const picked = backgroundModelPick("assist", this.runtime.settings.settings.models, this.runtime.models, { thinking: "off" });
    if (!picked) {
      if (options.background) return { ok: true, written: false, assistant: this.runtime.router.summary(assistant) };
      return { ok: false, status: 400, error: noModelNote(this.runtime.home) };
    }
    const ref = picked.ref;
    this.writing.add(assistantId);
    bus.emit({ type: "assistant-look", assistantId, writing: true });
    try {
      const answer = await this.ask(ref, assistant);
      // 写失败不动已有的内容，只记原因；写成功清掉上一次的原因。写完这次由头像表存（见 PATCH look 的处理）
      const saved = answer.ok
        ? await updateAssistant(this.runtime, assistantId, { look: { emblem: answer.emblem, emblemBy: "model" } })
        : await updateAssistant(this.runtime, assistantId, { faceError: answer.error });
      if (saved.status !== 200) return { ok: false, status: saved.status, error: (saved.body as { error?: string }).error ?? t("保存失败。") };
      return { ok: true, written: answer.ok, assistant: (saved.body as { assistant: AssistantSummary }).assistant, ...(answer.ok ? {} : { error: answer.error }) };
    } finally {
      this.writing.delete(assistantId);
      bus.emit({ type: "assistant-look", assistantId, writing: false });
    }
  }

  /** 调一次模型：reasoning off，45 秒超时，不走助手自己的会话。模型出错、超时都算写失败，原因照实给。 */
  private async ask(ref: string, assistant: Assistant): Promise<ReturnType<typeof parseLookAnswer>> {
    const prompt = lookPrompt(assistant);
    try {
      const model = await this.runtime.pi.model(ref);
      const piRuntime = await this.runtime.pi.runtime();
      const response = await completeWithUsage(
        piRuntime,
        model,
        { messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
        { reasoning: "off", maxTokens: 80, signal: AbortSignal.timeout(45_000), disableContinuation: true } as unknown as Parameters<typeof piRuntime.completeSimple>[2],
        { home: this.runtime.home, source: "look", assistantId: assistant.id },
      );
      if (response.stopReason === "error" || response.stopReason === "aborted") {
        return { ok: false, error: t("写头像特征失败：{reason}", { reason: response.errorMessage || (response.stopReason === "aborted" ? t("45 秒内没有回答") : t("模型没有给出回答")) }) };
      }
      return parseLookAnswer(textOfContent(response.content));
    } catch (error) {
      return { ok: false, error: t("写头像特征失败：{reason}", { reason: error instanceof Error ? error.message : String(error) }) };
    }
  }
}
