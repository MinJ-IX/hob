import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantSummary, Delegation, GroupItem, GroupSummary, Item } from "../../shared/types.ts";

const storage = new Map<string, string>();
const mockApi = vi.hoisted(() => ({
  assistantTopicItems: vi.fn(),
  items: vi.fn(),
  groupItems: vi.fn(),
  assistantTopicRead: vi.fn(async () => undefined),
  markRead: vi.fn(async () => undefined),
  markGroupRead: vi.fn(async () => undefined),
  groupRead: vi.fn(async () => undefined),
  profile: vi.fn(async () => ({ assistant: { id: "planner", name: "行程规划", duty: "规划" }, rules: [], memory: [] })),
  groupProfile: vi.fn(async () => ({ group: { id: "g-t1", name: "差旅规划" }, rules: [] })),
  assistantTopicConfig: vi.fn(async () => undefined),
}));

vi.mock("./api.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("./api.ts")>();
  return { ...original, realApi: { ...original.realApi, ...mockApi } };
});
vi.mock("./theme.ts", () => ({
  resolveTheme: () => ({ dark: false }),
  updateStatusColor: () => undefined,
  updateManifest: () => undefined,
  isNarrow: () => window.innerWidth < 768,
}));
vi.mock("./push.ts", () => ({
  closeReadShownNotifications: vi.fn(),
  closeShownNotificationsOf: vi.fn(),
}));

let store: typeof import("./store.ts");

const assistants: AssistantSummary[] = [
  { id: "po", name: "产品负责人", duty: "统筹", sprite: "po", primary: false, pinned: false, hidden: false, notify: true, createdAt: "2026-12-01T00:00:00Z", unread: 0, busy: false },
  { id: "planner", name: "行程规划", duty: "规划", sprite: "planner", primary: false, pinned: false, hidden: false, notify: true, createdAt: "2026-12-01T00:00:00Z", unread: 0, busy: false, topics: { enabledAt: "2026-12-01T00:00:00Z" } },
];

const groups: GroupSummary[] = [
  { id: "g-1", name: "产品群", purpose: "交付", ownerId: "po", members: ["po"], createdAt: "2026-12-01T00:00:00Z", unread: 0, busy: [] },
  { id: "g-t1", parentId: "g-1", name: "差旅规划", purpose: "交付", ownerId: "po", members: ["po"], createdAt: "2026-12-01T00:01:00Z", unread: 0, busy: [] },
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
});

beforeEach(() => {
  vi.clearAllMocks();
  const s = store.getState();
  s.assistants = assistants;
  s.assistantTopics = [
    { id: "tp-1", assistantId: "planner", name: "机票酒店核对", createdAt: "2026-12-22T01:00:00Z", createdBy: "assistant", unread: 0, busy: false },
    { id: "tp-legacy", assistantId: "planner", name: "旧话题", createdAt: "2026-12-22T01:00:00Z", createdBy: "assistant", unread: 0, busy: false },
  ];
  s.groups = groups;
  s.sel = null;
  s.gsel = "g-t1";
  s.tsel = null;
  s.newTopic = null;
  s.notice = null;
  s.scrollTarget = null;
  s.items = {};
  s.itemPages = {};
  s.groupItems = {};
  s.groupPages = {};
  s.delegations = {};
  store.setLocale("zh-CN", false);
});

