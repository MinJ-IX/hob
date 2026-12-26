import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "../../../shared/i18n.ts";
import type { AssistantSummary, RouterActivity } from "../../../shared/types.ts";
import "../i18n/en/index.ts";

const state = vi.hoisted(() => ({
  assistants: [] as AssistantSummary[],
  assistantTopics: [] as any[],
  groups: [] as any[],
  groupItems: {} as Record<string, any[]>,
  groupPages: {} as Record<string, any>,
  groupActivity: {} as Record<string, Record<string, RouterActivity>>,
  groupGen: {} as Record<string, number>,
  items: {} as Record<string, any[]>,
  itemGen: {} as Record<string, number>,
  itemPages: {} as Record<string, any>,
  pending: {} as Record<string, any[]>,
  composerDrafts: new Map<string, any>(),
  jobs: {} as Record<string, any>,
  approvals: {} as Record<string, any>,
  drafts: {} as Record<string, any>,
  cards: {} as Record<string, any>,
  delegations: {} as Record<string, any>,
  routines: [] as any[],
  stars: [] as any[],
  sel: "server" as string | null,
  gsel: null as string | null,
  tsel: null as string | null,
  newTopic: null as { title: string; cwd: string } | null,
  newTopicBusy: false,
  newTopicError: null as string | null,
  sideCollapsed: false,
  collapsed: false,
  nonce: 0,
  update: null,
  settings: {
    revision: 1,
    settings: {
      general: { theme: "system", timezone: "UTC", proxy: "", noProxy: "", aboutYou: { name: "", language: "", notes: "" } },
      providers: [],
      models: { roster: [{ ref: "p/m", note: "" }], conversation: { ref: "p/m", thinking: "low" }, work: { ref: "p/m", thinking: "high" } },
      image: { source: "off" },
      search: [],
      work: { maxJobs: 2, jobStallMinutes: 15, routerStallMinutes: 6 },
      push: { email: "" },
    },
  },
}));

vi.mock("../store.ts", () => ({
  useApp: () => state,
  useAppSelect: <T,>(fn: (s: typeof state) => T) => fn(state),
  shallow: Object.is,
  getState: () => state,
  assistantSessionKey: (aid: string, tid?: string | null) => (tid ? `${aid}@${tid}` : aid),
  pendingKeyOf: (s: any) => (s.gsel ? `group:${s.gsel}` : s.sel),
  composerDraft: () => ({ text: "", quote: null, attachments: [] }),
  chatItems: (s: any, aid: string | null) => (aid ? s.items[aid] ?? [] : []),
  groupChatItems: () => [],
  groupById: () => undefined,
  groupSpeaking: () => [],
  pendingOf: () => undefined,
  photoUrl: (p: string) => p,
  fileUrl: (p: string) => p,
  openAssistantMain: vi.fn(),
  openAssistantTopic: vi.fn(),
  openNewAssistantTopic: vi.fn(),
  closeAssistantTopic: vi.fn(),
  reopenAssistantTopic: vi.fn(),
  renameAssistantTopic: vi.fn(),
  closeTopic: vi.fn(),
  reopenTopic: vi.fn(),
  selectGroup: vi.fn(),
  openGroupHome: vi.fn(),
  openTopic: vi.fn(),
  pinGroup: vi.fn(),
  select: vi.fn(),
  goHome: vi.fn(),
  leaveChat: vi.fn(),
  leaveTopicList: vi.fn(),
  toggleSideCollapsed: vi.fn(),
  expandPanel: vi.fn(),
  openSheet: vi.fn(),
  openKnowledge: vi.fn(),
  openSettings: vi.fn(),
  openFilePreview: vi.fn(),
  openNoteGroup: vi.fn(),
  openJob: vi.fn(),
  openTurn: vi.fn(),
  openLoginDesktop: vi.fn(),
  replyJob: vi.fn(),
  stopJob: vi.fn(),
  retryDelegation: vi.fn(),
  jumpToDelegation: vi.fn(),
  jumpToHandback: vi.fn(),
  createDraft: vi.fn(),
  answer: vi.fn(),
  switchLoginSelf: vi.fn(),
  saveLoginEntry: vi.fn(),
  toggleStar: vi.fn(),
  attach: vi.fn(),
  removeAttachment: vi.fn(),
  setText: vi.fn(),
  setQuote: vi.fn(),
  setSection: vi.fn(),
  setNotice: vi.fn(),
  setNewTopicTitle: vi.fn(),
  setNewTopicCwd: vi.fn(),
  focusComposer: vi.fn(),
  send: vi.fn(),
  stopAssistant: vi.fn(),
  stopAssistantTopic: vi.fn(),
  stopGroup: vi.fn(),
  loadOlderItems: vi.fn(),
  loadOlderGroupItems: vi.fn(),
  loadNewerItems: vi.fn(),
  loadNewerGroupItems: vi.fn(),
  jumpToLatestItems: vi.fn(),
  jumpToLatestGroupItems: vi.fn(),
  retryPending: vi.fn(),
  discardPending: vi.fn(),
}));

