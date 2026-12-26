// 通过本机的 tailscale 命令把 Hob 放到 https://<机器名>.<网络名>.ts.net 上（serve 仅限同一 Tailscale 网络，funnel 允许公网访问）。
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { userInfo } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { t } from "../../shared/i18n.ts";
import type { RemoteAccessMode, RemoteAccessProblem, RemoteAccessView } from "../../shared/types.ts";
import { sanitizeErrorSummary } from "./text.ts";

export const MAC_TAILSCALE_BIN = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

const STATUS_TIMEOUT_MS = 5_000;
const STATUS_MAX_BUFFER = 16 * 1024 * 1024;
const COMMAND_TIMEOUT_MS = 15_000;
const STARTUP_RETRY_MS = 5_000;
const STARTUP_MAX_WAIT_MS = 90_000;
const LATE_RETRY_MS = 60_000;

const LOGIN_LINK_RE = /https:\/\/login\.tailscale\.com\/[^\s"'<>]+/;
const PERMISSION_RE = /access denied|permission denied|must be root|--operator/i;
const WILDCARD_OR_LOOPBACK = new Set(["0.0.0.0", "::", "127.0.0.1", "localhost"]);

export interface TailscaleExecOptions {
  timeout: number;
  maxBuffer?: number;
}

export interface TailscaleExecResult {
  stdout: string;
  stderr: string;
}

export type TailscaleExec = (
  file: string,
  args: string[],
  options: TailscaleExecOptions,
) => Promise<TailscaleExecResult>;

export interface TailscaleHost {
  /** 当前 Hob 监听的 host（config.host） */
  host(): string;
  /** 当前 Hob 监听的端口 */
  hobPort(): number;
  /** 独立端口方式时的应用端口；false 或 undefined 表示不额外暴露 8443 */
  appsPort(): number | false;
  /** 当前保存的模式（没有就是 off） */
  savedMode(): RemoteAccessMode;
  /** 保存模式到设置（只在开/关成功时调用） */
  saveMode(mode: RemoteAccessMode): void;
}

export interface TailscaleOptions {
  exec?: TailscaleExec;
  platform?: NodeJS.Platform;
  inContainer?: () => boolean;
  username?: () => string;
  startupRetryMs?: number;
  startupMaxWaitMs?: number;
  lateRetryMs?: number;
  onLog?: (message: string) => void;
}

interface TailscaleStatusJson {
  BackendState?: unknown;
  Self?: { DNSName?: unknown };
}

interface ServeHandler {
  Proxy?: unknown;
  Path?: unknown;
  Text?: unknown;
}

interface ServeStatusJson {
  TCP?: Record<string, { HTTPS?: unknown; TCPForward?: unknown }>;
  Web?: Record<string, { Handlers?: Record<string, ServeHandler> }>;
  AllowFunnel?: Record<string, unknown>;
}

type ProbeResult =
  | { state: "ready"; bin: string; dnsName: string }
  | { state: "missing" }
  | { state: "container" }
  | { state: "offline"; bin: string };

/** 默认命令执行器：直接 execFile，不经过 shell。 */
function defaultExec(file: string, args: string[], options: TailscaleExecOptions): Promise<TailscaleExecResult> {
  return new Promise((resolve, reject) => {
    // 从后台启动时，macOS 应用里那个程序要有这个变量才当命令行用，否则会去开界面
    execFile(file, args, { env: { ...process.env, TAILSCALE_BE_CLI: "1" }, timeout: options.timeout, maxBuffer: options.maxBuffer ?? STATUS_MAX_BUFFER, encoding: "utf8" }, (error, stdout, stderr) => {
      if (error) {
        const err = error as Error & { stdout?: string; stderr?: string };
        err.stdout = typeof stdout === "string" ? stdout : String(stdout ?? "");
        err.stderr = typeof stderr === "string" ? stderr : String(stderr ?? "");
        reject(err);
        return;
      }
      resolve({ stdout: typeof stdout === "string" ? stdout : String(stdout ?? ""), stderr: typeof stderr === "string" ? stderr : String(stderr ?? "") });
    });
  });
}

export function isRunningInContainer(): boolean {
  return existsSync("/.dockerenv") || existsSync("/run/.containerenv");
}

function isEnoent(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { code?: unknown }).code === "ENOENT");
}

