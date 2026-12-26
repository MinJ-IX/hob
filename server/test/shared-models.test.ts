// 共用模型和共用搜索：主人配好的模型挑几个出来，别人直接能用；是哪一家、Key 和地址看不到。
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, isContextOverflow, isRetryableAssistantError, type AssistantMessage, type Context } from "@earendil-works/pi-ai";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { openGateway, type Gateway } from "../src/gateway.ts";
import { backgroundModelPick, jobModel, SHARED_PROVIDER } from "../src/models.ts";
import { hashPassword } from "../src/password.ts";
import { PiHost } from "../src/pi.ts";
import type { HobRuntime } from "../src/runtime.ts";
import { canSearch, searchTools } from "../src/search.ts";
import { modelCallFailureText, sanitizeModelErrorMessage } from "../src/text.ts";
import { runInUserContext } from "../src/user-context.ts";

const BASE = "http://hob.test";
const REF = "hob-faux/faux-1", ID = "shared/faux-1", SHARED = `${SHARED_PROVIDER}/${ID}`;
const faux = fauxProvider({ provider: "hob-faux", models: [{ id: "faux-1", name: "样例模型", contextWindow: 200_000 }, { id: "faux-2", name: "另一家", contextWindow: 200_000 }] });
let home: string, gateway: Gateway, member: { id: string; cookie: string; runtime: HobRuntime }, owner: string;
const stopping = new AbortController();
let peer = 0, priceLoads = 0;

async function ask(method: string, path: string, options: { cookie?: string; body?: unknown } = {}) {
  const response = await gateway.fetch(new Request(`${BASE}${path}`, {
    method,
    headers: { host: "hob.test", "accept-language": "zh-CN", ...(method === "GET" ? {} : { origin: BASE }), ...(options.body ? { "content-type": "application/json" } : {}), ...(options.cookie ? { cookie: options.cookie } : {}) },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  }), `10.0.0.${peer = (peer % 250) + 1}`);
  return { status: response.status, body: await response.json().catch(() => undefined) as any, cookie: response.headers.getSetCookie().map((item) => item.split(";")[0]).join("; ") };
}
async function join_(email: string) {
  const { cookie } = await ask("POST", "/api/auth/sign-up", { body: { email, password: "member-password" } });
  const { id } = (await ask("GET", "/api/me", { cookie })).body;
  return { id, cookie, runtime: (await gateway.pool.acquire(id)).user.runtime };
}
/** 主人在「设置 → 多用户」里改 */
const change = (body: object) => ask("PATCH", "/api/multi-user", { cookie: owner, body });
const share = async (...models: string[]) => expect((await change({ models })).status).toBe(200);
/** 在这个人的服务里调一次共用模型，和对话、任务走的是同一条路。 */
const call = (who: typeof member, messages: Context["messages"] = [{ role: "user", content: "你好", timestamp: 1 }]): Promise<AssistantMessage> => runInUserContext(who.runtime.context, async () => {
  const engine = await who.runtime.pi.runtime();
  return engine.completeSimple(engine.getModel(SHARED_PROVIDER, ID)!, { messages });
});

