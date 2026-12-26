// 群：用户和几个助手共用的时间线。谁说话由代码定（@ 谁、引用谁、没点名就群主），
// 每个成员在群里有一份自己的会话，和它的单聊分开（见 docs/architecture.md「群」）。
import { t } from "../../shared/i18n.ts";
import type {
  CardRecord,
  Group,
  GroupItem,
  GroupItemsPage,
  GroupReplyMode,
  GroupSummary,
  JobStatus,
  ModelPick,
  NoteIcon,
  SendMessageBody,
} from "../../shared/types.ts";
import { newId } from "./ids.ts";
import { filterSafeFiles } from "./files.ts";
import { reactionsList } from "./store.ts";
import {
  MAX_RECENT_ASSISTANT_TIMES,
  readGroupHeadFromTail,
  readGroupStreamingTail,
  readGroupWindowFromLog,
  type GroupHeadInfo,
} from "./session-tail.ts";
import { patchOverrides } from "./topic-config.ts";
import { mayBeNoReply, saysNoReply, stripNoReply } from "../../shared/no-reply.ts";
import { createStreamRedactor, redactDeep, redactWebhookSecrets } from "../../shared/redact.ts";
import { extractMentions } from "../../shared/mention.ts";
import { clearTodos, readTodos, todosBusy } from "./todos.ts";
import { groupTodos } from "./config.ts";
import { nowBlock } from "./now.ts";
import { degradedCards, repairCards } from "./card-repair.ts";
import { cardHistoryLine, cardIsInteractive, cardNeedsRecord, cardSegmentCanActivate, cardTitle, formatCardIssues, inlineCardStopIssue, isAbnormalStopReason, parseReply, prepareCardActions, recoverInlineCards, replyHistoryText, replyPlainText, validateCard } from "simple-intelligent-ui";
import { checkAssistantModels } from "./models.ts";
import type { EventText, NewItem, TurnOutcome } from "./router.ts";
import { pushAssistantTurnEnd, pushInteractiveCard } from "./push.ts";
import type { HobRuntime } from "./runtime.ts";
import type { Destination } from "./channels/store.ts";
import { CWD_IMMUTABLE, isWorkspaceCwdChanged, normalizeWorkspaceCwdInput, topicCwdLockedByGroup, validateWorkspaceCwd } from "./workspace.ts";
import { publicCardRecord } from "./cards.ts";
import { groupNodeOf, lockedByParent, nodeOf, resolveCwd, resolveReplyMode } from "./ownership.ts";

/** 一条用户消息引出的助手回合上限：挡来回 @ 的死循环，不是限制正常协作。 */
export const MAX_WAVE_TURNS = 20;
export const RELAY_NOTE = "群内转交次数过多，已在此暂停。";
export const RESTART_NOTE = "服务已重启，本轮已中断。";
/** 话题关了以后发消息：话题关了不能再发，能重新打开。 */
export const TOPIC_CLOSED = "这个话题已关闭，重新打开后才能发消息";
/** 群主在话题里收到的交接说明。 */
export function handoverEvent(from: string): string {
  return `这个话题是 ${from} 交给这个群的，上面是 ${from} 写的交接说明。有成品文件要交回时，先用 send_file 发到本话题。完成后用 close_topic 写结论，结论和已交付的文件会转给 ${from}，由它告诉用户。`;
}

/** 系统写的条目（停下、重启）的发言人。 */
const SYSTEM = "system";

/** 成员在交给群的话题里结束这一轮发言后，发给群主的事实事件（不代替群主做决定）。 */
const reviewHandover = () => "群成员已结束这一轮发言。";

/** 结论后面附的任务记录里，任务状态怎么写。 */
const JOB_STATE: Record<JobStatus, string> = { queued: "排队中", running: "进行中", waiting: "等你回复", done: "已完成", stuck: "受阻", failed: "失败", stopped: "已停止" };

/** 波次内最近一条有实质内容、未分派异步任务的候选推送。 */
interface WavePushCandidate {
  assistantId: string;
  text: string;
  userInitiated: boolean;
  bypassBusy: boolean;
  handoverPending: boolean;
}

/** 群事件投递的推送控制参数。 */
export interface DeliverEventOptions {
  workDone?: boolean;
  userInitiated?: boolean;
  externalDriven?: boolean;
  bypassBusy?: boolean;
  files?: string[];
  /** 卡片答案或转交结果的稳定投递 id（用于群会话接收端去重与确认送达）。 */
  deliveryId?: string;
  onDelivered?: () => void;
  /** 同群话题自动转交链路（用户新发消息触发时清零）。 */
  topicHandoffChain?: string[];
}

/** 一条用户消息引出的一串助手回合，turns 是已经开了几个（按 @ 接力计，不含全员依次轮到的回合）。 */
interface Wave {
  /** 委派话题的成员结束这一轮后要通知群主。停止代数避免恢复被用户停下的接力。 */
  handoverReviewEpoch?: number;
  /** 用户明确点名非群主成员或全员回应波次：成员说完不自动再叫醒群主。 */
  skipHandoverOwnerNotify?: boolean;
  turns: number;
  stopped: boolean;
  pending: number;
  epoch: number;
  finalSpeaker?: string;
  userInitiated: boolean;
  externalDriven?: boolean;
  bypassBusy: boolean;
  /** 触及 MAX_WAVE_TURNS 后另起了群主收尾波次：原波次不再另行推送 */
  handedToWrapUp?: boolean;
  /** 本波最近一条可推送的实质回复（用于整波收口推送及下游全 NO_REPLY 时的兜底） */
  lastPushable?: WavePushCandidate;
  /** 本波最新动作是否已分派新任务/专卡或报错（若是，收口时不回退推送上游旧回复） */
  suppressedByAction?: boolean;
  /** 全员回应：用户没点名时，群主这一串跑完后，把还没轮到过的成员按成员顺序依次排上。 */
  allReply?: {
    triggerId: string;
    epoch: number;
    participated: Set<string>;
  };
  /** 群聊波次记忆聚合：按波次归属界定本波用户原话，避免跨波历史污染、steer 双报与 wrapWave 丢报。 */
  memoryStartSeq?: number;
  memoryUserItems?: Array<{ id: string; text: string }>;
  memoryReplies?: Array<{ speaker: string; text: string }>;
  memoryReported?: boolean;
  /** 同群话题自动转交链路（用户新发消息清零）。 */
  topicHandoffChain?: string[];
}

/** 一个成员正在说的这一轮：正文（@ 检测用）、当前这条消息的条目、最后一条说成的条目、叫到它的条目。 */
interface RunningTurn {
  /** 用户直接找它的：在哪问的，回到哪 */
  destination?: Destination;
  itemId?: string;
  lastId?: string;
  summarizedId?: string;
  text: string;
  triggerId?: string;
  wave?: Wave;
  /** 事件那一轮（到用户插话为止）：文字照常边写边出，回了 NO_REPLY 的那一段整段不写 */
  event?: true;
  /** 这一条还没出条目时攒着的开头：可能是 NO_REPLY，确定不是再推 */
  pending?: string;
  /** 流式脱敏器：防止跨分片吐出 Webhook 密钥 */
  redactor?: ReturnType<typeof createStreamRedactor>;
  /** 这一轮以 NO_REPLY 收尾：收到了用户消息的话，替它挂 👀 */
  silent?: boolean;
}

/** 这一轮该给它的条目，和给到哪一条（seen 存它）。 */
interface TurnInput {
  items: GroupItem[];
  seenTo?: GroupItem;
}

/** 时间线里新条目：去掉 id 和 at（由这里分配），发言人必填。 */
type NewGroupItem = NewItem & { speaker: string; forwardedFrom?: GroupItem["forwardedFrom"] };

/** 触发这一轮的消息：用户的消息，或者定时任务到点的记录。 */
export type RequestItem = Extract<GroupItem, { kind: "user" | "note" }>;

function isRequestItem(item: GroupItem | undefined): item is RequestItem {
  return item?.kind === "user" || (item?.kind === "note" && item.icon === "routine");
}

function sentFiles(item: GroupItem): string[] {
  if (item.kind === "file" && item.path) return [item.path];
  return item.kind === "image" && item.status === "done" && item.path ? [item.path] : [];
}

export interface CreateGroupInput {
  name?: unknown;
  purpose?: unknown;
  ownerId?: unknown;
  members?: unknown;
  parentId?: unknown;
  cwd?: unknown;
  replyMode?: unknown;
}

export interface UpdateGroupInput {
  name?: unknown;
  purpose?: unknown;
  ownerId?: unknown;
  members?: unknown;
  listOrder?: unknown;
  pinOrder?: unknown;
  cwd?: unknown;
  replyMode?: unknown;
  pinned?: unknown;
}

export class GroupManager {
  /** `<gid>@<aid>` → 这个成员在这个群里的排队（同一成员同时被叫两次时排队） */
  private queues = new Map<string, Promise<void>>();
  /** `<gid>@<aid>` → 正在说的这一轮 */
  private turns = new Map<string, RunningTurn>();
  /** gid → 已经用到第几号条目 */
  private counters = new Map<string, number>();
  /** gid → 停止代数：按了停止以后，排队里的回合和回复里的 @ 都不再继续 */
  private epochs = new Map<string, number>();
  /** 正在往主助手的对话送结论的话题 */
  private delivering = new Set<string>();
  /** 启动修补流式条目时写入的重启提示 id（供 router.recover 替换为带续跑语义的提示，避免重复两行）。 */
  private repairedNotes = new Map<string, string>();
  /** 群内每条直接用户消息（item.id）在记忆上报维度的唯一波次归属表（按群分桶、有界保留），防止跨波重收与 steer 双报。 */
  private memoryUserOwners = new Map<string, Map<string, Wave>>();

  constructor(private readonly runtime: HobRuntime) {
    this.repairInterrupted();
  }

  private get store() {
    return this.runtime.store;
  }

  private get bus() {
    return this.runtime.bus;
  }

  // ---------- 清单和摘要 ----------

  /** 左栏用的清单：群和话题都在里面，最近有消息的在前。 */
  list(): GroupSummary[] {
    return this.store
      .groups()
      .map((group) => this.summary(group))
      .sort((a, b) => (b.last?.at ?? b.createdAt).localeCompare(a.last?.at ?? a.createdAt));
  }

  summary(groupOrId: Group | string): GroupSummary {
    const group = typeof groupOrId === "string" ? this.group(groupOrId) : groupOrId;
    const head = this.ensureGroupHead(group.id);
    const activity = this.runtime.router.groupActivity(group.id);
    const channel = this.runtime.channels.badgeFor(groupNodeOf(group));
    return {
      ...group,
      ...(head.last ? { last: head.last } : {}),
      unread: this.unreadFromTimes(group.id, head.recentAssistantTimes),
      busy: this.busyOf(group.id),
      todos: readTodos(groupTodos(this.runtime.home, group.id)),
      ...(this.runtime.router.suggestionsFor(group.ownerId, { groupId: group.id })?.length ? { suggestions: this.runtime.router.suggestionsFor(group.ownerId, { groupId: group.id }) } : {}),
      ...(Object.keys(activity).length ? { activity } : {}),
      ...(channel ? { channel } : {}),
    };
  }