function combinedOutput(error: unknown): string {
  if (!error || typeof error !== "object") return String(error ?? "");
  const e = error as { stdout?: unknown; stderr?: unknown; message?: unknown };
  const parts = [e.stderr, e.stdout].map((v) => (typeof v === "string" ? v : Buffer.isBuffer(v) ? v.toString("utf8") : "")).filter((v) => v.trim().length > 0);
  if (parts.length > 0) return parts.join("\n");
  return typeof e.message === "string" ? e.message : String(error);
}

function lastNonEmptyLine(text: string): string {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.at(-1) ?? "";
}

function normalizeProxyTarget(value: string): string {
  return value.trim().replace(/\/+$/, "").toLowerCase();
}

function formatHostForUrl(host: string): string {
  const trimmed = host.trim();
  if (!trimmed || WILDCARD_OR_LOOPBACK.has(trimmed.toLowerCase())) return "127.0.0.1";
  if (trimmed.includes(":") && !trimmed.startsWith("[")) return `[${trimmed}]`;
  return trimmed;
}

function safeUsername(): string {
  try {
    return userInfo().username || "root";
  } catch {
    return process.env.USER || "root";
  }
}

export class Tailscale {
  private readonly exec: TailscaleExec;
  private readonly platform: NodeJS.Platform;
  private readonly inContainer: () => boolean;
  private readonly username: () => string;
  private readonly startupRetryMs: number;
  private readonly startupMaxWaitMs: number;
  private readonly lateRetryMs: number;
  private readonly onLog: (message: string) => void;

  /** 最近一次已知的 Tailscale 主机名（不含结尾点） */
  private knownDnsName: string | undefined;
  /** 最近一次操作或启动恢复失败的原因（页面展示用） */
  private lastProblem: RemoteAccessProblem | undefined;
  /** 8443（应用端口）开启失败时的原因（A3 apps.address 用） */
  private lastAppsError: string | undefined;
  /** 当前 Hob 的 443 是否已由本进程成功应用（或确认已生效） */
  private active = false;
  /** 串行队列：同一时间只允许一个开/关操作在进行 */
  private queue: Promise<unknown> = Promise.resolve();
  /** 启动时后台等待 Tailscale 连上的取消器 */
  private startupAbort: AbortController | undefined;

  constructor(private readonly host: TailscaleHost, options: TailscaleOptions = {}) {
    this.exec = options.exec ?? defaultExec;
    this.platform = options.platform ?? process.platform;
    this.inContainer = options.inContainer ?? isRunningInContainer;
    this.username = options.username ?? safeUsername;
    this.startupRetryMs = options.startupRetryMs ?? STARTUP_RETRY_MS;
    this.startupMaxWaitMs = options.startupMaxWaitMs ?? STARTUP_MAX_WAIT_MS;
    this.lateRetryMs = options.lateRetryMs ?? LATE_RETRY_MS;
    this.onLog = options.onLog ?? ((msg) => console.error(msg));
  }

  /** 当前已开启且已知主机名时的主机名（不含端口和结尾点） */
  get hostname(): string | undefined {
    const mode = this.host.savedMode();
    return mode !== "off" && this.active && this.knownDnsName ? this.knownDnsName : undefined;
  }

  /** 当前开启的模式（设置里的状态） */
  get mode(): RemoteAccessMode {
    return this.host.savedMode();
  }

  /** 开启着且可用时 Hob 的 HTTPS 地址（不含末尾斜杠） */
  get url(): string | undefined {
    const host = this.hostname;
    return host ? `https://${host}` : undefined;
  }

  /** 仅在开启 funnel 且可用时返回公网地址；serve 返回 undefined */
  get funnelUrl(): string | undefined {
    return this.host.savedMode() === "funnel" && this.active && this.knownDnsName
      ? `https://${this.knownDnsName}`
      : undefined;
  }

