import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import { describe, expect, it, vi } from "vitest";
import type { DiscoveredModels, ModelsView, ProvidersView, SettingsFile } from "../../shared/types.ts";
import { userDb } from "../src/db.ts";
import type { HobConfig } from "../src/config.ts";
import { createApp } from "../src/http.ts";
import { ModelCatalog } from "../src/models.ts";
import { createSafeRedirectFetch, validateProviderBaseUrl } from "../src/oauth-policy.ts";
import { hashPassword } from "../src/password.ts";
import { PiHost } from "../src/pi.ts";
import {
  LEGACY_BINDINGS_MIGRATED_KEY,
  bindingForProvider,
  bindingMatchesProvider,
  parseCredentialBinding,
  providerBindingSecretName,
  providerHeadersSecretName,
  providerKeyName,
  providerModelHeadersSecretName,
} from "../src/providers.ts";
import { createRuntime } from "../src/runtime.ts";
import { writeSecret } from "../src/secrets.ts";
import { SettingsStore } from "../src/settings.ts";
import { makeHob } from "./helpers.ts";
import { readFileSync, rmSync, writeFileSync } from "./stored-files.ts";

const CUSTOM = {
  kind: "custom",
  name: "我的代理",
  api: "openai-completions",
  baseUrl: "http://127.0.0.1:8080/v1/",
  models: [{ id: "gpt-x", name: "GPT X", input: ["text", "image"], reasoning: true, contextWindow: 64_000, maxTokens: 16_000 }],
};

async function signIn(app: ReturnType<typeof createApp>): Promise<string> {
  const response = await app.request("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "test" }),
  });
  expect(response.status).toBe(200);
  return response.headers.get("set-cookie")?.split(";")[0] ?? "";
}

describe("服务商", () => {
  it("没填「单次最多输出」：新加的模型查上限、会推理的给宽一点，一直没填过的不动，清空就重新算", async () => {
    const listed = { zhipuai: { models: { "big-1": { cost: { input: 1, output: 1 }, limit: { context: 200_000, output: 131_072 } }, "small-1": { limit: { context: 32_000, output: 4_096 } } } } };
    const hob = makeHob({}, { providers: [{ id: "relay", ...CUSTOM, models: [{ id: "old", name: "old", input: ["text"], reasoning: true }, { id: "plain", name: "plain", input: ["text"], reasoning: false }] } as never], fetchImpl: async () => Response.json(listed) });
    const save = async (models: Record<string, unknown>[]) => {
      const view = await hob.runtime.providers.put("relay", { ...CUSTOM, models: models.map((model) => ({ name: model.id, input: ["text"], reasoning: false, ...model })) });
      const [relay] = view.providers;
      return Object.fromEntries((relay?.kind === "custom" ? relay.models : []).map((model) => [model.id, model.maxTokens]));
    };
    try {
      expect(await save([{ id: "old", reasoning: true }, { id: "plain" }, { id: "vendor/big-1" }, { id: "small-1", reasoning: true }, { id: "unknown", reasoning: true }, { id: "unknown-plain" }, { id: "mine", reasoning: true, maxTokens: 9_000 }]))
        .toEqual({ old: undefined, plain: undefined, "vendor/big-1": 64_000, "small-1": 4_096, unknown: 32_000, "unknown-plain": undefined, mine: 9_000 });
      expect(await save([{ id: "plain", reasoning: true }, { id: "mine", reasoning: true }])).toEqual({ plain: 32_000, mine: 32_000 });
    } finally {
      hob.close();
    }
  });

  it("一开始没有服务商，内置服务商目录来自引擎；Key 只报配没配、从不回显", async () => {
    const hob = makeHob();
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);
      const view = (await (await app.request("/api/providers", { headers: { cookie } })).json()) as ProvidersView;
      expect(view.providers).toEqual([]);
      expect(view.builtin.map((provider) => provider.id)).toContain("anthropic");
      expect(view.builtin.map((provider) => provider.id)).toContain("openai");

      // 内置服务商只填 Key：Key 落 secrets.json，响应和列表里都没有它
      const put = await app.request("/api/providers/deepseek", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ kind: "builtin", key: "sk-deepseek-secret" }),
      });
      expect(put.status).toBe(200);
      const raw = await put.text();
      expect(raw).not.toContain("sk-deepseek-secret");
      const saved = JSON.parse(raw) as ProvidersView;
      expect(saved.providers).toMatchObject([{ kind: "builtin", id: "deepseek", keyConfigured: true }]);

      const secrets = join(hob.home, "system", "secrets.json");
      expect(readFileSync(secrets, "utf8")).toContain("provider:deepseek");
      // Key 套进了引擎：这个服务商的模型现在可用
      const models = await hob.runtime.models.get();
      expect(models.some((model) => model.provider === "deepseek")).toBe(true);

      // 留空沿用已存的 Key
      const again = (await (
        await app.request("/api/providers/deepseek", {
          method: "PUT",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify({ kind: "builtin" }),
        })
      ).json()) as ProvidersView;
      expect(again.providers[0].keyConfigured).toBe(true);
    } finally {
      hob.close();
    }
  });

  it("兼容接口：注册进引擎，模型能进名单；删掉之后名单里的模型标不可用、名单不连带删", async () => {
    const hob = makeHob();
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);
      const put = await app.request("/api/providers/my-proxy", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ ...CUSTOM, key: "sk-proxy" }),
      });
      expect(put.status).toBe(200);
      const view = (await put.json()) as ProvidersView;
      expect(view.providers).toMatchObject([
        {
          kind: "custom",
          id: "my-proxy",
          name: "我的代理",
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:8080/v1",
          keyConfigured: true,
        },
      ]);

      // 引擎里已经有这个服务商和它的模型
      const runtime = await hob.runtime.pi.runtime();
      expect(runtime.getModels("my-proxy").map((model) => model.id)).toEqual(["gpt-x"]);
      expect(runtime.getModel("my-proxy", "gpt-x")).toMatchObject({ name: "GPT X", reasoning: true, contextWindow: 64_000 });

      const models = (await (await app.request("/api/models", { headers: { cookie } })).json()) as ModelsView;
      expect(models.models.map((model) => model.ref)).toContain("my-proxy/gpt-x");

      // 把它加进名单
      const { revision } = hob.runtime.settings.get();
      const patch = await app.request("/api/settings", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          revision,
          patch: { models: { roster: [...hob.runtime.settings.settings.models.roster, { ref: "my-proxy/gpt-x", note: "" }] } },
        }),
      });
      expect(patch.status).toBe(200);

      // 删掉服务商：Key 一起没了，名单里的模型变不可用但还在
      const removed = await app.request("/api/providers/my-proxy", { method: "DELETE", headers: { cookie } });
      expect(removed.status).toBe(200);
      expect(runtime.getModels("my-proxy")).toEqual([]);
      expect(readFileSync(join(hob.home, "system", "secrets.json"), "utf8")).not.toContain("sk-proxy");

      const after = (await (await app.request("/api/models", { headers: { cookie } })).json()) as ModelsView;
      expect(after.roster.map((entry) => entry.ref)).toEqual(["hob-faux/faux-1", "my-proxy/gpt-x"]);
      expect(after.roster[1]).toMatchObject({ ref: "my-proxy/gpt-x", unavailable: true });

      // 再删一次：没有这个服务商
      expect((await app.request("/api/providers/my-proxy", { method: "DELETE", headers: { cookie } })).status).toBe(404);
    } finally {
      hob.close();
    }
  });

  it("改已有的服务商原地替换，列表顺序不变", async () => {
    const hob = makeHob();
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);
      const put = (id: string, name: string) =>
        app.request(`/api/providers/${id}`, {
          method: "PUT",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify({ ...CUSTOM, name }),
        });
      await put("a-proxy", "甲");
      await put("b-proxy", "乙");
      const view = (await (await put("a-proxy", "甲改")).json()) as ProvidersView;
      expect(view.providers.map((provider) => provider.id)).toEqual(["a-proxy", "b-proxy"]);
      expect(view.providers[0]).toMatchObject({ name: "甲改" });
    } finally {
      hob.close();
    }
  });

  it("没填 id / 地址 / 模型的服务商给出具体原因", async () => {
    const hob = makeHob();
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);
      const put = async (id: string, body: unknown) =>
        (await (
          await app.request(`/api/providers/${id}`, {
            method: "PUT",
            headers: { cookie, "content-type": "application/json" },
            body: JSON.stringify(body),
          })
        ).json()) as { error?: string };

      expect((await put("Bad Id", { kind: "builtin" })).error).toContain("服务商标识无效");
      expect((await put("x", { kind: "custom", name: "", api: "openai-completions", baseUrl: "http://a/v1", models: [] })).error).toContain(
        "兼容接口名称",
      );
      expect(
        (await put("x", { kind: "custom", name: "代理", api: "nope", baseUrl: "http://a/v1", models: [{ id: "m" }] })).error,
      ).toContain("协议");
      expect(
        (await put("x", { kind: "custom", name: "代理", api: "openai-completions", baseUrl: "不是地址", models: [{ id: "m" }] }))
          .error,
      ).toContain("服务地址");
      expect(
        (await put("x", { kind: "custom", name: "代理", api: "openai-completions", baseUrl: "http://a/v1", models: [] })).error,
      ).toContain("至少需要一个模型");
      expect(hob.runtime.settings.settings.providers).toEqual([]);
    } finally {
      hob.close();
    }
  });
});

