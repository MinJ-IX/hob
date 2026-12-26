import { WebSocket } from "ws";
import type { DesktopScreen, Place } from "../../shared/types.ts";
import { sanitizeDesktopScreenProxyInfo, toRemoteDesktopProxyMeta } from "./desktop-proxy.ts";
import { desktopScreenUsers, redactDesktopOutput } from "./desktop-tools.ts";
import { placeOf } from "./place.ts";
import type { HobRuntime } from "./runtime.ts";

const FAILED_ALERT_DEDUPE_MS = 10 * 60_000;
const FAILED_TAIL_MAX_CHARS = 2000;

interface DesktopAppFailedEvent {
  id: string;
  name?: string;
  screenId: string;
  lastExitCode?: number | null;
  lastError?: string | null;
  tail?: string | string[] | null;
}

/** 监听 desktopd 的屏幕快照与桌面应用事件，连接中断时清空并退避重连。 */
export class DesktopEvents {
  private socket?: WebSocket;
  private timer?: NodeJS.Timeout;
  private healthAbort?: AbortController;
  private generation = 0;
  private delay = 1000;
  private readonly failedAlertAt = new Map<string, number>();
  screens: DesktopScreen[] = [];
  /** 当刻有没有连着 desktopd：没连上时分不清「屏幕都休眠」和「连不上」，右栏据此收起云桌面 */
  private open = false;
  constructor(private runtime: HobRuntime, private readonly failedAlertDedupeMs = FAILED_ALERT_DEDUPE_MS) {
    // 登录卡或浏览器交接卡出现或答完，屏幕的使用者跟着变
    runtime.bus.subscribe((event) => { if (event.type === "approval" && (event.approval.login || event.approval.browserHandoff)) this.emit(); });
  }

  restart() {
    this.stop();
    this.delay = 1000;
    // 有屏幕要一直开着的，Hob 起来时就把桌面叫起来。只在这时叫一次：之后停了多半是管理员停的，或者硬盘快满了
    this.connect(this.generation, !this.runtime.desktopScreens.keepsRunning());
  }

  /** 桌面刚被叫起来：不等下一次重连，现在就去看 */
  nudge() {
    if (this.open || this.socket || !this.timer) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.delay = 1000;
    this.connect(this.generation);
  }

  stop() {
    this.generation++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.healthAbort?.abort();
    this.healthAbort = undefined;
    this.socket?.terminate();
    this.socket = undefined;
    this.open = false;
    this.runtime.desktopScreens.resetHealth();
    this.publish([]);
  }