  /** 8443 没开成时的原因 */
  get appsError(): string | undefined {
    return this.lastAppsError;
  }

  /** Hob 转发目标地址 */
  targetUrl(port: number): string {
    return `http://${formatHostForUrl(this.host.host())}:${port}`;
  }

  /** 容器里要在主机上运行的命令 */
  hostCommands(): string[] {
    const hobPort = this.host.hobPort();
    const commands = [`tailscale serve --bg --https=443 http://127.0.0.1:${hobPort}`];
    const appsPort = this.host.appsPort();
    if (appsPort !== false && appsPort > 0) {
      commands.push(`tailscale serve --bg --https=8443 http://127.0.0.1:${appsPort}`);
    }
    return commands;
  }

  /** 每次都现查 tailscale status --json，拼出页面用的视图 */
  async view(): Promise<RemoteAccessView> {
    const probe = await this.probe();
    return this.buildView(probe);
  }

  /** 切换模式（串行执行）；失败时不改设置，返回原状态和原因 */
  setMode(mode: RemoteAccessMode): Promise<RemoteAccessView> {
    // 手动操作优先，停掉启动时的后台等待
    this.stop();
    return this.serialize(() => this.applyMode(mode, false));
  }

  /** Hob 启动后在后台按设置恢复（端口确定以后调用），不阻塞启动 */
  start(): void {
    const wanted = this.host.savedMode();
    if (wanted === "off") return;
    this.stop();
    const controller = new AbortController();
    this.startupAbort = controller;
    void this.runStartup(wanted, controller.signal);
  }

  /** Hob 关闭时停掉启动等待 */
  stop(): void {
    this.startupAbort?.abort();
    this.startupAbort = undefined;
  }

