// 应用环境变量安全门禁、声明配置与自定义 env 生命周期、日志脱敏、启动门禁、发布拦截与市场更新闭环测试。
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  AppMissingConfigError,
  appConfigSecretKey,
  appCustomEnvSecretKey,
  assertAllowedAppEnvKey,
  buildAppProcessEnv,
  clearAppSchemaCache,
  collectSecretFragments,
  isForbiddenAppEnvKey,
  redactSecrets,
  resolveAppRuntimeEnv,
} from "../src/app-env.ts";
import { existsSync, readFileSync, rmSync, writeFileSync } from "./stored-files.ts";
import { parseAppManifest } from "../src/app-manifest.ts";
import { findAppUpdates, installMarketApp, rollbackMarketApp, updateMarketApp } from "../src/app-market.ts";
import { submitAppRelease } from "../src/app-publish.ts";
import { appTools } from "../src/apps-tools.ts";
import { assistantAppDataDir } from "../src/config.ts";
import { createApp } from "../src/http.ts";
import { readSecrets, writeSecret } from "../src/secrets.ts";
import { makeHob, waitFor, type TestHob } from "./helpers.ts";

const dirs: string[] = [];
const hobs: TestHob[] = [];

function tempDir(prefix = "hob-app-env-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
}

function makeSourceRepo(apps: Record<string, { manifest: Record<string, unknown>; files: Record<string, string> }>): string {
  const repo = tempDir("hob-env-repo-");
  const appIndex = [];
  for (const [id, spec] of Object.entries(apps)) {
    const dir = join(repo, "apps", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "app.json"), JSON.stringify(spec.manifest, null, 2));
    for (const [rel, content] of Object.entries(spec.files)) {
      const target = join(dir, rel);
      mkdirSync(join(target, ".."), { recursive: true });
      writeFileSync(target, content);
    }
    appIndex.push({ id, path: `apps/${id}`, files: ["app.json", ...Object.keys(spec.files)] });
  }
  writeFileSync(join(repo, "index.json"), JSON.stringify({ name: "Test Market", plugins: [], apps: appIndex }, null, 2));
  git(repo, "init", "-q");
  git(repo, "add", ".");
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "init");
  return repo;
}

function updateRepoApp(repo: string, id: string, manifest: Record<string, unknown>, files: Record<string, string>): void {
  const dir = join(repo, "apps", id);
  writeFileSync(join(dir, "app.json"), JSON.stringify(manifest, null, 2));
  for (const [rel, content] of Object.entries(files)) {
    const target = join(dir, rel);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, content);
  }
  const idx = JSON.parse(readFileSync(join(repo, "index.json"), "utf8"));
  const entry = idx.apps.find((a: { id: string }) => a.id === id);
  entry.files = ["app.json", ...Object.keys(files)];
  writeFileSync(join(repo, "index.json"), JSON.stringify(idx, null, 2));
  git(repo, "add", "-A");
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", `update ${id}`);
}

async function loginCookie(app: ReturnType<typeof createApp>): Promise<string> {
  const res = await app.request("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "test" }),
  });
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie")!.split(";")[0]!;
}

const HTTP_ENV_DUMP_SERVER = `
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
const dataDir = process.env.HOB_APP_DATA;
mkdirSync(dataDir, { recursive: true });
writeFileSync(join(dataDir, "runtime-env.json"), JSON.stringify({
  PORT: process.env.PORT,
  HOB_APP_DATA: process.env.HOB_APP_DATA,
  NODE_OPTIONS: process.env.NODE_OPTIONS,
  PATH: process.env.PATH,
  API_URL: process.env.API_URL,
  API_SECRET: process.env.API_SECRET,
  CUSTOM_PLAIN: process.env.CUSTOM_PLAIN,
  CUSTOM_SECRET: process.env.CUSTOM_SECRET,
  CUSTOM_NUM_STR: process.env.CUSTOM_NUM_STR,
  TZ: process.env.TZ,
  NODE_ENV: process.env.NODE_ENV,
  EXTRA_KEY: process.env.EXTRA_KEY,
  NEW_REQUIRED: process.env.NEW_REQUIRED,
  OLD_SECRET: process.env.OLD_SECRET,
}, null, 2));
console.log("boot plain=" + (process.env.CUSTOM_PLAIN ?? "") + " secret=" + (process.env.CUSTOM_SECRET ?? "") + " decl=" + (process.env.API_SECRET ?? ""));
createServer((_req, res) => res.end("ok")).listen(Number(process.env.PORT), "127.0.0.1");
`;

