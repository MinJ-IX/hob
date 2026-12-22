import { Component, lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { getAvatarSeries } from "../../shared/avatar-series.ts";
import { t } from "../../shared/i18n.ts";
import { AssistantMenu } from "./components/AssistantMenu.tsx";
import { Chat, ChatPage } from "./components/Chat.tsx";
import { CommandPalette } from "./components/CommandPalette.tsx";
import { DropFiles } from "./components/DropFiles.tsx";
import { FilePreviewOverlay } from "./components/FilePreview.tsx";
import { NewGroupDialog } from "./components/GroupCreate.tsx";
import { JobOverlay } from "./components/JobDetail.tsx";
import { TurnOverlay } from "./components/TurnDetail.tsx";
import { Login } from "./components/Login.tsx";
import { Knowledge } from "./components/Knowledge.tsx";
import { Plugins } from "./components/Plugins.tsx";
import { MobileRoot, Sheet } from "./components/Mobile.tsx";
import { Panel } from "./components/Panel.tsx";
import { SettingsPage } from "./components/Settings.tsx";
import { Stars } from "./components/Stars.tsx";
import { Apps } from "./components/Apps.tsx";
import { Rail, Sidebar } from "./components/Sidebar.tsx";
import { AssistantSidebar, GroupSidebar, MobileAssistantTopics, MobileTopics } from "./components/Topics.tsx";
import { Home } from "./components/Home.tsx";
import { FeedPage, FeedWatchPage } from "./components/HomeBoard.tsx";
import { assistantSidebarFor, groupSidebarFor } from "./topics.ts";
import { useLayerMotion, useLeave } from "./motion.ts";
import { applyUpdate } from "./pwa.ts";
import { gonePages, layerList, pageKey, panelAssistant, panelDesk, type GonePage } from "./panel-stack.ts";
import { setSideCrowded, backPanel, closeLoginDesktop, ensureVisibleChatLoaded, finishLoginDesktop, panelLogin, goHome, loadDesktopWidth, loadSideWidth, openAssistant, openGroup, saveDesktopWidth, saveSideWidth, shallow, start, tick, togglePanel, toggleSideCollapsed, useAppSelect, type NoticeItem, type PanelPage, type State } from "./store.ts";
import { conversations, pinList } from "./home.ts";
import { isEditableElement, resolveDesktopShortcut } from "./shortcuts.ts";
import { pageOverlayNeeded, sideCrowded, sideHiddenOf, type PanelMode } from "./side-fit.ts";
import { clampSideWidth, SIDE_WIDTH_DEFAULT, SIDE_WIDTH_MAX, SIDE_WIDTH_MIN, sideWidthForKey } from "./sidebar-resize.ts";
import { isNarrow, updateStatusColor } from "./theme.ts";
import { closeDesktopFullscreen, closeGroupCreate, useDesktopFullscreen, useGroupCreateState } from "./ui-state.ts";
import { useDesktopScreens } from "./desktop-screens.ts";
import { Avatar, AvatarSeriesProvider } from "./sprites.tsx";

const LoginDesktop = lazy(() => import("./components/DesktopView.tsx").then((module) => ({ default: module.DesktopView })));

/** 右栏的页一层层盖上去：新页从右边滑进来，下面的页不动也不隐藏；退掉的页滑出去以后再卸。换了助手直接换，不滑。退场页锁定退出前的精确像素宽度避免重排。 */
function useLayers(stack: PanelPage[], owner: string | null, panelWidth: number) {
  const [shown, setShown] = useState({ stack, owner, width: panelWidth });
  const [gone, setGone] = useState<(GonePage & { width: number })[]>([]);
  if (shown.stack !== stack || shown.owner !== owner) {
    const keys = new Set(stack.map(pageKey));
    const added = gonePages(shown.stack, stack).map((g) => ({ ...g, width: shown.width }));
    setGone(shown.owner !== owner ? [] : [...gone.filter((g) => !keys.has(pageKey(g.page))), ...added]);
    setShown({ stack, owner, width: panelWidth });
  } else if (shown.width !== panelWidth) {
    setShown({ stack, owner, width: panelWidth });
  }
  useEffect(() => {
    if (!gone.length) return;
    const timer = setTimeout(() => setGone([]), 240);
    return () => clearTimeout(timer);
  }, [gone]);
  const widthByKey = new Map<string, number>();
  for (const g of gone) widthByKey.set(pageKey(g.page), g.width);
  return layerList(stack, gone).map((entry) => ({
    ...entry,
    leaveWidth: entry.leaving ? widthByKey.get(pageKey(entry.page)) : undefined,
  }));
}

function LayerBox({
  className,
  style,
  leaving,
  instant,
  children,
}: {
  className: string;
  style?: CSSProperties;
  leaving: boolean;
  instant?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayerMotion(ref, { kind: "layer", leaving, instant });
  return (
    <div ref={ref} className={className} style={style}>
      {children}
    </div>
  );
}

function isOpaqueWidePage(page: PanelPage): boolean {
  return page.kind === "file" || page.kind === "job" || page.kind === "jobs" || page.kind === "turn";
}

/** 按当前视口与布局纯数学算出右栏宽度（零 DOM 读取），供退场层锁定原宽。 */
function computePanelWidth(
  mode: PanelMode,
  viewportWidth: number,
  viewportHeight: number,
  sideW: number,
  sideHidden: boolean,
  deskWidth?: number,
): number {
  const vw = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1440;
  const vh = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 900;
  const gap = sideHidden ? 0 : sideW;
  switch (mode) {
    case "full":
      return Math.max(360, Math.round(vw - 72 - gap));
    case "page":
      return Math.round(Math.min(640, Math.max(360, vw - 72 - gap - 420)));
    case "wide":
      return Math.round(Math.min(640, vw * 0.48));
    case "focus":
      return Math.round(Math.max(360, Math.min(deskWidth ?? 720, vw - 72 - gap - 420, (vh - 110) * 1.6 + 32)));
    case "normal":
      return Math.round(vw <= 1040 ? Math.min(360, Math.max(280, vw * 0.34)) : 360);
    case "off":
      return 360;
  }
}

/** 页面已经写了「无法连接 Hob」，原始错误里重复的前缀去掉。 */
function rawError(text: string): string {
  return text.replace(/^无法连接 Hob：/, "");
}

/** 界面里哪一块渲染出错，React 会把整页卸掉成白屏；这里接住，给一张能刷新的卡，并写出错误好排查。 */
export class Crashed extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="boot">
        <div className="boot-card">
          <div className="t">{t("页面出错了")}</div>
          <div className="d">{t("刷新一下通常就好；还不行，把下面的错误发给开发者。")}</div>
          <button className="hob-btn hob-btn-primary" onClick={() => location.reload()}>{t("刷新")}</button>
          <div className="raw">{error.message || String(error)}</div>
        </div>
      </div>
    );
  }
}

