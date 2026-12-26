import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, statSync, symlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { setLocale } from "../../shared/i18n.ts";
import type {
  Assistant,
  KiokuDevicePollResult,
  KiokuDeviceStartResult,
  KiokuImportView,
  LocalMemoryMigrateResult,
  MemoryConfig,
} from "../../shared/types.ts";
import { browserShellEnv } from "../src/desktop-tools.ts";
import { createApp } from "../src/http.ts";
import {
  buildKiokuTools,
  clearKiokuEnvProfileCache,
  clip,
  formatKiokuBootStable,
  formatKiokuEpisodes,
  formatKiokuGuidance,
  inspectLocalMemory,
  isTrivialPrompt,
  KIOKU_RECALL_TIMEOUT_MS,
  kiokuConnection,
  KiokuMemoryAdapter,
  kiokuPromptLines,
  KiokuService,
  kiokuUnconfiguredPromptLines,
  parseLocalMemoryEntries,
  probeKioku,
  saveKiokuConnection,
  STATIC_KIOKU_TOOLS,
} from "../src/memory/providers/kioku.ts";
import { activityLabel } from "../src/router-activity.ts";
import { toolTitle } from "../src/transcript.ts";
import { userError } from "../src/user-facing.ts";
import { call, makeHob, text, waitFor } from "./helpers.ts";
import { existsSync, logAt, readFileSync, rmSync, writeFileSync } from "./stored-files.ts";

const tempDirs: string[] = [];
function tempDir(prefix = "hob-kioku-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function kiokuConfigFile(home: string): string {
  return join(home, "system", "kioku", "config.json");
}

afterEach(() => {
  setLocale("zh-CN");
  clearKiokuEnvProfileCache();
  for (const key of ["HOB_KIOKU_URL", "HOB_KIOKU_API_KEY", "HOB_KIOKU_API_KEY_FILE", "HOB_LOCAL_KIOKU_CONFIG_DIR"]) {
    delete process.env[key];
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function signedIn(hob: ReturnType<typeof makeHob>) {
  const app = createApp(hob.runtime, { home: hob.home });
  const response = await app.request("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "test" }),
  });
  expect(response.status).toBe(200);
  const cookie = response.headers.get("set-cookie")?.split(";")[0] ?? "";
  return { app, cookie };
}

function makeWhoAmI(overrides: Partial<{
  name: string;
  prefix: string;
  canWrite: boolean;
  canResolveCredentials: boolean;
  allowedRealms: string[] | null;
  focusRealms: string[] | null;
  envs: string[];
  pendingDreamCount: number;
}> = {}) {
  return {
    accountName: "Owner",
    key: {
      id: "11111111-1111-4111-8111-111111111111",
      name: overrides.name ?? "Hob Main",
      prefix: overrides.prefix ?? "kk_abc",
      runtimeFamily: "hob",
      envs: overrides.envs ?? ["prod"],
      allowedRealms: overrides.allowedRealms === undefined ? ["personal", "work"] : overrides.allowedRealms,
      focusRealms: overrides.focusRealms === undefined ? ["work"] : overrides.focusRealms,
      canWrite: overrides.canWrite ?? true,
      canResolveCredentials: overrides.canResolveCredentials ?? false,
    },
    client: { slug: "hob", name: overrides.name ?? "Hob Main", runtimeFamily: "hob" },
    ...(overrides.pendingDreamCount !== undefined ? { pendingDreamCount: overrides.pendingDreamCount } : {}),
  };
}

describe("Kioku 配置安全与部署态", () => {
  it("0700 目录 / 0600 原子写、保留未知键、换地址清旧 Key、永不回显明文", () => {
    const home = tempDir();
    const dir = join(home, "system", "kioku");
    mkdirSync(dir, { recursive: true });
    writeFileSync(kiokuConfigFile(home), JSON.stringify({ custom_note: "keep-me" }));

    const saved = saveKiokuConnection(home, { baseUrl: "http://127.0.0.1:19001/", apiKey: "kk_secret_123" });
    expect(saved).toMatchObject({
      configured: true,
      baseUrl: "http://127.0.0.1:19001",
      source: "config",
      deployed: false,
      keyConfigured: true,
    });
    expect(JSON.stringify(saved)).not.toContain("kk_secret_123");
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(kiokuConfigFile(home)).mode & 0o777).toBe(0o600);

    // 同地址留空 apiKey 保留旧 Key 与未知键
    saveKiokuConnection(home, { baseUrl: "http://127.0.0.1:19001" });
    const sameDoc = JSON.parse(readFileSync(kiokuConfigFile(home), "utf8")) as Record<string, unknown>;
    expect(sameDoc).toMatchObject({ base_url: "http://127.0.0.1:19001", api_key: "kk_secret_123", custom_note: "keep-me" });

    // 换地址留空 apiKey 清掉旧 Key
    const changed = saveKiokuConnection(home, { baseUrl: "https://kioku.example.com" });
    expect(changed).toMatchObject({ configured: false, baseUrl: "https://kioku.example.com", keyConfigured: false });
    const changedDoc = JSON.parse(readFileSync(kiokuConfigFile(home), "utf8")) as Record<string, unknown>;
    expect(changedDoc.api_key).toBeUndefined();
    expect(changedDoc.custom_note).toBe("keep-me");
  });

  it("拒绝非法 URL（userinfo/query/hash/控制符/公网 http）、非法 Key 与符号链接", () => {
    const home = tempDir();
    expect(() => saveKiokuConnection(home, { baseUrl: "", apiKey: "kk_1" })).toThrow(/不能为空/);
    expect(() => saveKiokuConnection(home, { baseUrl: "http://kioku.example.com", apiKey: "kk_1" })).toThrow(/https/);
    expect(() => saveKiokuConnection(home, { baseUrl: "https://user:pass@kioku.example.com", apiKey: "kk_1" })).toThrow(/用户名/);
    expect(() => saveKiokuConnection(home, { baseUrl: "https://kioku.example.com?a=1", apiKey: "kk_1" })).toThrow(/查询参数/);
    expect(() => saveKiokuConnection(home, { baseUrl: "https://kioku.example.com#frag", apiKey: "kk_1" })).toThrow(/片段/);
    expect(() => saveKiokuConnection(home, { baseUrl: "https://kioku.example.com\n", apiKey: "kk_1" })).toThrow();
    expect(() => saveKiokuConnection(home, { baseUrl: "https://kioku.example.com", apiKey: "kk_坏密钥" })).toThrow(/ASCII/);
    expect(() => saveKiokuConnection(home, { baseUrl: "https://kioku.example.com", apiKey: "kk_with space" })).toThrow(/ASCII/);

    // 内网 / Tailscale / .local / .ts.net 允许明文 http
    expect(saveKiokuConnection(home, { baseUrl: "http://box.tail.ts.net:3000", apiKey: "kk_ok" }).configured).toBe(true);
    expect(saveKiokuConnection(home, { baseUrl: "http://nas.local:3000", apiKey: "kk_ok" }).configured).toBe(true);

    // 符号链接目录 / 文件必须拒绝
    const linkHome = tempDir();
    const realTarget = tempDir();
    mkdirSync(join(linkHome, "system"), { recursive: true });
    symlinkSync(realTarget, join(linkHome, "system", "kioku"));
    expect(() => saveKiokuConnection(linkHome, { baseUrl: "http://127.0.0.1:3000", apiKey: "kk_ok" })).toThrow(/符号链接/);
  });

  it("UTF-16 代理对安全 clip() 不会切开 emoji", () => {
    const sample = "ab🚀cd"; // "ab" (2) + "🚀" (2 UTF-16 code units) + "cd" (2)
    expect(clip(sample, 3)).toBe("ab");
    expect(clip(sample, 4)).toBe("ab🚀");
    expect(clip(sample, 10)).toBe(sample);
  });

  it("部署级环境变量（HOB_KIOKU_URL + HOB_KIOKU_API_KEY / _FILE）优先，且浏览器/UI 写入与 bash 均受保护", () => {
    const home = tempDir();
    const secretFile = join(tempDir(), "kioku.key");
    writeFileSync(secretFile, "kk_from_file\n", { mode: 0o600 });

    const envFile: NodeJS.ProcessEnv = {
      HOB_KIOKU_URL: "https://deploy.kioku.example/",
      HOB_KIOKU_API_KEY_FILE: secretFile,
    };
    const info = kiokuConnection(home, envFile);
    expect(info).toMatchObject({
      configured: true,
      baseUrl: "https://deploy.kioku.example",
      source: "env",
      deployed: true,
      keyConfigured: true,
    });
    expect(JSON.stringify(info)).not.toContain("kk_from_file");
    expect(() => saveKiokuConnection(home, { baseUrl: "http://127.0.0.1:3000", apiKey: "kk_new" }, envFile)).toThrow(/部署配置/);

    // bash 环境剥离 HOB_KIOKU_*
    const clean = browserShellEnv({
      PATH: "/usr/bin",
      HOB_KIOKU_URL: "https://deploy.kioku.example",
      HOB_KIOKU_API_KEY: "kk_secret",
      HOB_KIOKU_API_KEY_FILE: secretFile,
    });
    expect(clean.PATH).toBe("/usr/bin");
    expect(clean.HOB_KIOKU_URL).toBeUndefined();
    expect(clean.HOB_KIOKU_API_KEY).toBeUndefined();
    expect(clean.HOB_KIOKU_API_KEY_FILE).toBeUndefined();
  });
});

describe("Kioku 连接测试与权限探测（probeKioku）", () => {
  it("校验 health api===3、识别 503 database_unavailable、3xx redirect、401，并缓存 whoami 元数据", async () => {
    const home = tempDir();
    saveKiokuConnection(home, { baseUrl: "http://127.0.0.1:19002", apiKey: "kk_live_1" });

    // 503 database_unavailable（兼容旧 code 字段与 Kioku /v1/health 真实载荷）
    const dbDownLegacy = async () =>
      new Response(JSON.stringify({ code: "database_unavailable", error: "db down" }), { status: 503 });
    expect(await probeKioku(home, {}, { fetchImpl: dbDownLegacy as typeof fetch })).toEqual({
      ok: false,
      reason: "database_unavailable",
    });

    const dbUnavailableHealth = async () =>
      new Response(
        JSON.stringify({ status: "unavailable", version: "1.2.0", api: 3, database: "unavailable" }),
        { status: 503 },
      );
    expect(await probeKioku(home, {}, { fetchImpl: dbUnavailableHealth as typeof fetch })).toEqual({
      ok: false,
      reason: "database_unavailable",
    });

    // 503 database_failed（Kioku 数据库启动检查未通过，进入只读诊断态）
    const dbFailedHealth = async () =>
      new Response(
        JSON.stringify({ status: "unavailable", version: "1.2.0", api: 3, database: "failed" }),
        { status: 503 },
      );
    expect(await probeKioku(home, {}, { fetchImpl: dbFailedHealth as typeof fetch })).toEqual({
      ok: false,
      reason: "database_failed",
    });

    // 反代 HTML 503 与无 database/code 字段的通用 JSON 503 均不误判为 Kioku 数据库错误
    const proxy503 = async () => new Response("<html>503 Service Unavailable</html>", { status: 503 });
    expect(await probeKioku(home, {}, { fetchImpl: proxy503 as typeof fetch })).toEqual({
      ok: false,
      reason: "unreachable",
    });
    const genericJson503 = async () =>
      new Response(JSON.stringify({ status: "unavailable" }), { status: 503 });
    expect(await probeKioku(home, {}, { fetchImpl: genericJson503 as typeof fetch })).toEqual({
      ok: false,
      reason: "unreachable",
    });

    // 只有 503 + database 字段还不够：必须是 Kioku 健康响应的 status=unavailable 且 api=3，
    // 否则反代或其他服务的 503 会被误判成 Kioku 数据库故障。
    const lookalike503 = [
      { status: "ok", version: "1.2.0", api: 3, database: "failed" },
      { status: "degraded", version: "1.2.0", api: 3, database: "unavailable" },
      { version: "1.2.0", api: 3, database: "failed" },
      { status: "unavailable", version: "1.2.0", database: "unavailable" },
      { status: "unavailable", version: "1.2.0", api: 2, database: "failed" },
    ];
    for (const body of lookalike503) {
      const lookalike = async () => new Response(JSON.stringify(body), { status: 503 });
      expect(await probeKioku(home, {}, { fetchImpl: lookalike as typeof fetch })).toEqual({
        ok: false,
        reason: "unreachable",
      });
    }

    // 3xx 重定向绝不跟随
    let redirectOpt: RequestRedirect | undefined;
    const redir = async (_url: string, init?: RequestInit) => {
      redirectOpt = init?.redirect;
      return new Response("", { status: 302, headers: { location: "https://evil.example" } });
    };
    expect(await probeKioku(home, {}, { fetchImpl: redir as typeof fetch })).toEqual({
      ok: false,
      reason: "redirect",
    });
    expect(redirectOpt).toBe("manual");

    // API 代际不兼容
    const oldApi = async () => new Response(JSON.stringify({ status: "ok", version: "0.9.0", api: 2 }), { status: 200 });
    expect(await probeKioku(home, {}, { fetchImpl: oldApi as typeof fetch })).toEqual({
      ok: false,
      reason: "incompatible_api",
    });

    // 保存的 Key 绝不发给另一个地址
    let leakedAuth: string | undefined;
    const probeOther = async (_url: string, init?: RequestInit) => {
      leakedAuth = (init?.headers as Record<string, string> | undefined)?.authorization;
      return new Response(JSON.stringify({ status: "ok", version: "1.1.0", api: 3 }), { status: 200 });
    };
    expect(await probeKioku(home, { baseUrl: "https://other.example" }, { fetchImpl: probeOther as typeof fetch })).toEqual({
      ok: false,
      reason: "missing_key",
    });
    expect(leakedAuth).toBeUndefined();

    // 正常通过：缓存 server_profile（含 pendingDreamCount、canWrite、canResolveCredentials、realms 等）
    const okFetch = async (url: string, init?: RequestInit) => {
      expect(init?.redirect).toBe("manual");
      if (url.endsWith("/v1/health")) {
        return new Response(JSON.stringify({ status: "ok", version: "1.2.3", api: 3 }), { status: 200 });
      }
      if (url.endsWith("/v1/whoami")) {
        expect((init?.headers as Record<string, string>).authorization).toBe("Bearer kk_live_1");
        return new Response(JSON.stringify(makeWhoAmI({ canWrite: false, canResolveCredentials: true, pendingDreamCount: 7 })), {
          status: 200,
        });
      }
      return new Response("not found", { status: 404 });
    };

    const res = await probeKioku(home, {}, { fetchImpl: okFetch as typeof fetch });
    expect(res).toEqual({
      ok: true,
      baseUrl: "http://127.0.0.1:19002",
      serverVersion: "1.2.3",
      keyName: "Hob Main",
      keyPrefix: "kk_abc",
      canWrite: false,
      canResolveCredentials: true,
      allowedRealms: ["personal", "work"],
      focusRealms: ["work"],
      envs: ["prod"],
      pendingDreamCount: 7,
    });

    // kiokuConnection 读取缓存的非敏感元数据，且不含明文 Key
    const conn = kiokuConnection(home);
    expect(conn).toMatchObject({
      configured: true,
      keyName: "Hob Main",
      keyPrefix: "kk_abc",
      canWrite: false,
      canResolveCredentials: true,
      allowedRealms: ["personal", "work"],
      focusRealms: ["work"],
      envs: ["prod"],
      serverVersion: "1.2.3",
      pendingDreamCount: 7,
    });
    expect(JSON.stringify(conn)).not.toContain("kk_live_1");
  });
});

describe("Kioku 设备授权代理", () => {
  it("优先传 runtimeFamily=hob，400 自动降级 generic；批准后服务端 0600 落盘并刷新 whoami，明文 Key 永不发给浏览器", async () => {
    const authRequests: Array<{ runtimeFamily?: string; clientName?: string }> = [];
    let pollCount = 0;

    const fakeFetch = async (url: string, init?: RequestInit) => {
      expect(init?.redirect).toBe("manual");
      if (url.endsWith("/v1/health")) {
        return new Response(JSON.stringify({ status: "ok", version: "1.1.0", api: 3 }), { status: 200 });
      }
      if (url.endsWith("/v1/device/authorize")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { runtimeFamily?: string; clientName?: string };
        authRequests.push(body);
        if (body.runtimeFamily === "hob") {
          return new Response(JSON.stringify({ error: "runtimeFamily: invalid enum value" }), { status: 400 });
        }
        return new Response(
          JSON.stringify({
            deviceCode: "dev_secret_code_999",
            userCode: "BCDF-GHJK",
            verificationPath: "/authorize",
            expiresIn: 600,
            interval: 3,
          }),
          { status: 201 },
        );
      }
      if (url.endsWith("/v1/device/token")) {
        pollCount += 1;
        if (pollCount === 1) return new Response(JSON.stringify({ error: "too frequent" }), { status: 429 });
        if (pollCount === 2) return new Response(JSON.stringify({ status: "pending" }), { status: 200 });
        return new Response(
          JSON.stringify({
            status: "approved",
            key: "kk_device_issued_secret",
            client: { slug: "generic", name: "Hob", runtimeFamily: "generic" },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v1/whoami")) {
        return new Response(JSON.stringify(makeWhoAmI({ name: "Hob Device", pendingDreamCount: 3 })), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const hob = makeHob({}, { fetchImpl: fakeFetch as typeof fetch });
    try {
      const { app, cookie } = await signedIn(hob);
      const startRes = await app.request("/api/memory/kioku/device/start", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ baseUrl: "http://127.0.0.1:19003" }),
      });
      expect(startRes.status).toBe(200);
      const startText = await startRes.text();
      expect(startText).not.toContain("dev_secret_code_999");
      const started = JSON.parse(startText) as KiokuDeviceStartResult;
      expect(started).toMatchObject({
        baseUrl: "http://127.0.0.1:19003",
        userCode: "BCDF-GHJK",
        verificationUrl: "http://127.0.0.1:19003/authorize",
        interval: 3,
      });
      expect(authRequests.map((r) => r.runtimeFamily)).toEqual(["hob", "generic"]);

      // 第 1 次轮询遇到 429 保持 pending
      const poll1 = (await (await app.request(`/api/memory/kioku/device/${started.id}`, { headers: { cookie } })).json()) as KiokuDevicePollResult;
      expect(poll1).toEqual({ status: "pending" });

      // 第 2 次轮询 pending
      const poll2 = (await (await app.request(`/api/memory/kioku/device/${started.id}`, { headers: { cookie } })).json()) as KiokuDevicePollResult;
      expect(poll2).toEqual({ status: "pending" });

      // 第 3 次轮询 approved：不返回明文 key，服务端 0600 落盘并带 whoami 摘要
      const poll3Res = await app.request(`/api/memory/kioku/device/${started.id}`, { headers: { cookie } });
      expect(poll3Res.status).toBe(200);
      const poll3Text = await poll3Res.text();
      expect(poll3Text).not.toContain("kk_device_issued_secret");
      const poll3 = JSON.parse(poll3Text) as KiokuDevicePollResult;
      expect(poll3.status).toBe("approved");
      if (poll3.status === "approved") {
        expect(poll3.memory.kioku).toMatchObject({
          configured: true,
          baseUrl: "http://127.0.0.1:19003",
          keyName: "Hob Device",
          pendingDreamCount: 3,
          canResolveCredentials: false,
        });
      }
      expect(statSync(kiokuConfigFile(hob.home)).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(kiokuConfigFile(hob.home), "utf8"))).toMatchObject({
        base_url: "http://127.0.0.1:19003",
        api_key: "kk_device_issued_secret",
      });

      // 取消不存在/已完成的流程幂等返回 200
      const cancelRes = await app.request(`/api/memory/kioku/device/${started.id}/cancel`, { method: "POST", headers: { cookie } });
      expect(cancelRes.status).toBe(200);
      const missingRes = await app.request("/api/memory/kioku/device/kd-missing", { headers: { cookie } });
      expect(missingRes.status).toBe(404);
    } finally {
      hob.close();
    }
  });

  it("startDeviceAuth 识别 /v1/health 503 中的 database=unavailable 与 database=failed 并支持英文错误翻译", async () => {
    const home = tempDir();
    const unavailableSvc = new KiokuService({
      home,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({ status: "unavailable", version: "1.2.0", api: 3, database: "unavailable" }),
          { status: 503 },
        )) as unknown as typeof fetch,
    });
    await expect(unavailableSvc.startDeviceAuth({ baseUrl: "http://127.0.0.1:19003" })).rejects.toThrow(
      "Kioku 数据库暂不可用。",
    );

    const failedSvc = new KiokuService({
      home,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({ status: "unavailable", version: "1.2.0", api: 3, database: "failed" }),
          { status: 503 },
        )) as unknown as typeof fetch,
    });
    let failedErr = "";
    try {
      await failedSvc.startDeviceAuth({ baseUrl: "http://127.0.0.1:19003" });
    } catch (error) {
      failedErr = error instanceof Error ? error.message : String(error);
    }
    expect(failedErr).toBe("Kioku 数据库检查未通过，请检查数据库配置、扩展或主密钥。");
    setLocale("en");
    expect(userError(failedErr)).toBe(
      "Kioku database check failed. Check the database configuration, extensions, or master key.",
    );
    setLocale("zh-CN");

    // 通用 JSON 503（无 database/code 字段）在 startDeviceAuth 与 mcpCall 中均不误判为数据库错误
    const generic503Home = tempDir();
    saveKiokuConnection(generic503Home, { baseUrl: "http://127.0.0.1:19003", apiKey: "kk_generic_503" });
    const generic503Svc = new KiokuService({
      home: generic503Home,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ status: "unavailable" }), { status: 503 })) as unknown as typeof fetch,
    });
    await expect(generic503Svc.startDeviceAuth({ baseUrl: "http://127.0.0.1:19003" })).rejects.toThrow(
      "无法连接 Kioku 服务。",
    );
    await expect(generic503Svc.callMcpTool("kioku_search", { query: "test" })).rejects.toThrow(
      "Kioku 服务返回错误（HTTP 503）。",
    );

    // missing 态：/v1/health 返回 200，第二步 POST /v1/device/authorize 返回 503 数据库状态
    const step2UnavailableSvc = new KiokuService({
      home,
      fetchImpl: (async (url: string) => {
        if (url.endsWith("/v1/health")) {
          return new Response(JSON.stringify({ status: "ok", version: "1.2.0", api: 3 }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: "数据库尚未配置", code: "database_unavailable" }), { status: 503 });
      }) as unknown as typeof fetch,
    });
    await expect(step2UnavailableSvc.startDeviceAuth({ baseUrl: "http://127.0.0.1:19003" })).rejects.toThrow(
      "Kioku 数据库暂不可用。",
    );

    const step2FailedSvc = new KiokuService({
      home,
      fetchImpl: (async (url: string) => {
        if (url.endsWith("/v1/health")) {
          return new Response(JSON.stringify({ status: "ok", version: "1.2.0", api: 3 }), { status: 200 });
        }
        return new Response(
          JSON.stringify({ status: "unavailable", version: "1.2.0", api: 3, database: "failed" }),
          { status: 503 },
        );
      }) as unknown as typeof fetch,
    });
    await expect(step2FailedSvc.startDeviceAuth({ baseUrl: "http://127.0.0.1:19003" })).rejects.toThrow(
      "Kioku 数据库检查未通过，请检查数据库配置、扩展或主密钥。",
    );
  });
});

