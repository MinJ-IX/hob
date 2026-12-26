// 首页各组：等你处理、助手、任务、定时任务。
// 手机首页（Mobile）和桌面左栏（Sidebar）共用这一份，筛选规则在 ../home.ts，
// 两边的头部（我的 / 搜索框 / 新建）各自保留。
import { memo, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { activityParts } from "../../../shared/activity-text.ts";
import { t } from "../../../shared/i18n.ts";
import type { AssistantSummary, AssistantTopicSummary, GroupSummary, Job } from "../../../shared/types.ts";
import { plainText } from "../../../shared/plain-text.ts";
import { isFollowUpRoutine } from "../../../shared/proactive.ts";
import { assistantEndedMark, homeGroups, placeText, type AssistantRowData, type ConversationEntry } from "../home.ts";
import { assistantStatus } from "../sidebar-data.ts";
import { Icon } from "../icons.tsx";
import { ChannelBadge } from "../channel-icons.tsx";
import { Avatar, type AvatarMark } from "../sprites.tsx";
import { useRows } from "../motion.ts";
import { assistantSessionKey, closePanelPages, getState, openAssistant, openAssistantTopic, openJob, openJobs, openRoutine, select, selectGroup, setHomeFilter, setHomeOrder, shallow, useAppSelect, type State } from "../store.ts";
import { cronText, fmtElapsed, fmtList } from "../util.ts";
import { useAssistantMenu } from "./AssistantMenu.tsx";
import { useRowToPin, type PinDragTarget } from "./PinDrag.ts";
import { JOB_STATUS, StatusTag, jobStatusMeta } from "./status-meta.tsx";
import { EmptyState } from "./EmptyState.tsx";
import { GroupRow, UnreadCount } from "./Groups.tsx";

/** 行里的状态只看这几份数据：切页、打开别的对话都不牵动首页这些行。 */
type StatusSource = Pick<State, "assistants" | "jobs" | "approvals" | "delegations"> & Partial<Pick<State, "assistantTopics">>;
const pickStatus = (s: State): StatusSource => ({
  assistants: s.assistants,
  assistantTopics: s.assistantTopics,
  jobs: s.jobs,
  approvals: s.approvals,
  delegations: s.delegations,
});
const pickJobs = (s: State) => ({ jobs: s.jobs });

/** 首页那一份：分组要的数据。桌面上才关心当前选中谁（高亮用），手机上不带，切页就不重画。 */
type HomeSlice = Pick<State, "assistants" | "assistantTopics" | "groups" | "jobs" | "approvals" | "delegations" | "routines" | "query" | "tick" | "homeFilter" | "homeOrder" | "sel" | "gsel">;
const homeSlice = (s: State, marks: boolean): HomeSlice => ({
  assistants: s.assistants,
  assistantTopics: s.assistantTopics,
  groups: s.groups,
  jobs: s.jobs,
  approvals: s.approvals,
  delegations: s.delegations,
  routines: s.routines,
  query: s.query,
  tick: s.tick,
  homeFilter: s.homeFilter,
  homeOrder: s.homeOrder,
  sel: marks ? s.sel : null,
  gsel: marks ? s.gsel : null,
});
const pickHome = (s: State) => homeSlice(s, false);
const pickHomeMarked = (s: State) => homeSlice(s, true);

/**
 * 首页头像动不动：在忙的助手进页面时看一圈，之后每 30 秒再看一圈，几个在忙的轮流看、不同时动；一个助手只在一处动，免得桌面左栏加对话页满屏都在动。
 * 助手在回复、或有进行中的任务时，它的置顶或列表行在动；收到转交、对方的活还没干完时也算在忙（交出去的一方不算，它已经说完了）。
 * 桌面上正打开的那个不动（对话底部的小人在动）。
 * 任务行不动，状态那列已经有转圈；只有收起的助手折着时，由它的任务行替它动。
 */
function isBusy(s: StatusSource, a: AssistantSummary): boolean {
  const topicBusy = Boolean(a.topics && (s.assistantTopics ?? []).some((topic) => topic.assistantId === a.id && topic.busy));
  return assistantStatus({ ...a, busy: a.busy || topicBusy }, Object.values(s.jobs), Object.values(s.approvals), Object.values(s.delegations)) !== "空闲";
}

/** 在忙吗、轮到第几个看（按助手顺序给在忙的排号，头像按号错开时间看一圈）。 */
function useHomeBusy(a: AssistantSummary | undefined): { busy: boolean; slot: number } {
  const s = useAppSelect(pickStatus, shallow);
  if (!a || !isBusy(s, a)) return { busy: false, slot: 0 };
  return { busy: true, slot: s.assistants.filter((x) => isBusy(s, x)).findIndex((x) => x.id === a.id) };
}

/**
 * 头像右下角只显示最要紧的状态：等你处理（橙 ?）> 受阻（红 !）> 进行中（灰 ···）> 有新东西没看（绿色对勾）。
 * 受阻和完成未读按会话（单聊/主对话及多话题下各话题）各自判断最近结束的活与未读，未读清零后不再显示。
 */
function useMark(a: AssistantRowData, busy: boolean): AvatarMark | undefined {
  const s = useAppSelect(pickStatus, shallow);
  if (assistantStatus(a, Object.values(s.jobs), Object.values(s.approvals), Object.values(s.delegations)) === "等你处理") return "ask";
  const ended = assistantEndedMark(a, Object.values(s.jobs), Object.values(s.delegations), s.assistantTopics ?? []);
  if (ended === "stuck") return "stuck";
  if (busy) return "busy";
  if (ended === "done") return "done";
  return undefined;
}

export function Pin({
  a,
  sel,
  size = 52,
  drag,
}: {
  a: AssistantRowData;
  sel?: boolean;
  size?: number;
  /** 置顶头像可以按住拖着换位置：指针事件挂这里，拖完跟的那次点击不打开对话 */
  drag?: Pick<PinDragTarget, "handlers" | "takeMoved">;
}) {
  const menu = useAssistantMenu(a);
  const { busy, slot } = useHomeBusy(a);
  const mark = useMark(a, busy);
  // 长按弹菜单和拖动换位置都要 pointerdown：两个都调，别用一个把另一个盖掉
  return (
    <button
      className={`pin${sel ? " sel" : ""}`}
      onPointerDown={(e) => {
        menu.handlers.onPointerDown(e);
        drag?.handlers.onPointerDown(e);
      }}
      onContextMenu={menu.handlers.onContextMenu}
      onPointerMove={menu.handlers.onPointerMove}
      onPointerUp={menu.handlers.onPointerUp}
      onPointerCancel={menu.handlers.onPointerCancel}
      onClick={() => {
        if (drag?.takeMoved() || menu.takeHeld()) return;
        void openAssistant(a.id);
      }}
    >
      {drag ? <Icon name="grip" size={14} className="grip" /> : null}
      <span className="pin-face">
        {/* 数字已经说明有新消息没看，同一个头像上不再挂做完的对勾 */}
        <Avatar assistantId={a.id} sprite={a.sprite} size={size} motion={busy && !sel ? "peek" : undefined} slot={slot} mark={mark === "done" && a.unread ? undefined : mark} />
        <UnreadCount n={a.unread} />
      </span>
      <div className="nm">{a.name}</div>
      <div className="sub">{a.duty}</div>
    </button>
  );
}

/** 置顶只有一两个时放大、整体居中；三个起每行三个，最后一行不满也居中。 */
export function pinLayout(count: number): { cls: string; size: number } {
  if (count === 1) return { cls: " n1", size: 72 };
  if (count === 2) return { cls: " n2", size: 62 };
  return { cls: "", size: 52 };
}

export function AssistantRow({
  a,
  sel,
  size = 42,
  onClick,
  reorder = false,
  allowPin = true,
}: {
  a: AssistantRowData;
  sel?: boolean;
  size?: number;
  onClick?: () => void;
  reorder?: boolean;
  allowPin?: boolean;
}) {
  const menu = useAssistantMenu(a);
  const { busy, slot } = useHomeBusy(a);
  const mark = useMark(a, busy);
  // 没置顶的才能往上拖进置顶区（收起的助手也算日常这一组）
  const toPin = useRowToPin(a, reorder);
  const where = "lastTopic" in a && a.lastTopic ? t("「{topic}」", { topic: a.lastTopic }) : "";
  return (
    <button
      className={`list-row home-row${sel ? " sel" : ""}${allowPin && !a.pinned ? " can-pin" : ""}${reorder && allowPin && !a.pinned ? " reorderable" : ""}`}
      data-row={allowPin && !a.pinned ? a.id : undefined}
      {...menu.handlers}
      onPointerDown={(e) => {
        menu.handlers.onPointerDown(e);
        if (allowPin && !a.pinned) toPin.onPointerDown(e);
      }}
      onClick={() => {
        if ((allowPin && toPin.takeMoved()) || menu.takeHeld()) return;
        if (onClick) onClick();
        else void openAssistant(a.id);
      }}
    >
      <Avatar assistantId={a.id} sprite={a.sprite} size={size} motion={busy && !sel ? "peek" : undefined} slot={slot} mark={mark} />
      <div className="main">
        <div className="l1">
          <span className="nm-wrap">
            <span className="nm">{a.name}</span>
            {a.channel ? <ChannelBadge platform={a.channel.platform} /> : null}
          </span>
          <span className="tm">{fmtList(a.last?.at)}</span>
        </div>
        <div className="l2">
          <div className="pv">{a.last ? `${where}${plainText(a.last.text)}` : a.duty}</div>
          <UnreadCount n={a.unread} />
        </div>
      </div>
      {allowPin && !a.pinned ? <Icon name="grip" size={14} className="grip" /> : null}
      {toPin.ghost ? createPortal(
        <div className={`pin-ghost${toPin.ghost.over ? " over" : ""}`} style={{ left: toPin.ghost.x, top: toPin.ghost.y }}>
          <Avatar assistantId={a.id} sprite={a.sprite} size={40} />
          <span>{toPin.ghost.over ? t("松手置顶") : a.name}</span>
        </div>,
        document.body,
      ) : null}
    </button>
  );
}

/** 进行中的任务：哪个助手的、在哪个群（话题），正在做哪一步（最近一行活动）。 */
function liveText(job: Job, owner: AssistantSummary | undefined, groups: GroupSummary[]): string {
  const last = job.activity.at(-1);
  return [owner?.name, placeText(groups, job.groupId), last ? activityParts(last).join(" ") : ""].filter(Boolean).join(" · ");
}

/**
 * 点首页的任务行：先进这个任务所在的地方——群里派的进那个群（话题），助手话题进那个话题，否则进助手的对话，
 * 手机上就是对话页；再展开任务详情。都不在了就只开详情。
 */
export function openJobRow(job: Job, owner: AssistantSummary | undefined, groups: GroupSummary[], assistantTopics: AssistantTopicSummary[]) {
  const before = getState();
  const currentKey = before.gsel ?? (before.sel ? assistantSessionKey(before.sel, before.tsel) : null);
  const targetKey = job.groupId ?? assistantSessionKey(job.assistantId, job.topicId);
  const switching = targetKey !== currentKey;
  closePanelPages();
  if (job.groupId && groups.some((g) => g.id === job.groupId)) void selectGroup(job.groupId, true, false, true);
  else if (job.topicId && assistantTopics.some((topic) => topic.id === job.topicId && topic.assistantId === job.assistantId)) void openAssistantTopic(job.assistantId, job.topicId, true);
  else if (owner) void select(job.assistantId);
  const approval = Object.values(before.approvals).find((item) => item.status === "pending" && item.jobId === job.id);
  openJob(job.id, undefined, switching, approval?.id);
}

/**
 * 任务行：右边一列是时间和状态，分别和左边标题、摘要的基线对齐（见 styles.css 的 .row.job）；
 * 左边第二行只放一行摘要，占满宽度。
 */
function JobRow({
  job,
  owner,
  time,
  text,
  size,
  onClick,
  moving,
}: {
  job: Job;
  owner: AssistantSummary | undefined;
  moving?: boolean;
  time: string;
  text: string;
  size: number;
  onClick: () => void;
}) {
  const s = useAppSelect(pickJobs, shallow);
  return (
    <button className="list-row home-row job" onClick={onClick}>
      <Face owner={owner} size={size} moving={moving} />
      <span className="nm">{job.routineId ? <Icon name="clock" size={14} /> : null}{job.title}</span>
      <span className="tm">{time}</span>
      <span className="pv">{plainText(text)}</span>
      <StatusTag meta={jobStatusMeta(job, s.jobs)} />
    </button>
  );
}

function HomeFilters({ filter }: { filter: State["homeFilter"] }) {
  const options: { value: State["homeFilter"]; label: string }[] = [
    { value: "all", label: t("全部") },
    { value: "assistants", label: t("助手") },
    { value: "jobs", label: t("任务") },
    { value: "routines", label: t("定时任务") },
  ];
  return (
    <div className="hob-chips" role="tablist" aria-label={t("首页筛选")}>
      {options.map((option) => (
        <button
          key={option.value}
          className={`hob-chip${filter === option.value ? " on" : ""}`}
          role="tab"
          aria-selected={filter === option.value}
          onClick={() => setHomeFilter(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function ConversationRows({ rows, size, assistantId, groupId, reorder, allowPin }: { rows: ConversationEntry[]; size: number; assistantId?: string; groupId?: string; reorder: boolean; allowPin: boolean }) {
  const animated = useRows(rows, (row) => row.id);
  return <>{animated.map(({ item: row, key, state }) => <div key={key} className={`home-row-wrap ${state}`}>
    {row.kind === "assistant"
      ? <AssistantRow a={row.a} size={size} sel={row.id === assistantId} reorder={reorder} allowPin={allowPin} />
      : <GroupRow g={row.g} size={size} sel={row.id === groupId} reorder={reorder} allowPin={allowPin} />}
  </div>)}</>;
}

function Section({ title, more, children }: { title: string; more?: ReactNode; children: ReactNode }) {
  return (
    <>
      <div className="gt">
        <span>{title}</span>
        {more}
      </div>
      {children}
    </>
  );
}

function Face({ owner, size, moving }: { owner: AssistantSummary | undefined; size: number; moving?: boolean }) {
  const { slot } = useHomeBusy(owner);
  if (!owner) return <span style={{ width: size, flex: "none" }} />;
  return <Avatar assistantId={owner.id} sprite={owner.sprite} size={size} motion={moving ? "peek" : undefined} slot={slot} />;
}

/** 空的那一组显示提示。 */
function Slot({ title, text, icon }: { title: string; text: string; icon: "user" | "tasks" | "clock" }) {
  return (
    <Section title={title}>
      <EmptyState size="compact" icon={icon} title={text} />
    </Section>
  );
}

/**
 * 置顶下面那一串（等你处理、助手、任务、定时任务；收起的助手默认折起来，和手机一样）。
 * 行高（size）按各边的列表来：手机 36，桌面左栏 42。
 * markSel 只在桌面用：高亮当前打开的助手。
 */
export const HomeSections = memo(function HomeSections({ size = 42, markSel = false }: { size?: number; markSel?: boolean }) {
  const s = useAppSelect(markSel ? pickHomeMarked : pickHome, shallow);
  const [folded, setFolded] = useState(true);
  // 固定顺序下点「编辑」才出拖动把手：平时手指在列表上是滚动
  const [editing, setEditing] = useState(false);
  const g = useMemo(
    () => homeGroups(s),
    [s.assistants, s.assistantTopics, s.groups, s.jobs, s.approvals, s.delegations, s.routines, s.query, s.tick, s.homeFilter, s.homeOrder],
  );
  const filter = g.searching ? "all" : s.homeFilter ?? "all";
  const order = s.homeOrder ?? "recent";
  const owner = (id: string) => s.assistants.find((a) => a.id === id);
  const showHidden = !folded || g.searching;

  return (
    <>
      {!g.searching ? <HomeFilters filter={filter} /> : null}

      {(filter === "all" || filter === "assistants") && g.attention.length ? (
        <Section title={t("等你处理")}>
          <ConversationRows rows={g.attention} size={size} assistantId={markSel ? s.sel ?? undefined : undefined} groupId={markSel ? s.gsel ?? undefined : undefined} reorder={false} allowPin={false} />
        </Section>
      ) : null}

      {(filter === "all" || filter === "assistants") && (g.rows.length || g.hidden.length) ? (
        <Section
          title={t("助手")}
          more={<span className="home-order-bar">
            {order === "custom" ? (
              <button className={`more home-edit${editing ? " on" : ""}`} onClick={() => setEditing((v) => !v)}>{editing ? t("完成") : t("编辑")}</button>
            ) : null}
            <button className="more home-order" onClick={() => { setEditing(false); setHomeOrder(order === "recent" ? "custom" : "recent"); }}>
              <Icon name="updown" size={12} />{order === "recent" ? t("最近活跃") : t("固定顺序")}
            </button>
          </span>}
        >
          <ConversationRows rows={g.rows} size={size} assistantId={markSel ? s.sel ?? undefined : undefined} groupId={markSel ? s.gsel ?? undefined : undefined} reorder={order === "custom" && editing} allowPin />
          {g.hidden.length && !g.searching ? (
            <button className="fold" onClick={() => setFolded((v) => !v)}>
              <span>{t("收起的助手")}</span>
              <span>
                {g.hidden.length}
                <Icon name={folded ? "chev" : "down"} size={13} />
              </span>
            </button>
          ) : null}
          <div className={`expand${showHidden ? " open" : ""}`} inert={!showHidden}>
            <div>
              {g.hidden.map((a) => <AssistantRow key={a.id} a={a} size={size} sel={markSel && a.id === s.sel} reorder={order === "custom" && editing} />)}
            </div>
          </div>
        </Section>
      ) : null}

      {(filter === "all" || filter === "jobs") && g.tasks.length ? (
        <Section
          title={t("任务")}
          more={<button className="more" onClick={() => openJobs()}>{t("全部")}</button>}
        >
          {g.tasks.map((job) => {
            const live = job.status === "running" || job.status === "queued" || job.status === "waiting";
            return (
              <JobRow
                key={job.id}
                job={job}
                owner={owner(job.assistantId)}
                moving={false}
                time={live ? fmtElapsed(job.startedAt ?? job.createdAt) : fmtList(job.endedAt ?? job.createdAt)}
                text={live ? liveText(job, owner(job.assistantId), s.groups) : job.summary || job.statusReason || ""}
                size={size}
                onClick={() => openJobRow(job, owner(job.assistantId), s.groups, s.assistantTopics ?? [])}
              />
            );
          })}
        </Section>
      ) : null}

      {(filter === "all" || filter === "routines") && g.routines.length ? (
        <Section title={t("定时任务")}>
          {g.routines.map((r) => {
            const run = r.runs[0];
            return (
              <button
                className="list-row home-row"
                key={r.id}
                onClick={() => {
                  closePanelPages();
                  if (r.groupId && s.groups.some((group) => group.id === r.groupId)) void selectGroup(r.groupId, true, false, true);
                  else if (r.topicId && (s.assistantTopics ?? []).some((topic) => topic.id === r.topicId && topic.assistantId === r.assistantId)) void openAssistantTopic(r.assistantId, r.topicId, true);
                  else void select(r.assistantId);
                  openRoutine(r.id);
                }}
              >
                <Face owner={owner(r.assistantId)} size={size} />
                <div className="main">
                  <div className="l1">
                    <span className="nm">{r.name}</span>
                    {isFollowUpRoutine(r) ? <span className="tag">{t("跟进")}</span> : null}
                    <span className="tm">{cronText(r.schedules[0] ?? "")}</span>
                  </div>
                  <div className="pv">
                    {run ? <>{t("上次运行")} {fmtList(run.at)} · {run.status === "handed" ? t("交给群主") : <StatusTag meta={JOB_STATUS[run.status]} />}</> : t("尚未运行")}
                  </div>
                </div>
              </button>
            );
          })}
        </Section>
      ) : null}

      {g.empty ? (
        filter === "assistants" ? <Slot title={t("助手")} icon="user" text={t("助手会显示在这里")} />
          : filter === "jobs" ? <Slot title={t("任务")} icon="tasks" text={t("分派的任务会显示在这里")} />
            : filter === "routines" ? <Slot title={t("定时任务")} icon="clock" text={t("定时任务会显示在这里")} />
              : <>
                <Slot title={t("任务")} icon="tasks" text={t("分派的任务会显示在这里")} />
                <Slot title={t("定时任务")} icon="clock" text={t("定时任务会显示在这里")} />
              </>
      ) : null}
    </>
  );
});
