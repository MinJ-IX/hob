// 单机的登录：和多用户同一套接口形状；输错太多次要等；改密码后别的设备都要重新登录。
import { createServer } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { clientAddress } from "../src/auth/attempt-limit.ts";
import { createEventsUpgrade } from "../src/events-ws.ts";
import { createApp } from "../src/http.ts";
import { makeHob, type TestHob } from "./helpers.ts";

let hob: TestHob;
let ask: (path: string, options?: { body?: unknown; cookie?: string; bearer?: string; from?: string; method?: string }) => Promise<{ status: number; body: any; cookie: string }>;
beforeEach(() => {
  hob = makeHob();
  const app = createApp(hob.runtime, { home: hob.home });
  ask = async (path, options = {}) => {
    const response = await app.request(path, {
      method: options.method ?? (options.body === undefined ? "GET" : "POST"),
      headers: {
        "content-type": "application/json", "x-forwarded-for": options.from ?? "203.0.113.9",
        ...(options.cookie ? { cookie: options.cookie } : {}), ...(options.bearer ? { authorization: `Bearer ${options.bearer}` } : {}),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    return { status: response.status, body: await response.json(), cookie: (response.headers.get("set-cookie") ?? "").split(";")[0]! };
  };
});
afterEach(() => hob.close());

it("不用登录就能问是哪种登录；App 用密码换令牌，令牌和 Cookie 一样用，内嵌网页另要一个 Cookie", async () => {
  expect((await ask("/api/auth/info")).body).toMatchObject({ mode: "single", password: true, signUp: "closed", providers: [] });
  expect((await ask("/api/me")).status).toBe(401);
  expect(await ask("/api/auth/app/password", { body: { password: "nope" } })).toMatchObject({ status: 401, body: { code: "auth.wrong_password" } });
  const { body } = await ask("/api/auth/app/password", { body: { password: "test", device: { name: "Test phone" } } });
  expect((await ask("/api/me", { bearer: body.token })).body).toMatchObject({ ok: true, id: "owner", role: "owner", can: { hostSettings: true } });
  expect((await ask("/api/auth/web-session", { body: {} })).status).toBe(401);
  const web = (await ask("/api/auth/web-session", { bearer: body.token, body: {} })).body;
  expect((await ask("/api/me", { cookie: `${web.name}=${web.value}` })).status).toBe(200);
});

it("同一个地址错十次就要等，对的密码也不收；别的地址不受影响", async () => {
  for (let i = 0; i < 10; i++) expect((await ask("/api/login", { body: { password: "nope" } })).status).toBe(401);
  expect(await ask("/api/login", { body: { password: "test" } })).toMatchObject({ status: 429, body: { code: "auth.rate_limited", retryAfter: expect.any(Number) } });
  expect((await ask("/api/login", { body: { password: "test" }, from: "203.0.113.10" })).status).toBe(200);
});

it("改密码：别的设备的 Cookie、令牌和已经连着的实时连接都作废，这一台接着用", async () => {
  const here = await ask("/api/login", { body: { password: "test" } }), there = await ask("/api/login", { body: { password: "test" } });
  const server = createServer();
  const events = createEventsUpgrade(hob.runtime);
  server.on("upgrade", events.handle);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = `ws://127.0.0.1:${(server.address() as { port: number }).port}/api/events/ws?clientId=c1`;
  try {
    const changed = await ask("/api/password", { cookie: here.cookie, body: { old: "test", new: "test2" } });
    expect(changed.status).toBe(200);
    expect((await ask("/api/me", { cookie: there.cookie })).status).toBe(401);
    expect((await ask("/api/me", { cookie: changed.cookie })).status).toBe(200);
    expect((await ask("/api/me", { bearer: changed.body.token })).status).toBe(200);
    const status = (headers: Record<string, string>) => new Promise<number>((done) => {
      const ws = new WebSocket(address, { headers });
      ws.on("open", () => { ws.close(); done(101); });
      ws.on("unexpected-response", (_, response) => done(response.statusCode!));
      ws.on("error", () => undefined);
    });
    expect(await status({ cookie: there.cookie })).toBe(401);
    expect(await status({ authorization: `Bearer ${changed.body.token}` })).toBe(101);
  } finally { events.close(); server.close(); }
});

describe("限速看的客户端地址", () => {
  const from = (remote: string | undefined, forwarded?: string) => clientAddress(new Headers(forwarded ? { "x-forwarded-for": forwarded } : {}), remote);
  it("直接连过来的公网地址就是它本人，自己写的头不算", () => {
    expect(from("198.51.100.4", "203.0.113.1")).toBe("198.51.100.4");
  });
  it("前面有反代：取反代写上的那个，客户端自己塞在前面的不算", () => {
    expect(from("172.18.0.2", "203.0.113.1, 198.51.100.4")).toBe("198.51.100.4");
    expect(from("::ffff:127.0.0.1", "198.51.100.4, 10.0.0.3")).toBe("198.51.100.4");
  });
  it("家里局域网直连：用它自己的地址", () => {
    expect(from("192.0.2.1")).toBe("192.0.2.1");
    expect(from("10.0.0.9")).toBe("10.0.0.9");
    expect(from("10.0.0.2", "10.0.0.9")).toBe("10.0.0.9");
  });
});
