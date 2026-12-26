import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { engineDir, loadConfig, resolveHome, type HobConfig } from "./config.ts";
import { openHosted } from "./hosted.ts";
import { attachRemote, closeRemote } from "./db-remote.ts";
import { createApp, crossOrigin } from "./http.ts";
import { watchWebRelease } from "./web-release.ts";
import { appsResponse } from "./apps-serve.ts";
import { applyPendingRestore, checkHobRunning, claimHobLock, formatHobRunningStartupError } from "./backup-restore.ts";
import { prepareHome } from "./layout.ts";
import { COMPUTER_LINK_PATH } from "./computers/routes.ts";
import { createDesktopUpgrade } from "./desktop-control.ts";
import { createEventsUpgrade } from "./events-ws.ts";
import { PiHost } from "./pi.ts";
import { startRuntime, stopRuntime } from "./lifecycle.ts";
import { createRuntime, type HobRuntime } from "./runtime.ts";
import { sandboxProblem } from "./sandbox/index.ts";
import { guardHostPrograms } from "./sandbox/workspace.ts";
import { ensurePlaywrightCli } from "./playwright-cli.ts";
import { readLegacyModels, type LegacyModels } from "./settings.ts";

export interface StartOptions {
  home?: string;
  port?: number;
  pi?: PiHost;
  /** 多用户时每个人一个（测试注入假模型）。 */
  createPi?: (home: string) => PiHost;
  webDir?: string;
  /** 关闭 HTTP 服务器时等待活动连接自然结束的宽限毫秒数，超时后强制断开残余连接。 */
  closeGraceMs?: number;
  /** 多用户要有沙箱才能打开：返回原因就是还不行。 */
  sandboxProblem?: () => Promise<string | undefined>;
}

export interface HobServer {
  runtime: HobRuntime;
  port: number;
  close: () => Promise<void>;
}

const DEFAULT_CLOSE_GRACE_MS = 1_500;
const DEFAULT_WEB_DIR = fileURLToPath(new URL("../../dist/web", import.meta.url));

/** 停止 HTTP 服务器并及时回收 Keep-Alive 与残余长连接，避免停服超时触发 SIGKILL。 */
async function closeHttpServer(srv: ReturnType<typeof serve> | undefined, forceAfterMs = DEFAULT_CLOSE_GRACE_MS): Promise<void> {
  if (!srv) return;
  await new Promise<void>((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve();
    };
    try {
      srv.close(() => finish());
    } catch {
      finish();
      return;
    }
    if (done) return;
    if ("closeIdleConnections" in srv && typeof srv.closeIdleConnections === "function") {
      srv.closeIdleConnections();
    }
    timer = setTimeout(() => {
      if ("closeAllConnections" in srv && typeof srv.closeAllConnections === "function") {
        srv.closeAllConnections();
      }
      finish();
    }, Math.max(0, forceAfterMs));
    timer.unref();
  });
}

function waitServerListening(server: ReturnType<typeof serve>, host: string, port: number): Promise<void> {
  if (server.listening) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    const onError = (error: NodeJS.ErrnoException) => {
      server.off("listening", onListening);
      if (error.code === "EADDRINUSE") {
        reject(new Error(`端口 ${port} 已被占用，无法启动 Hob。请通过 HOB_PORT 更换端口，或先停止占用该端口的进程。`, { cause: error }));
      } else if (error.code === "EACCES") {
        reject(new Error(`没有权限监听端口 ${port}，请改用其他端口或检查权限配置。`, { cause: error }));
      } else {
        reject(new Error(`无法监听 ${host}:${port}：${error.message}`, { cause: error }));
      }
    };
    server.once("listening", onListening);
    server.once("error", onError);
  });
}

/** 统一分发 WebSocket 升级：未知路径一律回 404 并销毁 socket，避免泄漏或客户端 RST 拖垮进程。 */
export function attachWebSockets(server: ReturnType<typeof serve>, runtime: HobRuntime, options?: { desktopHandshakeTimeoutMs?: number }): () => void {
  const desktop = createDesktopUpgrade(runtime, { handshakeTimeoutMs: options?.desktopHandshakeTimeoutMs });
  const events = createEventsUpgrade(runtime);
  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // 握手不受 CORS 管：别的网站的页面不能借浏览器的 cookie 连上来
    const forwarded = req.headers["x-forwarded-host"];
    if (crossOrigin(req.headers.origin, [Array.isArray(forwarded) ? forwarded[0] : forwarded, req.headers.host])) {
      socket.on("error", () => undefined);
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    let pathname = "";
    try { pathname = new URL(req.url ?? "/", "http://localhost").pathname; } catch { /* 非法 URL 当未匹配处理 */ }
    if (pathname === "/api/events/ws") { events.handle(req, socket, head); return; }
    if (pathname === "/api/desktop/vnc") { desktop.handle(req, socket, head); return; }
    if (pathname === COMPUTER_LINK_PATH) { runtime.computers.handle(req, socket, head); return; }
    socket.on("error", () => undefined);
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    socket.destroy();
  };
  server.on("upgrade", onUpgrade);
  return () => {
    server.off("upgrade", onUpgrade);
    events.close();
    desktop.close();
  };
}