const EMPTY_LIST: never[] = [];
const EMPTY_MAP: Record<string, never> = {};

function pickAvatarSeries(s: State) {
  return s.settings.settings.general.avatarSeries;
}

function pickAppShell(s: State) {
  return {
    phase: s.phase,
    error: s.error,
    notice: s.notice,
    notices: s.notices,
    offline: s.offline,
    updateReady: s.updateReady,
    page: s.page,
    mobile: s.mobile,
    sel: s.sel,
    gsel: s.gsel,
    tsel: s.tsel,
    hasNewTopic: Boolean(s.newTopic),
    sideHome: s.sideHome,
    collapsed: s.collapsed,
    sideCollapsed: s.sideCollapsed,
    sideCrowded: s.sideCrowded,
    sideOverride: s.sideOverride,
    nowWide: s.nowWide,
    theme: s.theme,
    sheet: s.sheet,
    viewer: s.viewer,
    textReader: s.textReader,
    desktopLogin: s.desktopLogin,
    deskTake: s.deskTake,
    feedWatchOpen: s.feedWatchOpen,
    panelStack: s.panelStack,
    assistants: s.assistants ?? EMPTY_LIST,
    assistantTopics: s.assistantTopics ?? EMPTY_LIST,
    groups: s.groups ?? EMPTY_LIST,
    groupPrefs: s.groupPrefs ?? EMPTY_MAP,
    approvals: s.approvals ?? EMPTY_MAP,
    delegations: s.delegations ?? EMPTY_MAP,
  };
}

