// 主人给大家用的图像生成和语义检索：没有自己配的直接能用，看不到是哪一家；多用户里几样整机的设置只归主人改。
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { openGateway, type Gateway } from "../src/gateway.ts";
import { generateImage } from "../src/image.ts";
import { hashPassword } from "../src/password.ts";
import { PiHost } from "../src/pi.ts";
import type { HobRuntime } from "../src/runtime.ts";
import { runInUserContext } from "../src/user-context.ts";

const BASE = "http://hob.test";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const faux = fauxProvider({ provider: "hob-faux", models: [{ id: "faux-1", name: "Large" }] });

/** 主人在内网的服务：图像接口和向量接口。fail 是下一次怎么错 */
const asked: { path: string; key?: string; body: any }[] = [];
let fail: { status: number; body: string } | undefined;
const read = async (request: IncomingMessage) => { let text = ""; for await (const chunk of request) text += chunk; return text; };
const upstream = createServer((request, response) => void (async () => {
  const text = await read(request), body = text.startsWith("{") ? JSON.parse(text) : text;
  asked.push({ path: request.url!, key: request.headers.authorization, body });
  if (fail) { response.writeHead(fail.status, { "content-type": "application/json" }).end(fail.body); return; }
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(request.url!.endsWith("/embeddings")
    ? { data: (body.input as string[]).map((item, index) => ({ index, embedding: [item.length, 1, body.model.length] })) }
    : { data: [{ b64_json: PNG.toString("base64") }] }));
})());

let home: string, base: string, gateway: Gateway, member: { id: string; cookie: string; runtime: HobRuntime }, peer = 0;
const stopping = new AbortController();
async function ask(method: string, path: string, options: { cookie?: string; body?: unknown } = {}) {
  const response = await gateway.fetch(new Request(`${BASE}${path}`, {
    method, headers: { host: "hob.test", "accept-language": "zh-CN", origin: BASE, "content-type": "application/json", ...(options.cookie ? { cookie: options.cookie } : {}) },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  }), `10.0.0.${peer = (peer % 250) + 1}`);
  return { status: response.status, body: await response.json().catch(() => undefined) as any, cookie: response.headers.getSetCookie().map((item) => item.split(";")[0]).join("; ") };
}
async function join_(email: string) {
  const { cookie } = await ask("POST", "/api/auth/sign-up", { body: { email, password: "member-password" } });
  const { id } = (await ask("GET", "/api/me", { cookie })).body;
  return { id, cookie, runtime: (await gateway.pool.acquire(id)).user.runtime };
}
const put = async (path: string, body: object) => { const { revision } = (await ask("GET", "/api/settings", { cookie: member.cookie })).body; return ask("PUT", path, { cookie: member.cookie, body: { revision, ...body } }); };
const settings = async (who = member) => (await ask("GET", "/api/settings", { cookie: who.cookie })).body.settings;
const draw = (who = member) => runInUserContext(who.runtime.context, () => generateImage({ home: who.runtime.home, dir: join(who.runtime.home, "pics"), config: who.runtime.settings.settings.image }, { prompt: "灯塔" }));
const signInOwner = async () => (await ask("POST", "/api/auth/sign-in", { body: { email: "owner@example.com", password: "owner-password" } })).cookie;
/** 主人在自己的设置里配 */
const configure = async (path: string, body: object) => { expect((await ask("PUT", path, { cookie: await signInOwner(), body: { revision: gateway.owner.settings.get().revision, ...body } })).status).toBe(200); };
const share = async (body: object) => expect((await ask("PATCH", "/api/multi-user", { cookie: await signInOwner(), body })).status).toBe(200);