/** 多用户：一个端口，认出是谁再交给那个人自己的服务（见 gateway.ts）。 */
async function startMultiUser(home: string, config: HobConfig, port: number, options: StartOptions & { legacyModels?: LegacyModels }): Promise<HobServer> {
  // 账号库要多占约 60 MB 内存，单机不加载
  const { openGateway } = await import("./gateway.ts");
  const webDir = options.webDir ?? DEFAULT_WEB_DIR;
  const hobLock = claimHobLock(home, port);
  const stopping = new AbortController();
  let gateway: Awaited<ReturnType<typeof openGateway>> | undefined;
  let server: ReturnType<typeof serve> | undefined;
  let hostedServer: ReturnType<typeof serve> | undefined;
  let stopWebWatch: (() => void) | undefined;
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= (async () => {
    stopping.abort();
    stopWebWatch?.();
    gateway?.owner.update.stop();
    gateway?.disconnect();
    try {
      await Promise.all([closeHttpServer(server, options.closeGraceMs), closeHttpServer(hostedServer, options.closeGraceMs)]);
      await gateway?.close();
    } finally {
      await closeRemote().catch(() => undefined);
      hobLock.release();
    }
  })());
  try {
    const hosted = openHosted();
    const opened = gateway = await openGateway({
      home, config, webDir, port, shutdownSignal: stopping.signal,
      sandboxProblem: options.sandboxProblem ?? sandboxProblem,
      ...(options.legacyModels ? { legacyModels: options.legacyModels } : {}),
      ...(options.createPi ? { createPi: options.createPi } : {}),
      ...(hosted ? { hosted } : {}),
    });
    opened.owner.update.start();
    stopWebWatch = watchWebRelease(webDir, { onChange: (version) => opened.broadcast({ type: "web-update", version }) });
    server = serve({ fetch: (request, env) => opened.fetch(request, env.incoming.socket.remoteAddress), port, hostname: config.host });
    server.on("upgrade", opened.upgrade);
    await waitServerListening(server, config.host, port);
    const actualPort = port === 0 ? (server.address() as AddressInfo).port : port;
    if (actualPort !== port) hobLock.updatePort(actualPort);
    if (hosted?.listen) {
      const { hostname, port, fetch } = hosted.listen;
      hostedServer = serve({ fetch, port, hostname });
      await waitServerListening(hostedServer, hostname, port).catch((error: Error) => {
        throw new Error(`托管服务的端口没能监听 ${hostname}:${port}：${(error.cause as Error | undefined)?.message ?? error.message}`, { cause: error });
      });
    }
    return { runtime: opened.owner, port: actualPort, close };
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}

