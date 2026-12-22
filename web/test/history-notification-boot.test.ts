import { beforeEach, describe, expect, it, vi } from "vitest";

// 从通知点进来：第一条历史是首页（地址也是首页），目标层就绪并画完两帧后才压目标那一条
const { app, listeners } = vi.hoisted(() => ({
  app: {
    phase: undefined as string | undefined,
    bootSettled: undefined as boolean | undefined,
    page: "main",
    section: null,
    sub: null,
    gsel: null as string | null,
    sel: "hob" as string | null,
    mobile: "chat",
    sheet: false,
    panelStack: [] as { kind: string }[],
    viewer: null,
  },
  listeners: [] as (() => void)[],
}));
const change = (patch: Partial<typeof app>) => {
  Object.assign(app, patch);
  for (const listener of listeners) listener();
};
vi.mock("../src/store.ts", () => ({
  getState: () => app,
  subscribe: (listener: () => void) => { listeners.push(listener); return () => { const i = listeners.indexOf(listener); if (i >= 0) listeners.splice(i, 1); }; },
  leaveChat: () => change({ mobile: app.gsel ? "topics" : "list" }),
  leaveTopicList: () => change({ mobile: "list", gsel: null, sel: null }),
  backPanel: () => undefined, closeApp: () => undefined, closeFeedWatch: () => undefined, goHome: () => undefined,
  closeImageViewer: () => undefined, closeTextReader: () => undefined, closeKnowledge: () => undefined, closePlugins: () => undefined, openPlugins: () => undefined, closeSettings: () => undefined, closeSheet: () => undefined, closeSub: () => undefined, setMobile: () => undefined, setSection: () => undefined,
}));

const entries: { state: { hobDepth: number }; url: string }[] = [];
let index = 0;
const frames: (() => void)[] = [];
let onPop: (event: { state: unknown }) => void = () => undefined;
let stop: (() => void) | undefined;

beforeEach(() => {
  stop?.();
  stop = undefined;
  entries.length = 0;
  index = 0;
  frames.length = 0;
  listeners.length = 0;
  vi.resetModules();
  vi.stubGlobal("window", { innerWidth: 390, addEventListener: (_: string, fn: typeof onPop) => { onPop = fn; }, removeEventListener: () => undefined });
  vi.stubGlobal("requestAnimationFrame", (fn: () => void) => { frames.push(fn); return 0; });
  vi.stubGlobal("history", {
    get state() { return entries[index]?.state; },
    replaceState: (state: { hobDepth: number }, _: string, url: string) => {
      entries[index] = { state, url };
      const parsed = new URL(url, "http://hob.test");
      vi.stubGlobal("location", { pathname: parsed.pathname, search: parsed.search, hash: parsed.hash });
    },
    pushState: (state: { hobDepth: number }, _: string, url: string) => {
      entries.length = ++index;
      entries.push({ state, url });
      const parsed = new URL(url, "http://hob.test");
      vi.stubGlobal("location", { pathname: parsed.pathname, search: parsed.search, hash: parsed.hash });
    },
    go: (delta: number) => {
      index = Math.max(0, Math.min(entries.length - 1, index + delta));
      const cur = entries[index]!;
      const parsed = new URL(cur.url, "http://hob.test");
      vi.stubGlobal("location", { pathname: parsed.pathname, search: parsed.search, hash: parsed.hash });
      queueMicrotask(() => onPop({ state: cur.state }));
    },
  });
});

describe("从通知打开", () => {
  it("第一条是首页，两帧后才压对话，地址里不留 ?a=", async () => {
    Object.assign(app, { phase: undefined, bootSettled: undefined, page: "main", gsel: null, sel: "hob", mobile: "chat", sheet: false, panelStack: [], viewer: null });
    vi.stubGlobal("location", { pathname: "/", search: "?a=hob", hash: "" });
    const { startHistory } = await import("../src/history.ts");
    stop = startHistory();

    expect(entries).toEqual([{ state: { hobDepth: 0 }, url: "/" }]);
    frames.shift()!();
    expect(entries).toHaveLength(1);
    frames.shift()!();
    expect(entries.map((e) => e.state.hobDepth)).toEqual([0, 1]);
    expect(entries[1]!.url).toBe("/#/chat/hob");
  });

  it("冷启动从群话题通知进入（phase=loading、mobile=list）：entry 0 保持首页 /，等 selectGroup 落地两帧后再压 hobDepth=2", async () => {
    Object.assign(app, { phase: "loading", bootSettled: false, page: "main", gsel: "topic-1", sel: null, mobile: "list", sheet: false, panelStack: [], viewer: null });
    vi.stubGlobal("location", { pathname: "/", search: "", hash: "#/group/topic-1" });
    const { startHistory } = await import("../src/history.ts");
    stop = startHistory();

    // 关键：冷启动阶段 entry 0 必须是首页 /，不能留着 #/group/topic-1
    expect(entries).toEqual([{ state: { hobDepth: 0 }, url: "/" }]);
    expect(frames).toHaveLength(0);

    // bootstrap 先置 ready，群列表还在加载：仍保持 entry 0 为首页
    change({ phase: "ready" });
    await Promise.resolve();
    expect(entries).toEqual([{ state: { hobDepth: 0 }, url: "/" }]);
    expect(frames).toHaveLength(0);

    // loadGroups 完成后 selectGroup 把 mobile 切到 chat
    change({ mobile: "chat", bootSettled: true });
    await Promise.resolve();
    expect(entries).toHaveLength(1);
    expect(frames).toHaveLength(1);
    frames.shift()!();
    expect(entries).toHaveLength(1);
    frames.shift()!();
    expect(entries.map((e) => e.state.hobDepth)).toEqual([0, 2]);
    expect(entries[1]!.url).toBe("/#/group/topic-1");

    // 在话题对话里点 < 退回话题列表：原地改写为 hobDepth=1（地址为 /）
    change({ mobile: "topics" });
    await Promise.resolve();
    expect(entries.slice(0, index + 1).map((e) => e.state.hobDepth)).toEqual([0, 1]);
    expect(entries[1]!.url).toBe("/");

    // 再点 < 退回首页：回到 entry 0
    change({ mobile: "list", gsel: null });
    await Promise.resolve();
    await Promise.resolve();
    expect(index).toBe(0);
    expect(entries[0]).toEqual({ state: { hobDepth: 0 }, url: "/" });
  });

  it("冷启动目标群已不存在（bootSettled=true 且无层）：退出 booting，不卡死后续导航", async () => {
    Object.assign(app, { phase: "loading", bootSettled: false, page: "main", gsel: "deleted-topic", sel: null, mobile: "list", sheet: false, panelStack: [], viewer: null });
    vi.stubGlobal("location", { pathname: "/", search: "", hash: "#/group/deleted-topic" });
    const { startHistory } = await import("../src/history.ts");
    stop = startHistory();

    expect(entries).toEqual([{ state: { hobDepth: 0 }, url: "/" }]);
    change({ phase: "ready", gsel: null, bootSettled: true });
    await Promise.resolve();
    expect(entries).toEqual([{ state: { hobDepth: 0 }, url: "/" }]);

    // 之后用户正常打开助手对话：能正常 pushState
    change({ sel: "hob", mobile: "chat" });
    await Promise.resolve();
    expect(entries.map((e) => e.state.hobDepth)).toEqual([0, 1]);
    expect(entries[1]!.url).toBe("/#/chat/hob");
  });
});