beforeAll(async () => {
  process.env.HOB_PLUGIN_OFFICIAL_URL = "http://127.0.0.1:1/index.json";
  await new Promise<void>((done) => { upstream.listen(0, "127.0.0.1", done); });
  base = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
  home = realpathSync(mkdtempSync(join(tmpdir(), "hob-given-")));
  gateway = await openGateway({
    home, webDir: join(home, "web"), port: 1, shutdownSignal: stopping.signal, sandboxProblem: async () => undefined,
    createPi: (userHome) => new PiHost({ home: userHome, engineDir: join(userHome, "system", "engine"), nativeProviders: userHome === home ? [faux.provider] : [] }),
    config: { host: "127.0.0.1", port: 1, passwordHash: hashPassword("owner-password"), cookieSecret: "server-secret", apps: { sameOrigin: false, port: false }, multiUser: { url: BASE, ownerEmail: "owner@example.com", signUp: "open" } },
    runtimeOptions: { fetchImpl: async () => new Response("{}", { status: 404 }) },
  });
  member = await join_("a@example.com");
  // 默认是给的，先关掉，下面看打开那一下
  await share({ image: false, embedding: false });
}, 60_000);
afterAll(async () => {
  stopping.abort();
  await gateway?.close();
  upstream.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe("图像生成", () => {
  it("主人配好、打开，没有自己配的人马上能画；看不到是哪一家、地址和 Key", async () => {
    expect((await settings()).image).toEqual({ source: "off" });
    await configure("/api/image", { image: { source: "openai", baseUrl: base, model: "painter" }, apiKey: "owner-key" });
    expect((await settings()).image).toEqual({ source: "off" });
    await share({ image: true });
    expect((await settings()).image).toEqual({ source: "given" });

    const path = await draw();
    expect(path.startsWith(member.runtime.home)).toBe(true);
    expect(readFileSync(path)).toEqual(PNG);
    expect(asked.at(-1)).toEqual({ path: "/v1/images/generations", key: "Bearer owner-key", body: { model: "painter", prompt: "灯塔", n: 1 } });
    expect(JSON.stringify([(await settings()).image, path, (await ask("GET", "/api/image", { cookie: member.cookie })).body])).not.toMatch(/127\.0\.0\.1|painter|owner-key/);
  });

  it("没画成：不合要求的原因告诉他，别的只说一句；原话进服务端日志", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      fail = { status: 503, body: JSON.stringify({ error: { message: "channel 7 at 10.1.2.3 is down" } }) };
      const down = String(await draw().catch((error: unknown) => error));
      expect(down).toContain("图像生成服务暂无响应");
      expect(down).not.toContain("channel 7");
      expect(logged.mock.calls.map((args) => args.join(" ")).join("\n")).toContain("共用的 image 出错");
      fail = { status: 400, body: JSON.stringify({ error: { message: "size must be 1024x1024" } }) };
      await expect(draw()).rejects.toThrow("图像服务未接受此次请求：size must be 1024x1024");
    } finally { fail = undefined; logged.mockRestore(); }
  });
});

describe("语义检索", () => {
  it("打开后新传的资料按意思建索引；换了模型就重建；关掉退回按关键词", async () => {
    const { knowledge } = member.runtime;
    const inside = <T>(work: () => Promise<T>) => runInUserContext(member.runtime.context, work);
    const collection = await inside(() => knowledge.createCollection("Garden"));
    writeFileSync(join(home, "tulips.md"), "Plant tulip bulbs in October.");
    await inside(() => knowledge.upload({ path: join(home, "tulips.md"), name: "tulips.md" }, collection.id));
    const embed = (model: string) => configure("/api/knowledge/embedding", { embedding: { source: "openai", baseUrl: base, model }, apiKey: "owner-key" });
    await embed("vectors");
    const calls = () => asked.filter(({ path }) => path.endsWith("/embeddings"));
    expect(calls()).toHaveLength(0);
    await share({ embedding: true });
    await vi.waitFor(() => expect(calls().at(-1)?.body.model).toBe("vectors"), 5000);
    const first = (await settings()).knowledge.embedding;
    expect(first).toEqual({ source: "given", model: expect.stringMatching(/^[0-9a-f]{16}$/) });

    await embed("vectors-2");
    await vi.waitFor(() => expect(calls().at(-1)?.body.model).toBe("vectors-2"), 5000);
    expect((await settings()).knowledge.embedding.model).not.toBe(first.model);

    // 重新加载这个人的服务：索引对得上，不重建
    await vi.waitFor(async () => expect((await ask("GET", "/api/knowledge", { cookie: member.cookie })).body.entries.every((entry: any) => entry.index?.state === "ready")).toBe(true), 5000);
    const before = calls().length;
    await gateway.pool.unload(member.id);
    member.runtime = (await gateway.pool.acquire(member.id)).user.runtime;
    await new Promise((done) => setTimeout(done, 300));
    expect(calls()).toHaveLength(before);
    await share({ embedding: false });
    expect((await settings()).knowledge.embedding).toEqual({ source: "off" });
  });
});

