// 手机上的返回：每次打开页面（对话、助手信息、设置的各级、任务、文件预览）压一条浏览器历史。
// iPhone 侧滑、安卓返回键、浏览器后退都走 popstate，关到上一条历史那时的样子；
// 点页面里的返回按钮关掉的，同步退掉多出来的历史，免得之后侧滑多退一次。
// 桌面端同样支持浏览器后退 / 前进：页面地址变化时压一条历史，popstate 时按 hash 还原对应页面。
import {
  applyRoute,
  backPanel,
  closeApp,
  closeFeedWatch,
  closeImageViewer,
  closeKnowledge,
  closePlugins,
  openPlugins,
  closeSettings,
  closeSheet,
  closeSub,
  closeTextReader,
  getState,
  goHome,
  leaveChat,
  leaveTopicList,
  setMobile,
  setSection,
  subscribe,
  type State,
} from "./store.ts";
import { routeHash } from "./route.ts";
import { isNarrow } from "./theme.ts";

type Layer = "plugins" | "pluginDetail" | "stars" | "apps" | "app" | "feed" | "feedWatch" | "chat" | "topics" | "sheet" | "knowledge" | "settings" | "section" | "sub" | "panelPage" | "textReader" | "viewer";

function pushChatLayers(s: State, out: Layer[], sheet = s.sheet, panelStack = s.panelStack ?? []) {
  if ((s.gsel || (s.sel && s.assistants?.some((a) => a.id === s.sel && Boolean(a.topics)))) && s.mobile !== "list") out.push("topics");
  if (s.mobile === "chat" && (s.sel || s.gsel)) out.push("chat");
  if (sheet) out.push("sheet");
  for (const _page of panelStack) out.push("panelPage");
}

function pushAppLayers(s: State, out: Layer[], ctx: { openAppId?: string | null; appReturn?: State["appReturn"]; appReturnSheet?: boolean; appFromTab?: boolean }) {
  if (ctx.appReturn) {
    pushChatLayers(s, out, ctx.appReturnSheet ?? false, ctx.appReturn);
    if (ctx.openAppId) out.push("app");
  } else if (ctx.appFromTab) {
    if (ctx.openAppId) out.push("app");
  } else {
    out.push("apps");
    if (ctx.openAppId) out.push("app");
  }
}

/** 当前从底到顶叠着哪几层。 */
export function layers(s: State, narrow: boolean): Layer[] {
  if (!narrow) return [];
  const out: Layer[] = [];
  if (s.page === "plugins") {
    out.push("plugins");
    if (s.pluginId) out.push("pluginDetail");
  } else if (s.page === "knowledge") {
    out.push("knowledge");
  } else if (s.page === "stars") {
    out.push("stars");
  } else if (s.page === "feed") {
    if (!s.feedFromTab) out.push("feed");
    if (s.feedWatchOpen) out.push("feedWatch");
  } else if (s.page === "apps") {
    pushAppLayers(s, out, s);
  } else if (s.page === "settings") {
    if (s.settingsReturn) {
      pushAppLayers(s, out, s.settingsReturn);
    } else {
      out.push("settings");
    }
    if (s.section) out.push("section");
    if (s.sub) out.push("sub");
  } else {
    pushChatLayers(s, out, s.sheet, []);
  }
  for (const _page of s.panelStack) out.push("panelPage");
  if (s.textReader) out.push("textReader");
  if (s.viewer) out.push("viewer");
  return out;
}

const CLOSE: Record<Layer, () => void> = {
  plugins: closePlugins,
  pluginDetail: () => openPlugins(),
  stars: goHome,
  apps: goHome,
  app: closeApp,
  feed: goHome,
  feedWatch: closeFeedWatch,
  panelPage: backPanel,
  textReader: closeTextReader,
  viewer: closeImageViewer,
  sheet: closeSheet,
  knowledge: () => { closeKnowledge(); setMobile("list"); },
  chat: leaveChat,
  topics: leaveTopicList,
  sub: closeSub,
  section: () => setSection(null),
  settings: closeSettings,
};

function hasDeepLinkUrl(): boolean {
  if (new URLSearchParams(location.search).has("a")) return true;
  const hash = location.hash;
  return Boolean(hash && hash !== "#" && hash !== "#/");
}

function isColdBootDeepLink(s: State): boolean {
  return s.phase === "loading" && (Boolean(s.gsel || s.sel) || hasDeepLinkUrl());
}

function parseDepth(state: unknown): number {
  const raw = Number((state as { hobDepth?: number } | null)?.hobDepth ?? 0);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0;
}

