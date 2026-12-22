// 对话条目的渲染：气泡、选择题、任务卡、草稿卡、文件卡、灰字提示。
import { currentLocale, t, tIn } from "../../../shared/i18n.ts";
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { Approval, ApprovalOption, AssistantSummary, Delegation, Draft, FillLoginCandidate, LoginApprovalScope, GroupItem, GroupSummary, Item, Job, NoteIcon, SedimentStatus } from "../../../shared/types.ts";
import { attachmentName, isImagePath } from "../../../shared/media.ts";
import { plainText as plain } from "../../../shared/plain-text.ts";
import { isRoutineDueNote } from "../../../shared/routine-note.ts";
import { Markdown } from "./Markdown.tsx";
import { splitTables } from "../markdown.ts";
import { AppCard } from "./Apps.tsx";
import { MediaCard } from "./MediaCard.tsx";
import { ImageGenCard } from "./ImageGen.tsx";
import { Brief } from "./Brief.tsx";
import { spokenPreview, topicFace } from "../topics.ts";
import { PhotoStack } from "./PhotoStack.tsx";
import { HOLD_MS } from "./hold-menu.ts";
import { ReplyInput } from "./ReplyInput.tsx";
import { StopJobButton } from "./StopJobButton.tsx";
import { Avatar } from "../sprites.tsx";
import { Icon, type IconName } from "../icons.tsx";
import { VirtualList, type VirtualRow, type VirtualViewportProps } from "./VirtualList.tsx";
import { fileIcon } from "../file-icons.ts";
import { flashItem, isFresh, prefersReducedMotion, useLeave } from "../motion.ts";
import { copyText } from "../clipboard.ts";
import { useDesktopScreens } from "../desktop-screens.ts";
import { desktopCatalogOf } from "../panel-stack.ts";
import {
  answer,
  createDraft,
  fileUrl,
  discardPending,
  getState,
  pendingKeyOf,
  pendingOf,
  photoUrl,
  retryPending,
  focusComposer,
  jumpToCurrentItem,
  jumpToDelegation,
  jumpToHandback,
  openAssistantTopic,
  openAddProvider,
  openFilePreview,
  openLoginDesktop,
  openNoteGroup,
  openJob,
  openTextReader,
  openTurn,
  replyJob,
  retryDelegation,
  saveLoginCapture,
  saveLoginEntry,
  select,
  selectGroup,
  setNotice,
  setQuote,
  setText,
  shallow,
  switchLoginSelf,
  toggleStar,
  useAppSelect,
} from "../store.ts";
import { fmtDuration, fmtElapsed, fmtList, fmtWhen, isToday, needDivider } from "../util.ts";
import { jobReason, jobRoundView } from "../steps.ts";
import { actionsFor, menuPosition, moveSwipe, swipeOffset, swipeReply, type SwipeState } from "../message-menu.ts";
import { DELEGATION_STATUS, JOB_STATUS, StatusTag, jobStatusIcon, jobStatusMeta, sedimentText } from "./status-meta.tsx";
import { membersOf } from "./Groups.tsx";
import { Disclosure } from "./Disclosure.tsx";
import { CardView } from "./CardView.tsx";
import { approvalAnswerFromAction, approvalToCardRecord } from "../approval-card.ts";
import type { CardActionRequest, CardText } from "../../../shared/cards.ts";
import type { CardRecord } from "../../../shared/types.ts";
import { cardRecordPlainText, mayHaveInlineCards, parseReply, replyPlainText, type ReplySegment } from "simple-intelligent-ui";
import { DEFAULT_CARD_MESSAGES, InlineCardMessage, ZH_CARD_MESSAGES } from "simple-intelligent-ui/react";
import { hasMermaidFence, splitMermaidMarkdown } from "simple-intelligent-ui/mermaid";
import { inlineCardRecordsForPlainText, resolveInlineCardRecord } from "../../../shared/cards.ts";

/* ---------------- markdown ---------------- */

/* ---------------- 单项 ---------------- */

const NOTE_ICON: Record<NoteIcon, IconName> = {
  memory: "mem",
  skill: "book",
  rule: "rule",
  routine: "clock",
  split: "split",
  info: "info",
  webhook: "key",
};

function NoteWithDetail({ icon, text, detail, fresh, itemId, onOpenTarget }: { icon: NoteIcon; text: string; detail: string; fresh: boolean; itemId?: string; onOpenTarget?: () => void }) {
  const long = detail.split("\n").length > 2 || detail.length > 180;
  const [open, setOpen] = useState(false);
  return (
    <div className={`sys sys-why${fresh ? " enter-fade" : ""}`} data-item-id={itemId}>
      {icon !== "split" ? <Icon name={NOTE_ICON[icon]} size={14} /> : null}
      {long ? (
        <Disclosure className="sys-why-disclosure" label={text} open={open} onToggle={() => setOpen(value => !value)}>
          <div className="why">{detail}</div>
          {onOpenTarget ? <button className="sys-group" onClick={onOpenTarget}>{t("前往话题")}</button> : null}
        </Disclosure>
      ) : (
        <div className="sys-why-body">
          <div>{text}</div>
          <div className="why">{detail}</div>
          {onOpenTarget ? <button className="sys-group" onClick={onOpenTarget}>{t("前往话题")}</button> : null}
        </div>
      )}
    </div>
  );
}


/** 触屏没有悬停：用长按菜单代替悬停工具行。 */
function useNoHover(): boolean {
  const [no, setNo] = useState(() => window.matchMedia("(hover: none)").matches);
  useEffect(() => {
    const mq = window.matchMedia("(hover: none)");
    const sync = () => setNo(mq.matches);
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  return no;
}

export function starConversation(s: { gsel: string | null; sel: string | null; tsel: string | null }): { kind: "group" | "topic" | "assistant"; id: string } {
  if (s.gsel) return { kind: "group", id: s.gsel };
  if (s.tsel) return { kind: "topic", id: s.tsel };
  return { kind: "assistant", id: s.sel ?? "" };
}

/** 气泡下方的一行工具：回复（引用摘要）/ 复制（原文）。 */
function isStarredInState(
  s: { conversationStars?: Record<string, string[]>; stars: { conversation: { kind: string; id: string }; itemId: string }[] },
  conv: { kind: string; id: string },
  itemId: string,
): boolean {
  const ids = s.conversationStars?.[`${conv.kind}:${conv.id}`];
  if (ids) return ids.includes(itemId);
  return s.stars.some((star) => star.conversation.kind === conv.kind && star.conversation.id === conv.id && star.itemId === itemId);
}

const Tools = memo(function Tools({
  text,
  getCopyText,
  itemId,
  onOpenTurn,
  menu = false,
  close,
}: {
  text: string;
  getCopyText?: () => string;
  itemId: string;
  onOpenTurn?: () => void;
  menu?: boolean;
  close?: () => void;
}) {
  const { convKind, convId, starred } = useAppSelect((s) => {
    const conv = starConversation(s);
    return {
      convKind: conv.kind,
      convId: conv.id,
      starred: isStarredInState(s, conv, itemId),
    };
  }, shallow);
  const conversation = { kind: convKind, id: convId };
  const [copied, setCopied] = useState(false);
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const copy = async () => {
    if (!(await copyText(getCopyText ? getCopyText() : text))) {
      setNotice(t("复制失败：浏览器不允许写入剪贴板"));
      return;
    }
    if (menu) { close?.(); return; }
    setCopied(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <>
    {starred ? <span className="message-star"><Icon name="starFilled" size={12} /></span> : null}
    <div className={`tools${menu ? " menu" : ""}`}>
      <button
        title={t("回复")}
        aria-label={t("回复")}
        onClick={() => {
          setQuote({ itemId, text: plain(text).slice(0, 60) });
          focusComposer();
          close?.();
        }}
      >
        <Icon name="reply" size={16} />{menu ? t("回复") : null}
      </button>
      <button title={starred ? t("取消收藏") : tIn("消息", "收藏")} aria-label={starred ? t("取消收藏") : tIn("消息", "收藏")} onClick={() => void toggleStar(conversation, itemId)}><Icon name={starred ? "starFilled" : "star"} size={16} /></button>
      <button
        className={copied ? "copied" : ""}
        title={copied ? t("已复制") : t("复制")}
        aria-label={copied ? t("已复制") : t("复制")}
        onClick={() => void copy()}
      >
        <Icon name={copied ? "check" : "copy"} size={16} />{menu ? t("复制") : null}
      </button>
      {onOpenTurn ? (
        <button
          title={t("查看过程")}
          aria-label={t("查看过程")}
          onClick={() => {
            onOpenTurn();
            close?.();
          }}
        >
          <Icon name="tasks" size={16} />{menu ? t("查看过程") : null}
        </button>
      ) : null}
    </div>
    </>
  );
});

type Popup = { anchor: HTMLElement; item: Item | GroupItem; text: string; right: boolean };

function MessagePopup({ popup, close, selectText, closing }: { popup: Popup; close: () => void; selectText: () => void; closing: boolean }) {
  const groupSpeaker = "speaker" in popup.item && typeof popup.item.speaker === "string" && popup.item.speaker !== "user" ? popup.item.speaker : null;
  const { convKind, convId, starred, assistantId, topicId, groupId } = useAppSelect((s) => {
    const conv = starConversation(s);
    return {
      convKind: conv.kind,
      convId: conv.id,
      starred: isStarredInState(s, conv, popup.item.id),
      assistantId: s.gsel ? groupSpeaker : s.sel,
      topicId: s.gsel ? null : s.tsel,
      groupId: s.gsel ?? null,
    };
  }, shallow);
  const conversation = { kind: convKind, id: convId };
  const hasTurn = popup.item.kind === "assistant" && !popup.item.streaming && Boolean(popup.item.turn?.tools) && Boolean(assistantId);
  const actions = actionsFor(popup.item.kind, { hasTurn });
  const menu = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ top: number; left: number; above: boolean } | null>(null);
  useLayoutEffect(() => {
    const el = popup.anchor;
    const oldStyle = el.getAttribute("style");
    el.classList.remove("message-press");
    el.style.transition = "none";
    el.style.transform = "none";
    const box = el.getBoundingClientRect();
    const pos = menuPosition(box, { top: 0, left: 0, right: window.innerWidth, bottom: window.innerHeight }, popup.right, actions.length);
    const placeholder = document.createElement("div");
    const computed = getComputedStyle(el);
    const { padding, backgroundColor, border } = computed;
    placeholder.style.cssText = `width:${box.width}px;height:${box.height}px;flex:none;box-sizing:border-box;margin:${computed.margin};align-self:${computed.alignSelf}`;
    el.before(placeholder);
    el.classList.add("message-lifted");
    el.setAttribute("popover", "manual");
    Object.assign(el.style, { position: "fixed", left: `${box.left}px`, top: `${pos.bubbleTop}px`, width: `${box.width}px`, maxWidth: `${box.width}px`, margin: "0", padding, backgroundColor, border, maxHeight: pos.maxHeight === undefined ? "none" : `${pos.maxHeight}px`, overflow: pos.maxHeight === undefined ? "visible" : "auto" });
    if (pos.maxHeight !== undefined) el.classList.add("message-scrollable");
    el.showPopover();
    el.style.removeProperty("transform");
    el.style.removeProperty("transition");
    setPosition({ top: pos.top, left: pos.left, above: pos.top < pos.bubbleTop });
    const backdrop = (event: PointerEvent) => {
      if (event.target !== el) return;
      const r = el.getBoundingClientRect();
      if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) { event.stopPropagation(); close(); }
    };
    el.addEventListener("pointerdown", backdrop);
    // 浮起时手指还按着：这时就能选字，系统会把同一次长按接着当成选字。先清掉已有选区，松手后才放开选字
    window.getSelection()?.removeAllRanges();
    const allowSelect = () => el.classList.add("message-selectable");
    const ends = ["pointerup", "touchend", "touchcancel"] as const;
    for (const type of ends) document.addEventListener(type, allowSelect, { once: true, capture: true });
    return () => {
      for (const type of ends) document.removeEventListener(type, allowSelect, { capture: true });
      el.removeEventListener("pointerdown", backdrop);
      if (el.matches(":popover-open")) el.hidePopover();
      el.removeAttribute("popover");
      el.scrollTop = 0;
      el.scrollLeft = 0;
      el.classList.remove("message-lifted", "message-scrollable", "message-closing", "message-selectable");
      if (oldStyle === null) el.removeAttribute("style"); else el.setAttribute("style", oldStyle);
      placeholder.remove();
    };
  }, [popup, close]);
  useLayoutEffect(() => { popup.anchor.classList.toggle("message-closing", closing); }, [popup, closing]);
  useLayoutEffect(() => { if (position) menu.current?.showPopover(); }, [position]);
  if (!position) return null;
  const run = (action: string) => {
    if (action === "reply") { setQuote({ itemId: popup.item.id, text: plain(popup.text).slice(0, 60) }); focusComposer(); close(); }
    if (action === "copy") void copyText(popup.text).then((ok) => { if (!ok) setNotice(t("复制失败：浏览器不允许写入剪贴板")); close(); });
    if (action === "star") { void toggleStar(conversation, popup.item.id); close(); }
    if (action === "select") selectText();
    if (action === "job" && popup.item.kind === "job") { openJob(popup.item.jobId); close(); }
    if (action === "turn" && assistantId) {
      openTurn(assistantId, popup.item.id, { ...(topicId ? { topicId } : {}), ...(groupId ? { groupId } : {}) });
      close();
    }
  };
  return createPortal(<div ref={menu} popover="manual" className={`message-popup-menu${popup.right ? " right" : ""}${position.above ? " above" : ""}${closing ? " closing" : ""}`} style={{ top: position.top, left: position.left }} onPointerDown={(event) => {
    if (event.target !== event.currentTarget) return;
    const r = event.currentTarget.getBoundingClientRect();
    if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) close();
  }}>
    {actions.map((action) => <button key={action} onClick={() => run(action)}>
      <span>{action === "reply" ? t("回复") : action === "copy" ? t("复制") : action === "select" ? t("选择文字") : action === "star" ? (starred ? t("取消收藏") : tIn("消息", "收藏")) : action === "turn" ? t("查看过程") : t("查看任务详情")}</span>
      <Icon name={action === "reply" ? "reply" : action === "copy" ? "copy" : action === "select" ? "textSelect" : action === "star" ? (starred ? "starFilled" : "star") : action === "turn" ? "tasks" : "chev"} size={17} />
    </button>)}
  </div>, document.body);
}

