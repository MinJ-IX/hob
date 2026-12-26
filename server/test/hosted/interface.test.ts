// 接别的实现（gateway.ts 的 Hosted）：给大家用什么由它说了算，每次请求、每次搜索可以被它包住。
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, type AssistantMessage, type Context } from "@earendil-works/pi-ai";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { Relay } from "../../src/auth/sharing.ts";
import { openGateway, type Gateway } from "../../src/gateway.ts";
import { SHARED_PROVIDER } from "../../src/models.ts";
import { hashPassword } from "../../src/password.ts";
import { PiHost } from "../../src/pi.ts";
import type { HobRuntime } from "../../src/runtime.ts";
import { searchTools } from "../../src/search.ts";
import { plainError } from "../../src/text.ts";
import { runInUserContext } from "../../src/user-context.ts";
import { fakeHosted } from "../hosted-fake.ts";

const BASE = "http://hob.test", REF = "hob-faux/faux-1", SHARED = `${SHARED_PROVIDER}/shared/one`;
const faux = fauxProvider({ provider: "hob-faux", models: [{ id: "faux-1", name: "样例模型", contextWindow: 200_000 }] });
const fake = fakeHosted();
let home: string, gateway: Gateway, member: { id: string; cookie: string; runtime: HobRuntime }, peer = 0;
const stopping = new AbortController();
const attached: [string, string[]][] = [];
const upstream = createServer((_, response) => { response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ results: [{ title: "潮汐表", url: "https://tide.example.com", content: "高潮" }] })); });

