import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright-core";
import { desktopAgentSnapshot } from "../src/desktop-agent-glow.ts";
import { WebSocket, WebSocketServer } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Approval, DesktopScreen } from "../../shared/types.ts";
import { MULTI_SCREEN_CAPABILITIES } from "../src/desktop-screens.ts";
import {
  DesktopToolSession,
  clearFilledSecrets,
  desktopScreenUsers,
  filledSecretsFor,
  rememberFilledSecret,
} from "../src/desktop-tools.ts";
import { createApp } from "../src/http.ts";
import { ensurePlaywrightCli } from "../src/playwright-cli.ts";
import { writeSecret } from "../src/secrets.ts";
import { call, makeHob, text, waitFor, type TestHob } from "./helpers.ts";
import { existsSync, rmSync, writeFileSync } from "./stored-files.ts";

const execFileAsync = promisify(execFile);

const chromePath = process.env.HOB_TEST_CHROME ?? [
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
].find((path) => existsSync(path));

interface RecordedReq {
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

/** 假 desktopd：支持多屏元数据、删屏、截图/输入、以及按 screenId 区分回声或转发真实 Chrome 的 CDP WS。 */
async function startMockDesktopd(options: {
  token?: string;
  capabilities?: string[];
  maxScreens?: number;
  cdpTargets?: Map<string, string>;
  onCdpCommand?: (message: { id?: number; method?: string; params?: Record<string, unknown> }) => void;
} = {}) {
  const token = options.token ?? "cloud-token";
  const capabilities = options.capabilities ?? [...MULTI_SCREEN_CAPABILITIES];
  const maxScreens = options.maxScreens ?? 6;
  const screens = new Map<string, DesktopScreen & { title?: string }>();
  const requests: RecordedReq[] = [];
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });

  const list = (): DesktopScreen[] => [...screens.values()].map(({ title: _title, ...rest }) => ({ ...rest }));
  const sendJson = (res: ServerResponse, status: number, value: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(value));
  };

  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      return sendJson(res, 401, { error: { code: "unauthorized", message: "unauthorized" } });
    }
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const body = req.method === "POST" || req.method === "PATCH" ? await readJson(req) : null;
    requests.push({ method: req.method ?? "GET", pathname, body });

    if (req.method === "GET" && pathname === "/api/health") {
      return sendJson(res, 200, {
        version: "2.0.0-test",
        display: { width: 1280, height: 800 },
        maxScreens,
        capabilities,
        screens: list(),
      });
    }
    const delMatch = /^\/api\/screens\/([a-z0-9-]{1,64})$/.exec(pathname);
    if (delMatch && req.method === "DELETE") {
      const existed = screens.delete(delMatch[1]!);
      return sendJson(res, 200, { deleted: existed });
    }
    const shotMatch = /^\/api\/screens\/([a-z0-9-]{1,64})\/screenshot$/.exec(pathname);
    if (shotMatch && req.method === "GET") {
      res.writeHead(200, { "content-type": "image/png" }).end(Buffer.from(`shot:${shotMatch[1]}`));
      return;
    }
    const inputMatch = /^\/api\/screens\/([a-z0-9-]{1,64})\/input$/.exec(pathname);
    if (inputMatch && req.method === "POST") {
      return sendJson(res, 200, { ok: true });
    }
    const actionMatch = /^\/api\/screens\/([a-z0-9-]{1,64})\/(start|stop|browser\/(?:start|focus|sync))$/.exec(pathname);
    if (actionMatch && req.method === "POST") {
      const [, id, action] = actionMatch;
      if (action === "start" || action === "browser/start") {
        const existing = screens.get(id);
        screens.set(id, {
          id,
          running: true,
          browserRunning: action === "browser/start" ? true : (existing?.browserRunning ?? false),
          viewers: existing?.viewers ?? 0,
          lastActiveAt: new Date().toISOString(),
          isolated: typeof body?.isolated === "boolean" ? body.isolated : (existing?.isolated ?? false),
          ephemeral: typeof body?.ephemeral === "boolean" ? body.ephemeral : (existing?.ephemeral ?? false),
          ...(typeof body?.title === "string" ? { title: body.title } : {}),
        });
        return sendJson(res, 200, action === "browser/start" ? { cdp: `/cdp/${id}` } : {});
      }
      if (action === "stop") {
        const existing = screens.get(id);
        if (existing) { existing.running = false; existing.browserRunning = false; }
        return sendJson(res, 200, {});
      }
      return sendJson(res, 200, {});
    }
    return sendJson(res, 404, { error: { code: "not_found", message: `not found: ${pathname}` } });
  });

  server.on("upgrade", (req, socket, head) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const match = /^\/cdp\/([a-z0-9-]{1,64})$/.exec(pathname);
    if (!match) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const screenId = match[1]!;
    const targetCdp = options.cdpTargets?.get(screenId);
    if (targetCdp) {
      fetch(`${targetCdp}/json/version`)
        .then((response) => response.json() as Promise<{ webSocketDebuggerUrl?: string }>)
        .then((version) => {
          if (socket.destroyed || typeof version.webSocketDebuggerUrl !== "string") {
            socket.destroy();
            return;
          }
          const upstream = new WebSocket(version.webSocketDebuggerUrl, { perMessageDeflate: false });
          upstream.once("error", () => { if (!socket.destroyed) socket.destroy(); });
          upstream.once("open", () => {
            if (socket.destroyed) { upstream.close(); return; }
            wss.handleUpgrade(req, socket, head, (ws) => {
              ws.on("message", (data, binary) => {
                if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary });
                if (options.onCdpCommand) {
                  try { options.onCdpCommand(JSON.parse(String(data))); } catch { /* not a JSON command */ }
                }
              });
              upstream.on("message", (data, binary) => { if (ws.readyState === WebSocket.OPEN) ws.send(data, { binary }); });
              const close = () => { ws.close(); upstream.close(); };
              ws.once("close", close);
              ws.once("error", close);
              upstream.once("close", close);
              upstream.once("error", close);
            });
          });
        })
        .catch(() => { if (!socket.destroyed) socket.destroy(); });
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("message", (data) => ws.send(`${screenId}:${String(data)}`));
    });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    token,
    screens,
    requests,
    close: async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

function enableDesktop(hob: TestHob, url: string, token = "cloud-token") {
  hob.runtime.settings.setDesktop(hob.runtime.settings.get().revision, { url, enabled: true });
  writeSecret(hob.home, "desktop:token", token);
}

function relayAuth(headers: string): Record<string, string> {
  return { Authorization: headers.slice("Authorization: ".length) };
}

