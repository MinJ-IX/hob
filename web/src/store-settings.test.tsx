import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SettingsFile } from "../../shared/types.ts";
import { ApiError } from "./api.ts";
import { conversations, pinList } from "./home.ts";

const storage = new Map<string, string>();

const { putSettings, settings, patchAssistant, patchGroup, jobs } = vi.hoisted(() => ({ putSettings: vi.fn(), settings: vi.fn(), patchAssistant: vi.fn(), patchGroup: vi.fn(), jobs: vi.fn() }));
vi.mock("./api.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("./api.ts")>();
  return { ...original, realApi: { ...original.realApi, putSettings, settings, patchAssistant, patchGroup, jobs } };
});
vi.mock("./theme.ts", () => ({ resolveTheme: () => ({ dark: false }), updateStatusColor: () => undefined, updateManifest: () => undefined, isNarrow: () => window.innerWidth < 768 }));

let store: typeof import("./store.ts");
beforeAll(async () => {
  vi.stubGlobal("location", { search: "", hash: "" });
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
  vi.stubGlobal("window", { matchMedia: () => ({ matches: false, addEventListener: () => undefined }), innerWidth: 1440 });
  vi.stubGlobal("document", { documentElement: { classList: { toggle: () => undefined }, style: {} } });
  store = await import("./store.ts");
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe("设置乐观保存", () => {
  beforeEach(() => {
    putSettings.mockReset();
    settings.mockReset();
    const current = store.getState().settings;
    store.getState().settings = { revision: 10, settings: { ...current.settings, general: { ...current.settings.general, theme: "light", locale: "zh-CN", background: { followUp: true, topicName: true } } } };
    store.getState().theme = "light";
    store.setLocale("zh-CN", false);
  });

  it("连续点击及函数补丁同步可见，请求串行使用前一响应 revision", async () => {
    const first = deferred<SettingsFile>();
    const second = deferred<SettingsFile>();
    putSettings.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const before = store.getState().settings;
    const one = store.saveSettings({ general: { background: { followUp: false } } });
    const two = store.saveSettings(current => {
      expect(current.general.background?.followUp).toBe(false);
      return { general: { background: { topicName: false } } };
    });
    expect(store.getState().settings.settings.general.background).toMatchObject({ followUp: false, topicName: false });
    await Promise.resolve();
    expect(putSettings).toHaveBeenCalledTimes(1);
    expect(putSettings.mock.calls[0]?.[0]).toBe(10);
    first.resolve({ revision: 11, settings: { ...before.settings, general: { ...before.settings.general, background: { followUp: false, topicName: true } } } });
    expect(await one).toBe(true);
    await vi.waitFor(() => expect(putSettings).toHaveBeenCalledTimes(2));
    expect(putSettings.mock.calls[1]?.[0]).toBe(11);
    expect(store.getState().settings.settings.general.background).toMatchObject({ followUp: false, topicName: false });
    second.resolve({ ...store.getState().settings, revision: 12 });
    expect(await two).toBe(true);
    expect(store.getState().settings.revision).toBe(12);
  });

  it("失败恢复已确认状态并保留后续补丁，同一字段最后一次点击仍可见", async () => {
    const first = deferred<SettingsFile>();
    const second = deferred<SettingsFile>();
    putSettings.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const one = store.saveSettings({ general: { theme: "dark", background: { followUp: false } } });
    const two = store.saveSettings({ general: { theme: "system", background: { topicName: false } } });
    expect(store.getState().theme).toBe("system");
    await Promise.resolve();
    first.reject(new Error("connection failed"));
    expect(await one).toBe(false);
    expect(store.getState().settings.settings.general.background).toMatchObject({ followUp: true, topicName: false });
    expect(store.getState().theme).toBe("system");
    await vi.waitFor(() => expect(putSettings).toHaveBeenCalledTimes(2));
    expect(putSettings.mock.calls[1]?.[0]).toBe(10);
    second.reject(new Error("connection failed again"));
    expect(await two).toBe(false);
    expect(store.getState().theme).toBe("light");
    expect(storage.get("hob.theme")).toBe("light");
  });

  it("中间请求失败只撤销中间补丁，保留已经成功的设置", async () => {
    const before = store.getState().settings;
    const second = deferred<SettingsFile>();
    const third = deferred<SettingsFile>();
    putSettings.mockResolvedValueOnce({ revision: 11, settings: { ...before.settings, skills: { disabled: ["saved"] } } })
      .mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise);
    const one = store.saveSettings({ skills: { disabled: ["saved"] } });
    const two = store.saveSettings({ general: { theme: "dark" } });
    const three = store.saveSettings({ push: { email: "demo@example.test" } });
    expect(await one).toBe(true);
    await vi.waitFor(() => expect(putSettings).toHaveBeenCalledTimes(2));
    second.reject(new Error("offline"));
    expect(await two).toBe(false);
    expect(store.getState().settings.settings.skills?.disabled).toEqual(["saved"]);
    expect(store.getState().theme).toBe("light");
    expect(store.getState().settings.settings.push.email).toBe("demo@example.test");
    third.resolve({ ...store.getState().settings, revision: 12 });
    expect(await three).toBe(true);
    expect(putSettings.mock.calls[2]?.[0]).toBe(11);
  });

  it("409 拉取新基底并重放后续补丁；刷新期间点击仍立即生效", async () => {
    const refresh = deferred<SettingsFile>();
    const second = deferred<SettingsFile>();
    const third = deferred<SettingsFile>();
    const before = store.getState().settings;
    putSettings.mockRejectedValueOnce(new ApiError(409, "conflict")).mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise);
    settings.mockReturnValueOnce(refresh.promise);
    const one = store.saveSettings({ general: { theme: "dark" } });
    const two = store.saveSettings({ general: { background: { topicName: false } } });
    await vi.waitFor(() => expect(settings).toHaveBeenCalledOnce());
    const three = store.saveSettings({ general: { aboutYou: { name: "示例" } } });
    expect(store.getState().settings.settings.general.aboutYou.name).toBe("示例");
    refresh.resolve({ revision: 30, settings: { ...before.settings, general: { ...before.settings.general, timezone: "Europe/Paris", background: { followUp: false, topicName: true } } } });
    expect(await one).toBe(false);
    expect(store.getState().settingsError).toBe("设置已在别处修改，已刷新");
    expect(store.getState().settings.settings.general).toMatchObject({ theme: "light", timezone: "Europe/Paris", background: { followUp: false, topicName: false }, aboutYou: { name: "示例" } });
    await vi.waitFor(() => expect(putSettings).toHaveBeenCalledTimes(2));
    expect(putSettings.mock.calls[1]?.[0]).toBe(30);
    const fresh = store.getState().settings;
    second.resolve({ revision: 31, settings: { ...fresh.settings, general: { ...fresh.settings.general, aboutYou: before.settings.general.aboutYou } } });
    expect(await two).toBe(true);
    third.resolve({ ...store.getState().settings, revision: 32 });
    expect(await three).toBe(true);
    expect(putSettings.mock.calls[2]?.[0]).toBe(31);
  });

  it("409 刷新失败如实报错，回滚语言和清理设置而不丢后续补丁", async () => {
    const second = deferred<SettingsFile>();
    putSettings.mockRejectedValueOnce(new ApiError(409, "conflict")).mockReturnValueOnce(second.promise);
    settings.mockRejectedValueOnce(new Error("refresh offline"));
    const before = store.getState().settings;
    const one = store.saveSettings({ general: { locale: "en" }, cleanup: { enabled: true }, models: { compaction: "basic" } });
    const two = store.saveSettings({ general: { aboutYou: { name: "示例" } } });
    expect(store.getState().settings.settings.cleanup?.enabled).toBe(true);
    expect(store.getState().settings.settings.models.compaction).toBe("basic");
    expect(store.getState().locale).toBe("en");
    expect(await one).toBe(false);
    expect(store.getState().settingsError).toContain("refresh offline");
    expect(store.getState().settingsError).not.toContain("已刷新");
    expect(store.getState().locale).toBe("zh-CN");
    expect(document.documentElement.lang).toBe("zh-CN");
    expect(storage.get("hob.locale")).toBe("zh-CN");
    expect(store.getState().settings.settings.cleanup).toEqual(before.settings.cleanup);
    second.resolve({ ...store.getState().settings, revision: 11 });
    expect(await two).toBe(true);
  });

  it("实时确认和旧事件不覆盖排队补丁，也不倒退确认版本", async () => {
    const first = deferred<SettingsFile>();
    const second = deferred<SettingsFile>();
    putSettings.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const before = store.getState().settings;
    const one = store.saveSettings({ general: { theme: "dark" } });
    const two = store.saveSettings({ general: { theme: "system" } });
    await Promise.resolve();
    const saved = { revision: 11, settings: { ...before.settings, general: { ...before.settings.general, theme: "dark" as const } } };
    store.applyEvent({ type: "settings", settings: saved });
    expect(store.getState().theme).toBe("system");
    store.applyEvent({ type: "settings", settings: { revision: 12, settings: { ...saved.settings, push: { email: "other@example.test" } } } });
    first.resolve(saved);
    expect(await one).toBe(true);
    await vi.waitFor(() => expect(putSettings).toHaveBeenCalledTimes(2));
    expect(putSettings.mock.calls[1]?.[0]).toBe(12);
    expect(store.getState().settings.settings.push.email).toBe("other@example.test");
    second.resolve({ ...store.getState().settings, revision: 13 });
    expect(await two).toBe(true);
    store.applyEvent({ type: "settings", settings: saved });
    expect(store.getState().settings.revision).toBe(13);
    expect(store.getState().theme).toBe("system");
  });
  it("请求期间保留其他配置，技能更新可见，失败恢复", async () => {
    const state = store.getState();
    const before = { ...state.settings, settings: { ...state.settings.settings, skills: { disabled: ["old"] }, desktop: { url: "test", enabled: true }, knowledge: { embedding: { source: "off" as const } } } };
    state.settings = before;
    let reject!: (error: Error) => void;
    putSettings.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    const saving = store.saveSettings({ skills: { disabled: ["new"] } });
    await Promise.resolve();
    expect(store.getState().settings.settings.skills).toEqual({ disabled: ["new"] });
    expect(store.getState().settings.settings.desktop).toEqual(before.settings.desktop);
    expect(store.getState().settings.settings.knowledge).toEqual(before.settings.knowledge);
    reject(new Error("失败"));
    expect(await saving).toBe(false);
    expect(store.getState().settings).toEqual(before);
  });
});

