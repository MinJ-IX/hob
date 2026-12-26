// Hob 和沙箱里的 agent 之间说的话。一条连接上跑 HTTP/2，每个进程、每条端口连接各占一个流，互不堵塞。
// 起进程的那个流两头都是一段一段的：[1 字节类型][4 字节长度][内容]。
import { once } from "node:events";
import type { Socket } from "node:net";
import type { Duplex, Writable } from "node:stream";

export const FRAME = { spec: 0, stdin: 1, stdinEnd: 2, stdout: 3, stderr: 4, exit: 5, error: 6 } as const;

/** 沙箱里挂着这个用户专用的目录，agent 从这里连出来 */
export const SANDBOX_RUN_DIR = "/run/hob";
export const EGRESS_PORT = 3128;
/** 一条连接上最多有这么多没被收下的数据；中间转发的那个服务要全部接得住 */
export const LINK_WINDOW = 4 * 1024 * 1024;

/** 挂进沙箱、能写的：工作目录、插件自己的数据、装的命令行工具和它们的下载缓存、浏览器命令的会话。 */
export const WRITABLE_DIRS = ["workspace", "plugin-data", "local", "cache/tools", "cache/playwright"];
/** 挂进沙箱、只读的。system/（密钥、数据库、设置）根本不挂。 */
export const READ_ONLY_DIRS = ["assistants", "groups", "plugins", "skills", "knowledge", "system/engine/bin", "system/runtime"];
/** workspace/ 里这样开头的是删掉的工作目录，沙箱开的时候由里面的程序真的删 */
export const SANDBOX_TRASH = ".trash~";
/** 沙箱的 /tmp */
export const SANDBOX_TMP = "cache/sandbox-tmp";

/** 沙箱因为这个停的：数据盘快满了，它写得最多。给用户看的话在 container.ts */
export const DISK_FULL = "disk-full";

/** 云桌面的数据放在用户目录的这里，只挂进他的桌面，沙箱里看不到 */
export const DESKTOP_DIR = "desktop";
/** 云桌面现在开不了的原因，沙箱服务回给 Hob 的；给用户看的话在 desktop-link.ts */
export const DESKTOP_REFUSED = { none: "desktop-none", full: "desktop-full", preparing: "desktop-preparing", off: "desktop-off" } as const;
/** 桌面镜像里那个小服务听的端口 */
export const DESKTOP_PORT = 6080;

export interface SpawnSpec {
  file: string; args: string[]; cwd: string; env: Record<string, string>; stdin: boolean;
  /** cwd 没有就先建 */
  mkdir?: boolean;
  /** 下面两个只有用户电脑上的连接程序认，见 computers/hub.ts 的 ComputerSpawnOptions */
  service?: boolean;
  data?: string;
}
export interface SpawnExit { code: number | null; signal: NodeJS.Signals | null; /** 沙箱内存不够被系统结束 */ oom?: boolean }

/** 一个开着的沙箱：谁的、占多少内存（不算能随时让出来的文件缓存）、最多能占多少、多久没有动静 */
export interface SandboxInfo { home: string; startedAt: number; idleMs: number; memoryMb?: number; memoryLimitMb: number }

/** 一个开着的云桌面 */
export type DesktopInfo = SandboxInfo;

export function frame(type: number, body: Buffer | string = ""): Buffer {
  const data = typeof body === "string" ? Buffer.from(body) : body;
  const out = Buffer.allocUnsafe(5 + data.length);
  out.writeUInt8(type, 0);
  out.writeUInt32BE(data.length, 1);
  data.copy(out, 5);
  return out;
}

/** 一段最多这么长。平时不超过 64 KB；用户的程序能冒充 agent，写个很大的长度就会让 Hob 一直攒着 */
export const MAX_FRAME = 1024 * 1024;

export function onFrames(stream: Duplex, handle: (type: number, body: Buffer) => void): void {
  let rest: Buffer = Buffer.alloc(0);
  stream.on("data", (chunk: Buffer) => {
    rest = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    while (rest.length >= 5) {
      const size = rest.readUInt32BE(1);
      if (size > MAX_FRAME) { rest = Buffer.alloc(0); stream.destroy(); return; }
      if (rest.length < 5 + size) return;
      const type = rest.readUInt8(0), body = rest.subarray(5, 5 + size);
      rest = rest.subarray(5 + size);
      // 内容也是那头说的：读不懂就断开这一个流，不能让错误冒到进程上
      try { handle(type, body); } catch { rest = Buffer.alloc(0); stream.destroy(); return; }
    }
  });
}

/** 写进去，写满了就让来源停一下；那头关了也要放开，不然来源里后面的话永远收不到 */
const paused = new WeakSet<object>();
export function send(target: Writable, data: Buffer, source: { pause(): unknown; resume(): unknown }): void {
  if (target.destroyed || target.writableEnded) return;
  if (target.write(data) || paused.has(source)) return;
  paused.add(source);
  source.pause();
  const go = () => { target.off("drain", go); target.off("close", go); paused.delete(source); source.resume(); };
  target.on("drain", go);
  target.on("close", go);
}

/** 读第一行（一句 JSON），后面多读到的字节放回去：那些已经是 HTTP/2 了 */
export async function firstLine(socket: Socket): Promise<string> {
  let head: Buffer = Buffer.alloc(0);
  while (!head.includes(10)) {
    if (head.length > 8192) throw new Error("第一行太长");
    const chunk = socket.read() as Buffer | null;
    if (chunk) { head = Buffer.concat([head, chunk]); continue; }
    if (socket.readableEnded || socket.destroyed) throw new Error("沙箱服务断开了连接");
    await Promise.race([once(socket, "readable"), once(socket, "end"), once(socket, "close")]);
  }
  const end = head.indexOf(10);
  if (end + 1 < head.length) socket.unshift(head.subarray(end + 1));
  return head.subarray(0, end).toString();
}