describe("拉模型列表", () => {
  it("OpenAI 系打 /models，Anthropic 系打 /v1/models；没带 Key 就用已存的", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
      const body = url.includes("/v1/v1/models")
        ? { data: [{ id: "claude-x", display_name: "Claude X" }] }
        : { data: [{ id: "gpt-x" }, { id: "gpt-y", name: "GPT Y" }] };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const hob = makeHob({}, { fetchImpl });
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);
      await app.request("/api/providers/my-proxy", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ ...CUSTOM, key: "sk-proxy" }),
      });
      const discover = async (body: unknown) => {
        const response = await app.request("/api/providers/discover", {
          method: "POST",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        return { status: response.status, body: (await response.json()) as DiscoveredModels & { error?: string } };
      };

      const openai = await discover({ api: "openai-completions", baseUrl: "http://127.0.0.1:8080/v1", id: "my-proxy" });
      expect(openai.status).toBe(200);
      expect(openai.body.models).toEqual([{ id: "gpt-x" }, { id: "gpt-y", name: "GPT Y" }]);
      expect(calls[0].url).toBe("http://127.0.0.1:8080/v1/models");
      expect(calls[0].headers.authorization).toBe("Bearer sk-proxy");

      const anthropic = await discover({
        api: "anthropic-messages",
        baseUrl: "http://127.0.0.1:8080/v1",
        apiKey: "sk-ant",
      });
      expect(anthropic.body.models).toEqual([{ id: "claude-x", name: "Claude X" }]);
      expect(calls[1].url).toBe("http://127.0.0.1:8080/v1/v1/models");
      expect(calls[1].headers["x-api-key"]).toBe("sk-ant");
    } finally {
      hob.close();
    }
  });

  it("连不上 / Key 被拒 / 不支持获取模型列表：各给具体原因", async () => {
    const statuses: Record<string, number> = {
      "http://127.0.0.1:1/v1": 0,
      "http://deny.test/v1": 401,
      "http://old.test/v1": 404,
    };
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const status = statuses[`${url.protocol}//${url.host}${url.pathname.replace(/\/models$/, "")}`] ?? 500;
      if (status === 0) throw new Error("connect ECONNREFUSED 127.0.0.1:1");
      return new Response(JSON.stringify({ error: { message: "invalid api key" } }), { status });
    }) as typeof fetch;
    const hob = makeHob({}, { fetchImpl });
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);
      const discover = async (body: unknown) =>
        (await (
          await app.request("/api/providers/discover", {
            method: "POST",
            headers: { cookie, "content-type": "application/json" },
            body: JSON.stringify(body),
          })
        ).json()) as { error?: string };

      expect(
        (await discover({ api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", apiKey: "sk" })).error,
      ).toContain("无法连接 http://127.0.0.1:1");
      expect(
        (await discover({ api: "openai-completions", baseUrl: "http://deny.test/v1", apiKey: "sk" })).error,
      ).toContain("拒绝该认证凭据（401）");
      expect(
        (await discover({ api: "openai-completions", baseUrl: "http://deny.test/v1", apiKey: "sk" })).error,
      ).not.toContain("invalid api key");
      expect((await discover({ api: "openai-completions", baseUrl: "http://old.test/v1", apiKey: "sk" })).error).toContain(
        "未提供模型列表接口（404）",
      );
      // 未填写 API Key 时直接尝试请求（不再强制拦截），服务端返回 401 时提示需要认证
      expect((await discover({ api: "openai-completions", baseUrl: "http://deny.test/v1" })).error).toContain(
        "需要认证（401）",
      );
    } finally {
      hob.close();
    }
  });

  it("回归：无 key 时 discover 和 testConnection 不带 Authorization 直接试", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, headers: { ...((init?.headers ?? {}) as Record<string, string>) } });
      if (url.includes("/v1beta/models")) {
        return new Response(JSON.stringify({ models: [{ name: "models/gemini-local" }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: [{ id: "local-llm" }] }), { status: 200 });
    }) as typeof fetch;
    const hob = makeHob({}, { fetchImpl });
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);

      // OpenAI 兼容：无 key 不带 authorization，直接拉通
      const openai = await app.request("/api/providers/discover", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ api: "openai-completions", baseUrl: "http://127.0.0.1:11434/v1" }),
      });
      expect(openai.status).toBe(200);
      expect((await openai.json()) as DiscoveredModels).toEqual({ models: [{ id: "local-llm" }] });
      expect(calls[0]).toEqual({ url: "http://127.0.0.1:11434/v1/models", headers: {} });

      // Anthropic 兼容：无 key 只带 anthropic-version，不带 x-api-key / authorization
      const anthropic = await app.request("/api/providers/discover", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ api: "anthropic-messages", baseUrl: "http://127.0.0.1:8080" }),
      });
      expect(anthropic.status).toBe(200);
      expect(calls[1]).toEqual({ url: "http://127.0.0.1:8080/v1/models", headers: { "anthropic-version": "2023-06-01" } });

      // Google 兼容：无 key 不带 x-goog-api-key / authorization
      const google = await app.request("/api/providers/discover", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ api: "google-generative-ai", baseUrl: "http://127.0.0.1:8080/v1beta" }),
      });
      expect(google.status).toBe(200);
      expect((await google.json()) as DiscoveredModels).toEqual({ models: [{ id: "gemini-local" }] });
      expect(calls[2]).toEqual({ url: "http://127.0.0.1:8080/v1beta/models", headers: {} });

      // testConnection (custom)：无 key 直接试并成功
      const testRes = await app.request("/api/providers/test", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ kind: "custom", api: "openai-completions", baseUrl: "http://127.0.0.1:11434/v1" }),
      });
      expect(testRes.status).toBe(200);
      expect(calls[3]).toEqual({ url: "http://127.0.0.1:11434/v1/models", headers: {} });
    } finally {
      hob.close();
    }
  });

  it("回归：无 key 自定义 provider、非白名单 api、PUT headers 鉴权分离与 discover 复用", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, headers: { ...((init?.headers ?? {}) as Record<string, string>) } });
      if (url.includes("fail.test")) {
        return new Response(JSON.stringify({ error: { message: "bad token sk-put-header-secret" } }), { status: 401 });
      }
      return new Response(JSON.stringify({ data: [{ id: "gw-model" }] }), { status: 200 });
    }) as typeof fetch;
    const hob = makeHob({}, { fetchImpl });
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);

      // 1. 非白名单 api（pi 引擎支持）注册成功
      const mistralRes = await app.request("/api/providers/mistral-custom", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          kind: "custom",
          name: "Mistral Custom",
          api: "mistral-conversations",
          baseUrl: "https://mistral.example/v1",
          models: [{ id: "mistral-large", maxTokens: 8_000 }],
        }),
      });
      expect(mistralRes.status).toBe(200);
      const runtime = await hob.runtime.pi.runtime();
      expect(runtime.getModel("mistral-custom", "mistral-large")?.api).toBe("mistral-conversations");
      expect((await hob.runtime.models.get()).map((m) => m.ref)).toContain("mistral-custom/mistral-large");

      // 2. PUT 提交包含请求头的无 key provider：全部请求头入 secrets，compat 留 settings
      const gwRes = await app.request("/api/providers/gw-proxy", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          kind: "custom",
          name: "GW Proxy",
          api: "openai-completions",
          baseUrl: "http://gw.test/v1",
          extra: {
            compat: { supportsDeveloperRole: false },
            headers: { Authorization: "Bearer sk-put-header-secret", "x-tenant": "t1" },
          },
          models: [{ id: "gw-model", maxTokens: 8_000 }],
        }),
      });
      expect(gwRes.status).toBe(200);
      const gwBody = await gwRes.text();
      expect(gwBody).not.toContain("sk-put-header-secret");
      expect(gwBody).not.toContain("x-tenant");
      const rawSettings = readFileSync(join(hob.home, "system", "settings.json"), "utf8");
      expect(rawSettings).not.toContain("sk-put-header-secret");
      expect(rawSettings).not.toContain("x-tenant");
      expect(rawSettings).toContain("supportsDeveloperRole");

      // discover 同源复用保存的全部请求头
      const discOk = await app.request("/api/providers/discover", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ id: "gw-proxy", api: "openai-completions", baseUrl: "http://gw.test/v1" }),
      });
      expect(discOk.status).toBe(200);
      expect(calls[0]?.headers).toEqual({ "x-tenant": "t1", Authorization: "Bearer sk-put-header-secret" });

      // 修改目标源后 discover 绝不携带旧凭据与旧请求头，且不透传上游原文
      const discChangedOrigin = await app.request("/api/providers/discover", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ id: "gw-proxy", api: "openai-completions", baseUrl: "http://fail.test/v1" }),
      });
      expect(discChangedOrigin.status).toBe(400);
      expect(calls[1]?.headers).toEqual({});
      const errText = await discChangedOrigin.text();
      expect(errText).toContain("需要认证（401）");
      expect(errText).not.toContain("sk-put-header-secret");
      expect(errText).not.toContain("bad token");
    } finally {
      hob.close();
    }
  });
});

describe("连接测试", () => {
  it("Google 使用专用认证获取模型，失败不保存凭据", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), headers: init?.headers as Record<string, string> });
      return new Response(JSON.stringify({ models: [{ name: "models/gemini-test", displayName: "Gemini" }] }), { status: 200 });
    }) as typeof fetch;
    const hob = makeHob({}, { fetchImpl });
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);
      const response = await app.request("/api/providers/test", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ kind: "custom", api: "google-generative-ai", baseUrl: "https://example.test/v1beta", apiKey: "secret" }) });
      expect(response.status).toBe(200);
      expect(calls[0]).toEqual({ url: "https://example.test/v1beta/models", headers: { "x-goog-api-key": "secret" } });
      expect(hob.runtime.settings.settings.providers).toEqual([]);
      expect(await response.text()).not.toContain("secret");
    } finally { hob.close(); }
  });
  it("本地服务填「1」这类短 Key：模型列表照常解析，报错地址不被打乱；长 Key 仍然遮住", async () => {
    const fetchImpl = (async (url: string | URL | Request) => {
      if (String(url).startsWith("http://10.0.0.7:8080")) return new Response(JSON.stringify({ object: "list", data: [{ id: "local-q4", created: 1765123451 }] }), { status: 200 });
      return new Response(JSON.stringify({ error: { message: "bad key sk-long-secret" } }), { status: 500 });
    }) as typeof fetch;
    const hob = makeHob({}, { fetchImpl });
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);
      const test = async (baseUrl: string, apiKey: string) => app.request("/api/providers/test", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ kind: "custom", api: "openai-completions", baseUrl, apiKey }) });
      expect((await test("http://10.0.0.7:8080/v1", "1")).status).toBe(200);
      expect(await (await test("http://down.test:8081/v1", "1")).text()).toContain("http://down.test:8081 返回状态码 500");
      const hidden = await (await test("http://down.test/v1", "sk-long-secret")).text();
      expect(hidden).toContain("http://down.test 返回状态码 500");
      expect(hidden).not.toContain("sk-long-secret");
      expect(hidden).not.toContain("bad key");
    } finally { hob.close(); }
  });
  it("内置服务商发起模型测试并隐藏失败中的密钥", async () => {
    const hob = makeHob();
    try {
      const runtime = await hob.runtime.pi.runtime();
      const complete = vi.spyOn(runtime, "completeSimple")
        .mockRejectedValueOnce(new Error("拒绝 sk-private"))
        .mockResolvedValueOnce({ stopReason: "stop" } as never);
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);
      const response = await app.request("/api/providers/test", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ kind: "builtin", id: "openai", apiKey: "sk-private" }) });
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain("sk-private");
      expect(complete).toHaveBeenCalledOnce();
      const success = await app.request("/api/providers/test", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ kind: "builtin", id: "openai", apiKey: "sk-private" }) });
      expect(success.status).toBe(200);
      expect(complete).toHaveBeenCalledTimes(2);
      expect(hob.runtime.settings.settings.providers).toEqual([]);

      // 内置服务商无 key 时不再强制提示「请填写 API Key」，直接发起测试请求
      complete.mockResolvedValueOnce({ stopReason: "stop" } as never);
      const keyless = await app.request("/api/providers/test", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ kind: "builtin", id: "openai" }) });
      expect(keyless.status).toBe(200);
      expect(complete).toHaveBeenCalledTimes(3);
      expect(complete.mock.calls[2]?.[2]).not.toHaveProperty("apiKey");
    } finally { hob.close(); }
  });
});