function wsConnect(endpoint: string, headers: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(endpoint, { headers: relayAuth(headers) });
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
    ws.once("unexpected-response", (_req, res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c as Buffer));
      res.on("end", () => {
        const err = new Error(`HTTP ${res.statusCode}: ${Buffer.concat(chunks).toString("utf8")}`) as Error & { statusCode?: number; body?: string };
        err.statusCode = res.statusCode;
        err.body = Buffer.concat(chunks).toString("utf8");
        reject(err);
      });
    });
  });
}

async function wsEcho(ws: WebSocket, payload: string): Promise<string> {
  const next = once(ws, "message");
  ws.send(payload);
  const [msg] = await next;
  return String(msg);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    // Chrome 的子进程退出得比主进程晚，偶尔还在往 profile 里写；清不掉的临时目录留给系统，不算测试失败。
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); } catch {}
  }
});

describe("动态 BrowserRelay、切屏路由与防串屏（票 426）", () => {
  it("同会话 A → B → A 切屏：关闭旧连接释放锁、删旧 cache、旧代次返回 409、新代次精准连上新屏且不串屏", async () => {
    const desktopd = await startMockDesktopd();
    const hob = makeHob();
    enableDesktop(hob, desktopd.url, desktopd.token);
    await hob.runtime.desktopScreens.refreshHealth();
    const scB = await hob.runtime.desktopScreens.createScreen({
      assistantId: "hob",
      kind: "named",
      name: "客户B",
      loginIsolation: "isolated",
    });
    hob.runtime.store.saveAssistant({ ...hob.runtime.store.assistant("hob")!, id: "other", name: "其他助手", primary: false });

    const screenEvents: Array<Record<string, unknown>> = [];
    const unsub = hob.runtime.bus.subscribe((event) => {
      if (event.type === "desktop-screens") screenEvents.push(event.users ?? {});
    });

    const session = new DesktopToolSession(hob.runtime, "hob", true, "切换测试", false, undefined, { jobId: "t-sw1", place: {} }, { ownerJobId: "t-sw1" });
    try {
      expect(session.screenId).toBe("hob");
      expect(session.ownerJobId).toBe("t-sw1");

      const env1 = await session.preparePlaywrightCli();
      expect(env1.PLAYWRIGHT_MCP_CDP_ENDPOINT).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/cdp\/hob\/g1$/);
      expect(env1.PLAYWRIGHT_CLI_SESSION).toMatch(/^hob-[a-f0-9]{24}-g1$/);
      expect(env1.HOB_PLAYWRIGHT_CACHE_HOME).toBe(join(hob.home, "cache", "playwright", env1.PLAYWRIGHT_CLI_SESSION));
      expect(session.cliEnvironment()).toEqual(env1);

      // 模拟旧代次 cache 目录落盘
      mkdirSync(env1.HOB_PLAYWRIGHT_CACHE_HOME, { recursive: true });
      writeFileSync(join(env1.HOB_PLAYWRIGHT_CACHE_HOME, "marker"), "g1");

      // 连接 g1（主屏 hob）
      const ws1 = await wsConnect(env1.PLAYWRIGHT_MCP_CDP_ENDPOINT, env1.PLAYWRIGHT_MCP_CDP_HEADERS);
      expect(await wsEcho(ws1, "ping")).toBe("hob:ping");
      expect(desktopScreenUsers(hob.runtime)).toEqual({ hob: [{ assistantId: "hob", jobId: "t-sw1", place: {} }] });

      // 切到同屏不递增代次、不断开连接
      await session.switchScreen("hob");
      expect(session.cliEnvironment()).toEqual(env1);
      expect(await wsEcho(ws1, "still-here")).toBe("hob:still-here");

      // 校验非法切屏与跨助手切屏
      await expect(session.switchScreen("sc-nonexistent")).rejects.toThrow("目标云桌面屏幕不存在");
      await expect(session.switchScreen("other")).rejects.toThrow("不能切换到其他助手的云桌面屏幕");

      // A → B 切屏
      const ws1Closed = once(ws1, "close");
      await session.switchScreen(scB.id);
      const [closeCode] = await ws1Closed;
      expect(closeCode).toBe(4001);
      expect(session.screenId).toBe(scB.id);
      expect(existsSync(env1.HOB_PLAYWRIGHT_CACHE_HOME)).toBe(false);
      expect(desktopScreenUsers(hob.runtime)).toEqual({});
      expect(screenEvents.at(-1)).toEqual({});

      const env2 = session.cliEnvironment();
      expect(env2.PLAYWRIGHT_MCP_CDP_ENDPOINT).toBe(env1.PLAYWRIGHT_MCP_CDP_ENDPOINT.replace("/cdp/hob/g1", `/cdp/${scB.id}/g2`));
      expect(env2.PLAYWRIGHT_CLI_SESSION).toMatch(/^hob-[a-f0-9]{24}-g2$/);

      // 旧代次 g1 请求 GET / POST / WS upgrade 与真实 playwright-cli 启动器均被 409 拦住
      const staleGet = await fetch(env1.PLAYWRIGHT_MCP_CDP_ENDPOINT.replace(/^ws:/, "http:"), { headers: relayAuth(env1.PLAYWRIGHT_MCP_CDP_HEADERS) });
      expect(staleGet.status).toBe(409);
      expect(await staleGet.text()).toContain("当前会话已切换云桌面屏幕");

      const stalePost = await fetch(env1.PLAYWRIGHT_MCP_CDP_ENDPOINT.replace(/^ws:/, "http:"), {
        method: "POST",
        headers: { ...relayAuth(env1.PLAYWRIGHT_MCP_CDP_HEADERS), "content-type": "application/json" },
        body: JSON.stringify({ texts: ["hello"] }),
      });
      expect(stalePost.status).toBe(409);

      await expect(wsConnect(env1.PLAYWRIGHT_MCP_CDP_ENDPOINT, env1.PLAYWRIGHT_MCP_CDP_HEADERS)).rejects.toMatchObject({
        statusCode: 409,
        body: expect.stringContaining("当前会话已切换云桌面屏幕"),
      });

      ensurePlaywrightCli(join(hob.home, "system", "engine"));
      const launcher = join(hob.home, "system", "engine", "bin", "playwright-cli");
      const staleCli = await execFileAsync(process.execPath, [launcher, "snapshot"], {
        env: { ...process.env, ...env1 },
        encoding: "utf8",
      }).then(() => ({ ok: true, stderr: "" }), (err: { stderr?: string }) => ({ ok: false, stderr: String(err.stderr ?? "") }));
      expect(staleCli.ok).toBe(false);
      expect(staleCli.stderr).toContain("当前会话已切换云桌面屏幕");

      // 新代次 g2 连上屏幕 B，并透传 isolated/title 元数据
      mkdirSync(env2.HOB_PLAYWRIGHT_CACHE_HOME, { recursive: true });
      const ws2 = await wsConnect(env2.PLAYWRIGHT_MCP_CDP_ENDPOINT, env2.PLAYWRIGHT_MCP_CDP_HEADERS);
      expect(await wsEcho(ws2, "ping")).toBe(`${scB.id}:ping`);
      expect(desktopScreenUsers(hob.runtime)).toEqual({ [scB.id]: [{ assistantId: "hob", jobId: "t-sw1", place: {} }] });
      const bStart = desktopd.requests.filter((r) => r.pathname === `/api/screens/${scB.id}/browser/start`).at(-1);
      expect(bStart?.body).toEqual({ isolated: true, ephemeral: false, title: "客户B", proxySource: "direct", proxy: null });

      // desktop_screenshot / desktop_action 同步跟随当前屏幕 B 并走 ensureScreenReady
      const tools = session.tools();
      const shot = await tools[0]!.execute("s1", {});
      expect(shot.isError).not.toBe(true);
      const bScreenStart = desktopd.requests.filter((r) => r.pathname === `/api/screens/${scB.id}/start`).at(-1);
      expect(bScreenStart?.body).toEqual({ isolated: true, ephemeral: false, title: "客户B", proxySource: "direct", proxy: null });
      const act = await tools[1]!.execute("a1", { actions: [{ type: "wait", ms: 1 }] });
      expect(act.isError).not.toBe(true);
      expect(desktopd.requests.some((r) => r.pathname === `/api/screens/${scB.id}/input`)).toBe(true);

      // B → A 切回主屏
      const ws2Closed = once(ws2, "close");
      await session.switchScreen("hob");
      await ws2Closed;
      expect(existsSync(env2.HOB_PLAYWRIGHT_CACHE_HOME)).toBe(false);
      const env3 = session.cliEnvironment();
      expect(env3.PLAYWRIGHT_MCP_CDP_ENDPOINT).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/cdp\/hob\/g3$/);
      const staleG2 = await fetch(env2.PLAYWRIGHT_MCP_CDP_ENDPOINT.replace(/^ws:/, "http:"), { headers: relayAuth(env2.PLAYWRIGHT_MCP_CDP_HEADERS) });
      expect(staleG2.status).toBe(409);

      mkdirSync(env3.HOB_PLAYWRIGHT_CACHE_HOME, { recursive: true });
      const ws3 = await wsConnect(env3.PLAYWRIGHT_MCP_CDP_ENDPOINT, env3.PLAYWRIGHT_MCP_CDP_HEADERS);
      expect(await wsEcho(ws3, "back")).toBe("hob:back");

      // dispose 清理当前代次缓存目录并释放连接
      const ws3Closed = once(ws3, "close");
      await session.dispose();
      await ws3Closed;
      expect(existsSync(env3.HOB_PLAYWRIGHT_CACHE_HOME)).toBe(false);
      expect(desktopScreenUsers(hob.runtime)).toEqual({});
    } finally {
      unsub();
      await session.dispose();
      await desktopd.close();
      hob.close();
    }
  });

  it("同助手双任务在主屏与临时屏并行操作互不阻塞；接管屏幕 A 不断开屏幕 B 会话；ownerJobId 防自锁", async () => {
    const desktopd = await startMockDesktopd();
    const hob = makeHob();
    enableDesktop(hob, desktopd.url, desktopd.token);
    await hob.runtime.desktopScreens.refreshHealth();
    const ep = await hob.runtime.desktopScreens.createScreen({
      assistantId: "hob",
      kind: "ephemeral",
      name: "并发任务B",
      loginIsolation: "shared",
      owner: { kind: "job", jobId: "t-jobB", title: "任务B" },
    });

    const jobA = new DesktopToolSession(hob.runtime, "hob", false, "任务A", false, undefined, { jobId: "t-jobA", place: {} }, { screenId: "hob", ownerJobId: "t-jobA" });
    const jobB = new DesktopToolSession(hob.runtime, "hob", false, "任务B", false, undefined, { jobId: "t-jobB", place: {} }, { screenId: ep.id, ownerJobId: "t-jobB" });
    const jobBLogin = new DesktopToolSession(hob.runtime, "hob", false, undefined, false, undefined, { jobId: "t-jobB", place: {} }, { screenId: ep.id, ownerJobId: "t-jobB" });
    const jobC = new DesktopToolSession(hob.runtime, "hob", false, "任务C", false, undefined, { jobId: "t-jobC", place: {} }, { screenId: ep.id, ownerJobId: "t-jobC" });
    const routerOnEp = new DesktopToolSession(hob.runtime, "hob", false, undefined, true, undefined, { place: {} }, { screenId: ep.id });

    try {
      const envA = await jobA.preparePlaywrightCli();
      const envB = await jobB.preparePlaywrightCli();
      const envBLogin = await jobBLogin.preparePlaywrightCli();
      const envC = await jobC.preparePlaywrightCli();
      const envRouter = await routerOnEp.preparePlaywrightCli();

      // 同助手双任务在主屏和临时屏并行连接互不阻塞
      const wsA = await wsConnect(envA.PLAYWRIGHT_MCP_CDP_ENDPOINT, envA.PLAYWRIGHT_MCP_CDP_HEADERS);
      const wsB = await wsConnect(envB.PLAYWRIGHT_MCP_CDP_ENDPOINT, envB.PLAYWRIGHT_MCP_CDP_HEADERS);
      expect(await wsEcho(wsA, "a")).toBe("hob:a");
      expect(await wsEcho(wsB, "b")).toBe(`${ep.id}:b`);

      // 同任务内（ownerJobId 相同）二次打开 CDP 不触发自锁
      const wsBLogin = await wsConnect(envBLogin.PLAYWRIGHT_MCP_CDP_ENDPOINT, envBLogin.PLAYWRIGHT_MCP_CDP_HEADERS);
      expect(await wsEcho(wsBLogin, "login")).toBe(`${ep.id}:login`);

      // 不同任务和对话访问同一临时屏仍被拦截
      const blockedJob = await fetch(envC.PLAYWRIGHT_MCP_CDP_ENDPOINT.replace(/^ws:/, "http:"), { headers: relayAuth(envC.PLAYWRIGHT_MCP_CDP_HEADERS) });
      expect(blockedJob.status).toBe(409);
      expect(await blockedJob.text()).toContain("任务「任务B」正在用浏览器");
      const blockedRouter = await fetch(envRouter.PLAYWRIGHT_MCP_CDP_ENDPOINT.replace(/^ws:/, "http:"), { headers: relayAuth(envRouter.PLAYWRIGHT_MCP_CDP_HEADERS) });
      expect(blockedRouter.status).toBe(409);
      expect(await blockedRouter.text()).toContain("任务「任务B」正在用浏览器");

      // 接管屏幕 A（hob）只断开 jobA，不断开同助手在屏幕 B（ep）的 jobB 和 jobBLogin
      const owner = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
      hob.runtime.desktopControl.connected(owner, "hob");
      const wsAClosed = once(wsA, "close");
      hob.runtime.desktopControl.take(owner, "hob");
      await wsAClosed;
      expect(await wsEcho(wsB, "still-alive")).toBe(`${ep.id}:still-alive`);
      expect(await wsEcho(wsBLogin, "still-alive")).toBe(`${ep.id}:still-alive`);
      hob.runtime.desktopControl.release(owner, "hob");

      // jobA 切屏到独立长期屏 scC 后：接管旧屏 hob 不断开 jobA，接管新屏 scC 才断开 jobA
      const scC = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "named",
        name: "动态接管测试",
        loginIsolation: "isolated",
      });
      await jobA.switchScreen(scC.id);
      const envAC = jobA.cliEnvironment();
      const wsAC = await wsConnect(envAC.PLAYWRIGHT_MCP_CDP_ENDPOINT, envAC.PLAYWRIGHT_MCP_CDP_HEADERS);
      expect(await wsEcho(wsAC, "on-c")).toBe(`${scC.id}:on-c`);
      hob.runtime.desktopControl.take(owner, "hob");
      expect(await wsEcho(wsAC, "still-on-c")).toBe(`${scC.id}:still-on-c`);
      hob.runtime.desktopControl.release(owner, "hob");
      hob.runtime.desktopControl.connected(owner, scC.id);
      const wsACClosed = once(wsAC, "close");
      hob.runtime.desktopControl.take(owner, scC.id);
      await wsACClosed;
      hob.runtime.desktopControl.release(owner, scC.id);

      wsB.close();
      wsBLogin.close();
    } finally {
      await Promise.all([jobA.dispose(), jobB.dispose(), jobBLogin.dispose(), jobC.dispose(), routerOnEp.dispose()]);
      await desktopd.close();
      hob.close();
    }
  });

  it("filledSecrets 按屏精准隔离：A 屏密码不漏进 B 屏脱敏，删屏清零", async () => {
    const desktopd = await startMockDesktopd();
    const hob = makeHob();
    enableDesktop(hob, desktopd.url, desktopd.token);
    await hob.runtime.desktopScreens.refreshHealth();
    const scB = await hob.runtime.desktopScreens.createScreen({
      assistantId: "hob",
      kind: "named",
      name: "测试B",
      loginIsolation: "isolated",
    });

    rememberFilledSecret(hob.runtime, "hob", "PrimarySecret#11");
    rememberFilledSecret(hob.runtime, scB.id, "ScreenBSecret#22");

    const session = new DesktopToolSession(hob.runtime, "hob", false, undefined, true);
    try {
      const env1 = await session.preparePlaywrightCli();
      const post1 = await fetch(env1.PLAYWRIGHT_MCP_CDP_ENDPOINT.replace(/^ws:/, "http:"), {
        method: "POST",
        headers: { ...relayAuth(env1.PLAYWRIGHT_MCP_CDP_HEADERS), "content-type": "application/json" },
        body: JSON.stringify({ texts: ["A=PrimarySecret#11 B=ScreenBSecret#22"] }),
      });
      expect(post1.status).toBe(200);
      expect(await post1.json()).toEqual({ texts: ["A=•••• B=ScreenBSecret#22"] });

      await session.switchScreen(scB.id);
      const env2 = session.cliEnvironment();
      const post2 = await fetch(env2.PLAYWRIGHT_MCP_CDP_ENDPOINT.replace(/^ws:/, "http:"), {
        method: "POST",
        headers: { ...relayAuth(env2.PLAYWRIGHT_MCP_CDP_HEADERS), "content-type": "application/json" },
        body: JSON.stringify({ texts: ["A=PrimarySecret#11 B=ScreenBSecret#22"] }),
      });
      expect(post2.status).toBe(200);
      expect(await post2.json()).toEqual({ texts: ["A=PrimarySecret#11 B=••••"] });

      await session.switchScreen("hob");
      await hob.runtime.desktopScreens.deleteScreen(scB.id);
      expect(filledSecretsFor(hob.runtime, scB.id)).toEqual([]);
      expect(filledSecretsFor(hob.runtime, "hob")).toEqual(["PrimarySecret#11"]);
      clearFilledSecrets(hob.runtime, "hob");
      expect(filledSecretsFor(hob.runtime, "hob")).toEqual([]);
    } finally {
      await session.dispose();
      await desktopd.close();
      hob.close();
    }
  });

  it("Router 恢复已绑定 named 屏、bashSpawnHook 动态跟随切屏、close(state) 按挂起登录卡保留或销毁会话临时屏", async () => {
    const desktopd = await startMockDesktopd();
    const hob = makeHob();
    enableDesktop(hob, desktopd.url, desktopd.token);
    await hob.runtime.desktopScreens.refreshHealth();

    const scNamed = await hob.runtime.desktopScreens.createScreen({
      assistantId: "hob",
      kind: "named",
      name: "长期后台",
      loginIsolation: "isolated",
    });
    hob.runtime.desktopScreens.setSessionScreen("hob", scNamed.id);

    const openedHooks: Array<(ctx: { command: string; cwd: string; env: NodeJS.ProcessEnv }) => { env: NodeJS.ProcessEnv }> = [];
    const origOpen = hob.runtime.pi.open.bind(hob.runtime.pi);
    vi.spyOn(hob.runtime.pi, "open").mockImplementation(async (options) => {
      if (options.log.path.endsWith("router.jsonl") && options.bashSpawnHook) {
        openedHooks.push(options.bashSpawnHook as typeof openedHooks[number]);
      }
      return origOpen(options);
    });

    try {
      // openSession 自动恢复绑定的 named 屏
      const state = await hob.runtime.router.ensure("hob");
      expect(state.desktop?.screenId).toBe(scNamed.id);
      const hook = openedHooks.at(-1)!;
      const envBefore = hook({ command: "playwright-cli snapshot", cwd: ".", env: {} }).env;
      expect(envBefore.PLAYWRIGHT_MCP_CDP_ENDPOINT).toMatch(new RegExp(`/cdp/${scNamed.id}/g1$`));

      // 同会话切屏后，bashSpawnHook 立刻动态返回新代次
      await state.desktop!.switchScreen("hob");
      const envAfter = hook({ command: "playwright-cli snapshot", cwd: ".", env: {} }).env;
      expect(envAfter.PLAYWRIGHT_MCP_CDP_ENDPOINT).toMatch(/\/cdp\/hob\/g2$/);
      expect(envAfter.PLAYWRIGHT_CLI_SESSION).not.toBe(envBefore.PLAYWRIGHT_CLI_SESSION);

      // 创建两块会话临时屏：一块无登录卡、一块有 pending 登录卡
      const epDrop = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "ephemeral",
        name: "无登录卡临时屏",
        owner: { kind: "session", sessionKey: "hob", place: {} },
      });
      const epKeep = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "ephemeral",
        name: "挂起登录卡临时屏",
        owner: { kind: "session", sessionKey: "hob", place: {} },
      });
      const pendingLogin: Approval = {
        id: "q-login-ep",
        assistantId: "hob",
        title: "登录确认",
        options: [{ key: "A", label: "允许" }],
        status: "pending",
        source: "router",
        createdAt: new Date().toISOString(),
        login: { site: "example.org", reason: "查看后台", screenId: epKeep.id },
      };
      hob.runtime.store.saveApproval(pendingLogin);

      // Router 空闲释放：销毁无登录卡的临时屏，保留有挂起登录卡的临时屏与 named 屏
      hob.runtime.router.releaseSession("hob");
      // 屏幕先标成正在删除，删除请求随后才发出：等到请求发出
      await waitFor(() => desktopd.requests.some((r) => r.method === "DELETE" && r.pathname === `/api/screens/${epDrop.id}`), 5_000);
      expect(hob.runtime.desktopScreens.resolve(epDrop.id)).toBeUndefined();
      expect(hob.runtime.desktopScreens.resolve(epKeep.id)).toBeDefined();
      expect(hob.runtime.desktopScreens.resolve(scNamed.id)).toBeDefined();
      expect(desktopd.requests.some((r) => r.method === "DELETE" && r.pathname === `/api/screens/${epKeep.id}`)).toBe(false);

      // 登录卡了结后再次打开并释放：保留的会话临时屏被销毁；若 named 屏已删则重开回退主屏
      hob.runtime.store.saveApproval({ ...pendingLogin, status: "answered", answeredAt: new Date().toISOString() });
      await hob.runtime.desktopScreens.deleteScreen(scNamed.id);
      const reopened = await hob.runtime.router.ensure("hob");
      expect(reopened.desktop?.screenId).toBe("hob");
      hob.runtime.router.releaseSession("hob");
      await waitFor(() => !hob.runtime.desktopScreens.resolve(epKeep.id), 5_000);
    } finally {
      await desktopd.close();
      hob.close();
    }
  });

  it("任务临时屏生命周期：分配与自建临时屏一并销毁写 destroyedAt、续做重分配附事实提示、已删 named 拒绝回退、sediment 不误开新屏、启动清扫旧缓存", async () => {
    const desktopd = await startMockDesktopd();
    const hob = makeHob();
    enableDesktop(hob, desktopd.url, desktopd.token);
    await hob.runtime.desktopScreens.refreshHealth();
    vi.spyOn(hob.runtime.router, "event").mockResolvedValue();

    const workerHooks: Array<(ctx: { command: string; cwd: string; env: NodeJS.ProcessEnv }) => { env: NodeJS.ProcessEnv }> = [];
    const seenPrompts: string[] = [];
    const origOpen = hob.runtime.pi.open.bind(hob.runtime.pi);
    vi.spyOn(hob.runtime.pi, "open").mockImplementation(async (options) => {
      if (options.log.path.endsWith("worker.jsonl") && options.bashSpawnHook) {
        workerHooks.push(options.bashSpawnHook as typeof workerHooks[number]);
      }
      return origOpen(options);
    });

    try {
      // 1. 临时屏任务：运行中动态分配、支持运行期切屏、结束销毁全部自有临时屏并写 destroyedAt
      let firstScreenId = "";
      let extraEpId = "";
      let firstHookEnvAfterSwitch = "";
      hob.faux.setResponses([
        async () => {
          const running = hob.runtime.store.jobs().find((j) => j.title === "隔离验收")!;
          firstScreenId = running.desktop?.screenId ?? "";
          const desktop = hob.runtime.jobs.workerDesktop(running.id)!;
          expect(desktop.screenId).toBe(firstScreenId);
          expect(desktop.ownerJobId).toBe(running.id);
          const extra = await hob.runtime.desktopScreens.createScreen({
            assistantId: "hob",
            kind: "ephemeral",
            name: "任务自建第二屏",
            owner: { kind: "job", jobId: running.id, title: running.title },
          });
          extraEpId = extra.id;
          await desktop.switchScreen(extra.id);
          firstHookEnvAfterSwitch = workerHooks.at(-1)!({ command: "playwright-cli snapshot", cwd: ".", env: {} }).env.PLAYWRIGHT_MCP_CDP_ENDPOINT ?? "";
          return call("report", { outcome: "done", result: "第一轮完成" });
        },
        text("完成"),
      ]);

      const epJob = await hob.runtime.jobs.start("hob", {
        title: "隔离验收",
        instruction: "用独立临时屏验收",
        desktop: { mode: "ephemeral", loginIsolation: "isolated" },
      });
      await hob.runtime.jobs.waitIdle();

      expect(firstScreenId).toMatch(/^ep-/);
      expect(extraEpId).toMatch(/^ep-/);
      expect(firstHookEnvAfterSwitch).toMatch(new RegExp(`/cdp/${extraEpId}/g2$`));
      expect(hob.runtime.desktopScreens.resolve(firstScreenId)).toBeUndefined();
      expect(hob.runtime.desktopScreens.resolve(extraEpId)).toBeUndefined();
      const finishedEp = hob.runtime.store.job(epJob.id)!;
      expect(finishedEp.desktop?.screenId).toBe(firstScreenId);
      expect(finishedEp.desktop?.loginIsolation).toBe("isolated");
      expect(finishedEp.desktop?.destroyedAt).toBeTruthy();

      // 2. sedimentRound：对已销毁临时屏的已完成任务沉淀，不分配新临时屏且不报错
      const ephemeralCountBeforeSediment = hob.runtime.desktopScreens.listForAssistant("hob").filter((s) => s.kind === "ephemeral").length;
      hob.faux.setResponses([call("report", { outcome: "done", result: "无需沉淀" }), text("结束")]);
      hob.runtime.jobs.startSediment(epJob.id);
      await hob.runtime.jobs.waitIdle();
      expect(hob.runtime.store.job(epJob.id)?.sediment?.status).toBe("empty");
      expect(hob.runtime.desktopScreens.listForAssistant("hob").filter((s) => s.kind === "ephemeral")).toHaveLength(ephemeralCountBeforeSediment);

      // 3. reply 续做 ephemeral 任务：分配新临时屏、保留 isolated、清除 destroyedAt、附事实提示，结束后再次销毁
      let secondScreenId = "";
      hob.faux.setResponses([
        (ctx: { messages: Array<{ role?: string; content?: unknown }> }) => {
          const lastUser = ctx.messages.filter((m) => m.role === "user").at(-1);
          const content = typeof lastUser?.content === "string"
            ? lastUser.content
            : Array.isArray(lastUser?.content)
              ? lastUser.content.map((p: { text?: string }) => p.text ?? "").join("")
              : "";
          seenPrompts.push(content);
          const current = hob.runtime.store.job(epJob.id)!;
          secondScreenId = current.desktop?.screenId ?? "";
          expect(current.desktop?.destroyedAt).toBeUndefined();
          expect(current.desktop?.loginIsolation).toBe("isolated");
          expect(hob.runtime.desktopScreens.resolve(secondScreenId)?.loginIsolation).toBe("isolated");
          return call("report", { outcome: "done", result: "第二轮完成" });
        },
        text("完成"),
      ]);
      await hob.runtime.jobs.reply(epJob.id, "再查一下页面", "router");
      await hob.runtime.jobs.waitIdle();

      expect(secondScreenId).toMatch(/^ep-/);
      expect(secondScreenId).not.toBe(firstScreenId);
      expect(seenPrompts.at(-1)).toContain("上一轮使用的临时云桌面屏幕已在任务结束时销毁，本轮已分配新的临时屏幕，原有标签页需重新打开。");
      expect(hob.runtime.desktopScreens.resolve(secondScreenId)).toBeUndefined();
      expect(hob.runtime.store.job(epJob.id)?.desktop?.destroyedAt).toBeTruthy();

      // 4. named 长期屏任务：删屏后续做拒绝静默回退主屏，sediment 仍可正常完成
      const scNamed = await hob.runtime.desktopScreens.createScreen({
        assistantId: "hob",
        kind: "named",
        name: "对账后台",
        loginIsolation: "isolated",
      });
      hob.faux.setResponses([call("report", { outcome: "done", result: "对账完成" }), text("完成")]);
      const namedJob = await hob.runtime.jobs.start("hob", {
        title: "长期屏对账",
        instruction: "对账",
        desktop: { mode: "named", screenId: scNamed.id },
      });
      await hob.runtime.jobs.waitIdle();
      expect(hob.runtime.desktopScreens.resolve(scNamed.id)).toBeDefined();

      await hob.runtime.desktopScreens.deleteScreen(scNamed.id);
      await expect(hob.runtime.jobs.reply(namedJob.id, "继续对账", "router")).rejects.toThrow("原任务使用的长期屏幕已被删除");
      expect(hob.runtime.store.job(namedJob.id)?.status).toBe("done");

      hob.faux.setResponses([call("report", { outcome: "done", result: "一次性任务" }), text("好")]);
      hob.runtime.jobs.startSediment(namedJob.id);
      await hob.runtime.jobs.waitIdle();
      expect(hob.runtime.store.job(namedJob.id)?.sediment?.status).toBe("empty");

      // 5. 启动时清扫 HOB_HOME/cache/playwright/ 残留旧缓存，绝不误删活跃会话目录
      const cacheRoot = join(hob.home, "cache", "playwright");
      const stale1 = join(cacheRoot, "hob-deadbeef0000111122223333-g1");
      const stale2 = join(cacheRoot, "hob-abcdef0123456789abcdef01");
      const unrelated = join(cacheRoot, "keep-other-dir");
      mkdirSync(stale1, { recursive: true });
      mkdirSync(stale2, { recursive: true });
      mkdirSync(unrelated, { recursive: true });

      const activeSession = new DesktopToolSession(hob.runtime, "hob", false, "活跃中");
      try {
        const activeEnv = await activeSession.preparePlaywrightCli();
        mkdirSync(activeEnv.HOB_PLAYWRIGHT_CACHE_HOME, { recursive: true });
        writeFileSync(join(activeEnv.HOB_PLAYWRIGHT_CACHE_HOME, "alive"), "yes");

        hob.runtime.jobs.recover();

        expect(existsSync(stale1)).toBe(false);
        expect(existsSync(stale2)).toBe(false);
        expect(existsSync(unrelated)).toBe(true);
        expect(existsSync(activeEnv.HOB_PLAYWRIGHT_CACHE_HOME)).toBe(true);
      } finally {
        await activeSession.dispose();
      }
    } finally {
      await desktopd.close();
      hob.close();
    }
  });

  it("refreshHealth 中止或非法 JSON 不误判为旧镜像；HTTP 桌面接口收到 JSON null / 非对象不抛 TypeError", async () => {
    const hob = makeHob();
    let healthMode: "invalid-json" | "null-json" | "ok" = "invalid-json";
    const srv = createServer((req, res) => {
      if (req.url === "/api/health") {
        if (healthMode === "invalid-json") {
          res.writeHead(200, { "content-type": "application/json" }).end("{bad json");
          return;
        }
        if (healthMode === "null-json") {
          res.writeHead(200, { "content-type": "application/json" }).end("null");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          capabilities: [...MULTI_SCREEN_CAPABILITIES],
          maxScreens: 6,
          screens: [],
        }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    const port = (srv.address() as AddressInfo).port;
    enableDesktop(hob, `http://127.0.0.1:${port}`, "token");

    try {
      // 1. 已中止 signal 立即抛 AbortError，不把 capabilities 写为 []
      const aborted = new AbortController();
      aborted.abort();
      await expect(hob.runtime.desktopScreens.refreshHealth(aborted.signal)).rejects.toThrow();
      expect(hob.runtime.desktopScreens.capabilities()).toBeUndefined();

      // 2. 非法 JSON 与 JSON null 均按失败抛出，不把 capabilities 误判为 []
      healthMode = "invalid-json";
      await expect(hob.runtime.desktopScreens.refreshHealth()).rejects.toThrow();
      expect(hob.runtime.desktopScreens.capabilities()).toBeUndefined();

      healthMode = "null-json";
      await expect(hob.runtime.desktopScreens.refreshHealth()).rejects.toThrow();
      expect(hob.runtime.desktopScreens.capabilities()).toBeUndefined();

      // 3. 恢复正常后能正常加载多屏能力
      healthMode = "ok";
      const ok = await hob.runtime.desktopScreens.refreshHealth();
      expect(ok.capabilities).toEqual([...MULTI_SCREEN_CAPABILITIES]);
      expect(hob.runtime.desktopScreens.supportsMultiScreen()).toBe(true);

      // 4. HTTP 接口收到 JSON null / 非对象时优雅返回 4xx/2xx，不抛 500 TypeError
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "test" }),
      });
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const jsonHeaders = { cookie, "content-type": "application/json" };

      for (const raw of ["null", "123", "[]"]) {
        const ctrl = await app.request("/api/desktop/control", { method: "POST", headers: jsonHeaders, body: raw });
        expect(ctrl.status).toBe(409);
        const paste = await app.request("/api/desktop/paste", { method: "POST", headers: jsonHeaders, body: raw });
        expect(paste.status).toBe(400);
        const browser = await app.request("/api/desktop/browser", { method: "POST", headers: jsonHeaders, body: raw });
        expect(browser.status).toBe(404);
        const del = await app.request("/api/desktop/screens/hob", { method: "DELETE", headers: jsonHeaders, body: raw });
        expect(del.status).toBe(409);
      }
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      hob.close();
    }
  });
});

