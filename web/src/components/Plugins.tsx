import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { t } from "../../../shared/i18n.ts";
import { newerPluginVersion } from "../../../shared/plugin-version.ts";
import type { CatalogAppItem, PluginCatalogView, PluginServiceStatus, PluginUpdate, PluginsView } from "../../../shared/types.ts";
import vaultIcon from "../../../server/mcp/vault/icon.svg?url";
import { BrandIcon } from "../brand-icons.tsx";
import type { Brand } from "../brand-recognition.ts";
import { SetNavHead, UpdateDot } from "./SettingsParts.tsx";
import { Icon, type IconName } from "../icons.tsx";
import { appUrl } from "../base-url.ts";
import { prefersReducedMotion } from "../motion.ts";
import { fmtWhen } from "../util.ts";
import { canHost, hasAccount } from "../account.ts";
import { addCustomPlugin, addPluginSource, cancelAppUpload, clearPluginInstallProgress, deletePluginSource, installLocalApp, refreshPluginSources, closePlugins, installMarketApp, installPlugin, updatePlugin, loadPluginCatalog, loadPlugins, openApp, openPlugins, uploadPluginZip, useApp, MOCK, type PluginPage } from "../store.ts";
import type { AppUploadPreview } from "../../../shared/types.ts";
import { DialogShell } from "./DialogShell.tsx";
import { EmptyState, FilterEmpty } from "./EmptyState.tsx";
import { ErrorState } from "./ErrorState.tsx";
import { PluginDetail } from "./PluginDetail.tsx";
import { AppMarketCard, AppMarketDetail, PluginInstallView, PluginPreInstallDetail, type CatalogPluginItem } from "./PluginMarketViews.tsx";
import { Select } from "./Select.tsx";
import { DelayedSkeleton } from "./Skeleton.tsx";
import { categoryName, hasProviderContribution, hobExtension, isUnofficialPlugin, needsOwnMachine, pluginDescription, pluginName, pluginOverallStatus, pluginPublisher, pluginSummaryText, pluginUpdateVersion, type PluginBadgeStatus } from "./plugin-meta.ts";
import { MARKET_PAGE_SIZE, filterMarket, pluginCategories } from "./plugin-market.ts";
import "./plugins.css";

export function pluginStatus(status: PluginServiceStatus) {
  return ({ pending_config: t("待配置"), connecting: t("连接中"), idle: t("已连接"), connected: t("已连接"), needs_login: t("需要登录"), needs_relogin: t("需要重新登录"), error: t("出错") })[status];
}

export function PluginStatus({ status }: { status: PluginServiceStatus }) {
  return <span className={`plugin-state ${status}`}><span className="plugin-state-dot" />{pluginStatus(status)}</span>;
}

export function PluginBadge({ badge }: { badge: PluginBadgeStatus }) {
  return <span className={`plugin-state ${badge.tone}`}><span className="plugin-state-dot" />{badge.label}</span>;
}

/** 自带密码库现在作为「设置 → 密码」管理，不再出现在插件列表和市场里。 */
function isBuiltinVault(id: string, source?: string): boolean {
  return id === "vault" && source === "builtin";
}

/** 需要处理的排在前面，停用的排最后。 */
function sortInstalled(plugins: PluginsView["plugins"]) {
  const rank = (item: PluginsView["plugins"][number]) => pluginOverallStatus(item)?.rank ?? 9;
  return plugins.filter((item) => !isBuiltinVault(item.plugin.id, item.plugin.source)).sort((a, b) => rank(a) - rank(b));
}

export function PluginIcon({ name: _name, id, manifest, source }: { name: string; id: string; manifest: Record<string, unknown>; source?: string }) {
  const [failed, setFailed] = useState(false);
  // 自带密码库的图标自己带底色，占满整格
  if (id === "vault") return <img className="plugin-icon" alt="" src={vaultIcon} />;
  const hob = hobExtension(manifest);
  const mockBrand = MOCK && typeof manifest.mockBrand === "string" ? manifest.mockBrand : "";
  const src = MOCK && typeof manifest.mockIcon === "string" ? appUrl(manifest.mockIcon) : typeof hob?.icon === "string" ? appUrl(`api/plugins/${encodeURIComponent(id)}/icon${source ? `?source=${encodeURIComponent(source)}` : ""}`) : "";
  if (mockBrand === "github" || mockBrand === "mem" || mockBrand === "key") {
    return <div className="plugin-icon plugin-icon-brand"><Icon name={mockBrand as IconName} size={22} /></div>;
  }
  if (mockBrand) {
    return <div className="plugin-icon plugin-icon-brand"><BrandIcon brand={mockBrand as Brand} size={22} plain /></div>;
  }
  return <div className="plugin-icon">{src && !failed ? <img alt="" src={src} onError={() => setFailed(true)} /> : <Icon name="plugin" size={22} />}</div>;
}

