import { closeSync, openSync, readSync, statSync } from "node:fs";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { t } from "../../shared/i18n.ts";
import type { GroupItem, Iso, Item } from "../../shared/types.ts";
import { saysNoReply, stripNoReply } from "../../shared/no-reply.ts";
import { replyPlainText } from "simple-intelligent-ui";
import { redactDeep, redactWebhookSecrets } from "../../shared/redact.ts";
import { textOfContent } from "./transcript.ts";

export const ITEM_TYPE = "hob.item";
export const ITEM_UPDATE_TYPE = "hob.item.update";
export const USER_TYPE = "hob.user";
export const EVENT_TYPE = "hob.event";

export const TAIL_CHUNK_BYTES = 64 * 1024;
export const MAX_RECENT_ASSISTANT_TIMES = 100;

const ASSISTANT_NEEDLE = Buffer.from('"assistant"');
const COUNT_CHUNK_BYTES = 256 * 1024;

export interface RoutineTag {
  id: string;
  name: string;
  jobId?: string;
}

export interface ImageUpdateData {
  id: string;
  status: "done" | "failed";
  path?: string;
  error?: string;
}

/** 回复写完时服务端解析正文里的卡片：第几张是交互卡片、记录 id 是什么（展示卡片为 null）。追加在会话里，按条目 id 合并到那条回复上。 */
export interface AssistantCardsUpdate {
  id: string;
  cards: (string | null)[];
  /** 坏掉的卡片在后台重写过：换好之后的正文（会话里的原消息不动） */
  text?: string;
}

export type ItemUpdatePatch = Partial<Omit<ImageUpdateData, "id">> &
  Partial<Omit<AssistantCardsUpdate, "id">>;

export type ItemUpdateData = ImageUpdateData | AssistantCardsUpdate;

export interface SessionHeadInfo {
  fileSize: number;
  mtimeMs: number;
  last?: { text: string; at: Iso };
  assistantCount?: number;
  recentAssistantTimes: Iso[];
}

export interface GroupHeadInfo {
  fileSize: number;
  mtimeMs: number;
  last?: { at: Iso; speaker?: string; text: string };
  recentAssistantTimes: Iso[];
  maxSeq: number;
  hasStreaming?: boolean;
}

export interface WalkInitialState {
  proactiveSilent?: boolean;
  assistantIndex: number;
  inEvent: boolean;
  routine?: RoutineTag;
  lead: boolean;
  turnTools?: number;
  turnStartedAt?: string;
  updatesAfter?: ReadonlyMap<string, ItemUpdatePatch>;
}

type BoundaryState = {
  proactiveSilent?: boolean;
  inEvent: boolean;
  lead: boolean;
  routine: RoutineTag | undefined;
  turnTools?: number;
  turnStartedAt?: string;
};

function countToolCalls(content: unknown): number {
  if (!Array.isArray(content)) return 0;
  let count = 0;
  for (const block of content) {
    if (block && typeof block === "object" && (block as { type?: unknown }).type === "toolCall") count += 1;
  }
  return count;
}

/**
 * 有的服务商出错时把报错原文写进回复内容（如「API Error: Connection dropped」）：这条不是助手说的话，
 * 只留「回复失败」那行。断流前已经写出来的正文照常保留。
 */
export function errorEcho(message: { stopReason?: string; errorMessage?: string; content: unknown }): boolean {
  const error = message.errorMessage?.trim();
  return (message.stopReason === "error" || message.stopReason === "aborted") && !!error && textOfContent(message.content).trim().includes(error);
}

/** 左栏预览的一行：助手回复正文里写的卡片换成它的文字（预览里不显示标签）。 */
function previewLast(item: Item & { text: string }): { text: string; at: Iso } {
  return { text: item.kind === "assistant" ? replyPlainText(item.text) : item.text, at: item.at };
}

/** 条目更新（图片画完、失败；回复里的卡片记录建好了）：同一个 id 再写一行，读的时候合并覆盖。 */
function applyItemUpdate(items: Item[], update: { id: string } & ItemUpdatePatch): void {
  const index = items.findIndex((item) => item.id === update.id);
  if (index === -1) return;
  let next: Item = items[index]!;
  if (next.kind === "image" && update.status !== undefined) {
    next = {
      ...next,
      status: update.status,
      ...(update.path !== undefined ? { path: update.path } : {}),
      ...(update.error !== undefined ? { error: update.error } : {}),
    };
  }
  if (next.kind === "assistant" && update.cards !== undefined) {
    next = {
      ...next,
      cards: update.cards,
      ...(update.text !== undefined ? { text: update.text } : {}),
    };
  }
  items[index] = next;
}

function messageText(content: unknown): string {
  return textOfContent(content).trim();
}

type AssistantEntry = Extract<SessionEntry, { type: "message" }> & {
  message: { role: "assistant"; content: unknown; stopReason?: string; errorMessage?: string };
};
type CustomEntry = Extract<SessionEntry, { type: "custom" }>;

function isAssistantEntry(entry: SessionEntry): entry is AssistantEntry {
  return entry.type === "message" && entry.message.role === "assistant";
}

function isUserMessageEntry(entry: SessionEntry): boolean {
  return entry.type === "message" && entry.message.role === "user";
}

function isEventEntry(entry: SessionEntry): entry is Extract<SessionEntry, { type: "custom_message" }> {
  return entry.type === "custom_message" && entry.customType === EVENT_TYPE;
}

function isHobUserEntry(entry: SessionEntry): entry is CustomEntry {
  return entry.type === "custom" && entry.customType === USER_TYPE;
}

function isHobItemEntry(entry: SessionEntry): entry is CustomEntry {
  return entry.type === "custom" && entry.customType === ITEM_TYPE;
}

function isHobItemUpdateEntry(entry: SessionEntry): entry is CustomEntry {
  return entry.type === "custom" && entry.customType === ITEM_UPDATE_TYPE;
}

function isRelayItem(entry: CustomEntry): boolean {
  return Boolean((entry.data as { relay?: boolean } | undefined)?.relay);
}

function isDefinitelyVisibleAssistant(entry: AssistantEntry): boolean {
  if (errorEcho(entry.message)) return false;
  const text = messageText(entry.message.content);
  if (!text || saysNoReply(text)) return false;
  return stripNoReply(text).length > 0;
}

function parseEntryLine(line: string): SessionEntry | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as { type?: string };
    if (parsed.type && parsed.type !== "session") return parsed as SessionEntry;
  } catch {
    // 半行或损坏行忽略
  }
  return undefined;
}

/**
 * 按块从文件末尾往前读完整行，保持跨块 UTF-8 多字节字符不被截断。
 * onChunk 收到的 lines 按文件内从旧到新排列；返回 false 停止继续往前读。
 */
export function forEachFileChunkBackward(
  file: string,
  fileSize: number,
  chunkBytes: number,
  onChunk: (lines: string[], startOffset: number) => boolean | void,
): void {
  if (fileSize <= 0) return;
  const fd = openSync(file, "r");
  try {
    let offset = fileSize;
    let carry: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    while (offset > 0) {
      const start = Math.max(0, offset - chunkBytes);
      const len = offset - start;
      const buf = Buffer.allocUnsafe(len);
      let readTotal = 0;
      while (readTotal < len) {
        const n = readSync(fd, buf, readTotal, len - readTotal, start + readTotal);
        if (n <= 0) break;
        readTotal += n;
      }
      const actualBuf = readTotal === len ? buf : buf.subarray(0, readTotal);
      const combined = carry.length ? Buffer.concat([actualBuf, carry]) : actualBuf;
      let slice: Buffer<ArrayBufferLike>;
      if (start > 0) {
        const nl = combined.indexOf(0x0a);
        if (nl === -1) {
          carry = combined;
          offset = start;
          continue;
        }
        carry = Buffer.from(combined.subarray(0, nl));
        slice = combined.subarray(nl + 1);
      } else {
        carry = Buffer.alloc(0);
        slice = combined;
      }
      offset = start;
      const lines = slice.toString("utf8").split("\n");
      if (onChunk(lines, start) === false) break;
    }
  } finally {
    closeSync(fd);
  }
}

