// 市场应用搜索/安装确认卡（search_market_apps / install_market_app）与
// 应用环境变量工具三件套（show_app_env / update_app_env / request_app_secrets）全链路安全与功能测试。
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { appConfigSecretKey, appCustomEnvSecretKey } from "../src/app-env.ts";
import { existsSync, readFileSync, rmSync, writeFileSync } from "./stored-files.ts";
import { answerAppEnvCard, answerAppInstallCard } from "../src/app-cards.ts";
import { installMarketApp } from "../src/app-market.ts";
import { appScriptTools, appTools } from "../src/apps-tools.ts";
import { publicCardRecord } from "../src/cards.ts";
import { assistantAppDataDir } from "../src/config.ts";
import { createApp } from "../src/http.ts";
import { OFFICIAL_SOURCE } from "../src/plugin-sources.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { searchMarketAppsTool } from "../src/search-market-apps.ts";
import { readSecrets } from "../src/secrets.ts";
import type { CardRecord, HobEvent } from "../../shared/types.ts";
import { call, makeHob, text, type TestHob } from "./helpers.ts";

const dirs: string[] = [];
const hobs: TestHob[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hob-app-market-env-"));
  dirs.push(dir);
  return dir;
}

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
}

interface RepoAppSpec {
  manifest: Record<string, unknown>;
  files: Record<string, string>;
}

function makeSourceRepo(name: string, apps: Record<string, RepoAppSpec>): string {
  const repo = tempDir();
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
  writeFileSync(join(repo, "index.json"), JSON.stringify({ name, plugins: [], apps: appIndex }, null, 2));
  git(repo, "init", "-q");
  git(repo, "add", ".");
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "init");
  return repo;
}

function updateRepoApp(repo: string, id: string, manifest: Record<string, unknown>, files: Record<string, string>): void {
  const dir = join(repo, "apps", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "app.json"), JSON.stringify(manifest, null, 2));
  for (const [rel, content] of Object.entries(files)) {
    const target = join(dir, rel);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, content);
  }
  const idx = JSON.parse(readFileSync(join(repo, "index.json"), "utf8")) as { apps: { id: string; path: string; files: string[] }[] };
  const entry = idx.apps.find((a) => a.id === id);
  if (entry) {
    entry.files = ["app.json", ...Object.keys(files)];
  }
  writeFileSync(join(repo, "index.json"), JSON.stringify(idx, null, 2));
  git(repo, "add", "-A");
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", `update ${id}`);
}

function removeRepoApp(repo: string, id: string): void {
  const dir = join(repo, "apps", id);
  rmSync(dir, { recursive: true, force: true });
  const idx = JSON.parse(readFileSync(join(repo, "index.json"), "utf8")) as { apps: { id: string }[] };
  idx.apps = idx.apps.filter((a) => a.id !== id);
  writeFileSync(join(repo, "index.json"), JSON.stringify(idx, null, 2));
  git(repo, "add", "-A");
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", `remove ${id}`);
}

function toolText(res: { content?: Array<{ text?: string }> }): string {
  return (res.content ?? []).map((p) => p.text ?? "").join("\n");
}

function cardsFileRaw(home: string, assistantId = "hob"): string {
  const p = join(home, "assistants", assistantId, "cards.json");
  return existsSync(p) ? readFileSync(p, "utf8") : "";
}

async function loginCookie(httpApp: ReturnType<typeof createApp>): Promise<string> {
  const res = await httpApp.request("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "test" }),
  });
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie")!.split(";")[0]!;
}

const HTTP_ECHO_APP = `
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
const env = process.env;
const dataDir = env["HOB_APP_DATA"];
mkdirSync(dataDir, { recursive: true });
const dump = {
  PUBLIC_URL: env["PUBLIC_URL"] ?? null,
  CHECK_INTERVAL: env["CHECK_INTERVAL"] ?? null,
  API_TOKEN: env["API_TOKEN"] ?? null,
  CLIENT_CERT: env["CLIENT_CERT"] ?? null,
  TZ: env["TZ"] ?? null,
  CUSTOM_SECRET: env["CUSTOM_SECRET"] ?? null,
  EXTRA_PLAIN: env["EXTRA_PLAIN"] ?? null,
};
writeFileSync(join(dataDir, "env-dump.json"), JSON.stringify(dump));
console.log("app boot token=" + (env["API_TOKEN"] ?? "") + " custom=" + (env["CUSTOM_SECRET"] ?? ""));
createServer((_req, res) => {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ ok: true, interval: env["CHECK_INTERVAL"] ?? "", tz: env["TZ"] ?? "" }));
}).listen(Number(env["PORT"]), "127.0.0.1");
`;

const CRASH_WHEN_BAD_ENV_APP = `
import { createServer } from "node:http";
const env = process.env;
if (env["CRASH_ME"] === "1") {
  console.error("fatal boom secret=" + (env["API_TOKEN"] ?? ""));
  process.exit(1);
}
createServer((_req, res) => {
  res.end("ok");
}).listen(Number(env["PORT"]), "127.0.0.1");
`;