describe("首页偏好", () => {
  it("筛选和排序模式写入本机存储", () => {
    store.setHomeFilter("jobs");
    store.setHomeOrder("custom");
    expect(storage.get("hob.home.filter")).toBe("jobs");
    expect(storage.get("hob.home.order")).toBe("custom");
    expect(store.getState().homeFilter).toBe("jobs");
    expect(store.getState().homeOrder).toBe("custom");
  });
});
describe("混排置顶", () => {
  it("保存后以持久化的助手和群顺序重新计算置顶列表", async () => {
    const state = store.getState();
    state.groups = [{ id: "g", name: "群", purpose: "", ownerId: "a", members: ["a"], busy: [], unread: 0, createdAt: "2026-01-01", pinnedAt: "2026-01-02", pinOrder: 9 }];
    state.assistants = ["a", "b"].map(id => ({ id, name: id, duty: "", pinned: true, hidden: false, createdAt: "2026-01-01" })) as typeof state.assistants;
    const saved: Record<string, number> = {};
    patchAssistant.mockImplementation(async (id: string, patch: { pinOrder: number }) => { saved[id] = patch.pinOrder; return {}; });
    patchGroup.mockImplementation(async (id: string, patch: { pinOrder: number }) => { saved[id] = patch.pinOrder; return {}; });
    expect(await store.savePinOrder(["g", "a", "b"])).toBeNull();
    const reloaded = state.assistants.map(a => ({ ...a, pinOrder: saved[a.id] }));
    const groups = state.groups.map(g => ({ ...g, pinOrder: saved[g.id] }));
    expect(pinList(conversations(reloaded, groups), "").map(row => row.id)).toEqual(["g", "a", "b"]);
  });
  it("按混排位置保存助手；部分失败时保留已经保存的顺序", async () => {
    const state = store.getState();
    state.groups = [{ id: "g" }] as typeof state.groups;
    patchGroup.mockResolvedValue({});
    state.assistants = [{ id: "a", pinOrder: 9 }, { id: "b", pinOrder: 8 }] as typeof state.assistants;
    patchAssistant.mockImplementation((id: string) => id === "a" ? Promise.resolve({}) : Promise.reject(new Error("失败")));
    expect(await store.savePinOrder(["g", "a", "b"])).toContain("失败");
    expect(patchAssistant).toHaveBeenCalledWith("a", { pinOrder: 1 });
    expect(patchAssistant).toHaveBeenCalledWith("b", { pinOrder: 2 });
    expect(store.getState().groups[0]?.pinOrder).toBe(0);
    expect(store.getState().assistants.find(a => a.id === "a")?.pinOrder).toBe(1);
    expect(store.getState().assistants.find(a => a.id === "b")?.pinOrder).toBe(8);
  });
});