describe("Kioku 生命周期：稳态 Boot、并行 Recall、串行 turn.end 与分离退避、MCP 权限裁剪", () => {
  it("Boot 稳态格式与 episodes 分离、无 kioku run、仅显式绑定外部 cwd 传 project", async () => {
    const home = tempDir();
    const projectDir = tempDir("my-external-proj-");
    saveKiokuConnection(home, { baseUrl: "http://127.0.0.1:19004", apiKey: "kk_boot_1" });

    const seenUrls: string[] = [];
    const fakeFetch = async (url: string) => {
      seenUrls.push(url);
      if (url.endsWith("/v1/health")) {
        return new Response(JSON.stringify({ status: "ok", version: "1.1.0", api: 3 }), { status: 200 });
      }
      if (url.endsWith("/v1/whoami")) {
        return new Response(JSON.stringify(makeWhoAmI({ canWrite: false, canResolveCredentials: false })), { status: 200 });
      }
      if (url.includes("/v1/boot")) {
        return new Response(
          JSON.stringify({
            entries: [
              {
                shortId: "e-1",
                title: "编码约定",
                content: "# 编码约定\n使用 TypeScript 严格模式。",
                updatedAt: "2026-11-01T12:34:56.789Z",
                version: 3,
              },
            ],
            episodes: [
              {
                shortId: "ep-9",
                title: "昨日排查",
                content: "定位了连接池泄漏问题。",
                createdAt: "2026-11-02T22:10:00.000Z",
              },
            ],
            omitted: ["e-2"],
            omittedItems: [
              { shortId: "e-2", title: "发布流程", summary: "双人复核", updatedAt: "2026-10-20T01:02:03Z", charCount: 2500 },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const service = new KiokuService({ home, fetchImpl: fakeFetch as typeof fetch });
    const bootDefault = await service.fetchBoot({ cwd: projectDir, boundExternalCwd: false });
    const bootUrl1 = new URL(seenUrls.find((u) => u.includes("/v1/boot"))!);
    expect(bootUrl1.searchParams.get("runtime")).toBe("hob");
    expect(bootUrl1.searchParams.get("project")).toBeNull();
    expect(bootDefault.stable).toContain("<kioku-boot>");
    expect(bootDefault.stable).toContain("只读权限");
    expect(bootDefault.stable).toContain("2026-11-01");
    expect(bootDefault.stable).not.toContain("12:34:56");
    expect(bootDefault.stable).not.toContain("昨日排查");
    expect(bootDefault.stable).not.toContain("kioku run");
    expect(bootDefault.episodes).toContain("<kioku-episodes>");
    expect(bootDefault.episodes).toContain("昨日排查");

    // 显式绑定外部 cwd 时传 project
    const bootBound = await service.fetchBoot({ cwd: projectDir, boundExternalCwd: true });
    expect(bootBound.fetched).toBe(true);
    const bootUrls = seenUrls.filter((u) => u.includes("/v1/boot")).map((u) => new URL(u));
    expect(bootUrls).toHaveLength(2);
    expect(bootUrls[1]!.searchParams.get("project")).toBeTruthy();

    // 验证纯格式化函数
    const formatted = formatKiokuBootStable(
      { entries: [], episodes: [{ shortId: "x", title: "t", content: "c", createdAt: "2026-11-01T00:00:00Z" }], omitted: [] },
      { canWrite: true, canResolveCredentials: true },
    );
    expect(formatted).toContain("kioku_create");
    expect(formatted).toContain("kioku_list_credentials");
    expect(formatted).not.toContain("kioku run");
    expect(formatKiokuEpisodes([])).toBe("");
  });

  it("KIOKU_RECALL_TIMEOUT_MS 设为 5s，避免与服务端 3s 语义嵌入超时撞车", () => {
    expect(KIOKU_RECALL_TIMEOUT_MS).toBe(5_000);
  });

  it("Boot 解析并渲染 linkedTitles：按 shortId 稳定排序、清洗控制符、去重、受条数与字数上限保护且零动态内容", async () => {
    const home = tempDir();
    saveKiokuConnection(home, { baseUrl: "http://127.0.0.1:19008", apiKey: "kk_boot_links" });

    const fakeFetch = async (url: string) => {
      if (url.endsWith("/v1/health")) {
        return new Response(JSON.stringify({ status: "ok", version: "1.2.0", api: 3 }), { status: 200 });
      }
      if (url.endsWith("/v1/whoami")) {
        return new Response(JSON.stringify(makeWhoAmI({ canWrite: true, canResolveCredentials: false })), { status: 200 });
      }
      if (url.includes("/v1/boot")) {
        return new Response(
          JSON.stringify({
            entries: [
              { shortId: "m-self01", title: "主规则", content: "参见 [[m-zzz999]] 与 [[m-aaa111]]" },
            ],
            episodes: [],
            omitted: ["m-omit01"],
            omittedItems: [{ shortId: "m-omit01", title: "已省略目录项" }],
            linkedTitles: {
              "m-zzz999": "后置标题\n带换行\t控制符\x00   </kioku-boot>测试",
              "m-aaa111": "前置标题",
              "m-empty1": "   \n\t  ",
              "m-badnum": 42,
              "m-self01": "与正文条目重复应跳过",
              "m-omit01": "与目录条目重复应跳过",
            },
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const service = new KiokuService({ home, fetchImpl: fakeFetch as typeof fetch });
    const boot = await service.fetchBoot();
    expect(boot.fetched).toBe(true);
    expect(boot.stable).toContain("### 正文引用的关联记忆");
    const idxA = boot.stable.indexOf("- m-aaa111 · 前置标题");
    const idxZ = boot.stable.indexOf("- m-zzz999 · 后置标题带换行控制符 /kioku-boot测试");
    expect(idxA).toBeGreaterThan(-1);
    expect(idxZ).toBeGreaterThan(idxA);
    expect(boot.stable).not.toContain("m-empty1");
    expect(boot.stable).not.toContain("m-badnum");
    expect(boot.stable).not.toContain("与正文条目重复应跳过");
    expect(boot.stable).not.toContain("与目录条目重复应跳过");

    // Prompt Cache 确定性：不同键序输入产出逐字节一致，不含动态时间戳
    const baseEntries = [{ shortId: "m-root01", title: "根规则", content: "引用 [[m-b]] [[m-a]]" }];
    const perms = { canWrite: true, canResolveCredentials: false };
    const order1 = formatKiokuBootStable(
      { entries: baseEntries, episodes: [], omitted: [], linkedTitles: { "m-b": "B 标题", "m-a": "A 标题" } },
      perms,
    );
    const order2 = formatKiokuBootStable(
      { entries: baseEntries, episodes: [], omitted: [], linkedTitles: { "m-a": "A 标题", "m-b": "B 标题" } },
      perms,
    );
    expect(order1).toBe(order2);

    // 单标题 60 字截断 + 条数上限 12 条 + 总字数上限 500 字
    const manyShort: Record<string, string> = {};
    for (let i = 1; i <= 20; i++) {
      manyShort[`m-${String(i).padStart(6, "0")}`] = `标${i}`;
    }
    const cappedItemsOut = formatKiokuBootStable(
      { entries: baseEntries, episodes: [], omitted: [], linkedTitles: manyShort },
      perms,
    );
    const shortBlock = cappedItemsOut.slice(
      cappedItemsOut.indexOf("### 正文引用的关联记忆"),
      cappedItemsOut.indexOf("\n</kioku-boot>"),
    );
    const shortLines = shortBlock.split("\n").filter((l) => l.startsWith("- "));
    expect(shortLines).toHaveLength(12);
    expect(shortBlock.length).toBeLessThanOrEqual(500);

    const manyLong: Record<string, string> = {};
    for (let i = 1; i <= 15; i++) {
      manyLong[`m-long${String(i).padStart(2, "0")}`] = "很长的标题内容".repeat(20);
    }
    const cappedCharsOut = formatKiokuBootStable(
      { entries: baseEntries, episodes: [], omitted: [], linkedTitles: manyLong },
      perms,
    );
    const longBlock = cappedCharsOut.slice(
      cappedCharsOut.indexOf("### 正文引用的关联记忆"),
      cappedCharsOut.indexOf("\n</kioku-boot>"),
    );
    expect(longBlock.length).toBeLessThanOrEqual(500);
    const firstLongLine = longBlock.split("\n").find((l) => l.startsWith("- "))!;
    const renderedTitle = firstLongLine.split(" · ")[1]!;
    expect(renderedTitle.length).toBe(60);
    expect(renderedTitle.endsWith("…")).toBe(true);

    // 全部为空或重复时不输出空小节标题
    const noEffectiveLinks = formatKiokuBootStable(
      {
        entries: baseEntries,
        episodes: [],
        omitted: ["m-omit"],
        linkedTitles: { "m-root01": "重复", "m-omit": "重复2", "m-blank": "   " },
      },
      perms,
    );
    expect(noEffectiveLinks).not.toContain("### 正文引用的关联记忆");

    // 防御原型污染键、畸形/超长键 DoS 及大小写碰撞键序无关
    const protoRaw = JSON.parse('{"__proto__":"ProtoEvil","constructor":"CtorEvil","toString":"ToStrEvil"}') as Record<
      string,
      string
    >;
    const protoOnlyOut = formatKiokuBootStable(
      { entries: baseEntries, episodes: [], omitted: [], linkedTitles: protoRaw },
      perms,
    );
    expect(protoOnlyOut).not.toContain("ProtoEvil");
    expect(protoOnlyOut).not.toContain("CtorEvil");
    expect(protoOnlyOut).not.toContain("ToStrEvil");
    expect(protoOnlyOut).not.toContain("### 正文引用的关联记忆");

    const hugeKeyOut = formatKiokuBootStable(
      {
        entries: baseEntries,
        episodes: [],
        omitted: [],
        linkedTitles: { ["a".repeat(520)]: "HugeKey", "m-aaa111": "ValidTitle" },
      },
      perms,
    );
    expect(hugeKeyOut).toContain("- m-aaa111 · ValidTitle");
    expect(hugeKeyOut).not.toContain("HugeKey");

    const caseOrder1 = formatKiokuBootStable(
      {
        entries: baseEntries,
        episodes: [],
        omitted: [],
        linkedTitles: { "m-aaa111": "Second", "M-AAA111": "First", "<m-aaa111>": "Bracketed" },
      },
      perms,
    );
    const caseOrder2 = formatKiokuBootStable(
      {
        entries: baseEntries,
        episodes: [],
        omitted: [],
        linkedTitles: { "<m-aaa111>": "Bracketed", "M-AAA111": "First", "m-aaa111": "Second" },
      },
      perms,
    );
    expect(caseOrder1).toBe(caseOrder2);
    expect(caseOrder1).toContain("- m-aaa111 · First");
    expect(caseOrder1).not.toContain("Second");
    expect(caseOrder1).not.toContain("Bracketed");

    // 经 fetchBoot 解析仅含原型污染键或大小写碰撞时同样完全防御且键序无关
    const fetchCollision = async (rawLinkedJson: string) => {
      const h = tempDir();
      saveKiokuConnection(h, { baseUrl: "http://127.0.0.1:19009", apiKey: "kk_boot_proto" });
      const svc = new KiokuService({
        home: h,
        fetchImpl: (async (url: string) => {
          if (url.endsWith("/v1/health")) return new Response(JSON.stringify({ status: "ok", api: 3 }), { status: 200 });
          if (url.endsWith("/v1/whoami")) return new Response(JSON.stringify(makeWhoAmI()), { status: 200 });
          return new Response(
            `{"entries":[{"shortId":"m-root01","title":"根规则","content":"正文"}],"episodes":[],"omitted":[],"linkedTitles":${rawLinkedJson}}`,
            { status: 200 },
          );
        }) as unknown as typeof fetch,
      });
      return svc.fetchBoot();
    };
    const protoBoot = await fetchCollision('{"__proto__":"ProtoEvil","constructor":"CtorEvil","toString":"ToStrEvil"}');
    expect(protoBoot.stable).not.toContain("ProtoEvil");
    expect(protoBoot.stable).not.toContain("CtorEvil");
    expect(protoBoot.stable).not.toContain("ToStrEvil");
    expect(protoBoot.stable).not.toContain("### 正文引用的关联记忆");

    const fetchCase1 = await fetchCollision('{"m-aaa111":"Second","M-AAA111":"First"}');
    const fetchCase2 = await fetchCollision('{"M-AAA111":"First","m-aaa111":"Second"}');
    expect(fetchCase1.stable).toBe(fetchCase2.stable);
    expect(fetchCase1.stable).toContain("- m-aaa111 · First");

    // 无展开正文（entries 为空但 omitted 非空，或 entries 仅含畸形项）时不渲染「正文引用的关联记忆」
    const omittedOnlyOut = formatKiokuBootStable(
      {
        entries: [],
        episodes: [],
        omitted: ["m-omit01"],
        omittedItems: [{ shortId: "m-omit01", title: "目录项" }],
        linkedTitles: { "m-ext01": "不应出现的外链" },
      },
      perms,
    );
    expect(omittedOnlyOut).toContain("### 更多常驻记忆目录");
    expect(omittedOnlyOut).not.toContain("### 正文引用的关联记忆");
    expect(omittedOnlyOut).not.toContain("不应出现的外链");

    const malformedEntriesOnly = formatKiokuBootStable(
      {
        entries: [null as unknown as { shortId: string; title: string; content: string }],
        episodes: [],
        omitted: [],
        linkedTitles: { "m-ext01": "不应出现的外链" },
      },
      perms,
    );
    expect(malformedEntriesOnly).toBe(formatKiokuGuidance(perms));
    expect(malformedEntriesOnly).not.toContain("</kioku-boot>");
  });

  it("STATIC_KIOKU_TOOLS 静态兜底 Schema 与 Kioku 服务端 MCP 契约对齐", () => {
    const byName = new Map(STATIC_KIOKU_TOOLS.map((spec) => [spec.name, spec]));
    const unionLiterals = (schema: Record<string, unknown>): unknown[] =>
      Array.isArray(schema.anyOf)
        ? (schema.anyOf as Array<Record<string, unknown>>).map((item) => item.const)
        : [];
    const propsOf = (name: string) =>
      (byName.get(name)!.inputSchema.properties ?? {}) as Record<string, Record<string, unknown>>;

    // 全部静态声明中严禁残留 kioku run
    expect(JSON.stringify(STATIC_KIOKU_TOOLS)).not.toContain("kioku run");

    // kioku_boot 移除「终端透镜」残留
    expect(byName.get("kioku_boot")!.description).not.toContain("终端透镜");

    // kioku_search：mode(hybrid/exact)、offset(0..5000)、limit(1..50)
    const searchSpec = byName.get("kioku_search")!;
    expect(searchSpec.description).toContain("hybrid");
    expect(searchSpec.description).toContain("exact");
    const searchProps = propsOf("kioku_search");
    expect(unionLiterals(searchProps.mode!)).toEqual(["hybrid", "exact"]);
    expect(searchProps.limit).toMatchObject({ minimum: 1, maximum: 50 });
    expect(searchProps.offset).toMatchObject({ minimum: 0, maximum: 5_000 });

    // kioku_browse：group_by 含 kind
    const browseProps = propsOf("kioku_browse");
    expect(unionLiterals(browseProps.group_by!)).toEqual(["topic", "project", "env", "realm", "runtime", "kind"]);

    // kioku_create：长度/条数上限与 boot_mode(full/index/none)
    const createProps = propsOf("kioku_create");
    expect(createProps.title).toMatchObject({ minLength: 1, maxLength: 80 });
    expect(createProps.summary).toMatchObject({ maxLength: 300 });
    expect(createProps.change_summary).toMatchObject({ maxLength: 300 });
    expect(createProps.disclosure).toMatchObject({ maxLength: 500 });
    expect(createProps.topics).toMatchObject({ maxItems: 32 });
    expect(unionLiterals(createProps.boot_mode!)).toEqual(["full", "index", "none"]);

    // kioku_update：补 patches(1..10)、PatchSchema 上限与删行说明、对齐字段上限
    const updateProps = propsOf("kioku_update");
    expect(updateProps.title).toMatchObject({ minLength: 1, maxLength: 200 });
    expect(updateProps.change_summary).toMatchObject({ maxLength: 300 });
    expect(updateProps.topics).toMatchObject({ maxItems: 32 });
    expect(unionLiterals(updateProps.boot_mode!)).toEqual(["full", "index", "none"]);
    expect(
      (updateProps.summary!.anyOf as Array<Record<string, unknown>>).find((x) => x.type === "string"),
    ).toMatchObject({ maxLength: 300 });
    expect(
      (updateProps.disclosure!.anyOf as Array<Record<string, unknown>>).find((x) => x.type === "string"),
    ).toMatchObject({ maxLength: 500 });
    expect(updateProps.patches).toMatchObject({ type: "array", minItems: 1, maxItems: 10 });
    const patchProps = (updateProps.patch!.properties ?? {}) as Record<string, Record<string, unknown>>;
    expect(patchProps.old_text).toMatchObject({ maxLength: 100_000 });
    expect(patchProps.new_text).toMatchObject({ maxLength: 100_000 });
    expect(String(patchProps.new_text!.description ?? "")).toContain('""');
    expect(patchProps.heading).toMatchObject({ maxLength: 200 });
    expect(patchProps.text).toMatchObject({ maxLength: 100_000 });

    // kioku_get / kioku_delete：断链/反链提醒与 change_summary 上限
    expect(byName.get("kioku_get")!.description).toContain("断链");
    expect(byName.get("kioku_delete")!.description).toContain("反链");
    expect(propsOf("kioku_delete").change_summary).toMatchObject({ maxLength: 300 });
  });

  it("引导提示词同步 exact / patch / patches / 双链 / 禁明文秘密，并严守只读、未配置与禁 kioku run 边界", () => {
    const writableGuidance = formatKiokuGuidance({ canWrite: true, canResolveCredentials: false });
    expect(writableGuidance).toContain('mode="exact"');
    expect(writableGuidance).toContain("patch");
    expect(writableGuidance).toContain("patches");
    expect(writableGuidance).toContain('new_text=""');
    expect(writableGuidance).toContain("change_summary");
    expect(writableGuidance).toContain("[[m-xxxxxx]]");
    expect(writableGuidance).toContain("明文");
    expect(writableGuidance).not.toContain("kioku run");

    const readOnlyGuidance = formatKiokuGuidance({ canWrite: false, canResolveCredentials: false });
    expect(readOnlyGuidance).toContain('mode="exact"');
    expect(readOnlyGuidance).toContain("只读权限");
    expect(readOnlyGuidance).not.toContain("kioku_create");
    expect(readOnlyGuidance).not.toContain("kioku_update");
    expect(readOnlyGuidance).not.toContain("kioku_delete");
    expect(readOnlyGuidance).not.toContain("kioku run");

    const writablePrompt = kiokuPromptLines(true).join("\n");
    expect(writablePrompt).toContain('mode="exact"');
    expect(writablePrompt).toContain("patch");
    expect(writablePrompt).toContain("patches");
    expect(writablePrompt).toContain('new_text=""');
    expect(writablePrompt).toContain("change_summary");
    expect(writablePrompt).toContain("[[m-xxxxxx]]");
    expect(writablePrompt).toContain("明文");
    expect(writablePrompt).not.toContain("kioku run");

    const readOnlyPrompt = kiokuPromptLines(false).join("\n");
    expect(readOnlyPrompt).toContain('mode="exact"');
    expect(readOnlyPrompt).toContain("只读");
    expect(readOnlyPrompt).not.toContain("kioku_create");
    expect(readOnlyPrompt).not.toContain("kioku_update");
    expect(readOnlyPrompt).not.toContain("kioku_delete");
    expect(readOnlyPrompt).not.toContain("kioku run");

    const unconfiguredPrompt = kiokuUnconfiguredPromptLines().join("\n");
    expect(unconfiguredPrompt).toContain("还没配好");
    expect(unconfiguredPrompt).not.toContain("kioku_search");
    expect(unconfiguredPrompt).not.toContain("kioku_create");
    expect(unconfiguredPrompt).not.toContain("kioku run");
  });

  it("isTrivialPrompt 跳过寒暄与斜杠命令；读写 60s 退避完全隔离；同 sessionId turn.end 严格串行", async () => {
    expect(isTrivialPrompt("")).toBe(true);
    expect(isTrivialPrompt("好的！")).toBe(true);
    expect(isTrivialPrompt("ok, thanks")).toBe(true);
    expect(isTrivialPrompt("/help")).toBe(true);
    expect(isTrivialPrompt("帮我查一下上周部署数据库的端口配置")).toBe(false);

    const home = tempDir();
    saveKiokuConnection(home, { baseUrl: "http://127.0.0.1:19005", apiKey: "kk_backoff_1" });

    let clock = 100_000;
    let failRecall = true;
    let failTurnEnd = false;
    const order: string[] = [];
    let releaseFirstReport!: () => void;
    const firstReportStarted = new Promise<void>((resolve) => {
      releaseFirstReport = resolve;
    });
    let unblockFirstReport!: () => void;
    const firstReportGate = new Promise<void>((resolve) => {
      unblockFirstReport = resolve;
    });
    let reportCount = 0;

    const fakeFetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith("/v1/lifecycle/event")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { event: string; user?: string };
        if (body.event === "prompt.submit") {
          order.push("recall");
          if (failRecall) throw new Error("ECONNREFUSED");
          return new Response(
            JSON.stringify({ hostOutput: { mode: "return_value", value: { context: "召回结果 A" } }, shortIds: ["a"] }),
            { status: 200 },
          );
        }
        if (body.event === "turn.end") {
          reportCount += 1;
          const idx = reportCount;
          order.push(`turn.end:start:${idx}`);
          if (idx === 1) {
            releaseFirstReport();
            await firstReportGate;
          }
          if (failTurnEnd) return new Response("boom", { status: 500 });
          order.push(`turn.end:done:${idx}`);
          return new Response(JSON.stringify({ hostOutput: { mode: "none", value: null }, shortIds: [] }), { status: 200 });
        }
      }
      return new Response("not found", { status: 404 });
    };

    const service = new KiokuService({ home, fetchImpl: fakeFetch as typeof fetch, now: () => clock });

    // 读失败触发 readQuietUntil（60s），不影响 reportTurnEnd
    expect(await service.recallTurn({ sessionId: "s1", prompt: "请帮我查下数据库端口配置" })).toBe("");
    expect(service.backoffState().readQuietUntil).toBe(160_000);
    expect(service.backoffState().reportQuietUntil).toBe(0);

    // 读退避窗口内不再发请求
    expect(await service.recallTurn({ sessionId: "s1", prompt: "请再查下数据库端口配置" })).toBe("");
    expect(order.filter((x) => x === "recall")).toHaveLength(1);

    // 同 sessionId 连续上报两条 turn.end：第 2 条必须等第 1 条完成后才开始
    const p1 = service.reportTurnEnd({ sessionId: "hob:dm:hob:e0", user: "问题 1", reply: "回答 1" });
    const p2 = service.reportTurnEnd({ sessionId: "hob:dm:hob:e0", user: "问题 2", reply: "回答 2" });
    await firstReportStarted;
    await new Promise((r) => setTimeout(r, 25));
    expect(order).toEqual(["recall", "turn.end:start:1"]);
    unblockFirstReport();
    await Promise.all([p1, p2]);
    expect(order).toEqual(["recall", "turn.end:start:1", "turn.end:done:1", "turn.end:start:2", "turn.end:done:2"]);

    // 写失败触发 reportQuietUntil，不影响读恢复（resetState 立即清空双退避）
    failTurnEnd = true;
    await service.reportTurnEnd({ sessionId: "hob:dm:hob:e0", user: "问题 3", reply: "回答 3" });
    expect(service.backoffState().reportQuietUntil).toBe(160_000);

    failRecall = false;
    service.resetState();
    expect(service.backoffState()).toEqual({ readQuietUntil: 0, reportQuietUntil: 0 });
    expect(await service.recallTurn({ sessionId: "s1", prompt: "请查下数据库端口配置" })).toBe("召回结果 A");
  });

  it("MCP 无状态 JSON 与 SSE 兼容、1h 缓存、写成功失效 boot 缓存，且按权限双重裁剪工具", async () => {
    const home = tempDir();
    saveKiokuConnection(home, { baseUrl: "http://127.0.0.1:19006", apiKey: "kk_mcp_1" });

    let listCount = 0;
    let bootCount = 0;
    const fakeFetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith("/v1/health")) {
        return new Response(JSON.stringify({ status: "ok", version: "1.1.0", api: 3 }), { status: 200 });
      }
      if (url.endsWith("/v1/whoami")) {
        return new Response(JSON.stringify(makeWhoAmI({ canWrite: true, canResolveCredentials: false })), { status: 200 });
      }
      if (url.includes("/v1/boot")) {
        bootCount += 1;
        return new Response(
          JSON.stringify({ entries: [{ shortId: `b-${bootCount}`, title: "记忆", content: `v${bootCount}` }], episodes: [], omitted: [] }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v1/mcp")) {
        const rpc = JSON.parse(String(init?.body ?? "{}")) as { id: number; method: string; params?: { name?: string } };
        if (rpc.method === "tools/list") {
          listCount += 1;
          // 模拟 SSE 多行 data 响应（且故意返回全部 9 个工具，测试 Hob 客户端双重裁剪）
          const payload = JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [
                { name: "kioku_search", description: "search", inputSchema: { type: "object", properties: { query: { type: "string" } } } },
                { name: "kioku_create", description: "create", inputSchema: { type: "object", properties: { content: { type: "string" } } } },
                { name: "kioku_update", description: "update", inputSchema: { type: "object", properties: { id: { type: "string" } } } },
                { name: "kioku_delete", description: "delete", inputSchema: { type: "object", properties: { id: { type: "string" } } } },
                { name: "kioku_list_credentials", description: "creds", inputSchema: { type: "object", properties: {} } },
              ],
            },
          });
          return new Response(`event: message\ndata: ${payload}\n\n`, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        if (rpc.method === "tools/call") {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: `ok:${rpc.params?.name}` }] } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      return new Response("not found", { status: 404 });
    };

    const service = new KiokuService({ home, fetchImpl: fakeFetch as typeof fetch });
    await service.probe({});

    // 静态兜底同步可用
    const fallbackTools = buildKiokuTools(service, { warmup: false });
    expect(fallbackTools.map((t) => t.name)).toContain("kioku_search");
    expect(fallbackTools.map((t) => t.name)).toContain("kioku_create");
    expect(fallbackTools.map((t) => t.name)).not.toContain("kioku_list_credentials");

    // 拉取 SSE tools/list 并命中 1h 缓存
    const listed1 = await service.listMcpTools();
    const listed2 = await service.listMcpTools();
    expect(listed1).toHaveLength(5);
    expect(listed2).toHaveLength(5);
    expect(listCount).toBe(1);

    // 权限裁剪：canWrite=false & canResolveCredentials=false 隐藏全部写工具和凭据工具
    const readOnlyTools = buildKiokuTools(service, { permissions: { canWrite: false, canResolveCredentials: false }, warmup: false });
    expect(readOnlyTools.map((t) => t.name)).toEqual(["kioku_search"]);

    // 权限放开：canWrite=true & canResolveCredentials=true 显示全部工具
    const fullTools = buildKiokuTools(service, { permissions: { canWrite: true, canResolveCredentials: true }, warmup: false });
    expect(fullTools.map((t) => t.name)).toContain("kioku_list_credentials");
    expect(fullTools.map((t) => t.name)).toContain("kioku_create");

    // 写工具成功时立即失效稳态 Boot 缓存
    const b1 = await service.fetchBoot();
    const b2 = await service.fetchBoot();
    expect(bootCount).toBe(1);
    expect(b1.stable).toBe(b2.stable);

    const createRes = await service.callMcpTool("kioku_create", { content: "新偏好" });
    expect(createRes).toEqual({ text: "ok:kioku_create", isError: false });
    const b3 = await service.fetchBoot();
    expect(bootCount).toBe(2);
    expect(b3.stable).toContain("b-2");

    // 活动标签与 Worker 步骤标题
    expect(activityLabel("kioku_search")).toBe("搜索记忆");
    expect(activityLabel("kioku_create")).toBe("保存记忆");
    expect(toolTitle("kioku_search", { query: "端口" })).toBe("搜索记忆 `端口`");
    expect(toolTitle("kioku_get", { id: "pref-1" })).toBe("读取记忆 `pref-1`");
    expect(toolTitle("kioku_delete", { id: "pref-1" })).toBe("删除记忆 `pref-1`");
  });

  it("选了 Kioku 但配置丢失时 getCustomTools 不回退静态工具，提示词也不宣称可写入", async () => {
    const home = tempDir();
    const adapter = new KiokuMemoryAdapter({
      home,
      env: {},
      fetchImpl: (async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch,
    });

    // 配置没了：没有远端工具可调，也不能拿静态兜底清单充数
    expect(adapter.isConfigured(home)).toBe(false);
    expect(await adapter.getCustomTools()).toEqual([]);
    const unconfigured = adapter.promptLines().join("\n");
    expect(unconfigured).toContain("还没配好");
    expect(unconfigured).not.toContain("kioku_create");
    expect(unconfigured).not.toContain("kioku_search");

    // 重新配好后（远端不可达）：工具回到静态兜底，提示词回到可写，只读选项仍然生效
    saveKiokuConnection(home, { baseUrl: "http://127.0.0.1:19007", apiKey: "kk_lost_config_1" }, {});
    expect(adapter.isConfigured(home)).toBe(true);
    expect((await adapter.getCustomTools()).map((tool) => tool.name)).toContain("kioku_search");
    expect(adapter.promptLines().join("\n")).toContain("kioku_create");
    expect(adapter.promptLines({ canWrite: false }).join("\n")).toContain("只读");
  });
});

describe("Router / Groups / Jobs 端到端闭环", () => {
  it("单聊并行召回（与知识库重叠）+ 首轮 episodes + 正常回合上报 hob:dm:<aid>:e0，群聊 Wave 合并单次上报 hob:group:<gid>，Worker 不报 turn.end", async () => {
    const events: Array<{ event: string; sessionId?: string; prompt?: string; user?: string; reply?: string; context?: { chatType?: string } }> = [];
    const bootProjects: Array<string | null> = [];
    let recallStartedAt = 0;
    let recallEndedAt = 0;

    const fakeFetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith("/v1/health")) {
        return new Response(JSON.stringify({ status: "ok", version: "1.1.0", api: 3 }), { status: 200 });
      }
      if (url.endsWith("/v1/whoami")) {
        return new Response(JSON.stringify(makeWhoAmI({ canWrite: true, canResolveCredentials: false })), { status: 200 });
      }
      if (url.includes("/v1/boot")) {
        bootProjects.push(new URL(url).searchParams.get("project"));
        return new Response(
          JSON.stringify({
            entries: [{ shortId: "dm-1", title: "测试规则", content: "测试正文", updatedAt: "2026-11-10T00:00:00Z" }],
            episodes: [{ shortId: "ep-1", title: "上次讨论", content: "上次定好了端口", createdAt: "2026-11-09T00:00:00Z" }],
            omitted: [],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v1/lifecycle/event")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as (typeof events)[number];
        if (body.event === "prompt.submit") {
          recallStartedAt = Date.now();
          await new Promise((r) => setTimeout(r, 60));
          recallEndedAt = Date.now();
          events.push(body);
          return new Response(
            JSON.stringify({ hostOutput: { mode: "return_value", value: { context: "<kioku-recall>命中端口记忆</kioku-recall>" } }, shortIds: ["dm-1"] }),
            { status: 200 },
          );
        }
        events.push(body);
        return new Response(JSON.stringify({ hostOutput: { mode: "none", value: null }, shortIds: [] }), { status: 200 });
      }
      if (url.endsWith("/v1/mcp")) {
        const rpc = JSON.parse(String(init?.body ?? "{}")) as { id: number; method: string };
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: rpc.method === "tools/list"
              ? { tools: [] }
              : { content: [{ type: "text", text: "找不到" }], isError: true },
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const hob = makeHob({}, { fetchImpl: fakeFetch as typeof fetch });
    try {
      saveKiokuConnection(hob.home, { baseUrl: "http://127.0.0.1:19007", apiKey: "kk_e2e_1" });
      await (hob.runtime.memory.get("kioku") as KiokuMemoryAdapter).service!.probe({});
      hob.runtime.settings.setMemoryProvider(hob.runtime.settings.get().revision, "kioku");

      // 给主助手绑定一个模拟知识库，验证 automaticKnowledge 与 Kioku recall 并行重叠执行
      let kbStartedAt = 0;
      let kbEndedAt = 0;
      const collection = hob.runtime.knowledge.createCollection("文档库");
      const primary = hob.runtime.store.assistant("hob")!;
      hob.runtime.store.saveAssistant({ ...primary, knowledge: [collection.id] });
      hob.runtime.settings.setEmbedding(hob.runtime.settings.get().revision, {
        source: "openai",
        baseUrl: "http://127.0.0.1:9",
        model: "text-embedding-3-small",
      });
      hob.runtime.knowledge.search = async () => {
        kbStartedAt = Date.now();
        await new Promise((r) => setTimeout(r, 60));
        kbEndedAt = Date.now();
        return [];
      };

      // 单聊回合：同时测试只读工具 kioku_search 失败不产生聊天气泡提示行
      hob.faux.setResponses([call("kioku_search", { query: "端口" }), text("已核实端口为 5432。")]);
      await hob.runtime.router.send("hob", { text: "帮我查一下生产数据库端口" });
      await hob.runtime.router.waitIdle("hob");
      await hob.runtime.memory.flush();

      // 并行验证：两边启动时间间隔明显小于串行耗时（60ms）
      expect(kbStartedAt).toBeGreaterThan(0);
      expect(recallStartedAt).toBeGreaterThan(0);
      expect(Math.abs(kbStartedAt - recallStartedAt)).toBeLessThan(40);
      expect(Math.max(kbEndedAt, recallEndedAt) - Math.min(kbStartedAt, recallStartedAt)).toBeLessThan(115);

      // 只读工具 kioku_search 失败不写「执行失败」note
      const notes = hob.runtime.router.items("hob").items.filter((item) => item.kind === "note" && item.text.includes("执行失败"));
      expect(notes).toEqual([]);

      // 校验单聊 prompt.submit 与 turn.end 载荷（纯净用户原话，无 nowBlock）
      const dmRecall = events.find((e) => e.event === "prompt.submit" && e.sessionId === "hob:dm:hob:e0");
      expect(dmRecall?.prompt).toBe("帮我查一下生产数据库端口");
      const dmEnd = events.find((e) => e.event === "turn.end" && e.sessionId === "hob:dm:hob:e0");
      expect(dmEnd).toMatchObject({
        event: "turn.end",
        sessionId: "hob:dm:hob:e0",
        user: "帮我查一下生产数据库端口",
        reply: "已核实端口为 5432。",
        context: { chatType: "dm" },
      });

      // 群聊多成员接力波次：单次合并上报 hob:group:<gid>
      const ops: Assistant = {
        ...primary,
        id: "ops",
        name: "运维",
        duty: "服务器运维",
        primary: false,
        pinned: false,
        sprite: "server",
        knowledge: [],
      };
      hob.runtime.store.saveAssistant(ops);
      const group = hob.runtime.groups.create({
        name: "上线群",
        purpose: "上线协调",
        ownerId: "hob",
        members: ["hob", "ops"],
      });

      const beforeGroupEvents = events.length;
      hob.faux.setResponses([text("我先看发布单，@运维 请核对备份状态。"), text("备份校验通过，可以上线。")]);
      await hob.runtime.groups.send(group.id, { text: "准备今晚发布，请核对发布单和备份状态" });
      await waitFor(
        () =>
          hob.runtime.groups.timeline(group.id).filter((i) => i.kind === "assistant").length >= 2 &&
          hob.runtime.groups.summary(group.id).busy.length === 0,
        15_000,
      );
      await hob.runtime.memory.flush();

      const groupEvents = events.slice(beforeGroupEvents);
      const groupRecalls = groupEvents.filter((e) => e.event === "prompt.submit");
      expect(groupRecalls.length).toBeGreaterThanOrEqual(1);
      expect(groupRecalls[0]!.prompt).toBe("准备今晚发布，请核对发布单和备份状态");
      expect(groupRecalls[0]!.prompt).not.toContain("当前时间");

      const groupTurnEnds = groupEvents.filter((e) => e.event === "turn.end");
      expect(groupTurnEnds).toHaveLength(1);
      expect(groupTurnEnds[0]).toMatchObject({
        event: "turn.end",
        sessionId: `hob:group:${group.id}`,
        user: "准备今晚发布，请核对发布单和备份状态",
        context: { chatType: "group" },
      });
      expect(groupTurnEnds[0]!.reply).toContain("Hob：我先看发布单，@运维 请核对备份状态。");
      expect(groupTurnEnds[0]!.reply).toContain("运维：备份校验通过，可以上线。");

      // 群话题使用 hob:gtopic:<parentId>:<tid>
      const topic = hob.runtime.groups.createTopic(group.id, "磁盘扩容", "user");
      const beforeTopicEvents = events.length;
      hob.faux.setResponses([text("已完成扩容评估。")]);
      await hob.runtime.groups.send(topic.id, { text: "评估一下主库磁盘扩容窗口" });
      await waitFor(
        () =>
          hob.runtime.groups.timeline(topic.id).filter((i) => i.kind === "assistant").length >= 1 &&
          hob.runtime.groups.summary(topic.id).busy.length === 0,
        15_000,
      );
      await hob.runtime.memory.flush();
      const topicTurnEnds = events.slice(beforeTopicEvents).filter((e) => e.event === "turn.end");
      expect(topicTurnEnds).toHaveLength(1);
      expect(topicTurnEnds[0]!.sessionId).toBe(`hob:gtopic:${group.id}:${topic.id}`);

      // 助手话题使用 hob:topic:<aid>:<tid>（chatType: "topic"）；静默 / 定时 / 主动联系事件不上报 turn.end
      hob.runtime.store.saveAssistant({ ...ops, topics: true });
      const { topic: assistantTopic } = await hob.runtime.assistantTopics.create("ops", { title: "数据库迁移" });
      const beforeATopicEvents = events.length;
      hob.faux.setResponses([text("迁移计划已确认。")]);
      await hob.runtime.router.send("ops", { text: "确认主库迁移窗口和回滚方案" }, { topicId: assistantTopic.id });
      await hob.runtime.router.waitIdle("ops", 15_000, { topicId: assistantTopic.id });
      await hob.runtime.memory.flush();
      const aTopicEnds = events.slice(beforeATopicEvents).filter((e) => e.event === "turn.end");
      expect(aTopicEnds).toHaveLength(1);
      expect(aTopicEnds[0]).toMatchObject({
        sessionId: `hob:topic:ops:${assistantTopic.id}`,
        user: "确认主库迁移窗口和回滚方案",
        reply: "迁移计划已确认。",
        context: { chatType: "topic" },
      });

      // 静默 NO_REPLY 与定时/主动联系事件均跳过 turn.end
      const beforeSkipEvents = events.length;
      hob.faux.setResponses([text("NO_REPLY")]);
      await hob.runtime.router.send("hob", { text: "测试静默回合不报 turn.end" });
      await hob.runtime.router.waitIdle("hob");
      hob.faux.setResponses([text("定时巡检一切正常。")]);
      await hob.runtime.router.event("hob", "定时巡检到点", { routineTrigger: { id: "rt-1", name: "巡检" }, userInitiated: true });
      await hob.runtime.router.waitIdle("hob");
      hob.faux.setResponses([text("主动提醒：一切正常。")]);
      await hob.runtime.router.event("hob", "主动看一眼清单", { proactive: true, userInitiated: true });
      await hob.runtime.router.waitIdle("hob");
      await hob.runtime.memory.flush();
      expect(events.slice(beforeSkipEvents).filter((e) => e.event === "turn.end")).toEqual([]);

      // 压缩后 compactEpoch 递增（hob:dm:hob:e0 -> hob:dm:hob:e1）且重新拉取 boot
      const routers = (hob.runtime.router as unknown as {
        routers: Map<string, { compactEpoch: number; memoryBoot?: { initialInjected: boolean } }>;
        onSessionEvent: (state: unknown, assistantId: string, event: unknown) => void;
      });
      const hobState = routers.routers.get("hob")!;
      expect(hobState.compactEpoch).toBe(0);
      expect(hobState.memoryBoot?.initialInjected).toBe(true);
      const bootBeforeCompact = bootProjects.length;
      routers.onSessionEvent(hobState, "hob", { type: "compaction_end", aborted: false });
      await waitFor(() => bootProjects.length > bootBeforeCompact && hobState.memoryBoot?.initialInjected === false, 5_000);
      expect(hobState.compactEpoch).toBe(1);
      const beforeE1 = events.length;
      hob.faux.setResponses([text("压缩后的首轮回复。")]);
      await hob.runtime.router.send("hob", { text: "压缩后再核对一次发布计划" });
      await hob.runtime.router.waitIdle("hob");
      await hob.runtime.memory.flush();
      const e1End = events.slice(beforeE1).find((e) => e.event === "turn.end");
      expect(e1End?.sessionId).toBe("hob:dm:hob:e1");
      expect(hobState.memoryBoot?.initialInjected).toBe(true);

      // Worker 后台任务：注入 kiokuTools + 稳态 boot（外部 cwd 传 project），绝不上报 turn.end
      const externalProject = tempDir("ext-worker-proj-");
      const beforeJobEvents = events.length;
      hob.faux.setResponses([call("report", { outcome: "done", result: "任务跑完" }), text("收到任务结果")]);
      const job = await hob.runtime.jobs.start("hob", { title: "核查代码", instruction: "检查配置", cwd: externalProject });
      await hob.runtime.jobs.waitIdle();
      await hob.runtime.memory.flush();
      expect(hob.runtime.store.job(job.id)?.status).toBe("done");
      expect(bootProjects.some((p) => p !== null && p.includes("ext-worker-proj-"))).toBe(true);
      const jobTurnEnds = events.slice(beforeJobEvents).filter((e) => e.event === "turn.end");
      expect(jobTurnEnds).toEqual([]);
    } finally {
      hob.close();
    }
  }, 20_000);
});

describe("本地记忆迁入预检与记账", () => {
  const destA = "https://a.example.test";
  const destB = "https://b.example.test";

  async function migrationFixture() {
    const creates: { dest: string; content: string }[] = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      const rpc = JSON.parse(String(init.body));
      expect(rpc.params.name).toBe("kioku_create");
      creates.push({ dest: new URL(url).origin, content: rpc.params.arguments.content });
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "created" }] } });
    };
    const hob = makeHob({}, { fetchImpl: fetchImpl as typeof fetch });
    const dir = join(hob.home, "system", "memory");
    const ledger = join(hob.home, "system", "kioku", "migrated-local.json");
    mkdirSync(dir, { recursive: true });
    const select = (baseUrl: string) => saveKiokuConnection(hob.home, { baseUrl, apiKey: "kk_test_migration" });
    select(destA);
    const { app, cookie } = await signedIn(hob);
    const summary = async () => {
      const res = await app.request("/api/memory", { headers: { cookie } });
      expect(res.status).toBe(200);
      return ((await res.json()) as MemoryConfig).localMemory;
    };
    const migrate = () => app.request("/api/memory/kioku/migrate-local", { method: "POST", headers: { cookie } });
    return { hob, dir, ledger, select, creates, summary, migrate };
  }

  it.each(["换地址", "同址换凭据", "撤销配置", "变为只读", "最后一条响应时切换"])("迁入中途%s，按实际接收方记账并停止后续写入", async (scenario) => {
    const keys = [randomUUID(), randomUUID()];
    const env: NodeJS.ProcessEnv = { HOB_KIOKU_URL: destA, HOB_KIOKU_API_KEY: keys[0] };
    const sent: string[] = [];
    let writable = true;
    let change = true;
    const last = scenario === "最后一条响应时切换";
    const fetchImpl = async (url: string, init: RequestInit) => {
      if (url.endsWith("/v1/health")) return Response.json({ status: "ok", api: 3 });
      if (url.endsWith("/v1/whoami")) return Response.json(makeWhoAmI({ canWrite: writable }));
      const rpc = JSON.parse(String(init.body));
      const account = keys.findIndex((key) => new Headers(init.headers).get("authorization") === `Bearer ${key}`);
      sent.push(`${new URL(url).origin}/${account}/${rpc.params.arguments.content}`);
      if (change && sent.length === (last ? 2 : 1)) {
        change = false;
        if (scenario === "变为只读") {
          writable = false;
          await service.probe({});
        } else if (scenario === "撤销配置") {
          delete env.HOB_KIOKU_API_KEY;
        } else {
          env.HOB_KIOKU_URL = scenario === "同址换凭据" ? destA : destB;
          env.HOB_KIOKU_API_KEY = keys[1];
        }
      }
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [] } });
    };
    const hob = makeHob({}, { memory: "kioku", env, fetchImpl: fetchImpl as typeof fetch });
    const service = (hob.runtime.memory.get("kioku") as KiokuMemoryAdapter).service!;
    try {
      const dir = join(hob.home, "system", "memory");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "MEMORY.md"), "## Notes\n- 条目一 <!-- m:id=mem_s1 -->\n- 条目二 <!-- m:id=mem_s2 -->\n");
      const { app, cookie } = await signedIn(hob);
      const migrate = async () => {
        const res = await app.request("/api/memory/kioku/migrate-local", { method: "POST", headers: { cookie } });
        expect(res.status).toBe(200);
        return await res.json() as LocalMemoryMigrateResult;
      };
      const first = await migrate();
      expect(sent).toEqual(last ? [`${destA}/0/条目一`, `${destA}/0/条目二`] : [`${destA}/0/条目一`]);
      expect(first).toMatchObject({
        total: 2, imported: last ? 2 : 1, skipped: 0, failed: 0, unattempted: last ? 0 : 1,
        stopReason: "configuration_changed", localMemory: { migratedCount: last ? 2 : 1, remainingCount: last ? 0 : 1 },
      });
      const ledger = readFileSync(join(hob.home, "system", "kioku", "migrated-local.json"), "utf8");
      expect(JSON.parse(ledger).items.map((i: { baseUrl: string }) => i.baseUrl)).toEqual(last ? [destA, destA] : [destA]);
      for (const key of keys) {
        expect((ledger + JSON.stringify(first)).includes(key)).toBe(false);
        expect(ledger.includes(createHash("sha256").update(key).digest("hex"))).toBe(false);
      }
      if (env.HOB_KIOKU_API_KEY === keys[1]) {
        const config = await (await app.request("/api/memory", { headers: { cookie } })).json() as MemoryConfig;
        expect(config.localMemory.remainingCount).toBe(2);
        expect(await migrate()).toMatchObject({ imported: 2, skipped: 0 });
        expect(await migrate()).toMatchObject({ imported: 0, skipped: 2 });
        expect(sent.slice(-2)).toEqual([`${env.HOB_KIOKU_URL}/1/条目一`, `${env.HOB_KIOKU_URL}/1/条目二`]);
      }
      env.HOB_KIOKU_URL = destA;
      env.HOB_KIOKU_API_KEY = keys[0];
      if (!writable) { writable = true; await service.probe({}); }
      sent.length = 0;
      expect(await migrate()).toMatchObject({ imported: last ? 0 : 1, skipped: last ? 2 : 1 });
      expect(await migrate()).toMatchObject({ imported: 0, skipped: 2 });
      expect(sent).toEqual(last ? [] : [`${destA}/0/条目二`]);
    } finally { hob.close(); }
  });

  it("发送前校验和 MCP 实际调用使用同一连接快照", async () => {
    const home = tempDir();
    const dir = join(home, "system", "memory");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "MEMORY.md"), "## Notes\n- 条目一 <!-- m:id=mem_s1 -->\n- 条目二 <!-- m:id=mem_s2 -->\n");
    const keys = [randomUUID(), randomUUID()];
    let reads = 0;
    const env = {
      HOB_KIOKU_URL: destA,
      get HOB_KIOKU_API_KEY() {
        // 第一次取批次快照，第二次校验第一条。校验返回后再解析配置就会串到 B。
        if (++reads === 2) this.HOB_KIOKU_URL = destB;
        return reads <= 2 ? keys[0] : keys[1];
      },
    };
    const sent: string[] = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      const account = keys.findIndex((key) => new Headers(init.headers).get("authorization") === `Bearer ${key}`);
      sent.push(`${new URL(url).origin}/${account}`);
      return Response.json({ jsonrpc: "2.0", id: JSON.parse(String(init.body)).id, result: { content: [] } });
    };
    const service = new KiokuService({ home, env, fetchImpl: fetchImpl as typeof fetch });
    expect(await service.importLocalMemoryToKioku()).toMatchObject({ imported: 1, unattempted: 1, stopReason: "configuration_changed" });
    expect(sent).toEqual([`${destA}/0`]);
  });

  it("单飞中的旧账、写入失败和配置变化分别计数，恢复后只重试未成功的条目", async () => {
    const home = tempDir();
    const env = { HOB_KIOKU_URL: destA, HOB_KIOKU_API_KEY: randomUUID() };
    const dir = join(home, "system", "memory");
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(home, "system", "kioku"), { recursive: true });
    writeFileSync(join(dir, "MEMORY.md"), ["一", "二", "三", "四"].map((s) => `- ${s} <!-- m:id=mem_${s} -->`).join("\n"));
    const hash = createHash("sha256").update("四").digest("hex");
    writeFileSync(join(home, "system", "kioku", "migrated-local.json"), JSON.stringify({
      version: 1, items: [{ hash, baseUrl: destA, entryKey: "id:mem_四" }],
    }));
    const sent: string[] = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      const rpc = JSON.parse(String(init.body));
      sent.push(rpc.params.arguments.content);
      if (sent.length === 2) env.HOB_KIOKU_URL = destB;
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { isError: sent.length === 1, content: [] } });
    };
    const service = new KiokuService({ home, env, fetchImpl: fetchImpl as typeof fetch });
    const [a, b] = await Promise.all([service.importLocalMemoryToKioku(), service.importLocalMemoryToKioku()]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ total: 4, imported: 1, skipped: 1, failed: 1, unattempted: 1, stopReason: "configuration_changed" });
    expect(sent).toEqual(["一", "二"]);
    env.HOB_KIOKU_URL = destA;
    expect(await service.importLocalMemoryToKioku()).toMatchObject({ imported: 2, skipped: 2, failed: 0 });
    expect(sent).toEqual(["一", "二", "一", "三"]);
  });

  it("同址已确认账号 ID 时，换密钥复用本账号记录，另一同名账号独立计数", async () => {
    const home = tempDir();
    const dir = join(home, "system", "memory");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "MEMORY.md"), "一条记忆");
    const env = { HOB_KIOKU_URL: destA, HOB_KIOKU_API_KEY: randomUUID() };
    let accountId = "first";
    let creates = 0;
    const fetchImpl = async (url: string, init: RequestInit) => {
      if (url.endsWith("/v1/health")) return Response.json({ status: "ok", api: 3 });
      if (url.endsWith("/v1/whoami")) return Response.json({ ...makeWhoAmI(), accountId });
      creates += 1;
      return Response.json({ jsonrpc: "2.0", id: JSON.parse(String(init.body)).id, result: { content: [] } });
    };
    const service = new KiokuService({ home, env, fetchImpl: fetchImpl as typeof fetch });
    for (const [id, imported] of [["first", 1], ["first", 0], ["second", 1], ["first", 0]] as const) {
      accountId = id;
      env.HOB_KIOKU_API_KEY = randomUUID();
      expect((await service.probe({})).ok).toBe(true);
      expect(await service.importLocalMemoryToKioku()).toMatchObject({ imported });
    }
    expect(creates).toBe(2);
  });

  it.each(["两遍间等长改写", "首遍短读", "第二遍短读"])("MEMORY.md %s 时导入前中止，稳定重试只迁入有效条目", async (scenario) => {
    const { hob, dir, ledger, creates, summary, migrate } = await migrationFixture();
    const file = join(dir, "MEMORY.md");
    const current = [
      "## Imported Insights",
      "- 有效条目 <!-- m:id=mem_1;c=2026-10-01;status=active -->",
      "- 已作废条目 <!-- m:id=mem_2;c=2026-10-01;status=superseded -->",
    ].join("\n");
    const stamp = "<!-- 2026-10-01 01:02:03 [test] -->\n";
    const legacy = stamp.padEnd(Buffer.byteLength(current), "x");
    const fs = await import("node:fs");
    const original = fs.default.fstatSync;
    // 只在合成文件上模拟两遍间格式转换，或 fstat 后文件缩短至同一份有效正文。
    async function duringChange<T>(action: () => Promise<T>) {
      const swap = scenario === "两遍间等长改写";
      const pass = scenario === "首遍短读" ? 1 : 2;
      writeFileSync(file, swap ? legacy : current);
      const { ino, dev } = statSync(file);
      let reads = 0;
      fs.default.fstatSync = ((fd, options) => {
        const st = original(fd, options);
        if (st.ino === ino && st.dev === dev && ++reads === pass) {
          if (swap) writeFileSync(file, current);
          else st.size += 1;
        }
        return st;
      }) as typeof original;
      syncBuiltinESMExports();
      try { return await action(); }
      finally { fs.default.fstatSync = original; syncBuiltinESMExports(); }
    }
    try {
      const before = await duringChange(summary);
      const res = await duringChange(migrate);
      expect({ before, status: res.status, creates }).toMatchObject({
        before: { incomplete: true, incompleteCode: "memory_read_failed" }, status: 400, creates: [],
      });
      expect(existsSync(ledger)).toBe(false);
      expect(await (await migrate()).json()).toMatchObject({ imported: 1, failed: 0 });
      expect(await (await migrate()).json()).toMatchObject({ imported: 0, skipped: 1 });
      expect(creates).toEqual([{ dest: destA, content: "有效条目" }]);
    } finally {
      hob.close();
    }
  });

  it("相同 ID 的不同正文按目标各导入一次，不合并同文不同来源，恢复旧版不重复导入", async () => {
    const { hob, dir, select, creates, summary, migrate } = await migrationFixture();
    try {
      const write = (text: string) => writeFileSync(join(dir, "MEMORY.md"), [
        "## Preferences",
        "- 星期四 <!-- m:id=mem_other;status=active -->",
        `- ${text} <!-- m:id=mem_edited;status=active -->`,
      ].join("\n"));
      write("星期三");
      expect(await (await migrate()).json()).toMatchObject({ imported: 2 });
      creates.length = 0;
      write("星期四");
      const before = await summary();
      const changed = await (await migrate()).json();
      expect({ before, changed, creates }).toMatchObject({
        before: { migratedCount: 1, remainingCount: 1 },
        changed: { imported: 1, skipped: 1, failed: 0 },
        creates: [{ dest: destA, content: "星期四" }],
      });
      expect(await (await migrate()).json()).toMatchObject({ imported: 0, skipped: 2 });
      select(destB);
      expect(await summary()).toMatchObject({ migratedCount: 0, remainingCount: 2 });
      expect(await (await migrate()).json()).toMatchObject({ imported: 2, skipped: 0 });
      expect(await (await migrate()).json()).toMatchObject({ imported: 0, skipped: 2 });
      write("星期三");
      expect(await (await migrate()).json()).toMatchObject({ imported: 1, skipped: 1 });
      select(destA);
      expect(await (await migrate()).json()).toMatchObject({ imported: 0, skipped: 2 });
      expect(creates).toEqual([
        { dest: destA, content: "星期四" },
        { dest: destB, content: "星期四" },
        { dest: destB, content: "星期四" },
        { dest: destB, content: "星期三" },
      ]);
    } finally {
      hob.close();
    }
  });

  it("已回填 ID 的旧条目修改后不能命中另一来源的旧哈希", async () => {
    const { hob, dir, ledger, creates, migrate } = await migrationFixture();
    try {
      const items = ["原文", "另一条旧记忆"].map((content) => ({
        baseUrl: destA, hash: createHash("sha256").update(content).digest("hex"),
      }));
      writeFileSync(ledger, JSON.stringify({ version: 1, items }));
      const write = (content: string) => writeFileSync(join(dir, "MEMORY.md"),
        `## Imported Insights\n- ${content} <!-- m:id=mem_a;source=legacy:pi-memory -->\n`);
      write("原文");
      expect(await (await migrate()).json()).toMatchObject({ imported: 0, skipped: 1 });
      write("另一条旧记忆");
      expect(await (await migrate()).json()).toMatchObject({ imported: 1, skipped: 0 });
      expect(await (await migrate()).json()).toMatchObject({ imported: 0, skipped: 1 });
      expect(creates).toEqual([{ dest: destA, content: "另一条旧记忆" }]);
    } finally {
      hob.close();
    }
  });

  it("待导入条目超过 50000 时整批拒绝，不截断记账，拆分后只导入缺少的完整条目", async () => {
    const { hob, dir, ledger, creates, summary, migrate } = await migrationFixture();
    try {
      const file = join(dir, "MEMORY.md");
      const previous = "## Insight\n- 已迁入 <!-- m:id=mem_prev;status=active -->\n";
      writeFileSync(file, previous);
      expect(await (await migrate()).json()).toMatchObject({ imported: 1 });
      const originalLedger = readFileSync(ledger, "utf8");
      creates.length = 0;
      const shortFirst = `${previous}- 前置短条目 <!-- m:id=mem_short;status=active -->\n`;
      const atLimit = "x".repeat(49_998) + "🌿";
      const tail = "y".repeat(2_000) + "末尾凭证";
      for (const oversize of [atLimit + tail, atLimit + "z"]) {
        writeFileSync(file, `${shortFirst}- ${oversize} <!-- m:id=mem_long;status=active -->\n`);
        const before = await summary();
        const res = await migrate();
        expect({ status: res.status, creates: creates.length, sizes: creates.map((c) => c.content.length) })
          .toEqual({ status: 400, creates: 0, sizes: [] });
        expect(before).toMatchObject({ incomplete: true, incompleteCode: "entry_too_large", migratedCount: 1, remainingCount: 2 });
        expect(await res.text()).toMatch(/50000.*拆分/);
        expect(readFileSync(ledger, "utf8")).toEqual(originalLedger);
      }
      writeFileSync(file, `${shortFirst}- ${atLimit} <!-- m:id=mem_long -->\n- ${tail} <!-- m:id=mem_tail -->\n`);
      expect(await (await migrate()).json()).toMatchObject({ imported: 3, skipped: 1, failed: 0 });
      expect(creates.map((c) => c.content)).toEqual(["前置短条目", atLimit, tail]);
      expect(await (await migrate()).json()).toMatchObject({ imported: 0, skipped: 4 });
      expect(creates).toHaveLength(3);
    } finally {
      hob.close();
    }
  });

  const markerCases = ["截断", "符号链接", "非法备份名", "非辅助标记空路径", "超出上限"];
  if (process.platform !== "win32" && process.getuid?.() !== 0) markerCases.push("不可读");
  it.each(markerCases)("升级标记%s 时不重发已迁入的旧记录", async (scenario) => {
    const { hob, dir, ledger, creates, summary, migrate } = await migrationFixture();
    try {
      const marker = join(dir, ".legacy-import.json");
      const backupFile = "MEMORY.pi-memory.bak";
      const lines = ["第一行", "第二行", "第三行"];
      const content = lines.join("\n");
      const backup = `<!-- 2026-02-06 01:02:03 [test] -->\n${content}\n`;
      const hash = createHash("sha256").update(content).digest("hex");
      const originalLedger = JSON.stringify({ version: 1, items: [{ baseUrl: destA, hash }] });
      writeFileSync(ledger, originalLedger);
      writeFileSync(join(dir, backupFile), backup);
      writeFileSync(join(dir, "MEMORY.md"), ["## Imported Insights", ...lines.map((text, i) =>
        `- ${text} <!-- m:id=mem_${i};basis=imported;source=legacy:pi-memory -->`)].join("\n"));
      const valid = { version: 1, sourceFormat: "stamp", backupFile, sourceMemorySha256: createHash("sha256").update(backup).digest("hex") };
      writeFileSync(marker, JSON.stringify(valid));
      expect(await summary()).toMatchObject({ migratedCount: 3, remainingCount: 0 });
      if (scenario === "截断") writeFileSync(marker, '{"version":1,');
      if (scenario === "不可读") chmodSync(marker, 0);
      if (scenario === "符号链接") {
        const target = join(hob.home, "outside-marker");
        writeFileSync(target, JSON.stringify(valid));
        rmSync(marker);
        symlinkSync(target, marker);
      }
      if (scenario === "非法备份名") writeFileSync(marker, JSON.stringify({ ...valid, backupFile: "../outside-marker" }));
      if (scenario === "非辅助标记空路径") writeFileSync(marker, JSON.stringify({ ...valid, backupFile: "" }));
      if (scenario === "超出上限") writeFileSync(marker, JSON.stringify(valid).padEnd(65537));
      const before = await summary();
      const res = await migrate();
      expect({ before, status: res.status, creates: creates.length }).toMatchObject({
        before: { incomplete: true, incompleteCode: "marker_read_failed" }, status: 400, creates: 0,
      });
      expect(await res.text()).not.toMatch(/outside-marker|EACCES|ENOENT/);
      expect(before.incompleteReason).not.toContain(hob.home);
      expect(readFileSync(ledger, "utf8")).toBe(originalLedger);
    } finally {
      hob.close();
    }
  });

  it.each(["", "a".repeat(64)])("辅助升级标记允许空备份路径，原文件哈希为 %s", async (sourceMemorySha256) => {
    const { hob, dir, creates, migrate } = await migrationFixture();
    try {
      writeFileSync(join(dir, "MEMORY.md"), "待导入");
      writeFileSync(join(dir, ".legacy-import.json"), JSON.stringify({
        version: 1, sourceFormat: "auxiliary", backupFile: "", sourceMemorySha256,
      }));
      expect(await (await migrate()).json()).toMatchObject({ imported: 1, failed: 0 });
      expect(await (await migrate()).json()).toMatchObject({ imported: 0, skipped: 1 });
      expect(creates).toHaveLength(1);
    } finally {
      hob.close();
    }
  });

  it("旧目标在回填前丢失备份时不重发多行片段，新目标仍能独立导入", async () => {
    const { hob, dir, ledger, select, creates, summary, migrate } = await migrationFixture();
    try {
      const original = "联系人是小张。\n  只在工作日联系。";
      const hash = createHash("sha256").update(original).digest("hex");
      const oldLedger = JSON.stringify({ version: 1, items: [{ baseUrl: destA, hash }] });
      writeFileSync(ledger, oldLedger);
      const backupFile = "MEMORY.pi-memory.bak";
      const backup = `<!-- 2026-02-06 01:02:03 [test] -->\n${original}\n`;
      const sourceMemorySha256 = createHash("sha256").update(backup).digest("hex");
      writeFileSync(join(dir, ".legacy-import.json"), JSON.stringify({ version: 1, backupFile, sourceMemorySha256 }));
      writeFileSync(join(dir, "MEMORY.md"), [
        "## Imported Insights",
        "- 联系人是小张。 <!-- m:id=mem_a;basis=imported;source=legacy:pi-memory -->",
        "- 只在工作日联系。 <!-- m:id=mem_b;basis=imported;source=legacy:pi-memory -->",
      ].join("\n"));
      const before = await summary();
      const res = await migrate();
      expect({ before, status: res.status, creates: creates.length }).toMatchObject({
        before: { incomplete: true, incompleteCode: "backup_missing" }, status: 400, creates: 0,
      });
      expect(readFileSync(ledger, "utf8")).toBe(oldLedger);
      select(destB);
      expect(await (await migrate()).json()).toMatchObject({ imported: 2, failed: 0 });
      select(destA);
      writeFileSync(join(dir, backupFile), backup);
      expect(await (await migrate()).json()).toMatchObject({ imported: 0, skipped: 2 });
      rmSync(join(dir, backupFile));
      expect(await (await migrate()).json()).toMatchObject({ imported: 0, skipped: 2 });
      expect(creates.map((c) => c.dest)).toEqual([destB, destB]);
    } finally {
      hob.close();
    }
  });

  it("备份已清理时保留单行哈希匹配，允许回填后的编辑和明确来源的新条目", async () => {
    const { hob, dir, ledger, creates, migrate } = await migrationFixture();
    try {
      const hash = createHash("sha256").update("单行原文").digest("hex");
      writeFileSync(ledger, JSON.stringify({ version: 1, items: [{ baseUrl: destA, hash }] }));
      writeFileSync(join(dir, ".legacy-import.json"), JSON.stringify({
        version: 1, sourceFormat: "stamp", backupFile: "MEMORY.pi-memory.bak", sourceMemorySha256: "c".repeat(64),
      }));
      const file = join(dir, "MEMORY.md");
      const note = "## Imported Insights\n- 单行原文 <!-- m:id=mem_a;basis=imported;source=legacy:pi-memory -->\n";
      writeFileSync(file, note);
      expect(await (await migrate()).json()).toMatchObject({ imported: 0, skipped: 1 });
      writeFileSync(file, note.replace("单行原文", "修改后的正文") + "- 新条目 <!-- m:id=mem_b;source=manual -->\n");
      expect(await (await migrate()).json()).toMatchObject({ imported: 2, failed: 0 });
      expect(await (await migrate()).json()).toMatchObject({ imported: 0, skipped: 2 });
      expect(creates.map((c) => c.content)).toEqual(["修改后的正文", "新条目"]);
    } finally {
      hob.close();
    }
  });

  it("旧版备份存在但不可安全读取时禁止导入，不显示路径或备份内容", async () => {
    const { hob, dir, creates, summary, migrate } = await migrationFixture();
    try {
      const backupFile = "MEMORY.pi-memory.bak";
      writeFileSync(join(dir, "MEMORY.md"), "待迁入");
      writeFileSync(join(dir, ".legacy-import.json"), JSON.stringify({ version: 1, backupFile, sourceMemorySha256: "a".repeat(64) }));
      const target = join(hob.home, "untrusted-backup");
      writeFileSync(target, "outside marker");
      symlinkSync(target, join(dir, backupFile));
      const local = await summary();
      expect(local).toMatchObject({ incomplete: true, incompleteCode: "backup_read_failed" });
      expect(local.incompleteReason).not.toContain(hob.home);
      const res = await migrate();
      expect(res.status).toBe(400);
      expect(await res.text()).not.toMatch(/untrusted-backup|outside marker/);
      expect(creates).toHaveLength(0);
    } finally {
      hob.close();
    }
  });

  it("备份校验失败时明确拒绝整批迁入，备份与标记一致后可恢复", async () => {
    const { hob, dir, ledger, creates, summary, migrate } = await migrationFixture();
    try {
      const backupFile = "MEMORY.pi-memory.bak";
      const original = "<!-- 2026-02-06 01:02:03 [test] -->\n第一行\n第二行\n";
      const sourceMemorySha256 = createHash("sha256").update(original).digest("hex");
      writeFileSync(join(dir, ".legacy-import.json"), JSON.stringify({ version: 1, backupFile, sourceMemorySha256 }));
      writeFileSync(join(dir, backupFile), original.replace("第二行", "第三行"));
      writeFileSync(join(dir, "MEMORY.md"), [
        "## Imported Insights",
        "- 第一行 <!-- m:id=mem_first;basis=imported;source=legacy:pi-memory -->",
        "- 第二行 <!-- m:id=mem_second;basis=imported;source=legacy:pi-memory -->",
      ].join("\n"));
      const before = await summary();
      const res = await migrate();
      expect({ status: res.status, creates: creates.length, before }).toMatchObject({
        status: 400, creates: 0, before: { incomplete: true, incompleteCode: "backup_checksum_failed" },
      });
      expect(await res.text()).toMatch(/备份.*校验/);
      expect(existsSync(ledger)).toBe(false);
      writeFileSync(join(dir, backupFile), original);
      expect(await summary()).toMatchObject({ remainingCount: 2 });
      expect(await (await migrate()).json()).toMatchObject({ imported: 2, failed: 0 });
      expect(await (await migrate()).json()).toMatchObject({ imported: 0, skipped: 2 });
      expect(creates).toHaveLength(2);
    } finally {
      hob.close();
    }
  });
});