const describeChrome = chromePath ? describe : describe.skip;

describeChrome("真实 Chrome + playwright-cli A → B → A 切屏端到端（票 426）", () => {
  async function launchChrome(port: number, userDataDir: string, initialUrl: string): Promise<ChildProcess> {
    const child = spawn(chromePath!, [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      ...(process.platform === "darwin" ? ["--disable-features=MacAppCodeSignClone"] : []),
      "--no-first-run",
      "--no-default-browser-check",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDataDir}`,
      initialUrl,
    ], { detached: true, stdio: "ignore" });
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/version`);
        if (res.ok) return child;
      } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 150));
    }
    child.kill("SIGKILL");
    throw new Error(`Chrome 未在预期时间启动（端口 ${port}）`);
  }

  it("tracks real fill and keyboard focus through the relay, snapshots it and ends with its turn or connection", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hob-activity-chrome-"));
    tempDirs.push(tmp);
    const port = await freePort();
    const chrome = await launchChrome(port, join(tmp, "profile"), "about:blank");
    const desktopd = await startMockDesktopd({ cdpTargets: new Map([["hob", `http://127.0.0.1:${port}`]]) });
    const hob = makeHob();
    enableDesktop(hob, desktopd.url, desktopd.token);
    await hob.runtime.desktopScreens.refreshHealth();
    const session = new DesktopToolSession(hob.runtime, "hob");
    let browser: Awaited<ReturnType<typeof chromium.connectOverCDP>> | undefined;
    try {
      const env = await session.preparePlaywrightCli();
      browser = await chromium.connectOverCDP(env.PLAYWRIGHT_MCP_CDP_ENDPOINT, { headers: relayAuth(env.PLAYWRIGHT_MCP_CDP_HEADERS) });
      const page = browser.contexts()[0]!.pages()[0]!;
      await page.goto(`data:text/html,${encodeURIComponent('<input id="first" style="position:absolute;left:120px;top:100px;width:200px;height:40px"><input id="second" style="position:absolute;left:420px;top:300px;width:200px;height:40px">')}`);
      const measure = () => page.evaluate(() => {
        const point = (id: string) => {
          const rect = document.getElementById(id)!.getBoundingClientRect();
          return { x: Math.round(screenX + (outerWidth - innerWidth) / 2 + (rect.x + rect.width / 2) * devicePixelRatio),
            y: Math.round(screenY + outerHeight - innerHeight + (rect.y + rect.height / 2) * devicePixelRatio) };
        };
        return { first: point("first"), second: point("second") };
      });
      session.endActivity();
      await page.locator("#first").fill("reading list");
      const expected = await measure();
      await waitFor(() => desktopAgentSnapshot(hob.runtime).hob?.x === expected.first.x && desktopAgentSnapshot(hob.runtime).hob?.y === expected.first.y);
      expect(desktopAgentSnapshot(hob.runtime).hob).toMatchObject({ active: true, ...expected.first });
      await page.keyboard.press("Tab");
      await waitFor(() => desktopAgentSnapshot(hob.runtime).hob?.x === expected.second.x);
      expect(desktopAgentSnapshot(hob.runtime).hob).toMatchObject(expected.second);
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const response = await app.request("/api/desktop/screens", { headers: { cookie: login.headers.get("set-cookie")!.split(";")[0]! } });
      expect((await response.json()).agentActivity.hob).toMatchObject({ active: true, ...expected.second });
      session.endActivity();
      expect(desktopAgentSnapshot(hob.runtime)).toEqual({});
      await page.keyboard.insertText("more");
      await waitFor(() => desktopAgentSnapshot(hob.runtime).hob?.active === true);
      await browser.close();
      await waitFor(() => !desktopAgentSnapshot(hob.runtime).hob);
      await session.tools().find((tool) => tool.name === "desktop_action")!.execute("action", { actions: [{ type: "click", x: 40, y: 50 }] });
      expect(desktopAgentSnapshot(hob.runtime).hob).toMatchObject({ active: true, x: 40, y: 50 });
      await session.dispose();
      expect(desktopAgentSnapshot(hob.runtime)).toEqual({});
    } finally {
      await browser?.close();
      await session.dispose();
      await desktopd.close();
      hob.close();
      if (chrome.exitCode === null && chrome.signalCode === null) {
        const exited = once(chrome, "exit");
        chrome.kill("SIGTERM");
        await exited;
      }
    }
  }, 60_000);

  it("audits real playwright-cli command and idle CDP traffic without refreshing viewing activity", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hob-cursor-idle-"));
    tempDirs.push(tmp);
    const port = await freePort();
    const chrome = await launchChrome(port, join(tmp, "profile"), 'data:text/html,<title>Garden notes</title><h1>Seed inventory</h1><p id="status">Ready</p><script>setInterval(()=>document.querySelector("%23status").textContent=String(Date.now()),500)</script>');
    const started = Date.now();
    let phase = "attach-and-snapshot";
    const traffic: { ms: number; phase: string; method: string; userGesture: boolean }[] = [];
    const desktopd = await startMockDesktopd({ cdpTargets: new Map([["hob", `http://127.0.0.1:${port}`]]), onCdpCommand(message) {
      if (typeof message.method === "string" && (message.id ?? 0) < 1_000_000_000) {
        traffic.push({ ms: Date.now() - started, phase, method: message.method, userGesture: message.params?.userGesture === true });
      }
    } });
    const hob = makeHob();
    enableDesktop(hob, desktopd.url, desktopd.token);
    await hob.runtime.desktopScreens.refreshHealth();
    ensurePlaywrightCli(join(hob.home, "system", "engine"));
    const launcher = join(hob.home, "system", "engine", "bin", "playwright-cli");
    const session = new DesktopToolSession(hob.runtime, "hob", false, "空闲流量核实");
    const idleWindows: { phase: string; durationMs: number; active: boolean }[] = [];
    const waitIdle = async (name: string, ms: number) => {
      phase = name;
      const began = Date.now();
      await new Promise((resolve) => setTimeout(resolve, ms));
      idleWindows.push({ phase, durationMs: Date.now() - began, active: desktopAgentSnapshot(hob.runtime).hob?.active === true });
    };
    try {
      const env = await session.preparePlaywrightCli();
      const runCli = (args: string[]) => execFileAsync(process.execPath, [launcher, ...args], {
        cwd: tmp, env: { ...process.env, ...env }, encoding: "utf8", timeout: 60_000,
      });
      const snapshot = await runCli(["snapshot"]);
      expect(snapshot.stdout).toContain("Seed inventory");
      expect(existsSync(join(env.HOB_PLAYWRIGHT_CACHE_HOME, "ms-playwright", "daemon"))).toBe(true);
      await waitIdle("between-commands", 5_000);
      phase = "screenshot";
      await runCli(["screenshot", "--filename=seed-inventory.png"]);
      expect(existsSync(join(tmp, "seed-inventory.png"))).toBe(true);
      phase = "explicit-read-controls";
      await runCli(["run-code", `async page => {
        const cdp = await page.context().newCDPSession(page);
        try {
          await cdp.send('DOM.getDocument');
          await cdp.send('DOMSnapshot.captureSnapshot', { computedStyles: [] });
          await cdp.send('Accessibility.getFullAXTree');
        } finally { await cdp.detach(); }
      }`]);
      await waitIdle("idle-first-35s", 35_000);
      await waitIdle("idle-next-30s", 30_000);
      const reads = ["Page.captureScreenshot", "DOM.getDocument", "DOMSnapshot.captureSnapshot", "Accessibility.getFullAXTree"];
      for (const method of reads) expect(traffic.some((entry) => entry.method === method && !entry.phase.startsWith("idle"))).toBe(true);
      const idleReads = traffic.filter((entry) => (entry.phase === "between-commands" || entry.phase.startsWith("idle")) && reads.includes(entry.method));
      expect(idleReads).toEqual([]);
      expect(desktopAgentSnapshot(hob.runtime).hob).toBeUndefined();
    } finally {
      if (process.env.HOB_CURSOR_AUDIT_PATH) writeFileSync(process.env.HOB_CURSOR_AUDIT_PATH, JSON.stringify({ idleWindows, traffic }, null, 2));
      await session.dispose();
      await desktopd.close();
      hob.close();
      if (chrome.exitCode === null && chrome.signalCode === null) {
        const exited = once(chrome, "exit"); chrome.kill("SIGTERM"); await exited;
      }
    }
  }, 120_000);

  it("真实 daemon 在 A → B → A 切屏时关闭旧 daemon、删旧 cache、旧 env 报 409、新 env 自动 attach 到目标屏", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hob-switch-chrome-"));
    tempDirs.push(tmp);
    const portA = await freePort();
    const portB = await freePort();
    const chromeA = await launchChrome(portA, join(tmp, "profile-a"), "data:text/html,<title>Screen-Alpha</title><h1>Alpha</h1>");
    const chromeB = await launchChrome(portB, join(tmp, "profile-b"), "data:text/html,<title>Screen-Beta</title><h1>Beta</h1>");

    const hob = makeHob();
    const cdpTargets = new Map<string, string>();
    const desktopd = await startMockDesktopd({ cdpTargets });
    enableDesktop(hob, desktopd.url, desktopd.token);
    await hob.runtime.desktopScreens.refreshHealth();
    const scB = await hob.runtime.desktopScreens.createScreen({
      assistantId: "hob",
      kind: "named",
      name: "屏幕Beta",
      loginIsolation: "isolated",
    });
    cdpTargets.set("hob", `http://127.0.0.1:${portA}`);
    cdpTargets.set(scB.id, `http://127.0.0.1:${portB}`);

    ensurePlaywrightCli(join(hob.home, "system", "engine"));
    const launcher = join(hob.home, "system", "engine", "bin", "playwright-cli");
    const work = join(tmp, "work");
    mkdirSync(work, { recursive: true });
    const runCli = (cliEnv: Record<string, string>, args: string[]) =>
      execFileAsync(process.execPath, [launcher, ...args], {
        cwd: work,
        env: { ...process.env, ...cliEnv },
        encoding: "utf8",
        timeout: 60_000,
      });

    const session = new DesktopToolSession(hob.runtime, "hob", false, "真切屏");
    try {
      // 代次 1：屏幕 A（Alpha）
      const env1 = await session.preparePlaywrightCli();
      const snap1 = await runCli(env1, ["snapshot"]);
      expect(snap1.stdout).toContain("Screen-Alpha");
      expect(existsSync(join(env1.HOB_PLAYWRIGHT_CACHE_HOME, "ms-playwright", "daemon"))).toBe(true);

      // A → B 切屏：旧 daemon 停掉，旧 cache 删掉
      await session.switchScreen(scB.id);
      expect(existsSync(env1.HOB_PLAYWRIGHT_CACHE_HOME)).toBe(false);

      // 旧 env1 运行命令被 409 拦住
      const stale = await runCli(env1, ["snapshot"]).then(
        () => ({ ok: true, stderr: "" }),
        (err: { stderr?: string }) => ({ ok: false, stderr: String(err.stderr ?? "") }),
      );
      expect(stale.ok).toBe(false);
      expect(stale.stderr).toContain("当前会话已切换云桌面屏幕");

      // 代次 2：自动 attach 到屏幕 B（Beta），不串屏
      const env2 = session.cliEnvironment();
      const snap2 = await runCli(env2, ["snapshot"]);
      expect(snap2.stdout).toContain("Screen-Beta");
      expect(snap2.stdout).not.toContain("Screen-Alpha");
      expect(existsSync(join(env2.HOB_PLAYWRIGHT_CACHE_HOME, "ms-playwright", "daemon"))).toBe(true);

      // B → A 切回：g2 daemon 停掉，g2 cache 删掉，g3 自动 attach 回 Alpha
      await session.switchScreen("hob");
      expect(existsSync(env2.HOB_PLAYWRIGHT_CACHE_HOME)).toBe(false);
      const env3 = session.cliEnvironment();
      const snap3 = await runCli(env3, ["snapshot"]);
      expect(snap3.stdout).toContain("Screen-Alpha");
      expect(snap3.stdout).not.toContain("Screen-Beta");

      await session.dispose();
      expect(existsSync(env3.HOB_PLAYWRIGHT_CACHE_HOME)).toBe(false);
    } finally {
      const stopChrome = async (child: ChildProcess) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exited = once(child, "exit");
        if (child.pid) {
          try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill("SIGTERM"); }
        } else {
          child.kill("SIGTERM");
        }
        await Promise.race([exited, new Promise((r) => setTimeout(r, 5_000))]);
        if (child.exitCode === null && child.signalCode === null) {
          if (child.pid) {
            try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
          } else {
            child.kill("SIGKILL");
          }
          await Promise.race([exited, new Promise((r) => setTimeout(r, 2_000))]);
        }
      };
      await session.dispose();
      await desktopd.close();
      hob.close();
      await Promise.all([stopChrome(chromeA), stopChrome(chromeB)]);
    }
  }, 120_000);
});