export function startHistory(narrow: () => boolean = isNarrow) {
  // 每条历史记着它那时叠了几层。一次打开好几层（首页直接点进群里的任务）只压一条：
  // iPhone 侧滑时显示的是压历史那一刻的截图，中间几层从没露过面，截图全是首页；退一次就回到原来那页
  const entries = [0];
  let skipPops = 0;
  let skipTimer: ReturnType<typeof setTimeout> | undefined;
  let popping = false;
  let lastDesktopUrl = location.pathname + location.search + location.hash;
  let desktopPrimed = false;
  // ?a= 只在打开时读一次（通知点进来的地址），之后地址里的对话由 hash 表示；留着它，退回首页那条的地址还会再进对话
  const search = () => {
    const params = new URLSearchParams(location.search);
    params.delete("a");
    const rest = params.toString();
    return rest ? `?${rest}` : "";
  };
  const url = () => location.pathname + search() + routeHash(getState(), narrow());
  // 手机上一打开就在对话/子页里，或冷启动带着深链正在加载（从通知点进来）：
  // 第一条历史记成首页（地址也是首页），等目标层就绪并画完首帧再压目标那一条。
  // iPhone 侧滑会跳过脚本在没有点按时压的历史，只有第一条一定回得去，所以它得是首页；
  // 侧滑时 WebKit 也可能按这条的地址重新加载，地址是首页才回到首页
  let active = true;
  const initialLayers = narrow() ? layers(getState(), true) : [];
  let booting = narrow() && (initialLayers.length > 0 || isColdBootDeepLink(getState()));
  let bootFramesQueued = false;
  const clearSkipTimer = () => {
    if (skipTimer !== undefined) {
      clearTimeout(skipTimer);
      skipTimer = undefined;
    }
  };
  const queueBootFinish = () => {
    if (bootFramesQueued || !booting) return;
    bootFramesQueued = true;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (!active || !booting) return;
      booting = false;
      sync();
    }));
  };
  history.replaceState({ hobDepth: 0 }, "", booting ? location.pathname + search() : url());
  lastDesktopUrl = url();
  if (initialLayers.length > 0) queueBootFinish();

  const sync = () => {
    // 退历史（history.go）是异步的，等它落地再改地址，免得改到正要离开的那条
    if (popping || skipPops > 0) return;
    if (booting) {
      const s = getState();
      if (!narrow() || s.phase === "login" || s.phase === "error" || (s.bootSettled && layers(s, true).length === 0)) {
        booting = false;
      } else if (layers(s, true).length > 0) {
        queueBootFinish();
        return;
      } else {
        return;
      }
    }
    if (!narrow()) {
      const next = url();
      const ready = getState().phase === "ready";
      if (!desktopPrimed) {
        if (next !== lastDesktopUrl) history.replaceState({ hobDepth: 0 }, "", next);
        lastDesktopUrl = next;
        if (ready) desktopPrimed = true;
        return;
      }
      if (next !== lastDesktopUrl) {
        lastDesktopUrl = next;
        history.pushState({ hobDepth: 0 }, "", next);
      }
      return;
    }
    const n = layers(getState(), narrow()).length;
    let back = 0;
    while (entries.length - back > 1 && entries[entries.length - back - 2]! >= n) back++;
    if (back) {
      skipPops++;
      entries.length -= back;
      // 某些移动端 WebKit 在历史栈失步时会吞掉 history.go(-back) 的 popstate；超时自愈防止 skipPops 永久锁死 sync()
      clearSkipTimer();
      skipTimer = setTimeout(() => {
        skipTimer = undefined;
        if (!active || skipPops === 0) return;
        skipPops = 0;
        sync();
      }, 400);
      history.go(-back);
      return;
    }
    if (entries.at(-1)! > n) {
      entries[entries.length - 1] = n;
      history.replaceState({ hobDepth: n }, "", url());
    }
    if (entries.at(-1)! < n) {
      entries.push(n);
      history.pushState({ hobDepth: n }, "", url());
    }
    const targetUrl = url();
    const currentUrl = location.pathname + location.search + location.hash;
    if (targetUrl !== currentUrl || parseDepth(history.state) !== n) {
      history.replaceState({ hobDepth: n }, "", targetUrl);
    }
  };

  const onPop = (event: PopStateEvent) => {
    if (skipPops > 0) {
      skipPops--;
      if (skipPops === 0) clearSkipTimer();
      sync();
      return;
    }
    if (booting) booting = false;
    if (!narrow()) {
      popping = true;
      applyRoute?.(location.hash);
      const resolved = url();
      const raw = location.pathname + location.search + location.hash;
      if (resolved !== raw) history.replaceState({ hobDepth: 0 }, "", resolved);
      lastDesktopUrl = resolved;
      popping = false;
      return;
    }
    const depth = parseDepth(event.state);
    while (entries.length > 1 && entries.at(-1)! > depth) entries.pop();
    popping = true;
    // 一次后退可能跨好几层（长按返回选更早的一条、一次打开的几层），逐层关到和历史一样深
    for (let guard = 0; guard < 10; guard++) {
      const top = layers(getState(), narrow()).at(-1);
      if (!top || layers(getState(), narrow()).length <= depth) break;
      CLOSE[top]();
    }
    popping = false;
    sync();
  };
  window.addEventListener("popstate", onPop);

  // 一次点击里的几次状态变化（收右栏、换对话、开任务）合成一次再对历史
  let queued = false;
  const unsub = subscribe(() => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => { queued = false; if (active) sync(); });
  });
  sync();
  return () => {
    active = false;
    clearSkipTimer();
    window.removeEventListener("popstate", onPop);
    unsub();
  };
}
