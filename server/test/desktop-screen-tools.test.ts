import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fileOf } from "./stored-files.ts";
import type { AddressInfo } from "node:net";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "../../shared/i18n.ts";
import type { Approval, DesktopScreen } from "../../shared/types.ts";
import { answerApproval } from "../src/actions.ts";
import { DesktopScreenManager, MULTI_SCREEN_CAPABILITIES, UPGRADE_DESKTOP_IMAGE_ERROR } from "../src/desktop-screens.ts";
import { DESKTOP_APPS_CAPABILITY, DesktopToolSession, rememberFilledSecret } from "../src/desktop-tools.ts";
import { DESKTOP_FILES_CAPABILITY } from "../src/desktop-files.ts";
import { DESKTOP_WINDOWS_CAPABILITY } from "../src/desktop-windows.ts";
import { readLoginAuto } from "../src/login-auto.ts";
import { answerLoginCapture } from "../src/login-capture.ts";
import { PasskeySession, passkeySessions, trackPasskeySession } from "../src/passkey.ts";
import { sessionKey } from "../src/place.ts";
import { activityLabel } from "../src/router-activity.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { scriptToolList } from "../src/script-tools.ts";
import { writeSecret } from "../src/secrets.ts";
import { stripEmptyToolArgs } from "../src/tool-args.ts";
import { toolTitle } from "../src/transcript.ts";
import { registerDesktopScreenTool } from "../src/worker-tools.ts";
import { call, makeHob, text, waitFor, type TestHob } from "./helpers.ts";

afterEach(() => {
  setLocale("zh-CN");
  vi.restoreAllMocks();
});

interface FakeDesktopdScreen extends DesktopScreen {
  title?: string;
}

interface FakeDesktopdOptions {
  token?: string;
  capabilities?: string[] | null;
  maxScreens?: number;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (!chunks.length) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function startFakeDesktopd(options: FakeDesktopdOptions = {}) {
  const token = options.token ?? "test-428-token";
  let capabilities = options.capabilities === undefined
    ? [...MULTI_SCREEN_CAPABILITIES, DESKTOP_FILES_CAPABILITY, "exec", "link", DESKTOP_APPS_CAPABILITY, DESKTOP_WINDOWS_CAPABILITY]
    : options.capabilities;
  let offline = false;
  const maxScreens = options.maxScreens ?? 6;
  const screens = new Map<string, FakeDesktopdScreen>();
  const managedAppsByScreen = new Map<string, string[]>();
  const windowTitlesByScreen = new Map<string, string>();
  const requests: Array<{ method: string; pathname: string; search: string; body: Record<string, unknown> | null }> = [];

  const sendJson = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  const serializeScreen = (screen: FakeDesktopdScreen): DesktopScreen => {
    const { title: _title, ...rest } = screen;
    const names = managedAppsByScreen.get(screen.id) ?? [];
    return {
      ...rest,
      managedAppsRunning: names.length,
      managedAppsTotal: names.length,
      managedAppNames: names.slice(0, 3),
    };
  };

  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      return sendJson(res, 401, { error: { code: "unauthorized", message: "缺 Bearer 令牌" } });
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;
    const search = url.search;
    const body = req.method === "POST" || req.method === "PATCH" ? await readJson(req) : null;
    requests.push({ method: req.method ?? "GET", pathname, search, body });

    if (offline) {
      return sendJson(res, 503, { error: { code: "unavailable", message: "desktopd offline" } });
    }

    if (req.method === "GET" && pathname === "/api/health") {
      return sendJson(res, 200, {
        version: capabilities ? "2.0.0-test" : "1.0.0-legacy",
        display: { width: 1280, height: 800 },
        maxScreens,
        ...(capabilities !== null ? { capabilities } : {}),
        screens: [...screens.values()].map(serializeScreen),
      });
    }

    const delMatch = /^\/api\/screens\/([a-z0-9-]{1,64})$/.exec(pathname);
    if (delMatch && req.method === "DELETE") {
      if (!capabilities?.includes("screen-delete")) {
        return sendJson(res, 404, { error: { code: "not_found", message: "not found" } });
      }
      const screenId = delMatch[1]!;
      const force = url.searchParams.get("force") === "1";
      const runningNames = managedAppsByScreen.get(screenId) ?? [];
      if (runningNames.length > 0 && !force) {
        return sendJson(res, 409, {
          error: {
            code: "screen_has_managed_apps",
            message: `屏幕 ${screenId} 上仍有运行中的常驻应用（${runningNames.join("、")}），请先停止应用或使用 force=1`,
          },
        });
      }
      managedAppsByScreen.delete(screenId);
      const deleted = screens.delete(screenId);
      return sendJson(res, 200, { deleted });
    }

    const screenshotMatch = /^\/api\/screens\/([a-z0-9-]{1,64})\/screenshot$/.exec(pathname);
    if (screenshotMatch && req.method === "GET") {
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );
      res.writeHead(200, { "content-type": "image/png" });
      res.end(png);
      return;
    }

    const filesMatch = /^\/api\/screens\/([a-z0-9-]{1,64})\/files$/.exec(pathname);
    if (filesMatch && req.method === "GET") {
      return sendJson(res, 200, {
        screen: filesMatch[1],
        root: `/data/files/${filesMatch[1]}`,
        dir: "",
        entries: [],
        truncated: false,
        totalBytes: 0,
      });
    }

    const windowsMatch = /^\/api\/screens\/([a-z0-9-]{1,64})\/windows$/.exec(pathname);
    if (windowsMatch && req.method === "GET") {
      const id = windowsMatch[1]!;
      return sendJson(res, 200, {
        screenRunning: true,
        display: { width: 1280, height: 800 },
        activeWindowId: "0x01c00001",
        windows: [
          {
            id: "0x01c00001",
            title: windowTitlesByScreen.get(id) ?? `Window on ${id}`,
            wmClass: "demo.Demo",
            pid: 1234,
            x: 10,
            y: 20,
            width: 800,
            height: 600,
            active: true,
            minimized: false,
            maximized: false,
          },
        ],
      });
    }

    const winFocusMatch = /^\/api\/screens\/([a-z0-9-]{1,64})\/windows\/(0x[0-9a-fA-F]+)\/focus$/.exec(pathname);
    if (winFocusMatch && req.method === "POST") {
      const [, id, wid] = winFocusMatch;
      return sendJson(res, 200, {
        ok: true,
        window: {
          id: wid,
          title: windowTitlesByScreen.get(id!) ?? `Window on ${id}`,
          wmClass: "demo.Demo",
          pid: 1234,
          x: 10,
          y: 20,
          width: 800,
          height: 600,
          active: true,
          minimized: false,
          maximized: false,
        },
      });
    }

    const inputMatch = /^\/api\/screens\/([a-z0-9-]{1,64})\/input$/.exec(pathname);
    if (inputMatch && req.method === "POST") {
      return sendJson(res, 200, { ok: true });
    }

    const execMatch = /^\/api\/screens\/([a-z0-9-]{1,64})\/exec$/.exec(pathname);
    if (execMatch && req.method === "POST") {
      return sendJson(res, 200, {
        execId: "exec-1",
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: `ran on ${execMatch[1]}\n`,
        stderr: "",
        truncated: false,
        durationMs: 5,
      });
    }

    const startMatch = /^\/api\/screens\/([a-z0-9-]{1,64})\/(start|browser\/start|stop)$/.exec(pathname);
    if (startMatch && req.method === "POST") {
      const [, id, action] = startMatch;
      const existing = screens.get(id!);
      if (action === "stop") {
        if (existing) screens.set(id!, { ...existing, running: false, browserRunning: false });
        return sendJson(res, 200, { ok: true });
      }
      const next: FakeDesktopdScreen = {
        id: id!,
        running: true,
        browserRunning: action === "browser/start" ? true : (existing?.browserRunning ?? false),
        viewers: existing?.viewers ?? 0,
        lastActiveAt: new Date().toISOString(),
        isolated: typeof body?.isolated === "boolean" ? body.isolated : (existing?.isolated ?? false),
        ephemeral: typeof body?.ephemeral === "boolean" ? body.ephemeral : (existing?.ephemeral ?? false),
        ...(typeof body?.title === "string" ? { title: body.title } : {}),
      };
      screens.set(id!, next);
      return sendJson(res, 200, {
        ok: true,
        screen: next.id,
        ...(action === "browser/start" ? { cdp: `/cdp/${next.id}` } : {}),
      });
    }

    return sendJson(res, 404, { error: { code: "not_found", message: `unknown ${pathname}` } });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    token,
    requests,
    screens,
    setCapabilities(next: string[] | null) {
      capabilities = next;
    },
    setOffline(next: boolean) {
      offline = next;
    },
    setManagedApps(screenId: string, names: string[]) {
      if (!names.length) managedAppsByScreen.delete(screenId);
      else managedAppsByScreen.set(screenId, [...names]);
      if (!screens.has(screenId)) {
        screens.set(screenId, {
          id: screenId,
          running: true,
          browserRunning: false,
          viewers: 0,
          lastActiveAt: new Date().toISOString(),
          isolated: false,
          ephemeral: screenId.startsWith("ep-"),
        });
      }
    },
    setWindowTitle(screenId: string, title: string) {
      windowTitlesByScreen.set(screenId, title);
    },
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

function enableDesktop(hob: TestHob, url: string, token: string): void {
  hob.runtime.settings.setDesktop(hob.runtime.settings.get().revision, { url, enabled: true });
  writeSecret(hob.home, "desktop:token", token);
}

function createSecondAssistant(hob: TestHob, id = "coder", name = "开发"): void {
  const base = hob.runtime.store.assistant("hob")!;
  hob.runtime.store.saveAssistant({
    ...base,
    id,
    name,
    duty: "写代码",
    primary: false,
    pinned: false,
    topics: { enabledAt: "2026-12-01T00:00:00.000Z" },
  });
}

function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("\n");
}

function takeScreen(hob: TestHob, screenId: string, client = "11111111-1111-4111-8111-111111111111"): string {
  hob.runtime.desktopControl.connected(client, screenId);
  hob.runtime.desktopControl.take(client, screenId);
  return client;
}

function extractScreenId(message: string, prefix: "sc-" | "ep-"): string {
  const match = new RegExp(`(${prefix}[a-z0-9]{8})`).exec(message);
  expect(match, `expected ${prefix} screen id in: ${message}`).not.toBeNull();
  return match![1]!;
}

describe("screen list wake-up facts", () => {
  it.each(["router", "worker"] as const)("%s distinguishes sleeping, running and browser-running screens", async (role) => {
    const hob = makeHob();
    const desktop = new DesktopToolSession(hob.runtime, "hob", role === "router", "屏幕状态测试");
    try {
      enableDesktop(hob, "http://127.0.0.1:31998", "test-token");
      hob.runtime.store.saveJob({ id: "t-screen-list", assistantId: "hob", title: "查看屏幕", status: "running" } as never);
      const tool = role === "router"
        ? buildRouterTools(hob.runtime, "hob").find((t) => t.name === "desktop_screen")!
        : registerDesktopScreenTool(hob.runtime, "t-screen-list", desktop);
      for (const state of [undefined, { running: false, browserRunning: false }, { running: true, browserRunning: false }, { running: true, browserRunning: true }]) {
        hob.runtime.desktopEvents.screens = state ? [{ id: "hob", viewers: 0, lastActiveAt: null, ...state }] : [];
        const result = await tool.execute("list", { action: "list" });
        expect(result.isError).not.toBe(true);
        const output = resultText(result);
        expect(output).toContain("[当前]");
        if (!state?.running) {
          expect(output).toContain("用到时自动唤醒，已有标签页、登录态和文件保留");
          expect(output).not.toContain("已休眠/未启动");
        } else {
          expect(output).toContain(state.browserRunning ? "浏览器运行中" : "运行中");
          expect(output).not.toContain("休眠");
        }
      }
    } finally {
      await desktop.dispose();
      hob.close();
    }
  });
});

