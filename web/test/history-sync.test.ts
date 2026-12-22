import { beforeAll, describe, expect, it, vi } from "vitest";

// 手机返回和浏览器历史对齐：一次打开好几层只压一条，退一次回到原来那页
const { app, listeners } = vi.hoisted(() => ({
  app: {
    page: "main",
    section: null as string | null,
    sub: null,
    gsel: null as string | null,
    sel: null as string | null,
    mobile: "list",
    sheet: false,
    panelStack: [] as { kind: string; id?: string }[],
    viewer: null,
    textReader: null as { kind: "user" | "assistant"; text: string } | null,
    openAppId: null as string | null,
    appReturn: null as { kind: string; id?: string }[] | null,
    appReturnSheet: false,
    appFromTab: false,
    feedWatchOpen: false,
    feedFromTab: false,
    settingsReturn: null as { openAppId: string | null; appReturn: { kind: string; id?: string }[] | null; appReturnSheet: boolean; appFromTab: boolean } | null,
  },
  listeners: [] as (() => void)[],
}));
const change = (patch: Partial<typeof app>) => { Object.assign(app, patch); for (const listener of listeners) listener(); };
vi.mock("../src/store.ts", () => ({
  getState: () => app,
  subscribe: (listener: () => void) => { listeners.push(listener); return () => undefined; },
  backPanel: () => change({ panelStack: app.panelStack.slice(0, -1) }),
  closeApp: () => {
    if (app.appReturn) change({ page: "main", panelStack: app.appReturn, sheet: app.appReturnSheet, openAppId: null, appReturn: null, appReturnSheet: false, appFromTab: false });
    else if (app.appFromTab) change({ page: "main", openAppId: null, appReturn: null, appReturnSheet: false, appFromTab: false });
    else change({ openAppId: null });
  },
  closeFeedWatch: () => {
    if (app.feedFromTab) change({ page: "main", feedWatchOpen: false, feedFromTab: false });
    else change({ feedWatchOpen: false });
  },
  leaveChat: () => change({ mobile: app.gsel ? "topics" : "list" }),
  leaveTopicList: () => change({ mobile: "list", gsel: null }),
  goHome: () => change({ page: "main", mobile: "list", gsel: null, sel: null, openAppId: null, appReturn: null, appReturnSheet: false, appFromTab: false, feedWatchOpen: false, feedFromTab: false, settingsReturn: null }),
  closeImageViewer: () => undefined, closeTextReader: () => change({ textReader: null }), closeKnowledge: () => undefined, closePlugins: () => undefined, openPlugins: () => undefined,
  closeSettings: () => change({ page: "main", mobile: "list", section: null, settingsReturn: null }),
  closeSheet: () => change({ sheet: false }),
  closeSub: () => change({ sub: null }),
  setMobile: () => undefined,
  setSection: (section: string | null) => {
    if (section === null && app.settingsReturn) {
      const back = app.settingsReturn;
      change({ page: "apps", section: null, settingsReturn: null, openAppId: back.openAppId, appReturn: back.appReturn, appReturnSheet: back.appReturnSheet, appFromTab: back.appFromTab });
    } else {
      change({ section, settingsReturn: null });
    }
  },
}));

const entries: { hobDepth: number }[] = [];
let index = 0;
let onPop: (event: { state: unknown }) => void = () => undefined;
const pop = () => onPop({ state: entries[index] });

beforeAll(async () => {
  vi.stubGlobal("location", { pathname: "/", search: "", hash: "" });
  vi.stubGlobal("window", { innerWidth: 390, addEventListener: (_: string, fn: typeof onPop) => { onPop = fn; } });
  vi.stubGlobal("history", {
    get state() { return entries[index]; },
    replaceState: (state: { hobDepth: number }) => { entries[index] = state; },
    pushState: (state: { hobDepth: number }) => { entries.length = ++index; entries.push(state); },
    go: (delta: number) => { index += delta; queueMicrotask(pop); },
  });
  const { startHistory } = await import("../src/history.ts");
  startHistory();
});

