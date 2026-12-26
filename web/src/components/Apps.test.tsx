import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppLogLine, AppSummary, Approval, AssistantSummary, GroupSummary } from "../../../shared/types.ts";

const state = vi.hoisted(() => ({
  assistants: [] as AssistantSummary[],
  assistantTopics: [] as { id: string; name: string }[],
  groups: [] as GroupSummary[],
  apps: [] as AppSummary[],
  appsError: null as string | null,
  appsFilter: null as string | null,
  openAppId: null as string | null,
  appLog: null as AppLogLine[] | null,
  appKey: null as { id: string; key: string; url?: string } | null,
  appsProbe: null as { ok: boolean; at: string; error?: string } | null,
}));

vi.mock("react-dom", async () => {
  const actual = await vi.importActual<typeof import("react-dom")>("react-dom");
  return { ...actual, createPortal: (node: unknown) => node };
});

vi.mock("../store.ts", () => ({
  MOCK: false,
  useApp: () => state,
  useAppSelect: <T,>(fn: (s: typeof state) => T) => fn(state),
  shallow: Object.is,
  closeApp: vi.fn(), controlApp: vi.fn(), deleteApp: vi.fn(), getAppsListScroll: () => 0, goHome: vi.fn(), openApp: vi.fn(),
  openSettingsSection: vi.fn(), probeApps: vi.fn(), loadPluginCatalog: vi.fn(), publishApp: vi.fn(),
  setAppAccess: vi.fn(), setAppAutostart: vi.fn(), setAppsFilter: vi.fn(), setAppsListScroll: vi.fn(), setNotice: vi.fn(), showAppInChat: vi.fn(), loadAppKey: vi.fn(), resetAppKey: vi.fn(),
}));
vi.mock("../sprites.tsx", () => ({ Avatar: () => <span className="avatar" /> }));
vi.mock("./SettingsParts.tsx", () => ({ SetNavHead: ({ title }: { title: string }) => <div>{title}</div> }));

import { approvalToCardRecord } from "../approval-card.ts";
import { AppCard, appsInPlace, AssistantApps, Apps, PublishDialog } from "./Apps.tsx";

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const apps: AppSummary[] = [
  { id: "notes", name: "共享笔记", summary: "几个人一起记的笔记。", assistantId: "hob", status: "stopped", since: ago(600), autostart: true, web: { access: "key" }, url: "https://notes.apps.example.com/" },
  { id: "daka", name: "每日打卡", summary: "点一下记今天。", assistantId: "hob", status: "running", since: ago(3 * 1440), autostart: true, web: { access: "public" }, url: "https://apps.example.com/daka/" },
  { id: "orders", name: "小店订单", summary: "一直接着网店推来的订单。", assistantId: "hob", status: "failed", since: ago(40), autostart: true },
  { id: "stock", name: "库存盘点", summary: "扫一件记一件。", assistantId: "hob", status: "running", since: ago(3 * 1440), autostart: true, web: { access: "private" }, unavailable: "应用端口 30149 没对外开放。" },
];
const groups: GroupSummary[] = [
  { id: "g-home", name: "运维", purpose: "", ownerId: "hob", members: ["hob", "house"], createdAt: "2026-01-01", unread: 0, busy: [] },
  { id: "g-nas", name: "备份脚本", purpose: "", ownerId: "hob", members: ["hob", "house"], createdAt: "2026-01-01", parentId: "g-home", unread: 0, busy: [] },
];
const placed: AppSummary[] = [
  ...apps,
  { id: "nas-panel", name: "状态板", summary: "", assistantId: "house", status: "running", since: ago(50), autostart: true, place: { groupId: "g-home" }, web: { access: "private" }, url: "https://apps.example.com/nas-panel/" },
  { id: "backup", name: "备份进度", summary: "", assistantId: "hob", status: "running", since: ago(30), autostart: true, place: { groupId: "g-nas" } },
  { id: "packlist", name: "打包清单", summary: "", assistantId: "hob", status: "stopped", since: ago(20), autostart: false, place: { topicId: "tp-move" } },
];

beforeEach(() => {
  // 浏览器里才有 location：测试里给一个 Hob 的源，用来判断应用能不能嵌
  vi.stubGlobal("location", { origin: "https://hob.example.com" });
  vi.stubGlobal("document", { body: {} });
  state.assistants = [{ id: "hob", name: "Hob", duty: "", primary: true, createdAt: "2026-01-01" }, { id: "house", name: "存储", duty: "", primary: false, createdAt: "2026-01-01" }] as AssistantSummary[];
  state.groups = [];
  state.assistantTopics = [];
  state.apps = apps;
  state.appsError = null;
  state.openAppId = null;
  state.appLog = null;
  state.appKey = null;
  state.appsProbe = null;
  state.appsFilter = null;
});