describe("ticket 428: start_job desktop option", () => {
  it("keeps omitted desktop unchanged when desktop is disabled and omits desktop schema/tool", async () => {
    const hob = makeHob();
    try {
      const tools = buildRouterTools(hob.runtime, "hob");
      expect(tools.find((t) => t.name === "desktop_screen")).toBeUndefined();
      const startJob = tools.find((t) => t.name === "start_job")!;
      expect((startJob.parameters as { properties?: Record<string, unknown> }).properties?.desktop).toBeUndefined();

      hob.faux.setResponses([call("report", { outcome: "done", result: "完成" }), text("已提交")]);
      const res = await startJob.execute("c1", { title: "无桌面任务", note: "普通执行" });
      expect(res.isError).toBeFalsy();
      expect(resultText(res)).toContain("任务「无桌面任务」");
      await hob.runtime.jobs.waitIdle();
      const job = hob.runtime.store.jobs()[0]!;
      expect(job.desktop).toBeUndefined();

      // 直接传非主屏 desktop 时清晰报错
      const bad = await startJob.execute("c2", {
        title: "错误传桌面",
        note: "不应成功",
        desktop: { mode: "ephemeral" },
      });
      expect(bad.isError).toBe(true);
      expect(resultText(bad)).toContain("云桌面没有开启");
    } finally {
      hob.close();
    }
  });

  it("validates all invalid start_job desktop combinations and preserves primary behavior on legacy desktopd", async () => {
    const desktopd = await startFakeDesktopd({ capabilities: null });
    const hob = makeHob();
    try {
      enableDesktop(hob, desktopd.url, desktopd.token);
      await hob.runtime.desktopScreens.refreshHealth();

      const startJob = buildRouterTools(hob.runtime, "hob").find((t) => t.name === "start_job")!;
      expect((startJob.parameters as { properties?: Record<string, unknown> }).properties?.desktop).toBeDefined();

      // 旧镜像：省略 desktop 与显式 mode="primary" 均照常工作
      hob.faux.setResponses([
        call("report", { outcome: "done", result: "主屏旧路径正常" }),
        text("好"),
        call("report", { outcome: "done", result: "显式主屏正常" }),
        text("好"),
      ]);
      const omitted = await startJob.execute("c-omitted", { title: "旧路径主屏", note: "省略 desktop" });
      expect(omitted.isError).toBeFalsy();
      const explicitPrimary = await startJob.execute("c-primary", {
        title: "显式主屏",
        note: "传 mode=primary",
        desktop: { mode: "primary" },
      });
      expect(explicitPrimary.isError).toBeFalsy();
      await hob.runtime.jobs.waitIdle();
      expect(hob.runtime.store.jobs().find((j) => j.title === "旧路径主屏")?.desktop).toBeUndefined();
      expect(hob.runtime.store.jobs().find((j) => j.title === "显式主屏")?.desktop).toEqual({ mode: "primary" });

      // 旧镜像：ephemeral / named 明确报错，不静默降级、不建失败任务
      const jobCountBefore = hob.runtime.store.jobs().length;
      const legacyEph = await startJob.execute("c-leg-eph", {
        title: "旧镜像临时屏",
        note: "应失败",
        desktop: { mode: "ephemeral" },
      });
      expect(legacyEph.isError).toBe(true);
      expect(resultText(legacyEph)).toContain(UPGRADE_DESKTOP_IMAGE_ERROR);
      expect(hob.runtime.store.jobs().length).toBe(jobCountBefore);

      const legacyNamed = await startJob.execute("c-leg-named", {
        title: "旧镜像长期屏",
        note: "应失败",
        desktop: { mode: "named", screen_id: "sc-12345678" },
      });
      expect(legacyNamed.isError).toBe(true);
      expect(resultText(legacyNamed)).toContain(UPGRADE_DESKTOP_IMAGE_ERROR);
      expect(hob.runtime.store.jobs().length).toBe(jobCountBefore);

      // 各种错误参数组合（无需依赖新镜像即可挡住）
      const cases: Array<{ desktop: unknown; expectText: string }> = [
        { desktop: { mode: "primary", isolated: true }, expectText: "主屏始终参与共享登录" },
        { desktop: { mode: "primary", screen_id: "sc-12345678" }, expectText: "不能传 screen_id" },
        { desktop: { mode: "named", screen_id: "sc-12345678", isolated: true }, expectText: "登录隔离方式在创建时已固定" },
        { desktop: { mode: "named", screen_id: "sc-12345678", isolated: false }, expectText: "登录隔离方式在创建时已固定" },
        { desktop: { screen_id: "sc-12345678", isolated: false }, expectText: "登录隔离方式在创建时已固定" },
        { desktop: { mode: "ephemeral", screen_id: "ep-12345678" }, expectText: "不能传 screen_id" },
        { desktop: { isolated: false }, expectText: "未指定 mode 且 isolated 为 false" },
        { desktop: { screenId: "sc-12345678" }, expectText: "参数名应为 screen_id" },
        { desktop: "ephemeral", expectText: "desktop 必须是对象" },
      ];
      for (const item of cases) {
        const bad = await startJob.execute("c-bad", {
          title: "非法组合",
          note: "校验",
          desktop: item.desktop,
        });
        expect(bad.isError, `expected error for ${JSON.stringify(item.desktop)}`).toBe(true);
        expect(resultText(bad)).toContain(item.expectText);
      }
      expect(hob.runtime.store.jobs().length).toBe(jobCountBefore);
    } finally {
      hob.close();
      await desktopd.close();
    }
  });

  it("allocates ephemeral screen once, cleans up on finish, reallocates on reply, and enforces quota & after deferral", async () => {
    const desktopd = await startFakeDesktopd();
    const hob = makeHob();
    try {
      enableDesktop(hob, desktopd.url, desktopd.token);
      await hob.runtime.desktopScreens.refreshHealth();

      const createSpy = vi.spyOn(hob.runtime.desktopScreens, "createScreen");
      const startJob = buildRouterTools(hob.runtime, "hob").find((t) => t.name === "start_job")!;

      // 默认 shared + 推断 mode="ephemeral"（仅传 isolated: true）
      let capturedScreenCountDuringJob = 0;
      hob.faux.setResponses([
        call("desktop_screen", { action: "list" }),
        call("report", { outcome: "done", result: "独立临时屏完成" }),
        text("ok"),
      ]);
      const started = await startJob.execute("c1", {
        title: "访客验收",
        note: "打开页面验收",
        desktop: { isolated: true },
      });
      expect(started.isError).toBeFalsy();
      const firstScreenId = extractScreenId(resultText(started), "ep-");
      expect(resultText(started)).toContain("独立登录");
      expect(createSpy).toHaveBeenCalledTimes(1);

      const runningJob = hob.runtime.store.jobs()[0]!;
      expect(runningJob.desktop).toMatchObject({
        mode: "ephemeral",
        screenId: firstScreenId,
        loginIsolation: "isolated",
      });
      capturedScreenCountDuringJob = hob.runtime.desktopScreens
        .listForAssistant("hob")
        .filter((s) => s.kind === "ephemeral").length;
      expect(capturedScreenCountDuringJob).toBe(1);

      await hob.runtime.jobs.waitIdle();
      // 不重复分配：整个首轮只调过 1 次 createScreen
      expect(createSpy).toHaveBeenCalledTimes(1);
      // 结束后临时屏自动销毁并记录 destroyedAt
      expect(hob.runtime.desktopScreens.resolve(firstScreenId)).toBeUndefined();
      const doneJob = hob.runtime.store.job(runningJob.id)!;
      expect(doneJob.desktop?.destroyedAt).toBeTruthy();
      expect(desktopd.requests.some((r) => r.method === "DELETE" && r.pathname === `/api/screens/${firstScreenId}`)).toBe(true);

      // 续做（jobs.reply）：重新分配 1 块新临时屏（保持 isolated），仍然不重复分配
      hob.faux.setResponses([
        call("report", { outcome: "done", result: "续做完成" }),
        text("ok"),
      ]);
      await hob.runtime.jobs.reply(runningJob.id, "再验一遍", "router");
      expect(createSpy).toHaveBeenCalledTimes(2);
      const resumedJob = hob.runtime.store.job(runningJob.id)!;
      const secondScreenId = resumedJob.desktop?.screenId;
      expect(secondScreenId).toBeTruthy();
      expect(secondScreenId).not.toBe(firstScreenId);
      expect(resumedJob.desktop?.loginIsolation).toBe("isolated");
      await hob.runtime.jobs.waitIdle();
      expect(createSpy).toHaveBeenCalledTimes(2);
      expect(hob.runtime.desktopScreens.resolve(secondScreenId!)).toBeUndefined();

      // 配额耗尽时 start_job 直接拒绝并列出当前占用者，不建孤儿任务
      const e1 = await hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "ephemeral", name: "占1" });
      const e2 = await hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "ephemeral", name: "占2" });
      const e3 = await hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "ephemeral", name: "占3" });
      const beforeQuotaJobs = hob.runtime.store.jobs().length;
      const quotaFail = await startJob.execute("c-quota", {
        title: "超配额任务",
        note: "不应创建",
        desktop: { mode: "ephemeral" },
      });
      expect(quotaFail.isError).toBe(true);
      expect(resultText(quotaFail)).toContain("并发临时屏幕数量已达上限");
      expect(resultText(quotaFail)).toContain(e1.id);
      expect(hob.runtime.store.jobs().length).toBe(beforeQuotaJobs);

      // 直接调用 jobs.start 也不允许传任意 screenId 给 ephemeral
      await expect(
        hob.runtime.jobs.start("hob", {
          title: "非法直调",
          instruction: "不允许任意 id",
          desktop: { mode: "ephemeral", screenId: e1.id },
        }),
      ).rejects.toThrow(/不能指定任意 screen_id/);

      await hob.runtime.desktopScreens.deleteScreen(e1.id);
      await hob.runtime.desktopScreens.deleteScreen(e2.id);
      await hob.runtime.desktopScreens.deleteScreen(e3.id);

      // 带未完成前置 after 时：排队期不提前占用临时屏配额
      const routerEventSpy = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
      hob.faux.setResponses([
        call("ask_user", { title: "继续吗", options: [{ label: "好" }, { label: "停" }] }),
        call("report", { outcome: "done", result: "前置完成" }),
        text("ok"),
        call("report", { outcome: "done", result: "后置完成" }),
        text("ok"),
      ]);
      const waiter = await hob.runtime.jobs.start("hob", { title: "前置等待", instruction: "先问用户" });
      await vi.waitFor(() => {
        expect(hob.runtime.store.job(waiter.id)?.status).toBe("waiting");
      });
      const countBeforeDep = createSpy.mock.calls.length;
      const depRes = await startJob.execute("c-dep", {
        title: "后置临时屏",
        note: "等前置做完再建临时屏",
        after: [waiter.id],
        desktop: { mode: "ephemeral" },
      });
      expect(depRes.isError).toBeFalsy();
      expect(createSpy.mock.calls.length).toBe(countBeforeDep); // 排队期间未提前分配
      const pendingApproval = hob.runtime.store.pendingApprovals().find((a) => a.jobId === waiter.id)!;
      await answerApproval(hob.runtime, pendingApproval.id, { key: "A" });
      await hob.runtime.jobs.waitIdle();
      expect(createSpy.mock.calls.length).toBe(countBeforeDep + 1); // 启动时只分配一次
      routerEventSpy.mockRestore();
    } finally {
      hob.close();
      await desktopd.close();
    }
  });

  it("validates named screen ownership against actual group assignee and blocks cross-assistant/cross-task/deleted IDs", async () => {
    const desktopd = await startFakeDesktopd();
    const hob = makeHob();
    try {
      enableDesktop(hob, desktopd.url, desktopd.token);
      createSecondAssistant(hob, "coder", "开发");
      await hob.runtime.desktopScreens.refreshHealth();

      const group = hob.runtime.groups.create({
        name: "协作群",
        purpose: "测试派活",
        ownerId: "hob",
        members: ["hob", "coder"],
      });

      const hobNamed = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "named",
        name: "主助手长期台",
        loginIsolation: "shared",
      });
      const coderNamed = await hob.runtime.desktopScreens.createScreen({
        assistantId: "coder",
        kind: "named",
        name: "开发独立台",
        loginIsolation: "isolated",
      });
      const coderEphemeral = await hob.runtime.desktopScreens.createScreen({
        assistantId: "coder",
        kind: "ephemeral",
        name: "开发他任务临时屏",
        owner: { kind: "job", jobId: "t-other", title: "其他任务" },
      });

      const groupStartJob = buildRouterTools(hob.runtime, "hob", { groupId: group.id }).find((t) => t.name === "start_job")!;

      // 群里派给 coder，却传了 hob 的长期屏 → 拒绝，并只列出 coder 的长期屏
      const crossAssistant = await groupStartJob.execute("c-cross", {
        title: "跨助手屏幕",
        note: "不应成功",
        assistantId: "coder",
        desktop: { mode: "named", screen_id: hobNamed.id },
      });
      expect(crossAssistant.isError).toBe(true);
      expect(resultText(crossAssistant)).toContain("不能跨助手分配");
      expect(resultText(crossAssistant)).toContain(coderNamed.id);
      expect(resultText(crossAssistant)).not.toContain("主助手长期台");

      // 传 coder 的临时屏给 mode="named" → 拒绝（不跨任务复用）
      const crossTaskEph = await groupStartJob.execute("c-eph-named", {
        title: "跨任务复用临时屏",
        note: "不应成功",
        assistantId: "coder",
        desktop: { screen_id: coderEphemeral.id },
      });
      expect(crossTaskEph.isError).toBe(true);
      expect(resultText(crossTaskEph)).toContain("临时屏幕");

      // 传主屏 ID 或 "primary" 给 mode="named" → 拒绝
      const primaryAsNamed = await groupStartJob.execute("c-prim", {
        title: "主屏当长期屏",
        note: "不应成功",
        assistantId: "coder",
        desktop: { mode: "named", screen_id: "primary" },
      });
      expect(primaryAsNamed.isError).toBe(true);
      expect(resultText(primaryAsNamed)).toContain("主屏不是长期屏幕");

      // 缺 screen_id → 拒绝并列出 coder 可用长期屏
      const missingId = await groupStartJob.execute("c-miss", {
        title: "缺ID",
        note: "不应成功",
        assistantId: "coder",
        desktop: { mode: "named" },
      });
      expect(missingId.isError).toBe(true);
      expect(resultText(missingId)).toContain(coderNamed.id);

      // 传不存在的任意 ID → 拒绝
      const randomId = await groupStartJob.execute("c-rand", {
        title: "任意ID",
        note: "不应成功",
        assistantId: "coder",
        desktop: { mode: "named", screen_id: "sc-zzzzzzzz" },
      });
      expect(randomId.isError).toBe(true);
      expect(resultText(randomId)).toContain("不存在或已删除");

      // 传 coder 自己的合法长期屏（仅传 screen_id 推断 mode="named"）→ 成功，隔离属性随屏幕固定
      hob.faux.setResponses([
        call("report", { outcome: "done", result: "coder 长期屏完成" }),
        text("ok"),
      ]);
      const okRes = await groupStartJob.execute("c-ok", {
        title: "合法长期屏派活",
        note: "在开发独立台上查一下",
        assistantId: "coder",
        desktop: { screen_id: coderNamed.id },
      });
      expect(okRes.isError).toBeFalsy();
      expect(resultText(okRes)).toContain(coderNamed.id);
      expect(resultText(okRes)).toContain("独立登录");
      await hob.runtime.jobs.waitIdle();

      const job = hob.runtime.store.jobs().find((j) => j.title === "合法长期屏派活")!;
      expect(job.assistantId).toBe("coder");
      expect(job.desktop).toEqual({
        mode: "named",
        screenId: coderNamed.id,
        loginIsolation: "isolated",
      });

      // 删除该长期屏后再派活或续做 → 均明确报错
      await hob.runtime.desktopScreens.deleteScreen(coderNamed.id);
      const deletedRes = await groupStartJob.execute("c-del", {
        title: "已删长期屏",
        note: "不应成功",
        assistantId: "coder",
        desktop: { mode: "named", screen_id: coderNamed.id },
      });
      expect(deletedRes.isError).toBe(true);
      expect(resultText(deletedRes)).toContain("不存在或已删除");
      await expect(hob.runtime.jobs.reply(job.id, "继续查", "router")).rejects.toThrow("原任务使用的长期屏幕已被删除");
    } finally {
      hob.close();
      await desktopd.close();
    }
  });
});

