import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "../../shared/i18n.ts";
import { MULTI_SCREEN_CAPABILITIES } from "../src/desktop-screens.ts";
import { DESKTOP_APPS_CAPABILITY, DesktopToolSession, desktopScreenUsers, openDesktopBrowser } from "../src/desktop-tools.ts";
import { DESKTOP_WINDOWS_CAPABILITY, applyCoordScale, parseScreenshotMetaHeader } from "../src/desktop-windows.ts";
import { activityLabel } from "../src/router-activity.ts";
import { writeSecret } from "../src/secrets.ts";
import { toolTitle } from "../src/transcript.ts";
import { call, makeHob, text, type TestHob } from "./helpers.ts";
import { existsSync, fileOf } from "./stored-files.ts";

// 1x1 有效 PNG
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
  "base64",
);

interface MockWindow {
  id: string;
  title: string;
  wmClass: string;
  pid: number;
  x: number;
  y: number;
  width: number;
  height: number;
  active: boolean;
  focused: boolean;
  minimized: boolean;
  maximized: boolean;
  resistClose?: boolean;
}

interface RecordedRequest {
  method: string;
  pathname: string;
  search: string;
  body: unknown;
}

interface MockDesktopd {
  url: string;
  token: string;
  requests: RecordedRequest[];
  screens: Map<string, { running: boolean; browserRunning: boolean; windows: MockWindow[] }>;
  setCapabilities: (next: string[] | null) => void;
  setInputDelayMs: (ms: number) => void;
  close: () => Promise<void>;
}

async function startMockDesktopd(options: { capabilities?: string[] | null; token?: string } = {}): Promise<MockDesktopd> {
  const token = options.token ?? "win-mock-token";
  let capabilities: string[] | null = options.capabilities === undefined
    ? [...MULTI_SCREEN_CAPABILITIES, "screen-files", "exec", DESKTOP_APPS_CAPABILITY, DESKTOP_WINDOWS_CAPABILITY]
    : options.capabilities;
  let inputDelayMs = 0;

  const screens = new Map<string, { running: boolean; browserRunning: boolean; windows: MockWindow[] }>([
    [
      "hob",
      {
        running: true,
        browserRunning: true,
        windows: [
          {
            id: "0x01c00004",
            title: "文档编辑器 - Demo",
            wmClass: "mousepad.Mousepad",
            pid: 1423,
            x: 140,
            y: 60,
            width: 800,
            height: 600,
            active: true,
            focused: true,
            minimized: false,
            maximized: false,
          },
          {
            id: "0x01c00009",
            title: "计算器",
            wmClass: "galculator.Galculator",
            pid: 1500,
            x: 20,
            y: 40,
            width: 300,
            height: 240,
            active: false,
            focused: false,
            minimized: true,
            maximized: false,
          },
        ],
      },
    ],
  ]);

  const requests: RecordedRequest[] = [];
  const readJson = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8").trim();
    return raw ? JSON.parse(raw) : {};
  };
  const sendJson = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(body));
  };
  const sendError = (res: ServerResponse, status: number, code: string, message: string) => {
    sendJson(res, status, { error: { code, message } });
  };
  const encodeHeaderJson = (val: unknown) =>
    JSON.stringify(val).replace(/[^\x20-\x7e]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);

  const server: Server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      return sendError(res, 401, "unauthorized", "缺 Bearer 令牌");
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;
    const method = req.method ?? "GET";
    const body = method === "POST" || method === "PATCH" ? await readJson(req) : undefined;
    requests.push({ method, pathname, search: url.search, body });

    if (method === "GET" && pathname === "/api/health") {
      return sendJson(res, 200, {
        version: capabilities?.includes(DESKTOP_WINDOWS_CAPABILITY) ? "2.0.0" : "1.0.0-legacy",
        display: { width: 1280, height: 800 },
        maxScreens: 6,
        ...(capabilities !== null ? { capabilities } : {}),
        screens: [...screens.entries()]
          .filter(([, s]) => s.running)
          .map(([id, s]) => ({
            id,
            browserRunning: s.browserRunning,
            viewers: 0,
            cdpClients: 0,
            lastActiveAt: new Date().toISOString(),
          })),
      });
    }

    const startM = /^\/api\/screens\/([^/]+)\/start$/.exec(pathname);
    if (method === "POST" && startM) {
      const id = decodeURIComponent(startM[1]!);
      const cur = screens.get(id);
      if (cur) cur.running = true;
      else screens.set(id, { running: true, browserRunning: false, windows: [] });
      return sendJson(res, 200, {});
    }

    const browserStartM = /^\/api\/screens\/([^/]+)\/browser\/start$/.exec(pathname);
    if (method === "POST" && browserStartM) {
      const id = decodeURIComponent(browserStartM[1]!);
      const cur = screens.get(id) ?? { running: true, browserRunning: true, windows: [] };
      cur.running = true;
      cur.browserRunning = true;
      screens.set(id, cur);
      return sendJson(res, 200, { cdp: `/cdp/${id}` });
    }

    const browserFocusM = /^\/api\/screens\/([^/]+)\/browser\/focus$/.exec(pathname);
    if (method === "POST" && browserFocusM) {
      return sendJson(res, 200, {});
    }

    const winListM = /^\/api\/screens\/([^/]+)\/windows$/.exec(pathname);
    if (method === "GET" && winListM) {
      if (!capabilities?.includes(DESKTOP_WINDOWS_CAPABILITY)) {
        return sendError(res, 404, "not_found", "接口不存在");
      }
      const id = decodeURIComponent(winListM[1]!);
      const s = screens.get(id);
      if (!s || !s.running) {
        return sendJson(res, 200, { screenRunning: false, display: { width: 1280, height: 800 }, activeWindowId: null, windows: [] });
      }
      const active = s.windows.find((w) => w.active)?.id ?? null;
      return sendJson(res, 200, { screenRunning: true, display: { width: 1280, height: 800 }, activeWindowId: active, windows: s.windows });
    }

    const winActM = /^\/api\/screens\/([^/]+)\/windows\/([^/]+)\/(focus|geometry|close)$/.exec(pathname);
    if (method === "POST" && winActM) {
      if (!capabilities?.includes(DESKTOP_WINDOWS_CAPABILITY)) {
        return sendError(res, 404, "not_found", "接口不存在");
      }
      const id = decodeURIComponent(winActM[1]!);
      const wid = decodeURIComponent(winActM[2]!);
      const act = winActM[3]!;
      const s = screens.get(id);
      if (!s || !s.running) return sendError(res, 404, "not_running", `屏幕 ${id} 没在跑`);
      const win = s.windows.find((w) => w.id === wid);
      if (!win) return sendError(res, 404, "window_not_found", `窗口 ${wid} 不存在或已关闭`);
      if (act === "focus") {
        for (const w of s.windows) { w.active = false; w.focused = false; }
        win.minimized = false;
        win.active = true;
        win.focused = true;
        return sendJson(res, 200, { ok: true, window: win });
      }
      if (act === "geometry") {
        const g = body as { x?: number; y?: number; width?: number; height?: number; state?: string };
        if (g.state === "minimized") { win.minimized = true; win.active = false; win.focused = false; }
        else if (g.state === "maximized") { win.minimized = false; win.maximized = true; win.x = 0; win.y = 0; win.width = 1280; win.height = 764; }
        else {
          win.minimized = false;
          win.maximized = false;
          if (g.x !== undefined) win.x = g.x;
          if (g.y !== undefined) win.y = g.y;
          if (g.width !== undefined) win.width = g.width;
          if (g.height !== undefined) win.height = g.height;
        }
        return sendJson(res, 200, { ok: true, window: win });
      }
      if (act === "close") {
        if (win.resistClose) {
          return sendJson(res, 200, { ok: true, windowId: wid, closed: false, stillOpen: true });
        }
        s.windows = s.windows.filter((w) => w.id !== wid);
        return sendJson(res, 200, { ok: true, windowId: wid, closed: true, stillOpen: false });
      }
    }

    const shotM = /^\/api\/screens\/([^/]+)\/screenshot$/.exec(pathname);
    if (method === "GET" && shotM) {
      const id = decodeURIComponent(shotM[1]!);
      const s = screens.get(id);
      if (!s || !s.running) return sendError(res, 404, "not_running", `屏幕 ${id} 没在跑`);
      const supportsWin = Boolean(capabilities?.includes(DESKTOP_WINDOWS_CAPABILITY));
      if (!supportsWin) {
        res.writeHead(200, { "content-type": "image/png" });
        return res.end(TINY_PNG);
      }
      const wid = url.searchParams.get("windowId");
      const maxWidthRaw = url.searchParams.get("maxWidth");
      const maxWidth = maxWidthRaw ? Number(maxWidthRaw) : null;
      let meta: Record<string, unknown>;
      if (wid) {
        const win = s.windows.find((w) => w.id === wid);
        if (!win) return sendError(res, 404, "window_not_found", `窗口 ${wid} 不存在或已关闭`);
        const outW = maxWidth && win.width > maxWidth ? maxWidth : win.width;
        const outH = maxWidth && win.width > maxWidth ? Math.max(1, Math.round((win.height * outW) / win.width)) : win.height;
        const scale = Number((outW / win.width).toFixed(6));
        meta = {
          mode: "window",
          screen: { width: 1280, height: 800 },
          origin: { x: win.x, y: win.y },
          source: { width: win.width, height: win.height },
          output: { width: outW, height: outH },
          scale,
          scaleX: scale,
          scaleY: Number((outH / win.height).toFixed(6)),
          window: { id: win.id, title: win.title, wmClass: win.wmClass, x: win.x, y: win.y, width: win.width, height: win.height },
        };
      } else if (url.searchParams.has("x")) {
        const rx = Number(url.searchParams.get("x"));
        const ry = Number(url.searchParams.get("y"));
        const rw = Number(url.searchParams.get("w"));
        const rh = Number(url.searchParams.get("h"));
        const outW = maxWidth && rw > maxWidth ? maxWidth : rw;
        const outH = maxWidth && rw > maxWidth ? Math.max(1, Math.round((rh * outW) / rw)) : rh;
        const scale = Number((outW / rw).toFixed(6));
        meta = {
          mode: "region",
          screen: { width: 1280, height: 800 },
          origin: { x: rx, y: ry },
          source: { width: rw, height: rh },
          output: { width: outW, height: outH },
          scale,
          scaleX: scale,
          scaleY: Number((outH / rh).toFixed(6)),
        };
      } else {
        const outW = maxWidth && 1280 > maxWidth ? maxWidth : 1280;
        const outH = maxWidth && 1280 > maxWidth ? Math.max(1, Math.round((800 * outW) / 1280)) : 800;
        const scale = Number((outW / 1280).toFixed(6));
        meta = {
          mode: "screen",
          screen: { width: 1280, height: 800 },
          origin: { x: 0, y: 0 },
          source: { width: 1280, height: 800 },
          output: { width: outW, height: outH },
          scale,
          scaleX: scale,
          scaleY: Number((outH / 800).toFixed(6)),
        };
      }
      res.writeHead(200, { "content-type": "image/png", "x-hob-screenshot-meta": encodeHeaderJson(meta) });
      return res.end(TINY_PNG);
    }

    const inputM = /^\/api\/screens\/([^/]+)\/input$/.exec(pathname);
    if (method === "POST" && inputM) {
      const id = decodeURIComponent(inputM[1]!);
      const s = screens.get(id);
      if (!s || !s.running) return sendError(res, 404, "not_running", `屏幕 ${id} 没在跑`);
      if (inputDelayMs > 0) await new Promise((r) => setTimeout(r, inputDelayMs));
      const payload = body as { windowId?: string };
      if (payload.windowId && capabilities?.includes(DESKTOP_WINDOWS_CAPABILITY)) {
        const win = s.windows.find((w) => w.id === payload.windowId);
        if (!win) return sendError(res, 404, "window_not_found", `窗口 ${payload.windowId} 不存在或已关闭`);
      }
      return sendJson(res, 200, {});
    }

    const filesM = /^\/api\/screens\/([^/]+)\/files$/.exec(pathname);
    if (method === "GET" && filesM) {
      if (!capabilities?.includes("screen-files")) return sendError(res, 404, "not_found", "legacy");
      const id = decodeURIComponent(filesM[1]!);
      return sendJson(res, 200, {
        root: `/data/files/${id}`,
        dir: "",
        entries: [{ name: "demo.txt", path: "inbox/demo.txt", desktopPath: `/data/files/${id}/inbox/demo.txt`, type: "file", size: 12, modifiedAt: "2026-12-13T00:00:00Z" }],
        truncated: false,
        totalBytes: 12,
      });
    }

    const execM = /^\/api\/screens\/([^/]+)\/exec$/.exec(pathname);
    if (method === "POST" && execM) {
      if (!capabilities?.includes("exec")) return sendError(res, 404, "not_found", "legacy");
      return sendJson(res, 200, {
        execId: "exec-1",
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "exec-coexist-ok\n",
        stderr: "",
        truncated: false,
        durationMs: 12,
      });
    }

    if (method === "GET" && pathname === "/api/desktop-apps") {
      if (!capabilities?.includes(DESKTOP_APPS_CAPABILITY)) return sendError(res, 404, "not_found", "legacy");
      return sendJson(res, 200, {
        apps: [
          {
            id: "demo-editor",
            name: "Demo Editor",
            screenId: "hob",
            command: "mousepad",
            cwd: "/data/home",
            autostart: false,
            restartPolicy: "never",
            desiredState: "running",
            status: "running",
            pid: 1423,
            restartCount: 0,
            startedAt: "2026-12-13T00:00:00Z",
            lastExitCode: null,
            lastSignal: null,
            lastError: null,
          },
        ],
      });
    }

    return sendError(res, 404, "not_found", `没有这个接口：${method} ${pathname}`);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    token,
    requests,
    screens,
    setCapabilities(next) { capabilities = next; },
    setInputDelayMs(ms) { inputDelayMs = ms; },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function enableDesktop(hob: TestHob, url: string, token: string): void {
  hob.runtime.settings.setDesktop(hob.runtime.settings.get().revision, { url, enabled: true });
  writeSecret(hob.home, "desktop:token", token);
}