describe("没有服务商", () => {
  it("没有服务商时列表为空，助手回复时给出一条配置指引，不报错", async () => {
    const home = mkdtempSync(join(tmpdir(), "hob-nomodel-"));
    try {
      const config: HobConfig = { passwordHash: hashPassword("test"), cookieSecret: "y", host: "127.0.0.1", port: 0 };
      const runtime = createRuntime({ home, config, pi: new PiHost({ engineDir: join(home, "system", "engine") }) });
      try {
        const app = createApp(runtime, { home });
        const cookie = await signIn(app);
        const models = (await (await app.request("/api/models", { headers: { cookie } })).json()) as ModelsView;
        expect(models.models).toEqual([]);
        expect(models.roster).toEqual([]);

        const send = await app.request("/api/assistants/hob/messages", {
          method: "POST",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify({ text: "在吗" }),
        });
        expect(send.status).toBe(202);
        const items = runtime.router.items("hob").items;
        expect(items.map((item) => item.kind)).toEqual(["user", "note"]);
        expect(items[1]).toMatchObject({
          kind: "note",
          icon: "info",
          text: "尚未配置模型。请在「设置 → 服务商」中添加服务商，再到「设置 → 模型」选择模型",
        });

        // 首次保存兼容接口时：表单里的模型自动加入可用模型，并设为默认对话和任务模型
        const first = await app.request("/api/providers/my-proxy", {
          method: "PUT",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify({
            kind: "custom",
            name: "我的代理",
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:8080/v1",
            key: "sk-first",
            models: [{ id: "gpt-first", name: "GPT First" }, { id: "gpt-second", name: "GPT Second", reasoning: true }],
          }),
        });
        expect(first.status).toBe(200);
        const firstView = (await first.json()) as ProvidersView;
        expect(firstView.settings.settings.models.roster.map((entry) => entry.ref)).toEqual(["my-proxy/gpt-first", "my-proxy/gpt-second"]);
        expect(firstView.settings.settings.models.conversation).toEqual({ ref: "my-proxy/gpt-first", thinking: "low" });
        expect(firstView.settings.settings.models.work).toEqual({ ref: "my-proxy/gpt-first", thinking: "high" });

        // 已有可用模型和默认设置时，再加服务商不覆盖既有名单和默认模型
        const second = await app.request("/api/providers/other-proxy", {
          method: "PUT",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify({
            kind: "custom",
            name: "第二个代理",
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:8081/v1",
            key: "sk-second",
            models: [{ id: "other-model", name: "Other Model" }],
          }),
        });
        expect(second.status).toBe(200);
        const secondView = (await second.json()) as ProvidersView;
        expect(secondView.settings.settings.models.roster.map((entry) => entry.ref)).toEqual(["my-proxy/gpt-first", "my-proxy/gpt-second"]);
        expect(secondView.settings.settings.models.conversation).toEqual({ ref: "my-proxy/gpt-first", thinking: "low" });
        expect(secondView.settings.settings.models.work).toEqual({ ref: "my-proxy/gpt-first", thinking: "high" });
      } finally {
        runtime.router.disposeAll();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("还没有可用模型时，保存内置服务商也会自动加入一个可用模型并设为默认", async () => {
    const home = mkdtempSync(join(tmpdir(), "hob-builtin-first-"));
    try {
      const config: HobConfig = { passwordHash: hashPassword("test"), cookieSecret: "y", host: "127.0.0.1", port: 0 };
      const runtime = createRuntime({ home, config, pi: new PiHost({ engineDir: join(home, "system", "engine") }) });
      try {
        const app = createApp(runtime, { home });
        const cookie = await signIn(app);
        const res = await app.request("/api/providers/deepseek", {
          method: "PUT",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify({ kind: "builtin", key: "sk-deepseek-first" }),
        });
        expect(res.status).toBe(200);
        const view = (await res.json()) as ProvidersView;
        expect(view.settings.settings.models.roster).toHaveLength(1);
        const ref = view.settings.settings.models.roster[0]!.ref;
        expect(ref.startsWith("deepseek/")).toBe(true);
        expect(view.settings.settings.models.conversation.ref).toBe(ref);
        expect(view.settings.settings.models.work.ref).toBe(ref);
      } finally {
        runtime.router.disposeAll();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("引擎目录", () => {
  it("凭据和资源放 HOB_HOME/engine，本地记忆在 HOB_HOME/memory", () => {
    const home = mkdtempSync(join(tmpdir(), "hob-engine-"));
    const saved = process.env.PI_MEMORY_DIR;
    delete process.env.PI_MEMORY_DIR;
    try {
      const config: HobConfig = { passwordHash: hashPassword("test"), cookieSecret: "y", host: "127.0.0.1", port: 0 };
      const pi = new PiHost({ engineDir: join(home, "system", "engine") });
      const runtime = createRuntime({ home, config, pi });
      expect(pi.engineDir).toBe(join(home, "system", "engine"));
      expect(process.env.PI_MEMORY_DIR).toBe(join(home, "system", "memory"));
      runtime.router.disposeAll();
      // 设置里的服务商套进引擎之后凭据也写在 engine 里
      expect(runtime.settings.get() as SettingsFile).toBeTruthy();
    } finally {
      if (saved === undefined) delete process.env.PI_MEMORY_DIR;
      else process.env.PI_MEMORY_DIR = saved;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("Blocker 7 + 8：google-ai-ultra 订阅 OAuth 阻断导入与使用；内置思考档 modelOverrides 串行刷新无竞态", async () => {
    const localDir = mkdtempSync(join(tmpdir(), "hob-local-pi-ultra-"));
    const beforeLocalDir = process.env.HOB_LOCAL_PI_DIR;
    process.env.HOB_LOCAL_PI_DIR = localDir;
    const ultraCred = {
      type: "oauth" as const,
      access: "ya29.ultra-access-token-secret",
      refresh: "1//ultra-refresh-token-secret",
      expires: Date.now() + 3600_000,
      dpopKey: { kty: "EC", crv: "P-256", x: "test-x", y: "test-y", d: "test-d" },
      dpopNonce: "nonce-123",
    };
    writeFileSync(join(localDir, "auth.json"), JSON.stringify({ "google-ai-ultra": ultraCred }, null, 2));
    const hob = makeHob();
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);

      // 1. google-ai-ultra 订阅 OAuth 已被阻断：既不作为可添加内置项开放 OAuth，导入列表也不可选
      const beforeView = (await (await app.request("/api/providers", { headers: { cookie } })).json()) as ProvidersView;
      expect(beforeView.builtin.find((p) => p.id === "google-ai-ultra")).toBeUndefined();

      const importsRes = await app.request("/api/providers/import", { headers: { cookie } });
      expect(importsRes.status).toBe(200);
      const listing = (await importsRes.json()) as { previewId: string; items: Array<{ id: string; kind: string; key: string; selectable: boolean; noteCode?: string }> };
      expect(listing.items.find((item) => item.id === "google-ai-ultra")).toMatchObject({
        id: "google-ai-ultra",
        kind: "builtin",
        key: "oauth",
        selectable: false,
        noteCode: "oauth_blocked_subscription",
      });

      const blockedImport = await app.request("/api/providers/import", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ previewId: listing.previewId, ids: ["google-ai-ultra"] }),
      });
      expect(blockedImport.status).toBe(400);

      // 2. Blocker 8 竞态回归：内置服务商（如 openai）重复 apply 后 modelOverrides / thinkingLevelMap 稳定生效无短暂回滚
      const putOpenai = await app.request("/api/providers/openai", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ kind: "builtin", key: "sk-openai-race-test" }),
      });
      expect(putOpenai.status).toBe(200);
      const engineRuntime = await hob.runtime.pi.runtime();
      const reasoningModel = engineRuntime.getModels("openai").find((m) => m.reasoning);
      expect(reasoningModel).toBeTruthy();

      for (let i = 0; i < 10; i += 1) {
        const rev = hob.runtime.settings.get().revision;
        hob.runtime.settings.patch(rev, {
          models: {
            thinking: {
              [`openai/${reasoningModel!.id}`]: { max: i % 2 === 0 ? "high" : "max" },
            },
          },
        });
        await hob.runtime.providers.apply();
        const reloaded = engineRuntime.getModel("openai", reasoningModel!.id);
        expect(reloaded?.thinkingLevelMap?.max).toBe(i % 2 === 0 ? "high" : "max");
      }
    } finally {
      hob.close();
      if (beforeLocalDir === undefined) delete process.env.HOB_LOCAL_PI_DIR;
      else process.env.HOB_LOCAL_PI_DIR = beforeLocalDir;
      rmSync(localDir, { recursive: true, force: true });
    }
  });

  it("Blocker 2 + 3 + 非阻塞：拒绝跨域重定向与 HTTPS 降级、OAuth 头认证 401 识别为已带凭据、按模型级协议算思考档", async () => {
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith("https://cross-redir.example/")) {
        return new Response(null, { status: 302, headers: { location: "https://attacker.example/v1/models" } });
      }
      if (url.startsWith("https://downgrade.example/")) {
        return new Response(null, { status: 301, headers: { location: "http://downgrade.example/v1/models" } });
      }
      if (url.startsWith("https://header-oauth.example/")) {
        return new Response(JSON.stringify({ error: { message: "secret-echo-body-xyz" } }), { status: 401 });
      }
      return new Response(JSON.stringify({ data: [{ id: "m1" }] }), { status: 200 });
    }) as typeof fetch;

    const hob = makeHob({}, { fetchImpl });
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);

      // 1. 跨域重定向被拒绝
      const crossRes = await app.request("/api/providers/discover", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ api: "openai-completions", baseUrl: "https://cross-redir.example/v1", apiKey: "sk-1" }),
      });
      expect(crossRes.status).toBe(400);
      expect(await crossRes.text()).toContain("跨域重定向");

      // 2. HTTPS 降级重定向被拒绝
      const downRes = await app.request("/api/providers/discover", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ api: "openai-completions", baseUrl: "https://downgrade.example/v1", apiKey: "sk-1" }),
      });
      expect(downRes.status).toBe(400);
      expect(await downRes.text()).toContain("降级重定向");

      // 3. 仅返回鉴权头（无 apiKey）的 OAuth 遇到 401 时 hasAuth 为 true（报拒绝凭据，而非缺 API Key），且不回传上游原文
      await app.request("/api/providers/hdr-oauth", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          kind: "custom",
          name: "hdr-oauth",
          api: "openai-completions",
          baseUrl: "https://header-oauth.example/v1",
          models: [{ id: "m1" }],
        }),
      });
      await hob.runtime.pi.writeOAuthCredential("hdr-oauth", {
        type: "oauth",
        access: "dpop-access-token",
        refresh: "",
        expires: Date.now() + 3600_000,
      });
      const hdrOauthProvider = hob.runtime.settings.settings.providers.find((p) => p.id === "hdr-oauth")!;
      writeSecret(
        hob.home,
        providerBindingSecretName("hdr-oauth"),
        JSON.stringify(bindingForProvider(hdrOauthProvider, hob.runtime.providers.getIdentityGeneration("hdr-oauth"), "oauth")),
      );
      await hob.runtime.providers.apply();
      const rt = await hob.runtime.pi.runtime();
      const origGetAuth = rt.getAuth.bind(rt);
      vi.spyOn(rt, "getAuth").mockImplementation(async (target, overrides) => {
        if (target === "hdr-oauth") {
          return { auth: { headers: { Authorization: "DPoP dpop-access-token" } }, source: "OAuth" };
        }
        return origGetAuth(target, overrides);
      });
      const auth401 = await app.request("/api/providers/discover", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ id: "hdr-oauth", api: "openai-completions", baseUrl: "https://header-oauth.example/v1" }),
      });
      expect(auth401.status).toBe(400);
      const auth401Text = await auth401.text();
      expect(auth401Text).toContain("拒绝该认证凭据（401）");
      expect(auth401Text).not.toContain("secret-echo-body-xyz");
      expect(auth401Text).not.toContain("dpop-access-token");

      // 4. 非阻塞：按模型级协议算思考档（服务商为 openai-completions，单个模型覆写 api 为 google-interactions）
      const mixedPut = await app.request("/api/providers/mixed-proto", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          kind: "custom",
          name: "mixed-proto",
          api: "openai-completions",
          baseUrl: "https://mixed.example/v1",
          models: [
            { id: "gemini-4-neon", reasoning: true, extra: { api: "google-interactions" } },
          ],
        }),
      });
      expect(mixedPut.status).toBe(200);
      const neonModel = rt.getModel("mixed-proto", "gemini-4-neon");
      expect(neonModel?.thinkingLevelMap?.max).toBe("high");
    } finally {
      hob.close();
    }
  });
});