  private async runStartup(wanted: "serve" | "funnel", signal: AbortSignal): Promise<void> {
    const deadline = Date.now() + this.startupMaxWaitMs;
    let late = false;
    while (!signal.aborted) {
      const probe = await this.probe();
      if (signal.aborted) return;
      if (probe.state === "ready") {
        await this.serialize(() => this.applyMode(wanted, true));
        if (this.lastProblem) {
          this.onLog(`Tailscale 远程访问（${wanted}）启动失败：${this.lastProblem.text}`);
        }
        return;
      }
      if (probe.state === "missing" || probe.state === "container") {
        const text = probe.state === "container"
          ? t("Hob 运行在容器中，无法自动开启远程访问。")
          : t("未找到 Tailscale，远程访问启动失败。");
        this.lastProblem = { text };
        this.onLog(`Tailscale 远程访问（${wanted}）启动失败：${text}`);
        return;
      }
      // offline：Tailscale 可能比 Hob 起得晚。先每 5 秒试一次，90 秒还没连上就在页面上写明，之后每分钟再看一次
      if (!late && Date.now() >= deadline) {
        late = true;
        const text = t("Tailscale 未连接，远程访问启动失败。");
        this.lastProblem = { text };
        this.onLog(`Tailscale 远程访问（${wanted}）启动失败：${text}`);
      }
      try {
        await sleep(late ? this.lateRetryMs : this.startupRetryMs, undefined, { signal, ref: false });
      } catch {
        return;
      }
    }
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  private buildView(probe: ProbeResult): RemoteAccessView {
    const mode = this.host.savedMode();
    const view: RemoteAccessView = {
      state: probe.state,
      mode,
    };
    if (probe.state === "ready" && mode !== "off") {
      view.url = `https://${probe.dnsName}`;
    }
    if (this.lastProblem) {
      view.problem = this.lastProblem;
    }
    if (probe.state === "container") {
      view.hostCommands = this.hostCommands();
    }
    return view;
  }

  private async probe(): Promise<ProbeResult> {
    const candidates = this.platform === "darwin" ? ["tailscale", MAC_TAILSCALE_BIN] : ["tailscale"];
    let foundBin: string | undefined;
    for (const bin of candidates) {
      try {
        const { stdout } = await this.exec(bin, ["status", "--json"], {
          timeout: STATUS_TIMEOUT_MS,
          maxBuffer: STATUS_MAX_BUFFER,
        });
        foundBin = bin;
        const dnsName = parseRunningDnsName(stdout);
        if (dnsName) {
          this.knownDnsName = dnsName;
          return { state: "ready", bin, dnsName };
        }
        return { state: "offline", bin };
      } catch (error) {
        if (isEnoent(error)) continue;
        // 命令存在但执行出错（如守护进程没起），视为未连接
        foundBin = bin;
        return { state: "offline", bin };
      }
    }
    if (!foundBin) {
      return this.inContainer() ? { state: "container" } : { state: "missing" };
    }
    return { state: "offline", bin: foundBin };
  }

  private async readServeStatus(bin: string): Promise<ServeStatusJson> {
    const { stdout } = await this.exec(bin, ["serve", "status", "--json"], {
      timeout: STATUS_TIMEOUT_MS,
      maxBuffer: STATUS_MAX_BUFFER,
    });
    const trimmed = stdout.trim();
    // 看不懂就报错停下：当成没有配置的话，会盖掉用户自己的转发
    return (trimmed ? JSON.parse(trimmed) ?? {} : {}) as ServeStatusJson;
  }

  private async applyMode(mode: RemoteAccessMode, isStartup: boolean): Promise<RemoteAccessView> {
    const probe = await this.probe();
    if (probe.state !== "ready") {
      if (mode === "off") {
        // 未安装或未连接时允许把 Hob 里的设置切回关闭
        if (!isStartup) this.host.saveMode("off");
        this.active = false;
        this.lastProblem = undefined;
        this.lastAppsError = undefined;
        return this.buildView(probe);
      }
      const text = probe.state === "missing"
        ? t("未找到 Tailscale。")
        : probe.state === "container"
          ? t("Hob 运行在容器中，请在主机上运行 Tailscale 命令。")
          : t("Tailscale 未连接，请先登录并连接 Tailscale。");
      this.lastProblem = { text };
      return this.buildView(probe);
    }

    const { bin, dnsName } = probe;
    const hobTarget = this.targetUrl(this.host.hobPort());
    const appsPort = this.host.appsPort();
    const appsTarget = appsPort !== false && appsPort > 0 ? this.targetUrl(appsPort) : undefined;

    let status: ServeStatusJson;
    try {
      status = await this.readServeStatus(bin);
    } catch (error) {
      this.lastProblem = this.classifyError(error);
      return this.buildView(probe);
    }

    if (mode === "off") {
      const command = this.host.savedMode() === "funnel" ? "funnel" : "serve";
      try {
        if (isPortOurs(status, dnsName, 443, hobTarget)) {
          await this.exec(bin, [command, "--yes", "--https=443", "--set-path=/", "off"], {
            timeout: COMMAND_TIMEOUT_MS,
          });
        }
        if (appsTarget && isPortOurs(status, dnsName, 8443, appsTarget)) {
          await this.exec(bin, [command, "--yes", "--https=8443", "--set-path=/", "off"], {
            timeout: COMMAND_TIMEOUT_MS,
          });
        }
      } catch (error) {
        this.lastProblem = this.classifyError(error);
        return this.buildView(probe);
      }
      this.host.saveMode("off");
      this.active = false;
      this.lastProblem = undefined;
      this.lastAppsError = undefined;
      return this.buildView(probe);
    }

    // 打开 serve 或 funnel：先检查 443 是否被别的服务占用
    const conflict443 = portConflict(status, dnsName, 443, hobTarget);
    if (conflict443) {
      this.lastProblem = {
        text: t("Tailscale 的 {port} 端口已用于 {target}。", { port: "443", target: conflict443 }),
        command: "tailscale serve status",
      };
      return this.buildView(probe);
    }

    try {
      await this.exec(bin, [mode, "--yes", "--bg", "--https=443", hobTarget], {
        timeout: COMMAND_TIMEOUT_MS,
      });
    } catch (error) {
      this.lastProblem = this.classifyError(error);
      return this.buildView(probe);
    }

    // 443 已经成功：记下设置与状态
    this.active = true;
    this.lastProblem = undefined;
    if (!isStartup || this.host.savedMode() !== mode) {
      this.host.saveMode(mode);
    }

    // 应用在独立端口上时顺带暴露 8443；这一步失败不影响 Hob 本身
    this.lastAppsError = undefined;
    if (appsTarget) {
      const conflict8443 = portConflict(status, dnsName, 8443, appsTarget);
      if (conflict8443) {
        this.lastAppsError = t("Tailscale 的 {port} 端口已用于 {target}。", { port: "8443", target: conflict8443 });
      } else {
        try {
          await this.exec(bin, [mode, "--yes", "--bg", "--https=8443", appsTarget], {
            timeout: COMMAND_TIMEOUT_MS,
          });
        } catch (error) {
          this.lastAppsError = this.classifyError(error).text;
        }
      }
    }

    return this.buildView(probe);
  }

  private classifyError(error: unknown): RemoteAccessProblem {
    const raw = combinedOutput(error);
    const linkMatch = LOGIN_LINK_RE.exec(raw);
    if (linkMatch) {
      const link = linkMatch[0].replace(/[.,);]+$/, "");
      return {
        text: t("当前 Tailscale 网络尚未启用此功能。"),
        link,
      };
    }
    if (PERMISSION_RE.test(raw)) {
      return {
        text: t("当前系统用户没有权限修改 Tailscale 设置。"),
        command: `sudo tailscale set --operator=${this.username()}`,
      };
    }
    const last = lastNonEmptyLine(raw);
    return {
      text: sanitizeErrorSummary(last, { fallback: t("Tailscale 设置失败，请稍后重试。") }),
    };
  }
}

