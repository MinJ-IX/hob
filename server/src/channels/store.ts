// 渠道存的三份数据：线路（带凭据，整份是密文）、对话和平台的对应关系、每条内容发成了平台上的哪几条消息。
import type { Item } from "../../../shared/types.ts";
import { userDb } from "../db.ts";
import { nodeKey, sameNode, type OwnerNode } from "../ownership.ts";
import type { ChannelBlock, ChannelUser, ChatRef } from "./types.ts";

const LINES = "system/channels.json";
const MAP = "system/channel-map.json";
const POSTS = "system/channel-posts.json";
/** 每条线路留最近这么多条的发送记录；更早的消息上的按钮就按不动了 */
const MAX_POSTS = 2000;

export interface ChannelLine {
  id: string; // "ln-…"
  platform: string;
  /** 用户自己起的名字 */
  name?: string;
  config: Record<string, string>;
  secrets: Record<string, string>;
  botName?: string;
  owner?: ChannelUser & { chatId: string };
  pairing?: { code: string; expiresAt: string };
  node?: OwnerNode;
  /** 节点键 → 平台给它专门建的群、频道（ensureChat 的平台才有，别的都用主人的私聊） */
  chats?: Record<string, string>;
  createdAt: string;
  disabled?: boolean;
}

/** 平台上的话题串现在是什么样，和 Hob 里的一比就知道要改什么。 */
export interface ChannelThread {
  id: string;
  title: string;
  closed?: true;
}

/** 回复发去哪 */
export interface Destination {
  /** "web"（留在网页上）或线路 id */
  to: string;
  /** 用户在平时那个聊天以外说的话（比如在一个群里叫机器人）：回他就发到这里 */
  chat?: ChatRef;
  /** chat 是私聊 */
  private?: true;
}

interface ChannelMap {
  /** 对话 → 用户上一次在哪说话，什么时候换到这条线路（或网页）的 */
  destinations: Record<string, Destination & { since: string }>;
  lines: Record<string, {
    threads?: Record<string, ChannelThread>;
    /** 没有话题串的平台：现在说的是哪个话题；"new" 是下一条消息开新话题 */
    current?: string;
    /** 平台上的名字已经改成这个了 */
    profile?: string;
    /** 平台自己要记的东西 */
    state?: Record<string, unknown>;
    /** 还没换成定稿的草稿和「仍在处理」在平台上是哪条消息，重启以后靠它收掉。chat：是一条普通消息，改掉就行 */
    drafts?: Record<string, { id: string; chat?: ChatRef }>;
  }>;
}

type LineMap = ChannelMap["lines"][string];
interface OldMap {
  destinations?: Record<string, ChannelMap["destinations"][string] | string | null>;
  destinationSince?: Record<string, string>;
  lines?: Record<string, (Omit<LineMap, "threads"> & { threads?: Record<string, ChannelThread | string | null> }) | null>;
}
/** 去掉空的，其余的换成现在的样子。 */
const present = <A, B>(from: Record<string, A | null> | undefined, now: (value: A, key: string) => B): Record<string, B> =>
  Object.fromEntries(Object.entries(from ?? {}).flatMap(([key, value]) => (value ? [[key, now(value, key)]] : [])));

/** 要发到平台上的一份内容：对话里的一条，或者 Hob 直接说的一句话。 */
export type ChannelContent = { item: Item; speaker?: string } | { text: string } | { blocks: ChannelBlock[]; speaker?: string };

/** 一份内容发成了平台上的哪几条消息。收到的消息也记，用户回复它时才知道说的是哪个对话。 */
export interface ChannelPost {
  id: string;
  line: string;
  node: string;
  at: string;
  chat?: ChatRef;
  itemId?: string;
  /** 收到的消息 */
  from?: "user";
  /** 助手给这条消息点的表情 */
  reacted?: string;
  /** 这条回复之前对话里的灰色提示，放在开头 */
  notes?: string[];
  /** 开头那几句「之前有什么事、谁说的、哪个话题」，改消息时原样带上 */
  prefix?: string;
  /** 还在写的时候就先发出去的：正文开头这一截、发成了几条、里面有几张卡 */
  begun?: { text: string; parts: number; cards: number };
  /** 平台上现在显示着的草稿 */
  draft?: string;
  /** 说了什么（截短），用户回复它时当引用 */
  said?: string;
  /** card：这条消息里的卡；old：后来重发过，不再改它 */
  parts: { id: string; hash?: string; card?: string; old?: true }[];
  /** 提问、命令卡片填到一半的值；普通卡片的值存在卡片记录里 */
  values?: Record<string, unknown>;
  /** 还没发完。error：为什么还没发出去，有它的排在新消息后面；held：按时间试的次数用完了，等用户再说话时试最后一次 */
  todo?: ChannelContent & { tries: number; nextAt?: string; held?: true; error?: string };
  /** 一直没发出去的原因 */
  failed?: string;
}