beforeAll(async () => {
  process.env.HOB_PLUGIN_OFFICIAL_URL = "http://127.0.0.1:1/index.json";
  home = realpathSync(mkdtempSync(join(tmpdir(), "hob-shared-")));
  gateway = await openGateway({
    home, webDir: join(home, "web"), port: 1, shutdownSignal: stopping.signal, sandboxProblem: async () => undefined,
    // 只有主人那边有真的模型
    createPi: (userHome) => new PiHost({ home: userHome, engineDir: join(userHome, "system", "engine"), nativeProviders: userHome === home ? [faux.provider] : [] }),
    config: { host: "127.0.0.1", port: 1, passwordHash: hashPassword("owner-password"), cookieSecret: "server-secret", apps: { sameOrigin: false, port: false }, multiUser: { url: BASE, ownerEmail: "owner@example.com", signUp: "open" } },
    runtimeOptions: { fetchImpl: async (input, init) => { if (/^http:\/\/127\.0\.0\.1:\d+\/v1\//.test(String(input))) return fetch(input, init); if (String(input).includes("models.dev")) priceLoads += 1; return new Response("{}", { status: 404 }); } },
  });
  owner = (await ask("POST", "/api/auth/sign-in", { body: { email: "owner@example.com", password: "owner-password" } })).cookie;
  member = await join_("a@example.com");
}, 60_000);
afterAll(async () => {
  stopping.abort();
  await gateway?.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe("共用模型", () => {
  it("从主人配好的里面挑；没有的模型不收", async () => {
    expect((await ask("GET", "/api/models", { cookie: member.cookie })).body.models).toEqual([]);
    expect(await change({ models: ["hob-faux/none"] })).toMatchObject({ status: 400, body: { code: "no_model" } });
    await share(REF);
  });

  it("挑好马上能用：正开着的人和新来的人都有，什么都没配过的直接选上；看不到是谁家的、地址是什么", async () => {
    const late = await join_("b@example.com");
    for (const who of [member, late]) {
      const { models, roster } = (await ask("GET", "/api/models", { cookie: who.cookie })).body;
      expect(models).toEqual([expect.objectContaining({ ref: SHARED, name: "样例模型", provider: SHARED_PROVIDER })]);
      expect(roster).toEqual([{ ref: SHARED, note: "" }]);
      expect((await ask("GET", "/api/settings", { cookie: who.cookie })).body.settings.models.conversation.ref).toBe(SHARED);
      const engine = await who.runtime.pi.runtime();
      expect(engine.getModel(SHARED_PROVIDER, ID)).toMatchObject({ baseUrl: "" });
      expect(engine.getModel("hob-faux", "faux-1")).toBeUndefined();
    }
  });

  it("调一次：由主人那边发，以前的回答对得上原来的模型", async () => {
    let seen: Context | undefined;
    faux.setResponses([fauxAssistantMessage("第一句"), (context) => { seen = context as unknown as Context; return fauxAssistantMessage("第二句"); }]);
    const first = await call(member);
    expect(first).toMatchObject({ provider: SHARED_PROVIDER, model: ID, responseModel: REF, content: [{ type: "text", text: "第一句" }], stopReason: "stop" });
    await call(member, [{ role: "user", content: "你好", timestamp: 1 }, first, { role: "user", content: "接着说", timestamp: 2 }]);
    expect(seen!.messages.find((message) => message.role === "assistant")).toMatchObject({ provider: "hob-faux", model: "faux-1" });
  });

  it("服务商报错：原话只写进服务端日志、Key 抹掉；用的人看到的那句里没有服务商，引擎照样知道该重试还是该压缩", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const says = async (errorMessage: string) => {
      faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage })]);
      return call(member);
    };
    try {
      // 认得出的 Key 样子主人那边的引擎先就抹了；认不出的长串这里再抹一遍
      const key = "Zq8abcdefghijklmnopqrstuvwxyz0123456789";
      const denied = await says(`Acme Relay: model is not enabled for channel ${key} of organization org-31415`);
      expect(denied).toMatchObject({ stopReason: "error", errorMessage: "共用模型出错，请更换其他模型后重试。如仍无法使用，请联系管理员。" });
      expect(isRetryableAssistantError(denied)).toBe(false);
      const lines = () => logged.mock.calls.map((args) => args.join(" ")).join("\n");
      expect(lines()).toContain(`共用的 模型 ${REF} 出错：Acme Relay: model is not enabled for channel *** of organization org-31415`);
      expect(lines()).not.toContain("abcdefghijklmnopqrst");
      // 分成两段的，后一段短也抹掉
      await says("Acme Relay: bad token 0a1b2c3d4e5f60718293a4b5c6d7e8f9.Ab3dEf6hIj9kLm2n");
      expect(logged.mock.calls.at(-1)!.join(" ")).toContain("bad token ***.***");
      await says(`x `.repeat(300));
      expect(logged.mock.calls.at(-1)!.join(" ").length).toBeLessThan(260);
      expect(isContextOverflow(await says("prompt is too long: 210000 tokens > 200000 maximum"), 200_000)).toBe(true);
      const busy = await says("Acme Relay: overloaded");
      expect(busy.errorMessage).toContain("503");
      expect(busy.errorMessage).not.toMatch(/acme/i);
      expect(isRetryableAssistantError(busy)).toBe(true);
      // 重试完还是不行时用户看到的：没有模型名、状态码和「上游」
      expect(modelCallFailureText(sanitizeModelErrorMessage(busy.errorMessage), "模型甲", true)).toBe("模型服务暂时没有响应，请稍后重试。");
      expect(modelCallFailureText(sanitizeModelErrorMessage(denied.errorMessage), "模型甲", true)).toBe("共用模型出错，请更换其他模型后重试。如仍无法使用，请联系管理员。");
    } finally { logged.mockRestore(); }
  });

  it("撤掉了：选着它的人自动用现在的第一个，对话里说一声；派任务、助手单独选的、后台用的、正在回答的都一样；放回来就还用原来的", async () => {
    const { runtime } = member, { router, settings, store, models } = runtime;
    const OTHER = `${SHARED_PROVIDER}/shared/faux-2`;
    const inside = <T>(work: () => T): T => runInUserContext(runtime.context, work);
    const say = async (text: string, answer: string) => { faux.setResponses([fauxAssistantMessage(answer), fauxAssistantMessage("{}")]); await inside(async () => { await router.send("hob", { text }); await router.waitIdle("hob"); }); };
    const notes = () => router.items("hob").items.flatMap((item) => (item.kind === "note" ? [item.text] : []));
    await share(REF);
    await say("你好", "在的");
    expect(router.items("hob").items.at(-1)).toMatchObject({ kind: "assistant", text: "在的" });
    const engine = await runtime.pi.runtime(), old = engine.getModel(SHARED_PROVIDER, ID)!;
    const picky = { ...store.assistant("hob")!, models: { conversation: { ref: SHARED, thinking: "off" as const }, work: { ref: SHARED, thinking: "off" as const }, allowed: [SHARED] } };
    const work = () => jobModel({ settings: settings.settings.models, assistant: picky, catalog: models }).model.ref;

    await share("hob-faux/faux-2");
    faux.setResponses([fauxAssistantMessage("接着做完")]);
    expect(await inside(() => engine.completeSimple(old, { messages: [{ role: "user", content: "在吗", timestamp: 1 }] }))).toMatchObject({ model: "shared/faux-2", responseModel: "hob-faux/faux-2", stopReason: "stop" });
    expect((await ask("GET", "/api/models", { cookie: member.cookie })).body.roster).toEqual([{ ref: SHARED, note: "", unavailable: true }, { ref: OTHER, note: "" }]);
    expect(settings.settings.models).toMatchObject({ conversation: { ref: OTHER }, work: { ref: OTHER } });
    await say("还在吗", "换了也在");
    await say("好", "嗯");
    expect(notes().filter((text) => text.includes("已停止提供"))).toEqual(["「faux-1」已停止提供，已改用「另一家」。"]);
    expect(router.items("hob").items.at(-1)).toMatchObject({ kind: "assistant", text: "嗯" });
    expect(work()).toBe(OTHER);
    expect(backgroundModelPick("assist", { ...settings.settings.models, background: { assist: { ref: SHARED, thinking: "off" } } }, models)?.ref).toBe(OTHER);

    await share(REF);
    await models.get();
    expect(work()).toBe(SHARED);

    // 一个都不剩：说清找谁，不说成是他自己没配好
    await share();
    await say("有人吗", "不该有这句");
    expect(router.items("hob").items.at(-1)).toMatchObject({ kind: "note", text: "模型服务暂不可用，请稍后再试。如仍无法使用，请联系管理员，或在「设置 → 服务商」中添加自己的 API Key。" });
    expect(await inside(() => engine.completeSimple(old, { messages: [{ role: "user", content: "在吗", timestamp: 1 }] }).catch((error: Error) => ({ stopReason: "error", errorMessage: error.message })))).toMatchObject({ stopReason: "error" });
  });

  it("单价表整台服务器一份：几个人都打开消耗页，也只去下载一次", async () => {
    const late = await join_("prices@example.com");
    for (const who of [member, late]) expect((await ask("GET", "/api/usage", { cookie: who.cookie })).status).toBe(200);
    expect(priceLoads).toBe(1);
  });

  it("开箱即用：服务商页有共用模型那一家，只看得到模型；后来新加的自动进可用模型，自己移除过的不再放回来", async () => {
    const other = `${SHARED_PROVIDER}/shared/faux-2`;
    await share(REF);
    const who = await join_("fresh@example.com"), get = async (path: string) => (await ask("GET", path, { cookie: who.cookie })).body;
    const roster = async () => (await get("/api/models")).roster.map(({ ref }: { ref: string }) => ref);
    const save = async (models: object) => expect((await ask("PUT", "/api/settings", { cookie: who.cookie, body: { revision: (await get("/api/settings")).revision, patch: { models } } })).status).toBe(200);
    expect(await roster()).toEqual([SHARED]);

    let told = 0;
    const stop = who.runtime.bus.subscribe((event) => { if (event.type === "settings") told += 1; });
    await share(REF, "hob-faux/faux-2");
    stop();
    expect(told).toBeGreaterThan(0);
    expect(await roster()).toEqual([SHARED, other]);
    expect((await get("/api/settings")).settings.models.conversation.ref).toBe(SHARED);

    await save({ roster: [{ ref: SHARED, note: "" }] });
    await share(REF);
    await share(REF, "hob-faux/faux-2");
    expect(await roster()).toEqual([SHARED]);

    const view = await get("/api/providers");
    expect(view).toMatchObject({ providers: [], given: { name: "共用模型" }, models: { [SHARED_PROVIDER]: [{ ref: SHARED, name: "样例模型", input: ["text", "image"], contextWindow: 200_000 }, { ref: other }] } });
    expect(JSON.stringify([view.given, view.models])).not.toMatch(/hob-faux|baseUrl/);
    expect((await ask("GET", "/api/providers", { cookie: owner })).body.given).toBeUndefined();
  });

  it("自己不能起一个叫这个名的服务商来冒充", async () => {
    const { revision } = (await ask("GET", "/api/settings", { cookie: member.cookie })).body;
    const reply = await ask("PUT", "/api/providers", { cookie: member.cookie, body: { revision, provider: { id: SHARED_PROVIDER, kind: "custom", name: "冒充", api: "openai-completions", baseUrl: "https://api.example.com/v1", models: [{ id: "m" }] }, apiKey: "sk-test" } });
    expect(reply.status).toBeGreaterThanOrEqual(400);
    expect(member.runtime.settings.settings.providers).toEqual([]);
  });
});

