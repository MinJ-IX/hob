// 中间一栏：头部 + 消息区 + 输入框。
import { t } from "../../../shared/i18n.ts";
import { canHost } from "../account.ts";
import { CwdInput } from "./ComputersSettings.tsx";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AssistantSummary, AssistantTopicSummary, GroupItem, GroupSummary, Item, RouterActivity, TodoItem } from "../../../shared/types.ts";
import { isImagePath } from "../../../shared/media.ts";
import { localPath } from "../outbox.ts";
import { pastedFiles } from "../pasted-files.ts";
import { fileIcon } from "../file-icons.ts";
import { Icon } from "../icons.tsx";
import { fmtWhen, sendName } from "../util.ts";
import { Avatar } from "../sprites.tsx";
import { hasConfiguredChatModel, homeStarters } from "../home.ts";
import { SetupModelCard } from "./HomeBits.tsx";
import { applyMention, filterMembers, groupSuggestionPrefix, isImeCompositionEvent, mentionAt, stepPick } from "../mention.ts";
import { pendingItem } from "../outbox.ts";
import { sideHiddenOf } from "../side-fit.ts";
import {
  assistantSessionKey,
  clearScrollTarget,
  expandPanel,
  getState,
  toggleSideCollapsed,
  jumpToCurrentItem,
  focusComposer,
  groupById,
  groupChatItems,
  groupSpeaking,
  jumpToLatestGroupItems,
  jumpToLatestItems,
  leaveChat,
  loadNewerGroupItems,
  loadNewerItems,
  loadOlderGroupItems,
  openSettings,
  openSheet,
  openTurn,
  removeAttachment,
  renameAssistantTopic,
  send,
  selectGroup,
  setNewTopicCwd,
  setNewTopicTitle,
  setNotice,
  setQuote,
  setSection,
  setText,
  shallow,
  stopAssistant,
  stopAssistantTopic,
  stopGroup,
  attach,
  chatItems,
  composerDraft,
  loadOlderItems,
  openEmbeddedImage,
  openFilePreview,
  photoUrl,
  retryLoadGroupItems,
  retryLoadItems,
  useAppSelect,
  type ScrollTarget,
  type State,
} from "../store.ts";
import { flashItem, useLeave } from "../motion.ts";
import { isStreamingTail } from "../merge.ts";
import { afterScroll, centerScrollTop, expectAfterResize, STICK_GAP } from "../stick.ts";
import { GroupItemList, ItemList } from "./Items.tsx";
import { conversations } from "../image-group.ts";
import { GroupCluster, membersOf } from "./Groups.tsx";
import { ClosedTopic } from "./Topics.tsx";
import { TodoStrip, type RunningJob } from "./Todos.tsx";
import { DelayedText } from "./Empty.tsx";
import { DelayedSkeleton } from "./Skeleton.tsx";
import { ErrorState } from "./ErrorState.tsx";
import { ComposerPlus } from "./ComposerPlus.tsx";
import { Disclosure } from "./Disclosure.tsx";
import { PushPrompt } from "./PushPrompt.tsx";

/** 正在说话时字自己会动，不用状态行；说完一句接着用工具（比如写一个长文件），那条还没收尾，也要照实说在做什么。 */
const showsActivity = (busy: boolean, items: Item[], activity: RouterActivity | null | undefined) => busy && (activity?.state === "tool" || !isStreamingTail(items));

const EMPTY_CHAT_ITEMS: Item[] = [];
const EMPTY_RUNNING_JOBS: RunningJob[] = [];
const EMPTY_ASSISTANTS: AssistantSummary[] = [];

export function conversationState(s: State) {
  const g = groupById(s, s.gsel);
  const a = g ? undefined : s.assistants.find((x) => x.id === s.sel);
  const isNewTopic = Boolean(!g && a && s.newTopic);
  const topic = !g && a && !isNewTopic && s.tsel ? (s.assistantTopics ?? []).find((t) => t.id === s.tsel && t.assistantId === a.id) : undefined;
  const sessionKey = a && !isNewTopic ? assistantSessionKey(a.id, topic?.id ?? s.tsel) : null;
  const items = g ? groupChatItems(s, g.id) : isNewTopic ? [] : chatItems(s, s.sel, topic?.id ?? s.tsel);
  const loaded = g ? s.groupItems[g.id] !== undefined : isNewTopic ? true : sessionKey ? s.items[sessionKey] !== undefined : false;
  const gp = g ? s.groupPages?.[g.id] : undefined;
  const ip = sessionKey ? s.itemPages?.[sessionKey] : undefined;
  const loading = Boolean((g ? gp?.initLoading : ip?.initLoading) && !loaded);
  const error = !loaded ? (g ? gp?.initError ?? null : ip?.initError ?? null) : null;
  const busy = g ? g.busy.length > 0 : isNewTopic ? false : topic ? topic.busy : Boolean(a?.busy);
  const activity = g ? Object.values(s.groupActivity[g.id] ?? {}).find((act) => act?.state === "tool") : (topic ?? a)?.activity;
  return { g, a, topic, isNewTopic, items, loaded, loading, error, busy, empty: Boolean((g || a) && loaded && items.length === 0 && !busy && !error), thinking: showsActivity(busy, items, activity) };
}