  emit() {
    // 推送屏幕状态是旁路：某个助手的资料读不出来（比如 profile.json 坏了）时记日志，不连带打断调用方（关机、连接、审批事件）
    try {
      const maxScreens = this.runtime.desktopScreens.maxScreens();
      const capabilities = this.runtime.desktopScreens.capabilities();
      this.runtime.bus.emit({
        type: "desktop-screens",
        screens: this.screens,
        catalog: this.runtime.desktopScreens.catalog(),
        users: desktopScreenUsers(this.runtime),
        connected: this.reachable,
        ...(maxScreens !== undefined ? { maxScreens } : {}),
        ...(capabilities !== undefined ? { capabilities } : {}),
        ...this.runtime.desktopScreens.desktopVersionState(),
      });
    } catch (error) {
      console.error(`云桌面屏幕状态推送失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  get connected() { return this.open; }
  /** 给界面看的：闲置停掉的桌面点开就会启动，和休眠一样，不是断开 */
  get reachable() { return this.open || this.runtime.desktop.wakes; }

  private publish(screens: DesktopScreen[]) {
    this.screens = screens.map((screen) => {
      if (!screen || typeof screen !== "object" || screen.proxy === undefined) return screen;
      try {
        const safeProxy = toRemoteDesktopProxyMeta(sanitizeDesktopScreenProxyInfo(screen.proxy));
        return { ...screen, proxy: safeProxy };
      } catch {
        const { proxy: _drop, ...rest } = screen;
        return rest;
      }
    });
    this.emit();
  }

  private async syncHealth(generation: number) {
    this.healthAbort?.abort();
    const controller = new AbortController();
    this.healthAbort = controller;
    try {
      const health = await this.runtime.desktopScreens.refreshHealth(
        AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
      );
      if (generation !== this.generation || !this.open) return;
      this.emit();
      await this.runtime.desktopScreens.reconcile(health.screens);
    } catch {
      /* 健康检查失败时保留当前连接，重连或显式探测时再同步 */
    } finally {
      if (this.healthAbort === controller) this.healthAbort = undefined;
    }
  }

  private connect(generation: number, watch = true) {
    let connection: { url: string; token: string };
    try { connection = this.runtime.desktop.connection({ watch }); } catch { this.retry(generation); return; }
    const url = new URL("/api/events", connection.url);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(url, { headers: { Authorization: `Bearer ${connection.token}` }, maxPayload: 4 * 1024 * 1024 });
    this.socket = socket;
    socket.on("open", () => {
      if (generation !== this.generation) return;
      this.open = true;
      void this.syncHealth(generation);
    });
    socket.on("message", (data) => {
      if (generation !== this.generation) return;
      try {
        const value = JSON.parse(data.toString()) as {
          type?: string;
          screens?: DesktopScreen[];
          app?: DesktopAppFailedEvent;
        };
        if (value.type === "screens" && Array.isArray(value.screens)) {
          this.delay = 1000;
          this.publish(value.screens);
        } else if (value.type === "desktop-app-failed" && value.app && typeof value.app === "object") {
          this.handleAppFailed(value.app);
        }
      } catch { /* 忽略无效事件，保留上次快照 */ }
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      if (generation !== this.generation) return;
      this.healthAbort?.abort();
      this.healthAbort = undefined;
      this.socket = undefined;
      this.open = false;
      this.runtime.desktopScreens.resetHealth();
      this.publish([]);
      this.retry(generation);
    });
  }

  private handleAppFailed(app: DesktopAppFailedEvent) {
    const id = typeof app.id === "string" ? app.id.trim() : "";
    const screenId = typeof app.screenId === "string" ? app.screenId.trim() : "";
    if (!id || !screenId) return;

    const meta = this.runtime.desktopScreens.resolve(screenId);
    if (!meta) return;
    if (!this.runtime.store.assistant(meta.assistantId)) return;

    const dedupeKey = `${screenId}\0${id}`;
    const now = Date.now();
    for (const [key, at] of this.failedAlertAt) {
      if (now - at >= this.failedAlertDedupeMs) this.failedAlertAt.delete(key);
    }
    const prev = this.failedAlertAt.get(dedupeKey);
    if (prev !== undefined && now - prev < this.failedAlertDedupeMs) return;
    this.failedAlertAt.set(dedupeKey, now);

    let place: Place | undefined;
    if (meta.owner?.kind === "session") {
      place = meta.owner.place;
    } else if (meta.owner?.kind === "job") {
      const job = this.runtime.store.job(meta.owner.jobId);
      if (job) place = placeOf(job);
    }

    const name = typeof app.name === "string" && app.name.trim() ? app.name.trim() : id;
    const screenLabel = meta.name ? `「${meta.name}」（${meta.id}）` : meta.id;
    const exitPart = app.lastExitCode !== undefined && app.lastExitCode !== null
      ? `退出码 ${app.lastExitCode}`
      : "退出码未知";
    const errorPart = typeof app.lastError === "string" && app.lastError.trim()
      ? app.lastError.trim()
      : "连续异常退出";
    const rawTail = typeof app.tail === "string"
      ? app.tail.trim()
      : Array.isArray(app.tail)
        ? app.tail.filter((line): line is string => typeof line === "string").join("\n").trim()
        : "";
    const truncatedTail = rawTail.length > FAILED_TAIL_MAX_CHARS ? rawTail.slice(-FAILED_TAIL_MAX_CHARS) : rawTail;
    const text = redactDesktopOutput(
      this.runtime,
      screenId,
      [
        `云桌面常驻应用「${name}」（${id}，屏幕 ${screenLabel}）已熔断停止：${errorPart}（${exitPart}）。`,
        truncatedTail ? `最近输出：\n${truncatedTail}` : "最近输出：（无输出）",
        `可用 desktop_app 查看日志（action="logs", id="${id}"）或排查后重启（action="restart", id="${id}"）。`,
      ].join("\n"),
    );
    void this.runtime.router.event(meta.assistantId, text, undefined, place).catch((error) => {
      console.error("云桌面应用熔断告警投递失败：", error);
    });
  }

  private retry(generation: number) {
    if (generation !== this.generation) return;
    this.timer = setTimeout(() => this.connect(generation), this.delay);
    this.timer.unref();
    this.delay = Math.min(this.delay * 2, 30_000);
  }
}