/** 仅统计整份会话文件里 role === "assistant" 的条目总数，不保留整文件对象。 */
export function countAssistantMessagesInFile(file: string): number {
  const stat = statSync(file, { throwIfNoEntry: false });
  if (!stat || stat.size === 0) return 0;
  const fd = openSync(file, "r");
  let count = 0;
  try {
    let offset = 0;
    let carry: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    const buf = Buffer.allocUnsafe(COUNT_CHUNK_BYTES);
    while (offset < stat.size) {
      const n = readSync(fd, buf, 0, COUNT_CHUNK_BYTES, offset);
      if (n <= 0) break;
      offset += n;
      const chunk = buf.subarray(0, n);
      const combined = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      let lineStart = 0;
      while (true) {
        const nl = combined.indexOf(0x0a, lineStart);
        if (nl === -1) break;
        const lineBuf = combined.subarray(lineStart, nl);
        if (lineBuf.includes(ASSISTANT_NEEDLE)) {
          const entry = parseEntryLine(lineBuf.toString("utf8"));
          if (entry && isAssistantEntry(entry)) count += 1;
        }
        lineStart = nl + 1;
      }
      carry = lineStart < combined.length ? Buffer.from(combined.subarray(lineStart)) : Buffer.alloc(0);
    }
    if (carry.length && carry.includes(ASSISTANT_NEEDLE)) {
      const entry = parseEntryLine(carry.toString("utf8"));
      if (entry && isAssistantEntry(entry)) count += 1;
    }
  } finally {
    closeSync(fd);
  }
  return count;
}

/**
 * 从会话条目按顺序推导对话条目，支持从中间片段接续状态与尾部更新补丁。
 */
export function walkSessionEntries(
  entries: readonly SessionEntry[],
  initial?: WalkInitialState,
): { items: Item[]; lead: boolean } {
  const items: Item[] = [];
  const silent = new Set<number>();
  {
    let assistantIndex = initial?.assistantIndex ?? 0;
    let inEvent = initial?.inEvent ?? false;
    let proactiveSilent = initial?.proactiveSilent ?? false;
    for (const entry of entries) {
      if (isUserMessageEntry(entry)) {
        inEvent = false;
        proactiveSilent = false;
        continue;
      }
      if (isEventEntry(entry)) {
        inEvent = true;
        proactiveSilent = Boolean((entry.details as { proactiveSilent?: boolean } | undefined)?.proactiveSilent);
        continue;
      }
      if (!isAssistantEntry(entry)) continue;
      assistantIndex += 1;
      if (proactiveSilent || (inEvent && !errorEcho(entry.message) && saysNoReply(messageText(entry.message.content)))) {
        silent.add(assistantIndex);
      }
    }
  }

  let assistantIndex = initial?.assistantIndex ?? 0;
  let routine: RoutineTag | undefined = initial?.routine;
  let lead = initial?.lead ?? false;
  let turnTools = initial?.turnTools ?? 0;
  let turnStartedAt = initial?.turnStartedAt;
  let lastTurnAssistantIdx = -1;
  const finalizeTurn = () => {
    if (turnTools > 0 && lastTurnAssistantIdx >= 0) {
      const target = items[lastTurnAssistantIdx];
      if (target && target.kind === "assistant") {
        const startMs = turnStartedAt ? Date.parse(turnStartedAt) : NaN;
        const endMs = Date.parse(target.at);
        const durationMs = Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, endMs - startMs) : undefined;
        items[lastTurnAssistantIdx] = {
          ...target,
          turn: { tools: turnTools, ...(durationMs !== undefined ? { durationMs } : {}) },
        };
      }
    }
    turnTools = 0;
    turnStartedAt = undefined;
    lastTurnAssistantIdx = -1;
  };
  const push = (item: Item) => {
    items.push(lead ? { ...item, lead: true } : item);
    lead = false;
  };

  for (const entry of entries) {
    if (entry.type === "custom" && entry.customType === USER_TYPE) {
      const data = (entry.data ?? {}) as {
        text?: string;
        quote?: { itemId: string; text: string };
        files?: string[];
        from?: { assistantId: string; name: string; delegationId: string };
        forwardedFrom?: { assistantId: string; itemId?: string };
      };
      items.push({
        kind: "user",
        id: entry.id,
        at: entry.timestamp,
        text: redactWebhookSecrets(data.text ?? ""),
        ...(data.quote ? { quote: { ...data.quote, text: redactWebhookSecrets(data.quote.text) } } : {}),
        ...(data.files?.length ? { files: data.files } : {}),
        ...(data.from ? { from: data.from } : {}),
        ...(data.forwardedFrom ? { forwardedFrom: data.forwardedFrom } : {}),
      });
      lead = false;
      continue;
    }
    if (entry.type === "custom" && entry.customType === ITEM_TYPE) {
      if (isRelayItem(entry)) continue;
      push(redactDeep({ ...(entry.data as object), id: entry.id, at: entry.timestamp } as Item));
      continue;
    }
    if (entry.type === "custom" && entry.customType === ITEM_UPDATE_TYPE) {
      applyItemUpdate(items, entry.data as { id: string } & ItemUpdatePatch);
      continue;
    }
    if (isEventEntry(entry)) {
      finalizeTurn();
      turnStartedAt = entry.timestamp;
      const details = entry.details as { routine?: RoutineTag; cont?: true } | undefined;
      routine = details?.routine;
      lead = !details?.cont;
      continue;
    }
    if (isUserMessageEntry(entry)) {
      finalizeTurn();
      turnStartedAt = entry.timestamp;
      routine = undefined;
      continue;
    }
    if (isAssistantEntry(entry)) {
      assistantIndex += 1;
      turnTools += countToolCalls(entry.message.content);
      if (!turnStartedAt) turnStartedAt = entry.timestamp;
      if (silent.has(assistantIndex)) continue;
      if (errorEcho(entry.message)) continue;
      const text = redactWebhookSecrets(stripNoReply(messageText(entry.message.content)));
      if (!text) continue;
      push({
        kind: "assistant",
        id: `a-${assistantIndex}`,
        at: entry.timestamp,
        text,
        ...(routine ? { routine } : {}),
      });
      lastTurnAssistantIdx = items.length - 1;
      routine = undefined;
    }
  }
  finalizeTurn();

  if (initial?.updatesAfter?.size) {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const update = initial.updatesAfter.get(item.id);
      if (update) applyItemUpdate(items, { id: item.id, ...update });
    }
  }

  return { items, lead };
}

/**
 * 从条目数组下标 startIdx 往回扫描，确定进入 entries[startIdx] 时的 (inEvent, lead, routine) 初始状态。
 * 返回 undefined 表示还没碰到足够的分界，需要继续往前读更早的块。
 */