  /** 这个群下面的话题（新的在前）。 */
  topicsOf(gid: string): Group[] {
    return this.store
      .groups()
      .filter((group) => group.parentId === gid)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** 这个群下面没关的话题（新的在前）。 */
  activeTopics(gid: string): Group[] {
    return this.topicsOf(gid).filter((topic) => !topic.closedAt);
  }

  /** 正在这个群里说话、或者在这个群里有任务/转交在跑/排队/等确认的成员。 */
  private busyOf(gid: string): string[] {
    const busy = new Set(this.runtime.router.busyMembers(gid));
    for (const assistantId of this.runtime.jobs?.activeMembersForGroup(gid) ?? []) busy.add(assistantId);
    for (const delegation of this.store.delegations()) {
      if (delegation.fromGroupId === gid && (delegation.status === "running" || delegation.status === "waiting")) {
        busy.add(delegation.from);
      }
    }
    return [...busy];
  }

  /** 忙闲变了推给前端（左栏小橙点、群状态行看它）。 */
  publish(gid: string): void {
    const group = this.store.group(gid);
    if (!group) return;
    this.bus.emit({ type: "group", group: this.summary(group) });
  }

  read(gid: string): void {
    this.group(gid);
    this.store.saveGroupState(gid, { readAt: new Date().toISOString() });
    this.publish(gid);
  }

  /** 这个群还有多少条没读（延迟推送到点时用：用户已经看过就不推了）。 */
  unreadOf(gid: string): number {
    return this.unreadFromTimes(gid, this.ensureGroupHead(gid).recentAssistantTimes);
  }

  private unreadFromTimes(gid: string, times: readonly string[]): number {
    const readAt = this.store.groupState(gid).readAt;
    // 从没记过已读：从现在开始算，以前的都当读过（和助手的未读一样）
    if (!readAt) {
      this.store.saveGroupState(gid, { readAt: new Date().toISOString() });
      return 0;
    }
    let lo = 0, hi = times.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (times[mid]! <= readAt) lo = mid + 1;
      else hi = mid;
    }
    return times.length - lo;
  }

  private delegationPreview = (delegationId: string): string => {
    const delegation = this.store.delegation(delegationId);
    return delegation ? t("交给「{name}」", { name: this.nameOf(delegation.to) }) : t("转交了一件事");
  };

  private ensureGroupHead(gid: string): GroupHeadInfo {
    const timeline = this.store.groupTimeline(gid);
    const stat = timeline.stat();
    if (!stat) {
      return { size: 0, mtimeMs: 0, recentAssistantTimes: [], maxSeq: 0, hasStreaming: false };
    }
    const stored = this.store.groupState(gid).head;
    if (stored && stored.size === stat.size && stored.mtimeMs === stat.mtimeMs) {
      return stored;
    }
    const head = readGroupHeadFromTail(timeline, this.delegationPreview);
    this.store.saveGroupState(gid, { head });
    return head;
  }

  private syncGroupHead(gid: string, written?: GroupItem): void {
    const timeline = this.store.groupTimeline(gid);
    const stat = timeline.stat();
    if (!stat) return;
    const prev = this.store.groupState(gid).head;
    if (!prev || !written) {
      const head = readGroupHeadFromTail(timeline, this.delegationPreview);
      this.store.saveGroupState(gid, { head });
      return;
    }
    const seqMatch = /^g-(\d+)$/.exec(written.id);
    const seq = seqMatch ? Number(seqMatch[1]) : 0;
    const maxSeq = Math.max(prev.maxSeq, seq);
    const anyStreaming = [...this.turns.entries()].some(([key, turn]) => key.startsWith(`${gid}@`) && Boolean(turn.itemId));
    const hasStreaming = Boolean((written.kind === "assistant" && written.streaming) || anyStreaming);
    let last = prev.last;
    let recentAssistantTimes = prev.recentAssistantTimes;
    if (written.kind === "assistant" && !written.streaming && written.text.trim().length > 0) {
      // 预览用用户看得到的文字：正文里的卡片换成它的文字
      const text = replyPlainText(written.text);
      last = written.speaker === SYSTEM ? { at: written.at, text } : { at: written.at, speaker: written.speaker, text };
      if (!recentAssistantTimes.includes(written.at)) {
        recentAssistantTimes = [...recentAssistantTimes, written.at].sort().slice(-MAX_RECENT_ASSISTANT_TIMES);
      }
    } else if (written.kind === "user" || written.kind === "note") {
      last = written.speaker === SYSTEM ? { at: written.at, text: written.text } : { at: written.at, speaker: written.speaker, text: written.text };
    } else if (written.kind === "delegation") {
      const text = this.delegationPreview(written.delegationId);
      last = written.speaker === SYSTEM ? { at: written.at, text } : { at: written.at, speaker: written.speaker, text };
    }
    this.store.saveGroupState(gid, {
      head: {
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ...(last ? { last } : {}),
        recentAssistantTimes,
        maxSeq,
        hasStreaming,
      },
    });
  }

  // ---------- 建群、改群、归档 ----------

  create(input: CreateGroupInput): Group {
    // 话题是挂在群下面的群，但得先有群：建群的接口不建话题
    if (input.parentId !== undefined) throw new Error("创建群不接受 parentId：话题在群里创建（POST /api/groups/:gid/topics）。");
    const members = this.membersOf(input.members, "群里至少要有一个助手");
    const normalizedCwd = normalizeWorkspaceCwdInput(input.cwd);
    const cwd = normalizedCwd ? validateWorkspaceCwd(normalizedCwd, this.runtime.home) : undefined;
    const replyMode = this.replyModeOf(input.replyMode);
    const group: Group = {
      id: newId("g-"),
      name: this.text(input.name, "群名", 40),
      purpose: this.text(input.purpose, "职责", 200),
      ownerId: this.ownerOf(input.ownerId, members),
      members,
      ...(replyMode ? { replyMode } : {}),
      ...(cwd ? { cwd } : {}),
      createdAt: new Date().toISOString(),
    };
    this.store.saveGroup(group);
    this.note(group.id, SYSTEM, t("已创建群「{name}」", { name: group.name }), "info");
    this.publish(group.id);
    return group;
  }

  /**
   * 开一个话题：话题是挂在群下面的群，时间线、成员会话、已读都是自己的。
   * 成员、群主、负责什么取所属的群，不另存。
   */
  createTopic(gid: string, title: unknown, createdBy: string, options?: { cwd?: unknown }): Group {
    const group = this.group(gid);
    if (group.parentId) throw new Error("话题挂在群下面：话题里不能再创建话题。");
    const normalizedCwd = normalizeWorkspaceCwdInput(options?.cwd);
    const cwdLocker = lockedByParent({ kind: "group", groupId: gid }, "cwd", this.store);
    let cwd: string | undefined;
    if (cwdLocker) {
      if (normalizedCwd) throw new Error(topicCwdLockedByGroup(resolveCwd(cwdLocker, this.store).value!));
    } else if (normalizedCwd) {
      cwd = validateWorkspaceCwd(normalizedCwd, this.runtime.home);
    }
    const topic: Group = {
      id: newId("g-"),
      name: this.text(title, "话题名", 40),
      purpose: group.purpose,
      ownerId: group.ownerId,
      members: group.members,
      overrides: {},
      ...(cwd ? { cwd } : {}),
      createdAt: new Date().toISOString(),
      parentId: gid,
      createdBy,
    };
    this.store.saveGroup(topic);
    // 综合里落一张话题卡，谁开的谁就是发言人
    this.appendItem(gid, createdBy, { kind: "topic", topicId: topic.id });
    this.publish(gid);
    this.publish(topic.id);
    return this.group(topic.id);
  }

  /**
   * 把综合里的一条用户消息复制进话题：原话、附件、引用照原样，记着它从哪来。
   * 用户和群主开话题都走这里。
   */
  forwardUserItem(gid: string, topicId: string, item: GroupItem): GroupItem | undefined {
    if (item.kind === "note" && item.icon === "routine") {
      return this.appendItem(topicId, item.speaker, { kind: "note", icon: "routine", text: item.text, ...(item.routineId ? { routineId: item.routineId } : {}), ...(item.request ? { request: item.request } : {}), forwardedFrom: { groupId: gid, itemId: item.id } });
    }
    if (item.kind !== "user") return undefined;
    return this.appendItem(topicId, "user", {
      kind: "user",
      text: item.text,
      ...(item.quote ? { quote: item.quote } : {}),
      ...(item.files?.length ? { files: item.files } : {}),
      forwardedFrom: { groupId: gid, itemId: item.id },
    });
  }

  /**
   * 任意助手把一件事交给这个群：开一个话题，把交接说明作为第一条用户条目转进去，
   * 记下是谁交来的，综合里落一行。叫醒群主由调用方发（它还要结束这一轮）。
   */
  handOver(gid: string, title: unknown, by: string, original: { text: string; files: string[]; itemId?: string; cwd?: unknown; fromTopicId?: string; externalDriven?: boolean }): { topic: Group; item: GroupItem } {
    const topic = this.createTopic(gid, title, by, original.cwd !== undefined ? { cwd: original.cwd } : undefined);
    const item = this.appendItem(topic.id, "user", {
      kind: "user",
      text: original.text,
      ...(original.files.length ? { files: original.files } : {}),
      forwardedFrom: { assistantId: by, ...(original.itemId ? { itemId: original.itemId } : {}) },
    });
    this.store.saveGroup({
      ...this.group(topic.id),
      handover: {
        by,
        at: new Date().toISOString(),
        ...(original.fromTopicId ? { fromTopicId: original.fromTopicId } : {}),
        ...(original.externalDriven ? { externalDriven: true } : {}),
      },
    });
    const byName = this.nameOf(by);
    this.note(gid, by, t("{name} 已将「{topic}」交由这个群处理", { name: byName, topic: topic.name }));
    return { topic: this.group(topic.id), item };
  }

  /**
   * 往自己交给这个群的已有话题里继续转交：追加交接说明、已关闭的重新打开（不恢复定时任务），
   * 清掉上次的 result / deliveredAt 并刷新 handover.at，下次关闭话题时再次把结论送回。
   */
  handOverExisting(
    tid: string,
    by: string,
    original: { text: string; files: string[]; fromTopicId?: string; externalDriven?: boolean },
  ): { topic: Group; item: GroupItem } {
    const existing = this.topic(tid);
    const item = this.appendItem(tid, "user", {
      kind: "user",
      text: original.text,
      ...(original.files.length ? { files: original.files } : {}),
      forwardedFrom: { assistantId: by },
    });
    if (existing.closedAt) this.reopen(tid, { resumeRoutines: false });
    const live = this.group(tid);
    const prev = live.handover ?? { by, at: new Date().toISOString() };
    const { result: _result, resultFiles: _resultFiles, deliveredAt: _deliveredAt, fromTopicId: _fromTopicId, ...restHandover } = prev;
    const nowIso = new Date().toISOString();
    const at = nowIso === prev.at ? new Date(Date.now() + 1).toISOString() : nowIso;
    this.store.saveGroup({
      ...live,
      handover: {
        ...restHandover,
        by,
        at,
        ...(original.fromTopicId ? { fromTopicId: original.fromTopicId } : {}),
        ...(original.externalDriven || restHandover.externalDriven ? { externalDriven: true } : {}),
      },
    });
    this.publish(tid);
    if (live.parentId) this.publish(live.parentId);
    return { topic: this.group(tid), item };
  }

  /** 用户或助手关闭话题：写上时间和说明；用户本人没填时用固定的关闭说明。正在跑的回合和任务不停。 */
  closeByUser(tid: string, note: unknown, by: "user" | "assistant" = "user"): Group {
    const topic = this.topic(tid);
    const text = typeof note === "string" ? note.trim() : "";
    return this.closeTopic(topic, text || (by === "user" ? t("你关闭了这个话题") : ""), text, by);
  }

