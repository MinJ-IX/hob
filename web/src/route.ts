// 地址里的 hash 和页面的对应：#/chat/<助手 id>[/<右栏的页>]、#/group/<群 id>[/<右栏的页>]、#/settings[/<分栏>]。首页没有 hash。
import type { PanelPage } from "./panel-stack.ts";

export const SETTINGS_SECTIONS = ["account", "multi-user", "general", "appearance", "rules", "passwords", "channels", "remote-access", "providers", "models", "memory", "image", "knowledge", "search", "skills", "desktop", "computers", "apps", "work", "webhooks", "storage", "usage", "background", "push", "support", "about"] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

type RouteState = { page: "main" | "settings" | "knowledge" | "plugins" | "stars" | "apps" | "feed"; feedWatchOpen?: boolean; pluginId?: string | null; pluginPage?: "installed" | "market" | "new"; section: SettingsSection | null; sel: string | null; gsel?: string | null; tsel?: string | null; mobile: "list" | "topics" | "chat"; panelStack?: PanelPage[]; sub?: { kind: string; id?: string } | null; openAppId?: string | null };

function decode(arg: string | undefined): string | null {
  try {
    return arg ? decodeURIComponent(arg) : null;
  } catch {
    return null; // 手改坏的 %xx：当成没写
  }
}

/** 右栏的页：#/chat/<助手>/skills、/job/<id>、/file/<路径> 这样接在助手后面。 */
function parsePanel(
  kind: string | undefined,
  arg: string | null,
  assistantId?: string,
  topicId?: string,
  groupId?: string,
  extraArg?: string | null,
): PanelPage | undefined {
  if (kind === "job" || kind === "routine" || kind === "groupSettings" || kind === "member") return arg ? { kind, id: arg } : undefined;
  if (kind === "turn" && groupId) {
    if (extraArg) {
      if (!arg) return undefined;
      return {
        kind: "turn",
        assistantId: arg,
        groupId,
        ...(extraArg !== "current" ? { itemId: extraArg } : {}),
      };
    }
    if (arg && arg !== "current") {
      return { kind: "turn", assistantId: "", groupId, itemId: arg };
    }
    return undefined;
  }
  if (kind === "turn" && assistantId) {
    return {
      kind: "turn",
      assistantId,
      ...(topicId ? { topicId } : {}),
      ...(arg && arg !== "current" ? { itemId: arg } : {}),
    };
  }
  if (kind === "file") return arg ? { kind, path: arg, full: false } : undefined;
  if (kind === "assistantField") return arg === "dutyLong" || arg === "instructions" ? { kind, field: arg } : undefined;
  if (kind === "assistantPick") {
    return arg === "conversationModel" || arg === "workModel" || arg === "allowed" || arg === "color" ? { kind, field: arg } : undefined;
  }
  if (kind === "routines" || kind === "skills" || kind === "knowledge" || kind === "rules" || kind === "topicRules" || kind === "topicModels" || kind === "watch" || kind === "assistant" || kind === "jobs" || kind === "newRoutine") return { kind };
}

function panelHash(page: PanelPage): string {
  if (page.kind === "job" || page.kind === "routine" || page.kind === "groupSettings" || page.kind === "member") return `/${page.kind}/${encodeURIComponent(page.id)}`;
  if (page.kind === "turn") {
    if (page.groupId) {
      return page.assistantId
        ? `/turn/${encodeURIComponent(page.assistantId)}/${encodeURIComponent(page.itemId ?? "current")}`
        : `/turn/${encodeURIComponent(page.itemId ?? "current")}`;
    }
    return `/turn/${encodeURIComponent(page.itemId ?? "current")}`;
  }
  if (page.kind === "assistantField" || page.kind === "assistantPick") return `/${page.kind}/${page.field}`;
  if (page.kind === "file") return !page.path ? "" : `/file/${encodeURIComponent(page.path)}`;
  return `/${page.kind}`;
}

