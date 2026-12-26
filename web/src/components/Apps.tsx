// 应用：助手替用户挂着的后台进程。带网页的从 app.url 打开（地址由启动配置里的应用方式决定），其余只在后台跑，看状态和输出。
// 每个应用归创建它的会话（place）：右栏的「应用」页签按它分；应用页（全部应用）每行写它在哪，可按助手或群筛。
import { Fragment, memo, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { APP_ICON_PRESETS, APP_ICON_PRESET_NAMES, APP_ICON_TINTS, APP_ICON_TINT_IDS, DEFAULT_APP_ICON, appIconTint } from "../../../shared/app-icons.ts";
import { t, currentLocale } from "../../../shared/i18n.ts";
import type { AppAccess, AppConfigFieldView, AppStats, AppStatus, AppSummary, AppUpdate, GroupSummary, PluginSourceView } from "../../../shared/types.ts";
import { appAddress, canEmbed } from "../app-url.ts";
import { copyText } from "../clipboard.ts";
import { Icon } from "../icons.tsx";
import { MOCK_HOST, mockAppHtml } from "../mock-apps.ts";
import { Avatar } from "../sprites.tsx";
import {
  MOCK, closeApp, controlApp, deleteApp, exportAppZip, focusComposer, getAppsListScroll, goHome, loadAppConfig, loadAppKey, loadApps, loadPluginCatalog, openApp, openPlugins, openSettingsSection, probeApps, publishApp, resetAppKey, rollbackMarketApp, select, setAppAccess, setAppAutostart, setAppIcon, setAppsFilter, setAppsListScroll, setNotice, setText, showAppInChat, updateMarketApp, useApp, useAppSelect,
  type AppsProbe,
} from "../store.ts";
import { clock, fmtWhen } from "../util.ts";
import { AppConfigFieldInput, AppEnvPanel, normalizeFieldValue, sortConfigEntries, validateConfigFieldDraft } from "./AppEnvFields.tsx";
import { AppIcon, PresetAppIcon } from "./AppIcon.tsx";
import { DetailRow } from "./DetailRow.tsx";
import { DialogShell } from "./DialogShell.tsx";
import { EmptyState, FilterEmpty } from "./EmptyState.tsx";
import { ErrorState } from "./ErrorState.tsx";
import { SetNavHead } from "./SettingsParts.tsx";
import { DelayedSkeleton } from "./Skeleton.tsx";
import { useMenu } from "./use-menu.ts";

/** Hob 自己的源：判断应用能不能嵌在这里时用。 */
function hobOrigin(): string {
  if (MOCK) return `http://${MOCK_HOST}`;
  return typeof location === "undefined" ? "" : location.origin;
}

/** 地址打不开：服务端算不出地址，或者去探过、探不通。这时不放一个点了打不开的链接，也不嵌 iframe。 */
function broken(app: AppSummary, probe: AppsProbe | null): boolean {
  if (!app.web) return false;
  return Boolean(app.unavailable) || !app.url || probe?.ok === false;
}

/** 地址打不开的原因：优先照服务端给的 unavailable，其次是探测时的报错。 */
function brokenWhy(app: AppSummary, probe: AppsProbe | null): string {
  return app.unavailable ?? probe?.error ?? t("无法连接应用地址。");
}

/** 跑了多久：「12 分钟」「5 小时」「3 天」。 */
function upFor(since: string, now = Date.now()): string {
  const mins = Math.max(1, Math.round((now - new Date(since).getTime()) / 60000));
  if (mins < 60) return t("{n} 分钟", { n: mins });
  if (mins < 24 * 60) return t("{n} 小时", { n: Math.floor(mins / 60) });
  return t("{n} 天", { n: Math.floor(mins / 1440) });
}

/** 柱子上的日期：「11月20日」「Nov 20」。 */
function dayText(date: string): string {
  const locale = currentLocale() === "en" ? "en-US" : "zh-CN";
  return new Intl.DateTimeFormat(locale, { timeZone: "UTC", month: "short", day: "numeric" }).format(new Date(`${date}T00:00:00Z`));
}

const STATUS: Record<AppStatus, () => string> = {
  running: () => t("运行中"),
  stopped: () => t("已停止"),
  failed: () => t("出错"),
};

/** 该运行着，但所在的电脑离线，等它连回来 */
export const away = (app: AppSummary): boolean => app.status === "running" && app.computer?.online === false;

function statusLine(app: AppSummary): string {
  if (away(app)) return t("恢复连接后自动启动");
  if (app.status === "running") return t("运行了 {time}", { time: upFor(app.since) });
  return app.status === "failed" ? t("{when} 出错", { when: fmtWhen(app.since) }) : t("{when} 停止", { when: fmtWhen(app.since) });
}

function Status({ app }: { app: AppSummary }) {
  return <span className={`app-status${away(app) ? "" : ` ${app.status}`}`}><i aria-hidden="true" />{away(app) ? t("电脑离线") : STATUS[app.status]()}</span>;
}

/** 谁能打开的三档：分段按钮上的字和顺序。 */
const ACCESS_LABEL: Record<AppAccess, () => string> = { private: () => t("只有我"), key: () => t("凭密钥"), public: () => t("任何人") };
const ACCESS_ORDER: AppAccess[] = ["private", "key", "public"];

/** 列表和卡片上的标记：公开和凭密钥要标出来，只有我不用。 */
function AccessBadge({ access }: { access: AppAccess }) {
  if (access === "public") return <span className="app-public">{t("公开")}</span>;
  if (access === "key") return <span className="app-public">{t("凭密钥")}</span>;
  return null;
}

/** 运行中的排前面，出错的接着，停下的最后；同一档里先启动的在前。 */
const RANK: Record<AppStatus, number> = { running: 0, failed: 1, stopped: 2 };
function sortApps(apps: AppSummary[]): AppSummary[] {
  return [...apps].sort((a, b) => RANK[a.status] - RANK[b.status] || a.since.localeCompare(b.since));
}

type Place = { assistantId: string; groupId?: string; topicId?: string };

/**
 * 一个会话右栏「应用」页签列的应用，按创建它的会话分：
 * 主对话只列 place 为空的；助手话题列这个话题里的；群列这个群里的，不管是群里哪个助手建的（综合连它的话题一起，话题只列自己）。
 */
export function appsInPlace(apps: AppSummary[], place: Place, groups: { id: string; parentId?: string }[] = []): AppSummary[] {
  if (place.groupId) {
    const ids = [place.groupId, ...groups.filter((g) => g.parentId === place.groupId).map((g) => g.id)];
    return sortApps(apps.filter((app) => app.place?.groupId && ids.includes(app.place.groupId)));
  }
  if (place.topicId) return sortApps(apps.filter((app) => app.assistantId === place.assistantId && app.place?.topicId === place.topicId));
  return sortApps(apps.filter((app) => app.assistantId === place.assistantId && !app.place?.groupId && !app.place?.topicId));
}

/** 应用页左栏的筛选：选了助手，列它的全部应用（含话题和群里的）；选了群，列群里和它话题里的。 */
function inFilter(app: AppSummary, filter: string, groups: GroupSummary[]): boolean {
  if (app.assistantId === filter) return true;
  const gid = app.place?.groupId;
  return Boolean(gid) && (gid === filter || groups.some((g) => g.id === gid && g.parentId === filter));
}

/** 应用在哪：助手名之后接群名（群话题再加话题名）、助手话题的话题名；名字找不到时退回 id。 */
function whereParts(app: AppSummary, groups: GroupSummary[], topics: { id: string; name: string }[]): string[] {
  const parts: string[] = [];
  const spot = app.place?.groupId ? groups.find((g) => g.id === app.place!.groupId) : undefined;
  if (app.place?.groupId && !spot) parts.push(app.place.groupId);
  if (spot?.parentId) parts.push(groups.find((g) => g.id === spot.parentId)?.name ?? spot.parentId, spot.name);
  else if (spot) parts.push(spot.name);
  if (app.place?.topicId) parts.push(topics.find((topic) => topic.id === app.place!.topicId)?.name ?? app.place.topicId);
  return parts;
}

/** 应用在哪那一行：头像和助手名，后面用 · 接群名、话题名。 */
function AppWhere({ app }: { app: AppSummary }) {
  const s = useApp();
  const assistant = s.assistants.find((a) => a.id === app.assistantId);
  return (
    <>
      {assistant ? <Avatar assistantId={assistant.id} sprite={assistant.sprite} size={16} /> : null}
      <span>{assistant?.name ?? app.assistantId}</span>
      {[...whereParts(app, s.groups, s.assistantTopics), ...(app.computer ? [t("运行于 {name}", { name: app.computer.name })] : [])].map((part) => <Fragment key={part}><span aria-hidden="true">·</span><span>{part}</span></Fragment>)}
    </>
  );
}

/** tab：手机底部「应用」标签里那一页，没有返回键（它本身就是根页）。 */
export function Apps({ narrow, tab }: { narrow: boolean; tab?: boolean }) {
  const s = useApp();
  const listRef = useRef<HTMLElement>(null);
  // 列表打开时先探一下应用地址：探不通就把「打开」换成「地址打不开」
  useEffect(() => { void probeApps(); }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("[role=dialog], .amenu")) return;
      if (s.openAppId) closeApp();
      else if (!tab) goHome();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [s.openAppId, tab]);

  const open = s.apps.find((app) => app.id === s.openAppId);
  useEffect(() => {
    if (!open && listRef.current) listRef.current.scrollTop = getAppsListScroll();
  }, [open, s.appsFilter]);
  if (open) return <OpenedApp app={open} narrow={narrow} />;

  const apps = sortApps(s.apps.filter((app) => !s.appsFilter || inFilter(app, s.appsFilter, s.groups)));
  const assistants = s.assistants.filter((a) => s.apps.some((app) => app.assistantId === a.id));
  // 群只列群本身（话题的应用算在群里），和右栏一致
  const groups = s.groups.filter((g) => !g.parentId && s.apps.some((app) => app.place?.groupId && inFilter(app, g.id, s.groups)));
  const countOf = (id: string) => s.apps.filter((app) => inFilter(app, id, s.groups)).length;
  const filters = (
    <div className="hob-chips page-filters" role="tablist" aria-label={t("来自")}>
      <button role="tab" aria-selected={!s.appsFilter} className={`hob-chip${s.appsFilter ? "" : " on"}`} onClick={() => setAppsFilter(null)}>{t("全部")}</button>
      {assistants.map((a) => (
        <button key={a.id} role="tab" aria-selected={s.appsFilter === a.id} className={`hob-chip${s.appsFilter === a.id ? " on" : ""}`} onClick={() => setAppsFilter(a.id)}>{a.name}</button>
      ))}
      {groups.map((g) => (
        <button key={g.id} role="tab" aria-selected={s.appsFilter === g.id} className={`hob-chip${s.appsFilter === g.id ? " on" : ""}`} onClick={() => setAppsFilter(g.id)}>{g.name}</button>
      ))}
    </div>
  );
  return (
    <main className={`setpage apps-page${narrow ? " narrow" : ""}${tab ? " in-tab" : ""}`}>
      {narrow ? (
        <>
          {tab ? <div className="mhead"><h1 className="mtitle">{t("应用")}</h1></div> : (
            <div className="sethead">
              <button className="hob-icon-btn" title={t("返回")} onClick={() => goHome()}><Icon name="left" size={17} /></button>
              <span className="t">{t("应用")}</span>
            </div>
          )}
          {assistants.length || groups.length ? filters : null}
        </>
      ) : (
        <nav className="setnav" aria-label={t("应用")}>
          <SetNavHead title={t("应用")} />
          <div className="setnav-scroll">
            <button className={`navrow${s.appsFilter ? "" : " sel"}`} onClick={() => setAppsFilter(null)}>
              <span>{t("全部")}</span>
              <span className="knowledge-count">{s.apps.length || ""}</span>
            </button>
            {assistants.length ? <div className="knowledge-label">{t("来自")}</div> : null}
            {assistants.map((a) => (
              <button key={a.id} className={`navrow${s.appsFilter === a.id ? " sel" : ""}`} onClick={() => setAppsFilter(a.id)}>
                <span>{a.name}</span>
                <span className="knowledge-count">{countOf(a.id)}</span>
              </button>
            ))}
            {groups.length ? <div className="knowledge-label">{t("群")}</div> : null}
            {groups.map((g) => (
              <button key={g.id} className={`navrow${s.appsFilter === g.id ? " sel" : ""}`} onClick={() => setAppsFilter(g.id)}>
                <Icon name="hash" size={15} className="navrow-ic" />
                <span>{g.name}</span>
                <span className="knowledge-count">{countOf(g.id)}</span>
              </button>
            ))}
          </div>
        </nav>
      )}
      <section className="apps-main" ref={listRef} onScroll={(event) => setAppsListScroll(event.currentTarget.scrollTop)}>
        {s.appsError && !s.apps.length ? (
          <ErrorState title={t("应用加载失败")} error={s.appsError} onRetry={() => void loadApps()} />
        ) : s.appsLoaded === false ? (
          <DelayedSkeleton kind="cards" count={4} />
        ) : !s.apps.length ? (
          <EmptyState
            icon="apps"
            title={t("暂无应用")}
            action={{
              label: t("让 Hob 做一个"),
              onClick: () => {
                goHome();
                void select("hob").then(() => {
                  setText(t("帮我做一个应用："));
                  focusComposer();
                });
              },
            }}
            secondaryAction={{ label: t("浏览市场"), onClick: () => openPlugins(null, "market") }}
          />
        ) : !apps.length ? (
          <FilterEmpty onReset={() => setAppsFilter(null)} />
        ) : (
          <div className="apps-list">{apps.map((app) => <AppRow key={app.id} app={app} />)}</div>
        )}
      </section>
    </main>
  );
}

