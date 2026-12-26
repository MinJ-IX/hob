import { EventEmitter } from "node:events";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { setLocale } from "../../shared/i18n.ts";
import "../src/i18n/en/index.ts";
import type { Approval, FillLoginCandidate } from "../../shared/types.ts";
import { answerApproval } from "../src/actions.ts";
import { DesktopToolSession } from "../src/desktop-tools.ts";
import { makeHob } from "./helpers.ts";
import { writeSecret } from "../src/secrets.ts";
import {
  applyBrowserPermissions,
  applyFedCmDecision,
  buildFedCmApprovalSpec,
  buildHttpAuthApprovalSpec,
  buildPermissionApprovalSpec,
  detectPlaywrightOutputNativeUiHints,
  formatBrowserNativeUiState,
  handleHttpAuthOnCurrentPage,
  inspectBrowserNativeUi,
  parseFedCmDialogShown,
  parseWwwAuthenticateHeader,
  prepareDesktopBrowserUi,
  readCachedScreenNativeUi,
  setBrowserUiTestHooks,
  stopBrowserUiMonitors,
  verifyFedCmDialogMatch,
} from "../src/desktop-browser-ui.ts";

class FakeCdpSession extends EventEmitter {
  readonly sent: Array<{ method: string; params: any }> = [];
  constructor(private readonly handler?: (method: string, params: any) => any) {
    super();
  }
  async send(method: string, params: any = {}): Promise<any> {
    this.sent.push({ method, params });
    return this.handler ? await this.handler(method, params) : {};
  }
  async detach(): Promise<void> {}
}

class FakePage extends EventEmitter {
  private _closed = false;
  constructor(
    private _url: string,
    private readonly _ctx: FakeContext,
    readonly cdp: FakeCdpSession,
    private readonly evalResult: any = { perms: {}, mediaDevices: { videoInputs: 0, audioInputs: 0 } },
  ) {
    super();
  }
  url(): string { return this._url; }
  setUrl(next: string): void { this._url = next; }
  isClosed(): boolean { return this._closed; }
  closeNow(): void {
    this._closed = true;
    this.emit("close");
  }
  context(): any { return this._ctx; }
  async evaluate(): Promise<any> { return this.evalResult; }
  async goto(url: string): Promise<any> {
    this._url = url;
    return { status: () => 200 };
  }
}

class FakeContext extends EventEmitter {
  readonly _pages: FakePage[] = [];
  pages(): FakePage[] { return [...this._pages]; }
  addPage(page: FakePage): void {
    this._pages.push(page);
    this.emit("page", page);
  }
  async newCDPSession(page: FakePage): Promise<FakeCdpSession> {
    return page.cdp;
  }
}

class FakeBrowser extends EventEmitter {
  closed = false;
  constructor(
    readonly browserCdp: FakeCdpSession,
    readonly ctx: FakeContext,
  ) {
    super();
  }
  contexts(): FakeContext[] { return [this.ctx]; }
  async newBrowserCDPSession(): Promise<FakeCdpSession> { return this.browserCdp; }
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.emit("disconnected");
  }
}