describe("手机历史", () => {
  it("首页直接打开群里的任务：只压一条，侧滑一次回首页", async () => {
    change({ gsel: "g", mobile: "chat" });
    change({ panelStack: [{ kind: "job", id: "j" }] });
    await Promise.resolve();
    expect(entries.map((e) => e.hobDepth)).toEqual([0, 3]);
    index = 0;
    pop();
    expect(app).toMatchObject({ mobile: "list", gsel: null, panelStack: [] });
    expect(entries[index]!.hobDepth).toBe(0);
  });

  it("页面里的返回键先退一层：改写那一条，不退出应用", async () => {
    change({ gsel: "g", mobile: "chat", panelStack: [{ kind: "job", id: "j" }] });
    await Promise.resolve();
    change({ panelStack: [] });
    await Promise.resolve();
    expect(entries.slice(0, index + 1).map((e) => e.hobDepth)).toEqual([0, 2]);
    change({ mobile: "topics" });
    await Promise.resolve();
    change({ mobile: "list", gsel: null });
    await Promise.resolve();
    await Promise.resolve();
    expect(index).toBe(0);
  });

  it("一层层打开的，侧滑一层层退", async () => {
    change({ gsel: "g", mobile: "topics" });
    await Promise.resolve();
    change({ mobile: "chat" });
    await Promise.resolve();
    change({ panelStack: [{ kind: "job", id: "j" }] });
    await Promise.resolve();
    expect(entries.slice(0, index + 1).map((e) => e.hobDepth)).toEqual([0, 1, 2, 3]);
    index--;
    pop();
    await Promise.resolve();
    expect(app).toMatchObject({ mobile: "chat", gsel: "g", panelStack: [] });
  });

  it("背景四步复现：对话进应用后侧滑回对话、再侧滑回列表，再进别的助手不串回应用", async () => {
    // 重置到列表首页
    change({ page: "main", mobile: "list", sel: null, gsel: null, panelStack: [], sheet: false, openAppId: null, appReturn: null, appReturnSheet: false, appFromTab: false, settingsReturn: null });
    await Promise.resolve();
    await Promise.resolve();
    // 1. 列表点进对话 hob
    change({ sel: "hob", mobile: "chat" });
    await Promise.resolve();
    // 2. 点应用卡进 daka
    change({ page: "apps", openAppId: "daka", appReturn: [], appReturnSheet: false });
    await Promise.resolve();
    expect(entries.slice(0, index + 1).map((e) => e.hobDepth)).toEqual([0, 1, 2]);
    // 3. 侧滑一次回到 hob 对话，再侧滑回到列表
    index--;
    pop();
    await Promise.resolve();
    expect(app).toMatchObject({ page: "main", openAppId: null, appReturn: null, mobile: "chat", sel: "hob" });
    index--;
    pop();
    await Promise.resolve();
    expect(app).toMatchObject({ page: "main", openAppId: null, mobile: "list" });
    // 4. 点进另一个助手 coin，进的是对话而不是应用页
    change({ sel: "coin", mobile: "chat" });
    await Promise.resolve();
    expect(app).toMatchObject({ page: "main", openAppId: null, mobile: "chat", sel: "coin" });
  });

  it("应用列表进应用、右栏进应用、进设置子页、返回键后不再多退", async () => {
    change({ page: "main", mobile: "list", sel: null, gsel: null, panelStack: [], sheet: false, openAppId: null, appReturn: null, appReturnSheet: false, appFromTab: false, settingsReturn: null });
    await Promise.resolve();
    await Promise.resolve();
    // 应用列表 -> 打开应用 -> 跳到设置应用 -> 侧滑回应用 -> 返回键回列表 -> 侧滑回首页
    change({ page: "apps", openAppId: null });
    await Promise.resolve();
    change({ page: "apps", openAppId: "stock" });
    await Promise.resolve();
    change({ page: "settings", section: "apps", openAppId: null, settingsReturn: { openAppId: "stock", appReturn: null, appReturnSheet: false, appFromTab: false } });
    await Promise.resolve();
    expect(entries.slice(0, index + 1).map((e) => e.hobDepth)).toEqual([0, 1, 2, 3]);
    index--;
    pop();
    await Promise.resolve();
    expect(app).toMatchObject({ page: "apps", openAppId: "stock", section: null });
    // 用页面返回键退回列表，历史也同步退掉，再侧滑只退回首页
    change({ openAppId: null });
    await Promise.resolve();
    await Promise.resolve();
    expect(entries.slice(0, index + 1).map((e) => e.hobDepth)).toEqual([0, 1]);
    index--;
    pop();
    await Promise.resolve();
    expect(app).toMatchObject({ page: "main", mobile: "list", openAppId: null });
  });

  it("票 370：手机从动态页进关注清单，侧滑回到动态页；从助手信息进关注子面板，侧滑回到助手信息", async () => {
    // 1. 手机底部「动态」标签进关注清单 -> 侧滑回到动态页
    change({ page: "main", mobile: "list", sel: null, gsel: null, panelStack: [], sheet: false, openAppId: null, appReturn: null, appReturnSheet: false, appFromTab: false, feedWatchOpen: false, feedFromTab: false, settingsReturn: null });
    await Promise.resolve();
    await Promise.resolve();
    change({ page: "feed", feedWatchOpen: true, feedFromTab: true });
    await Promise.resolve();
    expect(entries.slice(0, index + 1).map((e) => e.hobDepth)).toEqual([0, 1]);
    index--;
    pop();
    await Promise.resolve();
    expect(app).toMatchObject({ page: "main", feedWatchOpen: false, feedFromTab: false });

    // 2. page === "feed" 进关注清单 -> 侧滑回到动态页
    change({ page: "feed", feedWatchOpen: false, feedFromTab: false });
    await Promise.resolve();
    change({ page: "feed", feedWatchOpen: true, feedFromTab: false });
    await Promise.resolve();
    expect(entries.slice(0, index + 1).map((e) => e.hobDepth)).toEqual([0, 1, 2]);
    index--;
    pop();
    await Promise.resolve();
    expect(app).toMatchObject({ page: "feed", feedWatchOpen: false });

    // 3. 对话 -> 助手信息 -> 关注子面板 -> 侧滑回到助手信息
    change({ page: "main", sel: "hob", mobile: "chat", sheet: true, panelStack: [] });
    await Promise.resolve();
    change({ panelStack: [{ kind: "watch" }] });
    await Promise.resolve();
    index--;
    pop();
    await Promise.resolve();
    expect(app).toMatchObject({ page: "main", sel: "hob", mobile: "chat", sheet: true, panelStack: [] });
  });

  it("票 469：手机打开全屏文字阅读页压一层历史，侧滑返回只关阅读页不退对话", async () => {
    change({ page: "main", mobile: "list", sel: null, gsel: null, panelStack: [], sheet: false, textReader: null, openAppId: null, appReturn: null, appReturnSheet: false, appFromTab: false, feedWatchOpen: false, feedFromTab: false, settingsReturn: null });
    await Promise.resolve();
    await Promise.resolve();
    change({ sel: "hob", mobile: "chat" });
    await Promise.resolve();
    change({ textReader: { kind: "assistant", text: "一段很长的消息" } });
    await Promise.resolve();
    expect(entries.slice(0, index + 1).map((e) => e.hobDepth)).toEqual([0, 1, 2]);
    // 侧滑 / 返回键：只关闭阅读页，留在对话里
    index--;
    pop();
    await Promise.resolve();
    expect(app).toMatchObject({ page: "main", sel: "hob", mobile: "chat", textReader: null });
    // 再打开一次，通过页面关闭按钮关掉：历史也同步回退，再侧滑回列表不需退两次
    change({ textReader: { kind: "user", text: "用户原文" } });
    await Promise.resolve();
    expect(entries.slice(0, index + 1).map((e) => e.hobDepth)).toEqual([0, 1, 2]);
    change({ textReader: null });
    await Promise.resolve();
    await Promise.resolve();
    expect(entries.slice(0, index + 1).map((e) => e.hobDepth)).toEqual([0, 1]);
  });

  it("history.go 未触发 popstate 时 skipPops 超时自愈，不会永久锁死 sync()", async () => {
    vi.useFakeTimers();
    try {
      const origGo = history.go;
      history.go = (delta: number) => { index = Math.max(0, index + delta); /* 模拟 WebKit 吞掉 popstate */ };
      try {
        change({ page: "main", mobile: "list", sel: null, gsel: null, panelStack: [], sheet: false, textReader: null });
        await Promise.resolve();
        // 触发一次返回后再打开对话：在 skipPops 自愈前先推进定时器
        change({ sel: "hob", mobile: "chat" });
        await Promise.resolve();
        vi.advanceTimersByTime(450);
        await Promise.resolve();
        change({ sel: null, mobile: "list" });
        await Promise.resolve();
        vi.advanceTimersByTime(450);
        // 自愈后再次进入话题列表 -> 对话，历史仍正常推进
        change({ gsel: "g", mobile: "topics" });
        await Promise.resolve();
        change({ mobile: "chat" });
        await Promise.resolve();
        expect(entries.slice(0, index + 1).map((e) => e.hobDepth)).toEqual([0, 1, 2]);
      } finally {
        history.go = origGo;
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("连续侧滑退回旧会话残留的 hobDepth=2 或 null 历史项时，停在首页并覆写状态为 hobDepth=0", async () => {
    change({ page: "main", mobile: "list", sel: null, gsel: null, panelStack: [], sheet: false, textReader: null });
    await Promise.resolve();
    await Promise.resolve();
    // 模拟在已退到首页（entries=[0]）后继续侧滑，浏览器弹出旧会话残留的 { hobDepth: 2 } 与 null
    onPop({ state: { hobDepth: 2 } });
    await Promise.resolve();
    expect(app).toMatchObject({ page: "main", mobile: "list", gsel: null, sel: null });
    expect(entries[index]!.hobDepth).toBe(0);

    onPop({ state: null });
    await Promise.resolve();
    expect(app).toMatchObject({ page: "main", mobile: "list", gsel: null, sel: null });
    expect(entries[index]!.hobDepth).toBe(0);
  });
});