describe("ticket 428: Router desktop_screen tool (single chat, topic, group, confirmation & rollback)", () => {
  it("registers desktop_screen once across single chat, assistant topic, group chat, and group topic without losing files/login tools", async () => {
    const desktopd = await startFakeDesktopd();
    const hob = makeHob();
    try {
      enableDesktop(hob, desktopd.url, desktopd.token);
      createSecondAssistant(hob, "coder", "开发");
      const topic = { id: "tp-1", assistantId: "coder", name: "排查", createdAt: "2026-12-01T00:00:00.000Z" };
      hob.runtime.store.saveAssistantTopic(topic);
      const group = hob.runtime.groups.create({ name: "研发群", purpose: "协作", ownerId: "hob", members: ["hob", "coder"] });
      const groupTopic = hob.runtime.groups.createTopic(group.id, "子话题", "user");

      // 在真实会话打开后检查每个上下文工具列表：含 desktop_screen、login，且零重复
      const contexts = [
        { assistantId: "hob", place: undefined, label: "单聊" },
        { assistantId: "coder", place: { topicId: topic.id }, label: "助手话题" },
        { assistantId: "hob", place: { groupId: group.id }, label: "群综合" },
        { assistantId: "coder", place: { groupId: groupTopic.id }, label: "群话题" },
      ];
      for (const ctx of contexts) {
        const built = buildRouterTools(hob.runtime, ctx.assistantId, ctx.place);
        expect(built.filter((t) => t.name === "desktop_screen"), `${ctx.label} buildRouterTools duplicate`).toHaveLength(1);
        expect(built.some((t) => t.name === "login"), `${ctx.label} missing login`).toBe(true);

        // 通过真实 router.send 打开会话，验证实际注册到会话里的工具集
        hob.faux.setResponses([call("desktop_screen", { action: "list" }), text("看完了")]);
        await hob.runtime.router.send(ctx.assistantId, { text: "看一下屏幕列表" }, ctx.place);
        await hob.runtime.router.waitIdle(ctx.assistantId, ctx.place);
        const stateDesktop = hob.runtime.router.sessionDesktop(ctx.assistantId, ctx.place);
        expect(stateDesktop, `${ctx.label} desktop session`).toBeDefined();
      }

      // 校验 scriptToolList 绝不暴露 desktop_screen（保护 check.script 与应用脚本边界）
      const scriptTools = scriptToolList(buildRouterTools(hob.runtime, "hob"), false);
      expect(scriptTools.some((t) => t.name === "desktop_screen")).toBe(false);
    } finally {
      hob.close();
      await desktopd.close();
    }
  });

  it("supports create, use (without deleting data), subsequent tool routing, rollback on switch failure, and ephemeral close guards", async () => {
    const desktopd = await startFakeDesktopd();
    const hob = makeHob();
    try {
      enableDesktop(hob, desktopd.url, desktopd.token);
      await hob.runtime.desktopScreens.refreshHealth();

      // 先打开真实 Router 会话拿到 live DesktopToolSession
      hob.faux.setResponses([text("你好")]);
      await hob.runtime.router.send("hob", { text: "启动会话" });
      await hob.runtime.router.waitIdle("hob");
      const sessionDesktop = hob.runtime.router.sessionDesktop("hob")!;
      expect(sessionDesktop).toBeDefined();
      expect(sessionDesktop.screenId).toBe("hob");

      const screenTool = buildRouterTools(hob.runtime, "hob").find((t) => t.name === "desktop_screen")!;

      // 1. create(ephemeral, isolated: true) 默认自动切换
      const createdEph = await screenTool.execute("r1", {
        action: "create",
        kind: "ephemeral",
        name: "临时对比",
        isolated: true,
      });
      expect(createdEph.isError).toBeFalsy();
      const ephId = extractScreenId(resultText(createdEph), "ep-");
      expect(sessionDesktop.screenId).toBe(ephId);
      expect(hob.runtime.desktopScreens.sessionScreen(sessionKey("hob"), "hob")).toBe(ephId);
      expect(sessionDesktop.cliEnvironment().PLAYWRIGHT_MCP_CDP_ENDPOINT).toContain(`/cdp/${ephId}/g2`);

      // 切换后后续截图工具指向新屏幕
      const screenshotTool = sessionDesktop.tools().find((t) => t.name === "desktop_screenshot")!;
      const shotRes = await screenshotTool.execute("s1", {});
      expect(shotRes.isError).toBeFalsy();
      expect(desktopd.requests.some((r) => r.pathname === `/api/screens/${ephId}/screenshot`)).toBe(true);

      // 2. create(named, switch: false) 不切换当前屏幕，默认共享登录
      const createdNamed = await screenTool.execute("r2", {
        action: "create",
        kind: "named",
        name: "客户工作台",
        purpose: "长期查看后台",
        switch: false,
      });
      expect(createdNamed.isError).toBeFalsy();
      const namedId = extractScreenId(resultText(createdNamed), "sc-");
      expect(hob.runtime.desktopScreens.resolve(namedId)?.loginIsolation).toBe("shared");
      expect(sessionDesktop.screenId).toBe(ephId); // 仍留在临时屏

      // 3. 普通切换（use）绝不删除原屏幕数据，且拒绝传入 isolated 等修改参数
      const badUseIso = await screenTool.execute("r-bad-iso", {
        action: "use",
        screen_id: namedId,
        isolated: true,
      });
      expect(badUseIso.isError).toBe(true);
      expect(resultText(badUseIso)).toContain("不可修改");

      const deletesBeforeUse = desktopd.requests.filter((r) => r.method === "DELETE").length;
      const usePrimary = await screenTool.execute("r3", { action: "use", screen_id: "primary" });
      expect(usePrimary.isError).toBeFalsy();
      expect(sessionDesktop.screenId).toBe("hob");
      expect(hob.runtime.desktopScreens.resolve(ephId)).toBeDefined();
      expect(desktopd.requests.filter((r) => r.method === "DELETE").length).toBe(deletesBeforeUse);

      // 切到长期屏后，文件/CLI 环境均指向长期屏
      const useNamed = await screenTool.execute("r4", { action: "use", screen_id: namedId });
      expect(useNamed.isError).toBeFalsy();
      expect(sessionDesktop.screenId).toBe(namedId);
      expect(sessionDesktop.cliEnvironment().PLAYWRIGHT_MCP_CDP_ENDPOINT).toContain(`/cdp/${namedId}/`);

      // 4. 建屏后切换失败必须自动回滚删除新建屏幕，且保持原绑定不变
      const switchSpy = vi.spyOn(sessionDesktop, "switchScreen").mockRejectedValueOnce(new Error("模拟切屏异常"));
      const beforeRollbackCount = hob.runtime.desktopScreens.listForAssistant("hob").length;
      const failedCreate = await screenTool.execute("r-rb", {
        action: "create",
        kind: "ephemeral",
        name: "应回滚",
      });
      expect(failedCreate.isError).toBe(true);
      expect(resultText(failedCreate)).toContain("已自动回滚");
      expect(hob.runtime.desktopScreens.listForAssistant("hob").length).toBe(beforeRollbackCount);
      expect(sessionDesktop.screenId).toBe(namedId);
      expect(hob.runtime.desktopScreens.sessionScreen(sessionKey("hob"), "hob")).toBe(namedId);
      switchSpy.mockRestore();

      // 5. close 护栏：主屏不可删、接管中不可删、待答登录卡不可删
      const closePrimary = await screenTool.execute("r-prim", { action: "close", screen_id: "primary" });
      expect(closePrimary.isError).toBe(true);
      expect(resultText(closePrimary)).toContain("默认主屏不能删除");

      const takenClient = takeScreen(hob, ephId);
      const closeTaken = await screenTool.execute("r-taken", { action: "close", screen_id: ephId });
      expect(closeTaken.isError).toBe(true);
      expect(resultText(closeTaken)).toContain("接管");
      expect(hob.runtime.desktopScreens.resolve(ephId)).toBeDefined();
      hob.runtime.desktopControl.release(takenClient, ephId);

      const loginApproval: Approval = {
        id: "q-login-guard",
        assistantId: "hob",
        title: "需要登录",
        options: [{ key: "A", label: "已登录" }],
        status: "pending",
        source: "router",
        login: { site: "example.com", reason: "登录", screenId: ephId },
        createdAt: new Date().toISOString(),
      };
      hob.runtime.store.saveApproval(loginApproval);
      const closePendingLogin = await screenTool.execute("r-login", { action: "close", screen_id: ephId });
      expect(closePendingLogin.isError).toBe(true);
      expect(resultText(closePendingLogin)).toContain("待处理的登录确认卡");
      expect(hob.runtime.desktopScreens.resolve(ephId)).toBeDefined();
      hob.runtime.store.saveApproval({ ...loginApproval, status: "answered", chosen: "A" });

      // 切回临时屏后直接关闭自己当前所在临时屏 → 自动切回主屏并清理
      await screenTool.execute("r-back-eph", { action: "use", screen_id: ephId });
      expect(sessionDesktop.screenId).toBe(ephId);
      const closedEph = await screenTool.execute("r-close-eph", { action: "close", screen_id: ephId });
      expect(closedEph.isError).toBeFalsy();
      expect(hob.runtime.desktopScreens.resolve(ephId)).toBeUndefined();
      expect(sessionDesktop.screenId).toBe("hob");
    } finally {
      hob.close();
      await desktopd.close();
    }
  });

  it("requires explicit user confirmation before deleting a named screen, handles cancel/guard/confirm", async () => {
    const desktopd = await startFakeDesktopd();
    const hob = makeHob();
    try {
      enableDesktop(hob, desktopd.url, desktopd.token);
      await hob.runtime.desktopScreens.refreshHealth();

      hob.faux.setResponses([text("就绪")]);
      await hob.runtime.router.send("hob", { text: "准备" });
      await hob.runtime.router.waitIdle("hob");
      const sessionDesktop = hob.runtime.router.sessionDesktop("hob")!;

      const screenTool = buildRouterTools(hob.runtime, "hob").find((t) => t.name === "desktop_screen")!;
      const created = await screenTool.execute("c1", {
        action: "create",
        kind: "named",
        name: "账单后台",
        isolated: true,
      });
      const namedId = extractScreenId(resultText(created), "sc-");
      expect(sessionDesktop.screenId).toBe(namedId);

      // 0. 长期屏在被接管时申请删除 → 立即拒绝且不发确认卡
      const preClient = takeScreen(hob, namedId, "44444444-4444-4444-8444-444444444444");
      const closeWhileTaken = await screenTool.execute("c-pre-taken", { action: "close", screen_id: namedId });
      expect(closeWhileTaken.isError).toBe(true);
      expect(resultText(closeWhileTaken)).toContain("接管");
      expect(hob.runtime.store.pendingApprovals().filter((a) => a.desktopScreenDelete?.screenId === namedId)).toHaveLength(0);
      hob.runtime.desktopControl.release(preClient, namedId);

      // 1. 助手发起删除长期屏 → 不直接删，发确认卡并结束本轮
      const closeReq = await screenTool.execute("c2", { action: "close", screen_id: namedId });
      expect(closeReq.isError).toBeFalsy();
      expect((closeReq as { terminate?: boolean }).terminate).toBe(true);
      expect(hob.runtime.desktopScreens.resolve(namedId)).toBeDefined();
      expect(sessionDesktop.screenId).toBe(namedId);

      const card1 = hob.runtime.store.pendingApprovals().find((a) => a.desktopScreenDelete?.screenId === namedId)!;
      expect(card1).toBeDefined();
      expect(card1.options.map((o) => o.key)).toEqual(["A", "B"]);
      expect(card1.options.some((o) => o.always)).toBe(false);
      expect(card1.detail).toContain("浏览器登录态、标签页，以及收件箱和下载目录中的所有文件，无法恢复");
      expect(card1.detail).toContain("你确认之前不会删除");

      // 重复调 close 不重复刷第二张确认卡
      const dupReq = await screenTool.execute("c2-dup", { action: "close", screen_id: namedId });
      expect((dupReq as { terminate?: boolean }).terminate).toBe(true);
      expect(hob.runtime.store.pendingApprovals().filter((a) => a.desktopScreenDelete?.screenId === namedId)).toHaveLength(1);

      // 无效选项或纯文本不触发删除
      const badAns = await answerApproval(hob.runtime, card1.id, { text: "删吧" });
      expect(badAns.status).toBe(400);
      expect(hob.runtime.desktopScreens.resolve(namedId)).toBeDefined();

      // 2. 用户点 B（先不删除）→ 保留长期屏并通知助手
      hob.faux.setResponses([text("好的，已保留")]);
      const cancelAns = await answerApproval(hob.runtime, card1.id, { key: "B" });
      expect(cancelAns.status).toBe(200);
      expect(hob.runtime.desktopScreens.resolve(namedId)).toBeDefined();
      expect(sessionDesktop.screenId).toBe(namedId);
      await hob.runtime.router.waitIdle("hob");

      // 3. 再次申请删除，但在用户确认瞬间该屏被接管 → 拒绝删除且保持卡片 pending
      const closeReq2 = await screenTool.execute("c3", { action: "close", screen_id: namedId });
      expect(closeReq2.isError).toBeFalsy();
      const card2 = hob.runtime.store.pendingApprovals().find((a) => a.desktopScreenDelete?.screenId === namedId)!;

      const viewerClient = takeScreen(hob, namedId, "22222222-2222-4222-8222-222222222222");
      const takenAns = await answerApproval(hob.runtime, card2.id, { key: "A" });
      expect(takenAns.status).toBe(409);
      expect(hob.runtime.store.approval(card2.id)?.status).toBe("pending");
      expect(hob.runtime.desktopScreens.resolve(namedId)).toBeDefined();
      hob.runtime.desktopControl.release(viewerClient, namedId);

      // 4. 释放接管后用户点 A（确认删除）→ 切回主屏并彻底删除
      hob.faux.setResponses([text("已确认删除")]);
      const confirmAns = await answerApproval(hob.runtime, card2.id, { key: "A" });
      expect(confirmAns.status).toBe(200);
      expect(hob.runtime.desktopScreens.resolve(namedId)).toBeUndefined();
      expect(sessionDesktop.screenId).toBe("hob");
      expect(hob.runtime.desktopScreens.sessionScreen(sessionKey("hob"), "hob")).toBe("hob");
      expect(desktopd.requests.some((r) => r.method === "DELETE" && r.pathname === `/api/screens/${namedId}`)).toBe(true);
      await hob.runtime.router.waitIdle("hob");

      // 5. 英文环境下共享/独立长期屏删屏确认卡同样明确清除收件箱与下载目录文件且不可恢复
      // （放在 namedId 审批流程结束后执行，符合同会话单张待答 router 审批卡不变量）
      setLocale("en");
      const sharedEnCreated = await screenTool.execute("c-shared-en", {
        action: "create",
        kind: "named",
        name: "Docs Check",
        isolated: false,
        switch: false,
      });
      const sharedEnId = extractScreenId(resultText(sharedEnCreated), "sc-");
      const sharedEnClose = await screenTool.execute("c-shared-en-close", { action: "close", screen_id: sharedEnId });
      expect(sharedEnClose.isError).toBeFalsy();
      const sharedEnCard = hob.runtime.store.pendingApprovals().find((a) => a.desktopScreenDelete?.screenId === sharedEnId)!;
      expect(sharedEnCard).toBeDefined();
      expect(sharedEnCard.detail).toContain("inbox and downloads");
      expect(sharedEnCard.detail).toContain("cannot be undone");
      expect(sharedEnCard.detail).toContain("shared sign-in");
      hob.runtime.store.saveApproval({ ...sharedEnCard, status: "answered", answer: "B" });
      await hob.runtime.desktopScreens.deleteScreen(sharedEnId);
      setLocale("zh-CN");
    } finally {
      hob.close();
      await desktopd.close();
    }
  });

  it("isolates session ephemeral screens across topics and serializes concurrent switch calls", async () => {
    const desktopd = await startFakeDesktopd();
    const hob = makeHob();
    try {
      enableDesktop(hob, desktopd.url, desktopd.token);
      createSecondAssistant(hob, "coder", "开发");
      hob.runtime.store.saveAssistantTopic({ id: "t-a", assistantId: "coder", name: "话题A", createdAt: "2026-12-01T00:00:00.000Z" });
      hob.runtime.store.saveAssistantTopic({ id: "t-b", assistantId: "coder", name: "话题B", createdAt: "2026-12-01T00:00:00.000Z" });
      await hob.runtime.desktopScreens.refreshHealth();

      const toolA = buildRouterTools(hob.runtime, "coder", { topicId: "t-a" }).find((t) => t.name === "desktop_screen")!;
      const toolB = buildRouterTools(hob.runtime, "coder", { topicId: "t-b" }).find((t) => t.name === "desktop_screen")!;

      const ephA = extractScreenId(resultText(await toolA.execute("a1", { action: "create", kind: "ephemeral", name: "A临时" })), "ep-");
      const useCrossTopic = await toolB.execute("b1", { action: "use", screen_id: ephA });
      expect(useCrossTopic.isError).toBe(true);
      expect(resultText(useCrossTopic)).toContain("其他会话的临时屏幕");

      const closeCrossTopic = await toolB.execute("b2", { action: "close", screen_id: ephA });
      expect(closeCrossTopic.isError).toBe(true);
      expect(resultText(closeCrossTopic)).toContain("其他会话");
      expect(hob.runtime.desktopScreens.resolve(ephA)).toBeDefined();

      // 并发建两块长期屏并切换：串行队列保证最终 sessionDesktop 与 sessionBindings 完全一致
      hob.faux.setResponses([text("ok")]);
      await hob.runtime.router.send("coder", { text: "开话题B" }, { topicId: "t-b" });
      await hob.runtime.router.waitIdle("coder", { topicId: "t-b" });
      const desktopB = hob.runtime.router.sessionDesktop("coder", { topicId: "t-b" })!;

      const [r1, r2] = await Promise.all([
        toolB.execute("p1", { action: "create", kind: "named", name: "并发1" }),
        toolB.execute("p2", { action: "create", kind: "named", name: "并发2" }),
      ]);
      expect(r1.isError).toBeFalsy();
      expect(r2.isError).toBeFalsy();
      const sKeyB = sessionKey("coder", { topicId: "t-b" });
      expect(hob.runtime.desktopScreens.sessionScreen(sKeyB, "coder")).toBe(desktopB.screenId);
    } finally {
      hob.close();
      await desktopd.close();
    }
  });
});

