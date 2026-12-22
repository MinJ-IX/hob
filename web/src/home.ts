// 首页各组的数据筛选：手机首页（Mobile）和桌面左栏（Sidebar）共用一份规则，渲染在
// components/HomeSections.tsx。这里只算数据，不碰界面，好单测。
import { feedSettings } from "../../shared/feed.ts";
import { t } from "../../shared/i18n.ts";
import { plainText } from "../../shared/plain-text.ts";
import { HOME_SUGGESTIONS_MAX, type AppSummary, type Approval, type AssistantSummary, type AssistantTopicSummary, type Delegation, type FeedPost, type GeneralSettings, type GroupSummary, type HomeSuggestion, type Job, type ModelSettings, type Routine } from "../../shared/types.ts";
import type { GroupPrefs } from "./store.ts";
import { topicsOf } from "./topics.ts";
import { assistantStatus } from "./sidebar-data.ts";
import { parseCron } from "./util.ts";

/** 是否已经配置了可用的对话模型；未传模型设置（局部单测 mock）时按已配处理。 */
export function hasConfiguredChatModel(models: ModelSettings | undefined): boolean {
  if (!models) return true;
  return models.roster.length > 0 && models.conversation.ref.trim() !== "";
}

/** 最近任务最多列几条，其余去任务记录看。 */
export const RECENT = 5;
/** 和 bootstrap 给的任务范围一致（最近 24 小时结束的）：更早的任务不混进来。 */
export const RECENT_MS = 24 * 3600 * 1000;

/**
 * 「对话」里的一行：助手或群。两种东西混在一起按最近消息排，
 * 位置（order）和置顶用同一套规则，群的位置记在本地（见 store 的 GroupPrefs）。
 */
export type HomeFilter = "all" | "assistants" | "jobs" | "routines";
export type HomeOrder = "recent" | "custom";

/** 首页的一行：助手或群。 */
export type ConversationEntry =
  | { kind: "assistant"; id: string; a: AssistantRowData; pinned: boolean; hidden: boolean; order?: number; listOrder?: number; at?: string; since: string }
  | { kind: "group"; id: string; g: GroupRowData; pinned: boolean; hidden: false; order?: number; listOrder?: number; at?: string; since: string };

/** 首页那行多话题助手：主对话和各话题合起来——未读相加、最近一条出自哪个话题；mainUnread 保留主对话自身未读供按会话算头像状态。 */
export type AssistantRowData = AssistantSummary & { lastTopic?: string; mainUnread?: number };

/** 首页那行群：综合和各话题合起来——最近一条出自哪个话题、有没有话题在等你回答。 */
export type GroupRowData = GroupSummary & { lastTopic?: string; waiting?: boolean };

/**
 * 助手和群归一成一种行：置顶、位置、最近消息都取出来。
 * 话题不进首页（进群或助手二级页看），但群和多话题助手的未读、忙和最近一条要把各话题的算进来。
 */
export function conversations(
  assistants: AssistantSummary[],
  groups: GroupSummary[],
  prefs: Record<string, GroupPrefs>,
  approvals: Record<string, Approval> = {},
  assistantTopics: AssistantTopicSummary[] = [],
  delegations: Record<string, Delegation> = {},
): ConversationEntry[] {
  const rows: ConversationEntry[] = assistants.map((a) => {
    if (!a.topics) {
      return {
        kind: "assistant",
        id: a.id,
        a,
        pinned: a.pinned,
        hidden: a.hidden,
        since: a.createdAt,
        ...(a.pinOrder !== undefined ? { order: a.pinOrder } : {}),
        ...(a.listOrder !== undefined ? { listOrder: a.listOrder } : {}),
        ...(a.last?.at ? { at: a.last.at } : {}),
      };
    }
    const topics = assistantTopics.filter((topic) => topic.assistantId === a.id);
    const candidates: { last: { text: string; at: string }; topicName?: string }[] = [];
    if (a.last) candidates.push({ last: a.last });
    for (const topic of topics) if (topic.last) candidates.push({ last: topic.last, topicName: topic.name });
    const latest = candidates.sort((x, y) => y.last.at.localeCompare(x.last.at))[0];
    const row: AssistantRowData = {
      ...a,
      ...(latest ? { last: latest.last } : {}),
      ...(latest?.topicName ? { lastTopic: latest.topicName } : {}),
      mainUnread: a.unread,
      unread: a.unread + topics.reduce((sum, topic) => sum + topic.unread, 0),
      busy: a.busy || topics.some((topic) => topic.busy),
    };
    return {
      kind: "assistant",
      id: a.id,
      a: row,
      pinned: a.pinned,
      hidden: a.hidden,
      since: a.createdAt,
      ...(a.pinOrder !== undefined ? { order: a.pinOrder } : {}),
      ...(a.listOrder !== undefined ? { listOrder: a.listOrder } : {}),
      ...(latest?.last.at ? { at: latest.last.at } : {}),
    };
  });
  for (const g of groups) {
    if (g.parentId) continue;
    const topics = topicsOf(groups, g.id);
    const pref = prefs[g.id];
    // 最近一条：综合和各话题里最新的那条，出自话题就记下话题名
    const latest = [g, ...topics].filter((x) => x.last).sort((x, y) => y.last!.at.localeCompare(x.last!.at))[0];
    rows.push({
      kind: "group",
      id: g.id,
      g: {
        ...g,
        ...(latest?.last ? { last: latest.last } : {}),
        ...(latest && latest.id !== g.id ? { lastTopic: latest.name } : {}),
        unread: g.unread + topics.reduce((sum, t) => sum + t.unread, 0),
        busy: [...new Set([...g.busy, ...topics.flatMap((t) => t.busy)])],
        waiting:
          Object.values(approvals).some((a) => a.status === "pending" && a.source !== "job" && (a.groupId === g.id || topics.some((t) => t.id === a.groupId))) ||
          Object.values(delegations).some((d) => d.status === "waiting" && Boolean(d.fromGroupId && (d.fromGroupId === g.id || topics.some((t) => t.id === d.fromGroupId)))),
      },
      pinned: Boolean(pref?.pinned),
      hidden: false,
      since: g.createdAt,
      ...(pref?.pinOrder !== undefined ? { order: pref.pinOrder } : {}),
      ...(g.listOrder !== undefined ? { listOrder: g.listOrder } : {}),
      ...(latest?.last?.at ? { at: latest.last.at } : {}),
    });
  }
  return rows;
}

