import { statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { WebSocket, WebSocketServer } from "ws";
import { describe, expect, it, vi } from "vitest";
import type { Approval, DesktopScreen, Job } from "../../shared/types.ts";
import { join } from "node:path";
import { dbFile } from "../src/db.ts";
import { archiveAssistant } from "../src/actions.ts";
import { DesktopControl } from "../src/desktop-control.ts";
import {
  DesktopScreenManager,
  MULTI_SCREEN_CAPABILITIES,
  UPGRADE_DESKTOP_IMAGE_ERROR,
} from "../src/desktop-screens.ts";
import {
  DesktopToolSession,
  clearFilledSecrets,
  desktopProfile,
  desktopScreenUsers,
  filledSecretsFor,
  rememberFilledSecret,
} from "../src/desktop-tools.ts";
import { createApp } from "../src/http.ts";
import { attachWebSockets } from "../src/main.ts";
import { writeSecret } from "../src/secrets.ts";
import { makeHob, type TestHob } from "./helpers.ts";
import { existsSync, readFileSync } from "./stored-files.ts";

interface FakeDesktopdScreen extends DesktopScreen {
  title?: string;
}

interface FakeDesktopdOptions {
  token?: string;
  capabilities?: string[] | null; // null = omit field (old desktopd)
  maxScreens?: number;
  initialScreens?: FakeDesktopdScreen[];
  port?: number;
}

interface RecordedRequest {
  method: string;
  pathname: string;
  body: Record<string, unknown> | null;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (!chunks.length) return null;
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>; } catch { return null; }
}

/** 可控的假 desktopd HTTP/WS 服务：模拟新旧镜像、能力集、429 满载、休眠、删屏、VNC 和 CDP。 */
async function startFakeDesktopdServer(options: FakeDesktopdOptions = {}) {
  const token = options.token ?? "test-desktop-token";
  let capabilities = options.capabilities === undefined ? [...MULTI_SCREEN_CAPABILITIES] : options.capabilities;
  let maxScreens = options.maxScreens ?? 6;
  const screens = new Map<string, FakeDesktopdScreen>();
  for (const screen of options.initialScreens ?? []) screens.set(screen.id, { ...screen });
  const requests: RecordedRequest[] = [];
  const vncPaths: string[] = [];
  const eventClients = new Set<WebSocket>();
  const wss = new WebSocketServer({ noServer: true });

  const list = (): DesktopScreen[] => [...screens.values()].map(({ title: _title, ...rest }) => ({ ...rest }));
  const broadcast = () => {
    const msg = JSON.stringify({ type: "screens", screens: list() });
    for (const ws of eventClients) if (ws.readyState === WebSocket.OPEN) ws.send(msg);
  };
  const sendJson = (res: ServerResponse, status: number, value: unknown) => {
    // 禁用 HTTP keep-alive 复用：避免测试里同端口重建假 desktopd 时 undici 命中已关闭的旧池连接报 ECONNRESET
    res.writeHead(status, { "content-type": "application/json", connection: "close" });
    res.end(JSON.stringify(value));
  };

  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      return sendJson(res, 401, { error: { code: "unauthorized", message: "缺 Bearer 令牌" } });
    }
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    const body = req.method === "POST" || req.method === "PATCH" ? await readJson(req) : null;
    requests.push({ method: req.method ?? "GET", pathname, body });

    if (req.method === "GET" && pathname === "/api/health") {
      return sendJson(res, 200, {
        version: capabilities ? "2.0.0-test" : "1.0.0-legacy",
        display: { width: 1280, height: 800 },
        maxScreens,
        ...(capabilities !== null ? { capabilities } : {}),
        screens: list(),
      });
    }

    const delMatch = /^\/api\/screens\/([a-z0-9-]{1,64})$/.exec(pathname);
    if (delMatch && req.method === "DELETE") {
      if (!capabilities?.includes("screen-delete")) {
        return sendJson(res, 404, { error: { code: "not_found", message: `没有这个接口：DELETE ${pathname}` } });
      }
      const id = delMatch[1]!;
      const existed = screens.delete(id);
      broadcast();
      return sendJson(res, 200, { deleted: existed });
    }

    const actionMatch = /^\/api\/screens\/([a-z0-9-]{1,64})\/(start|stop|browser\/(?:start|focus|sync))$/.exec(pathname);
    if (actionMatch && req.method === "POST") {
      const [, id, action] = actionMatch;
      if (action === "start" || action === "browser/start") {
        const existing = screens.get(id);
        const runningCount = [...screens.values()].filter((s) => s.running).length;
        if (!existing?.running && runningCount >= maxScreens) {
          return sendJson(res, 429, { error: { code: "too_many_screens", message: "屏幕数量已达上限" } });
        }
        const next: FakeDesktopdScreen = {
          id,
          running: true,
          browserRunning: action === "browser/start" ? true : (existing?.browserRunning ?? false),
          viewers: existing?.viewers ?? 0,
          lastActiveAt: new Date().toISOString(),
          isolated: typeof body?.isolated === "boolean" ? body.isolated : (existing?.isolated ?? false),
          ephemeral: typeof body?.ephemeral === "boolean" ? body.ephemeral : (existing?.ephemeral ?? false),
          ...(typeof body?.title === "string" ? { title: body.title } : existing?.title ? { title: existing.title } : {}),
        };
        screens.set(id, next);
        broadcast();
        return sendJson(res, 200, action === "browser/start" ? { cdp: `/cdp/${id}` } : {});
      }
      if (action === "stop") {
        const existing = screens.get(id);
        if (existing) {
          existing.running = false;
          existing.browserRunning = false;
          broadcast();
        }
        return sendJson(res, 200, {});
      }
      if (action === "browser/focus") {
        return sendJson(res, 200, {});
      }
      if (action === "browser/sync") {
        const existing = screens.get(id);
        return sendJson(res, 200, existing?.isolated ? { cookies: 0, skipped: true } : { cookies: 2 });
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
        ws.send(JSON.stringify({ type: "screens", screens: list() }));
        ws.on("close", () => eventClients.delete(ws));
        ws.on("error", () => {});
      });
      return;
    }
    if (/^\/vnc\/[a-z0-9-]{1,64}$/.test(pathname)) {
      vncPaths.push(req.url ?? pathname);
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on("error", () => {});
      });
      return;
    }
    if (/^\/cdp\/[a-z0-9-]{1,64}$/.test(pathname)) {
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on("error", () => {});
      });
      return;
    }
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    socket.destroy();
  });

  server.listen(options.port ?? 0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    token,
    screens,
    requests,
    vncPaths,
    broadcast,
    setCapabilities(next: string[] | null) { capabilities = next; },
    setMaxScreens(next: number) { maxScreens = next; },
    async close() {
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    },
  };
}