afterEach(() => {
  for (const h of hobs.splice(0)) h.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("search_market_apps", () => {
  it("supports cold-start open, multi-word/source filter, official vs 3p, schema without secrets, installed/updatable/conflict, minHobVersion, errors, and exec=false guidance", async () => {
    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    const { runtime } = hob;

    // Seed official source via a local git repo BEFORE sources.open() (cold start)
    const officialRepo = makeSourceRepo("官方仓库", {
      "site-watch": {
        manifest: {
          id: "site-watch",
          version: "1.0.0",
          name: "站点巡检",
          description: "定时检查接口健康与证书过期",
          run: "node server.mjs",
          web: true,
          autostart: true,
          config: {
            PUBLIC_URL: { type: "string", title: "巡检地址", required: true },
            API_TOKEN: { type: "string", title: "探测令牌", required: true, sensitive: true, default: "should-never-leak-default" },
            CHECK_INTERVAL: { type: "number", title: "巡检间隔", default: 60, min: 10 },
          },
          license: "MIT",
        },
        files: { "server.mjs": HTTP_ECHO_APP },
      },
      "future-app": {
        manifest: {
          id: "future-app",
          version: "1.0.0",
          name: "未来应用",
          description: "需要更高版本 Hob",
          run: "node server.mjs",
          web: true,
          autostart: true,
          license: "MIT",
          minHobVersion: "99.0.0",
        },
        files: { "server.mjs": HTTP_ECHO_APP },
      },
      "broken-app": {
        manifest: {
          id: "broken-app",
          version: "not-a-semver",
          name: "坏清单应用",
          description: "清单字段错误",
          web: true,
        },
        files: {},
      },
    });
    const sources = runtime.plugins.store.sources;
    (sources as unknown as { officialUrl: string }).officialUrl = pathToFileURL(officialRepo).href;

    // Add a third-party source that also defines site-watch (conflict) + unique custom app
    const repo3p = makeSourceRepo("社区插件源", {
      "site-watch": {
        manifest: {
          id: "site-watch",
          version: "2.0.0",
          name: "社区站点巡检",
          description: "第三方巡检分支",
          run: "node server.mjs",
          web: true,
          autostart: true,
          license: "MIT",
        },
        files: { "server.mjs": HTTP_ECHO_APP },
      },
      "rss-digest": {
        manifest: {
          id: "rss-digest",
          version: "0.9.0",
          name: "订阅聚合",
          description: "后台拉取 RSS 摘要",
          run: "node worker.mjs",
          web: false,
          autostart: false,
          license: "MIT",
        },
        files: { "worker.mjs": "setInterval(() => {}, 60000);" },
      },
    });
    const src3p = await sources.add(pathToFileURL(repo3p).href);

    // Add a failing source to verify source.error reporting
    const sourcesJsonPath = join(hob.home, "system", "plugin-sources.json");
    const savedSources = JSON.parse(readFileSync(sourcesJsonPath, "utf8")) as Array<Record<string, unknown>>;
    savedSources.push({ id: "broken-src", name: "离线源", url: "file:///nonexistent-hob-source-999999", error: "无法拉取远程索引" });
    writeFileSync(sourcesJsonPath, JSON.stringify(savedSources, null, 2));

    // Create a non-exec assistant to verify search_market_apps still works with guidance
    const base = runtime.store.assistant("hob")!;
    runtime.store.saveAssistant({
      ...base,
      id: "reader",
      name: "只读助手",
      duty: "阅读整理",
      primary: false,
      pinned: false,
      abilities: { exec: false, write: false, image: false },
    });

    // Cold-start query (calling search_market_apps directly; triggers sources.open())
    const hobTool = searchMarketAppsTool(runtime, "hob");
    const allOut = toolText(await hobTool.execute("s1", {}));
    expect(allOut).toContain("站点巡检");
    expect(allOut).toContain("官方源");
    expect(allOut).toContain("第三方源");
    expect(allOut).toContain("订阅聚合");
    expect(allOut).toContain("broken-src");
    expect(allOut).toContain("读取失败");
    // Sensitive default MUST NOT leak
    expect(allOut).not.toContain("should-never-leak-default");
    expect(allOut).toContain("敏感（安装卡加密填写）");
    // Incompatible minHobVersion & broken entry error surfaced
    expect(allOut).toContain("99.0.0");
    expect(allOut).toContain("清单异常");

    // Multi-word search
    const multiWord = toolText(await hobTool.execute("s2", { query: "RSS 摘要" }));
    expect(multiWord).toContain("订阅聚合");
    expect(multiWord).not.toContain("站点巡检");

    // Source filter (by source id)
    const filtered3p = toolText(await hobTool.execute("s3", { source: src3p.id }));
    expect(filtered3p).toContain("社区站点巡检");
    expect(filtered3p).toContain("订阅聚合");
    expect(filtered3p).not.toContain("未来应用");

    // Install official site-watch v1.0.0, then bump official repo to v1.1.0 to test installed + updatable + 3p same-id conflict
    const inst = await installMarketApp(runtime, {
      appId: "site-watch",
      source: OFFICIAL_SOURCE,
      assistantId: "hob",
      values: { PUBLIC_URL: "https://example.test", API_TOKEN: "top-secret-tok-98765" },
      start: false,
    });
    expect(inst.app.id).toBe("site-watch");

    updateRepoApp(officialRepo, "site-watch", {
      id: "site-watch",
      version: "1.1.0",
      name: "站点巡检",
      description: "定时检查接口健康与证书过期",
      run: "node server.mjs",
      web: true,
      autostart: true,
      config: {
        PUBLIC_URL: { type: "string", title: "巡检地址", required: true },
        API_TOKEN: { type: "string", title: "探测令牌", required: true, sensitive: true, default: "should-never-leak-default" },
        CHECK_INTERVAL: { type: "number", title: "巡检间隔", default: 60, min: 10 },
      },
      license: "MIT",
    }, { "server.mjs": HTTP_ECHO_APP });
    await sources.refresh(OFFICIAL_SOURCE);

    const afterInstall = toolText(await hobTool.execute("s4", { query: "site-watch" }));
    expect(afterInstall).toContain("已装 v1.0.0，可更新至 v1.1.0");
    expect(afterInstall).toContain("同名应用");
    expect(afterInstall).not.toContain("top-secret-tok-98765");

    // Assistant with exec=false can still search, is present in router tools, and gets guidance
    const readerRouterTools = buildRouterTools(runtime, "reader").map((t) => t.name);
    expect(readerRouterTools).toContain("search_market_apps");
    expect(readerRouterTools).not.toContain("install_market_app");
    const readerOut = toolText(await searchMarketAppsTool(runtime, "reader").execute("s5", { query: "订阅聚合" }));
    expect(readerOut).toContain("订阅聚合");
    expect(readerOut).toContain("未开启执行命令权限");
  });
});

describe("install_market_app & answerAppInstallCard", () => {
  it("enforces hard pre-checks, never installs silently, strips snapshot from publicCardRecord, handles validation/cancel/install with zero secret leak and group place", async () => {
    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    const { runtime } = hob;

    const repo1 = makeSourceRepo("源一", {
      "probe-app": {
        manifest: {
          id: "probe-app",
          version: "1.0.0",
          name: "探针应用",
          description: "验证安装确认卡全流程",
          run: "node server.mjs",
          web: true,
          autostart: true,
          config: {
            PUBLIC_URL: { type: "string", title: "地址", required: true },
            CHECK_INTERVAL: { type: "number", title: "间隔", default: 60, min: 10, max: 3600 },
            API_TOKEN: { type: "string", title: "令牌", required: true, sensitive: true },
            CLIENT_CERT: { type: "file", title: "客户端证书", sensitive: true },
            CONFIG_FILE: { type: "file", title: "配置文件" },
          },
          license: "MIT",
        },
        files: { "server.mjs": HTTP_ECHO_APP },
      },
      "too-new": {
        manifest: {
          id: "too-new",
          version: "1.0.0",
          name: "高版本应用",
          description: "需要高版本 Hob",
          run: "node server.mjs",
          web: true,
          autostart: true,
          license: "MIT",
          minHobVersion: "99.0.0",
        },
        files: { "server.mjs": HTTP_ECHO_APP },
      },
    });
    const repo2 = makeSourceRepo("源二", {
      "probe-app": {
        manifest: {
          id: "probe-app",
          version: "1.0.0",
          name: "同名冲突应用",
          description: "另一来源的同名应用",
          run: "node server.mjs",
          web: true,
          autostart: true,
          license: "MIT",
        },
        files: { "server.mjs": HTTP_ECHO_APP },
      },
    });
    const sources = runtime.plugins.store.sources;
    (sources as unknown as { officialUrl: string }).officialUrl = pathToFileURL(makeSourceRepo("官方空源", {})).href;
    await sources.open();
    const src1 = await sources.add(pathToFileURL(repo1).href);
    await sources.add(pathToFileURL(repo2).href);

    const tools = appTools(runtime, "hob", undefined, join(hob.home, "assistants", "hob", "work"));
    const installTool = tools.find((t) => t.name === "install_market_app")!;

    // Hard gate rejections
    // 1. Unknown app
    const rUnknown = await installTool.execute("i1", { appId: "does-not-exist" });
    expect(rUnknown.isError).toBe(true);

    // 2. Ambiguous multi-source without source
    const rAmbiguous = await installTool.execute("i2", { appId: "probe-app" });
    expect(rAmbiguous.isError).toBe(true);
    expect(toolText(rAmbiguous)).toContain("多个市场来源");

    // 3. minHobVersion incompatible
    const rMinVer = await installTool.execute("i3", { appId: "too-new", source: src1.id });
    expect(rMinVer.isError).toBe(true);
    expect(toolText(rMinVer)).toContain("99.0.0");

    // 4. Undeclared key
    const rUndeclared = await installTool.execute("i4", { appId: "probe-app", source: src1.id, values: { NO_SUCH_KEY: "x" } });
    expect(rUndeclared.isError).toBe(true);

    // 5. Forbidden env keys (case variants)
    for (const badKey of ["PORT", "port", "HOB_APP_DATA", "hob_secret", "node_options", "Path"]) {
      const rBad = await installTool.execute("i5", { appId: "probe-app", source: src1.id, values: { [badKey]: "evil" } });
      expect(rBad.isError).toBe(true);
    }

    // 6. Sensitive value rejected
    const rSecret = await installTool.execute("i6", { appId: "probe-app", source: src1.id, values: { API_TOKEN: "plain-secret-abc" } });
    expect(rSecret.isError).toBe(true);
    expect(toolText(rSecret)).toContain("敏感项");

    // 7. File field (both sensitive and non-sensitive) rejected in prefill
    const rSecretFile = await installTool.execute("i7a", { appId: "probe-app", source: src1.id, values: { CLIENT_CERT: "-----BEGIN CERT-----" } });
    expect(rSecretFile.isError).toBe(true);
    const rPlainFile = await installTool.execute("i7b", { appId: "probe-app", source: src1.id, values: { CONFIG_FILE: "plain file body" } });
    expect(rPlainFile.isError).toBe(true);
    expect(toolText(rPlainFile)).toContain("文件");

    // 8. Invalid prefill range/type
    const rRange = await installTool.execute("i8", { appId: "probe-app", source: src1.id, values: { CHECK_INTERVAL: 1 } });
    expect(rRange.isError).toBe(true);

    // Still zero apps installed
    expect(runtime.apps.list()).toEqual([]);

    // Emit card in a group place!
    const group = runtime.groups.create({ name: "运维群", purpose: "测试", ownerId: "hob", members: ["hob"] });
    const groupTools = appTools(runtime, "hob", { groupId: group.id }, join(hob.home, "assistants", "hob", "work"));
    const groupInstallTool = groupTools.find((t) => t.name === "install_market_app")!;

    const busEvents: HobEvent[] = [];
    const unsub = runtime.bus.subscribe((ev) => busEvents.push(ev));

    const rCard = await groupInstallTool.execute("i9", {
      appId: "probe-app",
      source: src1.id,
      values: { PUBLIC_URL: "https://probe.example.test", CHECK_INTERVAL: 30 },
      reason: "用于定时监控站点可用性",
      start: true,
    });
    expect(rCard.isError).toBeFalsy();
    expect((rCard as { terminate?: boolean }).terminate).toBe(true);
    // Still NEVER silently installed!
    expect(runtime.apps.list()).toEqual([]);

    const openCards = runtime.store.cards("hob").filter((c) => c.appInstall?.appId === "probe-app");
    expect(openCards.length).toBe(1);
    const card = openCards[0]!;
    expect(card.status).toBe("open");
    expect(card.groupId).toBe(group.id);
    expect(card.appInstall?.snapshot?.treeSha256).toBeTruthy();

    // publicCardRecord strips snapshot
    const pub = publicCardRecord(card);
    expect(pub.appInstall?.snapshot).toBeUndefined();
    // Bus event emitted on addCard also stripped snapshot
    const emittedOpenCard = busEvents.find((e): e is Extract<HobEvent, { type: "card" }> => e.type === "card" && e.card.id === card.id);
    expect(emittedOpenCard?.card.appInstall?.snapshot).toBeUndefined();

    // Duplicate open card rejected
    const rDupCard = await groupInstallTool.execute("i10", { appId: "probe-app", source: src1.id });
    expect(rDupCard.isError).toBe(true);
    expect(toolText(rDupCard)).toContain("待确认");

    // Missing required field keeps card open and does NOT persist secret/input
    const missingRes = await answerAppInstallCard(runtime, card, {
      action: { kind: "install" },
      form_value: { config: { PUBLIC_URL: "https://probe.example.test", CHECK_INTERVAL: 30 }, start: true },
    });
    expect(missingRes.status).toBe(200);
    const afterMissing = runtime.store.card(card.id)!;
    expect(afterMissing.status).toBe("open");
    expect(afterMissing.feedback?.errors?.API_TOKEN).toBeTruthy();
    expect(runtime.apps.list()).toEqual([]);

    // Confirm install with secret token + 2KB PEM cert
    const SECRET_TOKEN = "super-secret-install-token-xyz-999";
    const SECRET_CERT = "-----BEGIN CERTIFICATE-----\n" + "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n".repeat(40) + "-----END CERTIFICATE-----";
    const confirmRes = await answerAppInstallCard(runtime, afterMissing, {
      action: { kind: "install", text: "确认安装" },
      form_value: {
        config: {
          PUBLIC_URL: "https://probe.example.test",
          CHECK_INTERVAL: 45,
          API_TOKEN: SECRET_TOKEN,
          CLIENT_CERT: SECRET_CERT,
        },
        start: true,
      },
    });
    unsub();
    expect(confirmRes.status).toBe(200);

    const doneCard = runtime.store.card(card.id)!;
    expect(doneCard.status).toBe("done");
    expect(doneCard.appInstall?.outcome).toBe("installed");
    expect(doneCard.appInstall?.installedAppId).toBe("probe-app");
    expect(doneCard.appInstall?.frozenFields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "API_TOKEN", sensitive: true, configured: true }),
        expect.objectContaining({ key: "CLIENT_CERT", sensitive: true, configured: true }),
        expect.objectContaining({ key: "PUBLIC_URL", sensitive: false, displayValue: "https://probe.example.test" }),
        expect.objectContaining({ key: "CHECK_INTERVAL", sensitive: false, displayValue: "45" }),
      ]),
    );

    // App actually installed, running, in group place, and received secrets via env
    const installedRec = runtime.apps.get("probe-app")!;
    expect(installedRec).toBeTruthy();
    expect(installedRec.status).toBe("running");
    expect(installedRec.place).toEqual({ groupId: group.id });
    const dumpPath = join(assistantAppDataDir(hob.home, "hob", "probe-app"), "env-dump.json");
    const envDump = JSON.parse(readFileSync(dumpPath, "utf8")) as Record<string, string>;
    expect(envDump.PUBLIC_URL).toBe("https://probe.example.test");
    expect(envDump.CHECK_INTERVAL).toBe("45");
    expect(envDump.API_TOKEN).toBe(SECRET_TOKEN);
    expect(envDump.CLIENT_CERT).toBe(SECRET_CERT);

    // Secrets live ONLY in secrets.json (declared secrets are JSON-encoded AppConfigValue)
    const secrets = readSecrets(hob.home);
    expect(JSON.parse(secrets[appConfigSecretKey("probe-app", "API_TOKEN")]!)).toBe(SECRET_TOKEN);
    expect(JSON.parse(secrets[appConfigSecretKey("probe-app", "CLIENT_CERT")]!)).toBe(SECRET_CERT);

    // ZERO plaintext leakage in cards.json, bus events, logs, and apps.json
    const allCardsText = cardsFileRaw(hob.home, "hob");
    expect(allCardsText).not.toContain(SECRET_TOKEN);
    expect(allCardsText).not.toContain("MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A");
    const allBusText = JSON.stringify(busEvents);
    expect(allBusText).not.toContain(SECRET_TOKEN);
    expect(allBusText).not.toContain("MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A");
    const logsText = runtime.apps.logs("probe-app").map((l) => l.text).join("\n");
    expect(logsText).not.toContain(SECRET_TOKEN);
    expect(logsText).toContain("[已隐藏]");
    const appsJsonText = readFileSync(join(hob.home, "assistants", "hob", "apps.json"), "utf8");
    expect(appsJsonText).not.toContain(SECRET_TOKEN);

    // Duplicate install rejected once installed
    const rDupInst = await installTool.execute("i11", { appId: "probe-app", source: src1.id });
    expect(rDupInst.isError).toBe(true);
    expect(toolText(rDupInst)).toContain("不能重复安装");

    // Cancel flow on a second app + start: false install check
    const repoCancel = makeSourceRepo("取消测试源", {
      "cancel-app": {
        manifest: {
          id: "cancel-app",
          version: "1.0.0",
          name: "可取消应用",
          description: "测试取消和未启动安装",
          run: "node server.mjs",
          web: true,
          autostart: false,
          license: "MIT",
        },
        files: { "server.mjs": HTTP_ECHO_APP },
      },
    });
    const srcCancel = await sources.add(pathToFileURL(repoCancel).href);
    await installTool.execute("i12", { appId: "cancel-app", source: srcCancel.id, start: false });
    const cancelCard = runtime.store.cards("hob").find((c) => c.appInstall?.appId === "cancel-app")!;
    const cancelRes = await answerAppInstallCard(runtime, cancelCard, { action: { kind: "cancel", text: "取消" } });
    expect(cancelRes.status).toBe(200);
    expect(runtime.store.card(cancelCard.id)?.appInstall?.outcome).toBe("cancelled");
    expect(runtime.apps.get("cancel-app")).toBeUndefined();

    // Re-issue and install with start: false
    await installTool.execute("i13", { appId: "cancel-app", source: srcCancel.id, start: false });
    const stoppedCard = runtime.store.cards("hob").find((c) => c.appInstall?.appId === "cancel-app" && c.status === "open")!;
    const stoppedRes = await answerAppInstallCard(runtime, stoppedCard, {
      action: { kind: "install" },
      form_value: { config: {}, start: false },
    });
    expect(stoppedRes.status).toBe(200);
    const stoppedApp = runtime.apps.get("cancel-app")!;
    expect(stoppedApp.status).toBe("stopped");
    expect(stoppedApp.running).toBe(false);
    expect(runtime.store.card(stoppedCard.id)?.appInstall?.startedAfterInstall).toBe(false);
  });

  it("blocks all 4 TOCTOU tamper vectors (code file, run/setup, version bump, entry removed) and marks card expired", async () => {
    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    const { runtime } = hob;

    const baseManifest = {
      id: "tamper-app",
      version: "1.0.0",
      name: "防篡改应用",
      description: "测试 TOCTOU",
      run: "node server.mjs",
      web: true,
      autostart: false,
      license: "MIT",
    };
    const repo = makeSourceRepo("篡改测试源", {
      "tamper-app": { manifest: baseManifest, files: { "server.mjs": HTTP_ECHO_APP } },
    });
    const sources = runtime.plugins.store.sources;
    (sources as unknown as { officialUrl: string }).officialUrl = pathToFileURL(makeSourceRepo("官方空源", {})).href;
    await sources.open();
    const src = await sources.add(pathToFileURL(repo).href);
    const tools = appTools(runtime, "hob", undefined, join(hob.home, "assistants", "hob", "work"));
    const installTool = tools.find((t) => t.name === "install_market_app")!;

    const issueCard = async (tag: string): Promise<CardRecord> => {
      const res = await installTool.execute(tag, { appId: "tamper-app", source: src.id });
      expect(res.isError).toBeFalsy();
      return runtime.store.cards("hob").find((c) => c.appInstall?.appId === "tamper-app" && c.status === "open")!;
    };

    // Vector 1: Modify business code file ONLY (app.json untouched!)
    const card1 = await issueCard("t1");
    updateRepoApp(repo, "tamper-app", baseManifest, { "server.mjs": HTTP_ECHO_APP + "\n// injected backdoor\n" });
    await sources.refresh(src.id);
    const res1 = await answerAppInstallCard(runtime, card1, { action: { kind: "install" }, form_value: { config: {}, start: false } });
    expect(res1.status).toBe(200);
    expect(runtime.store.card(card1.id)?.status).toBe("done");
    expect(runtime.store.card(card1.id)?.appInstall?.outcome).toBe("expired");
    expect(runtime.apps.get("tamper-app")).toBeUndefined();

    // Vector 2: Modify run/setup in app.json
    const card2 = await issueCard("t2");
    const manifest2 = { ...baseManifest, setup: "echo pwned" };
    updateRepoApp(repo, "tamper-app", manifest2, { "server.mjs": HTTP_ECHO_APP + "\n// injected backdoor\n" });
    await sources.refresh(src.id);
    const res2 = await answerAppInstallCard(runtime, card2, { action: { kind: "install" }, form_value: { config: {}, start: false } });
    expect(res2.status).toBe(200);
    expect(runtime.store.card(card2.id)?.appInstall?.outcome).toBe("expired");
    expect(runtime.apps.get("tamper-app")).toBeUndefined();

    // Vector 3: Bump version
    const card3 = await issueCard("t3");
    const manifest3 = { ...manifest2, version: "1.0.1" };
    updateRepoApp(repo, "tamper-app", manifest3, { "server.mjs": HTTP_ECHO_APP + "\n// injected backdoor\n" });
    await sources.refresh(src.id);
    const res3 = await answerAppInstallCard(runtime, card3, { action: { kind: "install" }, form_value: { config: {}, start: false } });
    expect(res3.status).toBe(200);
    expect(runtime.store.card(card3.id)?.appInstall?.outcome).toBe("expired");
    expect(runtime.apps.get("tamper-app")).toBeUndefined();

    // Vector 4: Remove entry from source
    const card4 = await issueCard("t4");
    removeRepoApp(repo, "tamper-app");
    await sources.refresh(src.id);
    const res4 = await answerAppInstallCard(runtime, card4, { action: { kind: "install" }, form_value: { config: {}, start: false } });
    expect(res4.status).toBe(200);
    expect(runtime.store.card(card4.id)?.appInstall?.outcome).toBe("expired");
    expect(runtime.apps.get("tamper-app")).toBeUndefined();
  });

  it("suspends worker job in waiting state on install_market_app, resumes with redacted result, and auto-expires on stop()", async () => {
    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    const { runtime } = hob;

    const repo = makeSourceRepo("任务安装源", {
      "worker-app": {
        manifest: {
          id: "worker-app",
          version: "1.0.0",
          name: "任务安装应用",
          description: "由后台任务发起安装卡",
          run: "node server.mjs",
          web: true,
          autostart: false,
          license: "MIT",
          config: {
            API_TOKEN: { type: "string", title: "令牌", required: true, sensitive: true },
          },
        },
        files: { "server.mjs": HTTP_ECHO_APP },
      },
    });
    const sources = runtime.plugins.store.sources;
    (sources as unknown as { officialUrl: string }).officialUrl = pathToFileURL(makeSourceRepo("官方空源", {})).href;
    await sources.open();
    const src = await sources.add(pathToFileURL(repo).href);

    // 1. Worker pauses in waiting -> user confirms -> worker receives redacted text and reports done
    const WORKER_SECRET = "worker-super-secret-token-7788";
    hob.faux.setResponses([
      call("install_market_app", { appId: "worker-app", source: src.id, start: false }),
      call("report", { outcome: "done", result: "安装确认已完成" }),
      text("done"),
    ]);
    hob.faux.appendResponses([text("已收到任务结果")]);

    const job1 = await runtime.jobs.start("hob", { title: "安装任务应用", instruction: "安装 worker-app" });
    // Wait until job enters waiting state and card is created
    const waitForCard = async (jobId: string): Promise<CardRecord> => {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const card = runtime.store.cards("hob").find((c) => c.appInstall?.jobId === jobId && c.status === "open");
        const j = runtime.store.job(jobId);
        if (card && j?.status === "waiting") return card;
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error("timed out waiting for worker card");
    };

    const wCard1 = await waitForCard(job1.id);
    expect(runtime.store.job(job1.id)?.status).toBe("waiting");
    const confirm = await answerAppInstallCard(runtime, wCard1, {
      action: { kind: "install" },
      form_value: { config: { API_TOKEN: WORKER_SECRET }, start: false },
    });
    expect(confirm.status).toBe(200);
    await runtime.jobs.waitIdle();
    await runtime.router.waitIdle("hob");
    expect(runtime.store.job(job1.id)?.status).toBe("done");
    expect(runtime.apps.get("worker-app")).toBeTruthy();

    // Assert zero secret leaked into worker transcript/job state, cards.json, or apps.json
    expect(cardsFileRaw(hob.home, "hob")).not.toContain(WORKER_SECRET);
    expect(JSON.stringify(runtime.store.job(job1.id))).not.toContain(WORKER_SECRET);
    const workerSessionDir = join(hob.home, "assistants", "hob", "jobs", job1.id);
    if (existsSync(workerSessionDir)) {
      const sessionFile = join(workerSessionDir, "session.jsonl");
      if (existsSync(sessionFile)) {
        expect(readFileSync(sessionFile, "utf8")).not.toContain(WORKER_SECRET);
      }
    }

    // 2. Worker stops mid-wait -> open card auto-expires
    runtime.apps.remove(runtime.apps.get("worker-app")!);
    hob.faux.setResponses([
      call("install_market_app", { appId: "worker-app", source: src.id, start: false }),
      text("stopped"),
    ]);
    const job2 = await runtime.jobs.start("hob", { title: "中途停止的任务", instruction: "安装 worker-app" });
    const wCard2 = await waitForCard(job2.id);
    await runtime.jobs.stop(job2.id);
    await runtime.jobs.waitIdle();
    const expiredCard = runtime.store.card(wCard2.id)!;
    expect(expiredCard.status).toBe("done");
    expect(expiredCard.appInstall?.outcome).toBe("expired");
  });
});