describe("jumpToDelegation 话题搬运与兼容跳转", () => {
  it("转交被搬进目标话题且带 from.delegationId 时，点击转交卡可定位到 #forward-<id> 且无报错", async () => {
    const dg: Delegation = {
      id: "dg-moved",
      from: "po",
      to: "planner",
      fromGroupId: "g-t1",
      toTopicId: "tp-1",
      text: "安排出差",
      createdAt: "2026-12-22T01:00:00Z",
      status: "running",
      jobIds: [],
    };
    const handoffItem: Item = {
      kind: "user",
      id: "u-1",
      at: "2026-12-22T01:01:00Z",
      text: "细化行程",
      from: { assistantId: "po", name: "产品负责人", delegationId: dg.id },
      forwardedFrom: { assistantId: "planner" },
    };
    store.getState().delegations[dg.id] = dg;
    mockApi.assistantTopicItems.mockResolvedValueOnce({
      items: [handoffItem],
      jobs: [],
      approvals: [],
      drafts: [],
      delegations: [],
      cards: [],
      hasMore: false,
    });

    await store.jumpToDelegation("planner", dg.id, true);

    const after = store.getState();
    expect(after.sel).toBe("planner");
    expect(after.tsel).toBe("tp-1");
    expect(after.gsel).toBeNull();
    expect(after.notice).toBeNull();
    expect(after.scrollTarget).toMatchObject({
      key: "planner@tp-1",
      domId: `forward-${dg.id}`,
      ready: true,
    });
  });

  it("兼容缺 from 的旧话题转交数据：停在目标话题且不报未找到错误", async () => {
    const dg: Delegation = {
      id: "dg-legacy",
      from: "po",
      to: "planner",
      fromGroupId: "g-t1",
      toTopicId: "tp-legacy",
      text: "旧转交",
      createdAt: "2026-12-22T01:00:00Z",
      status: "done",
      jobIds: [],
    };
    const legacyItem: Item = {
      kind: "user",
      id: "u-legacy",
      at: "2026-12-22T01:01:00Z",
      text: "没有 from 字段的旧交接",
      forwardedFrom: { assistantId: "planner" },
    };
    store.getState().delegations[dg.id] = dg;
    mockApi.assistantTopicItems.mockResolvedValueOnce({
      items: [legacyItem],
      jobs: [],
      approvals: [],
      drafts: [],
      delegations: [],
      cards: [],
      hasMore: false,
    });

    await store.jumpToDelegation("planner", dg.id, true);

    const after = store.getState();
    expect(after.sel).toBe("planner");
    expect(after.tsel).toBe("tp-legacy");
    expect(after.scrollTarget).toBeNull();
    expect(after.notice).toBeNull();
  });

  it("普通单聊转交（无 toTopicId）若消息确实不存在，仍提示未找到", async () => {
    const dg: Delegation = {
      id: "dg-missing",
      from: "po",
      to: "planner",
      text: "单聊转交",
      createdAt: "2026-12-22T01:00:00Z",
      status: "running",
      jobIds: [],
    };
    store.getState().delegations[dg.id] = dg;
    mockApi.items.mockResolvedValueOnce({
      items: [],
      jobs: [],
      approvals: [],
      drafts: [],
      delegations: [],
      cards: [],
      hasMore: false,
    });

    await store.jumpToDelegation("planner", dg.id, true);

    expect(store.getState().scrollTarget).toBeNull();
    expect(store.getState().notice).toBe("未找到对应的转交消息");
  });

  it("从目标话题点「转自 …」（forwarded=false）可跳回发起群话题并定位 #delegation-<id>", async () => {
    const dg: Delegation = {
      id: "dg-back",
      from: "po",
      to: "planner",
      fromGroupId: "g-t1",
      toTopicId: "tp-1",
      text: "安排出差",
      createdAt: "2026-12-22T01:00:00Z",
      status: "running",
      jobIds: [],
    };
    const groupItem: GroupItem = {
      kind: "delegation",
      id: "g-1",
      at: "2026-12-22T01:00:00Z",
      speaker: "po",
      delegationId: dg.id,
    };
    store.getState().delegations[dg.id] = dg;
    store.getState().gsel = null;
    store.getState().sel = "planner";
    store.getState().tsel = "tp-1";
    mockApi.groupItems.mockResolvedValueOnce({
      items: [groupItem],
      jobs: [],
      approvals: [],
      delegations: [dg],
      cards: [],
      hasMore: false,
    });

    await store.jumpToDelegation("po", dg.id, false);

    const after = store.getState();
    expect(after.gsel).toBe("g-t1");
    expect(after.sel).toBeNull();
    expect(after.notice).toBeNull();
    expect(after.scrollTarget).toMatchObject({
      key: "group:g-t1",
      domId: `delegation-${dg.id}`,
      ready: true,
    });
  });
});