export function PluginNav({ narrow, page, pluginId, view, catalog, marketCount, pluginUpdates, onSelectMarket }: { narrow: boolean; page: PluginPage; pluginId: string | null; view: PluginsView | null; catalog?: PluginCatalogView | null; marketCount?: number | null; pluginUpdates?: PluginUpdate[]; onSelectMarket?: () => void }) {
  const choose = (next: PluginPage) => { onSelectMarket?.(); openPlugins(null, next); };
  const visiblePlugins = sortInstalled(view?.plugins ?? []);
  const installedCount = visiblePlugins.length;
  const visibleCatalogPlugins = (catalog?.plugins ?? []).filter((item) => !isBuiltinVault(item.id, item.source));
  const shownMarketCount = marketCount ?? (visibleCatalogPlugins.length + (catalog?.apps?.length ?? 0));
  if (narrow) return <nav className="hob-chips plugin-categories" aria-label={t("插件分类")}>
    <button className={`hob-chip${page === "installed" ? " on" : ""}`} onClick={() => choose("installed")}>
      {t("已安装")}{view ? <span className="plugin-chip-count">{installedCount}</span> : null}
    </button>
    <button className={`hob-chip${page === "market" ? " on" : ""}`} onClick={() => choose("market")}>
      {t("市场")}{catalog ? <span className="plugin-chip-count">{shownMarketCount}</span> : null}
    </button>
  </nav>;
  return <nav className="setnav" aria-label={t("插件分类")}>
    <SetNavHead title={t("插件")} onBack={closePlugins} />
    <div className="setnav-scroll">
    <button className={`navrow plugin-market-nav${!pluginId && page !== "new" ? " sel" : ""}`} onClick={() => choose("market")}><Icon name="plugin" size={18} />{t("市场")}</button>
    <div className="knowledge-label">{t("已安装的插件")}{view ? <span className="plugin-label-count">{installedCount}</span> : null}</div>
    {visiblePlugins.map((item) => {
      const name = pluginName(item.manifest, item.plugin.id);
      const badge = pluginOverallStatus(item);
      const updateVersion = pluginUpdateVersion(item, catalog, pluginUpdates);
      return <button className={`navrow plugin-navrow${pluginId === item.plugin.id ? " sel" : ""}`} key={item.plugin.id} onClick={() => { onSelectMarket?.(); openPlugins(item.plugin.id); }}>
        <PluginIcon name={name} id={item.plugin.id} manifest={item.manifest} />
        <span className="plugin-nav-text"><span className="plugin-nav-name">{name}</span>{badge ? <PluginBadge badge={badge} /> : null}</span>
        {updateVersion ? <UpdateDot version={updateVersion} /> : null}
      </button>;
    })}
    <button className={`navrow plugin-new${!pluginId && page === "new" ? " sel" : ""}`} onClick={() => choose("new")}>＋ {t("添加自定义 MCP")}</button>
    </div>
  </nav>;
}

function CustomPluginForm({ run }: { run: (action: () => Promise<unknown>) => void }) {
  const [id, setId] = useState("");
  const [mode, setMode] = useState<"remote" | "local">("remote");
  const [address, setAddress] = useState("");
  const [args, setArgs] = useState("");
  const [entries, setEntries] = useState("");
  const add = async () => {
    const pairs: Record<string, string> = {};
    for (const line of entries.split("\n").filter(Boolean)) {
      const index = line.indexOf("=");
      if (index < 1) throw new Error(t("每行请填写名称=值"));
      pairs[line.slice(0, index).trim()] = line.slice(index + 1);
    }
    const server = mode === "remote" ? { url: address, headers: pairs } : { command: address, args: args.split("\n").filter(Boolean), env: pairs };
    await addCustomPlugin(id.trim(), server);
    setId(""); setAddress(""); setEntries(""); setArgs("");
    openPlugins();
  };
  return <form className="plugin-section plugin-form" onSubmit={(event) => { event.preventDefault(); run(add); }}>
    <label className="lbl">{t("名称")}<input className="field" value={id} onChange={(event) => setId(event.target.value)} /></label>
    <label className="lbl">{t("连接方式")}<select className="field" value={mode} onChange={(event) => setMode(event.target.value as "remote" | "local")}><option value="remote">{t("远程地址")}</option><option value="local">{t("本机命令")}</option></select></label>
    <label className="lbl">{mode === "remote" ? t("远程地址") : t("本机命令")}<input className="field" value={address} onChange={(event) => setAddress(event.target.value)} /></label>
    {mode === "local" && <label className="lbl">{t("参数（每行一个）")}<textarea className="field" value={args} onChange={(event) => setArgs(event.target.value)} /></label>}
    <label className="lbl">{mode === "remote" ? t("请求头（每行名称=值）") : t("环境变量（每行名称=值）")}<textarea className="field" value={entries} onChange={(event) => setEntries(event.target.value)} /></label>
    <div className="plugin-actions"><button className="hob-btn hob-btn-primary">{t("添加")}</button></div>
  </form>;
}

export function PluginRow({
  id,
  manifest,
  badge,
  installed = false,
  updateVersion,
  onOpen,
  action,
  source,
  sourceLabel,
  problem,
}: {
  id: string;
  manifest: Record<string, unknown>;
  badge?: PluginBadgeStatus | null;
  installed?: boolean;
  updateVersion?: string | null;
  onOpen?: () => void;
  action?: { label: string; onClick: () => void };
  source?: string;
  sourceLabel?: string;
  problem?: string;
}) {
  const name = pluginName(manifest, id);
  const description = pluginSummaryText(manifest, pluginDescription(manifest, id));
  const clickable = Boolean(onOpen);
  const body = (
    <>
      <PluginIcon name={name} id={id} manifest={manifest} source={source} />
      <div className="info">
        <div className="name">{name}</div>
        <div className="desc">{description}</div>
        {sourceLabel && <div className="plugin-note">{sourceLabel}</div>}
        {problem && <div className="badline">{problem}</div>}
      </div>
    </>
  );
  return (
    <div className={`hob-row plugin-list-row${clickable ? " clickable" : ""}`}>
      {clickable ? (
        <button type="button" className="plugin-row-open" onClick={onOpen}>
          {body}
        </button>
      ) : (
        <div className="plugin-row-open-static">{body}</div>
      )}
      <span className="plugin-row-end">
        {action ? <button type="button" className="hob-btn plugin-install" onClick={action.onClick}>{action.label}</button> : badge ? <PluginBadge badge={badge} /> : installed ? <span className="plugin-state">{t("已安装")}</span> : null}
        {updateVersion ? <UpdateDot version={updateVersion} /> : null}
        {clickable && !action ? <Icon name="chev" size={15} className="plugin-row-chevron" /> : null}
      </span>
    </div>
  );
}

