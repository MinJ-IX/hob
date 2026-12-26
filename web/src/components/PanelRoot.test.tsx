import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "../../../shared/i18n.ts";
import type { GroupSummary, Job } from "../../../shared/types.ts";
import "../i18n/en/index.ts";

const data = vi.hoisted(() => ({
  sel: "hob" as string | null, gsel: null as string | null, panelStack: [] as any[], nowWide: false,
  assistants: [{ id: "hob", name: "Hob", duty: "主助手", sprite: "hob", primary: true, knowledge: [], busy: false } as any],
  groups: [] as GroupSummary[],
  groupProfiles: {} as Record<string, any>,
  profiles: { hob: { assistant: { id: "hob", name: "Hob", duty: "主助手", sprite: "hob", primary: true, knowledge: [], busy: false } as any, rules: [], worklog: [] } } as Record<string, any>,
  jobs: {} as Record<string, Job>, routines: [] as any[], approvals: {} as Record<string, any>, delegations: {} as Record<string, any>, assistantSkills: { hob: { loading: false, loaded: true, skills: [] as any[], error: null as string | null } } as Record<string, any>,
  knowledge: { collections: [] as any[], collectionsLoaded: false, loading: false, error: null as string | null },
  plugins: { loaded: true, loading: false, error: null as string | null, items: [] as any[] },
  desktop: {
    profiles: { hob: "screen-a" } as Record<string, string>,
    screens: [{ id: "screen-a", running: true, browserRunning: true, viewers: 0, lastActiveAt: null }] as any[],
    users: { "screen-a": [{ assistantId: "hob", place: {} }] } as Record<string, any[]>,
    connected: true,
  } as { profiles: Record<string, string>; catalog?: any[]; screens: any[]; users: Record<string, any[]>; connected: boolean },
  settings: { settings: { general: { timezone: "UTC" }, models: { conversation: { ref: "p/m", thinking: "low" }, work: { ref: "p/m", thinking: "low" }, roster: [] }, image: { source: "off" }, providers: [] } },
}));
vi.mock("../store.ts", () => ({ useApp: () => data, openAssistantPanel: vi.fn(), openGroupSettings: vi.fn(), openMemberPanel: vi.fn(), archiveGroup: vi.fn(), archiveAssistant: vi.fn(), patchGroup: vi.fn(), patchAssistant: vi.fn(), patchGroupMemberModels: vi.fn(), loadModels: vi.fn(async () => ({ models: [], updatedAt: null, error: null })), loadPlugins: vi.fn(async () => undefined), loadGroupProfile: vi.fn(async () => undefined), loadAssistantSkills: vi.fn(async () => undefined), loadKnowledge: vi.fn(async () => undefined), collapsePanel: vi.fn(), openNewRoutine: vi.fn(), openJob: vi.fn(), openJobs: vi.fn(), openSidebarPage: vi.fn(), openFilePreview: vi.fn(), openKnowledge: vi.fn(), openSettingsSection: vi.fn(), focusComposer: vi.fn(), jumpToDelegation: vi.fn(), setNotice: vi.fn(), updateRule: vi.fn(), runRoutine: vi.fn(), saveRoutine: vi.fn(), showNowWide: vi.fn(), setNowWide: vi.fn(), toggleNowWide: vi.fn(), panelLogin: () => null, finishLoginDesktop: vi.fn(), closeLoginDesktop: vi.fn(), closeTopic: vi.fn(async () => null), reopenTopic: vi.fn(async () => null) }));
vi.mock("../desktop-screens.ts", () => ({ useDesktopScreens: () => data.desktop }));
vi.mock("./PanelHead.tsx", () => ({ PanelHead: ({ children }: { children: React.ReactNode }) => <header>{children}</header>, CollapsePanelButton: () => <button title="收起右栏" /> }));
vi.mock("./use-menu.ts", () => ({ useMenu: () => ({ menu: null }) }));
vi.mock("../sprites.tsx", () => ({ Avatar: () => <span>头像</span> }));
import { Panel } from "./Panel.tsx";
const job = (status: Job["status"]): Job => ({ id: "j", assistantId: "hob", title: "示例任务", instruction: "", status, createdAt: "2026-01-01T00:00:00Z", endedAt: status === "done" ? "2026-01-01T01:00:00Z" : undefined, stats: { reads: 0, commands: 0, edits: 0 }, activity: [] });

