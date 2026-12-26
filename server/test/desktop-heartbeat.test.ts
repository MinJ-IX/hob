import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { issueCookie } from "../src/auth/cookie.ts";
import { DesktopControl, createDesktopUpgrade } from "../src/desktop-control.ts";
import type { HobRuntime } from "../src/runtime.ts";

const config = { cookieSecret: "s" };
const ends: (() => void)[] = [];
afterEach(() => { for (const end of ends.splice(0)) end(); });

it("画面不动时也有心跳；没有回音的连接会收掉，云桌面那头跟着断", async () => {
  const desktop = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(desktop, "listening");
  const runtime = {
    config, bus: { emit() {} }, desktopScreens: { resolve: () => ({}) },
    desktop: { connection: () => ({ url: `http://127.0.0.1:${(desktop.address() as AddressInfo).port}`, token: "t" }) },
  } as unknown as HobRuntime;
  (runtime as { desktopControl: DesktopControl }).desktopControl = new DesktopControl(runtime);
  const upgrade = createDesktopUpgrade(runtime, { heartbeatMs: 60 });
  const server = createServer().on("upgrade", upgrade.handle).listen(0, "127.0.0.1");
  await once(server, "listening");
  ends.push(() => { upgrade.close(); server.close(); for (const c of desktop.clients) c.terminate(); desktop.close(); });
  const open = async (client: string, autoPong: boolean) => {
    const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/desktop/vnc?screen=hob&client=${client}`, { autoPong, headers: { cookie: `hob=${issueCookie(config)}` } });
    await once(ws, "open");
    return ws;
  };
  const steady = await open("a".repeat(36), true);
  let pings = 0;
  steady.on("ping", () => { pings += 1; });
  const silent = await open("b".repeat(36), false);
  await once(silent, "close");
  await vi.waitFor(() => { expect(pings).toBeGreaterThan(3); expect(desktop.clients.size).toBe(1); });
  expect(steady.readyState).toBe(WebSocket.OPEN);
});