describe("ticket 428: Worker desktop_screen boundaries, cleanup, sediment exclusion, and labels", () => {
  it("enforces Worker permission boundaries, cleans up self-created ephemeral screens, and protects active named screens", async () => {
    const desktopd = await startFakeDesktopd();
    const hob = makeHob();
    try {
      enableDesktop(hob, desktopd.url, desktopd.token);
      createSecondAssistant(hob, "coder", "开发");
      await hob.runtime.desktopScreens.refreshHealth();

      const ownNamed = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "named",
        name: "主助手长期屏",
        loginIsolation: "isolated",
      });
      const otherAssistantNamed = await hob.runtime.desktopScreens.createScreen({
        assistantId: "coder",
        kind: "named",
        name: "开发长期屏",
      });
      const otherJobEph = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "ephemeral",
        name: "别任务的临时屏",
        owner: { kind: "job", jobId: "t-other-job", title: "别任务" },
      });
      const sessionEph = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "ephemeral",
        name: "会话临时屏",
        owner: { kind: "session", sessionKey: "hob", place: {} },
      });

      // 创建一个活着的 running 任务，验证真实 Worker 权限与结束自动清理
      const routerEventSpy = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
      hob.faux.setResponses([
        call("ask_user", { title: "保持运行以便校验", options: [{ label: "继续" }, { label: "停" }] }),
        call("report", { outcome: "done", result: "任务结束" }),
        text("ok"),
      ]);
      const liveJob = await hob.runtime.jobs.start("hob", {
        title: "运行中任务",
        instruction: "测试运行中切屏与清理",
      });
      await vi.waitFor(() => {
        expect(hob.runtime.store.job(liveJob.id)?.status).toBe("waiting");
      });
      const workerDesktop = hob.runtime.jobs.workerDesktop(liveJob.id)!;
      expect(workerDesktop).toBeDefined();
      const workerTool = registerDesktopScreenTool(hob.runtime, liveJob.id, workerDesktop);

      // 1. 禁止 Worker 创建长期屏
      const badCreateNamed = await workerTool.execute("w1", { action: "create", kind: "named", name: "越权长期屏" });
      expect(badCreateNamed.isError).toBe(true);
      expect(resultText(badCreateNamed)).toContain("只能创建临时屏幕");

      // 2. 禁止 Worker 删除长期屏、主屏、他任务临时屏、会话临时屏、他助手长期屏
      for (const target of [
        { id: ownNamed.id, expectText: "不能删除长期屏幕" },
        { id: "primary", expectText: "默认主屏不能删除" },
        { id: "hob", expectText: "默认主屏不能删除" },
        { id: otherJobEph.id, expectText: "只能关闭自己名下的临时屏幕" },
        { id: sessionEph.id, expectText: "只能关闭自己名下的临时屏幕" },
        { id: otherAssistantNamed.id, expectText: "不能关闭其他助手" },
      ]) {
        const res = await workerTool.execute("w-bad-close", { action: "close", screen_id: target.id });
        expect(res.isError, `Worker close ${target.id} should fail`).toBe(true);
        expect(resultText(res)).toContain(target.expectText);
      }
      expect(hob.runtime.desktopScreens.resolve(ownNamed.id)).toBeDefined();
      expect(hob.runtime.desktopScreens.resolve(otherJobEph.id)).toBeDefined();

      // 3. 禁止 Worker 切换到他任务/会话临时屏或他助手屏幕
      for (const targetId of [otherJobEph.id, sessionEph.id, otherAssistantNamed.id]) {
        const res = await workerTool.execute("w-bad-use", { action: "use", screen_id: targetId });
        expect(res.isError, `Worker use ${targetId} should fail`).toBe(true);
      }

      // 4. Worker 可以切换到同助手长期屏，此时外部删屏会被活跃任务护栏拦下
      const useNamed = await workerTool.execute("w-use-named", { action: "use", screen_id: ownNamed.id });
      expect(useNamed.isError).toBeFalsy();
      expect(workerDesktop.screenId).toBe(ownNamed.id);
      await expect(hob.runtime.desktopScreens.deleteScreen(ownNamed.id)).rejects.toThrow(/正在被任务/);

      // 5. Worker 可以自建临时屏（带回滚保护）与自关自有临时屏
      const switchSpy = vi.spyOn(workerDesktop, "switchScreen").mockRejectedValueOnce(new Error("切屏失败"));
      const beforeRb = hob.runtime.desktopScreens.listForAssistant("hob").length;
      const rbRes = await workerTool.execute("w-rb", { action: "create", kind: "ephemeral", name: "应回滚" });
      expect(rbRes.isError).toBe(true);
      expect(resultText(rbRes)).toContain("已自动回滚");
      expect(hob.runtime.desktopScreens.listForAssistant("hob").length).toBe(beforeRb);
      switchSpy.mockRestore();

      const selfEph1 = extractScreenId(
        resultText(await workerTool.execute("w-c1", { action: "create", kind: "ephemeral", name: "自建1", isolated: true })),
        "ep-",
      );
      expect(workerDesktop.screenId).toBe(selfEph1);
      expect(workerDesktop.cliEnvironment().PLAYWRIGHT_MCP_CDP_ENDPOINT).toContain(`/cdp/${selfEph1}/`);

      // 接管期间不能关闭自有临时屏（也不切屏）
      const userClient = takeScreen(hob, selfEph1, "33333333-3333-4333-8333-333333333333");
      const closeTaken = await workerTool.execute("w-close-taken", { action: "close", screen_id: selfEph1 });
      expect(closeTaken.isError).toBe(true);
      expect(workerDesktop.screenId).toBe(selfEph1);
      hob.runtime.desktopControl.release(userClient, selfEph1);

      // 正常关闭自有临时屏 → 切回主屏并销毁
      const closeOwn = await workerTool.execute("w-close-own", { action: "close", screen_id: selfEph1 });
      expect(closeOwn.isError).toBeFalsy();
      expect(hob.runtime.desktopScreens.resolve(selfEph1)).toBeUndefined();
      expect(workerDesktop.screenId).toBe("hob");

      // 再建一块未手动关闭的自有临时屏 → 任务结束时自动清理
      const selfEph2 = extractScreenId(
        resultText(await workerTool.execute("w-c2", { action: "create", kind: "ephemeral", name: "随任务结束销毁" })),
        "ep-",
      );
      expect(hob.runtime.desktopScreens.resolve(selfEph2)).toBeDefined();

      const askCard = hob.runtime.store.pendingApprovals().find((a) => a.jobId === liveJob.id)!;
      await answerApproval(hob.runtime, askCard.id, { key: "A" });
      await hob.runtime.jobs.waitIdle();
      expect(hob.runtime.desktopScreens.resolve(selfEph2)).toBeUndefined();
      routerEventSpy.mockRestore();
    } finally {
      hob.close();
      await desktopd.close();
    }
  });

  it("does not expose desktop_screen during sediment review or routine check.script", async () => {
    const desktopd = await startFakeDesktopd();
    const hob = makeHob();
    try {
      enableDesktop(hob, desktopd.url, desktopd.token);
      await hob.runtime.desktopScreens.refreshHealth();

      // 1. 跑完任务后触发回顾（sediment）：按 workerFile 捕获 pi.open 收到的工具清单，确认主轮有且仅有一份、回顾轮不含 desktop_screen
      const routerEventSpy = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
      const openedWorkerToolSets: Array<{ file: string; tools: string[] }> = [];
      const origOpen = hob.runtime.pi.open.bind(hob.runtime.pi);
      vi.spyOn(hob.runtime.pi, "open").mockImplementation(async (options) => {
        openedWorkerToolSets.push({
          file: fileOf(options.log),
          tools: options.customTools?.map((tool) => tool.name) ?? [],
        });
        return origOpen(options);
      });

      hob.faux.setResponses([
        call("report", { outcome: "done", result: "主轮完成" }),
        text("ok"),
        call("report", { outcome: "done", result: "回顾完成，无新技能" }),
        text("ok"),
      ]);
      const job = await hob.runtime.jobs.start("hob", { title: "回顾权限测试", instruction: "做完再回顾" });
      await hob.runtime.jobs.waitIdle();
      const workerFile = fileOf(hob.runtime.store.workerLog(job.id));
      const workerOpensAfterMain = openedWorkerToolSets.filter((entry) => entry.file === workerFile);
      expect(workerOpensAfterMain).toHaveLength(1);
      // 主轮应有 desktop_screen（且无重复），同时保留 login
      const mainTools = workerOpensAfterMain[0]!.tools;
      expect(mainTools.filter((n) => n === "desktop_screen")).toHaveLength(1);
      expect(mainTools.filter((n) => n === "login")).toHaveLength(1);

      hob.runtime.jobs.startSediment(job.id, "检查是否需要沉淀");
      await hob.runtime.jobs.waitIdle();
      const workerOpensAfterSediment = openedWorkerToolSets.filter((entry) => entry.file === workerFile);
      expect(workerOpensAfterSediment).toHaveLength(2);
      const sedimentTools = workerOpensAfterSediment[1]!.tools;
      expect(sedimentTools.includes("desktop_screen")).toBe(false);
      routerEventSpy.mockRestore();

      // 2. 定时任务 check.script 里 tools.$list() 不含 desktop_screen 且无法直接调用 tools.desktop_screen
      const routine = hob.runtime.routines.create({
        assistantId: "hob",
        name: "检查脚本权限",
        instruction: "核对脚本工具列表",
        schedules: ["0 9 * * *"],
        check: {
          script: `node --input-type=module -e 'const list = await tools.$list(); if (list.some(t => t.name === "desktop_screen")) { console.error("unexpected desktop_screen"); process.exit(2); } try { await tools.desktop_screen({ action: "list" }); console.error("unexpected call succeeded"); process.exit(3); } catch {}'`,
          then: "notify",
        },
      });
      const trial = await hob.runtime.routines.trial(routine);
      expect(trial.outcome).toBe("quiet");
    } finally {
      hob.close();
      await desktopd.close();
    }
  });

  it("handles legacy desktopd capabilities, external screen deletion reset, and end-to-end Worker switch routing", async () => {
    // A. 旧镜像 desktop_screen：list 提示升级、use(primary) 正常、create/use(non-primary)/close 均不静默降级
    const legacyDesktopd = await startFakeDesktopd({ capabilities: null });
    const legacyHob = makeHob();
    try {
      enableDesktop(legacyHob, legacyDesktopd.url, legacyDesktopd.token);
      await legacyHob.runtime.desktopScreens.refreshHealth();
      const tool = buildRouterTools(legacyHob.runtime, "hob").find((t) => t.name === "desktop_screen")!;
      const listed = await tool.execute("l1", { action: "list" });
      expect(listed.isError).toBeFalsy();
      expect(resultText(listed)).toContain(UPGRADE_DESKTOP_IMAGE_ERROR);

      const usePrim = await tool.execute("l2", { action: "use", screen_id: "primary" });
      expect(usePrim.isError).toBeFalsy();

      const createFail = await tool.execute("l3", { action: "create", kind: "ephemeral" });
      expect(createFail.isError).toBe(true);
      expect(resultText(createFail)).toContain(UPGRADE_DESKTOP_IMAGE_ERROR);
    } finally {
      legacyHob.close();
      await legacyDesktopd.close();
    }

    // B. 外部删屏后活跃空闲 Router 会话自动切回主屏 + Worker 端到端模型切屏后后续操作精准跟随新屏
    const desktopd = await startFakeDesktopd();
    const hob = makeHob();
    try {
      enableDesktop(hob, desktopd.url, desktopd.token);
      await hob.runtime.desktopScreens.refreshHealth();
      const routerEventSpy = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);

      // 打开 Router 会话并切到长期屏，随后模拟外部 UI 删除该长期屏
      hob.faux.setResponses([text("已就绪")]);
      await hob.runtime.router.send("hob", { text: "开始" });
      await hob.runtime.router.waitIdle("hob");
      const routerDesktop = hob.runtime.router.sessionDesktop("hob")!;
      const named = await hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "named", name: "外删测试屏" });
      const routerTool = buildRouterTools(hob.runtime, "hob").find((t) => t.name === "desktop_screen")!;
      await routerTool.execute("u1", { action: "use", screen_id: named.id });
      expect(routerDesktop.screenId).toBe(named.id);

      await hob.runtime.desktopScreens.deleteScreen(named.id);
      expect(routerDesktop.screenId).toBe("hob");
      expect(hob.runtime.desktopScreens.sessionScreen("hob", "hob")).toBe("hob");

      // Worker 通过真实模型 tool-call 建临时屏 → 调 desktop_screenshot（落在新屏）→ 切回主屏 → 再截图（落在主屏）→ 结束自动删临时屏
      hob.faux.setResponses([
        call("desktop_screen", { action: "create", kind: "ephemeral", name: "端到端临时", isolated: true }),
        call("desktop_screenshot", {}),
        call("desktop_screen", { action: "use", screen_id: "primary" }),
        call("desktop_screenshot", {}),
        call("report", { outcome: "done", result: "切屏链路验证完成" }),
        text("好"),
      ]);
      const job = await hob.runtime.jobs.start("hob", { title: "端到端切屏验证", instruction: "建屏并验证切屏" });
      await hob.runtime.jobs.waitIdle();
      expect(hob.runtime.store.job(job.id)?.status).toBe("done");

      const fileCalls = desktopd.requests
        .filter((r) => r.method === "GET" && /^\/api\/screens\/[^/]+\/screenshot$/.test(r.pathname))
        .map((r) => r.pathname);
      expect(fileCalls).toHaveLength(2);
      expect(fileCalls[0]).toMatch(/^\/api\/screens\/ep-[a-z0-9]{8}\/screenshot$/);
      expect(fileCalls[1]).toBe("/api/screens/hob/screenshot");
      const usedEphId = fileCalls[0]!.split("/")[3]!;
      // 任务结束后该 Worker 自建的临时屏已被自动销毁
      expect(hob.runtime.desktopScreens.resolve(usedEphId)).toBeUndefined();
      expect(desktopd.requests.some((r) => r.method === "DELETE" && r.pathname === `/api/screens/${usedEphId}`)).toBe(true);
      routerEventSpy.mockRestore();
    } finally {
      hob.close();
      await desktopd.close();
    }
  });

  it("formats desktop_screen activity labels and transcript titles in zh-CN and en", () => {
    setLocale("zh-CN");
    expect(activityLabel("desktop_screen", { action: "list" })).toBe("桌面 · 查看屏幕");
    expect(activityLabel("desktop_screen", { action: "create", kind: "named", name: "客户台" })).toBe("桌面 · 创建屏幕 客户台");
    expect(activityLabel("desktop_screen", { action: "use", screen_id: "primary" })).toBe("桌面 · 切回主屏");
    expect(activityLabel("desktop_screen", { action: "use", screen_id: "sc-12345678" })).toBe("桌面 · 切换屏幕");
    expect(activityLabel("desktop_screen", { action: "close", screen_id: "ep-12345678" })).toBe("桌面 · 关闭屏幕");
    expect(toolTitle("desktop_screen", { action: "create", kind: "ephemeral" })).toBe("桌面 · 创建临时屏幕");

    setLocale("en");
    expect(activityLabel("desktop_screen", { action: "list" })).toBe("Desktop · List screens");
    expect(activityLabel("desktop_screen", { action: "use", screen_id: "primary" })).toBe("Desktop · Switch to pri…");
    expect(toolTitle("desktop_screen", { action: "use", screen_id: "primary" })).toBe("Desktop · Switch to primary screen");
    expect(toolTitle("desktop_screen", { action: "close", screen_id: "ep-12345678" })).toBe("Desktop · Close screen");
  });
});