beforeEach(() => {
  setLocale("zh-CN");
  data.sel = "hob";
  data.gsel = null;
  data.panelStack = [];
  data.groups = [];
  data.nowWide = false;
  data.jobs = {};
  data.routines = [];
  data.approvals = {};
  data.delegations = {};
  data.assistants = [{ id: "hob", name: "Hob", duty: "主助手", sprite: "hob", primary: true, knowledge: [], busy: false }];
  data.profiles = { hob: { assistant: { id: "hob", name: "Hob", duty: "主助手", sprite: "hob", primary: true, knowledge: [], busy: false }, rules: [], worklog: [] } };
  data.desktop = {
    profiles: { hob: "screen-a" },
    catalog: undefined,
    screens: [{ id: "screen-a", running: true, browserRunning: true, viewers: 0, lastActiveAt: null }],
    users: { "screen-a": [{ assistantId: "hob", place: {} }] },
    connected: true,
  };
});
it("助手自己工作时显示进行中但不显示命令行", () => { data.assistants[0].busy = true; const html = renderToStaticMarkup(<Panel page={null} />); expect(html).toContain("进行中"); expect(html).not.toContain('class="screen '); });
it("等你处理和排队不显示命令行", () => { data.jobs = { j: job("queued") }; data.approvals = { p: { assistantId: "hob", status: "pending" } }; const waiting = renderToStaticMarkup(<Panel page={null} />); expect(waiting).toContain("等你处理"); expect(waiting).not.toContain('class="screen '); data.approvals = {}; const queued = renderToStaticMarkup(<Panel page={null} />); expect(queued).toContain("排队中"); expect(queued).not.toContain('class="screen '); });
it("进行中显示小屏和说明", () => { data.jobs = { j: job("running") }; const html = renderToStaticMarkup(<Panel page={null} />); expect(html).toContain('class="screen '); expect(html).toContain("任务详情"); expect(html).toContain("进行中"); });
it("运行中的云桌面显示侧栏展开按钮", () => {
  const html = renderToStaticMarkup(<Panel page={null} />);
  expect(html).toContain('aria-label="在侧栏展开"');
});
it("展开后只显示桌面与正在运行任务，收起后恢复根页", () => {
  data.jobs = { j: job("running") };
  data.nowWide = true;
  const focused = renderToStaticMarkup(<Panel page={null} />);
  expect(focused).toContain('class="focus-desktop"');
  expect(focused).toContain('title="缩小右栏"');
  expect(focused.match(/title="收起右栏"/g)).toHaveLength(1);
  expect(focused).toContain('class="focus-job"');
  expect(focused).toContain("示例任务");
  expect(focused).not.toContain('class="sidebar-card"');
  expect(focused).not.toContain('class="screen strip"');
  data.nowWide = false;
  const normal = renderToStaticMarkup(<Panel page={null} />);
  expect(normal).toContain("sidebar-card");
  expect(normal).toContain("任务详情");
});