function resolveBoundaryState(
  entries: readonly SessionEntry[],
  startIdx: number,
  reachedFileStart: boolean,
): BoundaryState | undefined {
  let inEvent: boolean | undefined;
  let proactiveSilent = false;
  let lead: boolean | undefined;
  let routineResolved = false;
  let routine: RoutineTag | undefined;
  let turnTools = 0;
  let turnStartedAt: string | undefined;
  let earliestTurnAt: string | undefined;

  for (let i = startIdx - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (isEventEntry(entry)) {
      const details = entry.details as { routine?: RoutineTag; cont?: true; proactiveSilent?: boolean } | undefined;
      if (inEvent === undefined) {
        proactiveSilent = Boolean(details?.proactiveSilent);
        inEvent = true;
        turnStartedAt = entry.timestamp;
      }
      if (lead === undefined) lead = !details?.cont;
      if (!routineResolved) {
        routine = details?.routine;
        routineResolved = true;
      }
    } else if (isUserMessageEntry(entry)) {
      if (inEvent === undefined) {
        inEvent = false;
        turnStartedAt = entry.timestamp;
      }
      if (!routineResolved) {
        routine = undefined;
        routineResolved = true;
      }
    } else if (entry.type === "custom" && entry.customType === USER_TYPE) {
      if (lead === undefined) lead = false;
    } else if (entry.type === "custom" && entry.customType === ITEM_TYPE) {
      if (!isRelayItem(entry) && lead === undefined) lead = false;
    } else if (isAssistantEntry(entry)) {
      if (inEvent === undefined) {
        turnTools += countToolCalls(entry.message.content);
        earliestTurnAt = entry.timestamp;
      }
      if (isDefinitelyVisibleAssistant(entry)) {
        if (lead === undefined) lead = false;
        if (!routineResolved) {
          routine = undefined;
          routineResolved = true;
        }
      }
    }
    if (inEvent !== undefined && lead !== undefined && routineResolved) {
      return {
        inEvent,
        proactiveSilent,
        lead,
        routine,
        ...(turnTools > 0 ? { turnTools } : {}),
        ...(turnStartedAt ? { turnStartedAt } : earliestTurnAt ? { turnStartedAt: earliestTurnAt } : {}),
      };
    }
  }

  if (!reachedFileStart) return undefined;
  return {
    inEvent: inEvent ?? false,
    proactiveSilent,
    lead: lead ?? false,
    routine: routineResolved ? routine : undefined,
    ...(turnTools > 0 ? { turnTools } : {}),
    ...(turnStartedAt ? { turnStartedAt } : earliestTurnAt ? { turnStartedAt: earliestTurnAt } : {}),
  };
}

function summarizeHeadFromEntries(
  entries: readonly SessionEntry[],
  fileSize: number,
  mtimeMs: number,
  assistantCount: number | undefined,
  initial: WalkInitialState,
): SessionHeadInfo {
  const { items } = walkSessionEntries(entries, initial);
  let last: { text: string; at: Iso } | undefined;
  const times: Iso[] = [];
  for (const item of items) {
    if (item.kind === "assistant") times.push(item.at);
    if (item.kind === "assistant" || item.kind === "user" || item.kind === "note") {
      last = previewLast(item);
    }
  }
  times.sort();
  return {
    fileSize,
    mtimeMs,
    ...(last ? { last } : {}),
    ...(assistantCount !== undefined ? { assistantCount } : {}),
    recentAssistantTimes: times.slice(-MAX_RECENT_ASSISTANT_TIMES),
  };
}

/**
 * 从文件末尾往回读，补全 state.json 用的侧栏摘要（last、最近 100 条助手回复时间）。
 * 若到底部还没到文件头且 needAssistantCount 为 true，额外扫一次助手总条数。
 */
export function readSessionHeadFromTail(file: string, needAssistantCount = false): SessionHeadInfo {
  const stat = statSync(file, { throwIfNoEntry: false });
  if (!stat || stat.size === 0) {
    return {
      fileSize: stat?.size ?? 0,
      mtimeMs: stat?.mtimeMs ?? 0,
      assistantCount: 0,
      recentAssistantTimes: [],
    };
  }

  const chunkList: SessionEntry[][] = [];
  let reachedStart = false;
  let visibleAssistantSeen = 0;
  let sawLastTextItem = false;
  let chunkAssistantTotal = 0;
  let resolvedInitial: BoundaryState | undefined;

  forEachFileChunkBackward(file, stat.size, TAIL_CHUNK_BYTES, (lines, startOffset) => {
    const parsed: SessionEntry[] = [];
    for (const line of lines) {
      const entry = parseEntryLine(line);
      if (entry) parsed.push(entry);
    }
    chunkList.push(parsed);
    for (let i = parsed.length - 1; i >= 0; i -= 1) {
      const entry = parsed[i]!;
      if (isAssistantEntry(entry)) {
        chunkAssistantTotal += 1;
        if (isDefinitelyVisibleAssistant(entry)) {
          visibleAssistantSeen += 1;
          sawLastTextItem = true;
        }
      } else if (entry.type === "custom" && entry.customType === USER_TYPE) {
        sawLastTextItem = true;
      } else if (entry.type === "custom" && entry.customType === ITEM_TYPE && !isRelayItem(entry)) {
        const kind = (entry.data as { kind?: string } | undefined)?.kind;
        if (kind === "note") sawLastTextItem = true;
      }
    }
    if (startOffset === 0) reachedStart = true;

    const enoughData = reachedStart || (visibleAssistantSeen >= MAX_RECENT_ASSISTANT_TIMES && sawLastTextItem);
    if (!enoughData) return true;

    const combined = chunkList.slice().reverse().flat();
    const boundary = resolveBoundaryState(combined, 0, reachedStart);
    if (boundary) {
      resolvedInitial = boundary;
      return false;
    }
    return true;
  });

  const combined = chunkList.reverse().flat();
  const initialState = resolvedInitial ?? resolveBoundaryState(combined, 0, reachedStart) ?? { inEvent: false, lead: false, routine: undefined };
  let assistantCount: number | undefined;
  if (reachedStart) {
    assistantCount = chunkAssistantTotal;
  } else if (needAssistantCount) {
    assistantCount = countAssistantMessagesInFile(file);
  }
  return summarizeHeadFromEntries(combined, stat.size, stat.mtimeMs, assistantCount, {
    assistantIndex: assistantCount !== undefined ? assistantCount - chunkAssistantTotal : 0,
    ...initialState,
  });
}

/** 从已加载的 SessionEntry 数组尾部推导侧栏摘要，不整数组跑 walk。 */
export function summarizeHeadFromEntryList(
  entries: readonly SessionEntry[],
  fileSize: number,
  mtimeMs: number,
  assistantCount: number,
): SessionHeadInfo {
  let visibleAssistantSeen = 0;
  let sawLastTextItem = false;
  let tailAssistantCount = 0;

  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (isAssistantEntry(entry)) {
      tailAssistantCount += 1;
      if (isDefinitelyVisibleAssistant(entry)) {
        visibleAssistantSeen += 1;
        sawLastTextItem = true;
      }
    } else if (entry.type === "custom" && entry.customType === USER_TYPE) {
      sawLastTextItem = true;
    } else if (entry.type === "custom" && entry.customType === ITEM_TYPE && !isRelayItem(entry)) {
      const kind = (entry.data as { kind?: string } | undefined)?.kind;
      if (kind === "note") sawLastTextItem = true;
    }
    if (visibleAssistantSeen >= MAX_RECENT_ASSISTANT_TIMES && sawLastTextItem) {
      const boundary = resolveBoundaryState(entries, i, i === 0);
      if (boundary) {
        return summarizeHeadFromEntries(entries.slice(i), fileSize, mtimeMs, assistantCount, {
          assistantIndex: assistantCount - tailAssistantCount,
          ...boundary,
        });
      }
    }
  }

  return summarizeHeadFromEntries(entries, fileSize, mtimeMs, assistantCount, {
    assistantIndex: 0,
    inEvent: false,
    lead: false,
    routine: undefined,
  });
}