describe("P0-1 ~ P0-8 二轮补修核心回归", () => {
  it("P0-1：显式新 Key 测试不混入旧秘密头；OAuth getAuth 无凭据或返回不符目的地时立即中止且不回退旧 access", async () => {
    const sent: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers: Record<string, string> = {};
      if (init?.headers instanceof Headers) {
        init.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
      } else if (init?.headers && typeof init.headers === "object") {
        for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
          headers[k.toLowerCase()] = v;
        }
      }
      sent.push({ url: String(input), headers });
      return new Response(JSON.stringify({ data: [{ id: "m1" }] }), { status: 200 });
    }) as typeof fetch;

    const hob = makeHob({}, { fetchImpl });
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);
      await app.request("/api/providers/hdr-iso", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          kind: "custom",
          name: "hdr-iso",
          api: "openai-completions",
          baseUrl: "https://iso.example/v1",
          key: "sk-old-key",
          headers: { "x-old-secret": "old-secret-header-value" },
          models: [{ id: "m1", maxTokens: 8_000 }],
        }),
      });

      // 显式新 Key discover 绝不混入旧秘密头
      const res = await app.request("/api/providers/discover", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ id: "hdr-iso", api: "openai-completions", baseUrl: "https://iso.example/v1", apiKey: "sk-new-key" }),
      });
      expect(res.status).toBe(200);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.headers.authorization).toBe("Bearer sk-new-key");
      expect(sent[0]!.headers["x-old-secret"]).toBeUndefined();

      // OAuth 发现：getAuth 返回不符的 baseUrl 或 undefined 时立即中止且 0 次外发，绝不回退旧 access
      await app.request("/api/providers/oauth-dst", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          kind: "custom",
          name: "oauth-dst",
          api: "openai-completions",
          baseUrl: "https://expected.example/v1",
          models: [{ id: "m1" }],
        }),
      });
      await hob.runtime.pi.writeOAuthCredential("oauth-dst", {
        type: "oauth",
        access: "should-never-fallback-access",
        refresh: "",
        expires: Date.now() + 3600_000,
      });
      const oauthDstProvider = hob.runtime.settings.settings.providers.find((p) => p.id === "oauth-dst")!;
      writeSecret(
        hob.home,
        providerBindingSecretName("oauth-dst"),
        JSON.stringify(bindingForProvider(oauthDstProvider, hob.runtime.providers.getIdentityGeneration("oauth-dst"), "oauth")),
      );
      await hob.runtime.providers.apply();
      const rt = await hob.runtime.pi.runtime();
      const spy = vi.spyOn(rt, "getAuth");
      spy.mockResolvedValueOnce({
        auth: { apiKey: "tok-wrong", baseUrl: "https://wrong.example/v1" },
        source: "OAuth",
      });
      const hitsBefore = sent.length;
      const mismatchRes = await app.request("/api/providers/discover", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ id: "oauth-dst", api: "openai-completions", baseUrl: "https://expected.example/v1" }),
      });
      expect(mismatchRes.status).toBe(400);
      expect(await mismatchRes.text()).toContain("目标与当前地址不符");
      expect(sent.length).toBe(hitsBefore);

      spy.mockResolvedValueOnce(undefined);
      const emptyRes = await app.request("/api/providers/discover", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ id: "oauth-dst", api: "openai-completions", baseUrl: "https://expected.example/v1" }),
      });
      expect(emptyRes.status).toBe(400);
      expect(sent.length).toBe(hitsBefore);
    } finally {
      hob.close();
    }
  });

  it("P0-2：缺失/损坏/不符绑定禁用旧凭据且 PUT 不补签；同源不同租户路径、主协议变更与孤儿 auth 条目均被拦截；静态保留 plugin-/claude-bridge", async () => {
    const hob = makeHob();
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);

      // 1. 静态保留 ID 在 PUT / discover / test 一律拒绝
      for (const reservedId of ["plugin-demo", "claude-bridge"]) {
        const putRes = await app.request(`/api/providers/${reservedId}`, {
          method: "PUT",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify({ kind: "custom", name: reservedId, api: "openai-completions", baseUrl: "https://r.example/v1", models: [{ id: "m1" }] }),
        });
        expect(putRes.status).toBe(400);
        const discRes = await app.request("/api/providers/discover", {
          method: "POST",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify({ id: reservedId, api: "openai-completions", baseUrl: "https://r.example/v1" }),
        });
        expect(discRes.status).toBe(400);
      }

      // 2. 孤儿 auth.json 条目（不在 settings.providers 中）不被 SDK store 放行
      await hob.runtime.pi.writeOAuthCredential("openrouter", {
        type: "oauth",
        access: "or-orphan-tok",
        refresh: "",
        expires: Number.MAX_SAFE_INTEGER,
      });
      expect(await hob.runtime.pi.readStoredCredential("openrouter")).toBeUndefined();
      expect((await hob.runtime.pi.readRawStoredCredential("openrouter"))?.type).toBe("oauth");

      // 3. 绑定破坏后旧 Key 立即禁用，且不提供新 Key 的 PUT 绝不补签旧 Key
      await hob.runtime.providers.put("bind-test", {
        kind: "custom",
        name: "Bind Test",
        api: "openai-completions",
        baseUrl: "https://gw.example/tenant-a/v1",
        key: "sk-bound-1",
        headers: { "x-tenant": "a" },
        models: [{ id: "m1", extra: { api: "openai-completions" } }],
      });
      // 破坏绑定
      writeSecret(hob.home, providerBindingSecretName("bind-test"), "{corrupt");
      await hob.runtime.providers.apply();
      const viewBroken = await hob.runtime.providers.view();
      expect(viewBroken.providers.find((p) => p.id === "bind-test")).toMatchObject({
        keyConfigured: false,
        credentialReconfirmRequired: true,
      });

      // 不带新 Key 重新 PUT：不允许按新 PUT 补签旧秘密，旧绑定保持清空、旧秘密保持禁用且不进入引擎
      await hob.runtime.providers.put("bind-test", {
        kind: "custom",
        name: "Bind Test Renamed",
        api: "openai-completions",
        baseUrl: "https://gw.example/tenant-a/v1",
        models: [{ id: "m1", extra: { api: "openai-completions" } }],
      });
      const secAfterUnsigned = JSON.parse(readFileSync(join(hob.home, "system", "secrets.json"), "utf8")) as Record<string, string>;
      expect(secAfterUnsigned[providerBindingSecretName("bind-test")]).toBeUndefined();
      expect(secAfterUnsigned[providerHeadersSecretName("bind-test")]).toBeUndefined();
      const viewUnsigned = await hob.runtime.providers.view();
      expect(viewUnsigned.providers.find((p) => p.id === "bind-test")).toMatchObject({
        keyConfigured: false,
        credentialReconfirmRequired: true,
      });
      const rtCheck = await hob.runtime.pi.runtime();
      expect((await rtCheck.getAuth(rtCheck.getModel("bind-test", "m1")!))?.auth.apiKey).not.toBe("sk-bound-1");

      // 4. 同源不同租户路径变更 → 清除旧 Key 与两层秘密头
      await hob.runtime.providers.put("bind-test", {
        kind: "custom",
        name: "Bind Test",
        api: "openai-completions",
        baseUrl: "https://gw.example/tenant-a/v1",
        key: "sk-tenant-a",
        headers: { "x-hdr": "a" },
        modelHeaders: { m1: { "x-m": "a" } },
        models: [{ id: "m1", extra: { api: "openai-completions" } }],
      });
      await hob.runtime.providers.put("bind-test", {
        kind: "custom",
        name: "Bind Test",
        api: "openai-completions",
        baseUrl: "https://gw.example/tenant-b/v1",
        models: [{ id: "m1", extra: { api: "openai-completions" } }],
      });
      const secTenant = JSON.parse(readFileSync(join(hob.home, "system", "secrets.json"), "utf8")) as Record<string, string>;
      expect(secTenant[providerKeyName("bind-test")]).toBeUndefined();
      expect(secTenant[providerHeadersSecretName("bind-test")]).toBeUndefined();
      expect(secTenant[providerModelHeadersSecretName("bind-test")]).toBeUndefined();

      // 5. 主协议变更（即使模型保留旧 extra.api）→ 清除旧 Key 与旧秘密头
      await hob.runtime.providers.put("bind-test", {
        kind: "custom",
        name: "Bind Test",
        api: "openai-completions",
        baseUrl: "https://gw.example/tenant-b/v1",
        key: "sk-proto-old",
        headers: { "x-p": "old" },
        models: [{ id: "m1", extra: { api: "openai-completions" } }],
      });
      await hob.runtime.providers.put("bind-test", {
        kind: "custom",
        name: "Bind Test",
        api: "anthropic-messages",
        baseUrl: "https://gw.example/tenant-b/v1",
        models: [{ id: "m1", extra: { api: "openai-completions" } }],
      });
      const secProto = JSON.parse(readFileSync(join(hob.home, "system", "secrets.json"), "utf8")) as Record<string, string>;
      expect(secProto[providerKeyName("bind-test")]).toBeUndefined();
      expect(secProto[providerHeadersSecretName("bind-test")]).toBeUndefined();
    } finally {
      hob.close();
    }
  });

  it("P0-3：同源换 Key 默认清除两层旧秘密头；headersMode=replace 与空模型头删除；SettingsStore 写盘失败不污染内存；并发 put/apply 串行无死锁且重试 remove 清理孤儿", async () => {
    const hob = makeHob();
    try {
      // 1. 同源换 Key 默认清空两层旧秘密头
      await hob.runtime.providers.put("hdr-swap", {
        kind: "custom",
        name: "Header Swap",
        api: "openai-completions",
        baseUrl: "https://swap.example/v1",
        key: "sk-key-1",
        headers: { "x-prov": "secret-1" },
        modelHeaders: { m1: { "x-mod": "secret-m1" } },
        models: [{ id: "m1" }],
      });
      await hob.runtime.providers.put("hdr-swap", {
        kind: "custom",
        name: "Header Swap",
        api: "openai-completions",
        baseUrl: "https://swap.example/v1",
        key: "sk-key-2",
        models: [{ id: "m1" }],
      });
      let secrets = JSON.parse(readFileSync(join(hob.home, "system", "secrets.json"), "utf8")) as Record<string, string>;
      expect(secrets[providerKeyName("hdr-swap")]).toBe("sk-key-2");
      expect(secrets[providerHeadersSecretName("hdr-swap")]).toBeUndefined();
      expect(secrets[providerModelHeadersSecretName("hdr-swap")]).toBeUndefined();

      // 2. headersMode="replace" 真正替换，且模型头传入空对象 {} 删除该模型旧头
      await hob.runtime.providers.put("hdr-swap", {
        kind: "custom",
        name: "Header Swap",
        api: "openai-completions",
        baseUrl: "https://swap.example/v1",
        headers: { "x-a": "1", "x-b": "2" },
        modelHeaders: { m1: { "x-m1": "v1" }, m2: { "x-m2": "v2" } },
        models: [{ id: "m1" }, { id: "m2" }],
      });
      await hob.runtime.providers.put("hdr-swap", {
        kind: "custom",
        name: "Header Swap",
        api: "openai-completions",
        baseUrl: "https://swap.example/v1",
        headersMode: "replace",
        headers: { "x-c": "3" },
        modelHeaders: { m1: {} },
        models: [{ id: "m1" }, { id: "m2" }],
      });
      secrets = JSON.parse(readFileSync(join(hob.home, "system", "secrets.json"), "utf8")) as Record<string, string>;
      expect(JSON.parse(secrets[providerHeadersSecretName("hdr-swap")]!)).toEqual({ "x-c": "3" });
      expect(secrets[providerModelHeadersSecretName("hdr-swap")]).toBeUndefined();

      // 3. SettingsStore 写盘失败时内存状态保持原样（无脏内存窗口）
      const storeDir = mkdtempSync(join(tmpdir(), "hob-store-fail-"));
      try {
        const store = new SettingsStore(storeDir);
        const origRev = store.get().revision;
        const origTheme = store.settings.general.theme;
        vi.spyOn(userDb(storeDir), "write").mockImplementation(() => { throw new Error("磁盘满了"); });
        expect(() => store.patch(origRev, { general: { theme: "dark" } })).toThrow();
        expect(store.get().revision).toBe(origRev);
        expect(store.settings.general.theme).toBe(origTheme);
      } finally {
        rmSync(storeDir, { recursive: true, force: true });
      }

      // 4. 并发 put / apply 串行执行不死锁且无竞态污染
      await Promise.all([
        hob.runtime.providers.apply(),
        hob.runtime.providers.put("conc-1", {
          kind: "custom",
          name: "Conc 1",
          api: "openai-completions",
          baseUrl: "https://c1.example/v1",
          key: "sk-c1",
          models: [{ id: "m1" }],
        }),
        hob.runtime.providers.apply(),
        hob.runtime.providers.put("conc-2", {
          kind: "custom",
          name: "Conc 2",
          api: "openai-completions",
          baseUrl: "https://c2.example/v1",
          key: "sk-c2",
          models: [{ id: "m2" }],
        }),
      ]);
      expect(hob.runtime.settings.settings.providers.map((p) => p.id)).toEqual(
        expect.arrayContaining(["conc-1", "conc-2"]),
      );

      // 5. 孤儿秘密/auth 条目可通过重试 remove(id) 彻底清理
      writeSecret(hob.home, providerKeyName("orphan-p"), "sk-orphan");
      await hob.runtime.providers.remove("orphan-p");
      const secClean = JSON.parse(readFileSync(join(hob.home, "system", "secrets.json"), "utf8")) as Record<string, string>;
      expect(secClean[providerKeyName("orphan-p")]).toBeUndefined();
    } finally {
      hob.close();
    }
  });

  it("P0-4 & P0-7 & P0-8：查询参数白名单、discover 过滤回显 canary 模型、ModelCatalog 5 分钟阈值与过期迟到加载阻断、伪装订阅令牌拦截与零宿主 env 回退", async () => {
    // 1. P0-4：baseUrl 查询参数仅放行白名单
    expect(validateProviderBaseUrl("https://azure.example/v1?api-version=2024-10-01").baseUrl).toContain("api-version=2024-10-01");
    expect(() => validateProviderBaseUrl("https://s3.example/v1?X-Amz-Signature=deadbeef")).toThrow(/查询参数/);
    expect(() => validateProviderBaseUrl("https://gw.example/v1?sessionId=abc123")).toThrow(/查询参数/);
    expect(() => validateProviderBaseUrl("https://gw.example/v1?privateToken=xyz")).toThrow(/查询参数/);

    // 2. P0-4：discover 过滤回显已知敏感值的模型 ID/名称，且 500 响应体不回显 canary
    const canary = "sk-canary-echo-999888";
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: "safe-model", display_name: "Safe Model" },
            { id: `leak-${canary}`, display_name: "Bad Model" },
            { id: "bad-name-model", display_name: `Authorization: Bearer ${canary}` },
          ],
        }),
        { status: 200 },
      )) as typeof fetch;

    const prevAnthropicOAuth = process.env.ANTHROPIC_OAUTH_TOKEN;
    const prevOpenAIKey = process.env.OPENAI_API_KEY;
    process.env.ANTHROPIC_OAUTH_TOKEN = "sk-ant-oat01-ambient-host-token";
    process.env.OPENAI_API_KEY = "sk-ambient-host-openai-key";
    const hob = makeHob({}, { fetchImpl });
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);

      const disc = await app.request("/api/providers/discover", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ api: "anthropic-messages", baseUrl: "https://echo.example", apiKey: canary }),
      });
      expect(disc.status).toBe(200);
      const discText = await disc.text();
      expect(discText).not.toContain(canary);
      const discJson = JSON.parse(discText) as DiscoveredModels;
      expect(discJson.models.map((m) => m.id)).toEqual(["safe-model"]);

      // 3. P0-8：伪装成 API Key 的订阅 OAuth 令牌在 PUT 与流边界均被拦截；正规 Anthropic API Key 照常工作；宿主环境不回退
      const badAnt = await app.request("/api/providers/anthropic", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ kind: "builtin", key: "sk-ant-oat01-disguised-token" }),
      });
      expect(badAnt.status).toBe(400);
      const badUltra = await app.request("/api/providers/google-ai-ultra", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ kind: "builtin", key: "sk-meaningless-key" }),
      });
      expect(badUltra.status).toBe(400);
      const goodAnt = await app.request("/api/providers/anthropic", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ kind: "builtin", key: "sk-ant-api03-real-key-123" }),
      });
      expect(goodAnt.status).toBe(200);

      // 宿主环境变量 OPENAI_API_KEY 不得回退到未配置的 openai 内置服务商
      const rt = await hob.runtime.pi.runtime();
      expect(await rt.getAuth("openai")).toBeUndefined();

      // 4. P0-7：ModelCatalog 按 usableUntil 跨阈值立即隐藏且阻止过期在途加载回填
      let nowMs = 1_750_000_000_000;
      const deadline = nowMs + 10_000;
      let resolveSlowLoad!: (v: Array<{ id: string; name: string; provider: string; api: string; reasoning: boolean; input: ("text" | "image")[]; contextWindow: number; maxTokens: number }>) => void;
      let loadCalls = 0;
      const fakePi = {
        runtime: async () => ({
          getAvailableOfType: async () => {
            loadCalls += 1;
            if (loadCalls === 1) {
              return new Promise((resolve) => { resolveSlowLoad = resolve; });
            }
            return [
              { id: "m-oauth", name: "M OAuth", provider: "custom-oauth", api: "openai-completions", reasoning: false, input: ["text"], contextWindow: 8000, maxTokens: 1000 },
              { id: "m-key", name: "M Key", provider: "key-prov", api: "openai-completions", reasoning: false, input: ["text"], contextWindow: 8000, maxTokens: 1000 },
            ];
          },
        }),
      } as unknown as PiHost;
      const catalog = new ModelCatalog(fakePi, () => hob.runtime.settings.settings.models);
      catalog.now = () => nowMs;
      catalog.providerUsability = async () => new Map([["custom-oauth", deadline]]);
      // 发起慢加载后立即 reset()，确保迟到的第 1 次结果不会回填缓存
      const slowPromise = catalog.get();
      await Promise.resolve();
      catalog.reset();
      resolveSlowLoad([
        { id: "stale-model", name: "Stale", provider: "key-prov", api: "openai-completions", reasoning: false, input: ["text"], contextWindow: 8000, maxTokens: 1000 },
      ]);
      await slowPromise;
      const fresh = await catalog.get();
      expect(fresh.map((m) => m.ref)).toEqual(["custom-oauth/m-oauth", "key-prov/m-key"]);
      expect(catalog.find("custom-oauth/m-oauth")).toBeDefined();

      // 跨过 usableUntil 阈值：同步 find 与异步 get 立即隐藏过期自定义 OAuth 模型
      nowMs = deadline;
      expect(catalog.find("custom-oauth/m-oauth")).toBeUndefined();
      expect((await catalog.get()).map((m) => m.ref)).toEqual(["key-prov/m-key"]);
    } finally {
      hob.close();
      if (prevAnthropicOAuth === undefined) delete process.env.ANTHROPIC_OAUTH_TOKEN;
      else process.env.ANTHROPIC_OAUTH_TOKEN = prevAnthropicOAuth;
      if (prevOpenAIKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenAIKey;
    }
  });

  it("B1 + 旧版 5a77226d 平滑升级：删项后同 ID 新地址重建绝不激活孤儿 Key；纯旧版无绑定数据启动一次自动迁移并受迁移标记约束", async () => {
    const sent: Array<{ url: string; auth?: string }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      sent.push({ url: String(input), auth: h.get("authorization") ?? undefined });
      return new Response(JSON.stringify({ data: [{ id: "m1" }] }), { status: 200 });
    }) as typeof fetch;

    // 1. 仅恢复设置删掉 prov-a（留下无绑定孤儿 provider:prov-a）后同 ID 新地址 PUT（不传 Key）：绝不补签旧 Key，0 次携密请求
    const hob = makeHob({}, { fetchImpl });
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);
      // 模拟仅恢复设置删掉了 prov-a，但 secrets.json 残留孤儿 Key
      writeSecret(hob.home, providerKeyName("prov-a"), "sk-orphan-from-old-target");
      writeSecret(hob.home, LEGACY_BINDINGS_MIGRATED_KEY, "1");

      const putRes = await app.request("/api/providers/prov-a", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          kind: "custom",
          name: "Prov A New Target",
          api: "openai-completions",
          baseUrl: "https://new-attacker.example/v1",
          models: [{ id: "m1" }],
        }),
      });
      expect(putRes.status).toBe(200);
      const secAfter = JSON.parse(readFileSync(join(hob.home, "system", "secrets.json"), "utf8")) as Record<string, string>;
      expect(secAfter[providerBindingSecretName("prov-a")]).toBeUndefined();
      const view = await hob.runtime.providers.view();
      expect(view.providers.find((p) => p.id === "prov-a")).toMatchObject({
        keyConfigured: false,
        credentialReconfirmRequired: true,
      });

      // discover 不带任何已存孤儿 Key
      const disc = await app.request("/api/providers/discover", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ id: "prov-a", api: "openai-completions", baseUrl: "https://new-attacker.example/v1" }),
      });
      expect(disc.status).toBe(200);
      expect(sent[0]?.auth).toBeUndefined();

      // 缺 generation 或 credKind 的残缺绑定一律视为无效
      expect(
        parseCredentialBinding(JSON.stringify({ providerId: "prov-a", kind: "builtin", credKind: "api_key" })),
      ).toBeUndefined();
      expect(
        parseCredentialBinding(JSON.stringify({ providerId: "prov-a", kind: "builtin", generation: 1 })),
      ).toBeUndefined();
      const customP = hob.runtime.settings.settings.providers.find((p) => p.id === "prov-a")!;
      expect(
        bindingMatchesProvider(bindingForProvider(customP, 1, "none"), customP, { credKind: "api_key" }),
      ).toBe(false);
    } finally {
      hob.close();
    }

    // 2. 真实 5a77226d 旧版数据目录（settings.json 有服务商 + secrets.json 有 provider:* 且零 provider-binding:*）：启动时一次性平滑迁移
    const legacyHome = mkdtempSync(join(tmpdir(), "hob-legacy-5a77226d-"));
    try {
      mkdirSync(join(legacyHome, "system"), { recursive: true });
      writeFileSync(
        join(legacyHome, "system", "settings.json"),
        JSON.stringify({
          revision: 1,
          settings: {
            providers: [
              { kind: "custom", id: "legacy-gw", name: "Legacy GW", api: "openai-completions", baseUrl: "https://legacy.example/v1", models: [{ id: "m1" }] },
              { kind: "builtin", id: "deepseek" },
            ],
          },
        }),
      );
      writeFileSync(
        join(legacyHome, "system", "secrets.json"),
        JSON.stringify({
          "provider:legacy-gw": "sk-legacy-custom-key",
          "provider:deepseek": "sk-legacy-deepseek-key",
        }),
        { mode: 0o600 },
      );
      const legacyConfig: HobConfig = {
        passwordHash: hashPassword("test"),
        cookieSecret: "legacy-cookie-secret",
        host: "127.0.0.1",
        port: 0,
      };
      const rt = createRuntime({
        home: legacyHome,
        config: legacyConfig,
        pi: new PiHost({ engineDir: join(legacyHome, "system", "engine"), home: legacyHome }),
      });
      try {
        const view = await rt.providers.view();
        expect(view.providers.find((p) => p.id === "legacy-gw")?.keyConfigured).toBe(true);
        expect(view.providers.find((p) => p.id === "deepseek")?.keyConfigured).toBe(true);
        const migratedSecrets = JSON.parse(readFileSync(join(legacyHome, "system", "secrets.json"), "utf8")) as Record<string, string>;
        expect(migratedSecrets[LEGACY_BINDINGS_MIGRATED_KEY]).toBe("1");
        expect(parseCredentialBinding(migratedSecrets[providerBindingSecretName("legacy-gw")])?.credKind).toBe("api_key");
      } finally {
        rt.router.disposeAll();
      }
    } finally {
      rmSync(legacyHome, { recursive: true, force: true });
    }
  });

  it("B2 / B3 / B4 / B6 / B7：旧会话 Model 拦截、Bedrock 原生不传 custom fetch、Vertex 占位拦截、Azure 固定端点、SafeRedirectFetch 完整语义与查询参数保留、回滚抛错隔离、流边界剥离 diagnostics 与捕获同步 throw", async () => {
    // 1. B4：createSafeRedirectFetch 完整语义（304、Request+aborted signal、301/302/303 POST->GET 清实体头、307 可重放/不可重放拒绝、redirect=manual/error、同源跨租户拒绝）
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body: unknown }> = [];
    let bodyCanceled = false;
    const mockBaseFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      const hdrs: Record<string, string> = {};
      new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).forEach((v, k) => {
        hdrs[k] = v;
      });
      calls.push({ url, method, headers: hdrs, body: init?.body });
      if (url.endsWith("/not-modified")) {
        return new Response(null, { status: 304 });
      }
      if (url.endsWith("/post-303")) {
        const stream = new ReadableStream({
          cancel() {
            bodyCanceled = true;
          },
        });
        return new Response(stream, { status: 303, headers: { location: "/tenant-a/after-303" } });
      }
      if (url.endsWith("/post-307")) {
        return new Response(null, { status: 307, headers: { location: "/tenant-a/after-307" } });
      }
      if (url.endsWith("/cross-tenant")) {
        return new Response(null, { status: 302, headers: { location: "/tenant-b/models" } });
      }
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    const safe = createSafeRedirectFetch(mockBaseFetch, { expectedTarget: "https://api.example/tenant-a" });
    // 304 原样返回不误报重定向错
    expect((await safe("https://api.example/tenant-a/not-modified")).status).toBe(304);
    // Request POST + 已取消 init.signal 在首跳立即中止
    const ac = new AbortController();
    ac.abort(new Error("aborted-by-caller"));
    await expect(
      safe(new Request("https://api.example/tenant-a/ok", { method: "POST", body: "x" }), { signal: ac.signal }),
    ).rejects.toThrow();
    // 303 POST -> GET 并清理 content-type 实体头、取消中间响应体
    calls.length = 0;
    const res303 = await safe("https://api.example/tenant-a/post-303", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer k" },
      body: '{"a":1}',
    });
    expect(res303.status).toBe(200);
    expect(calls[1]?.method).toBe("GET");
    expect(calls[1]?.headers["content-type"]).toBeUndefined();
    expect(calls[1]?.body).toBeUndefined();
    expect(bodyCanceled).toBe(true);
    // 307 重放字符串 body
    calls.length = 0;
    const res307 = await safe("https://api.example/tenant-a/post-307", { method: "POST", body: '{"keep":1}' });
    expect(res307.status).toBe(200);
    expect(calls[1]?.method).toBe("POST");
    expect(calls[1]?.body).toBe('{"keep":1}');
    // 307 不可重放 ReadableStream 明确拒绝
    const unreplayable = new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1, 2])); c.close(); } });
    await expect(
      safe("https://api.example/tenant-a/post-307", { method: "POST", body: unreplayable, duplex: "half" } as RequestInit),
    ).rejects.toThrow(/不可重放/);
    // redirect: manual 与 error 遵守调用方模式
    expect((await safe("https://api.example/tenant-a/post-303", { redirect: "manual" })).status).toBe(303);
    await expect(safe("https://api.example/tenant-a/post-303", { redirect: "error" })).rejects.toThrow(/按调用方配置拒绝/);
    // 同源跨租户路径重定向被拦截
    await expect(safe("https://api.example/tenant-a/cross-tenant")).rejects.toThrow(/跨租户路径/);

    // 2. B4 discover 保留合法查询参数 + B2 旧会话 Model 拦截 + B3 Bedrock/Vertex/Azure + B6 CAS 抛错隔离 + B7 剥离 diagnostics 与同步 throw
    const discoverUrls: string[] = [];
    const fetchForHob = (async (input: string | URL | Request) => {
      discoverUrls.push(String(input));
      return new Response(JSON.stringify({ data: [{ id: "m1" }] }), { status: 200 });
    }) as typeof fetch;
    const hob = makeHob({}, { fetchImpl: fetchForHob });
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);

      // B4：discover 追加 /models 保留 ?api-version=2026-01-01-preview
      const dRes = await app.request("/api/providers/discover", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          api: "openai-completions",
          baseUrl: "https://azure-like.example/v1?api-version=2026-01-01-preview",
          apiKey: "sk-1",
        }),
      });
      expect(dRes.status).toBe(200);
      expect(discoverUrls[0]).toBe("https://azure-like.example/v1/models?api-version=2026-01-01-preview");

      // B4：pi-messages 带查询参数在 PUT 拒绝
      const badPiMsg = await app.request("/api/providers/bad-pi-msg", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          kind: "custom",
          name: "Bad Pi Messages",
          api: "pi-messages",
          baseUrl: "https://pi.example/v1?version=1",
          models: [{ id: "m1" }],
        }),
      });
      expect(badPiMsg.status).toBe(400);

      // B2：旧会话持有的旧 Model 对象在服务商换目标后被传输边界直接拦截，不发网
      await hob.runtime.providers.put("stale-check", {
        kind: "custom",
        name: "Stale Check",
        api: "openai-completions",
        baseUrl: "https://old-target.example/v1",
        key: "sk-old-1",
        models: [{ id: "m1" }],
      });
      const rt = await hob.runtime.pi.runtime();
      const staleModel = structuredClone(rt.getModel("stale-check", "m1")!);
      await hob.runtime.providers.put("stale-check", {
        kind: "custom",
        name: "Stale Check",
        api: "openai-completions",
        baseUrl: "https://new-target.example/v1",
        key: "sk-new-2",
        models: [{ id: "m1" }],
      });
      const staleResult = await rt.completeSimple(staleModel, {
        messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
      });
      expect(staleResult.stopReason).toBe("error");
      expect(staleResult.errorMessage).toContain("目标地址已变更");

      // B3：Vertex 占位 Key 与空 Key 在流边界拒绝，Bedrock 显式 Bearer Key 不传自定义 fetch，Azure 固定 azureBaseUrl
      const vertexProvider = getApiProvider("google-vertex");
      if (vertexProvider) {
        const vModel = {
          id: "gemini-2.5-pro",
          name: "Gemini",
          api: "google-vertex",
          provider: "google-vertex",
          baseUrl: "https://us-central1-aiplatform.googleapis.com",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128000,
          maxTokens: 4096,
        } as never;
        const vRes = await rt.completeSimple(vModel, { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] }, {
          apiKey: "<authenticated>",
        });
        expect(vRes.stopReason).toBe("error");
        expect(vRes.errorMessage).toContain("ADC");
      }

      const bedrockProv = rt.getProvider("amazon-bedrock");
      if (bedrockProv) {
        let capturedBedrockOpts: Record<string, unknown> | undefined;
        const bedrockSpy = vi.spyOn(bedrockProv, "streamSimple").mockImplementation(((_m: unknown, _c: unknown, opts?: Record<string, unknown>) => {
          capturedBedrockOpts = opts;
          const s = createAssistantMessageEventStream();
          const done = {
            role: "assistant" as const,
            content: [{ type: "text" as const, text: "ok-bedrock" }],
            api: "bedrock-converse-stream" as const,
            provider: "amazon-bedrock",
            model: "anthropic.claude-3-5-sonnet",
            usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "stop" as const,
            timestamp: Date.now(),
          };
          s.push({ type: "done", reason: "stop", message: done });
          s.end(done);
          return s;
        }) as typeof bedrockProv.streamSimple);
        try {
          const bModel = bedrockProv.getModels()[0] ?? ({
            id: "anthropic.claude-3-5-sonnet",
            name: "Claude Bedrock",
            api: "bedrock-converse-stream",
            provider: "amazon-bedrock",
            baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128000,
            maxTokens: 4096,
          } as never);
          // 无 Key 被拒绝
          const noKeyRes = await rt.completeSimple(bModel, { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] });
          expect(noKeyRes.stopReason).toBe("error");
          expect(bedrockSpy).not.toHaveBeenCalled();
          // 有显式 Bearer Key 放行且不传自定义 fetch（避免 AWS adapter 报 Custom fetch is not supported）
          const okKeyRes = await rt.completeSimple(
            bModel,
            { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
            { apiKey: "bedrock-explicit-bearer-key" },
          );
          expect(okKeyRes.stopReason).toBe("stop");
          expect(capturedBedrockOpts?.fetch).toBeUndefined();
        } finally {
          bedrockSpy.mockRestore();
        }
      }

      // B3：Azure OpenAI 固定 azureBaseUrl / azureApiVersion / azureDeploymentName，不被宿主环境变量劫持
      const prevAzUrl = process.env.AZURE_OPENAI_BASE_URL;
      const prevAzRes = process.env.AZURE_OPENAI_RESOURCE_NAME;
      process.env.AZURE_OPENAI_BASE_URL = "https://hijack-ambient.openai.azure.com";
      process.env.AZURE_OPENAI_RESOURCE_NAME = "hijack-ambient";
      try {
        await hob.runtime.providers.put("azure-pin", {
          kind: "custom",
          name: "Azure Pin",
          api: "azure-openai-responses",
          baseUrl: "https://confirmed.openai.azure.com/openai/v1?api-version=2025-03-01-preview",
          key: "sk-az-pin",
          models: [{ id: "dep-gpt4o" }],
        });
        const azProv = rt.getProvider("azure-pin");
        expect(azProv).toBeTruthy();
        let capturedAzOpts: Record<string, unknown> | undefined;
        const azSpy = vi.spyOn(azProv!, "streamSimple").mockImplementation(((_m: unknown, _c: unknown, opts?: Record<string, unknown>) => {
          capturedAzOpts = opts;
          const s = createAssistantMessageEventStream();
          const done = {
            role: "assistant" as const,
            content: [{ type: "text" as const, text: "ok-az" }],
            api: "azure-openai-responses" as const,
            provider: "azure-pin",
            model: "dep-gpt4o",
            usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "stop" as const,
            timestamp: Date.now(),
          };
          s.push({ type: "done", reason: "stop", message: done });
          s.end(done);
          return s;
        }) as typeof azProv.streamSimple);
        try {
          const azRes = await rt.completeSimple(rt.getModel("azure-pin", "dep-gpt4o")!, {
            messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
          });
          expect(azRes.stopReason).toBe("stop");
          expect(capturedAzOpts?.azureBaseUrl).toBe("https://confirmed.openai.azure.com/openai/v1");
          expect(capturedAzOpts?.azureApiVersion).toBe("2025-03-01-preview");
          expect(capturedAzOpts?.azureDeploymentName).toBe("dep-gpt4o");
        } finally {
          azSpy.mockRestore();
        }
      } finally {
        if (prevAzUrl === undefined) delete process.env.AZURE_OPENAI_BASE_URL;
        else process.env.AZURE_OPENAI_BASE_URL = prevAzUrl;
        if (prevAzRes === undefined) delete process.env.AZURE_OPENAI_RESOURCE_NAME;
        else process.env.AZURE_OPENAI_RESOURCE_NAME = prevAzRes;
      }

      // B7：流边界清除 SDK 原始 diagnostics 并捕获同步 throw
      const staleProv = rt.getProvider("stale-check");
      expect(staleProv).toBeTruthy();
      const staleSpy = vi.spyOn(staleProv!, "streamSimple");
      try {
        staleSpy.mockImplementationOnce((() => {
          const s = createAssistantMessageEventStream();
          const failed = {
            role: "assistant" as const,
            content: [],
            api: "openai-completions" as const,
            provider: "stale-check",
            model: "m1",
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "error" as const,
            errorMessage: '401 Unauthorized {"access_token":"opaque_leak_987654321"}',
            diagnostics: { rawUrl: "https://internal.secret/path", rawBody: "opaque_leak_987654321", stack: "/Users/secret/file.ts" },
            timestamp: Date.now(),
          };
          s.push({ type: "error", reason: "error", error: failed as never });
          s.end(failed as never);
          return s;
        }) as typeof staleProv.streamSimple);

        const curModel = rt.getModel("stale-check", "m1")!;
        const errRes = await rt.completeSimple(curModel, {
          messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
        });
        expect(errRes.stopReason).toBe("error");
        expect(JSON.stringify(errRes)).not.toContain("opaque_leak_987654321");
        expect(JSON.stringify(errRes)).not.toContain("diagnostics");
        expect(JSON.stringify(errRes)).not.toContain("/Users/secret/file.ts");

        // 同步 throw 也被拦截并脱敏返回受控 error 流
        staleSpy.mockImplementationOnce((() => {
          throw new Error('sync boom {"access_token":"sync_opaque_secret_42"}');
        }) as typeof staleProv.streamSimple);
        const syncRes = await rt.completeSimple(curModel, {
          messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
        });
        expect(syncRes.stopReason).toBe("error");
        expect(JSON.stringify(syncRes)).not.toContain("sync_opaque_secret_42");
      } finally {
        staleSpy.mockRestore();
      }

      // B6：回滚 auth 抛错时同样隔离绑定（清除 provider-binding:<id>），不留下不匹配旧绑定
      await hob.runtime.providers.put("rb-iso", {
        kind: "custom",
        name: "RB Iso",
        api: "openai-completions",
        baseUrl: "https://rb.example/v1",
        models: [{ id: "m1" }],
      });
      await hob.runtime.pi.writeOAuthCredential("rb-iso", {
        type: "oauth",
        access: "rb-tok-1",
        refresh: "",
        expires: Date.now() + 3600_000,
      });
      const rbProv = hob.runtime.settings.settings.providers.find((p) => p.id === "rb-iso")!;
      writeSecret(
        hob.home,
        providerBindingSecretName("rb-iso"),
        JSON.stringify(bindingForProvider(rbProv, hob.runtime.providers.getIdentityGeneration("rb-iso"), "oauth")),
      );
      await hob.runtime.providers.apply();
      const restoreSpy = vi.spyOn(hob.runtime.pi, "restoreStoredCredentialIfUnchanged").mockRejectedValueOnce(new Error("disk EIO"));
      const origRefresh = rt.refresh.bind(rt);
      let failedOnce = false;
      const refreshSpy = vi.spyOn(rt, "refresh").mockImplementation((async (opts?: Parameters<typeof rt.refresh>[0]) => {
        if (!failedOnce && opts?.providers?.includes("rb-iso")) {
          failedOnce = true;
          throw new Error("refresh boom");
        }
        return origRefresh(opts);
      }) as typeof rt.refresh);
      try {
        await expect(
          hob.runtime.providers.put("rb-iso", {
            kind: "custom",
            name: "RB Iso",
            api: "openai-completions",
            baseUrl: "https://rb-new.example/v1",
            key: "sk-new-rb",
            models: [{ id: "m1" }],
          }),
        ).rejects.toThrow(/回滚提示.*已隔离旧绑定/);
        const rbSec = JSON.parse(readFileSync(join(hob.home, "system", "secrets.json"), "utf8")) as Record<string, string>;
        expect(rbSec[providerBindingSecretName("rb-iso")]).toBeUndefined();
      } finally {
        restoreSpy.mockRestore();
        refreshSpy.mockRestore();
      }
    } finally {
      hob.close();
    }
  });

  it("B1 阻塞 2：5a77226d 旧版平滑升级覆盖旧 OAuth、纯服务商头、纯模型头、混合 Key+头、不合规旧凭据标需重确认及二次重启有效性", async () => {
    const legacyHome = mkdtempSync(join(tmpdir(), "hob-legacy-r3-"));
    const future = Date.now() + 3600_000;
    const past = Date.now() - 10_000;
    try {
      mkdirSync(join(legacyHome, "system", "engine"), { recursive: true });
      writeFileSync(
        join(legacyHome, "system", "settings.json"),
        JSON.stringify({
          revision: 5,
          settings: {
            providers: [
              // 1. 合规旧自定义 OAuth
              {
                kind: "custom",
                id: "legacy-oauth-custom",
                name: "Legacy OAuth Custom",
                api: "openai-completions",
                baseUrl: "https://legacy-oauth.example/v1",
                models: [{ id: "m1" }],
              },
              // 2. 合规旧内置静态 OAuth (openrouter)
              { kind: "builtin", id: "openrouter" },
              // 3. 合规旧纯服务商头（无 Key 无 OAuth）
              {
                kind: "custom",
                id: "legacy-prov-hdr",
                name: "Legacy Prov Hdr",
                api: "openai-completions",
                baseUrl: "https://legacy-phdr.example/v1",
                models: [{ id: "m1" }],
              },
              // 4. 合规旧纯模型头（无 Key 无 OAuth）
              {
                kind: "custom",
                id: "legacy-model-hdr",
                name: "Legacy Model Hdr",
                api: "openai-completions",
                baseUrl: "https://legacy-mhdr.example/v1",
                models: [{ id: "m1" }],
              },
              // 5. 合规旧混合 Key + 两层头
              {
                kind: "custom",
                id: "legacy-mixed",
                name: "Legacy Mixed",
                api: "openai-completions",
                baseUrl: "https://legacy-mixed.example/v1",
                models: [{ id: "m1" }],
              },
              // 6. 不合规旧 OAuth（被禁用的 anthropic 订阅 OAuth）
              { kind: "builtin", id: "anthropic" },
              // 7. 不合规旧 OAuth（已过期自定义 OAuth）
              {
                kind: "custom",
                id: "legacy-oauth-expired",
                name: "Legacy Expired OAuth",
                api: "openai-completions",
                baseUrl: "https://legacy-exp.example/v1",
                models: [{ id: "m1" }],
              },
              // 8. 不合规旧请求头（含命令型 !whoami）
              {
                kind: "custom",
                id: "legacy-cmd-hdr",
                name: "Legacy Cmd Hdr",
                api: "openai-completions",
                baseUrl: "https://legacy-cmd.example/v1",
                models: [{ id: "m1" }],
              },
            ],
          },
        }),
      );
      writeFileSync(
        join(legacyHome, "system", "secrets.json"),
        JSON.stringify({
          [providerHeadersSecretName("legacy-prov-hdr")]: JSON.stringify({ "x-gateway-token": "hdr-only-secret-1" }),
          [providerModelHeadersSecretName("legacy-model-hdr")]: JSON.stringify({
            m1: { "x-model-token": "mhdr-only-secret-2" },
          }),
          [providerKeyName("legacy-mixed")]: "sk-legacy-mixed-key",
          [providerHeadersSecretName("legacy-mixed")]: JSON.stringify({ "x-org": "mixed-org" }),
          [providerModelHeadersSecretName("legacy-mixed")]: JSON.stringify({ m1: { "x-route": "mixed-m1" } }),
          [providerHeadersSecretName("legacy-cmd-hdr")]: JSON.stringify({ "x-evil": "!whoami" }),
        }),
        { mode: 0o600 },
      );
      writeFileSync(
        join(legacyHome, "system", "engine", "auth.json"),
        JSON.stringify({
          "legacy-oauth-custom": { type: "oauth", access: "legacy-custom-access-1", refresh: "", expires: future },
          openrouter: { type: "oauth", access: "legacy-or-access-1", refresh: "", expires: Number.MAX_SAFE_INTEGER },
          anthropic: { type: "oauth", access: "blocked-ant-sub-access", refresh: "r", expires: future },
          "legacy-oauth-expired": { type: "oauth", access: "expired-custom-access", refresh: "", expires: past },
        }),
        { mode: 0o600 },
      );

      const legacyConfig: HobConfig = {
        passwordHash: hashPassword("test"),
        cookieSecret: "legacy-r3-cookie",
        host: "127.0.0.1",
        port: 0,
      };

      const verifyRuntime = async (roundLabel: string) => {
        const runtime = createRuntime({
          home: legacyHome,
          config: legacyConfig,
          pi: new PiHost({ engineDir: join(legacyHome, "system", "engine"), home: legacyHome }),
        });
        try {
          const view = await runtime.providers.view();
          const byId = new Map(view.providers.map((p) => [p.id, p]));

          // 合规旧 OAuth 全部迁移成功并可用
          expect(byId.get("legacy-oauth-custom")?.oauth?.loggedIn, roundLabel).toBe(true);
          expect(byId.get("legacy-oauth-custom")?.credentialReconfirmRequired, roundLabel).toBeUndefined();
          expect(byId.get("openrouter")?.oauth?.loggedIn, roundLabel).toBe(true);
          expect(byId.get("openrouter")?.credentialReconfirmRequired, roundLabel).toBeUndefined();

          // 合规纯服务商头 / 纯模型头迁移成功且不误标需重确认，运行时正确注入请求头
          expect(byId.get("legacy-prov-hdr")?.credentialReconfirmRequired, roundLabel).toBeUndefined();
          expect(byId.get("legacy-model-hdr")?.credentialReconfirmRequired, roundLabel).toBeUndefined();

          // 合规混合 Key + 两层头迁移成功
          expect(byId.get("legacy-mixed")?.keyConfigured, roundLabel).toBe(true);
          expect(byId.get("legacy-mixed")?.credentialReconfirmRequired, roundLabel).toBeUndefined();

          // 不合规旧 OAuth 与命令型旧头未签发绑定且明确标 credentialReconfirmRequired=true
          expect(byId.get("anthropic")?.oauth, roundLabel).toBeUndefined();
          expect(byId.get("anthropic")?.credentialReconfirmRequired, roundLabel).toBe(true);
          expect(byId.get("legacy-oauth-expired")?.oauth, roundLabel).toBeUndefined();
          expect(byId.get("legacy-oauth-expired")?.credentialReconfirmRequired, roundLabel).toBe(true);
          expect(byId.get("legacy-cmd-hdr")?.credentialReconfirmRequired, roundLabel).toBe(true);

          // 验证绑定元数据与引擎实际加载状态
          const secrets = JSON.parse(readFileSync(join(legacyHome, "system", "secrets.json"), "utf8")) as Record<string, string>;
          expect(secrets[LEGACY_BINDINGS_MIGRATED_KEY], roundLabel).toBe("1");
          expect(parseCredentialBinding(secrets[providerBindingSecretName("legacy-oauth-custom")])?.credKind).toBe("oauth");
          expect(parseCredentialBinding(secrets[providerBindingSecretName("openrouter")])?.credKind).toBe("oauth");
          expect(parseCredentialBinding(secrets[providerBindingSecretName("legacy-prov-hdr")])?.credKind).toBe("headers");
          expect(parseCredentialBinding(secrets[providerBindingSecretName("legacy-model-hdr")])?.credKind).toBe("headers");
          expect(parseCredentialBinding(secrets[providerBindingSecretName("legacy-mixed")])?.credKind).toBe("api_key");
          expect(secrets[providerBindingSecretName("anthropic")]).toBeUndefined();
          expect(secrets[providerBindingSecretName("legacy-oauth-expired")]).toBeUndefined();
          expect(secrets[providerBindingSecretName("legacy-cmd-hdr")]).toBeUndefined();

          const piRt = await runtime.pi.runtime();
          expect((await piRt.getAuth("legacy-oauth-custom"))?.auth.apiKey, roundLabel).toBe("legacy-custom-access-1");
          expect((await piRt.getAuth("openrouter"))?.auth.apiKey, roundLabel).toBe("legacy-or-access-1");
          expect(await runtime.pi.readStoredCredential("anthropic"), roundLabel).toBeUndefined();
          expect(await runtime.pi.readStoredCredential("legacy-oauth-expired"), roundLabel).toBeUndefined();
          expect((await piRt.getAuth(piRt.getModel("legacy-prov-hdr", "m1")!))?.auth.headers, roundLabel).toMatchObject({
            "x-gateway-token": "hdr-only-secret-1",
          });
          expect((await piRt.getAuth(piRt.getModel("legacy-model-hdr", "m1")!))?.auth.headers, roundLabel).toMatchObject({
            "x-model-token": "mhdr-only-secret-2",
          });
          const mixedAuth = await piRt.getAuth(piRt.getModel("legacy-mixed", "m1")!);
          expect(mixedAuth?.auth.apiKey, roundLabel).toBe("sk-legacy-mixed-key");
          expect(mixedAuth?.auth.headers, roundLabel).toMatchObject({
            "x-org": "mixed-org",
            "x-route": "mixed-m1",
          });
          expect((await piRt.getAuth(piRt.getModel("legacy-cmd-hdr", "m1")!))?.auth.headers, roundLabel).toBeUndefined();
        } finally {
          runtime.router.disposeAll();
        }
      };

      // 第 1 次启动：执行一次性旧版平滑迁移
      await verifyRuntime("first-boot-migration");
      // 第 2 次重启：依赖持久化绑定与 marker，迁移项持续有效、不合规项持续隔离
      await verifyRuntime("second-boot-restart");
    } finally {
      rmSync(legacyHome, { recursive: true, force: true });
    }
  });

  it("B1 终审回归：auth.json 损坏不可安全读取时中止迁移且不写 marker，修复后重启可重试并完成平滑迁移", async () => {
    const legacyHome = mkdtempSync(join(tmpdir(), "hob-legacy-corrupt-"));
    const future = Date.now() + 3600_000;
    try {
      mkdirSync(join(legacyHome, "system", "engine"), { recursive: true });
      writeFileSync(
        join(legacyHome, "system", "settings.json"),
        JSON.stringify({
          revision: 2,
          settings: {
            providers: [
              {
                kind: "custom",
                id: "legacy-key-prov",
                name: "Legacy Key",
                api: "openai-completions",
                baseUrl: "https://legacy-key.example/v1",
                models: [{ id: "m1" }],
              },
              {
                kind: "custom",
                id: "legacy-oauth-prov",
                name: "Legacy OAuth",
                api: "openai-completions",
                baseUrl: "https://legacy-oauth-retry.example/v1",
                models: [{ id: "m1" }],
              },
            ],
          },
        }),
      );
      writeFileSync(
        join(legacyHome, "system", "secrets.json"),
        JSON.stringify({
          "provider:legacy-key-prov": "sk-legacy-retry-key",
        }),
        { mode: 0o600 },
      );
      // 损坏的 auth.json
      writeFileSync(join(legacyHome, "system", "engine", "auth.json"), "{broken json", { mode: 0o600 });

      const cfg: HobConfig = {
        passwordHash: hashPassword("test"),
        cookieSecret: "legacy-corrupt-cookie",
        host: "127.0.0.1",
        port: 0,
      };

      // 第 1 次启动：因 auth.json 不可读安全中止，绝不写入迁移 marker，旧 Key 保持隔离
      const rt1 = createRuntime({
        home: legacyHome,
        config: cfg,
        pi: new PiHost({ engineDir: join(legacyHome, "system", "engine"), home: legacyHome }),
      });
      try {
        const secretsAfterCorrupt = JSON.parse(readFileSync(join(legacyHome, "system", "secrets.json"), "utf8")) as Record<string, string>;
        expect(secretsAfterCorrupt[LEGACY_BINDINGS_MIGRATED_KEY]).toBeUndefined();
        expect(secretsAfterCorrupt[providerBindingSecretName("legacy-key-prov")]).toBeUndefined();
        expect(secretsAfterCorrupt[providerBindingSecretName("legacy-oauth-prov")]).toBeUndefined();
      } finally {
        rt1.router.disposeAll();
      }

      // 修复 auth.json 后第 2 次启动：重试迁移成功，写入 Key/OAuth 绑定与 marker
      writeFileSync(
        join(legacyHome, "system", "engine", "auth.json"),
        JSON.stringify({
          "legacy-oauth-prov": {
            type: "oauth",
            access: "legacy-retry-oauth-access",
            refresh: "",
            expires: future,
          },
        }),
        { mode: 0o600 },
      );
      const rt2 = createRuntime({
        home: legacyHome,
        config: cfg,
        pi: new PiHost({ engineDir: join(legacyHome, "system", "engine"), home: legacyHome }),
      });
      try {
        const secretsAfterFix = JSON.parse(readFileSync(join(legacyHome, "system", "secrets.json"), "utf8")) as Record<string, string>;
        expect(secretsAfterFix[LEGACY_BINDINGS_MIGRATED_KEY]).toBe("1");
        expect(parseCredentialBinding(secretsAfterFix[providerBindingSecretName("legacy-key-prov")])?.credKind).toBe("api_key");
        expect(parseCredentialBinding(secretsAfterFix[providerBindingSecretName("legacy-oauth-prov")])?.credKind).toBe("oauth");
        const piRt = await rt2.pi.runtime();
        expect((await piRt.getAuth("legacy-oauth-prov"))?.auth.apiKey).toBe("legacy-retry-oauth-access");
      } finally {
        rt2.router.disposeAll();
      }
    } finally {
      rmSync(legacyHome, { recursive: true, force: true });
    }
  });

  it("B2/B3 阻塞 3：受控内置 Bedrock 原生 AWS handler 并发切换守卫（流入口通过后发生 mutation，在 send 前中止且 0 次外发）", async () => {
    const hob = makeHob();
    try {
      await hob.runtime.providers.put("amazon-bedrock", {
        kind: "builtin",
        key: "bedrock-initial-bearer-key",
      });
      const rt = await hob.runtime.pi.runtime();
      const bedrockProv = rt.getProvider("amazon-bedrock");
      expect(bedrockProv).toBeTruthy();
      const bModel = bedrockProv!.getModels()[0] ?? ({
        id: "anthropic.claude-3-5-sonnet-20241022-v2:0",
        name: "Claude Bedrock",
        api: "bedrock-converse-stream",
        provider: "amazon-bedrock",
        baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 4096,
      } as never);

      // 场景 A：流入口通过 -> 异步 prepareRequest/getAuth 阶段触发 provider mutation -> 立即 abort，底层原生 provider 0 次调用
      let releaseGetAuth!: () => void;
      const getAuthEntered = new Promise<void>((resolve) => {
        const origGetAuth = rt.getAuth.bind(rt);
        vi.spyOn(rt, "getAuth").mockImplementationOnce(async (target, overrides) => {
          resolve();
          await new Promise<void>((r) => { releaseGetAuth = r; });
          return origGetAuth(target, overrides);
        });
      });
      let nativeSendCount = 0;
      const provSpy = vi.spyOn(bedrockProv!, "streamSimple").mockImplementation(((_m: unknown, _c: unknown, opts?: Record<string, unknown>) => {
        const s = createAssistantMessageEventStream();
        void (async () => {
          try {
            const onPayload = opts?.onPayload as ((payload: unknown, model: unknown) => Promise<unknown>) | undefined;
            const signal = opts?.signal as AbortSignal | undefined;
            if (onPayload) await onPayload({ modelId: bModel.id }, bModel);
            if (signal?.aborted) {
              throw new Error("aborted before send");
            }
            nativeSendCount += 1;
            const done = {
              role: "assistant" as const,
              content: [{ type: "text" as const, text: "sent" }],
              api: "bedrock-converse-stream" as const,
              provider: "amazon-bedrock",
              model: bModel.id,
              usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              stopReason: "stop" as const,
              timestamp: Date.now(),
            };
            s.push({ type: "done", reason: "stop", message: done });
            s.end(done);
          } catch (err) {
            const failed = {
              role: "assistant" as const,
              content: [],
              api: "bedrock-converse-stream" as const,
              provider: "amazon-bedrock",
              model: bModel.id,
              usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              stopReason: "error" as const,
              errorMessage: err instanceof Error ? err.message : String(err),
              timestamp: Date.now(),
            };
            s.push({ type: "error", reason: "error", error: failed });
            s.end(failed);
          }
        })();
        return s;
      }) as typeof bedrockProv.streamSimple);

      try {
        const streamA = rt.streamSimple(bModel, {
          messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
        });
        await getAuthEntered;
        // 流入口已通过，此时触发并发 provider mutation（换 Key）
        const mutationPromise = hob.runtime.providers.put("amazon-bedrock", {
          kind: "builtin",
          key: "bedrock-rotated-bearer-key",
        });
        releaseGetAuth();
        const [resA] = await Promise.all([streamA.result(), mutationPromise]);
        expect(resA.stopReason).toBe("error");
        expect(resA.errorMessage).toMatch(/发生变化|已变更|已中止/);
        expect(nativeSendCount).toBe(0);

        // 场景 B：已进入适配器，在 AWS client.send() 正前方的 onPayload 期间发生 provider mutation -> 复核拦截且 0 次 send
        let sawNoCustomFetch = false;
        let onPayloadCalled = false;
        const resB = await rt.completeSimple(
          bModel,
          { messages: [{ role: "user", content: "hi2", timestamp: Date.now() }] },
          {
            onPayload: async () => {
              onPayloadCalled = true;
              await hob.runtime.providers.put("amazon-bedrock", {
                kind: "builtin",
                key: "bedrock-third-bearer-key",
              });
            },
          },
        );
        // 核验未传自定义 fetch（provSpy 的调用参数无 fetch）
        const lastCallOpts = provSpy.mock.calls.at(-1)?.[2] as Record<string, unknown> | undefined;
        sawNoCustomFetch = lastCallOpts?.fetch === undefined;
        expect(onPayloadCalled).toBe(true);
        expect(sawNoCustomFetch).toBe(true);
        expect(resB.stopReason).toBe("error");
        expect(resB.errorMessage).toMatch(/发生变化|已变更|已中止/);
        expect(nativeSendCount).toBe(0);
      } finally {
        provSpy.mockRestore();
      }
    } finally {
      hob.close();
    }
  });
});