it("空闲显示上次和下一次", () => { data.jobs = { j: job("done") }; data.routines = [{ id: "r", assistantId: "hob", name: "每日简报", schedules: ["0 9 * * *"], active: true }]; const html = renderToStaticMarkup(<Panel page={null} />); expect(html).not.toContain('class="screen '); expect(html).toContain("上次"); expect(html).toContain("下一次"); });
it("助手设置不显示补充说明", () => { const html = renderToStaticMarkup(<Panel page={null} />); expect(html).not.toContain("记下这个助手要知道的事实"); });
it("主助手显示转交", () => { data.delegations = { d: { id: "d", from: "hob", to: "someone", status: "waiting" } }; const html = renderToStaticMarkup(<Panel page={null} />); expect(html).toContain("交给「someone」"); expect(html).toContain("等你处理"); });
it("已有知识库时刷新仍显示列表", () => {
  data.knowledge = { collections: [{ id: "k", name: "项目资料" }], collectionsLoaded: true, loading: true, error: null };
  const html = renderToStaticMarkup(<Panel page={{ kind: "knowledge" }} />);
  expect(html).toContain("项目资料");
  expect(html).not.toContain("正在加载…");
  data.knowledge.error = "网络错误";
  const failed = renderToStaticMarkup(<Panel page={{ kind: "knowledge" }} />);
  expect(failed).toContain("项目资料");
  expect(failed).toContain("加载失败：网络错误");
});
it("已有技能时刷新仍显示列表", () => {
  data.assistantSkills.hob = { loading: true, loaded: true, error: null, skills: [{ name: "brief", title: "每日简报", description: "整理动态", path: "/brief", uses: 0, version: 1, enabled: true }] };
  const html = renderToStaticMarkup(<Panel page={{ kind: "skills" }} />);
  expect(html).toContain("每日简报");
  expect(html).not.toContain("正在加载…");
  data.assistantSkills.hob.error = "网络错误";
  const failed = renderToStaticMarkup(<Panel page={{ kind: "skills" }} />);
  expect(failed).toContain("每日简报");
  expect(failed).toContain("加载失败：网络错误");
  data.assistantSkills.hob = { loading: true, loaded: true, error: null, skills: [] };
  const empty = renderToStaticMarkup(<Panel page={{ kind: "skills" }} />);
  expect(empty).toContain("暂无技能");
  expect(empty).not.toContain("正在加载…");
});
it("停止任务的上次显示状态和知识库加载状态", () => {
  data.jobs = { j: { ...job("stopped"), endedAt: "2026-01-01T01:00:00Z" } };
  const html = renderToStaticMarkup(<Panel page={null} />);
  expect(html).toContain("上次");
  expect(html).not.toContain("正在加载…");
  expect(html).not.toContain(">日志</button>");
});

it("助手右栏和编辑页仅在非主助手绑定工作目录时只读展示", () => {
  // 主助手即使数据里意外存在 cwd 也绝不渲染
  data.profiles.hob.assistant.cwd = "/workspace/should-hide";
  expect(renderToStaticMarkup(<Panel page={null} />)).not.toContain("工作目录");
  expect(renderToStaticMarkup(<Panel page={{ kind: "assistant" }} />)).not.toContain("工作目录");

  // 普通助手未绑定 cwd 时不渲染
  data.sel = "dev";
  data.assistants.push({ id: "dev", name: "开发", duty: "写代码", sprite: "page", primary: false, knowledge: [], busy: false });
  data.profiles.dev = { assistant: { id: "dev", name: "开发", duty: "写代码", sprite: "page", primary: false, knowledge: [], busy: false }, rules: [], worklog: [] };
  expect(renderToStaticMarkup(<Panel page={null} />)).not.toContain("工作目录");
  expect(renderToStaticMarkup(<Panel page={{ kind: "assistant" }} />)).not.toContain("工作目录");

  // 普通助手绑定 cwd 后只读展示：和别的属性同一种行，行尾没有 ›，页面上不留说明文字
  data.profiles.dev.assistant.cwd = "/workspace/hob-web";
  const nowHtml = renderToStaticMarkup(<Panel page={null} />);
  expect(nowHtml).toContain("工作目录");
  expect(nowHtml).toContain("/workspace/hob-web");
  const settingsHtml = renderToStaticMarkup(<Panel page={{ kind: "assistant" }} />);
  expect(settingsHtml).toContain("工作目录");
  expect(settingsHtml).toContain('/workspace/hob-web');
  expect(settingsHtml).toContain('class="arow ro"');
  expect(settingsHtml).not.toContain("创建时已绑定，不可修改。");
});