export interface TailCacheSlice {
  items: Item[];
  hasMoreBefore: boolean;
  lead: boolean;
  assistantTimes: Iso[];
  last?: { text: string; at: Iso };
}

/**
 * 读取会话尾部最多 maxItems 条推导条目（用于填充有界 LRU 缓存），
 * 只从文件末尾往前读必要的块。
 */
export function readSessionTailSliceFromFile(
  file: string,
  maxItems: number,
  totalAssistantCount: number,
): TailCacheSlice {
  const stat = statSync(file, { throwIfNoEntry: false });
  if (!stat || stat.size === 0) {
    return { items: [], hasMoreBefore: false, lead: false, assistantTimes: [] };
  }

  const chunkList: SessionEntry[][] = [];
  let reachedStart = false;
  let visibleCount = 0;
  let pivotInCombined = 0;
  let resolvedBoundary: BoundaryState | undefined;

  forEachFileChunkBackward(file, stat.size, TAIL_CHUNK_BYTES, (lines, startOffset) => {
    const parsed: SessionEntry[] = [];
    for (const line of lines) {
      const entry = parseEntryLine(line);
      if (entry) parsed.push(entry);
    }
    chunkList.push(parsed);
    for (let i = parsed.length - 1; i >= 0; i -= 1) {
      const entry = parsed[i]!;
      if (isAssistantEntry(entry)) {
        if (isDefinitelyVisibleAssistant(entry)) visibleCount += 1;
      } else if (isHobUserEntry(entry)) {
        visibleCount += 1;
      } else if (isHobItemEntry(entry) && !isRelayItem(entry)) {
        visibleCount += 1;
      }
    }
    if (startOffset === 0) reachedStart = true;

    const neededVisible = Math.max(maxItems, MAX_RECENT_ASSISTANT_TIMES) + 1;
    if (!reachedStart && visibleCount < neededVisible) return true;

    const combined = chunkList.slice().reverse().flat();
    let count = 0;
    let pivot = 0;
    if (!reachedStart) {
      for (let i = combined.length - 1; i >= 0; i -= 1) {
        const entry = combined[i]!;
        if (
          (isAssistantEntry(entry) && isDefinitelyVisibleAssistant(entry)) ||
          isHobUserEntry(entry) ||
          (isHobItemEntry(entry) && !isRelayItem(entry))
        ) {
          count += 1;
          if (count >= neededVisible) {
            pivot = i;
            break;
          }
        }
      }
    }
    const boundary = resolveBoundaryState(combined, pivot, reachedStart);
    if (boundary) {
      pivotInCombined = pivot;
      resolvedBoundary = boundary;
      return false;
    }
    return true;
  });

  const combined = chunkList.reverse().flat();
  const sliceEntries = combined.slice(pivotInCombined);
  let sliceAssistantCount = 0;
  for (const entry of sliceEntries) if (isAssistantEntry(entry)) sliceAssistantCount += 1;
  const initialState = resolvedBoundary ?? { inEvent: false, lead: false, routine: undefined };
  const walked = walkSessionEntries(sliceEntries, {
    assistantIndex: Math.max(0, totalAssistantCount - sliceAssistantCount),
    ...initialState,
  });

  const hasMoreBefore = walked.items.length > maxItems || !reachedStart;
  const items = walked.items.length > maxItems ? walked.items.slice(walked.items.length - maxItems) : walked.items;
  const assistantTimes: Iso[] = [];
  let last: { text: string; at: Iso } | undefined;
  for (const item of walked.items) {
    if (item.kind === "assistant") assistantTimes.push(item.at);
    if (item.kind === "assistant" || item.kind === "user" || item.kind === "note") {
      last = previewLast(item);
    }
  }
  assistantTimes.sort();

  return {
    items,
    hasMoreBefore,
    lead: walked.lead,
    assistantTimes: assistantTimes.slice(-MAX_RECENT_ASSISTANT_TIMES),
    ...(last ? { last } : {}),
  };
}

/** 从内存中已打开的 entries 尾部截取最多 maxItems 条，供有界 LRU 缓存复用。 */
export function readSessionTailSliceFromEntries(
  entries: readonly SessionEntry[],
  maxItems: number,
): TailCacheSlice {
  let totalAssistant = 0;
  for (const entry of entries) if (isAssistantEntry(entry)) totalAssistant += 1;

  const neededVisible = Math.max(maxItems, MAX_RECENT_ASSISTANT_TIMES) + 1;
  let count = 0;
  let pivot = 0;
  let tailAssistants = 0;
  let resolvedBoundary: BoundaryState | undefined;

  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (isAssistantEntry(entry)) tailAssistants += 1;
    if (
      (isAssistantEntry(entry) && isDefinitelyVisibleAssistant(entry)) ||
      isHobUserEntry(entry) ||
      (isHobItemEntry(entry) && !isRelayItem(entry))
    ) {
      count += 1;
      if (count >= neededVisible) {
        const boundary = resolveBoundaryState(entries, i, i === 0);
        if (boundary) {
          pivot = i;
          resolvedBoundary = boundary;
          break;
        }
      }
    }
  }

  if (!resolvedBoundary) {
    pivot = 0;
    tailAssistants = totalAssistant;
    resolvedBoundary = { inEvent: false, lead: false, routine: undefined };
  }

  const walked = walkSessionEntries(entries.slice(pivot), {
    assistantIndex: totalAssistant - tailAssistants,
    ...resolvedBoundary,
  });

  const hasMoreBefore = walked.items.length > maxItems || pivot > 0;
  const items = walked.items.length > maxItems ? walked.items.slice(walked.items.length - maxItems) : walked.items;
  const assistantTimes: Iso[] = [];
  let last: { text: string; at: Iso } | undefined;
  for (const item of walked.items) {
    if (item.kind === "assistant") assistantTimes.push(item.at);
    if (item.kind === "assistant" || item.kind === "user" || item.kind === "note") {
      last = previewLast(item);
    }
  }
  assistantTimes.sort();

  return {
    items,
    hasMoreBefore,
    lead: walked.lead,
    assistantTimes: assistantTimes.slice(-MAX_RECENT_ASSISTANT_TIMES),
    ...(last ? { last } : {}),
  };
}

export interface WindowPageResult {
  items: Item[];
  hasMore: boolean;
  hasMoreAfter: boolean;
  foundTarget: boolean;
}

function parseAssistantTargetId(id: string): number | undefined {
  const match = /^a-(\d+)$/.exec(id);
  return match ? Number(match[1]) : undefined;
}

function countDefinitelyVisibleInEntries(entries: readonly SessionEntry[]): number {
  let count = 0;
  for (const entry of entries) {
    if (
      (isAssistantEntry(entry) && isDefinitelyVisibleAssistant(entry)) ||
      isHobUserEntry(entry) ||
      (isHobItemEntry(entry) && !isRelayItem(entry))
    ) {
      count += 1;
    }
  }
  return count;
}