describe("共用搜索", () => {
  // 主人自己搭的搜索服务，在内网：普通用户自己是连不到的
  const asked: string[] = [];
  let broken = false;
  const upstream = createServer((request, response) => {
    asked.push(new URL(request.url!, "http://x").searchParams.get("q")!);
    if (broken) { response.writeHead(500).end("upstream 10.1.2.3 down"); return; }
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ results: [{ title: "潮汐表", url: "https://tide.example.com", content: "明早六点高潮" }] }));
  });
  const tools = (who: typeof member) => searchTools(who.runtime.home, () => who.runtime.settings.settings.search);
  const search = (who = member, query = "潮汐") => runInUserContext(who.runtime.context, async () => {
    const result = await tools(who)[0]!.execute("1", { query }, undefined as never, undefined as never, undefined as never) as { content: { text: string }[]; isError?: boolean };
    return { text: result.content[0]!.text, failed: result.isError === true };
  });
  const view = async (who = member) => (await ask("GET", "/api/search", { cookie: who.cookie })).body;
  const setOwner = async (enabled: boolean) => {
    const { revision } = (await ask("GET", "/api/settings", { cookie: owner })).body;
    expect((await ask("PUT", "/api/search", { cookie: owner, body: { revision, providers: [{ name: "searxng", enabled, baseUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}` }], keys: { searxng: "owner-key" } } })).status).toBe(200);
  };

  beforeAll(async () => {
    await new Promise<void>((done) => { upstream.listen(0, "127.0.0.1", done); });
  });
  afterAll(() => { upstream.close(); });

  it("主人没配不给；配好了正开着的人马上能用，关掉就没有", async () => {
    await setOwner(false);
    expect(tools(member)).toEqual([]);
    await setOwner(true);
    expect(tools(member).map((tool) => tool.name)).toEqual(["web_search", "web_fetch"]);
    await change({ search: false });
    expect(canSearch(member.runtime.home, member.runtime.settings.settings.search)).toBe(false);
    await change({ search: true });
    expect(canSearch(member.runtime.home, member.runtime.settings.settings.search)).toBe(true);
  });

  it("在主人那边发出去；用的人只拿到结果，看不到是哪一家、地址和 Key", async () => {
    const { text, failed } = await search();
    expect(failed).toBe(false);
    expect(JSON.parse(text)).toMatchObject({ results: [{ title: "潮汐表", url: "https://tide.example.com", snippet: "明早六点高潮" }] });
    expect(asked).toEqual(["潮汐"]);
    const seen = `${text}${JSON.stringify(await view())}`;
    expect(seen).not.toContain("127.0.0.1");
    expect(text).not.toContain("searxng");
    expect((await view()).providers.every((item: { keyConfigured: boolean }) => !item.keyConfigured)).toBe(true);
  });

  it("没搜成：用的人看不到原因，服务端日志里有", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    broken = true;
    try {
      const down = await search();
      expect(down.failed).toBe(true);
      expect(down.text).not.toMatch(/searxng|10\.1\.2\.3|500/);
      expect(logged.mock.calls.map((args) => args.join(" ")).join("\n")).toContain("searxng");
    } finally { broken = false; logged.mockRestore(); }
  });

  it("自己启用的服务商搜不到，就用主人的", async () => {
    const { revision } = (await ask("GET", "/api/settings", { cookie: member.cookie })).body, before = asked.length;
    await ask("PUT", "/api/search", { cookie: member.cookie, body: { revision, providers: [{ name: "searxng", enabled: true, baseUrl: "https://search.invalid" }] } });
    expect((await search()).failed).toBe(false);
    expect(asked).toHaveLength(before + 1);
  });

});
