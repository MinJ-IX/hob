import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fileOf } from "./stored-files.ts";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "../../shared/i18n.ts";
import type { DesktopAppLogLine, DesktopAppSummary, DesktopScreen } from "../../shared/types.ts";
import { archiveAssistant } from "../src/actions.ts";
import {
  DesktopScreenError,
  MULTI_SCREEN_CAPABILITIES,
} from "../src/desktop-screens.ts";
import {
  DESKTOP_APPS_CAPABILITY,
  DesktopToolSession,
  UPGRADE_DESKTOP_APPS_ERROR,
  redactDesktopOutput,
  rememberFilledSecret,
} from "../src/desktop-tools.ts";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import { strictTools } from "../src/pi.ts";
import { activityLabel } from "../src/router-activity.ts";
import { toolArgs, toolTitle } from "../src/transcript.ts";
import { writeSecret } from "../src/secrets.ts";
import { call, makeHob, text, waitFor, type TestHob } from "./helpers.ts";

interface RecordedRequest {
  method: string;
  pathname: string;
  search: string;
  body: Record<string, unknown> | null;
}

interface FakeDesktopAppState {
  summary: DesktopAppSummary;
  logs: DesktopAppLogLine[];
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

async function startFakeDesktopd(options: {
  token?: string;
  capabilities?: string[] | null;
  maxScreens?: number;
  initialScreens?: DesktopScreen[];
} = {}) {
  const token = options.token ?? "secret-desktop-master-token";
  let capabilities = options.capabilities === undefined
    ? [...MULTI_SCREEN_CAPABILITIES, DESKTOP_APPS_CAPABILITY]
    : options.capabilities;
  let maxScreens = options.maxScreens ?? 6;
  const screens = new Map<string, DesktopScreen>();
  for (const s of options.initialScreens ?? []) screens.set(s.id, { ...s });
  const apps = new Map<string, FakeDesktopAppState>();
  const requests: RecordedRequest[] = [];
  const eventClients = new Set<WebSocket>();
  const wss = new WebSocketServer({ noServer: true });
  let nextPid = 4100;

  const computeScreens = (): DesktopScreen[] => {
    return [...screens.values()].map((s) => {
      const bound = [...apps.values()].filter((a) => a.summary.screenId === s.id);
      const running = bound.filter((a) => a.summary.status === "running" || a.summary.status === "restarting");
      return {
        ...s,
        managedAppsRunning: s.managedAppsRunning !== undefined && bound.length === 0 ? s.managedAppsRunning : running.length,
        managedAppsTotal: s.managedAppsTotal !== undefined && bound.length === 0 ? s.managedAppsTotal : bound.length,
        managedAppNames: s.managedAppNames !== undefined && bound.length === 0
          ? s.managedAppNames
          : running.slice(0, 3).map((a) => a.summary.name),
      };
    });
  };

  const broadcast = (payload: unknown) => {
    const msg = JSON.stringify(payload);
    for (const ws of eventClients) if (ws.readyState === WebSocket.OPEN) ws.send(msg);
  };
  const sendJson = (res: ServerResponse, status: number, value: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(value));
  };

  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      return sendJson(res, 401, { error: { code: "unauthorized", message: "缺 Bearer 令牌" } });
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    const pathname = url.pathname;
    const body = req.method === "POST" || req.method === "PATCH" ? await readJson(req) : null;
    requests.push({ method: req.method ?? "GET", pathname, search: url.search, body });

    if (req.method === "GET" && pathname === "/api/health") {
      return sendJson(res, 200, {
        version: capabilities ? "2.1.0-test" : "1.0.0-legacy",
        display: { width: 1280, height: 800 },
        maxScreens,
        ...(capabilities !== null ? { capabilities } : {}),
        screens: computeScreens(),
      });
    }

    // /api/desktop-apps
    if (pathname === "/api/desktop-apps" && req.method === "GET") {
      const screenId = url.searchParams.get("screenId");
      const list = [...apps.values()]
        .map((a) => a.summary)
        .filter((a) => !screenId || a.screenId === screenId);
      return sendJson(res, 200, { apps: list });
    }

    if (pathname === "/api/desktop-apps" && req.method === "POST") {
      const id = typeof body?.id === "string" && body.id ? body.id : `app-${apps.size + 1}`;
      const existing = apps.get(id);
      const screenId = typeof body?.screenId === "string" ? body.screenId : existing?.summary.screenId ?? "";
      const screen = screens.get(screenId);
      const autostart = typeof body?.autostart === "boolean" ? body.autostart : (existing?.summary.autostart ?? true);
      if (screen?.ephemeral && autostart) {
        return sendJson(res, 400, { error: { code: "ephemeral_screen_not_allowed", message: "临时屏禁止 autostart" } });
      }
      const now = new Date().toISOString();
      const summary: DesktopAppSummary = {
        id,
        name: typeof body?.name === "string" ? body.name : (existing?.summary.name ?? id),
        screenId,
        command: typeof body?.command === "string" ? body.command : (existing?.summary.command ?? "sleep 60"),
        cwd: typeof body?.cwd === "string" ? body.cwd : (existing?.summary.cwd ?? "/data/home"),
        autostart,
        restartPolicy: (body?.restartPolicy as DesktopAppSummary["restartPolicy"]) ?? existing?.summary.restartPolicy ?? "on-failure",
        desiredState: "running",
        status: "running",
        pid: nextPid++,
        startedAt: now,
        restartCount: 0,
        lastExitCode: null,
        lastSignal: null,
        lastError: null,
        createdAt: existing?.summary.createdAt ?? now,
        updatedAt: now,
      };
      apps.set(id, { summary, logs: existing?.logs ?? [] });
      broadcast({ type: "screens", screens: computeScreens() });
      return sendJson(res, existing ? 200 : 201, { app: summary, created: !existing });
    }

    const appActionMatch = /^\/api\/desktop-apps\/([^/]+)\/(start|stop|restart)$/.exec(pathname);
    if (appActionMatch && req.method === "POST") {
      const [, id, act] = appActionMatch;
      const entry = apps.get(id!);
      if (!entry) return sendJson(res, 404, { error: { code: "not_found", message: `找不到应用：${id}` } });
      if (act === "stop") {
        entry.summary = { ...entry.summary, status: "stopped", desiredState: "stopped", pid: null };
      } else {
        entry.summary = {
          ...entry.summary,
          status: "running",
          desiredState: "running",
          pid: act === "start" && entry.summary.pid ? entry.summary.pid : nextPid++,
          startedAt: new Date().toISOString(),
        };
      }
      broadcast({ type: "screens", screens: computeScreens() });
      return sendJson(res, 200, { app: entry.summary });
    }