describe("整机的设置只归主人", () => {
  it("外接记忆、插件来源、推送联系邮箱由管理员定，主人不受限", async () => {
    const refused = { status: 403, body: { code: "forbidden.host_setting" } };
    expect(await put("/api/memory", { provider: "kioku" })).toMatchObject(refused);
    expect(await ask("PUT", "/api/memory/lore", { cookie: member.cookie, body: { baseUrl: "https://lore.example.com" } })).toMatchObject(refused);
    expect((await ask("POST", "/api/plugins/sources", { cookie: member.cookie, body: { url: "https://plugins.example.com/index.json" } })).body.error).toContain("由服务方统一设置");
    const { revision } = (await ask("GET", "/api/settings", { cookie: member.cookie })).body;
    expect((await ask("PUT", "/api/settings", { cookie: member.cookie, body: { revision, patch: { push: { email: "x@example.com" } } } })).status).toBe(403);
  });

  it("升级之前就配好的接着用：外接记忆能换回本地、不能再换过去；插件源留着；推送邮箱照旧，改别的设置不受影响", async () => {
    const old = await join_("old@example.com"), { runtime, cookie } = old, revision = () => runtime.settings.get().revision;
    vi.spyOn(runtime.memory.get("lore")!, "isConfigured").mockReturnValue(true);
    runtime.settings.setMemoryProvider(revision(), "lore");
    runtime.settings.patch(revision(), { push: { email: "old@example.com" } });
    const { sources } = runtime.plugins.store;
    vi.spyOn(sources, "refresh").mockResolvedValue(undefined as never);
    const { id } = await sources.add("https://plugins.example.com/index.json");

    expect((await ask("PUT", "/api/settings", { cookie, body: { revision: revision(), patch: { push: { email: "old@example.com" }, general: { timezone: "Asia/Tokyo" } } } })).status).toBe(200);
    expect(await settings(old)).toMatchObject({ push: { email: "old@example.com" }, general: { timezone: "Asia/Tokyo" } });
    expect(runtime.settings.memory().provider).toBe("lore");
    expect(sources.list().map((source) => source.id)).toContain(id);
    expect((await ask("DELETE", `/api/plugins/sources/${id}`, { cookie })).status).toBe(200);
    expect((await ask("PUT", "/api/memory", { cookie, body: { revision: revision(), provider: "local" } })).status).toBe(200);
    expect((await ask("PUT", "/api/memory", { cookie, body: { revision: revision(), provider: "lore" } })).status).toBe(403);
  });

  it("主人自己的设置不受影响", async () => {
    const owner = { cookie: await signInOwner() };
    const { settings: mine, revision } = (await ask("GET", "/api/settings", owner)).body;
    expect(mine.image).toMatchObject({ source: "openai" });
    expect((await ask("GET", "/api/me", owner)).body.can).toMatchObject({ hostSettings: true, multiUser: true });
    expect((await ask("PUT", "/api/settings", { ...owner, body: { revision, patch: { push: { email: "owner@example.com" } } } })).status).toBe(200);
  });
});
