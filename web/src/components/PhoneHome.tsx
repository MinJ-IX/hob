// 手机首页（底部「首页」标签）：按单手看一眼的节奏排，不照搬电脑的两栏模块。
// 从上往下：问候和日期；三个数字小方块（等你处理、进行中、今天做完），点了跳到下面那一块；
// 跟助手说话的入口和推荐胶囊；等你处理一张张横着滑，选项直接点；进行中一行一件；今天接下来的定时和做完的。
// 方块、区段、行和卡都是两端共用的（HomeBits），这里只排顺序和间距。
import { memo, useEffect, useMemo, useRef } from "react";
import { currentLocale, t } from "../../../shared/i18n.ts";
import { canHost } from "../account.ts";
import { hasConfiguredChatModel, hasHomeHistory, homeFeed, homeFeedPreview, homeResume, homeStarters, homeSuggestions, isHomeFeedEnabled, RESUME_LIMIT, RESUME_WITH_FEED_LIMIT, type HomeFeed, type HomeStarter } from "../home.ts";
import { Icon } from "../icons.tsx";
import { Avatar } from "../sprites.tsx";
import { composerDraft, ensureHomeFeed, focusComposer, getState, openJob, openRoutine, select, send, setNotice, setText, shallow, useAppSelect, type State } from "../store.ts";
import { clock } from "../util.ts";
import { examples, sendName } from "./Chat.tsx";
import { greeting } from "./Home.tsx";
import { SetupModelCard, AskCard, HomeFeedSection, HomeSec, HomeTiles, LiveRow, ResumeSection, StarterSection, type HomeTile } from "./HomeBits.tsx";
import { HomeScene } from "./HomeScene.tsx";
import { HomeNotice } from "../hosted.tsx";

type Part = "asks" | "live" | "today" | "resume" | "feed";

const pickPhoneHome = (s: State) => ({
  me: s.me,
  assistants: s.assistants,
  assistantTopics: s.assistantTopics,
  groups: s.groups,
  jobs: s.jobs,
  approvals: s.approvals,
  routines: s.routines,
  apps: s.apps,
  feed: s.feed,
  query: s.query,
  homeSuggestions: s.homeSuggestions,
  settings: s.settings,
  tick: s.tick,
});

const EMPTY_FEED: HomeFeed = { asks: [], live: [], done: [], routines: [], apps: [], empty: true };