function AppRow({ app }: { app: AppSummary }) {
  const s = useApp();
  const address = appAddress(app);
  const off = broken(app, s.appsProbe);
  const update = (s.appUpdates ?? []).find((u) => u.id === app.id);
  return (
    <button className="app-row" onClick={() => openApp(app.id)}>
      <span className="app-row-top">
        <AppIcon app={app} />
        <span className="app-row-title">
          <span className="app-row-name">{app.name}</span>
          <span className="app-row-state">
            <Status app={app} />
            {app.status === "running" && !away(app) ? <><span aria-hidden="true">·</span><span>{upFor(app.since)}</span></> : null}
            {app.missingConfig?.length ? <span className="app-need-config">{t("待配置")}</span> : null}
            {app.autostart ? null : <span className="app-manual">{t("手动启动")}</span>}
            {update ? <span className="app-update-badge">{t("有新版本 {current} → {latest}", { current: update.current, latest: update.latest })}</span> : null}
          </span>
        </span>
      </span>
      <span className="app-row-sub">{app.summary}</span>
      <span className="app-row-meta"><AppWhere app={app} /></span>
      {app.web && !away(app) ? (
        <span className="app-row-meta">
          {off ? <span className="app-broken">{t("地址无法打开")}</span> : <span className="app-addr">{address}</span>}
          {app.visitsToday ? <><span aria-hidden="true">·</span><span className="app-visits">{t("今日 {n} 次访问", { n: app.visitsToday })}</span></> : null}
          <AccessBadge access={app.web.access} />
        </span>
      ) : null}
    </button>
  );
}

