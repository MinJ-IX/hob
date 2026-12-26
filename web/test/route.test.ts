import { describe, expect, it } from "vitest";
import { parseRoute, routeHash } from "../src/route.ts";

describe("地址 hash", () => {
  it("当前页面写成 hash，读回来是同一页", () => {
    const chat = routeHash({ page: "main", section: null, sel: "ops 2", mobile: "chat" }, true);
    expect(chat).toBe("#/chat/ops%202");
    expect(parseRoute(chat)).toEqual({ sel: "ops 2", settings: false, section: null });
    const models = routeHash({ page: "settings", section: "models", sel: "hob", mobile: "list" }, false);
    expect(parseRoute(models)).toEqual({ sel: null, settings: true, section: "models" });
  });

  it("知识库地址可以恢复", () => {
    expect(routeHash({ page: "knowledge", section: null, sel: "hob", mobile: "list" }, true)).toBe("#/knowledge");
    expect(parseRoute("#/knowledge").knowledge).toBe(true);
  });

  it("登录卡的云桌面有自己的地址", () => {
    expect(parseRoute("#/desktop/ap%201").login).toBe("ap 1");
    expect(parseRoute("#/desktop").login).toBeUndefined();
    expect(parseRoute("#/desktop/screen/s%201")).toEqual({ sel: null, settings: false, section: null, screen: "s 1" });
  });

  it("动态是整页，地址可以恢复", () => {
    expect(routeHash({ page: "feed", section: null, sel: null, mobile: "list" }, false)).toBe("#/feed");
    expect(parseRoute("#/feed").feed).toBe(true);
  });

  it("插件列表和详情地址可以恢复", () => {
    expect(routeHash({ page: "plugins", pluginId: null, section: null, sel: null, mobile: "list" }, true)).toBe("#/plugins");
    expect(routeHash({ page: "plugins", pluginId: null, pluginPage: "market", section: null, sel: null, mobile: "list" }, true)).toBe("#/plugins/market");
    expect(routeHash({ page: "plugins", pluginId: null, pluginPage: "new", section: null, sel: null, mobile: "list" }, true)).toBe("#/plugins/new");
    expect(parseRoute("#/plugins/market")).toMatchObject({ plugins: true, pluginId: null, pluginPage: "market" });
    expect(parseRoute("#/plugins/new")).toMatchObject({ plugins: true, pluginId: null, pluginPage: "new" });
    const hash = routeHash({ page: "plugins", pluginId: "custom-one", section: null, sel: null, mobile: "list" }, false);
    expect(hash).toBe("#/plugins/custom-one");
    expect(parseRoute(hash)).toMatchObject({ plugins: true, pluginId: "custom-one" });
    expect(parseRoute("#/plugins")).toMatchObject({ plugins: true, pluginId: null });
    for (const old of ["#/settings/mcp", "#/settings/mcp/service"]) expect(parseRoute(old)).toMatchObject({ settings: false, plugins: true, pluginId: null });
  });

  it("手机首页列表没有 hash，桌面总带当前助手", () => {
    expect(routeHash({ page: "main", section: null, sel: "ops", mobile: "list" }, true)).toBe("");
    expect(routeHash({ page: "main", section: null, sel: "ops", mobile: "list" }, false)).toBe("#/chat/ops");
  });

  it("右栏开着的页接在助手后面，刷新回到这一页", () => {
    const route = (panelStack: Parameters<typeof routeHash>[0]["panelStack"]) => routeHash({ page: "main", section: null, sel: "hob", mobile: "chat", panelStack }, false);
    expect(route([{ kind: "skills" }])).toBe("#/chat/hob/skills");
    expect(parseRoute("#/chat/hob/skills").panel).toEqual({ kind: "skills" });
    const job = route([{ kind: "jobs" }, { kind: "job", id: "t-1", round: 2 }]);
    expect(job).toBe("#/chat/hob/job/t-1");
    expect(parseRoute(job)).toEqual({ sel: "hob", settings: false, section: null, panel: { kind: "job", id: "t-1" } });
    const file = route([{ kind: "file", path: "/a b/报告.md", full: true }]);
    expect(parseRoute(file).panel).toEqual({ kind: "file", path: "/a b/报告.md", full: false });
    for (const h of ["#/chat/hob/nope", "#/chat/hob/job", "#/chat/hob/file/%E0"]) expect(parseRoute(h)).toEqual({ sel: "hob", settings: false, section: null });
  });

  it("认不出的 hash 不改任何东西", () => {
    expect(parseRoute("#/settings/nope")).toEqual({ sel: null, settings: true, section: null });
    for (const h of ["", "#", "#/chat", "#/x/y", "#ops", "#/chat/%E0"]) expect(parseRoute(h)).toEqual({ sel: null, settings: false, section: null });
  });

  it("助手话题及右栏子路径可以生成并恢复", () => {
    const hash = routeHash({ page: "main", section: null, sel: "planner", tsel: "tp-123456", mobile: "chat" }, false);
    expect(hash).toBe("#/chat/planner/topic/tp-123456");
    expect(parseRoute(hash)).toEqual({ sel: "planner", topic: "tp-123456", settings: false, section: null });

    const withPanel = routeHash(
      { page: "main", section: null, sel: "planner", tsel: "tp-123456", mobile: "chat", panelStack: [{ kind: "job", id: "t-9" }] },
      false,
    );
    expect(withPanel).toBe("#/chat/planner/topic/tp-123456/job/t-9");
    expect(parseRoute(withPanel)).toEqual({
      sel: "planner",
      topic: "tp-123456",
      settings: false,
      section: null,
      panel: { kind: "job", id: "t-9" },
    });

    const withFile = routeHash(
      { page: "main", section: null, sel: "planner", tsel: "tp-123456", mobile: "chat", panelStack: [{ kind: "file", path: "/a/报告.md", full: false }] },
      false,
    );
    expect(parseRoute(withFile)).toEqual({
      sel: "planner",
      topic: "tp-123456",
      settings: false,
      section: null,
      panel: { kind: "file", path: "/a/报告.md", full: false },
    });

    // 窄屏在话题列表时不带 hash
    expect(routeHash({ page: "main", section: null, sel: "planner", tsel: "tp-123456", mobile: "topics" }, true)).toBe("");
    // 缺 topicId 或损坏编码时回到助手主对话，不崩溃
    expect(parseRoute("#/chat/planner/topic")).toEqual({ sel: "planner", settings: false, section: null });
    expect(parseRoute("#/chat/planner/topic/%E0")).toEqual({ sel: "planner", settings: false, section: null });
  });

  it("群设置、成员面板、首页任务与设置内任务面板可以往返还原", () => {
    const gs = routeHash({ page: "main", section: null, sel: null, gsel: "g-1", mobile: "chat", panelStack: [{ kind: "groupSettings", id: "g-1" }] }, false);
    expect(gs).toBe("#/group/g-1/groupSettings/g-1");
    expect(parseRoute(gs)).toEqual({ sel: null, group: "g-1", settings: false, section: null, panel: { kind: "groupSettings", id: "g-1" } });

    const mb = routeHash({ page: "main", section: null, sel: null, gsel: "g-1", mobile: "chat", panelStack: [{ kind: "member", id: "writer" }] }, false);
    expect(mb).toBe("#/group/g-1/member/writer");
    expect(parseRoute(mb)).toEqual({ sel: null, group: "g-1", settings: false, section: null, panel: { kind: "member", id: "writer" } });

    const rootJobs = routeHash({ page: "main", section: null, sel: null, mobile: "list", panelStack: [{ kind: "jobs" }] }, false);
    expect(rootJobs).toBe("#/jobs");
    expect(parseRoute(rootJobs)).toEqual({ sel: null, settings: false, section: null, panel: { kind: "jobs" } });

    const settingsJobs = routeHash({ page: "settings", section: "work", sel: null, mobile: "list", panelStack: [{ kind: "jobs" }] }, false);
    expect(settingsJobs).toBe("#/settings/work/jobs");
    expect(parseRoute(settingsJobs)).toEqual({ sel: null, settings: true, section: "work", panel: { kind: "jobs" } });

    const groupTurnRunning = routeHash(
      { page: "main", section: null, sel: null, gsel: "g-1", mobile: "chat", panelStack: [{ kind: "turn", groupId: "g-1", assistantId: "server" }] },
      false,
    );
    expect(groupTurnRunning).toBe("#/group/g-1/turn/server/current");
    expect(parseRoute(groupTurnRunning)).toEqual({
      sel: null,
      group: "g-1",
      settings: false,
      section: null,
      panel: { kind: "turn", groupId: "g-1", assistantId: "server" },
    });

    const groupTurnDone = routeHash(
      { page: "main", section: null, sel: null, gsel: "g-1", mobile: "chat", panelStack: [{ kind: "turn", groupId: "g-1", assistantId: "house", itemId: "gh-16" }] },
      false,
    );
    expect(groupTurnDone).toBe("#/group/g-1/turn/house/gh-16");
    expect(parseRoute(groupTurnDone)).toEqual({
      sel: null,
      group: "g-1",
      settings: false,
      section: null,
      panel: { kind: "turn", groupId: "g-1", assistantId: "house", itemId: "gh-16" },
    });

    expect(parseRoute("#/group/g-1/turn/gh-16").panel).toEqual({ kind: "turn", groupId: "g-1", assistantId: "", itemId: "gh-16" });
    expect(parseRoute("#/group/g-1/turn/current").panel).toBeUndefined();
  });

  it("密码页列表、新建、最近删除、详情路由及旧入口 #/plugins/vault 可以往返还原", () => {
    expect(routeHash({ page: "settings", section: "passwords", sel: null, mobile: "list" }, false)).toBe("#/settings/passwords");
    expect(parseRoute("#/settings/passwords")).toEqual({ sel: null, settings: true, section: "passwords" });

    expect(routeHash({ page: "settings", section: "passwords", sub: { kind: "passwordNew" }, sel: null, mobile: "list" }, false)).toBe("#/settings/passwords/new");
    expect(parseRoute("#/settings/passwords/new")).toEqual({ sel: null, settings: true, section: "passwords", passwordSub: { kind: "new" } });

    expect(routeHash({ page: "settings", section: "passwords", sub: { kind: "passwordsDeleted" }, sel: null, mobile: "list" }, false)).toBe("#/settings/passwords/deleted");
    expect(parseRoute("#/settings/passwords/deleted")).toEqual({ sel: null, settings: true, section: "passwords", passwordSub: { kind: "deleted" } });

    expect(routeHash({ page: "settings", section: "passwords", sub: { kind: "passwordDetail", id: "vault-forum" }, sel: null, mobile: "list" }, false)).toBe("#/settings/passwords/vault-forum");
    expect(parseRoute("#/settings/passwords/vault-forum")).toEqual({ sel: null, settings: true, section: "passwords", passwordSub: { kind: "detail", id: "vault-forum" } });

    // 旧入口 #/plugins/vault 重定向到「设置 → 密码」
    expect(parseRoute("#/plugins/vault")).toEqual({ sel: null, settings: true, section: "passwords" });
  });
});