export const PhoneHome = memo(function PhoneHome({ active = true }: { active?: boolean }) {
  const s = useAppSelect(pickPhoneHome, shallow);
  const page = useRef<HTMLElement>(null);
  const cached = useRef<{ now: number; data: HomeFeed }>({ now: Date.now(), data: EMPTY_FEED });
  const { now, data } = useMemo(() => {
    if (!active) return cached.current;
    const ts = Date.now();
    const next = { now: ts, data: homeFeed(s, ts) };
    cached.current = next;
    return next;
  }, [active, s.assistants, s.assistantTopics, s.groups, s.jobs, s.approvals, s.routines, s.apps, s.query, s.tick]);
  const primary = s.assistants.find((a) => a.primary) ?? s.assistants[0];
  const suggestions = useMemo(
    () => (active ? homeSuggestions(s.assistants, examples(canHost(s.me)), s.homeSuggestions) : []),
    [active, s.assistants, s.homeSuggestions, s.me],
  );
  const ready = hasConfiguredChatModel(s.settings?.settings?.models);
  const hour = new Date(now).getHours();
  const date = new Date(now).toLocaleDateString(currentLocale() === "en" ? "en-US" : "zh-CN", { month: "long", day: "numeric", weekday: "long" });
  const jump = (part: Part) => page.current?.querySelector(`[data-part="${part}"]`)?.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  // 一句话发给某个助手：进它的主对话再发，和电脑首页的胶囊同一条路
  const say = (assistantId: string, text: string) => {
    void select(assistantId);
    void send(text);
  };
  // 首次上手建议：进主助手对话并仅在草稿为空时预填，不自动发送、不覆盖已有草稿
  const pickStarter = (starter: HomeStarter) => {
    if (!primary) return;
    const existing = composerDraft(getState(), primary.id).text.trim();
    void select(primary.id).then(() => {
      if (existing) {
        setNotice(t("输入框已有内容，未覆盖草稿"));
      } else {
        setText(starter.prompt);
      }
      focusComposer();
    });
  };
  const next = data.routines[0];
  const tiles: HomeTile[] = [
    ...(data.asks.length ? [{ n: data.asks.length, label: t("等你处理"), hot: true, onClick: () => jump("asks") }] : []),
    ...(data.live.length ? [{ n: data.live.length, label: t("进行中"), onClick: () => jump("live") }] : []),
    ...(data.done.length ? [{ n: data.done.length, label: t("今日已完成"), onClick: () => jump("today") }] : []),
    ...(!data.done.length && next ? [{ n: clock(new Date(next.at)), label: next.routine.name, onClick: () => openRoutine(next.routine.id) }] : []),
  ];
  const excludeTodayDone = useMemo(
    () => new Set(data.done.slice(0, 5).map((job) => job.id)),
    [data.done],
  );
  const isIdle = ready && data.asks.length === 0 && data.live.length === 0;
  const feedEnabled = isHomeFeedEnabled(s.settings?.settings?.general);
  const needHomeFeed = Boolean(active && isIdle && feedEnabled);
  useEffect(() => {
    if (needHomeFeed) ensureHomeFeed();
  }, [needHomeFeed]);
  const feedPreview = useMemo(
    () => (active && isIdle ? homeFeedPreview({ feed: s.feed, assistants: s.assistants, feedEnabled }) : []),
    [active, isIdle, s.feed, s.assistants, feedEnabled],
  );
  const resumeLimit = feedPreview.length > 0 ? RESUME_WITH_FEED_LIMIT : RESUME_LIMIT;
  const resume = useMemo(
    () => (active && isIdle ? homeResume(s, excludeTodayDone, resumeLimit) : []),
    [active, isIdle, s.assistants, s.assistantTopics, s.groups, s.jobs, excludeTodayDone, resumeLimit],
  );
  const hasHistory = useMemo(
    () => (active ? hasHomeHistory(s) : true),
    [active, s.assistants, s.assistantTopics, s.groups, s.jobs, s.approvals],
  );
  const starters = useMemo(
    () => (active && isIdle && resume.length === 0 && feedPreview.length === 0 && !hasHistory ? homeStarters(canHost(s.me)) : []),
    [active, isIdle, resume.length, feedPreview.length, hasHistory, s.me],
  );
  const showStarters = starters.length > 0;
  const summaryCalm = data.asks.length === 0 && (tiles.length > 0 || resume.length > 0 || feedPreview.length > 0)
    ? t("暂无待处理")
    : undefined;

  return (
    <main className={`ph${showStarters ? " ph-welcome" : ""}`} ref={page}>
      <HomeNotice />
      <header className="ph-head">
        <div className="ph-hi">
          <h1>{greeting(hour)}</h1>
          <p>{date}</p>
        </div>
        <HomeScene assistant={primary} hour={hour} busy={data.live.length > 0} compact />
      </header>

      {ready ? (
        <>
          <HomeTiles tiles={tiles} calm={summaryCalm} />
          {primary ? (
            <button className="ph-say" onClick={() => void select(primary.id)}>
              <Avatar assistantId={primary.id} sprite={primary.sprite} size={26} />
              <span>{t("向{assistant}说明需求", { assistant: sendName(primary.name) })}</span>
              <Icon name="send" size={16} />
            </button>
          ) : null}
          {!showStarters && suggestions.length ? (
            <div className="ph-sug">
              {suggestions.map((item) => {
                const owner = s.assistants.find((a) => a.id === item.assistantId);
                return (
                  <button key={`${item.assistantId}:${item.text}`} className="sg" data-assistant={item.assistantId} onClick={() => say(item.assistantId, item.text)}>
                    <Avatar assistantId={item.assistantId} sprite={owner?.sprite ?? "hob"} size={18} />
                    <span>{item.text}</span>
                  </button>
                );
              })}
            </div>
          ) : null}
        </>
      ) : <SetupModelCard home />}

      {data.asks.length ? (
        <HomeSec part="asks" title={t("等你处理")} count={data.asks.length}>
          <div className="hs-asks ph-asks">
            {data.asks.map((approval) => <AskCard key={approval.id} approval={approval} />)}
          </div>
        </HomeSec>
      ) : null}

      {data.live.length ? (
        <HomeSec part="live" title={t("进行中")} count={data.live.length}>
          <div className="hs-live-list">
            {data.live.map((job) => <LiveRow key={job.id} job={job} now={now} />)}
          </div>
        </HomeSec>
      ) : null}

      {isIdle && resume.length ? (
        <ResumeSection part="resume" items={resume} assistants={s.assistants} now={now} />
      ) : null}

      {isIdle && feedPreview.length ? (
        <HomeFeedSection part="feed" items={feedPreview} now={now} />
      ) : null}

      {showStarters ? (
        <StarterSection part="resume" starters={starters} onPick={pickStarter} />
      ) : null}

      {data.routines.length || data.done.length ? (
        <HomeSec part="today" title={t("今天")}>
          <div className="hs-group hs-today-g">
            {data.routines.slice(0, 3).map((item, idx) => (
              <button key={item.routine.id} className={`hs-row${idx === 0 ? " hs-next-up" : " hs-upcoming"}`} onClick={() => openRoutine(item.routine.id)}>
                <span className={`hs-ic${idx === 0 ? " next" : " soon"}`}><Icon name="clock" size={idx === 0 ? 15 : 14} /></span>
                <span className="hs-main"><span className="hs-t">{item.routine.name}</span></span>
                <span className="hs-time">{clock(new Date(item.at))}</span>
              </button>
            ))}
            {data.done.length ? (
              <div className={`hs-done-list${data.routines.length ? " has-up" : ""}`}>
                {data.done.slice(0, 5).map((job) => (
                  <button key={job.id} className="hs-row hs-done" onClick={() => openJob(job.id)}>
                    <span className="hs-ic done"><Icon name="check" size={14} /></span>
                    <span className="hs-main"><span className="hs-t">{job.title}</span></span>
                    <span className="hs-time">{clock(new Date(job.endedAt ?? job.createdAt))}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        </HomeSec>
      ) : null}
    </main>
  );
});