/**
 * 打开的应用的「数据」：带网页的有今天 / 7 天 / 30 天的访问和人数、最近 14 天的柱状图；
 * 只有后台跑的应用没有访问，只写运行数据（这次运行了多久、7 天重启几次）。
 */
function AppData({ app, stats }: { app: AppSummary; stats: AppStats | null }) {
  if (!stats) return null;
  const web = Boolean(app.web);
  const running = app.status === "running";
  const recent = stats.days.reduce((sum, day) => sum + day.visits, 0);
  const peak = Math.max(0, ...stats.days.map((day) => day.visits));
  const max = Math.max(1, peak);
  const chartSummary = t("最近 14 天共访问 {total} 次，单日最多 {peak} 次", { total: recent, peak });
  const note = [
    web && stats.lastVisitAt ? t("最近一次访问 {when}", { when: fmtWhen(stats.lastVisitAt) }) : null,
    web && stats.month.requests
      ? stats.month.errors
        ? t("30 天内请求 {n} 次，出错 {e} 次", { n: stats.month.requests, e: stats.month.errors })
        : t("30 天内请求 {n} 次", { n: stats.month.requests })
      : null,
    running ? t("这次运行了 {time}", { time: upFor(app.since) }) : null,
    t("7 天内重启 {n} 次", { n: stats.restartsWeek }),
  ].filter((part): part is string => Boolean(part));
  return (
    <>
      <div className="app-stats-t">{t("数据")}</div>
      <div className="app-stats">
        {web ? (
          <div className="app-stats-cols">
            {([
              { key: "today", label: t("今天"), range: stats.today },
              { key: "week", label: t("7 天"), range: stats.week },
              { key: "month", label: t("30 天"), range: stats.month },
            ]).map(({ key, label, range }) => (
              <div key={key} className="app-stat">
                <span className="k">{label}</span>
                <span className="v">{t("{n} 次访问", { n: range.visits })}</span>
                <span className="s">{t("{n} 个人", { n: range.visitors })}</span>
              </div>
            ))}
          </div>
        ) : null}
        <div className="app-stats-note">{note.map((part, index) => <span key={index}>{index ? " · " : null}<span className="app-stats-part">{part}</span></span>)}</div>
        {web ? (recent ? (
          <div className="app-stats-chart" role="region" aria-label={t("最近 14 天访问统计")}>
            <div className="app-stats-chart-t">{t("最近 14 天")}</div>
            <div className="app-stats-bars" role="img" aria-label={chartSummary}>
              {stats.days.map((day) => (
                <span
                  key={day.date}
                  className={`app-stats-bar${day.visits ? "" : " zero"}`}
                  style={{ height: `${Math.max(4, Math.round((day.visits / max) * 100))}%` }}
                  title={`${dayText(day.date)} · ${t("{n} 次访问", { n: day.visits })}`}
                  aria-hidden="true"
                />
              ))}
            </div>
            <ul className="sr-only" aria-label={t("最近 14 天每日访问")}>
              {stats.days.map((day) => (
                <li key={day.date}>{t("{day}：{n} 次访问", { day: dayText(day.date), n: day.visits })}</li>
              ))}
            </ul>
          </div>
        ) : <div className="app-stats-empty">{stats.month.visits ? t("最近 14 天无访问") : t("暂无访问记录")}</div>) : null}
      </div>
    </>
  );
}