/** 起一个 Hob 进程内全部服务（HTTP + Router + 任务 + 定时）。试跑和测试都走这里。 */
export async function startHob(options: StartOptions = {}): Promise<HobServer> {
  const home = options.home ?? resolveHome();
  const running = checkHobRunning(home);
  if (running.running) {
    throw new Error(formatHobRunningStartupError(home, running));
  }
  guardHostPrograms(home);
  let stopServing: (() => void) | undefined;
  await attachRemote(home, "owner", () => {
    console.error("这份数据已经被另一个 Hob 打开，这个进程停止服务。");
    stopServing?.();
  });
  // 待恢复内容必须在加载任何数据之前套用（boot.ts 调过时这里为幂等）
  applyPendingRestore(home);
  // 从 boot.ts 进来时已经迁过（幂等）；直接从 main 起的路径也补上
  prepareHome(home);
  ensurePlaywrightCli(engineDir(home));
  const env = process.env;
  // config.json 里的旧模型字段在 loadConfig 里被清掉，所以先读出来搬进设置
  const legacyModels = readLegacyModels(home);
  const config = loadConfig(home, env);
  const port = options.port ?? Number(env.HOB_PORT ?? config.port);
  if (config.multiUser) {
    const server = await startMultiUser(home, config, port, { ...options, ...(legacyModels ? { legacyModels } : {}) });
    stopServing = () => void server.close().finally(() => process.exit(1));
    return server;
  }
  const pi = options.pi ?? new PiHost({ home, engineDir: engineDir(home) });
  const runtime = createRuntime({
    home,
    config,
    pi,
    ...(legacyModels ? { legacyModels } : {}),
  });
  // 配置错要在启动插件、定时这些后台工作之前报，不然抛错以后它们还在跑
  runtime.apps.hobPort = port;
  // 应用端口：不写就是 Hob 端口 + 1；和 Hob 端口相同是配置错，直接不启动
  const appsPort = runtime.apps.appsPort;
  if (appsPort && appsPort === port) throw new Error(`应用端口和 Hob 端口都是 ${port}。把 apps.port（或 HOB_APPS_PORT）改成别的端口，或填 false 关掉应用端口。`);

  const closeGraceMs = options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS;
  const hobLock = claimHobLock(home, port);
  const shutdownController = new AbortController();
  let server: ReturnType<typeof serve> | undefined;
  let appsServer: ReturnType<typeof serve> | undefined;
  let detachWebSockets: (() => void) | undefined;
  let shutdownPromise: Promise<void> | undefined;
  let stopWebWatch: (() => void) | undefined;

  const shutdown = (recordInterrupted: boolean): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      shutdownController.abort();
      stopWebWatch?.();
      detachWebSockets?.();
      try {
        runtime.update.stop();
        await stopRuntime(runtime, {
          recordInterrupted,
          closeConnections: async () => {
            await closeHttpServer(server, closeGraceMs);
            await closeHttpServer(appsServer, closeGraceMs);
          },
        });
      } finally {
        await closeRemote().catch(() => undefined);
        hobLock.release();
      }
    })();
    return shutdownPromise;
  };
  stopServing = () => void shutdown(true).finally(() => process.exit(1));

  try {
    await startRuntime(runtime);
    // 版本检查只在真正启动服务时跑（启动查一次，之后每 6 小时查一次）
    runtime.update.start();

    const webDir = options.webDir ?? DEFAULT_WEB_DIR;
    const app = createApp(runtime, { webDir, home, shutdownSignal: shutdownController.signal });
    stopWebWatch = watchWebRelease(webDir, {
      onChange: (version) => runtime.bus.emit({ type: "web-update", version }),
    });
    server = serve({ fetch: async (request, env) => (await appsResponse(runtime, request, "hob", env.incoming.socket.remoteAddress)) ?? app.fetch(request, env), port, hostname: config.host });
    await waitServerListening(server, config.host, port);
    const actualPort = port === 0 ? (server.address() as AddressInfo).port : port;
    if (actualPort !== port) {
      hobLock.updatePort(actualPort);
      runtime.apps.hobPort = actualPort;
    }
    detachWebSockets = attachWebSockets(server, runtime);
    // 应用端口：起不来（被占用等）不影响 Hob，应用标成不可用，原因写进地址
    if (appsPort !== false) {
      appsServer = serve({ fetch: async (request, env) => (await appsResponse(runtime, request, "apps", env.incoming.socket.remoteAddress)) ?? new Response("Not found", { status: 404 }), port: appsPort, hostname: config.host });
      appsServer.on("error", (error: NodeJS.ErrnoException) => {
        runtime.apps.listenError = error.code === "EADDRINUSE"
          ? `应用端口 ${appsPort} 被占用，应用打不开。改 apps.port（或 HOB_APPS_PORT）换一个端口，再重启 Hob。`
          : `应用端口 ${appsPort} 没能打开：${error.message}`;
        console.error(runtime.apps.listenError);
      });
    }
    void runtime.apps.resume();
    runtime.tailscale.start();

    return {
      runtime,
      port: actualPort,
      close: () => shutdown(true),
    };
  } catch (error) {
    await shutdown(false).catch(() => undefined);
    throw error;
  }
}

export function formatStartupMessage(server: HobServer): string {
  const appsPort = server.runtime.apps.appsPort;
  const appsPart = appsPort !== false && appsPort > 0 ? `，应用端口 ${appsPort}` : "";
  return `Hob 在 http://${server.runtime.config.host}:${server.port}${appsPart}（数据目录 ${server.runtime.home}）`;
}

/** 收到退出信号时执行优雅关机，记录仍在运行的对话回合并退出。 */
export function attachShutdownSignals(server: HobServer): () => void {
  let closing = false;
  const onSignal = () => {
    if (closing) return;
    closing = true;
    void server.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  return () => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  };
}

const isMain = process.argv[1]?.endsWith("main.ts") || process.argv[1]?.endsWith("main.js");
if (isMain) {
  startHob()
    .then((server) => {
      console.log(formatStartupMessage(server));
      attachShutdownSignals(server);
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    });
}