async function ask(method: string, path: string, cookie?: string, body?: unknown) {
  const response = await gateway.fetch(new Request(`${BASE}${path}`, { method, headers: { host: "hob.test", "accept-language": "zh-CN", origin: BASE, "content-type": "application/json", ...(cookie ? { cookie } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), `10.0.0.${peer = (peer % 250) + 1}`);
  return { status: response.status, body: await response.json().catch(() => undefined) as any, cookie: response.headers.getSetCookie().map((item) => item.split(";")[0]).join("; ") };
}
const call = (): Promise<AssistantMessage> => runInUserContext(member.runtime.context, async () => {
  const engine = await member.runtime.pi.runtime();
  return engine.completeSimple(engine.getModel(SHARED_PROVIDER, "shared/one")!, { messages: [{ role: "user", content: "你好", timestamp: 1 }] as Context["messages"] });
});

beforeAll(async () => {
  process.env.HOB_PLUGIN_OFFICIAL_URL = "http://127.0.0.1:1/index.json";
  // 这时注册方式归那一套自己读，开源这边不认的值也不拦启动
  process.env.HOB_SIGN_UP = "gated";
  await new Promise<void>((done) => { upstream.listen(0, "127.0.0.1", done); });
  home = realpathSync(mkdtempSync(join(tmpdir(), "hob-hosted-")));
  fake.state.models = [{ id: "shared/one", ref: REF, note: "长文档", scores: { smart: 90, cost: 50, speed: 40 } }];
  fake.sharing.attached = (userId, _, models) => { attached.push([userId, models.map(({ id }) => id)]); };
  gateway = await openGateway({
    home, webDir: join(home, "web"), port: 1, shutdownSignal: stopping.signal, sandboxProblem: async () => undefined, hosted: fake.hosted,
    createPi: (at) => new PiHost({ home: at, engineDir: join(at, "system", "engine"), nativeProviders: at === home ? [faux.provider] : [] }),
    config: { host: "127.0.0.1", port: 1, passwordHash: hashPassword("owner-password"), cookieSecret: "s", apps: { sameOrigin: false, port: false }, multiUser: { url: BASE, ownerEmail: "owner@example.com" } },
    runtimeOptions: { fetchImpl: async (input, init) => (/^http:\/\/127\.0\.0\.1:\d+\//.test(String(input)) ? fetch(input, init) : new Response("{}", { status: 404 })) },
  });
  const { cookie } = await ask("POST", "/api/auth/sign-up", undefined, { email: "a@example.com", password: "member-password" });
  const { id } = (await ask("GET", "/api/me", cookie)).body;
  member = { id, cookie, runtime: (await gateway.pool.acquire(id)).user.runtime };
}, 60_000);
afterAll(async () => {
  delete process.env.HOB_SIGN_UP;
  stopping.abort();
  await gateway?.close();
  upstream.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

it("给谁哪些模型由它定，放进服务以后告诉它；改了叫一次 refresh 就换", async () => {
  expect(attached.at(-1)).toEqual([member.id, ["shared/one"]]);
  expect((await ask("GET", "/api/models", member.cookie)).body.models).toEqual([expect.objectContaining({ ref: SHARED, note: "长文档" })]);
  const kept = fake.state.models;
  fake.state.models = [];
  await fake.inside.refresh("models");
  expect((await ask("GET", "/api/models", member.cookie)).body.models).toEqual([]);
  fake.state.models = kept;
  await fake.inside.refresh("models", [member.id]);
  expect((await ask("GET", "/api/models", member.cookie)).body.models).toHaveLength(1);
});

it("relay 包住一次请求：原样问主人那边，它抛的话和放进 error 事件里的话原样到用户，上游的原话换掉、也不另写日志", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  let raw: string | undefined, mode: "pass" | "throw" | "event" = "pass";
  const relay: Relay = async function* ({ userId, model, ask: upstream }) {
    expect([userId, model.ref, upstream("hob-faux/none")]).toEqual([member.id, REF, undefined]);
    if (mode === "throw") throw plainError("今天就到这里，明天再来。");
    for await (const event of upstream(model.ref)!.events) {
      if (event.type === "error") raw = event.error.errorMessage;
      if (mode === "event" && event.type === "done") { yield { type: "error", reason: "error", error: { ...event.message, stopReason: "error", errorMessage: plainError("这次先停在这里。").message } }; return; }
      yield event;
    }
  };
  fake.sharing.relay = relay;
  try {
    faux.setResponses([fauxAssistantMessage("好")]);
    expect(await call()).toMatchObject({ provider: SHARED_PROVIDER, model: "shared/one", responseModel: REF, stopReason: "stop" });
    mode = "throw";
    expect((await call()).errorMessage).toBe("今天就到这里，明天再来。");
    mode = "event";
    faux.setResponses([fauxAssistantMessage("好")]);
    expect(await call()).toMatchObject({ provider: SHARED_PROVIDER, errorMessage: "这次先停在这里。" });
    mode = "pass";
    faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "Acme Relay: not for org-31415" })]);
    expect((await call()).errorMessage).toContain("共用模型出错");
    expect(raw).toContain("org-31415");
    expect(logged.mock.calls.join(" ")).not.toContain("org-31415");
  } finally { delete fake.sharing.relay; logged.mockRestore(); }
});

it("run 包住搜索：看得到原话，它自己拦下时它说的话照原样；次数由它数", async () => {
  const owner = (await ask("POST", "/api/auth/sign-in", undefined, { email: "owner@example.com", password: "owner-password" })).cookie;
  const { revision } = (await ask("GET", "/api/settings", owner)).body;
  await ask("PUT", "/api/search", owner, { revision, providers: [{ name: "searxng", enabled: true, baseUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}` }] });
  const search = () => runInUserContext(member.runtime.context, async () => {
    const tool = searchTools(member.runtime.home, () => member.runtime.settings.settings.search)[0];
    if (!tool) return undefined;
    const result = await tool.execute("1", { query: "潮汐" }, undefined as never, undefined as never, undefined as never) as { content: { text: string }[]; isError?: boolean };
    return { text: result.content[0]!.text, failed: result.isError === true };
  });
  expect(await search()).toBeUndefined();
  fake.state.ways.add("search");
  const ran: unknown[] = [];
  let left = 1;
  fake.sharing.run = async (what, userId, _, work) => {
    if (!left--) throw new Error("今天的次数用完了。");
    const found = await work();
    ran.push([what, userId, (found as { providers: string[] }).providers]);
    return found;
  };
  fake.sharing.searchesToday = async () => ({ used: 1, perDay: 1 });
  await fake.inside.pool.unload(member.id);
  member.runtime = (await gateway.pool.acquire(member.id)).user.runtime;
  expect((await search())!.failed).toBe(false);
  expect(ran).toEqual([["search", member.id, ["searxng"]]]);
  expect(await search()).toMatchObject({ failed: true, text: expect.stringContaining("今天的次数用完了。") });
  expect((await ask("GET", "/api/search", member.cookie)).body.given).toEqual({ used: 1, perDay: 1 });
});