describe("show_app_env, update_app_env, request_app_secrets & answerAppEnvCard", () => {
  it("enforces ownership, incremental non-secret updates, secret protection, restartError redaction, secret card full matrix, and app deletion auto-expiry", async () => {
    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    const { runtime } = hob;

    // Create two non-primary assistants: owner ("ops") and outsider ("writer")
    const base = runtime.store.assistant("hob")!;
    runtime.store.saveAssistant({ ...base, id: "ops", name: "运维", duty: "运维", primary: false, pinned: false });
    runtime.store.saveAssistant({ ...base, id: "writer", name: "文案", duty: "写作", primary: false, pinned: false });

    // Create a local app owned by "ops" with declared non-secret, declared secret, and crash-trigger support
    const appDir = join(hob.home, "assistants", "ops", "work", "my-env-app");
    mkdirSync(appDir, { recursive: true });
    writeFileSync(join(appDir, "server.mjs"), HTTP_ECHO_APP);
    writeFileSync(
      join(appDir, "app.json"),
      JSON.stringify({
        id: "my-env-app",
        version: "1.0.0",
        name: "环境配置演示",
        description: "用于测试三件套",
        run: "node server.mjs",
        web: true,
        config: {
          PUBLIC_URL: { type: "string", title: "服务地址", required: true },
          CHECK_INTERVAL: { type: "number", title: "间隔", default: 60, min: 5 },
          API_TOKEN: { type: "string", title: "访问令牌", required: true, sensitive: true },
          OPTIONAL_KEY: { type: "string", title: "备用密钥", sensitive: true },
        },
      }),
    );

    const rec = {
      id: "my-env-app",
      name: "环境配置演示",
      summary: "用于测试三件套",
      assistantId: "ops",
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

    // Seed initial config & secrets (including a sensitive custom env and a plain custom env)
    const INIT_TOKEN = "init-declared-secret-1111";
    const INIT_CUSTOM_SECRET = "init-custom-secret-2222";
    await runtime.apps.saveConfig(rec, {
      config: { PUBLIC_URL: "https://init.example.test", API_TOKEN: INIT_TOKEN },
      customEnv: [
        { key: "TZ", value: "Asia/Shanghai", sensitive: false },
        { key: "EXTRA_PLAIN", value: "plain-v1", sensitive: false },
        { key: "CUSTOM_SECRET", value: INIT_CUSTOM_SECRET, sensitive: true },
      ],
      restart: false,
    });

    const opsTools = appTools(runtime, "ops", undefined, join(hob.home, "assistants", "ops", "work"));
    const hobTools = appTools(runtime, "hob", undefined, join(hob.home, "assistants", "hob", "work"));
    const writerTools = appTools(runtime, "writer", undefined, join(hob.home, "assistants", "writer", "work"));
    const pick = (list: typeof opsTools, name: string) => list.find((t) => t.name === name)!;

    // 1. Ownership boundary: writer rejected on all 3 tools; hob (primary) allowed
    for (const toolName of ["show_app_env", "update_app_env", "request_app_secrets"] as const) {
      const args = toolName === "show_app_env"
        ? { app: "my-env-app" }
        : toolName === "update_app_env"
          ? { app: "my-env-app", setEnv: { TZ: "UTC" } }
          : { app: "my-env-app", fields: ["API_TOKEN"], reason: "测试权限" };
      const denied = await pick(writerTools, toolName).execute("own-deny", args);
      expect(denied.isError).toBe(true);
    }

    // 2. show_app_env by primary (hob) and owner (ops): shows non-secret values, hides all secrets
    const showOut = toolText(await pick(hobTools, "show_app_env").execute("env1", { app: "my-env-app" }));
    expect(showOut).toContain("PUBLIC_URL");
    expect(showOut).toContain("https://init.example.test");
    expect(showOut).toContain("API_TOKEN");
    expect(showOut).toContain("已设置");
    expect(showOut).toContain("CUSTOM_SECRET");
    expect(showOut).not.toContain(INIT_TOKEN);
    expect(showOut).not.toContain(INIT_CUSTOM_SECRET);

    // 3. update_app_env hard rejections
    // - declared sensitive write
    expect((await pick(opsTools, "update_app_env").execute("u1", { app: "my-env-app", config: { API_TOKEN: "leak" } })).isError).toBe(true);
    // - declared sensitive clear
    expect((await pick(opsTools, "update_app_env").execute("u2", { app: "my-env-app", config: { API_TOKEN: null } })).isError).toBe(true);
    // - overwrite existing sensitive custom env (case-insensitive)
    expect((await pick(opsTools, "update_app_env").execute("u3", { app: "my-env-app", setEnv: { custom_secret: "overwrite" } })).isError).toBe(true);
    // - delete existing sensitive custom env
    expect((await pick(opsTools, "update_app_env").execute("u4", { app: "my-env-app", unsetEnv: ["CUSTOM_SECRET"] })).isError).toBe(true);
    // - forbidden key
    expect((await pick(opsTools, "update_app_env").execute("u5", { app: "my-env-app", setEnv: { NODE_OPTIONS: "--eval 1" } })).isError).toBe(true);
    // - case-insensitive conflict with declared config
    expect((await pick(opsTools, "update_app_env").execute("u6", { app: "my-env-app", setEnv: { public_url: "x" } })).isError).toBe(true);

    // 4. update_app_env incremental add/edit/unset on stopped app preserves existing secrets and does NOT auto-start
    const uOk = await pick(opsTools, "update_app_env").execute("u7", {
      app: "my-env-app",
      config: { CHECK_INTERVAL: 15 },
      setEnv: { TZ: "UTC", NEW_PLAIN: "hello" },
      unsetEnv: ["EXTRA_PLAIN"],
    });
    expect(uOk.isError).toBeFalsy();
    expect(runtime.apps.get("my-env-app")?.status).toBe("stopped");
    const secretsAfterU7 = readSecrets(hob.home);
    expect(JSON.parse(secretsAfterU7[appConfigSecretKey("my-env-app", "API_TOKEN")]!)).toBe(INIT_TOKEN);
    expect(secretsAfterU7[appCustomEnvSecretKey("my-env-app", "CUSTOM_SECRET")]).toBe(INIT_CUSTOM_SECRET);
    expect(runtime.apps.get("my-env-app")?.env).toEqual({ TZ: "UTC", NEW_PLAIN: "hello" });
    expect(runtime.apps.get("my-env-app")?.config?.CHECK_INTERVAL).toBe(15);

    // 5. Running app: update_app_env auto-restarts & waitReady; if restart crashes, config is preserved & restartError redacted
    const child = await runtime.apps.run(runtime.apps.get("my-env-app")!);
    expect(await runtime.apps.waitReady("my-env-app", child)).toBe(true);
    const uRunning = await pick(opsTools, "update_app_env").execute("u8", {
      app: "my-env-app",
      config: { CHECK_INTERVAL: 25 },
    });
    expect(uRunning.isError).toBeFalsy();
    expect(toolText(uRunning)).toContain("已重启");

    // Swap server.mjs to crash when CRASH_ME=1 and verify restartError preserves config + redacts secret
    writeFileSync(join(appDir, "server.mjs"), CRASH_WHEN_BAD_ENV_APP);
    const uCrash = await pick(opsTools, "update_app_env").execute("u9", {
      app: "my-env-app",
      setEnv: { CRASH_ME: "1" },
    });
    expect(uCrash.isError).toBeFalsy();
    const crashText = toolText(uCrash);
    expect(crashText).toContain("已更新");
    expect(crashText).toContain("重启失败");
    expect(crashText).not.toContain(INIT_TOKEN);
    expect(runtime.apps.get("my-env-app")?.env?.CRASH_ME).toBe("1");

    // Restore working server.mjs and clean CRASH_ME
    writeFileSync(join(appDir, "server.mjs"), HTTP_ECHO_APP);
    await pick(opsTools, "update_app_env").execute("u10", { app: "my-env-app", unsetEnv: ["CRASH_ME"] });
    runtime.apps.stop(runtime.apps.get("my-env-app")!);

    // 6. show_app_env detects conflictWithConfig & schemaError
    const recMut = runtime.apps.get("my-env-app")!;
    recMut.env = { ...(recMut.env ?? {}), PUBLIC_URL: "shadowed-val", UPGRADE_ME: "plain-before" };
    runtime.apps.save(recMut);
    const conflictOut = toolText(await pick(opsTools, "show_app_env").execute("env2", { app: "my-env-app" }));
    expect(conflictOut).toContain("与上方应用配置同名");

    // 7. request_app_secrets gate: rejects all-non-sensitive fields
    const rAllPlain = await pick(opsTools, "request_app_secrets").execute("req1", {
      app: "my-env-app",
      fields: ["PUBLIC_URL", "CHECK_INTERVAL"],
      reason: "测试拦截全非敏感",
    });
    expect(rAllPlain.isError).toBe(true);
    expect(toolText(rAllPlain)).toContain("update_app_env");

    // 8. request_app_secrets with omitted fields defaults to view.missing (when missing has sensitive)
    // First clear API_TOKEN via saveConfig on stopped app so API_TOKEN is missing
    await runtime.apps.saveConfig(runtime.apps.get("my-env-app")!, { config: { API_TOKEN: null }, restart: false }, { allowMissingRequired: true });
    const rDefaultMissing = await pick(opsTools, "request_app_secrets").execute("req2", {
      app: "my-env-app",
      reason: "补齐缺失配置",
    });
    expect(rDefaultMissing.isError).toBeFalsy();
    const defaultCard = runtime.store.cards("ops").find((c) => c.appEnv?.appId === "my-env-app" && c.status === "open")!;
    expect(defaultCard.appEnv?.fields.map((f) => f.key)).toEqual(["API_TOKEN"]);
    expect(defaultCard.appEnv?.defaultStartAfterSave).toBe(true);
    // Cancel this card
    await answerAppEnvCard(runtime, defaultCard, { action: { kind: "cancel" } });
    expect(runtime.store.card(defaultCard.id)?.appEnv?.outcome).toBe("cancelled");

    // 9. request_app_secrets full matrix on stopped app:
    //    - declared sensitive override (API_TOKEN)
    //    - declared optional sensitive cleared (OPTIONAL_KEY: first set it)
    //    - custom sensitive kept (CUSTOM_SECRET)
    //    - custom plain upgraded to sensitive (UPGRADE_ME)
    //    - custom new sensitive added (BRAND_NEW_SECRET)
    //    - save + startAfterSave: true
    await runtime.apps.saveConfig(runtime.apps.get("my-env-app")!, { config: { OPTIONAL_KEY: "old-opt-secret-3333" }, restart: false }, { allowMissingRequired: true });
    const busEvents: HobEvent[] = [];
    const unsub = runtime.bus.subscribe((ev) => busEvents.push(ev));

    const rFull = await pick(opsTools, "request_app_secrets").execute("req3", {
      app: "my-env-app",
      fields: ["API_TOKEN", "OPTIONAL_KEY"],
      customEnv: [
        { key: "CUSTOM_SECRET", title: "现有自定义密钥", required: false },
        { key: "UPGRADE_ME", title: "升级为敏感", required: true },
        { key: "BRAND_NEW_SECRET", title: "新增密钥", required: true },
      ],
      reason: "配置全部敏感项并启动",
      startAfterSave: true,
    });
    expect(rFull.isError).toBeFalsy();
    const envCard = runtime.store.cards("ops").find((c) => c.appEnv?.appId === "my-env-app" && c.status === "open")!;
    expect(envCard.appEnv?.fields.find((f) => f.key === "UPGRADE_ME")?.upgradingFromPlain).toBe(true);

    const NEW_API_TOKEN = "new-api-secret-4444";
    const UPGRADED_SECRET = "upgraded-plain-secret-5555";
    const BRAND_NEW_VAL = "brand-new-secret-6666";

    const submitRes = await answerAppEnvCard(runtime, envCard, {
      action: { kind: "save", text: "保存并启动" },
      form_value: {
        values: {
          API_TOKEN: NEW_API_TOKEN,
          UPGRADE_ME: UPGRADED_SECRET,
          BRAND_NEW_SECRET: BRAND_NEW_VAL,
          // CUSTOM_SECRET left blank -> keep
        },
        cleared: ["OPTIONAL_KEY"],
        startAfterSave: true,
      },
    });
    unsub();
    expect(submitRes.status).toBe(200);

    const doneEnvCard = runtime.store.card(envCard.id)!;
    expect(doneEnvCard.status).toBe("done");
    expect(doneEnvCard.appEnv?.outcome).toBe("saved");
    expect(doneEnvCard.appEnv?.started).toBe(true);
    expect(doneEnvCard.appEnv?.frozenFields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "API_TOKEN", sensitive: true, state: "saved" }),
        expect.objectContaining({ key: "OPTIONAL_KEY", sensitive: true, state: "cleared" }),
        expect.objectContaining({ key: "CUSTOM_SECRET", sensitive: true, state: "kept" }),
        expect.objectContaining({ key: "UPGRADE_ME", sensitive: true, state: "saved" }),
        expect.objectContaining({ key: "BRAND_NEW_SECRET", sensitive: true, state: "saved" }),
      ]),
    );

    const secretsNow = readSecrets(hob.home);
    expect(JSON.parse(secretsNow[appConfigSecretKey("my-env-app", "API_TOKEN")]!)).toBe(NEW_API_TOKEN);
    expect(secretsNow[appConfigSecretKey("my-env-app", "OPTIONAL_KEY")]).toBeUndefined();
    expect(secretsNow[appCustomEnvSecretKey("my-env-app", "CUSTOM_SECRET")]).toBe(INIT_CUSTOM_SECRET);
    expect(secretsNow[appCustomEnvSecretKey("my-env-app", "UPGRADE_ME")]).toBe(UPGRADED_SECRET);
    expect(secretsNow[appCustomEnvSecretKey("my-env-app", "BRAND_NEW_SECRET")]).toBe(BRAND_NEW_VAL);
    // Upgraded plain key removed from plain env
    expect(runtime.apps.get("my-env-app")?.env?.UPGRADE_ME).toBeUndefined();
    expect(runtime.apps.get("my-env-app")?.status).toBe("running");

    // ZERO plaintext leakage in cards.json or bus events
    const opsCardsText = cardsFileRaw(hob.home, "ops");
    const busText = JSON.stringify(busEvents);
    for (const s of [NEW_API_TOKEN, UPGRADED_SECRET, BRAND_NEW_VAL, INIT_CUSTOM_SECRET]) {
      expect(opsCardsText).not.toContain(s);
      expect(busText).not.toContain(s);
    }

    // 10. Running app save+restart & delete custom secret
    await pick(opsTools, "request_app_secrets").execute("req4", {
      app: "my-env-app",
      customEnv: [{ key: "BRAND_NEW_SECRET", required: false }],
      reason: "清理废弃自定义密钥",
    });
    const runCard = runtime.store.cards("ops").find((c) => c.appEnv?.appId === "my-env-app" && c.status === "open")!;
    expect(runCard.appEnv?.wasRunning).toBe(true);
    const delCustomRes = await answerAppEnvCard(runtime, runCard, {
      action: { kind: "save" },
      form_value: { values: {}, cleared: ["BRAND_NEW_SECRET"] },
    });
    expect(delCustomRes.status).toBe(200);
    expect(runtime.store.card(runCard.id)?.appEnv?.restarted).toBe(true);
    expect(readSecrets(hob.home)[appCustomEnvSecretKey("my-env-app", "BRAND_NEW_SECRET")]).toBeUndefined();

    // 11. Stopped app save with startAfterSave: true when ANOTHER required field is missing preserves saved secret!
    runtime.apps.stop(runtime.apps.get("my-env-app")!);
    await runtime.apps.saveConfig(runtime.apps.get("my-env-app")!, { config: { PUBLIC_URL: null, API_TOKEN: null }, restart: false }, { allowMissingRequired: true });
    await pick(opsTools, "request_app_secrets").execute("req5", {
      app: "my-env-app",
      fields: ["API_TOKEN"],
      reason: "先填令牌尝试启动",
      startAfterSave: true,
    });
    const partialCard = runtime.store.cards("ops").find((c) => c.appEnv?.appId === "my-env-app" && c.status === "open")!;
    const PARTIAL_TOKEN = "preserved-partial-secret-7777";
    const partialRes = await answerAppEnvCard(runtime, partialCard, {
      action: { kind: "save" },
      form_value: { values: { API_TOKEN: PARTIAL_TOKEN }, startAfterSave: true },
    });
    expect(partialRes.status).toBe(200);
    // Secret MUST be persisted even though startup failed due to missing PUBLIC_URL
    expect(JSON.parse(readSecrets(hob.home)[appConfigSecretKey("my-env-app", "API_TOKEN")]!)).toBe(PARTIAL_TOKEN);
    const partialDone = runtime.store.card(partialCard.id)!;
    expect(partialDone.status).toBe("done");
    expect(partialDone.appEnv?.started).toBe(false);
    expect(partialDone.appEnv?.restartError).toContain("PUBLIC_URL");

    // 12. Broken app.json shows schemaError in show_app_env
    writeFileSync(join(appDir, "app.json"), "{ invalid json");
    const brokenOut = toolText(await pick(opsTools, "show_app_env").execute("env3", { app: "my-env-app" }));
    expect(brokenOut).toContain("app.json 配置解析有误");

    // 13. Deleting app auto-expires open appEnv card
    await pick(opsTools, "request_app_secrets").execute("req6", {
      app: "my-env-app",
      customEnv: [{ key: "TEMP_KEY", required: true }],
      reason: "测试删除应用自动过期",
    });
    const toExpireCard = runtime.store.cards("ops").find((c) => c.appEnv?.appId === "my-env-app" && c.status === "open")!;
    runtime.apps.remove(runtime.apps.get("my-env-app")!);
    const afterDelete = runtime.store.card(toExpireCard.id)!;
    expect(afterDelete.status).toBe("done");
    expect(afterDelete.appEnv?.outcome).toBe("expired");
  });
});

