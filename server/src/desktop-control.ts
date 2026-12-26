import { WebSocket, WebSocketServer } from "ws";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { relay } from "./desktop.ts";
import type { HobRuntime } from "./runtime.ts";
import { sessionToken, validCookie } from "./auth/cookie.ts";

const CLIENT = /^[a-f0-9-]{36}$/;
// 云桌面已启动的屏幕升级是毫秒级的。浏览器对同一 host:port 的 WebSocket 握手排队，这里挂着就会挡住 /api/events/ws，
// 所以从连上游到把连接交给浏览器，总共给这么久。不用 ws 的 handshakeTimeout：那是空闲超时，上游慢慢滴数据就永远不到。
export const VNC_HANDSHAKE_TIMEOUT_MS = 5_000;

export class DesktopControl {
  private screens = new Map<string, { owner: string | null; connections: Map<string, number>; timer?: NodeJS.Timeout }>();
  constructor(private runtime: HobRuntime) {}
  private screen(id: string) {
    let screen = this.screens.get(id);
    if (!screen) { screen = { owner: null, connections: new Map() }; this.screens.set(id, screen); }
    return screen;
  }
  state(client: string, id = "hob") {
    const screen = this.screens.get(id);
    return { taken: Boolean(screen && screen.owner !== null), mine: Boolean(screen && screen.owner !== null && screen.owner === client) };
  }
  private emit(id: string) { this.runtime.bus.emit({ type: "desktop-control", screen: id, taken: Boolean(this.screens.get(id)?.owner) }); }
  take(client: string, id = "hob") {
    const screen = this.screen(id);
    if (!CLIENT.test(client) || !screen.connections.has(client)) throw new Error("请先打开云桌面。");
    if (screen.owner && screen.owner !== client) throw new Error("另一位用户正在操作云桌面。");
    screen.owner = client;
    if (screen.timer) clearTimeout(screen.timer);
    screen.timer = undefined;
    this.emit(id);
  }
  release(client: string, id = "hob") {
    const screen = this.screens.get(id);
    if (!screen || screen.owner !== client) throw new Error("当前设备没有接管云桌面。");
    screen.owner = null;
    if (screen.timer) clearTimeout(screen.timer);
    screen.timer = undefined;
    if (!screen.connections.size) this.screens.delete(id);
    this.emit(id);
  }
  connected(client: string, id = "hob") {
    const screen = this.screen(id);
    screen.connections.set(client, (screen.connections.get(client) ?? 0) + 1);
    if (screen.owner === client && screen.timer) { clearTimeout(screen.timer); screen.timer = undefined; }
  }
  disconnected(client: string, id = "hob") {
    const screen = this.screens.get(id);
    if (!screen) return;
    const count = (screen.connections.get(client) ?? 1) - 1;
    if (count > 0) screen.connections.set(client, count);
    else {
      screen.connections.delete(client);
      if (screen.owner === client) {
        screen.timer = setTimeout(() => {
          const current = this.screens.get(id);
          if (current === screen && screen.owner === client && !screen.connections.has(client)) {
            screen.owner = null;
            screen.timer = undefined;
            if (!screen.connections.size) this.screens.delete(id);
            this.emit(id);
          }
        }, 60_000);
        screen.timer.unref();
      } else if (screen.owner === null && !screen.connections.size && !screen.timer) {
        this.screens.delete(id);
      }
    }
  }
  /** 删屏或归档助手时立刻清掉该屏幕的接管锁、连接计数与延迟释放定时器。 */
  clearScreen(id: string) {
    const screen = this.screens.get(id);
    if (!screen) return;
    const wasTaken = screen.owner !== null;
    if (screen.timer) clearTimeout(screen.timer);
    this.screens.delete(id);
    if (wasTaken) this.runtime.bus.emit({ type: "desktop-control", screen: id, taken: false });
  }
  get taken() { return Boolean(this.screens.get("hob")?.owner); }
  dispose() { for (const screen of this.screens.values()) if (screen.timer) clearTimeout(screen.timer); this.screens.clear(); }
}

// RFB 3.8: version, security type and ClientInit, then length-delimited client messages.
// Parse the stream rather than trusting WebSocket frame boundaries so view-only cannot inject input.
export class RfbClientFilter {
  private data = Buffer.alloc(0);
  private phase = 0;
  constructor(private allowed: () => boolean) {}
  push(input: Buffer): Buffer[] {
    this.data = Buffer.concat([this.data, input]);
    if (this.data.length > 1_048_576) throw new Error("RFB 消息过大");
    const output: Buffer[] = [];
    while (this.data.length) {
      let size: number;
      let isInput = false;
      if (this.phase === 0) {
        size = 12;
        if (this.data.length < size) break;
        if (this.data.subarray(0, 12).toString() !== "RFB 003.008\n") throw new Error("不支持的 RFB 协议");
      } else if (this.phase === 1 || this.phase === 2) {
        size = 1;
        if (this.phase === 1 && this.data[0] !== 1) throw new Error("不支持的 RFB 认证方式");
      } else {
        const type = this.data[0];
        switch (type) {
          case 0: size = 20; break;
          case 2: if (this.data.length < 4) return output; size = 4 + this.data.readUInt16BE(2) * 4; break;
          case 3: size = 10; break;
          case 4: size = 8; isInput = true; break;
          case 5: if (this.data.length < 2) return output; size = (this.data[1] & 0x80) ? 7 : 6; isInput = true; break;
          case 6: if (this.data.length < 8) return output; size = 8 + Math.abs(this.data.readInt32BE(4)); isInput = true; break;
          case 150: size = 10; break;
          case 248: if (this.data.length < 9) return output; size = 9 + this.data[8]; break;
          case 251: if (this.data.length < 8) return output; size = 8 + this.data[6] * 16; isInput = true; break;
          case 255: size = 12; isInput = true; break;
          default: throw new Error(`不支持的 RFB 消息 ${type}`);
        }
      }
      if (size > 1_048_576) throw new Error("RFB 消息过大");
      if (this.data.length < size) break;
      const message = this.data.subarray(0, size);
      this.data = this.data.subarray(size);
      if (this.phase < 3) this.phase++;
      if (!isInput || this.allowed()) output.push(message);
    }
    return output;
  }
}

