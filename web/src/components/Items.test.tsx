import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Approval, ApprovalQuestion, Draft, Item, JobStatus, SedimentStatus } from "../../../shared/types.ts";
import { ROUTINE_DUE_TEXT_LEGACY } from "../../../shared/routine-note.ts";

const state = vi.hoisted(() => ({
  sediment: undefined as SedimentStatus | undefined,
  status: "done" as JobStatus,
  statusReason: undefined as string | undefined,
  approvals: {} as Record<string, Approval>,
  drafts: {} as Record<string, Draft>,
  desktop: {
    screens: [] as any[],
    profiles: { hob: "hob" } as Record<string, string>,
    catalog: [
      { id: "hob", assistantId: "hob", kind: "primary", loginIsolation: "shared" },
      { id: "sc-demo", assistantId: "hob", kind: "named", name: "项目演示后台", loginIsolation: "isolated" },
    ] as any[],
    users: {} as Record<string, any[]>,
    connected: true,
  },
}));
vi.mock("../desktop-screens.ts", () => ({ useDesktopScreens: () => state.desktop }));

vi.mock("../store.ts", () => {
  const get = () => ({ assistants: [], approvals: state.approvals, drafts: state.drafts, delegations: {}, stars: [], sel: "hob", gsel: null, tsel: null, tick: 0, settings: { revision: 1, settings: { general: { avatarSeries: "flame" } } }, jobs: { "t-1": { id: "t-1", title: "测试任务", status: state.status, statusReason: state.statusReason, sediment: state.sediment, assistantId: "hob", createdAt: "2026-01-01T00:00:00Z", stats: { reads: 0, commands: 0, edits: 0 } } } });
  return {
    useApp: get,
    useAppSelect: <T,>(fn: (s: ReturnType<typeof get>) => T) => fn(get()),
    shallow: Object.is,
    getState: get,
    pendingOf: () => undefined,
    pendingKeyOf: () => null,
    photoUrl: (path: string) => path, fileUrl: (path: string) => path,
  };
});
vi.mock("./ImageGen.tsx", () => ({ ImageGenCard: ({ itemId }: { itemId: string }) => <div data-item-id={itemId}>生成的图片</div> }));
vi.mock("./Markdown.tsx", () => ({ Markdown: () => null }));

import { ItemList, visibleItems } from "./Items.tsx";

const card = () => renderToStaticMarkup(<ItemList items={[{ kind: "job", id: "item", at: "2026-01-01T00:00:00Z", jobId: "t-1" }]} />);