function configureDesktop(hob: TestHob, url: string, token: string) {
  hob.runtime.settings.setDesktop(hob.runtime.settings.get().revision, { url, enabled: true });
  writeSecret(hob.home, "desktop:token", token);
}

async function loginCookie(hob: TestHob): Promise<string> {
  const app = createApp(hob.runtime, { home: hob.home });
  const login = await app.request("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "test" }),
  });
  return login.headers.get("set-cookie")!.split(";")[0]!;
}

function addAssistant(hob: TestHob, id: string, name: string) {
  hob.runtime.store.saveAssistant({
    id,
    name,
    sprite: "spark",
    duty: "协助处理日常任务",
    instructions: "",
    createdAt: new Date().toISOString(),
  });
}

function makeJob(overrides: Partial<Job> & Pick<Job, "id" | "assistantId" | "title" | "status">): Job {
  return {
    instruction: "检查页面",
    createdAt: new Date().toISOString(),
    stats: { reads: 0, commands: 0, edits: 0 },
    activity: [],
    ...overrides,
  };
}

function makeLoginApproval(overrides: Partial<Approval> & Pick<Approval, "id" | "assistantId">): Approval {
  return {
    title: "请登录网站",
    options: [{ key: "A", label: "已完成" }],
    status: "pending",
    source: "router",
    login: { site: "example.test", reason: "查看后台", screenId: undefined },
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("DesktopScreenManager 注册表与生命周期（票 425）", () => {
  it("隐式派生主屏、创建查询扩展屏、0600 原子持久化、会话绑定与配额上限", async () => {
    const fake = await startFakeDesktopdServer({ maxScreens: 6 });
    const hob = makeHob({}, {
      env: {
        HOB_MAX_NAMED_SCREENS_PER_ASSISTANT: "2",
        HOB_MAX_NAMED_SCREENS: "3",
        HOB_MAX_EPHEMERAL_SCREENS_PER_ASSISTANT: "2",
        HOB_MAX_EPHEMERAL_SCREENS: "3",
      },
    });
    try {
      configureDesktop(hob, fake.url, fake.token);
      addAssistant(hob, "ops", "运维助手");
      const mgr = hob.runtime.desktopScreens;

      // 单屏初始状态不落盘冗余文件，主屏隐式派生
      expect(existsSync(join(hob.home, "system", "desktop-screens.json"))).toBe(false);
      expect(mgr.primaryScreenId("hob")).toBe(desktopProfile("hob"));
      expect(mgr.resolve("hob")).toEqual({ id: "hob", assistantId: "hob", kind: "primary", loginIsolation: "shared", proxySource: "direct" });
      expect(mgr.listForAssistant("hob")).toEqual([{ id: "hob", assistantId: "hob", kind: "primary", loginIsolation: "shared", proxySource: "direct" }]);
      const initialCatalog = mgr.catalog().map((m) => `${m.assistantId}:${m.id}:${m.kind}`);
      expect(initialCatalog).toContain("hob:hob:primary");
      expect(initialCatalog).toContain("ops:ops:primary");
      expect(initialCatalog).toHaveLength(hob.runtime.store.assistants().length);

      // 校验名称与用途参数
      await expect(mgr.createScreen({ assistantId: "hob", kind: "named", name: "   " })).rejects.toThrow("1–40");
      await expect(mgr.createScreen({ assistantId: "hob", kind: "named", name: "字".repeat(41) })).rejects.toThrow("40");
      await expect(mgr.createScreen({ assistantId: "hob", kind: "named", name: "合法名称", purpose: "说".repeat(121) })).rejects.toThrow("120");
      await expect(mgr.createScreen({ assistantId: "missing", kind: "named", name: "测试" })).rejects.toThrow("助手不存在");

      // 创建长期屏与临时屏（使用单调递增时间戳，避免同一毫秒内创建落入随机 ID 字母序导致脆弱排序断言）
      let seqMs = Date.parse("2026-12-13T00:00:00.000Z");
      const origToIso = Date.prototype.toISOString;
      const isoSpy = vi.spyOn(Date.prototype, "toISOString").mockImplementation(() => {
        seqMs += 1_000;
        return origToIso.call(new Date(seqMs));
      });
      let named1: Awaited<ReturnType<typeof mgr.createScreen>>;
      let named2: Awaited<ReturnType<typeof mgr.createScreen>>;
      let ep1: Awaited<ReturnType<typeof mgr.createScreen>>;
      let ep2: Awaited<ReturnType<typeof mgr.createScreen>>;
      try {
        named1 = await mgr.createScreen({
          assistantId: "hob",
          kind: "named",
          name: "客户B后台",
          purpose: "维护独立客户账号会话",
          loginIsolation: "isolated",
        });
        named2 = await mgr.createScreen({
          assistantId: "hob",
          kind: "named",
          name: "测试工作台",
          instanceId: "pool-a",
        });
        ep1 = await mgr.createScreen({
          assistantId: "hob",
          kind: "ephemeral",
          name: "并行查询",
          loginIsolation: "shared",
          owner: { kind: "session", sessionKey: "hob", place: {} },
        });
        ep2 = await mgr.createScreen({
          assistantId: "hob",
          kind: "ephemeral",
          loginIsolation: "isolated",
          owner: { kind: "job", jobId: "t-1001", title: "访客验证" },
        });
      } finally {
        isoSpy.mockRestore();
      }

      expect(named1.id).toMatch(/^sc-[a-z0-9]{8}$/);
      expect("instanceId" in named1).toBe(false);
      expect(named2.instanceId).toBe("pool-a");
      expect(ep1.id).toMatch(/^ep-[a-z0-9]{8}$/);
      expect(ep2.loginIsolation).toBe("isolated");

      // 顺序：主屏 -> 长期屏 -> 临时屏
      expect(mgr.listForAssistant("hob").map((m) => m.id)).toEqual(["hob", named1.id, named2.id, ep1.id, ep2.id]);

      // 落盘权限 0600，且不含主屏冗余记录
      const file = join(hob.home, "system", "desktop-screens.json");
      expect(statSync(dbFile(hob.home)).mode & 0o777).toBe(0o600);
      const raw = JSON.parse(readFileSync(file, "utf8")) as { version: number; screens: { id: string }[] };
      expect(raw.version).toBe(1);
      expect(raw.screens.some((s) => s.id === "hob")).toBe(false);

      // 会话绑定：长期屏持久化、临时屏仅内存
      mgr.setSessionScreen("hob", named1.id);
      mgr.setSessionScreen("hob@tp-1", ep1.id);
      expect(mgr.sessionScreen("hob")).toBe(named1.id);
      expect(mgr.sessionScreen("hob@tp-1")).toBe(ep1.id);

      const reloaded = new DesktopScreenManager(hob.runtime);
      expect(reloaded.resolve(named1.id)?.name).toBe("客户B后台");
      expect(reloaded.sessionScreen("hob")).toBe(named1.id);
      expect(reloaded.sessionScreen("hob@tp-1")).toBe("hob"); // 临时屏绑定未持久化，重启回退主屏

      mgr.clearSessionScreen("hob");
      expect(mgr.sessionScreen("hob")).toBe("hob");

      // 单助手长期屏配额（上限 2）与全局长期屏配额（上限 3）
      await expect(mgr.createScreen({ assistantId: "hob", kind: "named", name: "第三块" })).rejects.toThrow("客户B后台");
      const opsNamed = await mgr.createScreen({ assistantId: "ops", kind: "named", name: "运维台" });
      expect(opsNamed.id).toMatch(/^sc-[a-z0-9]{8}$/);
      await expect(mgr.createScreen({ assistantId: "ops", kind: "named", name: "超全局" })).rejects.toThrow("全局长期屏幕数量已达上限");

      // 单助手临时屏配额（上限 2）与全局临时屏配额（上限 3）
      await expect(mgr.createScreen({ assistantId: "hob", kind: "ephemeral" })).rejects.toThrow("并行查询");
      await mgr.createScreen({ assistantId: "ops", kind: "ephemeral", name: "运维临时" });
      await expect(mgr.createScreen({ assistantId: "ops", kind: "ephemeral" })).rejects.toThrow("全局并发临时屏幕数量已达上限");
    } finally {
      hob.close();
      await fake.close();
    }
  });

  it("严格兼容旧 desktopd（无 capabilities）：主屏照常工作，扩展屏/独立登录/删屏诚实报错绝不降级", async () => {
    const legacy = await startFakeDesktopdServer({
      capabilities: null, // 模拟旧版 desktopd，不返回 capabilities
      maxScreens: 6,
      initialScreens: [{ id: "hob", running: false, browserRunning: false, viewers: 0, lastActiveAt: null }],
    });
    const hob = makeHob();
    try {
      configureDesktop(hob, legacy.url, legacy.token);
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await loginCookie(hob);

      // 主屏启动与打开浏览器照常工作
      const startRes = await app.request("/api/desktop/screens/hob/start", { method: "POST", headers: { cookie } });
      expect(startRes.status).toBe(200);
      const browserRes = await app.request("/api/desktop/browser", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ assistantId: "hob" }),
      });
      expect(browserRes.status).toBe(200);

      // 连通 DesktopEvents 后探测到旧镜像，supportsMultiScreen 为 false
      hob.runtime.desktopEvents.restart();
      await vi.waitFor(() => expect(hob.runtime.desktopScreens.capabilities()).toEqual([]));
      expect(hob.runtime.desktopScreens.supportsMultiScreen()).toBe(false);

      // 创建长期屏、临时屏、独立登录屏均诚实报错提示升级
      await expect(hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "named",
        name: "独立账号",
        loginIsolation: "isolated",
      })).rejects.toThrow(UPGRADE_DESKTOP_IMAGE_ERROR);
      await expect(hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "ephemeral",
      })).rejects.toThrow(UPGRADE_DESKTOP_IMAGE_ERROR);

      // 若此前在新镜像下已建过独立屏，后来降级到旧镜像：启动与删屏均诚实报错，绝不静默降级为共享登录
      hob.runtime.desktopScreens.updateHealth({ capabilities: [...MULTI_SCREEN_CAPABILITIES], maxScreens: 6 });
      const isolated = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "named",
        name: "严禁降级",
        loginIsolation: "isolated",
      });
      hob.runtime.desktopScreens.updateHealth({ capabilities: [], maxScreens: 6 });
      const beforeStarts = legacy.requests.filter((r) => r.pathname.includes(isolated.id)).length;
      await expect(hob.runtime.desktopScreens.ensureScreenReady(isolated.id, "screen")).rejects.toThrow(UPGRADE_DESKTOP_IMAGE_ERROR);
      await expect(hob.runtime.desktopScreens.deleteScreen(isolated.id)).rejects.toThrow(UPGRADE_DESKTOP_IMAGE_ERROR);
      expect(legacy.requests.filter((r) => r.pathname.includes(isolated.id)).length).toBe(beforeStarts);
    } finally {
      hob.close();
      await legacy.close();
    }
  });

  it("429 满载时自动休眠最久完全空闲屏再重试一次，绝不休眠有观看者/活跃任务/CDP/接管/登录卡的屏", async () => {
    const fake = await startFakeDesktopdServer({ maxScreens: 3 });
    const hob = makeHob();
    try {
      configureDesktop(hob, fake.url, fake.token);
      addAssistant(hob, "ops", "运维");
      const mgr = hob.runtime.desktopScreens;
      mgr.updateHealth({ capabilities: [...MULTI_SCREEN_CAPABILITIES], maxScreens: 3 });

      const scViewer = await mgr.createScreen({ assistantId: "hob", kind: "named", name: "有人看" });
      const scIdleOld = await mgr.createScreen({ assistantId: "hob", kind: "named", name: "最久空闲", loginIsolation: "isolated" });
      const scIdleNew = await mgr.createScreen({ assistantId: "hob", kind: "named", name: "较新空闲" });
      const scTarget = await mgr.createScreen({ assistantId: "hob", kind: "named", name: "目标新屏", loginIsolation: "isolated" });

      // 场景 1：3 块屏跑满（maxScreens=3），scViewer 最旧但 viewers=1，scIdleOld 次旧且完全空闲 -> 仅休眠 scIdleOld 后重试成功
      fake.screens.set(scViewer.id, { id: scViewer.id, running: true, browserRunning: true, viewers: 1, lastActiveAt: "2026-12-13T00:01:00.000Z" });
      fake.screens.set(scIdleOld.id, { id: scIdleOld.id, running: true, browserRunning: false, viewers: 0, lastActiveAt: "2026-12-13T00:02:00.000Z", isolated: true });
      fake.screens.set(scIdleNew.id, { id: scIdleNew.id, running: true, browserRunning: false, viewers: 0, lastActiveAt: "2026-12-13T00:05:00.000Z" });

      fake.requests.length = 0;
      const readyRes = await mgr.ensureScreenReady(scTarget.id, "browser");
      expect(readyRes.cdp).toBe(`/cdp/${scTarget.id}`);
      // 确认仅调用 stop（休眠）而非 DELETE，且休眠的是 scIdleOld
      expect(fake.requests.some((r) => r.method === "POST" && r.pathname === `/api/screens/${scIdleOld.id}/stop`)).toBe(true);
      expect(fake.requests.some((r) => r.method === "DELETE")).toBe(false);
      // 确认透传了 { isolated, ephemeral, title }
      const targetStart = fake.requests.filter((r) => r.method === "POST" && r.pathname === `/api/screens/${scTarget.id}/browser/start`).at(-1);
      expect(targetStart?.body).toEqual({ isolated: true, ephemeral: false, title: "目标新屏", proxySource: "direct", proxy: null });
      // scIdleOld profile 仍在目录中（仅休眠）
      expect(mgr.resolve(scIdleOld.id)?.id).toBe(scIdleOld.id);

      // 场景 2：所有运行中屏幕都受保护（接管 / 活跃任务 / 待答登录卡 / 活跃 CDP），429 不休眠任何屏幕并诚实报错
      const scTaken = await mgr.createScreen({ assistantId: "ops", kind: "named", name: "被接管" });
      const scJob = await mgr.createScreen({ assistantId: "ops", kind: "named", name: "跑任务" });
      const scLogin = await mgr.createScreen({ assistantId: "ops", kind: "named", name: "等登录" });
      const scNext = await mgr.createScreen({ assistantId: "ops", kind: "named", name: "新请求" });

      fake.screens.clear();
      fake.setMaxScreens(4);
      mgr.updateHealth({ capabilities: [...MULTI_SCREEN_CAPABILITIES], maxScreens: 4 });
      fake.screens.set("hob", { id: "hob", running: true, browserRunning: true, viewers: 0, lastActiveAt: "2026-12-13T00:00:00.000Z" });
      fake.screens.set(scTaken.id, { id: scTaken.id, running: true, browserRunning: false, viewers: 0, lastActiveAt: "2026-12-13T00:01:00.000Z" });
      fake.screens.set(scJob.id, { id: scJob.id, running: true, browserRunning: false, viewers: 0, lastActiveAt: "2026-12-13T00:02:00.000Z" });
      fake.screens.set(scLogin.id, { id: scLogin.id, running: true, browserRunning: false, viewers: 0, lastActiveAt: "2026-12-13T00:03:00.000Z" });

      // 保护 1：hob 有活跃 CDP 连接（经真实 BrowserRelay 连到假 desktopd /cdp/hob）
      const toolSession = new DesktopToolSession(hob.runtime, "hob", false, "查资料");
      const cliEnv = await toolSession.preparePlaywrightCli();
      const cdpWs = new WebSocket(cliEnv.PLAYWRIGHT_MCP_CDP_ENDPOINT, {
        headers: { Authorization: cliEnv.PLAYWRIGHT_MCP_CDP_HEADERS.replace(/^Authorization:\s*/i, "") },
      });
      await once(cdpWs, "open");

      // 保护 2：scTaken 被用户接管
      const clientA = "11111111-1111-1111-1111-111111111111";
      hob.runtime.desktopControl.connected(clientA, scTaken.id);
      hob.runtime.desktopControl.take(clientA, scTaken.id);

      // 保护 3：scJob 绑定了 running 任务
      hob.runtime.store.saveJob(makeJob({
        id: "t-busy",
        assistantId: "ops",
        title: "巡检后台",
        status: "running",
        desktop: { mode: "named", screenId: scJob.id },
      }));

      // 保护 4：scLogin 有待答登录审批卡
      hob.runtime.store.saveApproval(makeLoginApproval({
        id: "ap-login-busy",
        assistantId: "ops",
        login: { site: "admin.example", reason: "登录后台", screenId: scLogin.id },
      }));

      try {
        fake.requests.length = 0;
        await expect(mgr.ensureScreenReady(scNext.id, "screen")).rejects.toThrow("无法自动休眠让位");
        expect(fake.requests.some((r) => r.pathname.endsWith("/stop"))).toBe(false);
      } finally {
        cdpWs.terminate();
        await toolSession.dispose();
      }
    } finally {
      hob.close();
      await fake.close();
    }
  });

  it("离线删除落 deleting tombstone，重连 desktopEvents 后同步能力并由 reconcile 补删（含孤儿临时屏清扫）", async () => {
    const fake1 = await startFakeDesktopdServer();
    const port = fake1.port;
    const hob = makeHob();
    try {
      configureDesktop(hob, fake1.url, fake1.token);
      const mgr = hob.runtime.desktopScreens;
      mgr.updateHealth({ capabilities: [...MULTI_SCREEN_CAPABILITIES], maxScreens: 6 });

      const sc = await mgr.createScreen({ assistantId: "hob", kind: "named", name: "离线删屏" });
      fake1.screens.set(sc.id, { id: sc.id, running: false, browserRunning: false, viewers: 0, lastActiveAt: null });

      // 挂上接管锁、内存密码与会话绑定，确认删屏时立即清理
      const clientA = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
      hob.runtime.desktopControl.connected(clientA, sc.id);
      hob.runtime.desktopControl.take(clientA, sc.id);
      rememberFilledSecret(hob.runtime, sc.id, "top-secret-pw");
      mgr.setSessionScreen("hob", sc.id);

      // 先关掉 desktopd 模拟离线
      await fake1.close();
      mgr.resetHealth();

      const delRes = await mgr.deleteScreen(sc.id, { allowReleaseClient: clientA });
      expect(delRes).toEqual({ deleted: true, remoteDeleted: false });
      expect(mgr.resolve(sc.id)).toBeUndefined();
      expect(mgr.catalog().some((m) => m.id === sc.id)).toBe(false);
      expect(hob.runtime.desktopControl.state(clientA, sc.id)).toEqual({ taken: false, mine: false });
      expect(filledSecretsFor(hob.runtime, sc.id)).toEqual([]);
      expect(mgr.sessionScreen("hob")).toBe("hob");
      expect(mgr.pendingDeletions().map((r) => r.id)).toEqual([sc.id]);

      // 同端口重启新 desktopd，带上 sc.id 以及一个 Hob 未知的已停止孤儿临时屏 ep-orphan01
      const fake2 = await startFakeDesktopdServer({
        port,
        maxScreens: 8,
        initialScreens: [
          { id: "hob", running: true, browserRunning: false, viewers: 0, lastActiveAt: new Date().toISOString() },
          { id: sc.id, running: false, browserRunning: false, viewers: 0, lastActiveAt: null },
          { id: "ep-orphan01", running: false, browserRunning: false, viewers: 0, lastActiveAt: null, ephemeral: true },
          { id: "ep-fresh002", running: true, browserRunning: false, viewers: 0, lastActiveAt: new Date().toISOString(), ephemeral: true },
        ],
      });
      try {
        const pushed: Array<{ catalog?: unknown[]; maxScreens?: number; capabilities?: string[] }> = [];
        const unsub = hob.runtime.bus.subscribe((event) => {
          if (event.type === "desktop-screens") pushed.push({ catalog: event.catalog, maxScreens: event.maxScreens, capabilities: event.capabilities });
        });

        hob.runtime.desktopEvents.restart();
        await vi.waitFor(() => expect(mgr.pendingDeletions()).toEqual([]), { timeout: 4000 });
        await vi.waitFor(() => expect(fake2.screens.has("ep-orphan01")).toBe(false), { timeout: 4000 });

        expect(fake2.screens.has(sc.id)).toBe(false);
        // 刚刚活跃运行中的未知临时屏不误删
        expect(fake2.screens.has("ep-fresh002")).toBe(true);
        // DesktopEvents 推送了 catalog、maxScreens、capabilities
        expect(pushed.some((e) => e.maxScreens === 8 && e.capabilities?.includes("screen-delete") && Array.isArray(e.catalog))).toBe(true);
        unsub();
      } finally {
        hob.runtime.desktopEvents.stop();
        await fake2.close();
      }
    } finally {
      hob.close();
      await fake1.close().catch(() => {});
    }
  });

  it("recover() 清扫死任务与无登录卡的会话临时屏，保护挂起登录卡的会话临时屏和长期屏", async () => {
    const fake = await startFakeDesktopdServer();
    const hob = makeHob({}, {
      env: {
        HOB_MAX_EPHEMERAL_SCREENS_PER_ASSISTANT: "5",
        HOB_MAX_EPHEMERAL_SCREENS: "5",
      },
    });
    try {
      configureDesktop(hob, fake.url, fake.token);
      const mgr = hob.runtime.desktopScreens;
      mgr.updateHealth({ capabilities: [...MULTI_SCREEN_CAPABILITIES], maxScreens: 6 });

      const named = await mgr.createScreen({ assistantId: "hob", kind: "named", name: "持久屏" });
      const epRunningJob = await mgr.createScreen({
        assistantId: "hob",
        kind: "ephemeral",
        owner: { kind: "job", jobId: "t-crashed", title: "崩溃任务" },
      });
      const epDoneJob = await mgr.createScreen({
        assistantId: "hob",
        kind: "ephemeral",
        owner: { kind: "job", jobId: "t-done", title: "完成任务" },
      });
      const epSessionGuarded = await mgr.createScreen({
        assistantId: "hob",
        kind: "ephemeral",
        owner: { kind: "session", sessionKey: "hob", place: {} },
      });
      const epSessionIdle = await mgr.createScreen({
        assistantId: "hob",
        kind: "ephemeral",
        owner: { kind: "session", sessionKey: "hob@tp-2", place: { topicId: "tp-2" } },
      });

      hob.runtime.store.saveJob(makeJob({
        id: "t-crashed",
        assistantId: "hob",
        title: "崩溃任务",
        status: "running",
        desktop: { mode: "ephemeral", screenId: epRunningJob.id, loginIsolation: "shared" },
      }));
      hob.runtime.store.saveJob(makeJob({
        id: "t-done",
        assistantId: "hob",
        title: "完成任务",
        status: "done",
        desktop: { mode: "ephemeral", screenId: epDoneJob.id, loginIsolation: "shared" },
      }));
      hob.runtime.store.saveApproval(makeLoginApproval({
        id: "ap-guard",
        assistantId: "hob",
        source: "router",
        login: { site: "portal.example", reason: "继续登录", screenId: epSessionGuarded.id },
      }));

      // 模拟重启恢复：先 jobs.recover()，再 desktopScreens.recover()
      hob.runtime.jobs.recover();
      const restartedMgr = new DesktopScreenManager(hob.runtime);
      restartedMgr.recover();

      expect(restartedMgr.resolve(named.id)?.id).toBe(named.id);
      expect(restartedMgr.resolve(epSessionGuarded.id)?.id).toBe(epSessionGuarded.id);
      expect(restartedMgr.resolve(epRunningJob.id)).toBeUndefined();
      expect(restartedMgr.resolve(epDoneJob.id)).toBeUndefined();
      expect(restartedMgr.resolve(epSessionIdle.id)).toBeUndefined();

      const pendingIds = restartedMgr.pendingDeletions().map((r) => r.id).sort();
      expect(pendingIds).toEqual([epRunningJob.id, epDoneJob.id, epSessionIdle.id].sort());
      // 死任务的 job.desktop.destroyedAt 同步记好
      expect(hob.runtime.store.job("t-crashed")?.desktop?.destroyedAt).toBeTruthy();
      expect(hob.runtime.store.job("t-done")?.desktop?.destroyedAt).toBeTruthy();

      // 连通后 reconcile 清理全部 tombstone
      restartedMgr.updateHealth({ capabilities: [...MULTI_SCREEN_CAPABILITIES], maxScreens: 6 });
      await restartedMgr.reconcile();
      expect(restartedMgr.pendingDeletions()).toEqual([]);
      for (const id of pendingIds) {
        expect(fake.requests.some((r) => r.method === "DELETE" && r.pathname === `/api/screens/${id}`)).toBe(true);
      }
    } finally {
      hob.close();
      await fake.close();
    }
  });

  it("archiveAssistant 清理被归档助手的主屏与全部扩展屏（在线立即删除、离线落 tombstone 重连补删）", async () => {
    const fake = await startFakeDesktopdServer();
    const hob = makeHob();
    try {
      configureDesktop(hob, fake.url, fake.token);
      addAssistant(hob, "writer", "写作助手");
      addAssistant(hob, "analyst", "分析助手");
      const mgr = hob.runtime.desktopScreens;
      mgr.updateHealth({ capabilities: [...MULTI_SCREEN_CAPABILITIES], maxScreens: 6 });

      const wNamed = await mgr.createScreen({ assistantId: "writer", kind: "named", name: "专栏后台" });
      const wEp = await mgr.createScreen({ assistantId: "writer", kind: "ephemeral", name: "临时稿件" });
      fake.screens.set("writer", { id: "writer", running: false, browserRunning: false, viewers: 0, lastActiveAt: null });
      fake.screens.set(wNamed.id, { id: wNamed.id, running: false, browserRunning: false, viewers: 0, lastActiveAt: null });
      fake.screens.set(wEp.id, { id: wEp.id, running: false, browserRunning: false, viewers: 0, lastActiveAt: null });

      const clientA = "22222222-2222-2222-2222-222222222222";
      hob.runtime.desktopControl.connected(clientA, wNamed.id);
      hob.runtime.desktopControl.take(clientA, wNamed.id);
      rememberFilledSecret(hob.runtime, "writer", "writer-pw");
      rememberFilledSecret(hob.runtime, wNamed.id, "named-pw");
      mgr.setSessionScreen("writer", wNamed.id);

      // 在线归档 writer：清理锁、密码、主屏与扩展屏，全部远程 DELETE
      const res1 = await archiveAssistant(hob.runtime, "writer");
      expect(res1.status).toBe(200);
      expect(mgr.resolve("writer")).toBeUndefined();
      expect(mgr.resolve(wNamed.id)).toBeUndefined();
      expect(mgr.resolve(wEp.id)).toBeUndefined();
      expect(hob.runtime.desktopControl.state(clientA, wNamed.id).taken).toBe(false);
      expect(filledSecretsFor(hob.runtime, "writer")).toEqual([]);
      expect(filledSecretsFor(hob.runtime, wNamed.id)).toEqual([]);
      expect(mgr.pendingDeletions()).toEqual([]);
      for (const id of ["writer", wNamed.id, wEp.id]) {
        expect(fake.requests.some((r) => r.method === "DELETE" && r.pathname === `/api/screens/${id}`)).toBe(true);
      }

      // 离线归档 analyst：不阻断归档，落主屏 + 扩展屏 tombstone，重连后补删
      const aNamed = await mgr.createScreen({ assistantId: "analyst", kind: "named", name: "报表台" });
      const port = fake.port;
      await fake.close();
      mgr.resetHealth();

      const res2 = await archiveAssistant(hob.runtime, "analyst");
      expect(res2.status).toBe(200);
      expect(mgr.pendingDeletions().map((r) => r.id).sort()).toEqual(["analyst", aNamed.id].sort());

      const fake2 = await startFakeDesktopdServer({
        port,
        initialScreens: [
          { id: "analyst", running: false, browserRunning: false, viewers: 0, lastActiveAt: null },
          { id: aNamed.id, running: false, browserRunning: false, viewers: 0, lastActiveAt: null },
        ],
      });
      try {
        await mgr.refreshHealth();
        await mgr.reconcile();
        expect(mgr.pendingDeletions()).toEqual([]);
        expect(fake2.screens.has("analyst")).toBe(false);
        expect(fake2.screens.has(aNamed.id)).toBe(false);
      } finally {
        await fake2.close();
      }
    } finally {
      hob.close();
      await fake.close().catch(() => {});
    }
  });

  it("HTTP 控制面（GET/DELETE screens、POST control/browser）与 VNC 校验、clearScreen 完整闭环", async () => {
    const fake = await startFakeDesktopdServer({ maxScreens: 6 });
    const hob = makeHob();
    const proxy = createServer();
    const detach = attachWebSockets(proxy, hob.runtime);
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    try {
      configureDesktop(hob, fake.url, fake.token);
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await loginCookie(hob);
      const mgr = hob.runtime.desktopScreens;
      mgr.updateHealth({ capabilities: [...MULTI_SCREEN_CAPABILITIES], maxScreens: 6 });

      const sc = await mgr.createScreen({
        assistantId: "hob",
        kind: "named",
        name: "后台B",
        loginIsolation: "isolated",
      });

      // 待答登录审批卡挂在扩展屏上，desktopScreenUsers 与 GET /api/desktop/screens 归属精确 screenId
      const approval = makeLoginApproval({
        id: "ap-ext",
        assistantId: "hob",
        login: { site: "b.example", reason: "登录后台B", screenId: sc.id },
      });
      hob.runtime.store.saveApproval(approval);
      expect(desktopScreenUsers(hob.runtime)[sc.id]).toHaveLength(1);
      expect(desktopScreenUsers(hob.runtime)["hob"]).toBeUndefined();

      const viewRes = await app.request("/api/desktop/screens", { headers: { cookie } });
      expect(viewRes.status).toBe(200);
      const view = await viewRes.json() as {
        catalog: { id: string }[];
        maxScreens?: number;
        capabilities?: string[];
        users: Record<string, unknown[]>;
      };
      expect(view.catalog.map((m) => m.id)).toContain("hob");
      expect(view.catalog.map((m) => m.id)).toContain(sc.id);
      expect(view.catalog).toHaveLength(hob.runtime.store.assistants().length + 1);
      expect(view.maxScreens).toBe(6);
      expect(view.capabilities).toEqual([...MULTI_SCREEN_CAPABILITIES]);
      expect(view.users[sc.id]).toHaveLength(1);

      // POST /api/desktop/screens/:id/start 透传元数据并支持 429 自动休眠空闲屏让位
      const scIdle = await mgr.createScreen({ assistantId: "hob", kind: "named", name: "空闲待休眠" });
      fake.setMaxScreens(1);
      fake.screens.clear();
      fake.screens.set(scIdle.id, { id: scIdle.id, running: true, browserRunning: false, viewers: 0, lastActiveAt: "2026-12-13T00:00:00.000Z" });
      fake.requests.length = 0;
      const start429Recovered = await app.request(`/api/desktop/screens/${sc.id}/start`, { method: "POST", headers: { cookie } });
      expect(start429Recovered.status).toBe(200);
      expect(fake.requests.some((r) => r.method === "POST" && r.pathname === `/api/screens/${scIdle.id}/stop`)).toBe(true);
      fake.setMaxScreens(6);
      await mgr.deleteScreen(scIdle.id);

      // POST /api/desktop/browser 优先按 screen 唤醒聚焦，未知 screen 404
      fake.requests.length = 0;
      const openExt = await app.request("/api/desktop/browser", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ screen: sc.id, assistantId: "hob" }),
      });
      expect(openExt.status).toBe(200);
      expect(fake.requests.map((r) => `${r.method} ${r.pathname}`)).toEqual([
        `POST /api/screens/${sc.id}/browser/start`,
        `POST /api/screens/${sc.id}/browser/focus`,
      ]);
      const openMissing = await app.request("/api/desktop/browser", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ screen: "sc-missing0" }),
      });
      expect(openMissing.status).toBe(404);

      // POST /api/desktop/control 校验屏幕合法性
      const clientA = "33333333-3333-3333-3333-333333333333";
      const clientB = "44444444-4444-4444-4444-444444444444";
      const badControl = await app.request("/api/desktop/control", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ client: clientA, screen: "sc-missing0", action: "take" }),
      });
      expect(badControl.status).toBe(404);

      // VNC 升级：允许已注册扩展屏，拒绝未知屏幕
      const proxyPort = (proxy.address() as AddressInfo).port;
      const vncExt = new WebSocket(`ws://127.0.0.1:${proxyPort}/api/desktop/vnc?screen=${sc.id}&client=${clientA}`, {
        headers: { cookie },
      });
      await once(vncExt, "open");
      expect(fake.vncPaths).toContain(`/vnc/${sc.id}`);

      const vncUnknown = new WebSocket(`ws://127.0.0.1:${proxyPort}/api/desktop/vnc?screen=sc-missing0&client=${clientA}`, {
        headers: { cookie },
      });
      const [, vnc404] = await once(vncUnknown, "unexpected-response");
      expect(vnc404.statusCode).toBe(404);
      vnc404.resume();

      // 接管扩展屏
      const takeRes = await app.request("/api/desktop/control", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ client: clientA, screen: sc.id, action: "take" }),
      });
      expect(takeRes.status).toBe(200);
      expect(await takeRes.json()).toEqual({ taken: true, mine: true });

      // DELETE /api/desktop/screens/:id 各类拒绝与放行
      expect((await app.request("/api/desktop/screens/hob", { method: "DELETE", headers: { cookie } })).status).toBe(409);
      expect((await app.request("/api/desktop/screens/sc-missing0", { method: "DELETE", headers: { cookie } })).status).toBe(404);
      expect((await app.request("/api/desktop/screens/BadId", { method: "DELETE", headers: { cookie } })).status).toBe(400);

      // 有挂起登录卡时拒绝删除（409）
      expect((await app.request(`/api/desktop/screens/${sc.id}?client=${clientA}`, { method: "DELETE", headers: { cookie } })).status).toBe(409);
      // 了结登录卡后：有活跃任务绑定时仍拒绝删除（409）
      hob.runtime.store.saveApproval({ ...approval, status: "answered" });
      const activeJob = makeJob({
        id: "t-lock-del",
        assistantId: "hob",
        title: "占用中任务",
        status: "running",
        desktop: { mode: "named", screenId: sc.id },
      });
      hob.runtime.store.saveJob(activeJob);
      expect((await app.request(`/api/desktop/screens/${sc.id}?client=${clientA}`, { method: "DELETE", headers: { cookie } })).status).toBe(409);
      hob.runtime.store.saveJob({ ...activeJob, status: "done" });
      // 其他人删除（clientB）仍被 409 拒绝
      expect((await app.request(`/api/desktop/screens/${sc.id}?client=${clientB}`, { method: "DELETE", headers: { cookie } })).status).toBe(409);

      // 本人（clientA）删除：自动释放接管锁、广播 desktop-control taken=false、删远端成功
      const controlEvents: Array<{ screen: string; taken: boolean }> = [];
      const unsub = hob.runtime.bus.subscribe((event) => {
        if (event.type === "desktop-control") controlEvents.push({ screen: event.screen, taken: event.taken });
      });
      rememberFilledSecret(hob.runtime, sc.id, "sec-b");
      const delOk = await app.request(`/api/desktop/screens/${sc.id}?client=${clientA}`, { method: "DELETE", headers: { cookie } });
      expect(delOk.status).toBe(200);
      expect(await delOk.json()).toEqual({ ok: true, remoteDeleted: true });
      expect(controlEvents).toContainEqual({ screen: sc.id, taken: false });
      expect(filledSecretsFor(hob.runtime, sc.id)).toEqual([]);

      // 删屏后 VNC 立即 404
      vncExt.terminate();
      const vncAfterDelete = new WebSocket(`ws://127.0.0.1:${proxyPort}/api/desktop/vnc?screen=${sc.id}&client=${clientA}`, {
        headers: { cookie },
      });
      const [, vncGone] = await once(vncAfterDelete, "unexpected-response");
      expect(vncGone.statusCode).toBe(404);
      vncGone.resume();
      unsub();
    } finally {
      detach();
      hob.runtime.desktopControl.dispose();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
      hob.close();
      await fake.close();
    }
  });

  it("DesktopControl.clearScreen 清理接管锁、连接计数与延迟释放定时器，clearFilledSecrets 精确清屏", () => {
    const hob = makeHob();
    const control = new DesktopControl(hob.runtime);
    const clientA = "55555555-5555-5555-5555-555555555555";
    const events: Array<{ screen: string; taken: boolean }> = [];
    const unsub = hob.runtime.bus.subscribe((event) => {
      if (event.type === "desktop-control") events.push({ screen: event.screen, taken: event.taken });
    });
    const scheduled: Array<{ callback: () => void; handle: NodeJS.Timeout }> = [];
    const realSetTimeout = globalThis.setTimeout;
    const setTimerSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((cb: TimerHandler, delay?: number, ...args: unknown[]) => {
      const handle = realSetTimeout(cb, delay, ...args);
      if (delay === 60_000 && typeof cb === "function") scheduled.push({ callback: cb as () => void, handle });
      return handle;
    }) as typeof setTimeout);
    const clearTimerSpy = vi.spyOn(globalThis, "clearTimeout");
    try {
      control.connected(clientA, "sc-1234abcd");
      control.take(clientA, "sc-1234abcd");
      // 断开连接会挂起 60 秒释放定时器
      control.disconnected(clientA, "sc-1234abcd");
      expect(control.state(clientA, "sc-1234abcd")).toEqual({ taken: true, mine: true });
      expect(scheduled).toHaveLength(1);

      events.length = 0;
      control.clearScreen("sc-1234abcd");
      expect(control.state(clientA, "sc-1234abcd")).toEqual({ taken: false, mine: false });
      expect(events).toEqual([{ screen: "sc-1234abcd", taken: false }]);
      expect(clearTimerSpy).toHaveBeenCalledWith(scheduled[0]!.handle);

      // 即便旧回调被触发也不得再改状态或发事件
      events.length = 0;
      scheduled[0]!.callback();
      expect(events).toEqual([]);
      // 连接计数已清空，未重连不能重新 take
      expect(() => control.take(clientA, "sc-1234abcd")).toThrow("请先打开云桌面");

      // clearFilledSecrets 只清除目标屏幕的密码，不影响其他屏幕
      rememberFilledSecret(hob.runtime, "hob", "main-secret");
      rememberFilledSecret(hob.runtime, "sc-1234abcd", "ext-secret");
      clearFilledSecrets(hob.runtime, "sc-1234abcd");
      expect(filledSecretsFor(hob.runtime, "sc-1234abcd")).toEqual([]);
      expect(filledSecretsFor(hob.runtime, "hob")).toEqual(["main-secret"]);
    } finally {
      setTimerSpy.mockRestore();
      clearTimerSpy.mockRestore();
      unsub();
      control.dispose();
      hob.close();
    }
  });

  it("边界护栏：活跃 CDP 占屏阻止删屏、全局临时屏上限跟随 min(maxScreens, 6)、旧镜像 reconcile 不丢 tombstone、HTTP 429 透传", async () => {
    const fake = await startFakeDesktopdServer({ maxScreens: 2 });
    const hob = makeHob();
    try {
      configureDesktop(hob, fake.url, fake.token);
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await loginCookie(hob);
      const mgr = hob.runtime.desktopScreens;
      await mgr.refreshHealth();

      // 无环境变量覆写时，全局并发临时屏上限跟随 min(desktopd.maxScreens=2, 6) = 2
      const ep1 = await mgr.createScreen({ assistantId: "hob", kind: "ephemeral", name: "临时1" });
      const ep2 = await mgr.createScreen({ assistantId: "hob", kind: "ephemeral", name: "临时2" });
      await expect(mgr.createScreen({ assistantId: "hob", kind: "ephemeral", name: "临时3" })).rejects.toThrow("上限（2 块）");

      // 活跃 CDP 连接阻止删除（主屏走 allowPrimary 测试，验证 CDP 占用护栏本身）
      const toolSession = new DesktopToolSession(hob.runtime, "hob", false, "CDP占用中");
      const cliEnv = await toolSession.preparePlaywrightCli();
      const cdpWs = new WebSocket(cliEnv.PLAYWRIGHT_MCP_CDP_ENDPOINT, {
        headers: { Authorization: cliEnv.PLAYWRIGHT_MCP_CDP_HEADERS.replace(/^Authorization:\s*/i, "") },
      });
      await once(cdpWs, "open");
      try {
        await expect(mgr.deleteScreen("hob", { allowPrimary: true })).rejects.toThrow("正在连接的浏览器会话");
      } finally {
        cdpWs.terminate();
        await toolSession.dispose();
      }

      // HTTP POST /api/desktop/screens/:id/start 全忙无空闲屏可休眠时返回 429
      fake.screens.clear();
      fake.screens.set("hob", { id: "hob", running: true, browserRunning: false, viewers: 1, lastActiveAt: "2026-12-13T00:00:00.000Z" });
      fake.screens.set(ep1.id, { id: ep1.id, running: true, browserRunning: false, viewers: 1, lastActiveAt: "2026-12-13T00:01:00.000Z" });
      const res429 = await app.request(`/api/desktop/screens/${ep2.id}/start`, { method: "POST", headers: { cookie } });
      expect(res429.status).toBe(429);

      // 离线删除 ep1 落 tombstone 后，若连上旧版 desktopd（无 screen-delete）：reconcile 绝不丢弃 tombstone
      const port = fake.port;
      await fake.close();
      mgr.resetHealth();
      await mgr.deleteScreen(ep1.id);
      expect(mgr.pendingDeletions().map((r) => r.id)).toEqual([ep1.id]);

      const legacy = await startFakeDesktopdServer({ port, capabilities: null, maxScreens: 2 });
      try {
        await mgr.refreshHealth();
        await mgr.reconcile();
        expect(mgr.pendingDeletions().map((r) => r.id)).toEqual([ep1.id]);
        expect(legacy.requests.some((r) => r.method === "DELETE")).toBe(false);
      } finally {
        await legacy.close();
      }
    } finally {
      hob.close();
      await fake.close().catch(() => {});
    }
  });
});
