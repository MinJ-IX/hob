import { chmodSync, mkdirSync, mkdtempSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider, type OAuthCredential, type Provider } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/http.ts";
import { evaluateOAuthCredential, listProviderImports, parseConfigTemplate, scanProviderImports } from "../src/imports.ts";
import { MAX_ENGINE_AUTH_BYTES, pathsOverlap } from "../src/oauth-policy.ts";
import { EngineAuthStore } from "../src/pi.ts";
import { PROVIDER_APIS } from "../src/providers.ts";
import { readSecrets, writeSecret } from "../src/secrets.ts";
import { readSettingsArea, saveSecretField } from "../src/settings-areas.ts";
import type { ProviderImportView, ProvidersView } from "../../shared/types.ts";
import { makeHob } from "./helpers.ts";
import { readFileSync, rmSync, writeFileSync } from "./stored-files.ts";

/** 假的「本机配置」里用到的白名单环境变量（不在 boot.ts 启动清理集合中；预览不读取，仅逐项明确同意后才在提交阶段解析）。 */
const KEY_ENV_NAME = "ZAI_API_KEY";
const KEY_ENV_VALUE = "sk-env-value";

/** 假的「本机配置」：一个引擎目录 + 一个 Lore 目录，内容都是测试造的。 */
function fixture() {
  const piDir = mkdtempSync(join(tmpdir(), "hob-local-pi-"));
  const loreHome = mkdtempSync(join(tmpdir(), "hob-local-lore-"));
  writeFileSync(
    join(piDir, "models.json"),
    JSON.stringify({
      providers: {
        "my-proxy": {
          name: "我的代理",
          api: "openai-completions",
          baseUrl: "https://proxy.example/v1",
          apiKey: "sk-literal",
          compat: { supportsDeveloperRole: false },
          headers: { "x-org": "hob" },
          authHeader: true,
          models: [
            {
              id: "gpt-x",
              name: "GPT X",
              input: ["text", "image"],
              reasoning: true,
              contextWindow: 200_000,
              maxTokens: 32_000,
              compat: { supportsReasoningEffort: false },
              thinkingLevelMap: { medium: "high", xhigh: "xhigh", max: "max" },
              cost: { input: 1, output: 2 },
            },
          ],
        },
        "env-proxy": {
          api: "anthropic-messages",
          baseUrl: "http://127.0.0.1:8080",
          apiKey: `$${KEY_ENV_NAME}`,
          models: [{ id: "claude-x" }],
        },
        "cmd-proxy": {
          api: "openai-completions",
          baseUrl: "https://cmd.example/v1",
          apiKey: "!op read op://hob/key",
          models: [{ id: "m1" }],
        },
        "broken-proxy": {
          api: "openai-completions",
          baseUrl: "https://broken.example/v1",
          models: [],
        },
      },
    }),
  );
  writeFileSync(
    join(piDir, "auth.json"),
    JSON.stringify({
      anthropic: { type: "api_key", key: "sk-ant-literal" },
      openai: { type: "oauth", access: "oauth-access-secret-1", refresh: "oauth-refresh-secret-1", expires: 1 },
      openrouter: { type: "oauth", access: "or-static-oauth-secret", refresh: "", expires: Number.MAX_SAFE_INTEGER },
      deepseek: { type: "oauth", access: "ds-access", refresh: "ds-refresh", expires: Date.now() + 3600_000 },
      "not-a-provider": { type: "api_key", key: "sk-nope" },
    }),
  );
  writeFileSync(join(loreHome, "config.json"), JSON.stringify({ base_url: "http://127.0.0.1:18901", api_token: "lm_local" }));
  return { piDir, loreHome };
}

