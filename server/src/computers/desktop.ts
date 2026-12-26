// 云桌面里当前屏幕也是一个「地方」：把 Hob 这份 connect.mjs 推进桌面，接上 WS /link/<屏幕>，
// 上面跑的和用户电脑是同一套协议，命令和文件工具走同样的代码。
// 这里只管连接：第一次用时开，几条命令共用一条，一段时间没有动静就关。
import { readFileSync } from "node:fs";
import { createWebSocketStream, WebSocket } from "ws";
import type { HobRuntime } from "../runtime.ts";
import { http2Client } from "../sandbox/remote.ts";
import { LINK_WINDOW } from "../sandbox/wire.ts";
import { Computer, greetComputer, type ComputerLink, type Connection } from "./hub.ts";
import { builtProgram, programInfo } from "./program.ts";

export const DESKTOP_LINK_CAPABILITY = "link";
export const UPGRADE_DESKTOP_LINK_ERROR = "云桌面的镜像版本较旧，不能在里面运行命令或读写文件，请更新 hob-desktop 镜像。浏览器不受影响。";
const NOT_BUILT = "这台 Hob 还没有构建出 connect.mjs，不能在云桌面里运行命令或读写文件。在 Hob 的代码目录运行 node scripts/build-connect.mjs（或完整构建）以后再试。";
const LOST = "云桌面的连接断了，没有跑完的命令已经结束（可能是 Hob 或云桌面重启了，或者屏幕停了）。先看看做到了哪一步，再决定要不要重跑。";
/** 多久没有动静就关掉连接 */
export const LINK_IDLE = { ms: 60_000 };
const PING_MS = 20_000;

export interface ScreenConnection {
  readonly link: ComputerLink;
  readonly closed: boolean;
  /** 有一件事在做：做完调返回的函数，都做完了开始计闲置 */
  use(): () => void;
  close(why: string): void;
}

/** 接上一块已经准备好的屏幕；桌面里还没有 Hob 这份程序就推一次再接 */
export async function openScreenConnection(runtime: HobRuntime, screenId: string): Promise<ScreenConnection> {
  const program = builtProgram();
  if (!program) throw new Error(NOT_BUILT);
  const ws = await dial(runtime, screenId, program.sha256).catch(async (error: unknown) => {
    if ((error as { status?: number }).status !== 409) throw error;
    await runtime.desktop.request("/api/link-program", { method: "PUT", headers: { "x-hob-sha256": program.sha256, "content-type": "application/octet-stream" }, body: readFileSync(program.path), signal: AbortSignal.timeout(60_000) });
    return dial(runtime, screenId, program.sha256);
  });

  let alive = true;
  const ping = setInterval(() => {
    if (!alive) return ws.terminate();
    alive = false;
    ws.ping();
  }, PING_MS);
  ping.unref();
  ws.on("pong", () => { alive = true; });
  ws.on("error", () => {});
  const stream = createWebSocketStream(ws);
  stream.on("error", () => {});
  const http2 = http2Client(stream);
  http2.setLocalWindowSize(LINK_WINDOW);
  const connection: Connection = { http2, lost: LOST, nextId: 0, exposed: new Map() };
  let idle: NodeJS.Timeout | undefined;
  let busy = 0;
  const close = (why: string) => {
    if (connection.lost === LOST) connection.lost = why;
    clearTimeout(idle);
    ws.terminate();
    http2.destroy();
  };
  ws.on("close", () => { clearInterval(ping); clearTimeout(idle); http2.destroy(); });
  const rest = () => {
    clearTimeout(idle);
    if (busy || http2.destroyed) return;
    idle = setTimeout(() => close(LOST), LINK_IDLE.ms);
    idle.unref();
  };

  const late = setTimeout(() => close("云桌面里的连接程序没有回应"), 30_000);
  try {
    const info = await greetComputer(connection, programInfo());
    rest();
    return {
      link: new Computer(connection, info, undefined),
      get closed() { return http2.destroyed || http2.closed || ws.readyState !== WebSocket.OPEN; },
      use() {
        busy += 1;
        clearTimeout(idle);
        let done = false;
        return () => {
          if (done) return;
          done = true;
          busy -= 1;
          rest();
        };
      },
      close,
    };
  } catch (error) {
    close(LOST);
    throw error;
  } finally { clearTimeout(late); }
}

function dial(runtime: HobRuntime, screenId: string, program: string): Promise<WebSocket> {
  const { url, token } = runtime.desktop.connection();
  const address = new URL(`/link/${encodeURIComponent(screenId)}?program=${program}`, url);
  address.protocol = address.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(address, { headers: { Authorization: `Bearer ${token}` }, perMessageDeflate: false, handshakeTimeout: 15_000, maxPayload: 16 * 1024 * 1024 });
  return new Promise((done, fail) => {
    ws.once("open", () => done(ws));
    ws.once("unexpected-response", (_request, response) => {
      const status = response.statusCode;
      response.resume();
      ws.terminate();
      fail(Object.assign(new Error(status === 404 ? "云桌面的这块屏幕没有在运行，再试一次。" : `连不上云桌面（HTTP ${status}）`), { status }));
    });
    ws.on("error", (error) => fail(new Error(`连不上云桌面：${error.message}`)));
  });
}
