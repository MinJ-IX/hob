// 对话里的内容 → 平台上的消息。每条线路一条一条发；发不出去的存着，连上以后接着发（重启也一样），已经发出去的那几条不重发。
// 卡片有变化时（在网页上答了、按了按钮），只改对应的那几条消息。
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { basename } from "node:path";
import { parseReply, replyPlainText } from "simple-intelligent-ui";
import { resolveInlineCardRecord } from "../../../shared/cards.ts";
import { mimeOf } from "../../../shared/files.ts";
import { t } from "../../../shared/i18n.ts";
import { fmtDuration, noteShown } from "../../../shared/activity-text.ts";
import type { Item, JobStep, RouterActivity } from "../../../shared/types.ts";
import { timed } from "../bounds.ts";
import { issueCardTicket } from "../card-page.ts";
import { nodeKey, parseNodeKey, type OwnerNode } from "../ownership.ts";
import { conversationTarget } from "../../../shared/push-target.ts";
import { readInside } from "../sandbox/workspace.ts";
import { userError } from "../user-facing.ts";
import { blocksText, countBlocks, line as textLine, splitBlocks } from "./blocks.ts";
import { approvalCard, short, type CardFocus } from "./card-chat.ts";
import { draftCard, findCard, isDraft, isMenu, recordCard } from "./cards.ts";
import { cardDrafts, readyLength, replyDrafts, type ChannelDraft, type ContentContext } from "./content.ts";
import type { ChannelLive, ChannelManager } from "./manager.ts";
import { PlatformError } from "./net.ts";
import { groupIdOf, markVia, nodePath, nodeState } from "./nodes.ts";
import { drawCard, imageFetcher, splitCard } from "./picture.ts";
import { isProgress, nodeTodos, outputTail, pace, progressId, progressOf, workingLines } from "./progress.ts";
import type { ChannelContent, ChannelLine, ChannelPost, Destination } from "./store.ts";
import type { ChannelBlock, ChannelFile, ChannelMessage, ChatRef } from "./types.ts";

/** 第几次没发出去以后等多久再试（秒）；都试完就留着，等用户再说话 */
const RETRY = [5, 30, 120, 600, 1800, 3600, 10800];
/** 过了这么久才补发的，写明原来是什么时候的 */
const LATE_MS = 10 * 60_000;
const TYPING_MS = 4000;
/** 一条回复最多画这么多张图，多出来的写成文字 */
const MAX_PICTURES = 12;
const HOUR = 3600_000;
/** 边写边显示：先等这么久攒几个字，显示完再歇这么久，合起来大约一秒一次 */
const FIRST_MS = 300;
const EVERY_MS = 700;
/** 平台显示不了写到一半的：一条回复最多提前发这么几次，有的平台他说一句只让回十来条 */
const MAX_EARLY = 3;

/** 助手在做什么：隔多久换一次；没有变化也隔一阵更新用时（Telegram 的草稿 30 秒不动就没了） */
const WORK_MS = 1000;
const WORK_IDLE_MS = 10_000;
/** 显示不了草稿的地方，隔这么久还没有回复就说一声 */
const LONG_MS = 60_000;
/** 这一轮的状态没了，等这么久还没有回复接上，就是不会有了 */
const GRACE_MS = 1500;
/** 任务没有新进展也隔一阵更新用时；有进展时多久改一次见 pace */
const TICK_MS = 15_000;
/** 一件事的消息连着改不成这么几次（多半是被删了）就不再改 */
const MAX_STRIKES = 5;
/** 平台不让改太久以前的消息，重新连上时只补这么久以内的 */
const RECENT_MS = 48 * HOUR;
/** 灰色提示先等一等：多半马上就有回复，放在它开头 */
const NOTE_MS = 3000;

/** 这一条要不要发：没说完、没画完的先不发。灰色提示不单独成条，见 note。 */
const worthSending = (item: Item): boolean =>
  item.kind === "assistant" ? !item.streaming && !item.holdCards?.length
  : item.kind === "image" ? item.status === "failed" || (item.status === "done" && Boolean(item.path))
  : item.kind === "question" || item.kind === "file" || item.kind === "card" || item.kind === "draft" || Boolean(progressId(item));

/** 一条消息的内容指纹：和上次一样就不用改。 */
const fingerprint = (draft: ChannelDraft): string =>
  createHash("sha1").update(JSON.stringify(draft, function (this: Record<string, unknown>, key, value) {
    const raw = this[key];
    return raw instanceof Uint8Array ? createHash("sha1").update(raw).digest("hex") : value;
  })).digest("hex");

type Reply = Extract<Item, { kind: "assistant" }>;
type Drawn = Map<string, Promise<ChannelFile | undefined>>;

/** 正在写的一条回复。post 等整条写完才存下来 */
interface Writing {
  line: string;
  post: ChannelPost;
  item: Reply;
  speaker?: string;
  text: string;
  /** 这一条平台显示不了写到一半的，改成写完一段发一段 */
  whole?: true;
  early: number;
  /** 全写完了，等坏了的卡片重写 */
  ended?: true;
  /** 有新的字还没显示 */
  stale?: true;
  timer?: NodeJS.Timeout;
}

/** 还没开始写回复，先在回复的位置显示助手在做什么。post 只用来排版，不存 */
interface Working {
  node: OwnerNode;
  speaker?: string;
  line: string;
  post: ChannelPost;
  /** 上次显示是什么时候 */
  at: number;
  /** 这个聊天里显示不了草稿：等到 due 还没回复就发一条说明，said 是发了的那条 */
  off?: true;
  due: number;
  said?: { id: string; chat: ChatRef; since?: string };
  timer?: NodeJS.Timeout;
}

/** 卡片的位置是按 \n 换行算的 */
const newlines = (text: string) => text.replace(/\r\n?/g, "\n");

const spokenBy = (speaker?: string): { speaker?: string } => (speaker && speaker !== "user" && speaker !== "system" ? { speaker } : {});

/** 几条文字并成一条 */
const join = ([first, ...rest]: readonly ChannelMessage[]): ChannelMessage =>
  rest.reduce((all, { text, blocks }) => ({ ...all, text: `${all.text}\n\n${text}`, blocks: [...all.blocks, ...blocks] }), first!);