/** 助手能不能被搜索词命中：名字、职责、最后一句。 */
export function matchesAssistant(a: AssistantSummary, query: string): boolean {
  const q = query.trim();
  if (!q) return true;
  return a.name.includes(q) || a.duty.includes(q) || (a.last?.text ?? "").includes(q);
}

/** 一行能不能被搜索词命中：助手看名字、职责和最后一句；群看名字、负责什么和最后一句。 */
export function matches(row: ConversationEntry, query: string): boolean {
  if (row.kind === "assistant") return matchesAssistant(row.a, query);
  const q = query.trim();
  if (!q) return true;
  return row.g.name.includes(q) || row.g.purpose.includes(q) || (row.g.last?.text ?? "").includes(q);
}

/** 最近消息新的在前。 */
export function byLast<T extends { at?: string }>(a: T, b: T): number {
  return (b.at ?? "").localeCompare(a.at ?? "");
}

/**
 * 置顶头像的先后：排过的按位置数字从小到大，没排过的排在后面；都没排过就看创建时间（老的在前）。
 * 拖动换位置时把新先后写成 0、1、2…，群和助手共用这条数轴。
 */
export function byPinOrder<T extends { order?: number; since?: string; id: string }>(a: T, b: T): number {
  const at = (x: T) => x.order ?? Number.MAX_SAFE_INTEGER;
  return at(a) - at(b) || (a.since ?? "").localeCompare(b.since ?? "") || a.id.localeCompare(b.id);
}

/** 顶部那排置顶头像：去掉收起的、按搜索词过一遍，再按排好的先后。左栏和手机首页共用这一份。 */
export function pinList(rows: ConversationEntry[], query: string): ConversationEntry[] {
  return rows.filter((row) => row.pinned && !row.hidden && matches(row, query)).sort(byPinOrder);
}

/** 还在跑的（含排队、等确认）。 */
export const isLive = (j: Job) => j.status === "running" || j.status === "queued" || j.status === "waiting";

/** 同一分钟开始的任务很多（演示数据里就有），只按时间排会跟着任务表的合并先后跳来跳去；再按 id 排一次，列表就固定了。 */
export function byStarted(a: Job, b: Job): number {
  return (b.startedAt ?? b.createdAt).localeCompare(a.startedAt ?? a.createdAt) || a.id.localeCompare(b.id);
}

export function byEnded(a: Job, b: Job): number {
  return (b.endedAt ?? b.createdAt).localeCompare(a.endedAt ?? a.createdAt) || a.id.localeCompare(b.id);
}

/** 固定顺序：排过的按用户保存的位置，没排过的按最近活跃。 */
export function byListOrder<T extends { listOrder?: number; at?: string; since?: string; createdAt?: string; id: string }>(a: T, b: T): number {
  const order = (x: T) => x.listOrder ?? Number.MAX_SAFE_INTEGER;
  return order(a) - order(b) || byLast(a, b) || (a.since ?? a.createdAt ?? "").localeCompare(b.since ?? b.createdAt ?? "") || a.id.localeCompare(b.id);
}

/** 定时任务按第一个时间的钟点排。ponytail: 不算真正的下次运行时间，每周/每月的混在每天的中间；要精确再按 cron 推。 */
export function minuteOfDay(r: Routine): number {
  const s = parseCron(r.schedules[0] ?? "");
  return s.kind === "raw" ? 24 * 60 : s.hour * 60 + s.minute;
}

function compareIso(a: string, b: string): number {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isFinite(ta) && Number.isFinite(tb)) return ta - tb;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 单个会话（单聊/主对话：topicId 为 undefined；话题：topicId 为该话题 id）里，
 * 上次看过（readAt）之后最近结束的活算什么状态：只看本会话的非群任务，加上本会话转交出去、已结束的转交。
 */