function collectImageUpdates(entries: readonly SessionEntry[], into: Map<string, ItemUpdatePatch>): void {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (!isHobItemUpdateEntry(entry)) continue;
    const data = entry.data as { id?: unknown } & ItemUpdatePatch;
    if (typeof data?.id === "string") {
      const { id: _id, ...rest } = data;
      const existing = into.get(data.id);
      // 倒序遍历：后写（更新）的字段优先，但保留更早更新里的不同字段
      into.set(data.id, existing ? { ...rest, ...existing } : rest);
    }
  }
}

/**
 * 从会话文件按块往回读一页（支持 latest、before=<id>、around=<id>）。
 * 不在缓存内或需要跨出尾部缓存时调用，返回与全量 walk() 完全一致的 id、内容和顺序。
 */
export function readSessionWindowFromFile(
  file: string,
  options: { before?: string; around?: string; limit: number },
  totalAssistantCount: number,
): WindowPageResult {
  const limit = options.limit;
  const targetMode: "latest" | "before" | "around" = options.around ? "around" : options.before ? "before" : "latest";
  const targetId = options.around ?? options.before;
  const targetAssistantNum = targetId ? parseAssistantTargetId(targetId) : undefined;

  if (targetId && targetAssistantNum !== undefined && (targetAssistantNum < 1 || targetAssistantNum > totalAssistantCount)) {
    const latest = readSessionTailSliceFromFile(file, limit, totalAssistantCount);
    return { items: latest.items, hasMore: latest.hasMoreBefore, hasMoreAfter: false, foundTarget: false };
  }

  const stat = statSync(file, { throwIfNoEntry: false });
  if (!stat || stat.size === 0) {
    return { items: [], hasMore: false, hasMoreAfter: false, foundTarget: false };
  }

  const updatesAfter = new Map<string, ItemUpdatePatch>();
  const chunksOldToNew: { entries: SessionEntry[]; visibleCount: number; assistantCount: number }[] = [];
  let assistantCursor = totalAssistantCount;
  let foundTarget = targetMode === "latest";
  let targetChunkOffsetFromEnd = 0;
  let targetEntryIdxInChunk = -1;
  let visibleBeforeTarget = 0;
  let droppedAnyAfter = false;
  let reachedStart = false;
  let resolvedBoundary: BoundaryState | undefined;
  let walkPivotInCombined = 0;

  forEachFileChunkBackward(file, stat.size, TAIL_CHUNK_BYTES, (lines, startOffset) => {
    const parsed: SessionEntry[] = [];
    for (const line of lines) {
      const entry = parseEntryLine(line);
      if (entry) parsed.push(entry);
    }
    if (startOffset === 0) reachedStart = true;

    let chunkAssistants = 0;
    for (const entry of parsed) if (isAssistantEntry(entry)) chunkAssistants += 1;

    if (!foundTarget && targetId) {
      let localCursor = assistantCursor;
      for (let i = parsed.length - 1; i >= 0; i -= 1) {
        const entry = parsed[i]!;
        let match = false;
        if (isAssistantEntry(entry)) {
          if (targetAssistantNum !== undefined && localCursor === targetAssistantNum) match = true;
          localCursor -= 1;
        } else if (isHobUserEntry(entry) && entry.id === targetId) {
          match = true;
        } else if (isHobItemEntry(entry) && !isRelayItem(entry) && entry.id === targetId) {
          match = true;
        }
        if (match) {
          foundTarget = true;
          targetEntryIdxInChunk = i;
          break;
        }
      }

      if (!foundTarget) {
        assistantCursor -= chunkAssistants;
        if (targetMode === "before") {
          collectImageUpdates(parsed, updatesAfter);
          return !reachedStart;
        }
        chunksOldToNew.unshift({
          entries: parsed,
          visibleCount: countDefinitelyVisibleInEntries(parsed),
          assistantCount: chunkAssistants,
        });
        while (chunksOldToNew.length > 1) {
          const remainingVisible = chunksOldToNew
            .slice(0, -1)
            .reduce((sum, ch) => sum + ch.visibleCount, 0);
          if (remainingVisible >= limit + 10) {
            const dropped = chunksOldToNew.pop()!;
            collectImageUpdates(dropped.entries, updatesAfter);
            droppedAnyAfter = true;
          } else {
            break;
          }
        }
        return !reachedStart;
      }

      if (targetMode === "before") {
        collectImageUpdates(parsed.slice(targetEntryIdxInChunk + 1), updatesAfter);
        const keptSlice = parsed.slice(0, targetEntryIdxInChunk + 1);
        let keptAssistants = 0;
        for (const entry of keptSlice) if (isAssistantEntry(entry)) keptAssistants += 1;
        assistantCursor -= chunkAssistants;
        chunksOldToNew.unshift({
          entries: keptSlice,
          visibleCount: countDefinitelyVisibleInEntries(keptSlice.slice(0, -1)),
          assistantCount: keptAssistants,
        });
        visibleBeforeTarget = countDefinitelyVisibleInEntries(keptSlice.slice(0, -1));
        targetChunkOffsetFromEnd = 0;
      } else {
        assistantCursor -= chunkAssistants;
        chunksOldToNew.unshift({
          entries: parsed,
          visibleCount: countDefinitelyVisibleInEntries(parsed),
          assistantCount: chunkAssistants,
        });
        targetChunkOffsetFromEnd = chunksOldToNew.length - 1;
        visibleBeforeTarget = countDefinitelyVisibleInEntries(parsed.slice(0, targetEntryIdxInChunk));
      }
    } else {
      assistantCursor -= chunkAssistants;
      const vis = countDefinitelyVisibleInEntries(parsed);
      chunksOldToNew.unshift({
        entries: parsed,
        visibleCount: vis,
        assistantCount: chunkAssistants,
      });
      visibleBeforeTarget += vis;
    }

    const neededBefore = limit + 1;
    if (!reachedStart && visibleBeforeTarget < neededBefore) return true;

    const combined = chunksOldToNew.flatMap((ch) => ch.entries);
    let targetGlobalIdx = combined.length;
    if (targetMode !== "latest") {
      const chunksBeforeTarget = chunksOldToNew.length - 1 - targetChunkOffsetFromEnd;
      let offsetBeforeChunk = 0;
      for (let c = 0; c < chunksBeforeTarget; c += 1) offsetBeforeChunk += chunksOldToNew[c]!.entries.length;
      targetGlobalIdx = offsetBeforeChunk + targetEntryIdxInChunk;
    }

    let pivot = 0;
    if (!reachedStart) {
      let seen = 0;
      for (let i = targetGlobalIdx - 1; i >= 0; i -= 1) {
        const entry = combined[i]!;
        if (
          (isAssistantEntry(entry) && isDefinitelyVisibleAssistant(entry)) ||
          isHobUserEntry(entry) ||
          (isHobItemEntry(entry) && !isRelayItem(entry))
        ) {
          seen += 1;
          if (seen >= neededBefore) {
            pivot = i;
            break;
          }
        }
      }
    }
    const boundary = resolveBoundaryState(combined, pivot, reachedStart);
    if (boundary) {
      walkPivotInCombined = pivot;
      resolvedBoundary = boundary;
      return false;
    }
    return true;
  });

  if (!foundTarget) {
    const latest = readSessionTailSliceFromFile(file, limit, totalAssistantCount);
    return { items: latest.items, hasMore: latest.hasMoreBefore, hasMoreAfter: false, foundTarget: false };
  }

  const combined = chunksOldToNew.flatMap((ch) => ch.entries);
  const sliceEntries = combined.slice(walkPivotInCombined);
  let assistantsSkipped = 0;
  for (let i = 0; i < walkPivotInCombined; i += 1) if (isAssistantEntry(combined[i]!)) assistantsSkipped += 1;
  const initialState = resolvedBoundary ?? resolveBoundaryState(combined, walkPivotInCombined, reachedStart) ?? { inEvent: false, lead: false, routine: undefined };
  const walked = walkSessionEntries(sliceEntries, {
    assistantIndex: Math.max(0, assistantCursor + assistantsSkipped),
    ...initialState,
    updatesAfter,
  });

  if (targetMode === "latest") {
    const start = Math.max(0, walked.items.length - limit);
    return {
      items: walked.items.slice(start),
      hasMore: start > 0,
      hasMoreAfter: false,
      foundTarget: true,
    };
  }

  const idx = walked.items.findIndex((item) => item.id === targetId);
  if (idx === -1) {
    const latest = readSessionTailSliceFromFile(file, limit, totalAssistantCount);
    return { items: latest.items, hasMore: latest.hasMoreBefore, hasMoreAfter: false, foundTarget: false };
  }

  if (targetMode === "before") {
    const end = idx;
    const start = Math.max(0, end - limit);
    return {
      items: walked.items.slice(start, end),
      hasMore: start > 0,
      hasMoreAfter: true,
      foundTarget: true,
    };
  }

  const halfBefore = Math.floor((limit - 1) / 2);
  let start = Math.max(0, idx - halfBefore);
  const end = Math.min(walked.items.length, start + limit);
  start = Math.max(0, end - limit);
  return {
    items: walked.items.slice(start, end),
    hasMore: start > 0,
    hasMoreAfter: droppedAnyAfter || end < walked.items.length,
    foundTarget: true,
  };
}