export class ChannelOutbox {
  /** 这一轮的回复要发去哪：回复还没落定，用户可能已经在别处说了下一句 */
  private readonly pinned = new Map<string, Destination>();
  private readonly focus = new Map<string, CardFocus>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly typing = new Map<string, NodeJS.Timeout>();
  /** 这一轮说完了还没完的：写坏的卡片在重写、图在画。一直显示正在输入，不然那边看着像没下文了 */
  private readonly unfinished = new Map<string, Set<string>>();
  private readonly writing = new Map<string, Writing>();
  /** 每个对话里谁正在做什么 */
  private readonly doing = new Map<string, RouterActivity>();
  private readonly working = new Map<string, Working>();
  /** 任务、转交这些什么时候改下一次 */
  private readonly ticks = new Map<string, { due: number; timer: NodeJS.Timeout }>();
  private readonly strikes = new Map<string, number>();
  private readonly notes = new Map<string, { list: { text: string; icon: string; at: number }[]; to?: Destination; timer: NodeJS.Timeout }>();
  /** 画好的卡片：边写边显示时每次都用得着，这一条发完就不留 */
  private readonly drawn = new WeakMap<ChannelPost, Drawn>();
  /** 平台现在不收的线路，和它说的原因：等用户开口 */
  readonly closed = new Map<string, string>();
  /** 草稿的编号：重启以后也不和以前的重复 */
  private draftId = Date.now();

  constructor(private readonly channels: ChannelManager) {}

  stop(): void {
    for (const timer of [...this.timers.values(), ...this.typing.values(), ...[...this.writing.values(), ...this.working.values(), ...this.ticks.values(), ...this.notes.values()].map((entry) => entry.timer)]) clearTimeout(timer);
    for (const map of [this.writing, this.working, this.ticks, this.notes, this.doing]) map.clear();
    this.timers.clear();
    this.typing.clear();
  }

  pin(node: OwnerNode, itemId: string, destination: Destination): void {
    this.pinned.set(`${nodeKey(node)}/${itemId}`, destination);
  }

  /** 对话里新出现、或又更新了一次的一条。 */
  item(node: OwnerNode, item: Item, speaker?: string): void {
    const { store } = this.channels, key = `${nodeKey(node)}/${item.id}`;
    const pinned = this.pinned.get(key), to = pinned ?? this.channels.replyTo(node, speaker);
    if (item.kind === "note") return this.note(node, item, to);
    if (item.kind === "user") return this.fromUser(node, item, to);
    // 定时任务自己跑起来的，不每次报一声：结果由助手说，在跑的 /tasks 看得到
    if (item.kind === "job" && !to && this.channels.runtime.store.job(item.jobId)?.routineId) return;
    const rewriting = item.kind === "assistant" && Boolean(item.holdCards?.length);
    this.finishing(node, item.id, rewriting || (item.kind === "image" && item.status === "pending"), speaker);
    if (item.kind === "assistant" && item.streaming) this.begin(node, key, item, to, speaker);
    const writing = this.writing.get(key);
    if (writing && rewriting) { Object.assign(writing, { text: newlines((item as Reply).text), ended: true }); this.grow(key, writing); }
    // 图要画一阵：画好时这一轮早说完了，先记着是在哪要的
    if (!worthSending(item)) { if (to && item.kind === "image" && item.status !== "failed") this.pinned.set(key, to); return; }
    this.pinned.delete(key);
    if (writing) {
      this.writing.delete(key);
      clearTimeout(writing.timer);
      writing.post.said = this.said(item);
      writing.post.todo = { item, ...(writing.speaker ? { speaker: writing.speaker } : {}), tries: 0 };
      this.add(writing.post);
      return;
    }
    const line = this.channels.outboundLine(node, to?.to);
    if (!line || item.via || store.post(`${line.id}/${key}`)) return;
    // 改成发到这里之前就有的不补发：网页上那一轮的回复，后来卡片状态变了又会推一次
    const since = store.destination(node)?.since;
    if (!pinned && since && item.at < since) return;
    // 同一个任务接着做：前一轮那条停在它结束时的样子
    if (item.kind === "job" && item.round) for (const post of store.postsWithCard(progressId(item)!)) this.freeze(post, progressId(item)!);
    this.repeat(line, node, item, speaker, to?.chat);
  }

  /** 发对话里的一条，不看它是什么时候的（新建的话题串里先放一条以前的回复）。 */
  repeat(line: ChannelLine, node: OwnerNode, item: Item, speaker?: string, chat?: ChatRef): void {
    const post = this.post(line, node, item, chat);
    if (!this.channels.store.post(post.id)) this.add({ ...post, ...(item.kind === "assistant" ? this.before(node, speaker) : {}), said: this.said(item), todo: { item, ...spokenBy(speaker), tries: 0 } });
  }

  /** 回复接着用刚才显示「在做什么」的那个草稿，开头放上这之前的灰色提示。 */
  private before(node: OwnerNode, speaker?: string): Pick<ChannelPost, "draft" | "notes"> {
    const key = `${nodeKey(node)}/${speaker ?? ""}`, working = this.working.get(key), draft = working?.post.draft, notes = this.takeNotes(node);
    clearTimeout(working?.timer);
    this.working.delete(key);
    if (working) this.told(working);
    return { ...(draft ? { draft } : {}), ...(notes.length ? { notes } : {}) };
  }

  // ---------- 灰色提示、表情 ----------

  private note(node: OwnerNode, item: Extract<Item, { kind: "note" }>, to?: Destination): void {
    if (!noteShown(item) || !this.channels.outboundLine(node, to?.to)) return;
    const key = nodeKey(node), held = this.notes.get(key);
    clearTimeout(held?.timer);
    const flush = () => {
      // 这一轮还没完：等回复一起
      if (this.busyNode(key)) { const next = this.notes.get(key); if (next) { next.timer = setTimeout(flush, NOTE_MS); next.timer.unref(); } return; }
      const line = this.channels.outboundLine(node, to?.to), texts = this.takeNotes(node), at = this.channels.nowIso();
      if (line && texts.length) this.add({ id: `${line.id}/${key}/note-${at}`, line: line.id, node: key, at, ...(to?.chat ? { chat: to.chat } : {}), said: short(texts.join(" "), 200), parts: [], todo: { blocks: [textLine(texts.join("\n"), "note")], tries: 0 } });
    };
    const timer = setTimeout(flush, NOTE_MS);
    timer.unref();
    this.notes.set(key, { list: [...(held?.list ?? []), { text: short(item.text, 200), icon: item.icon, at: Date.now() }].slice(-5), ...(to ? { to } : {}), timer });
  }

