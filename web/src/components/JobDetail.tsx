// 任务详情（桌面右侧宽抽屉 / 手机全屏）和任务记录（全部任务）。
// 舞台（头像、标题、正在做什么、柱子）+ 结论 + 文件 + 过程 + 任务内容 + 工作目录；执行过程页共用 RunPage。
import { t, currentLocale } from "../../../shared/i18n.ts";
import { cleanupSettings } from "../../../shared/cleanup.ts";
import { Select } from "./Select.tsx";
import { EmptyState, FilterEmpty } from "./EmptyState.tsx";
import { ErrorState } from "./ErrorState.tsx";
import { DelayedSkeleton } from "./Skeleton.tsx";
import { Suspense, lazy, memo, startTransition, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { Job, JobFilesView, JobStatus, JobStep } from "../../../shared/types.ts";
import { Icon } from "../icons.tsx";
import { isPreviewImage } from "../image-group.ts";
import { fileIcon } from "../file-icons.ts";
import { Avatar } from "../sprites.tsx";
import { useLeave } from "../motion.ts";
import { jobDetailRounds, jobReason } from "../steps.ts";
import { procRows, usedDesktop } from "../run-steps.ts";
import {
  closePanelPages,
  fetchFileMeta,
  loadJobFiles,
  loadWorklog,
  moreWorklog,
  openFilePreview,
  openJob,
  replyJob,
  select,
  selectGroup,
  sedimentJob,
  setJobKeepWork,
  shallow,
  togglePreviewFull,
  useApp,
  useAppSelect,
  type PanelPage,
  type State,
} from "../store.ts";
import { clock, fmtBytes, fmtDuration, fmtElapsed, fmtTokens, fmtWhen } from "../util.ts";
import { Markdown } from "./Markdown.tsx";
import { PanelHead } from "./PanelHead.tsx";
import { StopJobButton } from "./StopJobButton.tsx";
import { Disclosure } from "./Disclosure.tsx";
import { useDesktopScreens } from "../desktop-screens.ts";
import { desktopCatalogOf } from "../panel-stack.ts";
import { JOB_STATUS, StatusTag, jobStatusIcon, sedimentText } from "./status-meta.tsx";
import { Details, FileCards, NowHead, ProcessList, ProcessSection, StageBars, StageHead, StateHead, Summary, charCount, nowOf, useModelName, useNow, useProcess } from "./RunPage.tsx";
import { fmtClock } from "../run-steps.ts";
const DesktopScreen = lazy(() => import("./DesktopView.tsx").then((module) => ({ default: module.DesktopView })));

function thinkingLabel(level: string): string {
  const labels: Record<string, string> = {
    off: t("关"),
    minimal: t("最低"),
    low: t("低"),
    medium: t("中"),
    high: t("高"),
    xhigh: t("很高"),
    max: t("最高"),
  };
  return labels[level] ?? level;
}

const FILTER_STATUS: JobStatus[] = ["running", "waiting", "queued", "done", "stuck", "failed", "stopped"];

/** 是不是还在跑（详情里的“补充/停止”只在这时给）。 */
function active(job: Job): boolean {
  return job.status === "running" || job.status === "queued" || job.status === "waiting";
}

const pickNoopTop = (): PanelPage | undefined => undefined;
const pickTopPanel = (s: State): PanelPage | undefined => s.panelStack.at(-1);

/** 桌面主界面嵌入右栏；手机和设置页保留全屏 / 覆盖层。退场期间冻结快照，被上层不透明宽页盖住后卸载正文保留轻量占位。 */
export const JobOverlay = memo(function JobOverlay({
  embedded = false,
  page,
  leaving = false,
  covered = false,
}: {
  embedded?: boolean;
  page?: PanelPage;
  leaving?: boolean;
  covered?: boolean;
}) {
  const storeTop = useAppSelect(page ? pickNoopTop : pickTopPanel);
  const top = page ?? storeTop;
  const detail = top?.kind === "job" || top?.kind === "jobs" ? top : null;
  const presence = useLeave(Boolean(detail), 180);
  const last = useRef(detail);
  if (detail) last.current = detail;

  // 被上层任务或文件盖住时：先撑住 380ms（错开上层 250ms 步骤提交）再卸载重正文保留轻量占位；返回露出时立即恢复
  const [unloaded, setUnloaded] = useState(false);
  const wasUnloaded = useRef(false);
  if (!covered && unloaded) {
    setUnloaded(false);
  }
  useEffect(() => {
    if (!covered) return;
    const timer = window.setTimeout(() => {
      wasUnloaded.current = true;
      startTransition(() => setUnloaded(true));
    }, 380);
    return () => window.clearTimeout(timer);
  }, [covered]);

  const shown = detail ?? last.current;
  if (!presence.mounted || !shown) return null;
  const isLeaving = leaving || presence.leaving;
  const instantDetail = shown.kind === "job" && (Boolean(shown.instant) || wasUnloaded.current);
  return (
    <div className={`${embedded ? "jd-embedded" : "jd-overlay"}${presence.leaving ? " leaving" : ""}`} onClick={embedded ? undefined : closePanelPages}>
      <div className="jd" onClick={(event) => event.stopPropagation()}>
        {unloaded && covered ? (
          <div className="jd-covered" aria-hidden="true" />
        ) : shown.kind === "jobs" ? (
          <><PanelHead className="jdhead" title={<span className="t">{t("任务记录")}</span>} close /><WorklogPage /></>
        ) : (
          <JobDetail
            key={`${shown.id}-${shown.round ?? "default"}`}
            id={shown.id}
            round={shown.round}
            jumpApprovalId={shown.jumpApprovalId}
            full={page ? Boolean(shown.full) : undefined}
            instant={instantDetail}
            frozen={isLeaving || covered}
          />
        )}
      </div>
    </div>
  );
}, (prev, next) => {
  if (next.leaving) return true;
  return prev.embedded === next.embedded && prev.page === next.page && prev.leaving === next.leaving && prev.covered === next.covered;
});

function canAnimateSlide(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

const JobDetail = memo(function JobDetail({
  id,
  round,
  jumpApprovalId,
  full: fullProp,
  instant = false,
}: {
  id: string;
  round?: number;
  jumpApprovalId?: string;
  full?: boolean;
  instant?: boolean;
  frozen?: boolean;
}) {
  const pick = useCallback(
    (s: State) => {
      const top = fullProp === undefined ? s.panelStack.at(-1) : undefined;
      return {
        job: s.jobs[id],
        steps: s.steps[id],
        assistants: s.assistants,
        groups: s.groups,
        jobs: s.jobs,
        locale: s.locale,
        full: fullProp !== undefined ? fullProp : Boolean(top?.kind === "job" && top.full),
      };
    },
    [id, fullProp],
  );
  const s = useAppSelect(pick, shallow);
  const job = s.job;
  const steps = s.steps;
  const body = useRef<HTMLDivElement>(null);
  // 滑入动画期间错峰提交执行步骤（包括已缓存 0ms 返回的步骤），让 240ms 滑入帧全程不被阻塞
  const [stepsReady, setStepsReady] = useState(() => instant || !canAnimateSlide());
  useEffect(() => {
    if (stepsReady) return;
    const timer = window.setTimeout(() => {
      startTransition(() => setStepsReady(true));
    }, 250);
    return () => window.clearTimeout(timer);
  }, [stepsReady]);
  const shownSteps = stepsReady ? steps : undefined;
  // 在跑的任务打开时停在最新一步；已结束的从头看（结果排在最前）
  const pinned = useRef(round === undefined && (job ? active(job) : true));
  const [showDesktop, setShowDesktop] = useState(false);
  // 查看桌面看的是这个任务所属助手的那块屏幕，不是默认的主助手
  const desktop = useDesktopScreens();
  // 续做过的任务：看第几轮。没点过就跟着最新一轮；从对话里的卡点进来，就是那张卡那一轮
  const [picked, setPicked] = useState(round);


  // 在跑时自动跟到底部；往上翻过就不强拉
  useEffect(() => {
    const el = body.current;
    if (!el) return;
    const onScroll = () => {
      pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    };
    el.addEventListener("scroll", onScroll);
    return () => el.removeEventListener("scroll", onScroll);
  }, []);

  useEffect(() => {
    const el = body.current;
    // 刚补了一句（最后一行是等待读取的补充）：不管翻到哪都拉到底，让人看到它发出去了
    const sent = shownSteps?.[shownSteps.length - 1]?.queued;
    if (el && (pinned.current || sent)) {
      el.scrollTop = el.scrollHeight;
      pinned.current = true;
    }
  }, [shownSteps?.length, shownSteps?.[shownSteps.length - 1]?.id]);

  useEffect(() => {
    if ((!jumpApprovalId && job?.status !== "waiting") || !shownSteps?.length) return;
    const timer = window.setTimeout(() => {
      const target = body.current?.querySelector<HTMLElement>('[data-job-approval="true"]');
      if (target) target.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth", block: "center" });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [jumpApprovalId, job?.status, shownSteps?.length]);

  if (!job) {
    return (
      <div className="jdbody">
        <PanelHead className="jdhead" title={<span className="t">{t("任务")}</span>} close />
        <ErrorState size="compact" title={t("无法读取此任务")} onRetry={() => void loadWorklog()} />
      </div>
    );
  }

  const owner = s.assistants.find((a) => a.id === job.assistantId);
  const group = job.groupId ? s.groups.find((g) => g.id === job.groupId) : undefined;
  const usage = job.usage;
  const full = s.full;
  const jobDesktop = job.desktop;
  const desktopCatalog = desktopCatalogOf(desktop);
  const desktopScreenMeta = jobDesktop?.screenId ? desktopCatalog.find((item) => item.id === jobDesktop.screenId) : undefined;
  const hasCatalog = Boolean(desktop.catalog && desktop.catalog.length > 0);
  const ephemeralDestroyed = jobDesktop?.mode === "ephemeral" && (
    Boolean(jobDesktop.destroyedAt) ||
    (Boolean(jobDesktop.screenId) && hasCatalog && !desktopScreenMeta)
  );
  const namedDeleted = jobDesktop?.mode === "named" && Boolean(jobDesktop.screenId) && hasCatalog && !desktopScreenMeta;
  const desktopTag = (() => {
    if (!jobDesktop || jobDesktop.mode === "primary") return null;
    const isolated = (desktopScreenMeta?.loginIsolation ?? jobDesktop.loginIsolation) === "isolated";
    if (jobDesktop.mode === "ephemeral") {
      const base = isolated ? t("临时屏幕 · 独立登录") : t("临时屏幕");
      return {
        label: ephemeralDestroyed ? t("{label}（已销毁）", { label: base }) : base,
        isolated,
        ended: ephemeralDestroyed,
      };
    }
    const name = desktopScreenMeta?.name || jobDesktop.screenId;
    const base = name
      ? (isolated ? t("长期屏幕 · {name} · 独立登录", { name }) : t("长期屏幕 · {name}", { name }))
      : (isolated ? t("长期屏幕 · 独立登录") : t("长期屏幕"));
    return {
      label: namedDeleted ? t("{label}（已删除）", { label: base }) : base,
      isolated,
      ended: namedDeleted,
    };
  })();
  const canOpenDesktop = jobDesktop?.mode === "ephemeral"
    ? Boolean(jobDesktop.screenId) && !ephemeralDestroyed
    : jobDesktop?.mode === "named"
      ? Boolean(jobDesktop.screenId) && !namedDeleted
      : Boolean(shownSteps?.some(usedDesktop));
  const targetDesktopScreen = (jobDesktop?.mode === "ephemeral" || jobDesktop?.mode === "named") && jobDesktop.screenId
    ? jobDesktop.screenId
    : (desktop.profiles[job.assistantId] ?? job.assistantId);

  const parts = job.rounds?.length ? jobDetailRounds(job, shownSteps) : undefined;
  const current = parts ? Math.min(picked ?? parts.length - 1, parts.length - 1) : 0;
  const part = parts ? parts[current]! : { job, instruction: job.instruction, steps: shownSteps };
  const partJob = part.job;
  const ended = !active(partJob);
  const startLabel = fmtWhen(partJob.startedAt ?? partJob.createdAt);
  const when = ended && partJob.endedAt && partJob.durationMs !== undefined ? `${startLabel} – ${clock(new Date(partJob.endedAt))}` : startLabel;
  const who = [owner?.name ?? job.assistantName, job.groupId ? (group ? t("来自「{name}」", { name: group.name }) : t("来自已结束的群")) : ""].filter(Boolean).join(" · ");
  const info = [
    job.thinking ? t("思考 {level}", { level: thinkingLabel(job.thinking) }) : "",
    job.modelReason ?? "",
    usage ? `${t("输入 {input} · 输出 {output}", { input: fmtTokens(usage.input), output: fmtTokens(usage.output) })}${usage.cost > 0 ? ` · $${usage.cost.toFixed(4)}` : ""}` : "",
    desktopTag?.label ?? "",
  ].filter(Boolean);

  return (
    <>
      <PanelHead className="jdhead" title={<span className="t">{t("任务")}</span>} close>
        {canOpenDesktop ? <button className="hob-icon-btn fp-act" title={desktopTag?.label ?? t("查看桌面")} aria-label={t("查看桌面")} onClick={() => setShowDesktop(true)}><Icon name="monitor" size={17} /></button> : null}
        <RunMenu job={job} info={info} />
        <button className="hob-icon-btn fp-act fp-wide-btn" title={t("切换全宽")} onClick={togglePreviewFull}>
          <Icon name={full ? "shrink" : "expand"} size={17} />
        </button>
      </PanelHead>
      <div className="jdbody" ref={body}>
        <StageHead
          assistantId={owner?.id ?? job.assistantId}
          sprite={owner?.sprite}
          name={who}
          when={when}
          title={job.title}
          rounds={parts ? { count: parts.length, current, onPick: setPicked } : undefined}
        />
        <RoundBody key={current} part={part} last={!parts || current === parts.length - 1} index={current} />
      </div>
      <ReplyBox job={job} />
      {showDesktop ? <Suspense fallback={<div>{t("正在打开云桌面…")}</div>}><DesktopScreen initialScreen={targetDesktopScreen} onClose={() => setShowDesktop(false)} /></Suspense> : null}
    </>
  );
}, (prev, next) => {
  if (next.frozen) return true;
  return prev.id === next.id && prev.round === next.round && prev.jumpApprovalId === next.jumpApprovalId && prev.full === next.full && prev.instant === next.instant && prev.frozen === next.frozen;
});

/** 要等的任务：折叠组里的一行，默认展开；每个任务一行（状态图标、标题、状态），点了打开那一个。 */
function AfterList({ ids }: { ids: string[] }) {
  const jobs = useAppSelect((s) => s.jobs);
  const [open, setOpen] = useState(true);
  return (
    <Disclosure label={t("等待的任务")} count={t("{n} 个", { n: ids.length })} open={open} onToggle={() => setOpen((value) => !value)}>
      <div className="run-tree">
        {ids.map((id) => {
          const before = jobs[id];
          return <button type="button" className="run-tree-row" key={id} onClick={() => openJob(id)}>
            {before ? jobStatusIcon(before.status, 16) : <Icon name="doc" size={16} />}
            <span>{before?.title ?? id}</span>
            <small>{before ? JOB_STATUS[before.status].text : t("找不到")}</small>
          </button>;
        })}
      </div>
    </Disclosure>
  );
}

/** 一轮的内容：概要（状态、用时、柱子、步数、上下文）在最上面；做完后接交付的文件，要花时间读的（任务内容、结论、过程、工作目录）收成一组折叠行。 */
type RoundProps = { part: { job: Job; instruction?: string; steps?: JobStep[] }; last: boolean; index: number };
const sameSteps = (a?: JobStep[], b?: JobStep[]) => a === b || (!!a && !!b && a.length === b.length && a.every((step, i) => step === b[i]));
/** 长任务有几百步：别处一改状态（回首页、别的任务推进度）整页都会重画，这一轮的任务和步骤没变就不重画 */
const RoundBody = memo(RoundBodyView, (a: RoundProps, b: RoundProps) =>
  a.part.job === b.part.job && a.part.instruction === b.part.instruction && sameSteps(a.part.steps, b.part.steps) && a.last === b.last && a.index === b.index);

function RoundBodyView({ part, last, index }: RoundProps) {
  const job = part.job;
  const running = job.status === "running";
  const ended = !active(job);
  const startedAt = job.startedAt ?? job.createdAt;
  const now = useNow(running);
  const elapsedMs = running ? Math.max(0, now - Date.parse(startedAt)) : (job.durationMs ?? 0);
  const sedimentIndex = part.steps?.findIndex((step) => step.from === "user" && step.text === "沉淀技能") ?? -1;
  const mainSteps = part.steps && sedimentIndex >= 0 ? part.steps.slice(0, sedimentIndex) : part.steps;
  const sedimentSteps = part.steps && sedimentIndex >= 0 ? part.steps.slice(sedimentIndex + 1) : undefined;
  const rows = useMemo(() => procRows(mainSteps, startedAt, running), [mainSteps, startedAt, running]);
  const ctx = useAppSelect((s) => s.jobContext?.[job.id]);
  const model = useModelName(job.model);
  const process = useProcess(false);
  const [open, setOpen] = useState<{ report?: boolean; brief?: boolean }>({});
  useEffect(() => {
    if (ended) process.setListOpen(false);
  }, [ended]);
  const reason = jobReason(job);
  const tool = rows.filter((row) => row.type === "tool").length;
  const files = useMemo(() => [...new Set(job.files ?? [])], [job.files]);
  const tone = JOB_STATUS[job.status].color === "ok" ? "ok" : JOB_STATUS[job.status].color === "bad" ? "bad" : "mute";
  const loading = <DelayedSkeleton kind="list" compact count={3} />;
  const bars = part.steps === undefined ? loading : tool ? <StageBars rows={rows} elapsedMs={elapsedMs} onPick={process.reveal} /> : null;
  // 进行中收起时也露出最近几条（想看的是现在在干什么）；结束后收起就只有这一行
  const steps = <ProcessSection rows={rows} elapsedMs={elapsedMs} cwd={job.cwd} process={process} live={!ended} loading={part.steps === undefined} />;
  const brief = part.instruction ? (
    <Disclosure label={index === 0 ? t("任务内容") : t("这一轮的要求")} count={charCount(part.instruction)} open={Boolean(open.brief)} onToggle={() => setOpen((prev) => ({ ...prev, brief: !prev.brief }))}>
      {() => <Markdown className="run-brief-md md" text={part.instruction!} />}
    </Disclosure>
  ) : null;

  if (!ended) {
    const now_ = nowOf(rows);
    return (
      <>
        {running ? (
          <Summary head={<NowHead label={now_.label} obj={now_.obj} mono={now_.mono} />} time={fmtClock(elapsedMs)} count={tool} model={model} contextPercent={ctx?.percent} compacting={Boolean(ctx?.compacting)}>
            {bars}
          </Summary>
        ) : (
          <Summary head={<StateHead tone="mute" text={JOB_STATUS[job.status].text} />} note={reason} />
        )}
        <Details>
          {!running && job.after?.length ? <AfterList ids={job.after} /> : null}
          {brief}
          {steps}
        </Details>
      </>
    );
  }

  return (
    <>
      <Summary
        head={<StateHead tone={tone} text={JOB_STATUS[job.status].text} />}
        time={job.durationMs !== undefined ? fmtDuration(job.durationMs) : undefined}
        note={reason}
        noteTone={job.status === "failed" ? "bad" : undefined}
        count={tool}
        model={model}
        contextPercent={job.contextPercent}
      >
        {bars}
      </Summary>
      {files.length ? <OutputFiles paths={files} /> : null}
      <Details>
        {brief}
        {job.summary ? (
          <Disclosure label={t("结论")} count={charCount(job.summary)} open={Boolean(open.report)} onToggle={() => setOpen((prev) => ({ ...prev, report: !prev.report }))}>
            {() => <Markdown className="run-report md" text={job.summary!} />}
          </Disclosure>
        ) : null}
        {rows.length || part.steps === undefined ? steps : null}
        {sedimentSteps || job.sediment ? <SedimentBlock job={job} steps={sedimentSteps} /> : null}
        {last ? <WorkSection job={job} /> : null}
      </Details>
    </>
  );
}

/** 产出文件：拿每个文件的大小（读不到的写明），再交给文件卡片。 */
function OutputFiles({ paths }: { paths: string[] }) {
  const [meta, setMeta] = useState<Record<string, { size?: number; error?: boolean }>>({});
  const key = paths.join("\n");
  useEffect(() => {
    let live = true;
    for (const path of key.split("\n")) {
      void fetchFileMeta(path)
        .then((info) => { if (live) setMeta((prev) => ({ ...prev, [path]: { size: info.size } })); })
        .catch(() => { if (live) setMeta((prev) => ({ ...prev, [path]: { error: true } })); });
    }
    return () => { live = false; };
  }, [key]);
  return (
    <>
      <div className="lbl">{t("交付的文件")}</div>
      <FileCards files={paths.map((path) => ({ path, name: path.split("/").pop() || path, ...meta[path] }))} />
    </>
  );
}

/** 沉淀技能是这一轮结束以后接着做的一段：折叠行写它的状态，点开是它的过程。 */
function SedimentBlock({ job, steps }: { job: Job; steps?: JobStep[] }) {
  const rows = useMemo(() => procRows(steps, job.endedAt ?? job.startedAt ?? job.createdAt, false), [steps, job.endedAt, job.startedAt, job.createdAt]);
  const process = useProcess(false);
  const tools = rows.filter((row) => row.type === "tool").length;
  return (
    <Disclosure label={`${t("沉淀技能")}${job.sediment ? ` · ${sedimentText(job.sediment)}` : ""}`} count={tools ? t("{n} 步", { n: tools }) : undefined} open={process.listOpen} onToggle={() => process.setListOpen((value) => !value)} disabled={!rows.length}>
      {() => <ProcessList rows={rows} elapsedMs={0} cwd={job.cwd} process={process} />}
    </Disclosure>
  );
}

/** 更多：思考强度、换模型的原因、用量这些次要信息，保留工作目录开关，沉淀成技能。模型名在概要里。 */
function RunMenu({ job, info }: { job: Job; info: string[] }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => { if (!wrap.current?.contains(event.target as Node)) setOpen(false); };
    const esc = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);
  const toggleKeep = async () => {
    if (busy) return;
    setBusy(true);
    await setJobKeepWork(job.id, !job.keepWork);
    setBusy(false);
  };
  return (
    <div className="run-menu-wrap" ref={wrap}>
      <button className="hob-icon-btn fp-act" title={t("更多")} aria-label={t("更多")} aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <Icon name="more" size={17} />
      </button>
      {(
        <div className="run-menu" role="menu" hidden={!open}>
          {info.map((line, index) => <div key={index} className="run-menu-info">{line}</div>)}
          {info.length ? <div className="run-menu-sep" /> : null}
          {job.workCleaned ? null : (
            <div className="run-menu-row">
              <span>{t("保留工作目录")}</span>
              <button type="button" className={`tog${job.keepWork ? "" : " off"}`} aria-label={t("保留工作目录")} aria-pressed={Boolean(job.keepWork)} disabled={busy} onClick={() => void toggleKeep()} />
            </div>
          )}
          {job.status === "done" ? (
            <button type="button" className="run-menu-item" role="menuitem" disabled={job.sediment?.status === "running"} onClick={() => { setOpen(false); void sedimentJob(job.id); }}>
              <Icon name="book" size={14} />
              {job.sediment?.status === "running" ? t("正在沉淀…") : t("沉淀成技能")}
            </button>
          ) : null}
        </div>
      )}
    </div>
  );
}

export function ReplyBox({ job }: { job: Job }) {
  const [text, setText] = useState("");
  const sendable = text.trim().length > 0;
  const submit = () => {
    if (!sendable) return;
    const value = text.trim();
    setText("");
    // 发不出去就把字还回输入框，不让它悄悄丢掉
    void replyJob(job.id, value).then((ok) => { if (!ok) setText((current) => current || value); });
  };
  // 和对话的输入框一个样子：一颗胶囊，右边一个圆钮。有字时是发送；没字、任务还在跑时是停止
  const stop = !sendable && job.status === "running";
  return (
    <div className="jd-foot">
      <div className="jd-comp">
        <input
          value={text}
          placeholder={active(job) ? t("补充说明或更正方向") : t("继续输入…")}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === "Enter" && !event.nativeEvent.isComposing) submit();
          }}
        />
        {stop ? (
          <StopJobButton jobId={job.id} iconSize={16} variant="composer" />
        ) : (
          <button className="sendbtn" title={t("发送")} aria-label={t("发送")} disabled={!sendable} onClick={submit}>
            <Icon name="send" size={16} />
          </button>
        )}
      </div>
    </div>
  );
}

function formatCleanDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const locale = currentLocale() === "en" ? "en-US" : "zh-CN";
  return new Intl.DateTimeFormat(locale, { month: "long", day: "numeric" }).format(date);
}

/** 折叠组的最后一行：工作目录的文件数，点开是目录树；已清理时写清原因。 */
function WorkSection({ job }: { job: Job }) {
  const s = useApp();
  const days = cleanupSettings(s.settings?.settings).jobWorkDays;
  return (
    <>
      {job.workCleaned ? (
        <div className="run-more-note">
          {job.workCleaned.reason === "disk"
            ? t("工作目录已在 {date} 清理（磁盘空间不够）", { date: formatCleanDate(job.workCleaned.at) })
            : t("工作目录已在 {date} 清理（任务结束超过 {days} 天）", { date: formatCleanDate(job.workCleaned.at), days })}
        </div>
      ) : null}
      <Directory jobId={job.id} />
    </>
  );
}

function Directory({ jobId }: { jobId: string }) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<JobFilesView>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setError("");
    void loadJobFiles(jobId).then((result) => { if (live) setView(result); }).catch((e: unknown) => { if (live) setError(e instanceof Error ? e.message : String(e)); });
    return () => { live = false; };
  }, [jobId, attempt]);
  // 还没建出来或是空的：整行不出现
  if (view && !view.total && !error) return null;
  return <>
    <Disclosure label={t("工作目录")} count={view ? `${view.fileCount} ${t("个文件")}、${view.directoryCount} ${t("个文件夹")}` : undefined} open={open} onToggle={() => setOpen(value => !value)}>
      {() => (view ? <DirectoryRows jobId={jobId} view={view} depth={0} /> : null)}
    </Disclosure>
    {error ? <div className="run-more-note">{error} <button className="jd-more" onClick={() => setAttempt(attempt + 1)}>{t("重试")}</button></div> : null}
  </>;
}

