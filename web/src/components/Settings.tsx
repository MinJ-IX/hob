// 设置整页：桌面左侧分栏导航 + 右侧内容，手机先列表再进入。
import { Select } from "./Select.tsx";
import { DesktopEnvSettings } from "./DesktopEnvSettings.tsx";
import { DialogShell } from "./DialogShell.tsx";
import { Empty } from "./Empty.tsx";
import { EmptyState } from "./EmptyState.tsx";
import { ErrorState } from "./ErrorState.tsx";
import { DelayedSkeleton } from "./Skeleton.tsx";
import { SaveMessage, useSaveMessage } from "./SaveMessage.tsx";
import { Fragment, Suspense, lazy, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useMenu } from "./use-menu.ts";
import { appUrl } from "../base-url.ts";
import type {
  AboutInfo,
  BackgroundModelCategory,
  BackgroundSettings,
  ClaudeCodeSettings,
  ClaudeCodeView,
  DesktopView,
  EmbeddingSettings,
  FeedSettings,
  ImageKeyView,
  ImageSettings,
  MemoryConfig,
  MemoryProvider,
  ModelInfo,
  ModelThinkingView,
  ModelsView,
  PluginProviderSummary,
  ProviderApi,
  ProviderImportItem,
  ProviderImportView,
  ProviderModelSetting,
  ProviderSettings,
  ProviderView,
  ProvidersView,
  ProactiveSettings,
  PushView,
  RosterEntry,
  Rule,
  SettingsFile,
  SettingsPatch,
  ThinkingLevel,
  UsageSource,
  UsageView,
} from "../../../shared/types.ts";
import {
  DEFAULT_OPENAI_SEARCH_BASE_URL,
  DEFAULT_OPENAI_SEARCH_MODEL,
  isCustomSearchProvider,
  type BuiltinSearchProviderName,
  type SearchProviderName,
  type SearchProviderSetting,
  type SearchProviderView,
  type SearchView,
} from "../../../shared/search.ts";
import type { Palette } from "../palette.ts";
import { DEFAULT_MAX_TOKENS } from "../../../shared/model-defaults.ts";
import { proactiveSettings } from "../../../shared/proactive.ts";
import { FEED_SEARCH_BUDGETS, feedSettings } from "../../../shared/feed.ts";
import {
  BACKGROUND_MODEL_CATEGORIES,
  BACKGROUND_MODEL_FALLBACK,
  backgroundSettings,
  compactionModeOf,
  configuredBackgroundModels,
  savedBackgroundModel,
} from "../../../shared/background.ts";
import type { Layout } from "../layout.ts";
import { DEFAULT_AVATAR_SERIES } from "../../../shared/avatar-series.ts";
import type { SkillImportSource, SkillImportView, SkillsView, SkillView } from "../../../shared/skills.ts";
import { Markdown } from "./Markdown.tsx";
import { Disclosure } from "./Disclosure.tsx";
import { MultiUserSection } from "./MultiUserSettings.tsx";
import { ModelParamsEditor, ThinkingLevels } from "./ModelParams.tsx";
const DesktopScreen = lazy(() => import("./DesktopView.tsx").then((module) => ({ default: module.DesktopView })) );
import { SCORE_STAGES, contextText, guessModelScores, scoreLabel, scoresOf, scoreSummary } from "../../../shared/model-note.ts";
import { t } from "../../../shared/i18n.ts";
import { provided, staff } from "../../../shared/service.ts";
import { REQUIRED_DESKTOP_VERSION } from "../../../shared/desktop-version.ts";

import { thinkingText } from "../../../shared/thinking.ts";
import { Icon, type IconName } from "../icons.tsx";
import { Avatar } from "../sprites.tsx";
import { hasConfiguredChatModel } from "../home.ts";
import { BrandIcon, brandForRef, modelBrand, providerBrand } from "../brand-icons.tsx";
import { filterModels, fitThinking, groupByProvider, isShared, modelName, SHARED_PROVIDER, thinkingLevels } from "../model-list.ts";
import { currentSubscription, pushSupportIssue } from "../push.ts";
import { fmtWhen, sendName } from "../util.ts";
import { skillOriginText } from "../skill-origin.ts";
import {
  askPrimaryToAdjustSettings,
  changePassword,
  closeSettings,
  connectPush,
  discoverModels,
  disconnectPush,
  fileUrl,
  finishFirstModelSetup,
  getState,
  loadAbout,
  loadClaude,
  saveClaude,
  loadImageKey,
  loadEmbeddingKey,
  saveEmbedding,
  testEmbedding,
  loadSearch,
  loadRules,
  loadFeedWatch,
  saveRules,
  deleteGlobalRule,
  loadUsage,
  loadSkills,
  loadSkillImports,
  importSelectedSkills,
  deleteSkill,
  rollbackGeneralSkill,
  loadDesktop,
  saveDesktop,
  testDesktop,
  saveSearch,
  testSearch,
  loadModels,
  loadModelsResult,
  loadMemory,
  loadProviders,
  loadProviderImports,
  loadPush,
  importProviders,
  MOCK,
  openFeedWatch,
  openJobs,
  openPlugins,
  removeProvider,
  removePushDevice,
  saveImage,
  saveMemoryProvider,
  saveProvider,
  saveSettings,
  sendTestPush,
  setLocale,
  setLayout,
  setPalette,
  setSection,
  openSub,
  openAvatarSeries,
  closeSub,
  avatarSeriesList,
  dismissAvatarNotice,
  testImage,
  testProviderConnection,
  useApp,
  type Theme,
  ensureFeedWatch,
} from "../store.ts";
import { PageHead, Group, PalettePicker, SaveRow, Seg, LinkRow, SetNavHead, SubBack, UpdateDot, availableVersion } from "./SettingsParts.tsx";
import { MEMORY_PROVIDER_PANELS, getMemoryProviderPanel } from "./memory/registry.ts";
import { AccountSection } from "./AccountSettings.tsx";
import { hostedPage, useHostedNews } from "../hosted.tsx";
import { AppsSettingsSection } from "./AppsSettings.tsx";
import { ChannelsSection } from "./ChannelsSettings.tsx";
import { ComputersSection } from "./ComputersSettings.tsx";
import { RemoteAccessSection } from "./RemoteAccessSettings.tsx";
import { PasswordsSection } from "./PasswordsSettings.tsx";
import { WebhooksSection } from "./WebhooksSettings.tsx";
import { StorageBackupSettingsSection } from "./StorageBackupSettings.tsx";
import { canHost, canUseOwnKeys, hasAccount } from "../account.ts";
import { AvatarPicker } from "./AvatarPicker.tsx";
import { SeriesDetail } from "./SeriesDetail.tsx";
import { SeriesDesign } from "./SeriesDesign.tsx";
import { UsageSection } from "./Usage.tsx";
import { usageRowCost } from "../usage-view.ts";
import {
  filterSettings,
  firstMatchingSetting,
  isAssistantAdjustableSection,
  isOwnKeySection,
  sectionGroups,
  sectionLabel,
  settingsEscapeAction,
} from "../settings-nav.ts";

function useSaveFeedback() {
  const [message, setMessage, clear] = useSaveMessage();
  const [pending, setPending] = useState(0);
  const latest = useRef(0);
  const save = async (patch: SettingsPatch | ((settings: SettingsFile["settings"]) => SettingsPatch)) => {
    const request = ++latest.current;
    setPending((count) => count + 1);
    clear();
    const ok = await saveSettings(patch, { quiet: true });
    setPending((count) => count - 1);
    if (!ok || request === latest.current) setMessage(ok ? t("已保存") : getState().settingsError ?? getState().notice ?? t("保存失败，请重试。"));
    return ok;
  };
  return { save, busy: pending > 0, message, clear };
}

/** toast：整页级的保存提示浮在右上角，出现和消失都不把页面内容顶下去。 */
function SaveFeedback({ message, toast = false }: { message: string | null; toast?: boolean }) {
  return message ? <SaveMessage message={message} toast={toast} /> : null;
}

export function AutoField({ id, value, placeholder, multiline, type, inputMode, autoComplete, ariaLabel, ariaLabelledBy, ariaDescribedBy, onSave, onEdit }: { id?: string; value: string; placeholder?: string; multiline?: boolean; type?: string; inputMode?: React.HTMLAttributes<HTMLInputElement>["inputMode"]; autoComplete?: string; ariaLabel?: string; ariaLabelledBy?: string; ariaDescribedBy?: string; onSave: (value: string) => Promise<boolean>; onEdit?: () => void }) {
  const [text, setText] = useState(value);
  const [busy, setBusy] = useState(false);
  useEffect(() => setText(value), [value]);
  const commit = async () => {
    if (busy || text === value) return;
    setBusy(true);
    const ok = await onSave(text);
    setBusy(false);
    if (!ok) setText(value);
  };
  const props = {
    id,
    value: text,
    placeholder,
    disabled: busy,
    "aria-label": ariaLabel,
    "aria-labelledby": ariaLabelledBy,
    "aria-describedby": ariaDescribedBy,
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      setText(e.target.value);
      onEdit?.();
    },
    onBlur: () => void commit(),
    onKeyDown: (e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        e.currentTarget.blur();
      }
    },
  };
  return <div className="field">{multiline ? <textarea {...props} rows={3} /> : <input {...props} type={type} inputMode={inputMode} autoComplete={autoComplete} />}</div>;
}

function themeItems(): { key: Theme; label: string }[] {
  return [
    { key: "system", label: t("跟随系统") },
    { key: "light", label: t("浅色") },
    { key: "dark", label: t("深色") },
  ];
}

/**
 * 配色的中文名：放在这里而不是 shared/theme.ts，页面照常用 t() 翻。
 * 顺序和 shared/theme.ts 的 PALETTE_IDS 一致。
 */
function paletteItems(): { key: Palette; label: string }[] {
  return [
    { key: "default", label: t("默认") },
    { key: "ocean", label: t("海盐") },
    { key: "forest", label: t("森林") },
    { key: "dusk", label: t("暮紫") },
    { key: "rose", label: t("玫瑰") },
  ];
}

/** 界面样式：只换桌面上的布局，和配色一样只存在这台设备的浏览器里。 */
function layoutItems(): { key: Layout; label: string }[] {
  return [
    { key: "rounded", label: t("圆角") },
    { key: "flat", label: t("平铺") },
  ];
}

function timezones(): string[] {
  const list = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.("timeZone");
  return list ?? [];
}

export interface SplitProxy {
  address: string;
  username: string;
  password: string;
  hasUsername: boolean;
  hasPassword: boolean;
}

function safeDecode(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}

/** 拆开完整代理 URL 中的地址与凭据；无效或非 http(s) 地址原样放在 address 中交由服务端校验。 */
export function splitProxyUrl(raw: string): SplitProxy {
  const trimmed = raw.trim();
  if (!trimmed) return { address: "", username: "", password: "", hasUsername: false, hasPassword: false };
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { address: trimmed, username: "", password: "", hasUsername: false, hasPassword: false };
    }
    const hasUsername = parsed.username !== "";
    const hasPassword = parsed.password !== "";
    const username = hasUsername ? safeDecode(parsed.username) : "";
    const password = hasPassword ? safeDecode(parsed.password) : "";
    parsed.username = "";
    parsed.password = "";
    const clean = parsed.pathname === "/" && !parsed.search && !parsed.hash ? parsed.origin : parsed.toString();
    return { address: clean, username, password, hasUsername, hasPassword };
  } catch {
    return { address: trimmed, username: "", password: "", hasUsername: false, hasPassword: false };
  }
}

/** 合并代理地址与可选凭据回 backend 契约字符串 `general.proxy`。 */
export function buildProxyUrl(
  address: string,
  username: string,
  password: string,
  savedProxy: string,
  clearCreds = false,
): string {
  const trimmed = address.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) return trimmed;
    const saved = splitProxyUrl(savedProxy);
    const nextUser = clearCreds ? "" : username;
    const nextPass = clearCreds ? "" : (password !== "" ? password : saved.password);
    parsed.username = nextUser;
    parsed.password = nextPass;
    const out = parsed.toString();
    return parsed.pathname === "/" && !parsed.search && !parsed.hash && !trimmed.endsWith("/")
      ? out.replace(/\/$/, "")
      : out;
  } catch {
    return trimmed;
  }
}

export function SettingsPage({ narrow, leaving }: { narrow: boolean; leaving: boolean }) {
  const s = useApp();
  const [navQuery, setNavQuery] = useState("");
  const groups = sectionGroups(s.me, s.desktop);
  const sections = groups.flatMap((group) => group.items);
  const visibleGroups = filterSettings(groups, navQuery);
  const current = s.section ?? (narrow ? null : "general");
  const updateVersion = canHost(s.me) ? availableVersion(s.update) : null;
  const news = useHostedNews();
  const desktopUpdate = s.desktop?.needsUpdate === true;
  const primary = (s.assistants ?? []).find((a) => a.primary);
  const canAskPrimary = Boolean(primary && hasConfiguredChatModel(s.settings?.settings?.models));
  // 换分栏、进出子页都从顶上看起
  const main = useRef<HTMLDivElement>(null);
  useEffect(() => {
    main.current?.scrollTo(0, 0);
  }, [current, s.sub]);
  // 筛选后右侧跟着到第一个匹配的分区；当前分区本身匹配就不动。手机列表只筛选，不跳进分区。
  useEffect(() => {
    if (!navQuery.trim() || narrow) return;
    const all = sectionGroups(s.me, s.desktop);
    const visible = filterSettings(all, navQuery);
    if (current && visible.some((group) => group.items.some((item) => item.id === current))) return;
    const first = firstMatchingSetting(all, navQuery);
    if (first && first !== current) setSection(first);
  }, [navQuery, narrow, current]);

  // Escape 逐级返回：搜索框里先清空；再退出子页；手机回到列表；最后离开设置。
  const escapeStep = () => {
    const action = settingsEscapeAction({ query: navQuery, hasSub: Boolean(s.sub), narrow, section: current });
    if (action === "clear-search") setNavQuery("");
    else if (action === "close-sub") closeSub();
    else if (action === "back-to-list") setSection(null);
    else closeSettings();
  };
  useEffect(() => {
    if (s.page !== "settings" || s.panelStack?.length) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target?.matches("input, textarea, select, [contenteditable=true]") || target?.closest("[role=dialog], .amenu")) return;
      escapeStep();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [s.page, s.panelStack?.length, s.sub, s.section, narrow, navQuery, current]);

  const searchBox = (
    <div className="setnav-search">
      <Icon name="search" size={14} className="setnav-search-ic" />
      <input
        value={navQuery}
        placeholder={t("搜索设置…")}
        aria-label={t("搜索设置…")}
        onChange={(e) => setNavQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            if (navQuery) setNavQuery("");
            else escapeStep();
          }
        }}
      />
      {navQuery ? (
        <button
          type="button"
          className="setnav-search-clear"
          title={t("清除搜索")}
          aria-label={t("清除搜索")}
          onClick={() => setNavQuery("")}
        >
          <Icon name="close" size={12} />
        </button>
      ) : null}
    </div>
  );

  const emptyState = (
    <div className="setnav-empty">
      <div className="setnav-empty-text">{t("没有匹配的设置")}</div>
      {canAskPrimary && primary ? (
        <button
          type="button"
          className="hob-btn hob-btn-sm setnav-empty-action"
          onClick={() => askPrimaryToAdjustSettings({ query: navQuery })}
        >
          <Avatar assistantId={primary.id} sprite={primary.sprite} size={18} />
          <span>{t("让{assistant}查找并调整", { assistant: sendName(primary.name) })}</span>
        </button>
      ) : null}
    </div>
  );

  if (narrow && current === null) {
    return (
      <div className={`setpage settings-page narrow${leaving ? " leaving" : ""}`}>
        <div className="sethead">
          <button type="button" className="hob-icon-btn" title={t("返回")} onClick={closeSettings}>
            <Icon name="left" size={17} />
          </button>
          <span className="t">{t("设置")}</span>
        </div>
        <div className="setbody">
          {canAskPrimary && primary && !navQuery.trim() ? (
            <div className="set-mask-banner">
              <Avatar assistantId={primary.id} sprite={primary.sprite} size={34} />
              <div className="setmain-ask-copy">
                <div className="setmain-ask-title">{t("让{assistant}调整设置", { assistant: sendName(primary.name) })}</div>
                <div className="setmain-ask-desc">{t("直接说明要改的内容")}</div>
              </div>
              <button
                type="button"
                className="hob-btn hob-btn-primary hob-btn-sm setmain-ask-btn"
                onClick={() => askPrimaryToAdjustSettings({ section: null })}
              >
                {t("去调整")}
              </button>
            </div>
          ) : null}
          <div className="set-msearch">{searchBox}</div>
          {visibleGroups.length ? visibleGroups.map((group) => (
            <section className="set-mgroup" key={group.id}>
              <div className="set-mgroup-title">{group.label}</div>
              <div className="set-mgroup-card">
                {group.items.map((item) => (
                  <button type="button" className="setitem" key={item.id} onClick={() => setSection(item.id)}>
                    <Icon name={item.icon} size={16} className="setitem-ic" />
                    <span className="setitem-label">
                      {item.label}
                      {item.id === "desktop" && desktopUpdate ? <UpdateDot label={t("云桌面需要更新")} /> : null}
                      {item.id === "support" && news ? <UpdateDot label={news} /> : null}
                      {item.id === "about" && (updateVersion || desktopUpdate) ? <UpdateDot label={desktopUpdate && !updateVersion ? t("云桌面需要更新") : undefined} version={updateVersion ?? undefined} /> : null}
                    </span>
                    <Icon name="chev" size={15} className="setitem-chev" />
                  </button>
                ))}
              </div>
            </section>
          )) : emptyState}
        </div>
      </div>
    );
  }

  return (
    <div className={`setpage settings-page${narrow ? " narrow" : ""}${leaving ? " leaving" : ""}`}>
      {narrow ? (
        <div className="sethead">
          <button type="button" className="hob-icon-btn" title={t("返回")} onClick={s.sub ? closeSub : () => setSection(null)}>
            <Icon name="left" size={17} />
          </button>
          <span className="t">{s.sub?.title ?? sections.find((item) => item.id === current)?.label ?? t("设置")}</span>
        </div>
      ) : (
        <nav className="setnav" aria-label={t("设置")}>
          <SetNavHead title={t("设置")} onBack={closeSettings} />
          <div className="setnav-search-wrap">{searchBox}</div>
          <div className="setnav-scroll">
            {visibleGroups.length ? visibleGroups.map((group) => (
              <div className="setnav-group" key={group.id}>
                <div className="setnav-group-title">{group.label}</div>
                <div className="setnav-group-list">
                  {group.items.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className={`navrow${current === item.id ? " sel" : ""}`}
                      aria-current={current === item.id ? "page" : undefined}
                      onClick={() => setSection(item.id)}
                    >
                      <Icon name={item.icon} size={16} className="navrow-ic" />
                      <span className="navrow-label">
                        {item.label}
                        {item.id === "desktop" && desktopUpdate ? <UpdateDot label={t("云桌面需要更新")} /> : null}
                        {item.id === "support" && news ? <UpdateDot label={news} /> : null}
                        {item.id === "about" && (updateVersion || desktopUpdate) ? <UpdateDot label={desktopUpdate && !updateVersion ? t("云桌面需要更新") : undefined} version={updateVersion ?? undefined} /> : null}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )) : emptyState}
          </div>
        </nav>
      )}
      <div className="setmain" ref={main}>
        {!narrow && !s.sub && canAskPrimary && primary && current !== "account" && current !== "multi-user" && current !== "support" && (canUseOwnKeys(s.me) || !isOwnKeySection(current)) ? (
          <div className="setmain-ask">
            <Avatar assistantId={primary.id} sprite={primary.sprite} size={36} />
            <div className="setmain-ask-copy">
              <div className="setmain-ask-title">
                {isAssistantAdjustableSection(current)
                  ? t("让{assistant}帮你调整「{section}」", { assistant: sendName(primary.name), section: sections.find((item) => item.id === current)?.label ?? sectionLabel(current) })
                  : t("让{assistant}帮你调整设置", { assistant: sendName(primary.name) })}
              </div>
              <div className="setmain-ask-desc">{t("直接说明想要的效果，免去逐项翻找")}</div>
            </div>
            <button
              type="button"
              className="hob-btn hob-btn-primary setmain-ask-btn"
              onClick={() => askPrimaryToAdjustSettings({ section: current })}
            >
              {t("去对话调整")}
            </button>
          </div>
        ) : null}
        {current === "account" ? (
          <AccountSection />
        ) : current === "multi-user" ? (
          <MultiUserSection />
        ) : current === "support" && hostedPage ? (
          <hostedPage.Section />
        ) : current === "rules" ? (
          <RulesSection />
        ) : current === "passwords" ? (
          <PasswordsSection />
        ) : current === "channels" ? (
          <ChannelsSection />
        ) : current === "remote-access" && !hasAccount(s.me) ? (
          <RemoteAccessSection />
        ) : current === "computers" ? (
          <ComputersSection />
        ) : current === "appearance" ? (
          <AppearanceSection />
        ) : current === "providers" ? (
          <ProvidersSection />
        ) : current === "models" ? (
          <ModelsSection />
        ) : current === "memory" ? (
          <MemorySection />
        ) : current === "image" ? (
          <ImageSection />
        ) : current === "knowledge" ? (
          <KnowledgeSection />
        ) : current === "search" ? (
          <SearchSection />
        ) : current === "skills" ? (
          <SkillsSection />
        ) : current === "desktop" ? (
          <DesktopSection />
        ) : current === "apps" ? (
          <AppsSettingsSection />
        ) : current === "work" ? (
          <WorkSection />
        ) : current === "webhooks" ? (
          <WebhooksSection />
        ) : current === "storage" ? (
          <StorageBackupSettingsSection />
        ) : current === "usage" ? (
          <UsageSection />
        ) : current === "background" ? (
          <BackgroundSection />
        ) : current === "push" ? (
          <PushSection />
        ) : current === "about" ? (
          <AboutSection />
        ) : (
          <GeneralSection />
        )}
      </div>
    </div>
  );
}

function RulesSection() {
  const { rules, error, busy } = useApp().globalRules;
  useEffect(() => { void loadRules(); }, []);

  const change = (next: { id?: string; text: string }[]) => saveRules(next);
  return <>
    <PageHead title={t("全局规则")} desc={t("所有助手和任务都遵守的规则。每条写明处理方式，以及需要事先确认的情况。每个助手自己的规则在其档案中修改。")} />
    {error && rules !== null ? <div className="badline" role="status">{error}</div> : null}
    {rules === null ? (error ? <ErrorState title={t("全局规则加载失败")} error={error} onRetry={() => void loadRules()} /> : <DelayedSkeleton kind="list" />) :
      <Group>
        <div className="group-card settings-card rules-card">
          {rules.map((rule) => <GlobalRuleRow key={rule.id} rule={rule} busy={busy} onSave={(text) => change(rules.map((item) => item.id === rule.id ? { ...item, text } : item))} onDelete={() => void deleteGlobalRule(rule.id)} />)}
          <RuleAdd busy={busy} onAdd={(text) => change([...rules, { text }])} />
        </div>
      </Group>}
  </>;
}

function GlobalRuleRow({ rule, busy, onSave, onDelete }: { rule: Rule; busy: boolean; onSave: (text: string) => Promise<boolean>; onDelete: () => void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(rule.text);
  const cancel = useRef(false);
  const commit = () => {
    if (cancel.current) { cancel.current = false; return; }
    const value = text.trim();
    if (!value || value === rule.text) { setEditing(false); return; }
    void onSave(value).then((ok) => { if (ok) setEditing(false); });
  };
  const age = Date.now() - Date.parse(rule.changedAt);
  return <div className="rule">
    {editing ? <input className="rule-input" aria-label={t("编辑规则")} autoFocus maxLength={1000} value={text} disabled={busy} onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => {
      if (e.key === "Enter") e.currentTarget.blur();
      if (e.key === "Escape") { cancel.current = true; setText(rule.text); setEditing(false); }
    }} /> : <button className="rule-text" title={t("编辑规则")} disabled={busy} onClick={() => { cancel.current = false; setText(rule.text); setEditing(true); }}>{rule.text}</button>}
    <span className="v">{age >= 0 && age < 86400000 ? <span className="rule-recent">{t("最近修改")}</span> : null}<button className="del" aria-label={t("删除规则：{rule}", { rule: rule.text })} title={t("删除这条规则")} disabled={busy} onClick={onDelete}><Icon name="close" size={13} /></button></span>
  </div>;
}

function RuleAdd({ busy, onAdd }: { busy: boolean; onAdd: (text: string) => Promise<boolean> }) {
  const [text, setText] = useState("");
  return <form className="rule-add-form" onSubmit={(e) => { e.preventDefault(); const value = text.trim(); if (value && !busy) void onAdd(value).then((ok) => { if (ok) setText(""); }); }}>
    <input className="rule-input" aria-label={t("添加规则")} placeholder={t("＋ 添加规则")} maxLength={1000} value={text} disabled={busy} onChange={(e) => setText(e.target.value)} />
    <button className="hob-btn" type="submit" disabled={busy || !text.trim()}>{t("添加")}</button>
  </form>;
}