  private takeNotes(node: OwnerNode): string[] {
    const held = this.notes.get(nodeKey(node));
    clearTimeout(held?.timer);
    this.notes.delete(nodeKey(node));
    return held?.list.map(({ text }) => text) ?? [];
  }

  /** 别的助手交过来的事：先说一声是什么，不然接下来的回复没头没尾。用户自己说的，看助手有没有点表情。 */
  private fromUser(node: OwnerNode, item: Extract<Item, { kind: "user" }>, to?: Destination): void {
    const { from, forwardedFrom, id, at, text } = item, who = from?.assistantId ?? (forwardedFrom && "assistantId" in forwardedFrom ? forwardedFrom.assistantId : undefined);
    if (!who) return this.react(item);
    this.note(node, { kind: "note", id, at, icon: "info", text: t("「{name}」转来：{text}", { name: from?.name ?? this.channels.runtime.store.assistant(who)?.name ?? who, text: text.trim().split("\n")[0]! }) }, to);
  }

  /** 助手在用户那句话上点了表情。平台点不了的，把表情当消息发：有时这就是它全部的回应。 */
  private react(item: Extract<Item, { kind: "user" }>): void {
    const { store } = this.channels, emoji = item.reactions?.findLast(({ by }) => by !== "user")?.emoji;
    const post = emoji && item.via ? store.findPost((entry) => entry.from === "user" && entry.itemId === item.id) : undefined;
    if (!emoji || !post || post.reacted === emoji) return;
    store.savePost(Object.assign(post, { reacted: emoji }));
    this.channels.queue(post.line, async () => {
      const { conn } = this.channels.live(post.line) ?? {};
      if (conn?.react && await conn.react(post.parts[0]!.id, emoji).then(() => true, () => false)) return;
      await this.channels.say(post.line, post.chat!, emoji);
    });
  }

  // ---------- 正在做什么 ----------

  private readonly busyNode = (key: string): boolean => [...this.doing.keys()].some((entry) => entry.startsWith(`${key}/`));

  /** 这个对话里正在做的，给 /status 看。 */
  doingNow(node: OwnerNode): RouterActivity | undefined {
    return [...this.doing].find(([key]) => key.startsWith(`${nodeKey(node)}/`))?.[1];
  }

  /** 助手这一轮走到哪了。平台能显示草稿的，在回复的位置写出来，回复来了接着用同一个草稿；不能的先只有「正在输入」，久了说一声。 */
  activity(node: OwnerNode, activity: RouterActivity | null, speaker?: string): void {
    const key = `${nodeKey(node)}/${speaker ?? ""}`;
    if (activity) this.doing.set(key, activity);
    else this.doing.delete(key);
    this.setTyping(node, this.busyNode(nodeKey(node)), speaker);
    let working = this.working.get(key);
    if (!activity) {
      if (working) this.wake(key, working, GRACE_MS);
      return;
    }
    if (!working) {
      const line = this.channels.outboundLine(node, this.channels.replyTo(node, speaker)?.to), live = line && this.channels.live(line.id);
      if (!line || !live) return;
      working = { node, line: line.id, post: { id: "", line: line.id, node: nodeKey(node), at: this.channels.nowIso(), parts: [] }, at: Date.now(), due: Date.now() + (this.channels.options.longWaitMs ?? LONG_MS), ...(live.conn.draft ? {} : { off: true as const }), ...spokenBy(speaker) };
      this.working.set(key, working);
    }
    this.wake(key, working, Math.max(0, (working.off ? working.due : working.at + WORK_MS) - Date.now()));
  }

  private wake(key: string, working: Working, wait: number): void {
    clearTimeout(working.timer);
    working.timer = setTimeout(() => {
      delete working.timer;
      this.channels.queue(working.line, () => this.work(key, working));
    }, wait);
    working.timer.unref();
  }

  private async work(key: string, working: Working): Promise<void> {
    const { node, speaker, post } = working, live = this.channels.live(working.line), activity = this.doing.get(key), here = () => this.working.get(key) === working;
    if (!here()) return;
    if (!activity) {
      // 这一轮完了，没有回复接上：拿掉
      this.working.delete(key);
      if (live) await this.withdraw(live, post);
      this.told(working);
      return;
    }
    // 在回用户的话才显示：助手自己开口的那一轮，最后可能决定不说
    const to = this.channels.replyTo(node, speaker);
    if (to && live?.status.state === "online" && !this.closed.has(working.line)) {
      if (to.chat) post.chat = to.chat;
      const rows = workingLines(this.channels.runtime.home, activity, nodeTodos(this.channels.runtime, node), Date.now());
      const render = async (lines: readonly string[]) => (await this.messages(live, post, { blocks: [textLine(lines.join("\n"))], ...(speaker ? { speaker } : {}) }, true))[0]?.message;
      if (working.off) await this.still(working, live, activity, () => render([t("仍在处理，发送 /status 可查看进度，发送 /stop 可停止。"), ...rows]));
      else {
        const message = await render([...(this.notes.get(nodeKey(node))?.list ?? []).map(({ text }) => text), ...rows]);
        if (!message || !here()) return;
        const shown = await this.sketch(live, post, message).catch((error) => {
          console.error(`渠道 ${working.line} 没能显示正在做什么：${this.channels.reason(working.line, error)}`);
          return false;
        });
        if (!shown) { await this.withdraw(live, post); working.off = true; }
      }
    }
    working.at = Date.now();
    if (here() && !working.timer) this.wake(key, working, working.off ? Math.max(WORK_IDLE_MS, working.due - Date.now()) : to ? WORK_IDLE_MS : GRACE_MS);
  }

  /** 每个对话哪一轮说过「仍在处理」了 */
  private readonly longTurns = new Map<string, string | undefined>();