export class ChannelStore {
  private readonly db: () => ReturnType<typeof userDb>;
  private readonly doc: { publicUrl?: string; seenUrl?: string; lines: ChannelLine[] };
  private readonly map: ChannelMap;
  private readonly posts = new Map<string, ChannelPost>();

  constructor(home: string) {
    this.db = () => userDb(home);
    // 早先版本写下的记录：凭据另放，去处和话题串只记一个编号。缺的在这里补齐，一条旧记录不能让整页打不开
    const doc = this.db().read<Partial<ChannelStore["doc"]>>(LINES, {}), map = this.db().read<OldMap>(MAP, {});
    this.doc = { ...doc, lines: (doc.lines ?? []).filter((line) => line?.id && line.platform).map((line) => ({ ...line, config: { ...line.config }, secrets: { ...line.secrets } })) };
    this.map = {
      destinations: present(map.destinations, (to, key) => (typeof to === "string" ? { to, since: map.destinationSince?.[key] ?? new Date().toISOString() } : to)),
      lines: present(map.lines, ({ threads, ...line }): LineMap => ({ ...line, ...(threads ? { threads: present(threads, (id) => (typeof id === "string" ? { id, title: "" } : id)) } : {}) })),
    };
    for (const post of this.db().read<ChannelPost[]>(POSTS, []).sort((a, b) => a.at.localeCompare(b.at))) this.posts.set(post.id, post);
  }

  // ---------- 线路 ----------

  /** publicUrl 是用户填的；seenUrl 是他上次打开 Hob 用的地址，没填时用它。 */
  urls(): { publicUrl?: string; seenUrl?: string } {
    return this.doc;
  }

  setUrl(key: "publicUrl" | "seenUrl", url: string | undefined): void {
    if (this.doc[key] === url) return;
    this.doc[key] = url;
    this.db().write(LINES, this.doc);
  }

  hasLines(): boolean {
    return this.doc.lines.length > 0;
  }

  lines(): ChannelLine[] {
    return structuredClone(this.doc.lines);
  }

  line(id: string): ChannelLine | undefined {
    return structuredClone(this.doc.lines.find((line) => line.id === id));
  }

  lineByNode(node: OwnerNode): ChannelLine | undefined {
    return structuredClone(this.doc.lines.find((line) => sameNode(line.node, node)));
  }

  saveLine(line: ChannelLine): void {
    const index = this.doc.lines.findIndex((entry) => entry.id === line.id);
    this.doc.lines.splice(index < 0 ? this.doc.lines.length : index, 1, structuredClone(line));
    this.db().write(LINES, this.doc);
  }

  deleteLine(id: string): void {
    this.doc.lines = this.doc.lines.filter((line) => line.id !== id);
    delete this.map.lines[id];
    for (const [key, { to }] of Object.entries(this.map.destinations)) if (to === id) delete this.map.destinations[key];
    this.db().transaction(() => {
      this.db().write(LINES, this.doc);
      this.saveMap();
      for (const post of [...this.posts.values()]) if (post.line === id) this.deletePost(post.id);
    });
  }

  // ---------- 对应关系 ----------

  private saveMap(): void {
    this.db().write(MAP, this.map);
  }

  private lineMap(lineId: string): LineMap {
    return (this.map.lines[lineId] ??= {});
  }

  destination(node: OwnerNode): ChannelMap["destinations"][string] | undefined {
    return this.map.destinations[nodeKey(node)];
  }