/** 地址里的 hash：刷新时据此回到原来那页。设置里的子页支持头像系列（#/settings/appearance/series/<id 或 new>）和密码（#/settings/passwords/<id|new|deleted>），前进后退都能回到它。 */
export function parseRoute(hash: string): { sel: string | null; topic?: string; group?: string; settings: boolean; section: SettingsSection | null; settingsAnchor?: "backup" | "storage"; knowledge?: boolean; stars?: boolean; feed?: boolean; feedWatch?: boolean; apps?: boolean; appId?: string | null; plugins?: boolean; pluginId?: string | null; pluginPage?: "installed" | "market" | "new"; panel?: PanelPage; avatarSeries?: string | null; passwordSub?: { kind: "new" } | { kind: "deleted" } | { kind: "detail"; id: string } | null; login?: string; screen?: string } {
  const [kind, arg, panel, panelArg, subPanel, subPanelArg] = hash.replace(/^#\/?/, "").split("/");
  const value = decode(arg);
  if (kind === "plugins") {
    // 旧入口 #/plugins/vault 转到「设置 → 密码」
    if (value === "vault") return { sel: null, settings: true, section: "passwords" };
    if (value === "market" || value === "new") return { sel: null, settings: false, section: null, plugins: true, pluginId: null, pluginPage: value };
    return { sel: null, settings: false, section: null, plugins: true, pluginId: value, pluginPage: "installed" };
  }
  if (kind === "stars") return { sel: null, settings: false, section: null, stars: true };
  // 动态是整页：竖栏「动态」点开的就是它，#/feed/watch 是下面的关注清单层
  if (kind === "feed") return { sel: null, settings: false, section: null, feed: true, feedWatch: value === "watch" };
  // 应用列表在 #/apps，打开一个是 #/apps/<应用 id>
  if (kind === "apps") return { sel: null, settings: false, section: null, apps: true, appId: value };
  if (kind === "knowledge") return { sel: null, settings: false, section: null, knowledge: true };
  // 手机应用内嵌的整页，直接打开云桌面：#/desktop/screen/<屏幕 id> 是一块屏幕，#/desktop/<登录卡 id> 是这张卡要用的那块
  const screen = kind === "desktop" && value === "screen" ? decode(panel) : null;
  if (screen) return { sel: null, settings: false, section: null, screen };
  if (kind === "desktop" && value) return { sel: null, settings: false, section: null, login: value };
  if (kind === "jobs" || kind === "job" || kind === "file") {
    const rootPanel = parsePanel(kind, value);
    return rootPanel ? { sel: null, settings: false, section: null, panel: rootPanel } : { sel: null, settings: false, section: null };
  }
  if (kind === "group" && value) return { sel: null, group: value, settings: false, section: null, panel: parsePanel(panel, decode(panelArg), undefined, undefined, value, decode(subPanel)) };
  if (kind === "chat" && value) {
    if (panel === "topic") {
      const topic = decode(panelArg);
      if (!topic) return { sel: value, settings: false, section: null };
      return { sel: value, topic, settings: false, section: null, panel: parsePanel(subPanel, decode(subPanelArg), value, topic) };
    }
    return { sel: value, settings: false, section: null, panel: parsePanel(panel, decode(panelArg), value) };
  }
  if (kind === "settings") {
    if (value === "mcp") return { sel: null, settings: false, section: null, plugins: true, pluginId: null, pluginPage: "installed" };
    const mapped = value === "backup" ? "storage" : value;
    const section = SETTINGS_SECTIONS.find((s) => s === mapped) ?? null;
    const settingsAnchor = value === "backup" ? "backup" : value === "storage" ? "storage" : undefined;
    if (section === "appearance" && panel === "series") {
      const avatarSeries = decode(panelArg);
      return { sel: null, settings: true, section, avatarSeries: avatarSeries || null };
    }
    if (section === "passwords" && panel) {
      const target = decode(panel);
      if (target === "new") return { sel: null, settings: true, section, passwordSub: { kind: "new" } };
      if (target === "deleted") return { sel: null, settings: true, section, passwordSub: { kind: "deleted" } };
      if (target) return { sel: null, settings: true, section, passwordSub: { kind: "detail", id: target } };
    }
    const settingsPanel = section ? parsePanel(panel, decode(panelArg)) : undefined;
    return settingsPanel
      ? { sel: null, settings: true, section, ...(settingsAnchor ? { settingsAnchor } : {}), panel: settingsPanel }
      : { sel: null, settings: true, section, ...(settingsAnchor ? { settingsAnchor } : {}) };
  }
  return { sel: null, settings: false, section: null };
}

/** 当前页面对应的 hash；右栏开着的页接在会话后面；首页没有 hash。 */
export function routeHash(s: RouteState, narrow: boolean): string {
  const top = s.panelStack?.at(-1);
  const topHash = top ? panelHash(top) : "";
  if (s.page === "plugins") {
    if (s.pluginId) return `#/plugins/${encodeURIComponent(s.pluginId)}`;
    return s.pluginPage === "market" || s.pluginPage === "new" ? `#/plugins/${s.pluginPage}` : "#/plugins";
  }
  if (s.page === "stars") return "#/stars";
  if (s.page === "feed") return s.feedWatchOpen ? "#/feed/watch" : "#/feed";
  if (s.page === "apps") return s.openAppId ? `#/apps/${encodeURIComponent(s.openAppId)}` : "#/apps";
  if (s.page === "knowledge") return "#/knowledge";
  if (s.page === "settings") {
    const base = s.section ? `#/settings/${s.section}` : "#/settings";
    if ((s.sub?.kind === "avatarSeries" || s.sub?.kind === "avatarSeriesDesign") && s.sub.id) return `${base}/series/${encodeURIComponent(s.sub.id)}`;
    if (s.section === "passwords") {
      if (s.sub?.kind === "passwordNew") return `${base}/new`;
      if (s.sub?.kind === "passwordsDeleted") return `${base}/deleted`;
      if (s.sub?.kind === "passwordDetail" && s.sub.id) return `${base}/${encodeURIComponent(s.sub.id)}`;
    }
    return !narrow && topHash ? `#/settings/${s.section ?? "general"}${topHash}` : base;
  }
  const conv = s.gsel ?? s.sel;
  if (!conv) return !narrow && top && (top.kind === "jobs" || top.kind === "job" || top.kind === "file") && topHash ? `#${topHash}` : "";
  if (narrow && s.mobile !== "chat") return "";
  const topic = !s.gsel && s.tsel ? `/topic/${encodeURIComponent(s.tsel)}` : "";
  return `#/${s.gsel ? "group" : "chat"}/${encodeURIComponent(conv)}${topic}${topHash}`;
}