afterEach(() => { vi.unstubAllGlobals(); });

describe("应用", () => {
  it("列表里运行中的排前面，带网页的写地址，公开的和凭密钥的有标记", () => {
    const html = renderToStaticMarkup(<Apps narrow={false} />);
    expect(html.indexOf("每日打卡")).toBeLessThan(html.indexOf("小店订单"));
    expect(html.indexOf("小店订单")).toBeLessThan(html.indexOf("共享笔记"));
    expect(html).toContain("apps.example.com/daka");
    expect(html).toContain("公开");
    expect(html).toContain("凭密钥");
    expect(html).not.toContain("/apps/orders");
  });

  it("地址算不出来的写「地址打不开」，不放网址", () => {
    const html = renderToStaticMarkup(<Apps narrow={false} />);
    expect(html).toContain("地址无法打开");
    expect(html).not.toContain("stock.apps");
  });

  it("打开一个带网页的：有地址、谁能打开和网页本身，下面是输出", () => {
    state.openAppId = "daka";
    state.appLog = [{ at: ago(5), text: "GET / 200" }, { at: ago(1), text: "boom", err: true }];
    const html = renderToStaticMarkup(<Apps narrow={false} />);
    expect(html).toContain("访问权限");
    expect(html).toContain('src="https://apps.example.com/daka/"');
    expect(html).toContain("allow-same-origin");
    expect(html).toContain("运行了 3 天");
    expect(html).toContain("app-log-line bad");
  });

  it("地址打不开时不嵌网页，写出原因，按钮换成「地址打不开」", () => {
    state.openAppId = "stock";
    state.appLog = [];
    const html = renderToStaticMarkup(<Apps narrow={false} />);
    expect(html).not.toContain("<iframe");
    expect(html).toContain("应用端口 30149 没对外开放。");
    expect(html).toContain("地址无法打开");
    expect(html).toContain("在设置中查看配置方法");
  });

  it("探测不通时，地址好的应用也换成「地址打不开」", () => {
    state.openAppId = "daka";
    state.appLog = [];
    state.appsProbe = { ok: false, at: new Date().toISOString(), error: "连接超时" };
    const html = renderToStaticMarkup(<Apps narrow={false} />);
    expect(html).not.toContain("<iframe");
    expect(html).toContain("连接超时");
  });

  it("应用和 Hob 不在同一个站点时不嵌，改成新窗口打开", () => {
    state.apps = [...apps, { id: "far", name: "别处的应用", summary: "", assistantId: "hob", status: "running", since: ago(10), autostart: true, web: { access: "public" }, url: "https://far.other.net/" }];
    state.openAppId = "far";
    state.appLog = [];
    const html = renderToStaticMarkup(<Apps narrow={false} />);
    expect(html).not.toContain("<iframe");
    expect(html).toContain("在新窗口打开");
  });

  it("只在后台跑的没有网页，出错的写出错时间", () => {
    state.openAppId = "orders";
    state.appLog = [];
    const html = renderToStaticMarkup(<Apps narrow />);
    expect(html).not.toContain("<iframe");
    expect(html).not.toContain("访问权限");
    expect(html).toContain("出错");
    expect(html).toContain("暂无输出。");
  });

  it("对话里的卡片：带网页的有预览和地址，后台的写最近一行输出，删掉的说已删除", () => {
    state.apps = [...apps, { ...apps[2]!, id: "w2", last: { at: ago(1), text: "订单 #2141 ¥128" } }];
    expect(renderToStaticMarkup(<AppCard appId="daka" fresh={false} itemId="i1" />)).toContain("appcard-shot");
    expect(renderToStaticMarkup(<AppCard appId="w2" fresh={false} itemId="i2" />)).toContain("订单 #2141 ¥128");
    expect(renderToStaticMarkup(<AppCard appId="stock" fresh={false} itemId="i4" />)).toContain("地址无法打开");
    expect(renderToStaticMarkup(<AppCard appId="gone" fresh={false} itemId="i3" />)).toContain("应用已删除");
  });

  it("右栏「应用」页签：主对话只列 place 为空的，话题只列自己的，群列群里的（综合连话题一起）", () => {
    const ids = (list: AppSummary[]) => list.map((app) => app.id);
    expect(ids(appsInPlace(placed, { assistantId: "hob" }, groups))).toEqual(["daka", "stock", "orders", "notes"]);
    expect(ids(appsInPlace(placed, { assistantId: "hob", topicId: "tp-move" }, groups))).toEqual(["packlist"]);
    expect(ids(appsInPlace(placed, { assistantId: "house", topicId: "tp-move" }, groups))).toEqual([]);
    expect(ids(appsInPlace(placed, { assistantId: "g-home", groupId: "g-home" }, groups))).toEqual(["nas-panel", "backup"]);
    expect(ids(appsInPlace(placed, { assistantId: "g-nas", groupId: "g-nas" }, groups))).toEqual(["backup"]);
    // 右栏里群的应用每行带助手名；手动启动的有标记
    const html = renderToStaticMarkup(<AssistantApps apps={appsInPlace(placed, { assistantId: "g-home", groupId: "g-home" }, groups)} showAssistant />);
    expect(html).toContain("存储");
    expect(html).toContain("状态板");
  });

  it("应用页每行写它在哪：群名、话题名；手动启动的有标记；左栏可按群筛，选了助手连话题里的一起列", () => {
    state.apps = placed;
    state.groups = groups;
    state.assistantTopics = [{ id: "tp-move", name: "下月搬家" }];
    const html = renderToStaticMarkup(<Apps narrow={false} />);
    expect(html).toContain("运维");
    expect(html).toContain("备份脚本");
    expect(html).toContain("下月搬家");
    expect(html).toContain("手动启动");
    expect(html).not.toContain("tp-move");
    state.appsFilter = "g-home";
    const filtered = renderToStaticMarkup(<Apps narrow={false} />);
    expect(filtered).toContain("状态板");
    expect(filtered).toContain("备份进度");
    expect(filtered).not.toContain("每日打卡");
    state.appsFilter = "hob";
    const mine = renderToStaticMarkup(<Apps narrow={false} />);
    expect(mine).toContain("每日打卡");
    expect(mine).toContain("打包清单");
    expect(mine).not.toContain("状态板");
  });

  it("打开的应用有「Hob 启动时自动运行」开关，照 autostart 开或关", () => {
    state.apps = placed;
    state.openAppId = "packlist";
    state.appLog = [];
    const html = renderToStaticMarkup(<Apps narrow={false} />);
    expect(html).toContain("Hob 启动时自动运行");
    expect(html).toContain('role="switch" aria-checked="false"');
    expect(html).toContain("tog off");
    state.openAppId = "daka";
    expect(renderToStaticMarkup(<Apps narrow={false} />)).toContain('role="switch" aria-checked="true"');
  });

  it("助手资料栏里列出这个助手负责的应用", () => {
    const html = renderToStaticMarkup(<AssistantApps apps={appsInPlace(apps, { assistantId: "hob" })} />);
    expect(html).toContain("每日打卡");
    expect(html).toContain("小店订单");
  });

  it("谁能打开是三段：只有我、有密钥的人、任何人；公开的那个选在第三段，没有密钥那组", () => {
    state.openAppId = "daka";
    state.appLog = [];
    const html = renderToStaticMarkup(<Apps narrow={false} />);
    expect(html).toContain("只有我");
    expect(html).toContain("凭密钥");
    expect(html).toContain("任何人");
    expect(html).toMatch(/--seg-count:3/);
    expect(html).toMatch(/--seg-index:2/);
    expect(html).not.toContain("复制带密钥的链接");
  });

  it("有密钥的人：下面多一组，密钥默认打码、不写出密钥本身，有复制链接和换密钥两个按钮", () => {
    state.openAppId = "notes";
    state.appLog = [];
    state.appKey = { id: "notes", key: "k2Jf9QxLmZ8wY3vR7tN1bC4dE6gH0pSa", url: "https://notes.apps.example.com/?hob_key=k2Jf9QxLmZ8wY3vR7tN1bC4dE6gH0pSa" };
    const html = renderToStaticMarkup(<Apps narrow={false} />);
    expect(html).toMatch(/--seg-index:1/);
    expect(html).toContain("访问密钥");
    expect(html).toContain("复制带密钥的链接");
    expect(html).toContain("更换访问密钥");
    expect(html).toContain("•".repeat(20));
    expect(html).not.toContain("k2Jf9QxLmZ8wY3vR7tN1bC4dE6gH0pSa");
  });

  it("对话里的卡片也标出公开和凭密钥", () => {
    expect(renderToStaticMarkup(<AppCard appId="daka" fresh={false} itemId="i1" />)).toContain("公开");
    expect(renderToStaticMarkup(<AppCard appId="notes" fresh={false} itemId="i2" />)).toContain("凭密钥");
    expect(renderToStaticMarkup(<AppCard appId="stock" fresh={false} itemId="i3" />)).not.toContain("凭密钥");
  });

  it("助手做的或改过的市场应用显示「发布到市场」；原样装的不显示；已发布的显示「发布新版本」和链接", () => {
    state.appLog = [];
    state.openAppId = "daka";
    expect(renderToStaticMarkup(<Apps narrow={false} />)).toContain("发布到市场");

    state.apps = [
      ...apps,
      {
        id: "mkt-clean",
        name: "原样应用",
        summary: "",
        assistantId: "hob",
        status: "running",
        since: ago(10),
        autostart: true,
        source: { sourceId: "official", sourceName: "Hob 官方", appId: "mkt-clean", version: "1.0.0" },
      },
      {
        id: "mkt-mod",
        name: "改过应用",
        summary: "",
        assistantId: "hob",
        status: "running",
        since: ago(10),
        autostart: true,
        source: { sourceId: "official", sourceName: "Hob 官方", appId: "mkt-mod", version: "1.0.0", modified: true },
      },
      {
        id: "pub-app",
        name: "已发应用",
        summary: "",
        assistantId: "hob",
        status: "running",
        since: ago(10),
        autostart: true,
        published: { sourceId: "custom-1", sourceName: "我的源", version: "1.2.0", url: "https://github.com/u/repo/commit/abc", at: ago(5) },
      },
    ];

    state.openAppId = "mkt-clean";
    expect(renderToStaticMarkup(<Apps narrow={false} />)).not.toContain("发布到市场");

    state.openAppId = "mkt-mod";
    expect(renderToStaticMarkup(<Apps narrow={false} />)).toContain("发布到市场");

    state.openAppId = "pub-app";
    const pubHtml = renderToStaticMarkup(<Apps narrow={false} />);
    expect(pubHtml).toContain("已发布 1.2.0 到 我的源");
    expect(pubHtml).toContain("https://github.com/u/repo/commit/abc");
    expect(pubHtml).toContain("发布新版本");
  });

  it("发布弹窗只列 Git 来源，标出官方 PR 与直接推送，没有可写来源时给出 fork 提示", () => {
    const htmlOnlyOfficial = renderToStaticMarkup(
      <PublishDialog
        app={apps[0]!}
        onClose={vi.fn()}
        initialSources={[
          { id: "official", name: "Hob 官方", url: "https://github.com/FFatTiger/hob-plugins", git: true, official: true },
          { id: "json-1", name: "只读 JSON", url: "https://example.com/index.json", git: false },
        ]}
      />,
    );
    expect(htmlOnlyOfficial).toContain("官方仓库：会先 fork 到你的账号，再开 PR 等维护者审核");
    expect(htmlOnlyOfficial).toContain("先 fork 官方仓库");
    expect(htmlOnlyOfficial).not.toContain("只读 JSON");

    const htmlWithCustom = renderToStaticMarkup(
      <PublishDialog
        app={apps[0]!}
        onClose={vi.fn()}
        initialSources={[
          { id: "official", name: "Hob 官方", url: "https://github.com/FFatTiger/hob-plugins", git: true, official: true },
          { id: "mine", name: "tester/hob-plugins", subtitle: "Hob 官方", url: "https://github.com/tester/hob-plugins", git: true },
        ]}
      />,
    );
    expect(htmlWithCustom).toContain("tester/hob-plugins");
    expect(htmlWithCustom).toContain("app-publish-source-sub\">Hob 官方");
    expect(htmlWithCustom).toContain("直接推送到此仓库");
    expect(htmlWithCustom).not.toContain("暂无可写的自有来源");
  });

  it("发布确认卡渲染应用、版本、来源、文件清单、排除项、个人信息提醒和发布/取消按钮", () => {
    const approval: Approval = {
      id: "q-rel-1",
      assistantId: "hob",
      title: "确认发布「每日打卡」v1.0.0？",
      options: [{ key: "A", label: "发布" }, { key: "B", label: "取消" }],
      recommended: "A",
      status: "pending",
      source: "job",
      jobId: "t-1234",
      appRelease: {
        jobId: "t-1234",
        appId: "daka",
        appName: "每日打卡",
        version: "1.0.0",
        sourceId: "mine",
        sourceName: "我的源",
        files: [{ path: "app.json", size: 320 }, { path: "server.mjs", size: 2048 }],
        totalBytes: 2368,
        excluded: [{ category: "环境变量文件（.env*）", count: 1 }],
        warnings: [{ kind: "email", file: "server.mjs", line: 12, label: "邮箱地址（a@b.com）" }],
      },
      createdAt: ago(1),
    };
    const record = approvalToCardRecord(approval);
    const json = JSON.stringify(record);
    expect(record.card.header?.title).toContain("每日打卡");
    expect(json).toContain("app.json");
    expect(json).toContain("server.mjs");
    expect(json).toContain("环境变量文件");
    expect(json).toContain("a@b.com");
    expect(json).toContain("发布");
    expect(json).toContain("取消");
  });
});