vi.mock("react-dom", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-dom")>()),
  createPortal: (node: unknown) => node,
}));

import { Chat, activityRowLabel, fmtClockElapsed, thinkingPhraseList, thinkingPhrase } from "./Chat.tsx";

const at = "2026-11-27T09:00:00Z";

function resetState() {
  setLocale("zh-CN");
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-27T09:01:19.000Z"));
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined });
  vi.stubGlobal("location", { search: "", hash: "" });
  vi.stubGlobal("document", { visibilityState: "visible" });
  vi.stubGlobal("window", {
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    innerWidth: 1440,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  });
  state.assistants = [
    { id: "server", name: "服务器", duty: "运维检查", sprite: "server", primary: false, pinned: false, hidden: false, notify: true, createdAt: at, unread: 0, busy: true },
  ];
  state.items = {
    server: [{ kind: "user", id: "u-1", at, text: "帮我检查脚本" }],
  };
  state.sel = "server";
  state.gsel = null;
}

describe("Thinking 单聊进行中状态行", () => {
  beforeEach(resetState);
  afterEach(() => {
    setLocale("zh-CN");
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("格式化实时用时为 m:ss 与 h:mm:ss", () => {
    expect(fmtClockElapsed(-500)).toBe("0:00");
    expect(fmtClockElapsed(0)).toBe("0:00");
    expect(fmtClockElapsed(79_000)).toBe("1:19");
    expect(fmtClockElapsed(3_665_000)).toBe("1:01:05");
  });

  it("单聊工具运行中保留活动文案并附实时耗时，不显示步数或久无动作提醒", () => {
    state.assistants[0]!.activity = {
      state: "tool",
      label: "跑 `ffprobe -v error dist/ep15.m4a`",
      startedAt: "2026-11-27T09:00:00.000Z",
      step: 7,
      lastStepAt: "2026-11-27T08:55:00.000Z",
    };
    const html = renderToStaticMarkup(<Chat />);
    expect(html).toContain("activity-btn");
    expect(html).toContain("跑 `ffprobe -v error dist/ep15.m4a`");
    expect(html).toContain("1:19");
    expect(html).toContain("av-work");
    expect(html).not.toContain("第 7 步");
    expect(html).not.toContain("没有新动作");
  });

  it("说完一句接着用工具（那条还没收尾）也照实显示在做什么；还在说话时不显示", () => {
    const { items } = state;
    const key = Object.keys(items)[0]!;
    try {
      state.items = { ...items, [key]: [...(items[key] ?? []), { kind: "assistant", id: "a-live", at: "2026-11-27T09:01:00.000Z", text: "好，我来写", streaming: true }] };
      state.assistants[0]!.activity = { state: "tool", label: "正在写入：index.html", startedAt: "2026-11-27T09:00:00.000Z" };
      expect(renderToStaticMarkup(<Chat />)).toContain("正在写入：index.html");
      state.assistants[0]!.activity = null;
      expect(renderToStaticMarkup(<Chat />)).not.toContain("activity-btn");
    } finally {
      state.items = items;
    }
  });

  it("单聊里具体的说法原样显示、带实时耗时，没有活动或 startedAt 时回退轮换说法且不显示耗时", () => {
    state.assistants[0]!.activity = {
      state: "thinking",
      label: "模型没有响应，正在重试",
      startedAt: "2026-11-27T09:00:00.000Z",
    };
    let html = renderToStaticMarkup(<Chat />);
    expect(html).toContain("模型没有响应，正在重试");
    expect(html).toContain("1:19");
    expect(html).toContain("av-think");

    state.assistants[0]!.activity = null;
    html = renderToStaticMarkup(<Chat />);
    expect(thinkingPhraseList().some((phrase) => html!.includes(phrase))).toBe(true);
    expect(html).not.toContain("activity-elapsed");

    setLocale("en");
    html = renderToStaticMarkup(<Chat />);
    expect(thinkingPhraseList().some((phrase) => html!.includes(phrase))).toBe(true);
    expect(html).not.toContain("activity-elapsed");
  });

  it("通用思考用轮换说法，每 8 秒换一个且不和上一个重复；任何耗时下都不再提醒想得久", () => {
    const started = { state: "thinking" as const, label: "正在思考…", startedAt: "2026-11-27T09:01:00.000Z" };
    // 19 秒：这组说法里的一个
    state.assistants[0]!.activity = started;
    const html = renderToStaticMarkup(<Chat />);
    expect(thinkingPhraseList().some((phrase) => html!.includes(phrase))).toBe(true);
    expect(html).toContain("0:19");
    expect(html).not.toContain("还在想");
    expect(html).not.toContain("想得比较久");

    // 纯函数：相邻两段不重复、都在这组说法里；英文界面出英文说法
    const seen: string[] = [];
    for (let slot = 0; slot < 6; slot++) {
      const phrase = thinkingPhrase(slot * 8_000, 3);
      expect(thinkingPhraseList()).toContain(phrase);
      if (seen.length) expect(phrase).not.toBe(seen[seen.length - 1]);
      seen.push(phrase);
    }
    setLocale("en");
    expect(thinkingPhrase(0, 3)).toBe(thinkingPhraseList()[3]);
    setLocale("zh-CN");

    // 79 秒：仍是这组说法里的一个，不因耗时长另换文案
    state.assistants[0]!.activity = { ...started, startedAt: "2026-11-27T09:00:00.000Z" };
    const html79 = renderToStaticMarkup(<Chat />);
    expect(thinkingPhraseList().some((phrase) => html79!.includes(phrase))).toBe(true);
    expect(html79).toContain("1:19");

    // 具体活动和工具活动不换轮换说法
    expect(activityRowLabel({ state: "thinking", label: "Checking logs" }, 75_000)).toBe("Checking logs");
    expect(activityRowLabel({ state: "tool", label: "Reading: downloads" }, 75_000)).toBe("Reading: downloads");
  });

  it("压缩态照实显示「正在压缩上下文…」，不换轮换说法", () => {
    state.assistants[0]!.activity = {
      state: "compacting",
      label: "正在压缩上下文…",
      startedAt: "2026-11-27T09:00:00.000Z",
    };
    const html = renderToStaticMarkup(<Chat />);
    expect(html).toContain("正在压缩上下文…");
    expect(html).toContain("1:19");
    expect(thinkingPhraseList().every((phrase) => !html!.includes(phrase))).toBe(true);

    expect(activityRowLabel({ state: "compacting", label: "正在压缩上下文…" }, 90_000)).toBe("正在压缩上下文…");
    expect(activityRowLabel({ state: "compacting", label: "" }, 0)).toBe("正在压缩上下文…");
    setLocale("en");
    expect(activityRowLabel({ state: "compacting", label: "Compacting context…" }, 90_000)).toBe("Compacting context…");
  });
});
