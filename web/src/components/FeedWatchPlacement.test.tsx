import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantTopicSummary, FeedWatchView } from "../../../shared/types.ts";

const sampleWatch: FeedWatchView = {
  groups: [
    {
      assistantId: "hob",
      assistantName: "Hob",
      items: [
        {
          id: "w-1",
          kind: "github",
          target: "acme/planner",
          why: "用户在等导出修好",
          createdAt: "2026-12-01T00:00:00Z",
          checkedAt: "2026-12-07T08:00:00Z",
          foundAt: "2026-12-07T06:00:00Z",
        },
        {
          id: "w-2",
          kind: "rss",
          target: "https://example.test/feed.xml",
          why: "用户在等下一期公告",
          createdAt: "2026-12-01T00:00:00Z",
          checkedAt: "2026-12-07T08:00:00Z",
        },
      ],
    },
    {
      assistantId: "travel",
      assistantName: "旅行助手",
      items: [
        {
          id: "w-3",
          kind: "page",
          target: "https://example.test/rail",
          why: "用户在等铁路政策更新",
          createdAt: "2026-12-01T00:00:00Z",
          error: "请求超时",
          failedAt: "2026-12-07T09:15:00Z",
        },
      ],
    },
  ],
};

const state = vi.hoisted(() => ({
  assistants: [
    { id: "hob", name: "Hob", duty: "主助手", sprite: "hob", primary: true, createdAt: "2026-01-01", unread: 0, busy: false },
    { id: "coin", name: "记账", duty: "记账", sprite: "coin", primary: false, createdAt: "2026-01-01", unread: 0, busy: false },
    { id: "travel", name: "旅行助手", duty: "旅行", sprite: "bird", primary: false, topics: true, createdAt: "2026-01-01", unread: 0, busy: false },
  ] as any[],
  assistantTopics: [
    { id: "tp-1", assistantId: "travel", name: "川西行程", createdAt: "2026-01-01", unread: 0, busy: false },
  ] as AssistantTopicSummary[],
  groups: [
    { id: "g-1", name: "设备运维", purpose: "维护", ownerId: "hob", members: ["hob", "coin"], createdAt: "2026-01-01", unread: 0, busy: [] },
  ] as any[],
  groupProfiles: { "g-1": { value: { rules: [], models: {} } } } as Record<string, any>,
  assistantTopicConfigs: { "travel@tp-1": { value: { rules: [], models: {} } } } as Record<string, any>,
  profiles: {
    hob: { assistant: { id: "hob", name: "Hob", duty: "主助手", sprite: "hob", primary: true }, rules: [] },
    coin: { assistant: { id: "coin", name: "记账", duty: "记账", sprite: "coin", primary: false }, rules: [] },
    travel: { assistant: { id: "travel", name: "旅行助手", duty: "旅行", sprite: "bird", primary: false, topics: true }, rules: [] },
  } as Record<string, any>,
  apps: [],
  jobs: {},
  routines: [],
  approvals: {},
  delegations: {},
  drafts: {},
  assistantSkills: { hob: { loaded: true, skills: [] }, coin: { loaded: true, skills: [] }, travel: { loaded: true, skills: [] } } as Record<string, any>,
  sidebarJobs: {},
  sidebarFiles: {},
  knowledge: { collections: [], collectionsLoaded: true, loading: false, error: null },
  desktop: { profiles: {}, screens: [], users: {} } as any,
  feed: [],
  feedError: null as string | null,
  feedWatch: null as FeedWatchView | null,
  feedWatchError: null as string | null,
  sel: "hob" as string | null,
  gsel: null as string | null,
  tsel: null as string | null,
  panelStack: [] as any[],
  nowWide: false,
  page: "feed" as string,
  section: "background" as string | null,
  sub: null as any,
  query: "",
  search: false,
  update: null,
  pluginUpdates: [],
  theme: "system" as const,
  palette: "default" as const,
  locale: "zh-CN" as const,
  globalRules: { rules: [], error: null, busy: false },
  settings: {
    revision: 1,
    settings: {
      general: {
        theme: "system",
        timezone: "UTC",
        proxy: "",
        noProxy: "",
        aboutYou: { name: "", language: "", notes: "" },
        feed: { enabled: true, dailyLimit: 5, searchBudget: 30 },
        proactive: { enabled: true, intervalMinutes: 60, dailyLimit: 3, quietStart: "22:00", quietEnd: "08:00" },
        background: {},
      },
      providers: [],
      models: { roster: [], conversation: { ref: "p/m", thinking: "low" }, work: { ref: "p/m", thinking: "high" } },
      image: { source: "off" },
      search: [],
      work: { maxJobs: 2, jobStallMinutes: 15, routerStallMinutes: 6 },
      push: { email: "" },
    },
  },
  openFeedWatch: vi.fn(),
  closeFeedWatch: vi.fn(),
  openSidebarPage: vi.fn(),
  loadFeedWatch: vi.fn(async () => ({ ok: true, view: sampleWatch })),
}));

