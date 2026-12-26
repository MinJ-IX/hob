import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { join, posix } from "node:path";
import { parseComputerPlace, type ComputerPlace } from "../../shared/computers.ts";
import { t } from "../../shared/i18n.ts";
import { DEFAULT_APP_ICON, appIconTint, isAppIconPreset, isAppIconTint } from "../../shared/app-icons.ts";
import type { AppAccess, AppConfigUpdateRequest, AppConfigUpdateResponse, AppConfigView, AppIcon, AppIconChoice, AppLogLine, AppPublishedRef, AppSourceRef, AppStats, AppStatus, AppSummary, AppsMode, AppsSettings, Approval, ApprovalOption, Iso, Place } from "../../shared/types.ts";
import {
  AppMissingConfigError,
  appSecretPrefix,
  applySecretChanges,
  buildAppConfigView,
  buildAppProcessEnv,
  computeAppConfigUpdate,
  manifestDir,
  missingAppConfig,
  missingConfigForSchema,
  redactSecrets,
  resolveAppRuntimeEnv,
} from "./app-env.ts";
import { expireAppEnvCardsForApp } from "./app-cards.ts";
import { appFile, findAppIcon, ICON_EXTS, iconVersion } from "./app-icon.ts";
import { APP_ID_RE } from "./app-manifest.ts";
import { AppStatsStore } from "./app-stats.ts";
import { assistantAppDataDir, assistantAppIconsDir } from "./config.ts";
import { userDb } from "./db.ts";
import type { PluginConfig, PluginConfigValue } from "./plugin-config.ts";
import { readSecrets, writeSecret } from "./secrets.ts";
import { pipeLines, sandboxFor, type SandboxChild } from "./sandbox/index.ts";
import { openOwnPort } from "./sandbox/public-address.ts";
import { relayServer } from "./sandbox/remote.ts";
import { ensureWorkDir, readInside } from "./sandbox/workspace.ts";
import { killProcessGroup, resolvePosixShell } from "./shell.ts";
import { checkApps, checkDisk } from "./quota.ts";
import type { HobRuntime } from "./runtime.ts";
import { deliverApprovalAnswer, resumeApprovalDelegation } from "./approval-answer.ts";
import type { ScriptTool } from "./script-tools.ts";

export { APP_ID_RE };
const LOG_LINES = 500;
const STOP_GRACE_MS = 3_000;
/**
 * 时间参数：测试里改小（见 AppHost.timing）。退避：第 1、2、3 次退出后分别等 2 秒、10 秒、60 秒再起；
 * 10 分钟内第 4 次退出就停下（即「重启 3 次都没起来」）；启动后 15 秒内没有响应就算起不来。
 */
export const APP_TIMING = { restartDelaysMs: [2_000, 10_000, 60_000], restartWindowMs: 10 * 60_000, maxExits: 4, readyMs: 15_000 };
const DEDUPE_MS = 10 * 60_000;
const HOURLY_CAP = 20;
const TOKEN_TTL_MS = 60_000;
const COOKIE_TTL_MS = 30 * 24 * 3600_000;
/** 填错访问密钥的限速：同一个 IP 对同一个应用，10 分钟内错 10 次就回 429。 */
export const KEY_WRONG_WINDOW_MS = 10 * 60_000;
export const KEY_WRONG_MAX = 10;

/** 谁能打开：给模型看的一句话（事件和工具返回共用同一种说法）。 */
const WHO_CAN_OPEN: Record<AppAccess, string> = { private: "只有登录 Hob 的用户能打开", key: "有访问密钥的人能打开", public: "任何拿到地址的人都能打开，不用登录" };

/** 应用的元数据和运行意图，存在 assistants/<id>/apps.json。运行时的进程和输出只在内存里。 */
export interface AppRecord {
  id: string;
  name: string;
  summary: string;
  assistantId: string;
  /** 启动它的会话：卡片、通知和出错事件都回到这里 */
  place?: Place;
  /** 运行目录；命令和静态文件都在这里。绝对路径，在用户的电脑上时写成「电脑 id:/路径」 */
  dir: string;
  command?: string;
  web: boolean;
  /** 谁能打开（带网页时才有意义） */
  access: AppAccess;
  /** 访问密钥（随机 24 字节的 base64url）：access 为 key 时用，换回别的档位时留着。不进 AppSummary、事件、工具返回和日志。 */
  key?: string;
  /** 用户或助手想让它跑着：Hob 重启后据此拉起，出错停下后为假 */
  running: boolean;
  status: AppStatus;
  since: Iso;
  /** 对话里启动它的那张卡片：第一次启动时落一张，之后不重复 */
  itemId?: string;
  /** Hob 重启后要不要自动拉起来。旧记录没写时读成 true；为假的在 Hob 重启后是「已停止」 */
  autostart: boolean;
  /** 用户或助手设过的图标；没设过时用应用自带的（见 app-icon.ts），再没有就是通用的「应用」预设 */
  icon?: AppIconChoice;
  /** 从市场安装时的来源与版本信息 */
  source?: AppSourceRef;
  /** 最近一次发布到市场的记录 */
  published?: AppPublishedRef;
  /** 非敏感配置项的值（敏感项存在 secrets.json 的 app:<id>:config:<key> 里） */
  config?: Record<string, PluginConfigValue>;
  /** 非敏感自定义环境变量（敏感自定义项存在 secrets.json 的 app:<id>:env:<key> 里） */
  env?: Record<string, string>;
  createdAt: Iso;
}

interface Proc {
  child?: SandboxChild;
  /** 本机的端口，网页从这里转过去 */
  port?: number;
  /** 程序自己监听的端口；在用户的电脑上时和 port 不是同一个 */
  listens?: number;
  /** 收回替它开的端口 */
  unforward?: () => void;
  /** 每起一次、停一次加一：起的过程里变了，说明又被停了或者重新起了，前一次作废 */
  turn: number;
  lines: AppLogLine[];
  /** 最近 10 分钟内的退出时间 */
  exits: number[];
  timer?: NodeJS.Timeout;
  revoke?: () => void;
}

/** Hob 端口上最近一次的请求来源：应用地址按它算，没有 apps.url 时不猜反代后面的地址。 */
export interface HobOrigin {
  proto: string;
  host: string;
  viaProxy: boolean;
  /** 反向代理子路径前缀（如 "/assistant-app"，不带末尾斜杠）；根路径部署时省略。 */
  prefix?: string;
}

/** 从反向代理的 X-Forwarded-Prefix 头提取合法的子路径前缀（如 "/assistant-app"），根路径或无效值返回 ""。 */
export function forwardedPrefix(header: string | null | undefined): string {
  const raw = header?.split(",")[0]?.trim() ?? "";
  if (!raw || !raw.startsWith("/")) return "";
  const trimmed = raw.replace(/\/+$/, "");
  if (!trimmed || trimmed.includes("..") || trimmed.includes("//") || !/^\/[A-Za-z0-9._~/-]*$/.test(trimmed)) return "";
  return trimmed;
}

