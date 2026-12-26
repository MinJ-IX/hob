// 电脑首页输入框下面的模块。左边宽的一栏默认放等你处理、进行中，右边窄的一栏放今天、应用。
// 点「编辑首页」以后可以拖着换位置（两栏之间也能拖）、收起不要的、把收起的加回来；排布存在这台浏览器里。
// 平时没内容的模块不出现；编辑时都摆出来，空的写一句它放什么。数据都是现有状态里的。
// 模块标题在卡片外面，内容放在和手机首页同一套的浅灰分组卡片里（HomeBits 和 styles.css 的 .hs-*）。
import { useEffect, useRef, useState, type CSSProperties, type DragEvent, type FocusEvent, type ReactNode, type RefObject } from "react";
import { currentLocale, t, tIn } from "../../../shared/i18n.ts";
import type { AppSummary, Approval, AssistantSummary, Job } from "../../../shared/types.ts";
import type { FeedPost } from "../api.ts";
import { addModule, hiddenModules, homeFeed, idleSlotPosition, moveModule, removeModule, type HomeColumn, type HomeFeed, type HomeFeedPreviewItem, type HomeLayout, type HomeModuleId, type HomeResumeItem, type HomeStarter, type HomeUpcoming } from "../home.ts";
import { Icon } from "../icons.tsx";
import { prefersReducedMotion } from "../motion.ts";
import { AppIcon } from "./AppIcon.tsx";
import { Avatar } from "../sprites.tsx";
import { chatFeed, clearFeedFocus, closeFeedWatch, goHome, loadFeed, loadFeedWatch, loadHomeLayout, openApp, openApps, openFeedWatch, openJob, openRoutine, reactFeed, saveHomeLayout, seenFeed, select, shallow, starFeed, useApp, useAppSelect, type State } from "../store.ts";
import { clock, fmtWhen } from "../util.ts";
import { Disclosure } from "./Disclosure.tsx";
import { EmptyState } from "./EmptyState.tsx";
import { ErrorState } from "./ErrorState.tsx";
import { FeedWatchList } from "./FeedWatchList.tsx";
import { FeedLinkImage } from "./FeedLinkImage.tsx";
import { proxiedImageUrl } from "./FeedLinkImage.shared.ts";
import { HomeFeedSection, HomeSec, LiveRow, ResumeSection, StarterSection, AskCard } from "./HomeBits.tsx";
import { Markdown } from "./Markdown.tsx";
import { Masonry } from "./Masonry.tsx";
import { DelayedSkeleton } from "./Skeleton.tsx";

const NAMES: Record<HomeModuleId, () => string> = {
  asks: () => t("等你处理"),
  live: () => t("进行中"),
  today: () => t("今天"),
  apps: () => t("应用"),
};

/** 编辑时空模块里、和「添加模块」里写的那一句：这一块放什么。 */
const NOTES: Record<HomeModuleId, () => string> = {
  asks: () => t("助手要你回答的问题，可以直接点选项回答"),
  live: () => t("进行中的任务，和它此刻在做的那一步"),
  today: () => t("今天完成的任务和接下来的定时任务"),
  apps: () => t("助手替你运行着的应用"),
};

/** 等你处理：一张张暖色卡片横着排，电脑上宽了两张并排，多了左右滑；选项直接点，推荐的那个实心。 */
function Asks({ asks }: { asks: Approval[] }) {
  return (
    <HomeSec title={t("等你处理")} count={asks.length}>
      <div className="hs-asks">
        {asks.map((approval) => <AskCard key={approval.id} approval={approval} />)}
      </div>
    </HomeSec>
  );
}

/** 进行中：一件一行，头像、任务名和此刻那一步、跑了多久；多了先收着，点「还有 N 件」展开。 */
const LIVE_SHOWN = 3;
function Live({ jobs, now }: { jobs: Job[]; now: number }) {
  const [all, setAll] = useState(false);
  const shown = all ? jobs : jobs.slice(0, LIVE_SHOWN);
  return (
    <HomeSec title={t("进行中")} count={jobs.length}>
      <div className="hs-live-list">
        {shown.map((job) => <LiveRow key={job.id} job={job} now={now} />)}
        {shown.length < jobs.length ? (
          <button className="hs-row hs-more" onClick={() => setAll(true)}>
            <span>{t("还有 {n} 件", { n: jobs.length - shown.length })}</span>
            <Icon name="down" size={13} />
          </button>
        ) : null}
      </div>
    </HomeSec>
  );
}

const HOUR = 3_600_000;
const TIMELINE_CLUSTER_GAP_PX = 30;

type TimelineEvent = {
  id: string;
  kind: "done" | "next";
  at: number;
  title: string;
  open: () => void;
};