/** 打开的应用：顶上一行是名字、状态和操作；下面是几条事实、数据、网页本身（带网页的）和最近的输出。 */
function OpenedApp({ app, narrow }: { app: AppSummary; narrow: boolean }) {
  const s = useApp();
  const menu = useMenu();
  const [iconOpen, setIconOpen] = useState(false);
  const [publishOpen, setPublishOpen] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [rollingBack, setRollingBack] = useState(false);
  const [updateDialogOpen, setUpdateDialogOpen] = useState(false);
  const [rollbackOpen, setRollbackOpen] = useState(false);
  const [marketErr, setMarketErr] = useState<string | null>(null);
  const [frameTick, setFrameTick] = useState(0);
  const [focusMissingNonce, setFocusMissingNonce] = useState(0);
  const [highlightMissing, setHighlightMissing] = useState<string[] | undefined>(undefined);
  const update = (s.appUpdates ?? []).find((u) => u.id === app.id);
  const missingUpdateEntries = sortConfigEntries(Object.entries(update?.missingConfig ?? {}) as [string, AppConfigFieldView][]);
  const hasMissingUpdateConfig = missingUpdateEntries.length > 0;
  const canPublish = !app.computer && (!app.source || Boolean(app.source.modified));
  const assistant = s.assistants.find((a) => a.id === app.assistantId);
  const address = appAddress(app);
  const off = broken(app, s.appsProbe);
  const html = MOCK ? mockAppHtml(app.id) : undefined;
  const running = app.status === "running";
  const copy = () => void copyText(app.url ?? "").then((ok) => setNotice(ok ? t("已复制") : t("复制失败：浏览器不允许写入剪贴板")));
  const split = Boolean(app.web) && !narrow;
  useEffect(() => {
    setFocusMissingNonce(0);
    setHighlightMissing(undefined);
    setUpdateDialogOpen(false);
    setMarketErr(null);
  }, [app.id]);
  const shot = MOCK && typeof location !== "undefined" ? new URLSearchParams(location.search).get("appShot") : null;
  const shotDone = useRef(false);
  useEffect(() => {
    if (!shot || shotDone.current) return;
    shotDone.current = true;
    if (shot === "export-menu") {
      const timer = window.setTimeout(() => {
        const button = Array.from(document.querySelectorAll<HTMLButtonElement>(".app-open-actions button")).find((item) => item.getAttribute("aria-label") === t("更多"));
        button?.click();
      }, 250);
      return () => window.clearTimeout(timer);
    }
    if (shot === "export-blocked") {
      const timer = window.setTimeout(() => {
        void exportAppZip(app.id).then((error) => setNotice(error ?? t("已开始下载")));
      }, 250);
      return () => window.clearTimeout(timer);
    }
  }, [app.id, shot]);
  const doUpdate = async (confirmOverwrite = false, values?: Record<string, unknown>) => {
    setUpdating(true);
    setMarketErr(null);
    try {
      await updateMarketApp(app.id, {
        confirmOverwrite,
        ...(values && Object.keys(values).length ? { values } : {}),
        ...(update ? { expectedVersion: update.latest, expectedSnapshot: update.snapshot } : {}),
      });
      setFrameTick((n) => n + 1);
      setUpdateDialogOpen(false);
    } catch (error) {
      setMarketErr(error instanceof Error ? error.message : String(error));
    } finally {
      setUpdating(false);
    }
  };
  const doRollback = async () => {
    setRollingBack(true);
    setMarketErr(null);
    try {
      await rollbackMarketApp(app.id);
      setFrameTick((n) => n + 1);
      setRollbackOpen(false);
    } catch (error) {
      setMarketErr(error instanceof Error ? error.message : String(error));
    } finally {
      setRollingBack(false);
    }
  };
  const marketCard = (update || app.source?.updateError || marketErr) ? (
    <div className="app-update-wrap">
      {update ? (
        <div className="app-update-card">
          <div className="app-update-head">
            <span className="app-update-title">{t("有新版本：{current} → {latest}", { current: update.current, latest: update.latest })}</span>
            <button
              type="button"
              className="hob-btn hob-btn-primary hob-btn-sm"
              disabled={updating || rollingBack}
              onClick={() => (app.source?.modified || hasMissingUpdateConfig) ? setUpdateDialogOpen(true) : void doUpdate(false)}
            >
              {updating ? t("正在更新…") : t("更新")}
            </button>
          </div>
          {(update.runChanged || update.setupChanged) ? (
            <div className="app-update-changes">
              {update.runChanged ? <div>{t("新启动命令：")}<code>{update.run ?? t("（静态网页）")}</code></div> : null}
              {update.setupChanged ? <div>{t("新准备命令：")}<code>{update.setup ?? t("（无）")}</code></div> : null}
            </div>
          ) : null}
          {hasMissingUpdateConfig ? (
            <div className="app-update-missing">
              {t("新版本需补充 {n} 项配置：{keys}", {
                n: missingUpdateEntries.length,
                keys: missingUpdateEntries.map(([k]) => k).join("、"),
              })}
            </div>
          ) : null}
          {app.source?.modified ? (
            <div className="app-update-warn">{t("本地改动会被新版本覆盖")}</div>
          ) : null}
        </div>
      ) : null}
      {(marketErr || app.source?.updateError) ? (
        <div className="badline" role="alert">{marketErr ?? app.source?.updateError}</div>
      ) : null}
    </div>
  ) : null;
  const facts = (
    <div className="app-facts">
      <div className="app-fact">
        <span className="k">{t("图标")}</span>
        <span className="v app-icon-fact">
          <AppIcon app={app} size={28} />
          <button className="hob-btn hob-btn-sm" onClick={() => setIconOpen(true)}><Icon name="image" size={14} />{t("更换图标")}</button>
        </span>
      </div>
      {app.web ? (
        <>
          <div className="app-fact">
            <span className="k">{t("地址")}</span>
            {off ? (
              <span className="v app-broken">{away(app) ? t("电脑离线") : t("地址无法打开")}</span>
            ) : (
              <>
                <span className="v app-addr">{address}</span>
                <button className="hob-icon-btn" title={t("复制地址")} aria-label={t("复制地址")} onClick={copy}><Icon name="copy" size={15} /></button>
              </>
            )}
          </div>
          <div className="app-fact">
            <span className="k">{t("访问权限")}</span>
            <div className="seg app-seg" role="radiogroup" aria-label={t("访问权限")} style={{ "--seg-count": 3, "--seg-index": ACCESS_ORDER.indexOf(app.web.access) } as React.CSSProperties}>
              {ACCESS_ORDER.map((access) => (
                <button
                  key={access}
                  type="button"
                  role="radio"
                  aria-checked={app.web!.access === access}
                  className={app.web!.access === access ? "on" : ""}
                  onClick={() => void setAppAccess(app.id, access)}
                >
                  {ACCESS_LABEL[access]()}
                </button>
              ))}
            </div>
          </div>
          {app.web.access === "key" ? <AppKey app={app} /> : null}
        </>
      ) : null}
      <div className="app-fact">
        <span className="k">{t("负责")}</span>
        <span className="v app-owner">
          {assistant ? <Avatar assistantId={assistant.id} sprite={assistant.sprite} size={20} /> : null}
          {assistant?.name ?? app.assistantId}
        </span>
      </div>
      <div className="app-fact">
        <span className="k">{t("状态")}</span>
        <span className="v">{narrow ? <><Status app={app} /><span className="app-fact-sep">·</span></> : null}{statusLine(app)}</span>
      </div>
      {app.computer ? (
        <div className="app-fact">
          <span className="k">{t("运行位置")}</span>
          <span className="v">{app.computer.name}</span>
        </div>
      ) : null}
      <div className="app-fact app-fact-tog">
        <span className="k">{t("Hob 启动时自动运行")}</span>
        <button type="button" className={`tog${app.autostart ? "" : " off"}`} role="switch" aria-checked={app.autostart} aria-label={t("Hob 启动时自动运行")} title={app.autostart ? t("Hob 重启后会自动把它拉起来") : t("Hob 重启后是已停止，要用时在这里启动")} onClick={() => void setAppAutostart(app.id, !app.autostart)} />
      </div>
      {app.source ? (
        <div className="app-fact">
          <span className="k">{t("来源")}</span>
          <span className="v app-source-val">
            <span>{app.source.sourceName ?? app.source.sourceId} · v{app.source.version}</span>
            {app.source.modified ? <span className="app-public">{t("本地已改")}</span> : null}
            {app.source.previousVersion ? (
              <button type="button" className="hob-btn hob-btn-sm" disabled={updating || rollingBack} onClick={() => setRollbackOpen(true)}>
                {t("恢复上一版本")}
              </button>
            ) : null}
          </span>
        </div>
      ) : null}
      {(canPublish || app.published) ? (
        <div className="app-fact">
          <span className="k">{t("发布")}</span>
          <span className="v app-source-val">
            {app.published ? (
              /^https?:\/\//i.test(app.published.url) ? (
                <a className="app-published-link" href={app.published.url} target="_blank" rel="noreferrer">
                  <span>{t("已发布 {version} 到 {source}", { version: app.published.version, source: app.published.sourceName ?? app.published.sourceId })}</span>
                  <Icon name="out" size={13} />
                </a>
              ) : (
                <span>{t("已发布 {version} 到 {source}", { version: app.published.version, source: app.published.sourceName ?? app.published.sourceId })}</span>
              )
            ) : null}
            {canPublish ? (
              <button type="button" className="hob-btn hob-btn-sm" onClick={() => setPublishOpen(true)}>
                {app.published ? t("发布新版本") : t("发布到市场")}
              </button>
            ) : null}
          </span>
        </div>
      ) : null}
    </div>
  );
  const frame = app.web ? (
    <div className="app-frame">
      {off ? (
        <div className="app-frame-off app-frame-broken">
          <div className="app-broken-t">{away(app) ? t("电脑离线") : t("地址无法打开")}</div>
          <p className="app-frame-why">{brokenWhy(app, s.appsProbe)}</p>
          {away(app)
            ? <button className="hob-btn" onClick={() => openSettingsSection("computers")}>{t("查看电脑")}</button>
            : <button className="hob-btn" onClick={() => openSettingsSection("apps")}>{t("在设置中查看配置方法")}</button>}
        </div>
      ) : !running ? <p className="app-frame-off">{t("应用没在运行")}</p>
      : !html && !canEmbed(app, hobOrigin()) ? (
        <div className="app-frame-off app-frame-broken">
          <div className="app-broken-t">{t("无法在此处嵌入打开")}</div>
          <p className="app-frame-why">{t("应用和 Hob 不在同一个站点，嵌在这里浏览器会拦掉登录状态。")}</p>
          <a className="hob-btn" href={app.url} target="_blank" rel="noreferrer">{t("在新窗口打开")}</a>
        </div>
      ) : (
        <iframe key={`${app.id}:${app.since}:${frameTick}`} sandbox="allow-scripts allow-forms allow-same-origin" title={app.name} {...(html ? { srcDoc: html } : { src: app.url })} />
      )}
    </div>
  ) : null;
  const output = (
    <>
      <div className="app-log-t">{t("输出")}</div>
      {s.appLog === null ? null : s.appLog.length ? (
        <div className="app-log" role="log">
          {s.appLog.map((line, index) => (
            <div key={index} className={`app-log-line${line.err ? " bad" : ""}`}>
              <time>{clock(new Date(line.at))}</time><span>{line.text}</span>
            </div>
          ))}
        </div>
      ) : <p className="apps-empty">{t("暂无输出。")}</p>}
    </>
  );
  return (
    <main className={`setpage app-open${narrow ? " narrow" : ""}`}>
      <div className="sethead app-open-head">
        <button className="hob-icon-btn" title={t("返回")} aria-label={t("返回")} onClick={closeApp}><Icon name="left" size={17} /></button>
        <span className="t">{app.name}</span>
        {narrow ? null : <Status app={app} />}
        <span className="app-open-actions">
          {app.web && off && !away(app) ? (
            <button className="hob-btn app-open-go" title={brokenWhy(app, s.appsProbe)} onClick={() => openSettingsSection("apps")}>
              <Icon name="info" size={15} />{narrow ? null : <span>{t("地址无法打开")}</span>}
            </button>
          ) : app.web && running && !off ? (
            <a className="hob-btn app-open-go" href={app.url} target="_blank" rel="noreferrer">
              <Icon name="out" size={15} />{narrow ? null : <span>{t("打开")}</span>}
            </a>
          ) : null}
          <button
            className="hob-btn app-open-ctl"
            onClick={() => void controlApp(app.id, running ? "restart" : "start").then((res) => {
              if (res.ok) {
                setHighlightMissing(undefined);
                setFrameTick((n) => n + 1);
              } else if (res.missing?.length) {
                setHighlightMissing(res.missing);
                setFocusMissingNonce((n) => n + 1);
              }
            })}
          >
            {running ? t("重启") : t("启动")}
          </button>
          <button className="hob-icon-btn" title={t("更多")} aria-label={t("更多")} onClick={(event) => menu.toggle("app", event.currentTarget)}>
            <Icon name="more" size={18} />
          </button>
        </span>
      </div>
      {split ? (
        <div className="app-body split">
          {frame}
          <div className="app-side">
            {marketCard}
            {facts}
            <AppEnvPanel
              app={app}
              config={s.appConfig?.appId === app.id ? s.appConfig : null}
              configError={s.appConfigError}
              focusMissingNonce={focusMissingNonce}
              highlightMissing={highlightMissing}
              onReload={() => void loadAppConfig(app.id)}
              onSavedRestarted={() => setFrameTick((n) => n + 1)}
            />
            <AppData app={app} stats={s.appStats} />
            {output}
          </div>
        </div>
      ) : (
        <div className="app-body">
          {marketCard}
          {facts}
          <AppEnvPanel
            app={app}
            config={s.appConfig?.appId === app.id ? s.appConfig : null}
            configError={s.appConfigError}
            focusMissingNonce={focusMissingNonce}
            highlightMissing={highlightMissing}
            onReload={() => void loadAppConfig(app.id)}
            onSavedRestarted={() => setFrameTick((n) => n + 1)}
          />
          <AppData app={app} stats={s.appStats} />
          {frame}
          {output}
        </div>
      )}
      {menu.menu ? createPortal(
        <div className="amenu" ref={menu.box}>
          {running ? <button onClick={() => { menu.close(); void controlApp(app.id, "stop"); }}>{t("停止")}</button> : null}
          <button onClick={() => { menu.close(); void showAppInChat(app); }}>{t("在对话中查看")}</button>
          {app.computer ? null : (
            <button onClick={() => {
              menu.close();
              void exportAppZip(app.id).then((error) => {
                setNotice(error ?? t("已开始下载"));
              });
            }}>{t("导出成 zip")}</button>
          )}
          <button className="danger" onClick={() => { menu.close(); void deleteApp(app.id); }}>{t("删除")}</button>
        </div>,
        document.body,
      ) : null}
      {iconOpen ? <IconDialog app={app} onClose={() => setIconOpen(false)} /> : null}
      {publishOpen ? <PublishDialog app={app} onClose={() => setPublishOpen(false)} /> : null}
      {updateDialogOpen && update ? (
        <UpdateAppDialog
          app={app}
          update={update}
          busy={updating}
          error={marketErr}
          onClose={() => setUpdateDialogOpen(false)}
          onSubmit={(vals) => void doUpdate(Boolean(app.source?.modified), vals)}
        />
      ) : null}
      {rollbackOpen && app.source?.previousVersion ? (
        <DialogShell
          label={t("恢复上一版本")}
          title={t("回到 {version}？", { version: app.source.previousVersion })}
          onClose={() => setRollbackOpen(false)}
          onSubmit={(event) => { event.preventDefault(); void doRollback(); }}
          actions={<>
            <button type="button" className="hob-btn" disabled={rollingBack} onClick={() => setRollbackOpen(false)}>{t("取消")}</button>
            <button type="submit" className="hob-btn hob-btn-primary" disabled={rollingBack}>{rollingBack ? t("正在回退…") : t("恢复上一版本")}</button>
          </>}
        >
          <p className="app-dialog-note">{t("数据不会回退；新版本修改过的数据，旧版本可能无法读取。")}</p>
        </DialogShell>
      ) : null}
    </main>
  );
}