vi.mock("../store.ts", () => ({
  useApp: () => state,
  useAppSelect: (pick: (s: unknown) => unknown) => pick(state),
  shallow: () => false,
  getState: () => state,
  MOCK: false,
  assistantSessionKey: (aid: string, tid?: string | null) => (tid ? `${aid}@${tid}` : aid),
  openFeedWatch: state.openFeedWatch,
  closeFeedWatch: state.closeFeedWatch,
  openSidebarPage: state.openSidebarPage,
  loadFeedWatch: state.loadFeedWatch,
  ensureFeedWatch: () => {},
  goHome: vi.fn(),
  openFeed: vi.fn(),
  openKnowledge: vi.fn(),
  openPlugins: vi.fn(),
  openSettings: vi.fn(),
  openStars: vi.fn(),
  openApps: vi.fn(),
  openApp: vi.fn(),
  select: vi.fn(),
  toggleSideCollapsed: vi.fn(),
  closeSettings: vi.fn(),
  closeSub: vi.fn(),
  setSection: vi.fn(),
  backPanel: vi.fn(),
  closePanelPages: vi.fn(),
  closeSheet: vi.fn(),
  collapsePanel: vi.fn(),
  openAssistantPanel: vi.fn(),
  openGroupSettings: vi.fn(),
  openMemberPanel: vi.fn(),
  openAssistantField: vi.fn(),
  openAssistantPick: vi.fn(),
  openNewRoutine: vi.fn(),
  openRoutine: vi.fn(),
  openSettingsSection: vi.fn(),
  focusComposer: vi.fn(),
  openJob: vi.fn(),
  openJobs: vi.fn(),
  openFilePreview: vi.fn(),
  jumpToJob: vi.fn(),
  jumpToDelegation: vi.fn(),
  loadModels: vi.fn(async () => ({ models: [], updatedAt: null, error: null })),
  loadPlugins: vi.fn(async () => ({ plugins: [] })),
  loadGroupProfile: vi.fn(async () => undefined),
  loadAssistantTopicConfig: vi.fn(async () => undefined),
  loadAssistantSkills: vi.fn(async () => undefined),
  loadKnowledge: vi.fn(async () => undefined),
  loadSidebarCollections: vi.fn(async () => undefined),
  loadSidebarJobs: vi.fn(async () => undefined),
  loadSidebarFiles: vi.fn(async () => undefined),
  loadUsage: vi.fn(async () => ({ ok: false, error: "" })),
  loadAbout: vi.fn(async () => null),
  loadHomeLayout: () => ({ main: [], side: [] }),
  saveHomeLayout: vi.fn(),
  chatFeed: vi.fn(),
  reactFeed: vi.fn(),
  seenFeed: vi.fn(),
  starFeed: vi.fn(),
  unwatchFeed: vi.fn(),
  patchAssistant: vi.fn(async () => null),
  patchAssistantTopicConfig: vi.fn(async () => null),
  patchGroup: vi.fn(async () => null),
  patchGroupMemberModels: vi.fn(async () => null),
  patchPlugin: vi.fn(async () => ({})),
  archiveAssistant: vi.fn(),
  archiveGroup: vi.fn(),
  enableAssistantTopics: vi.fn(async () => null),
  addRule: vi.fn(),
  updateRule: vi.fn(),
  deleteRule: vi.fn(),
  addAssistantTopicRule: vi.fn(),
  updateAssistantTopicRule: vi.fn(),
  deleteAssistantTopicRule: vi.fn(),
  resetAssistantTopicRule: vi.fn(),
  resetGroupRule: vi.fn(),
  runRoutine: vi.fn(),
  saveRoutine: vi.fn(),
  createRoutine: vi.fn(),
  deleteRoutine: vi.fn(),
  changeAssistantSkill: vi.fn(),
  deleteAssistantFace: vi.fn(),
  createAssistantFace: vi.fn(),
  designAvatarSeries: vi.fn(),
  writeAssistantLook: vi.fn(),
  showNowWide: vi.fn(),
  setNowWide: vi.fn(),
  toggleNowWide: vi.fn(),
  takeDesktopInPanel: vi.fn(),
  closeDesktopTake: vi.fn(),
  panelLogin: () => null,
  finishLoginDesktop: vi.fn(),
  closeLoginDesktop: vi.fn(),
  setNotice: vi.fn(),
  subscribeEvents: () => () => undefined,
  saveSettings: vi.fn(),
}));
vi.mock("./CommandPalette.tsx", () => ({ cmdkShortcut: () => "⌘K", triggerCommandPalette: vi.fn() }));
vi.mock("./Usage.tsx", () => ({ UsageSection: () => null }));
vi.mock("./AppsSettings.tsx", () => ({ AppsSettingsSection: () => null }));
vi.mock("./StorageBackupSettings.tsx", () => ({ StorageBackupSettingsSection: () => null }));
vi.mock("./AvatarPicker.tsx", () => ({ AvatarPicker: () => null }));
vi.mock("./SeriesDetail.tsx", () => ({ SeriesDetail: () => null }));
vi.mock("./SeriesDesign.tsx", () => ({ SeriesDesign: () => null }));