  /** 群主关话题：主助手交来的，要写给用户的结论。 */
  closeByOwner(tid: string, note: unknown): Group {
    const topic = this.topic(tid);
    const text = typeof note === "string" ? note.trim() : "";
    if (topic.handover && !text) {
      const from = this.nameOf(topic.handover.by);
      throw new Error(`note 不能为空：这个话题是 ${from} 交给这个群的，结论会转给 ${from}，由它告诉用户；不做了的写明原因。`);
    }
    return this.closeTopic(topic, text, text);
  }

  /** 重新打开话题：清掉关闭说明与置顶，默认恢复因关闭而暂停的定时任务（自动重开传 resumeRoutines: false 不恢复）。 */
  reopen(tid: string, options?: { resumeRoutines?: boolean }): Group {
    const topic = this.topic(tid);
    const { closedAt: _closedAt, closeNote: _closeNote, pinnedAt: _pinnedAt, ...rest } = topic;
    this.store.saveGroup(rest);
    if (options?.resumeRoutines !== false) this.runtime.routines.resumeForTopic(tid);
    this.publish(tid);
    if (topic.parentId) this.publish(topic.parentId);
    return this.group(tid);
  }

  /** 已关闭的群话题收到外部结果时自动重开（不恢复定时任务），并在时间线落一行说明。 */
  reopenForResult(tid: string, noteText: string): boolean {
    const topic = this.store.group(tid);
    if (!topic || !topic.parentId || !topic.closedAt) return false;
    this.reopen(tid, { resumeRoutines: false });
    this.note(tid, SYSTEM, noteText, "info");
    this.publish(tid);
    this.publish(topic.parentId);
    return true;
  }

  private closeTopic(topic: Group, note: unknown, conclusion: string, by: "user" | "assistant" = "user"): Group {
    const text = typeof note === "string" ? note.trim() : "";
    const { pinnedAt: _pinnedAt, ...base } = topic;
    const next: Group = { ...base, closedAt: new Date().toISOString(), ...(text ? { closeNote: text } : {}) };
    // 上一句结论还在时，这次没给说明就把它清掉，免得卡片上留着旧话
    if (!text && next.closeNote) delete next.closeNote;
    // 把结论和当时已经交付的文件一起存下来，补送时仍用这一次关闭的内容。
    if (topic.handover && !topic.handover.result) {
      const host = topic.parentId ? this.store.group(topic.parentId) : undefined;
      const groupName = host?.name ?? topic.parentId ?? "";
      const jobs = this.store.jobs().filter((job) => job.groupId === topic.id).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      const rows = jobs.map((job) => `${job.assistantName ?? job.assistantId}「${job.title}」${JOB_STATE[job.status]}`);
      const result = conclusion
        ? `交给群「${groupName}」的话题「${topic.name}」关了。结论：${conclusion}`
        : `交给群「${groupName}」的话题「${topic.name}」被${by === "user" ? "用户" : "助手"}关了，没有写结论。`;
      const files = filterSafeFiles(
        [...this.store.groupItems(topic.id).flatMap(sentFiles), ...jobs.filter((job) => job.status === "done").flatMap((job) => job.files ?? [])],
        this.runtime.home,
      );
      next.handover = {
        ...topic.handover,
        result: rows.length ? `${result}\n话题里的任务：${rows.join("；")}` : result,
        ...(files.length ? { resultFiles: files } : {}),
      };
    }
    this.store.saveGroup(next);
    this.runtime.routines.pauseForTopic(topic.id);
    // 关了这个话题就没人再管它的待办了：没做完的直接清掉，不再写进时间线
    const left = readTodos(groupTodos(this.runtime.home, topic.id));
    if (left.length) clearTodos(groupTodos(this.runtime.home, topic.id));
    if (next.handover?.result && !next.handover.deliveredAt) this.deliverHandover(topic.id);
    this.publish(topic.id);
    if (topic.parentId) this.publish(topic.parentId);
    return this.group(topic.id);
  }

  /** 把话题的结论送进主助手的对话；送到了记下 deliveredAt。会话条目是去重依据。 */
  private deliverHandover(tid: string): void {
    const topic = this.store.group(tid);
    const handover = topic?.handover;
    const result = handover?.result;
    if (!handover || !result || handover.deliveredAt || this.delivering.has(tid)) return;
    this.delivering.add(tid);
    const targetPlace = handover.fromTopicId ? { topicId: handover.fromTopicId } : undefined;
    const resultFiles = filterSafeFiles(handover.resultFiles, this.runtime.home);
    const handoverPromise = handover.externalDriven
      ? this.runtime.router.handoverResult(handover.by, tid, result, targetPlace, handover.at, resultFiles.length ? resultFiles : undefined, true)
      : this.runtime.router.handoverResult(handover.by, tid, result, targetPlace, handover.at, resultFiles.length ? resultFiles : undefined);
    void handoverPromise.then((received) => {
      if (!received) {
        console.error(`话题的结论投递未完成（topic=${tid}, by=${handover.by}），保留待投递状态`);
        return;
      }
      const current = this.store.group(tid);
      if (!current?.handover || current.handover.deliveredAt || current.handover.result !== result) return;
      this.store.saveGroup({ ...current, handover: { ...current.handover, deliveredAt: new Date().toISOString() } });
      this.runtime.delegations.topicEnded(tid, result, { files: resultFiles });
    }).catch((error) => console.error("话题的结论没送到：", error)).finally(() => this.delivering.delete(tid));
  }

  /** 进程重启：记下了结论、还没送到主助手的，补送一次。 */
  recoverHandovers(): void {
    for (const group of this.store.groups()) {
      if (group.parentId && group.handover?.result && !group.handover.deliveredAt) this.deliverHandover(group.id);
    }
  }

  /** 话题不再依赖工作方式字段。旧群文件里的 workflow 由存储层原样保留。 */
  update(gid: string, patch: UpdateGroupInput): Group {
    const group = this.group(gid);
    const currentCwd = resolveCwd(groupNodeOf(group), this.store).value;
    if (isWorkspaceCwdChanged(patch.cwd, currentCwd)) throw new Error(CWD_IMMUTABLE);
    if (group.parentId) {
      return this.updateTopic(group, patch);
    }
    if (patch.pinned !== undefined && typeof patch.pinned !== "boolean") throw new Error("置顶状态无效");
    const members = patch.members === undefined ? group.members : this.membersOf(patch.members, "群里至少要留一个成员");
    const ownerId = patch.ownerId === undefined ? group.ownerId : this.ownerOf(patch.ownerId, members);
    if (!members.includes(ownerId)) throw new Error("群主必须是成员之一");
    const replyMode = this.replyModeOf(patch.replyMode);
    const next: Group = {
      ...group,
      members,
      ownerId,
      ...(patch.name !== undefined ? { name: this.text(patch.name, "群名", 40) } : {}),
      ...(patch.purpose !== undefined ? { purpose: this.text(patch.purpose, "职责", 200) } : {}),
      ...(replyMode !== undefined ? { replyMode } : {}),
      ...(typeof patch.listOrder === "number" && Number.isFinite(patch.listOrder) ? { listOrder: Math.max(0, Math.round(patch.listOrder)) } : {}),
      ...(typeof patch.pinOrder === "number" && Number.isFinite(patch.pinOrder) ? { pinOrder: Math.max(0, Math.round(patch.pinOrder)) } : {}),
      ...(patch.pinned === true ? { pinnedAt: group.pinnedAt ?? new Date().toISOString() } : {}),
    };
    if (patch.pinned === false) delete next.pinnedAt;
    if (group.memberModels) next.memberModels = Object.fromEntries(Object.entries(group.memberModels).filter(([id]) => members.includes(id)));
    this.store.saveGroup(next);
    for (const routine of this.store.routines()) {
      const destination = routine.groupId ? this.store.group(routine.groupId) : undefined;
      if (!destination || (destination.parentId ?? destination.id) !== gid || routine.assistantId === ownerId) continue;
      this.runtime.routines.transfer(routine, ownerId);
    }
    const removed = group.members.filter((id) => !members.includes(id));
    const topics = this.topicsOf(gid);
    const topicIds = topics.map((topic) => topic.id);
    if (removed.length) {
      for (const topic of topics) {
        const memberModels = topic.overrides?.memberModels;
        if (!memberModels) continue;
        const clear: Record<string, null> = {};
        for (const id of removed) {
          if (id in memberModels) clear[id] = null;
        }
        if (Object.keys(clear).length) {
          patchOverrides(this.store.groupTopicConfigHost(topic.id), { memberModels: clear });
        }
      }
    }
    // 被移出的成员在各话题里的会话也跟着放掉
    for (const id of removed) this.forgetMemberSessions([gid, ...topicIds], id);
    // 换了群主：两边重开会话，群主工具和提示词才跟着换
    if (ownerId !== group.ownerId) for (const id of [group.ownerId, ownerId]) this.forgetMemberSessions([gid, ...topicIds], id);
    this.publish(gid);
    for (const topic of topics) this.publish(topic.id);
    return next;
  }

  /** 保存群或话题的成员默认模型覆盖：话题写进 overrides.models.default，群写进 group.models.default。 */
  async updateModels(gid: string, patch: unknown): Promise<Group> {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("模型设置无效");
    const body = patch as Record<string, unknown>;
    if (!("default" in body) || "conversation" in body || "work" in body) throw new Error("模型设置无效");
    await this.runtime.models.get();
    const selected = this.group(gid);
    const parsed = this.parseModelInput(body.default);
    if (selected.parentId) {
      patchOverrides(this.store.groupTopicConfigHost(selected.id), {
        models: { default: parsed, conversation: null, work: null },
      });
      for (const id of selected.members) this.runtime.router.releaseGroupMemberSessions(id, [selected.id]);
      this.publish(selected.id);
      return this.group(selected.id);
    }
    const next = { ...selected };
    if (parsed) next.models = { default: parsed };
    else delete next.models;
    this.store.saveGroup(next);
    const ids = [selected.id, ...this.topicsOf(selected.id).map((topic) => topic.id)];
    for (const id of selected.members) this.runtime.router.releaseGroupMemberSessions(id, ids);
    for (const id of ids) this.publish(id);
    return this.group(selected.id);
  }

  /** 保存一个成员在群或话题的模型覆盖：话题写进 overrides.memberModels，群写进 group.memberModels。 */
  async updateMemberModels(gid: string, assistantId: string, patch: Record<string, unknown>): Promise<Group> {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("模型设置无效");
    if (!("model" in patch) || "conversation" in patch || "work" in patch) throw new Error("模型设置无效");
    await this.runtime.models.get();
    const selected = this.group(gid);
    if (!selected.members.includes(assistantId)) throw new Error("助手不是这个群的成员");
    const parsed = this.parseModelInput(patch.model);
    if (selected.parentId) {
      patchOverrides(this.store.groupTopicConfigHost(selected.id), {
        memberModels: { [assistantId]: parsed ? { model: parsed } : null },
      });
      this.runtime.router.releaseGroupMemberSessions(assistantId, [selected.id]);
      this.publish(selected.id);
      return this.group(selected.id);
    }
    const memberModels = { ...selected.memberModels };
    if (parsed) memberModels[assistantId] = { model: parsed };
    else delete memberModels[assistantId];
    const next = { ...selected, memberModels };
    this.store.saveGroup(next);
    this.runtime.router.releaseGroupMemberSessions(assistantId, [selected.id, ...this.topicsOf(selected.id).map((topic) => topic.id)]);
    this.publish(selected.id);
    for (const topic of this.topicsOf(selected.id)) this.publish(topic.id);
    return this.group(selected.id);
  }

