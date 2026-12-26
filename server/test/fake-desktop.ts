// 假的 desktopd：健康检查和开屏是假的，link 那部分用桌面里实际跑的 link.mjs，命令真的在本机的临时目录里执行。
import { once } from "node:events";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { buildConnect } from "../../scripts/build-connect.mjs";
import { linkProgram, runLink, saveLinkProgram } from "../../desktop/desktopd/link.mjs";
import { MULTI_SCREEN_CAPABILITIES } from "../src/desktop-screens.ts";
import { writeSecret } from "../src/secrets.ts";
import type { TestHob } from "./helpers.ts";

export async function buildProgram(): Promise<{ dir: string; path: string; sha256: string }> {
  const dir = mkdtempSync(join(tmpdir(), "hob-connect-"));
  const path = await buildConnect(dir) as string;
  return { dir, path, sha256: createHash("sha256").update(readFileSync(path)).digest("hex") };
}

export async function fakeDesktop({ capabilities = [...MULTI_SCREEN_CAPABILITIES, "link"], packages }: { capabilities?: string[]; packages?: () => unknown } = {}) {
  const token = "super-secret-desktop-token";
  const root = mkdtempSync(join(tmpdir(), "hob-desktop-"));
  const home = join(root, "home"), runtimeDir = join(root, "runtime");
  mkdirSync(home);
  const requests: string[] = [];
  const stops = new Set<() => Promise<unknown>>();
  let links = 0;
  const server = createServer(async (req, res) => {
    const send = (status: number, value: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, {});
    const { pathname } = new URL(req.url!, "http://localhost");
    requests.push(`${req.method} ${pathname}`);
    if (pathname === "/api/health") return send(200, { version: "test", capabilities, maxScreens: 6, screens: [] });
    if (pathname === "/api/packages" && packages) return send(200, packages());
    if (pathname === "/api/link-program") return saveLinkProgram(req, runtimeDir).then(() => send(200, {}), (error: Error & { status?: number }) => send(error.status ?? 500, { error: { message: error.message } }));
    if (/^\/api\/screens\/[a-z0-9-]+\/start$/.test(pathname)) return send(200, {});
    return send(404, {});
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url!, "http://localhost");
    requests.push(`WS ${url.pathname}`);
    const program = linkProgram(runtimeDir, url.searchParams.get("program"));
    if (!program) { socket.end("HTTP/1.1 409 Conflict\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"); return; }
    wss.handleUpgrade(req, socket, head, (ws) => {
      links += 1;
      const stop = runLink(ws, program, { HOME: home, PATH: process.env.PATH!, LANG: "C.UTF-8" }, { onClose: () => { links -= 1; } });
      stops.add(stop);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url, token, home, requests,
    get links() { return links; },
    /** 像停屏、desktopd 重启那样从桌面那头断开 */
    cut: () => Promise.all([...stops].map((stop) => stop())),
    enable(hob: TestHob) {
      hob.runtime.settings.setDesktop(hob.runtime.settings.get().revision, { url, enabled: true });
      writeSecret(hob.home, "desktop:token", token);
    },
    async close() {
      await Promise.all([...stops].map((stop) => stop()));
      server.close();
      server.closeAllConnections();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