describe("对话卡片出处", () => {
  it.each([
    [{ status: "running" }, "沉淀技能中…"],
    [{ status: "saved", name: "x", title: "写报告", version: 1, updated: false }, "已沉淀技能「写报告」"],
    [{ status: "saved", name: "x", title: "写报告", version: 2, updated: true }, "已更新技能「写报告」· 第 2 版"],
    [{ status: "failed", reason: "失败" }, "沉淀失败"],
  ] as [SedimentStatus, string][])("显示沉淀状态 %s", (sediment, expected) => {
    state.sediment = sediment;
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    try { expect(card()).toContain(expected); }
    finally { state.sediment = undefined; vi.unstubAllGlobals(); }
  });
  it("没沉淀出东西时卡片上也写", () => {
    state.sediment = { status: "empty", reason: "不需要" };
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    try { expect(card()).toContain("没有要沉淀的"); }
    finally { state.sediment = undefined; vi.unstubAllGlobals(); }
  });
  it("状态原因放在标题下面的说明块里", () => {
    state.status = "stopped";
    state.statusReason = "你叫停了";
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    try {
      const html = card();
      expect(html).toContain("已停止");
      expect(html).toContain("你叫停了");
      expect(html).toMatch(/class="stline"[\s\S]*已停止[\s\S]*class="jnote"[\s\S]*你叫停了/);
    }
    finally { state.status = "done"; state.statusReason = undefined; vi.unstubAllGlobals(); }
  });
  it("文件、图片、生图和任务条目带各自的 item id", () => {
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    const at = "2026-01-01T00:00:00Z";
    const items: Item[] = [
      { kind: "file", id: "file-1", at, name: "报告", path: "/报告.md" },
      { kind: "file", id: "photo-1", at, name: "图片", path: "/图片.png" },
      { kind: "file", id: "audio-1", at, name: "音频", path: "/音频.mp3" },
      { kind: "file", id: "video-1", at, name: "视频", path: "/视频.mp4" },
      { kind: "image", id: "image-1", at, prompt: "图片", startedAt: at, status: "done", path: "/生成.png" },
      { kind: "job", id: "job-item-1", at, jobId: "t-1" },
    ];
    const html = renderToStaticMarkup(<ItemList items={items} />);
    for (const item of items) expect(html).toContain(`data-item-id="${item.id}"`);
    vi.unstubAllGlobals();
  });

  it("一张卡问几个问题：用卡片组件渲染，待答的默认选推荐，答过和过期保留全部题目和选项", () => {
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    const questions: ApprovalQuestion[] = [
      { title: "筛选放在哪？", why: "决定改哪个页面。", options: [{ key: "A", label: "导出对话框" }, { key: "B", label: "页面上" }], recommended: "A" },
      { title: "默认导出哪段？", options: [{ key: "A", label: "当前月" }, { key: "B", label: "最近三月" }], recommended: "A" },
    ];
    const ask = (patch: Partial<Approval>): Approval => ({
      id: "q-1", assistantId: "hob", title: "导出加筛选，几处定一下", options: [], questions,
      status: "pending", source: "router", createdAt: "2026-01-01T00:00:00Z", ...patch,
    });
    const html = (approval: Approval) => {
      state.approvals = { "q-1": approval };
      return renderToStaticMarkup(<ItemList items={[{ kind: "question", id: "qi", at: "2026-01-01T00:00:00Z", approvalId: "q-1" }]} />);
    };

    const pending = html(ask({}));
    expect(pending).toContain("hc b q");
    expect(pending).toContain("筛选放在哪？");
    expect(pending).toContain("决定改哪个页面。");
    expect(pending).toContain("自己写");
    // 每题都能自己写，卡上不另设补充框
    expect(pending).not.toContain("补充说明（可选）");
    // 推荐的那项默认选中（两题默认均选中 A）
    expect(pending.match(/class="hob-chip on"/g)).toHaveLength(2);

    const answered = html(
      ask({ status: "answered", answers: [{ key: "B" }, { text: "按季度给" }], answerText: "先按这个做" }),
    );
    expect(answered).toContain("hc-disabled");
    // 两道题的题干、说明和所有选项都还在
    expect(answered).toContain("筛选放在哪？");
    expect(answered).toContain("决定改哪个页面。");
    expect(answered).toContain("导出对话框");
    expect(answered).toContain("当前月");
    expect(answered).toContain("最近三月");
    expect(answered).toMatch(/<button[^>]*class="hob-chip on"[^>]*disabled=""[^>]*>.*?页面上<\/button>/);
    expect(answered).toContain("hc-custom-readonly");
    expect(answered).toContain("按季度给");
    expect(answered).toContain("先按这个做");
    expect(answered).not.toContain("补充说明（可选）");

    const expired = html(ask({ status: "expired" }));
    expect(expired).toContain("hc-disabled");
    expect(expired).toContain("hc-ended-tag");
    expect(expired).toContain("已结束");
    expect(expired).toContain("筛选放在哪？");
    expect(expired).toContain("导出对话框");
    expect(expired).toContain("当前月");
    expect(expired).not.toContain("hob-chip on");
    expect(expired).not.toContain("hc-btn-chosen");
    expect(expired).not.toContain("补充说明（可选）");
    state.approvals = {};
    vi.unstubAllGlobals();
  });

  it("单问题卡答完和过期后保留正文、推荐标记和全部选项，并标出选中或自己写的内容", () => {
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    const ask = (patch: Partial<Approval>): Approval => ({
      id: "q-single",
      assistantId: "hob",
      title: "清理旧构建缓存吗？",
      detail: "清理后释放 4 GB 空间。",
      options: [
        { key: "A", label: "清理" },
        { key: "B", label: "保留" },
      ],
      recommended: "A",
      status: "pending",
      source: "router",
      createdAt: "2026-01-01T00:00:00Z",
      ...patch,
    });
    const html = (approval: Approval) => {
      state.approvals = { "q-single": approval };
      return renderToStaticMarkup(<ItemList items={[{ kind: "question", id: "qs", at: "2026-01-01T00:00:00Z", approvalId: "q-single" }]} />);
    };

    const answeredB = html(ask({ status: "answered", chosen: "B" }));
    expect(answeredB).toContain("清理旧构建缓存吗？");
    expect(answeredB).toContain("清理");
    expect(answeredB).toContain("保留");
    // 推荐标记（primary_filled）照旧留在 A 上，同时 B 标出已选
    expect(answeredB).toMatch(/<button[^>]*class="hob-btn hob-btn-primary"[^>]*disabled="">清理<\/button>/);
    expect(answeredB).toMatch(/<button[^>]*class="hob-btn hc-btn-chosen"[^>]*disabled=""[^>]*>.*?保留<\/button>/);

    const answeredCustom = html(ask({ status: "answered", answerText: "先只清上周的" }));
    expect(answeredCustom).toContain("清理");
    expect(answeredCustom).toContain("保留");
    expect(answeredCustom).not.toContain("hc-btn-chosen");
    expect(answeredCustom).toContain("先只清上周的");

    const expired = html(ask({ status: "expired" }));
    expect(expired).toContain("清理旧构建缓存吗？");
    expect(expired).toContain("清理");
    expect(expired).toContain("保留");
    expect(expired).toContain("hc-ended-tag");
    expect(expired).toContain("已结束");
    expect(expired).not.toContain("hc-btn-chosen");

    const expiredRelease = html({
      ...ask({ status: "expired" }),
      title: "确认发布「记账本」v1.0.0？",
      appRelease: {
        jobId: "j-1",
        appId: "ledger",
        appName: "记账本",
        version: "1.0.0",
        sourceId: "official",
        sourceName: "官方",
        files: [{ path: "app.json", size: 120 }],
        totalBytes: 120,
        excluded: [],
        warnings: [],
        invalidReason: "文件已变动，请重新打包",
      },
    });
    expect(expiredRelease).toContain("hc-ended-tag");
    expect(expiredRelease).toContain("文件已变动，请重新打包");
    state.approvals = {};
    vi.unstubAllGlobals();
  });

  it("登录填写卡在填好、拒绝、结束以后保留说明、网站、账号和结果", () => {
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    const renderApproval = (approval: Approval) => {
      state.approvals = { [approval.id]: approval };
      return renderToStaticMarkup(<ItemList items={[{ kind: "question", id: `i-${approval.id}`, at: "2026-01-01T00:00:00Z", approvalId: approval.id }]} />);
    };

    const fillLoginBase: Approval = {
      id: "q-fill-login",
      assistantId: "hob",
      title: "在 forum.example.net 登录",
      detail: "Hob 从 密码库 取出密码直接填进登录页。",
      options: [{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }, { key: "C", label: "这个网站以后都允许" }],
      status: "pending",
      source: "router",
      createdAt: "2026-01-01T00:00:00Z",
      login: {
        site: "Example 论坛",
        reason: "查看私信",
        fillLogin: {
          host: "forum.example.net",
          state: "pending",
          candidates: [
            { provider: "vault", providerName: "密码库", id: "v1", name: "Example 论坛", username: "lin@example.com", uris: ["https://forum.example.net"] },
            { provider: "bitwarden", providerName: "Bitwarden", id: "b1", name: "Example 论坛", username: "reader@example.net", uris: ["https://forum.example.net"] },
          ],
        },
      },
    };
    const fillLoginFilled = renderApproval({
      ...fillLoginBase,
      status: "answered",
      chosen: "B",
      login: {
        ...fillLoginBase.login!,
        fillLogin: { ...fillLoginBase.login!.fillLogin!, state: "filled", chosenId: "vault:v1", result: "已登录 · 这次允许" },
      },
    });
    expect(fillLoginFilled).toContain("Hob 从 密码库 取出密码直接填进登录页。");
    expect(fillLoginFilled).toContain("forum.example.net");
    expect(fillLoginFilled).toContain("lin@example.com");
    expect(fillLoginFilled).toContain("已登录 · 这次允许");
    expect(fillLoginFilled).not.toContain("reader@example.net");
    expect(fillLoginFilled).not.toContain("qacts");
    expect(fillLoginFilled).not.toContain("不允许");
    expect(fillLoginFilled).not.toContain("我自己登录");

    const fillLoginSameUser = renderApproval({
      ...fillLoginBase,
      id: "q-fill-same-user",
      login: {
        ...fillLoginBase.login!,
        fillLogin: {
          host: "cloud.example.org",
          state: "pending",
          candidates: [
            { provider: "bitwarden", providerName: "Bitwarden", id: "bw-1", name: "云盘（个人）", username: "13800138000", uris: ["https://cloud.example.org"] },
            { provider: "bitwarden", providerName: "Bitwarden", id: "bw-1", name: "云盘（个人）", username: "13800138000", uris: ["https://cloud.example.org"] },
            { provider: "bitwarden", providerName: "Bitwarden", id: "bw-2", name: "云盘（备用）", username: "13800138000", uris: ["https://cloud.example.org"] },
          ],
        },
      },
    });
    expect(fillLoginSameUser).toContain('<span class="key">1</span>');
    expect(fillLoginSameUser).toContain('<span class="key">2</span>');
    expect(fillLoginSameUser).not.toContain('<span class="key">3</span>');
    expect(fillLoginSameUser).toContain("云盘（个人） · Bitwarden");
    expect(fillLoginSameUser).toContain("云盘（备用） · Bitwarden");

    const fillLoginExpired = renderApproval({ ...fillLoginBase, status: "expired" });
    expect(fillLoginExpired).toContain("hc-ended-tag");
    expect(fillLoginExpired).toContain("已结束");
    expect(fillLoginExpired).toContain("forum.example.net");
    expect(fillLoginExpired).toContain("lin@example.com");
    expect(fillLoginExpired).not.toContain("opt chosen");
    expect(fillLoginExpired).not.toContain("qacts");

    const entryBase: Approval = {
      id: "q-entry",
      assistantId: "hob",
      title: "在 shop.example.org 登录",
      options: [{ key: "A", label: "不登录" }, { key: "B", label: "保存并登录" }],
      status: "pending",
      source: "router",
      createdAt: "2026-01-01T00:00:00Z",
      login: {
        site: "Example 商店",
        reason: "查询订单",
        entry: {
          host: "shop.example.org",
          account: "buyer@example.org",
          providers: [{ provider: "vault", providerName: "密码库" }],
          state: "pending",
        },
      },
    };
    const entryFilled = renderApproval({
      ...entryBase,
      status: "answered",
      chosen: "B",
      login: {
        ...entryBase.login!,
        entry: { ...entryBase.login!.entry!, provider: "vault", username: "buyer@example.org", state: "filled", result: "已填好" },
      },
    });
    expect(entryFilled).toContain("密码管理器中没有此网站的账号");
    expect(entryFilled).toContain("shop.example.org");
    expect(entryFilled).toContain("buyer@example.org");
    expect(entryFilled).toContain('value="••••••"');
    expect(entryFilled).toContain("已存进密码库并填好");

    const entryRejected = renderApproval({
      ...entryBase,
      status: "answered",
      chosen: "A",
      login: { ...entryBase.login!, entry: { ...entryBase.login!.entry!, state: "rejected" } },
    });
    expect(entryRejected).toContain("shop.example.org");
    expect(entryRejected).toContain("buyer@example.org");
    expect(entryRejected).toContain("没有登录");

    const entryExpired = renderApproval({ ...entryBase, status: "expired" });
    expect(entryExpired).toContain("hc-ended-tag");
    expect(entryExpired).toContain("shop.example.org");
    expect(entryExpired).toContain("buyer@example.org");

    const newPwdRejected = renderApproval({
      id: "q-newpwd",
      assistantId: "hob",
      title: "在 account.example.org 注册账号",
      detail: "生成高强度密码并保存到 密码库。",
      options: [{ key: "A", label: "不允许" }, { key: "B", label: "生成并填写" }],
      status: "answered",
      chosen: "A",
      source: "router",
      createdAt: "2026-01-01T00:00:00Z",
      login: {
        site: "Example 账号",
        reason: "注册",
        fillNewPassword: {
          host: "account.example.org",
          pageUrl: "https://account.example.org/register",
          username: "newuser@example.org",
          mode: "register",
          provider: "vault",
          providerName: "密码库",
          length: 16,
          characters: ["lowercase", "uppercase", "numbers"],
          name: "Example",
          origin: "https://account.example.org",
          folders: ["常用"],
          state: "rejected",
        },
      },
    });
    expect(newPwdRejected).toContain("生成高强度密码并保存到 密码库。");
    expect(newPwdRejected).toContain("account.example.org");
    expect(newPwdRejected).toContain("newuser@example.org");
    expect(newPwdRejected).toContain("已拒绝");

    const loginCardExpired = renderApproval({
      id: "q-logincard",
      assistantId: "hob",
      title: "需要登录：sso.example.org",
      options: [{ key: "A", label: "已完成" }],
      status: "expired",
      source: "router",
      createdAt: "2026-01-01T00:00:00Z",
      login: { site: "sso.example.org", reason: "需要扫码登录" },
    });
    expect(loginCardExpired).toContain("qhandoff-done");
    expect(loginCardExpired).toContain("已结束");
    expect(loginCardExpired).toContain("登录 sso.example.org");
    expect(loginCardExpired).not.toContain("qhandoff-bar");
    expect(loginCardExpired).not.toContain("<button");

    state.approvals = {};
    vi.unstubAllGlobals();
  });

  it("通行密钥的卡：登录那张和填密码同一套按钮；添加通行密钥那张只有「不允许」「允许」，没有「以后都允许」和「我自己登录」；来源行写「Hob · 通行密钥」", () => {
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    const renderApproval = (approval: Approval) => {
      state.approvals = { [approval.id]: approval };
      return renderToStaticMarkup(<ItemList items={[{ kind: "question", id: `i-${approval.id}`, at: "2026-01-01T00:00:00Z", approvalId: approval.id }]} />);
    };
    const base: Approval = {
      id: "q-passkey",
      assistantId: "hob",
      title: "用通行密钥登录 photo.example.org",
      detail: "Hob 从 密码库 取出 photo.example.org 的通行密钥，批准后交给云桌面的浏览器代为验证，助手看不到。",
      options: [{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }, { key: "C", label: "这个网站以后都允许", always: true }],
      status: "pending",
      source: "router",
      createdAt: "2026-01-01T00:00:00Z",
      login: { site: "摄影社区", reason: "看约拍贴", fillLogin: { host: "photo.example.org", state: "pending", passkey: { rpIds: ["photo.example.org"] }, candidates: [{ provider: "vault", providerName: "密码库", id: "v1", name: "摄影社区", username: "linphoto", uris: ["https://photo.example.org"], hasPasskey: true }] } },
    };
    const signIn = renderApproval(base);
    expect(signIn).toContain("Hob · 通行密钥");
    expect(signIn).toContain("我自己登录");
    expect(signIn).toContain("这次允许");
    expect(signIn).toContain("这个网站以后都允许");
    const register = renderApproval({
      ...base,
      title: "在 photo.example.org 添加通行密钥",
      options: [{ key: "A", label: "不允许" }, { key: "B", label: "允许" }],
      login: { site: "摄影社区", reason: "加一个通行密钥", fillLogin: { ...base.login!.fillLogin!, passkey: { rpIds: [], register: true } } },
    });
    expect(register).toContain("不允许");
    expect(register).toContain(">允许<");
    expect(register).not.toContain("这次允许");
    expect(register).not.toContain("以后都允许");
    expect(register).not.toContain("我自己登录");
  });

  it("自己登录卡抓到登录以后多出一块：主机名、用户名、备注和存到哪；已有条目时是更新密码", () => {
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    const capture = { host: "chat.example.org", username: "lin@example.com", providers: [{ provider: "vault", providerName: "密码库" }, { provider: "bitwarden", providerName: "Bitwarden" }], state: "pending" as const };
    const approval: Approval = {
      id: "q-capture", assistantId: "hob", title: "需要登录：chat.example.org", options: [{ key: "A", label: "已登录" }],
      status: "pending", source: "router", createdAt: "2026-01-01T00:00:00Z",
      login: { site: "chat.example.org", reason: "这个网站只能用第三方账号登录", capture },
    };
    const html = (value: Approval) => {
      state.approvals = { "q-capture": value };
      return renderToStaticMarkup(<ItemList items={[{ kind: "question", id: "qi", at: "2026-01-01T00:00:00Z", approvalId: "q-capture" }]} />);
    };
    const fresh = html(approval);
    expect(fresh).toContain("检测到已在 chat.example.org 登录 lin@example.com");
    expect(fresh).toContain("备注");
    expect(fresh).toContain("存进 密码库");
    expect(fresh).toContain("不用");
    expect(fresh).toContain("存到");
    const existing = html({ ...approval, login: { ...approval.login!, capture: { ...capture, existing: { provider: "vault", providerName: "密码库", id: "v1", name: "chat.example.org", uris: ["https://chat.example.org"] } } } });
    expect(existing).toContain("更新密码");
    expect(existing).not.toContain("存进 密码库");
    state.approvals = {};
    vi.unstubAllGlobals();
  });

  it("群管理提示是按钮，旧提示和普通提示仍是文字", () => {
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    try {
      const at = "2026-01-01T00:00:00Z";
      const linked: Item = { kind: "note", id: "n1", at, icon: "info", text: "已修改群", targetGroupId: "g-1" };
      const legacy: Item = { kind: "note", id: "n2", at, icon: "info", text: "旧提示" };
      const ordinary: Item = { kind: "note", id: "n3", at, icon: "rule", text: "已修改规则" };
      const html = renderToStaticMarkup(<ItemList items={[linked, legacy, ordinary]} />);
      expect(html).toMatch(/<button class="sys-group"[^>]*>[\s\S]*?已修改群<\/button>/);
      expect(html).not.toMatch(/<button[^>]*>[^<]*旧提示/);
      expect(html).not.toMatch(/<button[^>]*>[^<]*已修改规则/);
      expect(html).toContain("旧提示");
      expect(html).toContain("已修改规则");
    } finally { vi.unstubAllGlobals(); }
  });

  it("未配模型的提示行渲染为可点击按钮", () => {
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    try {
      const at = "2026-01-01T00:00:00Z";
      const missing: Item = { kind: "note", id: "nm1", at, icon: "info", text: "尚未配置模型。请在「设置 → 服务商」中添加服务商，再到「设置 → 模型」选择模型" };
      const html = renderToStaticMarkup(<ItemList items={[missing]} />);
      expect(html).toMatch(/<button type="button" class="sys-group sys-setup"[^>]*>[\s\S]*?尚未配置模型/);
    } finally { vi.unstubAllGlobals(); }
  });

  it("定时任务到执行时间那一行：新记录按 routineId 认，老记录按文字认，检查到的内容不显示", () => {
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    try {
      const at = "2026-01-01T00:00:00Z";
      const fresh: Item = { kind: "note", id: "r1", at, icon: "routine", text: "定时任务「每日检查」开始本次运行", routineId: "r-1" };
      const legacy: Item = { kind: "note", id: "r2", at, icon: "routine", text: `定时任务「每日检查」${ROUTINE_DUE_TEXT_LEGACY}，检查到：\n问题一：登录异常` };
      const html = renderToStaticMarkup(<ItemList items={[fresh, legacy]} />);
      expect(html.match(/routine-note/g)).toHaveLength(2);
      expect(html).toContain("定时任务「每日检查」开始本次运行");
      expect(html).toContain(`定时任务「每日检查」${ROUTINE_DUE_TEXT_LEGACY}`);
      expect(html).not.toContain("问题一：登录异常");
      const other = renderToStaticMarkup(<ItemList items={[{ kind: "note", id: "r3", at, icon: "routine", text: "定时任务已停止" }]} />);
      expect(other).not.toContain("routine-note");
    } finally { vi.unstubAllGlobals(); }
  });

  it("没办成的提示点开才看原因：一行文字，原因是工具报错的原文", () => {
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    try {
      const at = "2026-01-01T00:00:00Z";
      const failed: Item = { kind: "note", id: "n4", at, icon: "info", text: "「创建任务」执行失败", detail: "备注 401 字，最多 400 字。" };
      const html = renderToStaticMarkup(<ItemList items={[failed]} />);
      expect(html).toContain('<div class="why">备注 401 字，最多 400 字。</div>');
      expect(html).not.toContain('<details>');
    } finally { vi.unstubAllGlobals(); }
  });

  it("文件条目没存 path 时不崩，仍然显示名字", () => {
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    const at = "2026-01-01T00:00:00Z";
    const legacy = { kind: "file", id: "file-no-path", at, name: "旧文件.pdf", meta: "12 KB" } as unknown as Item;
    const html = renderToStaticMarkup(<ItemList items={[legacy]} />);
    expect(html).toContain('data-item-id="file-no-path"');
    expect(html).toContain("旧文件.pdf");
    expect(html).toContain("12 KB");
    vi.unstubAllGlobals();
  });

  it("草稿卡仅在绑定了工作目录时只读展示，未绑定不渲染", () => {
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    const at = "2026-01-01T00:00:00Z";
    const base: Draft = {
      id: "d-1",
      assistantId: "hob",
      status: "pending",
      name: "前端助手",
      sprite: "page",
      duty: "负责前端开发",
      dutyLong: "负责前端开发与单测",
      routines: [],
      routinesText: "",
      askFirst: [],
      createdAt: at,
    };
    try {
      state.drafts = { "d-1": { ...base, cwd: "/workspace/hob-web" } };
      const bound = renderToStaticMarkup(<ItemList items={[{ kind: "draft", id: "di-1", at, draftId: "d-1" }]} />);
      expect(bound).toContain("工作目录");
      expect(bound).toContain("/workspace/hob-web");
      expect(bound).not.toContain("<input");

      state.drafts = { "d-1": base };
      const unbound = renderToStaticMarkup(<ItemList items={[{ kind: "draft", id: "di-2", at, draftId: "d-1" }]} />);
      expect(unbound).not.toContain("工作目录");
    } finally {
      state.drafts = {};
      vi.unstubAllGlobals();
    }
  });

  it("独立登录屏的密码、验证码与通行密钥登录卡不渲染「这个网站以后都允许」，未加载屏幕清单时也按服务端可选项隐藏；旧单屏/共享屏保持原样", () => {
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    const at = "2026-01-01T00:00:00Z";
    const origCatalog = state.desktop.catalog;
    const renderApproval = (approval: Approval) => {
      state.approvals = { [approval.id]: approval };
      return renderToStaticMarkup(<ItemList items={[{ kind: "question", id: `i-${approval.id}`, at, approvalId: approval.id }]} />);
    };
    try {
      // 模拟桌面屏幕清单尚未加载：前端必须直接依据服务端 options 隐藏 C，不能等 catalog 加载后再隐藏
      state.desktop.catalog = [];
      const isolatedPassword = renderApproval({
        id: "ap-iso-pw",
        assistantId: "hob",
        title: "在 demo.example.org 登录",
        detail: "Hob 从 密码库 取出密码直接填进登录页，助手看不到。",
        options: [{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }],
        status: "pending",
        source: "router",
        createdAt: at,
        login: {
          site: "演示后台",
          reason: "登录测试账号",
          screenId: "sc-demo",
          fillLogin: {
            host: "demo.example.org",
            state: "pending",
            candidates: [{ provider: "vault", providerName: "密码库", id: "v1", name: "演示后台", username: "demo@example.org", uris: ["https://demo.example.org"] }],
          },
        },
      });
      expect(isolatedPassword).toContain("我自己登录");
      expect(isolatedPassword).toContain("不允许");
      expect(isolatedPassword).toContain("这次允许");
      expect(isolatedPassword).toMatch(/hob-btn hob-btn-primary[^>]*>这次允许<\/button>/);
      expect(isolatedPassword).not.toContain("这个网站以后都允许");

      const isolatedPasskey = renderApproval({
        id: "ap-iso-pk",
        assistantId: "hob",
        title: "用通行密钥登录 demo.example.org",
        detail: "Hob 从 密码库 取出通行密钥代为验证。",
        options: [{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }],
        status: "pending",
        source: "router",
        createdAt: at,
        login: {
          site: "演示后台",
          reason: "通行密钥登录",
          screenId: "sc-demo",
          fillLogin: {
            host: "demo.example.org",
            state: "pending",
            passkey: { rpIds: ["demo.example.org"] },
            candidates: [{ provider: "vault", providerName: "密码库", id: "v1", name: "演示后台", username: "demo@example.org", uris: ["https://demo.example.org"], hasPasskey: true }],
          },
        },
      });
      expect(isolatedPasskey).toContain("我自己登录");
      expect(isolatedPasskey).toMatch(/hob-btn hob-btn-primary[^>]*>这次允许<\/button>/);
      expect(isolatedPasskey).not.toContain("这个网站以后都允许");

      // 恢复屏幕清单：旧挂起卡即便 options 里仍带 C，独立屏也隐藏 C 并让「这次允许」成为主按钮
      state.desktop.catalog = [
        ...origCatalog,
        { id: "ep-shared", assistantId: "hob", kind: "ephemeral", name: "文档核查", loginIsolation: "shared" },
      ];
      const legacyIsolated = renderApproval({
        id: "ap-iso-legacy",
        assistantId: "hob",
        title: "在 demo.example.org 登录",
        detail: "旧挂起卡",
        options: [{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }, { key: "C", label: "这个网站以后都允许", always: true }],
        status: "pending",
        source: "router",
        createdAt: at,
        login: {
          site: "演示后台",
          reason: "旧卡",
          screenId: "sc-demo",
          fillLogin: {
            host: "demo.example.org",
            state: "pending",
            candidates: [{ provider: "vault", providerName: "密码库", id: "v1", name: "演示后台", username: "demo@example.org", uris: ["https://demo.example.org"] }],
          },
        },
      });
      expect(legacyIsolated).toContain("项目演示后台");
      expect(legacyIsolated).toContain("独立登录");
      expect(legacyIsolated).toMatch(/hob-btn hob-btn-primary[^>]*>这次允许<\/button>/);
      expect(legacyIsolated).not.toContain("这个网站以后都允许");

      // 共享非主屏与主屏原有行为不变：继续展示「这个网站以后都允许」作为主按钮
      const sharedHtml = renderApproval({
        id: "ap-shared-pw",
        assistantId: "hob",
        title: "在 forum.example.net 登录",
        detail: "共享屏登录",
        options: [{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }, { key: "C", label: "这个网站以后都允许", always: true }],
        status: "pending",
        source: "router",
        createdAt: at,
        login: {
          site: "Example 论坛",
          reason: "查看私信",
          screenId: "ep-shared",
          fillLogin: {
            host: "forum.example.net",
            state: "pending",
            candidates: [{ provider: "vault", providerName: "密码库", id: "v2", name: "Example 论坛", username: "reader@example.net", uris: ["https://forum.example.net"] }],
          },
        },
      });
      expect(sharedHtml).toContain("临时 · 文档核查");
      expect(sharedHtml).toContain("共享登录");
      expect(sharedHtml).toContain("这个网站以后都允许");
      expect(sharedHtml).toContain("qfill-acts-multi");
      expect(sharedHtml).toMatch(/hob-btn hob-btn-primary[^>]*>这个网站以后都允许<\/button>/);
      expect(sharedHtml).not.toMatch(/hob-btn hob-btn-primary[^>]*>这次允许<\/button>/);

      // 独立屏三按钮走 2+1 网格（qfill-acts-three），同时保留候选去重、同用户名区分，以及已答/拒绝/过期状态收起按钮与屏幕标注
      const dupAccount = { provider: "bitwarden", providerName: "Bitwarden", id: "bw-1", name: "门户（主用）", username: "alex@example.org", uris: ["https://portal.example.org"] };
      const altAccount = { provider: "bitwarden", providerName: "Bitwarden", id: "bw-2", name: "门户（只读）", username: "alex@example.org", uris: ["https://portal.example.org"] };
      const isolatedMultiPending = renderApproval({
        id: "ap-iso-multi-pending",
        assistantId: "hob",
        title: "在 portal.example.org 登录",
        detail: "Hob 从 Bitwarden 取出密码，直接填进登录页，助手看不到。",
        options: [{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }],
        status: "pending",
        source: "router",
        createdAt: at,
        login: {
          site: "Example 门户",
          reason: "独立屏多账号区分",
          screenId: "sc-demo",
          fillLogin: { host: "portal.example.org", state: "pending", candidates: [dupAccount, dupAccount, altAccount] },
        },
      });
      expect(isolatedMultiPending).toContain("项目演示后台");
      expect(isolatedMultiPending).toContain("独立登录");
      expect(isolatedMultiPending).toContain('<span class="key">1</span>');
      expect(isolatedMultiPending).toContain('<span class="key">2</span>');
      expect(isolatedMultiPending).not.toContain('<span class="key">3</span>');
      expect(isolatedMultiPending).toContain("门户（主用） · Bitwarden");
      expect(isolatedMultiPending).toContain("门户（只读） · Bitwarden");
      expect(isolatedMultiPending).toContain("qfill-acts-three");
      expect(isolatedMultiPending).not.toContain("qfill-acts-multi");
      expect(isolatedMultiPending).not.toContain("这个网站以后都允许");
      expect(isolatedMultiPending).toContain("我自己登录");

      const isolatedAnswered = renderApproval({
        id: "ap-iso-answered",
        assistantId: "hob",
        title: "在 portal.example.org 登录",
        detail: "Hob 从 Bitwarden 取出密码，直接填进登录页，助手看不到。",
        options: [{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }],
        status: "answered",
        chosen: "B",
        source: "router",
        createdAt: at,
        login: {
          site: "Example 门户",
          reason: "独立屏已答",
          screenId: "sc-demo",
          fillLogin: { host: "portal.example.org", state: "filled", chosenId: "bitwarden:bw-2", result: "已登录 · 这次允许", candidates: [dupAccount, altAccount] },
        },
      });
      expect(isolatedAnswered).toContain("项目演示后台");
      expect(isolatedAnswered).toContain("独立登录");
      expect(isolatedAnswered).toContain("门户（只读） · Bitwarden");
      expect(isolatedAnswered).toContain("已登录 · 这次允许");
      expect(isolatedAnswered).not.toContain("qacts");
      expect(isolatedAnswered).not.toContain("qfill-options");
      expect(isolatedAnswered).not.toContain("门户（主用）");

      const isolatedRejected = renderApproval({
        id: "ap-iso-rejected",
        assistantId: "hob",
        title: "在 portal.example.org 登录",
        detail: "Hob 从 Bitwarden 取出密码，直接填进登录页，助手看不到。",
        options: [{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }],
        status: "answered",
        chosen: "A",
        source: "router",
        createdAt: at,
        login: {
          site: "Example 门户",
          reason: "独立屏拒绝",
          screenId: "sc-demo",
          fillLogin: { host: "portal.example.org", state: "rejected", result: "已拒绝", candidates: [dupAccount, altAccount] },
        },
      });
      expect(isolatedRejected).toContain("项目演示后台");
      expect(isolatedRejected).toContain("独立登录");
      expect(isolatedRejected).toContain("已拒绝");
      expect(isolatedRejected).not.toContain("qacts");
      expect(isolatedRejected).not.toContain("qfill-options");

      const isolatedExpired = renderApproval({
        id: "ap-iso-expired",
        assistantId: "hob",
        title: "在 portal.example.org 登录",
        detail: "Hob 从 Bitwarden 取出密码，直接填进登录页，助手看不到。",
        options: [{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }],
        status: "expired",
        source: "router",
        createdAt: at,
        login: {
          site: "Example 门户",
          reason: "独立屏过期",
          screenId: "sc-demo",
          fillLogin: { host: "portal.example.org", state: "pending", candidates: [dupAccount, altAccount] },
        },
      });
      expect(isolatedExpired).toContain("hc-ended-tag");
      expect(isolatedExpired).toContain("已结束");
      expect(isolatedExpired).toContain("项目演示后台");
      expect(isolatedExpired).toContain("独立登录");
      expect(isolatedExpired).not.toContain("qacts");
      expect(isolatedExpired).not.toContain("opt chosen");

      const isolatedSelf = renderApproval({
        id: "ap-iso-self",
        assistantId: "hob",
        title: "在 portal.example.org 登录",
        options: [{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }],
        status: "pending",
        source: "router",
        createdAt: at,
        login: {
          site: "Example 门户",
          reason: "切到自己登录",
          screenId: "sc-demo",
          fillLogin: { host: "portal.example.org", state: "self", candidates: [dupAccount] },
        },
      });
      expect(isolatedSelf).toContain("登录 portal.example.org");
      expect(isolatedSelf).toContain("qhandoff-screen");
      expect(isolatedSelf).toContain("项目演示后台 · 独立登录");
      expect(isolatedSelf).toContain("在浏览器打开");
    } finally {
      state.desktop.catalog = origCatalog;
      state.approvals = {};
      vi.unstubAllGlobals();
    }
  });

  it("在浏览器打开交接卡：覆盖待做、主屏与非主屏、做完、过期以及自己登录拼「登录 {site}」", () => {
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    const at = "2026-01-01T00:00:00Z";
    const origCatalog = state.desktop.catalog;
    state.desktop.catalog = [
      { id: "hob", assistantId: "hob", kind: "primary", loginIsolation: "shared", createdAt: at },
      { id: "sc-demo", assistantId: "hob", kind: "named", name: "项目演示后台", loginIsolation: "isolated", createdAt: at },
    ];
    try {
      state.approvals = {
        "ap-primary": {
          id: "ap-primary",
          assistantId: "hob",
          title: "需要登录：docs.example.org",
          options: [{ key: "A", label: "已登录" }],
          status: "pending",
          source: "router",
          createdAt: at,
          login: { site: "docs.example.org", reason: "查看文档", screenId: "hob" },
        },
        "ap-named": {
          id: "ap-named",
          assistantId: "hob",
          title: "需要登录：demo.example.org",
          options: [{ key: "A", label: "已登录" }],
          status: "pending",
          source: "router",
          createdAt: at,
          login: { site: "demo.example.org", reason: "登录演示后台", screenId: "sc-demo" },
        },
        "ap-handoff-pending": {
          id: "ap-handoff-pending",
          assistantId: "hob",
          title: "在浏览器打开",
          options: [{ key: "A", label: "已完成" }],
          status: "pending",
          source: "router",
          createdAt: at,
          browserHandoff: { task: "拖动滑块完成 shop.example.com 的验证", url: "https://shop.example.com/verify", screenId: "sc-demo" },
        },
        "ap-handoff-done": {
          id: "ap-handoff-done",
          assistantId: "hob",
          title: "在浏览器打开",
          options: [{ key: "A", label: "已完成" }],
          status: "answered",
          chosen: "A",
          source: "router",
          createdAt: at,
          browserHandoff: { task: "在 calendar.example.org 点「允许通知」" },
        },
        "ap-handoff-expired": {
          id: "ap-handoff-expired",
          assistantId: "hob",
          title: "在浏览器打开",
          options: [{ key: "A", label: "已完成" }],
          status: "expired",
          source: "router",
          createdAt: at,
          browserHandoff: { task: "确认 pay.example.org 付款信息" },
        },
      };
      const primaryHtml = renderToStaticMarkup(<ItemList items={[{ kind: "question", id: "q1", at, approvalId: "ap-primary" }]} />);
      expect(primaryHtml).toContain("登录 docs.example.org");
      expect(primaryHtml).toContain("在浏览器打开");
      expect(primaryHtml).not.toContain("qhandoff-screen");
      expect(primaryHtml).not.toContain("qlogin-screen");
      expect(primaryHtml).not.toContain("项目演示后台");

      const namedHtml = renderToStaticMarkup(<ItemList items={[{ kind: "question", id: "q2", at, approvalId: "ap-named" }]} />);
      expect(namedHtml).toContain("登录 demo.example.org");
      expect(namedHtml).toContain("qhandoff-screen");
      expect(namedHtml).toContain("项目演示后台 · 独立登录");
      expect(namedHtml).toContain("在浏览器打开");

      const handoffPendingHtml = renderToStaticMarkup(<ItemList items={[{ kind: "question", id: "q3", at, approvalId: "ap-handoff-pending" }]} />);
      expect(handoffPendingHtml).toContain("拖动滑块完成 shop.example.com 的验证");
      expect(handoffPendingHtml).toContain("qhandoff-screen");
      expect(handoffPendingHtml).toContain("项目演示后台 · 独立登录");
      expect(handoffPendingHtml).toContain("qhandoff-bar");
      expect(handoffPendingHtml).toContain("在浏览器打开");

      const handoffDoneHtml = renderToStaticMarkup(<ItemList items={[{ kind: "question", id: "q4", at, approvalId: "ap-handoff-done" }]} />);
      expect(handoffDoneHtml).toContain("qhandoff-done");
      expect(handoffDoneHtml).toContain("已完成");
      expect(handoffDoneHtml).toContain("在 calendar.example.org 点「允许通知」");
      expect(handoffDoneHtml).not.toContain("qhandoff-bar");

      const handoffExpiredHtml = renderToStaticMarkup(<ItemList items={[{ kind: "question", id: "q5", at, approvalId: "ap-handoff-expired" }]} />);
      expect(handoffExpiredHtml).toContain("qhandoff-done");
      expect(handoffExpiredHtml).toContain("已结束");
      expect(handoffExpiredHtml).toContain("确认 pay.example.org 付款信息");
      expect(handoffExpiredHtml).not.toContain("qhandoff-bar");
    } finally {
      state.desktop.catalog = origCatalog;
      state.approvals = {};
      vi.unstubAllGlobals();
    }
  });
});