describe("desktop-browser-ui CDP parsing, monitor, and approvals", () => {
  afterEach(() => {
    setBrowserUiTestHooks(undefined);
    setLocale("zh-CN");
  });

  it("parses FedCm.dialogShown and WWW-Authenticate headers", () => {
    expect(parseFedCmDialogShown(null)).toBeUndefined();
    expect(parseFedCmDialogShown({ dialogId: "0", dialogType: "Unknown" })).toBeUndefined();

    const parsed = parseFedCmDialogShown({
      dialogId: "dlg-1",
      dialogType: "AccountChooser",
      title: "使用 idp.example 登录 app.example",
      subtitle: "选择账号",
      accounts: [
        { accountId: "acc-1", name: "Alice", email: "alice@example.test", loginState: "SignUp" },
        { accountId: "acc-2", name: "Bob", email: "bob@example.test" },
      ],
    });
    expect(parsed?.dialogId).toBe("dlg-1");
    expect(parsed?.accounts).toHaveLength(2);
    expect(parsed?.accounts[0].email).toBe("alice@example.test");

    expect(parseWwwAuthenticateHeader('Basic realm="Hob Eval Portal", charset="UTF-8"')).toEqual({
      scheme: "basic",
      realm: "Hob Eval Portal",
    });
    expect(parseWwwAuthenticateHeader("Digest realm=Admin")).toEqual({
      scheme: "digest",
      realm: "Admin",
    });
    expect(parseWwwAuthenticateHeader(undefined)).toEqual({ scheme: "basic" });
  });

  it("maps FedCM, permission, and HTTP auth specs cleanly with dialogId and validity window", () => {
    const oneAccount = buildFedCmApprovalSpec(
      {
        dialogId: "0",
        dialogType: "AccountChooser",
        title: "登录示例站点",
        accounts: [{ index: 0, accountId: "a1", name: "Alice", email: "alice@example.test" }],
      },
      "https://app.example.test/login",
      "完成社区登录",
      "hob",
    );
    expect(oneAccount.options).toHaveLength(2);
    expect(oneAccount.browserUi?.fedcm?.dialogId).toBe("0");
    expect(verifyFedCmDialogMatch({ dialogId: "0", dialogType: "AccountChooser", title: "", accounts: [] }, "0")).toBeUndefined();
    expect(verifyFedCmDialogMatch({ dialogId: "1", dialogType: "AccountChooser", title: "", accounts: [] }, "0")).toContain("弹窗已经换了");

    const permSpec = buildPermissionApprovalSpec(
      "https://app.example.test",
      ["notifications", "clipboard-read", "notifications"],
      "granted",
      "接收提醒",
      "https://app.example.test/dashboard",
      "hob",
    );
    expect(permSpec.browserUi?.permission?.permissions).toEqual(["notifications", "clipboard-read"]);
    expect(permSpec.options.map((o) => o.key)).toEqual(["A", "B", "C"]);
    expect(permSpec.options[2].label).toBe("我自己在云桌面处理");
    expect(permSpec.detail).toContain("失效");

    // 无候选账号的 HTTP 认证直接生成「在浏览器打开」交接卡
    const noCand = buildHttpAuthApprovalSpec(
      { url: "https://admin.example.test/panel", origin: "https://admin.example.test", scheme: "basic", realm: "Admin Area" },
      "查看监控面板",
      [],
      "hob",
    );
    expect(noCand.browserHandoff).toMatchObject({
      url: "https://admin.example.test/panel",
      screenId: "hob",
      verifyHttpAuthUrl: "https://admin.example.test/panel",
    });
    expect(noCand.browserHandoff?.task).toContain("https://admin.example.test");
    expect(noCand.options).toEqual([{ key: "A", label: "已完成" }]);

    const cand: FillLoginCandidate = {
      provider: "vault",
      providerName: "密码库",
      id: "v1",
      name: "Admin",
      username: "ops@example.test",
      uris: ["https://admin.example.test"],
    };
    const withCand = buildHttpAuthApprovalSpec(
      { url: "https://admin.example.test/panel", origin: "https://admin.example.test", scheme: "basic", realm: "Admin Area" },
      "查看监控面板",
      [cand],
    );
    expect(withCand.options[0].label).toContain("ops@example.test");
  });

  it("generates native UI hints from playwright-cli output, cached FedCM, and permission notices", () => {
    expect(detectPlaywrightOutputNativeUiHints("### Page\n- URL: https://example.test")).toBeUndefined();

    const fedcmHint = detectPlaywrightOutputNativeUiHints("### Result\nok", {
      dialogId: "0",
      dialogType: "AccountChooser",
      title: "使用 IdP 登录",
      accounts: [{ index: 0, accountId: "a1", name: "Alice", email: "alice@example.test" }],
    }, "先前授予的浏览器权限已到期释放");
    expect(fedcmHint).toContain("[Hob 浏览器原生界面提示]");
    expect(fedcmHint).toContain("request_fedcm");
    expect(fedcmHint).toContain("先前授予的浏览器权限已到期释放");
    expect(fedcmHint).not.toContain("不要绕过用户确认");

    expect(detectPlaywrightOutputNativeUiHints("Error: net::ERR_INVALID_AUTH_CREDENTIALS")).toContain("request_http_auth");
    expect(detectPlaywrightOutputNativeUiHints('page.waitForEvent: Timeout 3000ms exceeded while waiting for event "download"')).toContain("downloads/");
    expect(detectPlaywrightOutputNativeUiHints("Intercepted by Page.setInterceptFileChooserDialog()")).toContain("showOpenFilePicker");
    expect(detectPlaywrightOutputNativeUiHints("ENOENT: stat '/tmp/hob-eval-432/sample.txt'")).toContain("browser 工具");
  });

  it("formats inspect snapshot text clearly", () => {
    const text = formatBrowserNativeUiState({
      pageUrl: "http://localhost:18432/permissions",
      origin: "http://localhost:18432",
      permissions: { notifications: "prompt", "clipboard-read": "granted" },
      mediaDevices: { videoInputs: 0, audioInputs: 0 },
      permissionNotice: "先前授予的浏览器权限已到期释放",
      passkeyHint: "请通过 login 预挂认证器",
    });
    expect(text).toContain("当前无正在等待的 FedCM 对话框");
    expect(text).toContain("权限状态变动");
    expect(text).toContain("notifications=prompt");
    expect(text).toContain("摄像头=0，麦克风=0");
  });

  it("deduplicates concurrent Browser.setPermission connections on the same screen (single-flight)", async () => {
    let connectCalls = 0;
    const browserCdp = new FakeCdpSession();
    const ctx = new FakeContext();
    const fakeBrowser = new FakeBrowser(browserCdp, ctx);

    setBrowserUiTestHooks({
      connector: async () => {
        connectCalls += 1;
        await new Promise((r) => setTimeout(r, 40));
        return fakeBrowser as any;
      },
    });

    const fakeRuntime = {} as any;
    try {
      const [r1, r2] = await Promise.all([
        applyBrowserPermissions(fakeRuntime, "hob", "hob", "http://localhost:18432", ["notifications"], "granted"),
        applyBrowserPermissions(fakeRuntime, "hob", "hob", "http://localhost:18432", ["clipboard-read"], "granted"),
      ]);
      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);
      expect(connectCalls).toBe(1);
      expect(browserCdp.sent.filter((s) => s.method === "Browser.setPermission")).toHaveLength(2);
      expect(ctx.listenerCount("dialog")).toBeGreaterThan(0);
    } finally {
      stopBrowserUiMonitors(fakeRuntime);
    }
  });

  it("guards Chrome 159 FedCm.enable during unopened modal popup and retries after popup closes", async () => {
    let popupOpen = true;
    const browserCdp = new FakeCdpSession((method, params) => {
      if (method === "Target.getTargets") {
        return {
          targetInfos: popupOpen
            ? [
                { targetId: "t-rp", type: "page", url: "http://localhost:18432/fedcm" },
                { targetId: "t-idp", type: "page", url: "http://localhost:18433/fedcm/idp-login" },
              ]
            : [{ targetId: "t-rp", type: "page", url: "http://localhost:18432/fedcm" }],
        };
      }
      if (method === "Browser.getWindowForTarget") {
        return { windowId: params.targetId === "t-rp" ? 100 : 200 };
      }
      return {};
    });

    const ctx = new FakeContext();
    const rpCdp = new FakeCdpSession();
    const idpCdp = new FakeCdpSession();
    const rpPage = new FakePage("http://localhost:18432/fedcm", ctx, rpCdp);
    const idpPage = new FakePage("http://localhost:18433/fedcm/idp-login", ctx, idpCdp);
    ctx._pages.push(rpPage, idpPage);
    const fakeBrowser = new FakeBrowser(browserCdp, ctx);

    setBrowserUiTestHooks({ connector: async () => fakeBrowser as any });
    const fakeRuntime = {
      desktop: { view: () => ({ enabled: false }) },
      plugins: { credentialProviders: () => [] },
    } as any;

    try {
      await inspectBrowserNativeUi(fakeRuntime, "hob", "hob");
      // 弹窗打开期间未调用 FedCm.enable（避免 Chrome 159 崩溃）
      expect(rpCdp.sent.some((s) => s.method === "FedCm.enable")).toBe(false);

      // 弹窗关闭后自动重试启用 FedCm.enable，并缓存后续 dialogShown 事件
      popupOpen = false;
      idpPage.closeNow();
      await new Promise((r) => setTimeout(r, 30));
      expect(rpCdp.sent.some((s) => s.method === "FedCm.enable")).toBe(true);

      rpCdp.emit("FedCm.dialogShown", {
        dialogId: "dlg-7",
        dialogType: "AccountChooser",
        title: "登录 localhost",
        accounts: [{ accountId: "a1", name: "Alice", email: "alice@eval.test" }],
      });
      expect(readCachedScreenNativeUi(fakeRuntime, "hob").fedcm?.dialogId).toBe("dlg-7");

      // dialogId 不一致时拒绝选号
      const bad = await applyFedCmDecision(fakeRuntime, "hob", "hob", {
        action: "select",
        accountId: "a1",
        expectedDialogId: "dlg-old",
      });
      expect(bad.ok).toBe(false);
      expect(rpCdp.sent.some((s) => s.method === "FedCm.selectAccount")).toBe(false);

      // dialogId 一致时正常选号
      const good = await applyFedCmDecision(fakeRuntime, "hob", "hob", {
        action: "select",
        accountId: "a1",
        expectedDialogId: "dlg-7",
      });
      expect(good.ok).toBe(true);
      expect(rpCdp.sent.some((s) => s.method === "FedCm.selectAccount")).toBe(true);
    } finally {
      stopBrowserUiMonitors(fakeRuntime);
    }
  });

  it("surfaces permission lost notice when permission hold expires or browser disconnects", async () => {
    const browserCdp = new FakeCdpSession();
    const ctx = new FakeContext();
    const fakeBrowser = new FakeBrowser(browserCdp, ctx);
    setBrowserUiTestHooks({ connector: async () => fakeBrowser as any, permissionHoldMs: 50 });

    const fakeRuntime = {} as any;
    try {
      const granted = await applyBrowserPermissions(fakeRuntime, "hob", "hob", "http://localhost:18432", ["notifications"], "granted");
      expect(granted.ok).toBe(true);
      await new Promise((r) => setTimeout(r, 90));
      const cached = readCachedScreenNativeUi(fakeRuntime, "hob");
      expect(cached.permissionNotice).toContain("已到期释放");
      expect(cached.permissionNotice).toContain("http://localhost:18432");
      // 通知只消费一次
      expect(readCachedScreenNativeUi(fakeRuntime, "hob").permissionNotice).toBeUndefined();
    } finally {
      stopBrowserUiMonitors(fakeRuntime);
    }
  });

  it("captures HTTP 401 passively without navigating user tab and verifies completion after takeover", async () => {
    const browserCdp = new FakeCdpSession();
    const ctx = new FakeContext();
    const pageCdp = new FakeCdpSession();
    const page = new FakePage("http://localhost:18432/home", ctx, pageCdp, 200);
    let gotoCalled = false;
    page.goto = async () => { gotoCalled = true; return { status: () => 200 }; };
    ctx._pages.push(page);
    const fakeBrowser = new FakeBrowser(browserCdp, ctx);
    setBrowserUiTestHooks({ connector: async () => fakeBrowser as any });

    const fakeRuntime = {
      desktop: { view: () => ({ enabled: false }) },
      plugins: { hasCredentialProvider: () => false, credentialProviders: () => [] },
    } as any;

    try {
      // 未触发 401 时调用 request_http_auth：拒绝且绝不调用 page.goto 导走标签页
      const no401 = await prepareDesktopBrowserUi(fakeRuntime, "hob", "hob", {
        action: "request_http_auth",
        reason: "访问后台",
      });
      expect(no401.kind).toBe("failed");
      expect(gotoCalled).toBe(false);

      // 浏览器收到 401 响应头后被动捕获，仍不调用 page.goto
      pageCdp.emit("Network.responseReceived", {
        type: "Document",
        response: {
          status: 401,
          url: "http://localhost:18432/basic-auth",
          headers: { "WWW-Authenticate": 'Basic realm="Hob Eval Portal"' },
        },
      });
      const prep = await prepareDesktopBrowserUi(fakeRuntime, "hob", "hob", {
        action: "request_http_auth",
        reason: "访问后台",
      });
      expect(prep.kind).toBe("approval");
      expect(gotoCalled).toBe(false);
      if (prep.kind === "approval") {
        expect(prep.spec.browserUi?.httpAuth?.realm).toBe("Hob Eval Portal");
        expect(prep.spec.browserHandoff?.verifyHttpAuthUrl).toBe("http://localhost:18432/basic-auth");
      }

      // 页面仍处于 401 状态时，核实返回失败
      const still401 = await handleHttpAuthOnCurrentPage(fakeRuntime, "hob", "http://localhost:18432/basic-auth");
      expect(still401.ok).toBe(false);

      // 用户在云桌面完成认证（收到 200 响应）后，核实返回成功
      page.setUrl("http://localhost:18432/basic-auth");
      pageCdp.emit("Network.responseReceived", {
        type: "Document",
        response: { status: 200, url: "http://localhost:18432/basic-auth", headers: {} },
      });
      const verified = await handleHttpAuthOnCurrentPage(fakeRuntime, "hob", "http://localhost:18432/basic-auth");
      expect(verified).toEqual({ ok: true, url: "http://localhost:18432/basic-auth", status: 200 });
    } finally {
      stopBrowserUiMonitors(fakeRuntime);
    }
  });

  it("handles permission rejection, 0-account FedCM keep-open, and job-stopped pre-check in answerApproval", async () => {
    const saved = new Map<string, Approval>();
    const routed: string[] = [];

    const permApproval: Approval = {
      id: "q-perm-1",
      assistantId: "hob",
      title: "允许网站权限：http://localhost:18432",
      detail: "请求通知权限",
      options: [{ key: "A", label: "允许（通知）" }, { key: "B", label: "不修改权限" }],
      status: "pending",
      source: "router",
      browserUi: {
        kind: "permission",
        screenId: "hob",
        origin: "http://localhost:18432",
        reason: "测试通知",
        permission: { permissions: ["notifications"], setting: "granted" },
        state: "pending",
      },
      createdAt: new Date().toISOString(),
    };
    const zeroSpec = buildFedCmApprovalSpec(
      { dialogId: "dlg-empty", dialogType: "AccountChooser", title: "登录示例站点", accounts: [] },
      "https://app.example.test/login",
      "完成登录",
      "hob",
    );
    const emptyFedcmApproval: Approval = {
      id: "q-fedcm-empty",
      assistantId: "hob",
      title: zeroSpec.title,
      detail: zeroSpec.detail,
      options: zeroSpec.options,
      status: "pending",
      source: "router",
      browserUi: zeroSpec.browserUi,
      createdAt: new Date().toISOString(),
    };
    saved.set(permApproval.id, permApproval);
    saved.set(emptyFedcmApproval.id, emptyFedcmApproval);

    let connectorCalled = false;
    setBrowserUiTestHooks({
      connector: async () => {
        connectorCalled = true;
        throw new Error("should not connect");
      },
    });

    const fakeRuntime = {
      store: {
        approval: (id: string) => saved.get(id),
        saveApproval: (ap: Approval) => { saved.set(ap.id, ap); },
        delegations: () => [],
      },
      bus: { emit: () => {} },
      desktopScreens: {
        resolve: (id: string) => (id === "hob" ? { id: "hob", assistantId: "hob", kind: "primary" } : undefined),
        setSessionScreen: () => {},
      },
      router: {
        sessionDesktop: () => undefined,
        answerEvent: async (_aid: string, text: string) => { routed.push(text); },
      },
      jobs: {},
    } as any;

    const r1 = await answerApproval(fakeRuntime, "q-perm-1", { key: "B" });
    expect(r1.status).toBe(200);
    expect(saved.get("q-perm-1")?.browserUi?.state).toBe("rejected");
    expect(routed.at(-1)).toContain("没有批准修改");

    // 0 账号 FedCM 选「保持打开」：不关弹窗、不立即回模型，原地切换成「在浏览器打开」交接卡
    const routedBeforeSelf = routed.length;
    const r2 = await answerApproval(fakeRuntime, "q-fedcm-empty", { key: "B" });
    expect(r2.status).toBe(200);
    expect(connectorCalled).toBe(false);
    expect(saved.get("q-fedcm-empty")?.status).toBe("pending");
    expect(saved.get("q-fedcm-empty")?.browserUi?.state).toBe("self");
    expect(saved.get("q-fedcm-empty")?.browserHandoff?.task).toContain("https://app.example.test");
    expect(routed.length).toBe(routedBeforeSelf);

    // 用户在云桌面处理完点顶栏「完成」（key: "A"）后才答复并唤醒助手
    const r2Done = await answerApproval(fakeRuntime, "q-fedcm-empty", { key: "A" });
    expect(r2Done.status).toBe(200);
    expect(saved.get("q-fedcm-empty")?.status).toBe("answered");
    expect(routed.at(-1)).toContain("用户已在云桌面浏览器完成");

    // 权限批准卡选「我自己在云桌面处理」（key: "C"）：原地切换成交接卡，点「完成」后唤醒助手
    const permSelfSpec = buildPermissionApprovalSpec("https://app.example.test", ["notifications"], "granted", "开启通知", "https://app.example.test/settings", "hob");
    const permSelfApproval: Approval = {
      id: "q-perm-self",
      assistantId: "hob",
      title: permSelfSpec.title,
      detail: permSelfSpec.detail,
      options: permSelfSpec.options,
      status: "pending",
      source: "router",
      browserUi: permSelfSpec.browserUi,
      createdAt: new Date().toISOString(),
    };
    saved.set(permSelfApproval.id, permSelfApproval);
    const routedBeforePermSelf = routed.length;
    const rPermSelf = await answerApproval(fakeRuntime, "q-perm-self", { key: "C" });
    expect(rPermSelf.status).toBe(200);
    expect(saved.get("q-perm-self")?.status).toBe("pending");
    expect(saved.get("q-perm-self")?.browserHandoff).toMatchObject({
      url: "https://app.example.test/settings",
      screenId: "hob",
    });
    expect(routed.length).toBe(routedBeforePermSelf);
    const rPermSelfDone = await answerApproval(fakeRuntime, "q-perm-self", { key: "A" });
    expect(rPermSelfDone.status).toBe(200);
    expect(saved.get("q-perm-self")?.status).toBe("answered");
    expect(routed.at(-1)).toContain("用户已在云桌面浏览器完成");

    // 任务已停止时在副作用之前截断返回 409
    let expiredId: string | undefined;
    const jobApproval: Approval = { ...permApproval, id: "q-job-stopped", source: "job", jobId: "job-1" };
    saved.set(jobApproval.id, jobApproval);
    const jobRuntime = {
      ...fakeRuntime,
      jobs: {
        isStoppingOrEnded: (() => { let n = 0; return () => (++n >= 3); })(),
        beginApprovalAnswer: () => () => {},
        expireApproval: (id: string) => { expiredId = id; },
      },
    } as any;
    const r3 = await answerApproval(jobRuntime, jobApproval.id, { key: "A" });
    expect(r3.status).toBe(409);
    expect(connectorCalled).toBe(false);
    expect(expiredId).toBe(jobApproval.id);
  });

  it("supports assistant-initiated generic browser handoff and wakes assistant on Done", async () => {
    const saved = new Map<string, Approval>();
    const routed: string[] = [];
    const syncedScreens: string[] = [];
    const fakeRuntime = {
      store: {
        approval: (id: string) => saved.get(id),
        saveApproval: (ap: Approval) => { saved.set(ap.id, ap); },
        delegations: () => [],
      },
      bus: { emit: () => {} },
      desktopScreens: {
        resolve: (id: string) => {
          if (id === "hob") return { id: "hob", assistantId: "hob", kind: "primary" };
          if (id === "sc-pay") return { id: "sc-pay", assistantId: "hob", kind: "named", name: "付款屏" };
          return undefined;
        },
        setSessionScreen: (_key: string, id: string) => { syncedScreens.push(id); },
      },
      router: {
        sessionDesktop: () => undefined,
        answerEvent: async (_aid: string, text: string) => { routed.push(text); },
      },
      jobs: {},
    } as any;

    // 非法协议拒绝
    const badUrl = await prepareDesktopBrowserUi(fakeRuntime, "hob", "hob", {
      action: "handoff",
      task: "确认付款页",
      url: "javascript:alert(1)",
    });
    expect(badUrl.kind).toBe("failed");

    // 合法通用交接：带任务句、网址和非主屏
    const prepared = await prepareDesktopBrowserUi(fakeRuntime, "hob", "hob", {
      action: "handoff",
      task: "拖动滑块完成 shop.example.com 的验证",
      url: "https://shop.example.com/verify",
      screen: "sc-pay",
    });
    expect(prepared.kind).toBe("approval");
    if (prepared.kind !== "approval") return;
    expect(prepared.spec.browserHandoff).toEqual({
      task: "拖动滑块完成 shop.example.com 的验证",
      url: "https://shop.example.com/verify",
      screenId: "sc-pay",
    });
    expect(prepared.spec.options).toEqual([{ key: "A", label: "已完成" }]);

    const approval: Approval = {
      id: "q-handoff-1",
      assistantId: "hob",
      title: prepared.spec.title,
      detail: prepared.spec.detail,
      options: prepared.spec.options,
      recommended: prepared.spec.recommended,
      status: "pending",
      source: "router",
      browserHandoff: prepared.spec.browserHandoff,
      createdAt: new Date().toISOString(),
    };
    saved.set(approval.id, approval);

    // 用户在云桌面顶栏点「完成」
    const res = await answerApproval(fakeRuntime, approval.id, { key: "A" });
    expect(res.status).toBe(200);
    expect(saved.get(approval.id)?.status).toBe("answered");
    expect(syncedScreens).toEqual(["sc-pay"]);
    expect(routed.at(-1)).toBe("用户已在云桌面浏览器完成：拖动滑块完成 shop.example.com 的验证。请检查当前页面状态并继续。");
  });

  it("translates approval card title, options, detail, and result in English locale", async () => {
    setLocale("en");
    const permSpec = buildPermissionApprovalSpec("https://app.example.test", ["notifications", "geolocation"], "granted", "Enable alerts");
    expect(permSpec.title).toBe("Allow site permissions: https://app.example.test");
    expect(permSpec.options[0].label).toContain("Allow (Notifications (notifications), Location (geolocation))");
    expect(permSpec.options[1].label).toBe("Keep unchanged");
    expect(permSpec.options[2].label).toBe("I'll handle it on cloud desktop");
    expect(permSpec.detail).toContain("This grant lasts for about");

    const httpSpec = buildHttpAuthApprovalSpec({ url: "https://app.example.test/admin", origin: "https://app.example.test", scheme: "basic", realm: "Admin" }, "Open admin panel", []);
    expect(httpSpec.title).toBe("Open in browser");
    expect(httpSpec.browserHandoff?.task).toBe("Enter HTTP auth username and password for https://app.example.test (Admin)");
    expect(httpSpec.options).toEqual([{ key: "A", label: "Done" }]);

    const fedcmSpec = buildFedCmApprovalSpec({ dialogId: "d1", dialogType: "ConfirmIdpLogin", title: "Sign in", accounts: [] }, "https://app.example.test", "Continue sign-in");
    expect(fedcmSpec.title).toBe("Confirm federated sign-in: https://app.example.test");
    expect(fedcmSpec.options[0].label).toBe("Continue to sign-in page");
  });

  it("closes ScreenBrowserMonitor on desktop-control takeover and surfaces permission loss", async () => {
    const listeners = new Set<(event: any) => void>();
    const fakeRuntime = {
      bus: {
        subscribe: (fn: (event: any) => void) => {
          listeners.add(fn);
          return () => { listeners.delete(fn); };
        },
      },
      desktop: { view: () => ({ enabled: false }) },
      plugins: { credentialProviders: () => [] },
    } as any;

    const grantedBrowser = new FakeBrowser(new FakeCdpSession(), new FakeContext());
    const otherBrowser = new FakeBrowser(new FakeCdpSession(), new FakeContext());
    setBrowserUiTestHooks({
      connector: async (_rt, screenId) => (screenId === "hob" ? grantedBrowser : otherBrowser) as any,
      permissionHoldMs: 60_000,
    });

    try {
      const granted = await applyBrowserPermissions(fakeRuntime, "hob", "hob", "http://localhost:18432", ["notifications"], "granted");
      expect(granted.ok).toBe(true);
      await inspectBrowserNativeUi(fakeRuntime, "hob", "sc-other");
      expect(listeners.size).toBe(2);

      // 非接管事件和别的屏幕的接管不会关闭当前监控
      for (const fn of [...listeners]) {
        fn({ type: "desktop-control", screen: "hob", taken: false });
        fn({ type: "desktop-control", screen: "sc-third", taken: true });
      }
      expect(grantedBrowser.closed).toBe(false);
      expect(otherBrowser.closed).toBe(false);

      // 当前屏幕被接管：立即关闭 CDP 连接、退订事件、并记录权限失效提示
      for (const fn of [...listeners]) fn({ type: "desktop-control", screen: "hob", taken: true });
      expect(grantedBrowser.closed).toBe(true);
      expect(otherBrowser.closed).toBe(false);
      expect(listeners.size).toBe(1);
      const notice = readCachedScreenNativeUi(fakeRuntime, "hob").permissionNotice;
      expect(notice).toContain("已断开");
      expect(notice).toContain("http://localhost:18432");

      // 无权限授予的屏幕接管：静默断开，不产生权限失效提示
      for (const fn of [...listeners]) fn({ type: "desktop-control", screen: "sc-other", taken: true });
      expect(otherBrowser.closed).toBe(true);
      expect(listeners.size).toBe(0);
      expect(readCachedScreenNativeUi(fakeRuntime, "sc-other").permissionNotice).toBeUndefined();
    } finally {
      stopBrowserUiMonitors(fakeRuntime);
    }
  });

  it("releases idle monitor and disconnects BrowserRelay on handoff without dropping granted monitors", async () => {
    const remote = createServer((req, res) => {
      if (req.url === "/api/health") {
        res.writeHead(200, { "content-type": "application/json" }).end("{}");
        return;
      }
      if (req.url === "/api/screens/hob/browser/start") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ cdp: "/cdp/hob" }));
        return;
      }
      res.writeHead(404).end();
    });
    const remoteWss = new WebSocketServer({ server: remote, path: "/cdp/hob" });
    remoteWss.on("connection", (socket) => socket.on("message", (d, b) => socket.send(d, { binary: b })));
    remote.listen(0, "127.0.0.1");
    await once(remote, "listening");

    const hob = makeHob();
    const session = new DesktopToolSession(hob.runtime, "hob", false, "检查页面");
    const idleBrowser = new FakeBrowser(new FakeCdpSession(), new FakeContext());
    const grantedBrowser = new FakeBrowser(new FakeCdpSession(), new FakeContext());
    setBrowserUiTestHooks({
      connector: async (_rt, screenId) => (screenId === "hob" ? idleBrowser : grantedBrowser) as any,
      permissionHoldMs: 60_000,
    });

    try {
      const port = (remote.address() as AddressInfo).port;
      hob.runtime.settings.setDesktop(hob.runtime.settings.get().revision, { url: `http://127.0.0.1:${port}`, enabled: true });
      writeSecret(hob.home, "desktop:token", "cloud-token");
      const env = await session.preparePlaywrightCli();
      const ws = new WebSocket(env.PLAYWRIGHT_MCP_CDP_ENDPOINT, {
        headers: { Authorization: env.PLAYWRIGHT_MCP_CDP_HEADERS.slice("Authorization: ".length) },
      });
      await once(ws, "open");
      const wsClosed = once(ws, "close");

      await inspectBrowserNativeUi(hob.runtime, "hob", "hob");
      const granted = await applyBrowserPermissions(hob.runtime, "hob", "sc-granted", "http://localhost:18432", ["notifications"], "granted");
      expect(granted.ok).toBe(true);

      // 参数校验失败不释放监控也不截断连接
      const bad = await prepareDesktopBrowserUi(hob.runtime, "hob", "hob", { action: "handoff", task: "验证", url: "javascript:alert(1)" });
      expect(bad.kind).toBe("failed");
      expect(idleBrowser.closed).toBe(false);

      // 合法交接：释放空闲监控并断开 BrowserRelay（不伪造接管状态），保留有活动权限授予的监控
      const handoff = await prepareDesktopBrowserUi(hob.runtime, "hob", "hob", { action: "handoff", task: "完成人机验证" });
      expect(handoff.kind).toBe("approval");
      expect(idleBrowser.closed).toBe(true);
      expect(grantedBrowser.closed).toBe(false);
      await wsClosed;
      expect(hob.runtime.desktopControl.state("", "hob").taken).toBe(false);

      // 目标屏幕本身持有活动权限授予时，handoff 不会关闭该监控
      const sameScreenGranted = await prepareDesktopBrowserUi(hob.runtime, "hob", "sc-granted", { action: "handoff", task: "确认结果" });
      expect(sameScreenGranted.kind).toBe("approval");
      expect(grantedBrowser.closed).toBe(false);
    } finally {
      stopBrowserUiMonitors(hob.runtime);
      await session.dispose();
      hob.close();
      remoteWss.close();
      remote.close();
    }
  });

  it("auto-closes idle ScreenBrowserMonitor when no permissions are granted, and keeps granted monitors alive", async () => {
    const idleBrowser = new FakeBrowser(new FakeCdpSession(), new FakeContext());
    const grantedBrowser = new FakeBrowser(new FakeCdpSession(), new FakeContext());
    setBrowserUiTestHooks({
      connector: async (_rt, screenId) => (screenId === "hob" ? idleBrowser : grantedBrowser) as any,
      idleMonitorMs: 40,
      permissionHoldMs: 5_000,
    });
    const fakeRuntime = {
      desktop: { view: () => ({ enabled: false }) },
      plugins: { credentialProviders: () => [] },
    } as any;
    try {
      await inspectBrowserNativeUi(fakeRuntime, "hob", "hob");
      await applyBrowserPermissions(fakeRuntime, "hob", "sc-granted", "http://localhost:18432", ["notifications"], "granted");
      expect(idleBrowser.closed).toBe(false);
      expect(grantedBrowser.closed).toBe(false);
      await new Promise((r) => setTimeout(r, 90));
      expect(idleBrowser.closed).toBe(true);
      expect(grantedBrowser.closed).toBe(false);
    } finally {
      stopBrowserUiMonitors(fakeRuntime);
    }
  });

  it("keeps ScreenBrowserMonitor alive past short idle while FedCM or HTTP 401 is pending, then closes after cleared", async () => {
    const fedcmCdp = new FakeCdpSession();
    const fedcmCtx = new FakeContext();
    const fedcmPage = new FakePage("https://app.example.com/login", fedcmCtx, fedcmCdp);
    fedcmCtx.addPage(fedcmPage);
    const fedcmBrowser = new FakeBrowser(new FakeCdpSession(), fedcmCtx);

    const authCdp = new FakeCdpSession();
    const authCtx = new FakeContext();
    const authPage = new FakePage("https://protected.example.com/admin", authCtx, authCdp);
    authCtx.addPage(authPage);
    const authBrowser = new FakeBrowser(new FakeCdpSession(), authCtx);

    setBrowserUiTestHooks({
      connector: async (_rt, screenId) => (screenId === "sc-fedcm" ? fedcmBrowser : authBrowser) as any,
      idleMonitorMs: 40,
      permissionHoldMs: 5_000,
    });
    const fakeRuntime = {
      desktop: { view: () => ({ enabled: false }) },
      plugins: { credentialProviders: () => [] },
    } as any;

    try {
      await inspectBrowserNativeUi(fakeRuntime, "hob", "sc-fedcm");
      fedcmCdp.emit("FedCm.dialogShown", {
        dialogId: "dlg-idle-1",
        dialogType: "AccountChooser",
        title: "Sign in",
        accounts: [{ accountId: "acc-1", email: "user@example.com", name: "User" }],
      });
      await inspectBrowserNativeUi(fakeRuntime, "hob", "sc-auth");
      authCdp.emit("Network.responseReceived", {
        type: "Document",
        response: {
          status: 401,
          url: "https://protected.example.com/admin",
          headers: { "WWW-Authenticate": 'Basic realm="Admin"' },
        },
      });

      // 超过短空闲（40ms）但仍有待处理的 FedCM / HTTP 401：保持存活
      await new Promise((r) => setTimeout(r, 90));
      expect(fedcmBrowser.closed).toBe(false);
      expect(authBrowser.closed).toBe(false);

      // 弹窗关闭与 200 响应清除状态后，切回短空闲并自动关闭
      fedcmCdp.emit("FedCm.dialogClosed", { dialogId: "dlg-idle-1" });
      authCdp.emit("Network.responseReceived", {
        type: "Document",
        response: { status: 200, url: "https://protected.example.com/admin", headers: {} },
      });
      await new Promise((r) => setTimeout(r, 90));
      expect(fedcmBrowser.closed).toBe(true);
      expect(authBrowser.closed).toBe(true);
    } finally {
      stopBrowserUiMonitors(fakeRuntime);
    }
  });

  it("disables intrusive browser bubbles and prompts in desktop/chromium-policies.json", () => {
    const policyPath = resolve(import.meta.dirname, "../../desktop/chromium-policies.json");
    const policy = JSON.parse(readFileSync(policyPath, "utf8")) as Record<string, unknown>;
    expect(policy.PasswordLeakDetectionEnabled).toBe(false);
    expect(policy.PasswordManagerEnabled).toBe(false);
    expect(policy.AutofillSettings).toEqual([{ url_pattern: "*", blocked_types: ["all"] }]);
    expect(policy.BrowserSignin).toBe(0);
    expect(policy.SyncDisabled).toBe(true);
    expect(policy.PromotionsEnabled).toBe(false);
    expect(policy.FeedbackSurveysEnabled).toBe(false);
    expect(policy.MetricsReportingEnabled).toBe(false);
    expect(policy.TranslateEnabled).toBe(false);
    expect(policy.DefaultBrowserSettingEnabled).toBe(false);
    expect(policy.CommandLineFlagSecurityWarningsEnabled).toBe(false);
    expect(policy.DefaultNotificationsSetting).toBeUndefined();
    expect(policy.EnableMediaRouter).toBe(false);
    expect(policy.HighEfficiencyModeEnabled).toBe(false);
    expect(policy.ShoppingListEnabled).toBe(false);
    expect(policy.AIModeSettings).toBe(1);
    expect(policy.AutofillGenAiSettings).toBe(2);
    expect(policy.HelpMeWriteSettings).toBe(2);
    expect(policy.SmartTabSharingSettings).toBe(1);
    expect(policy.SearchContentSharingSettings).toBe(1);
    expect(policy.ThirdPartyAiChatSettings).toBe(1);
    expect(policy.GeminiActOnWebSettings).toBe(1);
    expect(policy.GeminiChromeFileUploadSettings).toBe(1);
    expect(policy.DevToolsGenAiSettings).toBe(2);
    expect(policy.DownloadBubbleEnabled).toBeUndefined();
    expect(policy.GenAiDefaultSettings).toBeUndefined();
    expect(policy.PrivacySandboxPromptEnabled).toBeUndefined();
  });
});