it("群与话题右栏及群编辑页按来源只读展示工作目录，未绑定不渲染", () => {
  const baseGroup = (id: string, patch: Partial<GroupSummary> = {}): GroupSummary => ({
    id,
    name: id,
    purpose: "负责项目开发",
    ownerId: "hob",
    members: ["hob"],
    createdAt: "2026-01-01T00:00:00Z",
    unread: 0,
    busy: [],
    ...patch,
  });

  // 未绑定的群综合与编辑页均不显示工作目录
  const gPlain = baseGroup("g-plain", { name: "运维" });
  const tPlain = baseGroup("t-plain", { name: "普通话题", parentId: "g-plain" });
  const tOwn = baseGroup("t-own", { name: "独立目录话题", parentId: "g-plain", cwd: "/srv/scripts" });
  const gBound = baseGroup("g-bound", { name: "敏捷团队", cwd: "/workspace/hob" });
  const tFollow = baseGroup("t-follow", { name: "跟随群话题", parentId: "g-bound" });
  data.groups = [gPlain, tPlain, tOwn, gBound, tFollow];

  data.sel = null;
  data.gsel = "g-plain";
  expect(renderToStaticMarkup(<Panel page={null} />)).not.toContain("工作目录");
  expect(renderToStaticMarkup(<Panel page={{ kind: "groupSettings", id: "g-plain" }} />)).not.toContain("工作目录");

  // 未绑定群下的未绑定话题也不显示
  data.gsel = "t-plain";
  expect(renderToStaticMarkup(<Panel page={null} />)).not.toContain("工作目录");

  // 未绑定群下绑定了自身目录的话题显示「工作目录 · 本话题」
  data.gsel = "t-own";
  const ownHtml = renderToStaticMarkup(<Panel page={null} />);
  expect(ownHtml).toContain("工作目录 · 本话题");
  expect(ownHtml).toContain("/srv/scripts");

  // 已绑定群综合显示「工作目录」，编辑页只读展示
  data.gsel = "g-bound";
  const boundHtml = renderToStaticMarkup(<Panel page={null} />);
  expect(boundHtml).toContain("工作目录");
  expect(boundHtml).toContain("/workspace/hob");
  expect(boundHtml).not.toContain("跟随群");
  const groupSettingsHtml = renderToStaticMarkup(<Panel page={{ kind: "groupSettings", id: "g-bound" }} />);
  expect(groupSettingsHtml).toContain('class="field ro"');
  expect(groupSettingsHtml).toContain("/workspace/hob");
  expect(groupSettingsHtml).toContain("创建时已绑定，群内及所有话题共用此目录，不可修改。");

  // 已绑定群下的话题显示「工作目录 · 跟随群」
  data.gsel = "t-follow";
  const followHtml = renderToStaticMarkup(<Panel page={null} />);
  expect(followHtml).toContain("工作目录 · 跟随群");
  expect(followHtml).toContain("/workspace/hob");
  expect(followHtml).not.toContain("本话题");
});