  /** 显示不了草稿的：等久了说一声还在做，能改消息的接着改这一条；改不了的一轮只说一次，有的平台用户说一句只让回几条。 */
  private async still(working: Working, live: ChannelLive, activity: RouterActivity, render: () => Promise<ChannelMessage | undefined>): Promise<void> {
    const key = nodeKey(working.node), canEdit = Boolean(live.caps.edit && live.conn.edit);
    if (Date.now() < working.due) return;
    working.due = Date.now() + TICK_MS;
    if (!canEdit && this.longTurns.get(key) === activity.startedAt) return;
    this.longTurns.set(key, activity.startedAt);
    const message = await render();
    if (!message) return;
    try {
      if (working.said) await live.conn.edit!(working.said.id, message);
      else {
        working.said = { id: (await live.conn.send({ ...message, ...(live.caps.silent ? { silent: true } : {}) })).id, chat: message.chat, since: activity.startedAt };
        if (canEdit) this.channels.store.setDraft(live.line.id, `still-${working.said.id}`, { id: working.said.id, chat: message.chat });
      }
    } catch (error) {
      console.error(`渠道 ${working.line} 没能说明还在处理：${this.channels.reason(working.line, error)}`);
    }
  }

  /** 那条「仍在处理」用完了：改成用了多久，不留着像还在做的样子。 */
  private told({ line, said }: Working): void {
    if (!said) return;
    this.channels.queue(line, async () => {
      const live = this.channels.live(line), text = t("用时 {duration}", { duration: fmtDuration(Date.now() - Date.parse(said.since ?? this.channels.nowIso())) });
      if (live?.caps.edit) await live.conn.edit?.(said.id, { chat: said.chat, text, blocks: [textLine(text, "note")] }).catch(() => undefined);
      this.channels.store.setDraft(line, `still-${said.id}`, undefined);
    });
  }

  // ---------- 任务、转交、应用 ----------

  /** 在跑的任务最新的一步，要的是它的输出 */
  private readonly steps = new Map<string, JobStep>();

  step(jobId: string, step: JobStep): void {
    if (step.kind !== "tool") return;
    this.steps.set(jobId, step);
    this.progress(`job:${jobId}`);
  }

  outputOf(jobId: string): string[] {
    const step = this.steps.get(jobId);
    return step ? outputTail(this.channels.runtime.home, step) : [];
  }

  /** 有变化：最多等 wait 再改那条消息，期间再有变化一起改。还在跑的隔一阵更新一次用时。 */
  progress(id: string, wait = pace(this.channels.runtime, id, this.channels.now()) ?? 0): void {
    const due = Date.now() + wait, planned = this.ticks.get(id);
    if (planned && planned.due <= due) return;
    clearTimeout(planned?.timer);
    const timer = setTimeout(() => {
      this.ticks.delete(id);
      const next = pace(this.channels.runtime, id, this.channels.now());
      if (!next) this.steps.delete(id.slice(4));
      if (!this.channels.store.postsWithCard(id).some((post) => post.parts.some((part) => part.card === id && !part.old))) return;
      this.cardChanged(id);
      if (next) this.progress(id, Math.max(TICK_MS, next));
    }, wait);
    timer.unref();
    this.ticks.set(id, { due, timer });
  }

  /** 刚连上：断开、重启期间变了的补上。 */
  catchUp(lineId: string): void {
    const from = new Date(this.channels.now() - RECENT_MS).toISOString();
    for (const id of this.channels.store.progressCards(lineId, from, isProgress)) this.progress(id, 0);
  }

  /** 线路换了主人：以前发给上一个人的不再跟着变。 */
  freezeAll(lineId: string): void {
    const { store } = this.channels;
    for (const id of store.progressCards(lineId, "", isProgress)) for (const post of store.postsWithCard(id)) if (post.line === lineId) this.freeze(post, id);
  }

  /** 不再改它。 */
  private freeze(post: ChannelPost, id: string): void {
    for (const part of post.parts) if (part.card === id) part.old = true;
    this.channels.store.savePost(post);
  }

  private post(line: ChannelLine, node: OwnerNode, item: Item, chat?: ChatRef): ChannelPost {
    return { id: `${line.id}/${nodeKey(node)}/${item.id}`, line: line.id, node: nodeKey(node), at: item.at, ...(chat ? { chat } : {}), itemId: item.id, parts: [] };
  }

  // ---------- 边写边显示 ----------

  /** 在回用户的话才边写边显示：助手自己开口的那一轮，写到最后可能决定不说了。 */
  private begin(node: OwnerNode, key: string, item: Reply, to: Destination | undefined, speaker?: string): void {
    const line = to && this.channels.outboundLine(node, to.to);
    if (line) this.writing.set(key, { line: line.id, post: { ...this.post(line, node, item, to.chat), ...this.before(node, speaker) }, item, ...spokenBy(speaker), text: "", early: 0 });
  }

  /** 又写了几个字。 */
  delta(node: OwnerNode, itemId: string, text: string): void {
    const key = `${nodeKey(node)}/${itemId}`, writing = this.writing.get(key);
    if (!writing) return;
    writing.text = newlines(writing.text ? writing.text + text : text.trimStart());
    this.grow(key, writing);
  }

  private grow(key: string, writing: Writing): void {
    writing.stale = true;
    if (writing.timer) return;
    writing.timer = setTimeout(() => this.channels.queue(writing.line, async () => {
      delete writing.stale;
      await this.show(key, writing).catch((error) => {
        // 显示不出来不要紧：写完了照常发
        console.error(`渠道 ${writing.line} 没能边写边显示：${this.channels.reason(writing.line, error)}`);
        if (writing.whole) writing.early = MAX_EARLY;
        writing.whole = true;
      });
      writing.timer = setTimeout(() => { delete writing.timer; if (writing.stale && this.writing.get(key) === writing) this.grow(key, writing); }, EVERY_MS);
      writing.timer.unref();
    }), FIRST_MS);
    writing.timer.unref();
  }