function PluginCard({ item, sourceLabel, update, onOpen, onInstall, onUpdate }: { item: CatalogPluginItem; sourceLabel?: string; update: boolean; onOpen?: () => void; onInstall: () => void; onUpdate: () => void }) {
  const name = pluginName(item.manifest, item.id);
  const publisher = pluginPublisher(item.manifest);
  const meta = [publisher, sourceLabel].filter(Boolean).join(" · ");
  const categories = pluginCategories(item.manifest, item.hasProviders).map(categoryName).join(" · ");
  const unofficial = isUnofficialPlugin(item.manifest, item.hasProviders);
  const away = hasAccount(useApp().me) && needsOwnMachine(item.manifest, item.hasProviders);
  const button = (label: string, onClick: () => void) => <button type="button" className="hob-btn plugin-install" onClick={onClick}>{label}</button>;
  const head = (
    <>
      <PluginIcon name={name} id={item.id} manifest={item.manifest} source={item.source} />
      <div className="plugin-card-title"><div className="name">{name}</div>{meta && <div className="plugin-card-meta">{meta}</div>}</div>
    </>
  );
  return <div className={`plugin-card${onOpen ? " clickable" : ""}`}>
    <div className="plugin-card-head">
      {onOpen ? (
        <button type="button" className="plugin-card-open" onClick={onOpen}>{head}</button>
      ) : (
        <div className="plugin-card-open-static">{head}</div>
      )}
      {item.error ? null : update ? button(t("更新"), onUpdate) : item.installed ? <span className="plugin-state">{t("已安装")}</span> : button(t("安装"), away && onOpen ? onOpen : onInstall)}
    </div>
    <div className="plugin-card-desc">{pluginSummaryText(item.manifest, pluginDescription(item.manifest, item.id))}</div>
    {item.error && <div className="badline">{item.error}</div>}
    {away ? <div className="plugin-card-meta">{t("无法使用本地电脑上的程序和登录")}</div> : null}
    {(categories || unofficial) ? (
      <div className="plugin-card-foot">
        <span className="plugin-card-cats">{categories}</span>
        {unofficial ? <span className="plugin-card-unoff">{t("非官方 · 社区维护")}</span> : null}
      </div>
    ) : null}
  </div>;
}