  private parseModelInput(raw: unknown): ModelPick | null {
    if (raw === null) return null;
    const checked = checkAssistantModels({ models: { work: raw } as never }, this.runtime.settings.settings.models.roster, this.runtime.models).models?.work;
    if (!checked) throw new Error("模型设置无效");
    return checked;
  }

  /** 话题只能改名、回应方式、覆盖层模型和置顶：成员、群主、负责什么跟着所属的群。 */
  private updateTopic(topic: Group, patch: UpdateGroupInput): Group {
    const currentCwd = resolveCwd(groupNodeOf(topic), this.store).value;
    if (isWorkspaceCwdChanged(patch.cwd, currentCwd)) throw new Error(CWD_IMMUTABLE);
    if (patch.members !== undefined || patch.ownerId !== undefined || patch.purpose !== undefined) {
      throw new Error("话题的成员、群主与职责随所属的群，请在群设置中修改。");
    }
    if (patch.pinned !== undefined && typeof patch.pinned !== "boolean") {
      throw new Error("置顶状态无效");
    }
    if (patch.pinned === true && topic.closedAt) {
      throw new Error("已关闭的话题不能置顶，请先重新打开。");
    }
    const name = patch.name !== undefined ? this.text(patch.name, "话题名", 40) : undefined;
    const replyMode = patch.replyMode === null ? null : this.replyModeOf(patch.replyMode);
    if (replyMode !== undefined) {
      patchOverrides(this.store.groupTopicConfigHost(topic.id), { replyMode });
    }
    if (name !== undefined || patch.pinned !== undefined) {
      const cur = this.group(topic.id);
      const { pinnedAt: curPinnedAt, ...withoutPinned } = cur;
      const next: Group = {
        ...(patch.pinned === false ? withoutPinned : cur),
        ...(name !== undefined ? { name } : {}),
        ...(patch.pinned === true ? { pinnedAt: curPinnedAt ?? new Date().toISOString() } : {}),
      };
      this.store.saveGroup(next);
    }
    this.publish(topic.id);
    if (topic.parentId) this.publish(topic.parentId);
    return this.group(topic.id);
  }

  private forgetMemberSessions(groupIds: string[], assistantId: string): void {
    for (const gid of groupIds) this.runtime.router.forgetSession(assistantId, { groupId: gid });
  }

  /** 结束这个群：先停下正在说话的成员，整个群目录连同各话题一起搬进 archive/groups/。 */
  async archive(gid: string): Promise<void> {
    const group = this.group(gid);
    if (group.parentId) throw new Error("话题用关闭，不用归档");
    const topics = this.topicsOf(gid);
    await this.stop(gid, group);
    for (const topic of topics) await this.stop(topic.id, topic);
    this.runtime.router.forgetGroup(gid);
    for (const topic of topics) this.runtime.router.forgetGroup(topic.id);
    for (const routine of this.store.routines()) {
      const target = routine.groupId ? this.store.group(routine.groupId) : undefined;
      if (target && (target.parentId ?? target.id) === gid && routine.active) this.runtime.routines.update(routine.id, { active: false });
    }
    // 在这个群和它的话题里建的应用归回各助手的主对话，照常运行
    this.runtime.apps.leaveGroup([gid, ...topics.map((topic) => topic.id)]);
    this.runtime.channels.unbindGroup(gid, topics.map((topic) => topic.id));
    this.store.archiveGroup(gid, `${gid}-${new Date().toISOString().replace(/[:.]/g, "-")}`, topics.map((topic) => topic.id));
    this.runtime.routines.reload();
    for (const id of [gid, ...topics.map((topic) => topic.id)]) {
      this.counters.delete(id);
      this.epochs.delete(id);
      this.memoryUserOwners.delete(id);
    }
    this.bus.emit({ type: "group_removed", id: gid });
    for (const topic of topics) this.bus.emit({ type: "group_removed", id: topic.id });
  }

  /** 助手归档了：从它所在的群里移出；它是群主就换剩下的第一个成员；群里没人了就把群一起归档。 */
  async assistantArchived(assistantId: string): Promise<void> {
    for (const group of this.store.groups()) {
      // 话题的成员跟着所属的群：群处理完，话题跟着变
      if (group.parentId) continue;
      if (!group.members.includes(assistantId)) continue;
      const members = group.members.filter((id) => id !== assistantId);
      if (!members.length) {
        await this.archive(group.id);
        continue;
      }
      const ownerId = group.ownerId === assistantId ? members[0]! : group.ownerId;
      this.update(group.id, { members, ownerId });
      this.forgetMemberSessions([group.id, ...this.topicsOf(group.id).map((topic) => topic.id)], assistantId);
      this.note(group.id, SYSTEM, t("「{name}」已归档，并移出此群", { name: this.nameOf(assistantId) }), "info");
      this.publish(group.id);
      for (const topic of this.topicsOf(group.id)) this.publish(topic.id);
    }
  }

  private topic(id: string): Group {
    const group = this.group(id);
    if (!group.parentId) throw new Error("关闭和重新打开仅适用于话题；群请使用归档。");
    return group;
  }

  private text(value: unknown, label: string, max: number): string {
    if (typeof value !== "string" || !value.trim()) throw new Error(`${label}不能为空`);
    const text = value.trim();
    if ([...text].length > max) throw new Error(`${label}最多 ${max} 字`);
    return text;
  }

  /** members 里至少要有一个助手；空了就抛 tooFew（建群和改群的说法不一样）。 */
  private membersOf(value: unknown, tooFew: string): string[] {
    if (!Array.isArray(value) || value.some((id) => typeof id !== "string" || !id)) throw new Error("成员必须是助手 ID 的列表");
    const ids = [...new Set(value as string[])];
    if (!ids.length) throw new Error(tooFew);
    for (const id of ids) {
      if (!this.store.assistant(id)) throw new Error(`助手不存在或已归档：${id}`);
    }
    return ids;
  }

  private ownerOf(value: unknown, members: string[]): string {
    if (value === undefined) throw new Error("群主不能为空");
    if (typeof value !== "string" || !value) throw new Error("群主须填写助手 ID");
    if (!members.includes(value)) throw new Error("群主必须是成员之一");
    return value;
  }

  private replyModeOf(value: unknown): GroupReplyMode | undefined {
    if (value === undefined) return undefined;
    if (value === "owner" || value === "all") return value;
    throw new Error(`回应方式只能填 owner 或 all，收到「${String(value)}」`);
  }

  // ---------- 群里的消息 ----------

  /** 用户在群里说话：写一条 user 条目，算出轮到谁，给每个人开一轮。话题关了就不收，等重新打开。 */
  async send(gid: string, body: SendMessageBody): Promise<GroupItem> {
    const group = this.group(gid);
    if (group.closedAt) throw new Error(TOPIC_CLOSED);
    const explicit = this.explicitTargetsOf(group, body.text, body.quote);
    const targets = explicit.length ? explicit : [group.ownerId];
    const allReply = !explicit.length && resolveReplyMode(groupNodeOf(group), this.store).value === "all";
    const recipients = allReply ? group.members : targets;
    for (const id of recipients) this.runtime.router.cancelPendingResume(id, { groupId: gid });
    // 被用户重新叫到的成员可以按新消息继续处理；其他成员仍在等自己问题卡的答复。
    for (const id of recipients) this.runtime.router.expirePendingApprovals(id, { groupId: gid });
    this.runtime.router.clearSuggestions(group.ownerId, { groupId: gid });
    const item = this.append(gid, {
      kind: "user",
      speaker: "user",
      text: body.text,
      ...(body.quote ? { quote: body.quote } : {}),
      ...(body.files?.length ? { files: body.files } : {}),
      ...(body.via ? { via: body.via } : {}),
    });
    this.bus.emit({ type: "group-item", groupId: gid, item });
    this.publish(gid);
    const epoch = this.epochs.get(gid) ?? 0;
    const skipHandoverOwnerNotify = allReply || (explicit.length > 0 && !explicit.includes(group.ownerId));
    const wave: Wave = {
      turns: 0,
      stopped: false,
      pending: 0,
      epoch,
      userInitiated: true,
      bypassBusy: true,
      memoryStartSeq: this.itemSeq(item.id),
      memoryUserItems: [],
      memoryReplies: [],
      ...(skipHandoverOwnerNotify ? { skipHandoverOwnerNotify: true } : {}),
      ...(allReply
        ? { allReply: { triggerId: item.id, epoch, participated: new Set<string>() } }
        : {}),
    };
    this.claimMemoryUserItem(gid, item.id, body.text, wave);
    for (const id of targets) void this.callTurn(gid, group, id, wave, item.id);
    return item;
  }

  /** 停掉这个群里所有成员正在进行的回合（不停任务）；排队里的回合也不再生效。 */
  async stop(gid: string, group?: Group): Promise<void> {
    const target = group ?? this.group(gid);
    this.runtime.router.clearSuggestions(target.ownerId, { groupId: gid });
    this.epochs.set(gid, (this.epochs.get(gid) ?? 0) + 1);
    await Promise.all(target.members.map((id) => this.runtime.router.stop(id, { groupId: gid })));
  }

  /** 用户的消息明确点名了谁：@ 了谁、引用谁的消息就是谁。 */
  private explicitTargetsOf(group: Group, text: string, quote?: { itemId: string; text: string }): string[] {
    const out = this.mentions(text, group);
    if (quote) {
      const quoted = this.store.groupItems(group.id).find((item) => item.id === quote.itemId);
      const speaker = quoted?.speaker;
      if (speaker && speaker !== "user" && speaker !== SYSTEM && group.members.includes(speaker) && !out.includes(speaker)) out.push(speaker);
    }
    return out;
  }

  /** 一条用户消息直接发给哪些成员：@ 了或引用了谁就是谁；都没有时按回应方式取全员或群主。 */
  private recipientsOf(group: Group, text: string, quote?: { itemId: string; text: string }): string[] {
    const explicit = this.explicitTargetsOf(group, text, quote);
    if (explicit.length) return explicit;
    return resolveReplyMode(groupNodeOf(group), this.store).value === "all" ? group.members : [group.ownerId];
  }

  /** 用户的消息轮到谁：@ 了谁、引用谁的消息就是谁；都没有就轮到群主。 */
  targetsOf(group: Group, text: string, quote?: { itemId: string; text: string }): string[] {
    const out = this.explicitTargetsOf(group, text, quote);
    return out.length ? out : [group.ownerId];
  }

  /** @ 名字：按成员名字精确匹配，长名字优先，忽略代码块、链接地址与邮箱里的 @。 */
  private mentions(text: string, group: Group, exclude?: string): string[] {
    const members = group.members
      .filter((id) => id !== exclude)
      .map((id) => ({ id, name: this.nameOf(id) }))
      .filter((member) => member.name);
    return extractMentions(text, members);
  }

  /** 给一个成员排一轮：同一成员同时被叫两次时排队，第二次的输入包含第一次之后的新条目。 */
  private schedule(
    gid: string,
    assistantId: string,
    wave: Wave,
    triggerId: string,
    event?: EventText,
    workDone = true,
    allReplyTurn = false,
    eventFiles?: string[],
    delivery?: { id: string; onDelivered?: () => void },
  ): Promise<void> {
    const key = `${gid}@${assistantId}`;
    const epoch = this.epochs.get(gid) ?? 0;
    wave.pending += 1;
    const previous = this.queues.get(key) ?? Promise.resolve();
    const next = previous
      .then(() => this.runTurn(gid, assistantId, wave, epoch, triggerId, event, workDone, allReplyTurn, eventFiles, delivery))
      .catch(() => undefined)
      .finally(() => {
        wave.pending = Math.max(0, wave.pending - 1);
        this.advanceWave(gid, wave);
      });
    this.queues.set(key, next);
    void next.then(() => {
      if (this.queues.get(key) === next) this.queues.delete(key);
    });
    return next;
  }