  setDestination(node: OwnerNode, next: Destination, at: string): void {
    const key = nodeKey(node), old = this.map.destinations[key];
    if (old?.to === next.to && old.chat?.chatId === next.chat?.chatId && old.chat?.threadId === next.chat?.threadId) return;
    this.map.destinations[key] = { ...next, since: old?.to === next.to ? old.since : at };
    this.saveMap();
  }

  thread(lineId: string, node: OwnerNode): ChannelThread | undefined {
    return this.map.lines[lineId]?.threads?.[nodeKey(node)];
  }

  nodeOfThread(lineId: string, threadId: string): string | undefined {
    return Object.entries(this.map.lines[lineId]?.threads ?? {}).find(([, thread]) => thread.id === threadId)?.[0];
  }

  setThread(lineId: string, node: OwnerNode, thread: ChannelThread | undefined): void {
    const threads = (this.lineMap(lineId).threads ??= {});
    if (thread) threads[nodeKey(node)] = thread;
    else delete threads[nodeKey(node)];
    this.saveMap();
  }

  current(lineId: string): string | undefined {
    return this.map.lines[lineId]?.current;
  }

  setCurrent(lineId: string, key: string | undefined): void {
    this.lineMap(lineId).current = key;
    this.saveMap();
  }

  profile(lineId: string): string | undefined {
    return this.map.lines[lineId]?.profile;
  }

  setProfile(lineId: string, name: string): void {
    this.lineMap(lineId).profile = name;
    this.saveMap();
  }

  /** 换了绑定的对话：旧的话题串、现在说的话题都不算数了。 */
  forgetNode(lineId: string): void {
    const { state, drafts } = this.lineMap(lineId);
    this.map.lines[lineId] = { ...(state ? { state } : {}), ...(drafts ? { drafts } : {}) };
    this.saveMap();
  }

  drafts(lineId: string): Record<string, { id: string; chat?: ChatRef }> {
    return { ...this.map.lines[lineId]?.drafts };
  }

  setDraft(lineId: string, draft: string, shown: { id: string; chat?: ChatRef } | undefined): void {
    const { [draft]: old, ...rest } = this.drafts(lineId);
    if (old?.id === shown?.id) return;
    this.lineMap(lineId).drafts = shown ? { ...rest, [draft]: shown } : rest;
    this.saveMap();
  }

  state(lineId: string): Record<string, unknown> {
    return { ...this.map.lines[lineId]?.state };
  }

  patchState(lineId: string, patch: Record<string, unknown>): void {
    const map = this.lineMap(lineId);
    map.state = { ...map.state, ...patch };
    this.saveMap();
  }

  // ---------- 发出和收到的消息 ----------

  post(id: string): ChannelPost | undefined {
    return this.posts.get(id);
  }

  savePost(post: ChannelPost): void {
    if (!this.posts.has(post.id)) {
      const mine = [...this.posts.values()].filter((entry) => entry.line === post.line);
      for (const old of mine.slice(0, Math.max(0, mine.length + 1 - MAX_POSTS))) this.deletePost(old.id);
    }
    this.posts.set(post.id, post);
    this.db().putItem(POSTS, post);
  }

  private deletePost(id: string): void {
    this.posts.delete(id);
    this.db().removeItem(POSTS, id);
  }

  postByMessage(lineId: string, messageId: string): ChannelPost | undefined {
    return this.findPost((post) => post.line === lineId && post.parts.some((part) => part.id === messageId));
  }

  /** 从新到旧找第一条符合的。 */
  findPost(test: (post: ChannelPost) => boolean): ChannelPost | undefined {
    return [...this.posts.values()].reverse().find(test);
  }

  postsWithCard(cardId: string): ChannelPost[] {
    return [...this.posts.values()].filter((post) => post.parts.some((part) => part.card === cardId));
  }

  /** from 以后发的消息里，还在跟着变的有哪几件事。 */
  progressCards(lineId: string, from: string, test: (card: string) => boolean): Set<string> {
    return new Set([...this.posts.values()].filter((post) => post.line === lineId && post.at > from).flatMap((post) => post.parts.flatMap(({ card, old }) => (card && !old && test(card) ? [card] : []))));
  }

  /** 这条线路上还没发完的，从旧到新。 */
  waiting(lineId: string): ChannelPost[] {
    return [...this.posts.values()].filter((post) => post.line === lineId && post.todo).sort((a, b) => a.at.localeCompare(b.at));
  }
}
