// 首页推荐：用户还没进任何对话时，输入框下面那排胶囊。照主动联系的做法，从手上正在发生的事里想，
// 而不是按助手的职责拼一句话。材料是主动联系那张事实清单，加上各助手最近几句对话；清单和对话都没什么可说的
// 就不调模型。后台隔一阵看一次，材料的指纹变了才重新生成；结果存进数据库，重启后还在。
import { createHash } from "node:crypto";
import { Cron } from "croner";
import type { AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import type { Assistant, AssistantTopic, HomeSuggestion, Item, Job, Place } from "../../shared/types.ts";
import { HOME_SUGGESTIONS_MAX } from "../../shared/types.ts";
import { userDb } from "./db.ts";
import type { ProactiveFact } from "./proactive.ts";
import { intervalCron } from "./proactive.ts";
import {
  assistantHistory,
  displayWidth,
  firstJsonArray,
  historyText,
  HOME_SUGGESTIONS_SYSTEM_PROMPT,
  type FollowUpTurn,
} from "./follow-up.ts";
import { backgroundModelPick } from "./models.ts";
import { backgroundSettings } from "../../shared/background.ts";
import { completeWithUsage } from "./background-usage.ts";
import type { HobRuntime } from "./runtime.ts";
import { RECENT_TALK } from "./session-tail.ts";

/** 后台多久看一次材料。和主动联系分开：首页推荐不看安静时段，也不占主动联系每天说几句话的名额。 */
const INTERVAL_MINUTES = 30;
/** 首页胶囊多宽：比对话里的推荐提问宽一点。首页一排是整行，装得下 15 个汉字；
 * 英文的词比汉字长，用同一个宽度会先被截掉一半，所以按 17 个汉字的高度算（约 34 个字母）。 */
export const HOME_MAX_SUGGESTION_WIDTH = 34;

/** 每条事实清单最多带多少条：清单平时不长，多了也挤掉最旧的。 */
const MAX_FACTS = 30;
/** 一个对话最多带最后几句；再早的和推荐的关系不大。 */
const RECENT_TURNS = RECENT_TALK;
/** 一句话最多带多少字，超出截掉。 */
const TURN_CHARS = 240;
/** 最近这么久没说过话的对话不带进来。 */
const CONVERSATION_DAYS = 7;
/** 刚加载完过这么久再看第一次：先让用户的请求走，这时显示的是上次存下的推荐。 */
const FIRST_LOOK_MS = 20_000;
/** 最多带几段对话：挑最近说过的，剩下的留给下一轮。 */
const MAX_CONVERSATIONS = 8;
/** 事实清单里定时检查命中只看最近这么久的。 */

/** 一次生成用的材料：给模型看的文字、材料的指纹、能推荐的助手 id，以及用户最近说的一句话。 */
export interface HomeMaterial {
  text: string;
  fingerprint: string;
  assistantIds: string[];
  latestUser?: string;
}

interface HomeSuggestionsState {
  fingerprint?: string;
  at?: string;
  items: HomeSuggestion[];
}

function isSuggestion(value: unknown): value is HomeSuggestion {
  return Boolean(value) && typeof value === "object" && typeof (value as HomeSuggestion).assistantId === "string" && typeof (value as HomeSuggestion).text === "string";
}

const STATE = "system/home-suggestions.json";

function readState(home: string): HomeSuggestionsState {
  const raw = userDb(home).read<Partial<HomeSuggestionsState> | null>(STATE, null);
  return {
    ...(typeof raw?.fingerprint === "string" ? { fingerprint: raw.fingerprint } : {}),
    ...(typeof raw?.at === "string" ? { at: raw.at } : {}),
    items: Array.isArray(raw?.items) ? raw.items.filter(isSuggestion).map((item) => ({ assistantId: item.assistantId, text: item.text })) : [],
  };
}

/** 助手那边的一段对话（主对话或某个话题）里最后几句：只带这阵子还说过的，句子截短。 */
interface ConversationMaterial {
  key: string;
  assistantId: string;
  label: string;
  turns: FollowUpTurn[];
  last: Item;
}

function conversationLabel(assistant: Assistant, topic?: AssistantTopic): string {
  if (topic) return assistant.primary ? `你的话题「${topic.name}」` : `${assistant.name} 的话题「${topic.name}」`;
  const main = assistant.topics ? "主对话" : "单聊";
  return assistant.primary ? `你的${main}` : `${assistant.name} 的${main}`;
}

function shortText(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return [...clean].length > TURN_CHARS ? `${[...clean].slice(0, TURN_CHARS).join("")}…` : clean;
}

function recentConversations(runtime: HobRuntime, assistants: Assistant[], now: Date): ConversationMaterial[] {
  const out: ConversationMaterial[] = [];
  const oldest = now.getTime() - CONVERSATION_DAYS * 24 * 60 * 60 * 1000;
  const collect = (assistant: Assistant, place: Place | undefined, topic?: AssistantTopic) => {
    const items = runtime.router.recentItems(assistant.id, place, oldest);
    const last = items.at(-1);
    if (!last || !(Date.parse(last.at) > oldest)) return;
    const turns = assistantHistory(items, assistant.name)
      .slice(-RECENT_TURNS)
      .map((turn) => ({ ...turn, text: shortText(turn.text) }))
      .filter((turn) => turn.text);
    if (!turns.some((turn) => turn.role === "user")) return;
    out.push({
      key: place?.topicId ? `topic:${assistant.id}:${place.topicId}` : `assistant:${assistant.id}`,
      assistantId: assistant.id,
      label: conversationLabel(assistant, topic),
      turns,
      last,
    });
  };
  for (const assistant of assistants) {
    collect(assistant, undefined);
    for (const topic of runtime.store.assistantTopics(assistant.id)) {
      if (topic.closedAt) continue;
      collect(assistant, { topicId: topic.id }, topic);
    }
  }
  return out.sort((a, b) => b.last.at.localeCompare(a.last.at)).slice(0, MAX_CONVERSATIONS);
}

/** 用户最近说过的一句话：让模型照着用户的语言写，不用猜材料里哪种话更多。 */
function latestUserTurn(conversations: ConversationMaterial[]): string | undefined {
  for (const conversation of conversations) {
    const turn = [...conversation.turns].reverse().find((item) => item.role === "user");
    if (turn?.text) return turn.text;
  }
  return undefined;
}

function closingRequest(latestUser: string | undefined): string {
  const base = `上面是各处现在的状态和最近的几句对话。给出用户此刻可能想说的话，最多 ${HOME_SUGGESTIONS_MAX} 条，用用户说话的语言写。`;
  if (!latestUser) return base;
  const quote = [...latestUser].length > 200 ? `${[...latestUser].slice(0, 200).join("")}…` : latestUser;
  return `${base}用户最近说的是：「${quote}」`;
}

/**
 * 材料：主动联系那张事实清单，加上各助手最近几句对话。
 * 清单空、对话也没有可说的，返回 undefined：不调模型，也不出推荐。
 */
export function homeMaterial(runtime: HobRuntime, now: Date = new Date(), jobs?: Job[]): HomeMaterial | undefined {
  const facts: ProactiveFact[] = runtime.proactive.collectFacts(now, { includeAssistantSteps: true, ...(jobs ? { jobs } : {}) });
  const conversations = recentConversations(runtime, runtime.store.assistants(), now);
  if (!facts.length && !conversations.length) return undefined;
  const assistantIds = [...new Set([...facts.map((fact) => fact.assistantId), ...conversations.map((conversation) => conversation.assistantId)])];
  const lines: string[] = [];
  if (facts.length) {
    lines.push("## 手上正在发生的事", ...facts.slice(0, MAX_FACTS).map((fact) => `- [${fact.assistantId}] ${fact.where}：${fact.body}（${fact.label}）`));
  }
  if (conversations.length) {
    lines.push("", "## 最近的对话");
    for (const conversation of conversations) {
      lines.push("", `### [${conversation.assistantId}] ${conversation.label}`, historyText(conversation.turns));
    }
  }
  const fingerprint = createHash("sha1")
    .update(JSON.stringify({
      facts: facts.slice(0, MAX_FACTS).map((fact) => [fact.key, fact.fingerprint]),
      conversations: conversations.map((conversation) => [conversation.key, conversation.last.id, conversation.last.at]),
    }))
    .digest("hex");
  const latestUser = latestUserTurn(conversations);
  return { text: lines.join("\n"), fingerprint, assistantIds, ...(latestUser ? { latestUser } : {}) };
}

/** 从回复里取合法的推荐：助手必须是材料里出现过的，句子按显示宽度限长，同样的句子只留一次。 */
export function parseHomeSuggestions(text: string, assistantIds: readonly string[]): HomeSuggestion[] {
  const parsed = firstJsonArray(text);
  if (!Array.isArray(parsed)) return [];
  const allowed = new Set(assistantIds);
  const seen = new Set<string>();
  const out: HomeSuggestion[] = [];
  for (const value of parsed) {
    if (!value || typeof value !== "object") continue;
    const { assistantId, text: line } = value as { assistantId?: unknown; text?: unknown };
    if (typeof assistantId !== "string" || typeof line !== "string") continue;
    const id = assistantId.trim();
    const body = line.trim();
    if (!allowed.has(id) || !body || displayWidth(body) > HOME_MAX_SUGGESTION_WIDTH || seen.has(body)) continue;
    seen.add(body);
    out.push({ assistantId: id, text: body });
    if (out.length >= HOME_SUGGESTIONS_MAX) break;
  }
  return out;
}

function assistantText(message: AssistantMessage): string {
  return message.content.map((part) => part.type === "text" ? part.text : "").filter(Boolean).join("\n").trim();
}

/** 生成用的上下文：系统提示词 + 材料那句话。导出给评测用，保证评测看的就是线上这一份。 */
export function homeContext(material: HomeMaterial): Context {
  return {
    systemPrompt: HOME_SUGGESTIONS_SYSTEM_PROMPT,
    messages: [{ role: "user", content: `${material.text}\n\n${closingRequest(material.latestUser)}`, timestamp: 0 }],
  };
}

export async function generateHomeSuggestions(
  runtime: { completeSimple: (model: Model<any>, context: Context, options?: Record<string, unknown>) => Promise<AssistantMessage> },
  model: Model<any>,
  material: HomeMaterial,
  usage: { home?: string; assistantId?: string } = {},
): Promise<HomeSuggestion[]> {
  try {
    const response = await completeWithUsage(runtime, model, homeContext(material), {
      reasoning: "off",
      maxTokens: 512,
      signal: AbortSignal.timeout(30_000),
      disableContinuation: true,
    }, { source: "home", ...usage });
    if (response.stopReason === "error" || response.stopReason === "aborted") return [];
    return parseHomeSuggestions(assistantText(response), material.assistantIds);
  } catch (error) {
    console.error("首页推荐生成失败：", error instanceof Error ? error.message : String(error));
    return [];
  }
}

/** 首页推荐：后台生成、落盘、推给前端。 */
export class HomeSuggestionsService {
  private cron?: Cron;
  private first?: NodeJS.Timeout;
  running = false;
  private loaded?: HomeSuggestionsState;

  constructor(private readonly runtime: HobRuntime) {}

  private state(): HomeSuggestionsState {
    this.loaded ??= readState(this.runtime.home);
    return this.loaded;
  }

  /** 现在的推荐：关掉时不显示（旧结果还留着，重新打开后下一轮会按新材料重想），已经归档的助手提出的也不显示。 */
  items(): HomeSuggestion[] {
    if (!this.enabled()) return [];
    return this.state().items.filter((item) => Boolean(this.runtime.store.assistant(item.assistantId)));
  }

  private enabled(): boolean {
    return backgroundSettings(this.runtime.settings.settings.general).homeSuggestions;
  }

  /** 用户开口跟某个助手说话了：首页上给他的那几颗先拿掉，不等下一轮；对话变了，下一轮会照新的材料重想。 */
  dismiss(assistantId: string): void {
    const previous = this.state().items;
    const items = previous.filter((item) => item.assistantId !== assistantId);
    if (items.length === previous.length) return;
    this.save({ ...this.state(), items });
    this.publish(items, previous);
  }

  private save(state: HomeSuggestionsState): void {
    this.loaded = state;
    userDb(this.runtime.home).write(STATE, state);
  }

  private publish(items: HomeSuggestion[], previous: HomeSuggestion[]): void {
    if (JSON.stringify(items) === JSON.stringify(previous)) return;
    this.runtime.bus.emit({ type: "home-suggestions", items });
  }

  start(): void {
    this.reload(FIRST_LOOK_MS);
  }

  /** 开关变了：关掉就停排、清掉已有推荐；重新打开排上并立刻看一次（指纹没变就不会白调模型）。 */
  reload(delay = 0): void {
    this.stop();
    if (!this.enabled()) {
      this.clear();
      return;
    }
    const look = () => void this.refresh().catch((error) => console.error("首页推荐这一轮失败：", error));
    this.cron = new Cron(intervalCron(INTERVAL_MINUTES), { timezone: this.runtime.settings.settings.general.timezone }, look);
    this.first = setTimeout(look, delay);
    this.first.unref();
  }

  private clear(): void {
    const previous = this.state().items;
    if (previous.length > 0 || this.state().fingerprint) this.save({ items: [] });
    this.publish([], previous);
  }

  stop(): void {
    this.cron?.stop();
    this.cron = undefined;
    clearTimeout(this.first);
  }

  /** 看一次材料：关掉直接清掉；指纹没变就不调模型；材料空了也把推荐清掉。 */
  async refresh(now: Date = new Date()): Promise<void> {
    if (!this.enabled()) {
      this.clear();
      return;
    }
    if (this.running) return;
    this.running = true;
    try {
      await this.runtime.router.warmRecent(now.getTime() - CONVERSATION_DAYS * 24 * 60 * 60 * 1000);
      const material = homeMaterial(this.runtime, now, await this.runtime.store.jobsGently());
      if (!material) {
        this.clear();
        return;
      }
      const primary = this.runtime.store.assistants().find((assistant) => assistant.primary);
      if (!primary) return;
      await this.runtime.models.get();
      const pick = backgroundModelPick("assist", this.runtime.settings.settings.models, this.runtime.models, { assistant: primary, thinking: "off" });
      if (!pick) return;
      const fingerprint = `${material.fingerprint}|${pick.ref}`;
      if (this.state().fingerprint === fingerprint) return;
      const model = await this.runtime.pi.model(pick.ref);
      const items = await generateHomeSuggestions(await this.runtime.pi.runtime(), model, material, { home: this.runtime.home, assistantId: primary.id });
      const previous = this.state().items;
      this.save({ fingerprint, at: now.toISOString(), items });
      this.publish(items, previous);
    } finally {
      this.running = false;
    }
  }
}