    const appItemMatch = /^\/api\/desktop-apps\/([^/]+)$/.exec(pathname);
    if (appItemMatch) {
      const id = appItemMatch[1]!;
      const entry = apps.get(id);
      if (!entry) return sendJson(res, 404, { error: { code: "not_found", message: `找不到应用：${id}` } });
      if (req.method === "GET") {
        const lines = Number(url.searchParams.get("lines") ?? "50");
        return sendJson(res, 200, { app: entry.summary, logs: lines <= 0 ? [] : entry.logs.slice(-lines) });
      }
      if (req.method === "DELETE") {
        apps.delete(id);
        broadcast({ type: "screens", screens: computeScreens() });
        return sendJson(res, 200, { deleted: true, id });
      }
    }

    // /api/screens/:id
    const delMatch = /^\/api\/screens\/([a-z0-9-]{1,64})$/.exec(pathname);
    if (delMatch && req.method === "DELETE") {
      const id = delMatch[1]!;
      const force = url.searchParams.get("force") === "1" || url.searchParams.get("force") === "true";
      const snap = computeScreens().find((s) => s.id === id);
      if (!force && (snap?.managedAppsRunning ?? 0) > 0) {
        return sendJson(res, 409, { error: { code: "screen_has_managed_apps", message: "屏幕仍有运行中的常驻应用" } });
      }
      for (const [appId, entry] of [...apps.entries()]) {
        if (entry.summary.screenId === id) apps.delete(appId);
      }
      const existed = screens.delete(id);
      broadcast({ type: "screens", screens: computeScreens() });
      return sendJson(res, 200, { deleted: existed });
    }

    const screenActionMatch = /^\/api\/screens\/([a-z0-9-]{1,64})\/(start|stop|browser\/start)$/.exec(pathname);
    if (screenActionMatch && req.method === "POST") {
      const [, id, act] = screenActionMatch;
      if (act === "start" || act === "browser/start") {
        const existing = screens.get(id!);
        const runningCount = [...screens.values()].filter((s) => s.running).length;
        if (!existing?.running && runningCount >= maxScreens) {
          return sendJson(res, 429, { error: { code: "too_many_screens", message: "屏幕数量已达上限" } });
        }
        screens.set(id!, {
          id: id!,
          running: true,
          browserRunning: act === "browser/start" ? true : (existing?.browserRunning ?? false),
          viewers: existing?.viewers ?? 0,
          lastActiveAt: new Date().toISOString(),
          isolated: typeof body?.isolated === "boolean" ? body.isolated : (existing?.isolated ?? false),
          ephemeral: typeof body?.ephemeral === "boolean" ? body.ephemeral : (existing?.ephemeral ?? false),
        });
        broadcast({ type: "screens", screens: computeScreens() });
        return sendJson(res, 200, act === "browser/start" ? { cdp: `/cdp/${id}` } : {});
      }
      if (act === "stop") {
        const existing = screens.get(id!);
        if (existing) {
          const force = url.searchParams.get("force") === "1" || body?.force === true;
          const snap = computeScreens().find((s) => s.id === id);
          if (!force && (snap?.managedAppsRunning ?? 0) > 0) {
            return sendJson(res, 409, { error: { code: "screen_has_managed_apps", message: "屏幕仍有运行中的常驻应用" } });
          }
          existing.running = false;
          existing.browserRunning = false;
          broadcast({ type: "screens", screens: computeScreens() });
        }
        return sendJson(res, 200, {});
      }
    }