type TimelineCluster = {
  key: string;
  pct: number;
  events: TimelineEvent[];
};

function clusterTimelineEvents(events: TimelineEvent[], from: number, to: number, width: number): TimelineCluster[] {
  const span = Math.max(1, to - from);
  const w = Math.max(120, width);
  const sorted = [...events].sort((a, b) => a.at - b.at);
  const clusters: TimelineCluster[] = [];
  for (const ev of sorted) {
    const clamped = Math.min(Math.max(ev.at, from), to);
    const pct = ((clamped - from) / span) * 100;
    const prev = clusters[clusters.length - 1];
    if (prev && ((pct - prev.pct) / 100) * w < TIMELINE_CLUSTER_GAP_PX) {
      prev.events.push(ev);
      prev.key = prev.events.map((item) => item.id).join("|");
      const avgAt = prev.events.reduce((sum, item) => sum + Math.min(Math.max(item.at, from), to), 0) / prev.events.length;
      prev.pct = ((avgAt - from) / span) * 100;
      // 合并后均值可能向前回落，再和更早的簇检查一次避免重叠
      while (clusters.length >= 2) {
        const last = clusters[clusters.length - 1]!;
        const before = clusters[clusters.length - 2]!;
        if (((last.pct - before.pct) / 100) * w >= TIMELINE_CLUSTER_GAP_PX) break;
        before.events.push(...last.events);
        before.key = before.events.map((item) => item.id).join("|");
        const mergedAt = before.events.reduce((sum, item) => sum + Math.min(Math.max(item.at, from), to), 0) / before.events.length;
        before.pct = ((mergedAt - from) / span) * 100;
        clusters.pop();
      }
    } else {
      clusters.push({ key: ev.id, pct, events: [ev] });
    }
  }
  return clusters;
}

