// 每人一个云桌面，Hob 这一头。Hob 在本机给这个人开两个转发端口，用云桌面的代码照旧拿一个地址和一个令牌去连：
// 有连接来，就请沙箱服务把他的桌面叫起来，再两头接上。盯屏幕状态的那条后台连接走另一个端口，桌面没开就接不上，不会把它叫醒。
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync } from "node:fs";
import { createServer, type AddressInfo, type Server } from "node:net";
import { join } from "node:path";
import { t } from "../../../shared/i18n.ts";
import { readSecrets, writeSecret } from "../secrets.ts";
import { ask } from "./container.ts";
import { openOwnPort } from "./public-address.ts";
import { DESKTOP_DIR, DESKTOP_REFUSED, DISK_FULL, type DesktopInfo } from "./wire.ts";

const TOKEN = "desktop:own";

export interface DesktopState { open: boolean; starting: boolean; used: number; max: number; reason?: string }

const tell = async <T>(socketPath: string, message: object): Promise<T> => {
  const { socket, reply } = await ask(socketPath, message);
  socket.destroy();
  return reply as T;
};
export const listDesktops = (socketPath: string) => tell<{ desktops: DesktopInfo[]; max: number; problem?: string }>(socketPath, { action: "desktops" });
export const endDesktop = (socketPath: string, home: string, remove: boolean) => tell<void>(socketPath, { action: "desktop-stop", home, remove });

/** 云桌面的数据占多少字节。里面有 Hob 读不了的目录，要请沙箱服务量；没有这个目录就是 0 */
export async function desktopBytes(socketPath: string | undefined, home: string): Promise<number> {
  if (!socketPath || !existsSync(join(home, DESKTOP_DIR))) return 0;
  return (await tell<{ bytes: number }>(socketPath, { action: "desktop-size", home })).bytes;
}

/** 沙箱服务说的原因换成给用户看的话 */
function explain(error: unknown): Error {
  const code = (error as { code?: unknown } | undefined)?.code;
  const text = code === DESKTOP_REFUSED.full ? t("云桌面名额已满，请稍后再打开。")
    : code === DESKTOP_REFUSED.preparing ? t("服务器首次启动云桌面，正在下载所需文件（约 600 MB），请在几分钟后打开。")
    : code === DESKTOP_REFUSED.none ? t("此服务器未提供云桌面。")
    : code === DESKTOP_REFUSED.off ? t("云桌面未运行。") : undefined;
  return text ? Object.assign(new Error(text), { code }) : error instanceof Error ? error : new Error(String(error));
}

export class DesktopLink {
  readonly token: string;
  private readonly ports: { url: string; server: Server; release: () => void }[] = [];

  /** place：开的时候这个人用的时区和语言，桌面里看到的时间和界面跟着他 */
  constructor(private readonly home: string, private readonly socketPath: string, private readonly place: () => { timezone: string; lang?: string }) {
    let token = readSecrets(home)[TOKEN];
    if (!token) writeSecret(home, TOKEN, token = randomBytes(32).toString("base64url"));
    this.token = token;
  }

  async listen(): Promise<void> {
    // 由 Hob 建，属主才对
    mkdirSync(join(this.home, DESKTOP_DIR), { recursive: true, mode: 0o700 });
    for (const watch of [false, true]) {
      const server = createServer((socket) => {
        socket.on("error", () => socket.destroy());
        ask(this.socketPath, { action: "desktop-link", home: this.home, token: this.token, ...this.place(), watch }).then(({ socket: inner }) => {
          if (socket.destroyed) { inner.destroy(); return; }
          // 里面那头发完就关了，这边可能还没送完：送完再关，不然最后一段会丢
          inner.on("error", () => socket.destroy()).on("close", () => socket.destroySoon());
          socket.on("close", () => inner.destroy());
          socket.pipe(inner).pipe(socket);
        }, () => socket.destroy());
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      server.unref();
      const { port } = server.address() as AddressInfo;
      this.ports.push({ url: `http://127.0.0.1:${port}`, server, release: openOwnPort(this.home, port) });
    }
  }

  /** 用的时候连这个，没开着会把它叫起来 */
  get url(): string { return this.ports[0]!.url; }
  /** 只盯着看连这个 */
  get watchUrl(): string { return this.ports[1]!.url; }

  /** 叫起来，等到能用；开不了就抛出给用户看的原因 */
  async wake(): Promise<void> {
    await tell(this.socketPath, { action: "desktop-open", home: this.home, token: this.token, ...this.place() }).catch((error: unknown) => { throw explain(error); });
  }

  async state(): Promise<DesktopState> {
    const state = await tell<DesktopState>(this.socketPath, { action: "desktop-state", home: this.home });
    return state.reason === DISK_FULL ? { ...state, reason: t("服务器磁盘空间不足，写入量最大的云桌面已停止。请删除不需要的文件后继续。") } : state;
  }

  stop(): Promise<void> { return endDesktop(this.socketPath, this.home, false); }

  close(): void { for (const { server, release } of this.ports.splice(0)) { release(); server.close(); } }
}