it("云桌面只要没休眠就显示小屏：本会话在用写实时、别处在用写来源、没人用写空闲；休眠了收成一行", () => {
  const g: GroupSummary = { id: "g-1", name: "网站项目", purpose: "开发", ownerId: "hob", members: ["hob", "dev"], createdAt: "2026-01-01T00:00:00Z", unread: 0, busy: [] };
  const t1: GroupSummary = { ...g, id: "t-1", name: "深色模式", parentId: "g-1" };
  const t2: GroupSummary = { ...g, id: "t-2", name: "登录改版", parentId: "g-1" };
  data.assistants = [
    { id: "hob", name: "Hob", duty: "主助手", sprite: "hob", primary: true, knowledge: [], busy: false },
    { id: "dev", name: "开发", duty: "写代码", sprite: "page", primary: false, knowledge: [], busy: false },
  ];
  data.groups = [g, t1, t2];
  data.desktop = {
    profiles: { hob: "screen-a", dev: "screen-dev" },
    screens: [
      { id: "screen-a", running: true, browserRunning: true, viewers: 0, lastActiveAt: null },
      { id: "screen-dev", running: true, browserRunning: true, viewers: 0, lastActiveAt: null },
    ],
    users: { "screen-dev": [{ assistantId: "dev", jobId: "j-1", place: { groupId: "t-2" } }] },
    connected: true,
  };

  // 单聊看 dev：dev 正在 t-2 用 → 照样内嵌小屏，标签写「网站项目 · 登录改版」正在用
  data.sel = "dev";
  data.gsel = null;
  const singleElsewhere = renderToStaticMarkup(<Panel page={null} />);
  expect(singleElsewhere).toContain('class="now-desk"');
  expect(singleElsewhere).toContain("「网站项目 · 登录改版」正在用");

  // 群话题 t-1：dev 在 t-2 用 → 内嵌小屏，标签写「登录改版」正在用
  data.sel = null;
  data.gsel = "t-1";
  const topicElsewhere = renderToStaticMarkup(<Panel page={null} />);
  expect(topicElsewhere).toContain('class="now-desk"');
  expect(topicElsewhere).toContain("「登录改版」正在用");

  // 切换到 t-2：本话题在用 → 内嵌 dev 的小屏，标实时
  data.gsel = "t-2";
  const topicActive = renderToStaticMarkup(<Panel page={null} />);
  expect(topicActive).toContain('class="now-desk"');
  expect(topicActive).toContain("开发 · 实时");
  expect(topicActive).not.toContain("正在用");

  // 无人使用但屏幕还在跑 → 照样内嵌小屏，标空闲
  data.desktop.users = {};
  const topicIdle = renderToStaticMarkup(<Panel page={null} />);
  expect(topicIdle).toContain('class="now-desk"');
  expect(topicIdle).toContain("空闲");
  expect(topicIdle).not.toContain("正在用");

  // 屏幕都休眠了 → 收成一行「云桌面 · 已休眠」
  data.desktop.screens = [];
  const asleep = renderToStaticMarkup(<Panel page={null} />);
  expect(asleep).not.toContain('class="now-desk"');
  expect(asleep).toContain("<span>云桌面</span><small>已休眠</small>");

  // 连不上云桌面就分不清是不是休眠：照旧不显示
  data.desktop.connected = false;
  const offline = renderToStaticMarkup(<Panel page={null} />);
  expect(offline).not.toContain('class="now-desk"');
  expect(offline).not.toContain("已休眠");
});

it("群成员详情页合成一行模型下拉（不再分对话模型和默认任务模型）", () => {
  const g: GroupSummary = { id: "g-1", name: "产品群", purpose: "协作", ownerId: "hob", members: ["hob"], createdAt: "2026-01-01T00:00:00Z", unread: 0, busy: [] };
  const t1: GroupSummary = { ...g, id: "t-1", name: "深色模式", parentId: "g-1" };
  data.groups = [g, t1];
  data.sel = null;
  data.gsel = "g-1";
  data.panelStack = [{ kind: "member", id: "hob" }];
  const pick = { ref: "p/m", thinking: "low" as const };
  data.groupProfiles = {
    "g-1": {
      value: {
        group: g,
        rules: [],
        defaultModel: { source: "group", pick },
        memberModels: {
          hob: { source: "group", pick, inherited: { source: "group", pick } },
        },
      },
    },
    "t-1": {
      value: {
        group: t1,
        rules: [],
        defaultModel: { source: "topic", pick, inherited: { source: "group", pick } },
        memberModels: {
          hob: { source: "topic", pick, inherited: { source: "topic", pick } },
        },
      },
    },
  };
  const html = renderToStaticMarkup(<Panel />);
  expect(html).toContain("在「产品群」里");
  expect(html).toContain("只在本群生效");
  expect(html).toContain('aria-label="模型"');
  expect(html).not.toContain('aria-label="默认任务模型"');
  expect(html).not.toContain('<div class="group-member-model-row ro"><span>对话模型</span>');
  expect(html).toContain("跟随本群 · p/m");
  expect(html).not.toContain("成员只能单设任务模型，对话模型在群设置里改");

  // 在话题里进成员详情页：显示该话题，并跟随本话题默认
  data.gsel = "t-1";
  const topicHtml = renderToStaticMarkup(<Panel />);
  expect(topicHtml).toContain("在「深色模式」里");
  expect(topicHtml).toContain("只在本话题生效");
  expect(topicHtml).toContain("跟随本话题默认 · p/m");
});