function createFakeLoginPage(url = "https://example.test/login") {
  const filled: Array<{index: number; value: string}> = [];
  const frame = {
    url: () => url,
    evaluate: async (_fn: unknown, field?: {index:number; value:string}) => {
      if (field) { filled.push(field); return true; }
      return [{ ref: "login", hasForm: true, nativeSubmitSafe: true, unsafe: false, signature: "login", submitters: [{ref:"submit", safe:true, explicitUnsafe:false}], fields: [
        { index: 0, ref: "user", type: "text", autocomplete: "username", editable: true },
        { index: 1, ref: "pass", type: "password", autocomplete: "current-password", editable: true },
      ] }];
    },
  };
  const page = {
    url: frame.url, mainFrame: () => frame, frames: () => [frame], isClosed: () => false,
    context: () => ({ pages: () => [], newCDPSession: async () => ({
      detach: async () => {},
      send: async (method:string) => method === "Target.getTargetInfo" ? {targetInfo: {targetId:"tab"}}
        : {frameTree: {frame: {id:"frame",loaderId:"doc",url}}},
    }) }),
  };
  return { page, filled };
}

function installFakeVaultPlugin(
  hob: TestHob,
  options: { onSecret?: () => Promise<void> } = {},
) {
  let listCalls = 0;
  let secretCalls = 0;
  let saveCalls = 0;
  const providerBase = {
    pluginId: "vault",
    providerName: "Fake Vault",
    service: "vault",
    toolName: "vault_tool",
  };
  vi.spyOn(hob.runtime.plugins, "hasCredentialProvider").mockReturnValue(true);
  vi.spyOn(hob.runtime.plugins, "hasPasswordGenerator").mockReturnValue(false);
  vi.spyOn(hob.runtime.plugins, "fillsTotp").mockReturnValue(false);
  vi.spyOn(hob.runtime.plugins, "usesPasskeys").mockReturnValue(false);
  vi.spyOn(hob.runtime.plugins, "supportsPasskeys").mockReturnValue(false);
  vi.spyOn(hob.runtime.plugins, "credentialRolesForPlugin").mockReturnValue(["list", "secret", "save"] as never);
  vi.spyOn(hob.runtime.plugins, "inspectCredentialProviders").mockReturnValue({
    ready: [{
      ...providerBase, service: "vault", tool: "vault_list", role: "list",
      capabilities: { canList: true, canSecret: true, canSave: true, fillTotp: false, usePasskeys: false, supportsPasskeys: false },
    }],
    unavailable: [],
  });
  vi.spyOn(hob.runtime.plugins, "credentialProviders").mockImplementation((_assistantId, role) => {
    if (role === "list" || role === "secret" || role === "save") {
      return [{ ...providerBase, role, toolName: `vault_${role}` }] as never;
    }
    return [];
  });
  vi.spyOn(hob.runtime.plugins, "callCredential").mockImplementation(async (provider: { role?: string }) => {
    if (provider.role === "list") {
      listCalls += 1;
      return {
        logins: [
          {
            id: "cred-fake-1",
            name: "Example Test",
            username: "alice@example.test",
            uris: ["https://example.test/login"],
          },
        ],
      };
    }
    if (provider.role === "secret") {
      secretCalls += 1;
      if (options.onSecret) await options.onSecret();
      return {
        username: "alice@example.test",
        password: "fake-secret-password",
      };
    }
    if (provider.role === "save") {
      saveCalls += 1;
      return { id: "cred-fake-saved" };
    }
    return {};
  });
  return {
    counts: () => ({ listCalls, secretCalls, saveCalls }),
  };
}