export function sessionEndedMark(
  assistantId: string,
  topicId: string | undefined,
  readAt: string | undefined,
  jobs: readonly Job[],
  delegations: readonly Delegation[],
): "done" | "stuck" | undefined {
  const targetTopic = topicId || undefined;
  let latestAt = "";
  let latestMark: "done" | "stuck" | undefined;
  for (const job of jobs) {
    if (job.assistantId !== assistantId || job.groupId || (job.topicId || undefined) !== targetTopic || !job.endedAt) continue;
    if (readAt && compareIso(job.endedAt, readAt) <= 0) continue;
    const mark = job.status === "done" ? "done" : job.status === "stuck" || job.status === "failed" ? "stuck" : undefined;
    if (!mark) continue;
    const cmp = latestMark ? compareIso(job.endedAt, latestAt) : 1;
    if (!latestMark || cmp > 0 || (cmp === 0 && mark === "stuck")) {
      latestAt = job.endedAt;
      latestMark = mark;
    }
  }
  for (const delegation of delegations) {
    if (delegation.fromGroupId || delegation.from !== assistantId || (delegation.fromTopicId || undefined) !== targetTopic || !delegation.endedAt) continue;
    if (readAt && compareIso(delegation.endedAt, readAt) <= 0) continue;
    const mark = delegation.status === "done"
      ? "done"
      : delegation.status === "stuck" || delegation.status === "returned" || delegation.status === "interrupted"
        ? "stuck"
        : undefined;
    if (!mark) continue;
    const cmp = latestMark ? compareIso(delegation.endedAt, latestAt) : 1;
    if (!latestMark || cmp > 0 || (cmp === 0 && mark === "stuck")) {
      latestAt = delegation.endedAt;
      latestMark = mark;
    }
  }
  return latestMark;
}

/**
 * 助手头像上的未读结束标记：首页「等你处理」与头像角标共用这一份。
 * 单会话助手只看主对话；多话题助手按主对话和各所属话题分别判断各自未读与 readAt，再汇总（stuck 优先于 done）。
 */
export function assistantEndedMark(
  a: AssistantRowData,
  jobs: readonly Job[],
  delegations: readonly Delegation[],
  assistantTopics: readonly AssistantTopicSummary[] = [],
): "done" | "stuck" | undefined {
  const mainUnread = a.mainUnread ?? a.unread;
  if (!a.topics) {
    if (mainUnread <= 0) return undefined;
    return sessionEndedMark(a.id, undefined, a.readAt, jobs, delegations);
  }
  let result: "done" | "stuck" | undefined;
  if (mainUnread > 0) {
    result = sessionEndedMark(a.id, undefined, a.readAt, jobs, delegations);
    if (result === "stuck") return "stuck";
  }
  for (const topic of assistantTopics) {
    if (topic.assistantId !== a.id || topic.unread <= 0) continue;
    const mark = sessionEndedMark(a.id, topic.id, topic.readAt, jobs, delegations);
    if (mark === "stuck") return "stuck";
    if (mark === "done") result = "done";
  }
  return result;
}

/** 「等你处理」一节：头像上是 ask（在等用户）或 stuck（出了错还没看）的。做完没看的只挂绿色对勾，留在下面的列表里。 */
function needsAttention(
  a: AssistantRowData,
  jobs: readonly Job[],
  approvals: readonly Approval[],
  delegations: readonly Delegation[],
  assistantTopics: readonly AssistantTopicSummary[] = [],
): boolean {
  if (assistantStatus(a, jobs, approvals, delegations) === "等你处理") return true;
  return assistantEndedMark(a, jobs, delegations, assistantTopics) === "stuck";
}
/** 分组要看的那几份数据（State 里都有）。 */
export interface HomeSource {
  assistants: AssistantSummary[];
  assistantTopics?: AssistantTopicSummary[];
  groups: GroupSummary[];
  groupPrefs?: Record<string, GroupPrefs>;
  jobs: Record<string, Job>;
  approvals: Record<string, Approval>;
  routines: Routine[];
  query: string;
  homeFilter?: HomeFilter;
  homeOrder?: HomeOrder;
  delegations?: Record<string, import("../../shared/types.ts").Delegation>;
}

export interface HomeGroups {
  searching: boolean;
  pins: ConversationEntry[];
  /** 等你处理节按最近活跃提上来的助手和群。 */
  attention: ConversationEntry[];
  /** 第 2 节剩下的助手和群。 */
  rows: ConversationEntry[];
  hidden: AssistantRowData[];
  asks: Approval[];
  live: Job[];
  recent: Job[];
  routines: Routine[];
  /** 任务一节：进行中的在前，最近结束的接在后。 */
  tasks: Job[];
  /** 一组内容都没有：用虚线框占位。 */
  empty: boolean;
}

/**
 * 首页：置顶下面依次是等你处理、助手（助手和群）、任务、定时任务。
 * 搜索时只列匹配的助手和群，其它组全隐藏。
 */
