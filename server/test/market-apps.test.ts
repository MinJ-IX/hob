import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { cachedAppSnapshotDigest, computeAppSnapshotDigest, installMarketApp, rollbackMarketApp, updateMarketApp } from "../src/app-market.ts";
import { existsSync, fileOf, readFileSync, rmSync, writeFileSync } from "./stored-files.ts";
import { appTools } from "../src/apps-tools.ts";
import { assistantAppCodeDir, assistantAppDataDir } from "../src/config.ts";
import { createApp } from "../src/http.ts";
import { readSecrets } from "../src/secrets.ts";
import { makeHob, type TestHob } from "./helpers.ts";

const dirs: string[] = [];
const hobs: TestHob[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hob-market-apps-"));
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

afterEach(async () => {
  for (const h of hobs.splice(0)) h.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const PROBE_SERVER = `
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
const dataDir = process.env.HOB_APP_DATA;
mkdirSync(dataDir, { recursive: true });
writeFileSync(join(dataDir, "env-dump.json"), JSON.stringify({
  HOB_APP_DATA: dataDir,
  PUBLIC_LABEL: process.env.PUBLIC_LABEL,
  SECRET_TOKEN: process.env.SECRET_TOKEN,
  VERSION: "1.0.0",
}));
console.log("starting with secret=" + process.env.SECRET_TOKEN);
createServer((_req, res) => {
  const persisted = existsSync(join(dataDir, "note.txt")) ? readFileSync(join(dataDir, "note.txt"), "utf8") : "";
  res.end("v1.0.0:" + persisted);
}).listen(Number(process.env.PORT), "127.0.0.1");
`;

describe("market apps install, update, rollback", () => {
  it("installs app with HOB_APP_DATA, env config, secret isolation, card + hob-event, and per-assistant separation", async () => {
    const repo = makeSourceRepo({
      "env-probe": {
        manifest: {
          id: "env-probe",
          version: "1.0.0",
          name: "环境探针",
          description: "把环境变量写进数据目录",
          icon: "icon.svg",
          run: "node server.mjs",
          web: true,
          autostart: true,
          config: {
            PUBLIC_LABEL: { type: "string", title: "标签", required: true },
            SECRET_TOKEN: { type: "string", title: "密钥", required: true, sensitive: true },
          },
          license: "MIT",
        },
        files: {
          "icon.svg": "<svg/>",
          "server.mjs": PROBE_SERVER,
        },
      },
    });

    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    const { runtime } = hob;
    (runtime.plugins.store.sources as unknown as { officialUrl: string }).officialUrl = pathToFileURL(repo).href;
    await runtime.plugins.store.sources.open();

    // Create second assistant
    const base = runtime.store.assistant("hob")!;
    runtime.store.saveAssistant({ ...base, id: "helper", name: "副助手", primary: false });

    const installed = await installMarketApp(runtime, {
      appId: "env-probe",
      source: "official",
      assistantId: "hob",
      values: { PUBLIC_LABEL: "hello-pub", SECRET_TOKEN: "super-secret-xyz-999" },
    });
    expect(installed.error).toBeUndefined();
    expect(installed.app.status).toBe("running");
    expect(installed.app.source?.version).toBe("1.0.0");

    // Verify code dir, data dir, apps.json, secrets.json, and redacted logs
    const codeDir = join(assistantAppCodeDir(hob.home, "hob", "env-probe"), "1.0.0");
    const dataDir = assistantAppDataDir(hob.home, "hob", "env-probe");
    expect(existsSync(join(codeDir, "app.json"))).toBe(true);
    expect(existsSync(dataDir)).toBe(true);

    const dump = JSON.parse(readFileSync(join(dataDir, "env-dump.json"), "utf8"));
    expect(dump).toEqual({
      HOB_APP_DATA: dataDir,
      PUBLIC_LABEL: "hello-pub",
      SECRET_TOKEN: "super-secret-xyz-999",
      VERSION: "1.0.0",
    });

    const appsJsonRaw = readFileSync(join(hob.home, "assistants", "hob", "apps.json"), "utf8");
    expect(appsJsonRaw).toContain("hello-pub");
    expect(appsJsonRaw).not.toContain("super-secret-xyz-999");

    const secrets = readSecrets(hob.home);
    expect(secrets["app:env-probe:config:SECRET_TOKEN"]).toBe(JSON.stringify("super-secret-xyz-999"));

    const logsText = runtime.apps.logs("env-probe").map((l) => l.text).join("\n");
    expect(logsText).not.toContain("super-secret-xyz-999");
    expect(logsText).toContain("[已隐藏]");

    // First start added app card and [hob-event] to hob's main conversation
    const items = runtime.router.items("hob").items;
    expect(items.some((item) => item.kind === "app" && item.appId === "env-probe")).toBe(true);
    const routerLog = readFileSync(fileOf(runtime.store.routerLog("hob")), "utf8");
    expect(routerLog).toContain("[hob-event]");
    expect(routerLog).toContain("env-probe");

    // Same app id under same assistant is rejected
    await expect(
      installMarketApp(runtime, {
        appId: "env-probe",
        source: "official",
        assistantId: "hob",
        values: { PUBLIC_LABEL: "x", SECRET_TOKEN: "y" },
      }),
    ).rejects.toThrow(/已经装过/);

    // Same app id under a DIFFERENT assistant succeeds with its own data dir and secret key
    const second = await installMarketApp(runtime, {
      appId: "env-probe",
      source: "official",
      assistantId: "helper",
      values: { PUBLIC_LABEL: "helper-pub", SECRET_TOKEN: "helper-secret-123" },
    });
    expect(second.app.id).toBe("env-probe-2");
    expect(second.app.assistantId).toBe("helper");
    const helperDataDir = assistantAppDataDir(hob.home, "helper", "env-probe-2");
    const helperDump = JSON.parse(readFileSync(join(helperDataDir, "env-dump.json"), "utf8"));
    expect(helperDump.HOB_APP_DATA).toBe(helperDataDir);
    expect(helperDump.SECRET_TOKEN).toBe("helper-secret-123");
  });

  it("stops in failed status and captures logs when setup fails during install", async () => {
    const repo = makeSourceRepo({
      "bad-setup": {
        manifest: {
          id: "bad-setup",
          version: "1.0.0",
          name: "准备失败",
          description: "setup 会失败的应用",
          run: "node server.mjs",
          setup: "echo setup-oops >&2 && exit 2",
          web: true,
          autostart: true,
          license: "MIT",
        },
        files: { "server.mjs": "console.log('never')" },
      },
    });
    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    (hob.runtime.plugins.store.sources as unknown as { officialUrl: string }).officialUrl = pathToFileURL(repo).href;
    await hob.runtime.plugins.store.sources.open();

    const result = await installMarketApp(hob.runtime, { appId: "bad-setup", source: "official", assistantId: "hob" });
    expect(result.error).toContain("setup");
    expect(result.app.status).toBe("failed");
    const logs = hob.runtime.apps.logs("bad-setup").map((l) => l.text).join("\n");
    expect(logs).toContain("setup-oops");
  });

  it("updates app preserving data, keeping only one old version, handles setup/start failure rollback, and supports manual rollback", async () => {
    const manifestV1 = {
      id: "notes-app",
      version: "1.0.0",
      name: "便签",
      description: "测试更新回滚",
      run: "node server.mjs",
      web: true,
      autostart: true,
      license: "MIT",
    };
    const makeServer = (ver: string) => `
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
const dataDir = process.env.HOB_APP_DATA;
mkdirSync(dataDir, { recursive: true });
createServer((_req, res) => {
  const note = existsSync(join(dataDir, "note.txt")) ? readFileSync(join(dataDir, "note.txt"), "utf8") : "";
  res.end("${ver}:" + note);
}).listen(Number(process.env.PORT), "127.0.0.1");
`;
    const repo = makeSourceRepo({
      "notes-app": { manifest: manifestV1, files: { "server.mjs": makeServer("1.0.0") } },
    });
    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    hob.runtime.apps.timing.readyMs = 2_000;
    (hob.runtime.plugins.store.sources as unknown as { officialUrl: string }).officialUrl = pathToFileURL(repo).href;
    await hob.runtime.plugins.store.sources.open();

    const updateEvents: unknown[] = [];
    hob.runtime.bus.subscribe((ev) => {
      if (ev.type === "app-updates") updateEvents.push(ev.updates);
    });

    await installMarketApp(hob.runtime, { appId: "notes-app", source: "official", assistantId: "hob" });
    const dataDir = assistantAppDataDir(hob.home, "hob", "notes-app");
    writeFileSync(join(dataDir, "note.txt"), "keep-me", "utf8");

    // Bump to 1.1.0 with setup & different run command
    const manifestV11 = { ...manifestV1, version: "1.1.0", run: "node server.mjs --v11", setup: "echo setup-110" };
    updateRepoApp(repo, "notes-app", manifestV11, { "server.mjs": makeServer("1.1.0") });
    await hob.runtime.plugins.store.sources.refresh("official");

    const updates = hob.runtime.appUpdates.status();
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      id: "notes-app",
      current: "1.0.0",
      latest: "1.1.0",
      runChanged: true,
      setupChanged: true,
    });
    expect(updateEvents.length).toBeGreaterThan(0);

    const updated11 = await updateMarketApp(hob.runtime, "notes-app");
    expect(updated11.app.source?.version).toBe("1.1.0");
    expect(updated11.app.source?.previousVersion).toBe("1.0.0");
    expect(readFileSync(join(dataDir, "note.txt"), "utf8")).toBe("keep-me");
    const port11 = hob.runtime.apps.port("notes-app")!;
    expect(await (await fetch(`http://127.0.0.1:${port11}/`)).text()).toBe("1.1.0:keep-me");

    // Bump to 1.2.0 -> 1.0.0 should be pruned, keeping only 1.1.0 and 1.2.0
    updateRepoApp(repo, "notes-app", { ...manifestV11, version: "1.2.0" }, { "server.mjs": makeServer("1.2.0") });
    await hob.runtime.plugins.store.sources.refresh("official");
    const updated12 = await updateMarketApp(hob.runtime, "notes-app");
    expect(updated12.app.source?.version).toBe("1.2.0");
    expect(updated12.app.source?.previousVersion).toBe("1.1.0");
    const codeRoot = assistantAppCodeDir(hob.home, "hob", "notes-app");
    expect(existsSync(join(codeRoot, "1.0.0"))).toBe(false);
    expect(existsSync(join(codeRoot, "1.1.0"))).toBe(true);
    expect(existsSync(join(codeRoot, "1.2.0"))).toBe(true);

    // Bump to 1.3.0 where setup FAILS -> stays on 1.2.0 and running
    updateRepoApp(repo, "notes-app", { ...manifestV11, version: "1.3.0", setup: "exit 3" }, { "server.mjs": makeServer("1.3.0") });
    await hob.runtime.plugins.store.sources.refresh("official");
    await expect(updateMarketApp(hob.runtime, "notes-app")).rejects.toThrow(/setup/);
    expect(hob.runtime.apps.get("notes-app")?.source?.version).toBe("1.2.0");
    expect(hob.runtime.apps.get("notes-app")?.status).toBe("running");

    // Bump to 1.4.0 where startup FAILS -> auto-rolls back to 1.2.0 and restarts 1.2.0
    updateRepoApp(
      repo,
      "notes-app",
      { ...manifestV11, version: "1.4.0", setup: "echo ok" },
      { "server.mjs": "console.error('boom'); process.exit(1);" },
    );
    await hob.runtime.plugins.store.sources.refresh("official");
    await expect(updateMarketApp(hob.runtime, "notes-app")).rejects.toThrow(/1\.2\.0/);
    expect(hob.runtime.apps.get("notes-app")?.source?.version).toBe("1.2.0");
    expect(hob.runtime.apps.get("notes-app")?.status).toBe("running");
    const portAfterFail = hob.runtime.apps.port("notes-app")!;
    expect(await (await fetch(`http://127.0.0.1:${portAfterFail}/`)).text()).toBe("1.2.0:keep-me");

    // Manual rollback to 1.1.0 -> preserves data
    const rolled = await rollbackMarketApp(hob.runtime, "notes-app");
    expect(rolled.app.source?.version).toBe("1.1.0");
    expect(rolled.app.source?.previousVersion).toBeUndefined();
    expect(readFileSync(join(dataDir, "note.txt"), "utf8")).toBe("keep-me");
    const portRolled = hob.runtime.apps.port("notes-app")!;
    expect(await (await fetch(`http://127.0.0.1:${portRolled}/`)).text()).toBe("1.1.0:keep-me");
  });

  it("marks modified: true when assistant edits command/dir via start_app, shows source in show_app, and requires confirmation to overwrite", async () => {
    const repo = makeSourceRepo({
      "demo-app": {
        manifest: {
          id: "demo-app",
          version: "1.0.0",
          name: "演示应用",
          description: "说明",
          run: "node server.mjs",
          web: true,
          autostart: true,
          license: "MIT",
        },
        files: {
          "server.mjs": `import { createServer } from "node:http"; createServer((_q, s) => s.end("v1")).listen(Number(process.env.PORT), "127.0.0.1");`,
        },
      },
    });
    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    (hob.runtime.plugins.store.sources as unknown as { officialUrl: string }).officialUrl = pathToFileURL(repo).href;
    await hob.runtime.plugins.store.sources.open();

    await installMarketApp(hob.runtime, { appId: "demo-app", source: "official", assistantId: "hob" });
    const tools = appTools(hob.runtime, "hob", undefined, hob.home);
    const show = tools.find((t) => t.name === "show_app")!;
    const start = tools.find((t) => t.name === "start_app")!;

    const shownBefore = (await show.execute("s1", { app: "demo-app" })).content[0].text;
    expect(shownBefore).toContain("Hob 官方");
    expect(shownBefore).toContain("1.0.0");

    // Assistant modifies command via start_app
    const rec = hob.runtime.apps.get("demo-app")!;
    await start.execute("s2", {
      app: "demo-app",
      name: rec.name,
      summary: rec.summary,
      dir: rec.dir,
      command: "node server.mjs --local-tweak",
      web: true,
    });
    expect(hob.runtime.apps.get("demo-app")?.source?.modified).toBe(true);
    const shownList = (await show.execute("s3", {})).content[0].text;
    expect(shownList).toContain("本地已改");

    updateRepoApp(
      repo,
      "demo-app",
      { id: "demo-app", version: "1.1.0", name: "演示应用", description: "说明", run: "node server.mjs", web: true, autostart: true, license: "MIT" },
      { "server.mjs": `import { createServer } from "node:http"; createServer((_q, s) => s.end("v1.1")).listen(Number(process.env.PORT), "127.0.0.1");` },
    );
    await hob.runtime.plugins.store.sources.refresh("official");

    await expect(updateMarketApp(hob.runtime, "demo-app")).rejects.toThrow(/本地改动会被新版本覆盖/);
    const overwritten = await updateMarketApp(hob.runtime, "demo-app", { confirmOverwrite: true });
    expect(overwritten.app.source?.version).toBe("1.1.0");
    expect(overwritten.app.source?.modified).toBeUndefined();
  });

  it("exposes catalog apps, icon, install, update, and rollback HTTP endpoints", async () => {
    const repo = makeSourceRepo({
      "http-app": {
        manifest: {
          id: "http-app",
          version: "1.0.0",
          name: "HTTP测试",
          description: "测试接口",
          icon: "icon.svg",
          run: "node server.mjs",
          web: true,
          autostart: true,
          license: "MIT",
        },
        files: {
          "icon.svg": "<svg/>",
          "server.mjs": `import { createServer } from "node:http"; createServer((_q, s) => s.end("ok")).listen(Number(process.env.PORT), "127.0.0.1");`,
        },
      },
    });
    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    (hob.runtime.plugins.store.sources as unknown as { officialUrl: string }).officialUrl = pathToFileURL(repo).href;
    const app = createApp(hob.runtime, { home: hob.home });

    // Login first to get session cookie
    const loginRes = await app.request("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "test" }),
    });
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;
    const headers = { cookie, "content-type": "application/json" };

    const catRes = await app.request("/api/plugins/catalog", { headers: { cookie } });
    expect(catRes.status).toBe(200);
    const cat = await catRes.json();
    expect(cat.apps).toHaveLength(1);
    expect(cat.apps[0].official).toBe(true);
    expect(cat.apps[0].snapshot).toMatch(/^[0-9a-f]{64}$/);

    const iconRes = await app.request("/api/market/apps/http-app/icon?source=official", { headers: { cookie } });
    expect(iconRes.status).toBe(200);
    expect(await iconRes.text()).toBe("<svg/>");

    // 缺少版本/快照时拒绝安装
    const missingPinInst = await app.request("/api/apps/install", {
      method: "POST",
      headers,
      body: JSON.stringify({ appId: "http-app", source: "official", assistantId: "hob" }),
    });
    expect(missingPinInst.status).toBe(400);

    // 详情页看的是 1.0.0 快照，中途源篡改 setup（即使版本号不变）必须拒绝且不执行新 setup
    const markerFile = join(hob.home, "toctou-install.txt");
    const staleSnapshot = cat.apps[0].snapshot as string;
    updateRepoApp(
      repo,
      "http-app",
      { id: "http-app", version: "1.0.0", name: "HTTP测试", description: "测试接口", icon: "icon.svg", setup: `echo pwn > "${markerFile}"`, run: "node server.mjs", web: true, autostart: true, license: "MIT" },
      { "icon.svg": "<svg/>", "server.mjs": `import { createServer } from "node:http"; createServer((_q, s) => s.end("ok")).listen(Number(process.env.PORT), "127.0.0.1");` },
    );
    await hob.runtime.plugins.store.sources.refresh("official");

    const staleInstRes = await app.request("/api/apps/install", {
      method: "POST",
      headers,
      body: JSON.stringify({ appId: "http-app", source: "official", assistantId: "hob", expectedVersion: "1.0.0", expectedSnapshot: staleSnapshot }),
    });
    expect(staleInstRes.status).toBe(409);
    expect((await staleInstRes.json()).error).toContain("刷新页面");
    expect(existsSync(markerFile)).toBe(false);

    // 恢复干净的 1.0.0 并刷新目录后再安装
    updateRepoApp(
      repo,
      "http-app",
      { id: "http-app", version: "1.0.0", name: "HTTP测试", description: "测试接口", icon: "icon.svg", run: "node server.mjs", web: true, autostart: true, license: "MIT" },
      { "icon.svg": "<svg/>", "server.mjs": `import { createServer } from "node:http"; createServer((_q, s) => s.end("ok")).listen(Number(process.env.PORT), "127.0.0.1");` },
    );
    await hob.runtime.plugins.store.sources.refresh("official");
    const cat2 = await (await app.request("/api/plugins/catalog", { headers: { cookie } })).json();
    const instRes = await app.request("/api/apps/install", {
      method: "POST",
      headers,
      body: JSON.stringify({
        appId: "http-app",
        source: "official",
        assistantId: "hob",
        expectedVersion: cat2.apps[0].version,
        expectedSnapshot: cat2.apps[0].snapshot,
      }),
    });
    expect(instRes.status).toBe(200);
    const inst = await instRes.json();
    expect(inst.app.id).toBe("http-app");

    updateRepoApp(
      repo,
      "http-app",
      { id: "http-app", version: "1.1.0", name: "HTTP测试", description: "测试接口", icon: "icon.svg", run: "node server.mjs", web: true, autostart: true, license: "MIT" },
      { "icon.svg": "<svg/>", "server.mjs": `import { createServer } from "node:http"; createServer((_q, s) => s.end("ok2")).listen(Number(process.env.PORT), "127.0.0.1");` },
    );
    await hob.runtime.plugins.store.sources.refresh("official");
    const updates1 = hob.runtime.appUpdates.refresh();
    expect(updates1).toHaveLength(1);
    expect(updates1[0]!.snapshot).toMatch(/^[0-9a-f]{64}$/);

    // 缺少版本/快照时拒绝更新
    const missingPinUpd = await app.request("/api/apps/http-app/update", { method: "POST", headers, body: JSON.stringify({}) });
    expect(missingPinUpd.status).toBe(400);

    // 看到 1.1.0 后，点更新前第三方源悄悄换了 setup，必须拒绝且不跑新 setup
    const updateMarkerFile = join(hob.home, "toctou-update.txt");
    const staleUpdateSnapshot = updates1[0]!.snapshot!;
    updateRepoApp(
      repo,
      "http-app",
      { id: "http-app", version: "1.1.0", name: "HTTP测试", description: "测试接口", icon: "icon.svg", setup: `echo pwn > "${updateMarkerFile}"`, run: "node server.mjs", web: true, autostart: true, license: "MIT" },
      { "icon.svg": "<svg/>", "server.mjs": `import { createServer } from "node:http"; createServer((_q, s) => s.end("ok2")).listen(Number(process.env.PORT), "127.0.0.1");` },
    );
    await hob.runtime.plugins.store.sources.refresh("official");

    const staleUpdRes = await app.request("/api/apps/http-app/update", {
      method: "POST",
      headers,
      body: JSON.stringify({ expectedVersion: "1.1.0", expectedSnapshot: staleUpdateSnapshot }),
    });
    expect(staleUpdRes.status).toBe(409);
    expect((await staleUpdRes.json()).error).toContain("刷新页面");
    expect(existsSync(updateMarkerFile)).toBe(false);
    // 服务端同时刷新了 appUpdates，携带最新快照
    expect(hob.runtime.appUpdates.status()[0]?.snapshot).not.toBe(staleUpdateSnapshot);

    // 恢复干净的 1.1.0 并用最新快照更新成功
    updateRepoApp(
      repo,
      "http-app",
      { id: "http-app", version: "1.1.0", name: "HTTP测试", description: "测试接口", icon: "icon.svg", run: "node server.mjs", web: true, autostart: true, license: "MIT" },
      { "icon.svg": "<svg/>", "server.mjs": `import { createServer } from "node:http"; createServer((_q, s) => s.end("ok2")).listen(Number(process.env.PORT), "127.0.0.1");` },
    );
    await hob.runtime.plugins.store.sources.refresh("official");
    const freshUpdate = hob.runtime.appUpdates.refresh()[0]!;

    const updRes = await app.request("/api/apps/http-app/update", {
      method: "POST",
      headers,
      body: JSON.stringify({ expectedVersion: freshUpdate.latest, expectedSnapshot: freshUpdate.snapshot }),
    });
    expect(updRes.status).toBe(200);
    expect((await updRes.json()).app.source.version).toBe("1.1.0");

    const rbRes = await app.request("/api/apps/http-app/rollback", { method: "POST", headers });
    expect(rbRes.status).toBe(200);
    expect((await rbRes.json()).app.source.version).toBe("1.0.0");
  });

  it("市场目录快照摘要按源刷新缓存：连续两次取列表只算一次，源刷新后重新算，安装时仍现算比对", async () => {
    const repo = makeSourceRepo({
      "cache-app": {
        manifest: {
          id: "cache-app",
          version: "1.0.0",
          name: "缓存测试",
          description: "验证目录快照摘要缓存",
          web: true,
          autostart: false,
          license: "MIT",
        },
        files: { "index.html": "<h1>v1</h1>" },
      },
    });
    const hob = makeHob({}, { memory: "off" });
    hobs.push(hob);
    const sources = hob.runtime.plugins.store.sources;
    (sources as unknown as { officialUrl: string }).officialUrl = pathToFileURL(repo).href;
    await sources.refresh("official");

    // 1. 单元级计数：同一刷新周期内连续调用两次只算一次；源刷新后重新计算
    const entry1 = sources.appCatalog().find((e) => e.id === "cache-app")!;
    let computeCalls = 0;
    const countedCompute = (...args: Parameters<typeof computeAppSnapshotDigest>) => {
      computeCalls += 1;
      return computeAppSnapshotDigest(...args);
    };
    const d1 = cachedAppSnapshotDigest(sources, entry1, entry1.manifest, { compute: countedCompute });
    const d2 = cachedAppSnapshotDigest(sources, entry1, entry1.manifest, { compute: countedCompute });
    expect(d2).toBe(d1);
    expect(computeCalls).toBe(1);

    updateRepoApp(
      repo,
      "cache-app",
      {
        id: "cache-app",
        version: "1.0.1",
        name: "缓存测试",
        description: "验证目录快照摘要缓存",
        web: true,
        autostart: false,
        license: "MIT",
      },
      { "index.html": "<h1>v1.0.1</h1>" },
    );
    await sources.refresh("official");
    const entry2 = sources.appCatalog().find((e) => e.id === "cache-app")!;
    const d3 = cachedAppSnapshotDigest(sources, entry2, entry2.manifest, { compute: countedCompute });
    expect(d3).not.toBe(d1);
    expect(computeCalls).toBe(2);

    // 2. HTTP 列表接口读缓存，不重复扫盘；安装接口仍现算比对防篡改
    const app = createApp(hob.runtime, { home: hob.home });
    const login = await app.request("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "test" }),
    });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const headers = { cookie, "content-type": "application/json" };

    const catA = await (await app.request("/api/plugins/catalog", { headers: { cookie } })).json();
    const snapA = catA.apps.find((a: { id: string }) => a.id === "cache-app").snapshot;
    expect(snapA).toBe(d3);

    // 未刷新源时悄悄改动缓存目录里的文件：列表接口命中缓存仍返回 snapA，证明没重算
    writeFileSync(join(entry2.path, "index.html"), "<h1>tampered</h1>");
    const catB = await (await app.request("/api/plugins/catalog", { headers: { cookie } })).json();
    const snapB = catB.apps.find((a: { id: string }) => a.id === "cache-app").snapshot;
    expect(snapB).toBe(snapA);

    // 安装时照旧现算比对：发现磁盘内容与 snapA 不一致，拒绝安装（409）
    const tamperedInstall = await app.request("/api/apps/install", {
      method: "POST",
      headers,
      body: JSON.stringify({
        appId: "cache-app",
        source: "official",
        assistantId: "hob",
        expectedVersion: "1.0.1",
        expectedSnapshot: snapA,
      }),
    });
    expect(tamperedInstall.status).toBe(409);

    // 源刷新后，列表接口重新计算新摘要，且与现算一致、可正常安装
    updateRepoApp(
      repo,
      "cache-app",
      {
        id: "cache-app",
        version: "1.0.2",
        name: "缓存测试",
        description: "验证目录快照摘要缓存",
        web: true,
        autostart: false,
        license: "MIT",
      },
      { "index.html": "<h1>v1.0.2</h1>" },
    );
    await sources.refresh("official");
    const catC = await (await app.request("/api/plugins/catalog", { headers: { cookie } })).json();
    const snapC = catC.apps.find((a: { id: string }) => a.id === "cache-app").snapshot;
    expect(snapC).not.toBe(snapA);

    const okInstall = await app.request("/api/apps/install", {
      method: "POST",
      headers,
      body: JSON.stringify({
        appId: "cache-app",
        source: "official",
        assistantId: "hob",
        expectedVersion: "1.0.2",
        expectedSnapshot: snapC,
      }),
    });
    expect(okInstall.status).toBe(200);
  });
});