function parseRunningDnsName(stdout: string): string | undefined {
  let parsed: TailscaleStatusJson;
  try {
    parsed = JSON.parse(stdout) as TailscaleStatusJson;
  } catch {
    return undefined;
  }
  if (parsed?.BackendState !== "Running") return undefined;
  const raw = parsed.Self?.DNSName;
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.trim().replace(/\.$/, "");
  return cleaned || undefined;
}

function findWebEntry(status: ServeStatusJson, dnsName: string, port: number): { Handlers?: Record<string, ServeHandler> } | undefined {
  const web = status.Web;
  if (!web || typeof web !== "object") return undefined;
  const wanted = `${dnsName}:${port}`.toLowerCase();
  for (const [key, value] of Object.entries(web)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

function describeHandler(path: string, handler: ServeHandler): string {
  if (typeof handler.Proxy === "string" && handler.Proxy.trim()) return handler.Proxy.trim();
  if (typeof handler.Path === "string" && handler.Path.trim()) return handler.Path.trim();
  if (typeof handler.Text === "string" && handler.Text.trim()) return handler.Text.trim();
  return path;
}

/** 检查 port 是否被非 Hob 自己的配置占用；被占时返回当前目标描述，否则返回 undefined。 */
function portConflict(status: ServeStatusJson, dnsName: string, port: number, ownTarget: string): string | undefined {
  const tcp = status.TCP?.[String(port)];
  if (tcp && typeof tcp.TCPForward === "string" && tcp.TCPForward.trim()) {
    return tcp.TCPForward.trim();
  }
  const web = findWebEntry(status, dnsName, port);
  const handlers = web?.Handlers;
  if (!handlers || typeof handlers !== "object") return undefined;
  const own = normalizeProxyTarget(ownTarget);
  for (const [path, handler] of Object.entries(handlers)) {
    if (!handler || typeof handler !== "object") continue;
    const isOurs = path === "/" && typeof handler.Proxy === "string" && normalizeProxyTarget(handler.Proxy) === own;
    if (!isOurs) return describeHandler(path, handler);
  }
  return undefined;
}

/** port 上是否有「/ 转到我们自己端口」的规则（关闭时只关自己的） */
function isPortOurs(status: ServeStatusJson, dnsName: string, port: number, ownTarget: string): boolean {
  const web = findWebEntry(status, dnsName, port);
  const root = web?.Handlers?.["/"];
  if (!root || typeof root.Proxy !== "string") return false;
  return normalizeProxyTarget(root.Proxy) === normalizeProxyTarget(ownTarget);
}