afterEach(async () => {
  clearAppSchemaCache();
  for (const h of hobs.splice(0)) {
    await h.runtime.apps.close();
    h.close();
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("app-env security gates and forbidden keys", () => {
  const FORBIDDEN_CASES = [
    "PORT",
    "port",
    "Port",
    "HOB_HOME",
    "hob_tools_token",
    "HOB_APP_DATA",
    "PI_MODEL",
    "pi_agent",
    "NODE_OPTIONS",
    "node_options",
    "PATH",
    "Path",
    "LD_PRELOAD",
    "ld_library_path",
    "DYLD_INSERT_LIBRARIES",
    "dyld_framework_path",
    "BASH_ENV",
    "bash_func_evil",
    "ENV",
    "SHELL",
    "HOME",
    "TMPDIR",
    "XDG_CONFIG_HOME",
    "PYTHONSTARTUP",
    "PYTHONBREAKPOINT",
    "PYTHONPATH",
    "python_custom_flag",
    "JAVA_TOOL_OPTIONS",
    "npm_config_registry",
    "NPM_CONFIG_SCRIPT_SHELL",
    "GIT_SSH_COMMAND",
    "GIT_CONFIG_PARAMETERS",
    "git_exec_path",
    "LESSOPEN",
    "PAGER",
    "EDITOR",
    "VISUAL",
    "PERL5OPT",
    "PERL5DB",
    "perl5lib",
    "RUBYOPT",
    "LUA_INIT",
    "LUA_INIT_5_4",
    "HTTP_PROXY",
    "http_proxy",
    "HTTPS_PROXY",
    "https_proxy",
    "ALL_PROXY",
    "all_proxy",
    "NO_PROXY",
    "no_proxy",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
    "ssl_cert_dir",
  ];

  it("blocks all forbidden env keys case-insensitively in validator and parseAppManifest, while allowing normal business keys", () => {
    for (const key of FORBIDDEN_CASES) {
      expect(isForbiddenAppEnvKey(key), `${key} should be forbidden`).toBe(true);
      expect(() => assertAllowedAppEnvKey(key)).toThrow(/系统保留|受保护/);
      expect(() =>
        parseAppManifest({
          id: "test-app",
          version: "1.0.0",
          name: "Test",
          description: "Desc",
          run: "node index.js",
          web: true,
          autostart: true,
          license: "MIT",
          config: { [key]: { type: "string" } },
        }),
      ).toThrow(/系统保留|受保护/);
    }

    // 刻意放行的常见业务变量
    for (const okKey of ["NODE_ENV", "TZ", "DEBUG", "LOG_LEVEL", "API_TOKEN", "PORT_TITLE"]) {
      expect(isForbiddenAppEnvKey(okKey), `${okKey} should be allowed`).toBe(false);
      expect(() => assertAllowedAppEnvKey(okKey)).not.toThrow();
    }

    // 忽略大小写重复的声明键也拒绝
    expect(() =>
      parseAppManifest({
        id: "dup-app",
        version: "1.0.0",
        name: "Test",
        description: "Desc",
        run: "node index.js",
        web: true,
        autostart: true,
        license: "MIT",
        config: {
          API_KEY: { type: "string" },
          api_key: { type: "string" },
        },
      }),
    ).toThrow(/重复/);
  });

  it("filters polluted disk records in resolveAppRuntimeEnv and protects NODE_OPTIONS in buildAppProcessEnv", async () => {
    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    const { runtime } = hob;

    const appDir = join(hob.home, "assistants", "hob", "work", "polluted-app");
    mkdirSync(appDir, { recursive: true });
    writeFileSync(join(appDir, "server.mjs"), HTTP_ENV_DUMP_SERVER);

    // 模拟磁盘上被手工污染的 apps.json 与 secrets.json
    writeSecret(hob.home, "app:polluted:env:LD_PRELOAD", "/evil/lib.so");
    writeSecret(hob.home, "app:polluted:env:node_options", "--require /evil.js");
    writeSecret(hob.home, "app:polluted:env:CUSTOM_SECRET", "00123456");

    const rec = {
      id: "polluted",
      name: "Polluted",
      summary: "test",
      assistantId: "hob",
      dir: appDir,
      command: "node server.mjs",
      web: true,
      access: "private" as const,
      running: false,
      status: "stopped" as const,
      since: new Date().toISOString(),
      autostart: true,
      env: {
        PORT: "9999",
        Path: "/evil/bin",
        HOB_TOOLS_TOKEN: "forged-token",
        NODE_OPTIONS: "--require /evil-plain.js",
        TZ: "Asia/Shanghai",
        NODE_ENV: "production",
      },
      createdAt: new Date().toISOString(),
    };

    const resolved = resolveAppRuntimeEnv(hob.home, rec);
    expect(resolved.env.PORT).toBeUndefined();
    expect(resolved.env.Path).toBeUndefined();
    expect(resolved.env.HOB_TOOLS_TOKEN).toBeUndefined();
    expect(resolved.env.NODE_OPTIONS).toBeUndefined();
    expect(resolved.env.node_options).toBeUndefined();
    expect(resolved.env.LD_PRELOAD).toBeUndefined();
    expect(resolved.env.TZ).toBe("Asia/Shanghai");
    expect(resolved.env.NODE_ENV).toBe("production");
    expect(resolved.env.CUSTOM_SECRET).toBe("00123456"); // 保留原始字符串前导零

    await runtime.scriptTools.start();
    const dataDir = assistantAppDataDir(hob.home, "hob", "polluted");
    const builtRun = buildAppProcessEnv(runtime, rec, { mode: "run", dataDir, port: 43210, toolsToken: "real-tok" });
    expect(builtRun.env.PORT).toBe("43210");
    expect(builtRun.env.HOB_APP_DATA).toBe(dataDir);
    expect(builtRun.env.HOB_TOOLS_TOKEN).toBe("real-tok");
    expect(builtRun.env.NODE_OPTIONS).toContain("script-tools-preload.mjs");
    expect(builtRun.env.NODE_OPTIONS).not.toContain("/evil");
    expect(builtRun.env.LD_PRELOAD).toBeUndefined();

    // setup 模式不注入 PORT 和 HOB_TOOLS_*
    const builtSetup = buildAppProcessEnv(runtime, rec, { mode: "setup", dataDir });
    expect(builtSetup.env.PORT).toBeUndefined();
    expect(builtSetup.env.HOB_TOOLS_TOKEN).toBeUndefined();
    expect(builtSetup.env.HOB_TOOLS_URL).toBeUndefined();
    expect(builtSetup.env.HOB_APP_DATA).toBe(dataDir);
    expect(builtSetup.env.TZ).toBe("Asia/Shanghai");
  });
});

describe("GET/PUT /api/apps/:id/config, secret isolation, conflict detection, and redaction", () => {
  it("manages declared & custom env, keeps secrets out of API/apps.json/logs, and cleans all app:<id>:* on delete", async () => {
    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    const { runtime } = hob;
    const httpApp = createApp(runtime, { home: hob.home });
    const cookie = await loginCookie(httpApp);

    const appDir = join(hob.home, "assistants", "hob", "work", "cfg-demo");
    mkdirSync(appDir, { recursive: true });
    writeFileSync(join(appDir, "server.mjs"), HTTP_ENV_DUMP_SERVER);
    writeFileSync(
      join(appDir, "app.json"),
      JSON.stringify({
        id: "cfg-demo",
        version: "1.0.0",
        name: "Config Demo",
        description: "Demo",
        run: "node server.mjs",
        web: true,
        autostart: true,
        license: "MIT",
        config: {
          API_URL: { type: "string", title: "API 地址", required: true },
          API_SECRET: { type: "string", title: "API 密钥", required: true, sensitive: true },
          RETRY: { type: "number", default: 2, min: 0, max: 10 },
        },
      }),
    );

    const tools = appTools(runtime, "hob", undefined, join(hob.home, "assistants", "hob", "work"));
    const startTool = tools.find((t) => t.name === "start_app")!;
    const showTool = tools.find((t) => t.name === "show_app")!;

    // 1. start_app 缺必填项：登记为 stopped 并引导用配置工具或在应用页补填（去桌面偏向「右侧」措辞）
    const startRes = await startTool.execute("c1", {
      name: "Config Demo",
      summary: "Demo",
      dir: "cfg-demo",
      command: "node server.mjs",
      web: true,
    });
    expect(startRes.isError).toBe(true);
    const startText = startRes.content.map((p: { text?: string }) => p.text ?? "").join("\n");
    expect(startText).toContain("已登记但暂未启动");
    expect(startText).toContain("API_URL");
    expect(startText).toContain("API_SECRET");
    expect(startText).toContain("update_app_env");
    expect(startText).toContain("request_app_secrets");
    expect(startText).toContain("不要让用户在对话中发送密钥");
    expect(startText).not.toContain("右侧");

    const rec = runtime.apps.list("hob")[0]!;
    expect(rec.status).toBe("stopped");
    expect(rec.running).toBe(false);
    expect(rec.itemId).toBeTruthy(); // 首次创建照常落对话卡片
    expect(runtime.apps.summary(rec).missingConfig).toEqual(["API_URL", "API_SECRET"]);

    // show_app 列出轻摘要与缺项键名，去「右侧」措辞且绝不含任何值
    const showRes = await showTool.execute("c2", { app: rec.id });
    const showText = showRes.content.map((p: { text?: string }) => p.text ?? "").join("\n");
    expect(showText).toContain("缺少必填配置：API_URL、API_SECRET");
    expect(showText).toContain("show_app_env");
    expect(showText).not.toContain("右侧");

    // POST /start 在缺必填时返回 400 + missing（去「右侧」措辞）
    const blockedStart = await httpApp.request(`/api/apps/${rec.id}/start`, { method: "POST", headers: { cookie } });
    expect(blockedStart.status).toBe(400);
    const blockedBody = (await blockedStart.json()) as { error: string; missing: string[] };
    expect(blockedBody.missing).toEqual(["API_URL", "API_SECRET"]);
    expect(blockedBody.error).toContain("请在「环境变量」中补齐后启动");
    expect(blockedBody.error).not.toContain("右侧");

    // GET /config 返回结构化视图
    const get1 = await httpApp.request(`/api/apps/${rec.id}/config`, { headers: { cookie } });
    expect(get1.status).toBe(200);
    const view1 = (await get1.json()) as { fields: { key: string; configured?: boolean; value?: unknown }[]; missing: string[]; customEnv: unknown[] };
    expect(view1.missing).toEqual(["API_URL", "API_SECRET"]);
    expect(view1.fields.find((f) => f.key === "API_SECRET")?.configured).toBe(false);

    // PUT /config 禁止系统保留变量与与声明配置重名的自定义项
    const badForbidden = await httpApp.request(`/api/apps/${rec.id}/config`, {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        config: { API_URL: "https://api.example.test", API_SECRET: "decl-secret-9999" },
        customEnv: [{ key: "node_options", value: "--require /x.js" }],
      }),
    });
    expect(badForbidden.status).toBe(400);

    const badConflict = await httpApp.request(`/api/apps/${rec.id}/config`, {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        config: { API_URL: "https://api.example.test", API_SECRET: "decl-secret-9999" },
        customEnv: [{ key: "api_url", value: "override" }],
      }),
    });
    expect(badConflict.status).toBe(400);

    // 正常保存（未运行时只保存不启动）
    const save1 = await httpApp.request(`/api/apps/${rec.id}/config`, {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        config: { API_URL: "https://api.example.test", API_SECRET: "decl-secret-9999" },
        customEnv: [
          { key: "CUSTOM_PLAIN", sensitive: false, value: "hello-world" },
          { key: "CUSTOM_SECRET", sensitive: true, value: "cust-secret-8888" },
          { key: "CUSTOM_NUM_STR", sensitive: true, value: "00123" },
        ],
      }),
    });
    expect(save1.status).toBe(200);
    const save1Body = (await save1.json()) as { app: { status: string; missingConfig?: string[] }; config: { fields: { key: string; value?: unknown; configured?: boolean }[]; customEnv: { key: string; sensitive: boolean; value?: string; configured?: boolean }[] }; restarted: boolean };
    expect(save1Body.restarted).toBe(false);
    expect(save1Body.app.status).toBe("stopped");
    expect(save1Body.app.missingConfig).toBeUndefined();

    // 绝不泄露敏感明文到 API 响应或 apps.json
    const save1Json = JSON.stringify(save1Body);
    expect(save1Json).not.toContain("decl-secret-9999");
    expect(save1Json).not.toContain("cust-secret-8888");
    expect(save1Json).not.toContain("00123");
    const appsDisk = readFileSync(join(hob.home, "assistants", "hob", "apps.json"), "utf8");
    expect(appsDisk).not.toContain("decl-secret-9999");
    expect(appsDisk).not.toContain("cust-secret-8888");
    expect(appsDisk).not.toContain("00123");

    // secrets.json 中保存了声明密钥（JSON 序列化）与自定义密钥（原样字符串）
    const secrets = readSecrets(hob.home);
    expect(secrets[`app:${rec.id}:config:API_SECRET`]).toBe(JSON.stringify("decl-secret-9999"));
    expect(secrets[`app:${rec.id}:env:CUSTOM_SECRET`]).toBe("cust-secret-8888");
    expect(secrets[`app:${rec.id}:env:CUSTOM_NUM_STR`]).toBe("00123");

    // 补齐后启动成功，验证进程拿到全部变量且日志完全脱敏
    const okStart = await httpApp.request(`/api/apps/${rec.id}/start`, { method: "POST", headers: { cookie } });
    expect(okStart.status).toBe(200);
    const dumpPath = join(assistantAppDataDir(hob.home, "hob", rec.id), "runtime-env.json");
    await waitFor(() => existsSync(dumpPath), 10_000);
    const dumped = JSON.parse(readFileSync(dumpPath, "utf8")) as Record<string, string>;
    expect(dumped.API_URL).toBe("https://api.example.test");
    expect(dumped.API_SECRET).toBe("decl-secret-9999");
    expect(dumped.CUSTOM_PLAIN).toBe("hello-world");
    expect(dumped.CUSTOM_SECRET).toBe("cust-secret-8888");
    expect(dumped.CUSTOM_NUM_STR).toBe("00123");

    await waitFor(() => runtime.apps.logs(rec.id).some((l) => l.text.includes("boot plain=")), 5_000);
    const allLogs = runtime.apps.logs(rec.id).map((l) => l.text).join("\n");
    expect(allLogs).toContain("boot plain=hello-world");
    expect(allLogs).toContain("[已隐藏]");
    expect(allLogs).not.toContain("decl-secret-9999");
    expect(allLogs).not.toContain("cust-secret-8888");

    // 运行中保存：留空敏感项不覆盖原密钥；普通项升级敏感项；阻止已有敏感项直接转明文
    const rejectDowngrade = await httpApp.request(`/api/apps/${rec.id}/config`, {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        customEnv: [
          { key: "CUSTOM_PLAIN", sensitive: false, value: "hello-world" },
          { key: "CUSTOM_SECRET", sensitive: false },
          { key: "CUSTOM_NUM_STR", sensitive: true },
        ],
      }),
    });
    expect(rejectDowngrade.status).toBe(400);

    // 升级 CUSTOM_PLAIN 为敏感项（省略 value 迁移原值）+ 改 API_URL，自动重启并 waitReady
    const saveRunning = await httpApp.request(`/api/apps/${rec.id}/config`, {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        config: { API_URL: "https://v2.example.test" },
        customEnv: [
          { key: "CUSTOM_PLAIN", sensitive: true },
          { key: "CUSTOM_SECRET", sensitive: true },
          { key: "CUSTOM_NUM_STR", sensitive: true },
        ],
      }),
    });
    expect(saveRunning.status).toBe(200);
    const saveRunningBody = (await saveRunning.json()) as { restarted: boolean; restartError?: string };
    expect(saveRunningBody.restarted).toBe(true);
    expect(saveRunningBody.restartError).toBeUndefined();

    // 验证迁移后的 CUSTOM_PLAIN 已从 apps.json 移进 secrets.json，且 API_SECRET 未被覆盖
    const secretsAfter = readSecrets(hob.home);
    expect(secretsAfter[`app:${rec.id}:env:CUSTOM_PLAIN`]).toBe("hello-world");
    expect(secretsAfter[`app:${rec.id}:config:API_SECRET`]).toBe(JSON.stringify("decl-secret-9999"));
    expect(runtime.apps.get(rec.id)?.env).toBeUndefined();

    // 外部修改 app.json 新增与已有自定义变量同名的配置项 + 新必填项
    writeFileSync(
      join(appDir, "app.json"),
      JSON.stringify({
        id: "cfg-demo",
        version: "1.0.0",
        name: "Config Demo",
        description: "Demo",
        run: "node server.mjs",
        web: true,
        autostart: true,
        license: "MIT",
        config: {
          API_URL: { type: "string", required: true },
          API_SECRET: { type: "string", required: true, sensitive: true },
          CUSTOM_SECRET: { type: "string", default: "from-declared" },
          NEW_REQUIRED: { type: "string", required: true },
        },
      }),
    );
    clearAppSchemaCache();

    // /restart 先校验缺必填项：返回 400 且不误杀正在运行的进程
    expect(runtime.apps.alive(rec.id)).toBe(true);
    const blockedRestart = await httpApp.request(`/api/apps/${rec.id}/restart`, { method: "POST", headers: { cookie } });
    expect(blockedRestart.status).toBe(400);
    expect(runtime.apps.alive(rec.id)).toBe(true);

    // GET /config 暴露 conflictWithConfig，且运行时以声明配置为准
    const conflictView = (await (await httpApp.request(`/api/apps/${rec.id}/config`, { headers: { cookie } })).json()) as {
      customEnv: { key: string; conflictWithConfig?: boolean }[];
      missing: string[];
    };
    expect(conflictView.missing).toEqual(["NEW_REQUIRED"]);
    expect(conflictView.customEnv.find((item) => item.key === "CUSTOM_SECRET")?.conflictWithConfig).toBe(true);
    expect(runtime.apps.configEnvironment(runtime.apps.get(rec.id)!).env.CUSTOM_SECRET).toBe("from-declared");

    // 删除应用后清理 app:<id>:* 全前缀密钥（声明 + 自定义全部清干净）
    const delRes = await httpApp.request(`/api/apps/${rec.id}`, { method: "DELETE", headers: { cookie } });
    expect(delRes.status).toBe(200);
    const leftover = Object.keys(readSecrets(hob.home)).filter((k) => k.startsWith(`app:${rec.id}:`));
    expect(leftover).toEqual([]);
  });

  it("handles multiline PEM redaction longest-first, skips short <4 secrets, and preserves saved config on waitReady failure", async () => {
    const pem = [
      "-----BEGIN PRIVATE KEY-----",
      "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj",
      "short",
      "-----END PRIVATE KEY-----",
    ].join("\n");
    const fragments = collectSecretFragments(["1", "ab", "abc", "abcd", pem]);
    expect(fragments).not.toContain("1");
    expect(fragments).not.toContain("abc");
    expect(fragments).toContain("abcd");
    expect(fragments).toContain("MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj");
    expect(redactSecrets("status=123 code=abc key=MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj tail=abcd", fragments))
      .toBe("status=123 code=abc key=[已隐藏] tail=[已隐藏]");

    // 运行中保存后若新进程起不来（未监听端口），返回 200 + restartError 且保留已保存配置
    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    const { runtime } = hob;
    runtime.apps.timing.readyMs = 600;
    const httpApp = createApp(runtime, { home: hob.home });
    const cookie = await loginCookie(httpApp);

    const appDir = join(hob.home, "assistants", "hob", "work", "fail-restart");
    mkdirSync(appDir, { recursive: true });
    writeFileSync(
      join(appDir, "server.mjs"),
      `import { createServer } from "node:http";
const breakMe = process.env.BREAK_ME;
if (breakMe === "yes") {
  console.error("broken with token=" + process.env.SECRET_X);
  process.exit(1);
}
createServer((_req, res) => res.end("ok")).listen(Number(process.env.PORT), "127.0.0.1");
`,
    );
    const rec = {
      id: "fail-restart",
      name: "Fail Restart",
      summary: "test",
      assistantId: "hob",
      dir: appDir,
      command: "node server.mjs",
      web: true,
      access: "private" as const,
      running: false,
      status: "stopped" as const,
      since: new Date().toISOString(),
      autostart: true,
      createdAt: new Date().toISOString(),
    };
    runtime.apps.save(rec);
    const child = await runtime.apps.run(rec);
    expect(await runtime.apps.waitReady(rec.id, child!)).toBe(true);

    const res = await httpApp.request(`/api/apps/${rec.id}/config`, {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        customEnv: [
          { key: "BREAK_ME", sensitive: false, value: "yes" },
          { key: "SECRET_X", sensitive: true, value: "super-secret-7777" },
        ],
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { restarted: boolean; restartError?: string; config: { customEnv: { key: string }[] } };
    expect(body.restarted).toBe(false);
    expect(body.restartError).toBeTruthy();
    expect(body.restartError).not.toContain("super-secret-7777");
    // 配置已落盘不回滚
    expect(runtime.apps.get(rec.id)?.env?.BREAK_ME).toBe("yes");
    expect(readSecrets(hob.home)[`app:${rec.id}:env:SECRET_X`]).toBe("super-secret-7777");
  });

  it("skips autostart on resume() without spawning or crashing when required config is missing, and blocks corrupted app.json cleanly", async () => {
    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    const { runtime } = hob;

    const appDir = join(hob.home, "assistants", "hob", "work", "resume-gate");
    mkdirSync(appDir, { recursive: true });
    writeFileSync(join(appDir, "server.mjs"), "console.log('should not run');");
    writeFileSync(
      join(appDir, "app.json"),
      JSON.stringify({
        id: "resume-gate",
        version: "1.0.0",
        name: "Resume Gate",
        description: "Test",
        run: "node server.mjs",
        web: false,
        autostart: true,
        license: "MIT",
        config: { MUST_HAVE: { type: "string", required: true } },
      }),
    );

    const rec = {
      id: "resume-gate",
      name: "Resume Gate",
      summary: "test",
      assistantId: "hob",
      dir: appDir,
      command: "node server.mjs",
      web: false,
      access: "private" as const,
      running: true,
      status: "running" as const,
      since: new Date().toISOString(),
      autostart: true,
      createdAt: new Date().toISOString(),
    };
    runtime.apps.save(rec);
    await runtime.apps.resume();

    expect(runtime.apps.alive(rec.id)).toBe(false);
    expect(runtime.apps.get(rec.id)?.status).toBe("stopped");
    expect(runtime.apps.get(rec.id)?.running).toBe(false);
    expect(runtime.apps.logs(rec.id).some((l) => l.err && l.text.includes("MUST_HAVE"))).toBe(true);

    // 损坏的 app.json 不阻断摘要和自定义 env
    writeFileSync(join(appDir, "app.json"), "{ invalid json");
    clearAppSchemaCache();
    const view = runtime.apps.configView(runtime.apps.get(rec.id)!);
    expect(view.schemaError).toBeTruthy();
    expect(view.fields).toEqual([]);
    const saved = await runtime.apps.saveConfig(runtime.apps.get(rec.id)!, {
      customEnv: [{ key: "SAFE_KEY", sensitive: false, value: "ok" }],
    });
    expect(saved.config.customEnv).toEqual([{ key: "SAFE_KEY", sensitive: false, value: "ok" }]);
  });
});