afterEach(() => {
  setLocale("zh-CN");
  vi.restoreAllMocks();
});

describe("Hob 云桌面非浏览器 GUI 窗口工具（P2B-4）", () => {
  it("desktop_action 不再强制切回 Chrome 焦点，显式浏览器打开/聚焦仍保留", async () => {
    const desktopd = await startMockDesktopd();
    const hob = makeHob();
    enableDesktop(hob, desktopd.url, desktopd.token);
    await hob.runtime.desktopScreens.refreshHealth();
    const session = new DesktopToolSession(hob.runtime, "hob", true, "GUI 任务");
    try {
      const actionTool = session.tools().find((t) => t.name === "desktop_action")!;

      // 普通屏幕点击与窗口定向点击均不得触发 browser/focus
      const r1 = await actionTool.execute("a1", { actions: [{ type: "click", x: 100, y: 120 }] });
      expect(r1.isError).not.toBe(true);

      const r2 = await actionTool.execute("a2", {
        window_id: "0x01c00004",
        coord_space: "window",
        actions: [
          { type: "click", x: 50, y: 30 },
          { type: "type", text: "你好，中文内容" },
          { type: "paste", text: "自定义粘贴", keys: "ctrl+shift+v" },
        ],
      });
      expect(r2.isError).not.toBe(true);
      expect(desktopd.requests.some((r) => r.pathname.endsWith("/browser/focus"))).toBe(false);

      // 验证发送给 desktopd 的载荷包含 windowId、coordSpace 与中文/paste 动作
      const lastInput = desktopd.requests.filter((r) => r.pathname === "/api/screens/hob/input").at(-1)!;
      expect(lastInput.body).toEqual({
        windowId: "0x01c00004",
        coordSpace: "window",
        actions: [
          { type: "click", x: 50, y: 30 },
          { type: "type", text: "你好，中文内容" },
          { type: "paste", text: "自定义粘贴", keys: "ctrl+shift+v" },
        ],
      });

      // 显式 openDesktopBrowser 仍正常启动并聚焦浏览器
      await openDesktopBrowser(hob.runtime, "hob");
      expect(desktopd.requests.some((r) => r.pathname === "/api/screens/hob/browser/start")).toBe(true);
      expect(desktopd.requests.some((r) => r.pathname === "/api/screens/hob/browser/focus")).toBe(true);
    } finally {
      await session.dispose();
      await desktopd.close();
      hob.close();
    }
  });

  it("desktop_window 覆盖 list/focus/geometry/close、过期窗口及 desktop_screenshot 裁剪缩放坐标换算", async () => {
    const desktopd = await startMockDesktopd();
    const hob = makeHob();
    enableDesktop(hob, desktopd.url, desktopd.token);
    await hob.runtime.desktopScreens.refreshHealth();
    const session = new DesktopToolSession(hob.runtime, "hob", true, "窗口测试", true);
    try {
      const tools = session.tools();
      const shotTool = tools.find((t) => t.name === "desktop_screenshot")!;
      const actionTool = tools.find((t) => t.name === "desktop_action")!;
      const winTool = tools.find((t) => t.name === "desktop_window")!;

      // list
      const listed = await winTool.execute("w1", { action: "list" });
      expect(listed.isError).not.toBe(true);
      expect(listed.content[0].text).toContain("0x01c00004");
      expect(listed.content[0].text).toContain("文档编辑器 - Demo");
      expect(listed.content[0].text).toContain("最小化");

      // focus
      const focused = await winTool.execute("w2", { action: "focus", window_id: "0x01c00009" });
      expect(focused.isError).not.toBe(true);
      expect(focused.content[0].text).toContain("0x01c00009");
      expect(focused.content[0].text).toContain("聚焦");

      // geometry move/resize + minimize + maximize
      const moved = await winTool.execute("w3", { action: "geometry", window_id: "0x01c00004", x: 100, y: 80, width: 640, height: 480 });
      expect(moved.isError).not.toBe(true);
      expect(moved.content[0].text).toContain("(100, 80)");
      expect(moved.content[0].text).toContain("640x480");

      const badGeom = await winTool.execute("w3b", { action: "geometry", window_id: "0x01c00004", state: "minimized", x: 10 });
      expect(badGeom.isError).toBe(true);

      // 窗口裁剪 + max_width 缩小截图，核对坐标换算说明与 coord_scale 还原
      const winShot = await shotTool.execute("s1", { window_id: "0x01c00004", max_width: 320 });
      expect(winShot.isError).not.toBe(true);
      expect(winShot.content.some((c: any) => c.type === "image")).toBe(true);
      const shotText = winShot.content.find((c: any) => c.type === "text").text as string;
      expect(shotText).toContain("窗口 0x01c00004");
      expect(shotText).toContain("原始尺寸 640x480");
      expect(shotText).toContain("输出图片 320x240");
      expect(shotText).toContain("缩放比 0.5");
      expect(shotText).toContain("coord_scale=0.5");
      const savedPath = /保存到 ([^\s。：]+\.png)/.exec(shotText)?.[1];
      expect(savedPath && existsSync(savedPath)).toBe(true);

      // 配合 coord_scale=0.5 还原缩放图坐标 (50, 40) -> 窗口像素 (100, 80)
      const scaledAct = await actionTool.execute("a1", {
        window_id: "0x01c00004",
        coord_space: "window",
        coord_scale: 0.5,
        actions: [
          { type: "click", x: 50, y: 40 },
          { type: "drag", from: { x: 10, y: 20 }, to: { x: 30, y: 40 } },
        ],
      });
      expect(scaledAct.isError).not.toBe(true);
      const scaledInput = desktopd.requests.filter((r) => r.pathname === "/api/screens/hob/input").at(-1)!;
      expect(scaledInput.body).toEqual({
        windowId: "0x01c00004",
        coordSpace: "window",
        actions: [
          { type: "click", x: 100, y: 80 },
          { type: "drag", from: { x: 20, y: 40 }, to: { x: 60, y: 80 } },
        ],
      });

      // close + 窗口消失后再次操作报 404 错误
      const closed = await winTool.execute("w4", { action: "close", window_id: "0x01c00009" });
      expect(closed.isError).not.toBe(true);
      expect(closed.content[0].text).toContain("已关闭窗口 0x01c00009");

      const staleFocus = await winTool.execute("w5", { action: "focus", window_id: "0x01c00009" });
      expect(staleFocus.isError).toBe(true);
      expect(staleFocus.content[0].text).toContain("不存在或已关闭");

      // region 截图
      const regionShot = await shotTool.execute("s2", { region: { x: 10, y: 20, w: 200, h: 100 } });
      expect(regionShot.isError).not.toBe(true);
      expect(regionShot.content.find((c: any) => c.type === "text").text).toContain("原点 (10, 20)");
    } finally {
      await session.dispose();
      await desktopd.close();
      hob.close();
    }
  });

  it.each([true, false])("screenshot reports verified empty windows (router=%s), preserving query failures", async (router) => {
    const desktopd = await startMockDesktopd();
    const hob = makeHob();
    enableDesktop(hob, desktopd.url, desktopd.token);
    await hob.runtime.desktopScreens.refreshHealth();
    const session = new DesktopToolSession(hob.runtime, "hob", true, "空桌面测试", router);
    try {
      const shot = session.tools().find((t) => t.name === "desktop_screenshot")!;
      const textOf = (result: any) => result.content.find((c: any) => c.type === "text").text;
      const withWindows = await shot.execute("open", {});
      expect(withWindows.isError).not.toBe(true);
      expect(textOf(withWindows)).not.toContain("没有可见的普通应用窗口");

      desktopd.screens.get("hob")!.windows = [];
      desktopd.screens.get("hob")!.running = false;
      for (const params of [{}, { region: { x: 0, y: 0, w: 100, h: 100 } }]) {
        const empty = await shot.execute("empty", params);
        expect(empty.isError).not.toBe(true);
        expect(empty.content.some((c: any) => c.type === "image")).toBe(true);
        expect(textOf(empty)).toContain("没有可见的普通应用窗口");
        expect(textOf(empty)).toContain("网页操作用 browser 工具，它会打开浏览器");
      }
      expect(desktopd.screens.get("hob")!.running).toBe(true);

      const request = hob.runtime.desktop.request.bind(hob.runtime.desktop);
      vi.spyOn(hob.runtime.desktop, "request").mockImplementation((path, options) => {
        if (path.endsWith("/windows")) return Promise.reject(new Error("windows unavailable"));
        return request(path, options);
      });
      const unknown = await shot.execute("unknown", {});
      expect(unknown.isError).not.toBe(true);
      expect(textOf(unknown)).toContain("未能查询窗口列表");
      expect(textOf(unknown)).not.toContain("没有可见的普通应用窗口");
    } finally {
      await session.dispose();
      await desktopd.close();
      hob.close();
    }
  });

  it("旧镜像缺少 windows 能力时：保留原有整屏截图和屏幕坐标输入，窗口操作与新参数明确报升级且绝不误点", async () => {
    const desktopd = await startMockDesktopd({ capabilities: [...MULTI_SCREEN_CAPABILITIES, "screen-files"] });
    const hob = makeHob();
    enableDesktop(hob, desktopd.url, desktopd.token);
    await hob.runtime.desktopScreens.refreshHealth();
    const session = new DesktopToolSession(hob.runtime, "hob", true, "兼容测试");
    try {
      const tools = session.tools();
      const shotTool = tools.find((t) => t.name === "desktop_screenshot")!;
      const actionTool = tools.find((t) => t.name === "desktop_action")!;
      const winTool = tools.find((t) => t.name === "desktop_window")!;

      desktopd.requests.length = 0;

      // 窗口操作与新参数全部前置拦截，不发 /windows、/screenshot、/input，避免误点其他窗口
      for (const res of [
        await winTool.execute("w1", { action: "list" }),
        await winTool.execute("w2", { action: "focus", window_id: "0x01c00004" }),
        await actionTool.execute("a1", { window_id: "0x01c00004", coord_space: "window", actions: [{ type: "click", x: 10, y: 10 }] }),
        await actionTool.execute("a2", { actions: [{ type: "paste", text: "你好" }] }),
        await actionTool.execute("a3", { coord_scale: 0.5, actions: [{ type: "click", x: 10, y: 10 }] }),
      ]) {
        expect(res.isError).toBe(true);
        expect(res.content[0].text).toContain("升级");
        expect(res.content[0].text).toContain("windows");
      }
      // 截图带 window_id / region / max_width 时明确告诉模型下次不要带这些参数，传 {} 即可整屏截
      for (const res of [
        await shotTool.execute("s1", { window_id: "0x01c00004" }),
        await shotTool.execute("s2", { region: { x: 0, y: 0, w: 100, h: 100 } }),
        await shotTool.execute("s3", { max_width: 640 }),
      ]) {
        expect(res.isError).toBe(true);
        expect(res.content[0].text).toContain("升级");
        expect(res.content[0].text).toContain("windows");
        expect(res.content[0].text).toContain("不要带 window_id、region、max_width");
      }
      expect(desktopd.requests.some((r) => r.pathname.includes("/windows"))).toBe(false);
      expect(desktopd.requests.some((r) => r.pathname.includes("/screenshot"))).toBe(false);
      expect(desktopd.requests.some((r) => r.pathname.includes("/input"))).toBe(false);

      // 旧镜像原有无参整屏截图（或仅带无意义的 focus: false）与屏幕绝对坐标动作仍然正常可用
      const legacyShot = await shotTool.execute("s-old", {});
      expect(legacyShot.isError).not.toBe(true);
      expect(legacyShot.content.some((c: any) => c.type === "image")).toBe(true);
      expect(legacyShot.content.find((c: any) => c.type === "text").text).not.toContain("没有可见的普通应用窗口");
      expect(desktopd.requests.some((r) => r.pathname.includes("/windows"))).toBe(false);

      const legacyShotFocusOnly = await shotTool.execute("s-old-focus", { focus: false });
      expect(legacyShotFocusOnly.isError).not.toBe(true);
      expect(legacyShotFocusOnly.content.some((c: any) => c.type === "image")).toBe(true);
      expect(desktopd.requests.filter((r) => r.pathname === "/api/screens/hob/screenshot").at(-1)?.search).toBe("");

      const legacyAct = await actionTool.execute("a-old", { actions: [{ type: "click", x: 20, y: 30 }] });
      expect(legacyAct.isError).not.toBe(true);
      const sent = desktopd.requests.filter((r) => r.pathname === "/api/screens/hob/input").at(-1)!;
      expect(sent.body).toEqual({ actions: [{ type: "click", x: 20, y: 30 }] });
      expect(desktopd.requests.some((r) => r.pathname.endsWith("/browser/focus"))).toBe(false);
    } finally {
      await session.dispose();
      await desktopd.close();
      hob.close();
    }
  });

  it("Router 单聊/话题/群与 Worker 在许可时挂载，禁执行时隐藏且拦执行，文件工具可写 desktop", async () => {
    const desktopd = await startMockDesktopd();
    const hob = makeHob({}, {
      models: [
        { id: "text-only", input: ["text"] },
        { id: "vision-pro", input: ["text", "image"] },
      ],
      settings: {
        models: {
          roster: [
            { ref: "hob-faux/text-only", note: "" },
            { ref: "hob-faux/vision-pro", note: "" },
          ],
          conversation: { ref: "hob-faux/text-only", thinking: "off" },
          work: { ref: "hob-faux/text-only", thinking: "off" },
        },
      },
    });
    enableDesktop(hob, desktopd.url, desktopd.token);
    vi.spyOn(hob.runtime.router, "event").mockResolvedValue();

    try {
      const store = hob.runtime.store;
      const base = store.assistant("hob")!;
      store.saveAssistant({
        ...base,
        id: "member",
        name: "协作成员",
        duty: "协作",
        primary: false,
        pinned: false,
        topics: { enabledAt: "2026-12-01T00:00:00Z" },
      });
      const topic = { id: "t-gui", assistantId: "member", name: "桌面话题", createdAt: "2026-12-01T00:00:00Z" };
      store.saveAssistantTopic(topic);
      const group = hob.runtime.groups.create({ name: "GUI 群", purpose: "测试", ownerId: "hob", members: ["hob", "member"] });
      const groupTopic = hob.runtime.groups.createTopic(group.id, "群话题", "user");

      const opened: { file: string; names: string[] }[] = [];
      const origOpen = hob.runtime.pi.open.bind(hob.runtime.pi);
      vi.spyOn(hob.runtime.pi, "open").mockImplementation(async (opts) => {
        const res = await origOpen(opts);
        opened.push({ file: fileOf(opts.log), names: res.session.getActiveToolNames() });
        return res;
      });

      // 1. 允许执行时：单聊、助手话题、群主综合、群成员、群话题、Worker 全部拥有 3 个窗口/操作工具
      const sSingle = await hob.runtime.router.ensure("hob");
      const sTopic = await hob.runtime.router.ensure("member", { topicId: topic.id });
      const sGroupOwner = await hob.runtime.router.ensure("hob", { groupId: group.id });
      const sGroupMember = await hob.runtime.router.ensure("member", { groupId: group.id });
      const sGroupTopic = await hob.runtime.router.ensure("member", { groupId: groupTopic.id });

      for (const st of [sSingle, sTopic, sGroupOwner, sGroupMember, sGroupTopic]) {
        const names = st.session!.getActiveToolNames();
        expect(names).toEqual(expect.arrayContaining(["desktop_window", "desktop_screenshot", "desktop_action"]));
      }

      hob.faux.setResponses([call("report", { outcome: "done", result: "完成" }), text("完成")]);
      await hob.runtime.jobs.start("hob", { title: "窗口任务", instruction: "测试工具" });
      await hob.runtime.jobs.waitIdle();
      const workerOpen = opened.find((o) => o.file.endsWith("worker.jsonl"))!;
      expect(workerOpen.names).toEqual(expect.arrayContaining(["desktop_window", "desktop_screenshot", "desktop_action"]));

      // 2. 禁执行（abilities.exec=false）：Router 与 Worker 均不注册 desktop_action/desktop_window/desktop_screenshot，
      hob.runtime.router.disposeAll();
      opened.length = 0;
      store.saveAssistant({ ...store.assistant("member")!, abilities: { exec: false, write: true, image: true } });

      const noExecSingle = await hob.runtime.router.ensure("member");
      const noExecGroup = await hob.runtime.router.ensure("member", { groupId: group.id });
      for (const st of [noExecSingle, noExecGroup]) {
        const names = st.session!.getActiveToolNames();
        expect(names).not.toContain("bash");
        expect(names).not.toContain("desktop_action");
        expect(names).not.toContain("desktop_window");
        expect(names).not.toContain("desktop_screenshot");
      }

      hob.faux.setResponses([call("report", { outcome: "done", result: "完成" }), text("完成")]);
      await hob.runtime.jobs.start("member", { title: "禁执行任务", instruction: "只读测试" });
      await hob.runtime.jobs.waitIdle();
      const noExecWorker = opened.find((o) => o.file.endsWith("worker.jsonl"))!;
      expect(noExecWorker.names).not.toContain("bash");
      expect(noExecWorker.names).not.toContain("desktop_action");
      expect(noExecWorker.names).not.toContain("desktop_window");
      expect(noExecWorker.names).not.toContain("desktop_screenshot");

      // 运行时 allowExec 动态回调为 false 时也直接拒绝执行
      let allowed = true;
      const guarded = new DesktopToolSession(hob.runtime, "hob", true, "动态权限", false, undefined, undefined, { allowExec: () => allowed });
      try {
        const gAct = guarded.tools().find((t) => t.name === "desktop_action")!;
        allowed = false;
        const blocked = await gAct.execute("blocked", { actions: [{ type: "wait", ms: 1 }] });
        expect(blocked.isError).toBe(true);
        expect(blocked.content[0].text).toContain("未开启执行能力");
      } finally {
        await guarded.dispose();
      }
    } finally {
      await desktopd.close();
      hob.close();
    }
  });

  it("视觉能力跟随实际会话模型：Router 切模型与 Worker 分别按真实模型返回图片或仅返回路径", async () => {
    const desktopd = await startMockDesktopd();
    const hob = makeHob({}, {
      models: [
        { id: "text-only", input: ["text"] },
        { id: "vision-pro", input: ["text", "image"] },
      ],
      settings: {
        models: {
          roster: [
            { ref: "hob-faux/text-only", note: "" },
            { ref: "hob-faux/vision-pro", note: "" },
          ],
          conversation: { ref: "hob-faux/text-only", thinking: "off" },
          work: { ref: "hob-faux/text-only", thinking: "off" },
        },
      },
    });
    enableDesktop(hob, desktopd.url, desktopd.token);
    await hob.runtime.desktopScreens.refreshHealth();
    vi.spyOn(hob.runtime.router, "event").mockResolvedValue();

    try {
      // 1. Router 初始使用 text-only：不返回 image 块，返回落盘路径与 send_file 提示
      const state = await hob.runtime.router.ensure("hob");
      const routerShotTool = state.desktop!.tools().find((t) => t.name === "desktop_screenshot")!;
      const textOnlyRes = await routerShotTool.execute("r-s1", {});
      expect(textOnlyRes.isError).not.toBe(true);
      expect(textOnlyRes.content.some((c: any) => c.type === "image")).toBe(false);
      expect(textOnlyRes.content[0].text).toContain("当前模型无法查看图片");
      expect(textOnlyRes.content[0].text).toContain("使用 send_file 发送");
      expect(textOnlyRes.content[0].text).toContain(".png");

      // 同一 Router 会话原地切换为视觉模型 vision-pro：立刻返回 image 块
      const visionModel = await hob.runtime.pi.model("hob-faux/vision-pro");
      await state.session!.setModel(visionModel);
      const visionRes = await routerShotTool.execute("r-s2", {});
      expect(visionRes.isError).not.toBe(true);
      expect(visionRes.content.some((c: any) => c.type === "image")).toBe(true);
      expect(visionRes.content.find((c: any) => c.type === "text").text).toContain("使用 send_file 发送");

      // 切回纯文本模型后再次退回仅返回路径
      const textModel = await hob.runtime.pi.model("hob-faux/text-only");
      await state.session!.setModel(textModel);
      const backToText = await routerShotTool.execute("r-s3", {});
      expect(backToText.content.some((c: any) => c.type === "image")).toBe(false);
      expect(backToText.content[0].text).toContain("当前模型无法查看图片");

      // 2. Worker 使用视觉模型 vs 纯文本模型
      hob.faux.setResponses([
        call("desktop_screenshot", {}),
        call("report", { outcome: "done", result: "视觉截图完成" }),
        text("好"),
      ]);
      const visionJob = await hob.runtime.jobs.start("hob", { title: "视觉任务", instruction: "截一张图", model: "hob-faux/vision-pro" });
      await hob.runtime.jobs.waitIdle();
      const visionTranscript = hob.runtime.jobs.transcript(visionJob.id);
      const visionStep = visionTranscript.find((s) => s.name === "desktop_screenshot")!;
      expect(visionStep.output).toContain("截图已保存到");
      expect(visionStep.output).not.toContain("当前模型无法查看图片");

      hob.faux.setResponses([
        call("desktop_screenshot", {}),
        call("report", { outcome: "done", result: "无视觉截图完成" }),
        text("好"),
      ]);
      const textJob = await hob.runtime.jobs.start("hob", { title: "文本任务", instruction: "截一张图", model: "hob-faux/text-only" });
      await hob.runtime.jobs.waitIdle();
      const textTranscript = hob.runtime.jobs.transcript(textJob.id);
      const textStep = textTranscript.find((s) => s.name === "desktop_screenshot")!;
      expect(textStep.output).toContain("当前模型无法查看图片");
      expect(textStep.output).toContain("在 report 时放进 files");
    } finally {
      await desktopd.close();
      hob.close();
    }
  });

  it("尊重用户接管、其他任务占用与会话切屏（跨屏不互相阻断）", async () => {
    const desktopd = await startMockDesktopd();
    const hob = makeHob();
    enableDesktop(hob, desktopd.url, desktopd.token);
    await hob.runtime.desktopScreens.refreshHealth();

    const scB = await hob.runtime.desktopScreens.createScreen({
      assistantId: "hob",
      kind: "named",
      name: "工作台B",
      loginIsolation: "isolated",
    });
    desktopd.screens.set(scB.id, {
      running: true,
      browserRunning: false,
      windows: [
        {
          id: "0x02c00001",
          title: "B屏应用",
          wmClass: "demo.Demo",
          pid: 2001,
          x: 50,
          y: 50,
          width: 400,
          height: 300,
          active: true,
          focused: true,
          minimized: false,
          maximized: false,
        },
      ],
    });

    const jobA = new DesktopToolSession(hob.runtime, "hob", true, "任务A", false, undefined, { jobId: "j-a", place: {} }, { screenId: "hob", ownerJobId: "j-a" });
    const jobB = new DesktopToolSession(hob.runtime, "hob", true, "任务B", false, undefined, { jobId: "j-b", place: {} }, { screenId: "hob", ownerJobId: "j-b" });
    const routerSess = new DesktopToolSession(hob.runtime, "hob", true, undefined, true, undefined, { place: {} }, { screenId: "hob" });

    try {
      // 1. 用户接管主屏 hob：全部窗口/截图/操作返回 TAKEN；切到 scB 后不受影响
      const viewerId = "00000000-0000-4000-8000-000000000001";
      hob.runtime.desktopControl.connected(viewerId, "hob");
      hob.runtime.desktopControl.take(viewerId, "hob");
      for (const tool of routerSess.tools()) {
        const args = tool.name === "desktop_window" ? { action: "list" } : tool.name === "desktop_action" ? { actions: [{ type: "wait", ms: 1 }] } : {};
        const blocked = await tool.execute("t", args);
        expect(blocked.isError).toBe(true);
        expect(blocked.content[0].text).toContain("用户正在操作云桌面");
      }

      // 切换到 scB：正常列出 B 屏窗口并操作
      await routerSess.switchScreen(scB.id);
      const bList = await routerSess.tools().find((t) => t.name === "desktop_window")!.execute("b1", { action: "list" });
      expect(bList.isError).not.toBe(true);
      expect(bList.content[0].text).toContain("0x02c00001");
      expect(bList.content[0].text).toContain("B屏应用");

      // 交还主屏
      hob.runtime.desktopControl.release(viewerId, "hob");
      hob.runtime.desktopControl.disconnected(viewerId, "hob");

      // 2. 其他任务占用互斥：jobA 执行慢速 desktop_action 期间占用 hob，jobB 被挡住，结束后释放
      desktopd.setInputDelayMs(150);
      const slowA = jobA.tools().find((t) => t.name === "desktop_action")!.execute("slow", { actions: [{ type: "wait", ms: 1 }] });
      await new Promise((r) => setTimeout(r, 25));
      expect(desktopScreenUsers(hob.runtime).hob?.some((u) => u.jobId === "j-a")).toBe(true);

      const blockedB = await jobB.tools().find((t) => t.name === "desktop_window")!.execute("blk", { action: "list" });
      expect(blockedB.isError).toBe(true);
      expect(blockedB.content[0].text).toContain("任务「任务A」");

      // 此时 scB 不受 hob 占用影响
      const parallelB = await routerSess.tools().find((t) => t.name === "desktop_window")!.execute("ok-b", { action: "list" });
      expect(parallelB.isError).not.toBe(true);

      expect((await slowA).isError).not.toBe(true);
      expect(desktopScreenUsers(hob.runtime).hob).toBeUndefined();
      desktopd.setInputDelayMs(0);

      // 释放后 jobB 恢复可用
      const afterRelease = await jobB.tools().find((t) => t.name === "desktop_window")!.execute("ok", { action: "list" });
      expect(afterRelease.isError).not.toBe(true);
    } finally {
      await jobA.dispose();
      await jobB.dispose();
      await routerSess.dispose();
      await desktopd.close();
      hob.close();
    }
  });

  it("活动文案在中英文下与 transcript/router-activity 保持一致，坐标辅助函数行为正确", () => {
    expect(applyCoordScale([{ type: "click", x: 50, y: 25 }], 0.5)).toEqual([{ type: "click", x: 100, y: 50 }]);
    expect(parseScreenshotMetaHeader(null)).toBeUndefined();
    expect(parseScreenshotMetaHeader("not-json")).toBeUndefined();

    // 中文
    setLocale("zh-CN");
    expect(toolTitle("desktop_window", { action: "list" })).toBe("桌面 · 列出窗口");
    expect(toolTitle("desktop_window", { action: "focus" })).toBe("桌面 · 聚焦窗口");
    expect(toolTitle("desktop_window", { action: "geometry", state: "minimized" })).toBe("桌面 · 最小化窗口");
    expect(toolTitle("desktop_window", { action: "geometry", state: "maximized" })).toBe("桌面 · 最大化窗口");
    expect(toolTitle("desktop_window", { action: "geometry", width: 800 })).toBe("桌面 · 调整窗口");
    expect(toolTitle("desktop_window", { action: "close" })).toBe("桌面 · 关闭窗口");
    expect(toolTitle("desktop_screenshot", {})).toBe("桌面 · 截图");
    expect(toolTitle("desktop_screenshot", { window_id: "0x01c00004" })).toBe("桌面 · 截取窗口");
    expect(toolTitle("desktop_screenshot", { region: { x: 0, y: 0, w: 10, h: 10 } })).toBe("桌面 · 区域截图");
    expect(toolTitle("desktop_action", { actions: [{ type: "paste", text: "你好" }] })).toBe("桌面 · 粘贴");
    expect(activityLabel("desktop_window", { action: "focus" })).toBe("桌面 · 聚焦窗口");
    expect(activityLabel("desktop_screenshot", { window_id: "0x01c00004" })).toBe("桌面 · 截取窗口");
    expect(activityLabel("desktop_action", { actions: [{ type: "type", text: "中文" }] })).toBe("桌面 · 输入");

    // 英文
    setLocale("en");
    expect(toolTitle("desktop_window", { action: "list" })).toBe("Desktop · List windows");
    expect(toolTitle("desktop_window", { action: "focus" })).toBe("Desktop · Focus window");
    expect(toolTitle("desktop_window", { action: "geometry", state: "minimized" })).toBe("Desktop · Minimize window");
    expect(toolTitle("desktop_window", { action: "geometry", state: "maximized" })).toBe("Desktop · Maximize window");
    expect(toolTitle("desktop_window", { action: "geometry", x: 10 })).toBe("Desktop · Resize window");
    expect(toolTitle("desktop_window", { action: "close" })).toBe("Desktop · Close window");
    expect(toolTitle("desktop_screenshot", {})).toBe("Desktop · Screenshot");
    expect(toolTitle("desktop_screenshot", { window_id: "0x01c00004" })).toBe("Desktop · Window screenshot");
    expect(toolTitle("desktop_screenshot", { region: { x: 0, y: 0, w: 10, h: 10 } })).toBe("Desktop · Region screenshot");
    expect(toolTitle("desktop_action", { actions: [{ type: "paste", text: "hi" }] })).toBe("Desktop · Paste");
    expect(activityLabel("desktop_window", { action: "close" })).toBe("Desktop · Close window");
    expect(activityLabel("desktop_action", { actions: [{ type: "click", x: 1, y: 1 }] })).toBe("Desktop · Click");
    expect(toolTitle("desktop_exec", { command: "echo hi" })).toBe("Desktop · Run `echo hi`");
    expect(activityLabel("desktop_exec", { command: "echo hi" })).toBe("Desktop run: echo hi");
    expect(toolTitle("desktop_app", { action: "start", name: "App" })).toBe("Starting desktop app: App");
    expect(toolTitle("desktop_app", { action: "logs", id: "app-1" })).toBe("Viewing desktop app logs: app-1");
    expect(activityLabel("desktop_app", { action: "list" })).toBe("Viewing desktop apps");
    expect(activityLabel("desktop_app", { action: "logs", id: "app-1" })).toBe("Viewing desktop app log…");
  });

  it("多能力共存回归：单聊/话题/群/Worker 零丢工具零重复，四族工具协同不抢焦点、禁执行/接管/脱敏与旧版均成立", async () => {
    const desktopd = await startMockDesktopd({ token: "secret-desktop-tok-999" });
    const hob = makeHob({}, {
      memory: "off",
      models: [{ id: "vision-pro", input: ["text", "image"] }],
    });
    enableDesktop(hob, desktopd.url, desktopd.token);
    await hob.runtime.desktopScreens.refreshHealth();
    vi.spyOn(hob.runtime.router, "event").mockResolvedValue();

    const base = hob.runtime.store.assistant("hob")!;
    hob.runtime.store.saveAssistant({
      ...base,
      id: "member",
      name: "群成员",
      duty: "协作",
      primary: false,
      pinned: false,
      abilities: { exec: true, write: true, image: true },
      topics: { enabledAt: "2026-12-13T00:00:00Z" },
    });
    hob.runtime.store.saveAssistant({
      ...base,
      id: "noexec",
      name: "只读成员",
      duty: "仅查看",
      primary: false,
      pinned: false,
      abilities: { exec: false, write: false, image: false },
    });
    const topic = { id: "t-coexist", assistantId: "member", name: "窗口协作话题", createdAt: "2026-12-13T00:00:00Z" };
    hob.runtime.store.saveAssistantTopic(topic);
    const group = hob.runtime.groups.create({
      name: "多能力协作群",
      purpose: "验证多能力工具共存",
      ownerId: "hob",
      members: ["hob", "member", "noexec"],
    });
    const groupTopic = hob.runtime.groups.createTopic(group.id, "群内子话题", "user");

    const ALL_SIX = [
      "desktop_app",
      "desktop_window",
      "desktop_screenshot",
      "desktop_action",
    ];
    const EXEC_FIVE = [
      "desktop_app",
      "desktop_window",
      "desktop_screenshot",
      "desktop_action",
    ];

    const opened: Array<{ file: string; active: string[]; custom: string[] }> = [];
    const origOpen = hob.runtime.pi.open.bind(hob.runtime.pi);
    vi.spyOn(hob.runtime.pi, "open").mockImplementation(async (opts) => {
      const res = await origOpen(opts);
      opened.push({
        file: fileOf(opts.log),
        active: res.session.getActiveToolNames(),
        custom: (opts.customTools ?? []).map((t) => t.name),
      });
      return res;
    });

    try {
      // 1. Router：单聊、助手话题、群综合（群主 & 成员）、群话题、禁执行成员
      await hob.runtime.router.ensure("hob");
      await hob.runtime.router.ensure("member", { topicId: topic.id });
      await hob.runtime.router.ensure("hob", { groupId: group.id });
      await hob.runtime.router.ensure("member", { groupId: group.id });
      await hob.runtime.router.ensure("member", { groupId: groupTopic.id });
      await hob.runtime.router.ensure("noexec");
      await hob.runtime.router.ensure("noexec", { groupId: group.id });

      // 2. Worker：有执行权限 & 禁执行权限
      hob.faux.setResponses([
        call("report", { outcome: "done", result: "ok" }),
        text("done"),
        call("report", { outcome: "done", result: "ok" }),
        text("done"),
      ]);
      await hob.runtime.jobs.start("hob", { title: "全能力任务", instruction: "测试" });
      await hob.runtime.jobs.start("noexec", { title: "禁执行任务", instruction: "测试" });
      await hob.runtime.jobs.waitIdle();

      const assertNoDup = (list: string[], label: string) => {
        expect(list.length, `${label} 不应存在重复注册工具: ${list.join(",")}`).toBe(new Set(list).size);
      };

      const fullPlaces = [
        opened.find((o) => o.file.includes("/assistants/hob/") && o.file.endsWith("router.jsonl"))!,
        opened.find((o) => o.file.includes(topic.id))!,
        opened.find((o) => o.file.includes(`/groups/${group.id}/`) && o.file.endsWith("/hob.jsonl"))!,
        opened.find((o) => o.file.includes(`/groups/${group.id}/`) && o.file.endsWith("/member.jsonl"))!,
        opened.find((o) => o.file.includes(`/groups/${groupTopic.id}/`) && o.file.endsWith("/member.jsonl"))!,
        opened.find((o) => o.file.includes("/assistants/hob/jobs/") && o.file.endsWith("worker.jsonl"))!,
      ];
      for (const item of fullPlaces) {
        assertNoDup(item.active, item.file);
        assertNoDup(item.custom, item.file);
        for (const toolName of ALL_SIX) {
          expect(item.active, `${item.file} 缺少 ${toolName}`).toContain(toolName);
        }
      }

      const noExecPlaces = [
        opened.find((o) => o.file.includes("/assistants/noexec/") && o.file.endsWith("router.jsonl"))!,
        opened.find((o) => o.file.includes(`/groups/${group.id}/`) && o.file.endsWith("/noexec.jsonl"))!,
        opened.find((o) => o.file.includes("/assistants/noexec/jobs/") && o.file.endsWith("worker.jsonl"))!,
      ];
      for (const item of noExecPlaces) {
        assertNoDup(item.active, item.file);
        for (const forbidden of EXEC_FIVE) {
          expect(item.active, `${item.file} 禁执行时不应暴露 ${forbidden}`).not.toContain(forbidden);
        }
      }

      // 3. allowExec=false 运行时直调防御（即使绕过工具列表也全部被拒）
      const blockedSess = new DesktopToolSession(hob.runtime, "noexec", false, undefined, true, undefined, undefined, { allowExec: false });
      try {
        expect(blockedSess.tools()).toEqual([]);
        await expect(blockedSess.computer()).rejects.toThrow("未开启执行能力");
        const appBlocked = await blockedSess.appTool().execute("a1", { action: "list" });
        expect(appBlocked.isError).toBe(true);
        expect(appBlocked.content[0].text).toContain("未开启执行能力");
      } finally {
        await blockedSess.dispose();
      }

      // 4. 同会话连用 4 项桌面工具（app + window + screenshot + action），验证零 browser/focus 抢焦点且脱敏生效
      desktopd.screens.get("hob")!.windows[0]!.title = `文档编辑器 ${desktopd.token}`;
      desktopd.requests.length = 0;
      const sess = new DesktopToolSession(hob.runtime, "hob", true, "多能力协同", false);
      try {
        const appTool = sess.appTool();
        const [shotTool, actionTool, winTool] = sess.tools();

        const aRes = await appTool.execute("a1", { action: "list" });
        expect(aRes.isError).not.toBe(true);
        expect(aRes.content[0].text).toContain("demo-editor");

        const wRes = await winTool!.execute("w1", { action: "list" });
        expect(wRes.isError).not.toBe(true);
        // 窗口标题中的 desktop token 已被统一脱敏
        expect(wRes.content[0].text).not.toContain(desktopd.token);
        expect(wRes.content[0].text).toContain("[已隐藏]");

        const sRes = await shotTool!.execute("s1", { window_id: "0x01c00004", max_width: 400 });
        expect(sRes.isError).not.toBe(true);
        expect(sRes.content.some((c: any) => c.type === "image")).toBe(true);

        const actRes = await actionTool!.execute("act1", {
          window_id: "0x01c00004",
          coord_space: "window",
          actions: [{ type: "click", x: 10, y: 10 }],
        });
        expect(actRes.isError).not.toBe(true);

        // 整个多能力流程绝不强制切回浏览器焦点
        expect(desktopd.requests.some((r) => r.pathname.endsWith("/browser/focus"))).toBe(false);

        // 5. 模拟切回旧版镜像（无新能力）：整屏无参截图和屏幕绝对坐标操作继续可用，新能力明确提示升级
        desktopd.setCapabilities(null);
        await hob.runtime.desktopScreens.refreshHealth();
        desktopd.requests.length = 0;

        const legacyShot = await shotTool!.execute("ls1", {});
        expect(legacyShot.isError).not.toBe(true);
        const legacyAct = await actionTool!.execute("la1", { actions: [{ type: "click", x: 50, y: 50 }] });
        expect(legacyAct.isError).not.toBe(true);

        const legacyWin = await winTool!.execute("lw1", { action: "list" });
        expect(legacyWin.isError).toBe(true);
        expect(legacyWin.content[0].text).toContain("升级");

        await expect(sess.computer()).rejects.toThrow("请更新 hob-desktop 镜像");

        const legacyApp = await appTool.execute("la2", { action: "list" });
        expect(legacyApp.isError).toBe(true);
        expect(legacyApp.content[0].text).toContain("升级");
      } finally {
        await sess.dispose();
      }
    } finally {
      await desktopd.close();
      hob.close();
    }
  });

  it("异步确认能力或唤醒屏幕期间发生切屏 A→B→A、接管或权限撤回时，绝不向 desktopd 发出窗口/输入/截图请求", async () => {
    const desktopd = await startMockDesktopd();
    const hob = makeHob({}, {
      memory: "off",
      models: [{ id: "vision-pro", input: ["text", "image"] }],
    });
    enableDesktop(hob, desktopd.url, desktopd.token);
    await hob.runtime.desktopScreens.refreshHealth();
    const scB = await hob.runtime.desktopScreens.createScreen({
      assistantId: "hob",
      kind: "named",
      name: "工作台B",
      loginIsolation: "isolated",
    });
    desktopd.screens.set(scB.id, {
      running: true,
      browserRunning: false,
      windows: [
        {
          id: "0x01c00004", // 与主屏使用相同窗口 ID，确保必须靠代次/会话校验拦截
          title: "B屏同名ID窗口",
          wmClass: "demo.Demo",
          pid: 2001,
          x: 10,
          y: 10,
          width: 400,
          height: 300,
          active: true,
          focused: true,
          minimized: false,
          maximized: false,
        },
      ],
    });

    const viewerId = "00000000-0000-4000-8000-000000000099";
    const isActionEndpoint = (pathname: string) =>
      /\/api\/screens\/[^/]+\/(windows(?:\/[^/]+\/(?:focus|geometry|close))?|input|screenshot)$/.test(pathname);

    try {
      // 1. 异步确认能力（refreshHealth）期间：切屏 A→B→A（回到同屏、同窗口 ID，但代次 1→2→3 变化）
      const windowOps: Array<{
        label: string;
        run: (tools: ReturnType<DesktopToolSession["tools"]>) => Promise<any>;
      }> = [
        { label: "list", run: (ts) => ts.find((t) => t.name === "desktop_window")!.execute("r", { action: "list" }) },
        { label: "focus", run: (ts) => ts.find((t) => t.name === "desktop_window")!.execute("r", { action: "focus", window_id: "0x01c00004" }) },
        { label: "geometry", run: (ts) => ts.find((t) => t.name === "desktop_window")!.execute("r", { action: "geometry", window_id: "0x01c00004", x: 10, y: 10 }) },
        { label: "close", run: (ts) => ts.find((t) => t.name === "desktop_window")!.execute("r", { action: "close", window_id: "0x01c00004" }) },
        { label: "window_input", run: (ts) => ts.find((t) => t.name === "desktop_action")!.execute("r", { window_id: "0x01c00004", coord_space: "window", actions: [{ type: "click", x: 10, y: 10 }] }) },
        { label: "window_screenshot", run: (ts) => ts.find((t) => t.name === "desktop_screenshot")!.execute("r", { window_id: "0x01c00004" }) },
      ];

      const origRefresh = hob.runtime.desktopScreens.refreshHealth.bind(hob.runtime.desktopScreens);
      const origEnsure = hob.runtime.desktopScreens.ensureScreenReady.bind(hob.runtime.desktopScreens);

      let allowExec = true;
      const session = new DesktopToolSession(
        hob.runtime,
        "hob",
        true,
        "并发竞态测试",
        false,
        undefined,
        { jobId: "j-race", place: {} },
        { screenId: "hob", ownerJobId: "j-race", allowExec: () => allowExec },
      );

      try {
        const tools = session.tools();

        // 1a. A→B→A 竞态覆盖全部 6 类窗口/输入/截图动作
        for (const op of windowOps) {
          hob.runtime.desktopScreens.resetHealth();
          desktopd.requests.length = 0;

          let enterRefresh!: () => void;
          let releaseRefresh!: () => void;
          const entered = new Promise<void>((r) => { enterRefresh = r; });
          const gate = new Promise<void>((r) => { releaseRefresh = r; });
          const refreshSpy = vi.spyOn(hob.runtime.desktopScreens, "refreshHealth").mockImplementationOnce(async (sig) => {
            enterRefresh();
            await gate;
            return await origRefresh(sig);
          });

          const pending = op.run(tools);
          await entered;
          await session.switchScreen(scB.id);
          await session.switchScreen("hob");
          expect(session.screenId).toBe("hob"); // 已切回同屏，仅靠代次拦截
          releaseRefresh();

          const res = await pending;
          refreshSpy.mockRestore();
          expect(res.isError, `${op.label} 应在 A→B→A 后报错`).toBe(true);
          expect(res.content[0].text).toContain("当前会话已切换云桌面屏幕");
          expect(desktopd.requests.filter((r) => isActionEndpoint(r.pathname)), `${op.label} 不得发出实际请求`).toEqual([]);
        }
        // 目标窗口 0x01c00004 未被 close 误关
        expect(desktopd.screens.get("hob")!.windows.some((w) => w.id === "0x01c00004")).toBe(true);

        // 1b. 异步确认能力期间被用户接管：close / focus / window_input / window_screenshot 均被拦在请求前
        for (const label of ["focus", "close", "window_input", "window_screenshot"] as const) {
          const op = windowOps.find((o) => o.label === label)!;
          hob.runtime.desktopScreens.resetHealth();
          desktopd.requests.length = 0;

          let enterRefresh!: () => void;
          let releaseRefresh!: () => void;
          const entered = new Promise<void>((r) => { enterRefresh = r; });
          const gate = new Promise<void>((r) => { releaseRefresh = r; });
          const refreshSpy = vi.spyOn(hob.runtime.desktopScreens, "refreshHealth").mockImplementationOnce(async (sig) => {
            enterRefresh();
            await gate;
            return await origRefresh(sig);
          });

          const pending = op.run(tools);
          await entered;
          hob.runtime.desktopControl.connected(viewerId, "hob");
          hob.runtime.desktopControl.take(viewerId, "hob");
          releaseRefresh();

          const res = await pending;
          refreshSpy.mockRestore();
          hob.runtime.desktopControl.release(viewerId, "hob");
          hob.runtime.desktopControl.disconnected(viewerId, "hob");

          expect(res.isError, `${label} 接管时应报错`).toBe(true);
          expect(res.content[0].text).toContain("用户正在操作云桌面");
          expect(desktopd.requests.filter((r) => isActionEndpoint(r.pathname)), `${label} 接管后不得发出实际请求`).toEqual([]);
        }

        // 1c. 异步确认能力期间执行权限被撤回：window_input 与 close 均被拦在请求前
        for (const label of ["close", "window_input"] as const) {
          const op = windowOps.find((o) => o.label === label)!;
          hob.runtime.desktopScreens.resetHealth();
          desktopd.requests.length = 0;
          allowExec = true;

          let enterRefresh!: () => void;
          let releaseRefresh!: () => void;
          const entered = new Promise<void>((r) => { enterRefresh = r; });
          const gate = new Promise<void>((r) => { releaseRefresh = r; });
          const refreshSpy = vi.spyOn(hob.runtime.desktopScreens, "refreshHealth").mockImplementationOnce(async (sig) => {
            enterRefresh();
            await gate;
            return await origRefresh(sig);
          });

          const pending = op.run(tools);
          await entered;
          allowExec = false;
          releaseRefresh();

          const res = await pending;
          refreshSpy.mockRestore();
          allowExec = true;

          expect(res.isError, `${label} 权限撤回后应报错`).toBe(true);
          expect(res.content[0].text).toContain("未开启执行能力");
          expect(desktopd.requests.filter((r) => isActionEndpoint(r.pathname)), `${label} 撤权后不得发出实际请求`).toEqual([]);
        }

        // 2. 异步唤醒屏幕（ensureScreenReady）期间：A→B→A、接管、撤权均阻止无 window_id 的截图与输入
        await hob.runtime.desktopScreens.refreshHealth();
        const wakeOps: Array<{
          label: string;
          run: () => Promise<any>;
        }> = [
          { label: "screen_screenshot", run: () => tools.find((t) => t.name === "desktop_screenshot")!.execute("ws", {}) },
          { label: "screen_input", run: () => tools.find((t) => t.name === "desktop_action")!.execute("wa", { actions: [{ type: "click", x: 10, y: 10 }] }) },
        ];

        for (const kind of ["aba", "takeover", "revoke"] as const) {
          for (const op of wakeOps) {
            desktopd.requests.length = 0;
            allowExec = true;

            let enterWake!: () => void;
            let releaseWake!: () => void;
            const entered = new Promise<void>((r) => { enterWake = r; });
            const gate = new Promise<void>((r) => { releaseWake = r; });
            const wakeSpy = vi.spyOn(hob.runtime.desktopScreens, "ensureScreenReady").mockImplementationOnce(async (id, mode, sig) => {
              enterWake();
              await gate;
              return await origEnsure(id, mode, sig);
            });

            const pending = op.run();
            await entered;
            if (kind === "aba") {
              await session.switchScreen(scB.id);
              await session.switchScreen("hob");
            } else if (kind === "takeover") {
              hob.runtime.desktopControl.connected(viewerId, "hob");
              hob.runtime.desktopControl.take(viewerId, "hob");
            } else {
              allowExec = false;
            }
            releaseWake();

            const res = await pending;
            wakeSpy.mockRestore();
            if (kind === "takeover") {
              hob.runtime.desktopControl.release(viewerId, "hob");
              hob.runtime.desktopControl.disconnected(viewerId, "hob");
            }
            allowExec = true;

            expect(res.isError, `${op.label}/${kind} 应报错`).toBe(true);
            if (kind === "aba") expect(res.content[0].text).toContain("当前会话已切换云桌面屏幕");
            else if (kind === "takeover") expect(res.content[0].text).toContain("用户正在操作云桌面");
            else expect(res.content[0].text).toContain("未开启执行能力");
            expect(desktopd.requests.filter((r) => isActionEndpoint(r.pathname)), `${op.label}/${kind} 不得发出实际请求`).toEqual([]);
          }
        }

        // 3. 切屏回主屏后的新代次正常请求照常可用，且不破坏其他工具
        const freshList = await tools.find((t) => t.name === "desktop_window")!.execute("ok", { action: "list" });
        expect(freshList.isError).not.toBe(true);
        expect(freshList.content[0].text).toContain("0x01c00004");
      } finally {
        await session.dispose();
      }

      // 4. Router 真实会话：动态在 store 关闭 abilities.exec 后，在异步确认能力前/后立即拦截
      const routerState = await hob.runtime.router.ensure("hob");
      const routerWinTool = routerState.desktop!.tools().find((t) => t.name === "desktop_window")!;
      hob.runtime.desktopScreens.resetHealth();
      desktopd.requests.length = 0;
      let enterRouterRefresh!: () => void;
      let releaseRouterRefresh!: () => void;
      const routerEntered = new Promise<void>((r) => { enterRouterRefresh = r; });
      const routerGate = new Promise<void>((r) => { releaseRouterRefresh = r; });
      const routerRefreshSpy = vi.spyOn(hob.runtime.desktopScreens, "refreshHealth").mockImplementationOnce(async (sig) => {
        enterRouterRefresh();
        await routerGate;
        return await origRefresh(sig);
      });
      const pendingRouter = routerWinTool.execute("r-close", { action: "close", window_id: "0x01c00004" });
      await routerEntered;
      const curHob = hob.runtime.store.assistant("hob")!;
      hob.runtime.store.saveAssistant({ ...curHob, abilities: { exec: false, write: true, image: true } });
      releaseRouterRefresh();
      const routerRes = await pendingRouter;
      routerRefreshSpy.mockRestore();
      expect(routerRes.isError).toBe(true);
      expect(routerRes.content[0].text).toContain("未开启执行能力");
      expect(desktopd.requests.filter((r) => isActionEndpoint(r.pathname))).toEqual([]);
    } finally {
      await desktopd.close();
      hob.close();
    }
  });
});