  /** 该话题是否仍处于主助手委托办理、尚未关闭交付结论的状态。 */
  private isHandoverPending(group: Group | undefined): boolean {
    return Boolean(group?.parentId && group.handover && (!group.handover.result || !group.handover.deliveredAt));
  }

  /** 整波接力真正停下来后，统一判定并发送本波最终推送（含下游全 NO_REPLY 时的兜底）。 */
  private flushWavePush(gid: string, wave: Wave): void {
    if (wave.suppressedByAction || !wave.lastPushable) return;
    const candidate = wave.lastPushable;
    wave.lastPushable = undefined;
    // 主助手委托群办的话题未关闭/未交付前，不推群内纯文字沟通（用户亲自发言/插话/答卡片例外）
    if ((candidate.handoverPending || this.isHandoverPending(this.store.group(gid))) && !candidate.userInitiated) return;
    // 后台回流轮次在当前话题仍有其他在跑/排队/等待中的任务时，不推中间进度播报
    if (!candidate.bypassBusy && this.runtime.router.hasPendingWork(candidate.assistantId, { groupId: gid })) return;
    pushAssistantTurnEnd(
      { push: this.runtime.push, store: this.store, unread: (_id, place) => (place?.groupId ? this.unreadOf(place.groupId) : 0) },
      { assistantId: candidate.assistantId, place: { groupId: gid }, text: candidate.text },
    );
  }

  /**
   * 这一串里正在跑的回合都结束时收尾：
   * 全员回应的波次还有没轮到的成员，就按成员列表顺序排上下一个（前一个跑完才轮到下一个）；
   * 全部跑完后再统一决定本波推送，并生成推荐提问。
   */
  private advanceWave(gid: string, wave: Wave): void {
    if (wave.pending > 0) return;
    if (!wave.stopped && wave.allReply && (this.epochs.get(gid) ?? 0) === wave.allReply.epoch) {
      const group = this.store.group(gid);
      if (group && resolveReplyMode(groupNodeOf(group), this.store).value === "all") {
        const nextMember = group.members.find((id) => !wave.allReply!.participated.has(id));
        if (nextMember) {
          void this.schedule(gid, nextMember, wave, wave.allReply.triggerId, undefined, false, true);
          return;
        }
      }
    }
    if (!wave.stopped && wave.handoverReviewEpoch === (this.epochs.get(gid) ?? 0)) {
      delete wave.handoverReviewEpoch;
      const group = this.store.group(gid);
      if (group) {
        void this.schedule(gid, group.ownerId, wave, "", reviewHandover);
        return;
      }
    }
    if (!wave.handedToWrapUp && (this.epochs.get(gid) ?? 0) === wave.epoch) {
      this.flushWavePush(gid, wave);
      this.reportWaveTurnEnd(gid, wave);
    }
    if (wave.finalSpeaker && !wave.stopped && wave.userInitiated) void this.runtime.router.generateSuggestionsFor(wave.finalSpeaker, { groupId: gid });
  }

  private itemSeq(id: string): number {
    const match = /^g-(\d+)$/.exec(id);
    return match ? Number(match[1]) : 0;
  }

  private lastTimelineSeq(gid: string): number {
    let max = 0;
    for (const item of this.store.groupItems(gid)) {
      const seq = this.itemSeq(item.id);
      if (seq > max) max = seq;
    }
    return max;
  }

  private groupMemoryOwners(gid: string): Map<string, Wave> {
    let map = this.memoryUserOwners.get(gid);
    if (!map) {
      map = new Map();
      this.memoryUserOwners.set(gid, map);
    }
    return map;
  }

  private isWaveActiveOrReported(wave: Wave): boolean {
    return wave.pending > 0 || wave.turns > 0 || Boolean(wave.memoryReported);
  }

  /** 将用户消息归属给 wave（允许从尚未排队的空壳 wave 转移，严禁从已活跃或已上报 wave 抢走，保证每条消息至多上报一次）。 */
  private claimMemoryUserItem(gid: string, itemId: string, rawText: string, wave: Wave, allowTransfer = false): boolean {
    const owners = this.groupMemoryOwners(gid);
    const existing = owners.get(itemId);
    if (existing === wave) {
      return true;
    }
    if (existing) {
      if (!allowTransfer || this.isWaveActiveOrReported(existing)) return false;
      if (existing.memoryUserItems) {
        const idx = existing.memoryUserItems.findIndex((entry) => entry.id === itemId);
        if (idx >= 0) existing.memoryUserItems.splice(idx, 1);
      }
    }
    owners.set(itemId, wave);
    // 有界清理旧条目，避免长运行进程内存增长
    while (owners.size > 500) {
      const oldest = owners.keys().next().value;
      if (!oldest) break;
      owners.delete(oldest);
    }
    const clean = rawText.trim();
    if (clean) {
      wave.memoryUserItems ??= [];
      if (!wave.memoryUserItems.some((entry) => entry.id === itemId)) {
        wave.memoryUserItems.push({ id: itemId, text: clean });
      }
    }
    return true;
  }

  /** 达 MAX_WAVE_TURNS 移交 wrapWave 时同步迁移所有权，确保整波仅由 wrapWave 收尾单次上报。 */
  private transferMemoryWaveOwners(gid: string, from: Wave, to: Wave): void {
    const owners = this.memoryUserOwners.get(gid);
    if (!owners) return;
    for (const [itemId, owner] of owners) {
      if (owner === from) owners.set(itemId, to);
    }
  }

  /** 过滤出属于当前 wave 的直接用户消息（严格排除前 N 波已归属或早于本波起始序号的历史旧消息）。 */
  private waveDirectUserItems(gid: string, wave: Wave, items: readonly GroupItem[]): Array<Extract<GroupItem, { kind: "user" }>> {
    const owners = this.memoryUserOwners.get(gid);
    const result: Array<Extract<GroupItem, { kind: "user" }>> = [];
    for (const entry of items) {
      if (entry.kind !== "user" || entry.forwardedFrom) continue;
      const owner = owners?.get(entry.id);
      if (owner === wave) {
        result.push(entry);
        continue;
      }
      if (owner !== undefined) continue;
      // 兜底：若条目未登记归属（如重启边界），仅允许不早于本波起始序号的消息归入本波
      if (wave.memoryStartSeq !== undefined && this.itemSeq(entry.id) >= wave.memoryStartSeq) {
        if (this.claimMemoryUserItem(gid, entry.id, entry.text, wave)) {
          result.push(entry);
        }
      }
    }
    return result;
  }

  /** 群聊整波收尾时按群/群话题 sessionId 单次合并上报记忆回合（chatType: "group"）。 */
  private reportWaveTurnEnd(gid: string, wave: Wave): void {
    if (wave.memoryReported) return;
    wave.memoryReported = true;
    // 区分“用户主动 stop（epoch 递增）”与“达 MAX_WAVE_TURNS 移交 wrapWave（wave.stopped 仅禁继续 @ 接力）”
    if (!wave.userInitiated || wave.handedToWrapUp || (this.epochs.get(gid) ?? 0) !== wave.epoch) return;
    const user = (wave.memoryUserItems ?? []).map((entry) => entry.text).join("\n").trim();
    const reply = (wave.memoryReplies ?? [])
      .map((entry) => `${entry.speaker}：${entry.text}`)
      .join("\n\n")
      .trim();
    if (!user || !reply) return;
    const group = this.store.group(gid);
    const sessionId = group?.parentId ? `hob:gtopic:${group.parentId}:${group.id}` : `hob:group:${gid}`;
    const boundCwd = group ? resolveCwd(groupNodeOf(group), this.store).value : undefined;
    void this.runtime.memory.onTurnEnd(
      {
        sessionId,
        place: { groupId: gid },
        role: "group",
        assistantId: wave.finalSpeaker ?? group?.ownerId ?? "hob",
        ...(boundCwd ? { boundCwd } : {}),
        chatType: "group",
      },
      { user, reply },
    );
  }

  /**
   * 用户叫到一个成员：它正在这个群里说一轮，就把新条目用 steer 插进那一轮，不另排一轮；
   * 会话刚好跑完（没在流式）就照原来的路子排队。
   */
  private async callTurn(gid: string, group: Group, assistantId: string, wave: Wave, triggerId: string): Promise<void> {
    const input = this.turns.has(`${gid}@${assistantId}`) ? this.windowFor(group, assistantId, triggerId) : undefined;
    if (input) {
      const text = this.inputText(assistantId, group, input);
      // 会话刚好收掉（不在流式、或者 abort 了）：照原来的路子排队，话不会丢
      const destination = this.runtime.channels.destinationOf(groupNodeOf(group), input.items.findLast((item) => item.kind === "user")?.via);
      const received = () => {
        this.markSeen(gid, assistantId, input.seenTo);
        // 插进的是事件那一轮：从用户这条起是回用户的话（和单聊一致）
        const turn = this.turns.get(`${gid}@${assistantId}`);
        if (turn) turn.destination = destination;
        if (turn?.event) delete turn.event;
        if (turn?.wave) {
          turn.wave.userInitiated = true;
          for (const entry of input.items) {
            if (entry.kind !== "user" || entry.forwardedFrom) continue;
            // 仅在原波次（wave）无活跃/已上报任务时接管归属；若 wave2 已另行排给其他空闲成员，避免 wave1 与 wave2 双报同一条消息
            this.claimMemoryUserItem(gid, entry.id, entry.text, turn.wave, true);
          }
        }
      };
      if (await this.runtime.router.steerMember(gid, assistantId, text, this.inputFiles(input), received).catch(() => false)) {
        if (wave.allReply) {
          wave.allReply.participated.add(assistantId);
          const running = this.queues.get(`${gid}@${assistantId}`) ?? Promise.resolve();
          wave.pending += 1;
          void running.finally(() => {
            wave.pending = Math.max(0, wave.pending - 1);
            this.advanceWave(gid, wave);
          });
        }
        return;
      }
    }
    await this.schedule(gid, assistantId, wave, triggerId);
  }

  /**
   * 任务结果、审批答案这类事件送进这个成员在群里的会话：和用户叫到它一样排进它的队列、
   * 开一轮（不然流式的文字没有归属，会被丢掉），它说的话照常进时间线。
   * 一个事件算新的一串回合（新的 Wave）。
   */
  async deliverEvent(
    gid: string,
    assistantId: string,
    text: EventText,
    triggerId = "",
    workDoneOrOptions: boolean | DeliverEventOptions = true,
  ): Promise<void> {
    const group = this.group(gid);
    if (!group.members.includes(assistantId)) return;
    const options = typeof workDoneOrOptions === "boolean" ? { workDone: workDoneOrOptions } : workDoneOrOptions;
    const workDone = options.workDone ?? true;
    const userInitiated = Boolean(options.userInitiated);
    const externalDriven = Boolean(options.externalDriven);
    const bypassBusy = Boolean(options.bypassBusy || userInitiated);
    const wave: Wave = {
      turns: 0,
      stopped: false,
      pending: 0,
      epoch: this.epochs.get(gid) ?? 0,
      userInitiated,
      ...(externalDriven ? { externalDriven: true } : {}),
      bypassBusy,
      memoryStartSeq: this.lastTimelineSeq(gid) + 1,
      memoryUserItems: [],
      memoryReplies: [],
      ...(options.topicHandoffChain?.length ? { topicHandoffChain: [...options.topicHandoffChain] } : {}),
    };
    const delivery = options.deliveryId ? { id: options.deliveryId, ...(options.onDelivered ? { onDelivered: options.onDelivered } : {}) } : undefined;
    await this.schedule(gid, assistantId, wave, triggerId, text, workDone, false, options.files, delivery);
  }