describe("market updates missingConfig, custom env preservation, obsolete secret cleanup, rollback, and publish secret scan", () => {
  it("detects missingConfig on update, preserves custom env across update/rollback, cleans obsolete secrets on upgrade and restores on failure", async () => {
    const setupV1 = `node -e "const fs=require('fs'),p=require('path'); fs.writeFileSync(p.join(process.env.HOB_APP_DATA,'setup-v1.json'), JSON.stringify({OLD_SECRET:process.env.OLD_SECRET,CUSTOM_PLAIN:process.env.CUSTOM_PLAIN,CUSTOM_SECRET:process.env.CUSTOM_SECRET}))"`;
    const setupV2 = `node -e "const fs=require('fs'),p=require('path'); console.log('setup-v2 secret='+process.env.CUSTOM_SECRET+' new='+process.env.NEW_REQUIRED); fs.writeFileSync(p.join(process.env.HOB_APP_DATA,'setup-v2.json'), JSON.stringify({OLD_SECRET:process.env.OLD_SECRET,NEW_REQUIRED:process.env.NEW_REQUIRED,CUSTOM_PLAIN:process.env.CUSTOM_PLAIN,CUSTOM_SECRET:process.env.CUSTOM_SECRET}))"`;

    const repo = makeSourceRepo({
      "upd-app": {
        manifest: {
          id: "upd-app",
          version: "1.0.0",
          name: "Upd App",
          description: "v1",
          run: "node server.mjs",
          setup: setupV1,
          web: true,
          autostart: true,
          license: "MIT",
          config: {
            API_URL: { type: "string", required: true },
            OLD_SECRET: { type: "string", required: true, sensitive: true },
          },
        },
        files: { "server.mjs": HTTP_ENV_DUMP_SERVER },
      },
    });

    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    const { runtime } = hob;
    (runtime.plugins.store.sources as unknown as { officialUrl: string }).officialUrl = pathToFileURL(repo).href;
    await runtime.plugins.store.sources.open();
    await runtime.plugins.store.sources.refresh("official");

    const installed = await installMarketApp(runtime, {
      appId: "upd-app",
      assistantId: "hob",
      values: { API_URL: "https://v1.test", OLD_SECRET: "old-secret-1111" },
    });
    expect(installed.error).toBeUndefined();
    const rec = runtime.apps.get(installed.app.id)!;

    // 添加自定义 env（明文 + 敏感）
    await runtime.apps.saveConfig(rec, {
      customEnv: [
        { key: "CUSTOM_PLAIN", sensitive: false, value: "keep-me" },
        { key: "CUSTOM_SECRET", sensitive: true, value: "custom-keep-2222" },
      ],
    });

    // 发布 v2.0.0：删掉 OLD_SECRET，新增必填敏感 NEW_REQUIRED，但先故意让新版本启动失败验证回滚恢复旧密钥
    updateRepoApp(
      repo,
      "upd-app",
      {
        id: "upd-app",
        version: "2.0.0",
        name: "Upd App",
        description: "v2 broken",
        run: "node server.mjs",
        setup: setupV2,
        web: true,
        autostart: true,
        license: "MIT",
        config: {
          API_URL: { type: "string", required: true },
          NEW_REQUIRED: { type: "string", required: true, sensitive: true },
        },
      },
      { "server.mjs": "process.exit(1);" },
    );
    await runtime.plugins.store.sources.refresh("official");

    const updates = findAppUpdates(runtime.apps, runtime.plugins.store.sources);
    expect(updates).toHaveLength(1);
    expect(Object.keys(updates[0]!.missingConfig ?? {})).toEqual(["NEW_REQUIRED"]);
    expect(updates[0]!.missingConfig?.NEW_REQUIRED?.sensitive).toBe(true);

    // 升级失败：自动切回 1.0.0，OLD_SECRET 必须恢复，自定义 env 保留，且 setup 日志脱敏
    await expect(
      updateMarketApp(runtime, rec.id, { values: { NEW_REQUIRED: "new-secret-3333" } }),
    ).rejects.toThrow(/切回 1\.0\.0/);

    const secretsAfterFail = readSecrets(hob.home);
    expect(secretsAfterFail[`app:${rec.id}:config:OLD_SECRET`]).toBe(JSON.stringify("old-secret-1111"));
    expect(secretsAfterFail[`app:${rec.id}:config:NEW_REQUIRED`]).toBeUndefined();
    expect(secretsAfterFail[`app:${rec.id}:env:CUSTOM_SECRET`]).toBe("custom-keep-2222");
    expect(runtime.apps.get(rec.id)?.env?.CUSTOM_PLAIN).toBe("keep-me");
    const setupV2Dump = JSON.parse(readFileSync(join(assistantAppDataDir(hob.home, "hob", rec.id), "setup-v2.json"), "utf8"));
    expect(setupV2Dump.NEW_REQUIRED).toBe("new-secret-3333");
    expect(setupV2Dump.OLD_SECRET).toBeUndefined();
    expect(setupV2Dump.CUSTOM_PLAIN).toBe("keep-me");
    expect(setupV2Dump.CUSTOM_SECRET).toBe("custom-keep-2222");
    const logDump = runtime.apps.logs(rec.id).map((l) => l.text).join("\n");
    expect(logDump).not.toContain("custom-keep-2222");
    expect(logDump).not.toContain("new-secret-3333");

    // 修复 v2.1.0 并升级成功：废弃的 OLD_SECRET 被清理，自定义 env 保留
    updateRepoApp(
      repo,
      "upd-app",
      {
        id: "upd-app",
        version: "2.1.0",
        name: "Upd App",
        description: "v2 ok",
        run: "node server.mjs",
        setup: setupV2,
        web: true,
        autostart: true,
        license: "MIT",
        config: {
          API_URL: { type: "string", required: true },
          NEW_REQUIRED: { type: "string", required: true, sensitive: true },
        },
      },
      { "server.mjs": HTTP_ENV_DUMP_SERVER },
    );
    await runtime.plugins.store.sources.refresh("official");

    const upgraded = await updateMarketApp(runtime, rec.id, { values: { NEW_REQUIRED: "new-secret-4444" } });
    expect(upgraded.app.source?.version).toBe("2.1.0");
    const secretsAfterOk = readSecrets(hob.home);
    expect(secretsAfterOk[`app:${rec.id}:config:OLD_SECRET`]).toBeUndefined();
    expect(secretsAfterOk[`app:${rec.id}:config:NEW_REQUIRED`]).toBe(JSON.stringify("new-secret-4444"));
    expect(secretsAfterOk[`app:${rec.id}:env:CUSTOM_SECRET`]).toBe("custom-keep-2222");
    expect(runtime.apps.get(rec.id)?.env?.CUSTOM_PLAIN).toBe("keep-me");

    // 手动回滚到 1.0.0：因 OLD_SECRET 已在 2.1.0 清理，回滚应安全停在 stopped 而不崩溃，自定义 env 仍保留
    const rolled = await rollbackMarketApp(runtime, rec.id);
    expect(rolled.app.source?.version).toBe("1.0.0");
    expect(rolled.app.status).toBe("stopped");
    expect(rolled.app.missingConfig).toEqual(["OLD_SECRET"]);
    expect(runtime.apps.get(rec.id)?.env?.CUSTOM_PLAIN).toBe("keep-me");
    expect(readSecrets(hob.home)[`app:${rec.id}:env:CUSTOM_SECRET`]).toBe("custom-keep-2222");
  });

  it("blocks submitAppRelease when source code hardcodes an app's configured custom secret without echoing plaintext", async () => {
    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    const { runtime } = hob;

    // 模拟已连接的 GitHub 插件，跳过 GitHub 登录前置检查直达文件扫描阶段
    const fakePluginStore = runtime.plugins.store;
    const origList = fakePluginStore.list.bind(fakePluginStore);
    fakePluginStore.list = () => [
      ...origList(),
      { id: "github", version: "1.0.0", source: "official", enabled: true, tools: {}, config: {} } as never,
    ];
    runtime.plugins.states = (() => [{ name: "github", status: "connected", tools: [] }]) as never;
    runtime.plugins.loginView = (() => undefined) as never;

    const appDir = join(hob.home, "assistants", "hob", "work", "leak-app");
    mkdirSync(appDir, { recursive: true });
    const secretVal = "my-nontrivial-app-secret-value";
    writeFileSync(
      join(appDir, "app.json"),
      JSON.stringify({
        id: "leak-app",
        version: "1.0.0",
        name: "Leak App",
        description: "Test",
        run: "node index.js",
        web: false,
        autostart: false,
        license: "MIT",
      }),
    );
    // 非标准格式明文（不命中通用正则 sk-*/ghp_*），只会被「已配置的应用敏感值」字面量扫描拦截
    writeFileSync(join(appDir, "index.js"), `console.log("${secretVal}");\n`);

    const rec = {
      id: "leak-app",
      name: "Leak App",
      summary: "Test",
      assistantId: "hob",
      dir: appDir,
      command: "node index.js",
      web: false,
      access: "private" as const,
      running: false,
      status: "stopped" as const,
      since: new Date().toISOString(),
      autostart: false,
      createdAt: new Date().toISOString(),
    };
    runtime.apps.save(rec);
    await runtime.apps.saveConfig(rec, {
      customEnv: [{ key: "INTERNAL_SIGNING_KEY", sensitive: true, value: secretVal }],
    });

    const jobId = "t-pub-leak";
    runtime.store.saveJob({
      id: jobId,
      assistantId: "hob",
      title: "发布应用",
      instruction: "发布",
      status: "running",
      createdAt: new Date().toISOString(),
      stats: { reads: 0, commands: 0, edits: 0 },
      activity: [],
      appPublish: {
        appId: rec.id,
        sourceId: "official",
        sourceName: "Hob 官方",
        sourceUrl: "https://github.com/FFatTiger/hob-plugins",
      },
    });

    const result = await submitAppRelease(runtime, jobId);
    expect(result.ok).toBe(false);
    expect(result.text).toContain("已配置的应用敏感值");
    expect(result.text).toContain("index.js:1");
    expect(result.text).not.toContain(secretVal);
  });

  it("stops crash auto-restart timer when app.json gains a required key and rejects NUL / >64KB values", async () => {
    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    const { runtime } = hob;
    runtime.apps.timing.restartDelaysMs = [120, 120, 120];
    const httpApp = createApp(runtime, { home: hob.home });
    const cookie = await loginCookie(httpApp);

    const appDir = join(hob.home, "assistants", "hob", "work", "retry-gate");
    mkdirSync(appDir, { recursive: true });
    writeFileSync(join(appDir, "server.mjs"), "setTimeout(() => process.exit(1), 40);");
    const rec = {
      id: "retry-gate",
      name: "Retry Gate",
      summary: "test",
      assistantId: "hob",
      dir: appDir,
      command: "node server.mjs",
      web: false,
      access: "private" as const,
      running: false,
      status: "stopped" as const,
      since: new Date().toISOString(),
      autostart: true,
      createdAt: new Date().toISOString(),
    };
    runtime.apps.save(rec);

    // 校验 NUL 字符与 >64KB 拦截
    const nulRes = await httpApp.request(`/api/apps/${rec.id}/config`, {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ customEnv: [{ key: "BAD_NUL", value: "abc\0def" }] }),
    });
    expect(nulRes.status).toBe(400);

    const bigRes = await httpApp.request(`/api/apps/${rec.id}/config`, {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ customEnv: [{ key: "TOO_BIG", value: "x".repeat(64 * 1024 + 1) }] }),
    });
    expect(bigRes.status).toBe(400);

    // 启动后在重试等待期间往 app.json 新增必填配置，重试定时器应安全停在 stopped
    await runtime.apps.run(rec);
    writeFileSync(
      join(appDir, "app.json"),
      JSON.stringify({
        id: "retry-gate",
        version: "1.0.0",
        name: "Retry Gate",
        description: "Test",
        run: "node server.mjs",
        web: false,
        autostart: true,
        license: "MIT",
        config: { LATE_REQUIRED: { type: "string", required: true } },
      }),
    );
    clearAppSchemaCache();
    await waitFor(() => runtime.apps.get(rec.id)?.status === "stopped", 5_000);
    expect(runtime.apps.get(rec.id)?.running).toBe(false);
    expect(runtime.apps.logs(rec.id).some((l) => l.text.includes("LATE_REQUIRED"))).toBe(true);
  });

  it("detects incompatible option/min values in findAppUpdates missingConfig", async () => {
    const repo = makeSourceRepo({
      "opt-app": {
        manifest: {
          id: "opt-app",
          version: "1.0.0",
          name: "Opt App",
          description: "v1",
          run: "node server.mjs",
          web: false,
          autostart: false,
          license: "MIT",
          config: {
            MODE: { type: "string", options: ["fast", "legacy"], required: true },
            LIMIT: { type: "number", min: 1, max: 100 },
          },
        },
        files: { "server.mjs": "console.log('ok');" },
      },
    });
    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    const { runtime } = hob;
    (runtime.plugins.store.sources as unknown as { officialUrl: string }).officialUrl = pathToFileURL(repo).href;
    await runtime.plugins.store.sources.open();
    await runtime.plugins.store.sources.refresh("official");

    await installMarketApp(runtime, {
      appId: "opt-app",
      assistantId: "hob",
      values: { MODE: "legacy", LIMIT: 5 },
      start: false,
    });

    // v2.0.0 移除 legacy 选项并把 LIMIT 下限抬高到 10
    updateRepoApp(
      repo,
      "opt-app",
      {
        id: "opt-app",
        version: "2.0.0",
        name: "Opt App",
        description: "v2",
        run: "node server.mjs",
        web: false,
        autostart: false,
        license: "MIT",
        config: {
          MODE: { type: "string", options: ["fast", "balanced"], required: true },
          LIMIT: { type: "number", min: 10, max: 100 },
        },
      },
      { "server.mjs": "console.log('ok v2');" },
    );
    await runtime.plugins.store.sources.refresh("official");

    const updates = findAppUpdates(runtime.apps, runtime.plugins.store.sources);
    expect(updates).toHaveLength(1);
    expect(Object.keys(updates[0]!.missingConfig ?? {}).sort()).toEqual(["LIMIT", "MODE"]);
  });

  it("redacts declared and custom app secrets in $notify and $handoff relay messages", async () => {
    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    const { runtime } = hob;
    const dir = tempDir("hob-relay-redact-");
    writeFileSync(
      join(dir, "app.json"),
      JSON.stringify({
        id: "relay-app",
        version: "1.0.0",
        name: "Relay App",
        description: "Test relay redaction",
        run: "node server.mjs",
        web: false,
        autostart: false,
        license: "MIT",
        config: {
          API_TOKEN: { type: "string", sensitive: true, required: true },
        },
      }),
    );
    const rec = {
      id: "relay-app",
      name: "Relay App",
      summary: "Test relay redaction",
      assistantId: "hob",
      dir,
      command: "node server.mjs",
      web: false,
      access: "private" as const,
      running: true,
      status: "running" as const,
      since: new Date().toISOString(),
      autostart: false,
      createdAt: new Date().toISOString(),
    };
    runtime.apps.save(rec);
    const apiSecret = "sk-relay-declared-secret-9988";
    const customSecret = "whsec-relay-custom-secret-7766";
    writeSecret(runtime.home, appConfigSecretKey(rec.id, "API_TOKEN"), JSON.stringify(apiSecret));
    writeSecret(runtime.home, appCustomEnvSecretKey(rec.id, "CUSTOM_HOOK_SECRET"), customSecret);

    const notified: string[] = [];
    const handedOff: string[] = [];
    const origAddItem = runtime.router.addItem.bind(runtime.router);
    const origEvent = runtime.router.event.bind(runtime.router);
    runtime.router.addItem = (async (_assistantId, item) => {
      if (item && typeof item === "object" && "text" in item && typeof item.text === "string") {
        notified.push(item.text);
      }
      return item;
    }) as typeof runtime.router.addItem;
    runtime.router.event = (async (_assistantId, text) => {
      handedOff.push(text);
    }) as typeof runtime.router.event;

    try {
      runtime.apps.relay(rec.id, `synced with ${apiSecret} and ${customSecret}`, false);
      runtime.apps.relay(rec.id, `handoff error ${apiSecret} / ${customSecret}`, true);
    } finally {
      runtime.router.addItem = origAddItem;
      runtime.router.event = origEvent;
    }

    expect(notified).toHaveLength(1);
    expect(notified[0]).not.toContain(apiSecret);
    expect(notified[0]).not.toContain(customSecret);
    expect(notified[0]).toContain("[已隐藏]");

    expect(handedOff).toHaveLength(1);
    expect(handedOff[0]).not.toContain(apiSecret);
    expect(handedOff[0]).not.toContain(customSecret);
    expect(handedOff[0]).toContain("[已隐藏]");
  });

  it("cleans up written secrets if installMarketApp fails while saving the app record", async () => {
    const repo = makeSourceRepo({
      "orphan-app": {
        manifest: {
          id: "orphan-app",
          version: "1.0.0",
          name: "Orphan App",
          description: "v1",
          run: "node server.mjs",
          web: false,
          autostart: false,
          license: "MIT",
          config: {
            SECRET_TOKEN: { type: "string", sensitive: true, required: true },
          },
        },
        files: { "server.mjs": "console.log('ok');" },
      },
    });
    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    const { runtime } = hob;
    (runtime.plugins.store.sources as unknown as { officialUrl: string }).officialUrl = pathToFileURL(repo).href;
    await runtime.plugins.store.sources.open();
    await runtime.plugins.store.sources.refresh("official");

    const origSave = runtime.apps.save.bind(runtime.apps);
    runtime.apps.save = () => {
      throw new Error("simulated disk full");
    };

    try {
      await expect(
        installMarketApp(runtime, {
          appId: "orphan-app",
          assistantId: "hob",
          values: { SECRET_TOKEN: "sk-orphan-secret-1234" },
          start: false,
        }),
      ).rejects.toThrow("simulated disk full");
    } finally {
      runtime.apps.save = origSave;
    }

    const secrets = readSecrets(runtime.home);
    expect(Object.keys(secrets).filter((k) => k.startsWith("app:orphan-app:"))).toEqual([]);
    expect(runtime.apps.get("orphan-app")).toBeUndefined();
  });
});