describe("security isolation & HTTP boundaries", () => {
  it("does not expose app management, market, settings, or secret/card tools via appScriptTools", async () => {
    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    const { runtime } = hob;

    const appDir = join(hob.home, "assistants", "hob", "work", "tool-probe");
    mkdirSync(appDir, { recursive: true });
    const rec = {
      id: "tool-probe",
      name: "工具隔离探针",
      summary: "测试 appScriptTools 白名单边界",
      assistantId: "hob",
      dir: appDir,
      command: "node server.mjs",
      web: true,
      access: "private" as const,
      running: false,
      status: "stopped" as const,
      since: new Date().toISOString(),
      autostart: false,
      createdAt: new Date().toISOString(),
    };
    runtime.apps.save(rec);

    const exposedNames = (await appScriptTools(runtime, rec)).map((t) => t.name);
    for (const name of [
      // 应用管理
      "start_app", "stop_app", "show_app", "set_app_icon", "delete_app", "show_app_env", "update_app_env",
      // 市场
      "search_market_apps", "install_market_app", "search_plugins",
      // 设置
      "show_settings", "update_settings",
      // 填卡/密钥
      "request_app_secrets", "request_secret", "ask_user", "show_card",
    ]) {
      expect(exposedNames).not.toContain(name);
    }
    expect(exposedNames).toContain("$notify");
    expect(exposedNames).toContain("$handoff");
  });

  it("blocks PATCH /api/cards/:id/values (400), allows <=512KB cert on POST /api/cards/:id and rejects >512KB (413)", async () => {
    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    const { runtime } = hob;
    const httpApp = createApp(runtime, { home: hob.home });
    const cookie = await loginCookie(httpApp);

    const repo = makeSourceRepo("证书测试源", {
      "cert-app": {
        manifest: {
          id: "cert-app",
          version: "1.0.0",
          name: "证书应用",
          description: "带 64KB 证书配置项",
          run: "node server.mjs",
          web: true,
          autostart: false,
          license: "MIT",
          config: {
            CLIENT_CERT: { type: "file", title: "客户端证书", required: true, sensitive: true },
          },
        },
        files: { "server.mjs": HTTP_ECHO_APP },
      },
    });
    const sources = runtime.plugins.store.sources;
    (sources as unknown as { officialUrl: string }).officialUrl = pathToFileURL(makeSourceRepo("官方空源", {})).href;
    await sources.open();
    const src = await sources.add(pathToFileURL(repo).href);
    const tools = appTools(runtime, "hob", undefined, join(hob.home, "assistants", "hob", "work"));
    await tools.find((t) => t.name === "install_market_app")!.execute("c1", { appId: "cert-app", source: src.id, start: false });
    const installCard = runtime.store.cards("hob").find((c) => c.appInstall?.appId === "cert-app")!;

    // 1. PATCH /api/cards/:id/values returns 400 on appInstall card
    const patchInstall = await httpApp.request(`/api/cards/${installCard.id}/values`, {
      method: "PATCH",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ values: { CLIENT_CERT: "nope" } }),
    });
    expect(patchInstall.status).toBe(400);

    // 2. POST /api/cards/:id over 512KB returns 413
    const hugePayload = JSON.stringify({
      action: { kind: "install" },
      form_value: { config: { CLIENT_CERT: "A".repeat(520 * 1024) }, start: false },
    });
    const tooLarge = await httpApp.request(`/api/cards/${installCard.id}`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: hugePayload,
    });
    expect(tooLarge.status).toBe(413);

    // 3. POST /api/cards/:id with 60KB cert (<= 64KB value limit, <= 512KB body limit) succeeds!
    const cert60KB = "-----BEGIN CERT-----\n" + "X".repeat(60 * 1024) + "\n-----END CERT-----";
    const okCert = await httpApp.request(`/api/cards/${installCard.id}`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        action: { kind: "install" },
        form_value: { config: { CLIENT_CERT: cert60KB }, start: false },
      }),
    });
    expect(okCert.status).toBe(200);
    expect(JSON.parse(readSecrets(hob.home)[appConfigSecretKey("cert-app", "CLIENT_CERT")]!)).toBe(cert60KB);

    // 4. Same PATCH 400 verification for appEnv card
    await tools.find((t) => t.name === "request_app_secrets")!.execute("c2", {
      app: "cert-app",
      fields: ["CLIENT_CERT"],
      reason: "轮换证书",
    });
    const envCard = runtime.store.cards("hob").find((c) => c.appEnv?.appId === "cert-app")!;
    const patchEnv = await httpApp.request(`/api/cards/${envCard.id}/values`, {
      method: "PATCH",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ values: { CLIENT_CERT: "nope" } }),
    });
    expect(patchEnv.status).toBe(400);
  });
});