describe("ticket 428 QA remediation regressions", () => {
  it("Defect 1a: stopping a job waiting on login approval expires only that job's card, cleans its ephemeral screen, rejects expired card without fetching secrets, and preserves takeover guard", async () => {
    const desktopd = await startFakeDesktopd();
    const hob = makeHob();
    try {
      enableDesktop(hob, desktopd.url, desktopd.token);
      const fakePage = createFakeLoginPage("https://example.test/login");
      const vault = installFakeVaultPlugin(hob);
      vi.spyOn(DesktopToolSession.prototype, "withCurrentPage").mockImplementation(async function (this: DesktopToolSession, fn) {
        return fn(fakePage.page as never, {} as never);
      });

      // 不相关审批 1：Router 会话临时屏上的挂起登录卡
      const routerEph = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "ephemeral",
        name: "会话临时登录",
        loginIsolation: "isolated",
        owner: { kind: "session", sessionKey: "hob", place: {} },
      });
      const unrelatedLoginCard: Approval = {
        id: "q-unrelated-router-login",
        assistantId: "hob",
        title: "登录无关站",
        options: [{ key: "A", label: "已登录" }],
        status: "pending",
        source: "router",
        login: { site: "other.test", reason: "测试无关会话", screenId: routerEph.id },
        createdAt: "2026-12-12T10:00:00.000Z",
      };
      // 不相关审批 2：Router 普通确认卡
      const unrelatedPlainCard: Approval = {
        id: "q-unrelated-router-plain",
        assistantId: "hob",
        title: "无关确认",
        options: [{ key: "A", label: "好" }, { key: "B", label: "不" }],
        status: "pending",
        source: "router",
        createdAt: "2026-12-12T10:00:01.000Z",
      };
      hob.runtime.store.saveApproval(unrelatedLoginCard);
      hob.runtime.store.saveApproval(unrelatedPlainCard);

      // 任务 1：在独立临时屏调用假登录工具，进入 waiting 并产生 fillLogin 待答卡
      hob.faux.setResponses([
        call("login", { action: "password", site: "example.test", reason: "登录测试站" }),
        text("等审批"),
      ]);
      const job1 = await hob.runtime.jobs.start("hob", {
        title: "假登录任务1",
        instruction: "打开测试站并登录",
        desktop: { mode: "ephemeral", loginIsolation: "isolated" },
      });
      const job1ScreenId = job1.desktop?.screenId;
      expect(job1ScreenId).toMatch(/^ep-/);
      await waitFor(() => hob.runtime.store.job(job1.id)?.status === "waiting");
      const job1Card = hob.runtime.store.pendingApprovals().find((a) => a.jobId === job1.id && a.login?.fillLogin);
      expect(job1Card).toBeDefined();
      expect(job1Card?.login?.screenId).toBe(job1ScreenId);
      expect(vault.counts().secretCalls).toBe(0);
      expect(fakePage.filled).toHaveLength(0);

      // 停止任务 1：应安全失效其待答登录卡，并清理该任务的临时屏
      hob.faux.setResponses([text("已停止任务1")]);
      await hob.runtime.jobs.stop(job1.id, "用户取消");
      await hob.runtime.router.waitIdle("hob");
      expect(hob.runtime.store.job(job1.id)?.status).toBe("stopped");
      expect(hob.runtime.store.job(job1.id)?.desktop?.destroyedAt).toBeTruthy();
      expect(hob.runtime.store.approval(job1Card!.id)?.status).toBe("expired");
      expect(hob.runtime.desktopScreens.resolve(job1ScreenId!)).toBeUndefined();
      expect(
        desktopd.requests.some((r) => r.method === "DELETE" && r.pathname === `/api/screens/${job1ScreenId}` && r.search === "?force=1"),
      ).toBe(true);

      // 补答已失效登录卡：必须 409，绝不取密也不碰页面
      const lateRes = await answerApproval(hob.runtime, job1Card!.id, { key: "B", candidateId: "vault:cred-fake-1" });
      expect(lateRes.status).toBe(409);
      expect(vault.counts().secretCalls).toBe(0);
      expect(fakePage.filled).toHaveLength(0);

      // 无关审批与会话临时屏完全不受影响
      expect(hob.runtime.store.approval(unrelatedLoginCard.id)?.status).toBe("pending");
      expect(hob.runtime.store.approval(unrelatedPlainCard.id)?.status).toBe("pending");
      expect(hob.runtime.desktopScreens.resolve(routerEph.id)?.id).toBe(routerEph.id);

      // 接管保护不得放松：用户正接管任务 2 的临时屏时 stop 任务，待答卡仍失效，但屏幕不被强制删掉
      hob.faux.setResponses([
        call("login", { action: "password", site: "example.test", reason: "登录测试站2" }),
        text("等审批2"),
      ]);
      const job2 = await hob.runtime.jobs.start("hob", {
        title: "接管保护任务2",
        instruction: "测试接管护栏",
        desktop: { mode: "ephemeral", loginIsolation: "shared" },
      });
      const job2ScreenId = job2.desktop!.screenId!;
      await waitFor(() => hob.runtime.store.job(job2.id)?.status === "waiting");
      await hob.runtime.router.waitIdle("hob");
      const job2Card = hob.runtime.store.pendingApprovals().find((a) => a.jobId === job2.id && a.login?.fillLogin);
      expect(job2Card).toBeDefined();

      const takeoverClient = takeScreen(hob, job2ScreenId);
      hob.faux.setResponses([text("已停止任务2")]);
      await hob.runtime.jobs.stop(job2.id, "接管中停止");
      await hob.runtime.router.waitIdle("hob");
      expect(hob.runtime.store.job(job2.id)?.status).toBe("stopped");
      expect(hob.runtime.store.approval(job2Card!.id)?.status).toBe("expired");
      // 用户接管中：屏幕仍保留，desktopd 未收到 DELETE
      expect(hob.runtime.desktopScreens.resolve(job2ScreenId)?.id).toBe(job2ScreenId);
      expect(desktopd.requests.some((r) => r.method === "DELETE" && r.pathname === `/api/screens/${job2ScreenId}`)).toBe(false);

      // 用户交还接管后，可正常销毁该屏幕
      hob.runtime.desktopControl.release(takeoverClient, job2ScreenId);
      const afterRelease = await hob.runtime.desktopScreens.deleteScreen(job2ScreenId, { allowStopEphemeralApps: true });
      expect(afterRelease.deleted).toBe(true);
      expect(hob.runtime.desktopScreens.resolve(job2ScreenId)).toBeUndefined();
    } finally {
      hob.close();
      await desktopd.close();
    }
  });

  it("Defect 1b: avoids stop vs in-flight answerApproval race, cleans passkey/capture/done/stuck/failed termination paths", async () => {
    const desktopd = await startFakeDesktopd();
    const hob = makeHob();
    try {
      enableDesktop(hob, desktopd.url, desktopd.token);
      const fakePage = createFakeLoginPage("https://example.test/login");
      vi.spyOn(DesktopToolSession.prototype, "withCurrentPage").mockImplementation(async function (this: DesktopToolSession, fn) {
        return fn(fakePage.page as never, {} as never);
      });

      let resolveSecretEntered!: () => void;
      const secretEntered = new Promise<void>((resolve) => { resolveSecretEntered = resolve; });
      let releaseSecret!: () => void;
      const secretGate = new Promise<void>((resolve) => { releaseSecret = resolve; });
      let gateActive = true;
      const vault = installFakeVaultPlugin(hob, {
        onSecret: async () => {
          if (!gateActive) return;
          resolveSecretEntered();
          await secretGate;
        },
      });

      // 场景 1：stop 与在途 answerApproval(C: 以后都允许) 竞态
      // Router 收到任务提问后通过 ask_user 留住待用户处理态，避免 finishUnansweredQuestions 提前将任务置为 stuck
      hob.faux.setResponses([
        call("login", { action: "password", site: "example.test", reason: "竞态登录" }),
        call("ask_user", { title: "请确认任务登录", options: [{ label: "已处理" }, { label: "取消" }] }),
        text("已停止竞态任务"),
      ]);
      const raceJob = await hob.runtime.jobs.start("hob", {
        title: "在途竞态任务",
        instruction: "测试 stop 与 answerApproval 竞态",
        desktop: { mode: "ephemeral", loginIsolation: "shared" },
      });
      const raceScreenId = raceJob.desktop!.screenId!;
      await waitFor(() => hob.runtime.store.job(raceJob.id)?.status === "waiting");
      await hob.runtime.router.waitIdle("hob");
      const raceCard = hob.runtime.store.pendingApprovals().find((a) => a.jobId === raceJob.id && a.login?.fillLogin)!;
      expect(raceCard).toBeDefined();

      // 发起在途审批（选 C：这个网站以后都允许），阻塞在 secret 读取中
      const ansPromise = answerApproval(hob.runtime, raceCard.id, { key: "C", candidateId: "vault:cred-fake-1" });
      await secretEntered;

      // 同一张卡并发重复答复：立即 409「正在处理中」
      const dupRes = await answerApproval(hob.runtime, raceCard.id, { key: "B", candidateId: "vault:cred-fake-1" });
      expect(dupRes.status).toBe(409);

      // 在途期间触发 jobs.stop：必须等待在途审批收敛，未收敛前绝不提前删屏
      let stopSettled = false;
      const stopPromise = hob.runtime.jobs.stop(raceJob.id, "竞态停止").then(() => { stopSettled = true; });
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(stopSettled).toBe(false);
      expect(desktopd.requests.some((r) => r.method === "DELETE" && r.pathname === `/api/screens/${raceScreenId}`)).toBe(false);

      // 放行 secret 读取：approvalDesktopTarget.assertScreenUnchanged 拦截在填表之前，返回 409，不写浏览器、不落 answered、不记 auto-login，随后 stop 完成并删屏
      gateActive = false;
      releaseSecret();
      const [ansRes] = await Promise.all([ansPromise, stopPromise]);
      await hob.runtime.router.waitIdle("hob");
      expect(ansRes.status).toBe(409);
      expect(stopSettled).toBe(true);
      expect(fakePage.filled).toHaveLength(0);
      expect(hob.runtime.store.approval(raceCard.id)?.status).toBe("expired");
      expect(readLoginAuto(hob.home)).toHaveLength(0);
      expect(hob.runtime.desktopScreens.resolve(raceScreenId)).toBeUndefined();

      // 清理场景 1 Router 的辅助 ask_user 卡，便于后续场景 3 验证 finishUnansweredQuestions
      for (const a of hob.runtime.store.pendingApprovals()) {
        if (a.source === "router") hob.runtime.jobs.expireApproval(a.id);
      }

      // 场景 2：done 终态清理残留任务审批 + 挂载的 PasskeySession + 任务临时屏，且 answerLoginCapture 拒绝已结束任务
      let releaseDone!: () => void;
      const doneGate = new Promise<void>((resolve) => { releaseDone = resolve; });
      hob.faux.setResponses([
        async () => {
          await doneGate;
          return call("report", { outcome: "done", result: "已完成" });
        },
        text("好"),
        text("收到完成"),
      ]);
      const doneJob = await hob.runtime.jobs.start("hob", {
        title: "正常结束清理任务",
        instruction: "测试 done 终态",
        desktop: { mode: "ephemeral", loginIsolation: "shared" },
      });
      const doneScreenId = doneJob.desktop!.screenId!;
      await waitFor(() => hob.runtime.store.job(doneJob.id)?.status === "running");
      const lingeringCapture: Approval = {
        id: "q-done-capture",
        assistantId: "hob",
        title: "保存刚抓到的登录",
        options: [{ key: "A", label: "不保存" }, { key: "B", label: "保存" }],
        status: "pending",
        source: "job",
        jobId: doneJob.id,
        login: {
          site: "example.test",
          reason: "抓取保存",
          screenId: doneScreenId,
          capture: {
            host: "example.test",
            pageUrl: "https://example.test/login",
            username: "alice@example.test",
            providers: [{ provider: "vault", name: "Fake Vault" }],
            state: "pending",
          },
        },
        createdAt: new Date().toISOString(),
      };
      hob.runtime.store.saveApproval(lingeringCapture);
      const disposePasskey = vi.fn(async () => undefined);
      const fakePasskey = {
        ownerJobId: doneJob.id,
        done: new Promise(() => undefined),
        dispose: disposePasskey,
      } as unknown as PasskeySession;
      trackPasskeySession(hob.runtime, "pk-done-job", fakePasskey);
      releaseDone();

      await hob.runtime.jobs.waitIdle();
      await hob.runtime.router.waitIdle("hob");
      expect(hob.runtime.store.job(doneJob.id)?.status).toBe("done");
      expect(hob.runtime.store.approval(lingeringCapture.id)?.status).toBe("expired");
      expect(disposePasskey).toHaveBeenCalledTimes(1);
      expect(passkeySessions(hob.runtime)).toHaveLength(0);
      expect(hob.runtime.desktopScreens.resolve(doneScreenId)).toBeUndefined();
      const captureLate = await answerLoginCapture(hob.runtime, lingeringCapture.id, { action: "save", provider: "vault" });
      expect(captureLate.status).toBe(409);
      expect(vault.counts().saveCalls).toBe(0);

      // 场景 3：stuck 终态（Router 收到登录提问后未答复，finishUnansweredQuestions 自动收尾为 stuck）同样失效登录卡并清理临时屏
      hob.faux.setResponses([
        call("login", { action: "password", site: "example.test", reason: "未答复登录" }),
        text("暂时不处理这个提问"),
        text("收到受阻"),
      ]);
      const stuckJob = await hob.runtime.jobs.start("hob", {
        title: "未答复受阻任务",
        instruction: "测试 stuck 终态",
        desktop: { mode: "ephemeral", loginIsolation: "shared" },
      });
      const stuckScreenId = stuckJob.desktop!.screenId!;
      await hob.runtime.jobs.waitIdle();
      await hob.runtime.router.waitIdle("hob");
      const stuckCards = hob.runtime.store.approvals().filter((a) => a.jobId === stuckJob.id && a.login?.fillLogin);
      expect(stuckCards).toHaveLength(1);
      expect(hob.runtime.store.job(stuckJob.id)?.status).toBe("stuck");
      expect(stuckCards[0]?.status).toBe("expired");
      expect(hob.runtime.desktopScreens.resolve(stuckScreenId)).toBeUndefined();

      // 场景 4：failed 终态（模型调用报错）同样失效任务待答登录卡并清理临时屏
      let releaseFailed!: () => void;
      const failedGate = new Promise<void>((resolve) => { releaseFailed = resolve; });
      hob.faux.setResponses([
        async () => {
          await failedGate;
          return { ...text(""), stopReason: "error" as const, errorMessage: "simulated model failure" };
        },
        { ...text(""), stopReason: "error" as const, errorMessage: "simulated model failure 2" },
        text("收到失败"),
      ]);
      const failedJob = await hob.runtime.jobs.start("hob", {
        title: "失败终态任务",
        instruction: "测试 failed 终态",
        desktop: { mode: "ephemeral", loginIsolation: "shared" },
      });
      const failedScreenId = failedJob.desktop!.screenId!;
      await waitFor(() => hob.runtime.store.job(failedJob.id)?.status === "running");
      const failedCard: Approval = {
        id: "q-failed-login",
        assistantId: "hob",
        title: "失败残留登录卡",
        options: [{ key: "A", label: "已登录" }],
        status: "pending",
        source: "job",
        jobId: failedJob.id,
        login: { site: "example.test", reason: "失败测试", screenId: failedScreenId },
        createdAt: new Date().toISOString(),
      };
      hob.runtime.store.saveApproval(failedCard);
      releaseFailed();
      await hob.runtime.jobs.waitIdle();
      await hob.runtime.router.waitIdle("hob");
      expect(hob.runtime.store.job(failedJob.id)?.status).toBe("failed");
      expect(hob.runtime.store.approval(failedCard.id)?.status).toBe("expired");
      expect(hob.runtime.desktopScreens.resolve(failedScreenId)).toBeUndefined();
    } finally {
      hob.close();
      await desktopd.close();
    }
  });

  it("Defect 2: crash recovery restores exact session ephemeral screen bindings across single chat, topic, group, and multi-pending cards while discarding invalid ephemeral screens", async () => {
    const desktopd = await startFakeDesktopd();
    const hob = makeHob();
    try {
      enableDesktop(hob, desktopd.url, desktopd.token);
      createSecondAssistant(hob, "coder", "开发");
      // 开启 hob 的多话题
      const hobMeta = hob.runtime.store.assistant("hob")!;
      hob.runtime.store.saveAssistant({ ...hobMeta, topics: { enabledAt: "2026-12-01T00:00:00.000Z" } });
      const { topic: topicA } = await hob.runtime.assistantTopics.create("hob", { title: "账号话题" });
      const grp1 = hob.runtime.groups.create({
        name: "登录协作群",
        purpose: "验证群会话恢复",
        ownerId: "hob",
        members: ["hob", "coder"],
      });
      const grp2 = hob.runtime.groups.create({
        name: "成员变更群",
        purpose: "验证移出群成员失效",
        ownerId: "hob",
        members: ["hob", "coder"],
      });

      // hob 单聊先持久绑定一块长期屏，验证重启恢复后挂起登录卡的临时屏优先覆盖旧持久化绑定
      const namedHob = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "named",
        name: "长期旧屏",
        loginIsolation: "shared",
      });
      hob.runtime.desktopScreens.setSessionScreen("hob", namedHob.id);

      // 合法待保留临时屏 1 & 2：hob 单聊两张待答登录卡（旧卡 + 新卡）
      const epOld = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "ephemeral",
        name: "单聊旧登录",
        loginIsolation: "isolated",
        owner: { kind: "session", sessionKey: "hob", place: {} },
      });
      const epNew = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "ephemeral",
        name: "单聊新登录",
        loginIsolation: "isolated",
        owner: { kind: "session", sessionKey: "hob", place: {} },
      });
      const qOld: Approval = {
        id: "q-rec-old",
        assistantId: "hob",
        title: "登录旧站",
        options: [{ key: "A", label: "已登录" }],
        status: "pending",
        source: "router",
        login: { site: "old.test", reason: "旧卡", screenId: epOld.id },
        createdAt: "2026-12-12T08:00:00.000Z",
      };
      const qNew: Approval = {
        id: "q-rec-new",
        assistantId: "hob",
        title: "登录新站",
        options: [{ key: "A", label: "已登录" }],
        status: "pending",
        source: "router",
        login: { site: "new.test", reason: "新卡", screenId: epNew.id },
        createdAt: "2026-12-12T09:00:00.000Z",
      };
      hob.runtime.store.saveApproval(qOld);
      hob.runtime.store.saveApproval(qNew);

      // 合法待保留临时屏 3：hob 助手话题
      const topicKey = sessionKey("hob", { topicId: topicA.id });
      const epTopic = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "ephemeral",
        name: "话题登录",
        loginIsolation: "isolated",
        owner: { kind: "session", sessionKey: topicKey, place: { topicId: topicA.id } },
      });
      const qTopic: Approval = {
        id: "q-rec-topic",
        assistantId: "hob",
        topicId: topicA.id,
        title: "登录话题站",
        options: [{ key: "A", label: "已登录" }],
        status: "pending",
        source: "router",
        login: { site: "topic.test", reason: "话题卡", screenId: epTopic.id },
        createdAt: "2026-12-12T09:10:00.000Z",
      };
      hob.runtime.store.saveApproval(qTopic);

      // 合法待保留临时屏 4：群聊 coder 成员
      const groupKey = sessionKey("coder", { groupId: grp1.id });
      const epGroup = await hob.runtime.desktopScreens.createScreen({
        assistantId: "coder",
        kind: "ephemeral",
        name: "群登录",
        loginIsolation: "isolated",
        owner: { kind: "session", sessionKey: groupKey, place: { groupId: grp1.id } },
      });
      const qGroup: Approval = {
        id: "q-rec-group",
        assistantId: "coder",
        groupId: grp1.id,
        title: "登录群站",
        options: [{ key: "A", label: "已登录" }],
        status: "pending",
        source: "router",
        login: { site: "group.test", reason: "群卡", screenId: epGroup.id },
        createdAt: "2026-12-12T09:20:00.000Z",
      };
      hob.runtime.store.saveApproval(qGroup);

      // 阶段 A：在默认并发配额下（hob 3 块、coder 1 块，共 4 块）模拟重启恢复并验证全部正例 + 答复后落屏路由
      await hob.runtime.router.releaseSessions();
      const restarted = new DesktopScreenManager(hob.runtime);
      (hob.runtime as { desktopScreens: DesktopScreenManager }).desktopScreens = restarted;
      restarted.recover();
      await restarted.refreshHealth();
      await restarted.reconcile();

      // 验证精确恢复：合法 4 块临时屏 + 1 块长期屏均保留，且各会话默认绑定对齐到对应临时屏（非主屏、非旧长期屏）
      expect(restarted.resolve(namedHob.id)?.id).toBe(namedHob.id);
      expect(restarted.resolve(epOld.id)?.id).toBe(epOld.id);
      expect(restarted.resolve(epNew.id)?.id).toBe(epNew.id);
      expect(restarted.resolve(epTopic.id)?.id).toBe(epTopic.id);
      expect(restarted.resolve(epGroup.id)?.id).toBe(epGroup.id);

      expect(restarted.sessionScreen("hob", "hob")).toBe(epNew.id);
      expect(restarted.sessionScreen(topicKey, "hob")).toBe(epTopic.id);
      expect(restarted.sessionScreen(groupKey, "coder")).toBe(epGroup.id);

      // 验证同会话多张挂起登录卡：先打开 hob 会话（此时停在 epNew），答复旧卡 qOld 后下一步浏览器/文件动作必须落在 epOld
      await hob.runtime.router.ensure("hob");
      expect(hob.runtime.router.sessionDesktop("hob")?.screenId).toBe(epNew.id);
      desktopd.requests.length = 0;

      hob.faux.setResponses([
        call("desktop_screenshot", {}),
        text("旧卡后续已执行"),
      ]);
      const ansOld = await answerApproval(hob.runtime, qOld.id, { key: "A" });
      expect(ansOld.status).toBe(200);
      await hob.runtime.router.waitIdle("hob");
      expect(hob.runtime.router.sessionDesktop("hob")?.screenId).toBe(epOld.id);
      expect(desktopd.requests.filter((r) => r.pathname.endsWith("/screenshot")).map((r) => r.pathname)).toEqual([
        `/api/screens/${epOld.id}/screenshot`,
      ]);

      // 再答复新卡 qNew：Router 自动切回 epNew 执行后续操作
      desktopd.requests.length = 0;
      hob.faux.setResponses([
        call("desktop_screenshot", {}),
        text("新卡后续已执行"),
      ]);
      const ansNew = await answerApproval(hob.runtime, qNew.id, { key: "A" });
      expect(ansNew.status).toBe(200);
      await hob.runtime.router.waitIdle("hob");
      expect(hob.runtime.router.sessionDesktop("hob")?.screenId).toBe(epNew.id);
      expect(desktopd.requests.filter((r) => r.pathname.endsWith("/screenshot")).map((r) => r.pathname)).toEqual([
        `/api/screens/${epNew.id}/screenshot`,
      ]);

      // 答复助手话题登录卡与群聊登录卡：各自落在原话题临时屏与原群临时屏
      desktopd.requests.length = 0;
      hob.faux.setResponses([
        call("desktop_screenshot", {}),
        text("话题后续已执行"),
      ]);
      const ansTopic = await answerApproval(hob.runtime, qTopic.id, { key: "A" });
      expect(ansTopic.status).toBe(200);
      await hob.runtime.router.waitIdle("hob", 10_000, { topicId: topicA.id });
      expect(desktopd.requests.filter((r) => r.pathname.endsWith("/screenshot")).map((r) => r.pathname)).toEqual([
        `/api/screens/${epTopic.id}/screenshot`,
      ]);

      desktopd.requests.length = 0;
      hob.faux.setResponses([
        call("desktop_screenshot", {}),
        text("群后续已执行"),
      ]);
      const ansGroup = await answerApproval(hob.runtime, qGroup.id, { key: "A" });
      expect(ansGroup.status).toBe(200);
      await hob.runtime.router.waitIdle("coder", 10_000, { groupId: grp1.id });
      expect(desktopd.requests.filter((r) => r.pathname.endsWith("/screenshot")).map((r) => r.pathname)).toEqual([
        `/api/screens/${epGroup.id}/screenshot`,
      ]);

      // 阶段 B：释放会话后（以上 4 张卡均已答复），构造 6 类反例临时屏（expired / answered / idle / 跨会话错绑 / 群成员已移出 / 崩溃任务）再做一次崩溃恢复，验证全部清扫且绝不无条件保留
      await hob.runtime.router.releaseSessions();
      const afterAnswered = new DesktopScreenManager(hob.runtime);
      (hob.runtime as { desktopScreens: DesktopScreenManager }).desktopScreens = afterAnswered;
      afterAnswered.recover();
      await afterAnswered.refreshHealth();
      await afterAnswered.reconcile();
      // 已答复的 4 块临时屏在本次重启时被回收
      for (const answeredEphId of [epOld.id, epNew.id, epTopic.id, epGroup.id]) {
        expect(afterAnswered.resolve(answeredEphId)).toBeUndefined();
      }

      const epExpired = await afterAnswered.createScreen({
        assistantId: "hob",
        kind: "ephemeral",
        name: "过期卡临时屏",
        loginIsolation: "shared",
        owner: { kind: "session", sessionKey: "hob", place: {} },
      });
      hob.runtime.store.saveApproval({
        id: "q-rec-expired",
        assistantId: "hob",
        title: "过期卡",
        options: [{ key: "A", label: "已登录" }],
        status: "expired",
        source: "router",
        login: { site: "exp.test", reason: "已过期", screenId: epExpired.id },
        createdAt: "2026-12-12T07:00:00.000Z",
      });

      const epAnswered = await afterAnswered.createScreen({
        assistantId: "hob",
        kind: "ephemeral",
        name: "已答卡临时屏",
        loginIsolation: "shared",
        owner: { kind: "session", sessionKey: "hob", place: {} },
      });
      hob.runtime.store.saveApproval({
        id: "q-rec-answered",
        assistantId: "hob",
        title: "已答卡",
        options: [{ key: "A", label: "已登录" }],
        status: "answered",
        chosen: "A",
        source: "router",
        login: { site: "ans.test", reason: "已答", screenId: epAnswered.id },
        createdAt: "2026-12-12T07:05:00.000Z",
        answeredAt: "2026-12-12T07:06:00.000Z",
      });

      const epIdle = await afterAnswered.createScreen({
        assistantId: "hob",
        kind: "ephemeral",
        name: "无登录卡临时屏",
        loginIsolation: "shared",
        owner: { kind: "session", sessionKey: "hob", place: {} },
      });

      const epCrossSession = await afterAnswered.createScreen({
        assistantId: "coder",
        kind: "ephemeral",
        name: "跨会话错绑临时屏",
        loginIsolation: "isolated",
        owner: { kind: "session", sessionKey: groupKey, place: { groupId: grp1.id } },
      });
      const qCrossSession: Approval = {
        id: "q-rec-cross",
        assistantId: "coder",
        title: "跨会话伪造卡",
        options: [{ key: "A", label: "已登录" }],
        status: "pending",
        source: "router",
        login: { site: "cross.test", reason: "跨会话", screenId: epCrossSession.id },
        createdAt: "2026-12-12T09:30:00.000Z",
      };
      hob.runtime.store.saveApproval(qCrossSession);

      const removedGroupKey = sessionKey("coder", { groupId: grp2.id });
      const epRemovedMember = await afterAnswered.createScreen({
        assistantId: "coder",
        kind: "ephemeral",
        name: "被移出成员临时屏",
        loginIsolation: "isolated",
        owner: { kind: "session", sessionKey: removedGroupKey, place: { groupId: grp2.id } },
      });
      const qRemovedMember: Approval = {
        id: "q-rec-removed-member",
        assistantId: "coder",
        groupId: grp2.id,
        title: "移出成员卡",
        options: [{ key: "A", label: "已登录" }],
        status: "pending",
        source: "router",
        login: { site: "removed.test", reason: "群成员已移出", screenId: epRemovedMember.id },
        createdAt: "2026-12-12T09:35:00.000Z",
      };
      hob.runtime.store.saveApproval(qRemovedMember);
      // 模拟重启前 coder 已从 grp2 移出
      hob.runtime.store.saveGroup({ ...hob.runtime.store.group(grp2.id)!, members: ["hob"] });

      const epCrashedJob = await afterAnswered.createScreen({
        assistantId: "coder",
        kind: "ephemeral",
        name: "崩溃任务临时屏",
        loginIsolation: "shared",
        owner: { kind: "job", jobId: "t-crashed-job" },
      });
      hob.runtime.store.saveApproval({
        id: "q-rec-job",
        assistantId: "coder",
        title: "崩溃任务登录卡",
        options: [{ key: "A", label: "已登录" }],
        status: "pending",
        source: "job",
        jobId: "t-crashed-job",
        login: { site: "job.test", reason: "任务崩溃", screenId: epCrashedJob.id },
        createdAt: "2026-12-12T09:40:00.000Z",
      });

      const restartedNeg = new DesktopScreenManager(hob.runtime);
      (hob.runtime as { desktopScreens: DesktopScreenManager }).desktopScreens = restartedNeg;
      restartedNeg.recover();
      await restartedNeg.refreshHealth();
      await restartedNeg.reconcile();

      // 6 个反例临时屏全部被清扫，且长期屏仍在
      expect(restartedNeg.resolve(namedHob.id)?.id).toBe(namedHob.id);
      for (const staleId of [epExpired.id, epAnswered.id, epIdle.id, epCrossSession.id, epRemovedMember.id, epCrashedJob.id]) {
        expect(restartedNeg.resolve(staleId), `stale screen ${staleId} should be removed`).toBeUndefined();
      }
      // 跨会话/移出成员卡答复返回 409，绝不回退主屏
      expect((await answerApproval(hob.runtime, qCrossSession.id, { key: "A" })).status).toBe(409);
      expect((await answerApproval(hob.runtime, qRemovedMember.id, { key: "A" })).status).toBe(409);
    } finally {
      hob.close();
      await desktopd.close();
    }
  });

  it("Item 3: integrates managed-app delete guards across Router/Worker ephemeral close, offline tombstone reconcile, named confirmation, and group/topic tool coexistence", async () => {
    const desktopd = await startFakeDesktopd();
    const hob = makeHob();
    try {
      enableDesktop(hob, desktopd.url, desktopd.token);
      createSecondAssistant(hob, "coder", "开发");
      installFakeVaultPlugin(hob);

      // 1. Router 关闭自己的临时屏：允许级联停止一次性 GUI 应用 (?force=1)，但不绕过接管与待答登录卡护栏
      const routerSession = new DesktopToolSession(hob.runtime, "hob", false, undefined, false, undefined, undefined, { place: {} });
      const routerTools = buildRouterTools(hob.runtime, "hob", undefined, undefined, undefined, routerSession);
      const screenTool = routerTools.find((t) => t.name === "desktop_screen")!;
      expect(screenTool).toBeDefined();

      const createRes = await screenTool.execute("c-eph", { action: "create", kind: "ephemeral", name: "带应用临时屏" });
      const routerEphId = extractScreenId(resultText(createRes), "ep-");
      desktopd.setManagedApps(routerEphId, ["temp-gui"]);

      // 接管中：仍被拦截
      const client = takeScreen(hob, routerEphId);
      const takenClose = await screenTool.execute("c-taken", { action: "close", screen_id: routerEphId });
      expect(resultText(takenClose)).toContain("接管");
      expect(hob.runtime.desktopScreens.resolve(routerEphId)?.id).toBe(routerEphId);
      hob.runtime.desktopControl.release(client, routerEphId);

      // 有挂起登录卡：仍被拦截
      const holdCard: Approval = {
        id: "q-hold-eph",
        assistantId: "hob",
        title: "待答登录",
        options: [{ key: "A", label: "已登录" }],
        status: "pending",
        source: "router",
        login: { site: "hold.test", reason: "占屏", screenId: routerEphId },
        createdAt: new Date().toISOString(),
      };
      hob.runtime.store.saveApproval(holdCard);
      const loginBlocked = await screenTool.execute("c-login-block", { action: "close", screen_id: routerEphId });
      expect(resultText(loginBlocked)).toContain("登录");
      expect(hob.runtime.desktopScreens.resolve(routerEphId)?.id).toBe(routerEphId);
      hob.runtime.jobs.expireApproval(holdCard.id);

      // 护栏解除后：成功级联删除 (?force=1)
      const okClose = await screenTool.execute("c-ok", { action: "close", screen_id: routerEphId });
      expect(resultText(okClose)).toContain("已关闭");
      expect(hob.runtime.desktopScreens.resolve(routerEphId)).toBeUndefined();
      expect(
        desktopd.requests.some((r) => r.method === "DELETE" && r.pathname === `/api/screens/${routerEphId}` && r.search === "?force=1"),
      ).toBe(true);

      // 2. 离线关闭带常驻应用的临时屏：tombstone 持久化 forceDelete=true，恢复连通后 reconcile 携带 ?force=1 补删
      const offCreate = await screenTool.execute("c-off", { action: "create", kind: "ephemeral", name: "离线临时屏" });
      const offEphId = extractScreenId(resultText(offCreate), "ep-");
      desktopd.setManagedApps(offEphId, ["offline-gui"]);
      await hob.runtime.desktopScreens.refreshHealth();
      desktopd.setOffline(true);

      const offClose = await screenTool.execute("c-off-close", { action: "close", screen_id: offEphId });
      expect(resultText(offClose)).toContain("已关闭");
      expect(hob.runtime.desktopScreens.resolve(offEphId)).toBeUndefined();

      // 模拟重连并执行 reconcile：应携带 ?force=1 补删远端屏幕
      desktopd.requests.length = 0;
      desktopd.setOffline(false);
      await hob.runtime.desktopScreens.refreshHealth();
      await hob.runtime.desktopScreens.reconcile();
      expect(
        desktopd.requests.some((r) => r.method === "DELETE" && r.pathname === `/api/screens/${offEphId}` && r.search === "?force=1"),
      ).toBe(true);

      // 3. 长期屏 named：有运行中常驻应用时，预检拦截不出卡；出卡后再起应用，确认答复 A 也 409 拦截；停掉应用后不带 ?force=1 删除
      const namedCreate = await screenTool.execute("c-named", { action: "create", kind: "named", name: "常驻办公屏" });
      const namedId = extractScreenId(resultText(namedCreate), "sc-");
      desktopd.setManagedApps(namedId, ["thunderbird"]);

      const preBlocked = await screenTool.execute("c-named-pre", { action: "close", screen_id: namedId });
      expect(resultText(preBlocked)).toContain("常驻应用");
      expect(hob.runtime.store.pendingApprovals().filter((a) => a.desktopScreenDelete?.screenId === namedId)).toHaveLength(0);

      desktopd.setManagedApps(namedId, []);
      const askDel = await screenTool.execute("c-named-ask", { action: "close", screen_id: namedId });
      expect(resultText(askDel)).toContain("确认");
      const delCard = hob.runtime.store.pendingApprovals().find((a) => a.desktopScreenDelete?.screenId === namedId)!;
      expect(delCard).toBeDefined();

      // 出卡后再起常驻应用：答复 A 仍被 409 拦截，且绝不带 ?force=1
      desktopd.setManagedApps(namedId, ["late-app"]);
      const blockedAns = await answerApproval(hob.runtime, delCard.id, { key: "A" });
      expect(blockedAns.status).toBe(409);
      expect(hob.runtime.desktopScreens.resolve(namedId)?.id).toBe(namedId);
      expect(desktopd.requests.some((r) => r.method === "DELETE" && r.pathname === `/api/screens/${namedId}`)).toBe(false);

      // 停掉应用后答复 A：正常删除且不带 ?force=1
      desktopd.setManagedApps(namedId, []);
      hob.faux.setResponses([text("已收到删除结果")]);
      const okAns = await answerApproval(hob.runtime, delCard.id, { key: "A" });
      expect(okAns.status).toBe(200);
      await hob.runtime.router.waitIdle("hob");
      expect(hob.runtime.desktopScreens.resolve(namedId)).toBeUndefined();
      expect(
        desktopd.requests.some((r) => r.method === "DELETE" && r.pathname === `/api/screens/${namedId}` && r.search === ""),
      ).toBe(true);
      await routerSession.dispose();

      // 4. Worker 关闭自己创建的临时屏（带运行中常驻应用）：允许级联 ?force=1 删除
      let workerEphId = "";
      let releaseWorker!: () => void;
      const workerGate = new Promise<void>((resolve) => { releaseWorker = resolve; });
      hob.faux.setResponses([
        async () => {
          await workerGate;
          return call("desktop_screen", { action: "close", screen_id: workerEphId });
        },
        call("report", { outcome: "done", result: "Worker 已关闭带应用的临时屏" }),
        text("完成"),
      ]);
      const workerJob = await hob.runtime.jobs.start("hob", {
        title: "Worker关带应用临时屏",
        instruction: "测试 Worker 关闭临时屏",
        desktop: { mode: "ephemeral", loginIsolation: "shared" },
      });
      workerEphId = workerJob.desktop!.screenId!;
      desktopd.setManagedApps(workerEphId, ["worker-gui"]);
      releaseWorker();
      await hob.runtime.jobs.waitIdle();
      await hob.runtime.router.waitIdle("hob");
      expect(hob.runtime.store.job(workerJob.id)?.status).toBe("done");
      expect(hob.runtime.desktopScreens.resolve(workerEphId)).toBeUndefined();
      expect(
        desktopd.requests.some((r) => r.method === "DELETE" && r.pathname === `/api/screens/${workerEphId}` && r.search === "?force=1"),
      ).toBe(true);

      // 5. 群综合与群话题同时暴露 desktop_screen  / desktop_app / login，无遗漏无重复
      const grp = hob.runtime.groups.create({
        name: "全能力群",
        purpose: "验证合并后群工具共存",
        ownerId: "hob",
        members: ["hob", "coder"],
      });
      const grpTopic = hob.runtime.groups.createTopic(grp.id, "桌面子话题");

      const opened: Array<{ file: string; allowed: string[]; custom: string[] }> = [];
      const originalOpen = hob.runtime.pi.open.bind(hob.runtime.pi);
      vi.spyOn(hob.runtime.pi, "open").mockImplementation(async (options) => {
        opened.push({
          file: fileOf(options.log),
          allowed: [...(options.tools ?? [])],
          custom: (options.customTools ?? []).map((t) => t.name),
        });
        return originalOpen(options);
      });

      await hob.runtime.router.ensure("hob", { groupId: grp.id });
      await hob.runtime.router.ensure("hob", { groupId: grpTopic.id });

      const groupSession = opened.find((o) => o.file.includes(`/groups/${grp.id}/`))!;
      const topicSession = opened.find((o) => o.file.includes(`/groups/${grpTopic.id}/`))!;
      expect(groupSession).toBeDefined();
      expect(topicSession).toBeDefined();

      const expectedTools = [
        "desktop_screen",
        "desktop_app",
        "desktop_window",
        "desktop_screenshot",
        "desktop_action",
        "login",
      ];
      for (const session of [groupSession, topicSession]) {
        expect(session.allowed).toEqual(expect.arrayContaining(expectedTools));
        expect(session.custom).toEqual(expect.arrayContaining(expectedTools));
        for (const name of expectedTools) {
          expect(session.allowed.filter((n) => n === name), `duplicate allowed tool ${name}`).toHaveLength(1);
          expect(session.custom.filter((n) => n === name), `duplicate custom tool ${name}`).toHaveLength(1);
        }
      }
    } finally {
      hob.close();
      await desktopd.close();
    }
  });

  it("Cross-integration: #427/#428 screen security on desktop_window/desktop_exec (A->B->A generation, per-screen takeover & redaction, exec=false group gating)", async () => {
    const desktopd = await startFakeDesktopd();
    const hob = makeHob();
    try {
      enableDesktop(hob, desktopd.url, desktopd.token);
      await hob.runtime.desktopScreens.refreshHealth();

      // 开启 Router 会话以取得真实 DesktopToolSession 与全部工具
      await hob.runtime.router.ensure("hob");
      const routerDesktop = hob.runtime.router.sessionDesktop("hob")!;
      const screenTool = buildRouterTools(hob.runtime, "hob").find((t) => t.name === "desktop_screen")!;
      const [shotTool, actionTool, winTool] = routerDesktop.tools();
      const execTool = { execute: (_id: string, _args?: unknown) => routerDesktop.computer().then(
        () => ({ isError: false, content: [{ type: "text" as const, text: "" }] }),
        (error: Error) => ({ isError: true, content: [{ type: "text" as const, text: error.message }] }),
      ) };

      const namedRes = await screenTool.execute("c-named", {
        action: "create",
        kind: "named",
        name: "窗口隔离屏",
        isolated: true,
        switch: false,
      });
      expect(namedRes.isError).toBeFalsy();
      const screenB = extractScreenId(resultText(namedRes), "sc-");

      // 1. A -> B -> A 切屏代次失效：通过真实 desktop_screen(use) 往返切屏，挂起中的 desktop_window / desktop_screenshot / desktop_action / desktop_exec 均被拦在发出实际请求前
      const ops: Array<{ label: string; run: () => Promise<any>; endpoint: RegExp }> = [
        {
          label: "desktop_window.focus",
          run: () => winTool!.execute("aba-win", { action: "focus", window_id: "0x01c00001" }),
          endpoint: /^\/api\/screens\/hob\/windows\/0x01c00001\/focus$/,
        },
        {
          label: "desktop_screenshot",
          run: () => shotTool!.execute("aba-shot", {}),
          endpoint: /^\/api\/screens\/hob\/screenshot$/,
        },
        {
          label: "desktop_action",
          run: () => actionTool!.execute("aba-act", { actions: [{ type: "click", x: 10, y: 10 }] }),
          endpoint: /^\/api\/screens\/hob\/input$/,
        },
        {
          label: "desktop 上的命令",
          run: () => execTool.execute("aba-exec", { command: "echo hi" }),
          endpoint: /^\/link\//,
        },
      ];

      for (const op of ops) {
        desktopd.requests.length = 0;
        let entered!: () => void;
        let release!: () => void;
        const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
        const gate = new Promise<void>((resolve) => { release = resolve; });

        let spy: ReturnType<typeof vi.spyOn>;
        if (op.label === "desktop_window.focus") {
          hob.runtime.desktopScreens.resetHealth();
          const origRefresh = hob.runtime.desktopScreens.refreshHealth.bind(hob.runtime.desktopScreens);
          let blockedOnce = false;
          spy = vi.spyOn(hob.runtime.desktopScreens, "refreshHealth").mockImplementation(async (sig) => {
            if (!blockedOnce) {
              blockedOnce = true;
              entered();
              await gate;
            }
            return origRefresh(sig);
          });
        } else {
          const origReady = hob.runtime.desktopScreens.ensureScreenReady.bind(hob.runtime.desktopScreens);
          let blockedOnce = false;
          spy = vi.spyOn(hob.runtime.desktopScreens, "ensureScreenReady").mockImplementation(async (id, mode, sig) => {
            if (!blockedOnce) {
              blockedOnce = true;
              entered();
              await gate;
            }
            return origReady(id, mode, sig);
          });
        }

        const pending = op.run();
        await enteredPromise;
        // 经由 #428 desktop_screen 真实执行 A -> B -> A 切屏
        const toB = await screenTool.execute("use-b", { action: "use", screen_id: screenB });
        expect(toB.isError).toBeFalsy();
        const backA = await screenTool.execute("use-a", { action: "use", screen_id: "primary" });
        expect(backA.isError).toBeFalsy();
        expect(routerDesktop.screenId).toBe("hob");

        release();
        const res = await pending;
        spy.mockRestore();

        expect(res.isError, `${op.label} should fail on A->B->A`).toBe(true);
        expect(resultText(res)).toContain("当前会话已切换云桌面屏幕");
        expect(desktopd.requests.some((r) => op.endpoint.test(r.pathname))).toBe(false);
      }

      // 2. 按屏接管隔离与按屏脱敏（#427）：接管 B 不影响主屏 A，切到 B 后受 B 接管保护；A/B 窗口标题仅抹除对应屏幕的已填密钥
      rememberFilledSecret(hob.runtime, "hob", "PrimaryOnlySecret#99");
      rememberFilledSecret(hob.runtime, screenB, "IsolatedOnlySecret#88");
      desktopd.setWindowTitle("hob", "Inbox PrimaryOnlySecret#99 & IsolatedOnlySecret#88");
      desktopd.setWindowTitle(screenB, "Portal IsolatedOnlySecret#88 & PrimaryOnlySecret#99");

      const clientB = takeScreen(hob, screenB, "22222222-2222-4222-8222-222222222222");
      // 主屏未被接管，可列出主屏窗口，且只脱敏主屏密钥
      const listA = await winTool!.execute("list-a", { action: "list" });
      expect(listA.isError).toBeFalsy();
      expect(resultText(listA)).not.toContain("PrimaryOnlySecret#99");
      expect(resultText(listA)).toContain("••••");
      expect(resultText(listA)).toContain("IsolatedOnlySecret#88");

      // 切到 B 后 B 正在被用户接管：窗口、截图、动作、命令均被拒
      await screenTool.execute("use-b-2", { action: "use", screen_id: screenB });
      for (const [id, tool, params] of [
        ["tk-w", winTool!, { action: "list" }],
        ["tk-s", shotTool!, {}],
        ["tk-a", actionTool!, { actions: [{ type: "click", x: 5, y: 5 }] }],
        ["tk-e", execTool, { command: "pwd" }],
      ] as const) {
        const res = await tool.execute(id, params);
        expect(res.isError).toBe(true);
        expect(resultText(res)).toContain("用户正在操作云桌面");
      }

      // 释放 B 接管后，列出 B 窗口仅脱敏 B 密钥
      hob.runtime.desktopControl.release(clientB, screenB);
      hob.runtime.desktopControl.disconnected(clientB, screenB);
      const listB = await winTool!.execute("list-b", { action: "list" });
      expect(listB.isError).toBeFalsy();
      expect(resultText(listB)).not.toContain("IsolatedOnlySecret#88");
      expect(resultText(listB)).toContain("••••");
      expect(resultText(listB)).toContain("PrimaryOnlySecret#99");

      // 3. 群聊中 exec=false 的成员隐藏 desktop_window/desktop_screenshot/desktop_action/desktop_exec/desktop_app，但保留 desktop_screen/login
      const base = hob.runtime.store.assistant("hob")!;
      hob.runtime.store.saveAssistant({
        ...base,
        id: "noexec",
        name: "无执行助手",
        duty: "纯沟通与文档",
        primary: false,
        pinned: false,
        abilities: { exec: false, write: false, image: false },
      });
      const grp = hob.runtime.groups.create({
        name: "权限边界群",
        purpose: "验证 exec=false 群工具裁剪",
        ownerId: "hob",
        members: ["hob", "noexec"],
      });
      const opened: Array<{ file: string; allowed: string[]; custom: string[] }> = [];
      const origOpen = hob.runtime.pi.open.bind(hob.runtime.pi);
      vi.spyOn(hob.runtime.pi, "open").mockImplementation(async (options) => {
        opened.push({
          file: fileOf(options.log),
          allowed: [...(options.tools ?? [])],
          custom: (options.customTools ?? []).map((t) => t.name),
        });
        return origOpen(options);
      });
      await hob.runtime.router.ensure("noexec", { groupId: grp.id });
      const noexecGroup = opened.find((o) => o.file.includes(`/groups/${grp.id}/`) && o.file.includes("noexec"))!;
      expect(noexecGroup).toBeDefined();
      for (const kept of ["desktop_screen", "login"]) {
        expect(noexecGroup.allowed.filter((n) => n === kept)).toHaveLength(1);
        expect(noexecGroup.custom.filter((n) => n === kept)).toHaveLength(1);
      }
      for (const hidden of ["desktop_window", "desktop_screenshot", "desktop_action", "desktop_exec", "desktop_app"]) {
        expect(noexecGroup.allowed).not.toContain(hidden);
        expect(noexecGroup.custom).not.toContain(hidden);
      }
    } finally {
      hob.close();
      await desktopd.close();
    }
  });
});