describe("本机 ~/.config/kioku 导入与本地 MEMORY.md 幂等迁移", () => {
  it("GET/POST /api/memory/kioku/import 只读扫描 *.json、排除 *-tools.json 与符号链接、不回显 Key", async () => {
    const localDir = tempDir("local-kioku-");
    writeFileSync(join(localDir, "claudecode.json"), JSON.stringify({ serverUrl: "http://127.0.0.1:19010/", apiKey: "kk_cc_secret" }));
    writeFileSync(join(localDir, "hob.json"), JSON.stringify({ serverUrl: "http://127.0.0.1:19011", apiKey: "kk_hob_secret" }));
    writeFileSync(join(localDir, "hob-tools.json"), JSON.stringify({ url: "http://127.0.0.1:19011", tools: [] }));
    const linkTarget = join(tempDir(), "linked.json");
    writeFileSync(linkTarget, JSON.stringify({ serverUrl: "http://127.0.0.1:19012", apiKey: "kk_link_secret" }));
    symlinkSync(linkTarget, join(localDir, "linked.json"));

    const fakeFetch = async (url: string) => {
      if (url.endsWith("/v1/health")) return new Response(JSON.stringify({ status: "ok", version: "1.1.0", api: 3 }), { status: 200 });
      if (url.endsWith("/v1/whoami")) return new Response(JSON.stringify(makeWhoAmI({ name: "Imported" })), { status: 200 });
      return new Response("not found", { status: 404 });
    };

    process.env.HOB_LOCAL_KIOKU_CONFIG_DIR = localDir;
    const hob = makeHob({}, { fetchImpl: fakeFetch as typeof fetch });
    try {
      const { app, cookie } = await signedIn(hob);
      const getRes = await app.request("/api/memory/kioku/import", { headers: { cookie } });
      expect(getRes.status).toBe(200);
      const getText = await getRes.text();
      expect(getText).not.toContain("kk_cc_secret");
      expect(getText).not.toContain("kk_hob_secret");
      const view = JSON.parse(getText) as KiokuImportView;
      expect(view.found).toBe(true);
      expect(view.items.map((item) => item.profile)).toEqual(["hob", "claudecode"]);

      const postRes = await app.request("/api/memory/kioku/import", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ profile: "claudecode" }),
      });
      expect(postRes.status).toBe(200);
      const postText = await postRes.text();
      expect(postText).not.toContain("kk_cc_secret");
      const mem = JSON.parse(postText) as MemoryConfig;
      expect(mem.kioku).toMatchObject({ configured: true, baseUrl: "http://127.0.0.1:19010", keyName: "Imported" });
      expect(statSync(kiokuConfigFile(hob.home)).mode & 0o777).toBe(0o600);
    } finally {
      hob.close();
    }
  });

  it("仅读取 MEMORY.md（显式排除 SCRATCHPAD.md / recovery/*.json / daily/*.md），按时间戳拆条并幂等迁入，永久保留原本地目录", async () => {
    const createdCalls: Array<{ title?: string; content?: string; change_summary?: string }> = [];
    const fakeFetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith("/v1/health")) return new Response(JSON.stringify({ status: "ok", version: "1.1.0", api: 3 }), { status: 200 });
      if (url.endsWith("/v1/whoami")) return new Response(JSON.stringify(makeWhoAmI()), { status: 200 });
      if (url.endsWith("/v1/mcp")) {
        const rpc = JSON.parse(String(init?.body ?? "{}")) as {
          id: number;
          method: string;
          params?: { name?: string; arguments?: { title?: string; content?: string; change_summary?: string } };
        };
        if (rpc.method === "tools/call" && rpc.params?.name === "kioku_create") {
          createdCalls.push(rpc.params.arguments ?? {});
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "created" }] } }),
            { status: 200 },
          );
        }
      }
      return new Response("not found", { status: 404 });
    };

    const hob = makeHob({}, { fetchImpl: fakeFetch as typeof fetch });
    try {
      const memRoot = join(hob.home, "system", "memory");
      mkdirSync(join(memRoot, "daily"), { recursive: true });
      mkdirSync(join(memRoot, "recovery"), { recursive: true });

      const memoryContent = [
        "<!-- 2026-11-24 06:02:18 [01a20d38] -->",
        "用户偏好喝乌龙茶，不喜欢加糖。",
        "",
        "<!-- 2026-11-25 14:15:00 [99bb11cc] -->",
        "## 部署规范",
        "生产发布必须先跑全量单测并留回滚点。",
      ].join("\n");
      writeFileSync(join(memRoot, "MEMORY.md"), `${memoryContent}\n`);
      // 干扰文件：必须被显式排除
      writeFileSync(join(memRoot, "SCRATCHPAD.md"), "- [ ] 临时待办，不能迁入\n");
      writeFileSync(join(memRoot, "daily", "2026-11-25.md"), "今日流水账，不能迁入\n");
      writeFileSync(join(memRoot, "recovery", "11111111-1111-4111-8111-111111111111.json"), JSON.stringify({ removedContent: ["已删记录，不能迁入"] }));

      // 解析兜底：无时间戳时按 ## 分条
      expect(parseLocalMemoryEntries("# Memory\n\n## A\n内容 A\n\n## B\n内容 B")).toHaveLength(2);
      expect(inspectLocalMemory(hob.home)).toEqual({
        hasEntries: true,
        entryCount: 2,
        migratedCount: 0,
        remainingCount: 2,
      });

      saveKiokuConnection(hob.home, { baseUrl: "http://127.0.0.1:19015", apiKey: "kk_mig_1" });
      await (hob.runtime.memory.get("kioku") as KiokuMemoryAdapter).service!.probe({});

      const { app, cookie } = await signedIn(hob);
      const first = (await (await app.request("/api/memory/kioku/migrate-local", { method: "POST", headers: { cookie } })).json()) as LocalMemoryMigrateResult;
      expect(first).toEqual({
        total: 2,
        imported: 2,
        skipped: 0,
        failed: 0,
        errors: [],
        localMemory: { hasEntries: true, entryCount: 2, migratedCount: 2, remainingCount: 0 },
      });
      expect(createdCalls).toHaveLength(2);
      expect(JSON.stringify(createdCalls)).not.toContain("临时待办");
      expect(JSON.stringify(createdCalls)).not.toContain("今日流水账");
      expect(JSON.stringify(createdCalls)).not.toContain("已删记录");
      expect(createdCalls[0]!.content).toBe("用户偏好喝乌龙茶，不喜欢加糖。");
      expect(createdCalls[1]!.title).toBe("部署规范");

      // 二次执行完全幂等跳过
      const second = (await (await app.request("/api/memory/kioku/migrate-local", { method: "POST", headers: { cookie } })).json()) as LocalMemoryMigrateResult;
      expect(second).toMatchObject({ total: 2, imported: 0, skipped: 2, failed: 0 });
      expect(createdCalls).toHaveLength(2);

      // 追加第 3 条后只迁入新增那条
      writeFileSync(join(memRoot, "MEMORY.md"), `${memoryContent}\n\n<!-- 2026-11-26 09:00:00 [aabbccdd] -->\n新增偏好：周报用表格呈现。\n`);
      const third = (await (await app.request("/api/memory/kioku/migrate-local", { method: "POST", headers: { cookie } })).json()) as LocalMemoryMigrateResult;
      expect(third).toMatchObject({ total: 3, imported: 1, skipped: 2, failed: 0 });
      expect(createdCalls).toHaveLength(3);

      // 原本地目录永久保留不删
      expect(existsSync(join(memRoot, "MEMORY.md"))).toBe(true);
      expect(existsSync(join(memRoot, "SCRATCHPAD.md"))).toBe(true);
      expect(existsSync(join(memRoot, "daily", "2026-11-25.md"))).toBe(true);
      expect(existsSync(join(memRoot, "recovery", "11111111-1111-4111-8111-111111111111.json"))).toBe(true);
    } finally {
      hob.close();
    }
  });

  it("升级本地格式转换后保留按 Kioku 目标的旧哈希导入历史：4 条全导入（纯文本 / - 开头 / 多行 / 清单）转换 7 条后 0 次新建，换目标独立计数", async () => {
    const destA = "http://127.0.0.1:19025";
    const destB = "http://127.0.0.1:19026";
    const createdByDest: Record<string, Array<{ title: string; content: string }>> = {
      [destA]: [],
      [destB]: [],
    };
    const fakeFetch = async (url: string, init?: RequestInit) => {
      const origin = new URL(url).origin;
      if (url.endsWith("/v1/health")) {
        return new Response(JSON.stringify({ status: "ok", version: "1.1.0", api: 3 }), { status: 200 });
      }
      if (url.endsWith("/v1/whoami")) {
        return new Response(
          JSON.stringify({
            accountName: "Tester",
            key: {
              id: "k-mig-upgrade",
              name: "Hob",
              prefix: "kk",
              runtimeFamily: "hob",
              envs: [],
              allowedRealms: null,
              focusRealms: null,
              canWrite: true,
              canResolveCredentials: false,
            },
            client: { slug: "hob", name: "Hob", runtimeFamily: "hob" },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v1/mcp")) {
        const rpc = JSON.parse(String(init?.body ?? "{}")) as {
          id: number;
          method: string;
          params?: { name?: string; arguments?: { title?: string; content?: string } };
        };
        if (rpc.method === "tools/call" && rpc.params?.name === "kioku_create") {
          createdByDest[origin]?.push({
            title: String(rpc.params.arguments?.title ?? ""),
            content: String(rpc.params.arguments?.content ?? ""),
          });
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "created" }] } }),
            { status: 200 },
          );
        }
      }
      return new Response("not found", { status: 404 });
    };

    // 复现 review fixture 的 4 条旧格式记忆：纯文本、`- ` 开头单行、两行多行笔记、三项清单
    const legacyMemory = [
      "<!-- 2026-11-24 06:00:00 [00000001] -->",
      "User prefers concise summary tables.",
      "",
      "<!-- 2026-11-24 06:01:00 [00000002] -->",
      "- Drink oolong tea without sugar.",
      "",
      "<!-- 2026-11-24 06:02:00 [00000003] -->",
      "Release process notes",
      "Always tag releases with semver.",
      "",
      "<!-- 2026-11-24 06:03:00 [00000004] -->",
      "- [x] Run unit tests",
      "- [ ] Update changelog",
      "- [ ] Notify team",
      "",
    ].join("\n");

    const hob = makeHob({}, { memory: "local", fetchImpl: fakeFetch as typeof fetch });
    try {
      const memRoot = join(hob.home, "system", "memory");
      mkdirSync(memRoot, { recursive: true });
      writeFileSync(join(memRoot, "MEMORY.md"), legacyMemory);

      // Step 1：按旧版（转换前）将全部 4 条导入目标 A
      saveKiokuConnection(hob.home, { baseUrl: destA, apiKey: "kk_dest_a" });
      const kiokuAdapter = hob.runtime.memory.get("kioku") as KiokuMemoryAdapter;
      await kiokuAdapter.service!.probe({});

      const preUpgrade = await kiokuAdapter.service!.importLocalMemoryToKioku();
      expect(preUpgrade).toEqual({
        total: 4,
        imported: 4,
        skipped: 0,
        failed: 0,
        errors: [],
        localMemory: { hasEntries: true, entryCount: 4, migratedCount: 4, remainingCount: 0 },
      });
      expect(createdByDest[destA]).toHaveLength(4);

      // Step 2：首次打开新本地引擎，触发 @tea-agent/pi-agent-memory 将 4 条转换为 7 条并生成原始备份
      const opened = await hob.runtime.pi.open({
        log: logAt(join(hob.home, "legacy-convert.jsonl")),
        cwd: hob.home,
        model: "hob-faux/faux-1",
        thinking: "off",
        systemPrompt: () => "x",
        tools: [],
        customTools: [],
        memory: "local",
      });
      opened.session.dispose();

      const backupPath = join(memRoot, "MEMORY.pi-memory.bak");
      expect(existsSync(backupPath)).toBe(true);
      expect(readFileSync(backupPath, "utf8")).toBe(legacyMemory);

      const convertedEntries = parseLocalMemoryEntries(readFileSync(join(memRoot, "MEMORY.md"), "utf8"));
      expect(convertedEntries).toHaveLength(7);

      // Step 3：升级后直接统计目标 A -> 全部 7 条均识别为已导入，导入按钮不再重新出现
      expect(inspectLocalMemory(hob.home, destA)).toEqual({
        hasEntries: true,
        entryCount: 7,
        migratedCount: 7,
        remainingCount: 0,
      });

      // Step 4：升级后首次触发导入目标 A -> 0 次 kioku_create
      const postUpgradeA = await kiokuAdapter.service!.importLocalMemoryToKioku();
      expect(postUpgradeA).toEqual({
        total: 7,
        imported: 0,
        skipped: 7,
        failed: 0,
        errors: [],
        localMemory: { hasEntries: true, entryCount: 7, migratedCount: 7, remainingCount: 0 },
      });
      expect(createdByDest[destA]).toHaveLength(4);

      // Step 5：换到尚未导入过的新目标 B -> 按目标隔离，7 条均为待导入，导入后创建 7 条
      expect(inspectLocalMemory(hob.home, destB)).toEqual({
        hasEntries: true,
        entryCount: 7,
        migratedCount: 0,
        remainingCount: 7,
      });
      saveKiokuConnection(hob.home, { baseUrl: destB, apiKey: "kk_dest_b" });
      await kiokuAdapter.service!.probe({});
      const importB = await kiokuAdapter.service!.importLocalMemoryToKioku();
      expect(importB).toEqual({
        total: 7,
        imported: 7,
        skipped: 0,
        failed: 0,
        errors: [],
        localMemory: { hasEntries: true, entryCount: 7, migratedCount: 7, remainingCount: 0 },
      });
      expect(createdByDest[destB]).toHaveLength(7);

      // Step 6：即使后续删除备份文件，目标 A 与 B 的转换后哈希已持久化在 migrated-local.json 中
      rmSync(backupPath, { force: true });
      expect(inspectLocalMemory(hob.home, destA)).toEqual({
        hasEntries: true,
        entryCount: 7,
        migratedCount: 7,
        remainingCount: 0,
      });
      expect(inspectLocalMemory(hob.home, destB)).toEqual({
        hasEntries: true,
        entryCount: 7,
        migratedCount: 7,
        remainingCount: 0,
      });
    } finally {
      hob.close();
    }
  });

  it("升级本地格式转换后对部分导入 fixture 只创建真正缺失的条目（含 - 开头与清单已导入、纯文本与多行未导入）", async () => {
    const destUrl = "http://127.0.0.1:19027";
    const created: Array<{ title: string; content: string }> = [];
    const fakeFetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith("/v1/health")) {
        return new Response(JSON.stringify({ status: "ok", version: "1.1.0", api: 3 }), { status: 200 });
      }
      if (url.endsWith("/v1/whoami")) {
        return new Response(
          JSON.stringify({
            accountName: "Tester",
            key: {
              id: "k-mig-partial",
              name: "Hob",
              prefix: "kk",
              runtimeFamily: "hob",
              envs: [],
              allowedRealms: null,
              focusRealms: null,
              canWrite: true,
              canResolveCredentials: false,
            },
            client: { slug: "hob", name: "Hob", runtimeFamily: "hob" },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v1/mcp")) {
        const rpc = JSON.parse(String(init?.body ?? "{}")) as {
          id: number;
          method: string;
          params?: { name?: string; arguments?: { title?: string; content?: string } };
        };
        if (rpc.method === "tools/call" && rpc.params?.name === "kioku_create") {
          created.push({
            title: String(rpc.params.arguments?.title ?? ""),
            content: String(rpc.params.arguments?.content ?? ""),
          });
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "created" }] } }),
            { status: 200 },
          );
        }
      }
      return new Response("not found", { status: 404 });
    };

    const legacyMemory = [
      "<!-- 2026-11-24 06:00:00 [00000001] -->",
      "User prefers concise summary tables.",
      "",
      "<!-- 2026-11-24 06:01:00 [00000002] -->",
      "- Drink oolong tea without sugar.",
      "",
      "<!-- 2026-11-24 06:02:00 [00000003] -->",
      "Release process notes",
      "Always tag releases with semver.",
      "",
      "<!-- 2026-11-24 06:03:00 [00000004] -->",
      "- [x] Run unit tests",
      "- [ ] Update changelog",
      "- [ ] Notify team",
      "",
    ].join("\n");

    const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
    const hob = makeHob({}, { memory: "local", fetchImpl: fakeFetch as typeof fetch });
    try {
      const memRoot = join(hob.home, "system", "memory");
      mkdirSync(memRoot, { recursive: true });
      writeFileSync(join(memRoot, "MEMORY.md"), legacyMemory);

      // 模拟升级前只导入了第 2 条（`- ` 开头单行）和第 4 条（3 项清单）到 destUrl
      saveKiokuConnection(hob.home, { baseUrl: destUrl, apiKey: "kk_dest_partial" });
      writeFileSync(
        join(hob.home, "system", "kioku", "migrated-local.json"),
        JSON.stringify(
          {
            version: 1,
            items: [
              {
                hash: sha256("- Drink oolong tea without sugar."),
                migratedAt: "2026-11-24T06:05:00.000Z",
                baseUrl: destUrl,
              },
              {
                hash: sha256("- [x] Run unit tests\n- [ ] Update changelog\n- [ ] Notify team"),
                migratedAt: "2026-11-24T06:05:01.000Z",
                baseUrl: destUrl,
              },
            ],
          },
          null,
          2,
        ),
      );

      // 打开新本地引擎触发 4 -> 7 转换
      const opened = await hob.runtime.pi.open({
        log: logAt(join(hob.home, "legacy-partial.jsonl")),
        cwd: hob.home,
        model: "hob-faux/faux-1",
        thinking: "off",
        systemPrompt: () => "x",
        tools: [],
        customTools: [],
        memory: "local",
      });
      opened.session.dispose();

      // 已导入的 2 条旧记录映射为 1 + 3 = 4 条新条目，真正缺失的是纯文本（1）+ 多行笔记（2）= 3 条
      expect(inspectLocalMemory(hob.home, destUrl)).toEqual({
        hasEntries: true,
        entryCount: 7,
        migratedCount: 4,
        remainingCount: 3,
      });

      const kiokuAdapter = hob.runtime.memory.get("kioku") as KiokuMemoryAdapter;
      await kiokuAdapter.service!.probe({});
      const firstImport = await kiokuAdapter.service!.importLocalMemoryToKioku();
      expect(firstImport).toEqual({
        total: 7,
        imported: 3,
        skipped: 4,
        failed: 0,
        errors: [],
        localMemory: { hasEntries: true, entryCount: 7, migratedCount: 7, remainingCount: 0 },
      });
      expect(created.map((c) => c.content)).toEqual([
        "User prefers concise summary tables.",
        "Release process notes",
        "Always tag releases with semver.",
      ]);

      // 再次导入：0 次新建
      const secondImport = await kiokuAdapter.service!.importLocalMemoryToKioku();
      expect(secondImport).toMatchObject({ total: 7, imported: 0, skipped: 7, failed: 0 });
      expect(created).toHaveLength(3);
    } finally {
      hob.close();
    }
  });

  it("复现 review3 #2a：停留在 Kioku 升级（未激活新本地引擎前），3 个旧版 overwrite 章节（含 5 条列表项）报 0 待导入且 0 次新建，后续激活转换仍保持 0 次新建", async () => {
    const destA = "http://127.0.0.1:19031";
    const destB = "http://127.0.0.1:19032";
    const createdByDest: Record<string, Array<{ title: string; content: string }>> = {
      [destA]: [],
      [destB]: [],
    };
    const fakeFetch = async (url: string, init?: RequestInit) => {
      const origin = new URL(url).origin;
      if (url.endsWith("/v1/health")) {
        return new Response(JSON.stringify({ status: "ok", version: "1.1.0", api: 3 }), { status: 200 });
      }
      if (url.endsWith("/v1/whoami")) {
        return new Response(
          JSON.stringify({
            accountName: "Tester",
            key: {
              id: "k-mig-2a",
              name: "Hob",
              prefix: "kk",
              runtimeFamily: "hob",
              envs: [],
              allowedRealms: null,
              focusRealms: null,
              canWrite: true,
              canResolveCredentials: false,
            },
            client: { slug: "hob", name: "Hob", runtimeFamily: "hob" },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v1/mcp")) {
        const rpc = JSON.parse(String(init?.body ?? "{}")) as {
          id: number;
          method: string;
          params?: { name?: string; arguments?: { title?: string; content?: string } };
        };
        if (rpc.method === "tools/call" && rpc.params?.name === "kioku_create") {
          createdByDest[origin]?.push({
            title: String(rpc.params.arguments?.title ?? ""),
            content: String(rpc.params.arguments?.content ?? ""),
          });
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "created" }] } }),
            { status: 200 },
          );
        }
      }
      return new Response("not found", { status: 404 });
    };

    const section1 = "## Preferences\n- Drink oolong tea without sugar\n- Keep summaries concise";
    const section2 = "## Projects\n- Hob local memory migration\n- Kioku idempotent sync";
    const section3 = "## Operations\n- Always verify rollback scripts before deploy";
    const legacyOverwrite = [
      "<!-- last updated: 2026-11-24 06:00:00 [00000001] -->",
      "# Memory",
      "",
      section1,
      "",
      section2,
      "",
      section3,
      "",
    ].join("\n");

    const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
    const hob = makeHob({}, { memory: "kioku", fetchImpl: fakeFetch as typeof fetch });
    try {
      const memRoot = join(hob.home, "system", "memory");
      mkdirSync(memRoot, { recursive: true });
      writeFileSync(join(memRoot, "MEMORY.md"), legacyOverwrite);

      // 模拟旧版 main 已将 3 个 overwrite 章节全部导入 destA（尚未激活新本地引擎，无 .legacy-import.json）
      saveKiokuConnection(hob.home, { baseUrl: destA, apiKey: "kk_2a_a" });
      writeFileSync(
        join(hob.home, "system", "kioku", "migrated-local.json"),
        JSON.stringify(
          {
            version: 1,
            items: [section1, section2, section3].map((sec, i) => ({
              hash: sha256(sec),
              migratedAt: `2026-11-24T06:05:0${i}.000Z`,
              baseUrl: destA,
            })),
          },
          null,
          2,
        ),
      );
      expect(existsSync(join(memRoot, ".legacy-import.json"))).toBe(false);

      const kiokuAdapter = hob.runtime.memory.get("kioku") as KiokuMemoryAdapter;
      await kiokuAdapter.service!.probe({});
      const { app, cookie } = await signedIn(hob);

      // 打开设置页（GET /api/memory）：转换前必须保持 3 条已导入、0 条待导入（绝不能拆成 5 条待导入）
      const settingsRes = await app.request("/api/memory", { headers: { cookie } });
      expect(settingsRes.status).toBe(200);
      const settingsBody = (await settingsRes.json()) as MemoryConfig;
      expect(settingsBody.localMemory).toEqual({
        hasEntries: true,
        entryCount: 3,
        migratedCount: 3,
        remainingCount: 0,
      });

      // 点击导入：0 次 kioku_create
      const preConvertImport = (await (
        await app.request("/api/memory/kioku/migrate-local", { method: "POST", headers: { cookie } })
      ).json()) as LocalMemoryMigrateResult;
      expect(preConvertImport).toEqual({
        total: 3,
        imported: 0,
        skipped: 3,
        failed: 0,
        errors: [],
        localMemory: { hasEntries: true, entryCount: 3, migratedCount: 3, remainingCount: 0 },
      });
      expect(createdByDest[destA]).toHaveLength(0);

      // 后续激活新本地引擎触发 3 章节 -> 5 列表项转换，destA 依然 0 待导入 / 0 次新建，全新 destB 收到全部 5 条
      const opened = await hob.runtime.pi.open({
        log: logAt(join(hob.home, "overwrite-convert.jsonl")),
        cwd: hob.home,
        model: "hob-faux/faux-1",
        thinking: "off",
        systemPrompt: () => "x",
        tools: [],
        customTools: [],
        memory: "local",
      });
      opened.session.dispose();
      expect(existsSync(join(memRoot, ".legacy-import.json"))).toBe(true);

      expect(inspectLocalMemory(hob.home, destA)).toEqual({
        hasEntries: true,
        entryCount: 5,
        migratedCount: 5,
        remainingCount: 0,
      });
      const postConvertA = await kiokuAdapter.service!.importLocalMemoryToKioku();
      expect(postConvertA).toMatchObject({ total: 5, imported: 0, skipped: 5, failed: 0 });
      expect(createdByDest[destA]).toHaveLength(0);

      saveKiokuConnection(hob.home, { baseUrl: destB, apiKey: "kk_2a_b" });
      await kiokuAdapter.service!.probe({});
      const freshB = await kiokuAdapter.service!.importLocalMemoryToKioku();
      expect(freshB).toMatchObject({ total: 5, imported: 5, skipped: 0, failed: 0 });
      expect(createdByDest[destB]).toHaveLength(5);
    } finally {
      hob.close();
    }
  });

  it("复现 review3 #2b：超 2 MB（>= 2,171,187 字节）旧版备份通过有界分块完整读取，已导入的 6 个片段 0 重复新建；超上限显式报错而非静默丢弃映射", async () => {
    const destA = "http://127.0.0.1:19033";
    const created: Array<{ title: string; content: string }> = [];
    const fakeFetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith("/v1/health")) {
        return new Response(JSON.stringify({ status: "ok", version: "1.1.0", api: 3 }), { status: 200 });
      }
      if (url.endsWith("/v1/whoami")) {
        return new Response(
          JSON.stringify({
            accountName: "Tester",
            key: {
              id: "k-mig-2b",
              name: "Hob",
              prefix: "kk",
              runtimeFamily: "hob",
              envs: [],
              allowedRealms: null,
              focusRealms: null,
              canWrite: true,
              canResolveCredentials: false,
            },
            client: { slug: "hob", name: "Hob", runtimeFamily: "hob" },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v1/mcp")) {
        const rpc = JSON.parse(String(init?.body ?? "{}")) as {
          id: number;
          method: string;
          params?: { name?: string; arguments?: { title?: string; content?: string } };
        };
        if (rpc.method === "tools/call" && rpc.params?.name === "kioku_create") {
          created.push({
            title: String(rpc.params.arguments?.title ?? ""),
            content: String(rpc.params.arguments?.content ?? ""),
          });
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "created" }] } }),
            { status: 200 },
          );
        }
      }
      return new Response("not found", { status: 404 });
    };

    // 构造 >= 2,171,187 字节的旧版 MEMORY.md，尾部包含 3 条转换后会展开为 6 个片段的旧记录（- 开头单行 + 两行笔记 + 三项清单）
    const blocks: string[] = [];
    const padBody = "X".repeat(22_000);
    for (let i = 0; i < 99; i += 1) {
      const id = String(i + 1).padStart(8, "0");
      blocks.push(`<!-- 2026-11-24 06:00:${String(i % 60).padStart(2, "0")} [${id}] -->\nFiller entry ${i}: ${padBody}`);
    }
    blocks.push(
      "<!-- 2026-11-24 07:01:00 [ffff0001] -->\n- Large backup fragment one",
      "<!-- 2026-11-24 07:02:00 [ffff0002] -->\nLarge backup multiline two\nLarge backup multiline three",
      "<!-- 2026-11-24 07:03:00 [ffff0003] -->\n- [x] Large checklist four\n- [ ] Large checklist five\n- [ ] Large checklist six",
    );
    const largeLegacy = `${blocks.join("\n\n")}\n`;
    expect(Buffer.byteLength(largeLegacy, "utf8")).toBeGreaterThanOrEqual(2_171_187);

    const hob = makeHob({}, { memory: "local", fetchImpl: fakeFetch as typeof fetch });
    try {
      const memRoot = join(hob.home, "system", "memory");
      mkdirSync(memRoot, { recursive: true });
      writeFileSync(join(memRoot, "MEMORY.md"), largeLegacy);

      // 转换前先导入全部旧条目到 destA（模拟 base 全量导入）
      const legacyParsed = parseLocalMemoryEntries(largeLegacy);
      expect(legacyParsed).toHaveLength(102);
      saveKiokuConnection(hob.home, { baseUrl: destA, apiKey: "kk_2b_a" });
      writeFileSync(
        join(hob.home, "system", "kioku", "migrated-local.json"),
        JSON.stringify(
          {
            version: 1,
            items: legacyParsed.map((e) => ({
              hash: e.hash,
              migratedAt: "2026-11-24T08:00:00.000Z",
              baseUrl: destA,
            })),
          },
          null,
          2,
        ),
      );

      // 触发真实本地转换 -> 生成 >= 2,171,187 字节的 MEMORY.pi-memory.bak 与新格式 MEMORY.md（共 99 + 6 = 105 条）
      const opened = await hob.runtime.pi.open({
        log: logAt(join(hob.home, "large-backup-convert.jsonl")),
        cwd: hob.home,
        model: "hob-faux/faux-1",
        thinking: "off",
        systemPrompt: () => "x",
        tools: [],
        customTools: [],
        memory: "local",
      });
      opened.session.dispose();

      const backupSize = statSync(join(memRoot, "MEMORY.pi-memory.bak")).size;
      expect(backupSize).toBeGreaterThanOrEqual(2_171_187);

      // 超 2 MB 备份完整读取：全部 105 条（含 6 个展开片段）均识别为已导入，0 待导入，0 重复创建
      expect(inspectLocalMemory(hob.home, destA)).toEqual({
        hasEntries: true,
        entryCount: 105,
        migratedCount: 105,
        remainingCount: 0,
      });

      const kiokuAdapter = hob.runtime.memory.get("kioku") as KiokuMemoryAdapter;
      await kiokuAdapter.service!.probe({});
      const res = await kiokuAdapter.service!.importLocalMemoryToKioku();
      expect(res).toEqual({
        total: 105,
        imported: 0,
        skipped: 105,
        failed: 0,
        errors: [],
        localMemory: { hasEntries: true, entryCount: 105, migratedCount: 105, remainingCount: 0 },
      });
      expect(created).toHaveLength(0);

      // 当真的超出读取上限时，必须显式返回 incomplete: true 与原因，绝不静默显示「已全部导入」
      const capped = inspectLocalMemory(hob.home, destA, { maxBytes: 1024 });
      expect(capped.incomplete).toBe(true);
      expect(capped.incompleteReason).toBeTruthy();
    } finally {
      hob.close();
    }
  });

  it("复现 review3 #2c：转换跨越 2 MB 阈值（2,093,247 -> >2,105,249 字节）后新增记录精确到达所有目标，且保留分属不同笔记的相同片段", async () => {
    const destA = "http://127.0.0.1:19034";
    const destB = "http://127.0.0.1:19035";
    const destPartial = "http://127.0.0.1:19036";
    const createdByDest: Record<string, Array<{ title: string; content: string }>> = {
      [destA]: [],
      [destB]: [],
      [destPartial]: [],
    };
    const fakeFetch = async (url: string, init?: RequestInit) => {
      const origin = new URL(url).origin;
      if (url.endsWith("/v1/health")) {
        return new Response(JSON.stringify({ status: "ok", version: "1.1.0", api: 3 }), { status: 200 });
      }
      if (url.endsWith("/v1/whoami")) {
        return new Response(
          JSON.stringify({
            accountName: "Tester",
            key: {
              id: "k-mig-2c",
              name: "Hob",
              prefix: "kk",
              runtimeFamily: "hob",
              envs: [],
              allowedRealms: null,
              focusRealms: null,
              canWrite: true,
              canResolveCredentials: false,
            },
            client: { slug: "hob", name: "Hob", runtimeFamily: "hob" },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v1/mcp")) {
        const rpc = JSON.parse(String(init?.body ?? "{}")) as {
          id: number;
          method: string;
          params?: { name?: string; arguments?: { title?: string; content?: string } };
        };
        if (rpc.method === "tools/call" && rpc.params?.name === "kioku_create") {
          createdByDest[origin]?.push({
            title: String(rpc.params.arguments?.title ?? ""),
            content: String(rpc.params.arguments?.content ?? ""),
          });
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "created" }] } }),
            { status: 200 },
          );
        }
      }
      return new Response("not found", { status: 404 });
    };

    // 构造约 2,093,000 字节（< 2,097,152 字节 2 MiB）的旧版文件，包含大量条目使转换后因 <!-- m:... --> 元数据跨越 2 MiB，
    // 并包含两条不同旧笔记里各自带有的相同片段 "Shared verification step"
    const blocks: string[] = [];
    const sharedFragment = "Shared verification step";
    blocks.push(
      `<!-- 2026-11-24 06:00:00 [aaaa0001] -->\nNote Alpha header\n- ${sharedFragment}`,
      `<!-- 2026-11-24 06:00:01 [aaaa0002] -->\nNote Beta header\n- ${sharedFragment}`,
    );
    // 250 条每条约 8,350 字节 -> 原始总长约 2,093,xxx 字节（< 2,097,152）；转换后每条增加约 75 字节元数据 -> > 2,105,xxx 字节（> 2,097,152）
    const fillerCount = 250;
    const fillerPad = "Y".repeat(8_312);
    for (let i = 0; i < fillerCount; i += 1) {
      const id = String(i + 1).padStart(8, "0");
      blocks.push(`<!-- 2026-11-24 06:01:${String(i % 60).padStart(2, "0")} [${id}] -->\nEntry #${i}: ${fillerPad}`);
    }
    const crossingLegacy = `${blocks.join("\n\n")}\n`;
    const legacyBytes = Buffer.byteLength(crossingLegacy, "utf8");
    expect(legacyBytes).toBeLessThan(2 * 1024 * 1024);
    expect(legacyBytes).toBeGreaterThan(2_085_000);

    const hob = makeHob({}, { memory: "local", fetchImpl: fakeFetch as typeof fetch });
    try {
      const memRoot = join(hob.home, "system", "memory");
      mkdirSync(memRoot, { recursive: true });
      writeFileSync(join(memRoot, "MEMORY.md"), crossingLegacy);

      const legacyParsed = parseLocalMemoryEntries(crossingLegacy);
      expect(legacyParsed).toHaveLength(fillerCount + 2);

      // 模拟转换前：destA 已全量导入所有旧条目；destPartial 导入了除 Note Beta 外的所有旧条目（含 Note Alpha 及其 Shared verification step）
      saveKiokuConnection(hob.home, { baseUrl: destA, apiKey: "kk_2c_a" });
      writeFileSync(
        join(hob.home, "system", "kioku", "migrated-local.json"),
        JSON.stringify(
          {
            version: 1,
            items: [
              ...legacyParsed.map((e) => ({
                hash: e.hash,
                migratedAt: "2026-11-24T08:00:00.000Z",
                baseUrl: destA,
              })),
              ...legacyParsed
                .filter((_, idx) => idx !== 1) // 跳过 Note Beta，保留 Note Alpha 与所有 filler
                .map((e) => ({
                  hash: e.hash,
                  migratedAt: "2026-11-24T08:00:00.000Z",
                  baseUrl: destPartial,
                })),
            ],
          },
          null,
          2,
        ),
      );

      // 触发真实本地转换 -> 体积跨越 2 MiB 上限
      const opened = await hob.runtime.pi.open({
        log: logAt(join(hob.home, "crossing-convert.jsonl")),
        cwd: hob.home,
        model: "hob-faux/faux-1",
        thinking: "off",
        systemPrompt: () => "x",
        tools: [],
        customTools: [],
        memory: "local",
      });
      opened.session.dispose();

      const convertedSize = statSync(join(memRoot, "MEMORY.md")).size;
      expect(convertedSize).toBeGreaterThan(2 * 1024 * 1024);

      // 转换后再写入 2 条新记录到文件尾部（位于 2 MiB 边界之后）：1 条全新内容 + 1 条与旧片段同文本的新笔记
      const postConversionNew = "Post-conversion brand new memory beyond 2MiB limit";
      const currentMem = readFileSync(join(memRoot, "MEMORY.md"), "utf8");
      writeFileSync(
        join(memRoot, "MEMORY.md"),
        `${currentMem.trimEnd()}\n\n## Notes\n- ${postConversionNew} <!-- m:id=mem_newtail00001;c=2026-12-13;basis=user-explicit;status=active -->\n- ${sharedFragment} <!-- m:id=mem_newtail00002;c=2026-12-13;basis=user-explicit;status=active -->\n`,
      );

      // 总条目数：Note Alpha (2) + Note Beta (2) + fillerCount (250) + 新增 (2) = 256
      const totalExpected = fillerCount + 6;
      const kiokuAdapter = hob.runtime.memory.get("kioku") as KiokuMemoryAdapter;

      // 1. 原已全量导入的目标 destA：精确只待导入 2 条 genuinely new 记录（含与旧片段同文本的新笔记）
      expect(inspectLocalMemory(hob.home, destA)).toEqual({
        hasEntries: true,
        entryCount: totalExpected,
        migratedCount: totalExpected - 2,
        remainingCount: 2,
      });
      await kiokuAdapter.service!.probe({});
      const importA = await kiokuAdapter.service!.importLocalMemoryToKioku();
      expect(importA).toMatchObject({ total: totalExpected, imported: 2, skipped: totalExpected - 2, failed: 0 });
      expect(createdByDest[destA]!.map((c) => c.content)).toEqual([postConversionNew, sharedFragment]);
      // 再次导入 destA -> 0 次新建
      const importA2 = await kiokuAdapter.service!.importLocalMemoryToKioku();
      expect(importA2).toMatchObject({ total: totalExpected, imported: 0, skipped: totalExpected, failed: 0 });
      expect(createdByDest[destA]).toHaveLength(2);

      // 2. 部分导入目标 destPartial（Note Alpha 已导入、Note Beta 未导入）：
      // 必须导入 Note Beta 的 2 条（含属于 Note Beta 的 Shared verification step）+ 2 条新增记录，共 4 条
      expect(inspectLocalMemory(hob.home, destPartial)).toEqual({
        hasEntries: true,
        entryCount: totalExpected,
        migratedCount: totalExpected - 4,
        remainingCount: 4,
      });
      saveKiokuConnection(hob.home, { baseUrl: destPartial, apiKey: "kk_2c_p" });
      await kiokuAdapter.service!.probe({});
      const importPartial = await kiokuAdapter.service!.importLocalMemoryToKioku();
      expect(importPartial).toMatchObject({ total: totalExpected, imported: 4, skipped: totalExpected - 4, failed: 0 });
      expect(createdByDest[destPartial]!.map((c) => c.content)).toEqual([
        "Note Beta header",
        sharedFragment,
        postConversionNew,
        sharedFragment,
      ]);
      const importPartial2 = await kiokuAdapter.service!.importLocalMemoryToKioku();
      expect(importPartial2).toMatchObject({ total: totalExpected, imported: 0, skipped: totalExpected, failed: 0 });

      // 3. 全新目标 destB：必须收到全部 totalExpected 条记录（含 3 条属于不同笔记的 Shared verification step 与尾部新记录），且每条恰好一次
      expect(inspectLocalMemory(hob.home, destB)).toEqual({
        hasEntries: true,
        entryCount: totalExpected,
        migratedCount: 0,
        remainingCount: totalExpected,
      });
      saveKiokuConnection(hob.home, { baseUrl: destB, apiKey: "kk_2c_b" });
      await kiokuAdapter.service!.probe({});
      const importB = await kiokuAdapter.service!.importLocalMemoryToKioku();
      expect(importB).toMatchObject({ total: totalExpected, imported: totalExpected, skipped: 0, failed: 0 });
      expect(createdByDest[destB]).toHaveLength(totalExpected);
      expect(createdByDest[destB]!.filter((c) => c.content === sharedFragment)).toHaveLength(3);
      expect(createdByDest[destB]!.filter((c) => c.content === postConversionNew)).toHaveLength(1);
      // 再次导入 destB -> 0 次新建
      const importB2 = await kiokuAdapter.service!.importLocalMemoryToKioku();
      expect(importB2).toMatchObject({ total: totalExpected, imported: 0, skipped: totalExpected, failed: 0 });
      expect(createdByDest[destB]).toHaveLength(totalExpected);
    } finally {
      hob.close();
    }
  });
});