import { FeedWatchList, watchErrorText } from "./FeedWatchList.tsx";
import { FeedPage, FeedWatchPage } from "./HomeBoard.tsx";
import { Panel } from "./Panel.tsx";
import { PanelRootDetails } from "./PanelRootDetails.tsx";
import { SettingsPage } from "./Settings.tsx";
import { fmtWhen } from "../util.ts";

beforeEach(() => {
  vi.clearAllMocks();
  state.feedWatch = structuredClone(sampleWatch);
  state.feedWatchError = null;
  state.sel = "hob";
  state.gsel = null;
  state.tsel = null;
  state.panelStack = [];
  state.page = "feed";
  state.section = "background";
  state.settings.settings.general.feed = { enabled: true, dailyLimit: 5, searchBudget: 30 };
});

describe("watchErrorText 错误分类", () => {
  it("区分临时网络问题、404 与其他报错", () => {
    expect(watchErrorText("请求超时")).toBe("无法连接，可能是网络暂时不稳定，下次将重试");
    expect(watchErrorText("read ECONNRESET")).toBe("无法连接，可能是网络暂时不稳定，下次将重试");
    expect(watchErrorText("getaddrinfo ENOTFOUND example.test")).toBe("无法连接，可能是网络暂时不稳定，下次将重试");
    expect(watchErrorText("订阅返回 404 Not Found。")).toBe("地址不存在，可能填写有误或已删除，可在对话中要求助手修改");
    expect(watchErrorText("CERT_HAS_EXPIRED: certificate has expired")).toBe("查询失败：CERT_HAS_EXPIRED: certificate has expired");
  });
});