describe("对话里只放用户要看的", () => {
  const at = "2026-01-01T00:00:00Z";
  it("记忆写入、技能沉淀和改版的老记录滤掉；删技能这类回执和其他提示行留着", () => {
    const items: Item[] = [
      { kind: "note", id: "m", at, icon: "memory", text: "记忆已更新 · 不看体育新闻" },
      { kind: "note", id: "s", at, icon: "skill", text: "已沉淀技能「周报」", path: "/x/SKILL.md" },
      { kind: "note", id: "d", at, icon: "skill", text: "已删除技能「旧周报」" },
      { kind: "note", id: "r", at, icon: "rule", text: "已记入规则 · 发邮件前先问" },
    ];
    expect(visibleItems(items).map((item) => item.id)).toEqual(["d", "r"]);
  });

  it("同一个任务续做几轮只留最新那一轮的卡，别的任务不受影响", () => {
    const items: Item[] = [
      { kind: "job", id: "a0", at, jobId: "t-a" },
      { kind: "job", id: "b0", at, jobId: "t-b" },
      { kind: "user", id: "u", at, text: "再改一下" },
      { kind: "job", id: "a1", at, jobId: "t-a", round: 1 },
      { kind: "job", id: "a2", at, jobId: "t-a", round: 2 },
    ];
    expect(visibleItems(items).map((item) => item.id)).toEqual(["b0", "u", "a2"]);
  });
});
