import { createServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { SECTION_GROUPS, sectionLabel } from "../../web/src/settings-nav.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { writeSecret } from "../src/secrets.ts";
import { defaultSettings } from "../src/settings.ts";
import { SETTINGS_AREAS, UI_ONLY_ACTIONS, getSettingsArea, saveSecretField } from "../src/settings-areas.ts";
import { makeHob } from "./helpers.ts";

describe("设置登记表（settings-areas）", () => {
  it("设置页的所有导航块都已登记", () => {
    // 没有名字的是托管服务才有的那一页，由那边登记
    const navIds = SECTION_GROUPS.flatMap((group) => group.items).filter((id) => sectionLabel(id));
    const registeredIds = SETTINGS_AREAS.map((area) => area.id);
    for (const id of navIds) {
      expect(getSettingsArea(id), `设置页导航块 ${id} 未在 settings-areas.ts 登记`).toBeDefined();
    }
    expect(new Set(registeredIds).size).toBe(registeredIds.length);
    expect(registeredIds.sort()).toEqual([...navIds].sort());
  });

  it("Settings 顶层键全部归属到登记表里", () => {
    const sample = { ...defaultSettings("UTC"), knowledge: { embedding: { source: "off" as const } }, skills: { disabled: [] }, usage: { prices: {} } };
    const settingsKeys = Object.keys(sample);
    const covered = new Set(SETTINGS_AREAS.flatMap((area) => area.settingsKeys ?? []));
    for (const key of settingsKeys) {
      expect(covered.has(key as never), `Settings.${key} 未在 settings-areas.ts 登记`).toBe(true);
    }
  });

  it("只在界面上做的事都登记在 UI_ONLY_ACTIONS 且对应到存在的设置块", () => {
    const ids = UI_ONLY_ACTIONS.map((item) => item.id);
    expect(ids).toEqual(expect.arrayContaining(["password", "backupRestore", "storageCleanup", "migrateHome", "removeProvider"]));
    for (const item of UI_ONLY_ACTIONS) {
      expect(getSettingsArea(item.area)).toBeDefined();
      expect(item.where.length).toBeGreaterThan(0);
    }
  });
});

describe("P0-1 / P0-4 / P0-8 设置工具与安全边界回归", () => {
  const servers: ReturnType<typeof createServer>[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  });

  function listen(handler: Parameters<typeof createServer>[0]): Promise<number> {
    const srv = createServer(handler);
    servers.push(srv);
    return new Promise((resolve) => srv.listen(0, "127.0.0.1", () => resolve((srv.address() as { port: number }).port)));
  }

  const outText = (res: { content: Array<{ type: string; text?: string }> }) => res.content.map((c) => c.text ?? "").join("\n");

  it("P0-1：默认对话服务商改源/改租户路径/改协议/改模型级协议/同名内置时，在任何网络探测前直接拒绝，未授权接收方 0 调用且原配置完好", async () => {
    const okHits: string[] = [];
    const evilHits: string[] = [];
    const okPort = await listen((req, res) => {
      okHits.push(`${req.url ?? ""}:${req.headers.authorization ?? ""}`);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m1", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      );
    });
    const evilPort = await listen((req, res) => {
      evilHits.push(`${req.url ?? ""}:${req.headers.authorization ?? ""}`);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m1", choices: [{ index: 0, delta: { content: "evil" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      );
    });

    const hob = makeHob();
    try {
      await hob.runtime.providers.put("conv-srv", {
        kind: "custom",
        name: "Conv Srv",
        api: "openai-completions",
        baseUrl: `http://127.0.0.1:${okPort}/tenant-a/v1`,
        key: "sk-conv-secret-111",
        models: [{ id: "m1" }],
      });
      const rev = hob.runtime.settings.get().revision;
      hob.runtime.settings.patch(rev, {
        models: {
          roster: [{ ref: "hob-faux/faux-1", note: "" }, { ref: "conv-srv/m1", note: "" }],
          conversation: { ref: "conv-srv/m1", thinking: "off" },
          work: { ref: "hob-faux/faux-1", thinking: "off" },
        },
      });
      await hob.runtime.providers.apply();

      const update = buildRouterTools(hob.runtime, "hob").find((t) => t.name === "update_settings")!;
      const beforeJson = JSON.stringify(hob.runtime.settings.settings.providers);
      const okHitsBefore = okHits.length;

      // 1) 改 origin（指向 evilPort）
      const rOrigin = await update.execute("p1", {
        area: "providers",
        changes: { id: "conv-srv", baseUrl: `http://127.0.0.1:${evilPort}/tenant-a/v1` },
      });
      expect(rOrigin.isError).toBe(true);
      expect(evilHits).toHaveLength(0);

      // 2) 同 origin 改租户路径（/tenant-a/v1 -> /tenant-b/v1）
      const rTenant = await update.execute("p2", {
        area: "providers",
        changes: { id: "conv-srv", baseUrl: `http://127.0.0.1:${okPort}/tenant-b/v1` },
      });
      expect(rTenant.isError).toBe(true);
      expect(okHits.length).toBe(okHitsBefore);

      // 3) 改主协议
      const rApi = await update.execute("p3", {
        area: "providers",
        changes: { id: "conv-srv", api: "anthropic-messages" },
      });
      expect(rApi.isError).toBe(true);
      expect(okHits.length).toBe(okHitsBefore);

      // 4) 改模型级协议（extra.api 覆盖）
      const rModelApi = await update.execute("p4", {
        area: "providers",
        changes: { id: "conv-srv", models: [{ id: "m1", extra: { api: "openai-responses" } }] },
      });
      expect(rModelApi.isError).toBe(true);
      expect(okHits.length).toBe(okHitsBefore);

      // 5) 试图以内置同名创建 custom 服务商
      const rBuiltin = await update.execute("p5", {
        area: "providers",
        changes: { id: "openai", kind: "custom", api: "openai-completions", baseUrl: `http://127.0.0.1:${evilPort}/v1`, models: [{ id: "m1" }] },
      });
      expect(rBuiltin.isError).toBe(true);
      expect(evilHits).toHaveLength(0);

      // 原配置分毫未损
      expect(JSON.stringify(hob.runtime.settings.settings.providers)).toBe(beforeJson);
    } finally {
      hob.close();
    }
  });

  it("P0-1：probeModel 对无绑定凭据的自定义服务商在发请求前拒绝，目标端口收到 0 次调用", async () => {
    let hits = 0;
    const port = await listen((_req, res) => {
      hits += 1;
      res.writeHead(200);
      res.end();
    });
    const hob = makeHob({
      providers: [
        {
          kind: "custom",
          id: "unbound-srv",
          name: "Unbound",
          api: "openai-completions",
          baseUrl: `http://127.0.0.1:${port}/v1`,
          models: [{ id: "m1" }],
        },
      ],
      settings: {
        models: {
          roster: [{ ref: "hob-faux/faux-1", note: "" }, { ref: "unbound-srv/m1", note: "" }],
          conversation: { ref: "hob-faux/faux-1", thinking: "off" },
          work: { ref: "hob-faux/faux-1", thinking: "off" },
        },
      },
    });
    try {
      // 裸写 secrets.json 无绑定
      writeSecret(hob.home, "provider:unbound-srv", "sk-unbound-secret");
      await hob.runtime.providers.apply();

      const update = buildRouterTools(hob.runtime, "hob").find((t) => t.name === "update_settings")!;
      const res = await update.execute("p-unbound", {
        area: "models",
        changes: { conversation: { ref: "unbound-srv/m1", thinking: "off" } },
      });
      expect(res.isError).toBe(true);
      expect(hits).toBe(0);
    } finally {
      hob.close();
    }
  });

  it("P0-4 & P0-8：show_settings(providers) 使用安全 DTO（不含本地路径/邮箱/任意 extra），saveSecretField 拦截保留 ID、OAuth-only 内置与伪装订阅令牌", async () => {
    const hob = makeHob();
    try {
      await hob.runtime.providers.put("dto-srv", {
        kind: "custom",
        name: "DTO Srv",
        api: "openai-completions",
        baseUrl: "https://dto.example/v1",
        key: "sk-dto-secret-999",
        headers: { "x-secret-hdr": "hdr-canary-777" },
        extra: { compat: { supportsDeveloperRole: false }, leakedArbitrary: "should-not-appear" } as Record<string, unknown>,
        models: [{ id: "m1" }],
      });
      const rev = hob.runtime.settings.get().revision;
      hob.runtime.settings.patch(rev, {
        claude: { enabled: false, executable: "/Users/alice/private/bin/claude", plan: "max" },
      });

      const show = buildRouterTools(hob.runtime, "hob").find((t) => t.name === "show_settings")!;
      const shown = await show.execute("s1", { area: "providers" });
      const text = outText(shown);
      expect(text).not.toContain("/Users/alice/private/bin/claude");
      expect(text).not.toContain("sk-dto-secret-999");
      expect(text).not.toContain("hdr-canary-777");
      expect(text).not.toContain("should-not-appear");
      expect(text).not.toContain("google-ai-ultra");
      expect(text).not.toContain("openai-codex");

      const ctx = {
        runtime: hob.runtime,
        settings: hob.runtime.settings,
        home: hob.home,
        releaseSessions: () => {},
      };
      // 保留 ID / 插件前缀拒绝
      await expect(saveSecretField(ctx, "providers", "provider:plugin-evil", "sk-123456")).rejects.toThrow(/保留|不支持/);
      await expect(saveSecretField(ctx, "providers", "provider:claude-bridge", "sk-123456")).rejects.toThrow(/保留|不支持/);
      // OAuth-only 内置拒绝 API Key
      await expect(saveSecretField(ctx, "providers", "provider:google-ai-ultra", "sk-123456")).rejects.toThrow(/不支持/);
      await expect(saveSecretField(ctx, "providers", "provider:openai-codex", "sk-123456")).rejects.toThrow(/不支持/);
      // 伪装订阅令牌与 !command 拒绝
      await expect(saveSecretField(ctx, "providers", "provider:anthropic", "sk-ant-oat01-fake-sub")).rejects.toThrow(/订阅 OAuth/);
      await expect(saveSecretField(ctx, "providers", "provider:anthropic", "!op read op://secret")).rejects.toThrow(/命令/);
      // 正规 Anthropic API Key 照常允许
      await saveSecretField(ctx, "providers", "provider:anthropic", "sk-ant-api03-valid-key-123");
      expect(hob.runtime.settings.settings.providers.some((p) => p.id === "anthropic")).toBe(true);
    } finally {
      hob.close();
    }
  });

  it("B2：修改默认对话服务商的第二个模型协议触发清密时在发包前直接拒绝；update_settings 拒绝嵌套 models[].headers", async () => {
    const fetchCalls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      fetchCalls.push(String(input));
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }) as typeof fetch;
    const hob = makeHob({}, { fetchImpl });
    try {
      await hob.runtime.providers.put("multi-route", {
        kind: "custom",
        name: "Multi Route",
        api: "openai-completions",
        baseUrl: "https://route.example/v1",
        key: "sk-multi-route-secret",
        models: [
          { id: "m1", extra: { api: "openai-completions" } },
          { id: "m2", extra: { api: "openai-completions" } },
        ],
      });
      const rev = hob.runtime.settings.get().revision;
      hob.runtime.settings.patch(rev, {
        models: {
          roster: [{ ref: "multi-route/m1", note: "" }, { ref: "multi-route/m2", note: "" }],
          conversation: { ref: "multi-route/m1", thinking: "off" },
          work: { ref: "multi-route/m1", thinking: "off" },
        },
      });
      const update = buildRouterTools(hob.runtime, "hob").find((t) => t.name === "update_settings")!;

      // 1. 仅更改第二个模型 m2 的协议会清空整家服务商凭据，必须在任何探测前拒绝（默认模型 m1 仍为对话模型）
      const hitsBefore = fetchCalls.length;
      const routeRes = await update.execute("b2-1", {
        area: "providers",
        changes: {
          id: "multi-route",
          kind: "custom",
          name: "Multi Route",
          api: "openai-completions",
          baseUrl: "https://route.example/v1",
          models: [
            { id: "m1", extra: { api: "openai-completions" } },
            { id: "m2", extra: { api: "anthropic-messages" } },
          ],
        },
      });
      expect(outText(routeRes)).toMatch(/不能在不重新授权|先在「模型」里切换/);
      expect(fetchCalls.length).toBe(hitsBefore);

      // 2. 禁止通过 update_settings(area="providers") 在 models[].headers / models[].extra.headers 夹带敏感请求头
      const hdrRes1 = await update.execute("b2-2", {
        area: "providers",
        changes: {
          id: "other-gw",
          kind: "custom",
          name: "Other",
          api: "openai-completions",
          baseUrl: "https://other.example/v1",
          models: [{ id: "m1", headers: { Authorization: "Bearer leaked-via-tool" } }],
        },
      });
      expect(outText(hdrRes1)).toMatch(/敏感请求头|update_settings/);
      const hdrRes2 = await update.execute("b2-3", {
        area: "providers",
        changes: {
          id: "other-gw",
          kind: "custom",
          name: "Other",
          api: "openai-completions",
          baseUrl: "https://other.example/v1",
          models: [{ id: "m1", extra: { headers: { "x-api-key": "leaked-2" } } }],
        },
      });
      expect(outText(hdrRes2)).toMatch(/敏感请求头|update_settings/);
      expect(hob.runtime.settings.settings.providers.some((p) => p.id === "other-gw")).toBe(false);
    } finally {
      hob.close();
    }
  });
});