describe("动态页关注入口与清单页", () => {
  it("有关注项时显示入口和失败数，没有时不显示，动态关着时仍显示", () => {
    const html = renderToStaticMarkup(<FeedPage full />);
    expect(html).toContain("正在关注 · 3 项");
    expect(html).toContain("feed-watch-warn");
    expect(html).toContain("其中 1 项最近查不到");

    state.settings.settings.general.feed = { enabled: false, dailyLimit: 5, searchBudget: 30 };
    const disabledFeedHtml = renderToStaticMarkup(<FeedPage full />);
    expect(disabledFeedHtml).toContain("正在关注 · 3 项");

    state.feedWatch = { groups: [] };
    const emptyHtml = renderToStaticMarkup(<FeedPage full />);
    expect(emptyHtml).not.toContain("feed-watch-entry");
    expect(emptyHtml).not.toContain("正在关注");
  });

  it("清单页按助手分组展示，包含说明、取消关注按钮、用户可读报错和失败时间", () => {
    const html = renderToStaticMarkup(<FeedWatchPage />);
    expect(html).toContain("助手列出来、代码定时去查的东西。不需要的可以直接取消关注；想新增或修改，在对话里跟助手说。");
    expect(html).toContain("取消关注");
    expect(html).toContain("Hob");
    expect(html).toContain("旅行助手");
    expect(html).toContain("acme/planner");
    expect(html).toContain("无法连接，可能是网络暂时不稳定，下次将重试");
    expect(html).toContain(fmtWhen("2026-12-07T09:15:00Z"));
    expect(html).not.toContain("上次查询失败");
  });
});

describe("右栏助手信息的关注行与子面板", () => {
  it("有关注项的助手显示「关注 N 项」，没有的助手、群和话题不显示", () => {
    state.page = "main";
    const hobHtml = renderToStaticMarkup(<PanelRootDetails />);
    expect(hobHtml).toContain("关注");
    expect(hobHtml).toContain("2 项");

    state.sel = "coin";
    const coinHtml = renderToStaticMarkup(<PanelRootDetails />);
    expect(coinHtml).not.toContain("<span>关注</span>");

    state.sel = "travel";
    state.tsel = "tp-1";
    const topicHtml = renderToStaticMarkup(<PanelRootDetails topicId="tp-1" />);
    expect(topicHtml).not.toContain("<span>关注</span>");

    state.sel = null;
    state.tsel = null;
    state.gsel = "g-1";
    const groupHtml = renderToStaticMarkup(<PanelRootDetails groupId="g-1" />);
    expect(groupHtml).not.toContain("<span>关注</span>");
  });

  it("关注子面板只列出当前助手的关注项并带取消关注按钮", () => {
    state.page = "main";
    state.sel = "hob";
    state.panelStack = [{ kind: "watch" }];
    const html = renderToStaticMarkup(<Panel />);
    expect(html).toContain("acme/planner");
    expect(html).toContain("https://example.test/feed.xml");
    expect(html).toContain("取消关注");
    expect(html).not.toContain("https://example.test/rail");
    expect(html).not.toContain("旅行助手");
  });

  it("暂停状态提供恢复入口，优先显示暂停而非旧的巡查错误", () => {
    const view = structuredClone(sampleWatch);
    Object.assign(view.groups[0]!.items[0]!, { paused: true, lessCount: 2, error: "请求超时" });
    const html = renderToStaticMarkup(<FeedWatchList view={view} error={null} assistantId="hob" />);
    expect(html).toContain("已暂停 · 两次不感兴趣");
    expect(html).toContain("恢复关注");
    expect(html).toContain("取消关注");
    expect(html).not.toContain("watch-status-error");
    expect(renderToStaticMarkup(<FeedWatchList view={sampleWatch} error={null} assistantId="hob" />)).not.toContain("恢复关注");
  });

  it("FeedWatchList 在单个助手与全部助手间共用组件", () => {
    const single = renderToStaticMarkup(<FeedWatchList view={sampleWatch} error={null} assistantId="travel" />);
    expect(single).toContain("https://example.test/rail");
    expect(single).toContain("取消关注");
    expect(single).not.toContain("acme/planner");
  });
});

describe("设置页后台功能里的关注行", () => {
  it("不再展示完整清单，只显示一行跳往动态页，空清单时提示没有关注的东西", () => {
    state.page = "settings";
    state.section = "background";
    const html = renderToStaticMarkup(<SettingsPage narrow={false} leaving={false} />);
    expect(html).toContain("正在关注 3 项，在动态页查看");
    expect(html).not.toContain("acme/planner");
    expect(html).not.toContain("watch-groups");

    state.feedWatch = { groups: [] };
    const emptyHtml = renderToStaticMarkup(<SettingsPage narrow={false} leaving={false} />);
    expect(emptyHtml).toContain("暂无关注内容，助手会在对话中协助整理");
  });
});