describe("助手固定顺序", () => {
  it("助手和群一起保存 listOrder", async () => {
    const state = store.getState();
    state.groups = [{ id: "g", name: "群", purpose: "", ownerId: "a", members: ["a"], busy: [], unread: 0, createdAt: "2026-01-01" }];
    state.assistants = [{ id: "a" }, { id: "b" }] as typeof state.assistants;
    patchAssistant.mockResolvedValue({});
    patchGroup.mockResolvedValue({});
    expect(await store.saveListOrder(["g", "b", "a"])).toBeNull();
    expect(patchGroup).toHaveBeenCalledWith("g", { listOrder: 0 });
    expect(patchAssistant).toHaveBeenCalledWith("b", { listOrder: 1 });
    expect(patchAssistant).toHaveBeenCalledWith("a", { listOrder: 2 });
    expect(store.getState().groups[0]?.listOrder).toBe(0);
    expect(store.getState().assistants.find((item) => item.id === "b")?.listOrder).toBe(1);
  });
});
describe("任务记录筛选", () => {
  it("A→B→A 时拒绝旧请求失败及旧分页结果", async () => {
    let rejectOld!: (error: Error) => void;
    jobs.mockImplementationOnce(() => new Promise((_, reject) => { rejectOld = reject; }))
      .mockResolvedValueOnce({ jobs: [{ id: "b" }], hasMore: false })
      .mockResolvedValueOnce({ jobs: [{ id: "a-new" }], hasMore: true });
    const old = store.loadWorklog({ assistantId: "a" });
    await store.loadWorklog({ assistantId: "b" });
    await store.loadWorklog({ assistantId: "a" });
    rejectOld(new Error("旧请求失败"));
    await old;
    expect(store.getState().worklog?.jobs.map(job => job.id)).toEqual(["a-new"]);
    let resolvePage!: (value: unknown) => void;
    jobs.mockImplementationOnce(() => new Promise(resolve => { resolvePage = resolve; }))
      .mockResolvedValueOnce({ jobs: [{ id: "refresh" }], hasMore: false });
    const oldPage = store.moreWorklog();
    await store.loadWorklog({ assistantId: "a" });
    resolvePage({ jobs: [{ id: "stale-page" }], hasMore: false });
    await oldPage;
    expect(store.getState().worklog?.jobs.map(job => job.id)).toEqual(["refresh"]);
  });
  it("较旧的筛选响应不会覆盖最新筛选", async () => {
    let oldResolve!: (value: unknown) => void;
    let newResolve!: (value: unknown) => void;
    jobs.mockImplementationOnce(() => new Promise(resolve => { oldResolve = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { newResolve = resolve; }));
    const old = store.loadWorklog({ assistantId: "a" });
    const current = store.loadWorklog({ assistantId: "b" });
    newResolve({ jobs: [{ id: "new" }], hasMore: false });
    await current;
    oldResolve({ jobs: [{ id: "old" }], hasMore: false });
    await old;
    expect(store.getState().worklog?.assistantId).toBe("b");
    expect(store.getState().worklog?.jobs.map(job => job.id)).toEqual(["new"]);
  });
});

describe("浏览器里旧的群置顶", () => {
  it("打开时带到服务器：没带成的留着，别处已经置顶的不盖", async () => {
    storage.set("hob.groups.local", JSON.stringify({ a: { pinned: true, pinOrder: 1 }, b: { pinned: true }, c: { pinned: true, pinOrder: 3 }, gone: { pinned: true } }));
    store.getState().groups = [{ id: "a" }, { id: "b" }, { id: "c", pinnedAt: "2026-01-01" }] as ReturnType<typeof store.getState>["groups"];
    patchGroup.mockReset().mockImplementation((id: string) => (id === "b" ? Promise.reject(new Error("失败")) : Promise.resolve({ pinnedAt: "2026-02-02", pinOrder: 1 })));
    await store.moveGroupPins();
    expect(patchGroup.mock.calls).toEqual([["a", { pinned: true, pinOrder: 1 }], ["b", { pinned: true }]]);
    expect(JSON.parse(storage.get("hob.groups.local")!)).toEqual({ b: { pinned: true } });
    expect(store.getState().groups.map((g) => g.pinnedAt)).toEqual(["2026-02-02", undefined, "2026-01-01"]);
  });
});