  /** 写完的部分先当正式的消息发出去，还在写的那段显示成草稿。在线路的队列里跑。 */
  private async show(key: string, writing: Writing): Promise<void> {
    const { post, item, speaker } = writing, live = this.channels.live(writing.line);
    const gone = () => this.writing.get(key) !== writing || live?.status.state !== "online" || this.closed.has(writing.line);
    if (!live || gone()) return;
    const text = writing.text, begun = post.begun ?? { text: "", parts: 0, cards: 0 }, drafts = Boolean(live.conn.draft) && !writing.whole;
    const render = (upTo: string, sketch: boolean) => this.messages(live, post, { item: { ...item, text: upTo }, ...(speaker ? { speaker } : {}) }, sketch);
    const ready = drafts || writing.ended || writing.early < MAX_EARLY ? timed(1000, () => readyLength(text.slice(begun.text.length), live.caps, { drafts, ended: writing.ended })) : 0;
    if (ready) {
      const done = text.slice(0, begun.text.length + ready);
      for (const { message, hash } of await render(done, false)) await this.send(live, post, message, { hash });
      writing.early += 1;
      post.begun = { text: done, parts: post.parts.length, cards: begun.cards + parseReply(done.slice(begun.text.length)).segments.filter((segment) => segment.type === "card").length };
    }
    if (!drafts || writing.ended) return;
    const message = (await render(text, true)).findLast(({ message: { file, text: words } }) => !file && words.trim())?.message;
    if (!message || gone()) return;
    if (await this.sketch(live, post, message)) return;
    await this.withdraw(live, post);
    writing.whole = true;
  }

  /** 显示成草稿；这个聊天里显示不了返回 false。 */
  private async sketch(live: ChannelLive, post: ChannelPost, message: ChannelMessage): Promise<boolean> {
    const { store } = this.channels, draft = (post.draft ??= String((this.draftId += 1)));
    const result = await live.conn.draft!(draft, message, store.drafts(live.line.id)[draft]?.id);
    if (result) store.setDraft(live.line.id, draft, { id: result.id });
    return result !== false;
  }

  /** 草稿不要了，拿掉。left：换成定稿的那条就是它，不用拿 */
  private async withdraw({ conn, line }: ChannelLive, post: ChannelPost, left?: string): Promise<void> {
    const { draft } = post, shown = draft && this.channels.store.drafts(line.id)[draft]?.id;
    delete post.draft;
    if (!draft) return;
    if (left === undefined || (shown && shown !== left)) await conn.draft?.(draft, undefined, shown).catch((error) => console.error(`渠道 ${line.id} 有一条草稿没拿掉：${this.channels.reason(line.id, error)}`));
    this.channels.store.setDraft(line.id, draft, undefined);
  }

  /** 重新连上以后，把上一次连着时没收尾的草稿拿掉：重启时写到一半的，会从头再写。 */
  async sweep(live: ChannelLive): Promise<void> {
    const { conn, line, stale = {} } = live;
    delete live.stale;
    for (const [draft, { id, chat }] of Object.entries(stale)) {
      const text = t("此次处理已中断。");
      await (chat ? conn.edit?.(id, { chat, text, blocks: [textLine(text, "note")] }) : conn.draft?.(draft, undefined, id))?.catch((error) => console.error(`渠道 ${line.id} 有一条草稿没拿掉：${this.channels.reason(line.id, error)}`));
      this.channels.store.setDraft(line.id, draft, undefined);
    }
  }

  private async send(live: ChannelLive, post: ChannelPost, message: ChannelMessage, part: { hash?: string; card?: string }): Promise<void> {
    const { id } = await live.conn.send({ ...message, ...(post.draft ? { draft: post.draft } : {}) });
    await this.withdraw(live, post, id);
    post.parts.push({ id, ...part });
  }

  /** Hob 要说的一句话（这一轮没回出来的原因），和回复发去同一个地方。 */
  text(node: OwnerNode, reason: string, to?: Destination): void {
    const text = userError(reason), line = this.channels.outboundLine(node, to?.to), at = this.channels.nowIso(), held = this.notes.get(nodeKey(node));
    // 同一件事在网页上刚写了一行灰字，不说两遍
    if (held) held.list = held.list.filter((note) => note.icon !== "info" || note.at < Date.now() - NOTE_MS);
    if (line) this.add({ id: `${line.id}/${nodeKey(node)}/say-${at}`, line: line.id, node: nodeKey(node), at, ...(to?.chat ? { chat: to.chat } : {}), said: short(text, 200), parts: [], todo: { text, tries: 0 } });
  }

  private add(post: ChannelPost): void {
    const closed = this.closed.get(post.line);
    if (closed) post.todo!.error = closed;
    this.channels.store.savePost(post);
    this.channels.queue(post.line, () => this.deliver(post.line));
  }

  private said(item: Item): string {
    const { store } = this.channels.runtime;
    const text = item.kind === "assistant" ? replyPlainText(item.text) : item.kind === "file" ? item.name : item.kind === "question" ? store.approval(item.approvalId)?.title : item.kind === "job" ? store.job(item.jobId)?.title : item.kind === "draft" ? store.draft(item.draftId)?.name : "";
    return short((text ?? "").trim(), 200);
  }

  /** 他开口了，平台又肯收了：等助手回完他（或者没有人要回），再补以前没发出去的。 */
  spoke(lineId: string): void {
    const { store } = this.channels;
    this.closed.delete(lineId);
    for (const post of store.waiting(lineId)) if (post.todo!.error) { post.todo!.nextAt = this.channels.nowIso(); store.savePost(post); }
    this.schedule(lineId);
  }

  /** 这条线路上有助手正在回话 */
  private busy(lineId: string): boolean {
    return [...this.typing.keys()].some((key) => this.channels.lineOf(parseNodeKey(key)!)?.id === lineId);
  }