/**
 * 从内存 SessionEntry[] 读一页（当会话已打开且有界尾部缓存不够用时），行为与 readSessionWindowFromFile 完全一致。
 */
export function readSessionWindowFromEntries(
  entries: readonly SessionEntry[],
  options: { before?: string; around?: string; limit: number },
): WindowPageResult {
  const limit = options.limit;
  const targetMode: "latest" | "before" | "around" = options.around ? "around" : options.before ? "before" : "latest";
  const targetId = options.around ?? options.before;

  let totalAssistantCount = 0;
  for (const entry of entries) if (isAssistantEntry(entry)) totalAssistantCount += 1;

  const targetAssistantNum = targetId ? parseAssistantTargetId(targetId) : undefined;
  if (targetId && targetAssistantNum !== undefined && (targetAssistantNum < 1 || targetAssistantNum > totalAssistantCount)) {
    const latest = readSessionTailSliceFromEntries(entries, limit);
    return { items: latest.items, hasMore: latest.hasMoreBefore, hasMoreAfter: false, foundTarget: false };
  }

  let targetIdx = entries.length - 1;
  let assistantAtTarget = totalAssistantCount;
  if (targetId) {
    let found = -1;
    let cursor = totalAssistantCount;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i]!;
      let match = false;
      if (isAssistantEntry(entry)) {
        if (targetAssistantNum !== undefined && cursor === targetAssistantNum) match = true;
        cursor -= 1;
      } else if (isHobUserEntry(entry) && entry.id === targetId) {
        match = true;
      } else if (isHobItemEntry(entry) && !isRelayItem(entry) && entry.id === targetId) {
        match = true;
      }
      if (match) {
        found = i;
        assistantAtTarget = cursor;
        break;
      }
    }
    if (found === -1) {
      const latest = readSessionTailSliceFromEntries(entries, limit);
      return { items: latest.items, hasMore: latest.hasMoreBefore, hasMoreAfter: false, foundTarget: false };
    }
    targetIdx = found;
  }

  let sliceEnd = entries.length;
  let hasAfterDropped = false;
  const updatesAfter = new Map<string, ItemUpdatePatch>();
  if (targetMode === "before") {
    sliceEnd = targetIdx + 1;
    collectImageUpdates(entries.slice(sliceEnd), updatesAfter);
  } else if (targetMode === "around") {
    let afterVisible = 0;
    for (let i = targetIdx + 1; i < entries.length; i += 1) {
      const entry = entries[i]!;
      if (
        (isAssistantEntry(entry) && isDefinitelyVisibleAssistant(entry)) ||
        isHobUserEntry(entry) ||
        (isHobItemEntry(entry) && !isRelayItem(entry))
      ) {
        afterVisible += 1;
        if (afterVisible >= limit + 10) {
          sliceEnd = i + 1;
          hasAfterDropped = sliceEnd < entries.length;
          if (hasAfterDropped) collectImageUpdates(entries.slice(sliceEnd), updatesAfter);
          break;
        }
      }
    }
  }

  const neededBefore = limit + 1;
  let seenBefore = 0;
  let pivot = 0;
  let resolvedBoundary: BoundaryState | undefined;
  const scanStart = targetMode === "latest" ? entries.length - 1 : targetIdx - 1;
  for (let i = scanStart; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (
      (isAssistantEntry(entry) && isDefinitelyVisibleAssistant(entry)) ||
      isHobUserEntry(entry) ||
      (isHobItemEntry(entry) && !isRelayItem(entry))
    ) {
      seenBefore += 1;
      if (seenBefore >= neededBefore) {
        const boundary = resolveBoundaryState(entries, i, i === 0);
        if (boundary) {
          pivot = i;
          resolvedBoundary = boundary;
          break;
        }
      }
    }
  }
  if (!resolvedBoundary) {
    pivot = 0;
    resolvedBoundary = { inEvent: false, lead: false, routine: undefined };
  }

  let assistantBeforePivot = 0;
  if (pivot > 0) {
    if (targetMode === "latest") {
      let afterPivot = 0;
      for (let i = pivot; i < entries.length; i += 1) if (isAssistantEntry(entries[i]!)) afterPivot += 1;
      assistantBeforePivot = totalAssistantCount - afterPivot;
    } else {
      let between = 0;
      for (let i = pivot; i < targetIdx; i += 1) if (isAssistantEntry(entries[i]!)) between += 1;
      assistantBeforePivot = assistantAtTarget - between;
    }
  }

  const walked = walkSessionEntries(entries.slice(pivot, sliceEnd), {
    assistantIndex: assistantBeforePivot,
    ...resolvedBoundary,
    updatesAfter,
  });

  if (targetMode === "latest") {
    const start = Math.max(0, walked.items.length - limit);
    return { items: walked.items.slice(start), hasMore: start > 0, hasMoreAfter: false, foundTarget: true };
  }

  const idx = walked.items.findIndex((item) => item.id === targetId);
  if (idx === -1) {
    const latest = readSessionTailSliceFromEntries(entries, limit);
    return { items: latest.items, hasMore: latest.hasMoreBefore, hasMoreAfter: false, foundTarget: false };
  }

  if (targetMode === "before") {
    const end = idx;
    const start = Math.max(0, end - limit);
    return { items: walked.items.slice(start, end), hasMore: start > 0, hasMoreAfter: true, foundTarget: true };
  }

  const halfBefore = Math.floor((limit - 1) / 2);
  let start = Math.max(0, idx - halfBefore);
  const end = Math.min(walked.items.length, start + limit);
  start = Math.max(0, end - limit);
  return {
    items: walked.items.slice(start, end),
    hasMore: start > 0,
    hasMoreAfter: hasAfterDropped || end < walked.items.length,
    foundTarget: true,
  };
}