it("单屏助手零打扰不显示切换条；多屏助手显示胶囊切换条、属性角标且小屏不含删除按钮", () => {
  // 单屏：无胶囊切换条、无「主屏」字样
  data.desktop = {
    profiles: { hob: "hob" },
    catalog: [{ id: "hob", assistantId: "hob", kind: "primary", loginIsolation: "shared" }],
    screens: [{ id: "hob", running: true, browserRunning: true, viewers: 0, lastActiveAt: null }],
    users: { hob: [{ assistantId: "hob", place: {} }] },
    connected: true,
  };
  const singleHtml = renderToStaticMarkup(<Panel page={null} />);
  expect(singleHtml).toContain('class="now-desk"');
  expect(singleHtml).not.toContain("now-screen-tabs");
  expect(singleHtml).not.toContain("主屏");

  // 多屏（主屏 + 独立登录长期屏 + 运行中临时屏）：显示胶囊切换条，自动聚焦当前活跃独立屏，角标显示「独立登录 · 实时」，无删除按钮
  data.jobs = {
    "j-ep": { ...job("running"), id: "j-ep", title: "核查开源文档站" },
  };
  data.desktop = {
    profiles: { hob: "hob" },
    catalog: [
      { id: "hob", assistantId: "hob", kind: "primary", loginIsolation: "shared" },
      { id: "sc-demo", assistantId: "hob", kind: "named", name: "项目演示后台", loginIsolation: "isolated" },
      { id: "ep-1", assistantId: "hob", kind: "ephemeral", name: "文档核查", loginIsolation: "shared", owner: { kind: "job", jobId: "j-ep", title: "核查开源文档站" } },
    ],
    screens: [
      { id: "hob", running: true, browserRunning: true, viewers: 0, lastActiveAt: null },
      { id: "sc-demo", running: true, browserRunning: true, viewers: 0, lastActiveAt: null, isolated: true },
      { id: "ep-1", running: false, browserRunning: false, viewers: 0, lastActiveAt: null, ephemeral: true },
    ],
    users: { "sc-demo": [{ assistantId: "hob", place: {} }] },
    connected: true,
  };
  const namedActiveHtml = renderToStaticMarkup(<Panel page={null} />);
  expect(namedActiveHtml).toContain('class="now-screen-tabs"');
  expect(namedActiveHtml).toContain("主屏");
  expect(namedActiveHtml).toContain("项目演示后台");
  expect(namedActiveHtml).toContain("文档核查");
  expect(namedActiveHtml).toContain("独立登录 · 实时");
  expect(namedActiveHtml).not.toContain("删除屏幕");
  expect(namedActiveHtml).not.toContain("关闭临时屏");

  // 临时屏作为当前会话唯一活跃屏时：角标显示「临时 · 「任务名」正在用」
  data.desktop = {
    ...data.desktop,
    screens: [
      { id: "hob", running: true, browserRunning: true, viewers: 0, lastActiveAt: null },
      { id: "sc-demo", running: false, browserRunning: false, viewers: 0, lastActiveAt: null, isolated: true },
      { id: "ep-1", running: true, browserRunning: true, viewers: 0, lastActiveAt: null, ephemeral: true },
    ],
    users: { "ep-1": [{ assistantId: "hob", jobId: "j-ep", place: {} }] },
  };
  const ephemeralActiveHtml = renderToStaticMarkup(<Panel page={null} />);
  expect(ephemeralActiveHtml).toContain("临时 · 「核查开源文档站」正在用");

  // 多屏全部休眠时：保留胶囊切换条并在其下展示休眠唤醒行
  data.desktop = {
    ...data.desktop,
    screens: [],
    users: {},
    connected: true,
  };
  const multiAsleepHtml = renderToStaticMarkup(<Panel page={null} />);
  expect(multiAsleepHtml).toContain('class="now-screen-tabs"');
  expect(multiAsleepHtml).toContain('class="now-asleep-row"');
  expect(multiAsleepHtml).toContain("云桌面 · 主屏");
});