  /**
   * 把这条线路上没发完的接着发。back：刚连上，等着重试的也马上试。在线路的队列里跑。
   * 新的先发：他刚问的要紧。以前没发出去的排在后面，连着的几条文字并成一条：有的平台一次只给几条。
   */
  async deliver(lineId: string, back = false): Promise<void> {
    const { store } = this.channels, waiting = store.waiting(lineId);
    const ready = () => { const live = this.channels.live(lineId); return live?.status.state === "online" && !this.closed.has(lineId) ? live : undefined; };
    let batch: { post: ChannelPost; message: ChannelMessage }[] = [];
    const flush = async () => {
      const live = ready(), group = batch;
      batch = [];
      if (!live || !group.length) return;
      try {
        const { id } = await live.conn.send(join(group.map(({ message }) => message)));
        for (const { post } of group) { post.parts.push({ id }); this.sent(live, post); }
      } catch (error) {
        this.failed(lineId, group.map(({ post }) => post), error);
      }
    };
    for (const post of [...waiting.filter(({ todo }) => !todo!.error), ...waiting.filter(({ todo }) => todo!.error)]) {
      const live = ready();
      // 没连上，或者平台现在不收：先存着
      if (!live) return;
      const { error: old, nextAt, held } = post.todo!;
      if (old && (this.busy(lineId) || (nextAt ? !back && nextAt > this.channels.nowIso() : held))) continue;
      try {
        const messages = await this.messages(live, post), { message: only, card: open } = messages[0] ?? {};
        // 只有一条文字、不用操作的：先攒着
        if (old && only && messages.length === 1 && !open && !post.parts.length && !only.file && !only.speaker) {
          const joined = join([...batch.map(({ message }) => message), only]), chat = batch[0]?.message.chat ?? only.chat;
          if (joined.text.length > live.caps.maxText || countBlocks(joined.blocks) > (live.caps.maxBlocks ?? Infinity) || chat.chatId !== only.chat.chatId || chat.threadId !== only.chat.threadId) await flush();
          batch.push({ post, message: only });
          continue;
        }
        await flush();
        if (!ready()) return;
        for (const { message, card, hash } of messages) {
          await this.send(live, post, message, { hash, ...(card ? { card } : {}) });
          store.savePost(post);
        }
        // 最后决定不说了：显示到一半的拿掉
        await this.withdraw(live, post);
        this.sent(live, post);
      } catch (error) {
        this.failed(lineId, [post], error);
      }
    }
    await flush();
    this.schedule(lineId);
  }

  /** 这一份还要发的几条。线路换了绑定、换了主人，或者对话已经不在了：没有，不发了。 */
  private async messages(live: ChannelLive, post: ChannelPost, content: ChannelContent & { error?: string } = post.todo!, writing = false): Promise<{ message: ChannelMessage; hash: string; card?: string }[]> {
    const { runtime } = this.channels, { line, caps } = live, node = parseNodeKey(post.node)!;
    const chat = this.channels.outboundLine(node, line.id) && nodeState(runtime, node) ? post.chat ?? await this.channels.chatOf(line, node) : undefined;
    if (!chat) return [];
    const speaker = "speaker" in content && content.speaker ? runtime.store.assistant(content.speaker)?.name ?? content.speaker : undefined;
    if (!post.parts.length) {
      const label = this.channels.sourceLabel(line, node);
      // 隔了一阵才补上的写明原来是什么时候的，早上的提醒晚上才到，别看着像刚说的
      const late = content.error && this.channels.now() - Date.parse(post.at) > LATE_MS && `${new Intl.DateTimeFormat("zh-CN", { timeZone: runtime.settings.settings.general.timezone, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(post.at))} `;
      post.prefix = [...(post.notes ?? []), [late, label && `「${label}」`, speaker && !caps.identity && `${speaker}：`].filter(Boolean).join("")].filter(Boolean).join("\n");
      post.chat = chat;
    }
    if (!this.drawn.has(post)) this.drawn.set(post, new Map());
    // 任务开始、灰色提示不响：助手接着会说
    const quiet = "blocks" in content || ("item" in content && Boolean(progressId(content.item)));
    const context = { ...this.context(live, post, node), writing }, silent = caps.silent && (quiet || runtime.push.hasAnyVisible());
    // 排版出错的，隔多久再试都一样：退成纯文字发出去
    const drafts = await this.drafts(live, post, content, context).catch((error) => {
      console.error(`渠道 ${line.id} 有一条排不了版，改发文字：`, error);
      return this.plain(post, content, context);
    });
    // 图片带不了说明的平台：什么时候的、谁说的先说一句
    if (post.prefix && drafts[0]?.file && !caps.caption) drafts.unshift({ text: "", blocks: [] });
    return drafts.slice(post.parts.length - (post.begun?.parts ?? 0)).map((draft, index) => ({
      message: { ...this.message(live, post, draft, !post.parts.length && !index), ...(speaker && caps.identity ? { speaker: { name: speaker } } : {}), ...(silent ? { silent } : {}) },
      hash: fingerprint(draft), ...(draft.card ? { card: draft.card } : {}),
    }));
  }

  private sent(live: ChannelLive, post: ChannelPost): void {
    const { store, runtime } = this.channels;
    delete post.todo;
    delete post.draft;
    this.drawn.delete(post);
    store.savePost(post);
    if (post.parts.length && post.itemId) markVia(runtime, parseNodeKey(post.node)!, post.itemId, live.platform.id);
    const id = post.parts.find(({ card }) => card && isProgress(card))?.card;
    if (id) this.progress(id);
  }

  private plain(post: ChannelPost, content: ChannelContent, { caps, hobUrl }: ContentContext): ChannelDraft[] {
    const text = "blocks" in content ? blocksText(content.blocks) : "text" in content ? content.text : content.item.kind === "assistant" ? replyPlainText(content.item.text) : post.said || t("有新消息"), markdown = caps.format === "markdown";
    const open: ChannelBlock[] = hobUrl ? [{ type: "text", spans: [{ text: t("在 Hob 中打开"), href: hobUrl }] }] : [];
    return splitBlocks([textLine(text), ...open], caps.maxText, markdown).map((blocks) => ({ text: blocksText(blocks, markdown), blocks }));
  }

  private async drafts(live: ChannelLive, post: ChannelPost, content: ChannelContent, context: ContentContext): Promise<ChannelDraft[]> {
    const { store } = this.channels.runtime;
    if ("blocks" in content) return [{ text: blocksText(content.blocks, live.caps.format === "markdown"), blocks: content.blocks }];
    if ("text" in content) return replyDrafts(content.text, (index, card) => ({ id: String(index), card }), context);
    const { item } = content;
    switch (item.kind) {
      case "assistant": {
        // 前面先发出去的那一截不再发；对不上就整条发，宁可重复也不漏
        const text = newlines(item.text), begun = post.begun && text.startsWith(post.begun.text) ? post.begun : undefined;
        return replyDrafts(begun ? text.slice(begun.text.length) : text, (index, card, digest) => {
          const cardIndex = index + (begun?.cards ?? 0);
          const record = resolveInlineCardRecord((id) => store.card(id), item.cards, card, { itemId: item.id, cardIndex, digest });
          return record ? recordCard(record) : { id: `${item.id}-${cardIndex}`, card };
        }, context);
      }
      case "question": {
        const approval = store.approval(item.approvalId);
        // 等着发的时候已经在别处答了，就不用再问
        return approval?.status === "pending" ? cardDrafts(approvalCard(approval, post.values), context) : [];
      }
      case "card": {
        const record = store.card(item.cardId);
        return record ? cardDrafts(recordCard(record), context) : [];
      }
      case "draft": {
        const draft = store.draft(item.draftId);
        return draft ? cardDrafts(draftCard(draft), context) : [];
      }
      case "image":
        return item.status === "failed" ? replyDrafts(t("图片生成失败：{reason}", { reason: userError(item.error ?? t("未知错误")) }), (index, card) => ({ id: String(index), card }), context) : [this.file(live, item.path!, basename(item.path!), context)];
      case "file":
        return [this.file(live, item.path, item.name || basename(item.path), context)];
      default: {
        const id = progressId(item);
        return id ? this.progressDrafts(live, post, id) : [];
      }
    }
  }