/** Hob 取代理覆盖的外部主机。独立应用由 Host 分流，不能跟着 Hob 的域名走。 */
export function requestOrigin(request: Request, mode: "same" | "origin" = "same"): URL | undefined {
  const url = new URL(request.url);
  const forwarded = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  const protocol = forwarded === "https" || forwarded === "http" ? `${forwarded}:` : url.protocol;
  const external = mode === "same" ? request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() : undefined;
  const direct = request.headers.get("host") ?? (mode === "origin" ? url.host : undefined);
  for (const host of [external, direct]) {
    if (!host || !/^(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::\d{1,5})?$/i.test(host)) continue;
    const parsed = URL.parse(`${protocol}//${host}`);
    if (parsed) return parsed;
  }
  return undefined;
}

/** 准备好了、还没起的进程 */
interface Launch { port: number; listens: number; secrets: string[]; start(): SandboxChild; close(): void }

export interface AppAddress {
  url?: string;
  unavailable?: string;
}

export const killGroup = killProcessGroup;

/** 要整份读代码的（导出、发布）先核一下：代码在用户电脑上的，Hob 这边没有 */
export function assertCodeHere(rec: Pick<AppRecord, "dir">): void {
  const on = parseComputerPlace(rec.dir)?.computer;
  if (on) throw new Error(t("应用的代码在电脑 {id} 上，无法直接导出或发布。请先让助手把代码复制到 Hob，再从那一份启动。", { id: on }));
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const port = (probe.address() as AddressInfo).port;
      probe.close(() => resolve(port));
    });
  });
}

/** apps.json 里的图标：形状不对（手改坏了）当没设过，免得每次取摘要都报错。 */
function readIcon(raw: unknown): AppIconChoice | undefined {
  const icon = raw as Partial<AppIconChoice> | undefined;
  const by = icon?.by === "user" ? "user" : "assistant";
  if (icon?.kind === "preset" && isAppIconPreset(icon.name)) {
    return { kind: "preset", name: icon.name, color: isAppIconTint(icon.color) ? icon.color : "slate", by };
  }
  if (icon?.kind === "image" && typeof icon.path === "string" && icon.path) return { kind: "image", path: icon.path, ...(icon.upload ? { upload: true } : {}), by };
  return undefined;
}

/** 读一个助手的应用。老记录的 public 布尔值换成 access：true 记成 "public"，其余 "private"；下次保存就是新格式。 */
function readRecords(home: string, assistantId: string): AppRecord[] {
  try {
    const list = userDb(home).read<(Partial<AppRecord> & { public?: boolean })[]>(appsPath(assistantId), []);
    return list.map(({ public: open, icon: rawIcon, ...rec }) => ({
      ...rec,
      ...(readIcon(rawIcon) ? { icon: readIcon(rawIcon) } : {}),
      access: rec.access === "key" || rec.access === "public" || rec.access === "private" ? rec.access : open ? "public" : "private",
      // 旧记录没有 autostart：那时候所有在跑的应用都随 Hob 启动，照旧
      autostart: typeof rec.autostart === "boolean" ? rec.autostart : true,
    } as AppRecord));
  } catch (error) { console.error(`${assistantId} 的应用记录读不出来，跳过：`, error); return []; }
}

const appsPath = (assistantId: string): string => `assistants/${assistantId}/apps.json`;

export function newAppKey(): string {
  return randomBytes(24).toString("base64url");
}

/** 新起的 id 最多多长：域名一段最多 63 个字符，多用户时同一段里还有「--用户 id」。 */
const NEW_ID_MAX = 48;

/** 从 name 推出一个 id：只留小写字母和数字，其余换成连字符；推不出来（比如全是中文）就随机一个。 */
export function deriveAppId(name: string): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, NEW_ID_MAX).replace(/-+$/, "");
  return base && APP_ID_RE.test(base) ? base : `app-${randomBytes(3).toString("hex")}`;
}

/**
 * 应用的进程、记录和对外地址。进程用 bash -c 在应用目录里跑，带 PORT 和工具桥（HOB_TOOLS_URL，和定时检查脚本一样）。
 * 工具列表由 toolsFor 给：助手能用的那批，加上 $notify / $handoff。
 */
export class AppHost {
  private readonly records = new Map<string, AppRecord>();
  private readonly procs = new Map<string, Proc>();
  private readonly tokens = new Map<string, { appId: string; expires: number }>();
  private readonly sent = new Map<string, Map<string, number>>();
  private readonly hourly = new Map<string, { hour: number; count: number; noticed: boolean }>();
  /** 填错访问密钥的时间：「应用 id:IP」→ 最近 10 分钟内的时间 */
  private readonly wrongKeys = new Map<string, number[]>();
  private origin?: HobOrigin;
  /** 应用端口没能打开（被占用等）：原因写进地址和工具返回 */
  listenError?: string;
  /** Hob 端口；apps.port 不写时应用端口 = 它 + 1。startHob 启动时设置。 */
  hobPort: number;
  /** 访问和重启的按天数据（assistants/<id>/app-stats/），每分钟写一次 */
  readonly appStats: AppStatsStore;
  readonly timing = { ...APP_TIMING, restartDelaysMs: [...APP_TIMING.restartDelaysMs] };

  constructor(
    private readonly runtime: HobRuntime,
    private readonly toolsFor: (app: AppRecord) => Promise<ScriptTool[]>,
  ) {
    this.hobPort = runtime.config.port;
    this.appStats = new AppStatsStore(runtime.home, () => runtime.settings.settings.general.timezone);
    for (const assistant of runtime.store.assistants()) {
      for (const rec of readRecords(runtime.home, assistant.id)) this.records.set(rec.id, rec);
    }
    runtime.bus.subscribe((event) => { if (event.type === "computers") this.computersChanged(); });
  }

  /** 应用端口：false 表示不开。同源方式下应用走 Hob 自己的地址，不写就不开；Hob 端口为 0（临时端口）时应用也用临时端口。 */
  get appsPort(): number | false {
    const apps = this.runtime.config.apps;
    if (apps.port !== undefined) return apps.port;
    if (apps.sameOrigin) return false;
    return this.hobPort ? this.hobPort + 1 : 0;
  }

  get(id: string): AppRecord | undefined { return this.records.get(id); }