// ============================================================================
// 群时间线（timeline.jsonl）尾部读与分页
// ============================================================================

function parseGroupItemLine(line: string): GroupItem | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as GroupItem;
    if (typeof parsed?.id === "string" && parsed.id) return parsed;
  } catch {
    // 损坏行忽略
  }
  return undefined;
}

function groupItemSeq(id: string): number {
  const match = /^g-(\d+)$/.exec(id);
  return match ? Number(match[1]) : 0;
}

function isVisibleGroupItem(item: GroupItem): boolean {
  return item.kind !== "assistant" || item.text.trim().length > 0;
}

/**
 * 从群 timeline.jsonl 末尾往回读，得出侧栏摘要、maxSeq 和是否有未收尾的 streaming 条目。
 */
export function readGroupHeadFromTail(
  file: string,
  delegationPreview?: (delegationId: string) => string | undefined,
): GroupHeadInfo {
  const stat = statSync(file, { throwIfNoEntry: false });
  if (!stat || stat.size === 0) {
    return { fileSize: stat?.size ?? 0, mtimeMs: stat?.mtimeMs ?? 0, recentAssistantTimes: [], maxSeq: 0, hasStreaming: false };
  }

  const latestById = new Map<string, GroupItem>();
  const reversedUnique: GroupItem[] = [];
  let maxSeq = 0;
  let visibleAssistants = 0;
  let hasLast = false;

  forEachFileChunkBackward(file, stat.size, TAIL_CHUNK_BYTES, (lines, startOffset) => {
    const parsed: GroupItem[] = [];
    for (const line of lines) {
      const item = parseGroupItemLine(line);
      if (item) parsed.push(item);
    }
    for (let i = parsed.length - 1; i >= 0; i -= 1) {
      const item = parsed[i]!;
      const seq = groupItemSeq(item.id);
      if (seq > maxSeq) maxSeq = seq;
      if (latestById.has(item.id)) continue;
      latestById.set(item.id, item);
      reversedUnique.push(item);
      if (item.kind === "assistant" && item.text.trim().length > 0) {
        visibleAssistants += 1;
        hasLast = true;
      } else if (item.kind === "user" || item.kind === "note" || item.kind === "delegation") {
        hasLast = true;
      }
    }
    if (startOffset === 0) return false;
    if (hasLast && visibleAssistants >= MAX_RECENT_ASSISTANT_TIMES) return false;
    return true;
  });

  const chronological = reversedUnique.reverse();
  let last: GroupHeadInfo["last"];
  const times: Iso[] = [];
  let hasStreaming = false;
  for (const item of chronological) {
    if (item.kind === "assistant" && item.streaming) hasStreaming = true;
    if (!isVisibleGroupItem(item)) continue;
    if (item.kind === "assistant") times.push(item.at);
    if (item.kind === "assistant" || item.kind === "user" || item.kind === "note") {
      const { text } = previewLast(item);
      last = item.speaker === "system" ? { at: item.at, text } : { at: item.at, speaker: item.speaker, text };
    } else if (item.kind === "delegation") {
      const text = delegationPreview?.(item.delegationId) ?? t("转交了一件事");
      last = item.speaker === "system" ? { at: item.at, text } : { at: item.at, speaker: item.speaker, text };
    }
  }
  times.sort();
  return {
    fileSize: stat.size,
    mtimeMs: stat.mtimeMs,
    ...(last ? { last } : {}),
    recentAssistantTimes: times.slice(-MAX_RECENT_ASSISTANT_TIMES),
    maxSeq,
    hasStreaming,
  };
}

/** 仅检查群 timeline.jsonl 末尾是否有未收尾的 streaming 条目（老数据无 head 时使用）。 */
export function readGroupStreamingTail(file: string): GroupItem[] {
  const stat = statSync(file, { throwIfNoEntry: false });
  if (!stat || stat.size === 0) return [];
  const latestById = new Map<string, GroupItem>();
  let chunksRead = 0;
  forEachFileChunkBackward(file, stat.size, TAIL_CHUNK_BYTES, (lines, startOffset) => {
    chunksRead += 1;
    const parsed: GroupItem[] = [];
    for (const line of lines) {
      const item = parseGroupItemLine(line);
      if (item) parsed.push(item);
    }
    for (let i = parsed.length - 1; i >= 0; i -= 1) {
      const item = parsed[i]!;
      if (!latestById.has(item.id)) latestById.set(item.id, item);
    }
    if (startOffset === 0 || chunksRead >= 1) return false;
    return true;
  });
  const out: GroupItem[] = [];
  for (const item of latestById.values()) {
    if (item.kind === "assistant" && item.streaming) out.push(item);
  }
  return out.reverse();
}

export interface GroupWindowPageResult {
  items: GroupItem[];
  hasMore: boolean;
  hasMoreAfter: boolean;
  foundTarget: boolean;
}

/**
 * 按块从群 timeline.jsonl 末尾往回读一页（支持 latest、before=、around=）。
 * 语义与 store.groupItems() + groups.timeline() 一致：同 id 取最后一条的值，位置按第一次出现。
 */