  private progressDrafts(live: ChannelLive, post: ChannelPost, id: string): ChannelDraft[] {
    const { caps, conn } = live, canEdit = Boolean(caps.edit && conn.edit), found = progressOf(this.channels, live, parseNodeKey(post.node)!, id, canEdit);
    if (!found) return [];
    const blocks = [...found.blocks, ...(caps.buttons ? [] : found.buttons.map(({ label, url }) => ({ type: "text" as const, spans: [{ text: label, href: url! }] })))];
    return [{ text: blocksText(blocks, caps.format === "markdown"), blocks, ...(caps.buttons && found.buttons.length ? { buttons: [found.buttons] } : {}), ...(canEdit ? { card: id } : {}) }];
  }

  private file({ caps }: ChannelLive, path: string, name: string, { hobUrl }: ContentContext): ChannelDraft {
    const mime = mimeOf(name), able = /^image\/(png|jpeg|gif|webp)$/.test(mime) && caps.images ? true : caps.files, max = caps.maxFile ?? Infinity;
    if (able) try {
      // 先看大小，免得白读一个几 GB 的；读完再按读到的算一次，工作目录里的文件随时会变
      const data = statSync(path).size <= max ? readInside(this.channels.runtime.home, path) : undefined;
      if (data && data.length <= max) return { text: "", blocks: [], file: { name, mime, data } };
    } catch { /* 不在了，或者指到他自己的目录外面：给链接 */ }
    const block = { type: "text" as const, spans: [{ text: t("[文件：{name}]", { name }), ...(hobUrl ? { href: hobUrl } : {}) }] };
    return { text: blocksText([block], caps.format === "markdown"), blocks: [block] };
  }

  private context(live: ChannelLive, post: ChannelPost, node: OwnerNode): ContentContext {
    const { runtime } = this.channels, base = this.channels.baseUrl();
    const image = imageFetcher(), drawn: Drawn = this.drawn.get(post) ?? new Map();
    const room = (max: number) => max - post.prefix!.length * 2 - 1;
    const caps = post.prefix ? { ...live.caps, maxText: room(live.caps.maxText), ...(live.caps.caption ? { caption: room(live.caps.caption) } : {}), ...(live.caps.maxBlocks ? { maxBlocks: live.caps.maxBlocks - 1 } : {}) } : live.caps;
    return {
      caps,
      ...(base ? { hobUrl: base + nodePath(node) } : {}),
      // 票按整点签：同一张卡一小时内的网址不变，不会因为它白改一次消息
      pageUrl: (card) => {
        const ticket = base && !isMenu(card.id) && !isDraft(card.id) ? issueCardTicket(runtime, { id: card.id }, Math.floor(Date.now() / HOUR) * HOUR) : undefined;
        return ticket && this.channels.cardUrl(ticket);
      },
      image,
      picture: async (card, values) => {
        const key = JSON.stringify([card, values]);
        if (!drawn.has(key) && drawn.size < MAX_PICTURES) drawn.set(key, drawCard(card, values, image));
        return drawn.get(key);
      },
      split: (card, ratio) => splitCard(card, ratio, image),
      focus: (cardId) => this.focus.get(`${post.id}/${cardId}`),
    };
  }

  private message(live: ChannelLive, post: ChannelPost, { card: _card, ...draft }: ChannelDraft, first: boolean): ChannelMessage {
    if (!first || !post.prefix) return { chat: post.chat!, ...draft };
    const head = textLine(post.prefix, "note");
    return { chat: post.chat!, ...draft, text: [blocksText([head], live.caps.format === "markdown"), draft.text].filter(Boolean).join("\n"), blocks: [head, ...draft.blocks] };
  }

  private failed(lineId: string, posts: readonly ChannelPost[], error: unknown): void {
    const { store } = this.channels, why = this.channels.reason(lineId, error);
    // 平台现在不收：停下来等他开口，不算次数，后面排着的也不用一条条去撞
    const later = error instanceof PlatformError && error.later;
    if (later) this.closed.set(lineId, why);
    for (const post of later ? store.waiting(lineId) : posts) {
      this.drawn.delete(post);
      const todo = post.todo!, first = !todo.error, wait = RETRY[todo.tries];
      todo.error = why;
      if (!later) {
        todo.tries += 1;
        delete todo.nextAt;
        if (todo.held) { delete post.todo; post.failed = why; }
        else if (wait === undefined) todo.held = true;
        else todo.nextAt = new Date(this.channels.now() + wait * 1000).toISOString();
      }
      store.savePost(post);
      // 本来说好发到聊天软件、网页推送已经让路了：没发出去就补上推送，不让用户干等
      if (first && post.itemId) {
        const node = parseNodeKey(post.node)!;
        void this.channels.runtime.push.send({ title: nodeState(this.channels.runtime, node)?.name ?? "Hob", body: post.said || t("有新消息"), url: nodePath(node) }, targetOf(node)).catch(() => undefined);
      }
    }
    console.error(`渠道 ${lineId} 发送失败：${why}`);
    this.channels.changed();
  }

  /** 有等着重试的就定个闹钟。 */
  private schedule(lineId: string): void {
    clearTimeout(this.timers.get(lineId));
    const next = this.channels.store.waiting(lineId).flatMap((post) => post.todo!.nextAt ?? []).sort()[0];
    // 正在回他的话：回完再说，setTyping 会叫醒
    if (!next || !this.channels.live(lineId) || this.busy(lineId)) { this.timers.delete(lineId); return; }
    const timer = setTimeout(() => this.channels.queue(lineId, () => this.deliver(lineId)), Math.max(1000, Date.parse(next) - this.channels.now()));
    timer.unref();
    this.timers.set(lineId, timer);
  }