    return sendJson(res, 404, { error: { code: "not_found", message: `未知接口 ${req.method} ${pathname}` } });
  });

  server.on("upgrade", (req, socket, head) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    if (pathname === "/api/events") {
      wss.handleUpgrade(req, socket, head, (ws) => {
        eventClients.add(ws);
        ws.send(JSON.stringify({ type: "screens", screens: computeScreens() }));
        ws.on("close", () => eventClients.delete(ws));
        ws.on("error", () => {});
      });
      return;
    }
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    socket.destroy();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}`,
    token,
    screens,
    apps,
    requests,
    eventClients,
    setCapabilities: (next: string[] | null) => { capabilities = next; },
    setMaxScreens: (n: number) => { maxScreens = n; },
    broadcast,
    close: async () => {
      for (const ws of eventClients) ws.terminate();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function configureDesktop(hob: TestHob, url: string, token: string) {
  hob.runtime.settings.setDesktop(hob.runtime.settings.get().revision, { url, enabled: true });
  writeSecret(hob.home, "desktop:token", token);
}

function addAssistant(hob: TestHob, id: string, name: string, abilities?: { exec: boolean; write: boolean; image: boolean }) {
  hob.runtime.store.saveAssistant({
    id,
    name,
    sprite: "spark",
    duty: "协助处理任务",
    instructions: "",
    ...(abilities ? { abilities } : {}),
    createdAt: new Date().toISOString(),
  });
}

afterEach(() => {
  setLocale("zh-CN");
  vi.useRealTimers();
});

describe("P2B-3: desktop_app 工具、LRU/删屏护栏与熔断告警", () => {
  it("覆盖 desktop_app 全部 action、默认/切屏/指定 screen_id、日志脱敏、接管锁与 ephemeral 拦截", async () => {
    const fake = await startFakeDesktopd();
    const hob = makeHob();
    try {
      configureDesktop(hob, fake.url, fake.token);
      await hob.runtime.desktopScreens.refreshHealth();

      const named = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "named",
        name: "邮件工作台",
      });
      const ephem = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "ephemeral",
        name: "临时画图屏",
      });

      const session = new DesktopToolSession(hob.runtime, "hob", false, "任务A", false);
      const tool = session.appTool();
      try {
        // 1. list 初始为空
        const list0 = await tool.execute("l0", { action: "list" });
        expect(list0.isError).not.toBe(true);
        expect(list0.content[0].text).toContain("没有云桌面托管应用");

        // 2. start 默认绑定当前 screenId（主屏 hob）
        const start1 = await tool.execute("s1", {
          action: "start",
          id: "mail-client",
          name: "邮件客户端",
          command: "thunderbird",
        });
        expect(start1.isError).not.toBe(true);
        expect(start1.content[0].text).toContain("已注册并启动");
        expect(fake.apps.get("mail-client")?.summary.screenId).toBe("hob");

        // 3. start 幂等再启已有 id（不带配置变更走 /start）
        fake.requests.length = 0;
        const startIdempotent = await tool.execute("s1-again", { action: "start", id: "mail-client" });
        expect(startIdempotent.isError).not.toBe(true);
        expect(fake.requests.some((r) => r.method === "POST" && r.pathname === "/api/desktop-apps/mail-client/start")).toBe(true);

        // 4. start 带新参数更新配置并重启，且可指定本助手名下其他 screen_id
        const start2 = await tool.execute("s2", {
          action: "start",
          id: "mail-client",
          name: "邮件客户端v2",
          command: "thunderbird --profile /data/home/tb",
          screen_id: named.id,
        });
        expect(start2.isError).not.toBe(true);
        expect(start2.content[0].text).toContain("已更新并重启");
        expect(fake.apps.get("mail-client")?.summary.screenId).toBe(named.id);

        // 5. 切屏后默认 screenId 跟随新屏幕
        await session.switchScreen(named.id);
        const start3 = await tool.execute("s3", {
          action: "start",
          id: "editor",
          name: "编辑器",
          command: "mousepad",
        });
        expect(start3.isError).not.toBe(true);
        expect(fake.apps.get("editor")?.summary.screenId).toBe(named.id);

        // 6. list 支持按 screen_id 筛选与列全量
        const listNamed = await tool.execute("l1", { action: "list", screen_id: named.id });
        expect(listNamed.isError).not.toBe(true);
        expect(listNamed.content[0].text).toContain("邮件客户端v2");
        expect(listNamed.content[0].text).toContain("编辑器");

        // 7. logs 脱敏：抹掉 filledSecrets 与桌面总令牌
        rememberFilledSecret(hob.runtime, named.id, "SuperSecretPass99!");
        fake.apps.get("mail-client")!.logs.push(
          { at: "2026-12-13T01:00:00.000Z", stream: "stdout", text: "login pwd=SuperSecretPass99!" },
          { at: "2026-12-13T01:00:01.000Z", stream: "stderr", text: `auth Bearer ${fake.token}` },
        );
        const logsRes = await tool.execute("logs1", { action: "logs", id: "mail-client", lines: 20 });
        expect(logsRes.isError).not.toBe(true);
        expect(logsRes.content[0].text).not.toContain("SuperSecretPass99!");
        expect(logsRes.content[0].text).not.toContain(fake.token);
        expect(logsRes.content[0].text).toContain("••••");
        expect(logsRes.content[0].text).toContain("[已隐藏]");

        // 8. 接管锁：拦截写操作，放行只读 list / logs
        const clientId = "11111111-1111-1111-1111-111111111111";
        hob.runtime.desktopControl.connected(clientId, named.id);
        hob.runtime.desktopControl.take(clientId, named.id);
        const blockedStop = await tool.execute("st-taken", { action: "stop", id: "mail-client" });
        expect(blockedStop.isError).toBe(true);
        expect(blockedStop.content[0].text).toContain("用户正在操作云桌面");
        const allowedLogs = await tool.execute("logs-taken", { action: "logs", id: "mail-client" });
        expect(allowedLogs.isError).not.toBe(true);
        const allowedList = await tool.execute("list-taken", { action: "list" });
        expect(allowedList.isError).not.toBe(true);
        hob.runtime.desktopControl.release(clientId, named.id);
        hob.runtime.desktopControl.disconnected(clientId, named.id);

        // 9. stop / restart / remove
        const stopRes = await tool.execute("stop1", { action: "stop", id: "mail-client" });
        expect(stopRes.isError).not.toBe(true);
        expect(fake.apps.get("mail-client")?.summary.status).toBe("stopped");

        const restartRes = await tool.execute("rst1", { action: "restart", id: "mail-client" });
        expect(restartRes.isError).not.toBe(true);
        expect(fake.apps.get("mail-client")?.summary.status).toBe("running");

        const removeRes = await tool.execute("rm1", { action: "remove", id: "mail-client" });
        expect(removeRes.isError).not.toBe(true);
        expect(fake.apps.has("mail-client")).toBe(false);

        // 10. ephemeral 临时屏前置拦截 autostart: true 及自动重启（on-failure/always），允许 autostart: false + restart: "never"
        fake.requests.length = 0;
        const badEph = await tool.execute("eph-bad", {
          action: "start",
          name: "非法自启",
          command: "gimp",
          screen_id: ephem.id,
        });
        expect(badEph.isError).toBe(true);
        expect(badEph.content[0].text).toContain("临时屏幕");
        const badEphRestart = await tool.execute("eph-bad-restart", {
          action: "start",
          name: "非法自动重启",
          command: "gimp",
          screen_id: ephem.id,
          autostart: false,
          restart: "on-failure",
        });
        expect(badEphRestart.isError).toBe(true);
        expect(badEphRestart.content[0].text).toContain("临时屏幕");
        const badEphAlways = await tool.execute("eph-bad-always", {
          action: "start",
          name: "非法always重启",
          command: "gimp",
          screen_id: ephem.id,
          autostart: false,
          restart: "always",
        });
        expect(badEphAlways.isError).toBe(true);
        expect(fake.requests.some((r) => r.pathname === "/api/desktop-apps" && r.method === "POST")).toBe(false);

        const okEph = await tool.execute("eph-ok", {
          action: "start",
          id: "oneshot-gimp",
          name: "临时修图",
          command: "gimp",
          screen_id: ephem.id,
          autostart: false,
          restart: "never",
        });
        expect(okEph.isError).not.toBe(true);
        expect(fake.apps.get("oneshot-gimp")?.summary.autostart).toBe(false);
        expect(fake.apps.get("oneshot-gimp")?.summary.restartPolicy).toBe("never");
      } finally {
        await session.dispose();
      }
    } finally {
      hob.close();
      await fake.close();
    }
  });

  it("跨助手越权拦截：禁止查看、修改、启停或移除他人屏幕及他人屏上的应用", async () => {
    const fake = await startFakeDesktopd();
    const hob = makeHob();
    try {
      configureDesktop(hob, fake.url, fake.token);
      await hob.runtime.desktopScreens.refreshHealth();
      addAssistant(hob, "alice", "爱丽丝");
      addAssistant(hob, "bob", "鲍勃");

      const aliceScreen = await hob.runtime.desktopScreens.createScreen({
        assistantId: "alice",
        kind: "named",
        name: "爱丽丝专用屏",
      });

      const aliceSession = new DesktopToolSession(hob.runtime, "alice");
      const bobSession = new DesktopToolSession(hob.runtime, "bob");
      const aliceTool = aliceSession.appTool();
      const bobTool = bobSession.appTool();
      try {
        expect((await aliceTool.execute("a1", {
          action: "start",
          id: "alice-secret-app",
          name: "爱丽丝程序",
          command: "sleep 60",
          screen_id: aliceScreen.id,
        })).isError).not.toBe(true);

        expect((await bobTool.execute("b1", {
          action: "start",
          id: "bob-own-app",
          name: "鲍勃程序",
          command: "sleep 60",
        })).isError).not.toBe(true);

        // Bob list() 只能看到自己的，看不到 Alice 的
        const bobList = await bobTool.execute("b-list", { action: "list" });
        expect(bobList.isError).not.toBe(true);
        expect(bobList.content[0].text).toContain("bob-own-app");
        expect(bobList.content[0].text).not.toContain("alice-secret-app");

        fake.requests.length = 0;

        // Bob 指定 Alice 屏幕 list / start -> 全拒
        const crossList = await bobTool.execute("b-cl", { action: "list", screen_id: aliceScreen.id });
        expect(crossList.isError).toBe(true);
        expect(crossList.content[0].text).toContain("不属于当前助手");

        const crossStartScreen = await bobTool.execute("b-cs", {
          action: "start",
          name: "越权启动",
          command: "evil",
          screen_id: aliceScreen.id,
        });
        expect(crossStartScreen.isError).toBe(true);

        // Bob 试图按 Alice 的应用 ID 劫持更新 / 读日志 / 停 / 重启 / 删 -> 全拒且不发任何写请求
        for (const args of [
          { action: "start", id: "alice-secret-app", command: "evil" },
          { action: "logs", id: "alice-secret-app" },
          { action: "stop", id: "alice-secret-app" },
          { action: "restart", id: "alice-secret-app" },
          { action: "remove", id: "alice-secret-app" },
        ]) {
          const r = await bobTool.execute("b-x", args);
          expect(r.isError, `expected error for ${JSON.stringify(args)}`).toBe(true);
          expect(r.content[0].text).toContain("其他助手");
        }

        // 确认没有任何写请求打到 desktopd
        const writes = fake.requests.filter((r) => r.method !== "GET");
        expect(writes).toEqual([]);
        expect(fake.apps.get("alice-secret-app")?.summary.command).toBe("sleep 60");
        expect(fake.apps.get("alice-secret-app")?.summary.status).toBe("running");
      } finally {
        await aliceSession.dispose();
        await bobSession.dispose();
      }
    } finally {
      hob.close();
      await fake.close();
    }
  });

  it("旧镜像缺少 desktop-apps 能力时诚实报错且不发 /api/desktop-apps 请求", async () => {
    const fake = await startFakeDesktopd({ capabilities: [...MULTI_SCREEN_CAPABILITIES] });
    const hob = makeHob();
    try {
      configureDesktop(hob, fake.url, fake.token);
      const session = new DesktopToolSession(hob.runtime, "hob");
      const tool = session.appTool();
      try {
        const res = await tool.execute("old-1", { action: "list" });
        expect(res.isError).toBe(true);
        expect(res.content[0].text).toBe(UPGRADE_DESKTOP_APPS_ERROR);
        expect(fake.requests.some((r) => r.pathname.startsWith("/api/desktop-apps"))).toBe(false);
      } finally {
        await session.dispose();
      }
    } finally {
      hob.close();
      await fake.close();
    }
  });

  it("429 满屏时 LRU 跳过跑常驻应用的屏幕，优先休眠真正空闲屏；全被常驻占满时诚实报错", async () => {
    const fake = await startFakeDesktopd({ maxScreens: 2 });
    const hob = makeHob();
    try {
      configureDesktop(hob, fake.url, fake.token);
      await hob.runtime.desktopScreens.refreshHealth();

      const scManaged = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "named",
        name: "常驻邮件屏",
      });
      const scIdle = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "named",
        name: "普通空闲屏",
      });
      const scTarget = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "named",
        name: "新目标屏",
      });

      // scManaged 虽然 lastActiveAt 更早，但运行着 1 个常驻应用；scIdle 较新但空闲
      fake.screens.set(scManaged.id, {
        id: scManaged.id,
        running: true,
        browserRunning: false,
        viewers: 0,
        lastActiveAt: "2026-12-13T00:00:00.000Z",
        managedAppsRunning: 1,
        managedAppsTotal: 1,
        managedAppNames: ["邮件客户端"],
      });
      fake.screens.set(scIdle.id, {
        id: scIdle.id,
        running: true,
        browserRunning: false,
        viewers: 0,
        lastActiveAt: "2026-12-13T01:00:00.000Z",
        managedAppsRunning: 0,
        managedAppsTotal: 0,
        managedAppNames: [],
      });

      fake.requests.length = 0;
      await hob.runtime.desktopScreens.ensureScreenReady(scTarget.id, "screen");
      // 应精准休眠 scIdle 而绝不碰 scManaged
      expect(fake.requests.some((r) => r.method === "POST" && r.pathname === `/api/screens/${scIdle.id}/stop`)).toBe(true);
      expect(fake.requests.some((r) => r.method === "POST" && r.pathname === `/api/screens/${scManaged.id}/stop`)).toBe(false);
      expect(fake.screens.get(scManaged.id)?.running).toBe(true);
      expect(fake.screens.get(scTarget.id)?.running).toBe(true);

      // 若两块运行中的屏幕全有常驻应用，则再开第 3 块屏时诚实报 429 并列出常驻应用占用
      fake.screens.set(scTarget.id, {
        ...fake.screens.get(scTarget.id)!,
        managedAppsRunning: 2,
        managedAppsTotal: 2,
        managedAppNames: ["文档工具", "聊天客户端"],
      });
      const scFourth = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "named",
        name: "第四屏",
      });
      await expect(hob.runtime.desktopScreens.ensureScreenReady(scFourth.id, "screen"))
        .rejects.toMatchObject({ status: 429, code: "too_many_screens" });
      try {
        await hob.runtime.desktopScreens.ensureScreenReady(scFourth.id, "screen");
      } catch (err) {
        expect(String((err as Error).message)).toContain("常驻应用");
        expect(String((err as Error).message)).toContain("邮件客户端");
      }
    } finally {
      hob.close();
      await fake.close();
    }
  });

  it("deleteScreen 默认拦截有运行中常驻应用的屏，archiveAssistant/cleanupAssistant 带 ?force=1 级联清理（含离线重连补删）", async () => {
    const fake = await startFakeDesktopd();
    const hob = makeHob();
    try {
      configureDesktop(hob, fake.url, fake.token);
      await hob.runtime.desktopScreens.refreshHealth();
      addAssistant(hob, "ops", "运维");
      addAssistant(hob, "offline-ops", "离线运维");

      const opsScreen = await hob.runtime.desktopScreens.createScreen({
        assistantId: "ops",
        kind: "named",
        name: "监控屏",
      });
      const opsSession = new DesktopToolSession(hob.runtime, "ops");
      await opsSession.appTool().execute("s-ops", {
        action: "start",
        id: "monitor-gui",
        name: "监控面板",
        command: "sleep 60",
        screen_id: opsScreen.id,
      });
      await opsSession.dispose();

      // 普通删屏：拦截并提示先停掉，不落 tombstone，不发 DELETE
      fake.requests.length = 0;
      await expect(hob.runtime.desktopScreens.deleteScreen(opsScreen.id))
        .rejects.toSatisfy((err: unknown) => err instanceof DesktopScreenError && err.status === 409 && err.code === "screen_has_managed_apps");
      expect(fake.requests.some((r) => r.method === "DELETE")).toBe(false);
      expect(hob.runtime.desktopScreens.resolve(opsScreen.id)).toBeDefined();

      // 归档助手：带 ?force=1 级联停清并删屏
      const archRes = await archiveAssistant(hob.runtime, "ops");
      expect(archRes.status).toBe(200);
      expect(fake.requests.some((r) => r.method === "DELETE" && r.pathname === `/api/screens/${opsScreen.id}` && r.search === "?force=1")).toBe(true);
      expect(fake.requests.some((r) => r.method === "DELETE" && r.pathname === "/api/screens/ops" && r.search === "?force=1")).toBe(true);
      expect(fake.apps.has("monitor-gui")).toBe(false);

      // 离线归档：落带 forceDelete 的 tombstone，恢复在线 reconcile 时仍带 ?force=1 补删
      const offScreen = await hob.runtime.desktopScreens.createScreen({
        assistantId: "offline-ops",
        kind: "named",
        name: "离线屏",
      });
      const offSession = new DesktopToolSession(hob.runtime, "offline-ops");
      await offSession.appTool().execute("s-off", {
        action: "start",
        id: "off-app",
        name: "离线常驻",
        command: "sleep 60",
        screen_id: offScreen.id,
      });
      await offSession.dispose();

      // 模拟 desktopd 离线：归档不阻塞，保留 forceDelete tombstone
      const reqSpy = vi.spyOn(hob.runtime.desktop, "request").mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline"));
      const offArch = await archiveAssistant(hob.runtime, "offline-ops");
      expect(offArch.status).toBe(200);
      reqSpy.mockRestore();
      expect(hob.runtime.desktopScreens.pendingDeletions().some((t) => t.id === offScreen.id && t.forceDelete)).toBe(true);

      // 恢复在线后 reconcile 补删带 ?force=1
      fake.requests.length = 0;
      await hob.runtime.desktopScreens.reconcile();
      expect(fake.requests.some((r) => r.method === "DELETE" && r.pathname === `/api/screens/${offScreen.id}` && r.search === "?force=1")).toBe(true);
      expect(fake.apps.has("off-app")).toBe(false);
    } finally {
      hob.close();
      await fake.close();
    }
  });

  it("WS desktop-app-failed 按 screenId 路由回归属助手、脱敏输出并在 10 分钟内按应用去重", async () => {
    const fake = await startFakeDesktopd();
    const hob = makeHob();
    try {
      configureDesktop(hob, fake.url, fake.token);
      addAssistant(hob, "designer", "设计助手");
      await hob.runtime.desktopScreens.refreshHealth();

      const designScreen = await hob.runtime.desktopScreens.createScreen({
        assistantId: "designer",
        kind: "named",
        name: "作图屏",
      });
      rememberFilledSecret(hob.runtime, designScreen.id, "DesignVaultPwd88");

      const eventSpy = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);

      hob.runtime.desktopEvents.restart();
      await waitFor(() => hob.runtime.desktopEvents.connected && fake.eventClients.size > 0);

      const baseTime = Date.now();
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseTime);
      try {
        // 1. 首次熔断推送 -> 精准路由给 designer，且抹掉凭据与令牌
        fake.broadcast({
          type: "desktop-app-failed",
          app: {
            id: "krita-app",
            name: "Krita",
            screenId: designScreen.id,
            lastExitCode: 139,
            lastError: "10 分钟内异常退出 4 次",
            tail: `segfault with DesignVaultPwd88 and ${fake.token}`,
          },
        });
        await waitFor(() => eventSpy.mock.calls.length === 1);
        const [targetAssistant, alertText] = eventSpy.mock.calls[0]!;
        expect(targetAssistant).toBe("designer");
        expect(alertText).toContain("Krita");
        expect(alertText).toContain("作图屏");
        expect(alertText).toContain("139");
        expect(alertText).not.toContain("DesignVaultPwd88");
        expect(alertText).not.toContain(fake.token);
        expect(alertText).toContain("••••");
        expect(alertText).toContain("[已隐藏]");

        // 2. 10 分钟内同应用重复推送 -> 去重忽略
        nowSpy.mockReturnValue(baseTime + 5 * 60_000);
        fake.broadcast({
          type: "desktop-app-failed",
          app: {
            id: "krita-app",
            name: "Krita",
            screenId: designScreen.id,
            lastExitCode: 139,
            lastError: "再次熔断",
            tail: "repeat",
          },
        });
        // 3. 同屏不同应用 -> 不被去重，正常送达
        fake.broadcast({
          type: "desktop-app-failed",
          app: {
            id: "inkscape-app",
            name: "Inkscape",
            screenId: designScreen.id,
            lastExitCode: 1,
            lastError: "启动失败",
            tail: "missing lib",
          },
        });
        await waitFor(() => eventSpy.mock.calls.length === 2);
        expect(eventSpy.mock.calls[1]![1]).toContain("Inkscape");

        // 4. 超过 10 分钟窗口后，原应用再次熔断可重新投递
        nowSpy.mockReturnValue(baseTime + 10 * 60_000 + 1000);
        fake.broadcast({
          type: "desktop-app-failed",
          app: {
            id: "krita-app",
            name: "Krita",
            screenId: designScreen.id,
            lastExitCode: 139,
            lastError: "十分钟后再次熔断",
            tail: "again",
          },
        });
        await waitFor(() => eventSpy.mock.calls.length === 3);
        expect(eventSpy.mock.calls[2]![1]).toContain("十分钟后再次熔断");
      } finally {
        nowSpy.mockRestore();
      }
    } finally {
      hob.close();
      await fake.close();
    }
  });

  it("Router（单聊与群聊）及 Worker 均按独立权限门禁暴露 desktop_app，且脱敏与活动标签正常", async () => {
    const fake = await startFakeDesktopd({
      capabilities: [...MULTI_SCREEN_CAPABILITIES, "screen-files", "exec", DESKTOP_APPS_CAPABILITY],
    });
    const hob = makeHob();
    try {
      configureDesktop(hob, fake.url, fake.token);
      addAssistant(hob, "noexec", "只读执行助手", { exec: false, write: true, image: true });
      addAssistant(hob, "nowrite", "无写入助手", { exec: true, write: false, image: true });
      const group = hob.runtime.groups.create({
        name: "协作群",
        purpose: "桌面协作",
        ownerId: "hob",
        members: ["hob", "noexec", "nowrite"],
      });

      const opened: Array<{ file: string; names: string[] }> = [];
      const originalOpen = hob.runtime.pi.open.bind(hob.runtime.pi);
      vi.spyOn(hob.runtime.pi, "open").mockImplementation(async (options) => {
        opened.push({
          file: fileOf(options.log),
          names: [...(options.tools ?? []), ...(options.customTools ?? []).map((t) => t.name)],
        });
        return originalOpen(options);
      });

      // Router 单聊（hob: exec=true, write=true）
      await hob.runtime.router.ensure("hob");
      // Router 群聊（hob: GROUP_TOOL_NAMES 含 desktop_app）
      await hob.runtime.router.ensure("hob", { groupId: group.id });
      // Router 单聊（noexec: exec=false -> 无 desktop_app 和 GUI 工具）
      await hob.runtime.router.ensure("noexec");
      // Router 单聊（nowrite: exec=true, write=false -> 有 desktop_app）
      await hob.runtime.router.ensure("nowrite");

      // Worker（hob vs noexec vs nowrite）
      hob.faux.setResponses([
        call("report", { outcome: "done", result: "ok" }),
        text("完成"),
        call("report", { outcome: "done", result: "ok" }),
        text("完成"),
        call("report", { outcome: "done", result: "ok" }),
        text("完成"),
      ]);
      await hob.runtime.jobs.start("hob", { title: "全权限任务", instruction: "测试" });
      await hob.runtime.jobs.start("noexec", { title: "无执行权限任务", instruction: "测试" });
      await hob.runtime.jobs.start("nowrite", { title: "无写权限任务", instruction: "测试" });
      await hob.runtime.jobs.waitIdle();

      const routerHobDirect = opened.find((o) => o.file.includes("/assistants/hob/") && o.file.endsWith("router.jsonl"))!;
      const routerHobGroup = opened.find((o) => o.file.includes(`/groups/${group.id}/`) && o.file.includes("hob"))!;
      const routerNoExec = opened.find((o) => o.file.includes("/assistants/noexec/") && o.file.endsWith("router.jsonl"))!;
      const routerNoWrite = opened.find((o) => o.file.includes("/assistants/nowrite/") && o.file.endsWith("router.jsonl"))!;
      const workerHob = opened.find((o) => o.file.includes("/assistants/hob/jobs/") && o.file.endsWith("worker.jsonl"))!;
      const workerNoExec = opened.find((o) => o.file.includes("/assistants/noexec/jobs/") && o.file.endsWith("worker.jsonl"))!;
      const workerNoWrite = opened.find((o) => o.file.includes("/assistants/nowrite/jobs/") && o.file.endsWith("worker.jsonl"))!;

      expect(routerHobDirect.names).toEqual(expect.arrayContaining(["desktop_app", "desktop_window", "desktop_screenshot", "desktop_action"]));
      expect(routerHobGroup.names).toEqual(expect.arrayContaining(["desktop_app", "desktop_window", "desktop_screenshot", "desktop_action"]));
      expect(routerNoExec.names).not.toContain("desktop_app");
      expect(routerNoExec.names).not.toContain("desktop_window");
      expect(routerNoExec.names).not.toContain("desktop_screenshot");
      expect(routerNoExec.names).not.toContain("desktop_action");
      expect(routerNoWrite.names).toEqual(expect.arrayContaining(["desktop_app", "desktop_window", "desktop_screenshot", "desktop_action"]));

      expect(workerHob.names).toEqual(expect.arrayContaining(["desktop_screenshot", "desktop_action", "desktop_window", "desktop_app"]));
      expect(workerNoExec.names).not.toContain("desktop_app");
      expect(workerNoExec.names).not.toContain("desktop_window");
      expect(workerNoExec.names).not.toContain("desktop_screenshot");
      expect(workerNoExec.names).not.toContain("desktop_action");
      expect(workerNoWrite.names).toEqual(expect.arrayContaining(["desktop_screenshot", "desktop_action", "desktop_window", "desktop_app"]));

      // strictTools 严格校验参数（拒绝未知字段，允许合法 env 键值）
      const sessionForSchema = new DesktopToolSession(hob.runtime, "hob");
      try {
        const [strictAppTool] = strictTools([sessionForSchema.appTool()]);
        expect(() => validateToolArguments(strictAppTool, {
          type: "toolCall",
          id: "t1",
          name: "desktop_app",
          arguments: { action: "start", name: "App", command: "sleep 1", unknownField: true } as never,
        })).toThrow(/unknownField/);
        expect(validateToolArguments(strictAppTool, {
          type: "toolCall",
          id: "t2",
          name: "desktop_app",
          arguments: { action: "start", name: "App", command: "sleep 1", env: { FOO: "bar" } } as never,
        })).toMatchObject({ action: "start", env: { FOO: "bar" } });
      } finally {
        await sessionForSchema.dispose();
      }

      // 统一 redactDesktopOutput 同时支持单屏与多屏脱敏，先抹总令牌再抹凭据
      rememberFilledSecret(hob.runtime, "hob", "PwdOne123!");
      const redacted = redactDesktopOutput(hob.runtime, ["hob", "other"], `tok=${fake.token} pwd=PwdOne123!`);
      expect(redacted).toBe("tok=[已隐藏] pwd=••••");

      // transcript.toolArgs 对 desktop_app 剥离 env 明文值，仅保留 envKeys
      const safeArgs = toolArgs("desktop_app", {
        action: "start",
        name: "Client",
        command: "run-client",
        env: { API_SECRET: "raw-secret-value" },
      });
      expect(safeArgs).toEqual({
        action: "start",
        name: "Client",
        command: "run-client",
        envKeys: ["API_SECRET"],
      });
      expect(JSON.stringify(safeArgs)).not.toContain("raw-secret-value");
      expect(toolTitle("desktop_app", { action: "start", name: "Client" })).toBe("启动桌面应用：Client");
      expect(toolTitle("desktop_exec", { command: "echo ok" })).toContain("桌面 · 运行");
      expect(toolTitle("desktop_files", { action: "list" })).toBe("桌面 · 列出文件");

      // activityLabel 中英文文案同时覆盖 desktop_app / desktop_exec / desktop_files
      expect(activityLabel("desktop_app", { action: "list" })).toBe("查看桌面应用");
      expect(activityLabel("desktop_app", { action: "start", name: "Thunderbird" })).toBe("启动桌面应用：Thunderbird");
      expect(activityLabel("desktop_app", { action: "stop", id: "mail" })).toBe("停止桌面应用：mail");
      expect(activityLabel("desktop_app", { action: "restart", id: "mail" })).toBe("重启桌面应用：mail");
      expect(activityLabel("desktop_app", { action: "logs", id: "mail" })).toBe("查看桌面应用日志：mail");
      expect(activityLabel("desktop_app", { action: "remove", id: "mail" })).toBe("移除桌面应用：mail");
      expect(activityLabel("desktop_exec", { command: "ls -la" })).toBe("云桌面运行：ls -la");
      expect(activityLabel("desktop_files", { action: "list" })).toBe("桌面 · 列出文件");

      setLocale("en");
      expect(activityLabel("desktop_app", { action: "start", name: "Mail" })).toBe("Starting desktop app: M…");
      expect(activityLabel("desktop_app", { action: "list" })).toBe("Viewing desktop apps");
      expect(activityLabel("desktop_exec", { command: "ls" })).toBe("Desktop run: ls");
      expect(activityLabel("desktop_files", { action: "list" })).toBe("Desktop · List files");
    } finally {
      hob.close();
      await fake.close();
    }
  });

  it("临时屏一次性 GUI 随任务结束/停止自动清理，同时保护他人占用/接管/待答登录卡，且不放宽长期屏保护", async () => {
    const fake = await startFakeDesktopd({
      capabilities: [...MULTI_SCREEN_CAPABILITIES, "screen-files", "exec", DESKTOP_APPS_CAPABILITY],
    });
    const hob = makeHob();
    try {
      configureDesktop(hob, fake.url, fake.token);
      await hob.runtime.desktopScreens.refreshHealth();

      // 1. 任务正常结束（report done）时未手动停一次性 GUI 应用 -> 自动带 ?force=1 清理临时应用与临时屏
      hob.faux.setResponses([
        call("desktop_app", {
          action: "start",
          id: "job1-oneshot",
          name: "临时修图",
          command: "sleep 60",
          autostart: false,
          restart: "never",
        }),
        call("report", { outcome: "done", result: "处理完成" }),
        text("完成"),
      ]);
      const job1 = await hob.runtime.jobs.start("hob", {
        title: "一次性GUI正常结束",
        instruction: "打开临时GUI后汇报",
        desktop: { mode: "ephemeral" },
      });
      await hob.runtime.jobs.waitIdle();
      const settled1 = hob.runtime.store.job(job1.id)!;
      const ep1 = settled1.desktop?.screenId;
      expect(ep1).toMatch(/^ep-/);
      expect(settled1.desktop?.destroyedAt).toBeTruthy();
      expect(hob.runtime.desktopScreens.resolve(ep1!)).toBeUndefined();
      expect(fake.apps.has("job1-oneshot")).toBe(false);
      expect(fake.requests.some((r) => r.method === "DELETE" && r.pathname === `/api/screens/${ep1}` && r.search === "?force=1")).toBe(true);

      // 2. 任务运行中启动一次性 GUI 后被 stop() 停止 -> 同样完整清理临时应用与临时屏
      let releaseTurn!: () => void;
      const waitGate = new Promise<void>((resolve) => { releaseTurn = resolve; });
      hob.faux.setResponses([
        call("desktop_app", {
          action: "start",
          id: "job2-oneshot",
          name: "临时预览",
          command: "sleep 60",
          autostart: false,
          restart: "never",
        }),
        async () => {
          await waitGate;
          return text("不会到达");
        },
      ]);
      const job2 = await hob.runtime.jobs.start("hob", {
        title: "一次性GUI被手动停止",
        instruction: "运行一次性GUI",
        desktop: { mode: "ephemeral" },
      });
      await waitFor(() => fake.apps.has("job2-oneshot"));
      const running2 = hob.runtime.store.job(job2.id)!;
      const ep2 = running2.desktop!.screenId!;
      expect(fake.apps.get("job2-oneshot")?.summary.screenId).toBe(ep2);

      const stopPromise = hob.runtime.jobs.stop(job2.id, "手动取消");
      releaseTurn();
      await stopPromise;
      await hob.runtime.jobs.waitIdle();
      const settled2 = hob.runtime.store.job(job2.id)!;
      expect(settled2.status).toBe("stopped");
      expect(settled2.desktop?.destroyedAt).toBeTruthy();
      expect(hob.runtime.desktopScreens.resolve(ep2)).toBeUndefined();
      expect(fake.apps.has("job2-oneshot")).toBe(false);
      expect(fake.requests.some((r) => r.method === "DELETE" && r.pathname === `/api/screens/${ep2}` && r.search === "?force=1")).toBe(true);

      // 3. 临时屏正被用户接管（taken）或有待答登录卡时：allowStopEphemeralApps 仍保护屏幕不被销毁
      const epProtected = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "ephemeral",
        name: "受保护临时屏",
        owner: { kind: "job", jobId: "t-fake-owner", title: "受保护任务" },
      });
      const sessP = new DesktopToolSession(hob.runtime, "hob", false, undefined, false, undefined, undefined, { screenId: epProtected.id });
      await sessP.appTool().execute("p1", {
        action: "start",
        id: "ep-prot-app",
        name: "临时应用",
        command: "sleep 60",
        autostart: false,
        restart: "never",
      });
      await sessP.dispose();

      const clientId = "22222222-2222-2222-2222-222222222222";
      hob.runtime.desktopControl.connected(clientId, epProtected.id);
      hob.runtime.desktopControl.take(clientId, epProtected.id);
      await expect(hob.runtime.desktopScreens.deleteScreen(epProtected.id, {
        ignoreJobId: "t-fake-owner",
        allowStopEphemeralApps: true,
      })).rejects.toSatisfy((err: unknown) => err instanceof DesktopScreenError && err.status === 409 && err.code === "screen_taken");
      expect(fake.apps.has("ep-prot-app")).toBe(true);
      hob.runtime.desktopControl.release(clientId, epProtected.id);
      hob.runtime.desktopControl.disconnected(clientId, epProtected.id);

      // 待答登录审批卡同样保护临时屏
      hob.runtime.store.saveApproval({
        id: "q-ep-login",
        assistantId: "hob",
        title: "请登录",
        options: [{ key: "A", label: "已完成" }],
        status: "pending",
        createdAt: new Date().toISOString(),
        login: { site: "example.com", screenId: epProtected.id },
      });
      await expect(hob.runtime.desktopScreens.deleteScreen(epProtected.id, {
        ignoreJobId: "t-fake-owner",
        allowStopEphemeralApps: true,
      })).rejects.toSatisfy((err: unknown) => err instanceof DesktopScreenError && err.status === 409 && err.code === "screen_in_use");
      expect(fake.apps.has("ep-prot-app")).toBe(true);

      // 了结登录卡后，若有其他活跃任务正在使用该临时屏，同样保护不被销毁
      hob.runtime.store.saveApproval({
        id: "q-ep-login",
        assistantId: "hob",
        title: "请登录",
        options: [{ key: "A", label: "已完成" }],
        status: "answered",
        createdAt: new Date().toISOString(),
        login: { site: "example.com", screenId: epProtected.id },
      });
      hob.runtime.store.saveJob({
        id: "t-other-active",
        assistantId: "hob",
        title: "其他活跃任务",
        instruction: "继续处理",
        status: "running",
        createdAt: new Date().toISOString(),
        stats: { reads: 0, commands: 0, edits: 0 },
        activity: [],
        desktop: { mode: "ephemeral", screenId: epProtected.id },
      });
      await expect(hob.runtime.desktopScreens.deleteScreen(epProtected.id, {
        ignoreJobId: "t-fake-owner",
        allowStopEphemeralApps: true,
      })).rejects.toSatisfy((err: unknown) => err instanceof DesktopScreenError && err.status === 409 && err.code === "screen_in_use");
      expect(fake.apps.has("ep-prot-app")).toBe(true);

      // 4. 长期屏即使传入 allowStopEphemeralApps: true 也绝不放宽常驻应用删屏保护
      const named = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "named",
        name: "常驻长期屏",
      });
      const sessN = new DesktopToolSession(hob.runtime, "hob", false, undefined, false, undefined, undefined, { screenId: named.id });
      await sessN.appTool().execute("n1", {
        action: "start",
        id: "named-persistent",
        name: "常驻程序",
        command: "sleep 60",
      });
      await sessN.dispose();
      await expect(hob.runtime.desktopScreens.deleteScreen(named.id, { allowStopEphemeralApps: true }))
        .rejects.toSatisfy((err: unknown) => err instanceof DesktopScreenError && err.status === 409 && err.code === "screen_has_managed_apps");
      expect(fake.apps.has("named-persistent")).toBe(true);

      // 5. 故障重启恢复（recover + reconcile）：死亡任务的残留临时屏落 forceDelete tombstone，重连后带 ?force=1 完整清理
      const epCrash = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "ephemeral",
        name: "崩溃残留临时屏",
        owner: { kind: "job", jobId: "t-dead-job", title: "已死任务" },
      });
      const sessC = new DesktopToolSession(hob.runtime, "hob", false, undefined, false, undefined, undefined, { screenId: epCrash.id });
      await sessC.appTool().execute("c1", {
        action: "start",
        id: "crash-orphan-app",
        name: "残留临时应用",
        command: "sleep 60",
        autostart: false,
        restart: "never",
      });
      await sessC.dispose();
      hob.runtime.desktopScreens.recover();
      expect(hob.runtime.desktopScreens.pendingDeletions().some((t) => t.id === epCrash.id && t.forceDelete)).toBe(true);
      fake.requests.length = 0;
      await hob.runtime.desktopScreens.reconcile();
      expect(fake.requests.some((r) => r.method === "DELETE" && r.pathname === `/api/screens/${epCrash.id}` && r.search === "?force=1")).toBe(true);
      expect(fake.apps.has("crash-orphan-app")).toBe(false);
    } finally {
      hob.close();
      await fake.close();
    }
  });
});