function jumpToQuote(event: React.MouseEvent<HTMLElement>, itemId: string) {
  if (typeof jumpToCurrentItem === "function") {
    void jumpToCurrentItem(itemId);
    return;
  }
  const list = event.currentTarget.closest(".col");
  const target = [...(list?.querySelectorAll<HTMLElement>(".message-row[data-item-id]") ?? [])].find((row) => row.dataset.itemId === itemId);
  if (target) flashItem(target.classList.contains("message-card-gesture") ? target.querySelector<HTMLElement>(".jobcard, .q, .igen, .filecard, .imgcard, .media-audio, .media-video") ?? target : target);
}

/** 每条消息工具行的状态。 */
type ToolsState = { start?: (event: React.PointerEvent) => void; touch: boolean; distance: number; ready: boolean };

/** 结束了的任务用了多久；没开始跑就结束的（排队时被停）不显示。 */
function took(job: Job): string | undefined {
  const ms = job.durationMs ?? (job.startedAt && job.endedAt ? Date.parse(job.endedAt) - Date.parse(job.startedAt) : undefined);
  return ms === undefined ? undefined : fmtDuration(ms);
}

function sameArrayRef<T>(a: readonly T[], b: readonly T[]): boolean {
  return a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
}

type AssistantFace = { id: string; name: string; sprite: string; topics?: AssistantSummary["topics"] };
function sameAssistantFace(a: AssistantFace | null, b: AssistantFace | null): boolean {
  return a === b || (Boolean(a && b) && a!.id === b!.id && a!.name === b!.name && a!.sprite === b!.sprite && a!.topics === b!.topics);
}
function sameAssistantFaces(a: readonly (AssistantFace | null)[], b: readonly (AssistantFace | null)[]): boolean {
  return a.length === b.length && a.every((x, i) => sameAssistantFace(x, b[i]!));
}

