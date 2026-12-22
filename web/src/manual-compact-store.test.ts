import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantSummary, AssistantTopicSummary, TurnTranscript } from "../../shared/types.ts";

const storage = new Map<string, string>();
const mockApi = vi.hoisted(() => ({
  items: vi.fn(),
  assistantTopicItems: vi.fn(),
  compactAssistant: vi.fn(),
  compactAssistantTopic: vi.fn(),
}));

vi.mock("./api.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("./api.ts")>();
  return { ...original, realApi: { ...original.realApi, ...mockApi } };
});
vi.mock("./theme.ts", () => ({
  resolveTheme: () => ({ dark: false }),
  updateStatusColor: () => undefined,
  updateManifest: () => undefined,
  isNarrow: () => false,
}));
vi.mock("./push.ts", () => ({
  closeReadShownNotifications: vi.fn(),
  closeShownNotificationsOf: vi.fn(),
}));

let store: typeof import("./store.ts");
let ApiError: typeof import("./api.ts").ApiError;

const assistants: AssistantSummary[] = [
  { id: "hob", name: "Hob", duty: "主助手", sprite: "hob", primary: true, pinned: true, hidden: false, notify: true, createdAt: "2026-01-01T00:00:00Z", unread: 0, busy: false },
];
const topics: AssistantTopicSummary[] = [
  { id: "tp-1", assistantId: "hob", name: "测试话题", createdAt: "2026-01-01T00:00:00Z", createdBy: "user", unread: 0, busy: false },
];

beforeAll(async () => {
  vi.stubGlobal("location", { search: "", hash: "" });
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
  vi.stubGlobal("window", { matchMedia: () => ({ matches: false, addEventListener: () => undefined }), innerWidth: 1440 });
  vi.stubGlobal("document", { documentElement: { classList: { toggle: () => undefined }, style: {} } });
  store = await import("./store.ts");
  store.setLocale("zh-CN", false);
  ApiError = (await import("./api.ts")).ApiError;
});

beforeEach(() => {
  vi.clearAllMocks();
  const s = store.getState();
  s.assistants = assistants.map((a) => ({ ...a, busy: false }));
  s.assistantTopics = topics.map((topic) => ({ ...topic, busy: false }));
  s.groups = [];
  s.turns = {};
  s.items = {};
  s.itemPages = {};
  s.pending = {};
  s.notice = null;
  s.notices = [];
  mockApi.items.mockResolvedValue({ items: [], approvals: [], jobs: [], drafts: [], cards: [], delegations: [], hasMore: false });
  mockApi.assistantTopicItems.mockResolvedValue({ items: [], approvals: [], jobs: [], drafts: [], cards: [], delegations: [], hasMore: false });
});

const turn = (extra: Partial<TurnTranscript> = {}): TurnTranscript => ({
  assistantId: "hob",
  itemId: "item-1",
  running: false,
  steps: [],
  ...extra,
} as TurnTranscript);

describe("手动压缩前端 store 与忙碌状态", () => {
  it("压缩成功但没有新百分比时清空旧 contextPercent 并重新拉取时间线", async () => {
    const s = store.getState();
    s.turns = { "hob:item-1": turn({ contextPercent: 50.4 }) };
    mockApi.compactAssistant.mockResolvedValue({ ok: true, compacted: true });

    await store.compactAssistant("hob");

    expect(mockApi.compactAssistant).toHaveBeenCalledWith("hob");
    expect(mockApi.items).toHaveBeenCalledTimes(1);
    expect(store.getState().turns["hob:item-1"].contextPercent).toBeUndefined();
    expect(store.getState().notice).toBeNull();
  });

  it("话题压缩成功返回新百分比时同步更新对应话题的已打开轮次", async () => {
    const s = store.getState();
    s.turns = {
      "hob@tp-1:item-2": turn({ topicId: "tp-1", itemId: "item-2", contextPercent: 60 }),
      "hob:item-1": turn({ contextPercent: 40 }),
    };
    mockApi.compactAssistantTopic.mockResolvedValue({ ok: true, compacted: true, contextPercent: 12 });

    await store.compactAssistant("hob", { topicId: "tp-1" });

    expect(mockApi.compactAssistantTopic).toHaveBeenCalledWith("hob", "tp-1");
    expect(store.getState().turns["hob@tp-1:item-2"].contextPercent).toBe(12);
    expect(store.getState().turns["hob:item-1"].contextPercent).toBe(40);
  });

  it("压缩失败只在界面弹一条原因提示，不重复追加时间线提示", async () => {
    mockApi.compactAssistant.mockRejectedValue(new ApiError(409, "上下文正在压缩中，请稍候。"));

    await store.compactAssistant("hob");

    expect(store.getState().notice).toBe("压缩上下文失败：上下文正在压缩中，请稍候。");
    expect(store.getState().notices).toHaveLength(1);
  });

  it("当前助手 / 话题 busy 或还有本地排队消息时判定为忙碌", () => {
    const s = store.getState();
    expect(store.sessionBusy(s, "hob")).toBe(false);
    s.assistants = [{ ...assistants[0], busy: true }];
    expect(store.sessionBusy(s, "hob")).toBe(true);
    s.assistants = [{ ...assistants[0], busy: false }];
    s.pending = { hob: [{ localId: "p-1", text: "排队消息", at: "2026-01-01T00:00:00Z", attachments: [] } as never] };
    expect(store.sessionBusy(s, "hob")).toBe(true);
    s.pending = {};
    s.assistantTopics = [{ ...topics[0], busy: true }];
    expect(store.sessionBusy(s, "hob", { topicId: "tp-1" })).toBe(true);
  });
});