describe("HTTP 接口：fail-closed、409 CAS、部署态拒绝与英文翻译", () => {
  it("PUT /api/memory 校验 fail-closed 与 409；部署态拒绝 PUT /api/memory/kioku 与 device/start；英文界面正确翻译错误", async () => {
    const hob = makeHob({}, { settings: { general: { locale: "en" } } });
    try {
      const { app, cookie } = await signedIn(hob);
      const revision = hob.runtime.settings.get().revision;

      // 未配好 Kioku -> 400 fail-closed（英文翻译）
      const failClosed = await app.request("/api/memory", {
        method: "PUT",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ revision, provider: "kioku" }),
      });
      expect(failClosed.status).toBe(400);
      expect(await failClosed.json()).toEqual({
        error: "Kioku is not set up yet. Sign in with browser authorization or enter its address and API key first.",
      });

      // revision 过期 -> 409
      const stale = await app.request("/api/memory", {
        method: "PUT",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ revision: revision + 99, provider: "off" }),
      });
      expect(stale.status).toBe(409);

      // 部署态环境变量生效时：GET /api/memory 反映 deployed=true，PUT/device/import 均返回 400
      process.env.HOB_KIOKU_URL = "https://deploy.kioku.example";
      process.env.HOB_KIOKU_API_KEY = "kk_env_only";
      const memView = (await (await app.request("/api/memory", { headers: { cookie } })).json()) as MemoryConfig;
      expect(memView.provider).toBe("kioku");
      expect(memView.kioku).toMatchObject({ deployed: true, source: "env", configured: true, keyConfigured: true });

      const putBlocked = await app.request("/api/memory/kioku", {
        method: "PUT",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ baseUrl: "http://127.0.0.1:3000", apiKey: "kk_override" }),
      });
      expect(putBlocked.status).toBe(400);
      expect(await putBlocked.json()).toEqual({
        error: "Kioku is managed by the deployment and cannot be changed here.",
      });

      const deviceBlocked = await app.request("/api/memory/kioku/device/start", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ baseUrl: "http://127.0.0.1:3000" }),
      });
      expect(deviceBlocked.status).toBe(400);

      const importBlocked = await app.request("/api/memory/kioku/import", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({}),
      });
      expect(importBlocked.status).toBe(400);

      // POST /api/memory/kioku-test 失败仍返 200
      const testRes = await app.request("/api/memory/kioku-test", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ baseUrl: "http://public.kioku.example", apiKey: "kk_1" }),
      });
      expect(testRes.status).toBe(200);
      expect(await testRes.json()).toEqual({ ok: false, reason: "insecure_http" });
    } finally {
      hob.close();
    }
  });
});