  /**
   * 这一轮是谁叫到它的：用户的消息、别的成员的回复，或者一个事件（事件没有触发条目）。
   * 开话题时用它取「叫到群主的那条用户消息」。
   */
  triggerOf(gid: string, assistantId: string): GroupItem | undefined {
    const id = this.turns.get(`${gid}@${assistantId}`)?.triggerId;
    return id ? this.store.groupItems(gid).find((item) => item.id === id) : undefined;
  }

  /**
   * 这一轮的来由：触发这一轮的条目是用户消息或定时到点记录，就是它；
   * 否则取时间线上最近的一条用户消息或定时到点记录（开话题时转过去的话都照这个取）。
   */
  requestItem(gid: string, assistantId: string): RequestItem | undefined {
    const trigger = this.triggerOf(gid, assistantId);
    if (isRequestItem(trigger)) return trigger;
    return this.timeline(gid).findLast(isRequestItem);
  }

  private async runTurn(
    gid: string,
    assistantId: string,
    wave: Wave,
    epoch: number,
    triggerId: string,
    event?: EventText,
    workDone = true,
    allReplyTurn = false,
    eventFiles?: string[],
    delivery?: { id: string; onDelivered?: () => void },
  ): Promise<void> {
    const group = this.store.group(gid);
    if (!group || !group.members.includes(assistantId)) return;
    if (delivery?.id && this.runtime.router.hasDeliveredEvent(assistantId, { groupId: gid }, delivery.id)) {
      delivery.onDelivered?.();
      return;
    }
    if (event === reviewHandover && (group.ownerId !== assistantId || group.closedAt || !group.handover || group.handover.result || todosBusy(this.runtime, assistantId, { groupId: gid }))) return;
    // 用户按了停止：这一轮不再开始
    if ((this.epochs.get(gid) ?? 0) !== epoch) return;
    wave.allReply?.participated.add(assistantId);
    // 一条用户消息引出的 @ 接力回合太多：停下，不再按 @ 叫人；全员依次轮到的回合每人最多一次，不受此上限截断
    if (!allReplyTurn && wave.turns >= MAX_WAVE_TURNS) {
      if (!wave.stopped) {
        wave.stopped = true;
        wave.handedToWrapUp = true;
        this.note(gid, SYSTEM, RELAY_NOTE, "info");
        // 群主在群里收尾：只给它这一轮，它再 @ 人也不接着转，免得停了又起；继承本波用户原话与成员回复，收尾时单次上报 turn.end
        const wrapWave: Wave = {
          turns: MAX_WAVE_TURNS - 1,
          stopped: true,
          pending: 0,
          epoch: wave.epoch,
          userInitiated: wave.userInitiated,
          ...(wave.externalDriven ? { externalDriven: true } : {}),
          bypassBusy: wave.bypassBusy,
          ...(wave.memoryStartSeq !== undefined ? { memoryStartSeq: wave.memoryStartSeq } : {}),
          memoryUserItems: wave.memoryUserItems ?? [],
          memoryReplies: wave.memoryReplies ?? [],
        };
        this.transferMemoryWaveOwners(gid, wave, wrapWave);
        void this.schedule(gid, group.ownerId, wrapWave, "", `${RELAY_NOTE}：一条消息引出的助手回复已经超过 ${MAX_WAVE_TURNS} 轮，后面的 @ 不再转给下一个成员。需要的话，把结论整理一下再发一条。`)
          .catch(() => undefined);
      }
      return;
    }
    // 排到的这一轮已经没有新东西给它（前面那一轮已经带上了）：不跑，不调模型
    const input = this.windowFor(group, assistantId, event === undefined ? triggerId : "");
    if ((event === undefined || event === reviewHandover) && !input) return;
    const reviewing = group.handover && !group.closedAt && !group.handover.result;
    if (reviewing && assistantId === group.ownerId) delete wave.handoverReviewEpoch;
    if (!allReplyTurn) wave.turns += 1;
    const handoverPendingAtStart = this.isHandoverPending(group);
    // 排队期间用户若亲自发了消息（非助手转发的交接说明），本轮即带上了用户发言，视为用户主动触发
    const hasDirectUserMessage = Boolean(input?.items.some((item) => item.kind === "user" && !item.forwardedFrom));
    const triggerItem = triggerId ? this.store.groupItems(gid).find((item) => item.id === triggerId) : undefined;
    // 只有这一轮确实是用户直接找该成员（以用户消息为触发、或窗口里合并了直接发给它的用户消息）才清理旧审批，
    // 避免 A @ B 误伤 B 正在等用户的卡，也避免异步 answerEvent 误伤排队期间新创建的卡
    const isDirectUserTurn =
      event === undefined
      && (
        Boolean(triggerItem && triggerItem.kind === "user" && !triggerItem.forwardedFrom)
        || Boolean(input?.items.some((item) => item.kind === "user" && !item.forwardedFrom && this.recipientsOf(group, item.text, item.quote).includes(assistantId)))
      );
    if (hasDirectUserMessage) {
      wave.userInitiated = true;
      wave.bypassBusy = true;
      wave.topicHandoffChain = undefined;
    }
    const key = `${gid}@${assistantId}`;
    const turn: RunningTurn = { text: "", wave, ...(event !== undefined ? { event: true as const } : {}), ...(triggerId ? { triggerId } : {}) };
    if (isDirectUserTurn) turn.destination = this.runtime.channels.destinationOf(groupNodeOf(group), input?.items.findLast((item) => item.kind === "user")?.via);
    this.turns.set(key, turn);
    const waveUserItems = this.waveDirectUserItems(gid, wave, input?.items ?? []);
    const recallQuery =
      waveUserItems.map((entry) => entry.text.trim()).filter(Boolean).join("\n") ||
      (event === undefined && wave.userInitiated ? (wave.memoryUserItems?.at(-1)?.text ?? "") : "");
    let text = "";
    let outcome: TurnOutcome | undefined;
    try {
      const prompt = this.inputText(assistantId, group, input ?? { items: [] }, event, eventFiles, wave.userInitiated);
      const files = [...new Set([...(input ? this.inputFiles(input) : []), ...(eventFiles ?? [])])];
      outcome = await this.runtime.router.deliverMember(
        gid,
        assistantId,
        prompt,
        () => this.markSeen(gid, assistantId, input?.seenTo),
        files,
        event === undefined || workDone || hasDirectUserMessage,
        {
          userInitiated: wave.userInitiated,
          ...(wave.externalDriven ? { externalDriven: true } : {}),
          bypassBusy: wave.bypassBusy,
          ...(isDirectUserTurn ? { expirePendingApprovals: true } : {}),
          ...(recallQuery ? { memoryRecallQuery: recallQuery } : {}),
          ...(delivery?.id ? { deliveryId: delivery.id } : {}),
          ...(delivery?.onDelivered ? { onDelivered: delivery.onDelivered } : {}),
          ...(wave.topicHandoffChain?.length ? { topicHandoffChain: wave.topicHandoffChain } : {}),
        },
      );
      text = turn.text;
      if (!outcome?.error && text.trim()) {
        (wave.memoryReplies ??= []).push({ speaker: this.nameOf(assistantId), text: text.trim() });
      }
      if (reviewing && !wave.skipHandoverOwnerNotify && assistantId !== group.ownerId && !outcome?.error && (!turn.silent || turn.lastId)) wave.handoverReviewEpoch = epoch;
    } catch (error) {
      // 中途出错：已经写好的那几段照常留着（和单聊一致），再写失败原因
      const message = error instanceof Error ? error.message : String(error);
      const failure = t("回复失败：{error}。@{name} 发送一条消息即可重试。", { error: message, name: this.nameOf(assistantId) });
      this.note(gid, assistantId, failure, "info");
      this.runtime.channels.outbox.text(groupNodeOf(group), failure, this.replyTo(gid, assistantId));
      pushAssistantTurnEnd(
        { push: this.runtime.push, store: this.store, unread: (_id, place) => (place?.groupId ? this.unreadOf(place.groupId) : 0) },
        { assistantId, place: { groupId: gid }, error: message },
      );
      wave.suppressedByAction = true;
      wave.lastPushable = undefined;
    } finally {
      this.finalizeSegmentTurn(gid, assistantId, false);
      this.turns.delete(key);
    }
    // 这一轮收到了用户的消息、回了 NO_REPLY、自己也没点表情也没有发展示卡片：替它挂 👀，用户看得出消息到了
    const userItem = input?.items.findLast((item) => item.kind === "user");
    if (userItem && turn.silent && !turn.lastId && !outcome?.text && !this.store.groupState(gid).reactions?.[userItem.id]?.[assistantId]) this.react(gid, assistantId, "👀", userItem.id);
    if ((this.epochs.get(gid) ?? 0) !== epoch) return;
    if (outcome) {
      if (outcome.userInitiated) {
        wave.userInitiated = true;
        wave.bypassBusy = true;
      } else if (outcome.bypassBusy) {
        wave.bypassBusy = true;
      }
      if (outcome.externalDriven) {
        wave.externalDriven = true;
      }
      if (outcome.error) {
        pushAssistantTurnEnd(
          { push: this.runtime.push, store: this.store, unread: (_id, place) => (place?.groupId ? this.unreadOf(place.groupId) : 0) },
          { assistantId, place: { groupId: gid }, error: outcome.error },
        );
        wave.suppressedByAction = true;
        wave.lastPushable = undefined;
      } else if (outcome.dispatched) {
        wave.suppressedByAction = true;
        wave.lastPushable = undefined;
      } else if (outcome.workDone && !outcome.delegation && !outcome.silent && outcome.text) {
        const handoverPending = handoverPendingAtStart || this.isHandoverPending(this.store.group(gid));
        wave.lastPushable = {
          assistantId,
          text: outcome.text,
          userInitiated: outcome.userInitiated,
          bypassBusy: outcome.bypassBusy,
          handoverPending,
        };
        wave.suppressedByAction = false;
      }
    }
    // 回复里 @ 了别的成员：接着轮到他们（用这一轮最后一条的 id 当触发条目）
    if (!turn.lastId) return;
    wave.finalSpeaker = assistantId;
    if (!wave.stopped) {
      for (const id of this.mentions(text, group, assistantId)) this.schedule(gid, id, wave, turn.lastId);
    }
  }

  /**
   * 这一轮该给它的条目：时间线里它上次说完以后的新条目；叫它的那条在那些条目之前
   * （排队等的时候又来了新的）就补在最后，模型才看得到是谁叫的。
   * 没有新条目、叫它的那条也给过了 → 返回 undefined，这一轮不用跑。
   */
  private windowFor(group: Group, assistantId: string, triggerId: string): TurnInput | undefined {
    const items = this.timeline(group.id);
    // 上一轮给到的最后一条记在 state.json：只调了工具没说话的回合，下一轮（重启后也一样）不重复给
    const seen = this.store.groupState(group.id).seen ?? {};
    const lastOwn = items.findLastIndex((item) => item.kind === "assistant" && item.speaker === assistantId);
    const seenAt = seen[assistantId] ? items.findIndex((item) => item.id === seen[assistantId]) : -1;
    const window = items.slice(Math.max(lastOwn, seenAt) + 1);
    const trigger = triggerId ? items.find((item) => item.id === triggerId) : undefined;
    if (!window.length) return undefined;
    const input = trigger && !window.some((item) => item.id === trigger.id) ? [...window, trigger] : window;
    return { items: input, seenTo: items.at(-1) };
  }