function UpdateAppDialog({
  app,
  update,
  busy,
  error,
  onClose,
  onSubmit,
}: {
  app: AppSummary;
  update: AppUpdate;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (values: Record<string, unknown>) => void;
}) {
  const entries = sortConfigEntries(Object.entries(update.missingConfig ?? {}) as [string, AppConfigFieldView][]);
  const [values, setValues] = useState<Record<string, unknown>>(() => {
    const init: Record<string, unknown> = {};
    for (const [key, field] of entries) {
      if (field.default !== undefined && !field.sensitive) init[key] = field.default;
    }
    return init;
  });
  const [showValidation, setShowValidation] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const fieldErrors: Record<string, string> = {};
  for (const [key, field] of entries) {
    const err = validateConfigFieldDraft(field, values[key]);
    if (err) fieldErrors[key] = err;
  }

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setShowValidation(true);
    const badKeys = Object.keys(fieldErrors);
    if (badKeys.length > 0) {
      setLocalError(t("请先补齐或修正必填配置：{keys}", { keys: badKeys.join("、") }));
      return;
    }
    setLocalError(null);
    const submitValues: Record<string, unknown> = {};
    for (const [key, field] of entries) {
      const normalized = normalizeFieldValue(field, values[key]);
      if (normalized !== undefined) submitValues[key] = normalized;
    }
    onSubmit(submitValues);
  };

  return (
    <DialogShell
      label={app.source?.modified ? t("覆盖本地改动") : t("更新应用")}
      title={t("确认更新到 {version}？", { version: update.latest })}
      className="app-update-dialog"
      onClose={onClose}
      onSubmit={handleSubmit}
      actions={<>
        <button type="button" className="hob-btn" disabled={busy} onClick={onClose}>{t("取消")}</button>
        <button type="submit" className="hob-btn hob-btn-primary" disabled={busy}>
          {busy ? t("正在更新…") : app.source?.modified ? t("覆盖并更新") : t("确认更新")}
        </button>
      </>}
    >
      {app.source?.modified ? <p className="app-dialog-note">{t("本地改动会被新版本覆盖")}</p> : null}
      <p className="app-dialog-note">{t("更新后会清理新版本不再使用的敏感配置项；如果以后回退到旧版本，这些密钥需要重新填写。")}</p>
      {entries.length > 0 ? (
        <>
          <p className="app-dialog-note">{t("新版本需要以下配置，填写后将继续更新：")}</p>
          <div className="app-update-fields">
            {entries.map(([key, field]) => (
              <AppConfigFieldInput
                key={key}
                envKey={key}
                field={field}
                value={values[key] ?? (field.sensitive ? "" : field.default ?? "")}
                mode="install"
                disabled={busy}
                error={showValidation ? fieldErrors[key] : undefined}
                onChange={(next) => {
                  setValues((cur) => ({ ...cur, [key]: next }));
                  setLocalError(null);
                }}
              />
            ))}
          </div>
        </>
      ) : null}
      {(localError || error) ? <div className="badline" role="alert">{localError ?? error}</div> : null}
    </DialogShell>
  );
}