export function App() {
  const avatarSeries = useAppSelect(pickAvatarSeries);
  const series = getAvatarSeries(avatarSeries);
  return (
    <AvatarSeriesProvider series={series}>
      <AppShell />
    </AvatarSeriesProvider>
  );
}

function AppShell() {
  const s = useAppSelect(pickAppShell, shallow);
  const desktop = useDesktopScreens();
  const groupCreate = useGroupCreateState();
  const desktopFullscreen = useDesktopFullscreen();
  const [narrow, setNarrow] = useState(isNarrow);
  const [viewport, setViewport] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }));
  const chat = useLeave(s.mobile === "chat" && Boolean(s.sel ?? s.gsel), 240);
  const settings = useLeave(s.page === "settings", 180);
  const knowledge = useLeave(s.page === "knowledge", 180);
  const plugins = useLeave(s.page === "plugins", 180);
  const sheet = useLeave(s.sheet, 180);
  // 左栏的群/多话题助手二级页（桌面）和手机的话题列表：退场时还要画着刚才那个群或助手，id 先记下来
  const sideGroup = groupSidebarFor(s.gsel, s.sideHome, s.groups);
  const sideAssistant = sideGroup ? undefined : assistantSidebarFor(s.sel, s.sideHome, s.assistants);
  const hasSecondarySide = Boolean(sideGroup || sideAssistant);
  const groupSide = useLeave(hasSecondarySide, 180);
  const sideTarget = useRef<{ kind: "group" | "assistant"; id: string } | undefined>(undefined);
  const sideSelected = useRef<{ gsel: string | null; sel: string | null; tsel: string | null; hasNewTopic: boolean }>({ gsel: null, sel: null, tsel: null, hasNewTopic: false });
  if (sideGroup) {
    sideTarget.current = { kind: "group", id: sideGroup.id };
    sideSelected.current = { gsel: s.gsel, sel: s.sel, tsel: s.tsel, hasNewTopic: s.hasNewTopic };
  } else if (sideAssistant) {
    sideTarget.current = { kind: "assistant", id: sideAssistant.id };
    sideSelected.current = { gsel: s.gsel, sel: s.sel, tsel: s.tsel, hasNewTopic: s.hasNewTopic };
  }
  // 打开页面时就在群或助手二级页：直接在那，不播推入
  const sideStill = useRef(hasSecondarySide);
  if (!groupSide.mounted) sideStill.current = false;
  const mobileAssistant = !s.gsel && s.sel ? s.assistants.find((a) => a.id === s.sel && Boolean(a.topics)) : undefined;
  const topicsPane = useLeave(s.mobile !== "list" && Boolean(s.gsel || mobileAssistant), 180);
  const topicsTarget = useRef<{ kind: "group" | "assistant"; id: string } | undefined>(undefined);
  const topicsSelected = useRef<string | null>(null);
  if (s.mobile !== "list" && s.gsel) {
    topicsTarget.current = { kind: "group", id: s.gsel };
    topicsSelected.current = s.gsel;
  } else if (s.mobile !== "list" && mobileAssistant) {
    topicsTarget.current = { kind: "assistant", id: mobileAssistant.id };
    topicsSelected.current = null;
  }
  const top = s.panelStack.at(-1);

  useLayoutEffect(() => {
    updateStatusColor(s, narrow);
  }, [s.phase, s.page, s.mobile, s.sheet, s.panelStack, s.theme, narrow]);

  useEffect(() => {
    void start();
  }, []);

  useEffect(() => {
    const login = s.desktopLogin;
    if (!login) return;
    if (s.approvals[login.approvalId]?.status !== "pending") closeLoginDesktop(login.approvalId);
  }, [s.desktopLogin, s.approvals]);

  const loginApprovalId = s.desktopLogin?.approvalId;
  const loginApproval = loginApprovalId ? s.approvals[loginApprovalId] : undefined;
  const loginProfile = s.desktopLogin
    ? (s.desktopLogin.screenId ?? desktop.profiles[s.desktopLogin.assistantId] ?? s.desktopLogin.assistantId)
    : undefined;
  // 电脑上登录视图在右栏展开里（Panel），这里只管手机的全屏
  const loginOverlay = narrow && s.desktopLogin && loginApprovalId && loginApproval?.status === "pending" && loginProfile ? (
    <Suspense fallback={null}>
      <LoginDesktop
        key={`${loginApprovalId}:${loginProfile}`}
        initialScreen={loginProfile}
        takeOver
        loginApprovalId={loginApprovalId}
        onDone={() => finishLoginDesktop(loginApprovalId, loginProfile)}
        onClose={() => closeLoginDesktop(loginApprovalId)}
      />
    </Suspense>
  ) : null;
  // 跨 768 断点共享的建群对话框与全屏云桌面：放进两种布局共用的节点，缩放/转屏不卸载
  const sharedModals = (
    <>
      {groupCreate.open ? <NewGroupDialog onClose={() => closeGroupCreate(false)} /> : null}
      {desktopFullscreen ? (
        <Suspense fallback={null}>
          <LoginDesktop
            key={`fs:${desktopFullscreen.screenId}:${desktopFullscreen.mode}`}
            initialScreen={desktopFullscreen.screenId}
            takeOver={desktopFullscreen.mode === "take"}
            usedBy={desktopFullscreen.usedBy}
            onClose={closeDesktopFullscreen}
          />
        </Suspense>
      ) : null}
    </>
  );


  useEffect(() => {
    if (!s.panelStack.length) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !event.defaultPrevented) backPanel(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [s.panelStack]);

  useEffect(() => {
    const onResize = () => { setNarrow(isNarrow()); setViewport({ width: window.innerWidth, height: window.innerHeight }); };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    if (!narrow && s.phase === "ready") ensureVisibleChatLoaded();
  }, [narrow, s.phase, s.gsel, s.sel, s.tsel, s.hasNewTopic]);

  // “进行中 · N 分钟”要自己走
  useEffect(() => {
    const timer = setInterval(() => tick(), 30000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const n =
      s.assistants.reduce((sum, a) => sum + a.unread, 0) +
      s.assistantTopics.reduce((sum, t) => sum + t.unread, 0) +
      s.groups.reduce((sum, g) => sum + g.unread, 0);
    document.title = n > 0 ? `(${n}) Hob` : "Hob";
  }, [s.assistants, s.assistantTopics, s.groups]);

  // 桌面全局快捷键：⌘\ 切左栏、⌘. 切右栏、⇧⌘H 回首页、Alt+1~9 切置顶对话
  useEffect(() => {
    if (s.phase !== "ready" || narrow) return;
    const onKey = (event: KeyboardEvent) => {
      const action = resolveDesktopShortcut(event, {
        inChat: s.page === "main" && Boolean(s.sel || s.gsel),
        inEditable: isEditableElement(event.target),
        hasModal: Boolean(document.querySelector('[aria-modal="true"], [role="dialog"]')) || Boolean(s.viewer) || Boolean(s.textReader) || Boolean(s.desktopLogin),
      });
      if (!action) return;
      if (action.kind === "toggle-side") {
        event.preventDefault();
        toggleSideCollapsed();
      } else if (action.kind === "toggle-panel") {
        event.preventDefault();
        togglePanel();
      } else if (action.kind === "go-home") {
        event.preventDefault();
        goHome();
      } else if (action.kind === "pin") {
        const pins = pinList(conversations(s.assistants, s.groups, s.groupPrefs, s.approvals, s.assistantTopics, s.delegations), "");
        const picked = pins[action.index];
        if (!picked) return;
        event.preventDefault();
        if (s.page !== "main") goHome();
        if (picked.kind === "assistant") void openAssistant(picked.id);
        else void openGroup(picked.id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [s.phase, s.page, s.sel, s.gsel, s.viewer, s.textReader, s.desktopLogin, s.assistants, s.assistantTopics, s.groups, s.groupPrefs, s.approvals, s.delegations, narrow]);

  // 桌面左栏与云桌面右栏都支持拖拽调宽，双击拖拽线恢复默认
  const sidestack = useRef<HTMLDivElement>(null);
  const panelwrap = useRef<HTMLDivElement>(null);
  const [desktopWidth, setDesktopWidth] = useState(loadDesktopWidth);
  const [sideWidth, setSideWidth] = useState(loadSideWidth);
  const startSideResize = (event: React.PointerEvent<HTMLDivElement>) => {
    const stack = sidestack.current;
    if (!stack || event.button !== 0) return;
    event.preventDefault();
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    const startX = event.clientX;
    const startWidth = stack.getBoundingClientRect().width;
    stack.classList.add("resizing");
    const move = (e: PointerEvent) => {
      const next = clampSideWidth(startWidth + e.clientX - startX);
      stack.style.setProperty("--side-width", `${next}px`);
      panelwrap.current?.style.setProperty("--panel-side-w", `${next}px`);
    };
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
      stack.classList.remove("resizing");
      const width = clampSideWidth(stack.getBoundingClientRect().width);
      setSideWidth(width);
      saveSideWidth(width);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  };
  const onSideResizeKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const next = sideWidthForKey(sideWidth, event.key);
    if (next === undefined) return;
    event.preventDefault();
    setSideWidth(next ?? undefined);
    saveSideWidth(next);
  };
  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    const wrap = panelwrap.current;
    if (!wrap || event.button !== 0) return;
    event.preventDefault();
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    const startX = event.clientX;
    const startWidth = wrap.getBoundingClientRect().width;
    wrap.classList.add("resizing");
    const move = (e: PointerEvent) => wrap.style.setProperty("--desk-w", `${Math.max(360, startWidth + startX - e.clientX)}px`);
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
      wrap.classList.remove("resizing");
      // 存实际显示出来的宽度：拖过了上限也只记上限
      const width = wrap.getBoundingClientRect().width;
      setDesktopWidth(width);
      saveDesktopWidth(width);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  };
  // 右栏展开成云桌面（助手唤醒自动展开、用户点展开、接管、去登录）：要在下面的提前返回之前算，钩子顺序才不变
  const desktopFocus = Boolean(panelLogin(s)) || s.nowWide && (!s.gsel || !top || top.kind === "member") && (Boolean(s.deskTake) || panelDesk(
    s.panelStack,
    s.sel,
    s.gsel,
    s.groups,
    desktop,
    !s.gsel && s.tsel ? { topicId: s.tsel } : undefined,
    Boolean(!s.gsel && !s.tsel && s.assistants.find((a) => a.id === panelAssistant(s.panelStack, s.sel))?.topics),
  ).awake);
  const mainTop = s.page === "main" ? top : undefined;
  const fullPage = (mainTop?.kind === "file" || mainTop?.kind === "job" || mainTop?.kind === "turn") && mainTop.full;
  // 任务、文件这类宽页打开时优先右栏变宽、把对话区挤窄；但如果左栏收起后对话仍会小于 420px（视口 < 852px），就改成从图标栏右缘盖在对话上，底下保持原宽不重排
  const widePage = mainTop?.kind === "file" || mainTop?.kind === "job" || mainTop?.kind === "jobs" || mainTop?.kind === "turn";
  const overlayNeeded = pageOverlayNeeded(viewport.width);
  const pageOverlay = widePage && !fullPage && overlayNeeded;
  // 桌面没打开对话就是首页：右栏收起，点开的任务、文件在够宽时照样并排撑开，放不下时盖上来
  const home = !s.sel && !s.gsel;
  const panelMode: PanelMode = fullPage ? "full" : widePage && !pageOverlay ? "page" : home || s.collapsed ? "off" : desktopFocus ? "focus" : s.nowWide ? "wide" : "normal";
  // 三栏摆不下时左栏先让位（side-fit.ts）；渲染期即同步得出 sideHidden，避免 useEffect 晚一帧触发对话区反向宽度抖动
  const crowded = !narrow && sideCrowded({ viewportWidth: viewport.width, viewportHeight: viewport.height, sideWidth, panel: panelMode, deskWidth: desktopWidth });
  useEffect(() => setSideCrowded(crowded), [crowded]);
  const effectiveSideOverride = crowded === s.sideCrowded ? s.sideOverride : false;
  const sideHidden = sideHiddenOf({ sideCollapsed: s.sideCollapsed, sideCrowded: crowded, sideOverride: effectiveSideOverride }) && !home;
  const panelOpen = panelMode !== "off" && panelMode !== "full";
  const effectiveSideMax = Math.max(248, (Number.isFinite(viewport.width) && viewport.width > 0 ? viewport.width : 1440) - 72 - (panelOpen ? 780 : 420));
  const effectiveSideW = Math.min(sideWidth ?? SIDE_WIDTH_DEFAULT, effectiveSideMax);
  const currentPanelWidth = computePanelWidth(panelMode, viewport.width, viewport.height, effectiveSideW, sideHidden, desktopWidth);
  const activeLayerWidth = pageOverlay
    ? Math.max(360, Math.round((Number.isFinite(viewport.width) && viewport.width > 0 ? viewport.width : 1440) - 72))
    : currentPanelWidth;
  const layers = useLayers(s.panelStack, s.sel, activeLayerWidth);
  const isCoveredJob = (page: PanelPage, leaving: boolean) => {
    if (leaving || (page.kind !== "job" && page.kind !== "jobs")) return false;
    const key = pageKey(page);
    const idx = s.panelStack.findIndex((entry) => pageKey(entry) === key);
    return idx >= 0 && s.panelStack.slice(idx + 1).some(isOpaqueWidePage);
  };
  const mobileLayers = layers.map(({ page, leaving }) => (
    <LayerBox key={pageKey(page)} className={`mlayer${leaving ? " leaving" : ""}`} leaving={leaving}>
      {page.kind === "file" ? <FilePreviewOverlay page={page} leaving={leaving} />
        : page.kind === "job" || page.kind === "jobs" ? <JobOverlay page={page} leaving={leaving} covered={isCoveredJob(page, leaving)} />
        : page.kind === "turn" ? <TurnOverlay page={page} leaving={leaving} />
        : <Sheet page={page} leaving={leaving} />}
    </LayerBox>
  ));
  if (s.phase === "login") return <Login />;

  if (s.phase === "error") {
    return (
      <div className="boot">
        <div className="boot-card">
          <div className="t">{t("无法连接 Hob")}</div>
          <div className="d">{t("请检查网络，或确认 Hob 服务已启动。")}</div>
          <button className="hob-btn hob-btn-primary" onClick={() => location.reload()}>
            {t("重试")}
          </button>
          {s.error ? <div className="raw">{rawError(s.error)}</div> : null}
        </div>
      </div>
    );
  }

  if (s.phase === "loading") return <div className="boot"><div className="boot-loading"><Avatar sprite="hob" size={92} motion="think" /><span className="activity-shimmer">{t("正在连接 Hob…")}</span></div></div>;

  const toastItems: NoticeItem[] = s.notices?.length ? s.notices : s.notice ? [{ id: 0, text: s.notice }] : [];
  const toast = toastItems.length ? (
    <div className="toast-stack" role="status" aria-live="polite">
      {toastItems.map((item) => (
        <div className="toast" key={item.id}>
          <span className="toast-text">{item.text}</span>
          {item.action ? (
            <button
              type="button"
              className="toast-action"
              onClick={() => item.action?.onClick()}
            >
              {item.action.label}
            </button>
          ) : null}
        </div>
      ))}
    </div>
  ) : s.updateReady ? (
    <button type="button" className="upd" onClick={() => void applyUpdate()}>
      {t("有新版本，立即更新")}
    </button>
  ) : null;

  const commandPalette = <CommandPalette />;

  // 拖文件进窗口：只在界面里接管，登录页/连不上时不管；知识库自己能拖文件进分类，不接管全局拖放
  const drop = <DropFiles />;
  const overlayActive = s.page !== "main";
  const showDrop = s.page === "main" || settings.mounted;

  // 整页（设置、插件、知识库、收藏、应用、动态）盖在主界面上，主界面和左栏置顶区保持挂载，返回首页不重建、不闪白
  const overlays = (
    <>
      {settings.mounted ? (
        <>
          <SettingsPage narrow={narrow} leaving={settings.leaving} />
          {/* 设置 → 工作 → 查看全部任务：任务记录直接盖在设置页上 */}
          {s.page === "settings" ? (narrow ? mobileLayers : <><JobOverlay /><FilePreviewOverlay /></>) : null}
        </>
      ) : null}
      {s.page === "stars" ? <Stars narrow={narrow} /> : null}
      {s.page === "apps" ? <Apps narrow={narrow} /> : null}
      {s.page === "feed" ? (s.feedWatchOpen ? <FeedWatchPage narrow={narrow} /> : <FeedPage full={!narrow} standalone={narrow} />) : null}
      {plugins.mounted ? <Plugins narrow={narrow} leaving={plugins.leaving} /> : null}
      {knowledge.mounted ? (
        <>
          <Knowledge narrow={narrow} leaving={knowledge.leaving} />
          {s.page === "knowledge" && narrow ? mobileLayers : null}
        </>
      ) : null}
    </>
  );

  if (narrow) {
    const mobileLayersOpen = !overlayActive && mobileLayers.length > 0;
    const listInactive = overlayActive || s.mobile !== "list" || sheet.mounted || mobileLayersOpen;
    const topicsInactive = overlayActive || s.mobile !== "topics" || topicsPane.leaving || sheet.mounted || mobileLayersOpen;
    const chatInactive = overlayActive || s.mobile !== "chat" || chat.leaving || sheet.mounted || mobileLayersOpen;
    return (
      <>
        <div className="mapp" inert={overlayActive} aria-hidden={overlayActive || undefined}>
          <div className={`mpane list${s.mobile === "list" ? "" : " back"}`} inert={listInactive} aria-hidden={listInactive || undefined}>
            <MobileRoot />
          </div>
          {topicsPane.mounted && topicsTarget.current ? (
            <div className={`mpane topics${topicsPane.leaving ? " out" : s.mobile === "chat" ? " back" : ""}`} inert={topicsInactive} aria-hidden={topicsInactive || undefined}>
              {topicsTarget.current.kind === "group"
                ? <MobileTopics groupId={topicsTarget.current.id} selectedId={topicsSelected.current} leaving={topicsPane.leaving} />
                : <MobileAssistantTopics assistantId={topicsTarget.current.id} leaving={topicsPane.leaving} />}
            </div>
          ) : null}
          {chat.mounted ? (
            <div className={`mpane chat${chat.leaving ? " out" : ""}`} inert={chatInactive} aria-hidden={chatInactive || undefined}>
              <ChatPage />
            </div>
          ) : null}
          {sheet.mounted ? <Sheet leaving={sheet.leaving} page={null} /> : null}
          {!overlayActive ? mobileLayers : null}
        </div>
        {overlays}
        <AssistantMenu />
        {showDrop ? drop : null}
        {toast}
        {loginOverlay}
        {sharedModals}
        {commandPalette}
      </>
    );
  }

  const panelWrapStyle = desktopWidth || sideWidth
    ? {
        ...(desktopWidth ? { ["--desk-w" as string]: `${desktopWidth}px` } : {}),
        ...(sideWidth ? { ["--panel-side-w" as string]: `${sideWidth}px` } : {}),
      }
    : undefined;

  return (
    <div className={`app${fullPage ? " preview-full" : ""}${sideHidden ? " side-collapsed" : ""}`}>
      <Rail />
      <div
        ref={sidestack}
        className={`sidestack${panelOpen ? " panel-open" : ""}`}
        style={!sideHidden && sideWidth ? { ["--side-width" as string]: `${sideWidth}px` } : undefined}
        inert={sideHidden || overlayActive}
        aria-hidden={overlayActive || undefined}
      >
        <div className={`sidepane home${hasSecondarySide ? " away" : ""}`} inert={hasSecondarySide} aria-hidden={hasSecondarySide ? true : undefined}>
          <Sidebar />
        </div>
        {groupSide.mounted && sideTarget.current ? (
          <div className={`sidepane grp${groupSide.leaving ? " out" : ""}${sideStill.current ? " still" : ""}`} inert={groupSide.leaving} aria-hidden={groupSide.leaving || undefined}>
            {sideTarget.current.kind === "group"
              ? <GroupSidebar groupId={sideTarget.current.id} selectedId={sideSelected.current.gsel} leaving={groupSide.leaving} />
              : <AssistantSidebar assistantId={sideTarget.current.id} selectedSel={sideSelected.current.sel} selectedTopicId={sideSelected.current.tsel} isNewTopic={sideSelected.current.hasNewTopic} leaving={groupSide.leaving} />}
          </div>
        ) : null}
        {!sideHidden ? (
          <div
            className="side-resize"
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label={t("拖动调整左栏宽度")}
            aria-valuemin={SIDE_WIDTH_MIN}
            aria-valuemax={SIDE_WIDTH_MAX}
            aria-valuenow={sideWidth ?? SIDE_WIDTH_DEFAULT}
            onPointerDown={startSideResize}
            onKeyDown={onSideResizeKeyDown}
            onDoubleClick={() => {
              sidestack.current?.style.removeProperty("--side-width");
              panelwrap.current?.style.removeProperty("--panel-side-w");
              setSideWidth(undefined);
              saveSideWidth(null);
            }}
          />
        ) : null}
      </div>
      {home ? <Home covered={overlayActive} /> : <Chat covered={overlayActive} />}
      {/* 右栏宽度跟根页走（收起、云桌面展开），够宽时宽页（任务、文件）打开也即时就位、把对话挤窄；放不下（视口 < 852px）时右栏与对话保持原宽，宽页以 .panel-layer.wide.overlay 纯 transform 滑入盖在上面 */}
      <div
        ref={panelwrap}
        className={`panelwrap${fullPage ? " full" : widePage && !pageOverlay ? " wide page" : home || s.collapsed ? " off" : desktopFocus ? " wide focus" : s.nowWide ? " wide" : ""}`}
        data-side-hidden={sideHidden ? "" : undefined}
        style={panelWrapStyle}
        inert={overlayActive}
        aria-hidden={overlayActive || undefined}
      >
        {desktopFocus && (!widePage || pageOverlay) && !fullPage && !home && !s.collapsed ? <div className="panel-resize" role="separator" aria-orientation="vertical" aria-label={t("拖动调整云桌面宽度")} onPointerDown={startResize} /> : null}
        {/* 首页右栏是收起的：不渲染根页，免得回首页那一刻在滑出去的面板里重画一遍主助手的资料 */}
        {home ? null : <Panel page={null} />}
        {!overlayActive ? layers.map(({ page, leaving, leaveWidth }) => {
          const wideLayer = page.kind === "file" || page.kind === "job" || page.kind === "jobs" || page.kind === "turn";
          const overlayLayer = wideLayer && overlayNeeded && !(page.kind !== "jobs" && page.full);
          return (
            <LayerBox
              key={pageKey(page)}
              className={`panel-layer${wideLayer ? " wide" : ""}${overlayLayer ? " overlay" : ""}${page.kind === "job" && page.instant ? " instant" : ""}${leaving ? " leaving" : ""}`}
              style={leaving && leaveWidth ? { ["--leave-w" as string]: `${leaveWidth}px` } : undefined}
              leaving={leaving}
              instant={page.kind === "job" && Boolean(page.instant)}
            >
              {page.kind === "file" ? <FilePreviewOverlay embedded page={page} leaving={leaving} />
                : page.kind === "job" || page.kind === "jobs" ? <JobOverlay embedded page={page} leaving={leaving} covered={isCoveredJob(page, leaving)} />
                : page.kind === "turn" ? <TurnOverlay embedded page={page} leaving={leaving} />
                : <Panel page={page} leaving={leaving} />}
            </LayerBox>
          );
        }) : null}
      </div>
      {overlays}
      <AssistantMenu />
      {s.offline ? <div className="toast">{s.offline}</div> : null}
      {showDrop ? drop : null}
      {toast}
      {loginOverlay}
      {sharedModals}
      {commandPalette}
    </div>
  );
}