/** 目录树：和过程列表同一种行（图标、名字、右边大小），文件夹就地展开，子项往里缩一格。 */
function DirectoryRows({ jobId, view, depth }: { jobId: string; view: JobFilesView; depth: number }) {
  const indent = { "--depth": depth } as CSSProperties;
  return <div className="run-tree" data-image-group={depth === 0 ? "" : undefined}>
    {view.files.map((entry) => entry.type === "file" ?
      <button type="button" className="run-tree-row" style={indent} key={entry.rel} data-image-path={isPreviewImage(entry.path) ? entry.path : undefined} onClick={e => openFilePreview(entry.path, entry.name, { origin: e.currentTarget })}>
        <Icon name={fileIcon(entry.name)} size={16} /><span>{entry.name}</span><small>{fmtBytes(entry.size)}</small>
      </button> :
      <DirectoryFolder key={entry.rel} jobId={jobId} entry={entry} depth={depth} />)}
    {view.total > view.files.length ? <div className="run-tree-note" style={indent}>{t("还有 {n} 项", { n: view.total - view.files.length })}</div> : null}
  </div>;
}

function DirectoryFolder({ jobId, entry, depth }: { jobId: string; entry: Extract<JobFilesView["files"][number], { type: "directory" }>; depth: number }) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<JobFilesView>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!open || view) return;
    let live = true;
    setError("");
    void loadJobFiles(jobId, entry.rel).then((result) => { if (live) setView(result); }).catch((e: unknown) => { if (live) setError(e instanceof Error ? e.message : String(e)); });
    return () => { live = false; };
  }, [open, view, jobId, entry.rel, attempt]);
  const inner = { "--depth": depth + 1 } as CSSProperties;
  return <>
    <button type="button" className="run-tree-row folder" style={{ "--depth": depth } as CSSProperties} aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <Icon name="folder" size={16} /><span>{entry.name}</span><small>{`${entry.count} ${t("项")}`}</small><Icon name="down" size={12} className="run-tree-arrow" />
    </button>
    {open ? (
      error ? <div className="run-tree-note" style={inner}>{error} <button className="jd-more" onClick={() => setAttempt(attempt + 1)}>{t("重试")}</button></div>
        : view ? <DirectoryRows jobId={jobId} view={view} depth={depth + 1} />
          : <div className="run-tree-note" style={inner}>{t("正在读取…")}</div>
    ) : null}
  </>;
}

