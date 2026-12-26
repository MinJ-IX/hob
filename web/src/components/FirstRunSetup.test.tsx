import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantSummary, Item, ModelSettings } from "../../../shared/types.ts";

const hob: AssistantSummary = {
  id: "hob",
  name: "Hob",
  duty: "主助手",
  sprite: "hob",
  primary: true,
  pinned: true,
  hidden: false,
  notify: true,
  createdAt: "2026-01-01T00:00:00Z",
  unread: 0,
  busy: false,
};

const state = vi.hoisted(() => ({
  models: {
    roster: [] as ModelSettings["roster"],
    conversation: { ref: "", thinking: "low" as const },
    work: { ref: "", thinking: "high" as const },
  } as ModelSettings,
  items: {} as Record<string, Item[]>,
  me: null as unknown,
}));

vi.mock("../store.ts", () => {
  const get = () => ({
    me: state.me,
    assistants: [hob],
    assistantTopics: [],
    groups: [],
    groupItems: {},
    groupGen: {},
    groupPages: {},
    groupActivity: {},
    jobs: {},
    delegations: {},
    routines: [],
    approvals: {},
    drafts: {},
    homeSuggestions: [],
    cards: {},
    apps: [],
    stars: [],
    feed: [],
    feedLoaded: false,
    feedError: null,
    feedFocusId: null,
    items: state.items,
    itemGen: {},
    itemPages: {},
    pending: {},
    composerDrafts: new Map(),
    sel: "hob",
    gsel: null,
    tsel: null,
    newTopic: null,
    newTopicBusy: false,
    newTopicError: null,
    sideCollapsed: false,
    collapsed: false,
    nonce: 0,
    scrollTarget: null,
    settings: { revision: 1, settings: { general: { avatarSeries: "flame" }, models: state.models } },
  });
  return {
    useApp: get,
    useAppSelect: <T,>(fn: (s: ReturnType<typeof get>) => T) => fn(get()),
    shallow: Object.is,
    getState: get,
  assistantSessionKey: (id: string, topicId?: string | null) => (topicId ? `${id}@${topicId}` : id),
  chatItems: (_s: unknown, id: string | null) => (id ? (state.items[id] ?? []) : []),
  groupChatItems: () => [],
  groupById: () => undefined,
  groupSpeaking: () => [],
  composerDraft: () => ({ text: "", quote: null, attachments: [] }),
  loadHomeLayout: () => ({ main: ["asks", "live"], side: ["today", "apps"] }),
  saveHomeLayout: vi.fn(),
  openAddProvider: vi.fn(),
  openSettings: vi.fn(),
  setSection: vi.fn(),
  select: vi.fn(),
  send: vi.fn(),
  openRoutine: vi.fn(),
  openJob: vi.fn(),
  openJobs: vi.fn(),
  openAssistantMain: vi.fn(),
  openAssistantTopic: vi.fn(),
  openApps: vi.fn(),
  openApp: vi.fn(),
  openFeed: vi.fn(),
  clearFeedFocus: vi.fn(),
  ensureHomeFeed: vi.fn(),
  openFeedWatch: vi.fn(),
  closeFeedWatch: vi.fn(),
  goHome: vi.fn(),
  chatFeed: vi.fn(),
  reactFeed: vi.fn(),
  seenFeed: vi.fn(),
  starFeed: vi.fn(),
  answer: vi.fn(),
  jumpToApproval: vi.fn(),
  clearScrollTarget: vi.fn(),
  expandPanel: vi.fn(),
  toggleSideCollapsed: vi.fn(),
  focusComposer: vi.fn(),
  leaveChat: vi.fn(),
  loadOlderGroupItems: vi.fn(),
  loadOlderItems: vi.fn(),
  loadNewerGroupItems: vi.fn(),
  loadNewerItems: vi.fn(),
  jumpToLatestGroupItems: vi.fn(),
  jumpToLatestItems: vi.fn(),
  openSheet: vi.fn(),
  removeAttachment: vi.fn(),
  renameAssistantTopic: vi.fn(),
  selectGroup: vi.fn(),
  setNewTopicCwd: vi.fn(),
  setNewTopicTitle: vi.fn(),
  setNotice: vi.fn(),
  setQuote: vi.fn(),
  setText: vi.fn(),
  stopAssistant: vi.fn(),
  stopAssistantTopic: vi.fn(),
  stopGroup: vi.fn(),
  attach: vi.fn(),
  openFilePreview: vi.fn(),
  photoUrl: (p: string) => p,
  fileUrl: (p: string) => p,
  pendingKeyOf: () => "hob",
  pendingOf: () => undefined,
  };
});
vi.mock("../sprites.tsx", () => ({ Avatar: () => <span className="avatar" /> }));

import { Chat } from "./Chat.tsx";
import { Home } from "./Home.tsx";
import { PhoneHome } from "./PhoneHome.tsx";