function publishSourceAddress(address: string): string {
  try {
    const url = new URL(address);
    const parts = url.pathname.replace(/\.git\/?$/, "").split("/").filter(Boolean);
    return !url.pathname.endsWith(".json") && parts.length >= 2 ? parts.slice(-2).join("/") : url.hostname || address;
  } catch { return address; }
}

/** 发布应用到市场：挑一个 Git 仓库来源、可选填一句说明，提交后开后台任务整理和确认。 */
export function PublishDialog({
  app,
  onClose,
  initialSources,
}: {
  app: AppSummary;
  onClose: () => void;
  initialSources?: PluginSourceView[];
}) {
  const [sources, setSources] = useState<PluginSourceView[] | null>(initialSources ?? null);
  const [sourceId, setSourceId] = useState("");
  const [note, setNote] = useState("");
  const [loading, setLoading] = useState(!initialSources);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (initialSources) {
      const git = initialSources.filter((s) => s.git !== false && !s.url.toLowerCase().endsWith(".json"));
      const preferred = app.published?.sourceId && git.some((s) => s.id === app.published!.sourceId)
        ? app.published.sourceId
        : (git.find((s) => s.id !== "official") ?? git[0])?.id ?? "";
      setSourceId(preferred);
      return;
    }
    let alive = true;
    setLoading(true);
    void loadPluginCatalog()
      .then((catalog) => {
        if (!alive) return;
        const list = catalog.sources ?? [];
        setSources(list);
        const git = list.filter((s) => s.git !== false && !s.url.toLowerCase().endsWith(".json"));
        const preferred = app.published?.sourceId && git.some((s) => s.id === app.published!.sourceId)
          ? app.published.sourceId
          : (git.find((s) => s.id !== "official") ?? git[0])?.id ?? "";
        setSourceId(preferred);
      })
      .catch((e) => { if (alive) setError(e instanceof Error ? e.message : String(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [app.id]);

  const gitSources = (sources ?? []).filter((s) => s.git !== false && !s.url.toLowerCase().endsWith(".json"));
  const writableSources = gitSources.filter((s) => s.id !== "official");
  const title = app.published ? t("发布新版本") : t("发布到市场");

  const submit = async () => {
    if (!sourceId || busy) return;
    setBusy(true);
    setError(null);
    try {
      await publishApp(app.id, { sourceId, ...(note.trim() ? { note: note.trim() } : {}) });
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <DialogShell
      label={title}
      title={title}
      className="app-publish-dialog"
      onClose={onClose}
      onSubmit={(event) => { event.preventDefault(); void submit(); }}
      actions={<>
        <button type="button" className="hob-btn" disabled={busy} onClick={onClose}>{t("取消")}</button>
        <button type="submit" className="hob-btn hob-btn-primary" disabled={busy || loading || !sourceId}>
          {busy ? t("正在启动任务…") : t("开始发布")}
        </button>
      </>}
    >
      <div className="gcreate-label">{t("发布到哪个来源")}</div>
      {loading ? (
        <div className="app-dialog-note">{t("正在加载来源…")}</div>
      ) : gitSources.length === 0 ? (
        <div className="app-publish-tip">
          {t("没有可用的 Git 仓库来源。请先 fork 官方仓库 FFatTiger/hob-plugins，再把 fork 地址加为市场来源。")}
        </div>
      ) : (
        <div className="app-publish-sources" role="radiogroup" aria-label={t("发布到哪个来源")}>
          {gitSources.map((src) => {
            const official = src.official || src.id === "official";
            const selected = sourceId === src.id;
            return (
              <button
                key={src.id}
                type="button"
                role="radio"
                aria-checked={selected}
                className={`app-publish-source${selected ? " on" : ""}`}
                onClick={() => setSourceId(src.id)}
              >
                <span className="app-publish-source-main">
                  <span className="app-publish-source-title">
                    <span>{official ? t("Hob 官方") : src.name}</span>
                    {!official && src.subtitle ? <span className="app-publish-source-sub">{src.subtitle}</span> : null}
                    {(official || publishSourceAddress(src.url) !== src.name) ? (
                      <span className="app-publish-source-addr">{publishSourceAddress(src.url)}</span>
                    ) : null}
                  </span>
                  <span className="app-publish-source-desc">
                    {official
                      ? t("官方仓库：会先 fork 到你的账号，再开 PR 等维护者审核")
                      : t("直接推送到此仓库")}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      )}
      {!loading && gitSources.length > 0 && writableSources.length === 0 ? (
        <div className="app-publish-tip">
          {t("暂无可写的自有来源。如需发布到自己的来源，请先 fork 官方仓库 FFatTiger/hob-plugins，再在「插件 → 市场 → 来源」中添加 fork 地址。")}
        </div>
      ) : null}
      <div className="gcreate-label">{t("本次更新内容")}</div>
      <input
        className="field"
        placeholder={t("选填，一句话说明这次改了什么")}
        value={note}
        onChange={(event) => setNote(event.target.value)}
      />
      {error ? <div className="gcreate-error" role="alert">{error}</div> : null}
    </DialogShell>
  );
}

/**
 * 换图标：从预设里挑一个（每个都显示成最终的样子）、换一种底色、上传一张图片，或者用默认
 * （应用自带的图标，再没有就是通用的「应用」预设）。图片存进 Hob 的应用数据，不写进应用目录；
 * 用户设过以后，助手用 start_app 重启应用不会覆盖。
 */
function IconDialog({ app, onClose }: { app: AppSummary; onClose: () => void }) {
  const file = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = app.icon?.kind === "preset" ? app.icon : undefined;
  const tint = current?.color ?? appIconTint(app.id);
  const send = async (form: FormData) => {
    setBusy(true);
    setError(null);
    const failure = await setAppIcon(app.id, form);
    setBusy(false);
    if (failure) setError(t("更换图标失败：{error}", { error: failure }));
  };
  const pick = (name: string, color: string = tint) => { const form = new FormData(); form.set("kind", "preset"); form.set("name", name); form.set("color", color); void send(form); };
  const pickTint = (color: string) => pick(current?.name ?? DEFAULT_APP_ICON, color);
  const upload = (picked: File | undefined) => {
    if (!picked) return;
    const form = new FormData();
    form.set("kind", "image");
    form.set("file", picked);
    void send(form);
  };
  const useDefault = () => { const form = new FormData(); form.set("kind", "default"); void send(form); };
  return (
    <DialogShell
      label={t("更换图标")}
      title={t("更换图标")}
      className="app-icon-dialog"
      onClose={onClose}
      onSubmit={(event) => { event.preventDefault(); onClose(); }}
      actions={<>
        <button type="button" className="hob-btn" onClick={useDefault} disabled={busy}>{t("用默认")}</button>
        <button type="submit" className="hob-btn hob-btn-primary" disabled={busy}>{t("完成")}</button>
      </>}
    >
      <div className="app-icon-now">
        <AppIcon app={app} size={52} />
        <span>{t("{name}现在的样子", { name: app.name })}</span>
      </div>
      <div className="gcreate-label">{t("预设图标")}</div>
      <div className="app-icon-grid">
        {APP_ICON_PRESET_NAMES.map((name) => (
          <button
            key={name}
            type="button"
            className={`app-icon-pick${current?.name === name ? " on" : ""}`}
            title={t(APP_ICON_PRESETS[name].label)}
            aria-label={t(APP_ICON_PRESETS[name].label)}
            aria-pressed={current?.name === name}
            disabled={busy}
            onClick={() => pick(name)}
          >
            <PresetAppIcon name={name} color={tint} size={36} />
          </button>
        ))}
      </div>
      <div className="gcreate-label">{t("底色")}</div>
      <div className="app-icon-tints">
        {APP_ICON_TINT_IDS.map((color) => (
          <button
            key={color}
            type="button"
            className={`app-icon-tint${tint === color ? " on" : ""}`}
            style={{ background: APP_ICON_TINTS[color].hex }}
            title={t(APP_ICON_TINTS[color].label)}
            aria-label={t(APP_ICON_TINTS[color].label)}
            aria-pressed={tint === color}
            disabled={busy}
            onClick={() => pickTint(color)}
          />
        ))}
      </div>
      <div className="gcreate-field">
        <span>{t("上传一张图片")}</span>
        <input ref={file} type="file" accept="image/*" hidden onChange={(event) => { upload(event.target.files?.[0]); event.target.value = ""; }} />
        <button type="button" className="hob-btn" disabled={busy} onClick={() => file.current?.click()}><Icon name="image" size={14} />{t("选一张图")}</button>
      </div>
      <div className="gcreate-note">{t("图片存进 Hob 的数据里，不动应用目录里的文件。")}</div>
      {error ? <div className="gcreate-error">{error}</div> : null}
    </DialogShell>
  );
}

/**
 * 「有密钥的人」下面的一组：密钥本身（等宽字，默认打码，点眼睛显示）、复制带密钥的链接（复制后提示已复制）、换一个密钥（先确认：发出去的链接都会失效）。
 * 密钥和链接从 GET /api/apps/:id/key 取，只放在 store 里给这一组用。
 */
function AppKey({ app }: { app: AppSummary }) {
  const s = useApp();
  const [show, setShow] = useState(false);
  const info = s.appKey?.id === app.id ? s.appKey : null;
  useEffect(() => { void loadAppKey(app.id); }, [app.id]);
  const copy = () => void copyText(info?.url ?? "").then((ok) => setNotice(ok ? t("已复制") : t("复制失败：浏览器不允许写入剪贴板")));
  const reset = () => { if (window.confirm(t("换了以后，发出去的链接都会失效"))) void resetAppKey(app.id); };
  return (
    <div className="app-fact app-key-row">
      <span className="k">{t("访问密钥")}</span>
      <div className="v app-key">
        <span className="app-key-code">
          <span className={show ? "show" : ""}>{show ? (info?.key || "…") : "•".repeat(20)}</span>
          <button className="hob-icon-btn" title={show ? t("隐藏密钥") : t("显示密钥")} aria-label={show ? t("隐藏密钥") : t("显示密钥")} onClick={() => setShow(!show)}>
            <Icon name={show ? "eyeoff" : "eye"} size={15} />
          </button>
        </span>
        <span className="app-key-actions">
          <button className="hob-btn hob-btn-sm" disabled={!info?.url} title={info?.url ? undefined : t("地址无法打开")} onClick={copy}><Icon name="copy" size={14} />{t("复制带密钥的链接")}</button>
          <button className="hob-btn hob-btn-sm" onClick={reset}><Icon name="retry" size={14} />{t("更换访问密钥")}</button>
        </span>
      </div>
    </div>
  );
}

/** 对话里的应用卡：助手启动一个应用时发的那张。内容按 appId 从应用列表实时取，状态变了卡片跟着变。 */
export const AppCard = memo(function AppCard({ appId, fresh, itemId }: { appId: string; fresh: boolean; itemId: string }) {
  const app = useAppSelect((s) => s.apps.find((entry) => entry.id === appId));
  const probe = useAppSelect((s) => s.appsProbe);
  if (!app) {
    return (
      <div className={`hov${fresh ? " enter" : ""}`} data-item-id={itemId}>
        <div className="b topiccard gone">{t("应用已删除")}</div>
      </div>
    );
  }
  const off = broken(app, probe);
  const address = appAddress(app);
  const open = () => openApp(app.id, true);
  return (
    <div className={`hov${fresh ? " enter" : ""}`} data-item-id={itemId}>
      <div
        className="b appcard"
        role="button"
        tabIndex={0}
        onClick={open}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            if (!event.repeat) open();
          }
        }}
      >
        <AppShot app={app} className="appcard-shot" />
        <div className="appcard-main">
          <AppIcon app={app} size={34} />
          <span className="appcard-text">
            <span className="appcard-name">{app.name}</span>
            <span className={`appcard-sub${app.web && !off ? " app-addr" : ""}${off ? " app-broken" : ""}`}>{away(app) ? app.unavailable : app.web ? (off ? t("地址无法打开") : address) : app.last?.text ?? app.summary}</span>
          </span>
          <Status app={app} />
          {app.web ? <AccessBadge access={app.web.access} /> : null}
        </div>
      </div>
    </div>
  );
});

/** 缩略图里的网页按这个宽度排版再缩小：框多宽都看到电脑上的样子，不会因为框窄被网页当成手机。 */
const SHOT_VIEW_WIDTH = 1024;

/** 应用网页的缩略图（按电脑宽度排好再缩进框里，不能点，不出滚动条）；没网页、没在跑、地址打不开的不画。延迟至返回退场动画后挂载 iframe，防止返回首页瞬间并发初始化多个同源 iframe。 */
export function AppShot({ app, className }: { app: AppSummary; className: string }) {
  const probe = useAppSelect((s) => s.appsProbe);
  const box = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);
  const [size, setSize] = useState<{ width: number; height: number }>();
  const html = MOCK ? mockAppHtml(app.id) : undefined;
  const shot = Boolean(app.web) && app.status === "running" && !broken(app, probe) && (MOCK ? Boolean(html) : canEmbed(app, hobOrigin()));
  useEffect(() => {
    if (!shot) {
      setReady(false);
      return;
    }
    const timer = window.setTimeout(() => setReady(true), 260);
    return () => window.clearTimeout(timer);
  }, [shot]);
  useEffect(() => {
    if (!shot || !ready) return;
    const el = box.current;
    if (!el) return;
    let raf = 0;
    const measure = () => {
      raf = 0;
      const width = el.clientWidth;
      const height = el.clientHeight;
      setSize((prev) => (prev && prev.width === width && prev.height === height ? prev : { width, height }));
    };
    const observer = new ResizeObserver(() => {
      if (!raf) raf = window.requestAnimationFrame(measure);
    });
    observer.observe(el);
    return () => {
      if (raf) window.cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [shot, ready]);
  if (!shot) return null;
  const scale = ready && size?.width ? size.width / SHOT_VIEW_WIDTH : 0;
  return (
    <div ref={box} className={className} aria-hidden="true">
      {scale ? (
        <iframe
          tabIndex={-1}
          scrolling="no"
          sandbox={html ? "" : "allow-scripts allow-forms allow-same-origin"}
          title=""
          style={{ width: SHOT_VIEW_WIDTH, height: size!.height / scale, transform: `scale(${scale})` }}
          {...(html ? { srcDoc: html } : { src: app.url })}
        />
      ) : null}
    </div>
  );
}

/** 右栏「应用」页签：这个会话里的应用（按 appsInPlace 分好的），点开进应用页。群里的每行带上建它的助手名。 */
export function AssistantApps({ apps, showAssistant = false }: { apps: AppSummary[]; showAssistant?: boolean }) {
  const s = useApp();
  return (
    <>
      {apps.map((app) => (
        <DetailRow
          key={app.id}
          leading={<AppIcon app={app} size={24} />}
          title={app.name}
          detail={<>{showAssistant ? <>{s.assistants.find((a) => a.id === app.assistantId)?.name ?? app.assistantId} · </> : null}<Status app={app} />{app.autostart ? null : <> · {t("手动启动")}</>}{app.web && !away(app) ? (broken(app, s.appsProbe) ? <span className="app-broken"> · {t("地址无法打开")}</span> : <span className="app-addr"> · {appAddress(app)}</span>) : null}</>}
          onClick={() => openApp(app.id, true)}
        />
      ))}
    </>
  );
}