  /** 还在的助手的应用（归档了的不列）。 */
  list(assistantId?: string): AppRecord[] {
    return [...this.records.values()]
      .filter((rec) => (assistantId ? rec.assistantId === assistantId : this.runtime.store.assistant(rec.assistantId)))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /**
   * 这个助手能管的应用：show_app 不填参数时列的就是这一批，系统提示词的「## 应用」一节也用它。
   * 主助手能管全部助手的，其余助手只管自己的。
   */
  manageable(assistantId: string): AppRecord[] {
    const primary = !!this.runtime.store.assistant(assistantId)?.primary;
    return this.list().filter((rec) => rec.assistantId === assistantId || primary);
  }

  /** 新建记录时用：id 全局唯一（域名和路径都靠它分应用）。 */
  uniqueId(name: string): string {
    const base = deriveAppId(name);
    let id = base;
    for (let n = 2; this.records.has(id); n++) id = `${base.slice(0, NEW_ID_MAX - String(n).length - 1).replace(/-+$/, "")}-${n}`;
    return id;
  }

  /** 存下这个助手的应用，并通知界面。 */
  save(rec: AppRecord): void {
    this.records.set(rec.id, rec);
    this.persist(rec.assistantId);
    this.runtime.bus.emit({ type: "app", app: this.summary(rec) });
  }

  private persist(assistantId: string): void {
    userDb(this.runtime.home).write(appsPath(assistantId), this.list(assistantId));
  }

  summary(rec: AppRecord): AppSummary {
    const last = this.procs.get(rec.id)?.lines.at(-1);
    const address = this.address(rec);
    const place = parseComputerPlace(rec.dir), on = place && this.runtime.computers.list().find((item) => item.id === place.computer);
    const computer = place && { name: on?.name ?? place.computer, online: on?.online ?? false };
    const unavailable = computer && !computer.online && rec.running ? t("电脑「{name}」离线，恢复连接后会自动启动。", { name: computer.name }) : address.unavailable;
    const visitsToday = rec.web ? this.appStats.visitsToday(rec) : 0;
    const sources = this.runtime.plugins?.store?.sources.list();
    const resolveSourceName = (sourceId: string, saved?: string) => {
      if (sourceId === "official") return "Hob 官方";
      if (sourceId === "local") return t("本地安装");
      return sources?.find((s) => s.id === sourceId)?.name ?? (saved && saved !== "Hob 官方" ? saved : sourceId);
    };
    const source = rec.source ? { ...rec.source, sourceName: resolveSourceName(rec.source.sourceId, rec.source.sourceName) } : undefined;
    const published = rec.published ? { ...rec.published, sourceName: resolveSourceName(rec.published.sourceId, rec.published.sourceName) } : undefined;
    const { missing } = missingAppConfig(this.runtime.home, rec);
    return {
      id: rec.id,
      name: rec.name,
      summary: rec.summary,
      assistantId: rec.assistantId,
      status: rec.status,
      since: rec.since,
      ...(rec.place?.groupId || rec.place?.topicId ? { place: rec.place } : {}),
      autostart: rec.autostart,
      icon: this.iconOf(rec),
      ...(rec.web ? { web: { access: rec.access } } : {}),
      ...(rec.itemId ? { itemId: rec.itemId } : {}),
      ...(last ? { last } : {}),
      ...(rec.icon?.kind === "image" || rec.icon?.kind === "preset" ? {} : {}),
      ...(address.url ? { url: address.url } : {}),
      ...(unavailable ? { unavailable } : {}),
      ...(computer ? { computer } : {}),
      ...(visitsToday ? { visitsToday } : {}),
      ...(source ? { source } : {}),
      ...(published ? { published } : {}),
      ...(missing.length ? { missingConfig: missing } : {}),
    };
  }

  /** 打开一个应用时的数据：今天、7 天、30 天的访问，最近一次访问，14 天曲线，7 天重启次数。 */
  statsOf(rec: AppRecord): AppStats {
    return this.appStats.view(rec);
  }

  /** 转发一个请求给应用之后记一次（见 apps-serve 的 serveApp）。 */
  recordRequest(rec: AppRecord, hit: { page: boolean; visitor?: string; status: number }): void {
    this.appStats.hit(rec, hit);
  }

  /** 应用的对外地址（见 docs/architecture.md「应用从哪个地址提供」）。不能算出来时说明原因，不猜。 */
  address(rec: AppRecord): AppAddress {
    if (!rec.web) return {};
    const apps = this.runtime.config.apps;
    const base = this.hobBase();
    if (apps.sameOrigin) return { url: `${base}/apps/${rec.id}/` };
    if (apps.url) return { url: apps.url.includes("{app}") ? `${apps.url.replace("{app}", rec.id).replace(/\/$/, "")}/` : `${apps.url.replace(/\/$/, "")}/${rec.id}/` };
    if (this.listenError) return { unavailable: this.listenError };
    if (this.appsPort === false) return { unavailable: "应用端口关了（apps.port 为 false），启动配置里又没填 apps.url，应用没有对外地址。" };
    // 从 Tailscale 地址打开 Hob 时，应用由 Tailscale 暴露在 8443 端口
    const tsHost = this.runtime.tailscale.hostname;
    if (tsHost && this.origin?.proto === "https" && this.origin.host.toLowerCase() === tsHost.toLowerCase()) {
      if (this.runtime.tailscale.appsError) return { unavailable: this.runtime.tailscale.appsError };
      return { url: `https://${tsHost}:8443/${rec.id}/` };
    }
    if (this.origin?.viaProxy) {
      return { unavailable: "Hob 在 HTTPS 反代后面，但启动配置里没填 apps.url，这里不猜地址。请在 config.json 的 apps.url 里填应用的对外地址（设置 → 应用 有配法）。本机试用不受影响。" };
    }
    const hostname = (this.origin?.host ?? `127.0.0.1:${this.hobPort}`).replace(/:\d+$/, "");
    return { url: `${this.origin?.proto ?? "http"}://${hostname}:${this.appsPort}/${rec.id}/` };
  }

  /** Hob 自己的源（协议加主机名，不含路径），用于比对浏览器 Origin 头。 */
  hobOriginUrl(): string {
    return this.origin ? `${this.origin.proto}://${this.origin.host}` : `http://127.0.0.1:${this.hobPort}`;
  }

  /** Hob 自己的对外基地址（协议、主机名，以及反代子路径前缀），没有请求过就用本机地址。 */
  hobBase(): string {
    return `${this.hobOriginUrl()}${this.origin?.prefix ?? ""}`;
  }

  /** 设置 → 应用 要显示的东西：现在的方式、端口、对外地址、探测地址。只读，改在启动配置里改。 */
  settings(): AppsSettings {
    const apps = this.runtime.config.apps;
    const mode: AppsMode = apps.sameOrigin ? "same" : !apps.url ? "port" : apps.url.includes("{app}") ? "subdomain" : "domain";
    const port = this.appsPort;
    const first = this.list().find((rec) => rec.web);
    const address = first ? this.address(first) : undefined;
    return {
      mode,
      ...(port === false ? {} : { port }),
      ...(apps.url ? { template: apps.url } : {}),
      ...(address?.url ? { url: address.url } : {}),
      ...(address?.url ? { probe: new URL(".hob/ping", address.url).href } : {}),
      ...(address?.unavailable ? { unavailable: address.unavailable } : {}),
      ...(this.listenError ? { portError: this.listenError } : {}),
    };
  }

  /** 记下用户这次打开 Hob 用的协议、主机名与子路径前缀：有反代带的 X-Forwarded-* 头就用它们。 */
  recordOrigin(request: Request): void {
    const origin = requestOrigin(request);
    if (!origin) return;
    const viaProxy = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase() === "https";
    const prefix = forwardedPrefix(request.headers.get("x-forwarded-prefix"));
    this.origin = { proto: origin.protocol.slice(0, -1), host: origin.host, viaProxy, ...(prefix ? { prefix } : {}) };
  }

  get hobOrigin(): HobOrigin | undefined { return this.origin; }

  /** 检查 app.json 必填配置项是否已补齐，缺失时抛 AppMissingConfigError。 */
  assertReadyToStart(rec: AppRecord): void {
    const { missing, labels } = missingAppConfig(this.runtime.home, rec);
    if (missing.length > 0) throw new AppMissingConfigError(missing, labels);
  }

  /** 检查目标新版本 schema 下当前缺失或失效的配置项（供市场更新检测使用）。 */
  missingForUpdate(rec: AppRecord, nextSchema: PluginConfig | undefined) {
    return missingConfigForSchema(this.runtime.home, rec, nextSchema);
  }

  /** 返回 GET /api/apps/:id/config 视图（不含任何敏感明文）。 */
  configView(rec: AppRecord): AppConfigView {
    return buildAppConfigView(this.runtime.home, rec);
  }

  /** 原子保存声明配置与自定义环境变量；运行中默认重启并等待带网页应用就绪（不回滚已保存配置）。 */
  async saveConfig(
    rec: AppRecord,
    req: AppConfigUpdateRequest,
    options?: { allowMissingRequired?: boolean },
  ): Promise<AppConfigUpdateResponse> {
    const { nextConfig, nextEnv, secretChanges } = computeAppConfigUpdate(this.runtime.home, rec, req, options);
    applySecretChanges(this.runtime.home, secretChanges);

    if (Object.keys(nextConfig).length) rec.config = nextConfig;
    else delete rec.config;
    if (Object.keys(nextEnv).length) rec.env = nextEnv;
    else delete rec.env;

    const wasRunning = rec.running;
    this.save(rec);
    this.runtime.appUpdates?.refresh();

    if (wasRunning && req.restart !== false) {
      this.stop(rec);
      let restartError: string | undefined;
      try {
        const child = await this.run(rec);
        if (child && rec.web) {
          const up = await this.waitReady(rec.id, child);
          if (!up) {
            const tail = this.logs(rec.id).slice(-5).map((l) => l.text).join(" | ");
            restartError = this.redact(rec, `配置已保存，但重启后应用未就绪${tail ? `：${tail}` : ""}`);
          }
        }
      } catch (error) {
        restartError = this.redact(rec, error instanceof Error ? error.message : String(error));
      }
      return {
        app: this.summary(rec),
        config: this.configView(rec),
        restarted: !restartError,
        ...(restartError ? { restartError } : {}),
      };
    }

    return {
      app: this.summary(rec),
      config: this.configView(rec),
      restarted: false,
    };
  }

  /** 启动：先核对必填配置，记为运行中，建数据目录，带命令的起进程；返回进程（没有命令的静态网页、所在的电脑离线时返回 undefined）。 */
  async run(rec: AppRecord): Promise<SandboxChild | undefined> {
    const proc = this.proc(rec.id), { turn } = proc;
    await this.copyManifest(rec);
    // 问那台电脑的这一会儿又被停了
    if (proc.turn !== turn) return undefined;
    this.assertReadyToStart(rec);
    if (!parseComputerPlace(rec.dir)) ensureWorkDir(this.runtime.home, assistantAppDataDir(this.runtime.home, rec.assistantId, rec.id));
    const firstMarketStart = Boolean(rec.source && !rec.itemId);
    if (firstMarketStart) {
      rec.itemId = (await this.runtime.router.addItem(rec.assistantId, { kind: "app", appId: rec.id }, rec.place)).id;
    }
    rec.running = true;
    rec.status = "running";
    rec.since = new Date().toISOString();
    this.save(rec);
    const child = rec.command ? await this.spawn(rec) : undefined;
    if (firstMarketStart) {
      const address = this.address(rec);
      const where = rec.web
        ? (address.url ? `地址 ${address.url}` : `带网页（${address.unavailable ?? "地址未配置"}）`)
        : "在后台运行，没有网页";
      const eventText = `用户从市场安装了应用「${rec.name}」（${rec.id}，来自 ${rec.source?.sourceName ?? rec.source?.sourceId ?? "市场"} v${rec.source?.version ?? ""}）：${rec.summary}。${where}。`;
      try { await this.runtime.router.remember(rec.assistantId, eventText, rec.place); }
      catch { /* 还没配置模型时不阻塞应用启动 */ }
    }
    return child;
  }

  /** 停下：不再运行，目录和记录都留着。 */
  stop(rec: AppRecord): void {
    rec.running = false;
    rec.status = "stopped";
    rec.since = new Date().toISOString();
    this.save(rec);
    this.kill(rec.id);
  }

  /** 助手归档：它的应用全部停下（不再拉起来）。 */
  stopAssistant(assistantId: string): void {
    for (const rec of this.list(assistantId)) if (rec.running) this.stop(rec);
  }

  /** 删掉记录（目录里的文件留着，访问数据一起删掉）。 */
  remove(rec: AppRecord): void {
    this.kill(rec.id);
    this.procs.delete(rec.id);
    this.records.delete(rec.id);
    this.appStats.remove(rec);
    if (parseComputerPlace(rec.dir)) rmSync(manifestDir(this.runtime.home, rec), { recursive: true, force: true });
    // 用户上传的图标也跟着删掉（应用目录里的东西本来就不归 Hob 管）
    const icons = assistantAppIconsDir(this.runtime.home, rec.assistantId);
    for (const ext of ICON_EXTS) rmSync(join(icons, `${rec.id}.${ext}`), { force: true });
    // 清理这个应用在 secrets.json 里的全部敏感项（声明配置 + 自定义环境变量），但数据目录和代码目录保留
    const prefix = appSecretPrefix(rec.id);
    for (const key of Object.keys(readSecrets(this.runtime.home))) {
      if (key.startsWith(prefix)) writeSecret(this.runtime.home, key, "");
    }
    this.persist(rec.assistantId);
    expireAppEnvCardsForApp(this.runtime, rec.id);
    this.runtime.bus.emit({ type: "app_removed", id: rec.id });
  }

  /** 改谁能打开。换成 key 时还没有密钥就生成一个；换回别的档位密钥留着，再换回来发出去的链接照样能用。就地改：调用方手里的记录和保存的是同一个对象。 */
  setAccess(rec: AppRecord, access: AppAccess): void {
    rec.access = access;
    if (access === "key" && !rec.key) rec.key = newAppKey();
    this.save(rec);
  }

  /** 改要不要随 Hob 启动。只影响下次 Hob 启动时拉不拉它，现在在跑的照常跑。 */
  setAutostart(rec: AppRecord, on: boolean): void {
    rec.autostart = on;
    this.save(rec);
  }

  /**
   * 图标图片在磁盘上的位置：设过的图片（用户上传的，或者助手给的应用目录里的那张）优先，
   * 其次是带网页的应用自己带的（index.html、manifest、根目录的 favicon）。有后端的不去找它运行时的页面。
   */
  iconFile(rec: AppRecord): string | undefined {
    if (rec.icon?.kind === "image") return appFile(rec.icon.upload ? assistantAppIconsDir(this.runtime.home, rec.assistantId) : rec.dir, rec.icon.path);
    // 在用户电脑上的，图标在设的时候就存过来了，不去那边找
    if (rec.icon || parseComputerPlace(rec.dir)) return undefined;
    const manifestPath = join(rec.dir, "app.json");
    if (existsSync(manifestPath)) {
      try {
        const manifest = JSON.parse(readInside(this.runtime.home, manifestPath).toString()) as { icon?: unknown };
        if (typeof manifest?.icon === "string" && manifest.icon.trim()) {
          const declared = appFile(rec.dir, manifest.icon);
          if (declared) return declared;
        }
      } catch { /* 忽略损坏的 app.json，继续走默认查找 */ }
    }
    return rec.web && !rec.command ? findAppIcon(rec.dir, this.runtime.home) : undefined;
  }

  /** AppSummary.icon：设过的预设、设过的或应用自带的图片（Hob 自己的地址，版本跟着文件走），都没有时是通用的「应用」预设。 */
  iconOf(rec: AppRecord): AppIcon {
    if (rec.icon?.kind === "preset") return { kind: "preset", name: rec.icon.name, color: rec.icon.color };
    const file = this.iconFile(rec);
    if (file) {
      try { return { kind: "image", url: `/api/apps/${rec.id}/icon?v=${iconVersion(file)}` }; }
      catch { /* 刚好被删了：退回预设 */ }
    }
    return { kind: "preset", name: DEFAULT_APP_ICON, color: appIconTint(rec.id) };
  }

  /** 换图标：choice 为空是用默认（应用自带的图标，再没有就通用的「应用」预设）。换走的或没在用的上传图删掉。 */
  setIcon(rec: AppRecord, choice: AppIconChoice | undefined): void {
    const previous = rec.icon;
    if (choice) rec.icon = choice; else delete rec.icon;
    const kept = choice?.kind === "image" && choice.upload && choice.path === (previous?.kind === "image" ? previous.path : undefined);
    if (!kept && previous?.kind === "image" && previous.upload) rmSync(join(assistantAppIconsDir(this.runtime.home, rec.assistantId), previous.path), { force: true });
    this.save(rec);
  }

  /** 用户上传、或者助手交来的图片：存进应用数据（assistants/<id>/app-icons），不写进应用目录；同名的旧图删掉。 */
  saveIconImage(rec: AppRecord, data: Buffer, ext: string, by: "user" | "assistant" = "user"): void {
    const dir = assistantAppIconsDir(this.runtime.home, rec.assistantId);
    mkdirSync(dir, { recursive: true });
    const name = `${rec.id}.${ext}`;
    for (const other of ICON_EXTS) if (`${rec.id}.${other}` !== name) rmSync(join(dir, `${rec.id}.${other}`), { force: true });
    writeFileSync(join(dir, name), data);
    this.setIcon(rec, { kind: "image", path: name, upload: true, by });
  }

  /**
   * 群归档了（连它的话题一起）：在里面建的应用归回建它的那个助手的主对话，照常运行；
   * 之后的卡片和出错事件都去主对话。
   */
  leaveGroup(groupIds: string[]): void {
    const gone = new Set(groupIds);
    for (const rec of this.records.values()) {
      if (!rec.place?.groupId || !gone.has(rec.place.groupId)) continue;
      delete rec.place;
      this.save(rec);
    }
  }

  /** 访问密钥：key 档位下没有就生成一个；别的档位下有就给，没有就是空串（换到 key 时再生成）。只给登录的用户（GET /api/apps/:id/key）。 */
  keyOf(rec: AppRecord): string {
    if (!rec.key && rec.access === "key") { rec.key = newAppKey(); this.save(rec); }
    return rec.key ?? "";
  }

  /** 换一个访问密钥：旧链接和凭旧密钥进来的访客（cookie 里的 HMAC 对不上）全部失效。 */
  resetKey(rec: AppRecord): string {
    rec.key = newAppKey();
    this.save(rec);
    return rec.key;
  }

  /** 带密钥的链接：应用地址后面跟上 hob_key（地址里原来就有查询参数时跟在后面）；地址算不出来或没有密钥时没有。 */
  keyUrl(rec: AppRecord): string | undefined {
    const url = this.address(rec).url;
    if (!url || !rec.key) return undefined;
    return `${url}${url.includes("?") ? "&" : "?"}hob_key=${encodeURIComponent(rec.key)}`;
  }

  /** 访问密钥 cookie 的值：HMAC(cookieSecret, 应用 id + 密钥)，不带时间（有效期靠 cookie 的 Max-Age）；换了密钥就对不上。 */
  keyCookieValue(appId: string, key: string): string {
    return this.keySign(appId, key);
  }

  validKeyCookie(appId: string, key: string | undefined, value: string | undefined): boolean {
    if (!key || !value) return false;
    const given = Buffer.from(value, "utf8");
    const expected = Buffer.from(this.keySign(appId, key), "utf8");
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  private keySign(appId: string, key: string): string {
    return createHmac("sha256", this.runtime.config.cookieSecret).update(`app-key:${appId}:${key}`).digest("hex");
  }

  /** 同一个 IP 对同一个应用填错访问密钥的次数（10 分钟内）。 */
  private recentWrongKeys(appId: string, ip: string): number[] {
    const now = Date.now();
    const list = (this.wrongKeys.get(`${appId}:${ip}`) ?? []).filter((at) => now - at < KEY_WRONG_WINDOW_MS);
    if (list.length) this.wrongKeys.set(`${appId}:${ip}`, list);
    else this.wrongKeys.delete(`${appId}:${ip}`);
    return list;
  }

  /** 错的次数到了上限：再填先回 429，不比较。 */
  keyLocked(appId: string, ip: string): boolean {
    return this.recentWrongKeys(appId, ip).length >= KEY_WRONG_MAX;
  }

  noteWrongKey(appId: string, ip: string): void {
    const list = this.recentWrongKeys(appId, ip);
    list.push(Date.now());
    this.wrongKeys.set(`${appId}:${ip}`, list);
  }

  logs(id: string): AppLogLine[] {
    return this.procs.get(id)?.lines ?? [];
  }

  restarts(id: string): number {
    const rec = this.records.get(id);
    return rec ? this.appStats.restartsOf(rec) : 0;
  }

  port(id: string): number | undefined {
    return this.procs.get(id)?.port;
  }

  /** 程序自己监听的端口，在它运行的那台机器上 */
  listens(id: string): number | undefined {
    return this.procs.get(id)?.listens;
  }

  /** 进程还在跑（有子进程）。 */
  alive(id: string): boolean {
    return Boolean(this.procs.get(id)?.child);
  }

  /**
   * 启动 Hob 时把记着「运行中」的应用拉起来；起不来的按出错处理。
   * 不随 Hob 启动的（autostart 为假）记成「已停止」：不当成出错，也不发事件，用户要用时手动启动。
   */
  async resume(): Promise<void> {
    for (const rec of this.records.values()) {
      if (!rec.running) continue;
      if (!rec.autostart) {
        this.stop(rec);
        continue;
      }
      await this.bringUp(rec);
    }
  }

  /** 自动拉起来：缺了必填配置的停下，起不来的按出错处理。在用户电脑上、电脑离线的先等着，连上时由 computersChanged 再来。 */
  private async bringUp(rec: AppRecord): Promise<void> {
    try {
      await this.copyManifest(rec);
      if (!rec.running || this.records.get(rec.id) !== rec) return;
      const { missing } = missingAppConfig(this.runtime.home, rec);
      if (missing.length) {
        this.pushLog(rec, `没有自动启动：缺少必填配置项（${missing.join("、")}），请在应用页「环境变量」中补齐后启动。`, true);
        this.stop(rec);
        return;
      }
      if (rec.command) await this.spawn(rec);
    } catch (error) {
      // 起到一半电脑断开了，或者这时候又被停了：不是它起不来
      if (!rec.running || this.away(rec)) return;
      this.failed(rec, "没能启动", `原因：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 它在用户的一台电脑上、那台现在离线：返回电脑的 id */
  private away(rec: AppRecord): string | undefined {
    const place = parseComputerPlace(rec.dir);
    return place && !this.runtime.computers.hub.link(place.computer) ? place.computer : undefined;
  }

  /** 该跑着、但在等一台离线的电脑连回来：返回电脑的 id */
  waitingFor(rec: AppRecord): string | undefined {
    return rec.running ? this.away(rec) : undefined;
  }

  /** 接进来的电脑有变化：连上的把等着的应用起来，移除了的、不再让这个助手用的停下，界面上的在线状态跟着换。 */
  private computersChanged(): void {
    for (const rec of this.list()) {
      const place = parseComputerPlace(rec.dir);
      if (!place) continue;
      const usable = this.runtime.computers.usable(rec.assistantId).find((item) => item.id === place.computer);
      if (rec.running && !usable) {
        this.pushLog(rec, t("电脑 {id} 已移除，或不再允许这个助手使用，应用已停止。", { id: place.computer }), true);
        this.stop(rec);
        continue;
      }
      if (rec.running && usable?.online && !this.alive(rec.id)) void this.bringUp(rec);
      this.runtime.bus.emit({ type: "app", app: this.summary(rec) });
    }
  }

  /** 代码在用户电脑上的：把那边的 app.json 抄过来，配置项照它读（见 manifestDir） */
  private async copyManifest(rec: AppRecord): Promise<void> {
    const place = parseComputerPlace(rec.dir);
    if (!place || this.away(rec)) return;
    const link = this.runtime.computers.use(rec.assistantId, place.computer);
    const from = posix.join(place.path, "app.json"), to = manifestDir(this.runtime.home, rec);
    const text = (await link.stat(from)).kind === "file" ? await link.readFile(from, 1024 * 1024) : undefined;
    if (!text) { rmSync(to, { recursive: true, force: true }); return; }
    mkdirSync(to, { recursive: true });
    writeFileSync(join(to, "app.json"), text);
  }

  /** 等网页起来：任何 HTTP 响应都算；进程先退出就直接返回 false。 */
  async waitReady(id: string, child: SandboxChild): Promise<boolean> {
    const port = this.port(id);
    const deadline = Date.now() + this.timing.readyMs;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) return false;
      try {
        const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1_000) });
        await response.body?.cancel();
        return true;
      } catch { /* 还没监听 */ }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    return false;
  }

  /** 这个应用要注入环境变量的配置项与要脱敏的敏感值（声明配置 + 自定义环境变量，统一经 app-env 门禁过滤）。 */
  configEnvironment(rec: AppRecord): { env: Record<string, string>; secrets: string[] } {
    return resolveAppRuntimeEnv(this.runtime.home, rec);
  }

  /** 把敏感配置值从日志或报错文本里擦掉（最长优先）。 */
  redact(rec: AppRecord, text: string): string {
    const { secrets } = this.configEnvironment(rec);
    return redactSecrets(text, secrets);
  }

  /** 把一行输出记到内存日志里（同时擦掉敏感配置值）。 */
  pushLog(rec: AppRecord, text: string, err = false): void {
    this.push(this.proc(rec.id), this.redact(rec, text), err);
  }

  /** 清空内存日志（比如重新安装/测试时）或直接写标记错误状态。 */
  markFailed(rec: AppRecord, headline: string, detail: string): void {
    this.failed(rec, headline, detail);
  }

  /** 现在跑着几个，不算 except。 */
  runningCount(except?: string): number {
    return [...this.procs].filter(([id, proc]) => proc.child && id !== except).length;
  }

  /** 起进程。没有返回就是没有起：它所在的电脑离线，或者准备的时候又被停了、重新起了。 */
  async spawn(rec: AppRecord): Promise<SandboxChild | undefined> {
    checkApps(this.runtime.home, this.runningCount(rec.id));
    const place = parseComputerPlace(rec.dir);
    if (!place) checkDisk(this.runtime.home);
    const proc = this.proc(rec.id), turn = ++proc.turn;
    clearTimeout(proc.timer);
    proc.timer = undefined;
    proc.revoke?.();
    proc.revoke = undefined;
    if (this.away(rec)) return undefined;
    const credential = this.runtime.scriptTools.issue({ tools: () => this.toolsFor(this.records.get(rec.id) ?? rec) });
    const ready = await (place ? this.launchThere(rec, place, credential.token) : this.launchHere(rec, credential.token)).catch((error: unknown) => { credential.revoke(); throw error; });
    if (proc.turn !== turn) { credential.revoke(); ready.close(); return undefined; }
    proc.unforward?.();
    Object.assign(proc, { revoke: credential.revoke, unforward: ready.close, port: ready.port, listens: ready.listens });
    const redactLine = (text: string) => redactSecrets(text, ready.secrets);
    const child = proc.child = ready.start();
    pipeLines(child.stdout, (text) => this.push(proc, redactLine(text), false));
    pipeLines(child.stderr, (text) => this.push(proc, redactLine(text), true));
    child.on("error", (error) => { this.push(proc, redactLine(error.message), true); this.exited(rec.id, child, -1, null); });
    child.on("exit", (code, signal) => this.exited(rec.id, child, code, signal));
    return child;
  }

  /** 在 Hob 这边（几个人共用时是这个用户的容器里）起：本机开着同号的端口 */
  private async launchHere(rec: AppRecord, token: string): Promise<Launch> {
    const { scriptTools, home } = this.runtime, sandbox = sandboxFor(home), port = await freePort();
    await scriptTools.start();
    await sandbox.forward(port);
    const dataDir = assistantAppDataDir(home, rec.assistantId, rec.id);
    ensureWorkDir(home, dataDir);
    const { env, secrets } = buildAppProcessEnv(this.runtime, rec, { mode: "run", dataDir, port, toolsToken: token });
    return {
      port, listens: port, secrets,
      start: () => sandbox.spawn(resolvePosixShell({ env }), ["-c", rec.command!], { cwd: rec.dir, env, detached: true }),
      close: () => sandbox.unforward(port),
    };
  }

  /** 在用户的电脑上起：那边听它自己的一个端口，本机另开一个接过去，别处照样当本机的应用打开 */
  private async launchThere(rec: AppRecord, { computer, path }: ComputerPlace, token: string): Promise<Launch> {
    const { scriptTools, home } = this.runtime, link = this.runtime.computers.use(rec.assistantId, computer, true);
    const tools = await scriptTools.environmentOn(link, token), listens = await link.freePort();
    const server = relayServer(() => link.connect(listens));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    server.unref();
    const { port } = server.address() as AddressInfo, release = openOwnPort(home, port);
    const { env, secrets } = this.configEnvironment(rec);
    return {
      port, listens, secrets,
      start: () => link.spawn("bash", ["-c", rec.command!], { cwd: path, env: { ...env, ...tools, PORT: String(listens) }, detached: true, service: true, data: rec.id }),
      close: () => { release(); server.close(); },
    };
  }

  private proc(id: string): Proc {
    let proc = this.procs.get(id);
    if (!proc) {
      proc = { lines: [], exits: [], turn: 0 };
      this.procs.set(id, proc);
    }
    return proc;
  }

  private push(proc: Proc, text: string, err: boolean): void {
    proc.lines.push({ at: new Date().toISOString(), text, ...(err ? { err: true as const } : {}) });
    if (proc.lines.length > LOG_LINES) proc.lines.splice(0, proc.lines.length - LOG_LINES);
  }

  private exited(id: string, child: SandboxChild, code: number | null, signal: NodeJS.Signals | null): void {
    const proc = this.procs.get(id);
    // 停过或已经换了新进程的，这次退出不算数
    if (!proc || proc.child !== child) return;
    proc.child = undefined;
    proc.revoke?.();
    proc.revoke = undefined;
    this.push(proc, t("进程退出了（{code}）", { code: code ?? signal ?? "未知" }), true);
    const rec = this.records.get(id);
    if (!rec?.running) return;
    // 电脑断开了，不是程序自己退出的：不算进退出次数。随 Hob 启动的连回来接着跑，不随的和 Hob 重启一样停下
    if (child.lost) {
      if (rec.autostart) void this.bringUp(rec); else this.stop(rec);
      return;
    }
    const now = Date.now();
    proc.exits = [...proc.exits.filter((at) => now - at < this.timing.restartWindowMs), now];
    if (proc.exits.length >= this.timing.maxExits) {
      // -1 是 spawn 本身出错（没有 exit 事件），不是进程退出
      const last = code !== null && code >= 0 ? `退出码 ${code}` : (signal ?? "没能启动");
      this.failed(rec, "退出了，10 分钟内重启 3 次都没起来", `最后一次${last}，最后 20 行输出：\n${proc.lines.slice(-20).map((line) => line.text).join("\n") || "（没有输出）"}`);
      return;
    }
    this.appStats.restart(rec);
    proc.timer = setTimeout(() => {
      proc.timer = undefined;
      const current = this.records.get(id);
      if (current?.running && !proc.child) void this.bringUp(current);
    }, this.timing.restartDelaysMs[Math.min(proc.exits.length, this.timing.restartDelaysMs.length) - 1]!);
  }

  /** 停在出错：记录改成出错，并把这件事（headline 说发生了什么，detail 说最后一次的情况）送给应用所在的会话。 */
  private failed(rec: AppRecord, headline: string, detail: string): void {
    this.kill(rec.id);
    const current = this.records.get(rec.id) ?? rec;
    current.running = false;
    current.status = "failed";
    current.since = new Date().toISOString();
    this.save(current);
    const safeDetail = this.redact(current, detail);
    const text = `应用「${rec.name}」（${rec.id}）${headline}，现在停着。${safeDetail}`;
    this.runtime.router.event(rec.assistantId, text, undefined, rec.place).catch((error: unknown) => console.error("应用出错事件没送到：", error));
  }

  private kill(id: string): void {
    const proc = this.procs.get(id);
    if (!proc) return;
    this.release(proc);
    const child = proc.child;
    proc.child = undefined;
    if (!child) return;
    killGroup(child, "SIGTERM");
    const timer = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) killGroup(child, "SIGKILL"); }, STOP_GRACE_MS);
    timer.unref();
  }

  /** 不再跑了：令牌作废、端口收回，正在准备的那次也不算了 */
  private release(proc: Proc): void {
    proc.turn += 1;
    clearTimeout(proc.timer);
    proc.revoke?.();
    proc.unforward?.();
    proc.timer = proc.revoke = proc.unforward = undefined;
  }

  /** Hob 关机：杀掉所有应用进程，但记录里的「运行中」留着，下次启动再拉起；访问数据最后写一次。 */
  async close(): Promise<void> {
    const waits: Promise<void>[] = [];
    for (const proc of this.procs.values()) {
      this.release(proc);
      const child = proc.child;
      proc.child = undefined;
      if (!child) continue;
      waits.push(new Promise<void>((resolve) => {
        const timer = setTimeout(() => { killGroup(child, "SIGKILL"); resolve(); }, STOP_GRACE_MS);
        child.once("exit", () => { clearTimeout(timer); resolve(); });
        killGroup(child, "SIGTERM");
      }));
    }
    await Promise.all(waits);
    this.appStats.close();
  }

  /** 应用对外发的话：同一句 10 分钟内只送一次，每小时最多 20 条。 */
  relay(id: string, text: string, handoff: boolean): { ok: true; dropped?: "duplicate" | "hourly" | "stopped" } {
    const rec = this.records.get(id);
    if (!rec?.running) return { ok: true, dropped: "stopped" };
    const safeText = this.redact(rec, text);
    const now = Date.now();
    const seen = this.sent.get(id) ?? new Map<string, number>();
    this.sent.set(id, seen);
    for (const [key, at] of seen) if (now - at >= DEDUPE_MS) seen.delete(key);
    if (seen.has(safeText)) return { ok: true, dropped: "duplicate" };
    seen.set(safeText, now);
    const hour = Math.floor(now / 3_600_000);
    let bucket = this.hourly.get(id);
    if (!bucket || bucket.hour !== hour) this.hourly.set(id, (bucket = { hour, count: 0, noticed: false }));
    bucket.count++;
    if (bucket.count > HOURLY_CAP) {
      if (!bucket.noticed) {
        bucket.noticed = true;
        void this.runtime.router.addItem(rec.assistantId, { kind: "note", icon: "info", text: t("应用「{name}」这一小时发的消息太多，后面的没有转发", { name: rec.name }) }, rec.place);
      }
      return { ok: true, dropped: "hourly" };
    }
    if (handoff) {
      this.runtime.router.event(rec.assistantId, `应用「${rec.name}」交来：${safeText}`, undefined, rec.place).catch((error: unknown) => console.error("应用交接没送到：", error));
    } else {
      void this.runtime.router.addItem(rec.assistantId, { kind: "assistant", text: t("应用「{name}」：{text}", { name: rec.name, text: safeText }) }, rec.place);
    }
    return { ok: true };
  }

  /** 一次性的登录令牌：默认 60 秒、只能用一次、绑定应用。 */
  issueToken(appId: string, ttlMs = TOKEN_TTL_MS): string {
    const now = Date.now();
    for (const [key, entry] of this.tokens) if (entry.expires <= now) this.tokens.delete(key);
    const token = randomBytes(24).toString("hex");
    this.tokens.set(token, { appId, expires: now + ttlMs });
    return token;
  }

  /** 给助手自己在云桌面里打开看的地址：桌面的浏览器没有登录 Hob，带一个一次性的登录令牌。不用登录的、没有单独地址的不需要 */
  assistantUrl(rec: AppRecord): string | undefined {
    const { url } = this.address(rec), desktop = this.runtime.desktop.view();
    if (!url || rec.access === "public" || this.runtime.config.apps.sameOrigin || !desktop.enabled || !desktop.url || !desktop.tokenConfigured) return undefined;
    const target = new URL(".hob/auth", url);
    target.searchParams.set("t", this.issueToken(rec.id, 10 * 60_000));
    target.searchParams.set("next", url);
    return target.href;
  }

  consumeToken(appId: string, token: string): boolean {
    const entry = this.tokens.get(token);
    this.tokens.delete(token);
    return Boolean(entry) && entry!.appId === appId && entry!.expires > Date.now();
  }

  /** 应用源上的登录 cookie：签名加过期时间，绑定应用 id，不用存服务端状态。 */
  appCookieValue(appId: string): string {
    const expires = Date.now() + COOKIE_TTL_MS;
    return `${expires}.${this.sign(appId, expires)}`;
  }

  validAppCookie(appId: string, value: string | undefined): boolean {
    if (!value) return false;
    const dot = value.indexOf(".");
    if (dot <= 0) return false;
    const expires = Number(value.slice(0, dot));
    if (!(expires > Date.now())) return false;
    const given = Buffer.from(value.slice(dot + 1), "utf8");
    const expected = Buffer.from(this.sign(appId, expires), "utf8");
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  private sign(appId: string, expires: number): string {
    return createHmac("sha256", this.runtime.config.cookieSecret).update(`app:${appId}:${expires}`).digest("hex");
  }

  /**
   * 谁能打开的确认卡的答复：A 照卡上写的改（没写 access 是公开），B 先不改；答完卡片关掉。
   * 答完把「用户选了什么、Hob 实际把访问方式改成了什么、带密钥的链接去哪拿」当作回答交给提卡的助手，叫醒它接着做。
   * 密钥本身不进这条事件（和工具返回、卡片一样，只说在应用页复制）。
   */
  async answerAccess(approval: Approval, key: ApprovalOption["key"] | undefined): Promise<{ status: number; body: Record<string, unknown> }> {
    if (key !== "A" && key !== "B") return { status: 400, body: { error: "没有这个选项" } };
    const id = approval.app!.id;
    const wanted = approval.app!.access ?? "public";
    const rec = this.records.get(id);
    const label = approval.options.find((option) => option.key === key)?.label ?? "";
    const head = `用户选择了 ${key}：${label}（确认卡「${approval.title}」）`;
    const answered: Approval = { ...approval, status: "answered", chosen: key, answeredAt: new Date().toISOString() };
    this.runtime.store.saveApproval(answered);
    if (answered.groupId) this.runtime.groups.publish(answered.groupId);
    const delegationId = resumeApprovalDelegation(this.runtime, approval);
    this.runtime.bus.emit({ type: "approval", approval: answered });

    // 应用已经被删了：访问方式没得改，但用户答了这一下要交代清楚
    if (!rec) {
      const reply = [head, `Hob 没有改：应用「${id}」已经不在了（可能已被删除）。`].join("\n");
      await deliverApprovalAnswer(this.runtime, approval, answered, reply, delegationId ? { delegationId } : {});
      return { status: 404, body: { error: "应用已删除" } };
    }

    let reply: string;
    if (key === "A") {
      this.setAccess(rec, wanted);
      const address = this.address(rec).url;
      reply = wanted === "public"
        ? [
            head,
            `Hob 已把应用「${rec.name}」（${rec.id}）改成任何拿到地址的人都能打开，不用登录。`,
            ...(address ? [`地址：${address}`] : []),
          ].join("\n")
        : [
            head,
            `Hob 已把应用「${rec.name}」（${rec.id}）改成有访问密钥的人能打开，访问密钥已经生成。`,
            "带密钥的链接在 Hob 的应用页复制，发给要用的人；没有链接里的密钥打不开，应用里不要放不想给他们看的东西。",
            ...(address ? [`不带密钥的应用地址：${address}（打开要登录 Hob）`] : []),
          ].join("\n");
    } else {
      reply = [head, `应用「${rec.name}」（${rec.id}）的访问方式没有改，还是${WHO_CAN_OPEN[rec.access]}。`].join("\n");
    }
    await deliverApprovalAnswer(this.runtime, approval, answered, reply, delegationId ? { delegationId } : {});
    return { status: 200, body: { ok: true } };
  }
}