  /**
   * 这一轮的输入：这些条目按「名字：内容」一行一条，前面带现在的时间。
   * 事件那一轮还把事件接在后面，它先看到群里刚发生的事，不照着过时的事件做。
   */
  private inputText(assistantId: string, group: Group, input: TurnInput, event?: EventText, eventFiles?: string[], answered = false): string {
    const lines = input.items.map((item) => this.lineOf(item, group.id)).filter(Boolean);
    const eventText = event === undefined ? undefined : typeof event === "function" ? event() : event;
    const eventLine = eventText === undefined
      ? undefined
      : `[hob-event] ${eventText}${eventFiles?.length ? `\n附件：${eventFiles.join("、")}` : ""}`;
    const body = [lines.join("\n"), ...(eventLine === undefined ? [] : [eventLine])].filter(Boolean).join("\n\n");
    const via = event === undefined ? input.items.findLast((item) => item.kind === "user")?.via : answered ? this.runtime.channels.lastVia(groupNodeOf(group)) : undefined;
    return `${nowBlock(this.runtime, assistantId, { groupId: group.id }, via)}\n\n${body}`;
  }

  private inputFiles(input: TurnInput): string[] {
    return [...new Set(input.items.flatMap((item) => item.kind === "user" ? item.files ?? [] : sentFiles(item)))];
  }

  /** 给到哪一条了：下一轮从这里往后算（只调了工具没说话的回合也记得住）。 */
  private markSeen(gid: string, assistantId: string, item: GroupItem | undefined): void {
    if (!item) return;
    const seen = this.store.groupState(gid).seen ?? {};
    this.store.saveGroupState(gid, { seen: { ...seen, [assistantId]: item.id } });
  }

  /** 时间线里的一条写成一行事实，卡片也写成一句。 */
  private lineOf(item: GroupItem, gid: string): string {
    const who = this.speakerName(item.speaker);
    switch (item.kind) {
      case "user": {
        const parts = [item.text];
        if (item.quote) parts.push(`（引用：「${item.quote.text}」）`);
        if (item.files?.length) parts.push(`（附件：${item.files.join("、")}）`);
        return `${who}：${parts.filter(Boolean).join("")}`;
      }
      case "assistant":
        // 别的成员正文里写的卡片只留一行摘要（它自己的话在自己的会话里，是原文）
        return `${who}：${replyHistoryText(item.text)}`;
      case "note":
        return `${who}：${item.text}`;
      case "job": {
        const job = this.store.job(item.jobId);
        return `${who}：创建了任务「${job?.title ?? item.jobId}」`;
      }
      case "question": {
        const approval = this.store.approval(item.approvalId);
        return `${who}：询问了用户${approval ? `「${approval.title}」` : "一个问题"}`;
      }
      case "file":
        return `${who}：发送了文件「${item.name}」（${item.path}）`;
      case "image":
        if (item.status === "pending") return `${who}：正在生成图片`;
        if (item.status === "failed") return `${who}：生成图片失败${item.error ? `（${item.error}）` : ""}`;
        return `${who}：生成了一张图片${item.path ? `（${item.path}）` : ""}`;
      case "draft":
        return `${who}：提议创建一个助手`;
      case "delegation": {
        const delegation = this.store.delegation(item.delegationId);
        return delegation ? `${who}：交给「${this.nameOf(delegation.to)}」` : `${who}：转交了一件事`;
      }
      case "topic": {
        const topic = this.store.group(item.topicId);
        return `${who}：创建了话题「${topic?.name ?? item.topicId}」`;
      }
      case "card": {
        const card = this.store.card(item.cardId);
        return `${who}：${card ? cardHistoryLine(card.card) : "显示了一张卡片"}`;
      }
      default:
        return "";
    }
  }

  // ---------- 时间线 ----------

  items(gid: string, options: { before?: string; around?: string; limit?: number } = {}): GroupItemsPage {
    this.group(gid);
    const rawLimit = options.limit ?? 50;
    const limit = Math.max(1, Math.min(Number.isFinite(rawLimit) ? rawLimit : 50, 200));
    const res = readGroupWindowFromLog(this.store.groupTimeline(gid), {
      ...(options.before ? { before: options.before } : {}),
      ...(options.around ? { around: options.around } : {}),
      limit,
    });
    const storedReactions = this.store.groupState(gid).reactions;
    const page = res.items.map((item) => {
      if (item.kind !== "user") return item;
      const reactions = reactionsList(storedReactions?.[item.id]);
      return reactions ? { ...item, reactions } : item;
    });
    const allCards = this.store.cards();
    const scopedSourceCards = allCards.filter((card) => card.source && card.groupId === gid);
    const resolvedPage = scopedSourceCards.length
      ? page.map((item) => {
        if (item.kind !== "assistant" || item.cards?.length) return item;
        const recovered = recoverInlineCards(item.id, item.text, scopedSourceCards);
        return recovered ? { ...item, cards: recovered } : item;
      })
      : page;
    const jobIds = new Set(resolvedPage.flatMap((item) => (item.kind === "job" ? [item.jobId] : [])));
    const approvalIds = new Set(resolvedPage.flatMap((item) => (item.kind === "question" ? [item.approvalId] : [])));
    const delegationIds = new Set(resolvedPage.flatMap((item) => (item.kind === "delegation" ? [item.delegationId] : [])));
    const delegations = delegationIds.size ? this.store.delegations().filter((item) => delegationIds.has(item.id)) : [];
    for (const delegation of delegations) {
      for (const id of delegation.jobIds) jobIds.add(id);
      for (const id of delegation.approvalIds ?? []) approvalIds.add(id);
    }
    const cardIds = new Set(resolvedPage.flatMap((item) => (item.kind === "card" ? [item.cardId] : item.kind === "assistant" ? (item.cards ?? []).filter((id): id is string => Boolean(id)) : [])));
    const pageIds = new Set(resolvedPage.map((item) => item.id));
    const starredIds = pageIds.size
      ? this.store.stars().filter((star) => star.conversation.kind === "group" && star.conversation.id === gid && pageIds.has(star.itemId)).map((star) => star.itemId)
      : [];
    return {
      items: resolvedPage,
      approvals: approvalIds.size ? this.store.approvals().filter((approval) => approvalIds.has(approval.id)) : [],
      jobs: [...jobIds].flatMap((id) => {
        const job = this.store.job(id);
        return job ? [job] : [];
      }),
      cards: cardIds.size ? allCards.filter((card) => cardIds.has(card.id)).map(publicCardRecord) : [],
      ...(delegations.length ? { delegations } : {}),
      hasMore: res.hasMore,
      ...(options.around ? { hasMoreAfter: res.hasMoreAfter } : {}),
      ...(starredIds.length ? { starredIds } : {}),
    };
  }

  /** 成员的一条回复开始输出：分配条目 id，先写一条流式条目，再按 delta 推给前端。 */
  delta(gid: string, assistantId: string, rawDelta: string): void {
    const turn = this.turns.get(`${gid}@${assistantId}`);
    if (!turn) return;
    turn.redactor ??= createStreamRedactor();
    let delta = turn.redactor.push(rawDelta);
    if (!delta) return;
    if (!turn.itemId) {
      // 开头几个字还可能是 NO_REPLY：先攒着，确定不是再连同攒的一起推
      turn.pending = (turn.pending ?? "") + delta;
      if (mayBeNoReply(turn.pending)) return;
      delta = turn.pending;
      turn.pending = undefined;
      const item = this.append(gid, { kind: "assistant", speaker: assistantId, text: "", streaming: true });
      turn.itemId = item.id;
      this.bus.emit({ type: "group-item", groupId: gid, item });
    }
    this.bus.emit({ type: "group-delta", groupId: gid, itemId: turn.itemId, text: redactWebhookSecrets(delta) });
  }

  /** 说完一条：完整正文按同一个 id 再写一行（后者覆盖前面的）；下一段文字是另一条。正文里的交互卡片建记录，id 跟着条目走。 */
  settle(gid: string, assistantId: string, rawText: string, stopReason?: string): boolean {
    const turn = this.turns.get(`${gid}@${assistantId}`);
    if (!turn) return false;
    const text = redactWebhookSecrets(rawText);
    const id = turn.itemId;
    if (id && turn.redactor) {
      const tail = turn.redactor.flush();
      if (tail) this.bus.emit({ type: "group-delta", groupId: gid, itemId: id, text: tail });
    }
    turn.itemId = undefined;
    turn.pending = undefined;
    turn.redactor = undefined;
    // NO_REPLY 这个词永远不显示：去掉之后什么都不剩，就当作这一段没说；事件那一轮回了 NO_REPLY 的这一段整段不写
    const visible = turn.event && saysNoReply(text) ? "" : stripNoReply(text);
    if (saysNoReply(text)) turn.silent = true;
    if (!visible) {
      // 只流出了空白（工具调用前的换行）：把那条流式条目收掉，重启时才不会当成中断
      if (id) this.bus.emit({ type: "group-item", groupId: gid, item: this.append(gid, { kind: "assistant", speaker: assistantId, text: "" }, id) });
      return false;
    }
    const plain = replyPlainText(visible);
    turn.text = turn.text ? `${turn.text}\n${plain}` : plain;
    const itemId = id ?? this.nextId(gid);
    // 有卡片坏到用户看得出来：先按「还在写」的样子占着位，后台让助手只重写这几张，写好原地换上再建记录
    const replyTo = this.replyTo(gid, assistantId);
    if (replyTo) this.runtime.channels.outbox.pin(nodeOf(assistantId, { groupId: gid }, this.store), itemId, replyTo);
    const held = degradedCards(visible, stopReason);
    if (held.length) {
      const item = this.append(gid, { kind: "assistant", speaker: assistantId, text: visible }, itemId);
      turn.lastId = item.id;
      this.bus.emit({ type: "group-item", groupId: gid, item: { ...item, holdCards: held } as GroupItem });
      this.publish(gid);
      void repairCards(this.runtime, assistantId, visible, held, { groupId: gid })
        .catch(() => null)
        .then((fixed) => this.settleHeld(gid, assistantId, item, fixed ?? visible, fixed ? "stop" : stopReason));
      const heldCards = parseReply(visible).segments.filter((segment) => segment.type === "card").filter((_, index) => held.includes(index));
      return heldCards.some((segment) => segment.type === "card" && cardIsInteractive(segment.card));
    }
    const { cards, interactive } = this.inlineCards(gid, assistantId, visible, itemId, stopReason);
    const item = this.append(gid, { kind: "assistant", speaker: assistantId, text: visible, ...(cards.some((cid) => cid !== null) ? { cards } : {}) }, itemId);
    turn.lastId = item.id;
    this.bus.emit({ type: "group-item", groupId: gid, item });
    this.publish(gid);
    return interactive;
  }

  /** 这一轮（或中途插话前的那一段）结束时：若用过工具，把轻量摘要附在最后一条可见回复上。 */
  finalizeSegmentTurn(gid: string, assistantId: string, clearLast = true): void {
    const turn = this.turns.get(`${gid}@${assistantId}`);
    const itemId = turn?.lastId;
    if (!turn || !itemId || turn.summarizedId === itemId) return;
    turn.summarizedId = itemId;
    if (clearLast) turn.lastId = undefined;
    const summary = this.runtime.router.lastCompletedTurnSummary(assistantId, { groupId: gid });
    if (!summary) return;
    const existing = readGroupWindowFromLog(this.store.groupTimeline(gid), { around: itemId, limit: 5 }).items.find((entry) => entry.id === itemId)
      ?? this.store.groupItems(gid).find((entry) => entry.id === itemId);
    if (!existing || existing.kind !== "assistant") return;
    const updated: GroupItem = { ...existing, turn: summary };
    this.store.appendGroupItem(gid, updated);
    this.syncGroupHead(gid, updated);
    this.bus.emit({ type: "group-item", groupId: gid, item: updated });
  }