function DesktopSection() {
  const s = useApp();
  const [view, setView] = useState<DesktopView | null>(null);
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [enabled, setEnabled] = useState(false);
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [testCapabilities, setTestCapabilities] = useState<string[] | undefined>(undefined);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [showDesktop, setShowDesktop] = useState(false);
  /** 服务器给每个人开云桌面时，主人还可以改连自己部署的那个 */
  const [connectOwn, setConnectOwn] = useState(false);

  useEffect(() => {
    if (showDesktop) return;
    void loadDesktop()
      .then((v) => {
        setView(v);
        setUrl(v.url);
        setEnabled(v.enabled);
        if (!v.enabled) {
          setTestCapabilities(undefined);
        }
      })
      .catch((e: Error) => setMessage({ ok: false, text: t("无法读取云桌面配置：{error}", { error: e.message }) }));
  }, [s.settingsTick, showDesktop]);

  const deployed = view?.deployed ?? false;
  const managed = view?.managed;
  /** 开关是本地草稿，点保存才生效；提醒一句，免得以为已经启用 */
  const enabledPending = view !== null && enabled !== view.enabled;

  async function save() {
    if (!view) return;
    setBusy(true);
    setMessage(null);
    try {
      const v = await saveDesktop({ revision: view.revision, url, enabled: enabled || !!managed, ...(token ? { token } : {}) });
      const connChanged = v.enabled !== view.enabled || v.url !== view.url || Boolean(token);
      setView(v);
      setToken("");
      if (connChanged || !v.enabled) {
        setTestCapabilities(undefined);
        setTest(null);
      }
      setMessage({ ok: true, text: t("已保存") });
    } catch (e) {
      setMessage({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  }

  async function testConnection() {
    setBusy(true);
    setTest(null);
    try {
      const result = await testDesktop();
      if (!result.ok) {
        setTestCapabilities(undefined);
        setTest({ ok: false, text: result.error });
        return;
      }
      const profiles = result.health.screens.filter((item) => item.browserRunning).map((item) => item.id).join(t("、"));
      const caps = result.health.capabilities ?? [];
      setTestCapabilities(caps);
      setView((current) => current ? {
        ...current,
        ...(result.health.version ? { version: result.health.version } : { version: undefined }),
        ...(result.health.needsUpdate !== undefined ? { needsUpdate: result.health.needsUpdate } : {}),
      } : current);
      const multiReady = ["screen-delete", "screen-isolation", "screen-ephemeral"].every((cap) => caps.includes(cap));
      const multi = multiReady
        ? (typeof result.health.maxScreens === "number"
          ? t("支持多屏幕（最多 {max} 块）", { max: result.health.maxScreens })
          : t("支持多屏幕"))
        : t("不支持多屏幕（请升级云桌面镜像）");
      setTest({ ok: true, text: t("已连接 · {width}×{height} · 浏览器：{profiles} · {multi}", { width: result.health.display.width, height: result.health.display.height, profiles: profiles || t("无"), multi }) });
    } catch (e) {
      setTestCapabilities(undefined);
      setTest({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  }

  /** 服务器给开的只有一个开关，点了就生效 */
  async function toggleManaged() {
    if (!view) return;
    setBusy(true);
    setMessage(null);
    try {
      await saveDesktop({ revision: view.revision, url: "", enabled: !view.enabled });
      const next = await loadDesktop();
      setView(next);
      setEnabled(next.enabled);
    } catch (e) {
      setMessage({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  }

  const statusLine = test ? <span className={test.ok ? "okline" : "badline"} style={test.ok ? undefined : { color: "var(--danger)" }} role="status">{test.text}</span> : null;

  return (
    <>
      <PageHead title={t("云桌面")} desc={managed ? t("专属的云端电脑桌面。助手可在其中使用浏览器和软件，操作过程可随时查看，也可接管操作。") : t("云桌面需要单独部署。登录 Hob 的用户可以观看和接管桌面。")} />
      {managed ? (
        <Group>
          <div className="lbl">{t("启用")}</div>
          <div className="ctl">
            <button className={`tog${view.enabled ? "" : " off"}`} aria-label={t("启用云桌面")} aria-pressed={view.enabled} disabled={busy || !managed.allowed} onClick={() => void toggleManaged()} />
            <span className="note" role="status">{managedDesktopText(view)}</span>
            <span className="sp" />
            <button className="hob-btn hob-btn-primary" disabled={busy || !view.enabled} onClick={() => setShowDesktop(true)}>{t("打开桌面")}</button>
          </div>
          {managed.reason ? <div className="note">{t("上次停止原因：{reason}", { reason: managed.reason })}</div> : null}
          {message && !message.ok ? <div className="badline" role="alert">{message.text}</div> : null}
          <div className="note">{t("约半小时没有使用后停止，文件和登录状态会保留，占用计入存储空间。已安装的软件在下次启动时自动恢复，软件较多时需要等待；这些软件仅限桌面内使用，助手执行命令的环境中不可用。")}</div>
          {canHost(s.me) ? <div className="note"><button type="button" className="link" aria-expanded={connectOwn} onClick={() => setConnectOwn(!connectOwn)}>{t("使用自行部署的云桌面")}</button></div> : null}
          {connectOwn ? <div className="note">{t("仅对当前账号生效。填写地址和令牌并保存后，改用该云桌面；清空地址并保存可恢复默认。")}</div> : null}
        </Group>
      ) : null}
      {managed && !connectOwn ? null : deployed ? (
        <Group>
          <div className="note">{t("由部署配置（compose 的 desktop 服务）")}</div>
          <div className="formcard">
            <div className="lbl sub">{t("地址")}</div>
            <div className="sline mono">{view?.url || t("未配置")}</div>
            <div className="lbl sub">{t("令牌")}</div>
            <div className="sline">{view?.tokenConfigured ? t("已设置") : t("未设置")}</div>
            <div className="lbl sub">{t("启用")}</div>
            <div className="sline">{view?.enabled ? t("已启用") : t("未启用")}</div>
            <div className="ctl">
              <button className="hob-btn" disabled={busy || !view} onClick={() => void testConnection()}>{t("测试连接")}</button>
              <button className="hob-btn" disabled={!view?.enabled} onClick={() => setShowDesktop(true)}>{t("打开桌面")}</button>
              {statusLine}
            </div>
          </div>
        </Group>
      ) : (
        <>
          {managed ? null : <Group>
            <div className="lbl">{t("启用")}</div>
            <div className="ctl">
              <button className={`tog${enabled ? "" : " off"}`} aria-label={t("启用云桌面")} aria-pressed={enabled} disabled={!view} onClick={() => { setEnabled(!enabled); setMessage((cur) => (cur && !cur.ok ? null : cur)); }} />
              <span className="note">
                {(enabled ? t("已启用。登录 Hob 的用户可以观看桌面，接管后可以操作。") : t("未启用。界面不打开桌面，任务也不能使用桌面。")) + (enabledPending ? t("（保存后生效）") : "")}
              </span>
            </div>
          </Group>}
          <Group>
            <div className="lbl">{t("连接")}</div>
            <div className="formcard">
              <div className="lbl">{t("地址")}</div>
              <div className="field">
                <input value={url} disabled={!view || busy} onChange={(e) => { setUrl(e.target.value); setMessage((cur) => (cur && !cur.ok ? null : cur)); }} placeholder={t("如 http://127.0.0.1:6080")} />
              </div>
              <div className="lbl">{t("令牌")}</div>
              <div className="field">
                <input type="password" value={token} disabled={!view || busy} onChange={(e) => { setToken(e.target.value); setMessage((cur) => (cur && !cur.ok ? null : cur)); }} placeholder={view?.tokenConfigured && !managed ? t("已保存，留空不变") : t("云桌面的访问令牌")} />
              </div>
              <div className="sfoot">
                <button className="hob-btn" disabled={busy || !view || !!managed} onClick={() => void testConnection()}>{t("测试连接")}</button>
                <button className="hob-btn" disabled={!view?.enabled || !!managed} onClick={() => setShowDesktop(true)}>{t("打开桌面")}</button>
                {statusLine}
                {message ? <span className={message.ok ? "okline" : "badline"} role="status">{message.text}</span> : null}
                <span className="sp" />
                <button className="hob-btn hob-btn-primary" disabled={busy || !view} onClick={() => void save()}>{t("保存")}</button>
              </div>
            </div>
            <div className="note">{t("部署说明见")} <a href="https://github.com/FFatTiger/hob#云桌面" target="_blank" rel="noreferrer">{t("云桌面文档")}</a>{t("。测试连接会检查地址、令牌和云桌面是否可用。")}</div>
          </Group>
        </>
      )}
      <DesktopVersionStatus view={view} />
      {canHost(s.me) ? <DesktopEnvSettings
        view={view}
        testCapabilities={view?.enabled ? testCapabilities : undefined}
        onViewRevision={(nextRevision, nextPresets) =>
          setView((cur) => (cur ? { ...cur, revision: nextRevision, proxyPresets: nextPresets } : cur))
        }
      /> : null}
      {showDesktop ? <Suspense fallback={null}><DesktopScreen initialScreen="hob" takeOver onClose={() => setShowDesktop(false)} /></Suspense> : null}
    </>
  );
}

function managedDesktopText({ enabled, managed }: DesktopView): string {
  if (!managed?.allowed) return t("当前账号无法使用云桌面。");
  if (!enabled) return t("已关闭，助手无法使用云桌面。桌面中的数据会保留。");
  if (managed.starting) return t("正在启动，需要几秒。");
  if (managed.open) return t("正在运行。");
  if (managed.used !== undefined && managed.max !== undefined && managed.used >= managed.max) return t("未运行。云桌面名额已满，可能需要等待。");
  return t("未运行。打开桌面或助手使用时自动启动，需要几秒。");
}

export function DesktopVersionStatus({ view }: { view: DesktopView | null }) {
  if (!view || (!view.version && view.needsUpdate === undefined)) return null;
  const current = view.version ?? t("版本未知");
  return (
    <Group>
      <div className="formcard desktop-version-card">
        <div className="lbl sub">{t("云桌面镜像版本")}</div>
        <div className="sline mono">{current}</div>
        {view.needsUpdate ? (
          <div className="desktop-update-note" role="status">
            <div className="badline">{t("当前版本 {current}，需要 {required}。", { current, required: REQUIRED_DESKTOP_VERSION })}</div>
            <div className="note">{t("Hob 不能替你更新，请在部署云桌面的那台机器上执行：")}</div>
            <code>docker compose pull desktop &amp;&amp; docker compose up -d desktop</code>
            <div className="note">{t("如果使用单独 docker run 部署，请拉取 ghcr.io/ffattiger/hob-desktop:latest（或对应版本标签），按原来的参数重建容器；数据卷里的登录状态和文件不会丢。")}</div>
          </div>
        ) : (
          <div className="note">{t("云桌面镜像已是最新版本。")}</div>
        )}
      </div>
    </Group>
  );
}

function AppearanceSection() {
  const s = useApp();
  const themes = themeItems();
  const feedback = useSaveFeedback();
  const ids = useId();
  const themeLabelId = `${ids}-theme`;
  const paletteLabelId = `${ids}-palette`;
  const layoutLabelId = `${ids}-layout`;
  const localeLabelId = `${ids}-locale`;
  if (s.sub?.kind === "avatarSeriesDesign") return <SeriesDesign id="new" />;
  if (s.sub?.kind === "avatarSeries") {
    // 自己设计的还在设计中：进去接着做；别的是详情页（不认识的 id 也走详情页，那里会说找不到）
    const sub = s.sub;
    const target = s.avatarGen.series.find((item) => item.id === sub.id);
    return target?.design?.status === "draft" ? <SeriesDesign id={target.id} /> : <SeriesDetail id={sub.id} />;
  }
  // 选中的那一张：点画风卡才换过去；已经是这一套就什么都不存
  const pickSeries = (id: string) => {
    if (id === s.settings.settings.general.avatarSeries) return;
    void feedback.save({ general: { avatarSeries: id } });
  };
  return (
    <>
      <PageHead title={t("外观")} desc={t("主题、配色、界面样式、界面语言和头像。")} />
      <Group>
        <div className="lbl" id={themeLabelId}>{t("主题")}</div>
        <Seg items={themes} value={s.theme} ariaLabelledBy={themeLabelId} onChange={(theme) => void feedback.save({ general: { theme } })} />
        <SaveFeedback message={feedback.message} />
      </Group>

      <Group>
        <div className="lbl" id={paletteLabelId}>{t("配色")}</div>
        <PalettePicker
          items={paletteItems()}
          value={s.palette}
          ariaLabelledBy={paletteLabelId}
          dark={s.theme === "dark" || (s.theme === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches)}
          onChange={setPalette}
        />
        <div className="note">{t("深色和浅色各有一套颜色，配色不影响深浅；选了只存在这台设备的浏览器里，不跟着账号同步。")}</div>
      </Group>

      <Group>
        <div className="lbl" id={layoutLabelId}>{t("界面样式")}</div>
        <Seg items={layoutItems()} value={s.layout} ariaLabelledBy={layoutLabelId} onChange={setLayout} />
        <div className="note">{t("只影响电脑上的布局，手机不变；和配色一样只存在这台设备的浏览器里。")}</div>
      </Group>

      <Group>
        <div className="lbl" id={localeLabelId}>{t("界面语言")}</div>
        <Seg items={[{ key: "zh-CN", label: t("中文") }, { key: "en", label: "English" }]} value={s.locale} ariaLabelledBy={localeLabelId} onChange={(locale) => setLocale(locale)} />
        <SaveFeedback message={feedback.message} />
      </Group>

      <Group>
        <div className="lbl">{t("头像")}</div>
        <AvatarPicker
          items={avatarSeriesList()}
          value={s.settings.settings.general.avatarSeries ?? DEFAULT_AVATAR_SERIES}
          assistants={s.assistants}
          onPick={pickSeries}
          onOpen={openAvatarSeries}
          onDesign={() => openAvatarSeries("new")}
          errors={s.avatarGen.seriesErrors}
        />
        <SaveFeedback message={feedback.message} />
        {s.avatarGen.notice ? (
          <div className="note series-notice" role="status">
            <span>{s.avatarGen.notice}</span>
            <button type="button" className="link" onClick={() => void dismissAvatarNotice()}>{t("知道了")}</button>
          </div>
        ) : null}
      </Group>
    </>
  );
}

function GeneralSection() {
  const s = useApp();
  const fieldIds = useId();
  const about = s.settings.settings.general.aboutYou;
  const feedback = useSaveFeedback();
  const timezoneFeedback = useSaveFeedback();
  const proxyFeedback = useSaveFeedback();
  const aboutFeedback = useSaveFeedback();
  const proxyValue = s.settings.settings.general.proxy;
  const noProxyValue = s.settings.settings.general.noProxy;
  const savedProxy = splitProxyUrl(proxyValue);
  const [proxyAddress, setProxyAddress] = useState(savedProxy.address);
  const [proxyUser, setProxyUser] = useState(savedProxy.username);
  const [proxyPass, setProxyPass] = useState("");
  const [showProxyPass, setShowProxyPass] = useState(false);
  const [clearProxyCreds, setClearProxyCreds] = useState(false);
  useEffect(() => {
    const parsed = splitProxyUrl(proxyValue);
    setProxyAddress(parsed.address);
    setProxyUser(parsed.username);
    setProxyPass("");
    setShowProxyPass(false);
    setClearProxyCreds(false);
  }, [proxyValue]);

  const hasSavedCreds = savedProxy.hasUsername || savedProxy.hasPassword;
  const baselineProxyUrl = buildProxyUrl(savedProxy.address, savedProxy.username, "", proxyValue, false);
  const nextProxyUrl = buildProxyUrl(proxyAddress, proxyUser, proxyPass, proxyValue, clearProxyCreds);
  const proxyDirty = nextProxyUrl !== baselineProxyUrl || (clearProxyCreds && hasSavedCreds);

  const applyPastedProxy = (raw: string): boolean => {
    const parsed = splitProxyUrl(raw);
    if (!parsed.hasUsername && !parsed.hasPassword) return false;
    setProxyAddress(parsed.address);
    setProxyUser(parsed.username);
    setProxyPass(parsed.password);
    setShowProxyPass(false);
    setClearProxyCreds(false);
    proxyFeedback.clear();
    return true;
  };

  const resetProxyDraft = () => {
    const parsed = splitProxyUrl(proxyValue);
    setProxyAddress(parsed.address);
    setProxyUser(parsed.username);
    setProxyPass("");
    setShowProxyPass(false);
    setClearProxyCreds(false);
    proxyFeedback.clear();
  };

  const saveProxy = async () => {
    if (!proxyDirty) return true;
    const ok = await proxyFeedback.save({ general: { proxy: nextProxyUrl } });
    if (ok) {
      setProxyPass("");
      setShowProxyPass(false);
      setClearProxyCreds(false);
    }
    return ok;
  };
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [notice]);

  return (
    <>
      <PageHead title={t("通用设置")} desc={!canHost(s.me) ? t("时区、个人信息。") : hasAccount(s.me) ? t("时区、网络代理、个人信息。") : t("时区、网络代理、个人信息、登录密码。")} />

      <Group>
        <div className="lbl">{t("时区")}</div>
        <TimezoneField value={s.settings.settings.general.timezone} onEdit={timezoneFeedback.clear} onSave={(timezone) => timezoneFeedback.save({ general: { timezone } })} />
        <SaveFeedback message={timezoneFeedback.message} />
        <div className="note">{t("助手的当前时间和定时任务均以此时区为准。")}</div>
      </Group>

      {canHost(s.me) ? <Group>
        <div className="lbl">{t("网络代理")}</div>
        <form
          className="formcard proxy-card"
          onSubmit={(e) => {
            e.preventDefault();
            void saveProxy();
          }}
        >
          <label className="lbl sub" htmlFor="proxy-address">{t("代理地址")}</label>
          <div className="field">
            <input
              id="proxy-address"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              value={proxyAddress}
              placeholder={t("如 http://127.0.0.1:7890")}
              disabled={proxyFeedback.busy}
              onPaste={(e) => {
                const text = e.clipboardData.getData("text");
                if (applyPastedProxy(text)) e.preventDefault();
              }}
              onChange={(e) => {
                const next = e.target.value;
                if (applyPastedProxy(next)) return;
                setProxyAddress(next);
                proxyFeedback.clear();
              }}
            />
          </div>
          <div className="desk-grid proxy-cred-grid">
            <div className="desk-field">
              <label className="lbl sub" htmlFor="proxy-username">{t("代理用户名（选填）")}</label>
              <div className="field">
                <input
                  id="proxy-username"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  value={clearProxyCreds ? "" : proxyUser}
                  placeholder={t("代理用户名")}
                  disabled={proxyFeedback.busy || clearProxyCreds}
                  onChange={(e) => {
                    setProxyUser(e.target.value);
                    setClearProxyCreds(false);
                    proxyFeedback.clear();
                  }}
                />
              </div>
            </div>
            <div className="desk-field">
              <div className="proxy-pass-head">
                <label className="lbl sub" htmlFor="proxy-password">{t("代理密码（选填）")}</label>
                {hasSavedCreds ? (
                  <button
                    type="button"
                    className="aac-clear-btn proxy-clear-creds"
                    disabled={proxyFeedback.busy}
                    onClick={() => {
                      setClearProxyCreds((cur) => {
                        const next = !cur;
                        if (next) {
                          setProxyPass("");
                          setShowProxyPass(false);
                        }
                        return next;
                      });
                      proxyFeedback.clear();
                    }}
                  >
                    {clearProxyCreds ? t("取消清除凭据") : t("清除已存凭据")}
                  </button>
                ) : null}
              </div>
              <div
                className="field proxy-pass-field"
                onBlur={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setShowProxyPass(false);
                }}
              >
                <input
                  id="proxy-password"
                  type={showProxyPass && proxyPass ? "text" : "password"}
                  autoComplete="new-password"
                  value={proxyPass}
                  placeholder={clearProxyCreds ? t("保存后将清除已存的代理用户名和密码。") : savedProxy.hasPassword ? t("已保存，留空不变") : t("代理密码")}
                  disabled={proxyFeedback.busy || clearProxyCreds}
                  onChange={(e) => {
                    const next = e.target.value;
                    setProxyPass(next);
                    if (!next) setShowProxyPass(false);
                    setClearProxyCreds(false);
                    proxyFeedback.clear();
                  }}
                />
                {proxyPass && !clearProxyCreds ? (
                  <button
                    type="button"
                    className="qfill-toggle"
                    aria-label={showProxyPass ? t("隐藏密码") : t("显示密码")}
                    title={showProxyPass ? t("隐藏密码") : t("显示密码")}
                    aria-pressed={showProxyPass}
                    disabled={proxyFeedback.busy}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => setShowProxyPass((v) => !v)}
                  >
                    <Icon name={showProxyPass ? "eyeoff" : "eye"} size={15} />
                  </button>
                ) : null}
              </div>
            </div>
          </div>
          {clearProxyCreds ? (
            <div className="note" role="status">{t("保存后将清除已存的代理用户名和密码。")}</div>
          ) : (
            <div className="note">{t("粘贴带账号密码的完整代理地址会自动拆分；已保存的密码不会回显。")}</div>
          )}
          <SaveRow
            saved={proxyFeedback.message === t("已保存") && !proxyDirty}
            error={proxyFeedback.message && proxyFeedback.message !== t("已保存") ? proxyFeedback.message : null}
          >
            {proxyDirty ? (
              <button type="button" className="hob-btn" disabled={proxyFeedback.busy} onClick={resetProxyDraft}>
                {t("取消")}
              </button>
            ) : null}
            <button type="submit" className="hob-btn hob-btn-primary" disabled={proxyFeedback.busy || !proxyDirty}>
              {proxyFeedback.busy ? t("正在保存…") : t("保存")}
            </button>
          </SaveRow>
        </form>
        <label className="lbl sub" htmlFor={`${fieldIds}-no-proxy`}>{t("不走代理的地址")}</label>
        <AutoField id={`${fieldIds}-no-proxy`} value={noProxyValue} placeholder={t("如 localhost,127.0.0.1,::1")} onEdit={feedback.clear} onSave={(noProxy) => feedback.save({ general: { noProxy } })} />
        <SaveFeedback message={feedback.message} />
        <div className="note">{t("填了以后，Hob 连接模型、插件、网页搜索，以及助手运行的命令，都通过这个代理。")}</div>
      </Group> : null}

      <Group>
        <div className="lbl">{t("个人信息")}</div>
        <label className="lbl sub" htmlFor={`${fieldIds}-about-name`}>{t("称呼")}</label>
        <AutoField id={`${fieldIds}-about-name`} placeholder={t("例如「王先生」")} value={about.name} onEdit={aboutFeedback.clear} onSave={(name) => aboutFeedback.save({ general: { aboutYou: { name: name.trim() } } })} />
        <label className="lbl sub" htmlFor={`${fieldIds}-about-lang`}>{t("语言")}</label>
        <AutoField id={`${fieldIds}-about-lang`} placeholder={t("例如「中文」")} value={about.language} onEdit={aboutFeedback.clear} onSave={(language) => aboutFeedback.save({ general: { aboutYou: { language: language.trim() } } })} />
        <label className="lbl sub" htmlFor={`${fieldIds}-about-notes`}>{t("其他")}</label>
        <AutoField id={`${fieldIds}-about-notes`} multiline placeholder={t("如「不要看融资新闻」")} value={about.notes} onEdit={aboutFeedback.clear} onSave={(notes) => aboutFeedback.save({ general: { aboutYou: { notes } } })} />
        <SaveFeedback message={aboutFeedback.message} />
        <div className="note">{t("所有助手均会参考以上信息；未填写的项不使用。")}</div>
      </Group>

      {/* 多用户时密码在设置 → 账号里 */}
      {hasAccount(s.me) ? null : <Group>
        <div className="formcard">
          <PasswordSection onDone={setNotice} />
          {notice ? <div className="note okline" role="status">{notice}</div> : null}
        </div>
      </Group>}
    </>
  );
}

function TimezoneField({ value, onSave, onEdit }: { value: string; onSave: (zone: string) => Promise<boolean>; onEdit?: () => void }) {
  const all = timezones();
  const listId = useId();
  const [query, setQuery] = useState(value);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [error, setError] = useState<string | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const composingRef = useRef(false);

  useEffect(() => setQuery(value), [value]);
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (!wrap.current?.contains(event.target as Node)) {
        setOpen(false);
        setActiveIndex(-1);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const matches = all.filter((zone) => zone.toLowerCase().includes(query.trim().toLowerCase())).slice(0, 40);
  const visible = open && matches.length > 0;

  useEffect(() => {
    if (!visible || activeIndex < 0) return;
    listRef.current?.querySelectorAll<HTMLElement>('[role="option"]')[activeIndex]?.scrollIntoView?.({ block: "nearest" });
  }, [visible, activeIndex]);

  const closeList = () => {
    setOpen(false);
    setActiveIndex(-1);
  };

  const commit = (zone: string) => {
    closeList();
    setError(null);
    setQuery(zone);
    if (zone !== value) void onSave(zone).then((ok) => { if (!ok) setQuery(value); });
  };

  return (
    <div className="tz" ref={wrap}>
      <label className="field">
        <input
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={visible}
          aria-controls={visible ? listId : undefined}
          aria-activedescendant={visible && activeIndex >= 0 && matches[activeIndex] ? `${listId}-opt-${activeIndex}` : undefined}
          value={query}
          placeholder={t("搜索时区，如 Berlin")}
          onCompositionStart={() => { composingRef.current = true; }}
          onCompositionEnd={() => { composingRef.current = false; }}
          onFocus={() => setOpen(true)}
          onKeyDown={(e) => {
            if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "ArrowDown") {
              if (!matches.length) return;
              e.preventDefault();
              if (!open) {
                setOpen(true);
                setActiveIndex(0);
              } else {
                setActiveIndex((cur) => (cur + 1) % matches.length);
              }
              return;
            }
            if (e.key === "ArrowUp") {
              if (!matches.length) return;
              e.preventDefault();
              if (!open) {
                setOpen(true);
                setActiveIndex(matches.length - 1);
              } else {
                setActiveIndex((cur) => (cur <= 0 ? matches.length - 1 : cur - 1));
              }
              return;
            }
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              closeList();
              setQuery(value);
              setError(null);
              return;
            }
            if (e.key === "Tab") {
              if (open) closeList();
              return;
            }
            if (e.key === "Enter") {
              e.preventDefault();
              const trimmed = query.trim();
              const trimmedLower = trimmed.toLowerCase();
              const picked =
                visible && activeIndex >= 0 && matches[activeIndex]
                  ? matches[activeIndex]!
                  : matches.find((zone) => zone.toLowerCase() === trimmedLower)
                    ?? (visible && matches.length === 1 ? matches[0]! : null)
                    ?? (all.includes(trimmed) ? trimmed : null);
              if (picked) {
                commit(picked);
              } else {
                closeList();
                setQuery(value);
                setError(t("时区无效，请从列表中选择。"));
              }
            }
          }}
          onChange={(e) => {
            setQuery(e.target.value);
            setActiveIndex(-1);
            setError(null);
            onEdit?.();
            setOpen(true);
          }}
          onBlur={() => {
            closeList();
            if (query.trim() !== value) {
              if (all.includes(query.trim())) commit(query.trim());
              else { setQuery(value); setError(t("时区无效，请从列表中选择。")); }
            }
          }}
        />
      </label>
      {error ? <div className="badline" role="status">{error}</div> : null}
      {visible ? (
        <div id={listId} ref={listRef} className="tzlist" role="listbox" aria-label={t("时区")}>
          {matches.map((zone, index) => (
            <button
              key={zone}
              id={`${listId}-opt-${index}`}
              type="button"
              role="option"
              tabIndex={-1}
              aria-selected={zone === value}
              className={`${zone === value ? "sel" : ""}${index === activeIndex ? " active" : ""}`.trim()}
              onMouseEnter={() => setActiveIndex(index)}
              onMouseDown={(e) => { e.preventDefault(); commit(zone); }}
            >
              {zone}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function PasswordSection({ onDone }: { onDone: (text: string) => void }) {
  const [old, setOld] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [oldError, setOldError] = useState<string | null>(null);
  const [nextError, setNextError] = useState<string | null>(null);
  const [againError, setAgainError] = useState<string | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  const oldRef = useRef<HTMLInputElement>(null);
  const nextRef = useRef<HTMLInputElement>(null);
  const againRef = useRef<HTMLInputElement>(null);

  const reset = () => {
    setOld("");
    setNext("");
    setAgain("");
    setOldError(null);
    setNextError(null);
    setAgainError(null);
    setServerError(null);
    onDone("");
  };

  const submit = async () => {
    if (busy) return;
    setServerError(null);
    const missingOld = !old ? t("请填写旧密码。") : null;
    const missingNext = !next ? t("请填写新密码。") : null;
    const mismatch = next && again !== next ? t("两次输入的新密码不一致。") : null;
    setOldError(missingOld);
    setNextError(missingNext);
    setAgainError(mismatch);
    if (missingOld) { oldRef.current?.focus(); return; }
    if (missingNext) { nextRef.current?.focus(); return; }
    if (mismatch) { againRef.current?.focus(); return; }
    setBusy(true);
    const error = await changePassword(old, next);
    setBusy(false);
    if (error) {
      setServerError(t("修改失败：{error}", { error }));
      return;
    }
    reset();
    onDone(t("密码已修改。"));
  };

  return (
    <form
      className="pw-form"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="lbl">{t("登录密码")}</div>
      <label className="lbl sub" htmlFor="pw-old">{t("旧密码")}</label>
      <div className={`field${oldError ? " field-invalid" : ""}`}>
        <input
          ref={oldRef}
          id="pw-old"
          type="password"
          autoComplete="current-password"
          aria-invalid={oldError ? true : undefined}
          aria-describedby={oldError ? "pw-old-error" : undefined}
          placeholder={t("旧密码")}
          value={old}
          onChange={(e) => {
            setOld(e.target.value);
            if (oldError) setOldError(null);
            if (serverError) setServerError(null);
          }}
        />
      </div>
      {oldError ? <div id="pw-old-error" className="sb-field-err" role="alert">{oldError}</div> : null}

      <label className="lbl sub" htmlFor="pw-new">{t("新密码")}</label>
      <div className={`field${nextError ? " field-invalid" : ""}`}>
        <input
          ref={nextRef}
          id="pw-new"
          type="password"
          autoComplete="new-password"
          aria-invalid={nextError ? true : undefined}
          aria-describedby={nextError ? "pw-new-error" : undefined}
          placeholder={t("新密码")}
          value={next}
          onChange={(e) => {
            const val = e.target.value;
            setNext(val);
            if (nextError && val) setNextError(null);
            if (againError && again && val === again) setAgainError(null);
          }}
        />
      </div>
      {nextError ? <div id="pw-new-error" className="sb-field-err" role="alert">{nextError}</div> : null}

      <label className="lbl sub" htmlFor="pw-confirm">{t("再次输入新密码")}</label>
      <div className={`field${againError ? " field-invalid" : ""}`}>
        <input
          ref={againRef}
          id="pw-confirm"
          type="password"
          autoComplete="new-password"
          aria-invalid={againError ? true : undefined}
          aria-describedby={againError ? "pw-confirm-error" : undefined}
          placeholder={t("再次输入新密码")}
          value={again}
          onChange={(e) => {
            const val = e.target.value;
            setAgain(val);
            if (againError && (!val || val === next)) setAgainError(null);
          }}
          onBlur={() => {
            if (again && next && again !== next) setAgainError(t("两次输入的新密码不一致。"));
          }}
        />
      </div>
      {againError ? <div id="pw-confirm-error" className="sb-field-err" role="alert">{againError}</div> : null}

      <SaveRow saved={false} error={null}>
        {old || next || again ? <span className="note">{t("未保存的修改")}</span> : null}
        <button type="button" className="hob-btn" disabled={busy || !(old || next || again || oldError || nextError || againError || serverError)} onClick={reset}>{t("取消")}</button>
        <button type="submit" className="hob-btn hob-btn-primary" disabled={busy || !old || !next || !again}>
          {busy ? t("正在验证…") : t("保存")}
        </button>
      </SaveRow>
      {serverError ? <div className="sb-field-err" role="alert">{serverError}</div> : null}
    </form>
  );
}

/** 行内选择：显示当前值和上下箭头，透明的原生下拉盖在上面（手机上弹系统选择器）。 */
function ValuePick<V extends string>({
  value,
  options,
  label,
  icon,
  onChange,
}: {
  value: V;
  options: { value: V; text: string; meta?: string; icon?: ReactNode }[];
  label: string;
  icon?: IconName;
  onChange: (next: V) => void;
}) {
  return (
    <span className="ctl">
      {icon ? <Icon name={icon} size={14} /> : null}
      <Select aria-label={label} value={value} onChange={(next) => onChange(next as V)} options={options.map((item) => ({ value: item.value, label: item.text, meta: item.meta, icon: item.icon }))} />
    </span>
  );
}

/** 思考强度：灯泡 + 档位（和能力图标里的「推理」同一个灯泡）。不支持推理的模型不显示。 */
function ThinkingPicker({
  value,
  model,
  onChange,
}: {
  value: ThinkingLevel;
  model: ModelInfo | undefined;
  onChange: (next: ThinkingLevel) => void;
}) {
  const levels = thinkingLevels(model);
  if (levels.length === 1) return null;
  return (
    <ValuePick
      value={value}
      label={t("思考强度")}
      icon="bulb"
      options={levels.map((level) => ({ value: level, text: thinkingText(level) }))}
      onChange={onChange}
    />
  );
}

/** 模型能力：图片输入、推理用图标，上下文只写数字；悬停有完整说明。 */
function CapIcons({ info }: { info: Pick<ModelThinkingView, "input" | "contextWindow" | "reasoning"> }) {
  const context = info.contextWindow ? contextText(info.contextWindow) : "";
  return (
    <span className="caps">
      {info.input?.includes("image") ? (
        <span title={t("支持图片输入")} aria-label={t("支持图片输入")}>
          <Icon name="image" size={14} />
        </span>
      ) : null}
      {info.reasoning ? (
        <span title={t("支持推理")} aria-label={t("支持推理")}>
          <Icon name="bulb" size={14} />
        </span>
      ) : null}
      <span className="ctx" title={t("上下文 {context}", { context })}>
        {context}
      </span>
    </span>
  );
}

const PROVIDER_APIS: { key: ProviderApi }[] = [
  { key: "openai-completions" },
  { key: "openai-responses" },
  { key: "anthropic-messages" },
  { key: "google-generative-ai" },
];

function providerApiLabel(api: ProviderApi): string {
  switch (api) {
    case "openai-completions": return t("OpenAI 兼容");
    case "openai-responses": return t("OpenAI Responses 兼容");
    case "anthropic-messages": return t("Anthropic 兼容");
    case "google-generative-ai": return t("Google 兼容");
    default: return api;
  }
}


/** 一个正在编辑的服务商（API Key 始终为空：留空则沿用已保存的 Key）。 */
type ProviderDraft =
  | { kind: "builtin"; isNew: boolean; id: string; key: string }
  | {
      kind: "custom";
      isNew: boolean;
      id: string;
      name: string;
      api: ProviderApi;
      baseUrl: string;
      key: string;
      models: ProviderModelSetting[];
    };

const slugOf = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");

const OPENAI_PROVIDER_APIS = new Set<string>(["openai-completions", "openai-responses"]);
const LISTABLE_PROVIDER_APIS = new Set<string>([
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
]);
const PURE_CUSTOM_OAUTH_NEAR_EXPIRY_MS = 60 * 60 * 1000;

export function isListableProviderApi(api?: ProviderApi): boolean {
  return typeof api === "string" && LISTABLE_PROVIDER_APIS.has(api.trim());
}

export function isOpenAiProviderApi(api?: ProviderApi): boolean {
  return typeof api === "string" && OPENAI_PROVIDER_APIS.has(api.trim());
}

export function isNonOpenAiImportItem(item: Pick<ProviderImportItem, "kind" | "api">): boolean {
  const api = typeof item.api === "string" ? item.api.trim() : "";
  return item.kind === "custom" && api !== "" && !isOpenAiProviderApi(api);
}

export function importKeyLabel(key: ProviderImportItem["key"]): string {
  if (key === "literal") return t("包含 Key");
  if (key === "env") return t("环境变量引用");
  if (key === "command") return t("需手动填写");
  if (key === "oauth") return t("OAuth 登录");
  return t("无 Key（key:none）");
}

function importTargetOrigin(item: Pick<ProviderImportItem, "targetOrigin" | "baseUrl">): string | undefined {
  if (item.targetOrigin) return item.targetOrigin;
  if (!item.baseUrl) return undefined;
  try {
    return new URL(item.baseUrl).origin;
  } catch {
    return undefined;
  }
}

export function localizedImportNote(item: Pick<ProviderImportItem, "id" | "api" | "noteCode" | "note" | "envVars">): string | undefined {
  const vars = item.envVars?.join(", ") ?? "";
  switch (item.noteCode) {
    case "command_key":
      return t("已禁用命令获取 Key，导入后请手动填写。");
    case "env_consent_required":
      return t("默认不读宿主变量 {vars}，勾选后可授权或导入后手填。", { vars });
    case "env_stripped_on_boot":
      return t("启动已隔离 {vars}，导入后请手动填 Key。", { vars });
    case "env_not_allowed":
      return t("{vars} 不在白名单，导入后请手动填 Key。", { vars });
    case "env_missing":
      return t("未检测到环境变量 {vars}，导入后请手动填 Key。", { vars });
    case "oauth_blocked_subscription":
      return t("受服务商条款与授权限制，已禁用订阅 OAuth。");
    case "oauth_subscription_disabled":
      return t("订阅 OAuth 默认关闭（未加入白名单）。");
    case "oauth_unsupported_builtin":
      return t("该内置服务商不支持 OAuth 登录。");
    case "oauth_only_builtin_key":
      return t("该内置服务商不支持 API Key 认证。");
    case "oauth_invalid":
      return t("OAuth 凭据缺少必要字段或到期时间无效。");
    case "oauth_builtin_missing_refresh":
      return t("缺少刷新字段且已过期，请先在 pi 重新登录后重导。");
    case "oauth_expired_no_refresh":
      return t("已过期且不自动刷新，请先在 pi 重新登录后重导。");
    case "oauth_custom_no_refresh":
      return t("不自动刷新，到期前 5 分钟起需在 pi 重登后重导。");
    case "oauth_rotation":
      return t("与本机 pi 并用时刷新可能互顶，失效后重导即可。");
    case "oauth_expired_rotation":
      return t("令牌已过期，使用时将尝试刷新；与 pi 并用可能互顶。");
    case "oauth_static_copy":
      return undefined;
    case "id_conflict_builtin":
      return t("与内置服务商「{id}」重名，禁止作为兼容接口导入。", { id: item.id });
    case "id_conflict_plugin":
      return t("与插件或系统保留标识冲突，无法导入。");
    case "invalid_id":
      return t("服务商标识不符合要求。");
    case "missing_api":
      return t("缺少接口协议。");
    case "unsupported_custom_api":
      return t("协议「{api}」暂不支持安全自定义端点导入。", { api: item.api ?? "" });
    case "missing_base_url":
      return t("缺少服务地址。");
    case "invalid_base_url":
      return t("服务地址不安全或无效。");
    case "cross_origin_model_url":
      return t("模型级地址与服务商目标源不一致或无效。");
    case "missing_models":
      return t("未配置可用模型。");
    case "unsupported_credential_type":
      return t("暂不支持导入该类型凭据。");
    default:
      return item.note;
  }
}

export function localizedImportWarning(warning: NonNullable<ProviderImportItem["warnings"]>[number]): string {
  const vars = warning.vars?.join(", ") ?? "";
  switch (warning.code) {
    case "header_command_skipped":
      return t("请求头 {name} 需通过命令获取，已禁止自动执行并跳过导入。", { name: warning.name ?? "" });
    case "header_env_consent_required":
      return t("请求头 {name} 引用了环境变量 {vars}，默认不读取宿主环境变量。", { name: warning.name ?? "", vars });
    case "header_env_stripped_on_boot":
      return t("请求头 {name} 引用的环境变量 {vars} 已在 Hob 启动时按安全策略隔离清理，已跳过自动读取。", { name: warning.name ?? "", vars });
    case "header_env_not_allowed":
      return t("请求头 {name} 引用了不在白名单内的环境变量 {vars}，已跳过自动读取。", { name: warning.name ?? "", vars });
    case "header_env_missing":
      return t("请求头 {name} 引用的环境变量 {vars} 未设置，已跳过自动导入。", { name: warning.name ?? "", vars });
    case "model_api_key_ignored":
      return t("模型 {id} 的独立 apiKey 不会写入公开配置，已忽略。", { id: warning.name ?? "" });
    case "insecure_http_credentials":
      return t("该服务商使用非本地 HTTP 地址且将携带凭据，请核对接收方并明确确认风险，或改用 HTTPS。");
    case "config_only_overwrite":
      return t("覆盖已有已认证服务商但未携带新凭据，须明确选择仅配置覆盖才会继续。");
  }
}

export function localizedOAuthError(oauth: ProviderView["oauth"]): string {
  if (!oauth) return "";
  switch (oauth.errorCode) {
    case "refresh_revoked":
      return t("OAuth 登录凭据已失效或被撤销（可能因并发刷新引起），请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。");
    case "refresh_network":
      return t("OAuth 凭据尝试刷新时遇到网络故障，请检查网络或代理后重试；若持续失败请先在本机 pi 重新登录并重新导入。");
    case "refresh_missing_fields":
      return t("OAuth 凭据缺少刷新所需字段，请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。");
    case "refresh_failed":
      return t("登录已过期且尝试刷新失败，请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。");
    case "expired_no_refresh":
      return t("自定义 OAuth 无法在 Hob 自动刷新，距到期 5 分钟起不可用。请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。");
    case "expiring_soon_no_refresh":
      return t("即将过期：自定义 OAuth 无法在 Hob 自动刷新，距到期 5 分钟起不可用。请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。");
    case "blocked_provider":
      return t("该服务商的订阅 OAuth 已被禁用。");
    case "binding_mismatch":
      return t("凭据绑定与当前目标或协议不符，旧凭据已禁用，请重新填写或重新导入。");
    default:
      return oauth.error || t("登录已过期且尝试刷新失败，请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。");
  }
}

export function formatOAuthExpiry(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

export function providerStatusBadge(
  provider: Pick<ProviderView, "keyConfigured" | "oauth"> | undefined,
  connectionStatus?: "connected" | "failed",
): { cls: string; text: string } {
  if (provider?.oauth?.loggedIn) {
    if (provider.oauth.refreshFailed) return { cls: "badline", text: t("需要重新登录") };
    if (connectionStatus === "failed") return { cls: "badline", text: t("连接失败") };
    if (provider.oauth.expired) return { cls: "provider-status-warn", text: t("已过期") };
    if (connectionStatus === "connected") return { cls: "provider-status-ok", text: t("已连接") };
    return { cls: "provider-status-ok", text: t("已登录") };
  }
  if (provider?.keyConfigured && connectionStatus !== "failed") {
    return connectionStatus === "connected"
      ? { cls: "provider-status-ok", text: t("已连接") }
      : { cls: "note", text: t("未验证") };
  }
  return {
    cls: "badline",
    text: provider?.keyConfigured ? t("连接失败") : t("未填 Key"),
  };
}

/** 设置 → 服务商：三层。服务商列表 → 服务商详情 / 添加服务商 / 从本机导入。 */
function ProvidersSection() {
  const s = useApp();
  const sub = s.sub;
  const [view, setView] = useState<ProvidersView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [connectionStatus, setConnectionStatus] = useState<Record<string, "connected" | "failed">>({});
  const connectionSaved = (id: string, status: "connected" | "failed") => setConnectionStatus((current) => ({ ...current, [id]: status }));

  const reload = () => {
    setLoadError(null);
    void loadProviders().then((result) => (result.ok ? setView(result.view) : setLoadError(result.error)));
  };

  useEffect(() => {
    reload();
  }, [s.settingsTick]);
  // 进子页时清掉列表上的提示；保存成功回来时重新给
  useEffect(() => {
    if (sub) setNotice(null);
  }, [sub]);
  useEffect(() => {
    if (!view) return;
    setConnectionStatus((current) => Object.fromEntries(Object.entries(current).filter(([id]) => view.providers.some((provider) => provider.id === id))));
  }, [view]);

  if (!view) {
    return (
      <>
        <PageHead title={t("服务商")} />
        {loadError ? (
          <ErrorState title={t("服务商加载失败")} error={loadError} onRetry={reload} />
        ) : (
          <DelayedSkeleton kind="detail" />
        )}
      </>
    );
  }

  /** 改完回到列表，并给一行提示；如果是首次配好可用模型，直接回到来之前的页面或首页。 */
  const done = (next: ProvidersView, message: string, becameReady = false) => {
    if (becameReady) {
      finishFirstModelSetup();
      return;
    }
    if (message.startsWith(t("已导入"))) setConnectionStatus({});
    setView(next);
    setNotice(message);
    closeSub();
  };

  /** 改了一个模型的思考档：整份设置换新的（新 revision），这个模型的思考档就地更新。 */
  const thinkingSaved = (providerId: string, thinking: ModelThinkingView, settings: SettingsFile) => {
    setView((current) =>
      current
        ? {
            ...current,
            settings,
            models: {
              ...current.models,
              [providerId]: (current.models[providerId] ?? []).map((item) =>
                item.ref === thinking.ref ? thinking : item,
              ),
            },
          }
        : current,
    );
  };

  if (sub?.kind === "provider" && sub.id === SHARED_PROVIDER) return <GivenProvider view={view} />;
  if (sub?.kind === "provider")
    return (
      <ProviderDetail id={sub.id} view={view} onView={setView} onSaved={done} onThinking={thinkingSaved} onConnection={connectionSaved} connectionStatus={connectionStatus[sub.id]} />
    );
  if (sub?.kind === "addProvider") return <AddProvider view={view} onSaved={done} onConnection={connectionSaved} />;
  if (sub?.kind === "importProviders") return <ImportProviders targetId={sub.targetId} onSaved={done} />;
  return <ProvidersHome view={view} notice={notice} connectionStatus={connectionStatus} />;
}

function PluginProviderIcon({ provider, models, size = 32 }: { provider: PluginProviderSummary; models?: readonly { id: string; name?: string }[]; size?: number }) {
  const [failed, setFailed] = useState(false);
  const lower = `${provider.pluginId} ${provider.name}`.toLowerCase();
  if (!MOCK && !failed) {
    return (
      <span className="brand-icon" style={{ width: size, height: size }}>
        <img alt="" src={appUrl(`api/plugins/${encodeURIComponent(provider.pluginId)}/icon`)} onError={() => setFailed(true)} />
      </span>
    );
  }
  if (lower.includes("copilot") || lower.includes("github")) {
    return <span className="brand-icon" style={{ width: size, height: size }}><Icon name="github" size={Math.round(size * 0.58)} /></span>;
  }
  return <BrandIcon size={size} brand={providerBrand(provider.id, provider.name, models)} />;
}

function pluginProviderStatus(provider: PluginProviderSummary): { cls: string; text: string } {
  if (!provider.enabled) return { cls: "note", text: t("已停用") };
  if (provider.error && !provider.loggedIn) {
    return /过期|重新登录|失效|expired|relogin/i.test(provider.error)
      ? { cls: "provider-status-warn", text: t("需要重新登录") }
      : { cls: "badline", text: t("出错") };
  }
  if (provider.loggedIn) {
    const isKeyless = provider.pluginId === "zen-free" || provider.activeAccount?.toLowerCase() === "public";
    return { cls: "provider-status-ok", text: isKeyless ? t("已启用") : t("已登录") };
  }
  return { cls: "provider-status-warn", text: t("需要登录") };
}

/** 服务方提供的那一家 */

/** 服务方提供的那一家：只能看有哪些模型，选用哪个在「模型」页。 */
function GivenProvider({ view }: { view: ProvidersView }) {
  const models = view.models[SHARED_PROVIDER] ?? [];
  return (
    <>
      <SubBack label={t("服务商")} />
      <PageHead title={view.given?.name ?? t("共用模型")} desc={t("{given}并统一维护，无需填写 API Key。", { given: provided() })} />
      <Group>
        <div className="lbl">{t("模型")}</div>
        {models.length ? (
          <div className="group-card settings-card">
            {models.map((model) => (
              <div className="hob-row setting-row" key={model.ref}>
                <BrandIcon size={28} brand={modelBrand(model.id, model.name)} />
                <div className="rmain"><div className="rname">{model.name}</div></div>
                <CapIcons info={model} />
              </div>
            ))}
          </div>
        ) : <div className="group-card"><Empty>{t("模型服务暂不可用，请稍后再试。")}</Empty></div>}
        {models.length ? <div className="ctl"><button className="hob-btn" onClick={() => setSection("models")}>{t("选择默认模型")}</button></div> : null}
      </Group>
    </>
  );
}

/** 联网搜索、图像生成、知识库里服务方提供的那一项：开着就能用，没有可设的。 */
function GivenRow(props: { desc?: string }) {
  return <div className="group-card settings-card"><GivenItem {...props} /></div>;
}
/** order 是排在自己的几家后面时的序号 */
function GivenItem({ desc = t("无需配置即可使用"), order }: { desc?: string; order?: number }) {
  return (
    <div className="hob-row setting-row">
      {order ? <span className="rorder">{order}</span> : null}
      <div className="rmain"><div className="rname">{provided()}</div><div className="rprov">{desc}</div></div>
      <span className="provider-status-ok">{t("已启用")}</span>
    </div>
  );
}

/** 服务商页：添加服务商放在最上面，下面是已配置的服务商和 Claude 订阅。服务方提供的排在最前。 */
function ProvidersHome({ view, notice, connectionStatus }: { view: ProvidersView; notice: string | null; connectionStatus: Record<string, "connected" | "failed"> }) {
  const builtinName = (id: string) => view.builtin.find((item) => item.id === id)?.name ?? id;
  const label = (provider: ProviderView) => (provider.kind === "builtin" ? builtinName(provider.id) : provider.name);
  const pluginProviders = view.pluginProviders ?? [];
  const { me } = useApp(), host = canHost(me);
  const givenModels = view.models[SHARED_PROVIDER]?.length ?? 0;

  return (
    <>
      <PageHead title={t("服务商")} />

      {canUseOwnKeys(me) || notice ? <Group>
        {canUseOwnKeys(me) ? <div className="group-card settings-card providers-list">
          <button className="maddrow" onClick={() => openSub({ kind: "addProvider", title: t("添加服务商") })}>
            <Icon name="plus" size={16} />
            {t("添加服务商")}
          </button>
          {host ? <button className="maddrow" onClick={() => openSub({ kind: "importProviders", title: t("从本机导入") })}>
            <Icon name="doc" size={16} />
            {t("从本机导入")}
          </button> : null}
        </div> : null}
        {notice ? <div className="okline">{notice}</div> : null}
      </Group> : null}

      {view.given || view.providers.length || pluginProviders.length ? (
        <Group>
          <div className="lbl">{t("已配置的服务商")}</div>
          <div className="group-card settings-card providers-list">
            {view.given ? (
              <button className="hob-row setting-row" onClick={() => openSub({ kind: "provider", id: SHARED_PROVIDER, title: view.given!.name })}>
                <BrandIcon brand={null} />
                <div className="rmain">
                  <div className="rname">{view.given.name}</div>
                  <div className="rprov">{t("内置")} · {t("{n} 个模型", { n: givenModels })}</div>
                </div>
                <span className={givenModels ? "provider-status-ok" : "note"}>{givenModels ? t("已启用") : t("暂不可用")}</span>
                <Icon name="chev" size={15} className="rgo" />
              </button>
            ) : null}
            {view.providers.map((provider) => {
              const badge = providerStatusBadge(provider, connectionStatus[provider.id]);
              return (
                <button
                  className="hob-row setting-row"
                  key={provider.id}
                  onClick={() => openSub({ kind: "provider", id: provider.id, title: label(provider) })}
                >
                  <BrandIcon brand={providerBrand(provider.id, label(provider), view.models[provider.id])} />
                  <div className="rmain">
                    <div className="rname">{label(provider)}</div>
                    <div className="rprov">{provider.kind === "builtin" ? t("内置服务商") : t("兼容接口")} · {t("{n} 个模型", { n: view.models[provider.id]?.length ?? 0 })}</div>
                  </div>
                  <span className={badge.cls}>{badge.text}</span>
                  <Icon name="chev" size={15} className="rgo" />
                </button>
              );
            })}
            {pluginProviders.map((provider) => {
              const st = pluginProviderStatus(provider);
              return (
                <button
                  className="hob-row setting-row"
                  key={provider.id}
                  onClick={() => openPlugins(provider.pluginId)}
                >
                  <PluginProviderIcon provider={provider} models={view.models[provider.id]} />
                  <div className="rmain">
                    <div className="rname">{provider.name}</div>
                    <div className="rprov">
                      {t("来自插件 {plugin}", { plugin: provider.pluginName })} · {t("{n} 个模型", { n: provider.modelCount })}
                    </div>
                  </div>
                  <span className={st.cls}>{st.text}</span>
                  <Icon name="chev" size={15} className="rgo" />
                </button>
              );
            })}
          </div>
          {canUseOwnKeys(me) ? null : <div className="note">{t("当前账号不支持添加自己的服务商。")}</div>}
        </Group>
      ) : null}

      {host ? <ClaudeProviderCard /> : null}
    </>
  );
}

function claudeStatusText(status: ClaudeCodeView["status"] | undefined): string {
  if (!status) return t("正在检测…");
  if (!status.found) return t("未找到 Claude Code，当前不可用。");
  if (status.error) return status.error;
  const details = [status.version, status.plan, status.email].filter(Boolean).join(" · ");
  return status.loggedIn ? t("已登录{details}", { details: details ? ` · ${details}` : "" }) : t("未登录{details}，当前不可用。", { details });
}

function ClaudeProviderCard() {
  const s = useApp();
  const [view, setView] = useState<ClaudeCodeView | null>(null);
  const [draft, setDraft] = useState<ClaudeCodeSettings>({ enabled: false, plan: "pro", executable: "" });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  async function detect(reset = false) {
    setBusy(true);
    setMessage("");
    try {
      const next = await loadClaude();
      setView(next);
      if (reset) setDraft(next.settings.settings.claude ?? { enabled: false, plan: "pro", executable: "" });
    } catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }
  useEffect(() => { void detect(true); }, [s.settingsTick]);

  async function save() {
    setBusy(true);
    setMessage("");
    try { setView(await saveClaude(draft)); setMessage(t("已保存")); }
    catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }

  const status = view?.status;
  if (!status?.found && !draft.enabled && !draft.executable.trim()) {
    return (
      <Group>
        <div className="group-card settings-card">
          <div className="hob-row setting-row claude-compact">
            <div className="rmain">
              <div className="rname">{t("Claude 订阅（经本机 Claude Code）")}</div>
              <div className="rprov">{claudeStatusText(status)}</div>
            </div>
            <button className="hob-btn" disabled={busy} onClick={() => void detect()}>{t("重新检测")}</button>
          </div>
        </div>
      </Group>
    );
  }
  return <Group>
    <div className="lbl">{t("Claude 订阅（经本机 Claude Code）")}</div>
    <div className="formcard">
      <div className="ctl">
        <button className={`tog${draft.enabled ? "" : " off"}`} aria-label={t("启用 Claude 订阅")} aria-pressed={draft.enabled} disabled={!view || busy} onClick={() => setDraft({ ...draft, enabled: !draft.enabled })} />
        <span className="note">{draft.enabled ? t("已启用") : t("未启用")}{view && draft.enabled !== (view.settings.settings.claude?.enabled ?? false) ? t("（保存后生效）") : ""}</span>
      </div>
      <div className="lbl sub">{t("状态")}</div>
      <div className={status?.loggedIn ? "okline" : "badline"} role="status">
        {claudeStatusText(status)}
      </div>
      {status?.found && !status.loggedIn ? <div className="note">{t("请在终端执行")} <code>claude auth login</code>{t("，然后重新检测。")}</div> : null}
      <div className="lbl sub">{t("套餐")}</div>
      <Select value={draft.plan} disabled={busy || !view} onChange={(value) => setDraft({ ...draft, plan: value as "pro" | "max" })} options={[{ value: "pro", label: "Pro" }, { value: "max", label: "Max" }]} />
      <div className="lbl sub">{t("Claude Code 程序路径")}</div>
      <div className="field"><input value={draft.executable} disabled={busy || !view} onChange={(e) => setDraft({ ...draft, executable: e.target.value })} placeholder={status?.executable || t("留空时自动查找")} /></div>
      <div className="note">{t("用量计入 Claude 订阅额度，与 Claude Code 共用。Docker 镜像不支持此功能。")}</div>
      <div className="sfoot">
        <button className="hob-btn" disabled={busy} onClick={() => void detect()}>{t("重新检测")}</button>
        {message ? <span className="note" role="status">{message}</span> : null}
        <span className="sp" />
        <button className="hob-btn hob-btn-primary" disabled={busy || !view} onClick={() => void save()}>{t("保存")}</button>
      </div>
    </div>
  </Group>;
}

/** 服务商详情：改字段、从接口获取模型列表、保存；页底删除。 */
export function ProviderDetail({
  id,
  view,
  onView,
  onSaved,
  onThinking,
  onConnection,
  connectionStatus,
}: {
  id: string;
  view: ProvidersView;
  onView: (view: ProvidersView) => void;
  onSaved: (view: ProvidersView, message: string, becameReady?: boolean) => void;
  onThinking: (providerId: string, thinking: ModelThinkingView, settings: SettingsFile) => void;
  onConnection: (id: string, status: "connected" | "failed") => void;
  connectionStatus?: "connected" | "failed";
}) {
  const provider = view.providers.find((item) => item.id === id);
  useEffect(() => {
    if (!provider) closeSub();
  }, [provider]);
  if (!provider) return null;

  const initial: ProviderDraft =
    provider.kind === "builtin"
      ? { kind: "builtin", isNew: false, id: provider.id, key: "" }
      : {
          kind: "custom",
          isNew: false,
          id: provider.id,
          name: provider.name,
          api: provider.api,
          baseUrl: provider.baseUrl,
          key: "",
          models: provider.models,
        };

  return (
    <ProviderForm
      view={view}
      initial={initial}
      onSaved={onSaved}
      onView={onView}
      onConnection={onConnection}
      connectionStatus={connectionStatus}
      onThinking={(thinking, settings) => onThinking(id, thinking, settings)}
      extra={
        <DeleteProvider
          view={view}
          provider={provider}
          onDeleted={(next) => {
            onView(next);
            closeSub();
          }}
        />
      }
    />
  );
}

/** 添加服务商：先选内置服务商或兼容接口，再填表。 */
function AddProvider({
  view,
  onSaved,
  onConnection,
}: {
  view: ProvidersView;
  onSaved: (view: ProvidersView, message: string, becameReady?: boolean) => void;
  onConnection: (id: string, status: "connected" | "failed") => void;
}) {
  const [kind, setKind] = useState<"builtin" | "custom" | null>(null);
  const [builtinId, setBuiltinId] = useState<string | null>(null);
  const available = view.builtin.filter((item) => !view.providers.some((provider) => provider.id === item.id));

  if (kind === null) {
    return (
      <>
        <SubBack label={t("服务商")} />
        <PageHead title={t("添加服务商")} />
        <Group>
          <div className="group-card settings-card providers-list">
            <button className="hob-row setting-row" onClick={() => setKind("builtin")}>
              <span className="hob-row-ic"><Icon name="layers" size={17} /></span>
              <span className="hob-row-main"><strong>{t("内置服务商")}</strong></span>
              <span className="hob-row-value">{available.length ? t("{n} 家可选", { n: available.length }) : t("已全部添加")}</span>
              <Icon name="chev" size={15} className="hob-row-chevron" />
            </button>
            <button className="hob-row setting-row" onClick={() => setKind("custom")}>
              <span className="hob-row-ic"><Icon name="globe" size={17} /></span>
              <span className="hob-row-main"><strong>{t("兼容接口")}</strong></span>
              <span className="hob-row-value">OpenAI / Anthropic / Google</span>
              <Icon name="chev" size={15} className="hob-row-chevron" />
            </button>
          </div>
        </Group>
      </>
    );
  }

  if (kind === "builtin" && builtinId === null) {
    return <><button className="subback" onClick={() => setKind(null)}><Icon name="left" size={15} />{t("添加服务商")}</button>
      <PageHead title={t("选择内置服务商")} />
      <Group><div className="group-card settings-card">{available.length ? available.map((item) => <button className="hob-row setting-row" key={item.id} onClick={() => setBuiltinId(item.id)}><BrandIcon brand={providerBrand(item.id, item.name)} /><span className="rmain"><span className="rname">{item.name}</span><span className="rprov">{t("内置服务商")}</span></span><Icon name="chev" size={14} /></button>) : <Empty>{t("所有内置服务商均已添加。")}</Empty>}</div></Group>
    </>;
  }

  const initial: ProviderDraft =
    kind === "builtin"
      ? { kind: "builtin", isNew: true, id: builtinId ?? "", key: "" }
      : { kind: "custom", isNew: true, id: "", name: "", api: "openai-completions", baseUrl: "", key: "", models: [] };

  return <ProviderForm view={view} initial={initial} onSaved={onSaved} onConnection={onConnection} onThinking={() => undefined} />;
}

/** 从本机导入：读本机配置，列出能导入的服务商（不显示 Key，默认不自动全选，支持按目标服务商限定重导入）。 */
export function ImportProviders({
  targetId,
  onSaved,
}: {
  targetId?: string;
  onSaved: (view: ProvidersView, message: string) => void;
}) {
  const [view, setView] = useState<ProviderImportView | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [consentedEnv, setConsentedEnv] = useState<Record<string, Set<string>>>({});
  const [confirmedHttp, setConfirmedHttp] = useState<Set<string>>(new Set());
  const [confirmedConfigOnly, setConfirmedConfigOnly] = useState<Set<string>>(new Set());
  const [showAll, setShowAll] = useState(!targetId);
  const [blockedOpen, setBlockedOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [previewInvalidated, setPreviewInvalidated] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const scanSeqRef = useRef(0);

  const resetAllConsents = () => {
    setConsentedEnv({});
    setConfirmedHttp(new Set());
    setConfirmedConfigOnly(new Set());
  };

  const refreshPreview = () => {
    const seq = ++scanSeqRef.current;
    setScanning(true);
    setPreviewInvalidated(false);
    setError(null);
    resetAllConsents();
    setChosen(new Set());
    void loadProviderImports().then((result) => {
      if (seq !== scanSeqRef.current) return;
      setScanning(false);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setView(result.view);
      // 通用导入默认不自动全选；仅在从特定服务商点击「重新导入」时预选该目标项
      if (targetId) {
        const target = result.view.items.find((item) => item.id === targetId && item.selectable);
        setChosen(target ? new Set([target.id]) : new Set());
      } else {
        setChosen(new Set());
      }
    });
  };

  useEffect(() => {
    setShowAll(!targetId);
    refreshPreview();
  }, [targetId]);

  const toggle = (id: string) => {
    setChosen((current) => {
      const next = new Set(current);
      if (next.has(id)) {
        next.delete(id);
        // 取消勾选时同步重置该项的全部附加授权与确认
        setConsentedEnv((prev) => {
          if (!(id in prev)) return prev;
          const copy = { ...prev };
          delete copy[id];
          return copy;
        });
        setConfirmedHttp((prev) => {
          if (!prev.has(id)) return prev;
          const copy = new Set(prev);
          copy.delete(id);
          return copy;
        });
        setConfirmedConfigOnly((prev) => {
          if (!prev.has(id)) return prev;
          const copy = new Set(prev);
          copy.delete(id);
          return copy;
        });
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const toggleEnvConsent = (providerId: string, varName: string) =>
    setConsentedEnv((current) => {
      const prev = new Set(current[providerId] ?? []);
      if (prev.has(varName)) prev.delete(varName);
      else prev.add(varName);
      return { ...current, [providerId]: prev };
    });

  const toggleHttpConfirm = (providerId: string) =>
    setConfirmedHttp((current) => {
      const next = new Set(current);
      if (next.has(providerId)) next.delete(providerId);
      else next.add(providerId);
      return next;
    });

  const toggleConfigOnlyConfirm = (providerId: string) =>
    setConfirmedConfigOnly((current) => {
      const next = new Set(current);
      if (next.has(providerId)) next.delete(providerId);
      else next.add(providerId);
      return next;
    });

  const commit = async () => {
    if (busy || scanning || previewInvalidated || !chosen.size || !view?.previewId) return;
    setBusy(true);
    setError(null);
    const ids = [...chosen];
    const allowEnv: Record<string, string[]> = {};
    for (const id of ids) {
      const vars = [...(consentedEnv[id] ?? [])];
      if (vars.length) allowEnv[id] = vars;
    }
    const confirmInsecureHttpIds = ids.filter((id) => confirmedHttp.has(id));
    const confirmConfigOnlyIds = ids.filter((id) => confirmedConfigOnly.has(id));
    const result = await importProviders(ids, {
      previewId: view.previewId,
      ...(Object.keys(allowEnv).length ? { allowEnv } : {}),
      ...(confirmInsecureHttpIds.length ? { confirmInsecureHttpIds } : {}),
      ...(confirmConfigOnlyIds.length ? { confirmConfigOnlyIds } : {}),
    });
    setBusy(false);
    if (!result.ok) {
      setError(result.error);
      // 任一提交失败均无条件废弃旧预览与全部选择/同意，防止沿用已消耗 previewId 或过期授权
      setPreviewInvalidated(true);
      setView((current) => (current ? { ...current, previewId: "" } : current));
      setChosen(new Set());
      resetAllConsents();
      return;
    }
    const results = result.view.importResults;
    const summary = results?.length
      ? t("已导入 {n} 个服务商：{items}", {
          n: results.filter((entry) => entry.ok).length,
          items: results
            .map((entry) =>
              entry.ok
                ? (entry.targetOrigin ? `${entry.id} (${entry.targetOrigin})` : entry.id)
                : `${entry.id} (${entry.error || t("已跳过")})`,
            )
            .join("、"),
        })
      : t("已导入 {n} 个服务商", { n: ids.length });
    onSaved(result.view, summary);
  };

  const visibleItems = view
    ? (targetId && !showAll ? view.items.filter((item) => item.id === targetId) : view.items)
    : [];
  const isScopedTarget = Boolean(targetId && !showAll);
  const selectableItems = visibleItems.filter((item) => item.selectable);
  const blockedItems = visibleItems.filter((item) => !item.selectable);

  const renderTrailingStatus = (item: ProviderImportItem) => {
    if (item.key === "oauth" && item.oauth) {
      const oauthText = item.oauth.expired
        ? (item.oauth.usableUntil || item.oauth.expiresAt
            ? t("已过期 · {time}", { time: formatOAuthExpiry((item.oauth.usableUntil || item.oauth.expiresAt)!) })
            : t("已过期"))
        : (item.oauth.usableUntil && item.oauth.canRefresh === false
            ? t("可用至 {time}", { time: formatOAuthExpiry(item.oauth.usableUntil) })
            : item.oauth.expiresAt
              ? t("有效期至 {time}", { time: formatOAuthExpiry(item.oauth.expiresAt) })
              : t("OAuth 登录"));
      return (
        <span
          className={item.oauth.expired ? "provider-status-warn" : "provider-status-ok"}
          data-import-key="oauth"
          data-import-oauth-status={item.oauth.expired ? "expired" : "logged-in"}
        >
          {oauthText}
        </span>
      );
    }
    if (item.key === "literal") {
      return (
        <span className="provider-status-ok" data-import-key="literal">
          {importKeyLabel("literal")}
        </span>
      );
    }
    if (item.key === "env") {
      return (
        <span
          className="provider-import-status"
          data-import-key="env"
          data-import-env-vars={item.envVars?.length ? item.envVars.join(",") : undefined}
        >
          {item.envVars?.length ? item.envVars.join(", ") : importKeyLabel("env")}
        </span>
      );
    }
    return (
      <span
        className={item.key === "none" || item.key === "command" ? "provider-status-warn" : "provider-import-status"}
        data-import-key={item.key}
      >
        {importKeyLabel(item.key)}
      </span>
    );
  };

  const renderSelectableRow = (item: ProviderImportItem) => {
    const origin = importTargetOrigin(item);
    const fullTarget = item.baseUrl || origin;
    const noteText = localizedImportNote(item);
    const selectInputId = `import-provider-${item.id}`;
    const isChosen = chosen.has(item.id);
    const hasConsents = Boolean(
      item.allowedEnvVars?.length || item.insecureHttpWarning || item.configOnlyOverwrite,
    );
    const showConsents = item.selectable && isChosen && hasConsents;
    // 勾选后已展开宿主变量授权开关时，不再重复展示「默认不读宿主变量」引导句
    const showNote = Boolean(
      noteText && !(showConsents && item.noteCode === "env_consent_required" && item.allowedEnvVars?.length),
    );
    const targetChangedOnOverwrite = Boolean(
      item.exists && item.existingBaseUrl && fullTarget && item.existingBaseUrl !== fullTarget,
    );
    const itemWarnings = (item.warnings ?? []).filter(
      (w) => w.code !== "insecure_http_credentials" && w.code !== "config_only_overwrite",
    );
    const metaParts: string[] = [
      item.kind === "builtin"
        ? t("内置")
        : (item.api ? providerApiLabel(item.api) : t("兼容接口")),
    ];
    if (item.models) metaParts.push(t("{n} 个模型", { n: item.models }));
    if (item.key === "oauth") metaParts.push(t("OAuth 登录"));

    return (
      <div
        className={`provider-import-item${isChosen ? " on" : ""}`}
        data-import-row={item.id}
        key={item.id}
      >
        <button
          id={selectInputId}
          type="button"
          role="checkbox"
          aria-checked={isChosen}
          className="hob-row setting-row provider-import-pick"
          disabled={!item.selectable || busy || scanning || previewInvalidated}
          onClick={() => toggle(item.id)}
        >
          <span className="gc-check" aria-hidden="true">
            {isChosen ? <Icon name="check" size={13} w={2.4} /> : null}
          </span>
          <BrandIcon size={28} brand={providerBrand(item.id, item.id)} />
          <span className="rmain">
            <span className="rname provider-import-head">
              <span className="provider-import-id">{item.id}</span>
              <span className="provider-import-meta">{metaParts.join(" · ")}</span>
              {item.exists ? <span className="provider-status-warn provider-import-overwrite">{t("将覆盖")}</span> : null}
              {isNonOpenAiImportItem(item) ? (
                <span className="hob-tag bad" data-import-protocol="non-openai">
                  {t("非 OpenAI 协议：{api}", { api: item.api! })}
                </span>
              ) : null}
            </span>
            {fullTarget ? (
              <span
                className="rprov"
                data-import-target-origin={origin || fullTarget}
                data-import-target-url={fullTarget}
              >
                {fullTarget}
              </span>
            ) : null}
            {targetChangedOnOverwrite ? (
              <span className="provider-status-warn provider-import-subline" data-import-target-change="true">
                {t("目标将变更：{from} → {to}", { from: item.existingBaseUrl!, to: fullTarget! })}
              </span>
            ) : null}
            {showNote ? <span className="note provider-import-subline">{noteText}</span> : null}
          </span>
          <span className="provider-import-end">{renderTrailingStatus(item)}</span>
        </button>
        {showConsents ? (
          <div className="provider-import-consents">
            {(item.allowedEnvVars ?? []).map((varName) => {
              const on = Boolean(consentedEnv[item.id]?.has(varName));
              const label = t("授权读取宿主环境变量 {name}", { name: varName });
              return (
                <div key={varName} className="provider-import-consent-row">
                  <span className="provider-import-consent-text">{label}</span>
                  <button
                    id={`import-env-${item.id}-${varName}`}
                    type="button"
                    role="switch"
                    aria-checked={on}
                    aria-label={label}
                    className={`tog${on ? "" : " off"}`}
                    disabled={busy || scanning || previewInvalidated}
                    onClick={() => toggleEnvConsent(item.id, varName)}
                  />
                </div>
              );
            })}
            {item.insecureHttpWarning ? (() => {
              const on = confirmedHttp.has(item.id);
              const label = t("确认通过非本地 HTTP（{url}）发送凭据", { url: fullTarget ?? "" });
              return (
                <div className="provider-import-consent-row">
                  <span className="provider-status-warn provider-import-consent-text">{label}</span>
                  <button
                    id={`import-http-${item.id}`}
                    type="button"
                    role="switch"
                    aria-checked={on}
                    aria-label={label}
                    className={`tog${on ? "" : " off"}`}
                    disabled={busy || scanning || previewInvalidated}
                    onClick={() => toggleHttpConfirm(item.id)}
                  />
                </div>
              );
            })() : null}
            {item.configOnlyOverwrite ? (() => {
              const on = confirmedConfigOnly.has(item.id);
              const label = t("确认仅覆盖配置（清空现有凭据，导入后手动补填）");
              return (
                <div className="provider-import-consent-row">
                  <span className="provider-status-warn provider-import-consent-text">{label}</span>
                  <button
                    id={`import-config-only-${item.id}`}
                    type="button"
                    role="switch"
                    aria-checked={on}
                    aria-label={label}
                    className={`tog${on ? "" : " off"}`}
                    disabled={busy || scanning || previewInvalidated}
                    onClick={() => toggleConfigOnlyConfirm(item.id)}
                  />
                </div>
              );
            })() : null}
          </div>
        ) : null}
        {itemWarnings.length ? (
          <ul className="note provider-import-warnings" data-import-warnings-count={itemWarnings.length}>
            {itemWarnings.map((w, idx) => (
              <li key={`${w.code}-${w.name ?? idx}`}>{localizedImportWarning(w)}</li>
            ))}
          </ul>
        ) : null}
      </div>
    );
  };

  const renderBlockedRow = (item: ProviderImportItem) => {
    const noteText = localizedImportNote(item);
    const metaParts: string[] = [
      item.kind === "builtin"
        ? t("内置")
        : (item.api ? providerApiLabel(item.api) : t("兼容接口")),
    ];
    if (item.models) metaParts.push(t("{n} 个模型", { n: item.models }));
    if (item.key === "oauth") metaParts.push(t("OAuth 登录"));

    return (
      <div
        className="hob-row setting-row provider-import-blocked-row gone"
        data-import-row={item.id}
        key={item.id}
      >
        <BrandIcon size={28} brand={providerBrand(item.id, item.id)} />
        <div className="rmain">
          <div className="rname provider-import-head">
            <span className="provider-import-id">{item.id}</span>
            <span className="provider-import-meta">{metaParts.join(" · ")}</span>
          </div>
          {noteText ? <div className="note provider-import-subline">{noteText}</div> : null}
        </div>
        <span className="provider-import-end">
          {item.oauth?.expired ? (
            <span className="provider-status-warn" data-import-oauth-status="expired">
              {t("已过期")}
            </span>
          ) : item.noteCode === "oauth_subscription_disabled" ? (
            <span className="provider-import-status">{t("未开启")}</span>
          ) : (
            <span className="provider-import-status">{t("不可用")}</span>
          )}
        </span>
      </div>
    );
  };

  return (
    <div className="provider-import-panel">
      <SubBack label={t("服务商")} />
      <PageHead
        title={isScopedTarget ? t("重新导入：{id}", { id: targetId! }) : t("从本机导入")}
        desc={t("复制到 Hob 为独立副本，不同步也不写回本机 pi；登录过期或变更后重新导入。")}
      />
      {view === null ? (
        error ? null : <Empty>{t("正在读取…")}</Empty>
      ) : (
        <>
          <Group>
            <div className="sline">{t("来源：{source}", { source: view.source })}</div>
            {view.sourceErrors?.length ? (
              <div className="badline" role="alert" style={{ marginTop: 6 }}>
                {view.sourceErrors.join(" ")}
              </div>
            ) : null}
            {isScopedTarget ? (
              <div className="ctl" style={{ gap: 8, marginTop: 6 }}>
                <span className="note">{t("当前仅显示「{id}」，覆盖前请核对目标地址。", { id: targetId! })}</span>
                <button type="button" className="link" onClick={() => setShowAll(true)}>{t("查看全部")}</button>
              </div>
            ) : null}
            {visibleItems.length ? (
              selectableItems.length ? (
                <div className="group-card settings-card provider-import-list" style={{ marginTop: 8 }}>
                  {selectableItems.map(renderSelectableRow)}
                </div>
              ) : (
                !isScopedTarget ? <Empty>{t("当前没有可直接导入的配置。")}</Empty> : null
              )
            ) : (
              <Empty>
                {isScopedTarget
                  ? t("未在本机配置中找到「{id}」的可导入条目。", { id: targetId! })
                  : t("未找到可导入的配置。")}
              </Empty>
            )}
          </Group>
          {blockedItems.length ? (
            <Group>
              {isScopedTarget ? (
                <div className="group-card settings-card provider-import-list">
                  {blockedItems.map(renderBlockedRow)}
                </div>
              ) : (
                <div data-import-blocked-group="true">
                  <Disclosure
                    className="provider-import-disclosure"
                    label={t("不可导入")}
                    count={t("{n} 项", { n: blockedItems.length })}
                    open={blockedOpen || selectableItems.length === 0}
                    onToggle={() => setBlockedOpen((v) => !v)}
                  >
                    <div className="provider-import-blocked-list">
                      {blockedItems.map(renderBlockedRow)}
                    </div>
                  </Disclosure>
                </div>
              )}
            </Group>
          ) : null}
          {previewInvalidated ? (
            <div className="note provider-status-warn" data-import-preview-invalidated="true" style={{ marginTop: 12 }}>
              {t("本次导入预览已失效，请点击「重新扫描」获取最新预览后再确认导入。")}
            </div>
          ) : null}
          <SaveRow
            saved={false}
            error={error}
            lead={
              <button type="button" className="hob-btn" onClick={() => refreshPreview()} disabled={busy || scanning}>
                {scanning ? t("正在扫描…") : t("重新扫描")}
              </button>
            }
          >
            <button type="button" className="hob-btn" onClick={closeSub} disabled={busy}>
              {t("取消")}
            </button>
            <button
              type="button"
              className="hob-btn hob-btn-primary"
              onClick={() => void commit()}
              disabled={busy || scanning || previewInvalidated || !chosen.size || !view?.previewId}
            >
              {busy ? t("正在导入…") : chosen.size ? t("导入 {n} 个", { n: chosen.size }) : t("导入所选")}
            </button>
          </SaveRow>
        </>
      )}
      {view === null && error ? <div className="badline" role="alert">{error}</div> : null}
    </div>
  );
}

/** 删除服务商（详情页页底，删除前二次确认）。 */
function DeleteProvider({
  view,
  provider,
  onDeleted,
}: {
  view: ProvidersView;
  provider: ProviderView;
  onDeleted: (view: ProvidersView) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const menu = useMenu();
  const affected = (["conversation", "work"] as const).filter((role) =>
    view.settings.settings.models[role].ref.startsWith(`${provider.id}/`),
  );
  const label =
    provider.kind === "builtin"
      ? (view.builtin.find((item) => item.id === provider.id)?.name ?? provider.id)
      : provider.name;

  const drop = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const result = await removeProvider(provider.id);
    setBusy(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    onDeleted(result.view);
  };

  return <>
    <button className="hob-icon-btn" aria-label={t("更多")} onClick={(event) => menu.toggle("provider", event.currentTarget)}><Icon name="more" size={18} /></button>
    {menu.menu ? createPortal(<div className="amenu" ref={menu.box}><button className="danger" onClick={() => { menu.close(); setConfirming(true); }}>{t("删除服务商")}</button></div>, document.body) : null}
    {confirming ? <div className="group-card sidebar-card-group">
      <div>{t("删除「{name}」后，该服务商的模型将不可用。{affected}", { name: label, affected: affected.length ? t("受影响的默认模型：{roles}。", { roles: affected.map((role) => role === "conversation" ? t("对话") : t("任务执行")).join(t("、")) }) : t("当前默认模型不受影响。") })}</div>
      <div className="ctl"><button className="hob-btn" onClick={() => setConfirming(false)} disabled={busy}>{t("取消")}</button><button className="hob-btn hob-btn-danger" onClick={() => void drop()} disabled={busy}>{t("确认删除")}</button></div>
    </div> : null}
    {error ? <div className="badline">{error}</div> : null}
  </>;
}

/** 服务商表单：内置服务商只填 Key；兼容接口还要名称、协议、服务地址与模型。 */
function ProviderForm({
  view,
  initial,
  onSaved,
  onView,
  onConnection,
  onThinking,
  extra,
  connectionStatus,
}: {
  view: ProvidersView;
  initial: ProviderDraft;
  onSaved: (view: ProvidersView, message: string, becameReady?: boolean) => void;
  onView?: (view: ProvidersView) => void;
  onConnection: (id: string, status: "connected" | "failed") => void;
  onThinking: (thinking: ModelThinkingView, settings: SettingsFile) => void;
  extra?: ReactNode;
  connectionStatus?: "connected" | "failed";
}) {
  const s = useApp();
  const [expandedModel, setExpandedModel] = useState<string | null>(null);
  const [confirmModel, setConfirmModel] = useState<string | null>(null);
  const [manualModel, setManualModel] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [draft, setDraft] = useState<ProviderDraft>(initial);
  const [rosterBusy, setRosterBusy] = useState(false);
  const [rosterNotice, setRosterNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!rosterNotice || rosterNotice !== t("已保存")) return;
    const timer = setTimeout(() => setRosterNotice(null), 3000);
    return () => clearTimeout(timer);
  }, [rosterNotice]);
  const [found, setFound] = useState<{ id: string; name?: string }[]>([]);
  const currentProvider = view.providers.find((provider) => provider.id === initial.id);
  const [changingKey, setChangingKey] = useState(
    initial.isNew || (!currentProvider?.keyConfigured && !currentProvider?.oauth?.loggedIn),
  );
  const [tested, setTested] = useState<string | null>(null);
  const [testStatus, setTestStatus] = useState<string | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [discoverError, setDiscoverError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const configured = new Set(view.providers.map((provider) => provider.id));
  const builtinName = (id: string) => view.builtin.find((item) => item.id === id)?.name ?? id;
  /** 这个服务商的每个模型现在的思考档（服务端算好的：自定义或默认规则）。 */
  const thinkingOf = (modelId: string) => view.models[draft.id]?.find((item) => item.id === modelId);

  const patch = (next: Record<string, unknown>) => setDraft((current) => ({ ...current, ...next }) as ProviderDraft);
  const dirty = draft.isNew || JSON.stringify(draft) !== JSON.stringify(initial);
  const connection = draft.kind === "builtin"
    ? { kind: "builtin" as const, id: draft.id, ...(draft.key.trim() ? { apiKey: draft.key.trim() } : {}) }
    : { kind: "custom" as const, ...(draft.id ? { id: draft.id } : {}), api: draft.api, baseUrl: draft.baseUrl.trim(), ...(draft.key.trim() ? { apiKey: draft.key.trim() } : {}) };
  const fingerprint = JSON.stringify(connection);
  const runConnectionTest = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setTestError(null);
    setTestStatus(null);
    const result = await testProviderConnection(connection);
    setBusy(false);
    if (!dirty && draft.id) onConnection(draft.id, result ? "failed" : "connected");
    if (view.providers.find((provider) => provider.id === draft.id)?.oauth?.loggedIn && onView) {
      void loadProviders().then((reloaded) => {
        if (reloaded.ok) onView(reloaded.view);
      });
    }
    if (result) { setTested(null); setTestError(result); return; }
    setTested(fingerprint);
    setTestStatus(t("连接成功"));
  };

  const rosterControl = (model: { id: string; name?: string; reasoning?: boolean }) => {
    if (draft.isNew) return null;
    const ref = `${draft.id}/${model.id}`;
    const settings = s.settings.settings.models;
    const selected = settings.roster.some((entry) => entry.ref === ref);
    const isDefault = settings.conversation.ref === ref || settings.work.ref === ref;
    if (isDefault) return <span className="note" title={t("这是默认模型。要移除，请先在「默认模型」中更换。")}>{t("默认模型")}</span>;
    return (
      <span className="ctl">
        <button
          type="button"
          className={`tog${selected ? "" : " off"}`}
          title={t("加入可用模型")}
          aria-label={t("加入可用模型")}
          aria-pressed={selected}
          disabled={!thinkingOf(model.id) || rosterBusy || busy}
          onClick={() => {
            const roster = selected
              ? settings.roster.filter((entry) => entry.ref !== ref)
              : [...settings.roster, { ref, note: "", scores: guessModelScores({ id: model.id, name: model.name ?? model.id, reasoning: Boolean(model.reasoning) }), scoresConfirmed: false }];
            setRosterBusy(true);
            setRosterNotice(null);
            void saveSettings({ models: { roster } }, { quiet: true }).then((ok) => {
              setRosterBusy(false);
              setRosterNotice(ok ? t("已保存") : getState().settingsError ?? t("保存失败，请重试。"));
            });
          }}
        />
      </span>
    );
  };

  const runDiscover = async () => {
    if (draft.kind !== "custom" || busy) return;
    setBusy(true);
    setError(null);
    setDiscoverError(null);
    const result = await discoverModels({
      api: draft.api,
      baseUrl: draft.baseUrl.trim(),
      ...(draft.key.trim() ? { apiKey: draft.key.trim() } : {}),
      ...(draft.id ? { id: draft.id } : {}),
    });
    setBusy(false);
    if (!result.ok) {
      setDiscoverError(result.error);
      setFound([]);
      return;
    }
    setFound(result.models);
  };

  const saveModels = async (models: ProviderModelSetting[]) => {
    if (draft.kind !== "custom") return;
    if (draft.isNew) { patch({ models }); return; }
    const existing = view.providers.find((provider) => provider.id === draft.id);
    if (!existing || existing.kind !== "custom") return;
    const hadModel = hasConfiguredChatModel(s.settings.settings.models);
    setBusy(true);
    setError(null);
    const { id, keyConfigured, oauth: _oauth, ...body } = existing;
    const result = await saveProvider(id, { ...body, models });
    setBusy(false);
    if (!result.ok) { setError(result.error); return; }
    if (!hadModel && hasConfiguredChatModel(result.view.settings.settings.models)) {
      onSaved(result.view, t("已保存"), true);
      return;
    }
    // 服务端可能给新模型补了参数，照存下来的显示
    const saved = result.view.providers.find((provider) => provider.id === id);
    patch({ models: saved?.kind === "custom" ? saved.models : models });
    onView?.(result.view);
    setRosterNotice(t("已保存"));
  };

  const toggleFound = (model: { id: string; name?: string }) => {
    if (draft.kind !== "custom") return;
    const exists = draft.models.some((item) => item.id === model.id);
    void saveModels(exists
      ? draft.models.filter((item) => item.id !== model.id)
      : [...draft.models, { id: model.id, ...(model.name ? { name: model.name } : {}) }]);
  };

  const addModel = (id: string) => {
    if (draft.kind !== "custom") return;
    const clean = id.trim();
    if (!clean || draft.models.some((item) => item.id === clean)) return;
    void saveModels([...draft.models, { id: clean }]);
  };

  const editModel = (id: string, next: Partial<ProviderModelSetting>) => {
    if (draft.kind !== "custom") return;
    void saveModels(draft.models.map((item) => (item.id === id ? { ...item, ...next } : item)) );
  };

  /** 模型行和思考档在内置及兼容接口中共用；只有兼容接口允许编辑能力。 */
  const modelRow = (model: ProviderModelSetting | ModelThinkingView, editable: boolean) => {
    const info = thinkingOf(model.id);
    const open = expandedModel === model.id;
    const summary = [model.contextWindow ? t("上下文 {size}", { size: contextText(model.contextWindow) }) : "", model.input?.includes("image") ? t("图像输入") : "", model.reasoning ? t("推理") : "", model.reasoning && info ? t("{n} 档思考", { n: info.levels.length }) : ""].filter(Boolean).join(" · ");
    const ref = `${draft.id}/${model.id}`;
    const isDefault =
      s.settings.settings.models.conversation.ref === ref ||
      s.settings.settings.models.work.ref === ref ||
      Object.values(configuredBackgroundModels(s.settings.settings.models)).some((pick) => pick.ref === ref);
    return <div className={`provider-model${open ? " open" : ""}`} key={model.id}>
      {/* 一整行：点名字那块就地展开；右边是加不加入可用模型的开关（默认模型写「默认模型」） */}
      <div className="provider-model-head">
        <button type="button" className="provider-model-label" aria-expanded={open} onClick={() => setExpandedModel(open ? null : model.id)}>
          <BrandIcon size={28} brand={modelBrand(model.id, model.name, draft.id, draft.kind === "custom" ? draft.name : builtinName(draft.id))} />
          <span className="rmain"><span className="rname">{model.name || model.id}</span><span className="rprov">{summary}</span>{editable && !(draft.kind === "custom" && draft.isNew) && model.reasoning && !("levels" in model) && !model.maxTokens ? <span className="rprov">{t("单次最多输出暂按 {n} 计，生成长内容时可能中断，可点开调大", { n: DEFAULT_MAX_TOKENS })}</span> : null}</span>
        </button>
        {draft.kind === "custom" && draft.isNew ? (
          <span className="ctl">
            <button
              type="button"
              className="tog"
              title={t("从模型列表移除")}
              aria-label={t("加入模型")}
              aria-pressed={true}
              disabled={busy}
              onClick={() => toggleFound(model)}
            />
          </span>
        ) : rosterControl(model)}
      </div>
      {open ? <div className="provider-model-content">
        {editable ? <ModelParamsEditor id={model.id} params={model} busy={busy} onEdit={(patch) => editModel(model.id, patch)} /> : <div className="note">{summary || t("暂无能力信息")}</div>}
        {model.reasoning ? info ? <ThinkingLevels modelRef={ref} info={info} disabled={busy} onSaved={onThinking} /> : <div className="note">{t("保存服务商后可以设置思考档。")}</div> : null}
        {isDefault ? <div className="note">{t("这是默认模型。要移除，请先在「默认模型」中更换。")}</div> : editable && draft.kind === "custom" ? confirmModel === model.id ? <div className="mline"><span>{t("确定从这个服务商移除这个模型？")}</span><span className="ctl"><button className="hob-btn" disabled={busy} onClick={() => setConfirmModel(null)}>{t("取消")}</button><button className="hob-btn hob-btn-danger" disabled={busy} onClick={() => { void saveModels(draft.models.filter((item) => item.id !== model.id)); setConfirmModel(null); }}>{t("确认移除")}</button></span></div> : <button className="provider-model-remove" disabled={busy} onClick={() => setConfirmModel(model.id)}>{t("从这个服务商移除这个模型")}</button> : null}
      </div> : null}
    </div>;
  };

  const builtinModelList = (id: string) => {
    const models = view.models[id] ?? [];
    if (!models.length) return null;
    return <><div className="lbl">{t("模型")}</div><div className="group-card provider-models">{models.map((model) => modelRow(model, false))}</div></>;
  };

  const commit = async () => {
    if (busy) return;
    const hadModel = hasConfiguredChatModel(s.settings.settings.models);
    setBusy(true);
    setError(null);
    setTestError(null);
    const existing = view.providers.find((provider) => provider.id === draft.id);
    const body =
      draft.kind === "builtin"
        ? { kind: "builtin", ...(draft.key.trim() ? { key: draft.key.trim() } : {}) }
        : {
            kind: "custom",
            name: draft.name.trim(),
            api: draft.api,
            baseUrl: draft.baseUrl.trim(),
            models: draft.models,
            ...(existing?.kind === "custom" && existing.extra ? { extra: existing.extra } : {}),
            ...(draft.key.trim() ? { key: draft.key.trim() } : {}),
          };
    const fallbackId = (name: string) => {
      const base = slugOf(name) || "proxy";
      if (!configured.has(base)) return base;
      for (let i = 2; ; i++) {
        const candidate = `${base}-${i}`;
        if (!configured.has(candidate)) return candidate;
      }
    };
    const id = draft.kind === "custom" && draft.isNew ? (draft.id.trim() || fallbackId(draft.name)) : draft.id;
    if (draft.isNew && configured.has(id)) {
      setBusy(false);
      setError(t("该服务商标识已存在，请使用其他标识。"));
      return;
    }
    const canTestBeforeSave = draft.kind === "builtin" || isListableProviderApi(draft.api);
    if (canTestBeforeSave && tested !== fingerprint) {
      setTestStatus(t("正在验证连接…"));
      const testFailure = await testProviderConnection(connection);
      setTestStatus(null);
      if (testFailure) { setBusy(false); setError(t("测试连接失败：{error}", { error: testFailure })); return; }
    }
    const result = await saveProvider(id, body);
    setBusy(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    if (canTestBeforeSave) onConnection(id, "connected");
    const becameReady = !hadModel && hasConfiguredChatModel(result.view.settings.settings.models);
    onSaved(result.view, t("已保存"), becameReady);
  };

  const title =
    draft.kind === "builtin"
      ? draft.isNew
        ? t("添加内置服务商")
        : builtinName(draft.id)
      : draft.isNew
        ? t("添加兼容接口")
        : draft.name || t("兼容接口");
  // 新兼容接口默认按名称自动生成标识，先不在头部显示；编辑已有服务商时照旧显示
  const idText = draft.kind === "builtin" ? draft.id : !draft.isNew ? draft.id : "";
  const addedById = new Map((draft.kind === "custom" ? draft.models : []).map((item) => [item.id, item]));
  const foundIds = new Set(found.map((item) => item.id));
  const customModelList = draft.kind === "custom"
    ? [
        ...found.map((item) => {
          const added = addedById.get(item.id);
          return added ? { kind: "added" as const, model: added } : { kind: "found" as const, model: item };
        }),
        ...draft.models.filter((item) => !foundIds.has(item.id)).map((model) => ({ kind: "added" as const, model })),
      ]
    : [];

  const activeProvider = view.providers.find((provider) => provider.id === draft.id);
  const activeBuiltin = draft.kind === "builtin" ? view.builtin.find((item) => item.id === draft.id) : undefined;
  const oauthStatus = activeProvider?.oauth;
  const canRefreshOAuth = oauthStatus?.canRefresh === true;
  const isNonRefreshableOAuth = Boolean(oauthStatus?.loggedIn) && !canRefreshOAuth && Boolean(oauthStatus?.expiresAt);
  const oauthDeadlineIso = oauthStatus?.usableUntil ?? oauthStatus?.expiresAt;
  const oauthDeadlineMs = oauthDeadlineIso ? Date.parse(oauthDeadlineIso) : Number.NaN;
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    setNowMs(Date.now());
    if (!isNonRefreshableOAuth || !Number.isFinite(oauthDeadlineMs)) return;
    const current = Date.now();
    const timers: ReturnType<typeof setTimeout>[] = [];
    const nearAt = oauthDeadlineMs - PURE_CUSTOM_OAUTH_NEAR_EXPIRY_MS;
    if (nearAt > current) {
      timers.push(setTimeout(() => setNowMs(Date.now()), Math.min(nearAt - current + 50, 2_147_000_000)));
    }
    if (oauthDeadlineMs > current) {
      timers.push(setTimeout(() => setNowMs(Date.now()), Math.min(oauthDeadlineMs - current + 50, 2_147_000_000)));
    }
    return () => {
      for (const id of timers) clearTimeout(id);
    };
  }, [isNonRefreshableOAuth, oauthDeadlineMs]);

  const oauthExpiredLive = Boolean(oauthStatus?.expired) || (
    isNonRefreshableOAuth && Number.isFinite(oauthDeadlineMs) && nowMs >= oauthDeadlineMs
  );
  const liveOAuthStatus = oauthStatus
    ? {
        ...oauthStatus,
        expired: oauthExpiredLive,
        ...(oauthExpiredLive && !canRefreshOAuth && !oauthStatus.errorCode ? { errorCode: "expired_no_refresh" as const } : {}),
      }
    : undefined;
  const liveActiveProvider = activeProvider
    ? { ...activeProvider, ...(liveOAuthStatus ? { oauth: liveOAuthStatus } : {}) }
    : undefined;
  const headerBadge = !draft.isNew ? providerStatusBadge(liveActiveProvider, connectionStatus) : null;
  const oauthOnlyNewBuiltin =
    draft.kind === "builtin" &&
    draft.isNew &&
    activeBuiltin?.supportsApiKey === false &&
    activeBuiltin?.supportsOAuth === true;
  const customOAuthNearExpiry =
    isNonRefreshableOAuth &&
    !oauthExpiredLive &&
    !oauthStatus?.refreshFailed &&
    Number.isFinite(oauthDeadlineMs) &&
    oauthDeadlineMs - nowMs <= PURE_CUSTOM_OAUTH_NEAR_EXPIRY_MS;
  const canListCustomModels = draft.kind === "custom" && isListableProviderApi(draft.api);

  return (
    <>
      <SubBack label={t("服务商")} />
      <div className="provider-heading">
        <BrandIcon size={48} brand={providerBrand(draft.id, title, view.models[draft.id])} />
        <div className="rmain"><div className="rname">{title}</div><div className="rprov">{draft.kind === "builtin" ? t("内置服务商") : <>{t("兼容接口")} · {providerApiLabel(draft.api)}{idText ? ` · ${t("标识 {id}", { id: idText })}` : ""}</>}</div></div>
        {headerBadge ? <span className={headerBadge.cls}>{headerBadge.text}</span> : null}
        {extra}
      </div>
      {activeProvider?.credentialReconfirmRequired ? (
        <div className="badline" role="status" data-provider-binding-mismatch="true" style={{ marginBottom: 8 }}>
          {t("凭据绑定与当前目标或协议不符，旧凭据已禁用，请重新填写 API Key 或重新导入。")}
        </div>
      ) : null}

      {draft.kind === "builtin" ? (
        <Group>
          <div className="lbl">{t("连接")}</div><div className="formcard">
          <div className="lbl sub">{t("服务商")}</div>
          <div className="ctl">
            <Select className="grow" value={draft.id} onChange={(value) => patch({ id: value })} disabled options={view.builtin.filter((item) => !draft.isNew || !configured.has(item.id)).map((item) => ({ value: item.id, label: `${item.name}${configured.has(item.id) ? t("（已配置）") : ""}` }))} />
          </div>
          {liveOAuthStatus?.loggedIn && !changingKey ? (
            <>
              <div className="lbl sub">{t("登录状态")}</div>
              <div
                className={liveOAuthStatus.refreshFailed ? "badline" : liveOAuthStatus.expired ? "provider-status-warn" : "okline"}
                role="status"
                data-provider-oauth-status={liveOAuthStatus.refreshFailed ? "refresh-failed" : liveOAuthStatus.expired ? "expired" : "logged-in"}
              >
                {liveOAuthStatus.refreshFailed
                  ? localizedOAuthError(liveOAuthStatus)
                  : liveOAuthStatus.expired
                    ? (canRefreshOAuth
                        ? t("已过期（使用时将尝试刷新；若失败请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入）")
                        : liveOAuthStatus.errorCode === "refresh_missing_fields"
                          ? localizedOAuthError(liveOAuthStatus)
                          : t("自定义 OAuth 无法在 Hob 自动刷新，距到期 5 分钟起不可用。请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。"))
                    : t("已登录（OAuth）")}
              </div>
              {liveOAuthStatus.expiresAt ? (
                <div className="note" data-provider-oauth-expires={liveOAuthStatus.expiresAt}>
                  {t("过期时间：{time}", { time: formatOAuthExpiry(liveOAuthStatus.expiresAt) })}
                </div>
              ) : null}
              {!canRefreshOAuth && liveOAuthStatus.usableUntil && liveOAuthStatus.usableUntil !== liveOAuthStatus.expiresAt ? (
                <div className="note" data-provider-oauth-usable-until={liveOAuthStatus.usableUntil}>
                  {t("最晚可用时间：{time}（距到期 5 分钟起无法自动刷新）", { time: formatOAuthExpiry(liveOAuthStatus.usableUntil) })}
                </div>
              ) : null}
              <div className="note">
                {canRefreshOAuth
                  ? t("Hob 和本机 pi 同时使用同一登录时，一方刷新令牌可能使另一方失效。请尽量避免同时使用。失效后请在本机 pi 重新登录并重新导入。")
                  : t("凭据已复制到 Hob 独立目录（0600），来源文件只读。")}
              </div>
              <div className="ctl" style={{ gap: 8, flexWrap: "wrap" }}>
                <button className="hob-btn" disabled={busy} onClick={() => openSub({ kind: "importProviders", title: t("从本机导入"), targetId: draft.id })}>{t("从本机重新导入")}</button>
                <button className="hob-btn" disabled={busy} onClick={() => void runConnectionTest()}>{t("测试连接")}</button>
                {activeBuiltin?.supportsApiKey !== false ? (
                  <button className="hob-btn" disabled={busy} onClick={() => setChangingKey(true)}>{t("改用 API Key")}</button>
                ) : null}
                {testStatus && tested === fingerprint ? <span className="okline">{testStatus}</span> : null}
                {testError ? <span className="badline" role="status">{testError}</span> : null}
              </div>
            </>
          ) : oauthOnlyNewBuiltin ? (
            <>
              <div className="note">
                {t("该服务商使用 OAuth 登录，不支持 API Key。请先在本机 pi 登录后，通过「从本机导入」添加。")}
              </div>
              <div className="ctl" style={{ gap: 8, flexWrap: "wrap" }}>
                <button className="hob-btn hob-btn-primary" onClick={() => openSub({ kind: "importProviders", title: t("从本机导入"), targetId: draft.id })}>{t("前往从本机导入")}</button>
                <button className="hob-btn" onClick={closeSub}>{t("取消")}</button>
              </div>
            </>
          ) : (
            <>
              <div className="lbl sub">API Key</div>
              {!changingKey ? <div className="ctl"><span className="note">{t("已保存")}</span><button className="hob-btn" onClick={() => setChangingKey(true)}>{t("更换")}</button></div> : <div className="field">
                <input
                  type="password"
                  value={draft.key}
                  placeholder={
                    activeProvider?.keyConfigured
                      ? t("已保存，留空不变")
                      : "sk-…"
                  }
                  onChange={(e) => patch({ key: e.target.value })}
                  disabled={busy}
                />
              </div>}
              <div className="ctl"><button className="hob-btn" disabled={busy} onClick={() => void runConnectionTest()}>{t("测试连接")}</button><span className="note">{t("测试会请求模型，可能产生费用。")}</span>{testStatus && tested === fingerprint ? <span className="okline">{testStatus}</span> : null}{testError ? <span className="badline" role="status">{testError}</span> : null}</div>
              <ProviderFoot busy={busy} error={error} dirty={dirty} showUnsaved={!draft.isNew} onCancel={closeSub} onSave={() => void commit()} />
            </>
          )}
          </div>
        </Group>
      ) : (
        <>
          <Group>
            <div className="lbl">{t("连接")}</div><div className="formcard">
            <div className="lbl sub">{t("名称")}</div>
            <div className="field">
              <input
                value={draft.name}
                placeholder={t("例如「我的代理」")}
                onChange={(e) => patch({ name: e.target.value })}
                disabled={busy}
              />
            </div>
            <div className="lbl sub">{t("协议")}</div>
            <div className="ctl">
              <Select
                className="grow"
                value={draft.api}
                onChange={(value) => patch({ api: value as ProviderApi })}
                disabled={busy}
                options={[
                  ...PROVIDER_APIS.map((item) => ({ value: item.key, label: providerApiLabel(item.key) })),
                  ...(PROVIDER_APIS.some((item) => item.key === draft.api) ? [] : [{ value: draft.api, label: providerApiLabel(draft.api) }]),
                ]}
              />
            </div>
            <div className="lbl sub">{t("服务地址")}</div>
            <div className="field">
              <input
                inputMode="url"
                autoComplete="url"
                spellCheck={false}
                value={draft.baseUrl}
                placeholder="http://127.0.0.1:8080/v1"
                onChange={(e) => patch({ baseUrl: e.target.value })}
                disabled={busy}
              />
            </div>
            {liveOAuthStatus?.loggedIn && !changingKey ? (
              <>
                <div className="lbl sub">{t("登录状态")}</div>
                <div
                  className={liveOAuthStatus.refreshFailed ? "badline" : liveOAuthStatus.expired ? "provider-status-warn" : "okline"}
                  role="status"
                  data-provider-oauth-status={liveOAuthStatus.refreshFailed ? "refresh-failed" : liveOAuthStatus.expired ? "expired" : "logged-in"}
                >
                  {liveOAuthStatus.refreshFailed
                    ? localizedOAuthError(liveOAuthStatus)
                    : liveOAuthStatus.expired
                      ? (canRefreshOAuth
                          ? t("已过期（使用时将尝试刷新；若失败请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入）")
                          : t("自定义 OAuth 无法在 Hob 自动刷新，距到期 5 分钟起不可用。请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。"))
                      : t("已登录（OAuth）")}
                </div>
                {customOAuthNearExpiry ? (
                  <div className="provider-status-warn" role="status" data-provider-oauth-near-expiry="true">
                    {t("即将过期：自定义 OAuth 无法在 Hob 自动刷新，距到期 5 分钟起不可用。请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。")}
                  </div>
                ) : null}
                {liveOAuthStatus.expiresAt ? (
                  <div className="note" data-provider-oauth-expires={liveOAuthStatus.expiresAt}>
                    {t("过期时间：{time}", { time: formatOAuthExpiry(liveOAuthStatus.expiresAt) })}
                  </div>
                ) : null}
                {!canRefreshOAuth && liveOAuthStatus.usableUntil && liveOAuthStatus.usableUntil !== liveOAuthStatus.expiresAt ? (
                  <div className="note" data-provider-oauth-usable-until={liveOAuthStatus.usableUntil}>
                    {t("最晚可用时间：{time}（距到期 5 分钟起无法自动刷新）", { time: formatOAuthExpiry(liveOAuthStatus.usableUntil) })}
                  </div>
                ) : null}
                <div className="note">
                  {!canRefreshOAuth
                    ? t("自定义 OAuth 无法在 Hob 自动刷新，距到期 5 分钟起不可用。请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。")
                    : t("Hob 和本机 pi 同时使用同一登录时，一方刷新令牌可能使另一方失效。请尽量避免同时使用。失效后请在本机 pi 重新登录并重新导入。")}
                </div>
                <div className="ctl" style={{ gap: 8, flexWrap: "wrap" }}>
                  <button className="hob-btn" disabled={busy} onClick={() => openSub({ kind: "importProviders", title: t("从本机导入"), targetId: draft.id })}>{t("从本机重新导入")}</button>
                  <button className="hob-btn" disabled={busy || !draft.baseUrl.trim() || !canListCustomModels} onClick={() => void runConnectionTest()}>{t("测试连接")}</button>
                  <button className="hob-btn" disabled={busy} onClick={() => setChangingKey(true)}>{t("改用 API Key")}</button>
                  {testStatus && tested === fingerprint ? <span className="okline">{testStatus}</span> : null}
                  {testError ? <span className="badline" role="status">{testError}</span> : null}
                </div>
              </>
            ) : (
              <>
                <div className="lbl sub">API Key</div>
                {!changingKey ? <div className="ctl"><span className="note">{t("已保存")}</span><button className="hob-btn" onClick={() => setChangingKey(true)}>{t("更换")}</button></div> : <div className="field">
                  <input
                    type="password"
                    value={draft.key}
                    placeholder={
                      activeProvider?.keyConfigured
                        ? t("已保存，留空不变")
                        : "sk-…"
                    }
                    onChange={(e) => patch({ key: e.target.value })}
                    disabled={busy}
                  />
                </div>}
                <div className="ctl" style={{ gap: 8, flexWrap: "wrap" }}>
                  <button className="hob-btn" disabled={busy || !draft.baseUrl.trim() || !canListCustomModels} onClick={() => void runConnectionTest()}>{t("测试连接")}</button>
                  {!canListCustomModels ? (
                    <span className="note">{t("当前协议不支持自动拉取模型列表与连通测试，可直接手动维护模型并保存。")}</span>
                  ) : null}
                  {testStatus && tested === fingerprint ? <span className="okline">{testStatus}</span> : null}
                  {testError ? <span className="badline" role="status">{testError}</span> : null}
                </div>
              </>
            )}
            </div>
          </Group>

          <Group>
            <div className="provider-model-title"><div className="lbl">{t("模型")}</div><span className="sp" /><button className="hob-btn" onClick={() => void runDiscover()} disabled={busy || !draft.baseUrl.trim() || !canListCustomModels}>{busy ? t("正在获取…") : t("获取模型列表")}</button><button className="hob-btn" onClick={() => setManualModel(!manualModel)}>{t("手动添加")}</button></div>
            {discoverError ? <div className="badline" role="status">{discoverError}</div> : null}
            {manualModel ? <ManualModel disabled={busy} onAdd={addModel} /> : null}
            {customModelList.length ? (
              <div className="group-card provider-models">
                {customModelList.map((entry) => entry.kind === "added" ? modelRow(entry.model, true) : (
                  <div className="provider-model" key={entry.model.id}>
                    <div className="provider-model-head">
                      <div className="provider-model-label unadded">
                        <BrandIcon size={28} brand={modelBrand(entry.model.id, entry.model.name, draft.id, draft.name)} />
                        <span className="rmain"><span className="rname">{entry.model.name || entry.model.id}</span></span>
                      </div>
                      <span className="ctl">
                        <button
                          type="button"
                          className="tog off"
                          title={t("添加到服务商")}
                          aria-label={draft.isNew ? t("加入模型") : t("添加到服务商")}
                          aria-pressed={false}
                          disabled={busy}
                          onClick={() => toggleFound(entry.model)}
                        />
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            ) : !manualModel ? <Empty>{t("尚未添加模型")}</Empty> : null}
          </Group>

          {draft.isNew ? (
            <Group>
              <Disclosure
                className="provider-more-disclosure"
                label={t("更多")}
                open={moreOpen}
                onToggle={() => setMoreOpen(!moreOpen)}
              >
                {moreOpen ? (
                  <div className="formcard provider-more-card">
                    <div className="lbl sub">{t("标识")}</div>
                    <div className="field">
                      <input
                        value={draft.id}
                        placeholder={slugOf(draft.name) || "my-proxy"}
                        onChange={(e) => patch({ id: e.target.value })}
                        disabled={busy}
                      />
                    </div>
                  </div>
                ) : null}
              </Disclosure>
            </Group>
          ) : null}

          <ProviderFoot busy={busy} error={error} dirty={dirty} showUnsaved={!draft.isNew} onCancel={closeSub} onSave={() => void commit()} />
        </>
      )}
      {draft.kind === "builtin" && !draft.isNew ? <Group>{builtinModelList(draft.id)}</Group> : null}
      {rosterNotice ? <div className={rosterNotice === t("已保存") ? "okline" : "badline"} role="status">{rosterNotice}</div> : null}
    </>
  );
}

/** 手动填写模型 ID（接口不支持获取模型列表，或需要使用列表外的模型）。 */
function ManualModel({ disabled, onAdd }: { disabled: boolean; onAdd: (id: string) => void }) {
  const [text, setText] = useState("");
  const submit = () => {
    if (!text.trim()) return;
    onAdd(text);
    setText("");
  };
  return (
    <div className="ctl" style={{ gap: 8, marginTop: 10 }}>
      <div className="field" style={{ flex: 1 }}>
        <input
          value={text}
          placeholder={t("手动填写模型 ID，如 gpt-4o-mini")}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") submit();
          }}
          disabled={disabled}
        />
      </div>
      <button className="hob-btn" onClick={submit} disabled={disabled || !text.trim()}>
        {t("添加")}
      </button>
    </div>
  );
}

function ProviderFoot({
  busy,
  error,
  dirty,
  showUnsaved = true,
  onCancel,
  onSave,
}: {
  busy: boolean;
  error: string | null;
  dirty: boolean;
  showUnsaved?: boolean;
  onCancel: () => void;
  onSave: () => void;
}) {
  if (!dirty) return null;
  return (
    <SaveRow saved={false} error={error}>
      {!error && showUnsaved && dirty ? <span className="note">{t("未保存的修改")}</span> : null}
      <button className="hob-btn" onClick={onCancel} disabled={busy}>
        {t("取消")}
      </button>
      <button className="hob-btn hob-btn-primary" onClick={onSave} disabled={busy || !dirty}>
        {busy ? t("正在验证…") : t("保存")}
      </button>
    </SaveRow>
  );
}

/** 设置 → 模型：三层。模型页（默认模型、可用模型）→ 模型详情 / 添加模型。 */
function ModelsSection() {
  const s = useApp();
  const [view, setView] = useState<ModelsView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [providerNames, setProviderNames] = useState<Record<string, string>>({});
  const reload = () => {
    setLoadError(null);
    void loadModelsResult().then((res) => (res.ok ? setView(res.view) : setLoadError(res.error)));
    void loadProviders().then((res) => {
      if (!res.ok) return;
      const pv = res.view;
      const names: Record<string, string> = { [SHARED_PROVIDER]: pv.given?.name ?? t("共用模型") };
      for (const b of pv.builtin) names[b.id] = b.name;
      for (const p of pv.providers) if (p.kind === "custom" && p.name) names[p.id] = p.name;
      for (const pp of pv.pluginProviders ?? []) names[pp.id] = pp.name;
      setProviderNames(names);
    });
  };
  useEffect(() => {
    reload();
  }, [s.settingsTick]);

  if (!view) {
    return (
      <>
        <PageHead title={t("模型")} desc={t("可用模型来自「服务商」，默认模型从可用模型中选择。")} />
        {loadError ? (
          <ErrorState title={t("模型列表加载失败")} error={loadError} onRetry={reload} />
        ) : (
          <DelayedSkeleton kind="detail" />
        )}
      </>
    );
  }
  if (s.sub?.kind === "model") return <ModelDetail view={view} modelRef={s.sub.ref} providerNames={providerNames} />;
  if (s.sub?.kind === "addModels") return <AddModels view={view} providerNames={providerNames} />;
  return <ModelsHome view={view} providerNames={providerNames} />;
}

function modelUseState(entry: RosterEntry, info?: ModelInfo) {
  return {
    scores: scoresOf(entry, info),
    // 共用模型的用途归服务方写，不叫用的人确认
    unconfirmed: !isShared(entry.ref) && (!entry.scores || entry.scoresConfirmed !== true),
  };
}

function ModelUseEditor({ entry, info, update, collapsible = false }: { entry: RosterEntry; info?: ModelInfo; update: (patch: Partial<RosterEntry>) => void; collapsible?: boolean }) {
  const initial = modelUseState(entry, info);
  const [expanded, setExpanded] = useState(!collapsible);
  const [scores, setScores] = useState(initial.scores);
  const [note, setNote] = useState(entry.note);
  // 拖动中只改本地，松手才保存；拖动时不让服务端回来的旧值把滑块拽回去（否则会来回闪）
  const dragging = useRef(false);
  const latest = useRef(scores);
  latest.current = scores;
  useEffect(() => { if (!dragging.current) setScores(modelUseState(entry, info).scores); }, [entry.scores, info]);
  useEffect(() => setNote(entry.note), [entry.note]);
  const save = (next: typeof scores) => update({ scores: next, scoresConfirmed: true });
  const release = () => {
    if (!dragging.current) return;
    dragging.current = false;
    const saved = entry.scores;
    const next = latest.current;
    if (!saved || entry.scoresConfirmed !== true || saved.smart !== next.smart || saved.cost !== next.cost || saved.speed !== next.speed) save(next);
  };
  if (collapsible && !expanded) return <Disclosure className="model-use-disclosure" label={t("用途说明")} count={scoreSummary(initial.scores)} open={false} onToggle={() => setExpanded(true)} />;
  const names = { smart: t("智能程度"), cost: t("成本"), speed: t("速度") } as const;
  const content = (
    <div className="group">
      <div className="note">{t("Hob 按用途选择分派任务的模型。")} {initial.unconfirmed ? t("数值按模型名称推测，请确认。") : ""}</div>
      {(Object.keys(names) as (keyof typeof names)[]).map((kind) => (
        <div className="score-row" key={kind}>
          <div className="score-head">
            <label htmlFor={`${entry.ref}-${kind}`}>{names[kind]}</label>
            <span>{scoreLabel(kind, scores[kind])} · {scores[kind]}%</span>
          </div>
          <input id={`${entry.ref}-${kind}`} className="score-range" type="range" min="0" max="100" step="5" value={scores[kind]}
            onChange={(e) => { dragging.current = true; setScores({ ...latest.current, [kind]: Number(e.target.value) }); }}
            onPointerUp={release} onTouchEnd={release} onKeyUp={release} onBlur={release} />
          <div className="score-ticks">
            {SCORE_STAGES[kind].map((stage) => (
              <button key={stage.value} style={{ left: `${stage.value}%` }} className={stage.value === 0 ? "first" : stage.value === 100 ? "last" : undefined}
                aria-pressed={t(stage.label) === scoreLabel(kind, scores[kind])}
                onClick={() => { const next = { ...latest.current, [kind]: stage.value }; setScores(next); save(next); }}>{stage.label}</button>
            ))}
          </div>
        </div>
      ))}
      <div className="field"><input value={note} onChange={(e) => setNote(e.target.value)} onBlur={() => { if (note !== entry.note) update({ note }); }} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} placeholder={info?.note ?? t("补充说明（选填），如「中文写作特别好」")} /></div>
    </div>
  );
  return collapsible ? <Disclosure className="model-use-disclosure" label={t("用途说明")} count={scoreSummary(initial.scores)} open onToggle={() => setExpanded(false)}>{content}</Disclosure> : content;
}

function backgroundCategoryLabel(category: BackgroundModelCategory): string {
  switch (category) {
    case "assist":
      return t("辅助");
    case "feed":
      return t("动态");
    case "upkeep":
      return t("整理");
    case "proactive":
      return t("主动联系");
  }
}

function backgroundCategoryDesc(category: BackgroundModelCategory, compactionBasic = false): string {
  switch (category) {
    case "assist":
      return t("推荐提问、首页推荐、话题自动起名、头像标志物、头像构思");
    case "feed":
      return t("动态生成与挑选判断");
    case "upkeep":
      // 基础压缩的摘要由引擎用当前会话模型生成，整理模型只剩修复卡片一项用途
      return compactionBasic
        ? t("修复卡片；基础压缩的摘要跟随当前会话模型")
        : t("长对话压缩摘要、修复卡片");
    case "proactive":
      return t("主动巡检：定期看各处状态并主动联系");
  }
}

function backgroundCategoryFollowLabel(category: BackgroundModelCategory): string {
  const role = BACKGROUND_MODEL_FALLBACK[category];
  if (role === "work") return t("跟随任务执行模型");
  if (role === "session") return t("跟随当前会话模型");
  return t("跟随对话模型");
}

/** 模型设置的读写：名单（可用模型）、默认角色和后台功能分类模型。 */
function useModelSettings() {
  const s = useApp();
  const models = s.settings.settings.models;
  const feedback = useSaveFeedback();
  const save = (patch: Partial<typeof models>) => void feedback.save({ models: patch });
  const setRoster = (roster: RosterEntry[]) => save({ roster });
  const update = (ref: string, patch: Partial<RosterEntry>) =>
    void feedback.save((current) => ({ models: { roster: current.models.roster.map((entry) => entry.ref === ref ? { ...entry, ...patch } : entry) } }));
  /** 这个模型当前担任的默认角色。 */
  const roles = (ref: string) =>
    [
      models.conversation.ref === ref ? t("对话") : null,
      models.work.ref === ref ? t("任务执行") : null,
      models.vision?.ref === ref ? t("视图模型") : null,
      ...BACKGROUND_MODEL_CATEGORIES.map((category) =>
        savedBackgroundModel(models, category)?.ref === ref ? backgroundCategoryLabel(category) : null,
      ),
    ].filter((role): role is string => role !== null);
  return { models, save, setRoster, update, roles, feedback };
}

function ModelsHome({ view, providerNames = {} }: { view: ModelsView; providerNames?: Record<string, string> }) {
  const providers = useApp().settings.settings.providers;
  const { models, save, roles, feedback } = useModelSettings();
  const compactionMode = compactionModeOf(models);
  const compactionBasic = compactionMode === "basic";
  const byRef = new Map(view.models.map((model) => [model.ref, model]));
  const providerLabel = (providerId?: string) => (providerId ? providerNames[providerId] ?? providerId : "");
  const pickOptions = (current: string) => [
    ...(models.roster.length ? [] : [{ value: "", text: t("未设置") }]),
    ...models.roster
      .filter((entry) => byRef.has(entry.ref) || entry.ref === current)
      .map((entry) => {
        const info = byRef.get(entry.ref);
        return {
          value: entry.ref,
          text: modelName(entry.ref, view.models),
          meta: info ? providerLabel(info.provider) : undefined,
          icon: <BrandIcon size={20} brand={brandForRef(entry.ref, view.models, providers)} />,
        };
      }),
  ];
  const role = (key: "conversation" | "work", label: string, pickLabel: string) => (
    <div className="mline">
      <span className="k">{label}</span>
      <span className="vals">
        <ValuePick
          value={models[key].ref}
          label={pickLabel}
          options={pickOptions(models[key].ref)}
          onChange={(ref) => save({ [key]: { ref, thinking: fitThinking(byRef.get(ref), models[key].thinking) } })}
        />
        <ThinkingPicker
          value={fitThinking(byRef.get(models[key].ref), models[key].thinking)}
          model={byRef.get(models[key].ref)}
          onChange={(thinking) => save({ [key]: { ...models[key], thinking } })}
        />
      </span>
    </div>
  );
  const defaultThinkingFor = (category: BackgroundModelCategory, ref: string): ThinkingLevel => {
    if (category === "assist") return "off";
    const info = byRef.get(ref);
    const entry = models.roster.find((item) => item.ref === ref);
    const preferred = category === "feed" ? (entry?.thinking ?? models.work.thinking) : "off";
    return fitThinking(info, preferred);
  };
  const backgroundRow = (category: BackgroundModelCategory, compactionBasic = false) => {
    const saved = savedBackgroundModel(models, category);
    const currentRef = saved?.ref ?? "";
    const info = currentRef ? byRef.get(currentRef) : undefined;
    const label = backgroundCategoryLabel(category);
    const options = [{ value: "", text: backgroundCategoryFollowLabel(category) }, ...pickOptions(currentRef)];
    return (
      <div className="mline bg-model-row" key={category}>
        <span className="rmain">
          <span className="rname">{label}</span>
          <span className="rprov">{backgroundCategoryDesc(category, compactionBasic)}</span>
        </span>
        <span className="vals">
          <ValuePick
            value={currentRef}
            label={t("{name}模型", { name: label })}
            options={options}
            onChange={(ref) =>
              save({
                background: {
                  [category]: ref ? { ref, thinking: defaultThinkingFor(category, ref) } : { ref: "", thinking: "off" },
                },
              })
            }
          />
          {category !== "assist" && currentRef ? (
            <ThinkingPicker
              value={fitThinking(info, saved?.thinking ?? "off")}
              model={info}
              onChange={(thinking) => save({ background: { [category]: { ref: currentRef, thinking } } })}
            />
          ) : null}
        </span>
      </div>
    );
  };

  const visionRef = models.vision?.ref ?? "";
  const visionOptions = [
    { value: "", text: t("关闭（不启用）") },
    ...pickOptions(visionRef).filter((option) => option.value !== "" && (byRef.get(option.value)?.input.includes("image") || !byRef.has(option.value))),
  ];
  return (
    <>
      <PageHead title={t("模型")} desc={t("可用模型来自「服务商」，默认模型从可用模型中选择。")} />
      <SaveFeedback message={feedback.message} toast />

      <Group>
        <div className="lbl">{t("默认模型")}</div>
        <div className="group-card settings-card">
          {role("conversation", t("对话"), t("对话模型"))}
          {role("work", t("任务执行"), t("默认任务模型"))}
          <div className="mline">
            <span className="k">{t("视图模型")}</span>
            <span className="vals">
              <ValuePick
                value={visionRef}
                label={t("视图模型")}
                options={visionOptions}
                onChange={(ref) => save({ vision: ref ? { ref, thinking: fitThinking(byRef.get(ref), "off") } : { ref: "", thinking: "off" } })}
              />
            </span>
          </div>
        </div>
        <div className="note">{t("助手分派任务时未指定模型，使用任务执行的模型。")}</div>
        <div className="note">{t("视图模型：对话或任务的模型不能看图时，先把图片交给它转成文字描述；不选则不启用。")}</div>
        <div className="lbl">{t("任务的思考档")}</div>
        <Seg items={[{ key: "auto", label: t("助手按任务选择") }, { key: "fixed", label: t("固定使用默认档") }]} value={models.thinkingChoice ?? "auto"} onChange={(thinkingChoice) => save({ thinkingChoice })} />
        <div className="note">{t("按任务选择时，助手会给简单的活用低档、复杂的活用高档；固定时一律使用上面设置的默认档。")}</div>
      </Group>

      <Group>
        <div className="lbl">{t("后台功能")}</div>
        <div className="group-card settings-card">
          {BACKGROUND_MODEL_CATEGORIES.map((category) => backgroundRow(category, compactionBasic))}
        </div>
        <div className="note">{compactionBasic
          ? t("未单独指定时，辅助、主动联系跟随对话模型，动态跟随任务执行模型，整理跟随当前会话模型；压缩方式为基础压缩时，压缩摘要不单独使用整理模型。")
          : t("未单独指定时，辅助、主动联系跟随对话模型，动态跟随任务执行模型，整理跟随当前会话模型；所选模型不可用或整理模型窗口放不下时自动退回对应模型。")}</div>
        <div className="lbl">{t("压缩方式")}</div>
        <Seg
          items={[{ key: "smart", label: t("智能压缩") }, { key: "basic", label: t("基础压缩") }]}
          value={compactionMode}
          onChange={(compaction) => save({ compaction })}
        />
        <div className="note">{compactionMode === "basic"
          ? t("上下文快满时才压缩，保留最近一段对话，用系统内置的写法生成摘要；不提前精简旧内容，也不做闲置整理，行为简单可预期。")
          : t("提前压缩长对话：先把旧的工具结果缩成要点，再由「整理」模型写摘要，摘要失败时留一份简版小结；会话闲置时也会自动整理。记得更全，发出去的上下文更少。")}</div>
      </Group>

      <Group>
        <div className="lbl">{t("可用模型")}</div>
        <div className="group-card settings-card">
          {/* 停止提供的共用模型不列出来：用的人管不了它，放回来时自己会回来 */}
          {models.roster.filter((entry) => byRef.has(entry.ref) || !isShared(entry.ref)).map((entry) => {
            const info = byRef.get(entry.ref);
            const name = info?.name ?? entry.ref;
            const usage = modelUseState(entry, info);
            return (
              <button
                className={`list-row model-row${info ? "" : " gone"}`}
                key={entry.ref}
                onClick={() => openSub({ kind: "model", ref: entry.ref, title: name })}
              >
                <span className="mtop">
                  <BrandIcon size={28} brand={brandForRef(entry.ref, view.models, providers)} />
                  <span className="mname">{name}</span>
                  <span className="sp" />
                  {info ? <CapIcons info={info} /> : <span className="mbad">{t("不可用")}</span>}
                  <Icon name="chev" size={14} />
                </span>
                <span className="mprev">
                  {roles(entry.ref).map((label) => (
                    <span className="mrole" key={label}>
                      {label}
                    </span>
                  ))}
                  {info?.provider.startsWith("plugin-") ? `${providerLabel(info.provider)} · ` : ""}
                  {scoreSummary(usage.scores)}
                  {models.roster.length > 1 && usage.unconfirmed ? <span className="model-use-warning">{t("请确认用途")}</span> : null}
                  {!info ? ` · ${t("该模型的服务商已删除或未配置 Key")}` : null}
                </span>
              </button>
            );
          })}
          <button className="maddrow" onClick={() => openSub({ kind: "addModels", title: t("添加模型") })}>
            <Icon name="plus" size={16} />
            {t("添加模型")}
          </button>
        </div>
        <div className="note">{t("助手分派任务时，按用途说明在可用模型中选择。")}</div>
      </Group>
    </>
  );
}

function ModelDetail({ view, modelRef, providerNames }: { view: ModelsView; modelRef: string; providerNames: Record<string, string> }) {
  const { models, setRoster, update, roles, feedback } = useModelSettings();
  const [confirming, setConfirming] = useState(false);
  const entry = models.roster.find((item) => item.ref === modelRef);
  useEffect(() => {
    if (!entry) closeSub();
  }, [entry]);
  if (!entry) return null;
  const info = view.models.find((model) => model.ref === modelRef);
  const used = roles(modelRef);

  return (
    <>
      <SubBack />
      <PageHead title={info?.name ?? modelRef} desc={isShared(modelRef) ? undefined : <span className="mono">{modelRef}</span>} />
      <SaveFeedback message={feedback.message} toast />

      <Group>
        <div className="lbl">{t("用途说明")}</div>
        <ModelUseEditor entry={entry} info={info} update={(patch) => update(modelRef, patch)} />
      </Group>

      {info?.reasoning ? (
        <Group>
          <div className="group-card settings-card">
            <div className="mline">
              <span className="k">{t("分派时的思考强度")}</span>
              <ThinkingPicker
                value={fitThinking(info, entry.thinking ?? models.work.thinking)}
                model={info}
                onChange={(thinking) => update(modelRef, { thinking })}
              />
            </div>
          </div>
          <div className="note">{t("助手把任务分派给这个模型时使用。作为默认模型时，以「默认模型」中的设置为准。")}</div>
        </Group>
      ) : null}

      <Group>
        <div className="lbl">{t("信息")}</div>
        <div className="kvcard">
          <div className="kvrow">
            <span className="k">{t("服务商")}</span>
            <span className="v">{info ? providerNames[info.provider] ?? info.provider : t("不可用")}</span>
          </div>
          {info ? (
            <>
              <div className="kvrow">
                <span className="k kicon">
                  <Icon name="image" size={14} />
                  {t("图片输入")}
                </span>
                <span className="v">{info.input.includes("image") ? t("支持") : t("不支持")}</span>
              </div>
              <div className="kvrow">
                <span className="k kicon">
                  <Icon name="bulb" size={14} />
                  {t("推理")}
                </span>
                <span className="v">{info.reasoning ? t("支持") : t("不支持")}</span>
              </div>
              <div className="kvrow">
                <span className="k">{t("上下文")}</span>
                <span className="v">{contextText(info.contextWindow)}</span>
              </div>
            </>
          ) : null}
        </div>
      </Group>

      <Group>
        <div className="lbl">{t("危险操作")}</div>
        <div className="group-card settings-card">
          {confirming ? <div className="ctl" style={{ flexWrap: "wrap", padding: 12 }}><span>{t("确定从可用模型中移除？")}</span><button className="hob-btn" onClick={() => setConfirming(false)}>{t("取消")}</button><button className="hob-btn hob-btn-danger" onClick={() => setRoster(models.roster.filter((item) => item.ref !== modelRef))}>{t("确认移除")}</button></div> : <button className="mline danger" disabled={used.length > 0} onClick={() => setConfirming(true)}>{t("从可用模型中移除")}</button>}
        </div>
        {used.length ? (
          <div className="note">{t("这是 {roles} 的默认模型。要移除，请先在「默认模型」中更换。", { roles: used.join(t("和")) })}</div>
        ) : null}
      </Group>
    </>
  );
}

function AddModels({ view, providerNames = {} }: { view: ModelsView; providerNames?: Record<string, string> }) {
  const providers = useApp().settings.settings.providers;
  const providerName = (id: string) => {
    if (providerNames[id]) return providerNames[id];
    const provider = providers.find((item) => item.id === id);
    return provider?.kind === "custom" ? provider.name : undefined;
  };
  const { models, setRoster, roles, update, feedback } = useModelSettings();
  const [query, setQuery] = useState("");
  const chosen = new Set(models.roster.map((entry) => entry.ref));
  // 服务商一开始都收起，用户点开哪个看哪个
  const [openGroups, setOpenGroups] = useState<string[]>([]);
  const groups = groupByProvider(filterModels(view.models, query));
  const searching = query.trim().length > 0;
  const toggleGroup = (provider: string) =>
    setOpenGroups((list) => (list.includes(provider) ? list.filter((item) => item !== provider) : [...list, provider]));
  const toggle = (model: ModelInfo) =>
    setRoster(
      chosen.has(model.ref)
        ? models.roster.filter((entry) => entry.ref !== model.ref)
        : [
            ...models.roster,
            { ref: model.ref, note: "", ...(isShared(model.ref) ? {} : { scores: guessModelScores(model), scoresConfirmed: false }), ...(model.reasoning ? { thinking: fitThinking(model, "medium") } : {}) },
          ],
    );

  return (
    <>
      <SubBack />
      <PageHead title={t("添加模型")} desc={t("「服务商」提供的全部模型，已勾选的已在可用模型中。")} />
      <SaveFeedback message={feedback.message} toast />
      {view.models.length === 0 ? (
        <Group>
          <Empty>{canUseOwnKeys(getState().me) ? t("尚无可用模型。请先在「服务商」中配置服务商并填写 API Key。") : t("模型服务暂不可用，请稍后再试。")}</Empty>
          {canUseOwnKeys(getState().me) ? <div className="ctl">
            <button className="hob-btn" onClick={() => setSection("providers")}>
              {t("配置服务商")}
            </button>
          </div> : null}
        </Group>
      ) : (
        <div className="madd-list">
          <label className="mfind group-card">
            <Icon name="search" size={15} />
            <input value={query} placeholder={t("搜索名称或引用，如 claude")} onChange={(e) => setQuery(e.target.value)} />
          </label>
          {groups.length === 0 ? (
            <div className="group-card"><Empty>{t("没有匹配的模型。")} </Empty></div>
          ) : (
            groups.map((group) => {
              const open = searching || openGroups.includes(group.provider);
              const picked = group.models.filter((model) => chosen.has(model.ref)).length;
              return (
                <Disclosure
                  key={group.provider}
                  className="mgroup-disclosure"
                  label={<span className="provider-model-label"><BrandIcon size={28} brand={providerBrand(group.provider, providerName(group.provider), group.models)} /><span className="n">{providerName(group.provider) ?? group.provider}</span></span>}
                  count={picked ? t("已加入 {picked} / {total}", { picked, total: group.models.length }) : t("{n} 个模型", { n: group.models.length })}
                  open={open}
                  onToggle={() => toggleGroup(group.provider)}
                >
                  {group.models.map((model) => {
                    const on = chosen.has(model.ref);
                    const locked = roles(model.ref).length > 0;
                    const entry = models.roster.find((item) => item.ref === model.ref);
                    return (
                      <div key={model.ref}>
                        <button
                          className={`madd${on ? " on" : ""}`}
                          disabled={locked}
                          title={locked ? t("默认模型不能在这里移除") : on ? t("从可用模型中移除") : t("加入可用模型")}
                          onClick={() => toggle(model)}
                        >
                          <BrandIcon size={22} brand={modelBrand(model.id, model.name, model.provider, providerName(model.provider))} />
                          <span className="mname">{model.name}</span>
                          <CapIcons info={model} />
                          <Icon name={on ? "check" : "plus"} size={16} className="mtog" />
                        </button>
                        {entry ? <div className="model-use-inline"><ModelUseEditor entry={entry} info={model} collapsible update={(patch) => update(model.ref, patch)} /></div> : null}
                      </div>
                    );
                  })}
                </Disclosure>
              );
            })
          )}
        </div>
      )}
    </>
  );
}

function WorkSection() {
  const s = useApp();
  const work = s.settings.settings.work;
  const feedback = useSaveFeedback();
  const save = (patch: Partial<typeof work>) => feedback.save({ work: patch });

  return (
    <>
      <PageHead title={t("任务")} desc={t("任务并行数、无响应判定时间，以及全部任务的任务记录。")} />

      <Group>
        <div className="lbl">{t("最大并行任务数")}</div>
        <div className="ctl">
          <Select value={String(work.maxJobs)} onChange={(value) => void save({ maxJobs: Number(value) })} options={[1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ value: String(n), label: String(n) }))} />
        </div>
        <div className="note">{t("同时运行的最大任务数，超出后排队。")}</div>
        <SaveFeedback message={feedback.message} />
      </Group>

      <Group>
        <div className="lbl">{t("无响应判定时间")}</div>
        <div className="lbl sub">{t("任务")}</div>
        <div className="ctl">
          <AutoField ariaLabel={t("任务无响应判定时间（分钟）")} value={String(work.jobStallMinutes)} onEdit={feedback.clear} onSave={(value) => save({ jobStallMinutes: Number(value) })} />
          <span className="note">{t("分钟")}</span>
        </div>

        <div className="lbl sub">{t("助手回复")}</div>
        <div className="ctl">
          <AutoField ariaLabel={t("助手回复无响应判定时间（分钟）")} value={String(work.routerStallMinutes)} onEdit={feedback.clear} onSave={(value) => save({ routerStallMinutes: Number(value) })} />
          <span className="note">{t("分钟")}</span>
        </div>
        <SaveFeedback message={feedback.message} />
        <div className="note">{t("修改后立即生效，无需重启。")}</div>
      </Group>

      <Group>
        <div className="lbl">{t("任务记录")}</div>
        <div className="ctl">
          <button className="hob-btn" onClick={() => openJobs()}>
            {t("查看全部任务")}
          </button>
        </div>
        <div className="note">{t("可查看每个任务的完整执行过程。")}</div>
      </Group>
    </>
  );
}

/**
 * 设置 → 后台功能：不用用户开口、自己调用模型的功能都在这一个列表里，一行一个开关。
 * 动态和主动联系开着时，行下面展开它们原来的细项；每行右边写最近 7 天花了多少（没有就不写）。
 */
function BackgroundSection() {
  useEffect(ensureFeedWatch, []);
  const s = useApp();
  const feedback = useSaveFeedback();
  const general = s.settings.settings.general;
  const background = backgroundSettings(general);
  const proactive = proactiveSettings(general);
  const feed = feedSettings(general);
  const avatarAuto = general.avatarAutoGenerate !== false;
  const [usage, setUsage] = useState<UsageView | null>(null);

  useEffect(() => {
    let live = true;
    void loadUsage("week").then((result) => {
      if (live && result.ok) setUsage(result.view);
    });
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    void loadFeedWatch();
  }, []);

  const saveBackground = (next: Partial<BackgroundSettings>) => void feedback.save({ general: { background: next } });
  const saveProactive = (next: Partial<ProactiveSettings>) => void feedback.save({ general: { proactive: next } });
  const saveFeed = (next: Partial<FeedSettings>) => void feedback.save({ general: { feed: next } });

  /** 最近 7 天（按设置时区的今天往前数 6 天）这个来源花了多少；没有调用就不返回。 */
  const recentCost = (source: UsageSource): string | undefined => {
    if (!usage) return undefined;
    const today = new Intl.DateTimeFormat("sv-SE", { timeZone: usage.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    const first = new Date(Date.parse(`${today}T00:00:00Z`) - 6 * 86_400_000).toISOString().slice(0, 10);
    const rows = usage.rows.filter((row) => row.source === source && row.day >= first);
    if (!rows.length) return undefined;
    let cost = 0;
    let priced = false;
    for (const row of rows) {
      const price = usage.prices.models[row.model]?.price;
      if (!price) continue;
      priced = true;
      cost += usageRowCost(row, price);
    }
    const text = priced ? (cost > 0 && cost < 0.01 ? "<$0.01" : `$${cost.toFixed(2)}`) : "—";
    return t("近 7 天 {cost}", { cost: text });
  };

  const costText = (source?: UsageSource) => (source ? recentCost(source) : undefined);

  /** 一行功能：名字、做什么和什么时候花 token、开关；右边是最近 7 天的花费。 */
  const featureRow = (key: string, label: string, what: string, on: boolean, onToggle: () => void, source?: UsageSource) => {
    const cost = costText(source);
    return (
      <div className="hob-row" key={key}>
        <div className="rmain">
          <div className="rname">{label}</div>
          <div className="rprov">{what}</div>
        </div>
        {cost ? <span className="hob-row-value">{cost}</span> : null}
        <button
          type="button"
          className={`tog${on ? "" : " off"}`}
          aria-label={label}
          aria-pressed={on}
          title={on ? t("关闭{name}", { name: label }) : t("开启{name}", { name: label })}
          onClick={onToggle}
        />
      </div>
    );
  };

  /** 开关下面的一条细项：左边名字，右边原来的控件。 */
  const detailRow = (key: string, label: string, control: ReactNode, note?: string) => (
    <div className="hob-row" key={key}>
      <div className="rmain">
        <div className="rname">{label}</div>
        {note ? <div className="rprov">{note}</div> : null}
      </div>
      {control}
    </div>
  );

  return (
    <>
      <PageHead title={t("后台功能")} desc={t("这些功能无需触发，会自动在后台调用模型。关闭后不再调用，也不产生费用；已停用的功能不占用当日次数。")} />

      <Group>
        <div className="hob-group">
          {featureRow(
            "feed",
            t("动态"),
            t("助手整理一份关注清单，程序定时按清单查询，查到新内容时再由模型判断，结果显示在动态页。"),
            feed.enabled,
            () => saveFeed({ enabled: !feed.enabled }),
            "feed",
          )}
          {feed.enabled
            ? detailRow(
                "feed-limit",
                t("每日条数上限"),
                <Select
                  value={String(feed.dailyLimit)}
                  onChange={(value) => saveFeed({ dailyLimit: Number(value) })}
                  options={[
                    { value: "3", label: "3" },
                    { value: "5", label: "5" },
                    { value: "10", label: "10" },
                  ]}
                />,
              )
            : null}
          {feed.enabled
            ? detailRow(
                "feed-search-budget",
                t("每日巡查搜索上限"),
                <Select
                  value={String(feed.searchBudget)}
                  onChange={(value) => saveFeed({ searchBudget: Number(value) })}
                  options={FEED_SEARCH_BUDGETS.map((n) => ({ value: String(n), label: String(n) }))}
                />,
                t("关注清单中的搜索词按此次数在一天内平均轮询，安静时段不搜索。GitHub、RSS 和网页直接访问来源网站，不计入次数。"),
              )
            : null}
          {(() => {
            if (s.feedWatchError) {
              return (
                <div className="hob-row" key="feed-watch" data-feed-watch="">
                  <div className="rmain"><div className="rprov">{t("关注清单加载失败：{error}", { error: s.feedWatchError })}</div></div>
                </div>
              );
            }
            if (!s.feedWatch) return null;
            const total = s.feedWatch.groups.reduce((sum, group) => sum + group.items.length, 0);
            if (!total) {
              return (
                <div className="hob-row" key="feed-watch" data-feed-watch="">
                  <div className="rmain"><div className="rprov">{t("暂无关注内容，助手会在对话中协助整理")}</div></div>
                </div>
              );
            }
            return (
              <button type="button" className="hob-row" key="feed-watch" data-feed-watch="" onClick={openFeedWatch}>
                <div className="rmain"><div className="rname">{t("正在关注 {n} 项，在动态页查看", { n: total })}</div></div>
                <Icon name="chev" size={15} className="hob-row-chevron" />
              </button>
            );
          })()}

          {featureRow(
            "proactive",
            t("主动联系"),
            t("定期检查各处状态，有值得告知的内容时主动联系，也可提前准备资料和草稿，结果放入动态。"),
            proactive.enabled,
            () => saveProactive({ enabled: !proactive.enabled }),
            "proactive",
          )}
          {proactive.enabled ? (
            <Fragment>
              {detailRow(
                "proactive-interval",
                t("巡查间隔"),
                <Select
                  value={String(proactive.intervalMinutes)}
                  onChange={(value) => saveProactive({ intervalMinutes: Number(value) })}
                  options={[
                    { value: "30", label: t("30 分钟") },
                    { value: "60", label: t("1 小时") },
                    { value: "120", label: t("2 小时") },
                    { value: "240", label: t("4 小时") },
                  ]}
                />,
              )}
              {detailRow(
                "proactive-limit",
                t("每日主动联系上限"),
                <Select
                  value={String(proactive.dailyLimit)}
                  onChange={(value) => saveProactive({ dailyLimit: Number(value) })}
                  options={[
                    { value: "1", label: "1" },
                    { value: "2", label: "2" },
                    { value: "3", label: "3" },
                    { value: "5", label: "5" },
                    { value: "0", label: t("不限") },
                  ]}
                />,
              )}
              {detailRow(
                "proactive-actions",
                t("每日主动任务上限"),
                <Select value={String(proactive.actionLimit ?? 2)}
                  onChange={(value) => saveProactive({ actionLimit: Number(value) })}
                  options={[{ value: "0", label: t("关闭") }, { value: "1", label: "1" }, { value: "2", label: "2" }, { value: "4", label: "4" }]} />,
              )}
              {detailRow(
                "proactive-quiet",
                t("安静时段"),
                <Fragment>
                  <input className="proactive-time" type="time" value={proactive.quietStart} onChange={(event) => event.target.value && saveProactive({ quietStart: event.target.value })} />
                  <span className="hob-row-value">{t("到")}</span>
                  <input className="proactive-time" type="time" value={proactive.quietEnd} onChange={(event) => event.target.value && saveProactive({ quietEnd: event.target.value })} />
                </Fragment>,
              )}
            </Fragment>
          ) : null}

          {featureRow(
            "follow-up",
            t("推荐提问"),
            t("每轮结束后生成几条可能的后续提问，显示在输入框上方。每轮调用一次推荐提问模型。"),
            background.followUp,
            () => saveBackground({ followUp: !background.followUp }),
            "follow-up",
          )}
          {featureRow(
            "home",
            t("首页推荐"),
            t("根据进行中的事项生成推荐提问，显示在首页输入框下方。仅在内容变化时调用模型。"),
            background.homeSuggestions,
            () => saveBackground({ homeSuggestions: !background.homeSuggestions }),
            "home",
          )}
          {featureRow(
            "sediment",
            t("任务结束提示沉淀技能"),
            t("任务完成时在结果中提醒助手回顾，并将有价值的做法保存为技能。关闭后不再提醒，仍可在任务详情中手动回顾。"),
            background.sedimentHint,
            () => saveBackground({ sedimentHint: !background.sedimentHint }),
          )}
          {featureRow(
            "topic-name",
            t("话题自动起名"),
            t("新建话题没写标题时，用第一条消息生成标题。每次新建话题调用一次。"),
            background.topicName,
            () => saveBackground({ topicName: !background.topicName }),
            "topic-name",
          )}
          {featureRow(
            "look",
            t("新建助手时选头像标志物"),
            t("新助手没有标志物时让模型选一个，以后画头像时用。新建助手和生成头像时各调用一次。"),
            background.lookEmblem,
            () => saveBackground({ lookEmblem: !background.lookEmblem }),
            "look",
          )}
          {featureRow(
            "avatar-auto",
            t("头像自动生成"),
            t("助手选择的头像在当前这套中尚无图片时，自动绘制一张。通过图像生成接口调用，按张计费。"),
            avatarAuto,
            () => void feedback.save({ general: { avatarAutoGenerate: !avatarAuto } }),
          )}

          <button type="button" className="hob-row" onClick={() => setSection("memory")}>
            <span className="rmain">
              <span className="rname">{t("自动记忆")}</span>
              <span className="rprov">{t("助手把值得记的事写进长期记忆。记什么由记忆提供者决定；不记时在记忆设置里选「关闭」。")}</span>
            </span>
            <span className="hob-row-value">{t("记忆设置")}</span>
            <Icon name="chev" size={14} className="hob-row-chevron" />
          </button>
        </div>
        <SaveFeedback message={feedback.message} />
      </Group>
    </>
  );
}

/** 设置 → 通知：本机推送开关、已订阅设备、测试、iOS 说明。 */
function PushSection() {
  const s = useApp();
  const feedback = useSaveFeedback();
  const [view, setView] = useState<PushView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [endpoint, setEndpoint] = useState<string | null>(null);
  const [confirmEndpoint, setConfirmEndpoint] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const supportIssue = pushSupportIssue();
  const supported = supportIssue === null;

  const refreshSubscribed = () =>
    void currentSubscription().then((subscription) => setEndpoint(subscription?.endpoint ?? null));

  const reload = () => {
    setLoadError(null);
    void loadPush().then((result) => (result.ok ? setView(result.view) : setLoadError(result.error)));
    refreshSubscribed();
  };

  useEffect(() => {
    reload();
  }, []);

  if (!view) {
    return (
      <>
        <PageHead title={t("通知")} desc={t("本机推送与已订阅的设备。")} />
        {loadError ? (
          <ErrorState title={t("推送设置加载失败")} error={loadError} onRetry={reload} />
        ) : (
          <DelayedSkeleton kind="detail" />
        )}
      </>
    );
  }

  const denied = supported && typeof Notification !== "undefined" && Notification.permission === "denied";
  const on = Boolean(endpoint && view.devices.some((device) => device.endpoint === endpoint));

  const toggle = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const result = on ? await disconnectPush() : await connectPush();
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setView(result.view);
      refreshSubscribed();
      setDone(on ? t("此设备将不再接收推送") : t("此设备将接收推送"));
    } finally {
      setBusy(false);
    }
  };

  const drop = async (target: string) => {
    const result = await removePushDevice(target);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setView(result.view);
    setConfirmEndpoint(null);
    refreshSubscribed();
  };

  const test = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const result = await sendTestPush();
      if (!result.ok) {
        setError(result.error);
        return;
      }
      if (result.sent) setDone(t("测试通知已发送"));
      else if (result.removed) {
        // 订阅已经失效被服务端删了：刷新列表，开关会显示成关
        setError(t("这台设备的订阅已失效，已移除；请重新开启本机推送"));
        void loadPush().then((next) => next.ok && setView(next.view));
      } else setDone(t("未发送：这台设备尚未订阅"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHead title={t("通知")} desc={t("本机推送与已订阅的设备。")} />

      <Group>
        <div className="lbl">{t("本机推送")}</div>
        {supported ? (
          <div className="ctl">
            <span style={{ fontSize: "var(--fs-base)" }}>{t("需要我回答或做完时通知我")}</span>
            <span className="sp" />
            <button
              className={`tog${on ? "" : " off"}`}
              title={on ? t("关闭本机推送") : t("开启本机推送")}
              onClick={() => void toggle()}
              disabled={busy}
            />
          </div>
        ) : (
          <div className="sline">
            {supportIssue === "insecure-context"
              ? t("推送需要 HTTPS，请使用 HTTPS 访问 Hob。")
              : t("这个浏览器不支持推送：请使用 Chrome、Edge、Safari 16.4+，或在 iPhone 上将 Hob 添加到主屏幕。")}
          </div>
        )}
        {denied ? (
          <div className="note">
            {t("浏览器已拒绝通知权限：点击地址栏左侧的图标 → 通知 → 允许，然后刷新本页并重新开启。")}
          </div>
        ) : null}
        <div className="note">{t("页面在前台时不推送，页面不在前台或锁屏时才推送。各助手还需在助手设置中开启「需要我回答或做完时通知我」。")}</div>
        <div className="note">{t("在 iPhone 上需先将 Hob 添加到主屏幕，再从主屏幕打开才能接收推送。")}</div>
        <div className="note">{t("动态、主动联系和其他后台功能已移到设置 → 后台功能。")}</div>
      </Group>

      <Group>
        <div className="lbl">{t("已订阅的设备")}</div>
        {view.devices.length ? (
          <div className="hob-group devices">
            {view.devices.map((device) => (
              <div className="hob-row dev" key={device.endpoint}>
                <span className="n">{device.label}</span>
                <span className="tm">{fmtWhen(device.createdAt)}</span>
                <span className="sp" />
                {confirmEndpoint === device.endpoint ? <span className="dev-actions"><span className="note">{t("确认删除？")}</span><button className="hob-btn hob-btn-sm" onClick={() => setConfirmEndpoint(null)}>{t("取消")}</button><button className="hob-btn hob-btn-sm hob-btn-danger" onClick={() => void drop(device.endpoint)}>{t("确认删除")}</button></span> : <button className="del" title={t("删除这台设备")} onClick={() => setConfirmEndpoint(device.endpoint)}>{t("删除")}</button>}
              </div>
            ))}
          </div>
        ) : (
          <Empty>{t("暂无已订阅的设备")}</Empty>
        )}
        <div className="ctl">
          <button className="hob-btn" onClick={() => void test()} disabled={busy || !view.devices.length}>
            {t("发送测试通知")}
          </button>
          {done && !error ? <span className="okline">{done}</span> : null}
          {error ? <span className="badline">{error}</span> : null}
        </div>
      </Group>

      {canHost(s.me) ? <Group>
        <div className="lbl">{t("推送服务联系邮箱（选填）")}</div>
        <AutoField ariaLabel={t("推送服务联系邮箱（选填）")} type="email" autoComplete="email" placeholder="name@example.com" value={s.settings.settings.push.email} onEdit={feedback.clear} onSave={(email) => feedback.save({ push: { email: email.trim() } })} />
        <SaveFeedback message={feedback.message} />
        <div className="note">{t("推送服务使用此地址联系你；留空使用 Hob 的项目主页。")}</div>
      </Group> : null}
    </>
  );
}

const normalizeBase = (value: string) => value.trim().replace(/\/+$/, "");

export function MemorySection() {
  const s = useApp() as ReturnType<typeof useApp> | undefined;
  const settingsTick = s?.settingsTick ?? 0;
  const [config, setConfig] = useState<MemoryConfig | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draftProvider, setDraftProvider] = useState<MemoryProvider | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(false), 3000);
    return () => clearTimeout(timer);
  }, [saved]);

  const reload = async (options?: { preserveError?: boolean }) => {
    const result = await loadMemory();
    if (result.ok) {
      setConfig(result.config);
      setLoadError(null);
      setDraftProvider(null);
      if (!options?.preserveError) setError(null);
    } else {
      setLoadError(result.error);
    }
  };

  useEffect(() => {
    void reload();
  }, [settingsTick]);

  if (!config) {
    return (
      <>
        <PageHead title={t("记忆")} desc={t("所有助手共用同一份长期记忆。")} />
        {loadError ? (
          <ErrorState
            title={t("记忆设置加载失败")}
            error={loadError}
            onRetry={() => {
              setLoadError(null);
              void reload();
            }}
          />
        ) : (
          <DelayedSkeleton kind="detail" />
        )}
      </>
    );
  }

  const shown = draftProvider ?? config.provider;
  const activeDesc = getMemoryProviderPanel(config.provider);
  const shownDesc = getMemoryProviderPanel(shown);

  const changeProvider = async (next: MemoryProvider) => {
    if (busy) return;
    if (next === config.provider) {
      setDraftProvider(null);
      setError(null);
      return;
    }
    setError(null);
    setSaved(false);
    const target = getMemoryProviderPanel(next);
    if (!target.isReady(config)) {
      setDraftProvider(next);
      return;
    }
    setBusy(true);
    const result = await saveMemoryProvider(config.revision, next);
    setBusy(false);
    if (!result.ok) {
      setError(result.error);
      if (result.conflict || /已刷新/.test(result.error)) void reload({ preserveError: true });
      return;
    }
    setConfig(result.config);
    setDraftProvider(null);
    setSaved(true);
  };

  const Panel = shownDesc.Panel;

  return (
    <>
      <PageHead
        title={t("记忆")}
        desc={t("所有助手共用同一份长期记忆。")}
      />

      <Group>
        <div className="lbl">{t("提供者")}</div>
        {/* 几个人共用的服务器上，外接记忆由管理员定；早先接好的接着用，只能换回本地 */}
        {canHost(s?.me) || config.provider !== "local" ? <Seg
          items={MEMORY_PROVIDER_PANELS.filter((item) => canHost(s?.me) || item.key === "local" || item.key === config.provider).map((item) => ({ key: item.key, label: item.label() }))}
          value={shown}
          onChange={(next) => void changeProvider(next)}
          disabled={busy}
        /> : null}
        <div className="sline">{activeDesc.statusText(config)}</div>
        {activeDesc.renderStatusExtra?.(config, shown) ?? null}
        <SaveFeedback message={error ?? (saved ? t("已保存") : null)} />
      </Group>

      {Panel ? (
        <Panel
          config={config}
          selected={shown}
          busy={busy}
          setBusy={setBusy}
          onConfig={(next, options) => {
            setConfig((prev) => (typeof next === "function" ? next(prev!) : next));
            setLoadError(null);
            if (!options?.preserveError) setError(null);
            if (!options?.keepDraft) setDraftProvider(null);
            if (options?.saved) setSaved(true);
          }}
          onReload={reload}
          onError={setError}
        />
      ) : null}
    </>
  );
}

type ServiceSource = ImageSettings["source"];
/** 服务方提供着的时候没有「关闭」：要么用现成的，要么用自己的 */
const serviceSources = (saved: ServiceSource): { key: ServiceSource; label: string }[] =>
  [saved === "given" ? { key: "given", label: provided() } : { key: "off", label: t("关闭") }, { key: "openai", label: t("OpenAI 兼容接口") }];

/** 默认尺寸：不指定就交给服务自己定。 */
const IMAGE_SIZES = ["1024x1024", "1536x1024", "1024x1536", "512x512"];


/** 设置 → 图像生成：关闭或 OpenAI 兼容接口，并提供生成测试图片。 */
function KnowledgeSection() {
  const s = useApp();
  const saved = s.settings.settings.knowledge?.embedding ?? { source: "off" as const };
  const [source, setSource] = useState<EmbeddingSettings["source"]>(saved.source);
  const [baseUrl, setBaseUrl] = useState(saved.source === "openai" ? saved.baseUrl : "");
  const [model, setModel] = useState(saved.source === "openai" ? saved.model : "");
  const [apiKey, setApiKey] = useState("");
  const [configured, setConfigured] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const savedBaseUrl = saved.source === "openai" ? saved.baseUrl : "";
  const savedModel = saved.source === "openai" ? saved.model : "";
  useEffect(() => {
    setSource(saved.source);
    setBaseUrl(savedBaseUrl);
    setModel(savedModel);
  }, [saved.source, savedBaseUrl, savedModel]);
  useEffect(() => { void loadEmbeddingKey().then((value) => setConfigured(value.keyConfigured)).catch((e: unknown) => setMessage({ ok: false, text: t("读取设置失败：{error}", { error: e instanceof Error ? e.message : String(e) }) })); }, [s.settingsTick]);
  const form: EmbeddingSettings = source !== "openai" ? { source: "off" } : { source: "openai", baseUrl: normalizeBase(baseUrl), model: model.trim() };
  const run = async (save: boolean) => {
    setBusy(true); setMessage(null);
    try {
      if (save) {
        const result = await saveEmbedding(form, apiKey.trim() || undefined);
        setConfigured(result.keyConfigured); setApiKey(""); setMessage({ ok: true, text: t("已保存") });
      } else {
        const result = await testEmbedding({ embedding: form, ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) });
        setMessage(result.ok ? { ok: true, text: t("连接成功 · {n} 维", { n: result.dims }) } : { ok: false, text: result.error });
      }
    } catch (e) { setMessage({ ok: false, text: e instanceof Error ? e.message : String(e) }); }
    finally { setBusy(false); }
  };
  if (!canUseOwnKeys(s.me)) return <><PageHead title={t("知识库")} desc={t("助手按含义查找知识库中的内容。")} />{saved.source === "given" ? <Group><GivenRow /></Group> : null}</>;
  return <>
    <PageHead title={t("知识库")} desc={t("配置向量模型，关闭时只按关键词查找。")} />
    <Group><div className="lbl">{t("向量模型")}</div><Seg items={serviceSources(saved.source)} value={source} onChange={(next) => { setSource(next); setMessage((cur) => (cur && !cur.ok ? null : cur)); }} disabled={busy} /></Group>
    {source === "openai" ? <Group><div className="formcard">
      <div className="lbl">{t("服务地址")}</div><div className="field"><input inputMode="url" autoComplete="url" spellCheck={false} aria-label={t("服务地址")} value={baseUrl} onChange={(e) => { setBaseUrl(e.target.value); setMessage((cur) => (cur && !cur.ok ? null : cur)); }} disabled={busy} placeholder="http://127.0.0.1:8080/v1" /></div>
      <div className="lbl">{t("模型名称")}</div><div className="field"><input aria-label={t("模型名称")} value={model} onChange={(e) => { setModel(e.target.value); setMessage((cur) => (cur && !cur.ok ? null : cur)); }} disabled={busy} /></div>
      <div className="lbl">{t("API Key")}</div><div className="field"><input aria-label="API Key" type="password" value={apiKey} onChange={(e) => { setApiKey(e.target.value); setMessage((cur) => (cur && !cur.ok ? null : cur)); }} disabled={busy} placeholder={configured ? t("已保存，留空不变") : t("请输入 API Key")} /></div>
      <SaveRow saved={message?.text === t("已保存")} error={null} lead={<>
        <button className="hob-btn" disabled={busy} onClick={() => void run(false)}>{t("测试连接")}</button>
        {message && message.text !== t("已保存") ? <span className={message.ok ? "okline" : "badline"} role="status">{message.text}</span> : null}
      </>}><button className="hob-btn hob-btn-primary" disabled={busy} onClick={() => void run(true)}>{t("保存")}</button></SaveRow>
    </div><div className="note">{t("建立索引和查询时，文件内容和问题将发送至此接口。")}</div></Group> : source === "given" ? <div className="note">{t("无需配置即可使用。如需使用自己的服务，请选择「OpenAI 兼容接口」。")}</div> : <SaveRow saved={message?.text === t("已保存")} error={message?.ok === false ? message.text : null}><button className="hob-btn hob-btn-primary" disabled={busy} onClick={() => void run(true)}>{t("保存")}</button></SaveRow>}
  </>;
}

function ImageSection() {
  const s = useApp();
  const fieldIds = useId();
  const saved = s.settings.settings.image;
  const [source, setSource] = useState<ImageSettings["source"]>(saved.source);
  const [baseUrl, setBaseUrl] = useState(saved.source === "openai" ? saved.baseUrl : "");
  const [model, setModel] = useState(saved.source === "openai" ? saved.model : "");
  const [size, setSize] = useState(saved.source === "openai" ? (saved.size ?? "") : "");
  const [apiKey, setApiKey] = useState("");
  const [keyConfigured, setKeyConfigured] = useState(false);
  const [test, setTest] = useState<{ ok: boolean; text: string; path?: string } | null>(null);
  const [testedForm, setTestedForm] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [savedNote, setSavedNote] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const savedBaseUrl = saved.source === "openai" ? saved.baseUrl : "";
  const savedModel = saved.source === "openai" ? saved.model : "";
  const savedSize = saved.source === "openai" ? (saved.size ?? "") : "";

  useEffect(() => {
    setSource(saved.source);
    setBaseUrl(savedBaseUrl);
    setModel(savedModel);
    setSize(savedSize);
  }, [saved.source, savedBaseUrl, savedModel, savedSize]);
  useEffect(() => {
    if (!savedNote) return;
    const timer = setTimeout(() => setSavedNote(false), 3000);
    return () => clearTimeout(timer);
  }, [savedNote]);
  useEffect(() => {
    void loadImageKey().then((result) => {
      if (result) setKeyConfigured(result.keyConfigured);
    });
  }, [s.settingsTick]);

  const form: ImageSettings =
    source === "openai"
      ? {
          source: "openai",
          baseUrl: normalizeBase(baseUrl),
          model: model.trim(),
          ...(size ? { size } : {}),
        }
      : { source };
  const dirty = JSON.stringify(form) !== JSON.stringify(saved) || apiKey.trim() !== "";
  const fingerprint = JSON.stringify({ form, apiKey: apiKey.trim() });
  useEffect(() => {
    setTest(null);
    setTestedForm(null);
  }, [fingerprint]);

  const runTest = async () => {
    if (busy) return;
    setBusy(true);
    setTest(null);
    const outcome = await testImage({
      image: form,
      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
    });
    setBusy(false);
    if (outcome.ok) {
      setTestedForm(fingerprint);
      setTest({ ok: true, text: t("生成成功"), path: outcome.path });
    } else {
      setTestedForm(null);
      setTest({ ok: false, text: outcome.error });
    }
  };

  const commit = async () => {
    if (busy || !dirty) return;
    setBusy(true);
    setError(null);
    setSavedNote(false);
    if (form.source === "openai" && testedForm !== fingerprint) {
      const tested = await testImage({ image: form, ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) });
      if (!tested.ok) {
        setBusy(false);
        setTestedForm(null);
        setError(t("测试连接失败：{error}", { error: tested.error }));
        return;
      }
      setTestedForm(fingerprint);
      setTest({ ok: true, text: t("生成成功"), path: tested.path });
    }
    const result = await saveImage(form, apiKey.trim() || undefined);
    setBusy(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    // 存进去的是去掉空格、去掉尾部斜杠的版本，本地表单跟着对齐，别显示成“还没保存”
    if (form.source === "openai") {
      setBaseUrl(form.baseUrl);
      setModel(form.model);
    }
    setApiKey("");
    setKeyConfigured(result.keyConfigured);
    setTest(null);
    setSavedNote(true);
  };

  if (!canUseOwnKeys(s.me)) return <><PageHead title={t("图像生成")} desc={t("开启了图像生成能力的助手可以在任务中生成图片。")} />{saved.source === "given" ? <Group><GivenRow /></Group> : null}</>;
  return (
    <>
      <PageHead
        title={t("图像生成")}
        desc={saved.source === "given" ? t("开启了图像生成能力的助手可以在任务中生成图片。") : t("选择图像生成方式：关闭，或使用 OpenAI 兼容接口。配置完成后，开启了图像生成能力的助手可以在任务中生成图片。")}
      />

      <Group>
        <div className="lbl" id={`${fieldIds}-source`}>{t("生成方式")}</div>
        <Seg
          items={serviceSources(saved.source)}
          value={source}
          ariaLabelledBy={`${fieldIds}-source`}
          onChange={(key) => {
            setTest(null);
            setError(null);
            setSavedNote(false);
            if (key === "off" && saved.source === "openai") {
              setBusy(true);
              void saveImage({ source: "off" }).then((result) => {
                setBusy(false);
                if (!result.ok) { setError(result.error); return; }
                // 选到「关闭」还是服务方提供的，看存完以后的设置
                setApiKey("");
                setSavedNote(true);
              });
            } else setSource(key);
          }}
          disabled={busy}
        />
      </Group>

      {source === "openai" ? (
        <Group>
          <div className="formcard">
          <label className="lbl" htmlFor={`${fieldIds}-base-url`}>{t("服务地址")}</label>
          <div className="field">
            <input
              id={`${fieldIds}-base-url`}
              inputMode="url"
              autoComplete="url"
              spellCheck={false}
              value={baseUrl}
              placeholder="http://127.0.0.1:8080/v1"
              onChange={(e) => { setBaseUrl(e.target.value); setError(null); }}
              disabled={busy}
            />
          </div>
          <label className="lbl" htmlFor={`${fieldIds}-model`}>{t("模型名称")}</label>
          <div className="field">
            <input
              id={`${fieldIds}-model`}
              value={model}
              placeholder="gpt-image-1"
              onChange={(e) => { setModel(e.target.value); setError(null); }}
              disabled={busy}
            />
          </div>
          <div className="lbl">{t("默认尺寸")}</div>
          <div className="ctl">
            <Select className="grow" aria-label={t("默认尺寸")} value={size} onChange={(v) => { setSize(v); setError(null); }} disabled={busy} options={[{ value: "", label: t("不指定，使用接口默认值") }, ...IMAGE_SIZES.map((item) => ({ value: item, label: item }))]} />
          </div>
          <label className="lbl" htmlFor={`${fieldIds}-api-key`}>{t("API Key")}</label>
          <div className="field">
            <input
              id={`${fieldIds}-api-key`}
              type="password"
              value={apiKey}
              placeholder={keyConfigured ? t("已保存，留空不变") : "sk-…"}
              aria-describedby={`${fieldIds}-key-note`}
              onChange={(e) => { setApiKey(e.target.value); setError(null); }}
              disabled={busy}
            />
          </div>
          <div className="note" id={`${fieldIds}-key-note`}>
            {t("API Key 只保存在本机，保存后不再显示。保存前会生成测试图片，可能产生费用。")}
          </div>
          {test ? (
          <div className="testrow">
            {test ? (
              <div className="testout">
                <span className={test.ok ? "okline" : "badline"}>{test.text}</span>
                {test.ok && test.path ? (
                  <button
                    className="imgcard testshot"
                    onClick={() => window.open(fileUrl(test.path!), "_blank", "noopener")}
                    title={t("查看原图")}
                  >
                    <img src={fileUrl(test.path)} alt={t("生成的图片")} />
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
          ) : null}
      <SaveRow saved={savedNote && !dirty} error={error} lead={<button className="hob-btn" onClick={() => void runTest()} disabled={busy}>{busy ? t("正在生成…") : t("生成测试图片")}</button>}>
        {!error && dirty ? <span className="note">{t("未保存的修改")}</span> : null}
        <button className="hob-btn" disabled={busy || !dirty} onClick={() => {
          setSource(saved.source);
          setBaseUrl(saved.source === "openai" ? saved.baseUrl : "");
          setModel(saved.source === "openai" ? saved.model : "");
          setSize(saved.source === "openai" ? saved.size ?? "" : "");
          setApiKey("");
          setTest(null);
          setTestedForm(null);
          setError(null);
        }}>{t("取消")}</button>
        <button className="hob-btn hob-btn-primary" onClick={() => void commit()} disabled={busy || !dirty}>
          {busy ? t("正在验证…") : t("保存")}
        </button>
      </SaveRow>
          </div>
        </Group>
      ) : <>
        {source === "given" ? <div className="note">{t("无需配置即可使用。如需使用自己的服务，请选择「OpenAI 兼容接口」。")}</div> : null}
        <SaveFeedback message={error ?? (savedNote ? t("已保存") : null)} />
      </>}
    </>
  );
}

function skillSourceLabel(source: SkillView["source"]): string {
  if (source === "hob") return t("Hob 的技能");
  if (source === "common") return t("本机技能");
  return t("Lore 技能");
}
const SKILL_IMPORT_SOURCES: { key: SkillImportSource; label: string }[] = [
  { key: "claude", label: "Claude Code" },
  { key: "codex", label: "Codex" },
  { key: "pi", label: "pi" },
];
const skillKey = (skill: SkillView) => `${skill.source}:${skill.id}`;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** 仅当服务端声明 Lore 外部技能启用或拉取失败时展示 Lore 技能区，避免非 Lore 提供者出现 Lore 引导。 */
export function shouldShowLoreSkills(view: Pick<SkillsView, "loreActive" | "loreError">): boolean {
  return Boolean(view.loreActive || view.loreError);
}

/** 技能页：列表按来源分组（Hob / 外部 Lore（若启用） / 本机），整行点进详情，行尾是启用开关；导入和详情是子页。 */
export function SkillsSection() {
  const state = useApp();
  const sub = state.sub;
  const [view, setView] = useState<SkillsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const refresh = async () => {
    try {
      setView(await loadSkills());
      setError(null);
    } catch (e) { setError(errText(e)); }
  };
  useEffect(() => { void refresh(); }, [state.settingsTick]);
  useEffect(() => { if (sub) setNotice(null); }, [sub]);
  const toggle = async (skill: SkillView) => {
    const key = `${skill.source}:${skill.name}`;
    const current = state.settings.settings.skills?.disabled ?? [];
    const disabled = skill.enabled ? [...current, key] : current.filter((item) => item !== key);
    if (await saveSettings({ skills: { disabled } }, { quiet: true })) await refresh(); else setError(getState().settingsError ?? getState().notice ?? t("保存失败"));
  };
  const done = (message: string) => { void refresh(); setNotice(message); closeSub(); };

  if (!view) {
    return (
      <>
        <PageHead
          title={t("技能")}
          desc={t("这里的技能所有助手都能用，任务按需读取。助手也能改 Hob 的技能；本机目录里的只读，去原处改。同名时 Hob 的技能优先，其次是本机目录。")}
        />
        {error ? (
          <ErrorState title={t("技能加载失败")} error={error} onRetry={() => { setError(null); void refresh(); }} />
        ) : (
          <DelayedSkeleton kind="detail" />
        )}
      </>
    );
  }
  if (sub?.kind === "skill") return <SkillDetail skill={view.skills.find((skill) => skillKey(skill) === sub.key)} onDeleted={done} onRolledBack={() => void refresh()} />;
  if (sub?.kind === "importSkills") return <ImportSkills onDone={done} />;

  const rows = (skills: SkillView[], empty: string) =>
    skills.length ? skills.map((skill) => (
      <div className={`list-row setting-row${skill.enabled ? "" : " gone"}`} key={skillKey(skill)}>
        <button className="rmain rbtn" onClick={() => openSub({ kind: "skill", key: skillKey(skill), title: skill.title || skill.name })}>
          <div className="rname">
            {skill.title || skill.name}
            {skill.version ? <span className="hob-tag">{t("第 {version} 版", { version: skill.version })}</span> : null}
            {skill.overridden ? <span className="hob-tag">{t("被同名技能覆盖")}</span> : null}
          </div>
          <div className="rprov rclamp">
            {skill.updatedAt ? `${fmtWhen(skill.updatedAt)} · ` : ""}
            {skill.name !== (skill.title || skill.name) ? `${skill.name} · ` : ""}
            {skill.description}{skillOriginText(skill, state) ? ` · ${skillOriginText(skill, state)}` : ""}
          </div>
        </button>
        <button className={`tog${skill.enabled ? "" : " off"}`} aria-label={t("{name}启用", { name: skill.name })} aria-pressed={skill.enabled} onClick={() => void toggle(skill)} />
      </div>
    )) : <EmptyState size="compact" icon="book" title={empty} />;
  const hob = view.skills.filter((x) => x.source === "hob");
  const showLoreSkills = shouldShowLoreSkills(view);
  return (
    <>
      <PageHead
        title={t("技能")}
        desc={
          !showLoreSkills && !canHost(getState().me)
            ? t("所有助手均可使用以下技能，任务按需读取。助手也可修改这些技能。")
            : showLoreSkills
            ? t("这里的技能所有助手都能用，任务按需读取。助手也能改 Hob 的技能；Lore 和本机目录里的只读，去原处改。同名时 Hob 的技能优先，其次是 Lore，最后是本机目录。")
            : t("这里的技能所有助手都能用，任务按需读取。助手也能改 Hob 的技能；本机目录里的只读，去原处改。同名时 Hob 的技能优先，其次是本机目录。")
        }
      />
      <Group>
        <div className="lbl">{t("Hob 的技能")}</div>
        <div className="group-card settings-card">
          {rows(hob, t("暂无技能"))}
          {canHost(getState().me) ? <button className="maddrow" onClick={() => openSub({ kind: "importSkills", title: t("导入技能") })}>
            <Icon name="plus" size={16} />
            {t("从其他工具导入")}
          </button> : null}
        </div>
        {notice ? <div className="okline">{notice}</div> : null}
      </Group>
      {showLoreSkills ? (
        <Group>
          <div className="lbl">{t("Lore 技能")}{view.loreActive && view.loreUrl ? <a className="lbl-aside" href={view.loreUrl} target="_blank" rel="noreferrer">{t("在 Lore 控制台管理")}</a> : null}</div>
          {view.loreError
            ? <div className="badline" role="alert">{view.loreError} <button onClick={() => void refresh()}>{t("重试")}</button></div>
            : <div className="group-card settings-card">{rows(view.skills.filter((x) => x.source === "lore"), t("Lore 中没有技能"))}</div>}
        </Group>
      ) : null}
      {canHost(getState().me) ? <Group>
        <div className="lbl">{t("本机技能")} <span className="lbl-aside">~/.agents/skills</span></div>
        <div className="group-card settings-card">{rows(view.skills.filter((x) => x.source === "common"), t("目录中没有技能"))}</div>
      </Group> : null}
      {error ? <div className="badline" role="alert">{error}</div> : null}
    </>
  );
}

function SkillDetail({ skill, onDeleted, onRolledBack }: { skill: SkillView | undefined; onDeleted: (message: string) => void; onRolledBack: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [rolledBack, setRolledBack] = useState(false);
  const [archiving, setArchiving] = useState(false);
  useEffect(() => {
    setError(null);
    setRolledBack(false);
    setArchiving(false);
  }, [skill?.name]);
  if (!skill) return <><SubBack label={t("技能")} /><div className="note">{t("技能不存在或已删除。")}</div></>;
  const remove = async () => {
    setArchiving(false);
    try { await deleteSkill(skill.name); onDeleted(t("已把「{name}」移到归档", { name: skill.title || skill.name })); } catch (e) { setError(errText(e)); }
  };
  const rollback = async () => {
    try { await rollbackGeneralSkill(skill.name); setError(null); setRolledBack(true); onRolledBack(); } catch (e) { setError(errText(e)); }
  };
  return (
    <>
      <SubBack label={t("技能")} />
      <PageHead title={skill.title || skill.name} desc={skill.description} />
      <div className="sline">{skillSourceLabel(skill.source)}{skill.version ? t(" · 第 {version} 版", { version: skill.version }) : ""}{skill.updatedAt ? t(" · {when} 更新", { when: fmtWhen(skill.updatedAt) }) : ""}{skill.overridden ? t(" · 被优先级更高的同名技能覆盖") : ""}{skill.enabled ? "" : t(" · 已停用")}</div>
      <Markdown className="skill-doc fp-md markdown-body" text={skill.content} />
      {rolledBack ? <div className="okline" role="status">{t("已回退到上一版，再点一次「回退到上一版」可恢复刚才的版本。")}</div> : null}
      {skill.source === "hob" ? (
        <SaveRow saved={false} error={error}>
          {skill.rollbackable ? <button className="hob-btn" onClick={() => void rollback()}>{t("回退到上一版")}</button> : null}
          <button className="hob-btn hob-btn-danger" onClick={() => setArchiving(true)}>{t("移到归档")}</button>
        </SaveRow>
      ) : null}
      {archiving ? (
        <DialogShell
          label={t("移到归档")}
          title={t("移到归档")}
          className="topic-mode-dialog"
          onClose={() => setArchiving(false)}
          onSubmit={(event) => { event.preventDefault(); void remove(); }}
          actions={
            <>
              <button type="button" className="hob-btn" onClick={() => setArchiving(false)}>{t("取消")}</button>
              <button type="submit" className="hob-btn hob-btn-danger">{t("确认归档")}</button>
            </>
          }
        >
          <div className="topic-mode-body">{t("把技能「{name}」移到归档？它将不再出现在技能列表中，文件仍保留在归档目录。", { name: skill.title || skill.name })}</div>
        </DialogShell>
      ) : null}
    </>
  );
}

function ImportSkills({ onDone }: { onDone: (message: string) => void }) {
  const [source, setSource] = useState<SkillImportSource>("claude");
  const [view, setView] = useState<SkillImportView | null>(null);
  const [chosen, setChosen] = useState<string[]>([]);
  const [overwrite, setOverwrite] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setView(null); setChosen([]); setError(null);
    void loadSkillImports(source).then((next) => { if (live) setView(next); }).catch((e) => { if (live) setError(errText(e)); });
    return () => { live = false; };
  }, [source]);
  const commit = async () => {
    setBusy(true); setError(null);
    try {
      const result = await importSelectedSkills(source, chosen, overwrite);
      const problems = [...result.skipped, ...result.errors];
      if (problems.length) setError(problems.join(t("；")));
      else onDone(t("已导入 {n} 个技能", { n: result.imported.length }));
    } catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };
  return (
    <>
      <SubBack label={t("技能")} />
      <PageHead title={t("导入技能")} desc={t("从其他工具的技能目录复制到 Hob，来源只读。")} />
      <Group>
        <Seg items={SKILL_IMPORT_SOURCES} value={source} onChange={setSource} disabled={busy} />
      </Group>
      <Group>
        {view === null ? (error ? <ErrorState size="compact" title={t("读取失败")} error={error} onRetry={() => { setError(null); void loadSkillImports(source).then(setView).catch((e) => setError(errText(e))); }} /> : <DelayedSkeleton kind="list" compact />) : !view.found ? (
          <EmptyState size="compact" icon="book" title={t("未找到技能目录")} />
        ) : (
          <div className="group-card settings-card">
            {view.skills.length ? view.skills.map((skill) => (
              <label className="hob-row setting-row" key={skill.id}>
                <input type="checkbox" className="rcheck" checked={chosen.includes(skill.id)} disabled={busy}
                  onChange={(e) => setChosen(e.target.checked ? [...chosen, skill.id] : chosen.filter((id) => id !== skill.id))} />
                <div className="rmain">
                  <div className="rname">{skill.name}{skill.exists ? <span className="hob-tag">{t("已存在")}</span> : null}</div>
                  <div className="rprov rclamp">{skill.description}</div>
                </div>
              </label>
            )) : <Empty>{t("目录中没有技能")}</Empty>}
          </div>
        )}
        {view?.skipped.map((message) => <div className="note" key={message}>{message}</div>)}
      </Group>
      {view?.skills.some((skill) => skill.exists) ? (
        <label className="ctl skill-overwrite">
          <input type="checkbox" className="rcheck" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} />
          {t("覆盖已存在的同名技能")}
        </label>
      ) : null}
      <SaveRow saved={false} error={error}>
        <button className="hob-btn" onClick={closeSub} disabled={busy}>{t("取消")}</button>
        <button className="hob-btn hob-btn-primary" disabled={busy || !chosen.length} onClick={() => void commit()}>{busy ? t("正在导入…") : chosen.length ? t("导入 {n} 个", { n: chosen.length }) : t("导入所选")}</button>
      </SaveRow>
    </>
  );
}

/* ---------------- MCP ---------------- */

/** MCP 页：列表 → 详情 / 添加 / 从本机导入（照服务商页的三层结构）。 */
const SEARCH_INFO: Record<BuiltinSearchProviderName, { label: string; url?: boolean; keyOptional?: boolean; keyless?: boolean }> = {
  searxng: { label: "SearXNG", url: true, keyOptional: true },
  exa: { label: "Exa" },
  tavily: { label: "Tavily" },
  brave: { label: "Brave Search" },
  serper: { label: "Serper" },
  jina: { label: "Jina" },
  firecrawl: { label: "Firecrawl" },
  perplexity: { label: "Perplexity" },
  youcom: { label: "You.com" },
  ollama: { label: "Ollama", url: true },
  openai: { label: "OpenAI", url: true },
  deepseek: { label: "DeepSeek" },
  webrouter: { label: "WebRouter", keyless: true },
};
function searchDesc(name: SearchProviderName): string {
  if (isCustomSearchProvider(name)) return t("自定义搜索服务：填写你自己的接口地址、请求方式与返回字段");
  switch (name) {
    case "searxng": return t("自建的元搜索服务，填写服务地址即可");
    case "exa": return t("语义搜索，适合查找技术资料");
    case "tavily": return t("面向 AI 的搜索接口");
    case "brave": return t("Brave 的独立网页索引");
    case "serper": return t("Google 搜索结果");
    case "jina": return t("搜索并读取网页正文");
    case "firecrawl": return t("搜索并抓取网页正文");
    case "perplexity": return t("带摘要的搜索结果");
    case "youcom": return t("You.com 搜索接口");
    case "ollama": return t("Ollama 的网页搜索");
    case "openai": return t("使用 OpenAI Responses API 原生联网搜索，可复用已有 OpenAI 服务商");
    case "deepseek": return t("使用 DeepSeek 原生网页搜索与网页抓取（Markdown）");
    case "webrouter": return hasAccount(getState().me) ? t("免 API Key 的网页搜索；查询先发给 Nimble，失败时换下一个免 Key 后端") : t("免 API Key 的网页搜索，需要本机装有 uv；查询先发给 Nimble，失败时换下一个免 Key 后端");
  }
}

function searchLabel(p: SearchProviderSetting): string {
  if (isCustomSearchProvider(p.name)) return p.label?.trim() || `${t("自定义搜索")} ${p.name.slice("custom:".length)}`;
  return SEARCH_INFO[p.name].label;
}

function isReusableOpenAIProvider(p: ProviderSettings): boolean {
  return (p.kind === "builtin" && p.id === "openai") || (p.kind === "custom" && p.api === "openai-responses");
}

/** 联网搜索页：上面是已启用的（按顺序使用，可上下移），下面是其余服务商；整行点进详情配置。 */
function SearchSection() {
  const s = useApp();
  const sub = s.sub;
  const providers = s.settings.settings.search;
  const modelProviders = s.settings.settings.providers;
  const [view, setView] = useState<SearchView | null>(null);
  const [providersView, setProvidersView] = useState<ProvidersView | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const refresh = async () => setView(await loadSearch());
  useEffect(() => {
    void refresh().catch((e) => setNotice(errText(e)));
    void loadProviders().then((res) => { if (res.ok) setProvidersView(res.view); });
  }, [s.settingsTick]);
  useEffect(() => { if (sub) setNotice(null); }, [sub]);
  const reusableOpenAI: ProviderView[] = (
    providersView?.providers ?? modelProviders.map((p) => ({ ...p, keyConfigured: false }))
  ).filter(isReusableOpenAIProvider);
  const viewItem = (name: SearchProviderName) => view?.providers.find((p) => p.name === name);
  const configured = (name: SearchProviderName) => viewItem(name)?.keyConfigured ?? false;
  const persist = async (next: SearchProviderSetting[], keys?: Record<string, string>) => {
    setBusy(true);
    try {
      const error = await saveSearch(next, keys);
      if (error) { setNotice(error); return error; }
      await refresh(); return null;
    } catch (e) { const message = errText(e); setNotice(message); return message; }
    finally { setBusy(false); }
  };
  const enabled = providers.filter((p) => p.enabled);
  const given = view?.given;
  const givenDesc = given && [
    enabled.length ? t("以上服务商均不可用时使用") : t("无需配置即可使用"),
    given.used === undefined ? "" : given.perDay === undefined ? t("今日已用 {used} 次", { used: given.used }) : t("今日已用 {used} 次，每日上限 {max} 次", { used: given.used, max: given.perDay }),
  ].filter(Boolean).join(t("，"));
  const givenRow = given ? <GivenRow desc={givenDesc} /> : null;
  const move = (name: SearchProviderName, delta: number) => {
    const order = enabled.map((p) => p.name);
    const index = order.indexOf(name);
    const target = index + delta;
    if (target < 0 || target >= order.length) return;
    [order[index], order[target]] = [order[target], order[index]];
    void persist([...order.map((n) => providers.find((p) => p.name === n)!), ...providers.filter((p) => !p.enabled)]);
  };

  if (sub?.kind === "searchProvider") {
    const provider = providers.find((p) => p.name === sub.name);
    if (!provider) return <><SubBack label={t("联网搜索")} /><div className="note">{t("没有这个服务商。")}</div></>;
    const saveOne = (next: SearchProviderSetting, key?: string) =>
      persist(providers.map((p) => (p.name === next.name ? next : p)), key === undefined ? undefined : { [next.name]: key });
    if (isCustomSearchProvider(provider.name)) {
      return <CustomSearchDetail provider={provider} configured={configured(provider.name)} busy={busy} save={saveOne} remove={async () => { if (!(await persist(providers.filter((p) => p.name !== provider.name)))) closeSub(); }} />;
    }
    if (provider.name === "openai") {
      return <OpenAISearchDetail provider={provider} viewItem={viewItem("openai")} reusableProviders={reusableOpenAI} busy={busy} save={saveOne} />;
    }
    return <SearchProviderDetail provider={provider} configured={configured(provider.name)} busy={busy} save={saveOne} />;
  }

  const addCustom = async () => {
    const used = new Set(providers.map((p) => p.name));
    let n = 1;
    while (used.has(`custom:${n}`)) n += 1;
    const name = `custom:${n}` as SearchProviderName;
    const error = await persist([...providers, { name, enabled: false }]);
    if (!error) openSub({ kind: "searchProvider", name, title: `${t("自定义搜索")} ${n}` });
  };

  const status = (p: SearchProviderSetting) => {
    if (p.name === "openai") {
      const item = viewItem("openai");
      if (p.providerId) {
        const matched = modelProviders.find((mp) => mp.id === p.providerId && isReusableOpenAIProvider(mp));
        if (!matched || item?.resolvedProviderMissing || !item?.keyConfigured) return t("服务商未就绪");
        const label = matched.kind === "builtin" ? "OpenAI" : matched.name;
        return t("复用 {name}", { name: label });
      }
      return item?.keyConfigured ? t("已配置 Key") : p.baseUrl ? t("已填服务地址") : t("未配置");
    }
    if (isCustomSearchProvider(p.name)) return configured(p.name) ? t("已配置 Key") : p.baseUrl ? t("已填服务地址") : t("未配置");
    if (SEARCH_INFO[p.name].keyless) return t("无需 Key");
    return configured(p.name) ? t("已配置 Key") : p.baseUrl ? t("已填服务地址") : t("未配置");
  };
  if (!canUseOwnKeys(s.me)) return <><PageHead title={t("联网搜索")} desc={t("助手和任务通过此服务搜索网页、读取正文。")} />{givenRow ? <Group>{givenRow}</Group> : null}{notice ? <div className="badline">{notice}</div> : null}</>;
  return (
    <>
      <PageHead title={t("联网搜索")} desc={t("助手和任务通过这里的服务商搜索网页、读取正文。可以启用多个，按顺序使用，前一个失败时自动换下一个。")} />
      <Group>
        <div className="lbl">{t("已启用")}</div>
        {enabled.length ? (
          <div className="group-card settings-card">
            {enabled.map((p, index) => (
              <div className="hob-row setting-row" key={p.name}>
                <span className="rorder">{index + 1}</span>
                <button className="rmain rbtn" onClick={() => openSub({ kind: "searchProvider", name: p.name, title: searchLabel(p) })}>
                  <div className="rname">{searchLabel(p)}</div>
                  <div className="rprov">{searchDesc(p.name)}</div>
                </button>
                <button className="hob-icon-btn rmove" title={t("上移")} disabled={busy || index === 0} onClick={() => move(p.name, -1)}><Icon name="down" size={15} className="up" /></button>
                <button className="hob-icon-btn rmove" title={t("下移")} disabled={busy || index === enabled.length - 1} onClick={() => move(p.name, 1)}><Icon name="down" size={15} /></button>
              </div>
            ))}
            {given ? <GivenItem desc={givenDesc} order={enabled.length + 1} /> : null}
          </div>
        ) : givenRow ?? (view ? <div className="note">{t("尚未启用服务商，助手和任务暂时无法联网搜索。")}</div> : null)}
        {given ? <div className="note">{enabled.length ? t("优先使用自己的服务商。停用自己的服务商后，将仅使用内置的联网搜索。") : t("如需使用自己的服务商，请在下方启用任意一项。启用后优先使用自己的服务商。")}</div> : null}
        {notice ? <div className="badline">{notice}</div> : null}
      </Group>
      <Group>
        <div className="lbl">{enabled.length ? t("其他服务商") : t("选择服务商")}</div>
        <div className="group-card settings-card">
          {providers.filter((p) => !p.enabled).map((p) => (
            <button className="hob-row setting-row" key={p.name} onClick={() => openSub({ kind: "searchProvider", name: p.name, title: searchLabel(p) })}>
              <div className="rmain">
                <div className="rname">{searchLabel(p)}</div>
                <div className="rprov">{searchDesc(p.name)}</div>
              </div>
              <span className="note">{status(p)}</span>
              <Icon name="chev" size={15} className="rgo" />
            </button>
          ))}
          <button className="maddrow" disabled={busy} onClick={() => void addCustom()}>
            <Icon name="plus" size={16} />
            {t("添加自定义搜索")}
          </button>
        </div>
      </Group>
    </>
  );
}

function OpenAISearchDetail({
  provider,
  viewItem,
  reusableProviders,
  busy,
  save,
}: {
  provider: SearchProviderSetting;
  viewItem?: SearchProviderView;
  reusableProviders: ProviderView[];
  busy: boolean;
  save: (p: SearchProviderSetting, key?: string) => Promise<string | null>;
}) {
  const standaloneConfigured = viewItem?.standaloneKeyConfigured ?? (!provider.providerId && Boolean(viewItem?.keyConfigured));
  const [sourceId, setSourceId] = useState(provider.providerId ?? "");
  const [sourceTouched, setSourceTouched] = useState(false);
  const [model, setModel] = useState(provider.model ?? "");
  const [url, setUrl] = useState(provider.baseUrl ?? "");
  const [key, setKey] = useState("");
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => { setSourceId(provider.providerId ?? ""); setSourceTouched(false); }, [provider.providerId]);
  useEffect(() => setModel(provider.model ?? ""), [provider.model]);
  useEffect(() => setUrl(provider.baseUrl ?? ""), [provider.baseUrl]);
  // 首次尚未配置独立地址/Key 时，若已有可用的 OpenAI 服务商则默认选中复用模式
  useEffect(() => {
    if (sourceTouched || provider.providerId || provider.baseUrl || standaloneConfigured || sourceId) return;
    const preferred = reusableProviders.find((p) => p.keyConfigured);
    if (preferred) setSourceId(preferred.id);
  }, [reusableProviders, sourceTouched, provider.providerId, provider.baseUrl, standaloneConfigured, sourceId]);

  const selectedReusable = sourceId ? reusableProviders.find((p) => p.id === sourceId) : undefined;
  const reuseMissing = Boolean(sourceId && !selectedReusable);
  const reuseNoKey = Boolean(sourceId && selectedReusable && !selectedReusable.keyConfigured);
  const reuseInvalid = reuseMissing || reuseNoKey;

  const sourceOptions = [
    ...reusableProviders.map((p) => ({
      value: p.id,
      label: p.kind === "builtin" ? t("复用：OpenAI（内置）") : t("复用：{name}", { name: p.name }),
      meta: p.keyConfigured ? undefined : t("未配置 Key"),
    })),
    ...(reuseMissing ? [{ value: sourceId, label: t("已移除的服务商（{id}）", { id: sourceId }) }] : []),
    { value: "", label: t("自定义配置（单独填写地址和 Key）") },
  ];

  const dirty = sourceId !== (provider.providerId ?? "")
    || model.trim() !== (provider.model ?? "")
    || (!sourceId && (url.trim() !== (provider.baseUrl ?? "") || !!key.trim()));
  const savedReady = provider.providerId
    ? Boolean(!viewItem?.resolvedProviderMissing && viewItem?.keyConfigured)
    : standaloneConfigured;
  const canToggleEnable = provider.enabled || (savedReady && !dirty);

  const customModels = selectedReusable?.kind === "custom" ? selectedReusable.models.map((m) => m.id) : [];
  const effectiveModel = model.trim() || DEFAULT_OPENAI_SEARCH_MODEL;
  const showCustomModelsHint = customModels.length > 0 && !customModels.includes(effectiveModel);

  const runTest = async () => {
    setTesting(true); setTest(null);
    try {
      const result = await testSearch(
        "openai",
        sourceId ? "" : url.trim(),
        sourceId ? undefined : (key.trim() || undefined),
        { providerId: sourceId, model: model.trim() },
      );
      setTest({ ok: result.ok, text: result.ok ? t("搜索成功，返回 {n} 条结果", { n: result.count ?? 0 }) : result.error ?? t("搜索失败") });
      return result.ok;
    } catch (e) { setTest({ ok: false, text: errText(e) }); return false; }
    finally { setTesting(false); }
  };

  const apply = async (next: SearchProviderSetting, nextKey?: string) => {
    setError(null); setSaved(false);
    const message = await save(next, nextKey);
    if (message) { setError(message); return false; }
    setSaved(true); return true;
  };

  const commit = async () => {
    if (await runTest()) {
      const next: SearchProviderSetting = {
        ...provider,
        providerId: sourceId || undefined,
        model: model.trim() || undefined,
        baseUrl: sourceId ? undefined : (url.trim() || undefined),
      };
      if (await apply(next, !sourceId && key.trim() ? key.trim() : undefined)) setKey("");
    }
  };

  return (
    <>
      <SubBack label={t("联网搜索")} />
      <PageHead title="OpenAI" desc={searchDesc("openai")} />
      <Group>
        <div className="ctl">
          <span style={{ fontSize: "var(--fs-base)" }}>{t("启用")}</span>
          <span className="sp" />
          <button
            className={`tog${provider.enabled ? "" : " off"}`}
            aria-label={t("{name}启用", { name: "OpenAI" })}
            aria-pressed={provider.enabled}
            disabled={busy || !canToggleEnable}
            onClick={() => void apply({ ...provider, enabled: !provider.enabled })}
          />
        </div>
        {!provider.enabled && !canToggleEnable ? (
          <div className="note">
            {reusableProviders.length ? t("选择可用服务商或填写 API Key 并保存后即可启用。") : t("填写 API Key 并保存后即可启用。")}
          </div>
        ) : null}
      </Group>
      <Group>
        <div className="formcard">
          <div className="lbl">{t("服务商来源")}</div>
          <div className="field">
            <Select
              className="grow"
              aria-label={t("服务商来源")}
              value={sourceId}
              disabled={busy}
              onChange={(value) => { setSourceId(value); setSourceTouched(true); setTest(null); setError(null); }}
              options={sourceOptions}
            />
          </div>
          {!reusableProviders.length && !sourceId ? (
            <div className="note">{t("尚未在「设置 → 服务商」配置 OpenAI 或 OpenAI Responses 服务商，可先前往添加，或直接使用下方自定义配置。")}</div>
          ) : null}
          {reuseInvalid ? (
            <div className="badline">{t("所选 OpenAI 服务商已移除或未配置 Key，请重新选择或改用自定义配置。")}</div>
          ) : null}

          <div className="lbl">{t("模型名称")}</div>
          <div className="field">
            <input
              value={model}
              onChange={(e) => { setModel(e.target.value); setTest(null); setError(null); }}
              placeholder={DEFAULT_OPENAI_SEARCH_MODEL}
              disabled={busy}
            />
          </div>
          <div className="note">{t("建议使用轻量模型（如 gpt-4.1-mini、gpt-4o-mini）以控制延迟和费用。")}</div>
          {showCustomModelsHint ? (
            <div className="note">{t("当前服务商配置的模型：{models}。", { models: customModels.slice(0, 6).join(", ") })}</div>
          ) : null}

          {!sourceId ? (
            <>
              <div className="lbl">{t("服务地址")}</div>
              <div className="field">
                <input
                  value={url}
                  onChange={(e) => { setUrl(e.target.value); setTest(null); setError(null); }}
                  placeholder={DEFAULT_OPENAI_SEARCH_BASE_URL}
                  disabled={busy}
                />
              </div>
              <div className="lbl">{t("API Key")}</div>
              <div className="field">
                <input
                  type="password"
                  value={key}
                  onChange={(e) => { setKey(e.target.value); setTest(null); }}
                  placeholder={standaloneConfigured ? t("已保存，留空不变") : t("填写 API Key")}
                  disabled={busy}
                />
              </div>
              <div className="note">{t("API Key 只保存在本机，保存后不再显示。")}</div>
            </>
          ) : null}

          <div className="testrow">
            <button className="hob-btn" onClick={() => void runTest()} disabled={busy || testing}>{testing ? t("正在搜索…") : t("测试搜索")}</button>
            {test ? <span className={test.ok ? "okline" : "badline"}>{test.text}</span> : null}
          </div>
          <SaveRow saved={saved && !dirty} error={error}>
            {!sourceId && standaloneConfigured ? <button className="hob-btn" disabled={busy} onClick={() => void apply(provider, "")}>{t("删除 Key")}</button> : null}
            <button className="hob-btn hob-btn-primary" disabled={busy || testing || !dirty} onClick={() => void commit()}>{t("保存")}</button>
          </SaveRow>
          <div className="note">{t("按 OpenAI API 用量计费（含模型 token 与联网搜索调用费）；自定义服务地址需支持 Responses API（/v1/responses）。")}</div>
        </div>
      </Group>
    </>
  );
}

function CustomSearchDetail({ provider, configured, busy, save, remove }: { provider: SearchProviderSetting; configured: boolean; busy: boolean; save: (p: SearchProviderSetting, key?: string) => Promise<string | null>; remove: () => Promise<void> }) {
  const [name, setName] = useState(provider.label ?? "");
  const [url, setUrl] = useState(provider.baseUrl ?? "");
  const [method, setMethod] = useState<"GET" | "POST">(provider.method === "POST" ? "POST" : "GET");
  const [body, setBody] = useState(provider.body ?? "");
  const [keyHeader, setKeyHeader] = useState(provider.apiKeyHeader ?? "");
  const [keyPrefix, setKeyPrefix] = useState(provider.apiKeyPrefix ?? "");
  const [responsePath, setResponsePath] = useState(provider.responsePath ?? "");
  const [titlePath, setTitlePath] = useState(provider.titlePath ?? "");
  const [urlPath, setUrlPath] = useState(provider.urlPath ?? "");
  const [snippetPath, setSnippetPath] = useState(provider.snippetPath ?? "");
  const [key, setKey] = useState("");
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  useEffect(() => {
    setName(provider.label ?? "");
    setUrl(provider.baseUrl ?? "");
    setMethod(provider.method === "POST" ? "POST" : "GET");
    setBody(provider.body ?? "");
    setKeyHeader(provider.apiKeyHeader ?? "");
    setKeyPrefix(provider.apiKeyPrefix ?? "");
    setResponsePath(provider.responsePath ?? "");
    setTitlePath(provider.titlePath ?? "");
    setUrlPath(provider.urlPath ?? "");
    setSnippetPath(provider.snippetPath ?? "");
    setKey("");
    setTest(null);
    setError(null);
    setSaved(false);
    setConfirmDelete(false);
  }, [provider.name]);
  const dirty = name.trim() !== (provider.label ?? "")
    || url.trim() !== (provider.baseUrl ?? "")
    || method !== (provider.method === "POST" ? "POST" : "GET")
    || body.trim() !== (provider.body ?? "")
    || keyHeader.trim() !== (provider.apiKeyHeader ?? "")
    || keyPrefix !== (provider.apiKeyPrefix ?? "")
    || responsePath.trim() !== (provider.responsePath ?? "")
    || titlePath.trim() !== (provider.titlePath ?? "")
    || urlPath.trim() !== (provider.urlPath ?? "")
    || snippetPath.trim() !== (provider.snippetPath ?? "")
    || !!key.trim();
  const ready = !!url.trim();
  const canToggleEnable = provider.enabled || (ready && !dirty);
  const fields = {
    label: name.trim() || undefined,
    baseUrl: url.trim() || undefined,
    method,
    body: body.trim() || undefined,
    apiKeyHeader: keyHeader.trim() || undefined,
    apiKeyPrefix: keyPrefix || undefined,
    responsePath: responsePath.trim() || undefined,
    titlePath: titlePath.trim() || undefined,
    urlPath: urlPath.trim() || undefined,
    snippetPath: snippetPath.trim() || undefined,
  };
  const runTest = async () => {
    setTesting(true); setTest(null);
    try {
      const result = await testSearch(provider.name, undefined, key.trim() || undefined, { setting: fields });
      setTest({ ok: result.ok, text: result.ok ? t("搜索成功，返回 {n} 条结果", { n: result.count ?? 0 }) : result.error ?? t("搜索失败") });
      return result.ok;
    } catch (e) { setTest({ ok: false, text: errText(e) }); return false; }
    finally { setTesting(false); }
  };
  const apply = async (next: SearchProviderSetting, nextKey?: string) => {
    setError(null); setSaved(false);
    const message = await save(next, nextKey);
    if (message) { setError(message); return false; }
    setSaved(true); return true;
  };
  const commit = async () => {
    if (await runTest() && await apply({ name: provider.name, enabled: provider.enabled, ...fields }, key.trim() || undefined)) setKey("");
  };
  return (
    <>
      <SubBack label={t("联网搜索")} />
      <PageHead title={searchLabel(provider)} desc={searchDesc(provider.name)} />
      <Group>
        <div className="ctl">
          <span style={{ fontSize: "var(--fs-base)" }}>{t("启用")}</span>
          <span className="sp" />
          <button className={`tog${provider.enabled ? "" : " off"}`} aria-label={t("{name}启用", { name: searchLabel(provider) })} aria-pressed={provider.enabled}
            disabled={busy || !canToggleEnable} onClick={() => void apply({ ...provider, enabled: !provider.enabled })} />
        </div>
        {!provider.enabled && !canToggleEnable ? <div className="note">{t("填写服务地址并保存后即可启用。")}</div> : null}
      </Group>
      <Group>
        <div className="formcard">
          <div className="lbl">{t("名称")}</div>
          <div className="field"><input value={name} onChange={(e) => { setName(e.target.value); setTest(null); setError(null); }} placeholder={t("自定义搜索")} disabled={busy} /></div>
          <div className="lbl">{t("服务地址")}</div>
          <div className="field"><input inputMode="url" autoComplete="url" spellCheck={false} value={url} onChange={(e) => { setUrl(e.target.value); setTest(null); setError(null); }} placeholder="https://api.example.com/search?q={query}&limit={count}" disabled={busy} /></div>
          <div className="note">{t("地址里可用 {query} 和 {count} 占位，发送时会替换成搜索词和条数。")}</div>
          <div className="lbl">{t("请求方式")}</div>
          <div className="field">
            <Select className="grow" aria-label={t("请求方式")} value={method} disabled={busy}
              onChange={(value) => { setMethod(value === "POST" ? "POST" : "GET"); setTest(null); setError(null); }}
              options={[{ value: "GET", label: "GET" }, { value: "POST", label: "POST" }]} />
          </div>
          {method === "POST" ? (
            <>
              <div className="lbl">{t("请求体（JSON）")}</div>
              <div className="field"><input value={body} onChange={(e) => { setBody(e.target.value); setTest(null); setError(null); }} placeholder={'{"query":"{query}","count":{count}}'} disabled={busy} /></div>
              <div className="note">{t("留空时发送 {\"query\":\"{query}\",\"count\":{count}}；可用 {query} 和 {count} 占位。")}</div>
            </>
          ) : null}
          <div className="lbl">{t("API Key 请求头")}</div>
          <div className="field"><input value={keyHeader} onChange={(e) => { setKeyHeader(e.target.value); setTest(null); setError(null); }} placeholder="Authorization" disabled={busy} /></div>
          <div className="lbl">{t("API Key 前缀")}</div>
          <div className="field"><input value={keyPrefix} onChange={(e) => { setKeyPrefix(e.target.value); setTest(null); setError(null); }} placeholder={t("Authorization 默认 Bearer ，其他请求头留空")} disabled={busy} /></div>
          <div className="lbl">{t("API Key")}</div>
          <div className="field">
            <input type="password" value={key} onChange={(e) => { setKey(e.target.value); setTest(null); }} placeholder={configured ? t("已保存，留空不变") : t("填写 API Key")} disabled={busy} />
          </div>
          <div className="note">{t("API Key 只保存在本机，保存后不再显示。")}</div>
          <div className="lbl">{t("响应解析（选填）")}</div>
          <div className="field"><input value={responsePath} onChange={(e) => { setResponsePath(e.target.value); setTest(null); setError(null); }} placeholder={t("结果数组路径，留空自动识别（如 results、data.items）")} disabled={busy} /></div>
          <div className="field"><input value={titlePath} onChange={(e) => { setTitlePath(e.target.value); setTest(null); setError(null); }} placeholder={t("标题字段（默认 title）")} disabled={busy} /></div>
          <div className="field"><input value={urlPath} onChange={(e) => { setUrlPath(e.target.value); setTest(null); setError(null); }} placeholder={t("链接字段（默认 url）")} disabled={busy} /></div>
          <div className="field"><input value={snippetPath} onChange={(e) => { setSnippetPath(e.target.value); setTest(null); setError(null); }} placeholder={t("摘要字段（默认 snippet）")} disabled={busy} /></div>
          <div className="note">{t("路径用点号分隔，如 data.items、title；留空时按常见字段名自动识别。")}</div>
          <div className="testrow">
            <button className="hob-btn" onClick={() => void runTest()} disabled={busy || testing || !ready}>{testing ? t("正在搜索…") : t("测试搜索")}</button>
            {test ? <span className={test.ok ? "okline" : "badline"}>{test.text}</span> : null}
          </div>
          <SaveRow saved={saved && !dirty} error={error}>
            {configured ? <button className="hob-btn" disabled={busy} onClick={() => void apply(provider, "")}>{t("删除 Key")}</button> : null}
            <button className="hob-btn hob-btn-primary" disabled={busy || testing || !dirty} onClick={() => void commit()}>{t("保存")}</button>
          </SaveRow>
          <div className="testrow">
            {confirmDelete
              ? <button className="hob-btn" disabled={busy} onClick={() => void remove()}>{t("确认删除")}</button>
              : <button className="hob-btn" disabled={busy} onClick={() => setConfirmDelete(true)}>{t("删除自定义搜索")}</button>}
          </div>
        </div>
      </Group>
    </>
  );
}

function SearchProviderDetail({ provider, configured, busy, save }: { provider: SearchProviderSetting; configured: boolean; busy: boolean; save: (p: SearchProviderSetting, key?: string) => Promise<string | null> }) {
  const info = SEARCH_INFO[provider.name as BuiltinSearchProviderName];
  const [url, setUrl] = useState(provider.baseUrl ?? "");
  const [key, setKey] = useState("");
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => setUrl(provider.baseUrl ?? ""), [provider.baseUrl]);
  const dirty = url.trim() !== (provider.baseUrl ?? "") || !!key.trim();
  const ready = info.keyless || configured || !!key.trim() || (info.keyOptional && !!url.trim());
  const runTest = async () => {
    setTesting(true); setTest(null);
    try {
      const result = await testSearch(provider.name, url.trim(), key.trim() || undefined);
      setTest({ ok: result.ok, text: result.ok ? t("搜索成功，返回 {n} 条结果", { n: result.count ?? 0 }) : result.error ?? t("搜索失败") });
      return result.ok;
    } catch (e) { setTest({ ok: false, text: errText(e) }); return false; }
    finally { setTesting(false); }
  };
  const apply = async (next: SearchProviderSetting, nextKey?: string) => {
    setError(null); setSaved(false);
    const message = await save(next, nextKey);
    if (message) { setError(message); return false; }
    setSaved(true); return true;
  };
  const commit = async () => { if (await runTest() && await apply({ ...provider, baseUrl: url.trim() || undefined }, key.trim() || undefined)) setKey(""); };
  return (
    <>
      <SubBack label={t("联网搜索")} />
      <PageHead title={info.label} desc={searchDesc(provider.name)} />
      <Group>
        <div className="ctl">
          <span style={{ fontSize: "var(--fs-base)" }}>{t("启用")}</span>
          <span className="sp" />
          <button className={`tog${provider.enabled ? "" : " off"}`} aria-label={t("{name}启用", { name: info.label })} aria-pressed={provider.enabled}
            disabled={busy || (!provider.enabled && !ready)} onClick={() => void apply({ ...provider, enabled: !provider.enabled })} />
        </div>
        {!provider.enabled && !ready ? <div className="note">{info.url ? t("填写服务地址") : t("填写 API Key")}{t("并保存后即可启用。")}</div> : null}
      </Group>
      <Group>
        <div className="formcard">
          {info.url ? (
            <>
              <div className="lbl">{t("服务地址")}</div>
              <div className="field"><input inputMode="url" autoComplete="url" spellCheck={false} value={url} onChange={(e) => { setUrl(e.target.value); setTest(null); setError(null); }} placeholder="http://127.0.0.1:8888" disabled={busy} /></div>
            </>
          ) : null}
          {info.keyless ? <div className="note">{t("不需要 API Key。")}</div> : (
            <>
              <div className="lbl">{t("API Key")}{info.keyOptional ? t("（可选）") : ""}</div>
              <div className="field">
                <input type="password" value={key} onChange={(e) => { setKey(e.target.value); setTest(null); setError(null); }} placeholder={configured ? t("已保存，留空不变") : t("填写 API Key")} disabled={busy} />
              </div>
              <div className="note">{t("API Key 只保存在本机，保存后不再显示。")}</div>
            </>
          )}
          <div className="testrow">
            <button className="hob-btn" onClick={() => void runTest()} disabled={busy || testing}>{testing ? t("正在搜索…") : t("测试搜索")}</button>
            {test ? <span className={test.ok ? "okline" : "badline"}>{test.text}</span> : null}
          </div>
          <SaveRow saved={saved && !dirty} error={error}>
            {configured ? <button className="hob-btn" disabled={busy} onClick={() => void apply(provider, "")}>{t("删除 Key")}</button> : null}
            {/* webrouter 没有要保存的字段：开关一点就保存。 */}
            {info.keyless ? null : <button className="hob-btn hob-btn-primary" disabled={busy || testing || !dirty} onClick={() => void commit()}>{t("保存")}</button>}
          </SaveRow>
        </div>
      </Group>
    </>
  );
}

const REPO_URL = "https://github.com/FFatTiger/hob";

/** 关于页：版本、更新状态、数据目录，以及仓库入口。 */
export function AboutView({ about }: { about: AboutInfo | null }) {
  if (!about) return <Empty>{t("正在读取版本信息…")}</Empty>;
  const update = about.update;
  return (
    <>
      <PageHead title={t("关于")} desc={about.home ? t("Hob 的版本与数据目录。") : t("Hob 的版本。")} />
      <div className="kvcard">
        <div className="kvrow">
          <span className="k">{t("Hob 版本")}</span>
          <span className="v">{about.version}</span>
        </div>
        {update?.status === "available" ? (
          <a className="kvrow linkrow" href={`${REPO_URL}/releases/tag/v${update.latest}`} target="_blank" rel="noreferrer">
            <span className="k update-available">{t("有新版本 {version}", { version: update.latest })}</span>
            <span className="v">
              <span className="link">{t("查看更新内容")}</span>
              <Icon name="out" size={13} />
            </span>
          </a>
        ) : update?.status === "up-to-date" ? (
          <div className="kvrow">
            <span className="k update-status">{t("已是最新版本")}</span>
          </div>
        ) : update?.status === "error" ? (
          <div className="kvrow">
            <span className="k update-status update-error">{t("检查更新失败：{reason}", { reason: update.error })}</span>
          </div>
        ) : null}
        {about.desktop ? (
          <div className="kvrow">
            <span className="k">{t("云桌面")}</span>
            <span className="v">
              {about.desktop.version ?? t("未连接")}
              {about.desktop.needsUpdate ? <button type="button" className="inline-link" onClick={() => setSection("desktop")}>{t("需要更新 · 去云桌面设置")}</button> : about.desktop.version ? <span className="kv-muted">{t("已是最新")}</span> : null}
            </span>
          </div>
        ) : null}
        {about.home ? <div className="kvrow">
          <span className="k">{t("数据目录")}</span>
          <span className="v">{about.home}</span>
        </div> : null}
        <LinkRow icon="github" label="GitHub" value="FFatTiger/hob" href={REPO_URL} />
      </div>
    </>
  );
}

function AboutSection() {
  const s = useApp();
  const [about, setAbout] = useState<AboutInfo | null>(null);
  useEffect(() => {
    void loadAbout().then(setAbout);
  }, []);
  const current = about ? { ...about, ...(s.update ? { update: s.update } : {}), ...(canHost(s.me) ? {} : { home: "" }) } : null;
  return <AboutView about={current} />;
}
