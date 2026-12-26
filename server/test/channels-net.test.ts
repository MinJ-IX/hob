import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { UserState } from "../../shared/user-state.ts";
import { request } from "../src/channels/net.ts";
import { runInUserContext } from "../src/user-context.ts";

it("发出去以后才断的，对方可能收到了：不写 repeat 就不自动重来；连接都没建起来的才放心重来", async () => {
  let hits = 0;
  const server = createServer((incoming, response) => { hits += 1; if (hits % 2) incoming.socket.destroy(); else response.end("好"); });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo, url = `http://127.0.0.1:${port}/`;
  await expect(request("纸鹤", url, { method: "POST", body: "一句话" })).rejects.toThrow("无法连接到 纸鹤");
  expect(hits).toBe(1);
  hits = 0;
  // 普通用户填不了代理，让他找能管服务器的人
  await expect(runInUserContext({ state: new UserState(), guestHome: "/tmp/guest" }, () => request("纸鹤", url, { method: "POST" }))).rejects.toThrow(/^无法连接到 纸鹤（.+）。请联系.+检查服务器的网络。$/);
  hits = 0;
  expect(await (await request("纸鹤", url, { repeat: true })).text()).toBe("好");
  expect(hits).toBe(2);

  await new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); });
  const late = new Promise<void>((done) => setTimeout(() => server.listen(port, "127.0.0.1", done), 200));
  hits = 1;
  expect(await (await request("纸鹤", url, { method: "POST", body: "一句话" })).text()).toBe("好");
  await late;
  server.closeAllConnections();
  server.close();
});