it("右栏屏幕开启「保持运行」且无任务活跃时简洁显示保持运行；有任务活跃时优先显示活跃状态", () => {
  data.desktop = {
    profiles: { hob: "hob" },
    catalog: [
      { id: "hob", assistantId: "hob", kind: "primary", loginIsolation: "shared", keepRunning: true },
    ],
    screens: [
      { id: "hob", running: true, browserRunning: true, viewers: 0, lastActiveAt: null, keepRunning: true },
    ],
    users: {},
    connected: true,
  };
  const primaryKeepHtml = renderToStaticMarkup(<Panel page={null} />);
  expect(primaryKeepHtml).toContain('class="now-live-text">保持运行</span>');
  expect(primaryKeepHtml).not.toContain('class="now-live-text">空闲</span>');

  // 独立登录长期屏开启保持运行且无任务活跃：显示「独立登录 · 保持运行」
  data.desktop = {
    profiles: { hob: "hob" },
    catalog: [
      { id: "hob", assistantId: "hob", kind: "primary", loginIsolation: "shared" },
      { id: "sc-demo01", assistantId: "hob", kind: "named", name: "项目演示后台", loginIsolation: "isolated", keepRunning: true },
    ],
    screens: [
      { id: "hob", running: false, browserRunning: false, viewers: 0, lastActiveAt: null },
      { id: "sc-demo01", running: true, browserRunning: true, viewers: 0, lastActiveAt: null, isolated: true, keepRunning: true },
    ],
    users: {},
    connected: true,
  };
  const isolatedKeepHtml = renderToStaticMarkup(<Panel page={null} />);
  expect(isolatedKeepHtml).toContain('class="now-live-text">独立登录 · 保持运行</span>');

  // 有活跃任务占用时优先显示「实时」而不覆盖活跃状态
  data.desktop = {
    ...data.desktop,
    users: { "sc-demo01": [{ assistantId: "hob", place: {} }] },
  };
  const activeTaskHtml = renderToStaticMarkup(<Panel page={null} />);
  expect(activeTaskHtml).toContain('class="now-live-text">独立登录 · 实时</span>');
});

afterEach(() => {
  setLocale("zh-CN");
});

it("单屏主屏处于休眠态时，开启「保持运行」在右栏底部入口显示「保持运行 · 已休眠」，未开启仍显示「已休眠」", () => {
  data.desktop = {
    profiles: { hob: "hob" },
    catalog: [
      { id: "hob", assistantId: "hob", kind: "primary", loginIsolation: "shared", keepRunning: true },
    ],
    screens: [
      { id: "hob", running: false, browserRunning: false, viewers: 0, lastActiveAt: null, keepRunning: true },
    ],
    users: {},
    connected: true,
  };
  const asleepKeepZh = renderToStaticMarkup(<Panel page={null} />);
  expect(asleepKeepZh).toContain("<span>云桌面</span><small>保持运行 · 已休眠</small>");

  setLocale("en");
  const asleepKeepEn = renderToStaticMarkup(<Panel page={null} />);
  expect(asleepKeepEn).toContain("<span>Cloud desktop</span><small>Keep running · Asleep</small>");
  setLocale("zh-CN");

  data.desktop = {
    profiles: { hob: "hob" },
    catalog: [
      { id: "hob", assistantId: "hob", kind: "primary", loginIsolation: "shared" },
    ],
    screens: [
      { id: "hob", running: false, browserRunning: false, viewers: 0, lastActiveAt: null, keepRunning: false },
    ],
    users: {},
    connected: true,
  };
  const asleepPlainZh = renderToStaticMarkup(<Panel page={null} />);
  expect(asleepPlainZh).toContain("<span>云桌面</span><small>已休眠</small>");
});
