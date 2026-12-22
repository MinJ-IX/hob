import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { chromium, type Browser, type Page } from "playwright-core";
import type {
  Assistant,
  DesktopAppLogLine,
  DesktopAppStatus,
  DesktopAppSummary,
  DesktopScreenMeta,
  DesktopScreenUser,
  Place,
} from "../../shared/types.ts";
import { DESKTOP_DEFAULT_HEADERS_TIMEOUT_MS, DesktopHttpError } from "./desktop.ts";
import { collectStoredDesktopProxySecrets, redactDesktopProxySecrets } from "./desktop-proxy.ts";
import type { HobRuntime } from "./runtime.ts";
import { memoryRegistry, type MemoryRegistry } from "./memory/registry.ts";
import { scrubSubprocessEnv } from "./subprocess-env.ts";
import { placeOf } from "./place.ts";
import { BrowserAgentObserver } from "./desktop-browser-activity.ts";
import { desktopAgentSnapshot, emitDesktopAgentActivity, parkDesktopPointer, stopDesktopAgentActivity } from "./desktop-agent-glow.ts";
import { closePlaywrightSessions } from "./playwright-cli.ts";
import {
  detectPlaywrightOutputNativeUiHints,
  ensureScreenBrowserMonitor,
  readCachedScreenNativeUi,
  releaseIdleScreenBrowserMonitor,
} from "./desktop-browser-ui.ts";
type PageTargetIdentity = { targetId: string; openerId?: string; openerFrameId?: string; browserContextId?: string };
import { hostsMatch, parseUrl, portOfUrl } from "./uri-match.ts";
import { describeImages, formatVisionDescription } from "./vision.ts";
import { jevEnabled } from "./jev/config.ts";
import { JEV_BROWSER_DESCRIPTION, JEV_BROWSER_PARAMETERS, JEV_BROWSER_TOOL_NAME, runJevBrowser } from "./jev/tool.ts";
import {
  deleteScreenFile,
  formatBytes,
  listScreenFiles,
  normalizeDesktopRelPath,
  pullFileFromScreen,
  pushFileToScreen,
} from "./desktop-files.ts";
import {
  captureDesktopScreenshot,
  closeDesktopWindow,
  desktopActionParams,
  desktopScreenshotParams,
  desktopWindowParams,
  executeDesktopAction,
  focusDesktopWindow,
  formatScreenshotResultText,
  formatWindowLine,
  formatWindowList,
  listDesktopWindows,
  setDesktopWindowGeometry,
  type DesktopActionParamsInput,
  type DesktopScreenshotMeta,
  type DesktopScreenshotParamsInput,
  type DesktopWindowParamsInput,
} from "./desktop-windows.ts";

const TAKEN = "用户正在操作云桌面，等用户操作完再试；着急的话，用 ask_user 问一声。";
const activeBrowserRelays = new WeakMap<HobRuntime, Set<BrowserRelay>>();

/** 断开指定屏幕上当前所有活跃的 BrowserRelay CDP 连接（如发出人工交接卡时），不伪造接管状态。 */
export function disconnectScreenBrowserRelays(runtime: HobRuntime, screenId: string, reason = TAKEN): void {
  const relays = activeBrowserRelays.get(runtime);
  if (!relays) return;
  for (const relay of [...relays]) {
    if (relay.screenId() === screenId) relay.closeConnections(reason);
  }
}
const SCREEN_SWITCHED = "当前会话已切换云桌面屏幕，请重新执行命令。";
const EXEC_DISABLED = "当前助手未开启执行能力，不能操作云桌面。";
export const DESKTOP_APPS_CAPABILITY = "desktop-apps";
export const UPGRADE_DESKTOP_APPS_ERROR = "当前云桌面镜像版本不支持非浏览器 GUI 常驻应用托管（缺少 desktop-apps 能力），请升级 hob-desktop 镜像。";
export const UPGRADE_DESKTOP_EXEC_ERROR = "当前云桌面镜像版本不支持命令执行（exec），请升级 hob-desktop 镜像。";
const DESKTOP_APP_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DESKTOP_APP_STATUS_LABEL: Record<DesktopAppStatus, string> = {
  running: "运行中",
  restarting: "重启退避中",
  stopped: "已停止",
  failed: "出错熔断",
};

const DESKTOP_EXEC_HTTP_FINISH_MS = 15_000;
/** 吸收 undici fastTimer 约 500ms 精度偏差，确保 AbortSignal.timeout 优先于底层 headersTimeout 触发。 */
const DESKTOP_EXEC_HEADERS_TIMEOUT_SLACK_MS = 5_000;

/** 仅当单次 desktop_exec 的 HTTP 等待预算可能触及或超过默认 5 分钟 headersTimeout 时返回按请求预算。 */
export function desktopExecHeadersTimeoutMs(timeoutSec: number): number | undefined {
  const budgetMs = timeoutSec * 1000 + DESKTOP_EXEC_HTTP_FINISH_MS + DESKTOP_EXEC_HEADERS_TIMEOUT_SLACK_MS;
  return budgetMs > DESKTOP_DEFAULT_HEADERS_TIMEOUT_MS ? budgetMs : undefined;
}

const CDP_GENERATION_PATH_RE = /^\/cdp\/[a-z0-9-]{1,64}\/g\d+$/;
const PLAYWRIGHT_CACHE_ENTRY_RE = /^hob-[a-f0-9]+(?:-g\d+)?$/;

type Release = () => void;
type Claim = (screen?: string) => Release;

async function readJsonBody(request: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Error("请求体太大。");
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  try { return text ? JSON.parse(text) : {}; } catch { throw new Error("请求体不是 JSON。"); }
}

type RelayConnection = {
  client?: WebSocket;
  upstream?: WebSocket;
  socket?: Duplex;
  release: Release;
};

const jobConnections = new WeakMap<
  HobRuntime,
  Map<string, Map<DesktopToolSession, { title: string; user: DesktopScreenUser; ownerJobId?: string }>>
>();
const activeSessions = new WeakMap<HobRuntime, Set<DesktopToolSession>>();

export function hasActiveDesktopSessions(runtime: HobRuntime): boolean {
  const map = jobConnections.get(runtime);
  if (!map) return false;
  for (const sessions of map.values()) {
    if (sessions.size > 0) return true;
  }
  return false;
}

export function activePlaywrightCacheDirs(runtime: HobRuntime): Set<string> {
  const dirs = new Set<string>();
  for (const session of activeSessions.get(runtime) ?? []) {
    for (const dir of session.activeCacheDirs()) dirs.add(dir);
  }
  return dirs;
}