  /** 占着位的那条回复重写完（或没修成）：同一个 id 再写一行，正文换成修好的，卡片照常建记录。 */
  private settleHeld(gid: string, assistantId: string, item: GroupItem, text: string, stopReason?: string): void {
    try {
      this.group(gid);
    } catch {
      return;
    }
    const latest = readGroupWindowFromLog(this.store.groupTimeline(gid), { around: item.id, limit: 5 }).items.find((entry) => entry.id === item.id);
    const turnSummary = latest?.kind === "assistant" ? latest.turn : undefined;
    const { cards } = this.inlineCards(gid, assistantId, text, item.id, stopReason);
    const full = { ...item, text, ...(cards.some((cid) => cid !== null) ? { cards } : {}), ...(turnSummary ? { turn: turnSummary } : {}) } as GroupItem;
    this.store.appendGroupItem(gid, full);
    this.syncGroupHead(gid, full);
    this.bus.emit({ type: "group-item", groupId: gid, item: full });
    this.publish(gid);
  }

  /** 回复正文里的卡片：问题卡、快捷提问、活卡片都建记录（记下群 id，操作回到这个群）；只有问题卡/快捷提问算停下等用户。 */
  private inlineCards(gid: string, assistantId: string, text: string, itemId: string, stopReason?: string): { cards: (string | null)[]; interactive: boolean } {
    const parsed = parseReply(text);
    const cardSegments = parsed.segments.filter((s): s is Extract<typeof s, { type: "card" }> => s.type === "card");
    if (!cardSegments.length) return { cards: [], interactive: false };
    let interactive = false;
    let skippedDueToStop = false;
    const issues = [...parsed.issues];
    const cards = cardSegments.map((segment, cardIndex) => {
      if (!cardNeedsRecord(segment.card)) return null;
      if (!cardSegmentCanActivate(segment, stopReason)) {
        if (isAbnormalStopReason(stopReason)) skippedDueToStop = true;
        return null;
      }
      const validated = validateCard(segment.card);
      if (!validated.ok) {
        issues.push({ severity: "error", code: "card_invalid", message: `卡片「${cardTitle(segment.card) || "未命名"}」未通过校验，已按只读显示：${validated.error.error}` });
        return null;
      }
      const prepared = prepareCardActions(validated.value.card);
      const record: CardRecord = {
        id: newId("c-"),
        owner: { type: "assistant", assistantId },
        groupId: gid,
        source: { itemId, cardIndex, digest: segment.digest },
        card: prepared.card,
        ...(prepared.actions.length ? { actions: prepared.actions } : {}),
        version: 1,
        status: "open",
        createdAt: new Date().toISOString(),
      };
      const safe = redactDeep(record);
      this.store.saveCard(safe);
      this.bus.emit({ type: "card", card: safe });
      if (cardIsInteractive(segment.card)) {
        interactive = true;
        pushInteractiveCard({ push: this.runtime.push, store: this.store }, { assistantId, cardId: record.id, place: { groupId: gid }, title: cardTitle(record.card) });
      }
      return record.id;
    });
    if (skippedDueToStop) {
      const stopIssue = inlineCardStopIssue(stopReason);
      if (stopIssue) issues.push(stopIssue);
    }
    const note = formatCardIssues(issues);
    if (note) void this.runtime.router.remember(assistantId, note, { groupId: gid }).catch((error) => console.error("记卡片写法问题失败：", error));
    return { cards, interactive };
  }

  /** 卡片、文件、图片从会话落进时间线：发言人是这个成员，id 照 g-N 分配。 */
  appendItem(gid: string, speaker: string, item: NewItem & { forwardedFrom?: GroupItem["forwardedFrom"] }): GroupItem {
    const full = this.append(gid, { ...item, speaker });
    this.bus.emit({ type: "group-item", groupId: gid, item: full });
    return full;
  }

  /** 条目更新（图片画完、失败）：同一个 id 再写一行，读的时候后者覆盖前者。 */
  updateImageItem(gid: string, id: string, update: { status: "done" | "failed"; path?: string; error?: string }): GroupItem | undefined {
    const timeline = this.store.groupTimeline(gid);
    const item = readGroupWindowFromLog(timeline, { around: id, limit: 5 }).items.find((entry) => entry.id === id && entry.kind === "image")
      ?? this.store.groupItems(gid).find((entry) => entry.id === id && entry.kind === "image");
    if (item?.kind !== "image") return undefined;
    const full: GroupItem = { ...item, ...update, id, at: item.at };
    this.store.appendGroupItem(gid, full);
    this.syncGroupHead(gid, full);
    this.bus.emit({ type: "group-item", groupId: gid, item: full });
    return full;
  }

  /** 这个成员正在说的这一轮该回到哪；被别的成员叫到的，跟着用户上一次说话的地方。 */
  replyTo(gid: string, assistantId: string): Destination | undefined {
    return this.turns.get(`${gid}@${assistantId}`)?.destination ?? this.runtime.router.replyTo(assistantId, { groupId: gid });
  }

  /** 这条已经发到聊天平台：记上平台，同一个 id 再写一行。 */
  markItemVia(gid: string, itemId: string, via: string): void {
    const item = readGroupWindowFromLog(this.store.groupTimeline(gid), { around: itemId, limit: 5 }).items.find((entry) => entry.id === itemId);
    if (!item || item.via === via) return;
    const full: GroupItem = { ...item, via };
    this.store.appendGroupItem(gid, full);
    this.syncGroupHead(gid, full);
    this.bus.emit({ type: "group-item", groupId: gid, item: full });
  }

  /** 一行系统提示（停下、重启、无响应、记忆已更新）。 */
  note(gid: string, speaker: string, text: string, icon: NoteIcon = "info", detail?: string, targetGroupId?: string, files?: string[]): GroupItem {
    const visibleText = text === RELAY_NOTE ? t("群内转交次数过多，已在此暂停。") : text === RESTART_NOTE ? t("服务已重启，本轮已中断。") : text;
    return this.appendItem(gid, speaker, { kind: "note", icon, text: visibleText, ...(detail ? { detail } : {}), ...(targetGroupId ? { targetGroupId } : {}), ...(files?.length ? { files } : {}) });
  }

  /** 给这个群（或话题）时间线上最新的一条用户消息（或指定的那条）点表情回应；再点会换掉。 */
  react(gid: string, assistantId: string, emoji: string, itemId?: string): { ok: true; itemId: string } | { ok: false; error: string } {
    const group = this.group(gid);
    if (!group.members.includes(assistantId)) return { ok: false, error: "你不是这个群的成员。" };
    const timeline = this.store.groupTimeline(gid);
    const windowItems = itemId
      ? readGroupWindowFromLog(timeline, { around: itemId, limit: 5 }).items
      : readGroupWindowFromLog(timeline, { limit: 50 }).items;
    const target = windowItems.findLast((item) => item.kind === "user" && (!itemId || item.id === itemId))
      ?? this.timeline(gid).findLast((item) => item.kind === "user" && (!itemId || item.id === itemId));
    if (!target || target.kind !== "user") return { ok: false, error: "这个群里还没有用户的消息，无法添加表情回应。" };
    const all = this.store.groupState(gid).reactions ?? {};
    const forItem = { ...(all[target.id] ?? {}), [assistantId]: emoji };
    this.store.saveGroupState(gid, { reactions: { ...all, [target.id]: forItem } });
    const reactions = reactionsList(forItem);
    this.bus.emit({ type: "group-item", groupId: gid, item: { ...target, ...(reactions ? { reactions } : {}) } });
    return { ok: true, itemId: target.id };
  }

  /** 这一个群的时间线（去掉没说完的空回复，用户条目补上表情回应）。 */
  timeline(gid: string): GroupItem[] {
    const storedReactions = this.store.groupState(gid).reactions;
    return this.store.groupItems(gid)
      .filter((item) => item.kind !== "assistant" || item.text.trim().length > 0)
      .map((item) => {
        if (item.kind !== "user") return item;
        const reactions = reactionsList(storedReactions?.[item.id]);
        return reactions ? { ...item, reactions } : item;
      });
  }

  private append(gid: string, rawItem: NewGroupItem, id = this.nextId(gid)): GroupItem {
    const full = redactDeep({ ...rawItem, id, at: new Date().toISOString() } as GroupItem);
    this.store.appendGroupItem(gid, full);
    this.syncGroupHead(gid, full);
    return full;
  }

  /** 条目 id 按群递增：g-1、g-2…；几份成员会话合在一条时间线上，不能用单聊的 a-N。 */
  private nextId(gid: string): string {
    let counter = this.counters.get(gid);
    if (counter === undefined) {
      counter = this.ensureGroupHead(gid).maxSeq;
    }
    const next = counter + 1;
    this.counters.set(gid, next);
    return `g-${next}`;
  }

  private speakerName(speaker: string): string {
    if (speaker === "user") return "用户";
    if (speaker === SYSTEM) return "系统";
    return this.nameOf(speaker);
  }

  private nameOf(assistantId: string): string {
    return this.store.assistant(assistantId)?.name ?? assistantId;
  }

  private group(gid: string): Group {
    const group = this.store.group(gid);
    if (!group) throw new Error(`群不存在：${gid}`);
    return group;
  }

  /** 重启时在群时间线写一条提示；若启动修补刚写过占位提示则原地替换，避免重复两行。 */
  recordRestartNote(gid: string, assistantId: string, text: string): GroupItem {
    const existingId = this.repairedNotes.get(gid);
    if (existingId) {
      this.repairedNotes.delete(gid);
      const existing = readGroupWindowFromLog(this.store.groupTimeline(gid), { around: existingId, limit: 5 }).items.find((entry) => entry.id === existingId)
        ?? this.store.groupItems(gid).find((entry) => entry.id === existingId);
      if (existing && existing.kind === "note") {
        const updated: GroupItem = { ...existing, speaker: assistantId, text };
        this.store.appendGroupItem(gid, updated);
        this.syncGroupHead(gid, updated);
        this.bus.emit({ type: "group-item", groupId: gid, item: updated });
        return updated;
      }
    }
    return this.note(gid, assistantId, text, "info");
  }

  /** 重启：被中断的回合和单聊一样不续，但时间线里留一条说明，不留永远在流式的条目。 */
  private repairInterrupted(): void {
    for (const group of this.store.groups()) {
      const timeline = this.store.groupTimeline(group.id);
      const stat = timeline.stat();
      if (!stat) continue;
      const state = this.store.groupState(group.id);
      if (state.head && state.head.size === stat.size && state.head.mtimeMs === stat.mtimeMs && !state.head.hasStreaming) {
        continue;
      }
      for (const item of readGroupStreamingTail(timeline)) {
        if (item.kind !== "assistant") continue;
        const updated: GroupItem = { ...item, streaming: false };
        this.store.appendGroupItem(group.id, updated);
        this.syncGroupHead(group.id, updated);
        const note = this.note(group.id, SYSTEM, RESTART_NOTE, "info");
        this.repairedNotes.set(group.id, note.id);
      }
    }
  }
}