function sourceName(source: { id: string; name: string }) {
  return source.id === "official" ? t("Hob 官方") : source.name;
}
function sourceAddress(address: string) {
  try {
    const url = new URL(address);
    const parts = url.pathname.replace(/\.git\/?$/, "").split("/").filter(Boolean);
    return !url.pathname.endsWith(".json") && parts.length >= 2 ? parts.slice(-2).join("/") : url.hostname || address;
  } catch { return address; }
}
export function SourceDialog({ sources, refresh, onClose }: { sources: NonNullable<PluginCatalogView["sources"]>; refresh: () => Promise<void>; onClose: () => void }) {
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const confirming = sources.find(source => source.id === confirmingId);
  const add = async () => {
    setBusy(true); setError("");
    try { await addPluginSource(url.trim()); await refresh(); onClose(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  const remove = async (source: NonNullable<PluginCatalogView["sources"]>[number]) => {
    setRemoving(true); setError("");
    try { await deletePluginSource(source.id); setConfirmingId(null); await refresh(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setRemoving(false); }
  };
  return <DialogShell label={t("插件源")} title={t("插件源")} onClose={onClose} onSubmit={event => { event.preventDefault(); void add(); }} actions={<><button type="button" className="hob-btn" disabled={removing} onClick={onClose}>{t("取消")}</button><button className="hob-btn hob-btn-primary" disabled={busy || removing || !url.trim()}>{busy && <Icon name="spin" size={14} className="spin" />}{t("添加")}</button></>}>
    <div className="plugin-source-list">{sources.map(source => {
      const displayName = sourceName(source);
      const addr = sourceAddress(source.url);
      const addrLabel = addr !== displayName ? addr : "";
      const when = source.updatedAt ? t("{time} 更新", { time: fmtWhen(source.updatedAt) }) : "";
      return <div className="plugin-source-row" key={source.id}>
        <div className="plugin-source-label">
          <span className="plugin-source-title">{displayName}</span>
          {source.id !== "official" && source.subtitle ? <span className="plugin-source-sub">{source.subtitle}</span> : null}
        </div>
        <span className="plugin-source-meta" title={source.error ?? source.url}>
          {addrLabel}
          {source.error ? <>{addrLabel ? " · " : ""}<span className="plugin-source-error">{source.error}</span></> : when ? <>{addrLabel ? " · " : ""}{when}</> : ""}
        </span>
        {source.id !== "official" && <button type="button" className="hob-icon-btn" title={t("移除")} aria-label={t("移除")} disabled={removing} onClick={() => { setError(""); setConfirmingId(source.id); }}><Icon name="trash" size={16} /></button>}
      </div>;
    })}</div>
    {confirming && <div className="plugin-source-confirm">
      <span>{t("移除「{name}」？已经装上的插件不受影响。", { name: sourceName(confirming) })}</span>
      <div className="plugin-source-confirm-actions">
        <button type="button" className="hob-btn hob-btn-sm" disabled={removing} onClick={() => setConfirmingId(null)}>{t("取消")}</button>
        <button type="button" className="hob-btn hob-btn-sm hob-btn-danger" disabled={removing} onClick={() => void remove(confirming)}>{t("确认移除")}</button>
      </div>
    </div>}
    <input className="field plugin-source-input" placeholder={t("仓库地址或索引 JSON 地址")} value={url} onChange={event => { setUrl(event.target.value); setError(""); }} />
    <div className="plugin-note">{t("fork 官方仓库 FFatTiger/hob-plugins 就能建自己的源。")}</div>
    {error && <div className="badline" role="alert">{error}</div>}
  </DialogShell>;
}

function PluginHeading({ title, description }: { title: string; description?: string }) {
  return <><div className="plugin-title">{title}</div>{description ? <div className="plugin-sub">{description}</div> : null}</>;
}

export function Plugins({ narrow, leaving }: { narrow: boolean; leaving: boolean }) {
  const s = useApp();
  const [view, setView] = useState<PluginsView | null>(null);
  const [catalog, setCatalog] = useState<PluginCatalogView | null>(null);
  const [loading, setLoading] = useState(true);
  const [viewError, setViewError] = useState("");
  const [catalogError, setCatalogError] = useState("");
  const [error, setError] = useState("");
  const [sourceDialog, setSourceDialog] = useState(false);
  const [sourceFilter, setSourceFilter] = useState("all");
  const [typeFilter, setTypeFilter] = useState<"all" | "plugins" | "apps">("all");
  const [category, setCategory] = useState("all");
  const [query, setQuery] = useState("");
  const [showInstalled, setShowInstalled] = useState(false);
  const [marketDetail, setMarketDetail] = useState<CatalogPluginItem | null>(null);
  const [marketAppDetail, setMarketAppDetail] = useState<CatalogAppItem | null>(null);
  const [uploadApp, setUploadApp] = useState<AppUploadPreview | null>(null);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [installing, setInstalling] = useState<{ item: CatalogPluginItem; done: boolean; error?: string } | null>(null);
  const [installBusy, setInstallBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [marketPage, setMarketPage] = useState(1);
  const mainRef = useRef<HTMLElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const pageDirRef = useRef<number>(0);
  const pageAnimRef = useRef<Animation | null>(null);
  const resetPage = () => {
    pageDirRef.current = 0;
    setMarketPage(1);
  };
  const updateQuery = (next: string) => { setQuery(next); resetPage(); };
  const updateTypeFilter = (next: "all" | "plugins" | "apps") => {
    setTypeFilter(next);
    if (next === "apps") setCategory("all");
    resetPage();
  };
  const updateCategory = (next: string) => { setCategory(next); resetPage(); };
  const updateSourceFilter = (next: string) => { setSourceFilter(next); resetPage(); };
  const updateShowInstalled = (next: boolean) => { setShowInstalled(next); resetPage(); };
  const resetFilters = () => { setQuery(""); setSourceFilter("all"); setTypeFilter("all"); setCategory("all"); resetPage(); };
  const refresh = async () => {
    setLoading(true);
    setViewError("");
    setCatalogError("");
    const [viewRes, catalogRes] = await Promise.allSettled([loadPlugins(), loadPluginCatalog()]);
    if (viewRes.status === "fulfilled") setView(viewRes.value);
    else setViewError(viewRes.reason instanceof Error ? viewRes.reason.message : String(viewRes.reason));
    if (catalogRes.status === "fulfilled") setCatalog(catalogRes.value);
    else setCatalogError(catalogRes.reason instanceof Error ? catalogRes.reason.message : String(catalogRes.reason));
    setLoading(false);
  };
  const run = (action: () => Promise<unknown>) => {
    void (async () => { try { setError(""); await action(); await refresh(); } catch (errorValue) { setError(errorValue instanceof Error ? errorValue.message : String(errorValue)); } })();
  };
  const pluginUpdatesKey = (s.pluginUpdates ?? []).map((u) => `${u.source}:${u.id}:${u.latest}`).join(",");
  useEffect(() => { void refresh(); }, [s.pluginProviderTick, pluginUpdatesKey]);
  useEffect(() => {
    if (!catalog?.plugins.length || installing) return;
    const entries = Object.values(s.pluginInstall);
    if (!entries.length) return;
    const active = entries[0];
    const match = catalog.plugins.find((item) => item.id === active.pluginId);
    if (match && !s.pluginId) {
      setInstalling({ item: match, done: active.stage === "done", error: active.error });
    }
  }, [catalog, s.pluginInstall, s.pluginId]);
  useEffect(() => {
    if (!catalog?.sources?.some(source => source.refreshing)) return;
    const timer = window.setTimeout(() => { void refresh().catch(e => setError(e instanceof Error ? e.message : String(e))); }, 1500);
    return () => window.clearTimeout(timer);
  }, [catalog]);
  useEffect(() => {
    if (sourceFilter !== "all" && catalog?.sources && !catalog.sources.some(source => source.id === sourceFilter)) {
      setSourceFilter("all");
      resetPage();
    }
  }, [catalog, sourceFilter]);
  const startInstall = async (item: CatalogPluginItem) => {
    const providerPlugin = hasProviderContribution(item.manifest, item.hasProviders);
    if (providerPlugin) {
      clearPluginInstallProgress(item.id);
      setMarketDetail(null);
      setInstalling({ item, done: false });
      try {
        setError("");
        await installPlugin(item.id, item.source);
        await refresh();
        setInstalling({ item, done: true });
      } catch (errorValue) {
        setInstalling({ item, done: false, error: errorValue instanceof Error ? errorValue.message : String(errorValue) });
      }
      return;
    }
    setInstallBusy(true);
    try {
      setError("");
      await installPlugin(item.id, item.source);
      await refresh();
      setMarketDetail(null);
      openPlugins(item.id);
    } catch (errorValue) {
      setError(errorValue instanceof Error ? errorValue.message : String(errorValue));
    } finally {
      setInstallBusy(false);
    }
  };
  const installed = sortInstalled(view?.plugins ?? []);
  const catalogPlugins = (catalog?.plugins ?? []).filter((item) => !isBuiltinVault(item.id, item.source));
  const available = catalogPlugins.filter(item => !item.installed && !item.error);
  const sources = catalog?.sources ?? [];
  const installedMarketCount = catalogPlugins.filter((item) => item.installed).length + (catalog?.apps ?? []).filter((item) => item.installedAssistants.length > 0).length;
  const marketTabCount = catalog
    ? (showInstalled
      ? catalogPlugins.length + (catalog.apps?.length ?? 0)
      : catalogPlugins.filter((item) => !item.installed).length + (catalog.apps ?? []).filter((item) => item.installedAssistants.length === 0).length)
    : null;
  const { categories, shownPlugins: shown, shownApps, typeCounts, categoryCounts, sourceCounts } = filterMarket({
    plugins: catalogPlugins,
    apps: catalog?.apps ?? [],
    sources,
    query,
    typeFilter,
    category,
    sourceFilter,
    showInstalled,
    getPluginName: pluginName,
    getPluginDescription: pluginDescription,
    getCategoryName: categoryName,
  });
  const hasProviderCards = shown.some((item) => hasProviderContribution(item.manifest, item.hasProviders));
  const marketItems: ({ kind: "plugin"; item: CatalogPluginItem; index: number } | { kind: "app"; item: CatalogAppItem; index: number })[] = [
    ...shown.map((item, index) => ({ kind: "plugin" as const, item, index })),
    ...shownApps.map((item, index) => ({ kind: "app" as const, item, index })),
  ];
  const totalItems = marketItems.length;
  const inSubView = Boolean(s.pluginId || marketDetail || marketAppDetail || installing || uploadApp);
  const isMarketTab = s.pluginPage === "market" || (s.pluginPage === "installed" && !narrow);
  const showMarketView = !inSubView && isMarketTab;
  const totalPages = Math.max(1, Math.ceil(totalItems / MARKET_PAGE_SIZE));
  const safePage = Math.min(marketPage, totalPages);
  const pageStart = (safePage - 1) * MARKET_PAGE_SIZE;
  const pageItems = marketItems.slice(pageStart, pageStart + MARKET_PAGE_SIZE);
  const goPage = (next: number) => {
    const clamped = Math.max(1, Math.min(totalPages, next));
    if (clamped === safePage) return;
    pageDirRef.current = clamped > safePage ? 1 : -1;
    setMarketPage(clamped);
  };

  useLayoutEffect(() => {
    const dir = pageDirRef.current;
    if (dir === 0) return;
    pageDirRef.current = 0;
    mainRef.current?.scrollTo({ top: 0 });
    const el = gridRef.current;
    if (!el || typeof el.animate !== "function" || prefersReducedMotion()) return;
    pageAnimRef.current?.cancel();
    pageAnimRef.current = el.animate(
      [
        { opacity: 0.45, transform: `translateX(${dir * 14}px)` },
        { opacity: 1, transform: "translateX(0)" },
      ],
      { duration: 180, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
    );
  }, [safePage]);

  useEffect(() => () => pageAnimRef.current?.cancel(), []);

  useEffect(() => {
    if (s.page !== "plugins") return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target?.matches("input, textarea, select, [contenteditable=true]") || target?.closest("[role=dialog], .amenu")) return;
      if (event.key === "Escape") {
        closePlugins();
        return;
      }
      if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && !event.metaKey && !event.ctrlKey && !event.altKey) {
        if (!showMarketView || sourceDialog || totalPages <= 1) return;
        const next = event.key === "ArrowLeft" ? safePage - 1 : safePage + 1;
        if (next >= 1 && next <= totalPages) {
          event.preventDefault();
          goPage(next);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [s.page, showMarketView, sourceDialog, safePage, totalPages]);
  const startInstallApp = async (item: CatalogAppItem, opts: { assistantId: string; values: Record<string, unknown>; start: boolean }) => {
    setInstallBusy(true);
    try {
      setError("");
      const res = await installMarketApp({
        appId: item.id,
        source: item.source,
        assistantId: opts.assistantId,
        values: opts.values,
        start: opts.start,
        expectedVersion: item.version,
        expectedSnapshot: item.snapshot,
      });
      await refresh();
      setMarketAppDetail(null);
      openApp(res.app.id);
    } catch (errorValue) {
      setError(errorValue instanceof Error ? errorValue.message : String(errorValue));
    } finally {
      setInstallBusy(false);
    }
  };
  const check = <button className="hob-icon-btn" title={t("检查更新")} aria-label={t("检查更新")} disabled={checking} onClick={() => { setChecking(true); run(() => refreshPluginSources().finally(() => setChecking(false))); }}><Icon name={checking ? "spin" : "retry"} size={18} className={checking ? "spin" : undefined} /></button>;
  const plus = <span className="plugin-head-actions">{check}{canHost(s.me) ? <button className="hob-icon-btn" title={t("添加插件源")} aria-label={t("添加插件源")} onClick={() => setSourceDialog(true)}><Icon name="plus" size={18} /></button> : null}</span>;
  const zipInput = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const uploadZip = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    setError("");
    const result = await uploadPluginZip(file);
    setUploading(false);
    if (result.error) {
      setError(result.error);
      return;
    }
    if (result.appUpload) {
      setMarketDetail(null);
      setMarketAppDetail(null);
      setUploadApp(result.appUpload);
      return;
    }
    await refresh().catch((errorValue) => setError(errorValue instanceof Error ? errorValue.message : String(errorValue)));
    if (result.id) openPlugins(result.id);
  };
  // 上传应用 zip 后的预览：取消时清掉服务端的暂存，确认后走本地安装接口
  const uploadItem: CatalogAppItem | null = uploadApp ? {
    id: uploadApp.manifest.id,
    version: uploadApp.manifest.version,
    manifest: uploadApp.manifest,
    source: "local",
    sourceName: t("本地文件"),
    official: false,
    installedAssistants: s.apps
      .filter((app) => app.id === uploadApp.manifest.id || app.source?.appId === uploadApp.manifest.id)
      .map((app) => app.assistantId),
    snapshot: uploadApp.snapshot,
  } : null;
  const cancelUploadApp = () => {
    if (!uploadApp) return;
    const id = uploadApp.id;
    setUploadApp(null);
    void cancelAppUpload(id);
  };
  const installUploadApp = async (opts: { assistantId: string; values: Record<string, unknown>; start: boolean }) => {
    if (!uploadApp) return;
    setUploadBusy(true);
    setError("");
    try {
      const res = await installLocalApp({
        id: uploadApp.id,
        assistantId: opts.assistantId,
        ...(Object.keys(opts.values).length ? { values: opts.values } : {}),
        start: opts.start,
        expectedSnapshot: uploadApp.snapshot,
      });
      setUploadApp(null);
      await refresh().catch(() => undefined);
      if (res.error) setError(res.error);
      openApp(res.app.id);
    } catch (errorValue) {
      setError(errorValue instanceof Error ? errorValue.message : String(errorValue));
    } finally {
      setUploadBusy(false);
    }
  };
  const uploadShotStarted = useRef(false);
  useEffect(() => {
    if (!MOCK || uploadShotStarted.current || new URLSearchParams(location.search).get("appShot") !== "upload-preview") return;
    uploadShotStarted.current = true;
    void uploadPluginZip(new File([], "club-signup.zip")).then((result) => {
      if (result.appUpload) setUploadApp(result.appUpload);
      else if (result.error) setError(result.error);
    });
  }, [uploadApp]);
  const landing = s.pluginPage === "market" || (s.pluginPage === "installed" && !narrow) ? <>
    {!narrow && <div className="plugin-market-heading"><div><PluginHeading title={t("市场")} /></div>{plus}</div>}
    {sources.filter(source => source.error).map(source => <div className="badline" key={source.id}>{source.updatedAt ? t("「{name}」没有更新：{error}（上次更新 {time}）", { name: sourceName(source), error: source.error!, time: fmtWhen(source.updatedAt) }) : t("「{name}」读取失败：{error}", { name: sourceName(source), error: source.error! })}</div>)}
    {error && <div className="badline" role="alert">{error}</div>}{view?.migrationErrors.map((message) => <div className="badline" key={message}>{message}</div>)}
    <div className="plugin-local-install">
      <input ref={zipInput} type="file" accept=".zip,application/zip" hidden onChange={(event) => { void uploadZip(event.target.files?.[0]); event.target.value = ""; }} />
      <button type="button" className="hob-btn" disabled={uploading} onClick={() => zipInput.current?.click()}>{uploading ? t("正在检查 zip…") : t("从 zip 安装插件或应用")}</button>
    </div>
    <label className="knowledge-search plugin-search"><Icon name="search" size={16} /><input aria-label={t("搜索插件或应用")} value={query} placeholder={t("搜索插件或应用")} onChange={(event) => updateQuery(event.target.value)} /></label>
    <div className="plugin-market-bar">
      <div
        className="seg plugin-type-seg"
        role="tablist"
        aria-label={t("市场类型")}
        style={{ "--seg-count": 3, "--seg-index": typeFilter === "all" ? 0 : typeFilter === "plugins" ? 1 : 2 } as CSSProperties}
      >
        <button type="button" role="tab" aria-selected={typeFilter === "all"} className={`${typeFilter === "all" ? "on" : ""}${catalog && typeCounts.all === 0 ? " is-empty" : ""}`.trim()} onClick={() => updateTypeFilter("all")}>{t("全部")}{catalog ? <span className="plugin-chip-count">{typeCounts.all}</span> : null}</button>
        <button type="button" role="tab" aria-selected={typeFilter === "plugins"} className={`${typeFilter === "plugins" ? "on" : ""}${catalog && typeCounts.plugins === 0 ? " is-empty" : ""}`.trim()} onClick={() => updateTypeFilter("plugins")}>{t("插件")}{catalog ? <span className="plugin-chip-count">{typeCounts.plugins}</span> : null}</button>
        <button type="button" role="tab" aria-selected={typeFilter === "apps"} className={`${typeFilter === "apps" ? "on" : ""}${catalog && typeCounts.apps === 0 ? " is-empty" : ""}`.trim()} onClick={() => updateTypeFilter("apps")}>{t("应用")}{catalog ? <span className="plugin-chip-count">{typeCounts.apps}</span> : null}</button>
      </div>
      <div className="plugin-market-bar-end">
        <button
          type="button"
          role="switch"
          aria-checked={showInstalled}
          className={`hob-chip plugin-installed-toggle${showInstalled ? " on" : ""}`}
          onClick={() => updateShowInstalled(!showInstalled)}
        >
          {t("显示已安装")}
          {catalog && installedMarketCount > 0 ? <span className="plugin-chip-count">{installedMarketCount}</span> : null}
        </button>
        {sources.length > 1 ? (
          <Select
            className="plugin-source-select"
            aria-label={t("插件源")}
            align="right"
            value={sourceFilter}
            displayLabel={`${sourceFilter === "all" ? t("全部来源") : sourceName(sources.find((source) => source.id === sourceFilter) ?? { id: sourceFilter, name: sourceFilter })} ${sourceCounts[sourceFilter] ?? 0}`}
            onChange={updateSourceFilter}
            options={[
              { value: "all", label: t("全部来源"), meta: String(sourceCounts.all ?? 0) },
              ...sources.map((source) => ({ value: source.id, label: sourceName(source), meta: String(sourceCounts[source.id] ?? 0) })),
            ]}
          />
        ) : null}
      </div>
    </div>
    {typeFilter !== "apps" && categories.length > 1 && <div className="hob-chips plugin-category-filter" role="group" aria-label={t("插件分类")}><button type="button" aria-pressed={category === "all"} className={`hob-chip${category === "all" ? " on" : ""}${(categoryCounts.all ?? 0) === 0 ? " is-empty" : ""}`} onClick={() => updateCategory("all")}>{t("全部")}<span className="plugin-chip-count">{categoryCounts.all ?? 0}</span></button>{categories.map(slug => { const count = categoryCounts[slug] ?? 0; return <button type="button" key={slug} aria-pressed={category === slug} className={`hob-chip${category === slug ? " on" : ""}${count === 0 ? " is-empty" : ""}`} onClick={() => updateCategory(slug)}>{categoryName(slug)}<span className="plugin-chip-count">{count}</span></button>; })}</div>}
    {!catalog && loading ? (
      <DelayedSkeleton kind="cards" count={4} />
    ) : !catalog && (catalogError || error) ? (
      <ErrorState title={t("插件市场加载失败")} error={catalogError || error} onRetry={() => void refresh()} />
    ) : catalog && !shown.length && !shownApps.length ? (
      (query.trim() || sourceFilter !== "all" || typeFilter !== "all" || category !== "all") ? (
        <FilterEmpty onReset={resetFilters} />
      ) : !showInstalled && installedMarketCount > 0 ? (
        <EmptyState
          icon="plugin"
          title={t("市场里的插件和应用都已安装")}
          action={{ label: t("显示已安装"), onClick: () => updateShowInstalled(true) }}
        />
      ) : (
        <EmptyState
          icon="plugin"
          title={t("暂无可安装的插件")}
          action={{ label: t("检查更新"), onClick: () => { setChecking(true); run(() => refreshPluginSources().finally(() => setChecking(false))); } }}
        />
      )
    ) : (
      <>
        <div className="plugin-grid-wrap">
          <div className="plugin-grid" ref={gridRef}>
            {pageItems.map((entry) => {
              if (entry.kind === "plugin") {
                const { item, index } = entry;
                const installedVersion = view?.plugins.find(plugin => plugin.plugin.id === item.id && plugin.plugin.source === item.source)?.plugin.version;
                const update = Boolean(item.installed && !item.error && installedVersion && newerPluginVersion(item.version, installedVersion));
                const sourceLabel = item.source === "builtin" ? t("Hob 自带") : sources.length > 1 ? sourceName({ id: item.source ?? "", name: item.sourceName ?? "" }) : undefined;
                return <PluginCard key={`plugin:${item.source}:${item.id}:${index}`} item={item} sourceLabel={sourceLabel} update={update} onOpen={item.error ? undefined : item.installed ? () => openPlugins(item.id) : () => { setError(""); setMarketAppDetail(null); setMarketDetail(item); }} onInstall={() => void startInstall(item)} onUpdate={() => run(() => updatePlugin(item.id))} />;
              }
              const { item, index } = entry;
              return (
                <AppMarketCard
                  key={`app:${item.source}:${item.id}:${index}`}
                  item={item}
                  sourceLabel={sourceName({ id: item.source, name: item.sourceName })}
                  onOpen={item.error ? undefined : () => { setError(""); setMarketDetail(null); setMarketAppDetail(item); }}
                />
              );
            })}
          </div>
        </div>
        {totalPages > 1 ? (
          <nav className="plugin-pager" aria-label={t("市场分页")}>
            <button
              type="button"
              className="hob-btn plugin-page-btn plugin-page-nav"
              disabled={safePage <= 1}
              onClick={() => goPage(safePage - 1)}
            >
              <Icon name="left" size={14} />
              <span>{t("上一页")}</span>
            </button>
            {(!narrow && totalPages <= 7) || (narrow && totalPages <= 3) ? (
              <div className="plugin-page-nums">
                {Array.from({ length: totalPages }, (_, i) => i + 1).map((n) => (
                  <button
                    key={n}
                    type="button"
                    className={`hob-btn plugin-page-btn plugin-page-num${n === safePage ? " on" : ""}`}
                    aria-current={n === safePage ? "page" : undefined}
                    aria-label={t("第 {page} 页", { page: n })}
                    onClick={() => goPage(n)}
                  >
                    {n}
                  </button>
                ))}
              </div>
            ) : null}
            <span className="plugin-page-status" aria-live="polite" aria-label={t("第 {page} 页，共 {total} 页", { page: safePage, total: totalPages })}>
              {safePage} / {totalPages}
            </span>
            <button
              type="button"
              className="hob-btn plugin-page-btn plugin-page-nav"
              disabled={safePage >= totalPages}
              onClick={() => goPage(safePage + 1)}
            >
              <span>{t("下一页")}</span>
              <Icon name="chev" size={14} />
            </button>
          </nav>
        ) : null}
        {hasProviderCards ? <div className="plugin-note plugin-market-note">{t("带模型的社区插件采用非官方接入方式，可能触发厂商限制；安装前可点击卡片查看审核版本与权限说明。")}</div> : null}
      </>
    )}
  </> : s.pluginPage === "new" ? <>
    <PluginHeading title={t("添加自定义 MCP")} />
    {error && <div className="badline" role="alert">{error}</div>}
    <CustomPluginForm run={run} />
  </> : <>
    {!narrow && <PluginHeading title={t("插件")} />}
    {error && <div className="badline" role="alert">{error}</div>}{view?.migrationErrors.map((message) => <div className="badline" key={message}>{message}</div>)}
    {!view && loading ? (
      <DelayedSkeleton kind="list" count={4} />
    ) : !view && viewError ? (
      <ErrorState title={t("插件列表加载失败")} error={viewError} onRetry={() => void refresh()} />
    ) : view && !installed.length ? (
      <EmptyState
        icon="plugin"
        title={t("尚未安装插件")}
        action={{ label: t("去市场看看"), onClick: () => openPlugins(null, "market") }}
        secondaryAction={{ label: t("添加自定义 MCP"), onClick: () => openPlugins(null, "new") }}
      />
    ) : (
      <div className="plugin-list plugin-installed-list">{installed.map((item) => <PluginRow key={item.plugin.id} id={item.plugin.id} manifest={item.manifest} badge={pluginOverallStatus(item)} installed updateVersion={pluginUpdateVersion(item, catalog, s.pluginUpdates)} onOpen={() => openPlugins(item.plugin.id)} />)}</div>
    )}
    {available.length ? <section className="plugin-market-more">
      <div className="plugin-section-head"><span>{t("市场里还有")}</span><button className="plugin-link" onClick={() => openPlugins(null, "market")}>{t("去市场")} <Icon name="chev" size={14} /></button></div>
      <div className="plugin-list">{available.map((item, index) => <PluginRow key={`${item.source}:${item.id}:${index}`} id={item.id} manifest={item.manifest} source={item.source} onOpen={() => { setError(""); setMarketDetail(item); }} action={{ label: t("安装"), onClick: () => void startInstall(item) }} />)}</div>
    </section> : null}
  </>;
  return <main className={`setpage plugins${narrow ? " narrow" : ""}${leaving ? " leaving" : ""}`}>
    {narrow ? <div className="sethead"><button className="hob-icon-btn" title={inSubView ? t("返回插件") : t("返回 Hob")} aria-label={inSubView ? t("返回插件") : t("返回 Hob")} onClick={() => installing ? (clearPluginInstallProgress(installing.item.id), setInstalling(null)) : marketAppDetail ? setMarketAppDetail(null) : marketDetail ? setMarketDetail(null) : uploadApp ? cancelUploadApp() : s.pluginId ? openPlugins() : closePlugins()}><Icon name="left" size={17} /></button><span className="t">{t("插件")}</span>{!inSubView && (s.pluginPage === "market" ? plus : s.pluginPage === "installed" ? <button className="hob-icon-btn" title={t("添加自定义 MCP")} aria-label={t("添加自定义 MCP")} onClick={() => openPlugins(null, "new")}><Icon name="plus" size={18} /></button> : null)}</div> : null}
    {(!narrow || !inSubView) ? <PluginNav narrow={narrow} page={s.pluginPage} pluginId={s.pluginId} view={view} catalog={catalog} marketCount={marketTabCount} pluginUpdates={s.pluginUpdates} onSelectMarket={() => { setMarketDetail(null); setMarketAppDetail(null); setUploadApp(null); if (installing) { clearPluginInstallProgress(installing.item.id); setInstalling(null); } }} /> : null}
    <section ref={mainRef} className="setmain plugin-main">{s.pluginId ? <PluginDetail id={s.pluginId} /> : installing ? <PluginInstallView item={installing.item} progress={s.pluginInstall[installing.item.id]} host={view?.providerHost} done={installing.done} error={installing.error} onBack={() => { clearPluginInstallProgress(installing.item.id); setInstalling(null); }} onOpenPlugin={() => { const id = installing.item.id; clearPluginInstallProgress(id); setInstalling(null); openPlugins(id); }} onRetry={() => void startInstall(installing.item)} /> : uploadItem && uploadApp ? <AppMarketDetail item={uploadItem} sourceLabel={t("本地文件")} assistants={s.assistants} busy={uploadBusy} error={error || undefined} iconUrl={uploadApp.manifest.icon ? appUrl(`api/apps/staging/${encodeURIComponent(uploadApp.id)}/icon`) : undefined} onBack={cancelUploadApp} backLabel={t("取消")} onInstall={(opts) => void installUploadApp(opts)} /> : marketAppDetail ? <AppMarketDetail item={marketAppDetail} sourceLabel={sourceName({ id: marketAppDetail.source, name: marketAppDetail.sourceName })} assistants={s.assistants} busy={installBusy} error={error} onBack={() => setMarketAppDetail(null)} onInstall={(opts) => void startInstallApp(marketAppDetail, opts)} /> : marketDetail ? <PluginPreInstallDetail item={marketDetail} sourceLabel={sourceName({ id: marketDetail.source ?? "", name: marketDetail.sourceName ?? "" })} sourceSubtitle={marketDetail.sourceSubtitle} error={error} busy={installBusy} onBack={() => setMarketDetail(null)} onInstall={() => void startInstall(marketDetail)} /> : <div className="plugin-content">{landing}</div>}</section>
    {sourceDialog && <SourceDialog sources={sources} refresh={refresh} onClose={() => setSourceDialog(false)} />}
  </main>;
}