describe("ticket 433: irrelevant args run as usual; only conflicting intent still errors", () => {
  it("close/use/list with all optional fields filled execute normally, while use/update with isolated:true still error", async () => {
    const desktopd = await startFakeDesktopd();
    const hob = makeHob();
    try {
      enableDesktop(hob, desktopd.url, desktopd.token);
      await hob.runtime.desktopScreens.refreshHealth();

      hob.faux.setResponses([text("你好")]);
      await hob.runtime.router.send("hob", { text: "启动会话" });
      await hob.runtime.router.waitIdle("hob");
      const sessionDesktop = hob.runtime.router.sessionDesktop("hob")!;

      // 模拟真实管线：stripEmptyToolArgs 的 prepareArguments 去掉空值后过校验，再执行
      const [screenTool] = stripEmptyToolArgs(
        buildRouterTools(hob.runtime, "hob").filter((t) => t.name === "desktop_screen"),
      );
      const runTool = async (id: string, args: Record<string, unknown>) => {
        const prepared = screenTool.prepareArguments!(args);
        const validated = validateToolArguments(screenTool as never, {
          type: "toolCall", id, name: screenTool.name, arguments: prepared as Record<string, unknown>,
        });
        return screenTool.execute(id, validated);
      };

      const created = await runTool("r-create", { action: "create", kind: "ephemeral", switch: false });
      expect(created.isError).toBeFalsy();
      const ephId = extractScreenId(resultText(created), "ep-");

      // create：模型把用不上的代理、时区、语言都填成 null（schema 为 update 清除而允许 null），当作没传
      const createdWithNulls = await runTool("r-create-null", {
        action: "create", kind: "ephemeral", switch: false, isolated: false, name: "", purpose: "演示录制",
        proxy: null, proxy_preset: null, timezone: null, lang: null,
      });
      expect(createdWithNulls.isError).toBeFalsy();

      // list：填满可选参数照常执行（list 不做多余参数检查）
      const listed = await runTool("r-list", {
        action: "list", kind: "ephemeral", name: "", purpose: "", isolated: false,
        proxy_preset: null, proxy: null, timezone: null, lang: null, switch: false, screen_id: ephId,
      });
      expect(listed.isError).toBeFalsy();
      expect(resultText(listed)).toContain("云桌面屏幕列表");

      // use：isolated:false 等于默认值，当没填；kind、switch 等用不上的被忽略，结果里附一句
      const used = await runTool("r-use", {
        action: "use", screen_id: "primary", kind: "named", name: "", purpose: "",
        isolated: false, switch: false, proxy: null, proxy_preset: null, timezone: null, lang: null,
      });
      expect(used.isError).toBeFalsy();
      expect(sessionDesktop.screenId).toBe("hob");
      expect(resultText(used)).toContain("已忽略");

      // close：填满参数照常执行，临时屏被关闭，结果里附一句「已忽略」
      const closed = await runTool("r-close", {
        action: "close", screen_id: ephId, kind: "ephemeral", name: "", purpose: "",
        isolated: false, switch: false, proxy: null, proxy_preset: null, timezone: null, lang: null,
      });
      expect(closed.isError).toBeFalsy();
      expect(resultText(closed)).toContain("已忽略");
      expect(hob.runtime.desktopScreens.resolve(ephId)).toBeUndefined();

      // 对照：use 带 isolated:true（不是默认值，表达改隔离方式的意图）仍报错
      const badUse = await runTool("r-bad-use", { action: "use", screen_id: "primary", isolated: true });
      expect(badUse.isError).toBe(true);
      expect(resultText(badUse)).toContain("不可修改");

      // 对照：update 带 isolated:true 仍报错
      const badUpdate = await runTool("r-bad-update", { action: "update", screen_id: "primary", isolated: true });
      expect(badUpdate.isError).toBe(true);
      expect(resultText(badUpdate)).toContain("不可修改");
    } finally {
      hob.close();
      await desktopd.close();
    }
  });
});