export function createDesktopUpgrade(runtime: HobRuntime, options?: { handshakeTimeoutMs?: number; heartbeatMs?: number }): { handle: (req: IncomingMessage, socket: Duplex, head: Buffer) => void; close: () => void } {
  const handshakeTimeoutMs = options?.handshakeTimeoutMs ?? VNC_HANDSHAKE_TIMEOUT_MS;
  const heartbeatMs = options?.heartbeatMs ?? 25_000;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1_048_576 });
  const handle = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const pendingError = () => undefined;
    socket.on("error", pendingError);
    const reject = (status: string) => { socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`); socket.destroy(); };
    const requestUrl = new URL(req.url ?? "/", "http://localhost");
    const token = sessionToken(req.headers.cookie, req.headers.authorization);
    if (!validCookie(runtime.config, token)) return reject("401 Unauthorized");
    const origin = req.headers.origin;
    const forwardedHeader = req.headers["x-forwarded-host"];
    const forwardedHost = (Array.isArray(forwardedHeader) ? forwardedHeader[0] : forwardedHeader)?.split(",")[0].trim();
    try { if (origin && ![req.headers.host, forwardedHost].includes(new URL(origin).host)) return reject("403 Forbidden"); }
    catch { return reject("403 Forbidden"); }
    const client = requestUrl.searchParams.get("client") ?? "";
    const screen = requestUrl.searchParams.get("screen") ?? "";
    // 右栏预览：带标记只推画面，desktopd 不把它算作观看者；不带标记照旧算在看。
    const preview = requestUrl.searchParams.get("preview") === "1";
    if (!CLIENT.test(client) || !/^[a-z0-9-]{1,64}$/.test(screen)) return reject("400 Bad Request");
    if (!runtime.desktopScreens.resolve(screen)) return reject("404 Not Found");
    let connection: { url: string; token: string };
    try { connection = runtime.desktop.connection(); } catch { return reject("503 Service Unavailable"); }
    const target = new URL(`/vnc/${screen}`, connection.url);
    target.protocol = target.protocol === "https:" ? "wss:" : "ws:";
    if (preview) target.searchParams.set("preview", "1");
    const upstream = new WebSocket(target, { headers: { Authorization: `Bearer ${connection.token}` }, perMessageDeflate: false });
    let settled = false;
    let upgraded = false;
    const failed = () => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      upstream.terminate();
      reject("502 Bad Gateway");
    };
    const deadline = setTimeout(failed, handshakeTimeoutMs);
    deadline.unref();
    // 一直挂着：settled 之后它什么都不做，只是不让上游的错误变成未处理异常
    upstream.on("error", failed);
    // 升级完成前没人读浏览器这一侧：它发 RST 时的错误已由 pendingError 接住（否则整个进程崩掉），
    // 它一关（包括 handleUpgrade 因请求不合法自己拒掉），还没交给浏览器的上游就跟着关。
    // 浏览器只发 FIN 走掉时这里察觉不到，靠上面的总时限收尾。
    socket.once("close", () => {
      clearTimeout(deadline);
      settled = true;
      if (!upgraded) upstream.terminate();
    });
    upstream.once("open", () => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      wss.handleUpgrade(req, socket, head, (ws) => {
        upgraded = true;
        socket.off("error", pendingError);
        runtime.desktopControl.connected(client, screen);
        const filter = new RfbClientFilter(() => runtime.desktopControl.state(client, screen).mine);
        upstream.on("message", (data, binary) => relay(upstream, ws, data, binary));
        ws.on("message", (data, binary) => {
          try {
            if (!binary) throw new Error("RFB 需要二进制数据");
            for (const message of filter.push(Buffer.from(data as Buffer))) if (upstream.readyState === WebSocket.OPEN) upstream.send(message);
          } catch (error) { console.error("云桌面协议错误：", error instanceof Error ? error.message : String(error)); ws.close(1002, "RFB 协议错误"); }
        });
        ws.on("error", () => upstream.close());
        upstream.on("error", () => ws.close());
        // 画面不动时一个字节都没有，路上的代理会当成闲置连接掐掉：定时发个心跳。没有回音就是已经断了；
        // 改过密码以后，别的设备已经连着的也要断开
        let alive = true;
        ws.on("pong", () => { alive = true; });
        const recheck = setInterval(() => {
          if (!alive || !validCookie(runtime.config, token)) { ws.terminate(); return; }
          alive = false;
          ws.ping();
        }, heartbeatMs);
        recheck.unref();
        ws.on("close", () => { clearInterval(recheck); runtime.desktopControl.disconnected(client, screen); upstream.close(); });
        upstream.on("close", () => ws.close());
      });
    });
  };
  return {
    handle,
    close: () => { for (const client of wss.clients) client.terminate(); wss.close(); },
  };
}