export function homeGroups(s: HomeSource, now = Date.now()): HomeGroups {
  const searching = s.query.trim().length > 0;
  const filter: HomeFilter = searching ? "all" : s.homeFilter ?? "all";
  const order: HomeOrder = s.homeOrder ?? "recent";
  const since = new Date(now - RECENT_MS).toISOString();
  const jobs = Object.values(s.jobs);
  const approvals = Object.values(s.approvals);
  const delegations = Object.values(s.delegations ?? {});
  const assistantTopics = s.assistantTopics ?? [];
  const all = conversations(s.assistants ?? [], s.groups ?? [], s.groupPrefs ?? {}, s.approvals ?? {}, assistantTopics, s.delegations ?? {});
  const pins = pinList(all, s.query);
  const statusOf = (row: ConversationEntry): "attention" | "assistant" => {
    if (row.kind === "group") {
      return row.g.waiting ? "attention" : "assistant";
    }
    return needsAttention(row.a, jobs, approvals, delegations, assistantTopics) ? "attention" : "assistant";
  };
  const activeRows = all.filter((row) => !row.pinned && matches(row, s.query));
  const attention = searching ? [] : activeRows.filter((row) => statusOf(row) === "attention").sort(byLast);
  const remaining = activeRows.filter((row) => searching || statusOf(row) === "assistant");
  // 最近活跃：正在运行的算「现在」排最前，其余按最近一条消息；置顶时留下的位置数字不再参与（那是置顶区的先后）
  const running = (row: ConversationEntry) =>
    row.kind === "group" ? row.g.busy.length > 0 : ["进行中", "排队中"].includes(assistantStatus(row.a, jobs, approvals, delegations));
  const byRecent = (a: ConversationEntry, b: ConversationEntry) =>
    Number(running(b)) - Number(running(a)) || byLast(a, b) || (a.since ?? "").localeCompare(b.since ?? "") || a.id.localeCompare(b.id);
  const sortRows = (items: ConversationEntry[]) => [...items].sort(order === "custom" && !searching ? byListOrder : byRecent);
  const rows = sortRows(remaining.filter((row) => !row.hidden));
  const hidden = remaining.filter((row): row is Extract<ConversationEntry, { kind: "assistant" }> => row.kind === "assistant" && row.hidden).map((row) => row.a);
  const asks: Approval[] = searching
    ? []
    : Object.values(s.approvals)
        .filter((a) => a.status === "pending" && a.source !== "job")
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const live = searching ? [] : jobs.filter(isLive).sort(byStarted);
  const recent = searching
    ? []
    : jobs
        .filter((j) => !isLive(j) && (j.endedAt ?? j.createdAt) > since)
        .sort(byEnded)
        .slice(0, RECENT);
  const routines = searching ? [] : s.routines.filter((r) => r.active).sort((a, b) => minuteOfDay(a) - minuteOfDay(b));
  const filterRows = (rowsToShow: ConversationEntry[]) => {
    if (searching) return rowsToShow;
    if (filter === "assistants") return rowsToShow;
    return filter === "all" ? rowsToShow : [];
  };
  const filteredAttention = filter === "all" || filter === "assistants" ? attention : [];
  const filteredRows = filterRows(rows);
  const filteredHidden = filter === "all" || filter === "assistants" ? hidden : [];
  const filteredLive = filter === "routines" || filter === "assistants" ? [] : live;
  const filteredRecent = filter === "routines" || filter === "assistants" ? [] : recent;
  const tasks = filter === "routines" || filter === "assistants" ? [] : [...filteredLive, ...filteredRecent];
  const filteredRoutines = filter === "jobs" || filter === "assistants" ? [] : routines;
  const categoryHasContent = searching
    ? Boolean(filteredRows.length || filteredHidden.length)
    : filter === "assistants"
      ? Boolean(filteredAttention.length || filteredRows.length || filteredHidden.length)
      : filter === "jobs"
        ? tasks.length > 0
        : filter === "routines"
          ? filteredRoutines.length > 0
          : Boolean(filteredAttention.length || filteredRows.length || filteredHidden.length || tasks.length || filteredRoutines.length);
  const empty = !categoryHasContent;
  return { searching, pins, attention: filteredAttention, rows: filteredRows, hidden: filteredHidden, asks, live: filteredLive, recent: filteredRecent, tasks, routines: filteredRoutines, empty };
}

/* ---------------- 电脑首页：输入框下面的模块 ---------------- */

/** 输入框下面最多几颗推荐胶囊。 */
export const SUGGESTIONS = HOME_SUGGESTIONS_MAX;

/** 首页上能摆的模块（推荐是输入框下面的胶囊，不占模块；动态有自己的一页）。 */
export type HomeModuleId = "asks" | "live" | "today" | "apps";

/** 左边宽的一栏、右边窄的一栏，各自从上往下排；两栏里都没有的就是用户收起来的。 */
export interface HomeLayout {
  main: HomeModuleId[];
  side: HomeModuleId[];
}
export type HomeColumn = keyof HomeLayout;

export const DEFAULT_HOME_LAYOUT: HomeLayout = { main: ["asks", "live"], side: ["today", "apps"] };
const MODULES: HomeModuleId[] = [...DEFAULT_HOME_LAYOUT.main, ...DEFAULT_HOME_LAYOUT.side];