  /** 用户已经在网页上看了这个对话：还没发出去的不再补发。 */
  seenOnWeb(node: OwnerNode): void {
    const { store } = this.channels, key = nodeKey(node);
    for (const line of store.lines()) for (const post of store.waiting(line.id)) {
      if (post.node !== key || !(post.todo!.error || this.channels.live(line.id)?.status.state !== "online")) continue;
      delete post.todo;
      store.savePost(post);
    }
  }

  /** 命令的选单。list：这时有哪几项。在线路的队列里跑。 */
  async menu(live: ChannelLive, node: OwnerNode, chat: ChatRef, id: string, list: string[]): Promise<void> {
    const at = this.channels.nowIso();
    const post: ChannelPost = { id: `${live.line.id}/${nodeKey(node)}${id}-${at}`, line: live.line.id, node: nodeKey(node), at, chat, parts: [], values: { list } };
    this.channels.store.savePost(post);
    await this.refresh(live.line.id, post, id, true);
  }

  // ---------- 改已经发出去的 ----------

  setFocus(post: ChannelPost, cardId: string, focus: CardFocus | undefined): void {
    if (focus) this.focus.set(`${post.id}/${cardId}`, focus);
    else this.focus.delete(`${post.id}/${cardId}`);
  }

  /** 把一条带卡片的消息换成新的样子。mustShow：用户刚按了按钮，改不了消息的平台就重发一条。在线路的队列里跑。 */
  async refresh(lineId: string, post: ChannelPost, cardId: string, mustShow = false): Promise<void> {
    const live = this.channels.live(lineId), progress = isProgress(cardId), card = progress ? undefined : findCard(this.channels, post, cardId);
    if (!live || !(progress || card) || !post.chat) return;
    const parts = post.parts.filter((part) => part.card === cardId && !part.old);
    const drafts = card ? await cardDrafts(card, this.context(live, post, parseNodeKey(post.node)!)) : this.progressDrafts(live, post, cardId);
    // 线路改接了别的对话：这件事的进展不再往那边发
    if (progress && !(parts.length && drafts.length && this.channels.outboundLine(parseNodeKey(post.node)!, lineId))) return;
    const show = async (canEdit: boolean) => {
      if (!canEdit) for (const part of parts) part.old = true;
      for (const [index, draft] of drafts.entries()) {
        const part = canEdit ? parts[index] : undefined, hash = fingerprint(draft);
        const message = this.message(live, post, draft, part ? post.parts[0] === part : false);
        if (!part) post.parts.push({ id: (await live.conn.send(message)).id, hash, card: cardId });
        else if (part.hash !== hash) { await live.conn.edit!(part.id, message); part.hash = hash; }
      }
      // 比原来短了：多出来的几条不留旧内容和旧按钮
      const above = textLine(t("见上一条。"), "note");
      if (canEdit) for (const part of parts.slice(drafts.length)) if (part.hash) { await live.conn.edit!(part.id, { chat: post.chat!, text: blocksText([above]), blocks: [above] }); delete part.hash; }
    };
    const canEdit = Boolean(live.caps.edit && live.conn.edit);
    if (!canEdit && !mustShow) return;
    try {
      await show(canEdit).catch(async (error) => {
        if (!canEdit || !mustShow) throw error;
        // 太久以前的消息改不了，换成重发
        await show(false);
      });
      this.strikes.delete(post.id);
    } catch (error) {
      if (progress) {
        this.strikes.set(post.id, (this.strikes.get(post.id) ?? 0) + 1);
        if (this.strikes.get(post.id)! >= MAX_STRIKES) { this.strikes.delete(post.id); this.freeze(post, cardId); }
      }
      console.error(`渠道 ${lineId} 更新卡片失败：${this.channels.reason(lineId, error)}`);
    } finally {
      this.channels.store.savePost(post);
    }
  }

  /** 卡片或提问在别处变了。 */
  cardChanged(cardId: string): void {
    for (const post of this.channels.store.postsWithCard(cardId)) this.channels.queue(post.line, () => this.refresh(post.line, post, cardId));
  }

  // ---------- 正在输入 ----------

  /** 一条还没弄完（on），或者弄完了。 */
  private finishing(node: OwnerNode, itemId: string, on: boolean, speaker?: string): void {
    const key = nodeKey(node), items = this.unfinished.get(key) ?? new Set();
    if (on) { this.unfinished.set(key, items.add(itemId)); this.setTyping(node, true, speaker); return; }
    if (!items.delete(itemId) || items.size) return;
    this.unfinished.delete(key);
    if (!this.busyNode(key)) this.setTyping(node, false, speaker);
  }

  setTyping(node: OwnerNode, on: boolean, speaker?: string): void {
    const key = nodeKey(node);
    if (!on) {
      if (this.unfinished.has(key)) return;
      clearInterval(this.typing.get(key));
      if (!this.typing.delete(key)) return;
      const line = this.channels.lineOf(node);
      if (line) this.schedule(line.id);
      return;
    }
    if (this.typing.has(key)) return;
    const fire = async () => {
      // 正在写的已经显示着了
      if ([...this.writing.values()].some(({ post, ended, whole }) => post.node === key && post.draft && !ended && !whole)) return;
      if ([...this.working.values()].some(({ post }) => post.node === key && post.draft)) return;
      const to = this.channels.replyTo(node, speaker), line = this.channels.outboundLine(node, to?.to), live = line && this.channels.live(line.id);
      if (!live?.conn.typing || live.status.state !== "online") return;
      const chat = to?.chat ?? await this.channels.chatOf(live.line, node);
      if (chat) await live.conn.typing(chat);
    };
    const tick = () => void fire().catch(() => undefined);
    tick();
    const timer = setInterval(tick, TYPING_MS);
    timer.unref();
    this.typing.set(key, timer);
  }
}

export const targetOf = (node: OwnerNode): string =>
  "assistantId" in node ? conversationTarget(node.assistantId, node.kind === "assistantTopic" ? { topicId: node.topicId } : undefined) : conversationTarget("", { groupId: groupIdOf(node)! });