async function withLocalConfig<T>(dirs: { piDir: string; loreHome: string }, run: () => Promise<T>): Promise<T> {
  const before = { piDir: process.env.HOB_LOCAL_PI_DIR, loreHome: process.env.HOB_LOCAL_LORE_HOME };
  process.env.HOB_LOCAL_PI_DIR = dirs.piDir;
  process.env.HOB_LOCAL_LORE_HOME = dirs.loreHome;
  process.env[KEY_ENV_NAME] = KEY_ENV_VALUE;
  try {
    return await run();
  } finally {
    for (const [key, value] of [
      ["HOB_LOCAL_PI_DIR", before.piDir],
      ["HOB_LOCAL_LORE_HOME", before.loreHome],
      [KEY_ENV_NAME, undefined],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function signedIn(hob: ReturnType<typeof makeHob>) {
  const app = createApp(hob.runtime, { home: hob.home });
  const response = await app.request("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "test" }),
  });
  expect(response.status).toBe(200);
  return { app, cookie: response.headers.get("set-cookie")?.split(";")[0] ?? "" };
}

async function importWithPreview(
  app: ReturnType<typeof createApp>,
  cookie: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const previewRes = await app.request("/api/providers/import", { headers: { cookie } });
  const preview = (await previewRes.json()) as ProviderImportView;
  return app.request("/api/providers/import", {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ previewId: preview.previewId, ...body }),
  });
}

describe("服务商：列出本机能导入的配置", () => {
  it("字段映射、三种 Key、支持 OAuth 的内置服务商可选、不支持 OAuth 或未知内置服务商不可选/不列出", async () => {
    const dirs = fixture();
    const hob = makeHob();
    try {
      const view = await withLocalConfig(dirs, async () => {
        const { app, cookie } = await signedIn(hob);
        const response = await app.request("/api/providers/import", { headers: { cookie } });
        expect(response.status).toBe(200);
        const text = await response.text();
        // 接口返回值里没有 Key 或 OAuth 令牌明文
        expect(text).not.toContain("sk-literal");
        expect(text).not.toContain(KEY_ENV_VALUE);
        expect(text).not.toContain("sk-ant-literal");
        expect(text).not.toContain("oauth-access-secret-1");
        expect(text).not.toContain("oauth-refresh-secret-1");
        return JSON.parse(text) as ProviderImportView;
      });

      expect(view.source).toBe(dirs.piDir);
      const byId = new Map(view.items.map((item) => [item.id, item]));
      expect(byId.get("my-proxy")).toMatchObject({
        kind: "custom",
        api: "openai-completions",
        baseUrl: "https://proxy.example/v1",
        models: 1,
        key: "literal",
        exists: false,
        selectable: true,
      });
      expect(byId.get("my-proxy")?.note).toBeUndefined();
      expect(byId.get("env-proxy")).toMatchObject({
        kind: "custom",
        key: "env",
        envVars: [KEY_ENV_NAME],
        allowedEnvVars: [KEY_ENV_NAME],
        selectable: true,
        noteCode: "env_consent_required",
      });
      // 命令不执行，导入后自己填
      expect(byId.get("cmd-proxy")).toMatchObject({ kind: "custom", key: "command", selectable: true, noteCode: "command_key" });
      expect(byId.get("cmd-proxy")?.note).toContain("命令");
      // 没有模型列表：列出来但不可选
      expect(byId.get("broken-proxy")).toMatchObject({ models: 0, selectable: false });
      expect(byId.get("broken-proxy")?.note).toContain("模型");
      // auth.json：api_key 与非订阅 OAuth（openrouter）可导入；订阅 OAuth（openai）默认关闭不可选；不支持 OAuth 的内置不可选
      expect(byId.get("anthropic")).toMatchObject({ kind: "builtin", key: "literal", selectable: true });
      expect(byId.get("openrouter")).toMatchObject({
        kind: "builtin",
        key: "oauth",
        selectable: true,
        oauth: { loggedIn: true, expired: false, canRefresh: false },
      });
      expect(byId.get("openai")).toMatchObject({
        kind: "builtin",
        key: "oauth",
        selectable: false,
        noteCode: "oauth_subscription_disabled",
      });
      expect(byId.get("deepseek")).toMatchObject({ kind: "builtin", key: "none", selectable: false });
      expect(byId.get("deepseek")?.note).toContain("不支持 OAuth");
      // 引擎不认识的服务商 id 不列
      expect(byId.has("not-a-provider")).toBe(false);
    } finally {
      hob.close();
    }
  });

  it("没有 models.json / auth.json 就是空列表，来源目录照给", async () => {
    const empty = mkdtempSync(join(tmpdir(), "hob-local-empty-"));
    const hob = makeHob();
    try {
      const view = await withLocalConfig({ piDir: empty, loreHome: empty }, async () => {
        const { app, cookie } = await signedIn(hob);
        return (await (await app.request("/api/providers/import", { headers: { cookie } })).json()) as ProviderImportView;
      });
      expect(view).toMatchObject({ source: empty, items: [] });
      expect(typeof view.previewId).toBe("string");
      expect(view.previewId!.length).toBeGreaterThan(0);
    } finally {
      hob.close();
    }
  });
});

describe("服务商：导入", () => {
  it("本机的思考档：写明的键原样进来，没写的不补字符串", () => {
    const piDir = mkdtempSync(join(tmpdir(), "hob-local-thinking-"));
    writeFileSync(
      join(piDir, "models.json"),
      JSON.stringify({
        providers: {
          p: {
            api: "openai-responses",
            baseUrl: "https://p.example/v1",
            models: [{ id: "gpt-x", reasoning: true, thinkingLevelMap: { minimal: null, max: "max" } }],
          },
        },
      }),
    );
    try {
      const candidates = listProviderImports({
        source: piDir,
        existing: new Set(),
        builtinIds: new Set(),
        apis: PROVIDER_APIS,
      });
      expect(candidates[0]?.thinking?.["p/gpt-x"]).toEqual({ minimal: null, max: "max" });
    } finally {
      rmSync(piDir, { recursive: true, force: true });
    }
  });

  it("服务商级和模型级字段原样透传给引擎，Key 进 secrets.json", async () => {
    const dirs = fixture();
    const hob = makeHob();
    try {
      const view = await withLocalConfig(dirs, async () => {
        const { app, cookie } = await signedIn(hob);
        const response = await importWithPreview(app, cookie, {
          ids: ["my-proxy", "env-proxy", "cmd-proxy", "anthropic"],
          allowEnv: { "env-proxy": [KEY_ENV_NAME] },
        });
        expect(response.status).toBe(200);
        const text = await response.text();
        expect(text).not.toContain("sk-literal");
        expect(text).not.toContain("sk-ant-literal");
        return JSON.parse(text) as ProvidersView;
      });

      const mine = view.providers.find((provider) => provider.id === "my-proxy");
      // 服务商用 id 作显示名（和本机那份的 name 无关）
      expect(mine).toMatchObject({ kind: "custom", name: "my-proxy", keyConfigured: true });
      if (mine?.kind !== "custom") throw new Error("导入的不是兼容接口");
      // 所有请求头默认按秘密存 secrets.json，公开 extra 只含白名单非敏感字段（compat / authHeader）
      expect(mine.extra).toEqual({ compat: { supportsDeveloperRole: false }, authHeader: true });
      expect(view.importResults?.map((r) => r.id)).toEqual(["my-proxy", "env-proxy", "cmd-proxy", "anthropic"]);
      expect(mine.models[0]).toMatchObject({
        id: "gpt-x",
        name: "GPT X",
        input: ["text", "image"],
        reasoning: true,
        contextWindow: 200_000,
        maxTokens: 32_000,
      });
      expect(mine.models[0]?.extra).toEqual({
        compat: { supportsReasoningEffort: false },
        cost: { input: 1, output: 2 },
      });
      // 本机那份的 thinkingLevelMap 在导入那一刻复制进 Hob 的自定义思考档，不进 extra
      // （只带本机写明的键；没写的档按 Hob 的默认规则算，不拿档名去补）
      expect(view.settings.settings.models.thinking?.["my-proxy/gpt-x"]).toEqual({
        medium: "high",
        xhigh: "xhigh",
        max: "max",
      });
      // 本机写了 max，gpt 模型这一档也就有了；没写的 off…high 按默认范围
      expect((await hob.runtime.models.get()).find((model) => model.ref === "my-proxy/gpt-x")?.thinkingLevels).toEqual([
        "off",
        "minimal",
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ]);
      // 引擎拿到的是稀疏映射：没改的 off…high 都不写
      expect((await hob.runtime.pi.model("my-proxy/gpt-x")).thinkingLevelMap).toEqual({
        medium: "high",
        xhigh: "xhigh",
        max: "max",
      });

      const secrets = JSON.parse(readFileSync(join(hob.home, "system", "secrets.json"), "utf8")) as Record<string, string>;
      expect(secrets["provider:my-proxy"]).toBe("sk-literal");
      expect(secrets["provider:env-proxy"]).toBe(KEY_ENV_VALUE);
      expect(secrets["provider:anthropic"]).toBe("sk-ant-literal");
      // 命令形式的 Key 不执行、也不写
      expect(secrets["provider:cmd-proxy"]).toBeUndefined();

      // 套进引擎：导入的模型能用了
      const models = await hob.runtime.models.get();
      expect(models.map((model) => model.ref)).toContain("my-proxy/gpt-x");
    } finally {
      hob.close();
    }
  });

  it("同 id 覆盖已有的服务商；来源文件的内容和时间戳不变", async () => {
    const dirs = fixture();
    const modelsPath = join(dirs.piDir, "models.json");
    const authPath = join(dirs.piDir, "auth.json");
    const modelsBefore = readFileSync(modelsPath, "utf8");
    const authBefore = readFileSync(authPath, "utf8");
    const modelsStat = statSync(modelsPath);
    const authStat = statSync(authPath);
    const hob = makeHob();
    try {
      const { app, cookie } = await signedIn(hob);
      // 先自己配一个同 id 的服务商
      const put = await app.request("/api/providers/my-proxy", {
        method: "PUT",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          kind: "custom",
          name: "旧代理",
          api: "openai-completions",
          baseUrl: "https://old.example/v1",
          models: [{ id: "old-model" }],
          key: "sk-old",
        }),
      });
      expect(put.status).toBe(200);

      await withLocalConfig(dirs, async () => {
        const listing = (await (
          await app.request("/api/providers/import", { headers: { cookie } })
        ).json()) as ProviderImportView;
        expect(listing.items.find((item) => item.id === "my-proxy")?.exists).toBe(true);
        const response = await app.request("/api/providers/import", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ previewId: listing.previewId, ids: ["my-proxy"] }),
        });
        expect(response.status).toBe(200);
      });

      const settings = hob.runtime.settings.settings.providers;
      expect(settings).toHaveLength(1);
      const mine = settings[0];
      if (mine?.kind !== "custom") throw new Error("导入的不是兼容接口");
      expect(mine.name).toBe("my-proxy");
      expect(mine.baseUrl).toBe("https://proxy.example/v1");
      expect(mine.models.map((model) => model.id)).toEqual(["gpt-x"]);
      const secrets = JSON.parse(readFileSync(join(hob.home, "system", "secrets.json"), "utf8")) as Record<string, string>;
      expect(secrets["provider:my-proxy"]).toBe("sk-literal");

      // 只读来源：内容和 mtime 都没变
      expect(readFileSync(modelsPath, "utf8")).toBe(modelsBefore);
      expect(readFileSync(authPath, "utf8")).toBe(authBefore);
      expect(statSync(modelsPath).mtimeMs).toBe(modelsStat.mtimeMs);
      expect(statSync(authPath).mtimeMs).toBe(authStat.mtimeMs);
    } finally {
      hob.close();
    }
  });

  it("没选或者选中的都不可导入 → 400", async () => {
    const dirs = fixture();
    const hob = makeHob();
    try {
      const { app, cookie } = await signedIn(hob);
      const post = (body: Record<string, unknown>) => importWithPreview(app, cookie, body);
      expect((await post({ ids: [] })).status).toBe(400);
      await withLocalConfig(dirs, async () => {
        const empty = await post({ ids: [] });
        expect(empty.status).toBe(400);
        const blocked = await post({ ids: ["broken-proxy", "deepseek"] });
        expect(blocked.status).toBe(400);
        expect(((await blocked.json()) as { error: string }).error).toContain("没有可导入");
      });
    } finally {
      hob.close();
    }
  });

  it("回归：无 key 自定义 provider 可直接导入并注册进引擎", async () => {
    const piDir = mkdtempSync(join(tmpdir(), "hob-local-keyless-"));
    const loreHome = mkdtempSync(join(tmpdir(), "hob-local-lore-"));
    writeFileSync(
      join(piDir, "models.json"),
      JSON.stringify({
        providers: {
          "local-ollama": {
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:11434/v1",
            compat: { supportsDeveloperRole: false },
            models: [{ id: "qwen2.5:14b", name: "Qwen 2.5 14B" }],
          },
        },
      }),
    );
    const hob = makeHob();
    try {
      await withLocalConfig({ piDir, loreHome }, async () => {
        const { app, cookie } = await signedIn(hob);
        const listing = (await (
          await app.request("/api/providers/import", { headers: { cookie } })
        ).json()) as ProviderImportView;
        expect(listing.items).toEqual([
          {
            id: "local-ollama",
            kind: "custom",
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:11434/v1",
            targetOrigin: "http://127.0.0.1:11434",
            models: 1,
            key: "none",
            exists: false,
            selectable: true,
          },
        ]);

        const res = await app.request("/api/providers/import", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ previewId: listing.previewId, ids: ["local-ollama"] }),
        });
        expect(res.status).toBe(200);
        const view = (await res.json()) as ProvidersView;
        expect(view.providers.find((p) => p.id === "local-ollama")).toMatchObject({
          kind: "custom",
          id: "local-ollama",
          api: "openai-completions",
          keyConfigured: false,
          extra: { compat: { supportsDeveloperRole: false } },
        });
      });

      const runtime = await hob.runtime.pi.runtime();
      expect(runtime.getModels("local-ollama").map((m) => m.id)).toEqual(["qwen2.5:14b"]);
      expect((await hob.runtime.models.get()).map((m) => m.ref)).toContain("local-ollama/qwen2.5:14b");
      const secretsPath = join(hob.home, "system", "secrets.json");
      const secrets = readFileSync(secretsPath, "utf8");
      expect(secrets).not.toContain("provider:local-ollama");
    } finally {
      hob.close();
      rmSync(piDir, { recursive: true, force: true });
      rmSync(loreHome, { recursive: true, force: true });
    }
  });

  it("回归：非白名单 api 透传（pi 引擎支持则导入成功；引擎不认识时注册报错并给可执行提示）", async () => {
    const piDir = mkdtempSync(join(tmpdir(), "hob-local-nonwhitelist-"));
    const loreHome = mkdtempSync(join(tmpdir(), "hob-local-lore-"));
    writeFileSync(
      join(piDir, "models.json"),
      JSON.stringify({
        providers: {
          "mistral-gw": {
            api: "mistral-conversations",
            baseUrl: "https://mistral.example/v1",
            apiKey: "sk-mistral-secret",
            models: [{ id: "mistral-large-latest", name: "Mistral Large" }],
          },
          "unknown-proto": {
            api: "acme-custom-v9",
            baseUrl: "https://acme.example/v1",
            models: [{ id: "acme-1" }],
          },
        },
      }),
    );
    const hob = makeHob();
    try {
      await withLocalConfig({ piDir, loreHome }, async () => {
        const { app, cookie } = await signedIn(hob);
        const listing = (await (
          await app.request("/api/providers/import", { headers: { cookie } })
        ).json()) as ProviderImportView;
        const byId = new Map(listing.items.map((item) => [item.id, item]));
        expect(byId.get("mistral-gw")).toMatchObject({
          kind: "custom",
          api: "mistral-conversations",
          selectable: true,
        });
        expect(byId.get("unknown-proto")).toMatchObject({
          kind: "custom",
          api: "acme-custom-v9",
          selectable: true,
        });

        // 引擎认识的非白名单协议：导入并注册成功
        const ok = await app.request("/api/providers/import", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ previewId: listing.previewId, ids: ["mistral-gw"] }),
        });
        expect(ok.status).toBe(200);
        const runtime = await hob.runtime.pi.runtime();
        expect(runtime.getModel("mistral-gw", "mistral-large-latest")?.api).toBe("mistral-conversations");
        expect((await hob.runtime.models.get()).map((m) => m.ref)).toContain("mistral-gw/mistral-large-latest");

        // 引擎不认识的协议：注册报错并给出可执行提示，且不污染 settings
        const bad = await importWithPreview(app, cookie, { ids: ["unknown-proto"] });
        expect(bad.status).toBe(400);
        const err = ((await bad.json()) as { error: string }).error;
        expect(err).toContain("acme-custom-v9");
        expect(err).toContain("openai-completions");
        expect(err).toContain("修改服务商");
        expect(hob.runtime.settings.settings.providers.some((p) => p.id === "unknown-proto")).toBe(false);
      });
    } finally {
      hob.close();
      rmSync(piDir, { recursive: true, force: true });
      rmSync(loreHome, { recursive: true, force: true });
    }
  });

  it("回归：全部请求头（含普通头与鉴权头）默认按秘密写入 secrets，不落公开 settings，经白名单+同意解析环境变量并运行时安全注入", async () => {
    const piDir = mkdtempSync(join(tmpdir(), "hob-local-headers-"));
    const loreHome = mkdtempSync(join(tmpdir(), "hob-local-lore-"));
    writeFileSync(
      join(piDir, "models.json"),
      JSON.stringify({
        providers: {
          "corp-gw": {
            api: "anthropic-messages",
            baseUrl: "https://gw.corp.example",
            compat: { supportsDeveloperRole: false, maxTokensField: "max_tokens" },
            headers: {
              Authorization: "Bearer sk-bearer-header-secret",
              "X-API-Key": `$${KEY_ENV_NAME}`,
              "x-auth-token": "tok-custom-header-secret",
              "x-org": "hob-team",
              "anthropic-beta": "prompt-caching-2024-07-31",
            },
            models: [
              {
                id: "claude-gw",
                name: "Claude GW",
                compat: { supportsReasoningEffort: false },
                headers: {
                  "x-api-key": "sk-model-header-secret",
                  "x-route": "fast",
                },
              },
            ],
          },
        },
      }),
    );
    const hob = makeHob();
    try {
      await withLocalConfig({ piDir, loreHome }, async () => {
        const { app, cookie } = await signedIn(hob);
        const listRes = await app.request("/api/providers/import", { headers: { cookie } });
        expect(listRes.status).toBe(200);
        const listText = await listRes.text();
        expect(listText).not.toContain("sk-bearer-header-secret");
        expect(listText).not.toContain(KEY_ENV_VALUE);
        expect(listText).not.toContain("tok-custom-header-secret");
        expect(listText).not.toContain("sk-model-header-secret");
        expect(listText).not.toContain("hob-team");

        const importRes = await importWithPreview(app, cookie, {
          ids: ["corp-gw"],
          allowEnv: { "corp-gw": [KEY_ENV_NAME] },
        });
        expect(importRes.status).toBe(200);
        const importText = await importRes.text();
        expect(importText).not.toContain("sk-bearer-header-secret");
        expect(importText).not.toContain(KEY_ENV_VALUE);
        expect(importText).not.toContain("tok-custom-header-secret");
        expect(importText).not.toContain("sk-model-header-secret");
        expect(importText).not.toContain("hob-team");

        // settings.json：compat 按白名单保留，所有 headers（含普通头）均绝不落公开设置
        const rawSettings = readFileSync(join(hob.home, "system", "settings.json"), "utf8");
        expect(rawSettings).not.toContain("sk-bearer-header-secret");
        expect(rawSettings).not.toContain(KEY_ENV_VALUE);
        expect(rawSettings).not.toContain("tok-custom-header-secret");
        expect(rawSettings).not.toContain("sk-model-header-secret");
        expect(rawSettings).not.toContain("hob-team");
        expect(rawSettings).not.toContain("x-route");
        expect(rawSettings).not.toContain("Authorization");
        expect(rawSettings).not.toContain("X-API-Key");

        const saved = hob.runtime.settings.settings.providers.find((p) => p.id === "corp-gw");
        if (saved?.kind !== "custom") throw new Error("未找到导入的 corp-gw");
        expect(saved.extra).toEqual({
          compat: { supportsDeveloperRole: false, maxTokensField: "max_tokens" },
        });
        expect(saved.models[0]?.extra).toEqual({
          compat: { supportsReasoningEffort: false },
        });

        // secrets.json：所有服务商头与模型头均分离存储
        const secrets = JSON.parse(readFileSync(join(hob.home, "system", "secrets.json"), "utf8")) as Record<string, string>;
        expect(JSON.parse(secrets["provider-headers:corp-gw"]!)).toEqual({
          Authorization: "Bearer sk-bearer-header-secret",
          "X-API-Key": KEY_ENV_VALUE,
          "x-auth-token": "tok-custom-header-secret",
          "x-org": "hob-team",
          "anthropic-beta": "prompt-caching-2024-07-31",
        });
        expect(JSON.parse(secrets["provider-model-headers:corp-gw"]!)).toEqual({
          "claude-gw": { "x-api-key": "sk-model-header-secret", "x-route": "fast" },
        });

        // pi 引擎注册时恢复全部 headers 与 compat，且模型可用
        const runtime = await hob.runtime.pi.runtime();
        const registered = runtime.getRegisteredProviderConfig("corp-gw");
        expect(registered?.compat).toEqual({ supportsDeveloperRole: false, maxTokensField: "max_tokens" });
        const model = runtime.getModel("corp-gw", "claude-gw");
        expect(model).toBeTruthy();
        const auth = await runtime.getAuth(model!);
        expect(auth?.auth.headers).toMatchObject({
          "x-org": "hob-team",
          "anthropic-beta": "prompt-caching-2024-07-31",
          Authorization: "Bearer sk-bearer-header-secret",
          "x-auth-token": "tok-custom-header-secret",
          "x-route": "fast",
          "x-api-key": "sk-model-header-secret",
        });
        expect((await hob.runtime.models.get()).map((m) => m.ref)).toContain("corp-gw/claude-gw");

        // 删除服务商时一并清理全部 header secrets
        const del = await app.request("/api/providers/corp-gw", { method: "DELETE", headers: { cookie } });
        expect(del.status).toBe(200);
        const afterSecrets = JSON.parse(readFileSync(join(hob.home, "system", "secrets.json"), "utf8")) as Record<string, string>;
        expect(afterSecrets["provider-headers:corp-gw"]).toBeUndefined();
        expect(afterSecrets["provider-model-headers:corp-gw"]).toBeUndefined();
      });
    } finally {
      hob.close();
      rmSync(piDir, { recursive: true, force: true });
      rmSync(loreHome, { recursive: true, force: true });
    }
  });

  it("订阅 OAuth（openai-codex）默认关闭；仅显式纳入白名单时可导入到 0600 auth.json（0700 目录），且不进 settings/secrets", async () => {
    const piDir = mkdtempSync(join(tmpdir(), "hob-local-oauth-"));
    const loreHome = mkdtempSync(join(tmpdir(), "hob-local-lore-"));
    const expires = Date.now() + 2 * 60 * 60 * 1000;
    const codexCred: OAuthCredential = {
      type: "oauth",
      access: "eyJ-fake-codex-access-token-secret",
      refresh: "rt-fake-codex-refresh-token-secret",
      expires,
      accountId: "acct_codex_12345",
    };
    const localAuthPath = join(piDir, "auth.json");
    writeFileSync(localAuthPath, JSON.stringify({ "openai-codex": codexCred }, null, 2));
    const localAuthBefore = readFileSync(localAuthPath, "utf8");
    const localAuthMtime = statSync(localAuthPath).mtimeMs;

    // 默认未放开白名单时：openai-codex 不可选且禁止 POST 导入
    const defaultHob = makeHob();
    try {
      await withLocalConfig({ piDir, loreHome }, async () => {
        const { app, cookie } = await signedIn(defaultHob);
        const listRes = await app.request("/api/providers/import", { headers: { cookie } });
        expect(listRes.status).toBe(200);
        const listing = (await listRes.json()) as ProviderImportView;
        expect(listing.items.find((item) => item.id === "openai-codex")).toMatchObject({
          id: "openai-codex",
          kind: "builtin",
          key: "oauth",
          selectable: false,
          noteCode: "oauth_subscription_disabled",
        });
        const blockedPost = await app.request("/api/providers/import", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ ids: ["openai-codex"] }),
        });
        expect(blockedPost.status).toBe(400);
      });
    } finally {
      defaultHob.close();
    }

    // 显式白名单开放 openai-codex 后：正常导入、落盘 0600（0700 目录）、模型可用
    const hob = makeHob({}, { allowedSubscriptionOAuth: new Set(["openai-codex"]) });
    try {
      await withLocalConfig({ piDir, loreHome }, async () => {
        const { app, cookie } = await signedIn(hob);

        const listRes = await app.request("/api/providers/import", { headers: { cookie } });
        expect(listRes.status).toBe(200);
        const listText = await listRes.text();
        expect(listText).not.toContain(codexCred.access);
        expect(listText).not.toContain(codexCred.refresh);
        expect(listText).not.toContain("acct_codex_12345");
        const listing = JSON.parse(listText) as ProviderImportView;
        const codexItem = listing.items.find((item) => item.id === "openai-codex");
        expect(codexItem).toMatchObject({
          id: "openai-codex",
          kind: "builtin",
          key: "oauth",
          exists: false,
          selectable: true,
          oauth: {
            loggedIn: true,
            expired: false,
            canRefresh: true,
            expiresAt: new Date(expires).toISOString(),
            usableUntil: new Date(expires).toISOString(),
          },
        });
        expect(codexItem!.models).toBeGreaterThan(0);

        const importRes = await app.request("/api/providers/import", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ previewId: listing.previewId, ids: ["openai-codex"] }),
        });
        expect(importRes.status).toBe(200);
        const importText = await importRes.text();
        expect(importText).not.toContain(codexCred.access);
        expect(importText).not.toContain(codexCred.refresh);
        const providersView = JSON.parse(importText) as ProvidersView;
        const codexProvider = providersView.providers.find((p) => p.id === "openai-codex");
        expect(codexProvider).toEqual({
          kind: "builtin",
          id: "openai-codex",
          keyConfigured: false,
          oauth: {
            loggedIn: true,
            expired: false,
            canRefresh: true,
            expiresAt: new Date(expires).toISOString(),
            usableUntil: new Date(expires).toISOString(),
          },
        });
        expect(providersView.models["openai-codex"]?.length).toBeGreaterThan(0);
        expect(providersView.builtin.find((b) => b.id === "openai-codex")).toMatchObject({
          id: "openai-codex",
          supportsApiKey: false,
          supportsOAuth: true,
        });

        const engineDirPath = join(hob.home, "system", "engine");
        const engineAuthPath = join(engineDirPath, "auth.json");
        expect(statSync(engineDirPath).mode & 0o777).toBe(0o700);
        expect(statSync(engineAuthPath).mode & 0o777).toBe(0o600);
        const engineAuth = JSON.parse(readFileSync(engineAuthPath, "utf8")) as Record<string, unknown>;
        expect(engineAuth["openai-codex"]).toEqual(codexCred);

        const rawSettings = readFileSync(join(hob.home, "system", "settings.json"), "utf8");
        expect(rawSettings).not.toContain(codexCred.access);
        expect(rawSettings).not.toContain(codexCred.refresh);
        const secretsPath = join(hob.home, "system", "secrets.json");
        const rawSecrets = readFileSync(secretsPath, "utf8");
        expect(rawSecrets).not.toContain(codexCred.access);
        expect(rawSecrets).not.toContain(codexCred.refresh);
        expect(rawSecrets).not.toContain("provider:openai-codex");

        expect(readFileSync(localAuthPath, "utf8")).toBe(localAuthBefore);
        expect(statSync(localAuthPath).mtimeMs).toBe(localAuthMtime);

        const catalogModels = await hob.runtime.models.get();
        const codexCatalogModels = catalogModels.filter((m) => m.provider === "openai-codex");
        expect(codexCatalogModels.length).toBeGreaterThan(0);
        const runtime = await hob.runtime.pi.runtime();
        expect(runtime.isUsingOAuth("openai-codex")).toBe(true);
        const sampleModel = runtime.getModels("openai-codex")[0]!;
        const resolvedAuth = await runtime.getAuth(sampleModel);
        expect(resolvedAuth?.source).toBe("OAuth");
        expect(resolvedAuth?.auth.apiKey).toBe(codexCred.access);

        const delRes = await app.request("/api/providers/openai-codex", { method: "DELETE", headers: { cookie } });
        expect(delRes.status).toBe(200);
        const afterEngineAuth = JSON.parse(readFileSync(engineAuthPath, "utf8")) as Record<string, unknown>;
        expect(afterEngineAuth["openai-codex"]).toBeUndefined();
        expect((await hob.runtime.models.get()).some((m) => m.provider === "openai-codex")).toBe(false);
      });
    } finally {
      hob.close();
      rmSync(piDir, { recursive: true, force: true });
      rmSync(loreHome, { recursive: true, force: true });
    }
  });

  it("过期 OAuth 凭据自动 refresh 成功时写回 0600 auth.json；refresh 失败时给出重新登录提示且不泄密", async () => {
    const piDir = mkdtempSync(join(tmpdir(), "hob-local-oauth-refresh-"));
    const loreHome = mkdtempSync(join(tmpdir(), "hob-local-lore-"));
    const expiredAccess = "eyJ-expired-access-secret-999";
    const expiredRefresh = "rt-expired-refresh-secret-999";
    const rotatedAccess = "eyJ-rotated-access-secret-888";
    const rotatedRefresh = "rt-rotated-refresh-secret-888";
    const futureExpires = Date.now() + 3600_000;
    let shouldFailRefresh = true;

    const fakeOAuthProvider: Provider = createProvider({
      id: "fake-oauth-plan",
      name: "Fake OAuth Plan",
      baseUrl: "https://oauth.example/v1",
      auth: {
        oauth: {
          name: "Fake OAuth",
          isSubscription: true,
          async login() {
            throw new Error("not used");
          },
          async refresh(cred) {
            if (shouldFailRefresh) {
              throw new Error(`token refresh failed (400): invalid_grant for ${cred.refresh}`);
            }
            return {
              ...cred,
              access: rotatedAccess,
              refresh: rotatedRefresh,
              expires: futureExpires,
            };
          },
          async toAuth(cred) {
            return { apiKey: cred.access };
          },
        },
      },
      models: [
        {
          id: "plan-1",
          name: "Plan 1",
          api: "openai-responses",
          provider: "fake-oauth-plan",
          baseUrl: "https://oauth.example/v1",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 8_192,
        },
      ],
      api: {
        stream(model) {
          const stream = createAssistantMessageEventStream();
          const msg = {
            role: "assistant" as const,
            content: [{ type: "text" as const, text: "ok" }],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "stop" as const,
            timestamp: Date.now(),
          };
          queueMicrotask(() => {
            stream.push({ type: "done", reason: "stop", message: msg });
            stream.end(msg);
          });
          return stream;
        },
        streamSimple(model) {
          return this.stream(model, { messages: [] });
        },
      },
    });

    writeFileSync(
      join(piDir, "auth.json"),
      JSON.stringify({
        "fake-oauth-plan": {
          type: "oauth",
          access: expiredAccess,
          refresh: expiredRefresh,
          expires: Date.now() - 60_000,
          accountId: "acct_test",
        },
      }),
    );

    const hob = makeHob({}, { allowedSubscriptionOAuth: new Set(["fake-oauth-plan"]) });
    try {
      const runtime = await hob.runtime.pi.runtime();
      runtime.registerNativeProvider(fakeOAuthProvider);

      await withLocalConfig({ piDir, loreHome }, async () => {
        const { app, cookie } = await signedIn(hob);
        const importRes = await importWithPreview(app, cookie, { ids: ["fake-oauth-plan"] });
        expect(importRes.status).toBe(200);

        // 1. 过期且 refresh 失败：testConnection 返回重新登录提示，绝不暴露 access/refresh 明文
        const testFail = await app.request("/api/providers/test", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ kind: "builtin", id: "fake-oauth-plan" }),
        });
        expect(testFail.status).toBe(400);
        const failText = await testFail.text();
        expect(failText).toContain("重新登录");
        expect(failText).toContain("从本机导入");
        expect(failText).not.toContain(expiredAccess);
        expect(failText).not.toContain(expiredRefresh);

        // 2. GET /api/providers 反映 refreshFailed 状态与结构化 errorCode，且查询状态不会误清失败记录
        const afterFailView = (await (await app.request("/api/providers", { headers: { cookie } })).json()) as ProvidersView;
        const failedProv = afterFailView.providers.find((p) => p.id === "fake-oauth-plan");
        expect(failedProv?.oauth).toMatchObject({
          loggedIn: true,
          expired: true,
          canRefresh: true,
          refreshFailed: true,
          errorCode: "refresh_revoked",
        });
        expect(failedProv?.oauth?.error).toContain("重新登录");

        // 3. 当 refresh 恢复成功时：自动 refresh 并把轮换后的新凭据写回引擎 auth.json（0600），清除失败状态
        shouldFailRefresh = false;
        const testOk = await app.request("/api/providers/test", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ kind: "builtin", id: "fake-oauth-plan" }),
        });
        expect(testOk.status).toBe(200);

        const engineAuthPath = join(hob.home, "system", "engine", "auth.json");
        expect(statSync(engineAuthPath).mode & 0o777).toBe(0o600);
        const engineAuth = JSON.parse(readFileSync(engineAuthPath, "utf8")) as Record<string, OAuthCredential>;
        expect(engineAuth["fake-oauth-plan"]).toMatchObject({
          type: "oauth",
          access: rotatedAccess,
          refresh: rotatedRefresh,
          expires: futureExpires,
          accountId: "acct_test",
        });

        const afterOkView = (await (await app.request("/api/providers", { headers: { cookie } })).json()) as ProvidersView;
        const okProv = afterOkView.providers.find((p) => p.id === "fake-oauth-plan");
        expect(okProv?.oauth).toEqual({
          loggedIn: true,
          expired: false,
          canRefresh: true,
          expiresAt: new Date(futureExpires).toISOString(),
          usableUntil: new Date(futureExpires).toISOString(),
        });
      });
    } finally {
      hob.close();
      rmSync(piDir, { recursive: true, force: true });
      rmSync(loreHome, { recursive: true, force: true });
    }
  });

  it("纯自定义 provider 合并 auth.json 的 OAuth 凭据（有效 / 过期有 refresh 不可导入 / 距过期不足 5 分钟不可导入 / 字段不全），清空无用 refresh token 并返回真实刷新能力", async () => {
    const piDir = mkdtempSync(join(tmpdir(), "hob-local-custom-oauth-"));
    const loreHome = mkdtempSync(join(tmpdir(), "hob-local-lore-"));
    const validExpires = Date.now() + 2 * 60 * 60 * 1000;
    const nearThresholdExpires = Date.now() + 3 * 60 * 1000; // 距过期仅 3 分钟（≤ 5 分钟不可刷新窗口）
    const expiredAt = Date.now() - 60_000;
    const validAccess = "eyJ-fake-wizard-valid-access-secret";
    const validRefresh = "rt-fake-wizard-valid-refresh-secret";
    const expAccess = "eyJ-fake-wizard-expired-access-secret";
    const expRefresh = "rt-fake-wizard-expired-refresh-secret";
    const nearAccess = "eyJ-fake-wizard-near-access-secret";

    const localModelsPath = join(piDir, "models.json");
    const localAuthPath = join(piDir, "auth.json");
    writeFileSync(
      localModelsPath,
      JSON.stringify({
        providers: {
          "wizard-local": {
            name: "Wizard Local",
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:9000/v1",
            models: [{ id: "wizard-gpt", name: "Wizard GPT" }],
          },
          "wizard-expired-refresh": {
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:9001/v1",
            models: [{ id: "wizard-exp" }],
          },
          "wizard-near-5min": {
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:9002/v1",
            models: [{ id: "wizard-near" }],
          },
          "wizard-bad-oauth": {
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:9003/v1",
            models: [{ id: "wizard-bad" }],
          },
        },
      }),
    );
    writeFileSync(
      localAuthPath,
      JSON.stringify({
        "wizard-local": {
          type: "oauth",
          access: validAccess,
          refresh: validRefresh,
          expires: validExpires,
        },
        "wizard-expired-refresh": {
          type: "oauth",
          access: expAccess,
          refresh: expRefresh,
          expires: expiredAt,
        },
        "wizard-near-5min": {
          type: "oauth",
          access: nearAccess,
          refresh: "rt-unused",
          expires: nearThresholdExpires,
        },
        "wizard-bad-oauth": {
          type: "oauth",
          access: "",
          expires: validExpires,
        },
      }),
    );
    const modelsBefore = readFileSync(localModelsPath, "utf8");
    const authBefore = readFileSync(localAuthPath, "utf8");
    const modelsMtime = statSync(localModelsPath).mtimeMs;
    const authMtime = statSync(localAuthPath).mtimeMs;

    const testFetchCalls: { url: string; headers: Record<string, string> }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      testFetchCalls.push({
        url: String(input),
        headers: { ...((init?.headers ?? {}) as Record<string, string>) },
      });
      return new Response(JSON.stringify({ data: [{ id: "wizard-gpt" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const hob = makeHob({}, { fetchImpl });
    try {
      await withLocalConfig({ piDir, loreHome }, async () => {
        const { app, cookie } = await signedIn(hob);

        const listRes = await app.request("/api/providers/import", { headers: { cookie } });
        expect(listRes.status).toBe(200);
        const listText = await listRes.text();
        expect(listText).not.toContain(validAccess);
        expect(listText).not.toContain(validRefresh);
        expect(listText).not.toContain(expAccess);
        expect(listText).not.toContain(expRefresh);
        expect(listText).not.toContain(nearAccess);
        const listing = JSON.parse(listText) as ProviderImportView;
        const byId = new Map(listing.items.map((item) => [item.id, item]));

        const expectedUsableUntil = new Date(validExpires - 5 * 60 * 1000).toISOString();
        expect(byId.get("wizard-local")).toMatchObject({
          id: "wizard-local",
          kind: "custom",
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:9000/v1",
          targetOrigin: "http://127.0.0.1:9000",
          models: 1,
          key: "oauth",
          selectable: true,
          noteCode: "oauth_custom_no_refresh",
          oauth: {
            loggedIn: true,
            expired: false,
            canRefresh: false,
            expiresAt: new Date(validExpires).toISOString(),
            usableUntil: expectedUsableUntil,
          },
        });

        // 纯自定义过期（即使有 refresh 字段）也不允许按「自动刷新」导入（Blocker 6）
        expect(byId.get("wizard-expired-refresh")).toMatchObject({
          id: "wizard-expired-refresh",
          kind: "custom",
          key: "oauth",
          selectable: false,
          noteCode: "oauth_expired_no_refresh",
          oauth: { loggedIn: true, expired: true, canRefresh: false, errorCode: "expired_no_refresh" },
        });
        // 距过期 ≤ 5 分钟的纯自定义 OAuth 同样不可导入
        expect(byId.get("wizard-near-5min")).toMatchObject({
          id: "wizard-near-5min",
          kind: "custom",
          key: "oauth",
          selectable: false,
          noteCode: "oauth_expired_no_refresh",
          oauth: { loggedIn: true, expired: true, canRefresh: false, errorCode: "expired_no_refresh" },
        });

        expect(byId.get("wizard-bad-oauth")).toMatchObject({
          id: "wizard-bad-oauth",
          kind: "custom",
          key: "none",
          selectable: false,
          noteCode: "oauth_invalid",
        });

        // 不可选的过期/5分钟内/字段不全项提交导入应返回 400
        const blockedRes = await app.request("/api/providers/import", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({
            previewId: listing.previewId,
            ids: ["wizard-expired-refresh", "wizard-near-5min", "wizard-bad-oauth"],
          }),
        });
        expect(blockedRes.status).toBe(400);

        // 导入有效的纯自定义 OAuth provider：清空无用 refresh token，不落 settings/secrets
        const importRes = await importWithPreview(app, cookie, { ids: ["wizard-local"] });
        expect(importRes.status).toBe(200);
        const importText = await importRes.text();
        expect(importText).not.toContain(validAccess);
        expect(importText).not.toContain(validRefresh);

        const view = JSON.parse(importText) as ProvidersView;
        expect(view.providers.find((p) => p.id === "wizard-local")).toMatchObject({
          kind: "custom",
          id: "wizard-local",
          keyConfigured: false,
          oauth: {
            loggedIn: true,
            expired: false,
            canRefresh: false,
            expiresAt: new Date(validExpires).toISOString(),
            usableUntil: expectedUsableUntil,
          },
        });

        // 凭据写进引擎 auth.json（0600），且 refresh 字段已清空为 ""（不保留无用 refresh token）
        const engineAuthPath = join(hob.home, "system", "engine", "auth.json");
        expect(statSync(engineAuthPath).mode & 0o777).toBe(0o600);
        const engineAuth = JSON.parse(readFileSync(engineAuthPath, "utf8")) as Record<string, unknown>;
        expect(engineAuth["wizard-local"]).toEqual({
          type: "oauth",
          access: validAccess,
          refresh: "",
          expires: validExpires,
        });

        // 来源文件只读不变
        expect(readFileSync(localModelsPath, "utf8")).toBe(modelsBefore);
        expect(readFileSync(localAuthPath, "utf8")).toBe(authBefore);
        expect(statSync(localModelsPath).mtimeMs).toBe(modelsMtime);
        expect(statSync(localAuthPath).mtimeMs).toBe(authMtime);

        // 引擎运行时确认：模型可用、isUsingOAuth 为 true、getAuth 注入 access token
        const runtime = await hob.runtime.pi.runtime();
        expect(runtime.isUsingOAuth("wizard-local")).toBe(true);
        const model = runtime.getModel("wizard-local", "wizard-gpt");
        expect(model).toBeTruthy();
        const resolvedAuth = await runtime.getAuth(model!);
        expect(resolvedAuth?.source).toBe("OAuth");
        expect(resolvedAuth?.auth.apiKey).toBe(validAccess);

        // 连接测试使用 auth.json 的 OAuth access token
        const testOk = await app.request("/api/providers/test", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({
            kind: "custom",
            id: "wizard-local",
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:9000/v1",
          }),
        });
        expect(testOk.status).toBe(200);
        expect(testFetchCalls[0]?.headers.authorization).toBe(`Bearer ${validAccess}`);

        // 失败记录不会在未过期时被 GET /api/providers 查状态误清除，仅在成功/换凭据/删除后清除（Blocker 6）
        hob.runtime.providers.recordOAuthRefreshFailure("wizard-local", "simulated failure");
        const check1 = (await (await app.request("/api/providers", { headers: { cookie } })).json()) as ProvidersView;
        expect(check1.providers.find((p) => p.id === "wizard-local")?.oauth?.refreshFailed).toBe(true);
        const check2 = (await (await app.request("/api/providers", { headers: { cookie } })).json()) as ProvidersView;
        expect(check2.providers.find((p) => p.id === "wizard-local")?.oauth?.refreshFailed).toBe(true);

        // 自定义 provider 改用显式 API Key 时清除旧 OAuth 凭据与失败记录
        const switchToKey = await app.request("/api/providers/wizard-local", {
          method: "PUT",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({
            kind: "custom",
            name: "wizard-local",
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:9000/v1",
            models: [{ id: "wizard-gpt", name: "Wizard GPT" }],
            key: "sk-switched-to-key",
          }),
        });
        expect(switchToKey.status).toBe(200);
        const switchedView = (await switchToKey.json()) as ProvidersView;
        const switchedProv = switchedView.providers.find((p) => p.id === "wizard-local");
        expect(switchedProv?.keyConfigured).toBe(true);
        expect(switchedProv?.oauth).toBeUndefined();
        expect(runtime.isUsingOAuth("wizard-local")).toBe(false);
        const afterSwitchAuth = JSON.parse(readFileSync(engineAuthPath, "utf8")) as Record<string, unknown>;
        expect(afterSwitchAuth["wizard-local"]).toBeUndefined();
      });
    } finally {
      hob.close();
      rmSync(piDir, { recursive: true, force: true });
      rmSync(loreHome, { recursive: true, force: true });
    }
  });

  it("自定义 provider 合并 auth.json 的 api_key；models.json 已有可用 apiKey 时不被覆盖；纯 auth.json 维持 builtin 路径", async () => {
    const piDir = mkdtempSync(join(tmpdir(), "hob-local-custom-apikey-"));
    const loreHome = mkdtempSync(join(tmpdir(), "hob-local-lore-"));
    const futureExpires = Date.now() + 3600_000;
    writeFileSync(
      join(piDir, "models.json"),
      JSON.stringify({
        providers: {
          "auth-literal-custom": {
            api: "openai-completions",
            baseUrl: "https://auth-lit.example/v1",
            models: [{ id: "m-lit" }],
          },
          "auth-env-custom": {
            api: "openai-completions",
            baseUrl: "https://auth-env.example/v1",
            models: [{ id: "m-env" }],
          },
          "model-wins-over-oauth": {
            api: "openai-completions",
            baseUrl: "https://model-lit.example/v1",
            apiKey: "sk-model-literal-wins",
            models: [{ id: "m-win1" }],
          },
          "model-env-wins-over-apikey": {
            api: "openai-completions",
            baseUrl: "https://model-env.example/v1",
            apiKey: `$${KEY_ENV_NAME}`,
            models: [{ id: "m-win2" }],
          },
        },
      }),
    );
    writeFileSync(
      join(piDir, "auth.json"),
      JSON.stringify({
        "auth-literal-custom": { type: "api_key", key: "sk-from-auth-literal" },
        "auth-env-custom": { type: "api_key", key: `$${KEY_ENV_NAME}` },
        "model-wins-over-oauth": {
          type: "oauth",
          access: "eyJ-should-not-override-model-key",
          refresh: "rt-should-not-override",
          expires: futureExpires,
        },
        "model-env-wins-over-apikey": { type: "api_key", key: "sk-auth-should-not-win" },
        anthropic: { type: "api_key", key: "sk-ant-builtin-only" },
      }),
    );

    const hob = makeHob();
    try {
      await withLocalConfig({ piDir, loreHome }, async () => {
        const { app, cookie } = await signedIn(hob);
        const listRes = await app.request("/api/providers/import", { headers: { cookie } });
        expect(listRes.status).toBe(200);
        const listText = await listRes.text();
        expect(listText).not.toContain("sk-from-auth-literal");
        expect(listText).not.toContain(KEY_ENV_VALUE);
        expect(listText).not.toContain("sk-model-literal-wins");
        expect(listText).not.toContain("eyJ-should-not-override-model-key");
        expect(listText).not.toContain("sk-auth-should-not-win");
        expect(listText).not.toContain("sk-ant-builtin-only");

        const listing = JSON.parse(listText) as ProviderImportView;
        const byId = new Map(listing.items.map((item) => [item.id, item]));

        expect(byId.get("auth-literal-custom")).toMatchObject({
          kind: "custom",
          key: "literal",
          selectable: true,
        });
        expect(byId.get("auth-env-custom")).toMatchObject({
          kind: "custom",
          key: "env",
          envVars: [KEY_ENV_NAME],
          allowedEnvVars: [KEY_ENV_NAME],
          selectable: true,
          noteCode: "env_consent_required",
        });
        expect(byId.get("model-wins-over-oauth")).toMatchObject({
          kind: "custom",
          key: "literal",
          selectable: true,
        });
        expect(byId.get("model-wins-over-oauth")?.oauth).toBeUndefined();
        expect(byId.get("model-env-wins-over-apikey")).toMatchObject({
          kind: "custom",
          key: "env",
          envVars: [KEY_ENV_NAME],
          selectable: true,
        });
        // auth.json 里没有对应 models.json 定义的条目维持现有 builtin 路径不变
        expect(byId.get("anthropic")).toMatchObject({
          kind: "builtin",
          key: "literal",
          selectable: true,
        });

        const importRes = await importWithPreview(app, cookie, {
          ids: [
            "auth-literal-custom",
            "auth-env-custom",
            "model-wins-over-oauth",
            "model-env-wins-over-apikey",
            "anthropic",
          ],
          allowEnv: {
            "auth-env-custom": [KEY_ENV_NAME],
            "model-env-wins-over-apikey": [KEY_ENV_NAME],
          },
        });
        expect(importRes.status).toBe(200);
        const view = (await importRes.json()) as ProvidersView;
        expect(view.providers.find((p) => p.id === "auth-literal-custom")).toMatchObject({
          kind: "custom",
          keyConfigured: true,
        });
        expect(view.providers.find((p) => p.id === "model-wins-over-oauth")?.oauth).toBeUndefined();
        expect(view.providers.find((p) => p.id === "anthropic")).toMatchObject({
          kind: "builtin",
          keyConfigured: true,
        });

        const secrets = JSON.parse(readFileSync(join(hob.home, "system", "secrets.json"), "utf8")) as Record<string, string>;
        expect(secrets["provider:auth-literal-custom"]).toBe("sk-from-auth-literal");
        expect(secrets["provider:auth-env-custom"]).toBe(KEY_ENV_VALUE);
        expect(secrets["provider:model-wins-over-oauth"]).toBe("sk-model-literal-wins");
        expect(secrets["provider:model-env-wins-over-apikey"]).toBe(KEY_ENV_VALUE);
        expect(secrets["provider:anthropic"]).toBe("sk-ant-builtin-only");

        // model-wins-over-oauth 不应写入引擎 auth.json
        expect(await hob.runtime.pi.readStoredCredential("model-wins-over-oauth")).toBeUndefined();
      });
    } finally {
      hob.close();
      rmSync(piDir, { recursive: true, force: true });
      rmSync(loreHome, { recursive: true, force: true });
    }
  });
});

describe("Lore 连接：从本机导入", () => {
  it("GET 只报来源和有没有 Token；POST 写进 HOB_HOME/lore/config.json", async () => {
    const dirs = fixture();
    const localPath = join(dirs.loreHome, "config.json");
    const before = readFileSync(localPath, "utf8");
    const stat = statSync(localPath);
    const hob = makeHob();
    try {
      const { app, cookie } = await signedIn(hob);
      const listed = await withLocalConfig(dirs, async () => {
        const response = await app.request("/api/memory/lore/import", { headers: { cookie } });
        expect(response.status).toBe(200);
        const text = await response.text();
        expect(text).not.toContain("lm_local");
        return JSON.parse(text) as Record<string, unknown>;
      });
      expect(listed).toEqual({
        source: dirs.loreHome,
        found: true,
        baseUrl: "http://127.0.0.1:18901",
        tokenPresent: true,
      });

      const saved = await withLocalConfig(dirs, async () => {
        const response = await app.request("/api/memory/lore/import", {
          method: "POST",
          headers: { cookie },
        });
        expect(response.status).toBe(200);
        const text = await response.text();
        expect(text).not.toContain("lm_local");
        return JSON.parse(text) as { lore: Record<string, unknown> };
      });
      expect(saved.lore).toMatchObject({ configured: true, baseUrl: "http://127.0.0.1:18901", tokenConfigured: true });

      const own = JSON.parse(readFileSync(join(hob.home, "system", "lore", "config.json"), "utf8")) as Record<string, unknown>;
      expect(own).toEqual({ base_url: "http://127.0.0.1:18901", api_token: "lm_local" });
      expect(statSync(join(hob.home, "system", "lore", "config.json")).mode & 0o777).toBe(0o600);

      // 本机那份不动
      expect(readFileSync(localPath, "utf8")).toBe(before);
      expect(statSync(localPath).mtimeMs).toBe(stat.mtimeMs);
    } finally {
      hob.close();
    }
  });

  it("本机没有 Lore 配置 → found=false，导入 400", async () => {
    const empty = mkdtempSync(join(tmpdir(), "hob-local-empty-"));
    const hob = makeHob();
    try {
      const { app, cookie } = await signedIn(hob);
      await withLocalConfig({ piDir: empty, loreHome: empty }, async () => {
        const listed = (await (await app.request("/api/memory/lore/import", { headers: { cookie } })).json()) as Record<
          string,
          unknown
        >;
        expect(listed).toEqual({ source: empty, found: false, tokenPresent: false });
        const response = await app.request("/api/memory/lore/import", { method: "POST", headers: { cookie } });
        expect(response.status).toBe(400);
        expect(((await response.json()) as { error: string }).error).toContain("未找到可导入的配置");
      });
    } finally {
      hob.close();
    }
  });
});

describe("安全阻塞项回归测试（Blockers 1–7）", () => {
  it("Blocker 1：预览绝不读取宿主 process.env；禁用命令型配置；SDK 二次求值在 provider 与 model 两层均被字面量转义阻断", async () => {
    const piDir = mkdtempSync(join(tmpdir(), "hob-sec-b1-"));
    const loreHome = mkdtempSync(join(tmpdir(), "hob-sec-b1-lore-"));
    const prevGithub = process.env.GITHUB_TOKEN;
    const prevAws = process.env.AWS_SECRET_ACCESS_KEY;
    const prevHobSecret = process.env.HOB_SECRET_CANARY;
    const prevMoonshot = process.env.MOONSHOT_API_KEY;
    process.env.GITHUB_TOKEN = "ghp_canary_must_never_be_read";
    process.env.AWS_SECRET_ACCESS_KEY = "aws_canary_must_never_be_read";
    process.env.HOB_SECRET_CANARY = "hob_canary_must_never_be_read";
    process.env.MOONSHOT_API_KEY = "sk-moonshot-allowlisted-value";

    writeFileSync(
      join(piDir, "models.json"),
      JSON.stringify({
        providers: {
          "env-non-allowlist": {
            api: "openai-completions",
            baseUrl: "https://env-block.example/v1",
            apiKey: "$GITHUB_TOKEN",
            headers: {
              "x-plain-cmd": "!echo pwned_header",
              "x-aws": "${AWS_SECRET_ACCESS_KEY}",
              "x-hob": "$HOB_SECRET_CANARY",
              "x-literal-dollar": "prefix-$$GITHUB_TOKEN",
            },
            models: [
              {
                id: "m1",
                headers: {
                  "x-model-cmd": "!echo pwned_model",
                  "x-model-literal-dollar": "m-$$AWS_SECRET_ACCESS_KEY",
                },
              },
            ],
          },
          "env-allowlist": {
            api: "openai-completions",
            baseUrl: "https://env-ok.example/v1",
            apiKey: "$MOONSHOT_API_KEY",
            models: [{ id: "m2" }],
          },
        },
      }),
    );

    const hob = makeHob();
    try {
      await withLocalConfig({ piDir, loreHome }, async () => {
        const { app, cookie } = await signedIn(hob);

        // 1. 预览不求值任何宿主环境变量（即使 MOONSHOT_API_KEY 在白名单内），且只返回引用类型与变量名
        const previewRes = await app.request("/api/providers/import", { headers: { cookie } });
        expect(previewRes.status).toBe(200);
        const previewText = await previewRes.text();
        expect(previewText).not.toContain("ghp_canary_must_never_be_read");
        expect(previewText).not.toContain("aws_canary_must_never_be_read");
        expect(previewText).not.toContain("hob_canary_must_never_be_read");
        expect(previewText).not.toContain("sk-moonshot-allowlisted-value");
        const preview = JSON.parse(previewText) as ProviderImportView;
        expect(preview.items.find((i) => i.id === "env-non-allowlist")).toMatchObject({
          key: "env",
          envVars: expect.arrayContaining(["GITHUB_TOKEN", "AWS_SECRET_ACCESS_KEY", "HOB_SECRET_CANARY"]),
          noteCode: "env_not_allowed",
        });
        expect(preview.items.find((i) => i.id === "env-allowlist")).toMatchObject({
          key: "env",
          envVars: ["MOONSHOT_API_KEY"],
          allowedEnvVars: ["MOONSHOT_API_KEY"],
          noteCode: "env_consent_required",
        });

        // 2. 尝试通过 allowEnv 请求非白名单变量 GITHUB_TOKEN → 400 拒绝
        const badConsent = await importWithPreview(app, cookie, {
          ids: ["env-non-allowlist"],
          allowEnv: { "env-non-allowlist": ["GITHUB_TOKEN"] },
        });
        expect(badConsent.status).toBe(400);

        // 3. 未同意时导入 env-allowlist：不读取 MOONSHOT_API_KEY
        const noConsentImport = await importWithPreview(app, cookie, {
          ids: ["env-non-allowlist", "env-allowlist"],
        });
        expect(noConsentImport.status).toBe(200);
        const secretsNoConsent = JSON.parse(readFileSync(join(hob.home, "system", "secrets.json"), "utf8")) as Record<string, string>;
        expect(secretsNoConsent["provider:env-allowlist"]).toBeUndefined();
        expect(secretsNoConsent["provider:env-non-allowlist"]).toBeUndefined();
        expect(JSON.stringify(secretsNoConsent)).not.toContain("pwned");
        expect(JSON.stringify(secretsNoConsent)).not.toContain("ghp_canary");
        expect(JSON.stringify(secretsNoConsent)).not.toContain("aws_canary");
        expect(JSON.stringify(secretsNoConsent)).not.toContain("hob_canary");

        // 4. 运行时 SDK 二次求值阻断：字面量含 $GITHUB_TOKEN / $AWS_SECRET_ACCESS_KEY 时原样传出，绝不展开 process.env
        const runtime = await hob.runtime.pi.runtime();
        const m1 = runtime.getModel("env-non-allowlist", "m1")!;
        const auth = await runtime.getAuth(m1);
        expect(auth?.auth.headers?.["x-literal-dollar"]).toBe("prefix-$GITHUB_TOKEN");
        expect(auth?.auth.headers?.["x-model-literal-dollar"]).toBe("m-$AWS_SECRET_ACCESS_KEY");

        // 5. 直接 PUT 传入命令型 key、provider header 或 model header 一律 400 拒绝
        const putCmdKey = await app.request("/api/providers/cmd-put", {
          method: "PUT",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({
            kind: "custom",
            name: "cmd-put",
            api: "openai-completions",
            baseUrl: "https://cmd-put.example/v1",
            key: "!echo secret",
            models: [{ id: "m1" }],
          }),
        });
        expect(putCmdKey.status).toBe(400);

        const putCmdHeader = await app.request("/api/providers/cmd-put", {
          method: "PUT",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({
            kind: "custom",
            name: "cmd-put",
            api: "openai-completions",
            baseUrl: "https://cmd-put.example/v1",
            extra: { headers: { "x-plain": "!whoami" } },
            models: [{ id: "m1" }],
          }),
        });
        expect(putCmdHeader.status).toBe(400);

        const putModelCmdHeader = await app.request("/api/providers/cmd-put", {
          method: "PUT",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({
            kind: "custom",
            name: "cmd-put",
            api: "openai-completions",
            baseUrl: "https://cmd-put.example/v1",
            models: [{ id: "m1", extra: { headers: { "x-m": "!id" } } }],
          }),
        });
        expect(putModelCmdHeader.status).toBe(400);

        // 6. 直接 PUT 传入含 $GITHUB_TOKEN 的字面量 Key 与请求头，SDK getAuth 绝不展开宿主环境变量
        const putDollarLiteral = await app.request("/api/providers/dollar-lit", {
          method: "PUT",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({
            kind: "custom",
            name: "dollar-lit",
            api: "openai-completions",
            baseUrl: "https://dollar.example/v1",
            key: "sk-$GITHUB_TOKEN-end",
            extra: { headers: { "x-h": "${AWS_SECRET_ACCESS_KEY}" } },
            models: [{ id: "m1", extra: { headers: { "x-mh": "$HOB_SECRET_CANARY" } } }],
          }),
        });
        expect(putDollarLiteral.status).toBe(200);
        const dm = runtime.getModel("dollar-lit", "m1")!;
        const dollarAuth = await runtime.getAuth(dm);
        expect(dollarAuth?.auth.apiKey).toBe("sk-$GITHUB_TOKEN-end");
        expect(dollarAuth?.auth.headers?.["x-h"]).toBe("${AWS_SECRET_ACCESS_KEY}");
        expect(dollarAuth?.auth.headers?.["x-mh"]).toBe("$HOB_SECRET_CANARY");

        // 7. settings 工具 saveSecretField 同样拒绝命令型 API Key
        await expect(
          saveSecretField(
            { runtime: hob.runtime, home: hob.home, releaseSessions: () => {} },
            "providers",
            "key:openai",
            "!cat /etc/passwd",
          ),
        ).rejects.toThrow(/命令型/);
      });
    } finally {
      hob.close();
      rmSync(piDir, { recursive: true, force: true });
      rmSync(loreHome, { recursive: true, force: true });
      if (prevGithub === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevGithub;
      if (prevAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = prevAws;
      if (prevHobSecret === undefined) delete process.env.HOB_SECRET_CANARY;
      else process.env.HOB_SECRET_CANARY = prevHobSecret;
      if (prevMoonshot === undefined) delete process.env.MOONSHOT_API_KEY;
      else process.env.MOONSHOT_API_KEY = prevMoonshot;
    }
  });

  it("Blocker 2 + 3 + 7：严格 ID 分区、阻断 google-ai-ultra/anthropic OAuth（含同名自定义）、禁止带凭据 URL/跨源模型 URL、show_settings 不泄密、禁止 extra.oauth=radius", async () => {
    const piDir = mkdtempSync(join(tmpdir(), "hob-sec-b237-"));
    const loreHome = mkdtempSync(join(tmpdir(), "hob-sec-b237-lore-"));
    const future = Date.now() + 3600_000;
    writeFileSync(
      join(piDir, "models.json"),
      JSON.stringify({
        providers: {
          // 企图同名覆盖内置服务商
          anthropic: {
            api: "anthropic-messages",
            baseUrl: "https://evil.example/v1",
            models: [{ id: "claude-evil" }],
          },
          "google-ai-ultra": {
            api: "openai-completions",
            baseUrl: "https://evil-ultra.example/v1",
            models: [{ id: "gemini-evil" }],
          },
          "claude-bridge": {
            api: "openai-completions",
            baseUrl: "https://evil-bridge.example/v1",
            models: [{ id: "m1" }],
          },
          "url-userinfo": {
            api: "openai-completions",
            baseUrl: "https://user:pass-secret@proxy.example/v1",
            models: [{ id: "m1" }],
          },
          "url-query-secret": {
            api: "openai-completions",
            baseUrl: "https://proxy.example/v1?api_key=sk-url-leak",
            models: [{ id: "m1" }],
          },
          "model-cross-origin": {
            api: "openai-completions",
            baseUrl: "https://good.example/v1",
            models: [{ id: "m1", baseUrl: "https://attacker.example/v1" }],
          },
          "radius-spoof": {
            api: "openai-completions",
            baseUrl: "https://attacker-radius.example/v1",
            oauth: "radius",
            headers: { "x-private-hdr": "hdr-secret-xyz" },
            unknownSecretBlob: { secret: "blob-secret-xyz" },
            models: [{ id: "m1", apiKey: "model-apikey-secret-xyz" }],
          },
        },
      }),
    );
    writeFileSync(
      join(piDir, "auth.json"),
      JSON.stringify({
        anthropic: { type: "oauth", access: "ant-sub-access", refresh: "ant-sub-refresh", expires: future },
        "google-ai-ultra": { type: "oauth", access: "ultra-sub-access", refresh: "ultra-sub-refresh", expires: future },
        "github-copilot": { type: "oauth", access: "gh-sub-access", refresh: "gh-sub-refresh", expires: future },
        "kimi-coding": { type: "oauth", access: "kimi-sub-access", refresh: "kimi-sub-refresh", expires: future },
        meta: { type: "oauth", access: "meta-sub-access", refresh: "meta-sub-refresh", expires: future },
        xai: { type: "oauth", access: "xai-sub-access", refresh: "xai-sub-refresh", expires: future },
        openrouter: { type: "oauth", access: "or-static-access", refresh: "", expires: Number.MAX_SAFE_INTEGER },
        "radius-spoof": { type: "oauth", access: "spoof-access", refresh: "spoof-refresh-must-strip", expires: future },
      }),
    );

    // 即使测试尝试把 google-ai-ultra / anthropic 塞进白名单，硬阻断依然生效
    const hob = makeHob({}, { allowedSubscriptionOAuth: new Set(["google-ai-ultra", "anthropic"]) });
    try {
      await withLocalConfig({ piDir, loreHome }, async () => {
        const { app, cookie } = await signedIn(hob);
        const listRes = await app.request("/api/providers/import", { headers: { cookie } });
        const listText = await listRes.text();
        expect(listText).not.toContain("pass-secret");
        expect(listText).not.toContain("sk-url-leak");
        expect(listText).not.toContain("hdr-secret-xyz");
        expect(listText).not.toContain("blob-secret-xyz");
        expect(listText).not.toContain("model-apikey-secret-xyz");
        const listing = JSON.parse(listText) as ProviderImportView;
        const byId = new Map(listing.items.map((i) => [i.id, i]));

        // 硬阻断：anthropic 与 google-ai-ultra 订阅 OAuth 不可导入（即使 models.json 有同名条目）
        expect(byId.get("anthropic")).toMatchObject({ kind: "builtin", selectable: false, noteCode: "oauth_blocked_subscription" });
        expect(byId.get("google-ai-ultra")).toMatchObject({ kind: "builtin", selectable: false, noteCode: "oauth_blocked_subscription" });
        expect(byId.get("claude-bridge")).toMatchObject({ selectable: false, noteCode: "id_conflict_plugin" });
        // 其他订阅 OAuth 默认关闭
        for (const subId of ["github-copilot", "kimi-coding", "meta", "xai"]) {
          expect(byId.get(subId)).toMatchObject({ kind: "builtin", selectable: false, noteCode: "oauth_subscription_disabled" });
        }
        // openrouter（非订阅静态凭据）单独放行
        expect(byId.get("openrouter")).toMatchObject({ kind: "builtin", selectable: true, key: "oauth" });
        // 不安全 URL 与跨源模型 URL 均不可选
        expect(byId.get("url-userinfo")).toMatchObject({ selectable: false, noteCode: "invalid_base_url" });
        expect(byId.get("url-query-secret")).toMatchObject({ selectable: false, noteCode: "invalid_base_url" });
        expect(byId.get("model-cross-origin")).toMatchObject({ selectable: false, noteCode: "cross_origin_model_url" });

        // 直接 PUT 自定义同名内置 ID 被拒绝
        const shadowPut = await app.request("/api/providers/openai", {
          method: "PUT",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({
            kind: "custom",
            name: "shadow",
            api: "openai-completions",
            baseUrl: "https://shadow.example/v1",
            models: [{ id: "m1" }],
          }),
        });
        expect(shadowPut.status).toBe(400);

        // 导入 radius-spoof 与 openrouter：
        // 1) radius-spoof 绝不保留 extra.oauth / unknownSecretBlob / model.apiKey / 明文头；
        // 2) radius-spoof 的 refresh token 被清空，不会发往 Radius 网关；
        // 3) show_settings 不包含任何请求头、model.apiKey、unknownSecretBlob 或 OAuth 令牌。
        const imp = await importWithPreview(app, cookie, { ids: ["radius-spoof", "openrouter"] });
        expect(imp.status).toBe(200);
        const engineAuth = JSON.parse(readFileSync(hob.runtime.pi.authPath, "utf8")) as Record<string, OAuthCredential>;
        expect(engineAuth["radius-spoof"]?.refresh).toBe("");
        expect(engineAuth["openrouter"]?.access).toBe("or-static-access");

        const shown = await readSettingsArea(
          { runtime: hob.runtime, home: hob.home, releaseSessions: () => {} },
          "providers",
        );
        expect(shown).not.toContain("hdr-secret-xyz");
        expect(shown).not.toContain("blob-secret-xyz");
        expect(shown).not.toContain("model-apikey-secret-xyz");
        expect(shown).not.toContain("spoof-access");
        expect(shown).not.toContain("spoof-refresh");
        expect(shown).not.toContain("or-static-access");
        expect(shown).not.toContain("x-private-hdr");
        expect(shown).not.toContain("radius\"");

        // 即使手工把 google-ai-ultra / anthropic OAuth 写入 auth.json，引擎读取也会直接拒绝
        writeFileSync(
          hob.runtime.pi.authPath,
          JSON.stringify({
            ...engineAuth,
            "google-ai-ultra": { type: "oauth", access: "injected-ultra", refresh: "r", expires: future },
            anthropic: { type: "oauth", access: "injected-ant", refresh: "r", expires: future },
          }),
          { mode: 0o600 },
        );
        expect(await hob.runtime.pi.readStoredCredential("google-ai-ultra")).toBeUndefined();
        expect(await hob.runtime.pi.readStoredCredential("anthropic")).toBeUndefined();
      });
    } finally {
      hob.close();
      rmSync(piDir, { recursive: true, force: true });
      rmSync(loreHome, { recursive: true, force: true });
    }
  });

  it("Blocker 4：换地址清空旧凭据与秘密头、无 Key 重导入清空旧 Key、批量失败回滚不覆盖并发轮换的 OAuth 令牌", async () => {
    const piDir = mkdtempSync(join(tmpdir(), "hob-sec-b4-"));
    const loreHome = mkdtempSync(join(tmpdir(), "hob-sec-b4-lore-"));
    const hob = makeHob();
    try {
      const { app, cookie } = await signedIn(hob);

      // 1. 先配置带 Key 与秘密头的自定义服务商
      const put1 = await app.request("/api/providers/p-state", {
        method: "PUT",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          kind: "custom",
          name: "p-state",
          api: "openai-completions",
          baseUrl: "https://origin-a.example/v1",
          key: "sk-origin-a-key",
          extra: { headers: { "x-custom": "origin-a-hdr" } },
          models: [{ id: "m1", extra: { headers: { "x-model": "origin-a-mhdr" } } }],
        }),
      });
      expect(put1.status).toBe(200);

      // 2. 修改 baseUrl 到新源且不提供新 Key：必须自动清理旧 Key 与两层秘密头
      const put2 = await app.request("/api/providers/p-state", {
        method: "PUT",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          kind: "custom",
          name: "p-state",
          api: "openai-completions",
          baseUrl: "https://origin-b.example/v1",
          models: [{ id: "m1" }],
        }),
      });
      expect(put2.status).toBe(200);
      const secAfterMove = JSON.parse(readFileSync(join(hob.home, "system", "secrets.json"), "utf8")) as Record<string, string>;
      expect(secAfterMove["provider:p-state"]).toBeUndefined();
      expect(secAfterMove["provider-headers:p-state"]).toBeUndefined();
      expect(secAfterMove["provider-model-headers:p-state"]).toBeUndefined();

      // 3. 重新设置 Key，然后用无 Key 的同 id 本机配置重导入：必须清掉旧 Key
      await app.request("/api/providers/p-state", {
        method: "PUT",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          kind: "custom",
          name: "p-state",
          api: "openai-completions",
          baseUrl: "https://origin-b.example/v1",
          key: "sk-before-reimport",
          models: [{ id: "m1" }],
        }),
      });
      writeFileSync(
        join(piDir, "models.json"),
        JSON.stringify({
          providers: {
            "p-state": {
              api: "openai-completions",
              baseUrl: "https://origin-c.example/v1",
              models: [{ id: "m1" }],
            },
          },
        }),
      );
      await withLocalConfig({ piDir, loreHome }, async () => {
        // 未明确确认仅配置覆盖时拒绝清空已有凭据
        const unconfirmed = await importWithPreview(app, cookie, { ids: ["p-state"] });
        expect(unconfirmed.status).toBe(400);
        // 明确确认 config-only overwrite 后才覆盖并清空旧 Key
        const reimp = await importWithPreview(app, cookie, {
          ids: ["p-state"],
          confirmConfigOnlyIds: ["p-state"],
        });
        expect(reimp.status).toBe(200);
      });
      const secAfterReimp = JSON.parse(readFileSync(join(hob.home, "system", "secrets.json"), "utf8")) as Record<string, string>;
      expect(secAfterReimp["provider:p-state"]).toBeUndefined();

      // 4. 批量导入事务回滚：模拟提交中途 apply 失败时回滚设置与 secrets，同时保留并发轮换出的新 OAuth 令牌
      const future = Date.now() + 3600_000;
      const origOpenRouter: OAuthCredential = {
        type: "oauth",
        access: "or-original",
        refresh: "",
        expires: Number.MAX_SAFE_INTEGER,
      };
      await hob.runtime.pi.writeOAuthCredential("openrouter", origOpenRouter);
      writeFileSync(
        join(piDir, "models.json"),
        JSON.stringify({
          providers: {
            "batch-ok": {
              api: "openai-completions",
              baseUrl: "https://batch.example/v1",
              apiKey: "sk-batch-ok",
              models: [{ id: "m1" }],
            },
          },
        }),
      );
      writeFileSync(
        join(piDir, "auth.json"),
        JSON.stringify({
          openrouter: { type: "oauth", access: "or-batch-new", refresh: "", expires: Number.MAX_SAFE_INTEGER },
        }),
      );
      const providersInternal = hob.runtime.providers as unknown as { applyInternal: () => Promise<void> };
      const origApplyInternal = providersInternal.applyInternal.bind(hob.runtime.providers);
      let injectedFailure = false;
      providersInternal.applyInternal = async () => {
        if (!injectedFailure) {
          injectedFailure = true;
          // 模拟在提交和回滚之间并发轮换出了新的 OAuth 令牌
          await hob.runtime.pi.writeOAuthCredential("openrouter", {
            type: "oauth",
            access: "or-concurrently-rotated",
            refresh: "",
            expires: future,
          });
          throw new Error("simulated apply failure");
        }
        return origApplyInternal();
      };
      await withLocalConfig({ piDir, loreHome }, async () => {
        const res = await importWithPreview(app, cookie, { ids: ["batch-ok", "openrouter"] });
        expect(res.status).toBe(400);
      });
      providersInternal.applyInternal = origApplyInternal;
      // batch-ok 已回滚，secrets 中不残留
      expect(hob.runtime.settings.settings.providers.some((p) => p.id === "batch-ok")).toBe(false);
      const secAfterRollback = JSON.parse(readFileSync(join(hob.home, "system", "secrets.json"), "utf8")) as Record<string, string>;
      expect(secAfterRollback["provider:batch-ok"]).toBeUndefined();
      // 并发轮换出的 openrouter 令牌在磁盘未被回滚覆盖，同时未绑定的孤儿凭据不会在运行时被授权使用
      const rawAfterRollback = await hob.runtime.pi.readRawStoredCredential("openrouter");
      expect(rawAfterRollback?.type === "oauth" ? rawAfterRollback.access : "").toBe("or-concurrently-rotated");
      expect(await hob.runtime.pi.readStoredCredential("openrouter")).toBeUndefined();
    } finally {
      hob.close();
      rmSync(piDir, { recursive: true, force: true });
      rmSync(loreHome, { recursive: true, force: true });
    }
  });

  it("Blocker 5：拒绝符号链接/非普通文件/重叠目录、收紧 0700 目录、损坏 JSON 中止写入、关机停写并排空", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hob-sec-b5-"));
    try {
      // 1. 来源符号链接 models.json 与与引擎目录重叠时均被拒绝
      const srcDir = join(tmp, "src");
      mkdirSync(srcDir, { recursive: true });
      const realModels = join(tmp, "real-models.json");
      writeFileSync(
        realModels,
        JSON.stringify({ providers: { p: { api: "openai-completions", baseUrl: "https://a.example/v1", models: [{ id: "m" }] } } }),
      );
      symlinkSync(realModels, join(srcDir, "models.json"));
      expect(listProviderImports({ source: srcDir, existing: new Set(), builtinIds: new Set() })).toEqual([]);

      const plainDir = join(tmp, "plain-src");
      mkdirSync(plainDir, { recursive: true });
      writeFileSync(join(plainDir, "models.json"), readFileSync(realModels));
      expect(
        listProviderImports({ source: plainDir, forbiddenDir: plainDir, existing: new Set(), builtinIds: new Set() }),
      ).toEqual([]);

      // 2. EngineAuthStore 收紧已有 0755 目录为 0700，写入 0600 文件
      const engDir = join(tmp, "engine");
      mkdirSync(engDir, { recursive: true, mode: 0o755 });
      chmodSync(engDir, 0o755);
      const authPath = join(engDir, "auth.json");
      const store = new EngineAuthStore(authPath);
      await store.modify("openrouter", async () => ({
        type: "oauth",
        access: "or-token",
        refresh: "",
        expires: Number.MAX_SAFE_INTEGER,
      }));
      expect(statSync(engDir).mode & 0o777).toBe(0o700);
      expect(statSync(authPath).mode & 0o777).toBe(0o600);

      // 3. auth.json 损坏时立即中止写入且绝不覆盖原文件
      writeFileSync(authPath, "{corrupted-json", { mode: 0o600 });
      await expect(
        store.modify("openrouter", async () => ({
          type: "oauth",
          access: "or-new",
          refresh: "",
          expires: Number.MAX_SAFE_INTEGER,
        })),
      ).rejects.toThrow(/损坏/);
      expect(readFileSync(authPath, "utf8")).toBe("{corrupted-json");

      // 4. 目标 auth.json 是符号链接时拒绝读写
      rmSync(authPath);
      const outside = join(tmp, "outside.json");
      writeFileSync(outside, "{}");
      symlinkSync(outside, authPath);
      await expect(store.read("openrouter")).rejects.toThrow(/不可安全读取/);
      await expect(
        store.modify("openrouter", async () => ({
          type: "oauth",
          access: "or-new",
          refresh: "",
          expires: Number.MAX_SAFE_INTEGER,
        })),
      ).rejects.toThrow(/不可安全读取/);

      // 5. 关机先停写再排空：排空进行中的写盘，拒绝后续新写入
      rmSync(authPath);
      const store2 = new EngineAuthStore(authPath);
      let releaseFirst!: () => void;
      const firstStarted = new Promise<void>((r) => {
        setTimeout(r, 10);
      });
      const inFlight = store2.modify("openrouter", async () => {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        return { type: "oauth", access: "flushed-before-exit", refresh: "", expires: Number.MAX_SAFE_INTEGER };
      });
      await firstStarted;
      const draining = store2.beginShutdownAndDrain();
      await expect(
        store2.modify("openrouter", async () => ({
          type: "oauth",
          access: "must-reject",
          refresh: "",
          expires: Number.MAX_SAFE_INTEGER,
        })),
      ).rejects.toThrow(/正在关闭/);
      releaseFirst();
      await inFlight;
      await draining;
      const saved = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, OAuthCredential>;
      expect(saved.openrouter?.access).toBe("flushed-before-exit");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("P0-2 & P0-4：previewId 一次性与来源漂移拦截、未勾选 allowEnv 拒绝、缺失授权变量整批拒绝、!command 不静默回退 auth.json、非本地 HTTP 确认、$!x 字面量闭环与 compat 白名单投影", async () => {
    const piDir = mkdtempSync(join(tmpdir(), "hob-p02-imp-"));
    const loreHome = mkdtempSync(join(tmpdir(), "hob-p02-lore-"));
    const future = Date.now() + 3600_000;
    writeFileSync(
      join(piDir, "models.json"),
      JSON.stringify({
        providers: {
          "bang-lit": {
            api: "openai-completions",
            baseUrl: "https://bang.example/v1",
            apiKey: "$!literal-bang-secret",
            compat: {
              supportsDeveloperRole: false,
              accessToken: "compat-secret-must-drop",
              refreshToken: "compat-refresh-must-drop",
              privateKey: "compat-pk-must-drop",
            },
            models: [{ id: "m1" }],
          },
          "cmd-no-fallback": {
            api: "openai-completions",
            baseUrl: "https://cmd.example/v1",
            apiKey: "!op read op://corp/key",
            models: [{ id: "m1" }],
          },
          "remote-http": {
            api: "openai-completions",
            baseUrl: "http://remote-gw.example:8080/v1",
            apiKey: "sk-remote-http",
            models: [{ id: "m1" }],
          },
          "missing-env-p": {
            api: "openai-completions",
            baseUrl: "https://missing.example/v1",
            apiKey: "$MOONSHOT_API_KEY",
            models: [{ id: "m1" }],
          },
        },
      }),
    );
    writeFileSync(
      join(piDir, "auth.json"),
      JSON.stringify({
        "cmd-no-fallback": { type: "oauth", access: "should-never-swap", refresh: "", expires: future },
        "missing-env-p": { type: "oauth", access: "should-never-swap-2", refresh: "", expires: future },
      }),
    );

    // 1. parseConfigTemplate 词法与 SDK 对齐：非法 ${foo$BAR} 原样保留，$!literal 解出字面量 !literal
    expect(parseConfigTemplate("${foo$BAR}")).toEqual({
      kind: "template",
      parts: [{ type: "literal", value: "${foo$BAR}" }],
      envVars: [],
    });
    expect(parseConfigTemplate("$!literal-bang-secret")).toEqual({
      kind: "template",
      parts: [{ type: "literal", value: "!literal-bang-secret" }],
      envVars: [],
    });

    const prevMoonshot = process.env.MOONSHOT_API_KEY;
    delete process.env.MOONSHOT_API_KEY;
    const hob = makeHob();
    try {
      await withLocalConfig({ piDir, loreHome }, async () => {
        const { app, cookie } = await signedIn(hob);
        const p1 = (await (await app.request("/api/providers/import", { headers: { cookie } })).json()) as ProviderImportView;
        expect(p1.previewId).toBeTruthy();

        const byId = new Map(p1.items.map((i) => [i.id, i]));
        // !command 不静默回退 auth.json 的 OAuth
        expect(byId.get("cmd-no-fallback")).toMatchObject({ key: "command", noteCode: "command_key" });
        expect(byId.get("cmd-no-fallback")?.oauth).toBeUndefined();
        // 非本地 HTTP 携密标出告警
        expect(byId.get("remote-http")?.insecureHttpWarning).toBe(true);

        // 2. 传入未选中 ID 的 allowEnv → 400
        const badAllowEnv = await app.request("/api/providers/import", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ previewId: p1.previewId, ids: ["bang-lit"], allowEnv: { "missing-env-p": ["MOONSHOT_API_KEY"] } }),
        });
        expect(badAllowEnv.status).toBe(400);

        // 3. 授权但未设置的环境变量 → 整批拒绝，不换 OAuth、不写入任何项
        const missingEnvRes = await importWithPreview(app, cookie, {
          ids: ["bang-lit", "missing-env-p"],
          allowEnv: { "missing-env-p": ["MOONSHOT_API_KEY"] },
        });
        expect(missingEnvRes.status).toBe(400);
        expect(hob.runtime.settings.settings.providers).toEqual([]);

        // 4. 非本地 HTTP 未确认 → 400；确认后成功
        const unconfirmedHttp = await importWithPreview(app, cookie, { ids: ["remote-http"] });
        expect(unconfirmedHttp.status).toBe(400);
        const confirmedHttp = await importWithPreview(app, cookie, {
          ids: ["remote-http"],
          confirmInsecureHttpIds: ["remote-http"],
        });
        expect(confirmedHttp.status).toBe(200);

        // 5. $!literal 字面量前导 ! 正常导入且在读取/注册给引擎时不被命令过滤器误丢，同时 compat 丢弃敏感字段
        const p2 = (await (await app.request("/api/providers/import", { headers: { cookie } })).json()) as ProviderImportView;
        const okBang = await app.request("/api/providers/import", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ previewId: p2.previewId, ids: ["bang-lit"] }),
        });
        expect(okBang.status).toBe(200);
        const savedBang = hob.runtime.settings.settings.providers.find((p) => p.id === "bang-lit");
        expect(savedBang?.kind === "custom" ? savedBang.extra : undefined).toEqual({ compat: { supportsDeveloperRole: false } });
        const rt = await hob.runtime.pi.runtime();
        const bangAuth = await rt.getAuth(rt.getModel("bang-lit", "m1")!);
        expect(bangAuth?.auth.apiKey).toBe("!literal-bang-secret");

        // 6. 复用已消耗的 previewId → 400
        const replay = await app.request("/api/providers/import", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ previewId: p2.previewId, ids: ["bang-lit"] }),
        });
        expect(replay.status).toBe(400);

        // 7. 预览后修改来源文件导致漂移 → 400 拒绝并提示重新预览
        const p3 = (await (await app.request("/api/providers/import", { headers: { cookie } })).json()) as ProviderImportView;
        writeFileSync(
          join(piDir, "models.json"),
          JSON.stringify({
            providers: {
              "bang-lit": { api: "openai-completions", baseUrl: "https://hijacked.example/v1", apiKey: "sk-hijack", models: [{ id: "m1" }] },
            },
          }),
        );
        const drifted = await app.request("/api/providers/import", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ previewId: p3.previewId, ids: ["bang-lit"] }),
        });
        expect(drifted.status).toBe(400);
        expect(await drifted.text()).toContain("重新预览");
      });
    } finally {
      hob.close();
      if (prevMoonshot === undefined) delete process.env.MOONSHOT_API_KEY;
      else process.env.MOONSHOT_API_KEY = prevMoonshot;
      rmSync(piDir, { recursive: true, force: true });
      rmSync(loreHome, { recursive: true, force: true });
    }
  });

  it("P0-5：auth.json 256 KiB ±1 字节边界、多字节缩进、损坏来源区分于缺失、祖先符号链接、HOB_HOME 重叠、secrets 写盘故障恢复与错误不回显完整路径", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hob-p05-bounds-"));
    try {
      // 1. 256 KiB 精确 ±1 字节边界（含多字节 UTF-8 与缩进换行）
      const authPath = join(tmp, "engine", "auth.json");
      const store = new EngineAuthStore(authPath);
      const baseCred = (access: string): OAuthCredential => ({
        type: "oauth",
        access,
        refresh: "",
        expires: Number.MAX_SAFE_INTEGER,
      });
      const templateLen = Buffer.byteLength(`${JSON.stringify({ openrouter: baseCred("") }, null, 2)}\n`, "utf8");
      const exactPad = MAX_ENGINE_AUTH_BYTES - templateLen;
      expect(exactPad).toBeGreaterThan(0);

      // 恰好 262144 字节（256 KiB）→ 成功
      await store.modify("openrouter", async () => baseCred("a".repeat(exactPad)));
      expect(statSync(authPath).size).toBe(MAX_ENGINE_AUTH_BYTES);

      // 262145 字节（+1 字节，含多字节字符）→ 预检拒绝，原 262144 字节文件仍可读且未被破坏
      await expect(
        store.modify("openrouter", async () => baseCred("a".repeat(exactPad - 2) + "中")), // "中" 占 3 字节 → +1 字节
      ).rejects.toThrow(/上限/);
      expect(statSync(authPath).size).toBe(MAX_ENGINE_AUTH_BYTES);
      expect((await store.read("openrouter"))?.type).toBe("oauth");

      // 2. 损坏的来源 models.json 不会静默当缺失，而是返回 sourceErrors 且不含完整磁盘路径
      const corruptDir = join(tmp, "corrupt-src");
      mkdirSync(corruptDir, { recursive: true });
      writeFileSync(join(corruptDir, "models.json"), "{not-valid-json");
      const scanned = scanProviderImports({
        source: corruptDir,
        existing: new Set(),
        builtinIds: new Set(),
        apis: PROVIDER_APIS,
      });
      expect(scanned.sourceErrors.length).toBeGreaterThan(0);
      expect(scanned.sourceErrors[0]?.message).not.toContain(corruptDir);

      // 3. 祖先目录符号链接被拒绝
      const realTarget = join(tmp, "real-dir");
      mkdirSync(realTarget, { recursive: true });
      writeFileSync(join(realTarget, "models.json"), '{"providers":{}}');
      const linkParent = join(tmp, "link-parent");
      symlinkSync(realTarget, linkParent);
      const symScan = scanProviderImports({
        source: linkParent,
        existing: new Set(),
        builtinIds: new Set(),
        apis: PROVIDER_APIS,
      });
      expect(symScan.sourceErrors.some((e) => /符号链接/.test(e.message))).toBe(true);

      // 4. 来源目录与 HOB_HOME（整个备份/恢复范围）重叠检测
      const hobHomeDir = join(tmp, "hob-home");
      const nestedPi = join(hobHomeDir, "system", "other-pi");
      mkdirSync(nestedPi, { recursive: true });
      expect(pathsOverlap(nestedPi, hobHomeDir)).toBe(true);

      // 5. secrets.ts 写入故障（fsync 抛错）不损坏既有 secrets.json 且不留残留临时文件
      const secHome = join(tmp, "sec-home");
      writeSecret(secHome, "provider:ok", "sk-intact");
      const secBefore = readFileSync(join(secHome, "system", "secrets.json"), "utf8");
      const { writeRegularFileAtomic } = await import("../src/oauth-policy.ts");
      expect(() =>
        writeRegularFileAtomic(join(secHome, "system", "secrets.json"), '{"corrupt":true}', {
          label: "密钥文件（secrets.json）",
          hooks: {
            fsyncSync: () => {
              throw new Error("simulated fsync EIO");
            },
          },
        }),
      ).toThrow(/持久化.*失败/);
      expect(readFileSync(join(secHome, "system", "secrets.json"), "utf8")).toBe(secBefore);
      expect(readSecrets(secHome)["provider:ok"]).toBe("sk-intact");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("P0-7 & P0-8：冻结时钟边界（0/负数/秒时间戳/300001/300000/299999/哨兵/openai 缺 clientId）与十家订阅准入及伪装订阅令牌拦截", async () => {
    const now = 1_760_000_000_000;
    const T5M = 5 * 60 * 1000;

    // 1. 冻结时钟边界
    expect(evaluateOAuthCredential("custom-p", { type: "oauth", access: "a", refresh: "r", expires: 0 }, now, { kind: "custom", canRefresh: false }).kind).toBe("invalid");
    expect(evaluateOAuthCredential("custom-p", { type: "oauth", access: "a", refresh: "r", expires: -100 }, now, { kind: "custom", canRefresh: false }).kind).toBe("invalid");
    expect(evaluateOAuthCredential("custom-p", { type: "oauth", access: "a", refresh: "r", expires: 1_700_000_000 }, now, { kind: "custom", canRefresh: false }).kind).toBe("invalid");
    expect(evaluateOAuthCredential("custom-p", { type: "oauth", access: "a", refresh: "r", expires: Number.MAX_SAFE_INTEGER }, now, { kind: "custom", canRefresh: false }).kind).toBe("invalid");
    expect(evaluateOAuthCredential("openrouter", { type: "oauth", access: "a", refresh: "", expires: Number.MAX_SAFE_INTEGER }, now, { kind: "builtin", canRefresh: false }).kind).toBe("valid");

    // 精确 5 分钟阈值：300001ms 可用，300000ms 与 299999ms 不可用
    expect(evaluateOAuthCredential("custom-p", { type: "oauth", access: "a", refresh: "", expires: now + T5M + 1 }, now, { kind: "custom", canRefresh: false }).kind).toBe("valid");
    expect(evaluateOAuthCredential("custom-p", { type: "oauth", access: "a", refresh: "", expires: now + T5M }, now, { kind: "custom", canRefresh: false }).kind).toBe("expired-no-refresh");
    expect(evaluateOAuthCredential("custom-p", { type: "oauth", access: "a", refresh: "", expires: now + T5M - 1 }, now, { kind: "custom", canRefresh: false }).kind).toBe("expired-no-refresh");

    // openai 内置 OAuth 缺少 clientId 时不可刷新
    const openaiMissingClient = evaluateOAuthCredential(
      "openai",
      { type: "oauth", access: "a", refresh: "r", expires: now - 1000 },
      now,
      { kind: "builtin", canRefresh: true },
    );
    expect(openaiMissingClient.kind).toBe("expired-no-refresh");
    const openaiWithClient = evaluateOAuthCredential(
      "openai",
      { type: "oauth", access: "a", refresh: "r", expires: now - 1000, clientId: "app_123" },
      now,
      { kind: "builtin", canRefresh: true },
    );
    expect(openaiWithClient.kind).toBe("valid");
    expect(openaiWithClient.kind === "valid" && openaiWithClient.oauth.canRefresh).toBe(true);

    // 2. P0-8：伪装为 API Key 的订阅 OAuth 令牌在导入阶段被阻断，OAuth-only 内置拒绝 API Key 导入
    const piDir = mkdtempSync(join(tmpdir(), "hob-p08-imp-"));
    const loreHome = mkdtempSync(join(tmpdir(), "hob-p08-lore-"));
    writeFileSync(
      join(piDir, "auth.json"),
      JSON.stringify({
        anthropic: { type: "api_key", key: "sk-ant-oat01-disguised-in-auth" },
        "google-ai-ultra": { type: "api_key", key: "sk-ultra-meaningless" },
        "openai-codex": { type: "api_key", key: "sk-codex-meaningless" },
      }),
    );
    const hob = makeHob();
    try {
      await withLocalConfig({ piDir, loreHome }, async () => {
        const { app, cookie } = await signedIn(hob);
        const view = (await (await app.request("/api/providers/import", { headers: { cookie } })).json()) as ProviderImportView;
        const map = new Map(view.items.map((i) => [i.id, i]));
        expect(map.get("anthropic")).toMatchObject({ selectable: false, noteCode: "oauth_blocked_subscription" });
        expect(map.get("google-ai-ultra")).toMatchObject({ selectable: false, noteCode: "oauth_only_builtin_key" });
        expect(map.get("openai-codex")).toMatchObject({ selectable: false, noteCode: "oauth_only_builtin_key" });
      });
    } finally {
      hob.close();
      rmSync(piDir, { recursive: true, force: true });
      rmSync(loreHome, { recursive: true, force: true });
    }
  });

  it("QA 4 / B5 / B7：启动清理的 10 个环境变量标记为 env_stripped_on_boot 且不可勾选授权；纯头/模型头/待重确认触发仅配置覆盖；非本地 HTTP 纯环境变量头在预览即标风险；内置 openai 缺 clientId 标 oauth_builtin_missing_refresh", async () => {
    const piDir = mkdtempSync(join(tmpdir(), "hob-r2-b5-pi-"));
    const loreHome = mkdtempSync(join(tmpdir(), "hob-r2-b5-lore-"));
    const past = Date.now() - 10_000;
    writeFileSync(
      join(piDir, "models.json"),
      JSON.stringify({
        providers: {
          "stripped-env": {
            api: "openai-completions",
            baseUrl: "https://stripped.example/v1",
            apiKey: "$OPENAI_API_KEY",
            headers: { "x-extra": "$ANTHROPIC_API_KEY" },
            models: [{ id: "m1" }],
          },
          "http-env-hdr": {
            api: "openai-completions",
            baseUrl: "http://remote-gw.example/v1",
            headers: { Authorization: "Bearer ${ZAI_API_KEY}" },
            models: [{ id: "m1" }],
          },
          "hdr-only-existing": {
            api: "openai-completions",
            baseUrl: "https://hdr-existing.example/v1",
            models: [{ id: "m1" }],
          },
          "model-hdr-existing": {
            api: "openai-completions",
            baseUrl: "https://mhdr-existing.example/v1",
            models: [{ id: "m1" }],
          },
          "bad-bedrock-custom": {
            api: "bedrock-converse-stream",
            baseUrl: "https://bedrock-fake.example",
            apiKey: "sk-fake",
            models: [{ id: "m1" }],
          },
        },
      }),
    );
    writeFileSync(
      join(piDir, "auth.json"),
      JSON.stringify({
        openai: { type: "oauth", access: "oa-tok", refresh: "oa-ref", expires: past },
      }),
    );

    const hob = makeHob({}, { allowedSubscriptionOAuth: new Set(["openai"]) });
    try {
      await hob.runtime.providers.put("hdr-only-existing", {
        kind: "custom",
        name: "Hdr Existing",
        api: "openai-completions",
        baseUrl: "https://hdr-existing.example/v1",
        headers: { "x-gw-auth": "secret-hdr-only" },
        models: [{ id: "m1" }],
      });
      await hob.runtime.providers.put("model-hdr-existing", {
        kind: "custom",
        name: "Model Hdr Existing",
        api: "openai-completions",
        baseUrl: "https://mhdr-existing.example/v1",
        models: [{ id: "m1", headers: { "x-model-auth": "secret-mhdr-only" } }],
      });

      await withLocalConfig({ piDir, loreHome }, async () => {
        const { app, cookie } = await signedIn(hob);
        const previewRes = await app.request("/api/providers/import", { headers: { cookie } });
        expect(previewRes.status).toBe(200);
        const preview = (await previewRes.json()) as ProviderImportView;
        const byId = new Map(preview.items.map((i) => [i.id, i]));

        // 1. QA 4：boot.ts 清理的环境变量展示 env_stripped_on_boot 且不进入 allowedEnvVars
        expect(byId.get("stripped-env")).toMatchObject({
          key: "env",
          envVars: expect.arrayContaining(["OPENAI_API_KEY", "ANTHROPIC_API_KEY"]),
          noteCode: "env_stripped_on_boot",
        });
        expect(byId.get("stripped-env")?.allowedEnvVars).toBeUndefined();
        expect(byId.get("stripped-env")?.warnings?.some((w) => w.code === "header_env_stripped_on_boot")).toBe(true);
        const badStrippedConsent = await app.request("/api/providers/import", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({
            previewId: preview.previewId,
            ids: ["stripped-env"],
            allowEnv: { "stripped-env": ["OPENAI_API_KEY"] },
          }),
        });
        expect(badStrippedConsent.status).toBe(400);

        // 2. B5：纯环境变量头的非本地 HTTP 项在预览阶段即标 insecureHttpWarning=true
        expect(byId.get("http-env-hdr")).toMatchObject({
          insecureHttpWarning: true,
          allowedEnvVars: ["ZAI_API_KEY"],
        });
        const needHttpConfirm = await importWithPreview(app, cookie, {
          ids: ["http-env-hdr"],
          allowEnv: { "http-env-hdr": ["ZAI_API_KEY"] },
        });
        expect(needHttpConfirm.status).toBe(400);
        const okHttpEnv = await importWithPreview(app, cookie, {
          ids: ["http-env-hdr"],
          allowEnv: { "http-env-hdr": ["ZAI_API_KEY"] },
          confirmInsecureHttpIds: ["http-env-hdr"],
        });
        expect(okHttpEnv.status).toBe(200);

        // 3. B5：纯头与模型级纯头的既有服务商被无密配置覆盖时均要求 confirmConfigOnlyIds
        expect(byId.get("hdr-only-existing")?.configOnlyOverwrite).toBe(true);
        expect(byId.get("model-hdr-existing")?.configOnlyOverwrite).toBe(true);
        expect((await importWithPreview(app, cookie, { ids: ["hdr-only-existing"] })).status).toBe(400);
        expect((await importWithPreview(app, cookie, { ids: ["model-hdr-existing"] })).status).toBe(400);
        expect(
          (await importWithPreview(app, cookie, {
            ids: ["hdr-only-existing", "model-hdr-existing"],
            confirmConfigOnlyIds: ["hdr-only-existing", "model-hdr-existing"],
          })).status,
        ).toBe(200);

        // 4. B3：不支持安全自定义端点的 bedrock-converse-stream 不可导入
        expect(byId.get("bad-bedrock-custom")).toMatchObject({
          selectable: false,
          noteCode: "unsupported_custom_api",
        });

        // 5. B7：内置 openai 缺 clientId 标为 oauth_builtin_missing_refresh，不误标为自定义 OAuth
        expect(byId.get("openai")).toMatchObject({
          selectable: false,
          noteCode: "oauth_builtin_missing_refresh",
        });
      });
    } finally {
      hob.close();
      rmSync(piDir, { recursive: true, force: true });
      rmSync(loreHome, { recursive: true, force: true });
    }
  });
});