/** 存下来的排布：认不出的模块丢掉（比如已经去掉的「推荐」），同一个模块只留第一次出现的；整个坏了就用默认的。 */
export function homeLayout(raw: unknown): HomeLayout {
  const saved = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  if (!Array.isArray(saved.main) || !Array.isArray(saved.side)) return DEFAULT_HOME_LAYOUT;
  const seen = new Set<unknown>();
  const keep = (list: unknown[]) => list.filter((id): id is HomeModuleId => {
    if (!MODULES.includes(id as HomeModuleId) || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  return { main: keep(saved.main), side: keep(saved.side) };
}

/** 把一个模块挪到某一栏、排在 before 前面（null 是排到最后）；位置没变就原样返回。 */
export function moveModule(layout: HomeLayout, id: HomeModuleId, column: HomeColumn, before: HomeModuleId | null): HomeLayout {
  if (before === id) return layout;
  const next: HomeLayout = { main: layout.main.filter((m) => m !== id), side: layout.side.filter((m) => m !== id) };
  const at = before ? next[column].indexOf(before) : -1;
  next[column].splice(at < 0 ? next[column].length : at, 0, id);
  return next.main.join() === layout.main.join() && next.side.join() === layout.side.join() ? layout : next;
}

/** 收起：从两栏里拿掉。 */
export function removeModule(layout: HomeLayout, id: HomeModuleId): HomeLayout {
  return { main: layout.main.filter((m) => m !== id), side: layout.side.filter((m) => m !== id) };
}

/** 加回：放回它默认那一栏的最后。 */
export function addModule(layout: HomeLayout, id: HomeModuleId): HomeLayout {
  return moveModule(layout, id, DEFAULT_HOME_LAYOUT.main.includes(id) ? "main" : "side", null);
}

/** 收起来的模块，按默认的先后。 */
export function hiddenModules(layout: HomeLayout): HomeModuleId[] {
  return MODULES.filter((id) => !layout.main.includes(id) && !layout.side.includes(id));
}

/** 一条今天还会跑的定时：到点和那条定时。 */
export interface HomeUpcoming {
  routine: Routine;
  /** 今天下一次到点的时间戳 */
  at: number;
}

export interface HomeFeedSource extends HomeSource {
  apps?: AppSummary[];
}

export interface HomeFeed {
  /** 要用户回答的问题（和左栏「等你处理」同一个口径），新的在前 */
  asks: Approval[];
  /** 在跑的任务（进行中、排队、等助手回复） */
  live: Job[];
  /** 今天做完的任务，按结束时间倒序（全部，模块里自己决定列几条） */
  done: Job[];
  /** 今天还会跑的定时，按到点时间排 */
  routines: HomeUpcoming[];
  /** 在跑的应用 */
  apps: AppSummary[];
  /** 一块内容都没有 */
  empty: boolean;
}

/** 群或群话题在哪：「群名」「群名 · 话题名」；找不到就不写。 */
export function placeText(groups: GroupSummary[], gid: string | undefined): string {
  const place = gid ? groups.find((g) => g.id === gid) : undefined;
  if (!place) return "";
  const parent = place.parentId ? groups.find((g) => g.id === place.parentId) : undefined;
  return parent ? `${parent.name} · ${place.name}` : place.name;
}

/** 首页上那件事在哪：群名或话题名；助手的主对话没有地名，就不写。 */
export function whereOf(item: { groupId?: string; topicId?: string }, groups: GroupSummary[], topics: AssistantTopicSummary[]): string {
  if (item.groupId) return placeText(groups, item.groupId);
  if (item.topicId) return topics.find((topic) => topic.id === item.topicId)?.name ?? "";
  return "";
}

/** 首页能直接答完的卡：单选、不是登录卡、不是多问题、不是「谁能打开」这种确认卡。 */
export function answerHere(approval: Approval): boolean {
  return !approval.login && !approval.app && !approval.appRelease && !approval.questions?.length && approval.options.length > 0;
}

const TIME_POINT = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::\d{2})?$/;
const EVERY_MINUTES = /^\*\/(\d+) \* \* \* \*$/;

/** 今天几点几分（本地时间）；已经过了就是 null。 */
function laterToday(now: Date, hour: number, minute: number): number | null {
  const at = new Date(now);
  at.setHours(hour, minute, 0, 0);
  return at.getTime() > now.getTime() ? at.getTime() : null;
}

/**
 * 这条定时今天下一次什么时候跑（本地时间，时间戳）；今天不会跑就是 null。
 * 只算能算出钟点的：每天 / 每周 / 每月、每 N 分钟、具体时间点；别的 cron 不猜。
 */
export function nextToday(schedule: string, now = new Date()): number | null {
  const cron = schedule.trim();
  const point = TIME_POINT.exec(cron);
  if (point) {
    const [, year, month, day, hour, minute] = point;
    const at = new Date(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), 0, 0);
    return at.getTime() > now.getTime() && at.toDateString() === now.toDateString() ? at.getTime() : null;
  }
  const every = EVERY_MINUTES.exec(cron);
  if (every) {
    const step = Number(every[1]);
    if (!step) return null;
    const next = new Date(now);
    next.setSeconds(0, 0);
    next.setMinutes(next.getMinutes() + (step - (next.getMinutes() % step)) % step || step);
    return next.toDateString() === now.toDateString() ? next.getTime() : null;
  }
  const s = parseCron(cron);
  if (s.kind === "daily") return laterToday(now, s.hour, s.minute);
  if (s.kind === "weekly") return now.getDay() === s.weekday ? laterToday(now, s.hour, s.minute) : null;
  if (s.kind === "monthly") return now.getDate() === s.day ? laterToday(now, s.hour, s.minute) : null;
  return null;
}

/** 今天那块：做完的任务和还会跑的定时，加上等你处理、正在做、在跑的应用。 */
export function homeFeed(s: HomeFeedSource, now = Date.now()): HomeFeed {
  const jobs = Object.values(s.jobs ?? {});
  const asks = Object.values(s.approvals ?? {})
    .filter((a) => a.status === "pending" && a.source !== "job")
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const live = jobs.filter(isLive).sort(byStarted);
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const done = jobs
    .filter((j) => j.status === "done" && j.endedAt && new Date(j.endedAt).getTime() >= midnight.getTime())
    .sort(byEnded);
  const today = new Date(now);
  const routines = (s.routines ?? [])
    .filter((r) => r.active)
    .flatMap((routine): HomeUpcoming[] => {
      const times = routine.schedules.map((schedule) => nextToday(schedule, today)).filter((at): at is number => at !== null);
      return times.length ? [{ routine, at: Math.min(...times) }] : [];
    })
    .sort((a, b) => a.at - b.at);
  const apps = (s.apps ?? []).filter((app) => app.status === "running");
  const empty = !asks.length && !live.length && !done.length && !routines.length && !apps.length;
  return { asks, live, done, routines, apps, empty };
}

export const RESUME_LIMIT = 4;
/** 闲时首页下方同时展示动态预览时，继续上次收紧到 3 条，桌面左右更均衡、手机首屏能露出第一条动态。 */
export const RESUME_WITH_FEED_LIMIT = 3;
export const HOME_FEED_LIMIT = 2;
const RESUME_CONV_WITH_JOBS_MAX = 2;
const RESUME_CONV_ONLY_MAX = 3;

/** 首页闲时动态预览的一条：经过可见性过滤、去重和优先级挑选的真实动态。 */
export interface HomeFeedPreviewItem {
  post: FeedPost;
  assistant: AssistantSummary;
}

/** 动态功能是否开启（缺省按开，和设置 → 后台功能 → 动态同口径）。 */
export function isHomeFeedEnabled(general: Pick<GeneralSettings, "feed"> | undefined): boolean {
  return feedSettings(general ?? {}).enabled;
}

/**
 * 闲时首页动态预览：
 * 1. 尊重设置开关（关闭返回空）；
 * 2. 排除用户标过「不感兴趣」（reaction === "less"）、空正文和不可见来源（已删除/已收起隐藏助手）；
 * 3. 优先未读、按时间新到旧挑，按 id / 链接 / 正文去重；同优先级里尽量避免连续两条同助手刷屏。
 */
export function homeFeedPreview(
  s: { feed?: FeedPost[]; assistants?: AssistantSummary[]; feedEnabled?: boolean },
  limit = HOME_FEED_LIMIT,
): HomeFeedPreviewItem[] {
  if (s.feedEnabled === false || limit <= 0) return [];
  const visibleAssistants = new Map<string, AssistantSummary>();
  for (const assistant of s.assistants ?? []) {
    if (!assistant.hidden) visibleAssistants.set(assistant.id, assistant);
  }
  const eligible: HomeFeedPreviewItem[] = [];
  for (const post of s.feed ?? []) {
    if (post.reaction === "less" || post.reaction === "stop") continue;
    if (!post.text?.trim()) continue;
    const assistant = visibleAssistants.get(post.assistantId);
    if (!assistant) continue;
    eligible.push({ post, assistant });
  }
  eligible.sort((a, b) =>
    Number(Boolean(b.post.unread)) - Number(Boolean(a.post.unread))
    || compareIso(b.post.at, a.post.at)
    || a.post.id.localeCompare(b.post.id),
  );
  const deduped: HomeFeedPreviewItem[] = [];
  const seenIds = new Set<string>();
  const seenUrls = new Set<string>();
  const seenTexts = new Set<string>();
  for (const item of eligible) {
    if (seenIds.has(item.post.id)) continue;
    const normUrl = item.post.link?.url?.trim().toLowerCase();
    if (normUrl && seenUrls.has(normUrl)) continue;
    const normText = item.post.text.trim().replace(/\s+/g, " ");
    if (seenTexts.has(normText)) continue;
    seenIds.add(item.post.id);
    if (normUrl) seenUrls.add(normUrl);
    seenTexts.add(normText);
    deduped.push(item);
  }
  const picked: HomeFeedPreviewItem[] = [];
  const used = new Set<number>();
  const seenAssistants = new Set<string>();
  while (picked.length < limit && used.size < deduped.length) {
    let nextIdx = -1;
    for (let i = 0; i < deduped.length; i += 1) {
      if (!used.has(i)) { nextIdx = i; break; }
    }
    if (nextIdx < 0) break;
    const tierUnread = Boolean(deduped[nextIdx]!.post.unread);
    let chosenIdx = nextIdx;
    if (seenAssistants.has(deduped[nextIdx]!.assistant.id)) {
      for (let i = nextIdx + 1; i < deduped.length; i += 1) {
        if (used.has(i)) continue;
        if (Boolean(deduped[i]!.post.unread) !== tierUnread) break;
        if (!seenAssistants.has(deduped[i]!.assistant.id)) {
          chosenIdx = i;
          break;
        }
      }
    }
    used.add(chosenIdx);
    const chosen = deduped[chosenIdx]!;
    picked.push(chosen);
    seenAssistants.add(chosen.assistant.id);
  }
  return picked;
}

/** 首页「继续上次」的一项：优先是最近完成的可见任务，不足时用有意义、可准确回到原位置的近期可见对话/话题补位。 */
export type HomeResumeItem =
  | {
      kind: "job";
      id: string;
      at: string;
      job: Job;
      assistant: AssistantSummary;
      /** 群名、群话题名或助手话题名；单聊/主对话为空 */
      where: string;
    }
  | {
      kind: "assistant-topic";
      id: string;
      at: string;
      assistant: AssistantSummary;
      topic: AssistantTopicSummary;
    }
  | {
      kind: "group-topic";
      id: string;
      at: string;
      group: GroupSummary;
      parent: GroupSummary;
    }
  | {
      kind: "group";
      id: string;
      at: string;
      group: GroupSummary;
    }
  | {
      kind: "assistant";
      id: string;
      at: string;
      assistant: AssistantSummary;
    };

/** 首次使用（完全无历史）时展示的一条具体、可用、不同类型的上手建议。 */
export interface HomeStarter {
  id: string;
  icon: "server" | "clock" | "doc" | "apps";
  title: string;
  prompt: string;
}

export interface IdleSlotPosition {
  column: HomeColumn;
  anchor: "asks" | "live";
}

/** 闲时（无待审批、无进行中）把闲时主区落在用户仍保留的首个 asks/live 槽位；若用户主动收起了这两块则尊重隐藏返回 null。 */
export function idleSlotPosition(layout: HomeLayout): IdleSlotPosition | null {
  for (const column of ["main", "side"] as const) {
    const anchor = layout[column].find((id): id is "asks" | "live" => id === "asks" || id === "live");
    if (anchor) return { column, anchor };
  }
  return null;
}

function visibleHomeContext(s: HomeFeedSource) {
  const assistants = new Map<string, AssistantSummary>();
  for (const a of s.assistants ?? []) {
    if (!a.hidden) assistants.set(a.id, a);
  }
  const allGroups = new Map<string, GroupSummary>();
  for (const g of s.groups ?? []) allGroups.set(g.id, g);
  const groupOf = (id: string): GroupSummary | undefined => {
    const g = allGroups.get(id);
    if (!g || g.closedAt) return undefined;
    if (g.parentId) {
      const parent = allGroups.get(g.parentId);
      if (!parent || parent.closedAt) return undefined;
    }
    return g;
  };
  const topics = (s.assistantTopics ?? []).filter((topic) => {
    if (topic.closedAt) return false;
    const owner = assistants.get(topic.assistantId);
    return Boolean(owner?.topics);
  });
  const topicOf = (assistantId: string, topicId: string) =>
    topics.find((topic) => topic.assistantId === assistantId && topic.id === topicId);
  return { assistants, allGroups, groupOf, topics, topicOf };
}

function visibleDoneJob(job: Job, ctx: ReturnType<typeof visibleHomeContext>): { assistant: AssistantSummary; where: string } | null {
  if (job.status !== "done" || !job.endedAt || !job.title.trim()) return null;
  const assistant = ctx.assistants.get(job.assistantId);
  if (!assistant) return null;
  if (job.groupId) {
    const group = ctx.groupOf(job.groupId);
    if (!group) return null;
    const parent = group.parentId ? ctx.allGroups.get(group.parentId) : undefined;
    return { assistant, where: parent ? `${parent.name} · ${group.name}` : group.name };
  }
  if (job.topicId) {
    const topic = ctx.topicOf(job.assistantId, job.topicId);
    if (!topic) return null;
    return { assistant, where: topic.name };
  }
  return { assistant, where: "" };
}

/**
 * 闲时首页「继续上次」的条目：
 * 1. 优先从现有可见数据里挑最近完成的任务（跨天可用），排除页面「今天」已展示的任务以避免机械重复；
 *    对同一条定时任务或同会话同名任务去重留最新，并过滤隐藏/收起、已删除助手或已关闭话题。
 * 2. 不足时用有意义、可准确回到原位置的近期可见话题/对话补位，不与已选任务所在会话或同群综合重复，
 *    也控制数量避免把侧栏平铺到主区；绝不暴露聊天正文、原始日志或文件路径。
 */
export function homeResume(
  s: HomeFeedSource,
  excludeJobIds?: ReadonlySet<string>,
  limit = RESUME_LIMIT,
): HomeResumeItem[] {
  const ctx = visibleHomeContext(s);
  const items: HomeResumeItem[] = [];
  const usedSessions = new Set<string>();
  const usedGroupParents = new Set<string>();
  const usedMultiTopicAssistants = new Set<string>();
  const seenRoutines = new Set<string>();
  const seenJobTitles = new Set<string>();

  const doneJobs = Object.values(s.jobs ?? {})
    .filter((job) => job.status === "done" && Boolean(job.endedAt))
    .sort(byEnded);

  for (const job of doneJobs) {
    if (items.length >= limit) break;
    if (excludeJobIds?.has(job.id)) {
      if (job.routineId) seenRoutines.add(job.routineId);
      continue;
    }
    const resolved = visibleDoneJob(job, ctx);
    if (!resolved) continue;
    if (job.routineId) {
      if (seenRoutines.has(job.routineId)) continue;
      seenRoutines.add(job.routineId);
    }
    const sessionKey = job.groupId
      ? `group:${job.groupId}`
      : job.topicId
        ? `topic:${job.assistantId}:${job.topicId}`
        : `assistant:${job.assistantId}`;
    const titleKey = `${sessionKey}|${job.title.trim()}`;
    if (seenJobTitles.has(titleKey)) continue;
    seenJobTitles.add(titleKey);
    items.push({
      kind: "job",
      id: `job:${job.id}`,
      at: job.endedAt!,
      job,
      assistant: resolved.assistant,
      where: resolved.where,
    });
    usedSessions.add(sessionKey);
    if (job.groupId) {
      const group = ctx.allGroups.get(job.groupId);
      usedGroupParents.add(group?.parentId ?? job.groupId);
    } else if (job.topicId) {
      usedMultiTopicAssistants.add(job.assistantId);
    }
  }

  const slotsLeft = Math.min(
    limit - items.length,
    items.length > 0 ? RESUME_CONV_WITH_JOBS_MAX : RESUME_CONV_ONLY_MAX,
  );
  if (slotsLeft <= 0) return items;

  type Candidate = {
    item: Exclude<HomeResumeItem, { kind: "job" }>;
    sessionKey: string;
    groupParentId?: string;
    multiTopicAssistantId?: string;
    specific: boolean;
  };
  const candidates: Candidate[] = [];

  for (const topic of ctx.topics) {
    if (!topic.last?.at) continue;
    const assistant = ctx.assistants.get(topic.assistantId);
    if (!assistant) continue;
    const sessionKey = `topic:${assistant.id}:${topic.id}`;
    if (usedSessions.has(sessionKey)) continue;
    candidates.push({
      item: { kind: "assistant-topic", id: sessionKey, at: topic.last.at, assistant, topic },
      sessionKey,
      multiTopicAssistantId: assistant.id,
      specific: true,
    });
  }

  for (const g of s.groups ?? []) {
    const visible = ctx.groupOf(g.id);
    // 系统建群提示没有发言人（speaker 为空），不算真实对话历史，避免首次启动把自带空群当成「继续上次」
    if (!visible || !visible.last?.at || !visible.last.speaker) continue;
    const sessionKey = `group:${visible.id}`;
    if (usedSessions.has(sessionKey)) continue;
    if (visible.parentId) {
      const parent = ctx.allGroups.get(visible.parentId);
      if (!parent) continue;
      candidates.push({
        item: { kind: "group-topic", id: sessionKey, at: visible.last.at, group: visible, parent },
        sessionKey,
        groupParentId: parent.id,
        specific: true,
      });
    } else {
      candidates.push({
        item: { kind: "group", id: sessionKey, at: visible.last.at, group: visible },
        sessionKey,
        groupParentId: visible.id,
        specific: false,
      });
    }
  }

  for (const assistant of ctx.assistants.values()) {
    if (!assistant.last?.at) continue;
    const sessionKey = `assistant:${assistant.id}`;
    if (usedSessions.has(sessionKey)) continue;
    candidates.push({
      item: { kind: "assistant", id: sessionKey, at: assistant.last.at, assistant },
      sessionKey,
      ...(assistant.topics ? { multiTopicAssistantId: assistant.id } : {}),
      specific: false,
    });
  }

  // 具体话题（助手话题、群话题）比泛对话更有「继续上次」语义；同类别按最近活跃倒序
  candidates.sort((a, b) =>
    Number(b.specific) - Number(a.specific)
    || compareIso(b.item.at, a.item.at)
    || a.item.id.localeCompare(b.item.id),
  );

  let added = 0;
  for (const candidate of candidates) {
    if (added >= slotsLeft) break;
    if (usedSessions.has(candidate.sessionKey)) continue;
    if (candidate.groupParentId && !candidate.specific && usedGroupParents.has(candidate.groupParentId)) continue;
    if (candidate.multiTopicAssistantId && !candidate.specific && usedMultiTopicAssistants.has(candidate.multiTopicAssistantId)) continue;
    items.push(candidate.item);
    usedSessions.add(candidate.sessionKey);
    if (candidate.groupParentId) usedGroupParents.add(candidate.groupParentId);
    if (candidate.multiTopicAssistantId) usedMultiTopicAssistants.add(candidate.multiTopicAssistantId);
    added += 1;
  }

  return items;
}

/** 是否有任何可见的工作或对话历史（不含隐藏/已收起助手、已删除对象或已关闭话题）。 */
export function hasHomeHistory(s: HomeFeedSource): boolean {
  const approvals = Object.values(s.approvals ?? {});
  if (approvals.some((a) => a.status === "pending" && a.source !== "job")) return true;
  const jobs = Object.values(s.jobs ?? {});
  if (jobs.some(isLive)) return true;
  const ctx = visibleHomeContext(s);
  if (jobs.some((job) => visibleDoneJob(job, ctx) !== null)) return true;
  for (const assistant of ctx.assistants.values()) {
    if (assistant.last?.at) return true;
  }
  if (ctx.topics.some((topic) => Boolean(topic.last?.at))) return true;
  for (const g of s.groups ?? []) {
    const visible = ctx.groupOf(g.id);
    if (visible?.last?.at && visible.last.speaker) return true;
  }
  return false;
}

/** 首次使用（完全无历史）时的 4 条具体、可用、不同类型的上手建议，复用 Hob 现有能力。 */
export function homeStarters(): HomeStarter[] {
  return [
    {
      id: "check-machine",
      icon: "server",
      title: t("检查电脑状态"),
      prompt: t("查看这台电脑的磁盘和内存占用"),
    },
    {
      id: "daily-brief",
      icon: "clock",
      title: t("安排每日简报"),
      prompt: t("每天早上 9 点给我一份科技新闻简报"),
    },
    {
      id: "meeting-notes",
      icon: "doc",
      title: t("整理会议纪要"),
      prompt: t("把附件里的会议记录整理成要点"),
    },
    {
      id: "mini-app",
      icon: "apps",
      title: t("做个日常小工具"),
      prompt: t("帮我做一个记录喝水和运动的每日打卡页"),
    },
  ];
}

/** 推荐里的一句：说给哪个助手、说什么。 */
export type { HomeSuggestion };

/**
 * 推荐：首页推荐（从手上的事里想出来的，服务端后台生成）在前，再补各助手最近一轮的推荐提问，
 * 最近说过话的在前；一个助手最多一句，同样的句子只说一次。凑不满四颗就少放，不凑数。
 * 只有完全新的用户（哪个助手都没说过话）才用主助手的通用例子。
 * 每颗是「说给哪个助手、说什么」；点一下就把这句话直接发给它。
 */
export function homeSuggestions(assistants: AssistantSummary[], generic: string[], items: HomeSuggestion[] = []): HomeSuggestion[] {
  const recent = [...assistants].sort((a, b) => (b.last?.at ?? "").localeCompare(a.last?.at ?? ""));
  const followUps = recent.flatMap((a) => (a.suggestions?.[0] ? [{ assistantId: a.id, text: a.suggestions[0] }] : []));
  const seen = new Set<string>();
  const all = [...items, ...followUps].filter((item) => {
    if (!item.text || seen.has(item.text)) return false;
    seen.add(item.text);
    return true;
  });
  if (all.length) return all.slice(0, SUGGESTIONS);
  if (recent.some((a) => a.last)) return [];
  const primary = assistants.find((a) => a.primary) ?? assistants[0];
  return primary ? generic.map((text) => ({ assistantId: primary.id, text })).slice(0, SUGGESTIONS) : [];
}