describe("首次使用引导卡片", () => {
  beforeEach(() => {
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }) });
    state.models = {
      roster: [],
      conversation: { ref: "", thinking: "low" },
      work: { ref: "", thinking: "high" },
    };
    state.items = { hob: [] };
    state.me = null;
  });

  it("没配模型时桌面和手机首页只显示卡片，配好后卡片消失并恢复输入框", () => {
    const emptyDesktop = renderToStaticMarkup(<Home />);
    expect(emptyDesktop).toContain("home-setup");
    expect(emptyDesktop).toContain("添加一个模型");
    expect(emptyDesktop).toContain("添加服务商");
    expect(emptyDesktop).not.toContain("home-ask");
    expect(emptyDesktop).not.toContain("home-sug");
    expect(emptyDesktop).not.toContain("hs-tiles");
    expect(emptyDesktop).not.toContain("hs-starters");
    expect(emptyDesktop).not.toContain("hs-resume-list");

    const emptyPhone = renderToStaticMarkup(<PhoneHome />);
    expect(emptyPhone).toContain("home-setup");
    expect(emptyPhone).toContain("添加一个模型");
    expect(emptyPhone).toContain("添加服务商");
    expect(emptyPhone).not.toContain("ph-say");
    expect(emptyPhone).not.toContain("ph-sug");
    expect(emptyPhone).not.toContain("hs-tiles");
    expect(emptyPhone).not.toContain("hs-starters");
    expect(emptyPhone).not.toContain("hs-resume-list");
    expect(emptyPhone).not.toContain("现在没有要你处理的事");

    state.models = {
      roster: [{ ref: "my-proxy/gpt-1", note: "" }],
      conversation: { ref: "my-proxy/gpt-1", thinking: "low" },
      work: { ref: "my-proxy/gpt-1", thinking: "high" },
    };

    const readyDesktop = renderToStaticMarkup(<Home />);
    expect(readyDesktop).not.toContain("home-setup");
    expect(readyDesktop).toContain("home-ask");
    expect(readyDesktop).toContain("home-welcome");
    expect(readyDesktop).not.toContain("home-sug");
    expect(readyDesktop).not.toContain("hs-tiles");
    expect(readyDesktop).not.toContain("今天暂无待办事项");

    const readyPhone = renderToStaticMarkup(<PhoneHome />);
    expect(readyPhone).not.toContain("home-setup");
    expect(readyPhone).toContain("ph-say");
    expect(readyPhone).toContain("hs-starters");
    expect(readyPhone).toContain("可以这样开始");
    expect(readyPhone).not.toContain("ph-sug");
    expect(readyPhone).not.toContain("hs-tiles");
    expect(readyPhone).not.toContain("今天暂无待办事项");
    expect(readyPhone).not.toContain("现在没有要你处理的事");
  });

  it("普通用户没有可用模型：说明情况和找谁，不叫他去添加；能用自己的 Key 的才多一个次要按钮", () => {
    const show = (ownKeys: boolean) => {
      state.me = { id: "u1", name: "Ann", email: "ann@example.com", role: "member", can: { hostSettings: false, ownKeys } };
      return [<Home />, <PhoneHome />, <Chat />].map((page) => renderToStaticMarkup(page));
    };
    for (const html of show(false)) {
      expect(html).toContain("模型服务暂不可用");
      expect(html).toContain("请稍后再试。如仍无法使用，请联系管理员。");
      expect(html).not.toMatch(/添加一个模型|添加服务商|使用自己的 API Key/);
    }
    for (const html of show(true)) {
      expect(html).toContain("使用自己的 API Key");
      expect(html).not.toMatch(/添加一个模型|添加服务商/);
    }
  });

  it("对话页没配模型时发消息后，报错可点击且前往设置卡片仍保留", () => {
    const emptyHtml = renderToStaticMarkup(<Chat />);
    expect(emptyHtml).toContain("添加服务商");

    state.items = {
      hob: [
        { kind: "user", id: "u1", at: "2026-01-01T00:00:00Z", text: "你好" },
        { kind: "note", id: "n1", at: "2026-01-01T00:00:01Z", icon: "info", text: "尚未配置模型。请在「设置 → 服务商」中添加服务商，再到「设置 → 模型」选择模型" },
      ],
    };
    const afterSendHtml = renderToStaticMarkup(<Chat />);
    expect(afterSendHtml).toContain("添加服务商");
    expect(afterSendHtml).toContain("setup-stay");
    expect(afterSendHtml).toMatch(/<button type="button" class="sys-group sys-setup"[^>]*>[\s\S]*?尚未配置模型/);

    state.models = {
      roster: [{ ref: "my-proxy/gpt-1", note: "" }],
      conversation: { ref: "my-proxy/gpt-1", thinking: "low" },
      work: { ref: "my-proxy/gpt-1", thinking: "high" },
    };
    const readyHtml = renderToStaticMarkup(<Chat />);
    expect(readyHtml).not.toContain("class=\"setup\"");
    expect(readyHtml).not.toContain("setup-stay");
  });
});