/** 启动时清扫 HOB_HOME/cache/playwright/ 中无活跃会话残留的旧缓存目录（绝不误删活跃会话目录）。 */
export async function cleanupStalePlaywrightCaches(runtime: HobRuntime): Promise<void> {
  const root = join(runtime.home, "cache", "playwright");
  if (!existsSync(root)) return;
  const activeDirs = activePlaywrightCacheDirs(runtime);
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return;
  }
  const withDaemons: string[] = [];
  for (const name of entries) {
    if (!PLAYWRIGHT_CACHE_ENTRY_RE.test(name)) continue;
    const dir = join(root, name);
    if (activeDirs.has(dir)) continue;
    if (existsSync(join(dir, "ms-playwright", "daemon"))) {
      withDaemons.push(dir);
    } else {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  for (const dir of withDaemons) {
    if (activePlaywrightCacheDirs(runtime).has(dir)) continue;
    await closePlaywrightSessions(dir).catch(() => {
      rmSync(dir, { recursive: true, force: true });
    });
  }
}

export interface DesktopToolUser {
  jobId?: string;
  place?: Place;
}

export interface DesktopToolSessionOptions {
  screenId?: string;
  ownerJobId?: string;
  /** 是否允许执行桌面控制工具（对应 abilities.exec；false 时不暴露并拦截桌面窗口/截图/输入操作） */
  allowExec?: boolean | (() => boolean);
  /** 当前生效的助手模型视图（已叠加群/话题/助手单独模型覆盖），供后台小模型解析使用 */
  modelAssistant?: () => Assistant | undefined;
}

export interface DesktopFilesToolOptions {
  /** 解析相对 local_path 与 pull 默认落盘目录的基准工作目录 */
  cwd: string;
  /** 允许写入的目录白名单（供 write-protection 校验 pull 落盘路径） */
  allowedWriteRoots: string[] | (() => string[]);
  /** 是否允许向本机写文件（对应 abilities.write；false 时拦截 pull，允许 list/push/delete） */
  canWrite?: boolean | (() => boolean);
}

const desktopFilesParams = Type.Object({
  action: Type.Union([
    Type.Literal("list"),
    Type.Literal("push"),
    Type.Literal("pull"),
    Type.Literal("delete"),
  ], { description: "操作类型：list 列出当前屏幕文件区、push 上传本机文件到云桌面、pull 从云桌面拉回本机、delete 删除云桌面内文件。" }),
  dir: Type.Optional(Type.String({ description: "仅 list 可选：downloads、inbox 或相对子目录；不填默认列出 downloads/ 与 inbox/ 下的文件。" })),
  local_path: Type.Optional(Type.String({ description: "本机文件路径（相对路径按当前工作目录解析）。push 必填；pull 不填默认保存到 <工作目录>/desktop-downloads/<原文件名>。" })),
  remote_path: Type.Optional(Type.String({ description: "云桌面文件区相对路径（如 downloads/export.csv、inbox/doc.pdf），也支持本屏绝对路径 /data/files/<当前屏幕>/...。pull/delete 必填；push 不填默认落入 inbox/<原文件名>。" })),
  overwrite: Type.Optional(Type.Boolean({ default: false, description: "默认 false（同名冲突自动追加 -2、-3 后缀避免覆盖）；显式传 true 才覆盖。" })),
  allow_incomplete: Type.Optional(Type.Boolean({ default: false, description: "仅 pull 可选：默认 false，遇到 .crdownload/.part/.tmp 临时下载文件时提醒稍后再确认；确需拉取时传 true。" })),
});

/**
 * 每块屏幕现在给谁用：正连着浏览器的助手会话和任务，加上还挂着的登录卡（助手在等用户到这块屏幕上登录，
 * 右栏要把它当成这个会话正在用的屏幕，而不是「空闲」）。
 */
export function desktopScreenUsers(runtime: HobRuntime): Record<string, DesktopScreenUser[]> {
  const users: Record<string, DesktopScreenUser[]> = {};
  const seen = new Set<string>();
  const add = (screen: string, user: DesktopScreenUser) => {
    const key = `${screen}\0${user.assistantId}\0${user.jobId ?? ""}\0${user.place.groupId ?? ""}\0${user.place.topicId ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    (users[screen] ??= []).push(user);
  };
  for (const [screen, entries] of jobConnections.get(runtime) ?? []) for (const entry of entries.values()) add(screen, entry.user);
  for (const approval of runtime.store.approvals()) {
    if (approval.status !== "pending" || (!approval.login && !approval.browserHandoff)) continue;
    const screen = approval.browserHandoff?.screenId ?? approval.login?.screenId ?? desktopProfile(approval.assistantId);
    add(screen, { assistantId: approval.assistantId, ...(approval.jobId ? { jobId: approval.jobId } : {}), place: placeOf(approval) });
  }
  return users;
}

/** 当前正连着这块屏幕的活跃浏览器会话（用于删屏占用检查与 429 让位判定）。 */
export function activeDesktopScreenConnections(
  runtime: HobRuntime,
  screenId: string,
  options?: { ignoreJobId?: string; ignoreSession?: DesktopToolSession },
): DesktopScreenUser[] {
  const entries = jobConnections.get(runtime)?.get(screenId);
  if (!entries) return [];
  const result: DesktopScreenUser[] = [];
  for (const [session, entry] of entries) {
    if (options?.ignoreSession && session === options.ignoreSession) continue;
    if (options?.ignoreJobId && (entry.ownerJobId === options.ignoreJobId || entry.user.jobId === options.ignoreJobId)) continue;
    result.push(entry.user);
  }
  return result;
}

/**
 * Hob 送进网页执行的函数（`evaluate`、`evaluateAll`）都先过这一层。
 * 线上用 tsx 跑，它让 esbuild 把函数里的具名函数编成 `__name(fn, "名字")`；网页里没有 `__name`，一执行就 ReferenceError。
 * playwright 用 `String(fn)` 把源码送进网页，这里换成在源码外面补一个 `__name` 的版本。
 */
export function pageFunction<F extends (...args: never[]) => unknown>(fn: F): F {
  const source = `(...args) => { const __name = (f) => f; return (${fn})(...args); }`;
  return Object.assign(((...args: Parameters<F>) => fn(...args)) as F, { toString: () => source });
}

/** 这个助手的屏幕上 Hob 刚填进去的密码：只放在 Hob 进程的内存里，用来从浏览器命令的输出里抹掉。 */
const filledSecrets = new WeakMap<HobRuntime, Map<string, string[]>>();

export function rememberFilledSecret(runtime: HobRuntime, screenId: string, ...secrets: string[]): void {
  const screen = desktopProfile(screenId);
  let byScreen = filledSecrets.get(runtime);
  if (!byScreen) filledSecrets.set(runtime, byScreen = new Map());
  const list = byScreen.get(screen) ?? [];
  for (const secret of secrets) if (secret && !list.includes(secret)) list.push(secret);
  byScreen.set(screen, list.slice(-20));
}

/** 把 Hob 填进页面的密码和验证码从文字里抹掉；纯数字的验证码只在前后都不是数字时才抹，免得把页面上别的长数字挖掉一截。 */
export function redactSecrets(text: string, secrets: string[]): string {
  return secrets.filter(Boolean).reduce((result, secret) => /^\d{6,8}$/.test(secret) ? result.replace(new RegExp(`(?<!\\d)${secret}(?!\\d)`, "g"), "••••") : result.split(secret).join("••••"), text);
}

export function filledSecretsFor(runtime: HobRuntime, screenId: string): string[] {
  return [...(filledSecrets.get(runtime)?.get(desktopProfile(screenId)) ?? [])];
}

/** 对云桌面输出、日志与告警文本做统一脱敏：抹掉桌面访问令牌、出口代理凭据和对应屏幕刚代填的凭据。 */
export function redactDesktopOutput(runtime: HobRuntime, screenIds: string | string[], text: string): string {
  const token = runtime.desktop.token();
  let output = redactDesktopProxySecrets(text, [
    ...(token ? [token] : []),
    ...collectStoredDesktopProxySecrets(runtime.home),
  ]);
  const ids = Array.isArray(screenIds) ? screenIds : [screenIds];
  const secrets: string[] = [];
  for (const id of ids) {
    if (!id) continue;
    for (const secret of filledSecretsFor(runtime, id)) {
      if (!secrets.includes(secret)) secrets.push(secret);
    }
  }
  return redactSecrets(output, secrets);
}

/** 删屏或归档助手时清掉该屏幕在内存里留着的脱敏凭据与浏览器观察流转缓存。 */
export function clearFilledSecrets(runtime: HobRuntime, screenId: string): void {
  const byScreen = filledSecrets.get(runtime);
  const normalized = desktopProfile(screenId);
  if (byScreen) {
    byScreen.delete(screenId);
    if (normalized !== screenId) byScreen.delete(normalized);
  }
}

export interface OpenCurrentPageOptions {
  /** 精确绑定到原 CDP targetId；找不到则直接拒绝，绝不回落到同域其它标签页。 */
  targetId?: string;
  /** 是否拒绝同域（同主机）出现其它无关标签页的歧义；指定 targetId 时默认 true。 */
  rejectSameHostAmbiguity?: boolean;
  /** 需要防止同域多标签页歧义的来源地址或主机列表（含顶层页与跨源 iframe 源）。 */
  sameHostOrigins?: string[];
  /** 审批是否绑定在子 frame（iframe）内；为 true 时绝不把任何父页面豁免为跨源 opener。 */
  inSubframe?: boolean;
}

/**
 * A local-only CDP WebSocket relay. The child process receives only the local
 * endpoint and a short-lived local token; the cloud desktop token stays here.
 *
 * The relay dynamically tracks the session's current screen and generation so
 * screen switches reuse the same local listener while immediately rejecting
 * any stale generation requests with 409 Conflict.
 */
class BrowserRelay {
  private readonly server: Server;
  private readonly sockets = new Set<RelayConnection>();
  private readonly pending = new Set<RelayConnection>();
  private readonly token = randomBytes(32).toString("base64url");
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  private readonly unsubscribe: () => void;
  private port?: number;
  private closed = false;
  private readonly observers = new Set<BrowserAgentObserver>();

  constructor(
    private readonly runtime: HobRuntime,
    private readonly getScreen: () => string,
    private readonly getGeneration: () => number,
    private readonly check: (screen?: string) => void,
    private readonly claim: Claim,
  ) {
    this.server = createServer((request, response) => { void this.status(request, response); });
    this.server.on("upgrade", (request, socket, head) => { void this.upgrade(request, socket, head); });
    this.unsubscribe = runtime.bus.subscribe((event) => {
      if (event.type === "desktop-control" && event.screen === this.getScreen() && event.taken) {
        this.closeConnections(TAKEN);
      }
    });
    let relays = activeBrowserRelays.get(runtime);
    if (!relays) activeBrowserRelays.set(runtime, relays = new Set());
    relays.add(this);
  }

  screenId(): string {
    return this.getScreen();
  }

  private currentPath(): string {
    return `/cdp/${this.getScreen()}/g${this.getGeneration()}`;
  }

  async start(): Promise<{ endpoint: string; token: string }> {
    if (this.port !== undefined) return this.current();
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => { this.server.off("listening", onListening); reject(error); };
      const onListening = () => { this.server.off("error", onError); resolve(); };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(0, "127.0.0.1");
    });
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("本地浏览器转发入口没有启动。");
    this.port = address.port;
    return this.current();
  }

  current(): { endpoint: string; token: string } {
    if (this.port === undefined) throw new Error("本地浏览器转发入口没有启动。");
    return { endpoint: `ws://127.0.0.1:${this.port}${this.currentPath()}`, token: this.token };
  }

  private async status(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.headers.authorization !== `Bearer ${this.token}`) {
      response.writeHead(401, { "content-type": "text/plain; charset=utf-8" }).end("浏览器转发凭据无效。");
      return;
    }
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    const screen = this.getScreen();
    const generation = this.getGeneration();
    const expectedPath = `/cdp/${screen}/g${generation}`;
    if (pathname !== expectedPath) {
      if (CDP_GENERATION_PATH_RE.test(pathname)) {
        response.writeHead(409, { "content-type": "text/plain; charset=utf-8" }).end(SCREEN_SWITCHED);
      } else {
        response.writeHead(401, { "content-type": "text/plain; charset=utf-8" }).end("浏览器转发凭据无效。");
      }
      return;
    }
    try {
      if (this.closed) throw new Error("浏览器转发会话已结束。");
      this.check(screen);
      await this.runtime.desktop.request("/api/health");
      if (this.closed) throw new Error("浏览器转发会话已结束。");
      if (this.getScreen() !== screen || this.getGeneration() !== generation) throw new Error(SCREEN_SWITCHED);
      // 浏览器命令的输出和它写的快照文件先送到这里，把 Hob 填进页面的密码抹掉再还给命令行（密码不出 Hob 进程）
      if (request.method === "POST") {
        const body = await readJsonBody(request, 16 * 1024 * 1024);
        if (this.getScreen() !== screen || this.getGeneration() !== generation) throw new Error(SCREEN_SWITCHED);
        const secrets = filledSecretsFor(this.runtime, screen);
        const texts = body && typeof body === "object" && !Array.isArray(body) && Array.isArray((body as { texts?: unknown }).texts)
          ? (body as { texts: unknown[] }).texts
          : [];
        const redacted = texts.map((text) => typeof text === "string" ? redactSecrets(text, secrets) : text);
        if (typeof redacted[0] === "string" && redacted[0].length > 0) {
          const rawOut = redacted[0];
          const { fedcm, permissionNotice } = readCachedScreenNativeUi(this.runtime, screen);
          if (/ERR_INVALID_AUTH_CREDENTIALS/i.test(rawOut)) ensureScreenBrowserMonitor(this.runtime, screen);
          const uiHint = detectPlaywrightOutputNativeUiHints(
            rawOut,
            fedcm,
            permissionNotice,
          );
          const combined = uiHint;
          if (combined) {
            redacted[0] = `${rawOut}${redactDesktopOutput(this.runtime, screen, combined)}`;
          }
        }
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ texts: redacted }));
        return;
      }
      response.writeHead(200).end("ok");
    } catch (error) {
      response.writeHead(409, { "content-type": "text/plain; charset=utf-8" }).end(error instanceof Error ? error.message : String(error));
    }
  }

  private reject(socket: Duplex, status: string, message: string): void {
    if (socket.destroyed) return;
    const body = Buffer.from(message);
    socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${body.byteLength}\r\n\r\n`);
    socket.write(body);
    socket.destroy();
  }

  private async upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const authorization = request.headers.authorization;
    if (authorization !== `Bearer ${this.token}`) { this.reject(socket, "401 Unauthorized", "浏览器转发凭据无效。"); return; }
    if (this.closed) { this.reject(socket, "410 Gone", "浏览器转发会话已结束。"); return; }
    const screen = this.getScreen();
    const generation = this.getGeneration();
    const expectedPath = `/cdp/${screen}/g${generation}`;
    if (url.pathname !== expectedPath) {
      if (CDP_GENERATION_PATH_RE.test(url.pathname)) {
        this.reject(socket, "409 Conflict", SCREEN_SWITCHED);
      } else {
        socket.destroy();
      }
      return;
    }

    let release: Release | undefined;
    let upstream: WebSocket | undefined;
    const pending: RelayConnection = { socket, release: () => release?.() };
    this.pending.add(pending);
    try {
      release = this.claim(screen);
      const started = await this.runtime.desktopScreens.ensureScreenReady(screen, "browser") as { cdp?: unknown };
      if (this.closed || socket.destroyed) throw new Error("浏览器转发会话已结束。");
      if (this.getScreen() !== screen || this.getGeneration() !== generation) throw new Error(SCREEN_SWITCHED);
      if (started.cdp !== `/cdp/${screen}`) throw new Error("云桌面返回了无效的浏览器地址。");
      const connection = this.runtime.desktop.connection();
      const endpoint = new URL(started.cdp, connection.url);
      endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
      upstream = new WebSocket(endpoint.toString(), { headers: { Authorization: `Bearer ${connection.token}` }, perMessageDeflate: false });
      pending.upstream = upstream;
      await new Promise<void>((resolve, reject) => {
        const fail = (error: Error) => { upstream?.off("open", ready); reject(error); };
        const ready = () => { upstream?.off("error", fail); resolve(); };
        upstream!.once("error", fail);
        upstream!.once("open", ready);
      });
      if (this.closed || socket.destroyed) throw new Error("浏览器转发会话已结束。");
      if (this.getScreen() !== screen || this.getGeneration() !== generation) throw new Error(SCREEN_SWITCHED);
      this.check(screen);
      this.pending.delete(pending);
      const connectionState: RelayConnection = { upstream, release };
      this.sockets.add(connectionState);
      this.wss.handleUpgrade(request, socket, head, (client) => {
        connectionState.client = client;
        const observer = new BrowserAgentObserver(this.runtime, screen, upstream!);
        this.observers.add(observer);
        const close = () => {
          if (!this.sockets.delete(connectionState)) return;
          connectionState.release();
          observer.dispose();
          this.observers.delete(observer);
          client.close();
          upstream?.close();
        };
        client.on("message", (data, binary) => {
          if (upstream?.readyState === WebSocket.OPEN) {
            void observer.forward(data, () => upstream!.send(data, { binary }));
          }
        });
        upstream?.on("message", (data, binary) => {
          if (observer.observe(data, false)) return;
          if (client.readyState === WebSocket.OPEN) client.send(data, { binary });
        });
        client.once("close", close);
        client.once("error", close);
        upstream?.once("close", close);
        upstream?.once("error", close);
      });
    } catch (error) {
      this.pending.delete(pending);
      release?.();
      upstream?.close();
      if (!socket.destroyed) this.reject(socket, "409 Conflict", error instanceof Error ? error.message : String(error));
    }
  }

  endActivity(): void {
    for (const observer of this.observers) observer.endActivity();
  }

  closeConnections(reason = TAKEN): void {
    for (const observer of this.observers) observer.dispose();
    this.observers.clear();
    for (const connection of [...this.pending]) {
      connection.release();
      connection.socket?.destroy();
      connection.upstream?.close();
    }
    this.pending.clear();
    for (const connection of [...this.sockets]) {
      connection.release();
      connection.client?.close(4001, reason);
      connection.upstream?.close();
    }
    this.sockets.clear();
  }

  async dispose(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const relays = activeBrowserRelays.get(this.runtime);
    if (relays) {
      relays.delete(this);
      if (!relays.size) activeBrowserRelays.delete(this.runtime);
    }
    this.unsubscribe();
    this.closeConnections(TAKEN);
    releaseIdleScreenBrowserMonitor(this.runtime, this.getScreen());
    this.wss.close();
    if (this.port !== undefined) await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

export interface PlaywrightCliEnvironment {
  PLAYWRIGHT_MCP_CDP_ENDPOINT: string;
  PLAYWRIGHT_MCP_CDP_HEADERS: string;
  PLAYWRIGHT_CLI_SESSION: string;
  HOB_PLAYWRIGHT_CACHE_HOME: string;
}

export { scrubSubprocessEnv };

export function browserShellEnv(
  env: NodeJS.ProcessEnv,
  cli?: PlaywrightCliEnvironment,
  memory: MemoryRegistry = memoryRegistry,
): NodeJS.ProcessEnv {
  const result = scrubSubprocessEnv(env, memory);
  for (const key of [
    "PLAYWRIGHT_MCP_CDP_ENDPOINT",
    "PLAYWRIGHT_MCP_CDP_HEADERS",
    "PLAYWRIGHT_CLI_SESSION",
    "HOB_PLAYWRIGHT_CACHE_HOME",
    "PWTEST_DAEMON_SESSION_DIR",
  ]) delete result[key];
  return { ...result, ...cli };
}

export class DesktopToolSession {
  private relay?: BrowserRelay;
  private lastCliEnv?: PlaywrightCliEnvironment;
  private readonly active = new Set<Promise<unknown>>();
  private disposed = false;
  private inUse = false;
  private connectionCount = 0;
  private readonly screenConnectionCounts = new Map<string, number>();
  private readonly sessionBase = `hob-${randomBytes(12).toString("hex")}`;
  private currentScreenId: string;
  private generation = 1;
  private readonly _ownerJobId?: string;
  private readonly allowExec: boolean | (() => boolean);
  private readonly modelAssistant?: () => Assistant | undefined;
  private readonly trackedCacheDirs = new Set<string>();

  constructor(
    private readonly runtime: HobRuntime,
    private readonly assistantId: string,
    private readonly canSeeImages: boolean | (() => boolean) = false,
    private readonly jobTitle?: string,
    private readonly router = false,
    private readonly screenshotDir = join(runtime.home, "assistants", assistantId, "work", "screenshots"),
    private readonly user?: DesktopToolUser,
    options?: DesktopToolSessionOptions,
  ) {
    this.currentScreenId = options?.screenId ?? desktopProfile(assistantId);
    this._ownerJobId = options?.ownerJobId ?? user?.jobId;
    this.allowExec = options?.allowExec ?? true;
    this.modelAssistant = options?.modelAssistant;
    this.trackedCacheDirs.add(this.cacheDir);
    let sessions = activeSessions.get(runtime);
    if (!sessions) activeSessions.set(runtime, sessions = new Set());
    sessions.add(this);
  }

  private execAllowed(): boolean {
    return typeof this.allowExec === "function" ? this.allowExec() : this.allowExec;
  }

  get screenId(): string { return this.currentScreenId; }
  get ownerJobId(): string | undefined { return this._ownerJobId; }
  get isDisposed(): boolean { return this.disposed; }
  /** 当前生效的助手模型视图；供 Jev TYPE_TEXT 回退到助手自己的对话模型。 */
  currentModelAssistant(): Assistant | undefined { return this.modelAssistant?.(); }

  private get sessionName(): string { return `${this.sessionBase}-g${this.generation}`; }
  private get cacheDir(): string { return join(this.runtime.home, "cache", "playwright", this.sessionName); }
  private get screenUser(): DesktopScreenUser {
    const jobId = this.user?.jobId ?? this._ownerJobId;
    return {
      assistantId: this.assistantId,
      ...(jobId ? { jobId } : {}),
      place: this.user?.place ? { ...this.user.place } : {},
    };
  }

  activeCacheDirs(): ReadonlySet<string> {
    return this.trackedCacheDirs;
  }

  private isUsingScreen(screenId: string): boolean {
    return (this.screenConnectionCounts.get(screenId) ?? 0) > 0;
  }

  private check(screenId = this.currentScreenId): void {
    if (this.disposed) throw new Error("任务已结束。");
    const desktop = this.runtime.desktop.view();
    if (!desktop.enabled || !desktop.url || !desktop.tokenConfigured) throw new Error("云桌面没有开启。");
    if (this.runtime.desktopControl.state("", screenId).taken) throw new Error(TAKEN);
    const sessions = jobConnections.get(this.runtime)?.get(screenId) ?? [];
    for (const [session, entry] of sessions) {
      if (session === this || !session.inUse || !session.isUsingScreen(screenId) || !entry.title) continue;
      if (this._ownerJobId && entry.ownerJobId && this._ownerJobId === entry.ownerJobId) continue;
      throw new Error(`任务「${entry.title}」正在用浏览器，等它做完，或者用 reply_job 让它停下来。`);
    }
  }

  private claim(screenId = this.currentScreenId): Release {
    this.check(screenId);
    const nextScreenCount = (this.screenConnectionCounts.get(screenId) ?? 0) + 1;
    this.screenConnectionCounts.set(screenId, nextScreenCount);
    this.connectionCount += 1;
    this.inUse = true;
    let sessions = jobConnections.get(this.runtime);
    if (!sessions) jobConnections.set(this.runtime, sessions = new Map());
    let screenSessions = sessions.get(screenId);
    if (!screenSessions) sessions.set(screenId, screenSessions = new Map());
    const added = !screenSessions.has(this);
    screenSessions.set(this, {
      title: this.jobTitle ?? "",
      user: this.screenUser,
      ...(this._ownerJobId ? { ownerJobId: this._ownerJobId } : {}),
    });
    if (added) this.runtime.desktopEvents?.emit();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.connectionCount = Math.max(0, this.connectionCount - 1);
      const remaining = (this.screenConnectionCounts.get(screenId) ?? 1) - 1;
      if (remaining > 0) {
        this.screenConnectionCounts.set(screenId, remaining);
        return;
      }
      this.screenConnectionCounts.delete(screenId);
      if (this.connectionCount === 0) this.inUse = false;
      const current = jobConnections.get(this.runtime)?.get(screenId);
      const removed = current?.delete(this) ?? false;
      if (current && !current.size) jobConnections.get(this.runtime)?.delete(screenId);
      if (removed) this.runtime.desktopEvents?.emit();
    };
  }

  /** Synchronously return the current generation's Playwright CLI environment. */
  cliEnvironment(): PlaywrightCliEnvironment {
    if (this.relay) {
      const relay = this.relay.current();
      const env: PlaywrightCliEnvironment = {
        PLAYWRIGHT_MCP_CDP_ENDPOINT: relay.endpoint,
        PLAYWRIGHT_MCP_CDP_HEADERS: `Authorization: Bearer ${relay.token}`,
        PLAYWRIGHT_CLI_SESSION: this.sessionName,
        HOB_PLAYWRIGHT_CACHE_HOME: this.cacheDir,
      };
      this.lastCliEnv = env;
      return env;
    }
    if (this.disposed && this.lastCliEnv) return { ...this.lastCliEnv };
    if (this.disposed) throw new Error("任务已结束。");
    throw new Error("本地浏览器转发入口没有启动。");
  }

  /** Start the per-session local BrowserRelay once and return the current generation's environment. */
  async preparePlaywrightCli(): Promise<PlaywrightCliEnvironment> {
    if (this.disposed) throw new Error("任务已结束。");
    const desktop = this.runtime.desktop.view();
    if (!desktop.enabled || !desktop.url || !desktop.tokenConfigured) throw new Error("云桌面没有开启。");
    this.relay ??= new BrowserRelay(
      this.runtime,
      () => this.currentScreenId,
      () => this.generation,
      (screen) => this.check(screen),
      (screen) => this.claim(screen),
    );
    await this.relay.start();
    return this.cliEnvironment();
  }

  /**
   * 切换本会话绑定的云桌面屏幕：
   * - 校验目标屏幕合法且归属本助手；
   * - 递增代次，立刻关闭旧屏 CDP 连接释放占用锁，使旧代次路径返回 409；
   * - 优雅停止旧代次 playwright-cli daemon 并清理旧缓存目录。
   */
  async switchScreen(nextScreenId: string): Promise<void> {
    if (this.disposed) throw new Error("任务已结束。");
    const meta = this.runtime.desktopScreens.resolve(nextScreenId);
    if (!meta) throw new Error("目标云桌面屏幕不存在。");
    if (meta.assistantId !== this.assistantId) throw new Error("不能切换到其他助手的云桌面屏幕。");
    if (meta.id === this.currentScreenId) return;

    const prevCacheDir = this.cacheDir;
    this.endActivity();
    this.currentScreenId = meta.id;
    this.generation += 1;
    this.trackedCacheDirs.add(this.cacheDir);
    if (this.relay) this.lastCliEnv = this.cliEnvironment();
    this.relay?.closeConnections(SCREEN_SWITCHED);

    const cleanup = (async () => {
      try {
        await closePlaywrightSessions(prevCacheDir);
      } catch (error) {
        console.error("关闭旧屏幕浏览器命令会话失败：", error);
        rmSync(prevCacheDir, { recursive: true, force: true });
      } finally {
        this.trackedCacheDirs.delete(prevCacheDir);
      }
    })();
    this.active.add(cleanup);
    try {
      await cleanup;
    } finally {
      this.active.delete(cleanup);
    }
  }

  async withCurrentPage<T>(run: (page: Page) => Promise<T>, site?: string, options?: OpenCurrentPageOptions): Promise<T> {
    const handle = await this.openCurrentPage(site, options);
    try { return await run(handle.page); } finally { await handle.close(); }
  }

  /**
   * 连上当前页面交给调用方，调用方用完调 close 断开。withCurrentPage 是用完就断；要连着不断的用这个
   * （挂着 WebAuthn 虚拟认证器等网站发起验证：认证器跟着 CDP 会话走，断了就没了）。
   * 连着期间这块屏幕算这个会话在用；用户接管云桌面时转发入口会断开连接，页面也就跟着没了。
   * 传入 site 时优先挑出主机和 site 对得上的页面（或含对应 iframe 的页面），找不到再退回焦点/可见规则。
   * 传入 options.targetId 时强制精确命中原标签页，找不到即拒绝，绝不回落同域其它标签页。
   */
  async openCurrentPage(site?: string, options?: OpenCurrentPageOptions): Promise<{ page: Page; browser: Browser; close: () => Promise<void> }> {
    if (this.disposed) throw new Error("任务已结束。");
    this.check();
    this.relay ??= new BrowserRelay(
      this.runtime,
      () => this.currentScreenId,
      () => this.generation,
      (screen) => this.check(screen),
      (screen) => this.claim(screen),
    );
    const relay = await this.relay.start();
    const browser = await chromium.connectOverCDP(relay.endpoint, { headers: { Authorization: `Bearer ${relay.token}` } });
    try {
      this.check();
      const pages = browser.contexts().flatMap((context) => context.pages()).filter((item) => !(typeof item.isClosed === "function" && item.isClosed()));
      let page: Page | undefined;
      if (options?.targetId) {
        const identities = new Map<Page, PageTargetIdentity | undefined>();
        for (const candidate of pages) {
          identities.set(candidate, await inspectPageTargetIdentity(candidate));
        }
        const bound = pages.find((candidate) => identities.get(candidate)?.targetId === options.targetId);
        if (!bound) {
          throw targetChangedError("原登录标签页已关闭或变更，无法复用旧授权，请重新确认目标页面后再登录。");
        }
        if (options.rejectSameHostAmbiguity !== false) {
          await assertNoSameHostTabAmbiguityWithIdentities(pages, bound, identities, {
            site,
            sameHostOrigins: options.sameHostOrigins,
            boundTargetId: options.targetId,
            inSubframe: options.inSubframe,
          });
        }
        page = bound;
      } else {
        // 浏览器刚启动、一个标签页都没有时开一个空白页：后面的人看到的是 about:blank，会按「先打开登录页」处理
        page = await currentPage(pages, site) ?? await browser.contexts()[0]?.newPage();
        if (options?.rejectSameHostAmbiguity && page && pages.length > 1) {
          const identities = new Map<Page, PageTargetIdentity | undefined>();
          for (const candidate of pages) {
            identities.set(candidate, await inspectPageTargetIdentity(candidate));
          }
          await assertNoSameHostTabAmbiguityWithIdentities(pages, page, identities, {
            site,
            sameHostOrigins: options.sameHostOrigins,
            boundTargetId: identities.get(page)?.targetId,
            inSubframe: options.inSubframe,
          });
        }
      }
      if (!page) throw new Error("云桌面里没有打开的页面。");
      let closed = false;
      return {
        page,
        browser,
        close: async () => {
          if (closed) return;
          closed = true;
          await browser.close().catch(() => {});
        },
      };
    } catch (error) {
      await browser.close().catch(() => {});
      throw error;
    }
  }

  /** 云桌面非浏览器 GUI 应用常驻托管单工具（受 abilities.exec 约束，Router 含群聊与 Worker 共用）。 */
  appTool(): ToolDefinition<any, any> {
    const bounded = (signal?: AbortSignal, ms = 15_000) => {
      const timeout = AbortSignal.timeout(ms);
      return signal ? AbortSignal.any([signal, timeout]) : timeout;
    };
    const ensureDesktopEnabled = () => {
      if (this.disposed) throw new Error("任务已结束。");
      const desktop = this.runtime.desktop.view();
      if (!desktop.enabled || !desktop.url || !desktop.tokenConfigured) throw new Error("云桌面没有开启。");
    };
    const ensureAppsCapability = async (signal?: AbortSignal) => {
      if (this.runtime.desktopScreens.capabilities() === undefined) {
        await this.runtime.desktopScreens.refreshHealth(bounded(signal, 10_000));
      }
      if (!this.runtime.desktopScreens.hasCapability(DESKTOP_APPS_CAPABILITY)) {
        throw new Error(UPGRADE_DESKTOP_APPS_ERROR);
      }
    };
    const describeScreen = (meta: DesktopScreenMeta) => (meta.name ? `「${meta.name}」（${meta.id}）` : meta.id);
    const resolveOwnedScreen = (rawScreenId: unknown): DesktopScreenMeta => {
      const id = typeof rawScreenId === "string" && rawScreenId.trim() ? rawScreenId.trim() : this.currentScreenId;
      const meta = this.runtime.desktopScreens.resolve(id);
      if (!meta) throw new Error(`云桌面屏幕不存在：${id}。`);
      if (meta.assistantId !== this.assistantId) {
        throw new Error(`屏幕 ${id} 不属于当前助手，不能跨助手查看或操作其他助手的屏幕及应用。`);
      }
      return meta;
    };
    const validateAppId = (raw: unknown): string => {
      const id = typeof raw === "string" ? raw.trim() : "";
      if (!id) throw new Error("请填写应用 id。");
      if (!DESKTOP_APP_ID_RE.test(id)) {
        throw new Error("应用 id 格式无效：只能包含小写字母、数字和连字符（1–64 字符）。");
      }
      return id;
    };
    const fetchOwnedApp = async (
      id: string,
      signal: AbortSignal | undefined,
      lines: number,
    ): Promise<{ app: DesktopAppSummary; logs: DesktopAppLogLine[]; screen: DesktopScreenMeta }> => {
      const res = await this.runtime.desktop.request(
        `/api/desktop-apps/${encodeURIComponent(id)}?lines=${lines}`,
        { signal: bounded(signal, 15_000) },
      );
      const data = await res.json() as { app?: DesktopAppSummary; logs?: DesktopAppLogLine[] };
      if (!data?.app || typeof data.app.screenId !== "string") {
        throw new Error("云桌面返回了无效的应用信息。");
      }
      const screen = this.runtime.desktopScreens.resolve(data.app.screenId);
      if (!screen || screen.assistantId !== this.assistantId) {
        throw new Error(`应用「${id}」属于其他助手的屏幕，不能跨助手查看或操作。`);
      }
      return {
        app: data.app,
        logs: Array.isArray(data.logs) ? data.logs : [],
        screen,
      };
    };
    const formatAppLine = (app: DesktopAppSummary): string => {
      const meta = this.runtime.desktopScreens.resolve(app.screenId);
      const screenText = meta ? describeScreen(meta) : app.screenId;
      const statusText = DESKTOP_APP_STATUS_LABEL[app.status] ?? app.status;
      const parts = [
        `${app.name}（id=${app.id}）`,
        `屏幕=${screenText}`,
        `状态=${statusText}`,
        app.pid ? `pid=${app.pid}` : null,
        `自启=${app.autostart ? "是" : "否"}`,
        `重启策略=${app.restartPolicy}`,
        app.restartCount > 0 ? `已重启=${app.restartCount}次` : null,
        app.lastError ? `最近错误=${app.lastError}` : null,
      ].filter(Boolean);
      return `- ${parts.join(" · ")}`;
    };

    return {
      name: "desktop_app",
      label: "云桌面应用",
      description:
        "托管运行在云桌面容器 X11 屏幕内的非浏览器 GUI 程序（支持自动退避重启、开机自启与保活防空闲回收；与 Hob 本机的 start_app 区分）。" +
        "action=list 列出本助手屏幕上的应用；start 注册并启动（传入已有 id 时更新配置并重启）；stop 停止；restart 重启；logs 查看状态与最近输出日志；remove 停止并移除注册项。" +
        "默认绑定当前会话屏幕，也可传 screen_id 指定本助手名下其他存活屏幕；临时屏（ephemeral）禁止 autostart=true，一次性 GUI 程序可设 autostart=false 与 restart=\"never\"。",
      parameters: Type.Object({
        action: Type.Union(
          [
            Type.Literal("list"),
            Type.Literal("start"),
            Type.Literal("stop"),
            Type.Literal("restart"),
            Type.Literal("logs"),
            Type.Literal("remove"),
          ],
          { description: "操作类型：list / start / stop / restart / logs / remove。" },
        ),
        id: Type.Optional(Type.String({ description: "应用 ID：stop / restart / logs / remove 必填；start 更新已有应用或自定义 ID 时选填。" })),
        name: Type.Optional(Type.String({ description: "应用名称（1–40 字）：start 新建时必填。" })),
        command: Type.Optional(Type.String({ description: "容器内启动命令（自动绑定目标屏幕 DISPLAY）：start 新建时必填。" })),
        cwd: Type.Optional(Type.String({ description: "容器内工作目录（绝对路径），默认 /data/home。" })),
        env: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "附加环境变量（禁止 DESKTOP_* / HOB_* / PATH）。" })),
        screen_id: Type.Optional(Type.String({ description: "本助手名下的目标屏幕 ID；不填默认当前绑定屏幕，list 不填时列出本助手全部屏幕的应用。" })),
        autostart: Type.Optional(Type.Boolean({ default: true, description: "容器重启后是否自动拉起，默认 true；临时屏（ephemeral）禁止为 true。" })),
        restart: Type.Optional(
          Type.Union(
            [Type.Literal("on-failure"), Type.Literal("always"), Type.Literal("never")],
            { default: "on-failure", description: "异常退出重启策略：on-failure（默认）、always 或 never。" },
          ),
        ),
        lines: Type.Optional(Type.Integer({ minimum: 0, maximum: 200, description: "logs 查看最近日志行数，默认 50，上限 200。" })),
      }),
      execute: async (_id, params: any = {}, signal) => {
        const ownedScreens = this.runtime.desktopScreens.listForAssistant(this.assistantId);
        const ownedIds = ownedScreens.map((s) => s.id);
        const operation = (async () => {
          try {
            if (!this.execAllowed()) throw new Error(EXEC_DISABLED);
            ensureDesktopEnabled();
            signal?.throwIfAborted();
            await ensureAppsCapability(signal);
            signal?.throwIfAborted();

            const act = params?.action;
            if (act === "list") {
              if (typeof params?.screen_id === "string" && params.screen_id.trim()) {
                const target = resolveOwnedScreen(params.screen_id);
                const res = await this.runtime.desktop.request(
                  `/api/desktop-apps?screenId=${encodeURIComponent(target.id)}`,
                  { signal: bounded(signal, 15_000) },
                );
                const data = await res.json() as { apps?: DesktopAppSummary[] };
                const apps = (Array.isArray(data?.apps) ? data.apps : []).filter((a) => a.screenId === target.id);
                const text = apps.length
                  ? `屏幕 ${describeScreen(target)} 上共有 ${apps.length} 个云桌面托管应用：\n${apps.map(formatAppLine).join("\n")}`
                  : `屏幕 ${describeScreen(target)} 上当前没有云桌面托管应用。`;
                return { content: [{ type: "text" as const, text: redactDesktopOutput(this.runtime, target.id, text) }], details: undefined };
              }
              const ownedSet = new Set(ownedIds);
              const res = await this.runtime.desktop.request("/api/desktop-apps", { signal: bounded(signal, 15_000) });
              const data = await res.json() as { apps?: DesktopAppSummary[] };
              const apps = (Array.isArray(data?.apps) ? data.apps : []).filter((a) => ownedSet.has(a.screenId));
              const text = apps.length
                ? `本助手名下共有 ${apps.length} 个云桌面托管应用：\n${apps.map(formatAppLine).join("\n")}`
                : "本助手名下当前没有云桌面托管应用。";
              return { content: [{ type: "text" as const, text: redactDesktopOutput(this.runtime, ownedIds, text) }], details: undefined };
            }

            if (act === "logs") {
              const id = validateAppId(params?.id);
              const lines = typeof params?.lines === "number" && Number.isFinite(params.lines)
                ? Math.min(200, Math.max(0, Math.floor(params.lines)))
                : 50;
              const { app, logs, screen } = await fetchOwnedApp(id, signal, lines);
              const header = [
                `应用：${app.name}（id=${app.id}）`,
                `屏幕：${describeScreen(screen)}`,
                `状态：${DESKTOP_APP_STATUS_LABEL[app.status] ?? app.status}${app.pid ? `（pid=${app.pid}）` : ""}`,
                `命令：${app.command}`,
                `目录：${app.cwd}`,
                `自启：${app.autostart ? "是" : "否"} · 重启策略：${app.restartPolicy} · 已重启：${app.restartCount} 次`,
                app.startedAt ? `最近启动：${app.startedAt}` : null,
                app.lastExitCode !== null || app.lastSignal ? `最近退出：code=${app.lastExitCode ?? "null"}${app.lastSignal ? ` signal=${app.lastSignal}` : ""}` : null,
                app.lastError ? `最近错误：${app.lastError}` : null,
              ].filter(Boolean).join("\n");
              const logBody = logs.length
                ? logs.map((line) => `[${line.at}] [${line.stream}] ${line.text}`).join("\n")
                : "（暂无输出）";
              const text = `${header}\n\n最近日志（${logs.length} 行）：\n${logBody}`;
              return { content: [{ type: "text" as const, text: redactDesktopOutput(this.runtime, app.screenId, text) }], details: undefined };
            }

            if (act === "start") {
              let explicitId: string | undefined;
              let existingApp: DesktopAppSummary | undefined;
              if (params?.id !== undefined && params.id !== "") {
                explicitId = validateAppId(params.id);
                try {
                  const res = await this.runtime.desktop.request(
                    `/api/desktop-apps/${encodeURIComponent(explicitId)}?lines=0`,
                    { signal: bounded(signal, 15_000) },
                  );
                  const data = await res.json() as { app?: DesktopAppSummary };
                  if (data?.app) {
                    const existingScreen = this.runtime.desktopScreens.resolve(data.app.screenId);
                    if (!existingScreen || existingScreen.assistantId !== this.assistantId) {
                      throw new Error(`应用「${explicitId}」属于其他助手，不能跨助手修改或覆盖。`);
                    }
                    existingApp = data.app;
                  }
                } catch (err) {
                  if (!(err instanceof DesktopHttpError && err.status === 404)) throw err;
                }
              }

              const targetScreen = typeof params?.screen_id === "string" && params.screen_id.trim()
                ? resolveOwnedScreen(params.screen_id)
                : existingApp
                  ? resolveOwnedScreen(existingApp.screenId)
                  : resolveOwnedScreen(undefined);

              if (!existingApp) {
                const name = typeof params?.name === "string" ? params.name.trim() : "";
                if (!name) throw new Error("新建云桌面应用时 name 不能为空。");
                const command = typeof params?.command === "string" ? params.command.trim() : "";
                if (!command) throw new Error("新建云桌面应用时 command 不能为空。");
              }

              const effectiveAutostart = typeof params?.autostart === "boolean"
                ? params.autostart
                : (existingApp ? existingApp.autostart : true);
              const effectiveRestart = params?.restart !== undefined
                ? params.restart
                : (existingApp ? existingApp.restartPolicy : "on-failure");
              if (targetScreen.kind === "ephemeral" && (effectiveAutostart || effectiveRestart !== "never")) {
                throw new Error(
                  "临时屏幕会随任务或会话结束自动销毁，禁止绑定 autostart=true 或自动重启（restart != \"never\"）的常驻桌面应用；请改用长期屏幕或主屏，或将 autostart 设为 false 且 restart 设为 \"never\" 运行一次性 GUI 程序。",
                );
              }

              this.check(targetScreen.id);
              if (existingApp && existingApp.screenId !== targetScreen.id) {
                this.check(existingApp.screenId);
              }

              await this.runtime.desktopScreens.ensureScreenReady(targetScreen.id, "screen", bounded(signal, 30_000));
              this.check(targetScreen.id);
              signal?.throwIfAborted();

              const hasConfigUpdate =
                params?.name !== undefined
                || params?.command !== undefined
                || params?.cwd !== undefined
                || params?.env !== undefined
                || params?.autostart !== undefined
                || params?.restart !== undefined
                || (typeof params?.screen_id === "string" && params.screen_id.trim() !== "" && params.screen_id.trim() !== existingApp?.screenId);

              if (existingApp && !hasConfigUpdate) {
                const res = await this.runtime.desktop.request(
                  `/api/desktop-apps/${encodeURIComponent(existingApp.id)}/start`,
                  { method: "POST", signal: bounded(signal, 30_000) },
                );
                const data = await res.json() as { app: DesktopAppSummary };
                const app = data.app ?? existingApp;
                const text = [
                  `已启动云桌面应用「${app.name}」（id=${app.id}）。`,
                  `屏幕：${describeScreen(targetScreen)} · 状态：${DESKTOP_APP_STATUS_LABEL[app.status] ?? app.status}${app.pid ? `（pid=${app.pid}）` : ""}`,
                  `自启：${app.autostart ? "是（容器重启后自动拉起）" : "否（不随容器重启自动拉起）"} · 重启策略：${app.restartPolicy}`,
                ].join("\n");
                return { content: [{ type: "text" as const, text: redactDesktopOutput(this.runtime, targetScreen.id, text) }], details: undefined };
              }

              const body: Record<string, unknown> = { screenId: targetScreen.id };
              if (explicitId) body.id = explicitId;
              if (params?.name !== undefined) body.name = params.name;
              if (params?.command !== undefined) body.command = params.command;
              if (params?.cwd !== undefined) body.cwd = params.cwd;
              if (params?.env !== undefined) body.env = params.env;
              if (params?.autostart !== undefined) body.autostart = params.autostart;
              if (params?.restart !== undefined) body.restartPolicy = params.restart;

              const res = await this.runtime.desktop.request("/api/desktop-apps", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(body),
                signal: bounded(signal, 30_000),
              });
              const data = await res.json() as { app: DesktopAppSummary; created?: boolean };
              const app = data.app;
              const verb = data.created === false ? "已更新并重启" : "已注册并启动";
              const text = [
                `${verb}云桌面应用「${app.name}」（id=${app.id}）。`,
                `屏幕：${describeScreen(targetScreen)} · 状态：${DESKTOP_APP_STATUS_LABEL[app.status] ?? app.status}${app.pid ? `（pid=${app.pid}）` : ""}`,
                `自启：${app.autostart ? "是（容器重启后自动拉起）" : "否（不随容器重启自动拉起）"} · 重启策略：${app.restartPolicy}`,
              ].join("\n");
              return { content: [{ type: "text" as const, text: redactDesktopOutput(this.runtime, targetScreen.id, text) }], details: undefined };
            }

            if (act === "stop") {
              const id = validateAppId(params?.id);
              const { app, screen } = await fetchOwnedApp(id, signal, 0);
              this.check(app.screenId);
              signal?.throwIfAborted();
              const res = await this.runtime.desktop.request(
                `/api/desktop-apps/${encodeURIComponent(id)}/stop`,
                { method: "POST", signal: bounded(signal, 20_000) },
              );
              const data = await res.json() as { app: DesktopAppSummary };
              const stopped = data.app ?? app;
              const text = `已停止云桌面应用「${stopped.name}」（id=${stopped.id}，屏幕 ${describeScreen(screen)}）。`;
              return { content: [{ type: "text" as const, text: redactDesktopOutput(this.runtime, app.screenId, text) }], details: undefined };
            }

            if (act === "restart") {
              const id = validateAppId(params?.id);
              const { app, screen } = await fetchOwnedApp(id, signal, 0);
              this.check(app.screenId);
              await this.runtime.desktopScreens.ensureScreenReady(app.screenId, "screen", bounded(signal, 30_000));
              this.check(app.screenId);
              signal?.throwIfAborted();
              const res = await this.runtime.desktop.request(
                `/api/desktop-apps/${encodeURIComponent(id)}/restart`,
                { method: "POST", signal: bounded(signal, 30_000) },
              );
              const data = await res.json() as { app: DesktopAppSummary };
              const restarted = data.app ?? app;
              const text = `已重启云桌面应用「${restarted.name}」（id=${restarted.id}，屏幕 ${describeScreen(screen)}，状态=${DESKTOP_APP_STATUS_LABEL[restarted.status] ?? restarted.status}${restarted.pid ? `，pid=${restarted.pid}` : ""}）。`;
              return { content: [{ type: "text" as const, text: redactDesktopOutput(this.runtime, app.screenId, text) }], details: undefined };
            }

            if (act === "remove") {
              const id = validateAppId(params?.id);
              const { app, screen } = await fetchOwnedApp(id, signal, 0);
              this.check(app.screenId);
              signal?.throwIfAborted();
              await this.runtime.desktop.request(
                `/api/desktop-apps/${encodeURIComponent(id)}`,
                { method: "DELETE", signal: bounded(signal, 20_000) },
              );
              const text = `已停止并移除云桌面应用「${app.name}」（id=${app.id}，屏幕 ${describeScreen(screen)}）。软件本体与用户数据文件保留不变。`;
              return { content: [{ type: "text" as const, text: redactDesktopOutput(this.runtime, app.screenId, text) }], details: undefined };
            }

            throw new Error(`不支持的 action：${String(act)}`);
          } catch (error) {
            const raw = error instanceof Error ? error.message : String(error);
            return {
              content: [{ type: "text" as const, text: redactDesktopOutput(this.runtime, ownedIds, raw) }],
              details: undefined,
              isError: true,
            };
          }
        })();
        this.active.add(operation);
        try { return await operation; } finally { this.active.delete(operation); }
      },
    };
  }

  /** 非浏览器图形界面桌面工具：窗口管理、裁剪/缩放截图与定向输入（受 abilities.exec 约束）。 */
  tools(canSeeImages = this.canSeeImages): ToolDefinition<any, any>[] {
    if (!this.execAllowed()) return [];
    const saveScreenshot = (png: Buffer): string => {
      const dir = resolve(this.screenshotDir);
      mkdirSync(dir, { recursive: true });
      const files = readdirSync(dir).filter((name) => /^\d{8}T\d{9}\.png$/.test(name)).sort();
      const last = files.at(-1);
      const lastTime = last ? Date.parse(`${last.slice(0, 4)}-${last.slice(4, 6)}-${last.slice(6, 8)}T${last.slice(9, 11)}:${last.slice(11, 13)}:${last.slice(13, 15)}.${last.slice(15, 18)}Z`) : 0;
      let time = Math.max(Date.now(), lastTime + 1);
      let filePath: string;
      while (true) {
        filePath = join(dir, `${new Date(time++).toISOString().replace(/[-:.Z]/g, "")}.png`);
        try { writeFileSync(filePath, png, { flag: "wx" }); break; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      }
      const saved = readdirSync(dir).filter((name) => /^\d{8}T\d{9}\.png$/.test(name)).sort();
      for (const name of saved.slice(0, -20)) unlinkSync(join(dir, name));
      return filePath;
    };
    const make = (
      name: string,
      label: string,
      description: string,
      parameters: any,
      run: (params: any, ctx: { screen: string; verifyCurrent: () => void; signal?: AbortSignal }) => Promise<string | { png: Buffer; meta?: DesktopScreenshotMeta; windowNote?: string }>,
    ): ToolDefinition<any, any> => ({
      name, label, description, parameters,
      execute: async (_id, params, signal) => {
        const operation = (async () => {
          let release: Release | undefined;
          const screen = this.currentScreenId;
          const generation = this.generation;
          const verifyCurrent = () => {
            if (!this.execAllowed()) throw new Error(EXEC_DISABLED);
            if (this.currentScreenId !== screen || this.generation !== generation) throw new Error(SCREEN_SWITCHED);
            const meta = this.runtime.desktopScreens.resolve(screen);
            if (!meta || meta.assistantId !== this.assistantId) {
              throw new Error("当前云桌面屏幕不存在或不属于当前助手。");
            }
            this.check(screen);
            signal?.throwIfAborted();
          };
          try {
            verifyCurrent();
            release = this.claim(screen);
            signal?.throwIfAborted();
            const value = await run(params ?? {}, { screen, verifyCurrent, signal });
            verifyCurrent();
            if (name !== "desktop_action") {
              const entering = !desktopAgentSnapshot(this.runtime)[screen]?.active;
              emitDesktopAgentActivity(this.runtime, screen, name === "desktop_screenshot" ? "read" : undefined, undefined, undefined, this);
              if (entering) await parkDesktopPointer(this.runtime, screen, undefined, verifyCurrent);
              verifyCurrent();
            }
            if (typeof value === "string") {
              return { content: [{ type: "text" as const, text: redactDesktopOutput(this.runtime, screen, value) }], details: undefined };
            }
            verifyCurrent();
            const filePath = saveScreenshot(value.png);
            const seesImages = typeof canSeeImages === "function" ? canSeeImages() : canSeeImages;
            // 当前模型看不了图时，选了视图模型就让视图模型把截图转成文字描述
            const described = seesImages ? undefined : await describeImages(this.runtime, this.assistantId, [{ type: "image" as const, data: value.png.toString("base64"), mimeType: "image/png" }]);
            const text = redactDesktopOutput(
              this.runtime,
              screen,
              formatScreenshotResultText({ path: filePath, meta: value.meta, windowNote: value.windowNote, canSeeImages: seesImages || described?.ok === true, isRouter: this.router }),
            );
            if (!seesImages) return { content: [{ type: "text" as const, text: described ? `${text}\n${formatVisionDescription(described)}` : text }], details: undefined };
            return { content: [{ type: "image" as const, data: value.png.toString("base64"), mimeType: "image/png" }, { type: "text" as const, text }], details: undefined };
          } catch (error) {
            const rawMessage = error instanceof Error ? error.message : String(error);
            return { content: [{ type: "text" as const, text: redactDesktopOutput(this.runtime, screen, rawMessage) }], details: undefined, isError: true };
          } finally {
            release?.();
          }
        })();
        this.active.add(operation);
        try { return await operation; } finally { this.active.delete(operation); }
      },
    });
    const bounded = (signal?: AbortSignal, ms = 10_000) => {
      const timeout = AbortSignal.timeout(ms);
      return signal ? AbortSignal.any([signal, timeout]) : timeout;
    };
    return [
      make(
        "desktop_screenshot",
        "桌面截图",
        "截取当前云桌面屏幕、指定窗口或指定区域，支持按 max_width 等比缩小；返回图片（视觉模型可见）及落盘路径、区域原点、原始/输出尺寸和坐标换算说明。",
        desktopScreenshotParams,
        async (params: DesktopScreenshotParamsInput, { screen, verifyCurrent, signal }) => {
          return await captureDesktopScreenshot(this.runtime, screen, params, {
            ensureScreen: async () => {
              await this.runtime.desktopScreens.ensureScreenReady(screen, "screen", bounded(signal));
            },
            verifyCurrent,
            signal,
          });
        },
      ),
      make(
        "desktop_action",
        "操作桌面",
        "按顺序执行桌面动作：click、move、drag、type（中文与非 ASCII 自动走剪贴板粘贴）、paste（支持自定义快捷键）、key、scroll、wait。可选指定 window_id 先聚焦目标窗口、coord_space（screen/window）与 coord_scale；不会自动切回浏览器。",
        desktopActionParams,
        async (params: DesktopActionParamsInput, { screen, verifyCurrent, signal }) => {
          return await executeDesktopAction(this.runtime, screen, params, {
            onActivity: (action, point) => emitDesktopAgentActivity(this.runtime, screen, action, point, undefined, this),
            ensureScreen: async () => {
              await this.runtime.desktopScreens.ensureScreenReady(screen, "screen", bounded(signal));
            },
            verifyCurrent,
            signal,
          });
        },
      ),
      ...(jevEnabled(this.runtime.home) ? [
        make(
          JEV_BROWSER_TOOL_NAME,
          "Jev 浏览器",
          JEV_BROWSER_DESCRIPTION,
          JEV_BROWSER_PARAMETERS,
          async (params, { verifyCurrent, signal }) => runJevBrowser(
            this.runtime,
            this.assistantId,
            this,
            params,
            signal,
            this.currentModelAssistant(),
            verifyCurrent,
          ),
        ),
      ] : []),
      make(
        "desktop_window",
        "桌面窗口",
        "查看或操作当前云桌面屏幕上的普通应用窗口（网页操作仍用 playwright-cli）：list 列出可见窗口（稳定 ID、标题、类别、位置尺寸、聚焦与最小化状态）；focus 聚焦置前；geometry 移动/调整尺寸或切换 normal/maximized/minimized 状态；close 请求正常关闭窗口。",
        desktopWindowParams,
        async (params: DesktopWindowParamsInput, { screen, verifyCurrent, signal }) => {
          const actionName = params.action;
          if (actionName === "list") {
            const listed = await listDesktopWindows(this.runtime, screen, { signal, verifyCurrent });
            verifyCurrent();
            return formatWindowList(screen, listed);
          }
          if (typeof params.window_id !== "string" || !params.window_id.trim()) {
            throw new Error(`${actionName} 操作必须提供 window_id（可先用 action="list" 获取）。`);
          }
          if (actionName === "focus") {
            const focused = await focusDesktopWindow(this.runtime, screen, params.window_id, { signal, verifyCurrent });
            verifyCurrent();
            return `已聚焦窗口：\n${formatWindowLine(focused.window)}`;
          }
          if (actionName === "geometry") {
            const updated = await setDesktopWindowGeometry(this.runtime, screen, params.window_id, {
              x: params.x,
              y: params.y,
              width: params.width,
              height: params.height,
              state: params.state,
            }, { signal, verifyCurrent });
            verifyCurrent();
            return `已更新窗口几何/状态：\n${formatWindowLine(updated.window)}`;
          }
          if (actionName === "close") {
            const closed = await closeDesktopWindow(this.runtime, screen, params.window_id, { signal, verifyCurrent });
            verifyCurrent();
            return closed.closed
              ? `已关闭窗口 ${closed.windowId}。`
              : `已向窗口 ${closed.windowId} 发送正常关闭请求，但窗口仍然打开（可能在等待保存确认，可截图或聚焦查看）。`;
          }
          throw new Error("不支持的 action：仅支持 list、focus、geometry 或 close。");
        },
      ),
    ];
  }

  /**
   * 当前会话绑定的云桌面屏幕文件双向工具：
   * - 动态读取 this.currentScreenId（切屏后自动跟随新屏幕）；
   * - 遵守 this.check()（接管期间返回统一 TAKEN 提示），但不拉起 X/Chrome、不抢占浏览器 CDP 占用锁；
   * - Router 与 Worker 两端共用，按角色给出后续提示。
   */
  filesTool(options: DesktopFilesToolOptions): ToolDefinition<any, any> {
    return {
      name: "desktop_files",
      label: "桌面文件",
      description: "在 Hob 本机与当前云桌面屏幕文件区（inbox/、downloads/）之间列出、上传、拉回或删除文件。自动绑定当前屏幕，不需要传屏幕 ID；上传后会返回桌面内路径（如 /data/files/<屏幕>/inbox/...），可直接用于网页文件选择或桌面程序。",
      parameters: desktopFilesParams,
      execute: async (_id, params, signal) => {
        const operation = (async () => {
          try {
            const screen = this.currentScreenId;
            this.check(screen);
            signal?.throwIfAborted();

            const input = (params ?? {}) as {
              action?: string;
              dir?: string;
              local_path?: string;
              remote_path?: string;
              overwrite?: boolean;
              allow_incomplete?: boolean;
            };
            const actionName = input.action;
            const resolveRoots = () => typeof options.allowedWriteRoots === "function"
              ? options.allowedWriteRoots()
              : options.allowedWriteRoots;
            const canWrite = () => typeof options.canWrite === "function"
              ? options.canWrite()
              : options.canWrite !== false;

            let text: string;
            if (actionName === "list") {
              const result = await listScreenFiles(this.runtime, screen, {
                ...(typeof input.dir === "string" && input.dir.trim() ? { dir: input.dir } : {}),
                signal,
              });
              if (!result.entries.length) {
                const scope = result.dir ? `${result.root}/${result.dir}` : `${result.root}（inbox/ 与 downloads/）`;
                text = `当前目录为空：${scope}（屏幕总占用 ${formatBytes(result.totalBytes)}）。`;
              } else {
                const lines = result.entries.map((entry) => {
                  const kind = entry.type === "dir" ? "目录" : formatBytes(entry.size);
                  const incomplete = entry.incomplete ? " [下载中，未完成]" : "";
                  return `- ${entry.path}（${kind}，${entry.modifiedAt}${incomplete}）→ 桌面路径：${entry.desktopPath}`;
                });
                const header = `云桌面屏幕 ${screen} 文件列表（根目录 ${result.root}${result.dir ? `/${result.dir}` : ""}，共 ${result.entries.length} 项${result.truncated ? "，已截断" : ""}，总占用 ${formatBytes(result.totalBytes)}）：`;
                text = `${header}\n${lines.join("\n")}`;
              }
            } else if (actionName === "push") {
              if (typeof input.local_path !== "string" || !input.local_path.trim()) {
                throw new Error("push 操作必须提供 local_path（要上传的本机文件路径）。");
              }
              const uploaded = await pushFileToScreen(this.runtime, screen, input.local_path, input.remote_path, {
                cwd: options.cwd,
                overwrite: Boolean(input.overwrite),
                signal,
              });
              text = [
                `已上传至云桌面屏幕 ${screen}：`,
                `- 桌面内路径：${uploaded.desktopPath}`,
                `- 相对路径：${uploaded.path}`,
                `- 大小：${formatBytes(uploaded.size)}（${uploaded.size} 字节）`,
                `- SHA-256：${uploaded.sha256}`,
                `网页文件选择（<input type="file">）或桌面程序可直接使用桌面内路径 ${uploaded.desktopPath}。`,
              ].join("\n");
            } else if (actionName === "pull") {
              if (!canWrite()) {
                throw new Error("当前助手未开启写入本地文件的权限，无法将云桌面文件拉回本地。");
              }
              if (typeof input.remote_path !== "string" || !input.remote_path.trim()) {
                throw new Error("pull 操作必须提供 remote_path（要拉取的云桌面文件路径，如 downloads/export.csv）。");
              }
              const pulled = await pullFileFromScreen(this.runtime, screen, input.remote_path, input.local_path, {
                cwd: options.cwd,
                allowedWriteRoots: resolveRoots(),
                overwrite: Boolean(input.overwrite),
                allowIncomplete: Boolean(input.allow_incomplete),
                signal,
              });
              const nextStep = this.router
                ? "可直接用 read 查看，或用 send_file 发给用户。"
                : "可直接用 read 查看，或放入 report 的 files 交回助手。";
              text = `已拉回至 ${pulled.localPath}（${formatBytes(pulled.size)}）。${nextStep}`;
            } else if (actionName === "delete") {
              if (typeof input.remote_path !== "string" || !input.remote_path.trim()) {
                throw new Error("delete 操作必须提供 remote_path（要删除的云桌面文件路径）。");
              }
              const normalized = normalizeDesktopRelPath(screen, input.remote_path, { allowEmpty: false, stripTrailingSlash: true });
              const deleted = await deleteScreenFile(this.runtime, screen, normalized, { signal });
              text = deleted.deleted
                ? `已删除云桌面文件：${normalized}`
                : `云桌面文件不存在，无需删除：${normalized}`;
            } else {
              throw new Error("不支持的 action：仅支持 list、push、pull 或 delete。");
            }

            signal?.throwIfAborted();
            return { content: [{ type: "text" as const, text }], details: undefined };
          } catch (error) {
            return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], details: undefined, isError: true };
          }
        })();
        this.active.add(operation);
        try { return await operation; } finally { this.active.delete(operation); }
      },
    };
  }

  /** 在云桌面容器当前屏幕内执行 bash 命令（受 abilities.exec、接管锁与镜像能力约束）。 */
  execTool(): ToolDefinition<any, any> {
    const bounded = (signal?: AbortSignal, ms = 10_000) => {
      const timeout = AbortSignal.timeout(ms);
      return signal ? AbortSignal.any([signal, timeout]) : timeout;
    };
    return {
      name: "desktop_exec",
      label: "云桌面命令",
      description: "在云桌面容器内执行 bash 命令（自动绑定当前屏幕的 DISPLAY）。需要长期驻留运行的桌面程序请用 desktop_app，不要在这里放后台进程。",
      parameters: Type.Object({
        command: Type.String({
          description: "要在云桌面容器内执行的 bash 命令（自动绑定当前屏幕的 DISPLAY）。需要长期驻留运行的桌面程序请用 desktop_app，不要在这里放后台进程。",
        }),
        cwd: Type.Optional(Type.String({ description: "工作目录，默认 /data/home。" })),
        timeout: Type.Optional(Type.Integer({ minimum: 1, maximum: 600, description: "超时秒数，默认 60，上限 600。" })),
      }),
      execute: async (_id, rawParams, signal) => {
        const params = (rawParams ?? {}) as { command?: unknown; cwd?: unknown; timeout?: unknown };
        const operation = (async () => {
          const screen = this.currentScreenId;
          const generation = this.generation;
          const verifyCurrent = () => {
            if (!this.execAllowed()) throw new Error(EXEC_DISABLED);
            if (this.currentScreenId !== screen || this.generation !== generation) throw new Error(SCREEN_SWITCHED);
            const meta = this.runtime.desktopScreens.resolve(screen);
            if (!meta || meta.assistantId !== this.assistantId) {
              throw new Error("当前云桌面屏幕不存在或不属于当前助手。");
            }
            this.check(screen);
            signal?.throwIfAborted();
          };
          try {
            if (!this.execAllowed()) throw new Error(EXEC_DISABLED);
            const command = typeof params.command === "string" ? params.command : "";
            if (!command.trim()) throw new Error("command 不能为空。");
            if (params.cwd !== undefined && typeof params.cwd !== "string") throw new Error("cwd 须为字符串。");
            const timeoutSec = params.timeout === undefined ? 60 : params.timeout;
            if (typeof timeoutSec !== "number" || !Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 600) {
              throw new Error("timeout 须为 1–600 之间的整数秒。");
            }
            const timeoutMs = timeoutSec * 1000;

            verifyCurrent();

            if (this.runtime.desktopScreens.capabilities() === undefined) {
              await this.runtime.desktopScreens.refreshHealth(bounded(signal));
              verifyCurrent();
            }
            if (!this.runtime.desktopScreens.hasCapability("exec")) {
              throw new Error(UPGRADE_DESKTOP_EXEC_ERROR);
            }

            const release = this.claim(screen);
            try {
              await this.runtime.desktopScreens.ensureScreenReady(screen, "screen", bounded(signal, 30_000));
              verifyCurrent();

              const httpTimeoutMs = timeoutMs + DESKTOP_EXEC_HTTP_FINISH_MS;
              const httpTimeout = AbortSignal.timeout(httpTimeoutMs);
              const requestSignal = signal ? AbortSignal.any([signal, httpTimeout]) : httpTimeout;
              const headersTimeoutMs = desktopExecHeadersTimeoutMs(timeoutSec);
              const response = await this.runtime.desktop.request(`/api/screens/${encodeURIComponent(screen)}/exec`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  command,
                  ...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
                  timeoutMs,
                }),
                signal: requestSignal,
                ...(headersTimeoutMs !== undefined ? { headersTimeoutMs } : {}),
              });
              signal?.throwIfAborted();

              const data = await response.json() as {
                execId?: unknown;
                exitCode?: unknown;
                signal?: unknown;
                timedOut?: unknown;
                stdout?: unknown;
                stderr?: unknown;
                truncated?: unknown;
                durationMs?: unknown;
              };
              const execId = typeof data?.execId === "string" ? data.execId : undefined;
              const exitCode = typeof data?.exitCode === "number" ? data.exitCode : null;
              const exitSignal = typeof data?.signal === "string" ? data.signal : null;
              const timedOut = Boolean(data?.timedOut);
              const truncated = Boolean(data?.truncated);
              const durationMs = typeof data?.durationMs === "number" ? data.durationMs : undefined;
              const stdout = redactDesktopOutput(this.runtime, screen, typeof data?.stdout === "string" ? data.stdout : "");
              const stderr = redactDesktopOutput(this.runtime, screen, typeof data?.stderr === "string" ? data.stderr : "");

              const parts: string[] = [];
              if (stdout) parts.push(stdout);
              if (stderr) parts.push(`[stderr]\n${stderr}`);
              let output = parts.length === 2
                ? `${parts[0]}${parts[0]!.endsWith("\n") ? "" : "\n"}${parts[1]}`
                : (parts[0] ?? "");
              const notes: string[] = [];
              if (truncated) notes.push("[输出已截断（超过单流 128 KiB 上限）]");
              if (timedOut) notes.push(`[命令超时（${timeoutSec} 秒），已终止进程组]`);
              else if (exitSignal) notes.push(`[命令被信号 ${exitSignal} 终止]`);
              else if (exitCode !== 0) notes.push(`[退出码：${exitCode ?? "未知"}]`);
              if (notes.length) {
                output = output
                  ? `${output}${output.endsWith("\n") ? "" : "\n"}${notes.join("\n")}`
                  : notes.join("\n");
              }
              if (!output) output = "(无输出，退出码 0)";

              const failed = timedOut || exitSignal !== null || exitCode !== 0;
              return {
                content: [{ type: "text" as const, text: output }],
                details: { execId, exitCode, signal: exitSignal, timedOut, truncated, durationMs },
                ...(failed ? { isError: true } : {}),
              };
            } finally {
              release();
            }
          } catch (error) {
            const rawMessage = error instanceof Error ? error.message : String(error);
            const safeMessage = redactDesktopOutput(this.runtime, screen, rawMessage);
            return {
              content: [{ type: "text" as const, text: safeMessage }],
              details: undefined,
              isError: true,
            };
          }
        })();
        this.active.add(operation);
        try { return await operation; } finally { this.active.delete(operation); }
      },
    };
  }

  /** End the working turn without closing the reusable browser session. */
  endActivity(): void {
    stopDesktopAgentActivity(this.runtime, this);
    this.relay?.endActivity();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.endActivity();
    if (this.relay) {
      try { this.lastCliEnv = this.cliEnvironment(); } catch { /* relay 未启动 */ }
    }
    this.disposed = true;
    await Promise.allSettled([...this.active]);
    await this.relay?.dispose();
    this.relay = undefined;
    const dirs = new Set([...this.trackedCacheDirs, this.cacheDir]);
    this.trackedCacheDirs.clear();
    for (const dir of dirs) {
      await closePlaywrightSessions(dir).catch((error) => {
        console.error("关闭浏览器命令会话失败：", error);
        rmSync(dir, { recursive: true, force: true });
      });
    }
    const sessions = activeSessions.get(this.runtime);
    sessions?.delete(this);
    if (sessions && !sessions.size) activeSessions.delete(this.runtime);
  }
}

/** 无效或过长的助手 id 用稳定哈希。 */
export function desktopProfile(assistantId: string): string {
  return /^[a-z0-9-]{1,64}$/.test(assistantId) ? assistantId : `p-${createHash("sha256").update(assistantId).digest("hex").slice(0, 62)}`;
}

type SiteTarget = { host: string; port?: string; matchEndpointPort: boolean };

function endpointKeyOfParsed(parsed: URL): string | undefined {
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return undefined;
  return parsed.port ? `${host}:${parsed.port}` : host;
}

function parseSiteTarget(site?: string): SiteTarget | undefined {
  const trimmed = site?.trim();
  if (!trimmed) return undefined;
  const parsed = parseUrl(trimmed);
  if (!parsed) return undefined;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return undefined;
  const hasScheme = trimmed.includes("://");
  // 纯网站名称（不含协议、点号、端口、IPv6 方括号且非 localhost）不当作主机名匹配
  if (!hasScheme && !host.includes(".") && !host.startsWith("[") && host !== "localhost" && !parsed.port) return undefined;
  return {
    host,
    ...(parsed.port ? { port: portOfUrl(parsed) } : {}),
    matchEndpointPort: hasScheme || Boolean(parsed.port),
  };
}

function urlMatchesSite(url: string, target: SiteTarget): 0 | 1 | 2 {
  const parsed = parseUrl(url);
  if (!parsed || !/^https?:$/.test(parsed.protocol)) return 0;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return 0;
  if (target.matchEndpointPort) {
    if ((parsed.port ? portOfUrl(parsed) : "") !== (target.port ?? "")) return 0;
  }
  if (host === target.host) return 2;
  if (hostsMatch(host, target.host) || hostsMatch(target.host, host)) return 1;
  return 0;
}

async function inspectPageVisibility(page: Page): Promise<{ focus: boolean; visible: boolean }> {
  return await Promise.race([
    page.evaluate(pageFunction(() => ({ focus: document.hasFocus(), visible: document.visibilityState === "visible" }))).catch(() => ({ focus: false, visible: false })),
    new Promise<{ focus: false; visible: false }>((resolve) => setTimeout(() => resolve({ focus: false, visible: false }), 2_000)),
  ]);
}

export async function inspectPageTargetIdentity(page: Page): Promise<PageTargetIdentity | undefined> {
  if (typeof page.context !== "function") return undefined;
  let cdp: Awaited<ReturnType<ReturnType<Page["context"]>["newCDPSession"]>> | undefined;
  try {
    cdp = await page.context().newCDPSession(page);
    const res = await cdp.send("Target.getTargetInfo") as {
      targetInfo?: { targetId?: unknown; openerId?: unknown; openerFrameId?: unknown; browserContextId?: unknown };
    };
    const targetId = typeof res?.targetInfo?.targetId === "string" && res.targetInfo.targetId ? res.targetInfo.targetId : undefined;
    if (!targetId) return undefined;
    const openerId = typeof res?.targetInfo?.openerId === "string" && res.targetInfo.openerId ? res.targetInfo.openerId : undefined;
    const openerFrameId = typeof res?.targetInfo?.openerFrameId === "string" && res.targetInfo.openerFrameId ? res.targetInfo.openerFrameId : undefined;
    const browserContextId = typeof res?.targetInfo?.browserContextId === "string" && res.targetInfo.browserContextId ? res.targetInfo.browserContextId : undefined;
    return {
      targetId,
      ...(openerId ? { openerId } : {}),
      ...(openerFrameId ? { openerFrameId } : {}),
      ...(browserContextId ? { browserContextId } : {}),
    };
  } catch {
    return undefined;
  } finally {
    await cdp?.detach().catch(() => {});
  }
}

export interface PageChildFrameMeta {
  frameId: string;
  frameDocId?: string;
  url: string;
}

export interface PageFrameTreeMeta {
  mainFrameId?: string;
  pageDocId?: string;
  childFrames: PageChildFrameMeta[];
}

function hashOpaqueDocId(loaderId: string): string {
  return createHash("sha256").update(`loader:${loaderId}`).digest("hex").slice(0, 16);
}

interface RawCdpFrameNode {
  frame?: { id?: unknown; loaderId?: unknown; url?: unknown };
  childFrames?: RawCdpFrameNode[];
}

function collectRawChildFrames(node: RawCdpFrameNode | undefined, isRoot: boolean, out: PageChildFrameMeta[]): void {
  if (!node) return;
  if (!isRoot && node.frame && typeof node.frame.id === "string" && node.frame.id) {
    out.push({
      frameId: node.frame.id,
      ...(typeof node.frame.loaderId === "string" && node.frame.loaderId ? { frameDocId: hashOpaqueDocId(node.frame.loaderId) } : {}),
      url: typeof node.frame.url === "string" ? node.frame.url : "",
    });
  }
  if (Array.isArray(node.childFrames)) {
    for (const child of node.childFrames) collectRawChildFrames(child, false, out);
  }
}

/** 读取页面主 frame 与全部存活子 frame（含同进程 iframe 与跨源 OOPIF）的 CDP id 与文档 loaderId 摘要。 */
export async function inspectPageFrameTreeMeta(page: Page): Promise<PageFrameTreeMeta> {
  if (typeof page.context !== "function") return { childFrames: [] };
  const ctx = page.context();
  if (typeof ctx.newCDPSession !== "function") return { childFrames: [] };
  let mainFrameId: string | undefined;
  let pageDocId: string | undefined;
  const byId = new Map<string, PageChildFrameMeta>();

  let pageCdp: Awaited<ReturnType<typeof ctx.newCDPSession>> | undefined;
  try {
    pageCdp = await ctx.newCDPSession(page);
    const res = await pageCdp.send("Page.getFrameTree").catch(() => undefined) as { frameTree?: RawCdpFrameNode } | undefined;
    const root = res?.frameTree?.frame;
    if (typeof root?.id === "string" && root.id) mainFrameId = root.id;
    if (typeof root?.loaderId === "string" && root.loaderId) pageDocId = hashOpaqueDocId(root.loaderId);
    const inProcessChildren: PageChildFrameMeta[] = [];
    collectRawChildFrames(res?.frameTree, true, inProcessChildren);
    for (const item of inProcessChildren) {
      byId.set(item.frameId, item);
    }
  } catch {
    /* 忽略非 CDP mock 或已关闭页 */
  } finally {
    await pageCdp?.detach().catch(() => {});
  }

  if (typeof page.frames === "function") {
    const main = typeof page.mainFrame === "function" ? page.mainFrame() : undefined;
    for (const frame of page.frames()) {
      if (main && frame === main) continue;
      let frameCdp: Awaited<ReturnType<typeof ctx.newCDPSession>> | undefined;
      try {
        frameCdp = await ctx.newCDPSession(frame);
        const subRes = await frameCdp.send("Page.getFrameTree").catch(() => undefined) as { frameTree?: RawCdpFrameNode } | undefined;
        const sub = subRes?.frameTree?.frame;
        if (typeof sub?.id === "string" && sub.id) {
          // 跨源 OOPIF 以其独立目标的 Page.getFrameTree 为准，覆盖主 frameTree 中可能存在的占位节点
          byId.set(sub.id, {
            frameId: sub.id,
            ...(typeof sub.loaderId === "string" && sub.loaderId ? { frameDocId: hashOpaqueDocId(sub.loaderId) } : {}),
            url: typeof sub.url === "string" && sub.url ? sub.url : frame.url(),
          });
          const nested: PageChildFrameMeta[] = [];
          collectRawChildFrames(subRes?.frameTree, true, nested);
          for (const item of nested) {
            if (!byId.has(item.frameId)) byId.set(item.frameId, item);
          }
        }
      } catch {
        /* 同进程 iframe 已经在主 frameTree 中 */
      } finally {
        await frameCdp?.detach().catch(() => {});
      }
    }
  }

  return {
    ...(mainFrameId ? { mainFrameId } : {}),
    ...(pageDocId ? { pageDocId } : {}),
    childFrames: [...byId.values()],
  };
}

/** 仅在同浏览器会话内检查当前弹窗是否仍保有存活的 window.opener 引用（用于区分主页正常弹窗与 noopener）。 */
export async function hasLiveWindowOpener(page: Page): Promise<boolean> {
  if (typeof page.evaluate !== "function") return false;
  try {
    return await Promise.race([
      page.evaluate(pageFunction(() => Boolean(window.opener && !window.opener.closed))).catch(() => false),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1_500)),
    ]);
  } catch {
    return false;
  }
}

function targetChangedError(message: string): Error & { code: "LOGIN_TARGET_CHANGED" } {
  return Object.assign(new Error(message), { code: "LOGIN_TARGET_CHANGED" as const });
}
/**
 * 收集受保护的站点端点键（与 displayHostOf / 同源端口隔离对齐）：
 * - 完整 HTTP(S) URL 或带显式端口的主机（如 http://10.0.0.1:5244 或 10.0.0.1:5244）：非标准端口按 host:port 精确隔离，标准 HTTP/HTTPS 端口（80/443）归为 host（防同站 HTTP/HTTPS 降级混淆）；
 * - 仅裸主机名（无协议且无端口）时，若已有同主机的精确端点则不再额外加入标准端口，避免无端口提示词误伤同机默认端口服务。
 */
function collectProtectedEndpoints(inputs: Array<string | undefined>): Set<string> {
  const endpoints = new Set<string>();
  const specificHosts = new Set<string>();
  const bareHosts: string[] = [];
  for (const raw of inputs) {
    if (!raw) continue;
    const parsed = parseSiteTarget(raw);
    if (!parsed) continue;
    if (parsed.matchEndpointPort) {
      specificHosts.add(parsed.host);
      endpoints.add(parsed.port ? `${parsed.host}:${parsed.port}` : parsed.host);
    } else {
      bareHosts.push(parsed.host);
    }
  }
  for (const host of bareHosts) {
    if (!specificHosts.has(host)) endpoints.add(host);
  }
  return endpoints;
}

function urlTouchesAnyEndpoint(rawUrl: string, endpoints: Set<string>): boolean {
  const parsed = parseUrl(rawUrl);
  if (!parsed || !/^https?:$/.test(parsed.protocol)) return false;
  const key = endpointKeyOfParsed(parsed);
  return key !== undefined && endpoints.has(key);
}

function mainFrameTouchesAnyEndpoint(page: Page, endpoints: Set<string>): boolean {
  if (!endpoints.size) return false;
  return urlTouchesAnyEndpoint(page.url(), endpoints);
}

function childFrameTouchesAnyEndpoint(page: Page, endpoints: Set<string>): boolean {
  if (!endpoints.size || typeof page.frames !== "function") return false;
  const main = typeof page.mainFrame === "function" ? page.mainFrame() : undefined;
  for (const frame of page.frames()) {
    if (main && frame === main) continue;
    if (urlTouchesAnyEndpoint(frame.url(), endpoints)) return true;
  }
  return false;
}

function pageTouchesAnyEndpoint(page: Page, endpoints: Set<string>): boolean {
  return mainFrameTouchesAnyEndpoint(page, endpoints) || childFrameTouchesAnyEndpoint(page, endpoints);
}

/**
 * 判断 other 是否为已证实的跨源原站父窗口（例如嵌有 IdP 第三方登录按钮 iframe 的 RP 页），且正是它通过真实 opener 打开了当前绑定的 IdP 顶层弹窗：
 * - boundPage 必须是受保护端点上的顶层页（非 iframe 内登录）；
 * - other 必须是 boundPage 的直接真实 opener（同 browserContextId，未关闭）；
 * - other 的顶层端点绝不能本身就在受保护端点集合内（严格拒绝「父窗口本身同源/同端点」）；
 * - other 只能通过子 iframe 接触受保护端点，且 boundPage 的 openerFrameId 必须命中 other 仍存活的对应 IdP 子 frame（或者命中 other 仍存活的主 frame 且 window.opener 仍活着，排除 noopener 与原页跳转失联）。
 */
async function isVerifiedCrossOriginOpenerForTopLevelPopup(
  other: Page,
  boundPage: Page,
  otherIdentity: PageTargetIdentity | undefined,
  boundIdentity: PageTargetIdentity | undefined,
  endpoints: Set<string>,
  inSubframe?: boolean,
): Promise<boolean> {
  if (inSubframe === true) return false;
  if (!mainFrameTouchesAnyEndpoint(boundPage, endpoints)) return false;
  if (!boundIdentity?.openerId || !otherIdentity?.targetId) return false;
  if (boundIdentity.openerId !== otherIdentity.targetId) return false;
  if (boundIdentity.browserContextId && otherIdentity.browserContextId && boundIdentity.browserContextId !== otherIdentity.browserContextId) {
    return false;
  }
  // 父窗口本身同端点：绝不豁免
  if (mainFrameTouchesAnyEndpoint(other, endpoints)) return false;
  if (!childFrameTouchesAnyEndpoint(other, endpoints)) return false;

  const openerFrameId = boundIdentity.openerFrameId;
  if (!openerFrameId) return false;

  const openerTree = await inspectPageFrameTreeMeta(other);
  // 1) 第三方按钮内嵌的 IdP iframe 直接打开弹窗：该 IdP 子 frame 必须仍存活在原站中且 URL 仍命中受保护端点
  const matchingChild = openerTree.childFrames.find((child) => child.frameId === openerFrameId);
  if (matchingChild) {
    return urlTouchesAnyEndpoint(matchingChild.url, endpoints);
  }
  // 2) 原站主 frame 亲自以非 noopener 打开弹窗（同时原站也嵌了 IdP iframe）：必须同时证明 window.opener 仍存活
  if (openerTree.mainFrameId && openerFrameId === openerTree.mainFrameId) {
    return await hasLiveWindowOpener(boundPage);
  }
  return false;
}

async function assertNoSameHostTabAmbiguityWithIdentities(
  pages: Page[],
  boundPage: Page,
  identities: Map<Page, PageTargetIdentity | undefined>,
  options: { site?: string; sameHostOrigins?: string[]; boundTargetId?: string; inSubframe?: boolean },
): Promise<void> {
  const endpoints = collectProtectedEndpoints([options.site, boundPage.url(), ...(options.sameHostOrigins ?? [])]);
  if (!endpoints.size) return;
  const boundIdentity = identities.get(boundPage);
  for (const other of pages) {
    if (other === boundPage) continue;
    if (typeof other.isClosed === "function" && other.isClosed()) continue;
    if (!pageTouchesAnyEndpoint(other, endpoints)) continue;
    const otherIdentity = identities.get(other);
    if (await isVerifiedCrossOriginOpenerForTopLevelPopup(other, boundPage, otherIdentity, boundIdentity, endpoints, options.inSubframe)) {
      continue;
    }
    throw targetChangedError("检测到同域存在其他标签页，无法复用旧授权，已停止操作。请关闭多余同域标签页后重新确认登录。");
  }
}

/** 在同一浏览器连接内复核原标签页未关闭且同域未新出现无关多标签页（供取凭据等待后与连续后步复核）。 */
export async function assertBoundPageExclusive(
  boundPage: Page,
  options: { targetId?: string; site?: string; sameHostOrigins?: string[]; inSubframe?: boolean } = {},
): Promise<void> {
  if (typeof boundPage.isClosed === "function" && boundPage.isClosed()) {
    throw targetChangedError("原登录标签页已关闭，已停止操作。");
  }
  const context = typeof boundPage.context === "function" ? boundPage.context() : undefined;
  const rawPages = typeof context?.pages === "function" ? context.pages() : [];
  const openPages = rawPages.filter((item) => !(typeof item.isClosed === "function" && item.isClosed()));
  if (openPages.length <= 1) return;
  const identities = new Map<Page, PageTargetIdentity | undefined>();
  for (const candidate of openPages) {
    identities.set(candidate, await inspectPageTargetIdentity(candidate));
  }
  const boundId = options.targetId ?? identities.get(boundPage)?.targetId;
  if (options.targetId && identities.get(boundPage)?.targetId && identities.get(boundPage)?.targetId !== options.targetId) {
    throw targetChangedError("目标标签页已变更，无法复用旧授权，已停止操作。");
  }
  await assertNoSameHostTabAmbiguityWithIdentities(openPages, boundPage, identities, {
    site: options.site,
    sameHostOrigins: options.sameHostOrigins,
    boundTargetId: boundId,
    inSubframe: options.inSubframe,
  });
}

/**
 * 用户正在看的那个标签页。Playwright 列出的页面顺序和 Chrome 的 Target.getTargets 顺序都不可靠，不能用位置当「当前页面」。
 * 传了 site（网址或域名）时，在所有打开的页面和 frame 里先找主机和 site 对得上的那个（主页面优先于子 frame，精确主机优先于子域/父域，同级再按焦点/可见/最后一个）；
 * 找不到或没传 site 时退回原规则：前台标签页 document.hasFocus() 为 true（headless Chrome 里也只能靠它：visibilityState 全是 visible）；
 * 窗口本身没有焦点时（用户在看别的窗口）退到可见的标签页；都没有就取最后一个。
 */
export async function currentPage(pages: Page[], site?: string): Promise<Page | undefined> {
  const target = parseSiteTarget(site);
  const states: Array<{ page: Page; focus: boolean; visible: boolean; mainMatch: 0 | 1 | 2; frameMatch: 0 | 1 | 2 }> = [];
  for (const page of pages) {
    let mainMatch: 0 | 1 | 2 = 0;
    let frameMatch: 0 | 1 | 2 = 0;
    if (target) {
      mainMatch = urlMatchesSite(page.url(), target);
      if (typeof page.frames === "function") {
        const main = typeof page.mainFrame === "function" ? page.mainFrame() : undefined;
        for (const frame of page.frames()) {
          if (main && frame === main) continue;
          const score = urlMatchesSite(frame.url(), target);
          if (score > frameMatch) frameMatch = score;
        }
      }
    }
    states.push({
      page,
      mainMatch,
      frameMatch,
      ...(await Promise.race([
        page.evaluate(pageFunction(() => ({ focus: document.hasFocus(), visible: document.visibilityState === "visible" }))).catch(() => ({ focus: false, visible: false })),
        new Promise<{ focus: false; visible: false }>((resolve) => setTimeout(() => resolve({ focus: false, visible: false }), 2_000)),
      ])),
    });
  }
  const pick = (pool: typeof states): Page | undefined =>
    pool.find((state) => state.focus)?.page
    ?? pool.find((state) => state.visible)?.page
    ?? pool.at(-1)?.page;
  if (target) {
    for (const pool of [
      states.filter((state) => state.mainMatch === 2),
      states.filter((state) => state.mainMatch === 1),
      states.filter((state) => state.frameMatch === 2),
      states.filter((state) => state.frameMatch === 1),
    ]) {
      if (pool.length) return pick(pool);
    }
  }
  return pick(states);
}

/** 校验交给云桌面浏览器打开的网址，只放行 http:// 与 https://。 */
export function parseBrowserOpenUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** 在云桌面里打开（或提到最前）指定屏幕的浏览器；若附带 url，打开或聚焦该网址供用户接管操作。 */
export async function openDesktopBrowserScreen(runtime: HobRuntime, screenId: string, url?: string): Promise<void> {
  await runtime.desktopScreens.ensureScreenReady(screenId, "browser");
  await runtime.desktop.request(`/api/screens/${encodeURIComponent(screenId)}/browser/focus`, { method: "POST" });
  const targetUrl = parseBrowserOpenUrl(url);
  if (!targetUrl) return;
  const connection = runtime.desktop.connection();
  const endpoint = new URL(`/cdp/${screenId}`, connection.url);
  endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
  const browser = await chromium.connectOverCDP(endpoint.toString(), {
    headers: { Authorization: `Bearer ${connection.token}` },
  });
  try {
    for (const ctx of browser.contexts()) ctx.on("dialog", () => {});
    const pages = browser.contexts().flatMap((ctx) => ctx.pages()).filter((p) => !p.isClosed());
    const exact = pages.find((p) => p.url() === targetUrl);
    if (exact) {
      await exact.bringToFront().catch(() => {});
      return;
    }
    const blank = pages.find((p) => {
      const u = p.url();
      return !u || u === "about:blank" || u.startsWith("chrome://newtab");
    });
    if (blank) {
      const cdp = await blank.context().newCDPSession(blank);
      try {
        await cdp.send("Page.navigate", { url: targetUrl });
        await cdp.send("Page.bringToFront").catch(() => {});
      } finally {
        await cdp.detach().catch(() => {});
      }
      return;
    }
    const browserCdp = await browser.newBrowserCDPSession();
    try {
      await browserCdp.send("Target.createTarget", { url: targetUrl });
    } finally {
      await browserCdp.detach().catch(() => {});
    }
  } finally {
    await browser.close().catch(() => {});
  }
}

/** 在云桌面里打开（或提到最前）指定屏幕或助手主屏的浏览器，供用户接管操作。 */
export async function openDesktopBrowser(runtime: HobRuntime, screenOrAssistantId: string, url?: string): Promise<void> {
  const screenId = runtime.desktopScreens.resolve(screenOrAssistantId)?.id
    ?? runtime.desktopScreens.primaryScreenId(screenOrAssistantId);
  await openDesktopBrowserScreen(runtime, screenId, url);
}

export async function availableDesktopTools(
  runtime: HobRuntime,
  profile: string,
  canSeeImages: boolean | (() => boolean),
  jobTitle?: string,
  screenshotDir?: string,
  user?: DesktopToolUser,
  options?: DesktopToolSessionOptions,
): Promise<DesktopToolSession | undefined> {
  const desktop = runtime.desktop.view();
  if (!desktop.enabled || !desktop.url || !desktop.tokenConfigured) return undefined;
  return new DesktopToolSession(runtime, profile, canSeeImages, jobTitle, false, screenshotDir, user, options);
}