export function readGroupWindowFromFile(
  file: string,
  options: { before?: string; around?: string; limit: number },
): GroupWindowPageResult {
  const stat = statSync(file, { throwIfNoEntry: false });
  if (!stat || stat.size === 0) {
    return { items: [], hasMore: false, hasMoreAfter: false, foundTarget: false };
  }

  const limit = options.limit;
  const targetMode: "latest" | "before" | "around" = options.around ? "around" : options.before ? "before" : "latest";
  const targetId = options.around ?? options.before;
  const targetSeq = targetId ? groupItemSeq(targetId) : 0;

  const latestById = new Map<string, GroupItem>();
  const collectedChunksOldToNew: { items: GroupItem[]; visibleCount: number }[] = [];
  let reachedStart = false;
  let foundTarget = targetMode === "latest";
  let pendingTargetVerify = false;
  let droppedAfter = false;
  let safetyChunksAfterFound = 0;
  let seenVisibleBeforeTarget = 0;

  forEachFileChunkBackward(file, stat.size, TAIL_CHUNK_BYTES, (lines, startOffset) => {
    const parsed: GroupItem[] = [];
    for (const line of lines) {
      const item = parseGroupItemLine(line);
      if (item) parsed.push(item);
    }
    if (startOffset === 0) reachedStart = true;

    for (let i = parsed.length - 1; i >= 0; i -= 1) {
      const item = parsed[i]!;
      if (!latestById.has(item.id)) latestById.set(item.id, item);
    }

    if (targetMode === "latest") {
      collectedChunksOldToNew.unshift({ items: parsed, visibleCount: parsed.filter((x) => isVisibleGroupItem(latestById.get(x.id)!)).length });
      let uniqueVisible = 0;
      for (const item of latestById.values()) if (isVisibleGroupItem(item)) uniqueVisible += 1;
      if (reachedStart) return false;
      if (uniqueVisible >= limit + 1) {
        safetyChunksAfterFound += 1;
        if (safetyChunksAfterFound >= 2) return false;
      }
      return true;
    }

    if (pendingTargetVerify) {
      pendingTargetVerify = false;
      const prevSeq = parsed.length ? groupItemSeq(parsed[parsed.length - 1]!.id) : 0;
      if (prevSeq > targetSeq) {
        // 上一块第 0 条只是更早条目的更新，继续往回找真正的第一次出现
        foundTarget = false;
        seenVisibleBeforeTarget = 0;
        if (targetMode === "before") collectedChunksOldToNew.length = 0;
      }
    }

    if (!foundTarget && targetId) {
      for (let i = parsed.length - 1; i >= 0; i -= 1) {
        const item = parsed[i]!;
        if (item.id === targetId) {
          if (targetSeq > 0 && i > 0) {
            const earlierSeq = groupItemSeq(parsed[i - 1]!.id);
            if (earlierSeq > targetSeq) continue;
          }
          foundTarget = true;
          if (targetSeq > 0 && i === 0 && !reachedStart) {
            pendingTargetVerify = true;
          }
          for (let j = i - 1; j >= 0; j -= 1) {
            if (isVisibleGroupItem(latestById.get(parsed[j]!.id)!)) seenVisibleBeforeTarget += 1;
          }
          break;
        }
      }
      if (targetMode === "around") {
        collectedChunksOldToNew.unshift({ items: parsed, visibleCount: parsed.filter((x) => isVisibleGroupItem(latestById.get(x.id)!)).length });
        if (!foundTarget) {
          while (collectedChunksOldToNew.length > 1) {
            const remainingVisible = collectedChunksOldToNew
              .slice(0, -1)
              .reduce((sum, ch) => sum + ch.visibleCount, 0);
            if (remainingVisible >= limit + 10) {
              collectedChunksOldToNew.pop();
              droppedAfter = true;
            } else {
              break;
            }
          }
        }
      } else if (foundTarget) {
        collectedChunksOldToNew.unshift({ items: parsed, visibleCount: parsed.filter((x) => isVisibleGroupItem(latestById.get(x.id)!)).length });
      }
      if (!foundTarget || pendingTargetVerify) return !reachedStart;
    } else if (foundTarget) {
      collectedChunksOldToNew.unshift({ items: parsed, visibleCount: parsed.filter((x) => isVisibleGroupItem(latestById.get(x.id)!)).length });
      for (const item of parsed) {
        if (isVisibleGroupItem(latestById.get(item.id)!)) seenVisibleBeforeTarget += 1;
      }
    }

    if (reachedStart) return false;
    if (foundTarget && seenVisibleBeforeTarget >= limit + 1) {
      safetyChunksAfterFound += 1;
      if (safetyChunksAfterFound >= 2) return false;
    }
    return true;
  });

  if (!foundTarget) {
    return readGroupWindowFromFile(file, { limit });
  }

  const orderedMap = new Map<string, GroupItem>();
  let minSeenSeqInWindow = Infinity;
  for (const chunk of collectedChunksOldToNew) {
    for (const item of chunk.items) {
      if (!orderedMap.has(item.id)) {
        const latest = latestById.get(item.id) ?? item;
        const seq = groupItemSeq(item.id);
        if (!reachedStart && seq > 0 && minSeenSeqInWindow !== Infinity && seq < minSeenSeqInWindow) {
          continue;
        }
        orderedMap.set(item.id, latest);
        if (seq > 0 && seq < minSeenSeqInWindow) minSeenSeqInWindow = seq;
      }
    }
  }

  const timeline = [...orderedMap.values()].filter(isVisibleGroupItem);
  const hasMoreBeforeWindow = !reachedStart;

  if (targetMode === "latest") {
    const start = Math.max(0, timeline.length - limit);
    return {
      items: timeline.slice(start),
      hasMore: start > 0 || hasMoreBeforeWindow,
      hasMoreAfter: false,
      foundTarget: true,
    };
  }

  const idx = targetId ? timeline.findIndex((item) => item.id === targetId) : -1;
  if (idx === -1) {
    return readGroupWindowFromFile(file, { limit });
  }

  if (targetMode === "before") {
    const end = idx;
    const start = Math.max(0, end - limit);
    return {
      items: timeline.slice(start, end),
      hasMore: start > 0 || hasMoreBeforeWindow,
      hasMoreAfter: true,
      foundTarget: true,
    };
  }

  const halfBefore = Math.floor((limit - 1) / 2);
  let start = Math.max(0, idx - halfBefore);
  const end = Math.min(timeline.length, start + limit);
  start = Math.max(0, end - limit);
  return {
    items: timeline.slice(start, end),
    hasMore: start > 0 || hasMoreBeforeWindow,
    hasMoreAfter: droppedAfter || end < timeline.length,
    foundTarget: true,
  };
}

/**
 * 启动 recover() 预检：仅读文件末尾一小段（128 KB），判断是否存在未收尾的回合或悬空工具调用。
 * 明确正常收尾的会话返回 false，免得为老文件调用全量 SessionManager.open()。
 */
export function hasPossibleInterruptionFromTail(
  file: string,
  fileSize: number,
  terminatingTools: ReadonlySet<string>,
): boolean {
  if (fileSize <= 0) return false;
  let entries: SessionEntry[] = [];
  let reachedStart = false;
  forEachFileChunkBackward(file, fileSize, TAIL_CHUNK_BYTES * 2, (lines, startOffset) => {
    const parsed: SessionEntry[] = [];
    for (const line of lines) {
      const entry = parseEntryLine(line);
      if (entry) parsed.push(entry);
    }
    entries = parsed;
    reachedStart = startOffset === 0;
    return false;
  });

  // 1. 检查最后一条 hob.user 是否尚未进入模型队列 / 未被 note 处理
  let sawHandledAfterUser = false;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (
      isUserMessageEntry(entry) ||
      entry.type === "compaction" ||
      entry.type === "branch_summary" ||
      (entry.type === "custom" && entry.customType === ITEM_TYPE && (entry.data as { kind?: string } | undefined)?.kind === "note")
    ) {
      sawHandledAfterUser = true;
    } else if (entry.type === "custom" && entry.customType === USER_TYPE) {
      const data = entry.data as { from?: unknown; forwardedFrom?: unknown } | undefined;
      if (data && !data.from && !data.forwardedFrom) {
        if (!sawHandledAfterUser) return true;
        break;
      }
    }
  }

  // 2. 检查最后一个回合条目是否正常结束
  const trailingToolResults: { toolCallId: string; toolName: string; isError?: boolean }[] = [];
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (entry.type === "message" && entry.message.role === "toolResult") {
      trailingToolResults.push({
        toolCallId: entry.message.toolCallId,
        toolName: entry.message.toolName,
        isError: entry.message.isError,
      });
      continue;
    }
    if (entry.type === "compaction" || entry.type === "branch_summary") {
      return trailingToolResults.length > 0;
    }
    if (isUserMessageEntry(entry) || isEventEntry(entry)) {
      return true;
    }
    if (isAssistantEntry(entry)) {
      const blocks = Array.isArray(entry.message.content) ? entry.message.content : [];
      const toolCalls = blocks.flatMap((part) =>
        part && typeof part === "object" && part.type === "toolCall" && typeof part.id === "string" && typeof part.name === "string"
          ? [{ id: part.id, name: part.name }]
          : [],
      );
      if (toolCalls.length === 0) {
        return trailingToolResults.length > 0;
      }
      if (trailingToolResults.length === 0) {
        return entry.message.stopReason !== "error" && entry.message.stopReason !== "aborted";
      }
      const answeredIds = new Set(trailingToolResults.map((tr) => tr.toolCallId));
      const allAnswered = toolCalls.every((tc) => answeredIds.has(tc.id));
      const allTerminatingOk = trailingToolResults.every((tr) => terminatingTools.has(tr.toolName) && !tr.isError);
      return !(allAnswered && allTerminatingOk);
    }
  }

  return !reachedStart;
}