/** 今天：分组卡片顶上一根线，做完的实心点、还要跑的空心点、现在是橙点；相近或同刻的事件合并成入口，点开列出全部。 */
function Today({ done, upcoming, now }: { done: Job[]; upcoming: HomeUpcoming[]; now: number }) {
  const lineRef = useRef<HTMLDivElement>(null);
  const triggerRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [lineWidth, setLineWidth] = useState(320);
  const [openKey, setOpenKey] = useState<string | null>(null);

  useEffect(() => {
    const el = lineRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    setLineWidth(el.clientWidth || 320);
    const ro = new ResizeObserver((entries) => {
      const next = entries[0]?.contentRect.width ?? el.clientWidth;
      if (next > 0) setLineWidth(next);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const midnight = new Date(now).setHours(0, 0, 0, 0);
  const doneAt = (job: Job) => new Date(job.endedAt ?? job.createdAt).getTime();
  const points = [...done.map(doneAt), ...upcoming.map((item) => item.at), now];
  // 线只画今天有事的那一段：最早那件事的前一个钟头，到最晚那件事（至少现在往后 3 个钟头）的后一个钟头
  const first = Math.max(0, Math.floor((Math.min(...points) - midnight) / HOUR) - 1);
  const last = Math.min(24, Math.ceil((Math.max(...points, now + 3 * HOUR) - midnight) / HOUR) + 1);
  const from = midnight + first * HOUR;
  const to = midnight + last * HOUR;
  const x = (at: number) => `${(Math.min(Math.max(at, from), to) - from) / (to - from) * 100}%`;
  const date = new Date(now).toLocaleDateString(currentLocale() === "en" ? "en-US" : "zh-CN", { month: "long", day: "numeric", weekday: "short" });

  const events: TimelineEvent[] = [
    ...done.map((job) => ({
      id: `job:${job.id}`,
      kind: "done" as const,
      at: doneAt(job),
      title: job.title,
      open: () => openJob(job.id),
    })),
    ...upcoming.map((item) => ({
      id: `routine:${item.routine.id}`,
      kind: "next" as const,
      at: item.at,
      title: item.routine.name,
      open: () => openRoutine(item.routine.id),
    })),
  ];
  const clusters = clusterTimelineEvents(events, from, to, lineWidth);
  const activeCluster = openKey ? clusters.find((c) => c.key === openKey && c.events.length > 1) ?? null : null;

  useEffect(() => {
    if (openKey && !activeCluster) setOpenKey(null);
  }, [openKey, activeCluster]);

  const closeCluster = (key?: string) => {
    setOpenKey(null);
    if (key) triggerRefs.current[key]?.focus();
  };

  return (
    <HomeSec title={t("今天")} aside={<span className="hd-date">{date}</span>}>
      <div className="hs-group hs-today-g">
        <div
          className="hm-tl"
          onKeyDown={(event) => {
            if (event.key === "Escape" && activeCluster) {
              event.stopPropagation();
              closeCluster(activeCluster.key);
            }
          }}
        >
          <div className="hd-line" ref={lineRef} style={{ "--now": x(now) } as CSSProperties}>
            {clusters.map((cluster) => {
              if (cluster.events.length === 1) {
                const ev = cluster.events[0]!;
                const label = `${clock(new Date(ev.at))} ${ev.title}`;
                return (
                  <button
                    key={cluster.key}
                    type="button"
                    className={`hd-dot ${ev.kind}`}
                    style={{ left: `${cluster.pct}%` }}
                    title={label}
                    aria-label={label}
                    onClick={ev.open}
                  />
                );
              }
              const firstTime = clock(new Date(cluster.events[0]!.at));
              const lastTime = clock(new Date(cluster.events[cluster.events.length - 1]!.at));
              const timeRange = firstTime === lastTime ? firstTime : `${firstTime}–${lastTime}`;
              const label = t("{time} · {n} 个事件", { time: timeRange, n: cluster.events.length });
              const expanded = activeCluster?.key === cluster.key;
              return (
                <button
                  key={cluster.key}
                  ref={(node) => { triggerRefs.current[cluster.key] = node; }}
                  type="button"
                  className={`hd-dot cluster${expanded ? " on" : ""}`}
                  style={{ left: `${cluster.pct}%` }}
                  title={label}
                  aria-label={label}
                  aria-expanded={expanded}
                  onClick={() => setOpenKey(expanded ? null : cluster.key)}
                >
                  <span aria-hidden="true">{cluster.events.length}</span>
                </button>
              );
            })}
            <span className="hd-now" style={{ left: x(now) }} title={t("现在")} />
          </div>
          <div className="hd-ticks"><span>{`${String(first).padStart(2, "0")}:00`}</span><span>{`${String(last).padStart(2, "0")}:00`}</span></div>
          {activeCluster ? (
            <div className="hd-cluster-pop" role="region" aria-label={t("时间轴事件")}>
              <div className="hd-cluster-head">
                <span>{t("{n} 个事件", { n: activeCluster.events.length })}</span>
                <button type="button" className="hd-cluster-close" onClick={() => closeCluster(activeCluster.key)}>{t("收起")}</button>
              </div>
              {activeCluster.events.map((ev) => (
                <button
                  key={ev.id}
                  type="button"
                  className="hs-row hd-cluster-item"
                  onClick={() => { setOpenKey(null); ev.open(); }}
                >
                  <span className={`hs-ic${ev.kind === "done" ? " done" : " soon"}`}>
                    <Icon name={ev.kind === "done" ? "check" : "clock"} size={14} />
                  </span>
                  <span className="hs-main"><span className="hs-t">{ev.title}</span></span>
                  <span className="hs-time">{clock(new Date(ev.at))}</span>
                </button>
              ))}
            </div>
          ) : null}
        </div>
        {upcoming.map((item, idx) => (
          <button key={item.routine.id} className={`hs-row${idx === 0 ? " hs-next-up" : " hs-upcoming"}`} onClick={() => openRoutine(item.routine.id)}>
            <span className={`hs-ic${idx === 0 ? " next" : " soon"}`}><Icon name="clock" size={idx === 0 ? 15 : 14} /></span>
            <span className="hs-main"><span className="hs-t">{item.routine.name}</span></span>
            <span className="hs-time">{clock(new Date(item.at))}</span>
          </button>
        ))}
        {done.length ? (
          <div className={`hs-done-list${upcoming.length ? " has-up" : ""}`}>
            {done.slice(0, 5).map((job) => (
              <button key={job.id} className="hs-row hs-done" onClick={() => openJob(job.id)}>
                <span className="hs-ic done"><Icon name="check" size={14} /></span>
                <span className="hs-main"><span className="hs-t">{job.title}</span></span>
                <span className="hs-time">{clock(new Date(doneAt(job)))}</span>
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </HomeSec>
  );
}

export const FEED_COLLAPSE_REM = 13.75;
export const FEED_COLLAPSE_HYSTERESIS_REM = 2.5;

/** 判断动态正文是否超过折叠阈值（含迟滞余量，避免只多出半行就出现「展开全文」）。 */
export function isFeedTextLong(scrollHeight: number, remPx: number): boolean {
  const base = remPx > 0 ? remPx : 16;
  return scrollHeight > (FEED_COLLAPSE_REM + FEED_COLLAPSE_HYSTERESIS_REM) * base;
}

/** 动态：助手发的一条条，头像、名字、时间、正文，带链接块或图；先放三条，点了再看全部。
 * 「聊聊」「收藏」「不感兴趣」在卡片底下；不感兴趣收成一行，可以撤销；划进画面一半算看过（仅当页面处于前台可见状态时才标记）。 */
export function FeedRow({ post, page, active = true }: { post: FeedPost; page?: boolean; active?: boolean }) {
  const s = useApp();
  const ref = useRef<HTMLElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const [open, setOpen] = useState(false);
  // 打开时没看过的，这一趟一直标着：划进画面就记成看过（左栏的数马上减），点不能跟着就没了，不然一打开就分不出哪些是新的
  const [fresh, setFresh] = useState(post.unread === true);
  useEffect(() => {
    if (active && post.unread) setFresh(true);
  }, [active, post.unread]);
  useEffect(() => {
    if (!active || !post.unread) return;
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting && entry.intersectionRatio >= 0.5) {
        observer.disconnect();
        void seenFeed(post.id);
      }
    }, { threshold: 0.5 });
    observer.observe(el);
    return () => observer.disconnect();
  }, [active, post.id, post.unread]);
  useEffect(() => {
    const el = textRef.current;
    if (!el || post.reaction === "less" || post.reaction === "stop") {
      setLong(false);
      return;
    }
    const measure = () => {
      const remPx = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      const next = isFeedTextLong(el.scrollHeight, remPx);
      setLong((prev) => (prev === next ? prev : next));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [post.text, post.reaction]);

  const toggleOpen = () => {
    const next = !open;
    setOpen(next);
    if (!next) {
      const card = ref.current?.closest(".feed-card") ?? ref.current;
      if (card && card.getBoundingClientRect().top < 0) {
        card.scrollIntoView({ block: "nearest" });
      }
    }
  };

  if (post.reaction === "less" || post.reaction === "stop") {
    return (
      <div className="hf hf-less" ref={ref as RefObject<HTMLDivElement>}>
        <span className="hf-less-text">{post.reaction === "stop" ? t("已反馈：不再执行此类事项") : t("已减少这类推荐")}</span>
        <span className="hf-less-dot">·</span>
        <button className="hf-undo" onClick={() => void reactFeed(post.id, null)}>{t("撤销")}</button>
      </div>
    );
  }

  const owner = s.assistants.find((a) => a.id === post.assistantId);
  const actions = (
    <>
      <button onClick={() => void chatFeed(post)}>{page ? <Icon name="chat" size={16} /> : null}{t("聊聊")}</button>
      <button className={post.starred ? "on" : ""} onClick={() => void starFeed(post)}>{page ? <Icon name={post.starred ? "starFilled" : "star"} size={16} /> : null}{post.starred ? t("已收藏") : tIn("动态", "收藏")}</button>
      {post.kind === "done" ? <button className={post.reaction === "useful" ? "on" : ""} onClick={() => void reactFeed(post.id, post.reaction === "useful" ? null : "useful")}>{t("有用")}</button> : null}
      <button onClick={() => void reactFeed(post.id, post.kind === "done" ? "stop" : "less")}>{page ? <Icon name="eyeoff" size={16} /> : null}{post.kind === "done" ? t("不再执行此类事项") : t("不感兴趣")}</button>
    </>
  );
  return (
    <article className="hf" ref={ref as RefObject<HTMLElement>}>
      <Avatar assistantId={post.assistantId} sprite={owner?.sprite ?? "hob"} size={32} />
      <div className="hf-body">
        <div className="hf-meta">
          <span className="hf-name">{owner?.name ?? post.assistantId}</span>
          {post.kind === "done" ? <span className="hf-time">{t("替你做了")}</span> : null}
          <span className="hf-time">{fmtWhen(post.at)}</span>
          {fresh || post.unread ? <span className="hf-new" role="img" aria-label={t("未查看")} /> : null}
          {page ? null : <span className="hf-actions">{actions}</span>}
        </div>
        <div className={`hf-text-wrap${long && !open ? " collapsed" : ""}`} ref={textRef}>
          <Markdown className="hf-text md" text={post.text} />
        </div>
        {long ? (
          <Disclosure
            className="hf-toggle"
            label={open ? t("收起") : t("展开全文")}
            open={open}
            onToggle={toggleOpen}
          />
        ) : null}
        {post.jobId ? <a className="hf-link" href={`#/chat/${encodeURIComponent(post.assistantId)}/job/${encodeURIComponent(post.jobId)}`} onClick={(event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          void select(post.assistantId, true, false, true);
          openJob(post.jobId!);
        }}>{t("查看任务和产出")}</a> : null}
        {/* post.image 不保证站内相对路径：http(s) 外链也走 /api/feed/image 代理，避免直连外站被防盗链/混合内容拦下 */}
        {post.image ? <img className="hf-img" src={proxiedImageUrl(post.image)} alt="" loading="lazy" /> : null}
        {post.link ? (
          <a className="hf-link" href={post.link.url} target="_blank" rel="noreferrer">
            {post.link.image ? <FeedLinkImage className="hf-link-img" image={post.link.image} site={post.link.site} /> : null}
            <span className="hf-link-t">{post.link.title}</span>
            <span className="hf-link-s"><Icon name="globe" size={12} />{post.link.site}</span>
          </a>
        ) : null}
        {page ? <div className="hf-foot">{actions}</div> : null}
      </div>
    </article>
  );
}

/**
 * 「动态」：电脑上是竖栏「动态」那一整页（full：竖栏固定在最左，内容占满右边），手机上是底部「动态」标签。
 * 一条一张卡片，操作常驻在每张卡片底下，不用悬停；电脑的宽屏上两列错落排（一列到底会空出一大片），从左到右按时间先后。
 */
export function FeedPage({ full = false, standalone = false, active = true }: { full?: boolean; standalone?: boolean; active?: boolean }) {
  const s = useApp();
  const pageRef = useRef<HTMLElement>(null);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  // 和卡片上的点一样：这一趟打开时是新的，看过了也还算在「n 条新的」里
  const freshIds = useRef(new Set<string>());
  if (active) {
    for (const post of s.feed) if (post.unread) freshIds.current.add(post.id);
  }
  const fresh = s.feed.filter((post) => freshIds.current.has(post.id)).length;
  useEffect(() => {
    if (!active || !s.feedFocusId || s.feedLoaded === false) return;
    const targetId = s.feedFocusId;
    let clearTimer: number | undefined;
    const raf = window.requestAnimationFrame(() => {
      const root = pageRef.current;
      const card = root ? [...root.querySelectorAll<HTMLElement>(".feed-card[data-feed-id]")].find((el) => el.dataset.feedId === targetId) : undefined;
      if (card) {
        card.scrollIntoView({ block: "center", behavior: prefersReducedMotion() ? "auto" : "smooth" });
        setFocusedId(targetId);
        clearTimer = window.setTimeout(() => setFocusedId((current) => (current === targetId ? null : current)), 1800);
      }
      clearFeedFocus();
    });
    return () => {
      window.cancelAnimationFrame(raf);
      if (clearTimer !== undefined) window.clearTimeout(clearTimer);
    };
  }, [active, s.feedFocusId, s.feedLoaded, s.feed.length]);
  const watchItems = (s.feedWatch?.groups ?? []).flatMap((group) => group.items);
  const watchTotal = watchItems.length;
  const watchFailing = watchItems.filter((item) => Boolean(item.error)).length;
  return (
    <main ref={pageRef} className={`feedpage${full ? " setpage" : ""}${standalone && !full ? " setpage narrow" : ""}`}>
      {standalone && !full ? (
        <div className="sethead">
          <button type="button" className="hob-icon-btn" title={t("返回")} aria-label={t("返回")} onClick={() => goHome()}>
            <Icon name="left" size={17} />
          </button>
          <span className="t">{t("动态")}</span>
        </div>
      ) : null}
      <div className="feed-in">
        <header className="feed-head">
          <h1>{t("动态")}</h1>
          {fresh ? <span className="hf-fresh">{t("{n} 条新的", { n: fresh })}</span> : null}
        </header>
        {watchTotal > 0 ? (
          <button type="button" className="feed-watch-entry" onClick={openFeedWatch}>
            <Icon name="eye" size={15} />
            <span className="feed-watch-entry-text">
              {t("正在关注 · {n} 项", { n: watchTotal })}
              {watchFailing > 0 ? <span className="feed-watch-warn">{t("，其中 {m} 项最近查不到", { m: watchFailing })}</span> : null}
            </span>
            <Icon name="chev" size={15} className="feed-watch-chev" />
          </button>
        ) : null}
        {s.feedError && s.feed.length ? <ErrorState size="compact" title={t("动态加载失败")} error={s.feedError} onRetry={() => void loadFeed()} /> : null}
        {s.feedError && !s.feed.length ? (
          <ErrorState title={t("动态加载失败")} error={s.feedError} onRetry={() => void loadFeed()} />
        ) : s.feedLoaded === false ? (
          <DelayedSkeleton kind="cards" count={4} />
        ) : s.feed.length ? (
          <Masonry className="feed-list" gap={16}>
            {s.feed.map((post) => (
              <div className={`feed-card${focusedId === post.id ? " focus" : ""}`} data-feed-id={post.id} key={post.id}>
                <FeedRow post={post} page active={active} />
              </div>
            ))}
          </Masonry>
        ) : (
          <EmptyState
            icon="spark"
            title={t("暂无动态")}
            action={{ label: t("去和 Hob 聊聊"), onClick: () => { goHome(); void select("hob"); } }}
          />
        )}
      </div>
    </main>
  );
}

/** 动态页下面的一层：完整的关注清单，按助手分组、支持取消关注；桌面可点上方「动态」返回，手机有顶栏返回。 */
export function FeedWatchPage({ narrow = false }: { narrow?: boolean }) {
  const s = useApp();
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("[role=dialog], .amenu")) return;
      closeFeedWatch();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const note = t("助手列出来、代码定时去查的东西。不需要的可以直接取消关注；想新增或修改，在对话里跟助手说。");
  return (
    <main className={`feedpage setpage feed-watch-page${narrow ? " narrow" : ""}`}>
      {narrow ? (
        <>
          <div className="sethead">
            <button type="button" className="hob-icon-btn" title={t("返回")} aria-label={t("返回")} onClick={closeFeedWatch}>
              <Icon name="left" size={17} />
            </button>
            <span className="t">{t("正在关注")}</span>
          </div>
          <div className="setmain">
            <div className="feed-watch-body">
              <p className="feed-sub">{note}</p>
              <FeedWatchList view={s.feedWatch} error={s.feedWatchError} onRetry={() => void loadFeedWatch()} onEmptyAction={() => { goHome(); void select("hob"); }} />
            </div>
          </div>
        </>
      ) : (
        <div className="feed-in">
          <button type="button" className="subback" onClick={closeFeedWatch}>
            <Icon name="left" size={15} />
            {t("动态")}
          </button>
          <header className="feed-head">
            <h1>{t("正在关注")}</h1>
          </header>
          <p className="feed-sub">{note}</p>
          <FeedWatchList view={s.feedWatch} error={s.feedWatchError} onRetry={() => void loadFeedWatch()} onEmptyAction={() => { goHome(); void select("hob"); }} />
        </div>
      )}
    </main>
  );
}

/** 首页应用快捷入口：紧凑双列，以真实 AppIcon 为统一主角，只展示名称和必要的弱化副信息；超过 4 个按页轮播。 */
export const APPS_SHOWN = 4;
export const APPS_CAROUSEL_MS = 7000;

function AppTile({ app }: { app: AppSummary }) {
  const sub = app.unavailable
    ? app.computer?.online === false ? t("电脑离线") : t("地址无法打开")
    : app.visitsToday
      ? t("今日 {n} 次访问", { n: app.visitsToday })
      : null;
  return (
    <button type="button" className="ha" onClick={() => openApp(app.id)} title={app.summary}>
      <AppIcon app={app} size={38} className="ha-ic" />
      <span className="ha-body">
        <span className="ha-name">{app.name}</span>
        {sub ? <span className={`ha-sub${app.unavailable ? " warn" : ""}`}>{sub}</span> : null}
      </span>
    </button>
  );
}

export function Apps({ apps }: { apps: AppSummary[] }) {
  const pageCount = Math.ceil(apps.length / APPS_SHOWN);
  const [page, setPage] = useState(0);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [hidden, setHidden] = useState(() => typeof document !== "undefined" && document.visibilityState === "hidden");
  const [reduced, setReduced] = useState(prefersReducedMotion);
  const pointerDown = useRef(false);

  const currentPage = pageCount > 0 ? Math.min(page, pageCount - 1) : 0;

  useEffect(() => {
    if (page !== currentPage) setPage(currentPage);
  }, [page, currentPage]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibility = () => setHidden(document.visibilityState === "hidden");
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = () => setReduced(mq.matches);
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    if (pageCount <= 1 || hovered || focused || hidden || reduced) return;
    const timer = window.setInterval(() => {
      setPage((current) => (current + 1) % pageCount);
    }, APPS_CAROUSEL_MS);
    return () => window.clearInterval(timer);
  }, [pageCount, hovered, focused, hidden, reduced, currentPage]);

  const onBlur = (event: FocusEvent<HTMLDivElement>) => {
    pointerDown.current = false;
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false);
  };

  if (pageCount <= 1) {
    return (
      <HomeSec title={t("应用")} aside={<button className="hs-link" onClick={openApps}>{t("全部")}</button>} className="hm-apps">
        <div className="hm-apps-g">
          <div className="ha-grid">
            {apps.map((app) => <AppTile key={app.id} app={app} />)}
          </div>
        </div>
      </HomeSec>
    );
  }

  const pages = Array.from({ length: pageCount }, (_, index) => apps.slice(index * APPS_SHOWN, (index + 1) * APPS_SHOWN));

  return (
    <HomeSec title={t("应用")} aside={<button className="hs-link" onClick={openApps}>{t("全部")}</button>} className="hm-apps">
      <div
        className="hm-apps-g"
        onPointerEnter={(event) => { if (event.pointerType !== "touch") setHovered(true); }}
        onPointerLeave={(event) => { if (event.pointerType !== "touch") setHovered(false); }}
        onPointerDown={() => { pointerDown.current = true; }}
        onPointerUp={() => { pointerDown.current = false; }}
        onFocus={() => {
          if (pointerDown.current) {
            pointerDown.current = false;
            return;
          }
          setFocused(true);
        }}
        onBlur={onBlur}
      >
        <div className="ha-viewport">
          <div className="ha-track" style={{ ["--ha-page" as string]: currentPage } as CSSProperties}>
            {pages.map((items, index) => (
              <div key={index} className="ha-page" aria-hidden={index !== currentPage || undefined} inert={index !== currentPage}>
                <div className="ha-grid">
                  {items.map((app) => <AppTile key={app.id} app={app} />)}
                </div>
              </div>
            ))}
          </div>
        </div>
        <div className="ha-dots" role="group" aria-label={t("应用分页")}>
          {pages.map((_, index) => (
            <button
              key={index}
              type="button"
              className={`ha-dot-btn${index === currentPage ? " on" : ""}`}
              aria-label={t("第 {n} 页", { n: index + 1 })}
              aria-current={index === currentPage ? "true" : undefined}
              onClick={() => setPage(index)}
            >
              <span className="ha-dot-pill" aria-hidden="true" />
            </button>
          ))}
        </div>
      </div>
    </HomeSec>
  );
}

type BoardSource = {
  assistants: State["assistants"];
  assistantTopics: State["assistantTopics"];
  groups: State["groups"];
  jobs: State["jobs"];
  approvals: State["approvals"];
  routines: State["routines"];
  apps: State["apps"];
  query: State["query"];
  tick: State["tick"];
};
const NOOP_BOARD: BoardSource = {
  assistants: [],
  assistantTopics: [],
  groups: [],
  jobs: {},
  approvals: {},
  routines: [],
  apps: [],
  query: "",
  tick: 0,
};
const pickNoopBoard = (): BoardSource => NOOP_BOARD;
const pickBoardSource = (s: State): BoardSource => ({
  assistants: s.assistants,
  assistantTopics: s.assistantTopics,
  groups: s.groups,
  jobs: s.jobs,
  approvals: s.approvals,
  routines: s.routines,
  apps: s.apps,
  query: s.query,
  tick: s.tick,
});

/**
 * 输入框下面的两栏。平时只摆有内容的模块，一栏都空了另一栏就居中独占；
 * 闲时（无待处理、无进行中）把「继续上次」或首次上手建议落在用户保留的首个 asks/live 槽位，尊重排序与隐藏；
 * 编辑时每个模块都摆出来，可以拖、可以收起，底下列着收起的模块，点一下加回来。
 */
export function HomeBoard({
  editing,
  feed,
  assistants: assistantsProp,
  resume,
  feedPreview,
  starters,
  onPickStarter,
  now: nowProp,
  layout: layoutProp,
  onChangeLayout,
  animateIn = false,
}: {
  editing: boolean;
  feed?: HomeFeed;
  assistants?: AssistantSummary[];
  resume?: HomeResumeItem[];
  feedPreview?: HomeFeedPreviewItem[];
  starters?: HomeStarter[];
  onPickStarter?: (starter: HomeStarter) => void;
  now?: number;
  layout?: HomeLayout;
  onChangeLayout?: (next: (current: HomeLayout) => HomeLayout) => void;
  animateIn?: boolean;
}) {
  const storeSource = useAppSelect(feed ? pickNoopBoard : pickBoardSource, shallow);
  const [localLayout, setLocalLayout] = useState(loadHomeLayout);
  const [dragging, setDragging] = useState<HomeModuleId | null>(null);
  // 只有用户动过才存：没排过的人以后跟着默认排布走
  const touched = useRef(false);
  useEffect(() => {
    if (!layoutProp && touched.current) saveHomeLayout(localLayout);
  }, [layoutProp, localLayout]);
  const layout = layoutProp ?? localLayout;
  const change = (next: (current: HomeLayout) => HomeLayout) => {
    if (onChangeLayout) {
      onChangeLayout(next);
      return;
    }
    touched.current = true;
    setLocalLayout(next);
  };
  const now = nowProp ?? Date.now();
  const data = feed ?? homeFeed(storeSource, now);
  const assistants = assistantsProp ?? storeSource.assistants;
  const has: Record<HomeModuleId, boolean> = {
    asks: data.asks.length > 0,
    live: data.live.length > 0,
    today: data.done.length > 0 || data.routines.length > 0,
    apps: data.apps.length > 0,
  };
  const idleSlot = !editing && !has.asks && !has.live ? idleSlotPosition(layout) : null;
  const hasResume = Boolean(resume?.length);
  const hasFeedPreview = Boolean(feedPreview?.length);
  const hasStarters = !hasResume && !hasFeedPreview && Boolean(starters?.length && onPickStarter);
  const body = (id: HomeModuleId): ReactNode => {
    if (!has[id]) return <HomeSec title={NAMES[id]()}><div className="hs-group hm-empty"><p className="hm-note">{NOTES[id]()}</p></div></HomeSec>;
    switch (id) {
      case "asks": return <Asks asks={data.asks} />;
      case "live": return <Live jobs={data.live} now={now} />;
      case "today": return <Today done={data.done} upcoming={data.routines} now={now} />;
      case "apps": return <Apps apps={data.apps} />;
    }
  };
  // 拖到别的模块上：指针在它上半截就排到它前面，下半截就排到它后面；拖到一栏底下的空处就排到那一栏最后
  const over = (column: HomeColumn, id: HomeModuleId | null) => (event: DragEvent) => {
    if (!dragging) return;
    event.preventDefault();
    if (id === dragging) return;
    let before = id;
    if (id) {
      const box = event.currentTarget.getBoundingClientRect();
      const rest = layout[column].filter((m) => m !== dragging);
      if (event.clientY > box.top + box.height / 2) before = rest[rest.indexOf(id) + 1] ?? null;
    }
    change((current) => moveModule(current, dragging, column, before));
  };
  type Slot = { kind: "module"; id: HomeModuleId } | { kind: "idle"; idleKind: "resume" | "feed" | "starters" };
  const columns = (["main", "side"] as const).map((column) => {
    if (editing) return { column, slots: layout[column].map((id): Slot => ({ kind: "module", id })) };
    const slots: Slot[] = [];
    for (const id of layout[column]) {
      if (has[id]) slots.push({ kind: "module", id });
      else if (idleSlot?.column === column && idleSlot.anchor === id) {
        if (hasResume) slots.push({ kind: "idle", idleKind: "resume" });
        if (hasFeedPreview) slots.push({ kind: "idle", idleKind: "feed" });
        if (hasStarters) slots.push({ kind: "idle", idleKind: "starters" });
      }
    }
    return { column, slots };
  });
  const shown = editing ? columns : columns.filter((c) => c.slots.length);
  if (!shown.length) return null;
  const hidden = hiddenModules(layout);
  return (
    <div className={`hboard${animateIn ? " hboard-in" : ""}${editing ? " editing" : ""}${shown.length === 1 ? " single" : ""}`}>
      {shown.map(({ column, slots }) => (
        <div key={column} className={`hcol hcol-${column}`}>
          {slots.map((slot) => {
            if (slot.kind === "idle") {
              const content = slot.idleKind === "resume"
                ? <ResumeSection items={resume!} assistants={assistants} now={now} />
                : slot.idleKind === "feed"
                  ? <HomeFeedSection items={feedPreview!} now={now} />
                  : <StarterSection starters={starters!} onPick={onPickStarter!} />;
              return (
                <div key={`idle-${slot.idleKind}`} className="hm-slot hm-idle-slot" data-home-idle={slot.idleKind}>
                  {content}
                </div>
              );
            }
            const id = slot.id;
            return editing ? (
              <div
                key={id}
                className={`hm-slot${dragging === id ? " dragging" : ""}`}
                data-module={id}
                draggable
                onDragStart={(event) => {
                  event.dataTransfer.effectAllowed = "move";
                  event.dataTransfer.setData("text/plain", id);
                  setDragging(id);
                }}
                onDragEnd={() => setDragging(null)}
                onDragOver={over(column, id)}
                onDrop={(event) => event.preventDefault()}
              >
                {body(id)}
                <button className="hm-remove" aria-label={t("从首页收起「{name}」", { name: NAMES[id]() })} onClick={() => change((current) => removeModule(current, id))}>
                  <Icon name="minus" size={14} />
                </button>
              </div>
            ) : (
              <div key={id} className="hm-slot" data-module={id}>{body(id)}</div>
            );
          })}
          {editing ? <div className="hcol-drop" onDragOver={over(column, null)} onDrop={(event) => event.preventDefault()}>{t("拖到这里")}</div> : null}
        </div>
      ))}
      {editing ? (
        <div className="hadd">
          <div className="hadd-title">{t("添加模块")}</div>
          {hidden.length ? (
            <div className="hadd-row">
              {hidden.map((id) => (
                <button key={id} className="hadd-item" data-module={id} onClick={() => change((current) => addModule(current, id))}>
                  <span className="hadd-plus"><Icon name="plus" size={15} /></span>
                  <span className="hadd-text"><b>{NAMES[id]()}</b><small>{NOTES[id]()}</small></span>
                </button>
              ))}
            </div>
          ) : <p className="hadd-none">{t("所有模块都已经在首页上")}</p>}
        </div>
      ) : null}
    </div>
  );
}