/** 把毫秒格式化为 m:ss（满 1 小时为 h:mm:ss），用于进行中状态行的实时用时。 */
export function fmtClockElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) return `${hours}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

const THINKING_ROTATE_MS = 8_000;

/** 通用思考的说法（服务端照旧发「正在思考…」，前端换着说，让等待的状态行不显得停住）。 */
export function thinkingPhraseList(): string[] {
  return [t("正在思考…"), t("正在分析…"), t("正在梳理…"), t("正在推敲…"), t("正在斟酌…")];
}

/** 每轮自己的偏移：不同对话从不同的说法开始。 */
function activitySeed(act: RouterActivity | null | undefined): number {
  let hash = 0;
  for (const ch of act?.startedAt ?? "") hash = (hash * 31 + ch.charCodeAt(0)) | 0;
  return Math.abs(hash);
}

/** 通用思考的说法：每 8 秒换下一个（相邻两段一定不同）；具体活动不在这里，照旧显示原文。 */
export function thinkingPhrase(elapsedMs: number | null, seed = 0): string {
  const phrases = thinkingPhraseList();
  const slot = elapsedMs === null || elapsedMs < 0 ? 0 : Math.floor(elapsedMs / THINKING_ROTATE_MS);
  return phrases[(slot + seed) % phrases.length]!;
}

function isGenericThinkingActivity(act: RouterActivity | null | undefined): boolean {
  if (act?.state !== "thinking") return false;
  const label = act?.label?.trim();
  if (!label) return true;
  return label === t("正在思考…", {}, "zh-CN") || label === t("正在思考…", {}, "en") || label === t("正在思考…");
}

/** 进行中状态行文案：通用「正在思考…」在几种说法间每 8 秒换一个；具体活动、重试提示和压缩提示保持原样。 */
export function activityRowLabel(
  act: RouterActivity | null | undefined,
  elapsedMs: number | null,
  speakerName?: string,
): string {
  const label = act?.label?.trim();
  // 压缩提示照实说，不参与轮换；标签缺席时也补上这一句
  if (act?.state === "compacting") {
    const text = label || t("正在压缩上下文…");
    return speakerName ? t("{name}：{label}", { name: speakerName, label: text }) : text;
  }
  if (!isGenericThinkingActivity(act) && label) {
    return speakerName ? t("{name}：{label}", { name: speakerName, label }) : label;
  }
  const phrase = thinkingPhrase(elapsedMs, activitySeed(act));
  return speakerName ? t("{name} {phrase}", { name: speakerName, phrase }) : phrase;
}

/** 忙、但字还没出来时显示当前活动与实时耗时，点击打开本轮执行过程。 */
function Thinking({ leaving, gap, a, activity, topicId }: { leaving: boolean; gap: boolean; a: AssistantSummary; activity?: RouterActivity | null; topicId?: string }) {
  const act = activity === undefined ? a.activity : activity;
  const startedMs = act?.startedAt ? Date.parse(act.startedAt) : Number.NaN;
  const hasStartedAt = Number.isFinite(startedMs);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!hasStartedAt || leaving) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasStartedAt, startedMs, leaving]);

  const elapsedMs = hasStartedAt ? Math.max(0, now - startedMs) : null;
  const elapsed = elapsedMs !== null ? fmtClockElapsed(elapsedMs) : null;
  const text = activityRowLabel(act, elapsedMs);

  return (
    <>
      {gap ? <div className="g" /> : null}
      <div className={`hov think${leaving ? " leaving" : ""}`}>
        <button
          type="button"
          className="activity-line activity-btn"
          role="status"
          title={t("查看过程")}
          aria-label={t("查看过程")}
          onClick={() => openTurn(a.id, undefined, topicId ? { topicId } : undefined)}
        >
          <Avatar assistantId={a.id} sprite={a.sprite} size={46} free motion={act?.state === "tool" ? "work" : "think"} />
          <span className="activity-text">
            <span className="activity-shimmer">{text}</span>
            {elapsed ? (
              <>
                <span className="activity-elapsed" aria-hidden="true">·</span>
                <span className="activity-elapsed">{elapsed}</span>
              </>
            ) : null}
          </span>
        </button>
      </div>
    </>
  );
}

/**
 * 贴底滚动：内容变高（新条目、流式文字、卡片数据晚到、字体加载）或容器变矮（手机键盘弹出）时，若原本就在底部附近就保持在底部。
 * 内容自己变高、变矮、上面掉条目都会让浏览器挪滚动位置，这些都不算离开底部；判断规则见 stick.ts。
 * 新到一条时平滑滚过去；自己刚发的那条无论在哪都滚到底；首次加载、切换助手、重新拉整批对话时瞬间到底。
 * 返回现在是否贴底（回到底部的按钮用）和一个滚到底的函数。
 */
function useStickToBottom(
  ref: React.RefObject<HTMLDivElement | null>,
  expect: React.RefObject<number>,
  resetKey: string,
  len: number,
  firstId: string | undefined,
  mineLast: boolean,
  jumping: boolean,
  hasMoreAfter = false,
) {
  const [stuck, setStuck] = useState(true);
  const pinned = useRef(true);
  const hasMoreAfterRef = useRef(hasMoreAfter);
  hasMoreAfterRef.current = hasMoreAfter;
  const seen = useRef<{ key: string; len: number; firstId?: string; hasMoreAfter: boolean }>({ key: "", len: 0, hasMoreAfter: false });

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const box = () => ({ top: el.scrollTop, height: el.scrollHeight, view: el.clientHeight });
    const onScroll = () => {
      if (hasMoreAfterRef.current) {
        pinned.current = false;
        setStuck(false);
        expect.current = el.scrollTop;
        return;
      }
      const next = afterScroll(pinned.current, expect.current, box());
      expect.current = next.expect;
      if (next.stuck !== pinned.current) {
        pinned.current = next.stuck;
        setStuck(next.stuck);
      }
    };
    const ro = new ResizeObserver(() => {
      if (hasMoreAfterRef.current) {
        pinned.current = false;
        expect.current = el.scrollTop;
        return;
      }
      expect.current = expectAfterResize(pinned.current, expect.current, box());
      if (pinned.current) el.scrollTop = expect.current;
    });
    el.addEventListener("scroll", onScroll, { passive: true });
    ro.observe(el);
    for (const child of Array.from(el.children)) ro.observe(child);
    return () => {
      el.removeEventListener("scroll", onScroll);
      ro.disconnect();
    };
  }, [ref, expect]);

  // 在绘制前定位：进对话页时先画出顶部、下一帧再跳到底，就是那一下闪
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const last = seen.current;
    seen.current = { key: resetKey, len, firstId, hasMoreAfter };
    if (jumping || hasMoreAfter) {
      pinned.current = false;
      setStuck(false);
      expect.current = el.scrollTop;
      return;
    }
    if (last.key !== resetKey || len < last.len) {
      pinned.current = true;
      setStuck(true);
      el.scrollTop = el.scrollHeight;
      expect.current = el.scrollTop;
    } else if (!last.hasMoreAfter && len > last.len && last.firstId === firstId && (pinned.current || mineLast)) {
      pinned.current = true;
      setStuck(true);
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    }
  }, [ref, expect, resetKey, len, firstId, mineLast, jumping, hasMoreAfter]);

  const toBottom = () => {
    const el = ref.current;
    if (!el) return;
    pinned.current = true;
    setStuck(true);
    el.scrollTo({ top: el.scrollHeight, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  };

  const jumpTo = useCallback((top: number, atEnd: boolean) => {
    const el = ref.current;
    if (!el) return;
    pinned.current = atEnd;
    setStuck(atEnd);
    el.scrollTop = top;
    expect.current = el.scrollTop;
  }, [ref, expect]);

  return { atBottom: stuck, toBottom, jumpTo, pinnedRef: pinned };
}

function findScrollRow(container: HTMLElement, target: ScrollTarget): HTMLElement | undefined {
  if (target.domId) return Array.from(container.querySelectorAll<HTMLElement>("[id]")).find((node) => node.id === target.domId);
  if (target.itemId) return Array.from(container.querySelectorAll<HTMLElement>("[data-item-id]")).find((node) => node.dataset.itemId === target.itemId);
  return undefined;
}

/** 定位到跳过来的目标消息：居中滚进可见区域并闪一下，和贴底滚动共用同一份状态避免互相覆盖。 */
function useJumpToTarget(
  ref: React.RefObject<HTMLDivElement | null>,
  targetKey: string | null,
  target: ScrollTarget | null,
  len: number,
  jumpTo: (top: number, atEnd: boolean) => void,
) {
  useLayoutEffect(() => {
    if (!target || !target.ready || !targetKey || target.key !== targetKey) return;
    let raf = 0;
    let cancelled = false;
    const deadline = performance.now() + 1500;
    const locate = () => {
      if (cancelled) return;
      const el = ref.current;
      const row = el ? findScrollRow(el, target) : undefined;
      if (el && row) {
        const bubble = row.querySelector<HTMLElement>(".hov.msg > .u, .hov.msg > .b, .hov.msg > .tablecard, .jobcard, .q, .igen, .filecard, .imgcard, .media-audio, .media-video") ?? row;
        const style = typeof getComputedStyle === "function" ? getComputedStyle(el) : null;
        const headInset = style ? parseFloat(style.paddingTop) || 0 : 0;
        const footInset = style ? parseFloat(style.paddingBottom) || 0 : 0;
        const nextTop = centerScrollTop(
          { top: el.scrollTop, height: el.scrollHeight, view: el.clientHeight },
          el.getBoundingClientRect(),
          bubble.getBoundingClientRect(),
          headInset,
          footInset,
        );
        const atEnd = el.scrollHeight - nextTop - el.clientHeight < STICK_GAP;
        jumpTo(nextTop, atEnd);
        flashItem(row, false);
        clearScrollTarget(target.nonce);
        return;
      }
      if (performance.now() < deadline) raf = requestAnimationFrame(locate);
      else {
        clearScrollTarget(target.nonce);
        setNotice(t("未能定位到这条消息"));
      }
    };
    locate();
    return () => {
      cancelled = true;
      if (raf) cancelAnimationFrame(raf);
    };
  }, [ref, targetKey, target, len, jumpTo]);
}

/**
 * 往上翻加载更早的消息：分页拼到前面以后把滚动位置让回原来那条，看的人不会跳。
 * 让位是程序自己动的，跟着记进预期位置，不然贴底那边会把它当成用户往上翻。
 */
function useOlderMessages(
  ref: React.RefObject<HTMLDivElement | null>,
  id: string | null,
  key: string,
  firstId: string | undefined,
  expect: React.RefObject<number>,
  group = false,
  topicId?: string | null,
  hasMoreAfter = false,
) {
  const anchor = useRef<{ id: string; top: number; key: string } | null>(null);
  const lastFirst = useRef<{ key: string; id?: string }>({ key: "" });
  const capture = () => {
    const el = ref.current;
    if (!el) return;
    const top = el.getBoundingClientRect().top;
    const node = Array.from(el.querySelectorAll<HTMLElement>("[data-item-id]")).find((item) => item.getBoundingClientRect().bottom > top);
    anchor.current = node ? { id: node.dataset.itemId!, top: node.getBoundingClientRect().top, key } : null;
  };
  useLayoutEffect(() => {
    const el = ref.current;
    const old = lastFirst.current;
    if (el && old.key === key && old.id && old.id !== firstId && anchor.current?.key === key) {
      const node = Array.from(el.querySelectorAll<HTMLElement>("[data-item-id]")).find((item) => item.dataset.itemId === anchor.current?.id);
      if (node) {
        el.scrollTop += node.getBoundingClientRect().top - anchor.current.top;
        expect.current = el.scrollTop;
      }
    }
    lastFirst.current = { key, id: firstId };
  }, [ref, key, firstId, expect]);
  return () => {
    const el = ref.current;
    if (!el || !id) return;
    capture();
    if (el.scrollTop < 120) void (group ? loadOlderGroupItems(id) : loadOlderItems(id, false, topicId));
    if (hasMoreAfter && el.scrollHeight - el.scrollTop - el.clientHeight < 120) {
      void (group ? loadNewerGroupItems(id) : loadNewerItems(id, false, topicId));
    }
  };
}

const OlderStatus = memo(function OlderStatus({ id, group = false, topicId }: { id: string | null; group?: boolean; topicId?: string | null }) {
  const key = group ? (id ?? "") : assistantSessionKey(id ?? "", topicId);
  const page = useAppSelect((s) => (group ? s.groupPages?.[key] : s.itemPages?.[key]));
  if (!page?.hasMore && !page?.loading && !page?.error) return null;
  return <div className="older-messages" role="status">{page.error ? <button onClick={() => id && void (group ? loadOlderGroupItems(id, true) : loadOlderItems(id, true, topicId))}>{t("读取失败：{error}", { error: page.error })} · {t("重试")}</button> : page.loading ? <DelayedText text={t("正在读取更早的消息…")} /> : null}</div>;
});

const NewerStatus = memo(function NewerStatus({ id, group = false, topicId }: { id: string | null; group?: boolean; topicId?: string | null }) {
  const key = group ? (id ?? "") : assistantSessionKey(id ?? "", topicId);
  const page = useAppSelect((s) => (group ? s.groupPages?.[key] : s.itemPages?.[key]));
  if (!page?.loadingAfter && !page?.afterError) return null;
  return <div className="older-messages" role="status">{page.afterError ? <button onClick={() => id && void (group ? loadNewerGroupItems(id, true) : loadNewerItems(id, true, topicId))}>{t("读取失败：{error}", { error: page.afterError })} · {t("重试")}</button> : page.loadingAfter ? <DelayedText text={t("正在读取更新的消息…")} /> : null}</div>;
});

/** 最后一条是不是自己刚发的（转自别的助手的不算）。 */
function isMine(item: Item | undefined): boolean {
  return item?.kind === "user" && !item.from;
}

/** 回到底部：离开底部时出现，助手在回复时圈里是三个点。一直留在 DOM 里，靠透明度淡入淡出。 */
function JumpToBottom({ show, busy, onClick }: { show: boolean; busy: boolean; onClick: () => void }) {
  return (
    <button
      className={`jump${show ? " show" : ""}`}
      onClick={onClick}
      title={t("回到最新消息")}
      aria-label={t("回到最新消息")}
      aria-hidden={!show}
      tabIndex={show ? 0 : -1}
    >
      {busy ? (
        <span className="jump-dots" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
      ) : (
        <Icon name="arrowDown" size={20} />
      )}
    </button>
  );
}

/** 这个对话里正在跑的任务，按卡片先后；交给输入框上方那一条显示。 */
function runningJobs(s: Pick<State, "jobs">, items: Item[]): RunningJob[] {
  // 一个任务续做过会有几张卡，前面的停在当时那一轮；跳到最后那张（现在这一轮）
  const cards = new Map<string, string>();
  for (const item of items) if (item.kind === "job" && s.jobs[item.jobId]?.status === "running") cards.set(item.jobId, item.id);
  return [...cards].map(([id, itemId]) => {
    const job = s.jobs[id]!;
    return { id, itemId, title: job.title, since: job.startedAt ?? job.createdAt };
  });
}

function sameRunningJobs(a: RunningJob[], b: RunningJob[]): boolean {
  return a.length === b.length && a.every((x, i) => x.id === b[i]!.id && x.itemId === b[i]!.itemId && x.title === b[i]!.title && x.since === b[i]!.since);
}

function TopicTitle({ topic }: { topic: AssistantTopicSummary }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(topic.name);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setDraft(topic.name);
    setEditing(false);
  }, [topic.id, topic.name]);
  const commit = async () => {
    if (busy) return;
    const next = draft.trim();
    if (!next || next === topic.name) {
      setDraft(topic.name);
      setEditing(false);
      return;
    }
    setBusy(true);
    const err = await renameAssistantTopic(topic.assistantId, topic.id, next);
    setBusy(false);
    if (err) setNotice(err);
    else setEditing(false);
  };
  if (editing) {
    return (
      <input
        autoFocus
        maxLength={40}
        className="ccap-nm-edit"
        aria-label={t("话题名")}
        value={draft}
        disabled={busy}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => void commit()}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            void commit();
          } else if (e.key === "Escape") {
            setDraft(topic.name);
            setEditing(false);
          }
        }}
      />
    );
  }
  return (
    <button
      type="button"
      className="ccap-nm ccap-nm-btn"
      title={t("点击修改话题名")}
      onClick={() => {
        setDraft(topic.name);
        setEditing(true);
      }}
    >
      {topic.name}
    </button>
  );
}

/**
 * 顶上正中：一个大头像浮着，名字在它下面垫一层磨砂胶囊，消息从下面滚过去。
 * 位置有限只放一行名字：话题显示话题名（新话题显示「新话题」），主对话显示群名或助手名。
 */
const ChatHead = memo(function ChatHead({
  g,
  a,
  topic,
  isNewTopic,
  parent,
  mobile,
}: {
  g?: GroupSummary;
  a?: AssistantSummary;
  topic?: AssistantTopicSummary;
  isNewTopic?: boolean;
  parent?: GroupSummary;
  mobile?: boolean;
}) {
  const assistants = useAppSelect((s) => (g ? s.assistants : EMPTY_ASSISTANTS));
  const size = mobile ? 56 : 48;
  const owner = g && parent ? assistants.find((x) => x.id === g.ownerId) : undefined;
  const face = owner ? <Avatar assistantId={owner.id} sprite={owner.sprite} size={size} /> : g ? <GroupCluster g={g} assistants={assistants} size={size} /> : a ? <Avatar assistantId={a.id} sprite={a.sprite} size={size} /> : null;
  const name = isNewTopic ? t("新话题") : g?.name ?? topic?.name ?? a?.name ?? "";
  return (
    <div className={`ccap${g && !owner ? " cluster" : ""}`} title={name}>
      <span className="ccap-face">{face}</span>
      <div className="ccap-pill">
        {topic ? <TopicTitle topic={topic} /> : <span className="ccap-nm">{name}</span>}
      </div>
    </div>
  );
});

/** 交给主助手的几类事，点一下填进输入框（不直接发送）。首页什么都没有时也用这几条。 */
export function examples(host: boolean): string[] {
  return homeStarters(host).slice(0, 3).map((starter) => starter.prompt);
}

/**
 * 还没有任何消息时：说明这个助手做什么。还没配模型就先引导去设置，否则发出去只会得到一行报错。
 */
function EmptyChat({ a }: { a: AssistantSummary }) {
  const ready = useAppSelect((s) => hasConfiguredChatModel(s.settings?.settings?.models));
  const host = useAppSelect((s) => canHost(s.me));
  return (
    <div className="hello">
      <Avatar assistantId={a.id} sprite={a.sprite} size={88} free motion="home" />
      <div className="t">{a.primary ? t("我是{assistant}，你的主助手", { assistant: sendName(a.name, false) }) : t("我是{assistant}", { assistant: sendName(a.name, false) })}</div>
      {!a.primary && a.duty ? <div className="d">{a.duty}</div> : null}
      {ready ? (
        a.primary ? (
          <div className="ex">
            {examples(host).map((text) => (
              <button
                key={text}
                className="hob-btn"
                onClick={() => {
                  setText(text);
                  focusComposer();
                }}
              >
                {text}
              </button>
            ))}
          </div>
        ) : null
      ) : (
        <SetupModelCard />
      )}
    </div>
  );
}

/** 群里正在说话的成员：底部一行一个人，头像 + 当前活动与实时耗时（没有具体活动时是「名字 正在思考…」），整行可点查看该成员本轮过程。 */
function GroupThinking({ g }: { g: GroupSummary }) {
  const { speaking, assistants, groupActivity } = useAppSelect(
    (s) => ({
      speaking: groupSpeaking(s, g),
      assistants: s.assistants,
      groupActivity: s.groupActivity[g.id],
    }),
    shallow,
  );
  const hasTimer = speaking.some((id) => {
    const startedAt = groupActivity?.[id]?.startedAt;
    return Boolean(startedAt && Number.isFinite(Date.parse(startedAt)));
  });
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!hasTimer) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasTimer]);

  if (!speaking.length) return null;
  return (
    <>
      <div className="g" />
      {speaking.map((id) => {
        const m = assistants.find((a) => a.id === id);
        if (!m) return null;
        const act = groupActivity?.[id];
        const startedMs = act?.startedAt ? Date.parse(act.startedAt) : Number.NaN;
        const elapsedMs = Number.isFinite(startedMs) ? Math.max(0, now - startedMs) : null;
        const elapsed = elapsedMs !== null ? fmtClockElapsed(elapsedMs) : null;
        const text = activityRowLabel(act, elapsedMs, m.name);
        return (
          <div className="hov think" key={id}>
            <button
              type="button"
              className="activity-line activity-btn"
              role="status"
              title={t("查看过程")}
              aria-label={t("查看过程")}
              onClick={() => openTurn(m.id, undefined, { groupId: g.id })}
            >
              <Avatar assistantId={m.id} sprite={m.sprite} size={40} free motion={act?.state === "tool" ? "work" : "think"} />
              <span className="activity-text">
                <span className="activity-shimmer">{text}</span>
                {elapsed ? (
                  <>
                    <span className="activity-elapsed" aria-hidden="true">·</span>
                    <span className="activity-elapsed">{elapsed}</span>
                  </>
                ) : null}
              </span>
            </button>
          </div>
        );
      })}
    </>
  );
}

/** 还没说过话的群：说明这个群负责什么；话题里改成说明这件事就放在这里。 */
function EmptyGroup({ g }: { g: GroupSummary }) {
  const assistants = useAppSelect((s) => s.assistants);
  return (
    <div className="hello">
      <GroupCluster g={g} assistants={assistants} size={88} />
      <div className="t">{g.name}</div>
      <div className="d">{t("@ 一个成员点名")}</div>
    </div>
  );
}

/** 新话题空白页：标题选填、助手未绑 cwd 时展示收起的工作目录输入框；发出第一句话时创建。 */
function NewTopicEmpty({ a }: { a: AssistantSummary }) {
  const { newTopic, newTopicError, me } = useAppSelect((s) => ({ newTopic: s.newTopic, newTopicError: s.newTopicError, me: s.me }), shallow);
  const [cwdOpen, setCwdOpen] = useState(false);
  const computers = useAppSelect((s) => s.computers);
  const draft = newTopic ?? { title: "", cwd: "" };
  return (
    <div className="hello new-topic-empty">
      <Avatar assistantId={a.id} sprite={a.sprite} size={80} free motion="home" />
      <div className="t">{t("创建新话题")}</div>
      <div className="new-topic-form">
        <input
          className="new-topic-title"
          maxLength={40}
          value={draft.title}
          placeholder={t("话题名（选填，不填按第一句话生成）")}
          onChange={(e) => setNewTopicTitle(e.target.value)}
        />
        {!a.cwd && (canHost(me) || computers?.length) ? (
          <Disclosure
            className="new-topic-cwd"
            label={t("工作目录（选填，创建后不可修改）")}
            open={cwdOpen}
            onToggle={() => setCwdOpen((v) => !v)}
          >
            <CwdInput className="new-topic-cwd-input" host={canHost(me)} value={draft.cwd} onChange={setNewTopicCwd} />
          </Disclosure>
        ) : null}
        {newTopicError ? <div className="badline">{newTopicError}</div> : null}
      </div>
    </div>
  );
}

/** 话题顶上那行灰字：谁开的、什么时候。（服务端记的是 createdBy） */
function openLine(g: { createdBy?: string; createdAt: string }, assistants: AssistantSummary[], assistantTopic = false): string {
  const who = g.createdBy && g.createdBy !== "user"
    ? (assistantTopic
        ? t("{name}在主对话创建了话题", { name: assistants.find((a) => a.id === g.createdBy)?.name ?? g.createdBy })
        : t("{name}在综合创建了话题", { name: assistants.find((a) => a.id === g.createdBy)?.name ?? g.createdBy }))
    : t("你创建了这个话题");
  return `${who} · ${fmtWhen(g.createdAt)}`;
}

export { sendName };

/** 当前对话整体的版本号：换了助手或重新拉了对话就变，用来判断该不该平滑滚动。 */
function chatKey(sel: string | null, gen: number | undefined): string {
  return `${sel ?? ""}|${gen ?? 0}`;
}

const ConversationBody = memo(function ConversationBody({
  className,
  scrollRef,
  expectRef,
  resetKey,
  targetKey,
  scrollTarget,
  onScroll,
  g,
  a,
  topic,
  sessionTopicId,
  isNewTopic,
  items,
  loaded,
  loading,
  error,
  hasMoreAfter,
  empty,
  busy,
  scrollId,
  think,
  stick,
}: {
  className: string;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  expectRef: React.RefObject<number>;
  resetKey: string;
  targetKey: string | null;
  scrollTarget: ScrollTarget | null;
  onScroll: React.UIEventHandler<HTMLDivElement>;
  g?: GroupSummary;
  a?: AssistantSummary;
  topic?: AssistantTopicSummary;
  sessionTopicId: string | null;
  isNewTopic: boolean;
  items: Item[];
  loaded: boolean;
  loading: boolean;
  error: string | null;
  hasMoreAfter: boolean;
  empty: boolean;
  busy: boolean;
  scrollId: string | null;
  think: ReturnType<typeof useLeave>;
  stick: { atBottom: boolean; toBottom: () => void; pinnedRef: React.RefObject<boolean> };
}) {
  const suggestions = hasMoreAfter || think.mounted ? undefined : g?.suggestions ?? topic?.suggestions ?? a?.suggestions;
  const needAssistants = Boolean(g?.parentId || topic || suggestions?.length);
  const assistants = useAppSelect((s) => (needAssistants ? s.assistants : EMPTY_ASSISTANTS));
  const ready = useAppSelect((s) => hasConfiguredChatModel(s.settings?.settings?.models));
  const failed = Boolean(!loaded && error);
  const colRef = useRef<HTMLDivElement>(null);
  // 推荐问消失时暂用之前列高兜底，自然高度够了或换会话再清，避免贴底气泡往下跳。
  const floorRef = useRef({ key: "", height: 0, width: 0 });
  useLayoutEffect(() => {
    const col = colRef.current, sc = scrollRef.current, floor = floorRef.current;
    if (!col || !sc) return;
    if (floor.key !== resetKey || hasMoreAfter) {
      col.style.minHeight = "";
      floor.key = resetKey;
      floor.height = 0;
    }
    if (suggestions?.length) {
      col.style.minHeight = "";
      floor.height = col.getBoundingClientRect().height;
      floor.width = col.clientWidth;
      return;
    }
    if (floor.height <= 0) return;
    const holding = col.style.minHeight !== "";
    const prevTop = holding ? sc.scrollTop : expectRef.current;
    const keep = col.clientWidth === floor.width && (holding || stick.pinnedRef.current || sc.scrollHeight <= sc.clientHeight + 1);
    col.style.minHeight = "";
    if (keep && col.getBoundingClientRect().height < floor.height - 0.5) {
      col.style.minHeight = `${floor.height}px`;
      if (sc.scrollTop < prevTop) { sc.scrollTop = prevTop; expectRef.current = sc.scrollTop; }
    } else floor.height = 0;
  }, [resetKey, hasMoreAfter, suggestions, items.length, think.mounted, busy, scrollRef, expectRef, stick.pinnedRef]);

  return <>
    <div className={className} ref={scrollRef} onScroll={onScroll}><div className={`col${empty || failed ? " mid" : ""}`}
      data-image-group="" ref={el => { colRef.current = el; if (el) conversations.set(el, items); }}
      onClickCapture={event => {
        // 在卡片自己的链接和交互容器之前接住图片，不触发提交。
        if (event.target instanceof HTMLImageElement && event.target.matches("[data-markdown] img")) {
          event.preventDefault(); event.stopPropagation();
          openEmbeddedImage(event.target);
        }
      }}>
      {g?.parentId ? <div className="topic-open-line">{openLine(g, assistants)}</div> : topic ? <div className="topic-open-line">{openLine(topic, assistants, true)}</div> : null}
      {!isNewTopic ? <OlderStatus id={scrollId} group={Boolean(g)} topicId={topic?.id} /> : null}
      {failed ? (
        <ErrorState
          title={g ? t("无法加载群消息") : t("无法加载对话")}
          error={error}
          onRetry={() => {
            if (g) void retryLoadGroupItems(g.id);
            else if (a) void retryLoadItems(a.id, sessionTopicId);
          }}
        />
      ) : !loaded && loading ? (
        <DelayedSkeleton kind="chat" />
      ) : isNewTopic && a ? <NewTopicEmpty a={a} /> : empty ? (g ? <EmptyGroup g={g} /> : topic ? <EmptyTopic topic={topic} /> : a ? <EmptyChat a={a} /> : null) : g ? (
        <GroupItemList
          g={g}
          items={items as GroupItem[]}
          scrollRef={scrollRef}
          expectRef={expectRef}
          pinnedRef={stick.pinnedRef}
          resetKey={resetKey}
          targetKey={targetKey}
          scrollTarget={scrollTarget}
          hasMoreAfter={hasMoreAfter}
        />
      ) : (
        <ItemList
          items={items}
          scrollRef={scrollRef}
          expectRef={expectRef}
          pinnedRef={stick.pinnedRef}
          resetKey={resetKey}
          targetKey={targetKey}
          scrollTarget={scrollTarget}
          hasMoreAfter={hasMoreAfter}
        />
      )}
      {!isNewTopic && hasMoreAfter ? <NewerStatus id={scrollId} group={Boolean(g)} topicId={topic?.id} /> : null}
      {!isNewTopic && !empty && !g && !topic && a && !ready ? <div className="hello setup-stay"><SetupModelCard /></div> : null}
      {think.mounted && !hasMoreAfter && g ? <GroupThinking g={g} /> : think.mounted && !hasMoreAfter && a ? <Thinking a={a} activity={topic ? topic.activity : a.activity} topicId={topic?.id} leaving={think.leaving} gap={items.at(-1)?.kind === "user"} /> : null}
      <FollowUpStrip items={suggestions} group={Boolean(g)} prefix={groupSuggestionPrefix(g, items, assistants)} onPick={(text) => {
        const hasText = typeof getState === "function" ? composerDraft(getState()).text.length > 0 : false;
        setText(text);
        if (!hasText) void send();
      }} />
    </div></div>
    <JumpToBottom
      show={!stick.atBottom || hasMoreAfter}
      busy={busy && !hasMoreAfter}
      onClick={() => {
        if (hasMoreAfter && scrollId) void (g ? jumpToLatestGroupItems(scrollId) : jumpToLatestItems(scrollId, sessionTopicId));
        else stick.toBottom();
      }}
    />
  </>;
});

function EmptyTopic({ topic }: { topic: AssistantTopicSummary }) {
  const a = useAppSelect((s) => s.assistants.find((x) => x.id === topic.assistantId));
  return (
    <div className="hello">
      {a ? <Avatar assistantId={a.id} sprite={a.sprite} size={88} free motion="home" /> : null}
      <div className="t">{topic.name}</div>
    </div>
  );
}

function pickConversationView(s: State) {
  const g = groupById(s, s.gsel);
  const a = g ? undefined : s.assistants.find((x) => x.id === s.sel);
  const isNewTopic = Boolean(!g && a && s.newTopic);
  const topic = !g && a && !isNewTopic && s.tsel ? (s.assistantTopics ?? []).find((t) => t.id === s.tsel && t.assistantId === a.id) : undefined;
  const sessionKey = a && !isNewTopic ? assistantSessionKey(a.id, topic?.id ?? s.tsel) : null;
  const targetKey = g ? `group:${g.id}` : sessionKey;
  const parent = g?.parentId ? groupById(s, g.parentId) : undefined;
  const rawItems = g ? s.groupItems[g.id] : a && !isNewTopic && sessionKey ? s.items[sessionKey] : undefined;
  const pending = targetKey ? s.pending[targetKey] : undefined;
  const loaded = g ? s.groupItems[g.id] !== undefined : isNewTopic ? true : sessionKey ? s.items[sessionKey] !== undefined : false;
  const gp = g ? s.groupPages?.[g.id] : undefined;
  const ip = sessionKey ? s.itemPages?.[sessionKey] : undefined;
  const loading = Boolean((g ? gp?.initLoading : ip?.initLoading) && !loaded);
  const error = !loaded ? (g ? gp?.initError ?? null : ip?.initError ?? null) : null;
  const hasMoreAfter = Boolean(g ? gp?.hasMoreAfter : ip?.hasMoreAfter);
  const busy = g ? g.busy.length > 0 : isNewTopic ? false : topic ? topic.busy : Boolean(a?.busy);
  const activity = g ? Object.values(s.groupActivity[g.id] ?? {}).find((act) => act?.state === "tool") : (topic ?? a)?.activity;
  const gen = g ? (s.groupGen[g.id] ?? 0) : isNewTopic ? 0 : sessionKey ? (s.itemGen[sessionKey] ?? 0) : 0;
  const scrollTarget = targetKey && s.scrollTarget?.key === targetKey ? s.scrollTarget : null;
  return {
    g,
    a,
    topic,
    parent,
    isNewTopic,
    sessionKey,
    targetKey,
    rawItems,
    pending,
    loaded,
    loading,
    error,
    hasMoreAfter,
    busy,
    activity,
    gen,
    scrollTarget,
    sel: s.sel,
    tsel: s.tsel,
  };
}

function useConversationView() {
  const view = useAppSelect(pickConversationView, shallow);
  const items = useMemo(() => {
    if (view.isNewTopic) return EMPTY_CHAT_ITEMS;
    if (view.g) {
      const base = (view.rawItems ?? EMPTY_CHAT_ITEMS) as GroupItem[];
      return view.pending?.length ? [...base, ...view.pending.map((p) => ({ ...pendingItem(p), speaker: "user" }) as GroupItem)] : base;
    }
    const base = view.rawItems ?? EMPTY_CHAT_ITEMS;
    return view.pending?.length ? [...base, ...view.pending.map(pendingItem)] : base;
  }, [view.isNewTopic, view.g, view.rawItems, view.pending]);
  const empty = Boolean((view.g || view.a) && view.loaded && items.length === 0 && !view.busy && !view.error);
  const thinking = showsActivity(view.busy, items, view.activity);
  return { ...view, items, empty, thinking };
}

export const Chat = memo(function Chat({ covered = false }: { covered?: boolean }) {
  const view = useConversationView();
  const { g, a, topic, parent, isNewTopic, sessionKey, targetKey, items, loaded, loading, error, hasMoreAfter, empty, busy, thinking, gen, scrollTarget, sel, tsel } = view;
  const { sideCollapsed, collapsed } = useAppSelect((s) => ({ sideCollapsed: sideHiddenOf(s), collapsed: s.collapsed }), shallow);
  const scrollRef = useRef<HTMLDivElement>(null);
  const jumping = Boolean(scrollTarget);
  const key = g ? `group:${g.id}|${gen}` : isNewTopic ? `${a?.id ?? ""}@new` : chatKey(sessionKey, gen);
  const scrollId = g ? g.id : sel;
  const think = useLeave(thinking, 180);

  const expect = useRef(0);
  const onScroll = useOlderMessages(scrollRef, scrollId, key, items[0]?.id, expect, Boolean(g), topic?.id, hasMoreAfter);
  const stick = useStickToBottom(scrollRef, expect, key, items.length, items[0]?.id, isMine(items.at(-1)), jumping, hasMoreAfter);
  useJumpToTarget(scrollRef, targetKey, scrollTarget, items.length, stick.jumpTo);

  return (
    <main className="chat" inert={covered} aria-hidden={covered || undefined}>
      <div className="chead">
        {sideCollapsed ? <button className="hob-icon-btn side-expand" title={t("展开左栏")} aria-label={t("展开左栏")} onClick={toggleSideCollapsed}><Icon name="panel" size={18} style={{ transform: "scaleX(-1)" }} /></button> : null}
        <ChatHead g={g} a={a} topic={topic} isNewTopic={isNewTopic} parent={parent} />
        {collapsed ? (
          <div className="chead-right">
            <button className="hob-icon-btn hob-icon-btn-lg hob-icon-btn-float chead-btn right" title={t("展开右栏")} onClick={expandPanel}>
              <Icon name="panel" size={18} />
            </button>
          </div>
        ) : null}
      </div>
      <PushPrompt narrow={false} />
      <ConversationBody
        className="msgs"
        scrollRef={scrollRef}
        expectRef={expect}
        resetKey={key}
        targetKey={targetKey}
        scrollTarget={scrollTarget}
        onScroll={onScroll}
        g={g}
        a={a}
        topic={topic}
        sessionTopicId={topic?.id ?? tsel}
        isNewTopic={isNewTopic}
        items={items}
        loaded={loaded}
        loading={loading}
        error={error}
        hasMoreAfter={hasMoreAfter}
        empty={empty}
        busy={busy}
        scrollId={scrollId}
        think={think}
        stick={stick}
      />
      {g?.closedAt || topic?.closedAt ? <ClosedTopic g={(g ?? topic)!} /> : <Composer todos={g ? g.todos : isNewTopic ? undefined : topic ? topic.todos : a?.todos} jobs={isNewTopic ? EMPTY_RUNNING_JOBS : undefined} />}
    </main>
  );
});

/** 推荐提问：接在最后一条回复气泡下面（群里和气泡一样缩进到头像右边）。 */
function FollowUpStrip({ items, group, prefix, onPick }: { items?: string[]; group?: boolean; prefix?: string; onPick: (text: string) => void }) {
  if (!items?.length) return null;
  return (
    <ul className={`followup-strip${group ? " in-group" : ""}`} aria-label={t("推荐提问")}>
      {items.map((item) => (
        <li key={item}>
          <button type="button" className="hob-chip" onClick={() => onPick(`${prefix ?? ""}${item}`)}>{item}</button>
        </li>
      ))}
    </ul>
  );
}

/**
 * 滚到任务卡：走对话里统一的跳转（和点引用、搜索结果一样）。卡片离屏幕远、被列表按需渲染省掉了（票 386），
 * 或者在还没加载的那一段里，都能跳过去；按 DOM 找元素的做法在这几种情况下点了没反应。
 */
function toJobCard(job: RunningJob) {
  void jumpToCurrentItem(job.itemId);
}

const ComposerTodoStrip = memo(function ComposerTodoStrip({ items, jobs, busy }: { items?: TodoItem[]; jobs: RunningJob[]; busy: boolean }) {
  useAppSelect((s) => (jobs.length > 0 ? s.tick : 0));
  return <TodoStrip items={items} jobs={jobs} busy={busy} toCard={toJobCard} />;
});

/** 输入框上方的待办和附件都在这里排成一列。 */
export const Composer = memo(function Composer({ variant = "desktop", todos, jobs: propJobs }: { variant?: "desktop"; todos?: TodoItem[]; jobs?: RunningJob[] } | { variant: "mobile"; todos?: TodoItem[]; jobs?: RunningJob[] }) {
  const { draft, a, g, topic, owner, assistants, nonce, focusComposerNonce, newTopic, newTopicBusy, speakingCount } = useAppSelect((s) => {
    const g = groupById(s, s.gsel);
    const a = s.assistants.find((x) => x.id === s.sel);
    const topic = !g && !s.newTopic && s.sel && s.tsel ? (s.assistantTopics ?? []).find((t) => t.id === s.tsel && t.assistantId === s.sel) : undefined;
    const owner = g ? s.assistants.find((x) => x.id === g.ownerId) : undefined;
    return {
      draft: composerDraft(s),
      a,
      g,
      topic,
      owner,
      assistants: g ? s.assistants : EMPTY_ASSISTANTS,
      nonce: s.nonce,
      focusComposerNonce: s.focusComposerNonce ?? 0,
      newTopic: Boolean(s.newTopic),
      newTopicBusy: s.newTopicBusy,
      speakingCount: g ? groupSpeaking(s, g).length : 0,
    };
  }, shallow);
  const jobs = useAppSelect((s) => {
    if (propJobs !== undefined) return propJobs;
    if (s.newTopic) return EMPTY_RUNNING_JOBS;
    const list = s.gsel ? (s.groupItems[s.gsel] ?? EMPTY_CHAT_ITEMS) : s.sel ? (s.items[assistantSessionKey(s.sel, s.tsel)] ?? EMPTY_CHAT_ITEMS) : EMPTY_CHAT_ITEMS;
    return runningJobs(s, list);
  }, sameRunningJobs);
  const members = useMemo(() => (g ? membersOf(g, assistants) : EMPTY_ASSISTANTS), [g, assistants]);
  const ta = useRef<HTMLTextAreaElement>(null);
  const compRef = useRef<HTMLDivElement>(null);
  // 光标位置要从当前文本的末尾算起（场景预填了「@」时也要直接弹出名单）
  const [caret, setCaret] = useState(draft.text.length);
  const [pick, setPick] = useState(0);
  /** Esc 关掉的那一下：这段字不再弹，改了字再弹 */
  const [muted, setMuted] = useState<string | null>(null);
  /** 名单浮在输入框上面：挂在 body 上按屏幕坐标摆，不被输入框的模糊层裁掉 */
  const [anchor, setAnchor] = useState<{ left: number; bottom: number; width: number } | null>(null);
  const has = draft.text.trim().length > 0 || draft.attachments.length > 0;
  const quote = useLeave(draft.quote !== null, 180);
  // 群里打到 @ 就列成员：名字、职责，群主排第一
  const typing = g ? mentionAt(draft.text, caret, members.map((m) => m.name)) : null;
  const options = g && typing ? filterMembers(members, g.ownerId, typing.query) : [];
  const showing = Boolean(g && typing && options.length && muted !== draft.text);
  const active = options.length ? pick % options.length : 0;

  useLayoutEffect(() => {
    const rect = showing ? compRef.current?.getBoundingClientRect() : undefined;
    // 左边和输入框对齐，最宽不超过输入框
    const next = rect ? { left: rect.left, bottom: window.innerHeight - rect.top + 8, width: Math.min(rect.width, 320) } : null;
    setAnchor((prev) => (prev?.left === next?.left && prev?.bottom === next?.bottom && prev?.width === next?.width ? prev : next));
  }, [showing, draft.text, draft.attachments.length, variant]);

  const choose = (member: AssistantSummary | undefined) => {
    if (!typing || !member) return;
    const next = applyMention(draft.text, typing, member.name);
    setText(next.text);
    setPick(0);
    requestAnimationFrame(() => {
      const el = ta.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(next.caret, next.caret);
      setCaret(next.caret);
    });
  };

  const placeholder = g ? (
    g.replyMode === "all"
      ? (g.parentId ? t("在此话题中发言，未点名时全员依次回应") : t("在综合中发言，未点名时全员依次回应"))
      : (g.parentId ? t("在此话题中发言，未点名时由{owner}接手", { owner: sendName(owner?.name ?? "") }) : t("在综合中发言，未点名时由{owner}接手", { owner: sendName(owner?.name ?? "") }))
  ) : t("给{assistant}发消息", { assistant: sendName(a?.name ?? "") });

  const syncHeight = () => {
    const el = ta.current;
    if (!el) return;
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    const max = (variant === "mobile" ? 7.5 : 11.25) * rem;
    el.style.height = "auto";
    let h = el.scrollHeight;
    if (!draft.text && placeholder) {
      const cs = getComputedStyle(el);
      const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.5;
      const pad = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
      const prev = el.value;
      el.value = placeholder;
      h = Math.max(h, Math.min(el.scrollHeight, Math.ceil(lh * 2 + pad)));
      el.value = prev;
    }
    el.style.height = `${Math.min(h, max)}px`;
  };

  useLayoutEffect(() => {
    syncHeight();
  }, [draft.text, placeholder, nonce, variant]);

  useEffect(() => {
    const el = ta.current;
    if (!el) return;
    let lastW = el.clientWidth;
    const ro = new ResizeObserver(() => {
      const w = el.clientWidth;
      if (w === lastW) return;
      lastW = w;
      syncHeight();
    });
    ro.observe(el);
    let alive = true;
    void document.fonts?.ready?.then(() => { if (alive) syncHeight(); });
    return () => {
      alive = false;
      ro.disconnect();
    };
  }, [draft.text, placeholder, variant]);

  // 显式调用 focusComposer()（如新建助手、从设置页引导对话）时，即使输入框刚挂载也要聚焦并把光标放到末尾；
  // 普通切进对话（手机点进列表）不触发聚焦，避免无故弹出输入法。
  const mountedNonce = useRef(nonce);
  const focusedRequest = useRef(0);
  useEffect(() => {
    const requested = focusComposerNonce > 0 && focusComposerNonce === nonce && focusedRequest.current !== focusComposerNonce;
    if (!requested && nonce === mountedNonce.current) return;
    mountedNonce.current = nonce;
    if (requested) focusedRequest.current = focusComposerNonce;
    const el = ta.current;
    if (!el) return;
    el.focus();
    if (requested) {
      const end = el.value.length;
      el.setSelectionRange(end, end);
      setCaret(end);
    }
  }, [nonce, focusComposerNonce]);

  // 截图直接粘进输入框：和「加文件」一样进附件流程，后台开始上传
  const onPaste = (event: React.ClipboardEvent<HTMLDivElement>) => {
    const files = pastedFiles(event.clipboardData);
    if (!files.length) return;
    event.preventDefault();
    attach(files);
  };

  // 输入框浮在消息上：量出它的高度写到 .chat 上，消息区底部照这个留白；高度未变化时跳过写入避免触发 .chat 继承属性重算
  const wrap = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = wrap.current;
    const host = el?.closest<HTMLElement>(".chat");
    if (!el || !host) return;
    let lastH = -1;
    const ro = new ResizeObserver(() => {
      const h = el.offsetHeight;
      if (h === lastH) return;
      lastH = h;
      host.style.setProperty("--comp-h", `${h}px`);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [variant]);

  const body = (
    <div className={variant === "mobile" ? "mcomp" : "comp"} ref={compRef} onPaste={onPaste}>
      <ComposerTodoStrip items={todos} jobs={jobs} busy={g ? g.busy.length > 0 : Boolean(a?.busy)} />
      {quote.mounted ? (
        <div className={`comp-quote${quote.leaving ? " leaving" : ""}`}>
          <div className="quote">{draft.quote?.text}</div>
          <button className="hob-icon-btn comp-quote-close" onClick={() => setQuote(null)} title={t("取消引用")} aria-label={t("取消引用")}>
            <Icon name="close" size={13} />
          </button>
        </div>
      ) : null}
      {/* 附件：图片是带 × 的缩略图，其他文件是一张小卡（图标 + 名字），和 Telegram 一样 */}
      {draft.attachments.length ? (
        <div className="comp-files" data-image-group="">
          {draft.attachments.map((att) => {
            const path = att.path ?? localPath(att);
            const state = att.status === "uploading" ? " uploading" : att.status === "failed" ? " failed" : "";
            return isImagePath(att.name) ? (
              <span className={`comp-thumb${state}`} key={att.id}>
                <img src={photoUrl(path)} alt={att.name} role="button" tabIndex={0} title={t("查看")} data-image-path={path} data-image-name={att.name} onClick={e => openFilePreview(path, att.name, { origin: e.currentTarget })} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.click(); }} />
                {att.status === "uploading" ? <span className="att-spin"><Icon name="spin" size={18} w={2.2} className="spin" /></span> : null}
                {att.status === "failed" ? <span className="att-bad">!</span> : null}
                <button onClick={() => removeAttachment(att.id)} title={t("移除")} aria-label={t("移除")}>
                  <Icon name="close" size={11} w={2.2} />
                </button>
              </span>
            ) : (
              <span className={`filechip${state}`} key={att.id}>
                <span className="fi">
                  {att.status === "uploading" ? <Icon name="spin" size={16} w={2.2} className="spin" /> : <Icon name={fileIcon(att.name)} size={16} />}
                </span>
                <span className="fn">{att.name}</span>
                <button onClick={() => removeAttachment(att.id)} title={t("移除")} aria-label={t("移除")}>
                  <Icon name="close" size={12} />
                </button>
              </span>
            );
          })}
        </div>
      ) : null}
      {showing && anchor ? createPortal(
        <div className="mention-pop" style={{ left: anchor.left, bottom: anchor.bottom, width: anchor.width }} role="listbox" aria-label={t("成员")}>
          {options.map((m, i) => (
            <button
              key={m.id}
              className={`mp-row${i === active ? " on" : ""}`}
              role="option"
              aria-selected={i === active}
              onMouseEnter={() => setPick(i)}
              onClick={() => choose(m)}
            >
              <Avatar assistantId={m.id} sprite={m.sprite} size={26} />
              <strong>{m.name}</strong>
              <small>{m.id === g?.ownerId ? t("群主 · {duty}", { duty: m.duty }) : m.duty}</small>
            </button>
          ))}
        </div>,
        document.body,
      ) : null}
      <div className="comp-main">
        <ComposerPlus g={g} a={a} topic={topic} onFiles={attach} />
        <textarea
          ref={ta}
          className="ta"
          rows={1}
          value={draft.text}
          placeholder={placeholder}
          onChange={(e) => {
            setText(e.target.value);
            setCaret(e.target.selectionStart ?? e.target.value.length);
          }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
          onKeyDown={(e) => {
            if (isImeCompositionEvent(e.nativeEvent)) return;
            if (showing) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setPick((i) => stepPick(i, 1, options.length));
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setPick((i) => stepPick(i, -1, options.length));
                return;
              }
              if (e.key === "Enter" || e.key === "Tab") {
                e.preventDefault();
                choose(options[active]);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setMuted(draft.text);
                return;
              }
            }
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
        />
        {/* 群里有人正在说话、输入框又是空的：发送键换成停止（有任务在跑不算，那是任务卡的事） */}
        {(g ? speakingCount > 0 : topic ? topic.busy : !newTopic && a?.busy) && !has ? (
          <button className="sendbtn stop" title={t("停止")} onClick={() => void (g ? stopGroup(g.id) : topic && a ? stopAssistantTopic(a.id, topic.id) : a ? stopAssistant(a.id) : undefined)}>
            <Icon name="stop" size={18} />
          </button>
        ) : (
          <button className="sendbtn" title={t("发送")} disabled={!has || newTopicBusy} onClick={() => void send()}>
            <Icon name="send" size={17} />
          </button>
        )}
      </div>
    </div>
  );

  if (variant === "mobile") return <div className="mcomp-wrap" ref={wrap}>{body}</div>;
  return (
    <div className="compwrap" ref={wrap}>
      <div className="col">{body}</div>
    </div>
  );
});

/** 手机上点助手行后切到对话页。 */
export const ChatPage = memo(function ChatPage() {
  const view = useConversationView();
  const { g, a, topic, parent, isNewTopic, sessionKey, targetKey, items, loaded, loading, error, hasMoreAfter, empty, busy, thinking, gen, scrollTarget, sel, tsel } = view;
  const think = useLeave(thinking, 180);
  const scrollRef = useRef<HTMLDivElement>(null);
  const jumping = Boolean(scrollTarget);
  const key = g ? `group:${g.id}|${gen}` : isNewTopic ? `${a?.id ?? ""}@new` : chatKey(sessionKey, gen);
  const scrollId = g ? g.id : sel;

  const expect = useRef(0);
  const onScroll = useOlderMessages(scrollRef, scrollId, key, items[0]?.id, expect, Boolean(g), topic?.id, hasMoreAfter);
  const stick = useStickToBottom(scrollRef, expect, key, items.length, items[0]?.id, isMine(items.at(-1)), jumping, hasMoreAfter);
  useJumpToTarget(scrollRef, targetKey, scrollTarget, items.length, stick.jumpTo);

  return (
    <>
      <div className="chead mobile">
        <button className="hob-icon-btn hob-icon-btn-lg hob-icon-btn-float chead-btn left" title={t("返回")} aria-label={t("返回")} onClick={leaveChat}>
          <Icon name="left" size={22} />
        </button>
        <ChatHead g={g} a={a} topic={topic} isNewTopic={isNewTopic} parent={parent} mobile />
        <div className="chead-right">
          <button className="hob-icon-btn hob-icon-btn-lg hob-icon-btn-float chead-btn right" title={g ? t("群信息") : t("助手信息")} aria-label={g ? t("群信息") : t("助手信息")} onClick={openSheet}>
            <Icon name="more" size={20} />
          </button>
        </div>
      </div>
      <PushPrompt narrow />
      <ConversationBody
        className="mmsgs"
        scrollRef={scrollRef}
        expectRef={expect}
        resetKey={key}
        targetKey={targetKey}
        scrollTarget={scrollTarget}
        onScroll={onScroll}
        g={g}
        a={a}
        topic={topic}
        sessionTopicId={topic?.id ?? tsel}
        isNewTopic={isNewTopic}
        items={items}
        loaded={loaded}
        loading={loading}
        error={error}
        hasMoreAfter={hasMoreAfter}
        empty={empty}
        busy={busy}
        scrollId={scrollId}
        think={think}
        stick={stick}
      />
      {g?.closedAt || topic?.closedAt ? <ClosedTopic g={(g ?? topic)!} /> : <Composer variant="mobile" todos={g ? g.todos : isNewTopic ? undefined : topic ? topic.todos : a?.todos} jobs={isNewTopic ? EMPTY_RUNNING_JOBS : undefined} />}
    </>
  );
});