export function openWorklogJob(job: Job, hasGroup: boolean, hasOwner: boolean) {
  if (hasGroup && job.groupId) void selectGroup(job.groupId, true, true, true);
  else if (hasOwner) void select(job.assistantId, true, true);
  openJob(job.id);
}

function WorklogPage() {
  const s = useApp();
  const log = s.worklog;
  const assistantId = log?.assistantId ?? null;
  const status = log?.status ?? null;

  return (
    <div className="jdbody" onScroll={(event) => { const el = event.currentTarget; if (log?.hasMore && !log.loading && el.scrollHeight - el.scrollTop - el.clientHeight < 100) void moreWorklog(); }}>
      <div className="jd-filters">
        <Select value={assistantId ?? ""} onChange={(value) => void loadWorklog({ assistantId: value || null, status })} options={[{ value: "", label: t("全部助手") }, ...s.assistants.map((assistant) => ({ value: assistant.id, label: assistant.name }))]} />
        <Select value={status ?? ""} onChange={(value) => void loadWorklog({ assistantId, status: (value || null) as JobStatus | null })} options={[{ value: "", label: t("全部状态") }, ...FILTER_STATUS.map((value) => ({ value, label: JOB_STATUS[value].text }))]} />
        <span className="sp" />
        {log ? <span className="dim">{t("{n} 个", { n: log.jobs.length })}</span> : null}
      </div>

      {log === null || (log.loading && !log.jobs.length) ? (
        <DelayedSkeleton kind="list" count={5} />
      ) : log.error && !log.jobs.length ? (
        <ErrorState size="compact" title={t("无法加载任务记录")} error={log.error} onRetry={() => void loadWorklog({ assistantId, status })} />
      ) : log.jobs.length ? (
        <div className="jd-rows">
          {log.jobs.map((row) => {
            const job = s.jobs[row.id] ?? row;
            const owner = s.assistants.find((assistant) => assistant.id === job.assistantId);
            const group = job.groupId ? s.groups.find((g) => g.id === job.groupId) : undefined;
            return (
              <button
                className="list-row history-row"
                key={job.id}
                onClick={() => {
                  openWorklogJob(job, !!group, !!owner);
                }}
              >
                {owner ? <Avatar assistantId={owner.id} sprite={owner.sprite} size={26} /> : <span style={{ width: 26 }} />}
                <span className="history-content">
                  <span className="n">{job.title}</span>
                  <span className="tm">{fmtWhen(job.startedAt ?? job.createdAt)}{job.durationMs !== undefined ? ` · ${fmtDuration(job.durationMs)}` : active(job) ? ` · ${fmtElapsed(job.startedAt ?? job.createdAt)}` : ""}{group ? ` · ${group.name}` : ""}</span>
                </span>
                <StatusTag meta={JOB_STATUS[job.status]} />
              </button>
            );
          })}
        </div>
      ) : assistantId || status ? (
        <FilterEmpty size="compact" onReset={() => void loadWorklog({ assistantId: null, status: null })} />
      ) : (
        <EmptyState size="compact" icon="tasks" title={t("暂无任务记录")} />
      )}

      {log?.hasMore ? (
        <button className="hob-btn jd-morebtn" onClick={() => void moreWorklog()}>
          {log.loading ? t("正在读取…") : t("加载更多")}
        </button>
      ) : null}
    </div>
  );
}