const JobCard = memo(function JobCard({ job: current, round, fresh, itemId }: { job: Job; round?: number; fresh: boolean; itemId: string }) {
  const job = jobRoundView(current, round);
  const past = job !== current; // 续做之前的那几轮：停在那一轮结束时，没有按钮
  const [replying, setReplying] = useState(false);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const sendReply = async () => {
    const value = text.trim();
    if (!value || sending) return;
    setSending(true);
    const ok = await replyJob(job.id, value);
    setSending(false);
    if (ok) { setText(""); setReplying(false); }
  };
  const [swapped, setSwapped] = useState(false); // 状态刚变过：图标播淡出／弹一下
  const reply = useLeave(replying, 200);
  const running = job.status === "running";
  // 只有正在跑的任务卡跟着定时 tick 刷新用时，已结束的任务不重画
  useAppSelect((s) => (running ? s.tick : 0));
  const canReply = !past && (running || job.status === "waiting");
  const bad = job.status === "stuck" || job.status === "failed";
  const reason = jobReason(job);
  const owner = useAppSelect((s) => {
    const a = s.assistants.find((x) => x.id === job.assistantId);
    return a ? { id: a.id, name: a.name, sprite: a.sprite } : null;
  }, sameAssistantFace);
  const waitTitle = useAppSelect((s) => (job.status === "queued" && job.after?.length === 1 ? s.jobs[job.after[0]!]?.title : undefined));
  const waitJobs = useMemo(
    () => (job.status === "queued" && job.after?.length === 1 && waitTitle ? ({ [job.after[0]!]: { title: waitTitle } } as Record<string, Job>) : ({} as Record<string, Job>)),
    [job.status, job.after, waitTitle],
  );

  // 沉淀状态：每一轮显示自己那一份；沉淀被接着说停下时这一行淡出
  const kept = useRef<SedimentStatus | undefined>(undefined);
  if (job.sediment) kept.current = job.sediment;
  const sedimentLeave = useLeave(!!job.sediment, 200);
  const sediment = sedimentLeave.mounted ? (job.sediment ?? kept.current) : undefined;

  // 状态变了才播，历史里的卡片不播
  const before = useRef(job.status);
  useEffect(() => {
    if (before.current === job.status) return;
    before.current = job.status;
    setSwapped(true);
    const timer = window.setTimeout(() => setSwapped(false), 400);
    return () => window.clearTimeout(timer);
  }, [job.status]);

  return (
    <div className={`hov${fresh ? " enter" : ""}`} id={past ? undefined : `job-${job.id}`} data-item-id={itemId}>
      <div
        className="b jobcard"
        role="button"
        tabIndex={0}
        onClick={() => openJob(job.id, round ?? 0)}
        onKeyDown={(event) => {
          if (event.key === "Enter") openJob(job.id, round ?? 0);
        }}
      >
        <div className="tt">
          {owner ? <span className="jav"><Avatar assistantId={owner.id} sprite={owner.sprite} size={40} /></span> : null}
          <span className="jt">{job.routineId ? <Icon name="clock" size={14} /> : null}{job.title}</span>
          <span className="stline">
            <StatusTag meta={jobStatusMeta(job, waitJobs)} card animated swapped={swapped}>
              {running ? ` · ${fmtElapsed(job.startedAt ?? job.createdAt)}` : took(job) ? ` · ${t("用时 {duration}", { duration: took(job)! })}` : null}
            </StatusTag>
          </span>
        </div>
        {/* 任务在跑、有待办时：标题下面一块浅底，写做到哪儿了 */}
        {/* 说明块：状态原因和沉淀状态放进标题下面的浅底块；都没有就不出现 */}
        {reason || sediment ? <div className={`jnote${!reason && sedimentLeave.leaving ? " leaving" : ""}`}>
          {reason ? <div className={`jnote-row${bad ? " bad" : ""}`}><span className="clamp">{reason}</span></div> : null}
          {sediment ? <div className={`jnote-row${sediment.status === "failed" ? " bad" : ""}`}>
            <Icon name={sediment.status === "running" ? "spin" : "book"} size={13} className={sediment.status === "running" ? "spin" : undefined} />
            <span>{sedimentText(sediment)}</span>
          </div> : null}
        </div> : null}
        {canReply || running ? (
          <div className="acts">
            {canReply ? (
              <button
                className={`hob-btn hob-btn-sm job-reply${replying ? " selected" : ""}`}
                aria-pressed={replying}
                onClick={(event) => {
                  event.stopPropagation();
                  setReplying((value) => !value);
                }}
              >
                <Icon name="edit" size={14} />
                {t("补充要求")}
              </button>
            ) : null}
            {running ? <StopJobButton jobId={job.id} /> : null}
          </div>
        ) : null}
        {reply.mounted ? (
          <div className={`replywrap${reply.leaving ? " leaving" : ""}`} onClick={(event) => event.stopPropagation()}>
            <div className="replyclip">
              <ReplyInput value={text} onChange={setText} sending={sending} placeholder={t("补充说明或更正方向")} onSend={sendReply} onCancel={() => setReplying(false)} autoFocus />
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
});

const DraftCard = memo(function DraftCard({ draft }: { draft: Draft }) {
  const [showInstructions, setShowInstructions] = useState(false);
  const [topics, setTopics] = useState(Boolean(draft.topics));
  useEffect(() => setTopics(Boolean(draft.topics)), [draft.topics]);
  const created = Boolean(draft.status === "created" && draft.createdAssistantId);
  // 建好以后：头像跟着新助手走，细节收起来，留职责和「查看」
  const made = useAppSelect((s) => {
    if (!created) return null;
    const a = s.assistants.find((x) => x.id === draft.createdAssistantId);
    return a ? { id: a.id, name: a.name, sprite: a.sprite, topics: a.topics } : null;
  }, sameAssistantFace);
  // 卡片上的头像按 draft.sprite 指向的头像在当前这一套里取图：和建成后的样子一致
  // 建出来的助手归档了：点过去也没这人了，就说明一下
  const archived = created && !made;
  const modeValue = created ? Boolean(made?.topics ?? draft.topics) : topics;
  return (
    <div className="draft">
        <div className="top">
          <Avatar assistantId={made?.id} sprite={made?.sprite ?? draft.sprite} size={46} />
          <div>
            <div className="dn">{draft.name}</div>
            <div className="ds">{draft.status === "created" ? t("新助手 · 已创建") : t("新助手 · 草稿")}</div>
          </div>
        </div>
        <div className="kv">
          <span className="k">{tIn("助手", "职责")}</span>
          <span>{draft.dutyLong}</span>
        </div>
        {draft.cwd ? (
          <div className="kv">
            <span className="k">{t("工作目录")}</span>
            <span>{draft.cwd}</span>
          </div>
        ) : null}
        <div className="kv">
          <span className="k">{t("对话方式")}</span>
          {created ? (
            <span>{modeValue ? t("多话题") : t("单会话")}</span>
          ) : (
            <div className="seg draft-mode-seg" role="group" aria-label={t("对话方式")} style={{ "--seg-count": 2, "--seg-index": topics ? 1 : 0 } as React.CSSProperties}>
              <button type="button" className={!topics ? "on" : undefined} aria-pressed={!topics} onClick={() => setTopics(false)}>{t("单会话")}</button>
              <button type="button" className={topics ? "on" : undefined} aria-pressed={topics} onClick={() => setTopics(true)}>{t("多话题")}</button>
            </div>
          )}
        </div>
        {draft.instructions ? <Disclosure className="draft-instructions-disclosure" label={t("补充提示词")} count={draft.instructions.split("\n").length} open={showInstructions} onToggle={() => setShowInstructions(value => !value)}><div className="draft-instructions">{draft.instructions}</div></Disclosure> : null}
        <div className={`expand${created ? "" : " open"}`} inert={Boolean(created)}>
          <div>
            <div className="kv">
              <span className="k">{t("定时任务")}</span>
              <span className={draft.routinesText ? undefined : "none"}>{draft.routinesText || t("没有")}</span>
            </div>
            <div className="kv">
              <span className="k">{t("执行前确认")}</span>
              <span className={draft.askFirst.length ? undefined : "none"}>{draft.askFirst.join(" · ") || t("没有")}</span>
            </div>
          </div>
        </div>
        <div className="acts swap" style={{ marginTop: 12 }}>
          <div className={created ? "off" : undefined}>
            <button className="hob-btn hob-btn-primary" onClick={() => void createDraft(draft.id, { topics })}>
              {t("创建")}
            </button>
            <button
              className="hob-btn"
              onClick={() => {
                setText(t("请修改草稿："));
                focusComposer();
              }}
            >
              {t("修改草稿")}
            </button>
          </div>
          <div className={created ? undefined : "off"}>
            <button className="hob-btn hob-btn-primary" disabled={archived} onClick={() => void select(draft.createdAssistantId!)}>
              {archived ? t("已归档") : t("已创建 · 查看")}
            </button>
          </div>
        </div>
    </div>
  );
});

const DelegationCard = memo(function DelegationCard({ delegation, fresh, itemId }: { delegation: Delegation; fresh: boolean; itemId?: string }) {
  const previousStatus = useRef(delegation.status);
  const changed = previousStatus.current !== delegation.status;
  useEffect(() => { previousStatus.current = delegation.status; }, [delegation.status]);
  const target = useAppSelect((s) => {
    const a = s.assistants.find((x) => x.id === delegation.to);
    return a ? { id: a.id, name: a.name, sprite: a.sprite } : null;
  }, sameAssistantFace);
  const name = target?.name ?? delegation.to;
  const jobs = useAppSelect((s) => delegation.jobIds.map((id) => s.jobs[id]), sameArrayRef);
  const approvals = useAppSelect(
    (s) => Object.values(s.approvals).filter((approval) => approval.status === "pending" && (delegation.approvalIds ?? []).includes(approval.id) && approval.source !== "job"),
    sameArrayRef,
  );
  return (
    <div className={`hov${fresh ? " enter" : ""}`} id={`delegation-${delegation.id}`} data-item-id={itemId}>
      {/* 整张卡点进接手的助手（和任务卡一样整张可点、悬停整张变底色）；里面的任务行、提问、按钮各管各的 */}
      <div
        className="b jobcard delegation-card"
        role="button"
        tabIndex={0}
        title={t("打开「{name}」", { name })}
        onClick={(event) => { if (!(event.target as HTMLElement).closest("button, input, textarea, a, .b.q")) void jumpToDelegation(delegation.to, delegation.id, true); }}
        onKeyDown={(event) => { if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); void jumpToDelegation(delegation.to, delegation.id, true); } }}
      >
        <div className="tt">
          {target ? <span className="jav"><Avatar assistantId={target.id} sprite={target.sprite} size={40} /></span> : null}
          <span className="jt">{t("交给「{name}」", { name })}</span>
          <span key={delegation.status} className={changed ? "status-fade" : undefined}><StatusTag meta={DELEGATION_STATUS[delegation.status]} card /></span>
        </div>
        {jobs.map((job, idx) => {
          const id = delegation.jobIds[idx]!;
          // 卡头已经写了总状态，这里每个任务只给图标（悬停看文字），不再重复「待确认」这类字
          return job ? (
            <button className={`delegation-job ${job.status}`} key={id} onClick={() => openJob(id)} title={JOB_STATUS[job.status].text}>
              {jobStatusIcon(job.status, 14, 2)}
              <span>{job.title}</span>
              <Icon name="chev" size={14} className="go" />
            </button>
          ) : null;
        })}
        {approvals.map((approval) => <QuestionCard key={approval.id} approval={approval} fresh={false} />)}
        {delegation.status === "interrupted" ? (
          <div className="delegation-actions">
            <button onClick={() => void retryDelegation(delegation.id)}>{t("重新转交")}</button>
          </div>
        ) : null}
      </div>
    </div>
  );
});

const ApprovalCard = memo(function ApprovalCard({ approval, fresh }: { approval: Approval; fresh: boolean }) {
  const record = useMemo(() => approvalToCardRecord(approval), [approval]);
  return (
    <CardView
      record={record}
      fresh={fresh}
      bare
      disableIncompleteSubmit
      onSubmit={async (request) => {
        const body = approvalAnswerFromAction(approval, request);
        if (body) await answer(approval.id, body);
      }}
    />
  );
});

const QuestionCard = memo(function QuestionCard({ approval, fresh }: { approval: Approval; fresh: boolean }) {
  if (approval.browserHandoff) return <BrowserHandoffCard approval={approval} fresh={fresh} />;
  if (approval.login?.fillNewPassword) return <FillNewPasswordCard approval={approval} fresh={fresh} />;
  if (approval.login?.fillLogin) return <FillLoginCard approval={approval} fresh={fresh} />;
  if (approval.login?.entry) return <LoginEntryCard approval={approval} fresh={fresh} />;
  return approval.login ? <BrowserHandoffCard approval={approval} fresh={fresh} /> : <ApprovalCard approval={approval} fresh={fresh} />;
});

/** 批准卡、录入卡上点了「我自己登录」：同一张卡换成「在浏览器打开」交接卡的样子，还挂着等用户登完 */
function SelfLoginCard({ approval, fresh }: { approval: Approval; fresh: boolean }) {
  return <BrowserHandoffCard approval={approval} fresh={fresh} />;
}

/** 「我自己登录」的文字按钮：放按钮行最左边，右边仍是原来的按钮 */
function SelfLoginButton({ approvalId, disabled = false, chosen = false }: { approvalId: string; disabled?: boolean; chosen?: boolean }) {
  return <button className={`hob-btn hob-btn-ghost qfill-self${chosen ? " hc-btn-chosen" : ""}`} disabled={disabled} aria-pressed={chosen ? true : undefined} onClick={() => void switchLoginSelf(approvalId)}>{t("我自己登录")}</button>;
}

function passwordCharacterText(characters: string[]): string {
  const set = new Set(characters);
  if (set.has("lowercase") && set.has("uppercase") && set.has("numbers") && set.has("symbols")) return t("含符号");
  if (set.has("lowercase") && set.has("uppercase") && set.has("numbers") && set.size === 3) return t("字母和数字");
  return characters.map((character) => ({ lowercase: t("小写字母"), uppercase: t("大写字母"), numbers: t("数字"), symbols: t("符号") }[character] ?? character)).join(t("、"));
}

function useLoginScreenInfo(approval: Approval): { name: string; isolated: boolean; isolationText?: string } | null {
  const desktop = useDesktopScreens();
  const screenId = approval.browserHandoff?.screenId ?? approval.login?.screenId;
  if (!screenId) return null;
  const meta = desktopCatalogOf(desktop).find((item) => item.id === screenId);
  if (meta?.kind === "primary") return null;
  if (!meta && desktop.profiles[approval.assistantId] === screenId) return null;
  const name = meta?.kind === "named"
    ? (meta.name || meta.id)
    : meta?.kind === "ephemeral"
      ? (meta.name ? t("临时 · {name}", { name: meta.name }) : t("临时屏幕"))
      : screenId.startsWith("ep-")
        ? t("临时屏幕")
        : screenId;
  const isolated = meta?.loginIsolation === "isolated";
  const isolationText = meta ? (isolated ? t("独立登录") : t("共享登录")) : undefined;
  return { name, isolated, isolationText };
}

function candidateHostOf(candidate: FillLoginCandidate): string {
  for (const entry of candidate.uris) {
    const uri = typeof entry === "string" ? entry : entry.uri;
    if (!uri) continue;
    try { return new URL(uri).host || uri; } catch { return uri; }
  }
  return "";
}

/** 兜底去重：同一个提供者的同一条凭据（provider:id）只留一条，历史已存卡片也能正确显示。 */
function uniqueFillCandidates(candidates: FillLoginCandidate[]): FillLoginCandidate[] {
  const seen = new Set<string>();
  const unique: FillLoginCandidate[] = [];
  for (const candidate of candidates) {
    const key = `${candidate.provider}:${candidate.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(candidate);
  }
  return unique;
}

/**
 * 多个候选账号时每行的主标题和补充说明：
 * 用户名相同时带出条目名、文件夹和来源；若仍撞行再补保存的网址或条目编号后缀，避免两行一模一样。
 */
function formatFillCandidateRows(candidates: FillLoginCandidate[]): Array<{ candidate: FillLoginCandidate; id: string; primary: string; meta: string }> {
  const userCounts = new Map<string, number>();
  for (const candidate of candidates) {
    const key = candidate.username.trim().toLowerCase();
    userCounts.set(key, (userCounts.get(key) ?? 0) + 1);
  }
  const multiProviders = new Set(candidates.map((candidate) => candidate.provider)).size > 1;
  const rows = candidates.map((candidate) => {
    const primary = candidate.username.trim() || candidate.name.trim();
    const sharedUser = (userCounts.get(candidate.username.trim().toLowerCase()) ?? 0) > 1;
    const name = candidate.name.trim();
    const folder = candidate.folder?.trim() ?? "";
    const providerName = candidate.providerName.trim();
    const parts: string[] = [];
    if (sharedUser && name && name !== primary) parts.push(name);
    if (folder) parts.push(folder);
    if (sharedUser || multiProviders) {
      if (providerName) parts.push(providerName);
    }
    return { candidate, id: `${candidate.provider}:${candidate.id}`, primary, parts };
  });
  const signature = (row: { primary: string; parts: string[] }) => `${row.primary}\0${row.parts.join(" · ")}`;
  const countMap = (list: typeof rows) => {
    const map = new Map<string, number>();
    for (const row of list) {
      const sig = signature(row);
      map.set(sig, (map.get(sig) ?? 0) + 1);
    }
    return map;
  };
  const firstCounts = countMap(rows);
  for (const row of rows) {
    if ((firstCounts.get(signature(row)) ?? 0) <= 1) continue;
    const host = candidateHostOf(row.candidate);
    if (host && !row.parts.includes(host)) row.parts.push(host);
  }
  const secondCounts = countMap(rows);
  for (const row of rows) {
    if ((secondCounts.get(signature(row)) ?? 0) <= 1) continue;
    const shortId = row.candidate.id.trim().slice(0, 6);
    if (shortId) row.parts.push(`#${shortId}`);
  }
  return rows.map(({ candidate, id, primary, parts }) => ({ candidate, id, primary, meta: parts.join(" · ") }));
}

function FillNewPasswordCard({ approval, fresh }: { approval: Approval; fresh: boolean }) {
  const fill = approval.login!.fillNewPassword!;
  const screenInfo = useLoginScreenInfo(approval);
  const [folder, setFolder] = useState(fill.folder ?? "");
  const pending = approval.status === "pending" && fill.state === "pending";
  const expired = approval.status === "expired";
  const disabled = !pending;
  const done = fill.state === "filled";
  const websiteMatch = fill.mode === "register" ? t("和注册页一致") : t("和保存的网址一致");
  const submit = (key: ApprovalOption["key"]) => void answer(approval.id, { key, ...(fill.mode === "register" ? { folder } : {}) });
  const chosenA = !expired && approval.status === "answered" && approval.chosen === "A";
  const chosenB = !expired && approval.status === "answered" && approval.chosen === "B";
  return (
    <div className={`b q qfill${disabled ? " hc-disabled" : ""}${fresh ? " enter" : ""}`}>
      <div className="qfill-source"><Icon name="key" size={16} />{fill.mode === "register" ? t("Hob · 注册新账号") : t("Hob · 修改密码")}</div>
      <div className="hc-head">
        <div className="qt">{approval.title}</div>
        {expired ? <span className="hob-tag hc-ended-tag">{t("已结束")}</span> : null}
      </div>
      {approval.detail ? <div className="qs">{approval.detail}</div> : null}
      <div className="qfill-group">
        <div className="qfill-row"><span className="qfill-label">{t("网站")}</span><div className="qfill-main"><span className="qfill-value">{fill.host}</span><span className="qfill-ok"><Icon name="check" size={13} />{websiteMatch}</span></div></div>
        {screenInfo ? <div className="qfill-row"><span className="qfill-label">{t("屏幕")}</span><div className="qfill-main"><span className="qfill-value">{screenInfo.name}</span>{screenInfo.isolationText ? <span className="qfill-provider">{screenInfo.isolated ? <Icon name="lock" size={12} /> : null}{screenInfo.isolationText}</span> : null}</div></div> : null}
        <div className="qfill-row"><span className="qfill-label">{t("用户名")}</span><div className="qfill-main"><span className="qfill-value">{fill.username}</span></div></div>
        <div className="qfill-row"><span className="qfill-label">{t("密码")}</span><div className="qfill-main"><span className="qfill-value">{t("{provider} 生成", { provider: fill.providerName })}</span><span className="qfill-provider">{t("{length} 位 · {characters}", { length: fill.length, characters: passwordCharacterText(fill.characters) })}</span></div></div>
        {fill.mode === "register" ? <div className="qfill-row"><span className="qfill-label">{t("存到")}</span><span className="qfill-selectwrap"><select className="qfill-select" disabled={disabled} value={disabled ? (fill.folder ?? "") : folder} onChange={(event) => setFolder(event.target.value)}><option value="">{t("不放进文件夹")}</option>{fill.folders.map((item) => <option key={item} value={item}>{item}</option>)}</select><Icon name="down" size={13} /></span></div> : null}
      </div>
      {fill.state === "failed" ? <div className="qfill-result bad">{fill.result}</div> : done ? <div className="qfill-result"><Icon name="check" size={15} />{fill.result}</div> : fill.state === "rejected" ? <div className="qfill-result">{t("已拒绝")}</div> : null}
      <div className="qfoot qacts">
        <button className={`hob-btn${chosenA ? " hc-btn-chosen" : ""}`} disabled={disabled} aria-pressed={chosenA ? true : undefined} onClick={() => submit("A")}>{t("不允许")}</button>
        <button className={`hob-btn hob-btn-primary${chosenB ? " hc-btn-chosen" : ""}`} disabled={disabled} aria-pressed={chosenB ? true : undefined} onClick={() => submit("B")}>{t("生成并填写")}</button>
      </div>
    </div>
  );
}

function LoginScopeRow({ scope, candidate, choosing = false }: { scope?: LoginApprovalScope; candidate?: FillLoginCandidate; choosing?: boolean }) {
  if (!scope?.autoSubmit) return null;
  const password = scope.methods.includes("password");
  const totp = scope.methods.includes("totp") && candidate?.hasTotp && candidate.capabilities?.fillTotp;
  const label = choosing ? t("选好账号后显示提交内容")
    : password && totp ? t("密码和验证器动态口令")
    : password ? t("账号和密码")
    : totp ? t("验证器动态口令") : undefined;
  if (!label) return null;
  return <div className="qfill-row"><span className="qfill-label">{t("自动提交")}</span><bdi className="qfill-wrap" aria-live="polite">{label}</bdi></div>;
}

function FillLoginCard({ approval, fresh }: { approval: Approval; fresh: boolean }) {
  const fill = approval.login!.fillLogin!;
  const candidates = uniqueFillCandidates(fill.candidates);
  const screenInfo = useLoginScreenInfo(approval);
  // 先调完所有 hook 再按状态换成自己登录卡：同一张卡点了「我自己登录」会就地换样子，hook 数不能变
  const [selected, setSelected] = useState(fill.chosenId ?? (candidates.length === 1 ? `${candidates[0]!.provider}:${candidates[0]!.id}` : ""));
  if (approval.status !== "answered" && fill.state === "self") return <SelfLoginCard approval={approval} fresh={fresh} />;
  const chosen = candidates.find((candidate) => `${candidate.provider}:${candidate.id}` === (fill.chosenId ?? selected)) ?? candidates[0];
  const pending = approval.status === "pending" && fill.state !== "mismatch";
  const answered = approval.status === "answered";
  const expired = approval.status === "expired";
  const disabled = approval.status !== "pending";
  const chosenOptionLabel = approval.chosen ? approval.options.find((item) => item.key === approval.chosen)?.label : undefined;
  const status = fill.state === "failed"
    ? fill.result
    : fill.state === "rejected"
      ? t("已拒绝")
      : fill.state === "self"
        ? t("已选择自己登录")
        : fill.state === "filled"
          ? (fill.result || (chosenOptionLabel ? t(chosenOptionLabel) : undefined))
          : answered && chosenOptionLabel
            ? t(chosenOptionLabel)
            : undefined;
  const providerNames = [...new Set(candidates.map((candidate) => candidate.providerName))].join(t("、"));
  const savedHosts = [...new Set(candidates.flatMap((candidate) => candidate.uris.map((entry) => {
    const uri = typeof entry === "string" ? entry : entry.uri;
    try { return new URL(uri).host || uri; } catch { return uri; }
  })))];
  const activeCandidateId = expired ? "" : disabled ? (fill.chosenId ?? (candidates.length === 1 ? `${candidates[0]!.provider}:${candidates[0]!.id}` : "")) : selected;
  const candidateRows = candidates.length > 1 ? formatFillCandidateRows(candidates) : [];
  const chosenRowMeta = chosen && candidateRows.length
    ? candidateRows.find((row) => row.id === `${chosen.provider}:${chosen.id}`)?.meta
    : chosen
      ? [chosen.providerName, chosen.folder].filter(Boolean).join(" · ")
      : "";
  const hasAlwaysOption = !fill.passkey?.register && approval.options.some((option) => option.key === "C" || option.always);
  const allowAlways = hasAlwaysOption && !screenInfo?.isolated;
  const purpose = approval.login!.reason?.trim();
  return (
    <div className={`b q qfill${disabled ? " hc-disabled" : ""}${fresh ? " enter" : ""}`}>
      <div className="qfill-source"><Icon name="key" size={16} />{fill.passkey ? t("Hob · 通行密钥") : t("Hob · 填写登录")}</div>
      <div className="hc-head">
        <div className="qt">{approval.title}</div>
        {expired ? <span className="hob-tag hc-ended-tag">{t("已结束")}</span> : null}
      </div>
      {approval.detail ? <div className="qs">{approval.detail}</div> : null}
      {fill.state === "mismatch" ? (
        <>
          <div className="qfill-group">
            <div className="qfill-row"><span className="qfill-label">{t("当前页面")}</span><div className="qfill-main"><bdi className="qfill-wrap" dir="ltr">{fill.currentHost ?? fill.host}</bdi><span className="qfill-bad"><Icon name="alert" size={13} />{t("对不上")}</span></div></div>
            <div className="qfill-row"><span className="qfill-label">{t("保存的网址")}</span><div className="qfill-main"><bdi className="qfill-wrap" dir="ltr">{savedHosts.join("、")}</bdi></div></div>
            {screenInfo ? <div className="qfill-row"><span className="qfill-label">{t("屏幕")}</span><div className="qfill-main"><span className="qfill-value">{screenInfo.name}</span>{screenInfo.isolationText ? <span className="qfill-provider">{screenInfo.isolated ? <Icon name="lock" size={12} /> : null}{screenInfo.isolationText}</span> : null}</div></div> : null}
          </div>
          <div className="qfill-hint">{t("登录页的网址和 {provider} 里保存的不一致，可能是仿冒的页面。", { provider: providerNames })}</div>
        </>
      ) : (
        <>
          <div className="qfill-group">
            <div className="qfill-row"><span className="qfill-label">{t("网站")}</span><div className="qfill-main"><bdi className="qfill-value qfill-wrap" dir="ltr">{fill.host}</bdi><span className="qfill-ok"><Icon name="check" size={13} />{t("和保存的网址一致")}</span></div></div>
            {screenInfo ? <div className="qfill-row"><span className="qfill-label">{t("屏幕")}</span><div className="qfill-main"><span className="qfill-value">{screenInfo.name}</span>{screenInfo.isolationText ? <span className="qfill-provider">{screenInfo.isolated ? <Icon name="lock" size={12} /> : null}{screenInfo.isolationText}</span> : null}</div></div> : null}
            {pending && purpose && purpose !== approval.detail?.trim() && purpose !== approval.title?.trim() && (
              <div className="qfill-row"><span className="qfill-label">{t("登录用途")}</span><bdi className="qfill-wrap">{purpose}</bdi></div>
            )}
            {pending && !fill.passkey && <LoginScopeRow scope={fill.scope} candidate={chosen} choosing={!activeCandidateId} />}
            {chosen && (candidates.length === 1 || (!pending && Boolean(fill.chosenId))) ? <div className="qfill-row"><span className="qfill-label">{t("账号")}</span><div className="qfill-main"><span className="qfill-value">{chosen.username}</span>{chosenRowMeta ? <span className="qfill-provider">{chosenRowMeta}</span> : null}</div></div> : null}
          </div>
          {candidates.length > 1 && !answered ? (
            <div className="opts qfill-options">
              {candidateRows.map((row, index) => {
                const active = activeCandidateId === row.id;
                return (
                  <button className={`opt${active ? " chosen" : ""}`} disabled={!pending} aria-pressed={active} key={row.id} onClick={() => setSelected(row.id)}>
                    <span className="key">{index + 1}</span>
                    <span className="olabel">
                      <span className="qfill-opt-user">{row.primary}</span>
                      {row.meta ? <span className="qfill-opt-meta">{row.meta}</span> : null}
                    </span>
                    {active ? <span className="ck"><Icon name="check" size={16} /></span> : null}
                  </button>
                );
              })}
            </div>
          ) : null}
          {status ? <div className={`qfill-result${fill.state === "failed" ? " bad" : ""}`}>{fill.state === "failed" || fill.state === "rejected" ? null : <Icon name="check" size={15} />}{status}</div> : null}
          {pending ? (
            <div className={`qfoot qacts${allowAlways ? " qfill-acts-multi" : !fill.passkey?.register ? " qfill-acts-three" : ""}`}>
              {/* 添加通行密钥的卡没有「我自己登录」这回事（用户要自己加就在网站上加） */}
              {fill.passkey?.register ? null : <SelfLoginButton approvalId={approval.id} />}
              <button className="hob-btn" onClick={() => void answer(approval.id, { key: "A", ...(selected ? { candidateId: selected } : {}) })}>{t("不允许")}</button>
              <button className={`hob-btn${!allowAlways ? " hob-btn-primary" : ""}`} disabled={!selected} onClick={() => void answer(approval.id, { key: "B", candidateId: selected })}>{fill.passkey?.register ? t("允许") : t("这次允许")}</button>
              {/* 添加通行密钥与独立登录屏不支持「以后都允许」 */}
              {allowAlways ? <button className="hob-btn hob-btn-primary" disabled={!selected} onClick={() => void answer(approval.id, { key: "C", candidateId: selected })}>{t("这个网站以后都允许")}</button> : null}
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

/** 「在浏览器打开」：要用户在云桌面上亲手做的一件事（含自己登录交接）。一句要做的事，不是主屏时带上屏幕名，一个按钮；做完收成一行。 */
function BrowserHandoffCard({ approval, fresh }: { approval: Approval; fresh: boolean }) {
  const handoff = approval.browserHandoff;
  const login = approval.login;
  const screenInfo = useLoginScreenInfo(approval);
  const pending = approval.status === "pending";
  const done = approval.status === "answered";
  const expired = approval.status === "expired";
  const site = login?.fillLogin?.host || login?.entry?.host || login?.site || "";
  const taskText = handoff ? handoff.task : t("登录 {site}", { site });
  const screenId = handoff?.screenId ?? login?.screenId;
  const url = handoff?.url;
  const capture = !handoff && login?.capture && login.capture.state !== "dismissed" && (pending || login.capture.state === "saved");
  if (!pending && !capture) {
    return (
      <div className={`b q qhandoff qhandoff-done${fresh ? " enter" : ""}`}>
        <Icon name={done ? "check" : "pointer"} size={14} />
        <span className="qhandoff-done-state">{done ? t("已完成") : expired ? t("已结束") : t("已取消")}</span>
        <span className="qhandoff-done-text">{taskText}</span>
      </div>
    );
  }
  return (
    <div className={`b q qhandoff${fresh ? " enter" : ""}`}>
      <div className="qhandoff-task">{taskText}</div>
      {screenInfo ? (
        <div className="qhandoff-screen">
          <Icon name={screenInfo.isolated ? "lock" : "monitor"} size={12} />
          <span>{screenInfo.isolationText ? t("{name} · {isolation}", { name: screenInfo.name, isolation: screenInfo.isolationText }) : screenInfo.name}</span>
        </div>
      ) : null}
      {capture ? <LoginCaptureBlock approval={approval} /> : null}
      {pending ? (
        <button className="qhandoff-bar" onClick={() => openLoginDesktop(approval.id, approval.assistantId, screenId, url)}>
          <Icon name="pointer" size={14} />{t("在浏览器打开")}
        </button>
      ) : null}
    </div>
  );
}

/**
 * 自己登录卡上抓到登录以后多出来的一块：用户名可改、备注选填，能存的提供者不止一个时选存到哪；
 * 密码管理器里已有同主机同用户名的条目时是「更新密码」。保存结果写在这一块上，卡还挂着等用户点「完成」。
 */
function LoginCaptureBlock({ approval }: { approval: Approval }) {
  const capture = approval.login!.capture!;
  const [username, setUsername] = useState(capture.username);
  const [notes, setNotes] = useState("");
  const [provider, setProvider] = useState(capture.existing?.provider ?? capture.providers[0]?.provider ?? "");
  const [busy, setBusy] = useState(false);
  const providerName = capture.providers.find((item) => item.provider === provider)?.providerName ?? capture.providers[0]?.providerName ?? "";
  const update = capture.existing !== undefined && capture.existing.provider === provider;
  const pending = capture.state !== "saved" && capture.state !== "dismissed";
  const run = async (body: { action: "save" | "dismiss"; username?: string; notes?: string; provider?: string }) => {
    if (busy) return;
    setBusy(true);
    await saveLoginCapture(approval.id, body);
    setBusy(false);
  };
  return (
    <div className="qfill-capture">
      <div className="qfill-capture-title">{capture.username ? t("检测到你在 {host} 登录了 {username}", { host: capture.host, username: capture.username }) : t("检测到你在 {host} 登录了", { host: capture.host })}</div>
      {pending ? (
        <div className="qfill-group">
          <div className="qfill-row"><label className="qfill-label" htmlFor={`capture-user-${approval.id}`}>{t("用户名")}</label><span className="qfill-inputwrap"><input id={`capture-user-${approval.id}`} className="qfill-input" value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="off" autoCapitalize="none" spellCheck={false} /></span></div>
          <div className="qfill-row"><label className="qfill-label" htmlFor={`capture-notes-${approval.id}`}>{t("备注")}</label><span className="qfill-inputwrap"><textarea id={`capture-notes-${approval.id}`} className="qfill-input qfill-notes" rows={2} placeholder={t("选填")} value={notes} onChange={(event) => setNotes(event.target.value)} /></span></div>
          {capture.providers.length > 1 ? <div className="qfill-row"><label className="qfill-label" htmlFor={`capture-provider-${approval.id}`}>{t("存到")}</label><span className="qfill-selectwrap"><select id={`capture-provider-${approval.id}`} className="qfill-select" value={provider} onChange={(event) => setProvider(event.target.value)}>{capture.providers.map((item) => <option key={item.provider} value={item.provider}>{item.providerName}</option>)}</select><Icon name="down" size={13} /></span></div> : null}
        </div>
      ) : null}
      {capture.state === "saved" && capture.result ? <div className="qfill-result"><Icon name="check" size={15} />{capture.result}</div> : null}
      {capture.state === "failed" && capture.error ? <div className="qfill-entry-error">{capture.error}</div> : null}
      {pending ? (
        <div className="qfoot qacts">
          <button className="hob-btn" disabled={busy} onClick={() => void run({ action: "dismiss" })}>{t("不用")}</button>
          <button className="hob-btn hob-btn-primary" disabled={busy} onClick={() => void run({ action: "save", username, notes, provider })}>{update ? t("更新密码") : t("存进 {provider}", { provider: providerName })}</button>
        </div>
      ) : null}
    </div>
  );
}

/** 录入卡：密码管理器里没有这个网站的账号，用户在卡上填一次，Hob 存进密码管理器再填进页面。密码只在提交的那一次请求里经过。 */
function LoginEntryCard({ approval, fresh }: { approval: Approval; fresh: boolean }) {
  const entry = approval.login!.entry!;
  const screenInfo = useLoginScreenInfo(approval);
  const [provider, setProvider] = useState(entry.provider ?? entry.providers[0]?.provider ?? "");
  const [username, setUsername] = useState(entry.account ?? "");
  const [password, setPassword] = useState("");
  const [notes, setNotes] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  if (approval.status !== "answered" && entry.state === "self") return <SelfLoginCard approval={approval} fresh={fresh} />;
  const pending = approval.status === "pending";
  const expired = approval.status === "expired";
  const disabled = !pending;
  const providerName = entry.providers.find((item) => item.provider === provider)?.providerName ?? entry.providers[0]?.providerName ?? "";
  const savedName = entry.providers.find((item) => item.provider === entry.provider)?.providerName ?? providerName;
  const account = entry.username ?? entry.account;
  const status = entry.state === "rejected" ? t("没有登录") : entry.state === "self" ? t("已选择自己登录") : entry.state === "failed" ? t("已存进{provider}，但没有填上：{reason}", { provider: savedName, reason: entry.result ?? "" }) : entry.state === "filled" ? (entry.twoStep ? t("已存进{provider}，已填好用户名", { provider: savedName }) : t("已存进{provider}并填好", { provider: savedName })) : undefined;
  const ready = username.trim() !== "" && password !== "" && provider !== "";
  const submit = async () => {
    if (!ready || busy) return;
    setBusy(true);
    const ok = await saveLoginEntry(approval.id, { username: username.trim(), password, provider, notes });
    setBusy(false);
    // 没存上（服务端回了原因）：表单保持可填；存上了卡片会自己收起
    if (!ok) return;
    setPassword("");
  };
  const chosenSelf = !expired && approval.status === "answered" && entry.state === "self";
  const chosenKey = !expired && approval.status === "answered" && entry.state !== "self" ? approval.chosen : undefined;
  const storedPasswordValue = entry.state === "filled" || entry.state === "failed" ? "••••••" : "";
  return (
    <div className={`b q qfill${disabled ? " hc-disabled" : ""}${fresh ? " enter" : ""}`}>
      <div className="qfill-source"><Icon name="key" size={16} />{t("Hob · 填写登录")}</div>
      <div className="hc-head">
        <div className="qt">{approval.title}</div>
        {expired ? <span className="hob-tag hc-ended-tag">{t("已结束")}</span> : null}
      </div>
      <div className="qs">{entry.scope?.autoSubmit
        ? t("Hob 会把账号保存到{provider}，再填写并提交登录。助手看不到密码。", { provider: disabled && entry.provider ? savedName : providerName })
        : t("密码管理器里还没有这个网站的账号。在这里填一次，Hob 存进{provider}再填进登录页，助手看不到。", { provider: disabled && entry.provider ? savedName : providerName })}</div>
      <div className="qfill-group">
        <div className="qfill-row"><span className="qfill-label">{t("网站")}</span><div className="qfill-main"><span className="qfill-value">{entry.host}</span></div></div>
        {screenInfo ? <div className="qfill-row"><span className="qfill-label">{t("屏幕")}</span><div className="qfill-main"><span className="qfill-value">{screenInfo.name}</span>{screenInfo.isolationText ? <span className="qfill-provider">{screenInfo.isolated ? <Icon name="lock" size={12} /> : null}{screenInfo.isolationText}</span> : null}</div></div> : null}
        {pending && approval.login!.reason?.trim() && <div className="qfill-row"><span className="qfill-label">{t("登录用途")}</span><bdi className="qfill-wrap">{approval.login!.reason.trim()}</bdi></div>}
        {pending && <LoginScopeRow scope={entry.scope} />}
        <form className="qfill-form" onSubmit={(event) => { event.preventDefault(); if (!disabled) void submit(); }}>
          <div className="qfill-row"><label className="qfill-label" htmlFor={`entry-user-${approval.id}`}>{t("用户名")}</label><span className="qfill-inputwrap"><input id={`entry-user-${approval.id}`} className="qfill-input" disabled={disabled} placeholder={t("用户名或邮箱")} value={disabled ? (account ?? username) : username} onChange={(event) => setUsername(event.target.value)} autoComplete="off" autoCapitalize="none" spellCheck={false} /></span></div>
          <div className="qfill-row"><label className="qfill-label" htmlFor={`entry-pass-${approval.id}`}>{t("密码")}</label><span className="qfill-inputwrap"><input id={`entry-pass-${approval.id}`} className="qfill-input" disabled={disabled} placeholder={t("这个网站的密码")} type={!disabled && show ? "text" : "password"} value={disabled ? storedPasswordValue : password} onChange={(event) => setPassword(event.target.value)} autoComplete="new-password" /><button type="button" className="qfill-toggle" disabled={disabled} aria-label={show ? t("隐藏密码") : t("显示密码")} title={show ? t("隐藏密码") : t("显示密码")} onClick={() => setShow(!show)}><Icon name={show ? "eyeoff" : "eye"} size={15} /></button></span></div>
          <div className="qfill-row"><label className="qfill-label" htmlFor={`entry-notes-${approval.id}`}>{t("备注")}</label><span className="qfill-inputwrap"><textarea id={`entry-notes-${approval.id}`} className="qfill-input qfill-notes" disabled={disabled} rows={2} placeholder={t("选填")} value={notes} onChange={(event) => setNotes(event.target.value)} /></span></div>
          {entry.providers.length > 1 ? <div className="qfill-row"><label className="qfill-label" htmlFor={`entry-provider-${approval.id}`}>{t("存到")}</label><span className="qfill-selectwrap"><select id={`entry-provider-${approval.id}`} className="qfill-select" disabled={disabled} value={disabled ? (entry.provider ?? provider) : provider} onChange={(event) => setProvider(event.target.value)}>{entry.providers.map((item) => <option key={item.provider} value={item.provider}>{item.providerName}</option>)}</select><Icon name="down" size={13} /></span></div> : null}
        </form>
      </div>
      {entry.error ? <div className="qfill-entry-error">{entry.error}</div> : null}
      {status ? <div className={`qfill-result${entry.state === "failed" ? " bad" : ""}`}>{["filled", "self"].includes(entry.state ?? "") ? <Icon name="check" size={15} /> : null}{status}</div> : null}
      <div className="qfoot qacts">
        <SelfLoginButton approvalId={approval.id} disabled={disabled} chosen={chosenSelf} />
        <button className={`hob-btn${chosenKey === "A" ? " hc-btn-chosen" : ""}`} disabled={disabled} aria-pressed={chosenKey === "A" ? true : undefined} onClick={() => void answer(approval.id, { key: "A" })}>{t("不登录")}</button>
        <button className={`hob-btn hob-btn-primary${chosenKey === "B" ? " hc-btn-chosen" : ""}`} disabled={disabled || !ready || busy} aria-pressed={chosenKey === "B" ? true : undefined} onClick={() => void submit()}>{t("保存并登录")}</button>
      </div>
    </div>
  );
}

function FileCard({ name, path, meta, fresh, itemId }: { name: string; path: string; meta?: string; fresh: boolean; itemId: string }) {
  return (
    <button className={`att filecard${fresh ? " enter" : ""}`} data-item-id={itemId} onClick={e => openFilePreview(path, name, { origin: e.currentTarget })}>
      <span className="ico">
        <Icon name={fileIcon(path)} size={18} />
      </span>
      <span>
        <span className="n" style={{ display: "block" }}>
          {name}
        </span>
        {meta ? <span className="m">{meta}</span> : null}
      </span>
    </button>
  );
}

/** 图片条目：缩略图，点开文件预览（预览里再点可以放大）。 */
function ImageCard({ name, path, fresh, itemId }: { name: string; path: string; fresh: boolean; itemId: string }) {
  return (
    <button className={`imgcard${fresh ? " enter" : ""}`} data-item-id={itemId} onClick={e => openFilePreview(path, name, { origin: e.currentTarget })} title={name}>
      <img src={photoUrl(path)} alt={name} loading="lazy" />
    </button>
  );
}

/**
 * 折行的气泡收到最长那一行：浏览器按最大宽度折行，折完盒子还是最大宽度，右边会空出一截。
 * 量出每行文字的最右端，把 max-width 收到那里；每行都放得下，折行位置不变，变了就退回去。
 * 行内元素按元素框量（带上 code 的内边距）。字体晚到会改字宽，到了再量一次。key 为空不收（流式中、带卡片）。
 */
function useFit<T extends HTMLElement>(key: string | undefined) {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.maxWidth = "";
    if (key === undefined) return;
    let live = true;
    const fit = () => {
      if (!live) return;
      el.style.maxWidth = "";
      const box = el.getBoundingClientRect();
      if (!box.width) return;
      let right = 0;
      const range = document.createRange();
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        let rects: DOMRectList;
        if (node instanceof Element) {
          if (getComputedStyle(node).display !== "inline") continue;
          rects = node.getClientRects();
        } else {
          range.selectNodeContents(node);
          rects = range.getClientRects();
        }
        for (const rect of rects) right = Math.max(right, rect.right);
      }
      if (!right) return;
      const width = Math.ceil(right - box.left + parseFloat(getComputedStyle(el).paddingRight));
      if (width >= box.width - 1) return;
      el.style.maxWidth = `${width}px`;
      if (el.getBoundingClientRect().height > box.height + 0.5) el.style.maxWidth = "";
    };
    fit();
    void document.fonts.ready.then(fit);
    return () => {
      live = false;
    };
  }, [key]);
  return ref;
}

function sameAssistantsMeta(a: readonly AssistantSummary[], b: readonly AssistantSummary[]): boolean {
  return a.length === b.length && a.every((x, i) => x.id === b[i]!.id && x.name === b[i]!.name && x.sprite === b[i]!.sprite);
}

/** 综合时间线里的话题卡：内容从群列表里这条话题的摘要实时取，话题有变化卡片原地更新。 */
export const TopicCard = memo(function TopicCard({ topicId, fresh, itemId }: { topicId: string; fresh: boolean; itemId: string }) {
  const g = useAppSelect((s) => s.groups.find((item) => item.id === topicId));
  const face = useAppSelect((s) => {
    if (!g) return null;
    const a = s.assistants.find((x) => x.id === topicFace(g));
    return a ? { id: a.id, name: a.name, sprite: a.sprite } : null;
  }, sameAssistantFace);
  const preview = useAppSelect((s) => (g && !g.closedAt ? spokenPreview(g, s.assistants) : ""));
  if (!g) {
    return (
      <div className={`hov${fresh ? " enter" : ""}`} data-item-id={itemId}>
        <div className="b topiccard gone">{t("话题已不存在")}</div>
      </div>
    );
  }
  const open = () => void selectGroup(g.id);
  return (
    <div className={`hov${fresh ? " enter" : ""}`} data-item-id={itemId}>
      <div className="b topiccard" role="button" tabIndex={0} onClick={open} onKeyDown={(event) => { if (event.key === "Enter") open(); }}>
        <div className="tt">
          {face ? <span className="jav"><Avatar assistantId={face.id} sprite={face.sprite} size={40} /></span> : null}
          <span className="jt">{g.name}</span>
          {g.closedAt ? <StatusTag meta={{ text: t("已关闭"), icon: "archive", color: "", spin: false }} card /> : <button className="topic-enter" onClick={(event) => { event.stopPropagation(); open(); }}>{t("进入话题")} <Icon name="chev" size={13} /></button>}
        </div>
        {/* 关了的：右上角已经标了「已关闭」，这里只写关闭时留的话 */}
        {g.closedAt
          ? g.closeNote ? <div className="topic-line"><span>{g.closeNote}</span></div> : null
          : <div className="topic-line"><span>{preview}</span></div>}
      </div>
    </div>
  );
});

/** 主对话里的话题卡：内容从 assistantTopics 实时取，话题有变化卡片原地更新。 */
export const AssistantTopicCard = memo(function AssistantTopicCard({ topicId, fresh, itemId }: { topicId: string; fresh: boolean; itemId: string }) {
  const topic = useAppSelect((s) => (s.assistantTopics ?? []).find((item) => item.id === topicId));
  const face = useAppSelect((s) => {
    if (!topic) return null;
    const a = s.assistants.find((x) => x.id === topic.assistantId);
    return a ? { id: a.id, name: a.name, sprite: a.sprite } : null;
  }, sameAssistantFace);
  if (!topic) {
    return (
      <div className={`hov${fresh ? " enter" : ""}`} data-item-id={itemId}>
        <div className="b topiccard gone">{t("话题已不存在")}</div>
      </div>
    );
  }
  const open = () => void openAssistantTopic(topic.assistantId, topic.id);
  return (
    <div className={`hov${fresh ? " enter" : ""}`} data-item-id={itemId}>
      <div className="b topiccard" role="button" tabIndex={0} onClick={open} onKeyDown={(event) => { if (event.key === "Enter") open(); }}>
        <div className="tt">
          {face ? <span className="jav"><Avatar assistantId={face.id} sprite={face.sprite} size={40} /></span> : null}
          <span className="jt">{topic.name}</span>
          {topic.closedAt ? <StatusTag meta={{ text: t("已关闭"), icon: "archive", color: "", spin: false }} card /> : <button className="topic-enter" onClick={(event) => { event.stopPropagation(); open(); }}>{t("进入话题")} <Icon name="chev" size={13} /></button>}
        </div>
        {topic.closedAt
          ? topic.closeNote ? <div className="topic-line"><span>{topic.closeNote}</span></div> : null
          : topic.last ? <div className="topic-line"><span>{plain(topic.last.text)}</span></div> : null}
      </div>
    </div>
  );
});

const ForwardedLine = memo(function ForwardedLine({ forwarded }: { forwarded: NonNullable<GroupItem["forwardedFrom"]> }) {
  const info = useAppSelect((s) => {
    if ("groupId" in forwarded && forwarded.groupId) {
      const source = s.groups.find((g) => g.id === forwarded.groupId);
      if (source?.parentId) {
        return { kind: "topic" as const, name: source.name };
      }
      return { kind: "group" as const, name: "" };
    }
    if ("assistantId" in forwarded && forwarded.assistantId) {
      const fromTopicId = "fromTopicId" in forwarded ? forwarded.fromTopicId : undefined;
      if (fromTopicId) {
        const topic = s.assistantTopics.find((t) => t.id === fromTopicId);
        if (topic) return { kind: "topic" as const, name: topic.name };
      }
      const sender = s.assistants.find((a) => a.id === forwarded.assistantId);
      return {
        kind: !s.gsel && s.sel === forwarded.assistantId ? ("main" as const) : ("assistant" as const),
        name: sender?.name ?? forwarded.assistantId,
      };
    }
    return { kind: "group" as const, name: "" };
  }, shallow);
  return (
    <div className="forwarded-line">
      {info.kind === "topic"
        ? t("从话题「{name}」转来", { name: info.name })
        : info.kind === "group"
          ? t("从综合转来")
          : info.kind === "main"
            ? t("从主对话转来")
            : t("从和「{name}」的对话转来", { name: info.name })}
    </div>
  );
});

const ForwardSenderAvatar = memo(function ForwardSenderAvatar({ assistantId }: { assistantId: string }) {
  const sender = useAppSelect((s) => {
    const a = s.assistants.find((x) => x.id === assistantId);
    return a ? { id: a.id, name: a.name, sprite: a.sprite } : null;
  }, sameAssistantFace);
  return sender ? <Avatar assistantId={sender.id} sprite={sender.sprite} size={16} /> : null;
});

const QuestionItem = memo(function QuestionItem({ approvalId, itemId, fresh }: { approvalId: string; itemId: string; fresh: boolean }) {
  const ap = useAppSelect((s) => s.approvals[approvalId]);
  return ap ? <div id={`approval-${ap.id}`} data-item-id={itemId}><QuestionCard approval={ap} fresh={fresh} /></div> : null;
});

const JobItem = memo(function JobItem({ jobId, round, fresh, itemId }: { jobId: string; round?: number; fresh: boolean; itemId: string }) {
  const job = useAppSelect((s) => s.jobs[jobId]);
  return job ? <JobCard job={job} round={round} fresh={fresh} itemId={itemId} /> : null;
});

const DraftItem = memo(function DraftItem({ draftId, enter, itemId }: { draftId: string; enter: string; itemId: string }) {
  const draft = useAppSelect((s) => s.drafts[draftId]);
  return draft ? <div className={`b wide${enter}`} data-item-id={itemId}><DraftCard draft={draft} /></div> : null;
});

const InlineDraft = memo(function InlineDraft({ draftId }: { draftId: string }) {
  const draft = useAppSelect((s) => s.drafts[draftId]);
  return draft ? <DraftCard draft={draft} /> : null;
});

const DelegationItem = memo(function DelegationItem({ delegationId, fresh, itemId }: { delegationId: string; fresh: boolean; itemId: string }) {
  const delegation = useAppSelect((s) => s.delegations[delegationId]);
  return delegation ? <DelegationCard delegation={delegation} fresh={fresh} itemId={itemId} /> : null;
});

const CardItem = memo(function CardItem({ cardId, fresh, itemId }: { cardId: string; fresh: boolean; itemId: string }) {
  const card = useAppSelect((s) => s.cards[cardId]);
  return card ? <CardView record={card} fresh={fresh} itemId={itemId} /> : null;
});

/**
 * 回复正文里写的一张卡片。交互卡片按服务端记录显示（提交后锁成「已提交」，刷新了也还是）；
 * 记录还没建好（正在写）、纯展示卡片、或记录来源与当前回复对不上时，直接按解析结果只读显示。
 */
const InlineCard = memo(function InlineCard({
  card,
  cardIds,
  itemId,
  cardIndex,
  digest,
  closed,
  interactionBroken,
  held,
  streaming,
}: {
  card: CardRecord["card"];
  cardIds: readonly (string | null)[] | undefined;
  itemId: string;
  cardIndex: number;
  digest: string;
  closed: boolean;
  interactionBroken: boolean;
  held: boolean;
  streaming: boolean;
}) {
  const record = useAppSelect((s) => {
    if (held || !closed || interactionBroken) return undefined;
    return resolveInlineCardRecord((id) => s.cards[id], cardIds, card, { itemId, cardIndex, digest });
  });
  if (record) return <CardView record={record} fresh={false} bare className="inline-card" />;
  const live: CardRecord = { id: "inline", owner: { type: "assistant", assistantId: "" }, card, status: "open", createdAt: "" };
  return <CardView record={live} fresh={false} bare readOnly skeleton={streaming} className="inline-card" />;
});

function fencedMermaid(source: string, closed: boolean): string {
  let maxRun = 2;
  for (const match of source.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  const fence = "`".repeat(maxRun + 1);
  return closed ? `${fence}mermaid\n${source}\n${fence}` : `${fence}mermaid\n${source}`;
}

/** 正文里独立的 ```mermaid 代码块：复用 SIU 的 InlineCardMessage 渲染成无标题图示卡片（懒加载 Mermaid 运行时）。 */
const BareMermaidCard = memo(function BareMermaidCard({
  source,
  closed,
  streaming,
}: {
  source: string;
  closed: boolean;
  streaming: boolean;
}) {
  const text = useMemo(() => fencedMermaid(source, closed || !streaming), [source, closed, streaming]);
  return (
    <InlineCardMessage
      text={text}
      streaming={streaming && !closed}
      cardClassName="b q inline-card"
      cardClassNames={{ root: "hob-card" }}
      messages={currentLocale() === "en" ? DEFAULT_CARD_MESSAGES : ZH_CARD_MESSAGES}
    />
  );
});

type ReplyPart =
  | { kind: "text"; part: { table: boolean; md: string } }
  | { kind: "card"; card: Extract<ReplySegment, { type: "card" }>; cardIndex: number }
  | { kind: "mermaid"; source: string; closed: boolean };

/** 助手的一条回复切成几块：文字照旧走表格拆分，正文里的 `<card>` 与独立 `mermaid` 代码块按顺序画成卡片（气泡 → 卡片 → 气泡）。 */
function replyParts(text: string, streaming: boolean): ReplyPart[] {
  const { segments } = parseReply(text, { streaming });
  const out: ReplyPart[] = [];
  let cards = 0;
  for (const segment of segments) {
    if (segment.type === "card") {
      out.push({ kind: "card", card: segment, cardIndex: cards });
      cards += 1;
      continue;
    }
    const mmd = splitMermaidMarkdown(segment.text, { streaming });
    if (!mmd.hasMermaid && !mmd.pending) {
      for (const part of splitTables(segment.text)) out.push({ kind: "text", part });
      continue;
    }
    for (const piece of mmd.segments) {
      if (piece.kind === "mermaid") {
        out.push({ kind: "mermaid", source: piece.source, closed: piece.closed });
      } else {
        for (const part of splitTables(piece.text)) out.push({ kind: "text", part });
      }
    }
  }
  return out;
}

const ItemView = memo(function ItemView({
  item,
  inlineDraftId,
  fresh,
  touch,
  swipeDistance,
  swipeReady,
  swipePart = 0,
  swipeTop,
  onTouchStartItem,
  mentions,
  quoteSenderName,
  forwarded,
}: {
  item: Item | GroupItem;
  inlineDraftId?: string;
  fresh: boolean;
  touch: boolean;
  swipeDistance: number;
  swipeReady: boolean;
  /** 一条回复被卡片分成几块时，左滑的是第几块（`data-part`）；回复图标对齐到这块的顶上（`swipeTop`，相对这一行） */
  swipePart?: number;
  swipeTop?: number;
  onTouchStartItem?: (item: Item | GroupItem, event: React.PointerEvent) => void;
  /** 群里的成员名字：消息里的 @名字 标成强调色 */
  mentions?: string[];
  /** 群里的引用：被引用的那句是谁说的 */
  quoteSenderName?: string;
  /** 从综合转进话题的用户消息：气泡上方加一行小字 */
  forwarded?: GroupItem["forwardedFrom"];
}) {
  const enter = fresh ? " enter" : "";
  // 只收用户气泡：助手这边折行的气泡要和任务卡、提问卡一样宽，右边缘才齐
  // 几张图片的消息：叠成一摞，点「展开」才一张张排开（微信的做法）
  const [albumOpen, setAlbumOpen] = useState(false);
  // 带附件的不收：照片是定宽的，按文字收会把照片裁掉
  const bubble = useFit<HTMLDivElement>(item.kind === "user" && !item.files?.length ? item.text : undefined);
  // 手机上长按不弹系统菜单；浮起来的那条放行，系统才能选文字
  const preventMenu = touch ? (event: React.MouseEvent) => { if (!(event.target as Element).closest(".message-lifted")) event.preventDefault(); } : undefined;
  const startTouch = onTouchStartItem ? (event: React.PointerEvent) => onTouchStartItem(item, event) : undefined;
  // 左滑回复：64px 之前 1:1 跟手，过了用橡皮筋越拖越沉；减弱动效时气泡不动，只看得到右边的回复图标
  const swipeStyle = swipeDistance && !prefersReducedMotion() ? { transform: `translateX(-${swipeOffset(swipeDistance, document.documentElement.clientWidth)}px)`, transition: "none" } : undefined;
  const progress = Math.min(1, swipeDistance / 48);
  const swipeIcon = swipeDistance > 0 ? <span className={`swipe-reply${swipeReady ? " ready" : ""}`} style={{ opacity: progress, transform: `scale(${progress})`, ...(swipeTop !== undefined ? { top: swipeTop + 8 } : {}) }}><span className="swipe-reply-inner"><Icon name="reply" size={18} /></span></span> : null;
  const pend = useAppSelect((s) => (item.kind === "user" ? pendingOf(s, pendingKeyOf(s), item.id) : undefined));
  const noteSel = useAppSelect((s) => (item.kind === "note" && item.targetTopicId ? s.sel : null));
  const groupSpeaker = "speaker" in item && typeof item.speaker === "string" && item.speaker !== "user" ? item.speaker : null;
  const turnTarget = useAppSelect(
    (s) => {
      if (item.kind !== "assistant" || item.streaming || !item.turn?.tools) {
        return { assistantId: null as string | null, topicId: undefined as string | undefined, groupId: undefined as string | undefined };
      }
      if (s.gsel) {
        return { assistantId: groupSpeaker, topicId: undefined, groupId: s.gsel };
      }
      return { assistantId: s.sel, topicId: s.tsel ?? undefined, groupId: undefined };
    },
    shallow,
  );

  if (item.kind === "user") {
    const photos = item.files?.filter(isImagePath) ?? [];
    const others = item.files?.filter((f) => !isImagePath(f)) ?? [];
    const single = photos.length === 1;
    const album = photos.length > 1;
    // 照片单独成块（一张就是一张圆角图，几张是一摞），文字另起一个气泡放在下面，不挤在一起
    const hasBubble = Boolean(item.from || item.quote || item.text || others.length);
    const open = (f: string, origin: HTMLElement) => {
      if (!f.startsWith("pending/")) openFilePreview(f, attachmentName(f), { origin });
    };
    const photo = (f: string, cls: string) => (
      <button key={f} className={cls} onClick={e => open(f, e.currentTarget)} title={attachmentName(f)}>
        <img src={photoUrl(f)} alt={attachmentName(f)} loading="lazy" />
      </button>
    );
    const fileRow = (f: string) => <button className="ufile" onClick={e => open(f, e.currentTarget)}><span className="fi"><Icon name={fileIcon(f)} size={16} /></span><span className="fn">{attachmentName(f)}</span></button>;
    return (
      <div className="message-row right" id={item.from ? `forward-${item.from.delegationId}` : undefined} data-item-id={item.id} onPointerDown={startTouch} onContextMenu={preventMenu}>
        {swipeIcon}
        {/* iMessage：没发出去时气泡左边一个红色感叹号，点了重试；有附件在传时那里转圈 */}
        {pend?.status === "failed" ? (
          <button className="send-failed" title={t("重试")} aria-label={t("未送达，重试")} onClick={() => retryPending(pend)}>!</button>
        ) : pend && item.files?.length ? (
          <span className="send-progress" aria-label={t("正在发送")}><Icon name="spin" size={16} w={2.2} className="spin" /></span>
        ) : null}
        <div className={`hov right msg${fresh ? " enter-right" : ""}${pend ? " pending" : ""}`}>
        {forwarded ? <ForwardedLine forwarded={forwarded} /> : null}
        {album ? (
          <div className={`u-album${albumOpen ? " open" : ""}`} ref={hasBubble ? undefined : bubble} style={hasBubble ? undefined : swipeStyle}>
            {!albumOpen ? <PhotoStack photos={photos} onOpen={open} /> : null}
            <Disclosure className="album-disclosure" label={t("照片")} count={photos.length} open={albumOpen} onToggle={() => setAlbumOpen(value => !value)}>
              <div className="album-list">{photos.map((f) => photo(f, "u-photo album-item"))}</div>
            </Disclosure>
          </div>
        ) : null}
        {single ? (
          <div className="u-solo" ref={hasBubble ? undefined : bubble} style={hasBubble ? undefined : swipeStyle}>
            {photo(photos[0], "u-photo album-item")}
          </div>
        ) : null}
        {hasBubble ? (
        <div className="u" ref={bubble} style={swipeStyle}>
          {item.from ? <button className="forward-label" onClick={() => void (item.from!.delegationId.startsWith("dg-") ? jumpToDelegation(item.from!.assistantId, item.from!.delegationId, false) : jumpToHandback(item.from!.assistantId, item.from!.delegationId, false))}><ForwardSenderAvatar assistantId={item.from.assistantId} />{t("转自 {name}", { name: item.from.name })}</button> : null}
          {item.quote ? <button className={`quote${quoteSenderName ? " named" : ""}`} onClick={(event) => jumpToQuote(event, item.quote!.itemId)}>{quoteSenderName ? t("{name}：", { name: quoteSenderName }) : ""}{item.quote.text}</button> : null}
          {/* 其他附件是气泡里的一行文件卡 */}
          {item.text ? <span className={`u-text${item.from ? " u-brief" : ""}`}>{item.from ? <Brief text={item.text} /> : item.text}</span> : null}
          {others.map((f) => (f.startsWith("pending/") ? <Fragment key={f}>{fileRow(f)}</Fragment> : <MediaCard key={f} path={f} name={attachmentName(f)} fallback={fileRow(f)} />))}
        </div>
        ) : null}
        {pend?.status === "failed" ? (
          <div className="send-status">
            {t("未送达")}
            <button onClick={() => retryPending(pend)}>{t("重试")}</button>
            <button onClick={() => discardPending(pend)}>{t("删除")}</button>
          </div>
        ) : null}
        {pend || !item.reactions?.length ? null : <Reactions itemId={item.id} reactions={item.reactions} group={Boolean(mentions)} />}
        {pend ? null : <Tools text={item.text} itemId={item.id} />}
        </div>
      </div>
    );
  }

  if (item.kind === "assistant") {
    const hasCards = Boolean(item.streaming) || Boolean(item.cards?.length) || mayHaveInlineCards(item.text) || hasMermaidFence(item.text);
    const parts: ReplyPart[] = hasCards
      ? replyParts(item.text, Boolean(item.streaming))
      : splitTables(item.text).map((part) => ({ kind: "text", part }));
    return (
      <>
        {item.routine ? (
          <div className={`tag${fresh ? " enter-fade" : ""}`}>
            {item.routine.jobId ? (
              <button onClick={() => openJob(item.routine!.jobId!)}><Icon name="clock" size={13} />{item.routine.name}</button>
            ) : <><Icon name="clock" size={13} />{item.routine.name}</>}
          </div>
        ) : null}
        <div className="message-row" data-item-id={item.id} onPointerDown={startTouch} onContextMenu={preventMenu}>
          {swipeIcon}
          <div className={`hov msg${enter}`}>
          {/* 表格单独成卡片（框内左右滑），前后的文字照旧是气泡；正文里的 <card> 和独立 mermaid 按顺序画成卡片；第一块接住滑动回复和菜单定位 */}
          {parts.map((entry, i) => entry.kind === "card" ? (
            <InlineCard
              key={`c${i}`}
              card={entry.card.card}
              cardIds={item.cards}
              itemId={item.id}
              cardIndex={entry.cardIndex}
              digest={entry.card.digest}
              closed={entry.card.closed}
              interactionBroken={entry.card.interactionBroken}
              held={Boolean(item.holdCards?.includes(entry.cardIndex))}
              streaming={entry.card.streaming || Boolean(item.holdCards?.includes(entry.cardIndex))}
            />
          ) : entry.kind === "mermaid" ? (
            <BareMermaidCard
              key={`m${i}`}
              source={entry.source}
              closed={entry.closed}
              streaming={Boolean(item.streaming)}
            />
          ) : entry.part.table ? (
            <div key={i} className="tablecard" data-part={i} ref={i === 0 ? bubble : undefined} style={i === swipePart ? swipeStyle : undefined}>
              <Markdown text={entry.part.md} />
            </div>
          ) : (
            <div key={i} className={`b${inlineDraftId && i === parts.length - 1 ? " wide" : ""}`} data-part={i} ref={i === 0 ? bubble : undefined} style={i === swipePart ? swipeStyle : undefined}>
              {i === 0 && item.quote ? <button className={`quote${quoteSenderName ? " named" : ""}`} onClick={(event) => jumpToQuote(event, item.quote!.itemId)}>{quoteSenderName ? t("{name}：", { name: quoteSenderName }) : ""}{item.quote.text}</button> : null}
              <Markdown text={entry.part.md} streaming={item.streaming && i === parts.length - 1} mentions={mentions} />
              {inlineDraftId && i === parts.length - 1 ? <InlineDraft draftId={inlineDraftId} /> : null}
            </div>
          ))}
          <Tools
            text={mayHaveInlineCards(item.text) ? replyPlainText(item.text) : item.text}
            getCopyText={() => itemCopyText(item)}
            itemId={item.id}
            onOpenTurn={
              turnTarget.assistantId
                ? () => openTurn(turnTarget.assistantId!, item.id, { ...(turnTarget.topicId ? { topicId: turnTarget.topicId } : {}), ...(turnTarget.groupId ? { groupId: turnTarget.groupId } : {}) })
                : undefined
            }
          />
          </div>
        </div>
      </>
    );
  }

  if (item.kind === "note") {
    // 定时任务到执行时间：只写一行。老记录里带着检查到的原始内容，那是给群主的材料，不显示
    if (item.icon === "routine" && isRoutineDueNote(item.text, item.routineId)) {
      return <div className={`sys routine-note${fresh ? " enter-fade" : ""}`} data-item-id={item.id}><Icon name="clock" size={14} /><span>{item.text.replace(/，检查到：[\s\S]*$/u, "")}</span></div>;
    }
    const openSetup = !item.handbackId && !item.targetGroupId && !item.targetTopicId && item.icon === "info" && item.text.includes("尚未配置模型");
    const openTarget = !item.handbackId && !(item.icon === "skill" && item.path)
      ? item.targetGroupId
        ? () => void openNoteGroup(item.targetGroupId!)
        : item.targetTopicId && noteSel
          ? () => void openAssistantTopic(noteSel, item.targetTopicId!)
          : undefined
      : undefined;
    // 长原因或长汇报用统一展开行；一两行能看完的原文直接显示
    if (item.detail) return <NoteWithDetail icon={item.icon} text={item.text} detail={item.detail} fresh={fresh} itemId={item.id} onOpenTarget={openTarget} />;
    return (
      <div className={`sys${fresh ? " enter-fade" : ""}`} id={item.handbackId ? `handback-${item.handbackId}` : undefined} data-item-id={item.id}>
        {openTarget ? <button className="sys-group" onClick={openTarget}>{item.icon !== "split" ? <Icon name={NOTE_ICON[item.icon]} size={14} /> : null}{item.text}</button> : openSetup ? <button type="button" className="sys-group sys-setup" onClick={() => openAddProvider()}><Icon name={NOTE_ICON[item.icon]} size={14} /><span>{item.text}</span></button> : <>
          {item.icon !== "split" ? <Icon name={NOTE_ICON[item.icon]} size={14} /> : null}
          {item.handbackId ? <button onClick={() => void jumpToHandback("hob", item.handbackId!, true)}>{item.text}</button> : item.icon === "skill" && item.path ? <button onClick={() => openFilePreview(item.path!)}>{item.text}</button> : item.icon === "memory" ? <span className="sys-memory" title={item.text}>{item.text.replace(/[:：,，;；、]+\s*$/u, "")}</span> : item.text}
        </>}
      </div>
    );
  }

  // 老数据里收起的那几条待办：对话里只放用户需要看的，这些不再显示
  if (item.kind === "todos") return null;

  if (item.kind === "question") return <QuestionItem approvalId={item.approvalId} fresh={fresh} itemId={item.id} />;

  if (item.kind === "job") return <JobItem jobId={item.jobId} round={item.round} fresh={fresh} itemId={item.id} />;

  if (item.kind === "draft") return <DraftItem draftId={item.draftId} enter={enter} itemId={item.id} />;

  if (item.kind === "delegation") return <DelegationItem delegationId={item.delegationId} fresh={fresh} itemId={item.id} />;

  if (item.kind === "card") return <CardItem cardId={item.cardId} fresh={fresh} itemId={item.id} />;

  if (item.kind === "topic") return item.topicId.startsWith("tp-") ? <AssistantTopicCard topicId={item.topicId} fresh={fresh} itemId={item.id} /> : <TopicCard topicId={item.topicId} fresh={fresh} itemId={item.id} />;

  if (item.kind === "image") return <ImageGenCard {...item} fresh={fresh} itemId={item.id} />;

  if (item.kind === "app") return <AppCard appId={item.appId} fresh={fresh} itemId={item.id} />;

  if (item.kind !== "file") return null;
  // 老数据里可能有一条没存 path 的文件条目：只显示名字，不进预览，避免 path.lastIndexOf 抛异常把整页带白。
  if (!item.path) {
    return (
      <div className={`att filecard${fresh ? " enter" : ""}`} data-item-id={item.id} title={t("文件路径缺失，无法预览")}>
        <span className="ico">
          <Icon name="file" size={18} />
        </span>
        <span>
          <span className="n" style={{ display: "block" }}>
            {item.name || t("文件")}
          </span>
          {item.meta ? <span className="m">{item.meta}</span> : null}
        </span>
      </div>
    );
  }

  return isImagePath(item.path) ? (
    <ImageCard path={item.path} name={item.name} fresh={fresh} itemId={item.id} />
  ) : (
    <MediaCard path={item.path} name={item.name} itemId={item.id} fallback={<FileCard path={item.path} name={item.name} meta={item.meta} fresh={fresh} itemId={item.id} />} />
  );
});

const GestureCard = memo(function GestureCard({ item, touch, onTouchStartItem, children }: { item: Item; touch: boolean; onTouchStartItem?: (item: Item | GroupItem, event: React.PointerEvent) => void; children: ReactNode }) {
  if (!touch || !["job", "question", "image", "file"].includes(item.kind)) return children;
  return <div className="message-row message-card-gesture" data-item-id={item.id} onPointerDown={onTouchStartItem ? (event) => onTouchStartItem(item, event) : undefined} onContextMenu={(event) => event.preventDefault()}>{children}</div>;
});

/** 同一次回复里的几条贴着（只有气泡自己的 4px），换一方说话或开新的一组（lead）才拉开。 */
function opensGroup(prev: Item | undefined, cur: Item): boolean {
  if (!prev) return false;
  return (prev.kind === "user") !== (cur.kind === "user") || Boolean(cur.lead);
}

/** 复制当前消息的文字版：助手消息里的卡片按当前值（open）或定格快照（done）生成，不改写原始历史。 */
export function itemCopyText(item: Item | GroupItem): string {
  const st = typeof getState === "function" ? getState() : undefined;
  if (item.kind === "job") return st?.jobs[item.jobId]?.title ?? "";
  if (item.kind === "question") return st?.approvals[item.approvalId]?.title ?? "";
  if (item.kind === "card") {
    const rec = st?.cards[item.cardId];
    return rec ? cardRecordPlainText(rec) : "";
  }
  if (item.kind === "image") return t("图片");
  if (item.kind === "file") return item.name;
  if (item.kind === "assistant") {
    if (!item.cards?.length && !/<card\b/i.test(item.text)) return item.text;
    const records = inlineCardRecordsForPlainText(item.id, item.cards, (id) => st?.cards[id]);
    return replyPlainText(item.text, records);
  }
  return "text" in item ? item.text : "";
}

/**
 * 消息上的指针手势：触屏长按出菜单、左滑回复（桌面上没有这两样，悬停就有工具行）。
 * 单聊的列表和群里的时间线共用这一份。
 */
function useItemGestures(mentions?: string[]) {
  const touch = useNoHover();
  const [popup, setPopup] = useState<Popup | null>(null);
  const popupRef = useRef(popup);
  popupRef.current = popup;
  const [closing, setClosing] = useState(false);
  const closeTimer = useRef(0);
  const press = useRef<{ timer: number; pointerId: number; item: Item; text: string; anchor: HTMLElement; part: number; top?: number; swipe: SwipeState; ready: boolean } | null>(null);
  const suppressClick = useRef(false);
  const [swipe, setSwipe] = useState<{ id: string; part: number; top?: number; distance: number; ready: boolean } | null>(null);
  const close = useCallback(() => {
    setClosing(true);
    window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => { setPopup(null); setClosing(false); }, 180);
  }, []);
  useEffect(() => () => window.clearTimeout(closeTimer.current), []);
  useEffect(() => {
    const cancel = () => {
      if (press.current) { window.clearTimeout(press.current.timer); press.current.anchor.classList.remove("message-press"); }
      press.current = null;
      setSwipe(null);
    };
    const down = (event: PointerEvent) => {
      if (popupRef.current && event.target instanceof Element && !event.target.closest(".message-popup-menu") && !popupRef.current.anchor.contains(event.target)) {
        suppressClick.current = true;
        window.setTimeout(() => { suppressClick.current = false; }, 1000);
        close();
      }
    };
    const move = (event: PointerEvent) => {
      const p = press.current;
      if (!p || p.pointerId !== event.pointerId) return;
      p.swipe = moveSwipe(p.swipe, event.clientX, event.clientY);
      if (Math.hypot(event.clientX - p.swipe.x, event.clientY - p.swipe.y) > 10) { window.clearTimeout(p.timer); p.anchor.classList.remove("message-press"); }
      if (p.swipe.direction === "vertical") { cancel(); return; }
      if (p.swipe.direction !== "horizontal") return;
      window.clearTimeout(p.timer);
      const ready = swipeReply(p.swipe);
      if (ready && !p.ready) navigator.vibrate?.(10);
      p.ready = ready;
      // 减弱动效时气泡不动（ItemView 不写 transform），图标照常显示进度和就绪；引不引用和正常模式一样，松手时才定
      setSwipe({ id: p.item.id, part: p.part, top: p.top, distance: p.swipe.distance, ready });
    };
    const up = (event: PointerEvent) => {
      const p = press.current;
      if (!p || p.pointerId !== event.pointerId) return;
      // 被卡片分开的后几块：引用这一块自己的字，不是整条回复的开头
      const partText = p.anchor.dataset.part && p.anchor.dataset.part !== "0" ? p.anchor.querySelector(":scope > div")?.textContent?.trim() : undefined;
      if (swipeReply(p.swipe)) { setQuote({ itemId: p.item.id, text: (partText || plain(p.text)).slice(0, 60) }); focusComposer(); }
      cancel();
    };
    const scroll = (event: Event) => {
      cancel();
      if (popupRef.current) {
        if (event.target instanceof Node && popupRef.current.anchor.contains(event.target)) return;
        close();
      }
    };
    const click = (event: MouseEvent) => {
      if (!suppressClick.current) return;
      suppressClick.current = false;
      if (event.target instanceof Element && !event.target.closest(".message-popup-menu")) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("pointermove", move, true);
    document.addEventListener("pointerup", up, true);
    document.addEventListener("pointercancel", cancel, true);
    document.addEventListener("scroll", scroll, true);
    document.addEventListener("click", click, true);
    return () => {
      cancel();
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("pointermove", move, true);
      document.removeEventListener("pointerup", up, true);
      document.removeEventListener("pointercancel", cancel, true);
      document.removeEventListener("scroll", scroll, true);
      document.removeEventListener("click", click, true);
    };
  }, [close]);
  const startTouch = useCallback((item: Item | GroupItem, event: React.PointerEvent) => {
    if (event.pointerType !== "touch" || !actionsFor(item.kind).length) return;
    const target = event.target as Element;
    const interactive = target.closest("a,button,input,textarea,select,[contenteditable],.draft,.album-stack");
    const cardRoot = interactive && (interactive.matches(".filecard,.imgcard,.igen-img") && (item.kind === "file" || item.kind === "image"));
    if (interactive && !cardRoot) return;
    // 回复正文里的卡片有自己的滑动和点按（轮播、标签页、翻卡），不接长按菜单和左滑回复
    if (target.closest(".inline-card")) return;
    const row = event.currentTarget as HTMLElement;
    const anchor = target.closest<HTMLElement>(".u,.b,.tablecard,.igen,.filecard,.imgcard,.media-audio,.media-video") ?? row.querySelector<HTMLElement>(".u,.b,.tablecard,.igen,.filecard,.imgcard,.media-audio,.media-video");
    // 已经浮起来的那条再长按：交给系统选文字，不再弹我们的菜单
    if (!anchor || popupRef.current?.anchor === anchor) return;
    if (press.current) { window.clearTimeout(press.current.timer); press.current.anchor.classList.remove("message-press"); }
    anchor.classList.add("message-press");
    const text = itemCopyText(item);
    const { clientX: x, clientY: y, pointerId } = event;
    const timer = window.setTimeout(() => {
      press.current = null;
      suppressClick.current = true;
      window.setTimeout(() => { suppressClick.current = false; }, 1000);
      navigator.vibrate?.(10);
      window.clearTimeout(closeTimer.current);
      setClosing(false);
      setPopup({ anchor, item, text, right: item.kind === "user" });
    }, HOLD_MS);
    const part = Number(anchor.dataset.part ?? 0);
    const top = part ? anchor.getBoundingClientRect().top - row.getBoundingClientRect().top : undefined;
    press.current = { timer, pointerId, item, text, anchor, part, top, swipe: { x, y, direction: "pending", distance: 0 }, ready: false };
  }, []);
  const selectText = () => {
    if (!popup) return;
    const target = popup.item;
    window.clearTimeout(closeTimer.current);
    suppressClick.current = false;
    setClosing(false);
    setPopup(null);
    if (target.kind === "user" || target.kind === "assistant") {
      openTextReader({
        kind: target.kind,
        text: itemCopyText(target),
        ...(mentions?.length ? { mentions } : {}),
      });
    }
  };
  return { touch, swipe, onTouchStartItem: touch ? startTouch : undefined, popup: popup ? <MessagePopup popup={popup} close={close} selectText={selectText} closing={closing} /> : null };
}

/**
 * 对话里只放用户要看的：记忆写入、技能沉淀和改版这类记录只给模型和设置页（老数据里还有，这里滤掉）；
 * 同一个任务续做了几轮，只留最新一轮那张卡，前几轮在任务详情里切换着看。
 */
export function visibleItems<T extends Item>(items: T[]): T[] {
  const latest = new Map<string, number>();
  for (const item of items) if (item.kind === "job") latest.set(item.jobId, Math.max(latest.get(item.jobId) ?? 0, item.round ?? 0));
  return items.filter((item) => {
    if (item.kind === "note") return item.icon !== "memory" && !(item.icon === "skill" && item.path);
    if (item.kind === "job") return (item.round ?? 0) === latest.get(item.jobId);
    return true;
  });
}

/** 这一页上已经出现过的回应：第一次画出来的不弹，之后新挂上、换了表情的才弹一下 */
const shownReactions = new Set<string>();

/**
 * 你消息下面贴着气泡的小胶囊：助手的表情回应（模型点的，或者它回了 NO_REPLY 时系统替它挂的 👀）。
 * 群里每个助手一个，带它的头像；单聊只有一个助手，只放表情。
 */
const Reactions = memo(function Reactions({ itemId, reactions, group }: { itemId: string; reactions: { by: string; emoji: string }[]; group: boolean }) {
  const list = useAppSelect((s) => reactions.map((r) => {
    const a = s.assistants.find((x) => x.id === r.by);
    return a ? { id: a.id, name: a.name, sprite: a.sprite } : null;
  }), sameAssistantFaces);
  const mounted = useRef(false);
  const keys = reactions.map((r) => `${itemId}:${r.by}:${r.emoji}`);
  const pop = new Set(mounted.current ? keys.filter((key) => !shownReactions.has(key)) : []);
  useEffect(() => { mounted.current = true; for (const key of keys) shownReactions.add(key); });
  if (!reactions.length) return null;
  return <div className="reactions">{reactions.map((r, i) => {
    const a = list[i];
    return <span className="reaction" key={r.by} title={a?.name}>
      <span className={`reaction-emoji${pop.has(keys[i]) ? " pop" : ""}`} key={r.emoji}>{r.emoji}</span>
      {group && a ? <Avatar assistantId={a.id} sprite={a.sprite} size={16} /> : null}
    </span>;
  })}</div>;
});

function estimateItemHeight(item: Item): number {
  if (item.kind === "note") return item.detail ? 64 : 36;
  if (item.kind === "job" || item.kind === "delegation") return 132;
  if (item.kind === "question") return 160;
  if (item.kind === "draft") return 180;
  if (item.kind === "card") return 160;
  if (item.kind === "image") return 280;
  if (item.kind === "file") return 76;
  if (item.kind === "topic") return 92;
  if (item.kind === "user" || item.kind === "assistant") {
    const lines = Math.min(20, Math.max(1, Math.ceil(item.text.length / 36)));
    return 44 + lines * 22;
  }
  return 88;
}

function domIdsOf(item: Item): string[] | undefined {
  if (item.kind === "question") return [`approval-${item.approvalId}`];
  if (item.kind === "note" && item.handbackId) return [`handback-${item.handbackId}`];
  return undefined;
}

export const ItemList = memo(function ItemList({
  items: all,
  scrollRef,
  expectRef,
  pinnedRef,
  resetKey,
  targetKey,
  scrollTarget,
  hasMoreAfter,
}: { items: Item[] } & VirtualViewportProps) {
  const items = useMemo(() => visibleItems(all), [all]);
  const inlineDraftKeys = useAppSelect((s) => {
    const ids: string[] = [];
    for (let i = 0; i < items.length - 1; i++) {
      const next = items[i + 1]!;
      if (items[i]!.kind === "assistant" && next.kind === "draft" && s.drafts[next.draftId]) ids.push(next.draftId);
    }
    return ids.join("\0");
  });
  const inlineDraftSet = useMemo(() => new Set(inlineDraftKeys ? inlineDraftKeys.split("\0") : []), [inlineDraftKeys]);
  const { touch, swipe, onTouchStartItem, popup } = useItemGestures();
  const rows: VirtualRow[] = [];
  const hasFirstDiv = Boolean(items.length && !isToday(items[0].at) && items[0].kind !== "note");
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const prev = items[i - 1];
    const next = items[i + 1];
    const fresh = isFresh(item.id);
    const inlineDraftId = item.kind === "assistant" && next?.kind === "draft" && inlineDraftSet.has(next.draftId) ? next.draftId : undefined;
    if (inlineDraftId) i++;
    const swiping = swipe?.id === item.id;
    const itemIds = inlineDraftId ? [item.id, next!.id] : [item.id];
    const domIds = domIdsOf(item);
    rows.push({
      key: item.id,
      itemIds,
      domIds,
      estHeight: estimateItemHeight(item) + (inlineDraftId ? 140 : 0) + (needDivider(prev?.at, item.at) || (i === 0 && hasFirstDiv) ? 42 : 0),
      node: (
        <>
          {i === 0 && hasFirstDiv ? <div className="div">{fmtWhen(items[0].at)}</div> : null}
          {needDivider(prev?.at, item.at) ? (
            <div className={`div${fresh ? " enter-fade" : ""}`}>{fmtWhen(item.at)}</div>
          ) : opensGroup(prev, item) ? (
            <div className="g" />
          ) : null}
          <GestureCard item={item} touch={touch} onTouchStartItem={onTouchStartItem}>
            <ItemView
              item={item}
              inlineDraftId={inlineDraftId}
              fresh={fresh}
              touch={touch}
              swipeDistance={swiping ? swipe.distance : 0}
              swipeReady={swiping ? swipe.ready : false}
              swipePart={swiping ? swipe.part : 0}
              swipeTop={swiping ? swipe.top : undefined}
              onTouchStartItem={onTouchStartItem}
              forwarded={item.kind === "user" ? item.forwardedFrom : undefined}
            />
          </GestureCard>
        </>
      ),
    });
  }
  return (
    <>
      <VirtualList
        rows={rows}
        scrollRef={scrollRef}
        expectRef={expectRef}
        pinnedRef={pinnedRef}
        resetKey={resetKey}
        targetKey={targetKey}
        scrollTarget={scrollTarget}
        hasMoreAfter={hasMoreAfter}
      />
      {popup}
    </>
  );
});

/**
 * 群里的时间线：同一个成员连着说的合成一段（左边头像，上面一行名字、群主标签和时间，内容缩进）。
 * 你的消息照旧在右边，系统条目居中。
 */
export const GroupItemList = memo(function GroupItemList({
  g,
  items: all,
  scrollRef,
  expectRef,
  pinnedRef,
  resetKey,
  targetKey,
  scrollTarget,
  hasMoreAfter,
}: { g: GroupSummary; items: GroupItem[] } & VirtualViewportProps) {
  const assistants = useAppSelect((s) => s.assistants, sameAssistantsMeta);
  const items = useMemo(() => visibleItems(all), [all]);
  const members = useMemo(() => membersOf(g, assistants), [g, assistants]);
  const names = useMemo(() => members.map((m) => m.name), [members]);
  const { touch, swipe, onTouchStartItem, popup } = useItemGestures(names);
  const quoteNames = useMemo(() => {
    const byId = new Map<string, string | "user">();
    for (const entry of items) byId.set(entry.id, entry.speaker);
    const out = new Map<string, string>();
    for (const entry of items) {
      if ((entry.kind === "user" || entry.kind === "assistant") && entry.quote) {
        const speaker = byId.get(entry.quote.itemId);
        if (speaker !== undefined) out.set(entry.id, speaker === "user" ? t("你") : (assistants.find((a) => a.id === speaker)?.name ?? speaker));
      }
    }
    return out;
  }, [items, assistants]);
  const rows: VirtualRow[] = [];
  const hasFirstDiv = Boolean(items.length && !isToday(items[0].at));
  let previous: GroupItem | undefined;
  for (let i = 0; i < items.length; i++) {
    const startIdx = i;
    const item = items[i];
    const fresh = isFresh(item.id);
    const divider = needDivider(previous?.at, item.at) ? <div className={`div${fresh ? " enter-fade" : ""}`}>{fmtWhen(item.at)}</div> : null;
    const firstDiv = startIdx === 0 && hasFirstDiv ? <div className="div">{fmtWhen(items[0].at)}</div> : null;
    // 你的消息、系统条目各自一行，不参与分段
    if (item.kind === "user" || item.kind === "note" || item.speaker === "user") {
      previous = item;
      const swiping = swipe?.id === item.id;
      rows.push({
        key: item.id,
        itemIds: [item.id],
        domIds: domIdsOf(item),
        estHeight: estimateItemHeight(item) + (divider || firstDiv ? 42 : 0),
        node: (
          <>
            {firstDiv}
            {divider}
            <GestureCard item={item} touch={touch} onTouchStartItem={onTouchStartItem}>
              <ItemView
                item={item}
                fresh={fresh}
                touch={touch}
                swipeDistance={swiping ? swipe.distance : 0}
                swipeReady={swiping ? swipe.ready : false}
                swipePart={swiping ? swipe.part : 0}
                swipeTop={swiping ? swipe.top : undefined}
                onTouchStartItem={onTouchStartItem}
                mentions={names}
                quoteSenderName={quoteNames.get(item.id)}
                forwarded={item.forwardedFrom}
              />
            </GestureCard>
          </>
        ),
      });
      continue;
    }
    const run: GroupItem[] = [item];
    while (items[i + 1] && items[i + 1].speaker === item.speaker && items[i + 1].kind !== "note" && items[i + 1].kind !== "user") run.push(items[++i]);
    previous = run[run.length - 1];
    const speaker = members.find((m) => m.id === item.speaker);
    const domIds = run.flatMap((entry) => domIdsOf(entry) ?? []);
    rows.push({
      key: item.id,
      itemIds: run.map((entry) => entry.id),
      domIds: domIds.length ? domIds : undefined,
      estHeight: 28 + run.reduce((sum, entry) => sum + estimateItemHeight(entry), 0) + (divider || firstDiv ? 42 : 0),
      node: (
        <>
          {firstDiv}
          {divider}
          <div className="gblock">
            <div className="gblock-av">{speaker ? <Avatar assistantId={speaker.id} sprite={speaker.sprite} size={30} /> : null}</div>
            <div className="gblock-main">
              <div className="gblock-name">
                {speaker?.name ?? item.speaker}
                {item.speaker === g.ownerId ? <span className="owner">{t("群主")}</span> : null}
                <small>{fmtList(item.at)}</small>
              </div>
              {run.map((entry) => {
                const swiping = swipe?.id === entry.id;
                return (
                  <GestureCard key={entry.id} item={entry} touch={touch} onTouchStartItem={onTouchStartItem}>
                    <ItemView
                      item={entry}
                      fresh={isFresh(entry.id)}
                      touch={touch}
                      swipeDistance={swiping ? swipe.distance : 0}
                      swipeReady={swiping ? swipe.ready : false}
                      swipePart={swiping ? swipe.part : 0}
                      swipeTop={swiping ? swipe.top : undefined}
                      onTouchStartItem={onTouchStartItem}
                      mentions={names}
                      quoteSenderName={quoteNames.get(entry.id)}
                    />
                  </GestureCard>
                );
              })}
            </div>
          </div>
        </>
      ),
    });
  }
  return (
    <>
      <VirtualList
        rows={rows}
        scrollRef={scrollRef}
        expectRef={expectRef}
        pinnedRef={pinnedRef}
        resetKey={resetKey}
        targetKey={targetKey}
        scrollTarget={scrollTarget}
        hasMoreAfter={hasMoreAfter}
      />
      {popup}
    </>
  );
});
