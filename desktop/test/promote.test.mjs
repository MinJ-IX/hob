import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { DesktopAppManager } from "../desktopd/apps.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, "../desktopd/server.mjs");
const WS_MODULE_URL = import.meta.resolve("ws");

function cleanProxyEnv(base = process.env) {
  const env = { ...base };
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"]) {
    delete env[key];
  }
  return env;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function dockTokenFor(masterToken, id) {
  return crypto.createHmac("sha256", Buffer.from(masterToken, "utf8")).update(`dock:${id}`).digest("hex");
}

function writeExecutable(file, content) {
  fs.writeFileSync(file, content, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
}

async function waitFor(fn, { timeoutMs = 10_000, intervalMs = 40, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`等待超时：${label}${lastErr ? ` (${lastErr.message})` : ""}`);
}

function createMockBinDir(rootDir, dataDir) {
  const binDir = path.join(rootDir, "mock-bin");
  fs.mkdirSync(binDir, { recursive: true });
  const installedFile = path.join(dataDir, "mock-dpkg-installed.json");
  if (!fs.existsSync(installedFile)) fs.writeFileSync(installedFile, JSON.stringify(["bash"]));
  const browserPidsFile = path.join(dataDir, "mock-browser-pids.json");
  if (!fs.existsSync(browserPidsFile)) fs.writeFileSync(browserPidsFile, "{}");

  writeExecutable(
    path.join(binDir, "Xtigervnc"),
    `#!/usr/bin/env node
const t = setInterval(() => {}, 60000);
process.on("SIGTERM", () => { clearInterval(t); process.exit(0); });
process.on("SIGINT", () => { clearInterval(t); process.exit(0); });
`,
  );

  writeExecutable(
    path.join(binDir, "dbus-daemon"),
    `#!/usr/bin/env node
import fs from "node:fs";
import net from "node:net";
const addrArg = process.argv.slice(2).find((a) => a.startsWith("--address=")) || "";
const sockPath = addrArg.replace(/^--address=unix:path=/, "");
try { fs.rmSync(sockPath, { force: true }); } catch {}
const srv = net.createServer(() => {});
srv.listen(sockPath);
const stop = () => srv.close(() => { try { fs.rmSync(sockPath, { force: true }); } catch {} process.exit(0); });
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
`,
  );

  for (const daemon of ["openbox", "tint2", "xsetroot", "feh", "xclip", "wmctrl"]) {
    writeExecutable(
      path.join(binDir, daemon),
      `#!/usr/bin/env node
if (${JSON.stringify(["openbox", "tint2"].includes(daemon))}) {
  const t = setInterval(() => {}, 60000);
  process.on("SIGTERM", () => { clearInterval(t); process.exit(0); });
} else {
  process.exit(0);
}
`,
    );
  }

  writeExecutable(path.join(binDir, "hsetroot"), "#!/bin/sh\nexit 0\n");
  writeExecutable(path.join(binDir, "xprop"), "#!/bin/sh\nexit 0\n");
  writeExecutable(
    path.join(binDir, "localedef"),
    `#!/bin/sh
if [ "$1" = "--list-archive" ]; then
  printf 'zh_CN.utf8\\nen_US.utf8\\nja_JP.utf8\\n'
fi
exit 0
`,
  );
  writeExecutable(
    path.join(binDir, "xdotool"),
    `#!/bin/sh
if [ "$1" = "getdisplaygeometry" ]; then
  echo "1280 800"
fi
exit 0
`,
  );
  writeExecutable(path.join(binDir, "dpkg-query"), "#!/usr/bin/env node\nprocess.exit(0);\n");
  writeExecutable(path.join(binDir, "sudo"), "#!/usr/bin/env node\nprocess.exit(0);\n");

  writeExecutable(
    path.join(binDir, "chromium"),
    `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { WebSocketServer } from ${JSON.stringify(WS_MODULE_URL)};
const args = process.argv.slice(2);
const dirArg = args.find((a) => a.startsWith("--user-data-dir="));
const userDir = dirArg ? dirArg.slice("--user-data-dir=".length) : "";
const profile = path.basename(userDir);
const pidsFile = ${JSON.stringify(browserPidsFile)};
let pids = {};
try { pids = JSON.parse(fs.readFileSync(pidsFile, "utf8")); } catch {}
pids[profile] = process.pid;
fs.writeFileSync(pidsFile, JSON.stringify(pids));
const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/devtools/browser/mock" });
wss.on("listening", () => {
  const { port } = wss.address();
  fs.mkdirSync(userDir, { recursive: true });
  fs.writeFileSync(path.join(userDir, "DevToolsActivePort"), port + "\\n/devtools/browser/mock\\n");
});
wss.on("connection", (ws) => {
  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.method === "Browser.close") {
      ws.send(JSON.stringify({ id: msg.id, result: {} }));
      wss.close(() => process.exit(0));
      return;
    }
    if (msg.method === "Storage.getCookies") {
      ws.send(JSON.stringify({ id: msg.id, result: { cookies: [] } }));
      return;
    }
    ws.send(JSON.stringify({ id: msg.id, result: {} }));
  });
});
const stop = () => wss.close(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
`,
  );

  return { binDir, browserPidsFile };
}

async function startDesktopd({ rootDir, dataDir, binDir, token = "master-promote-token", extraEnv = {} }) {
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const assetsDir = path.join(rootDir, "assets");
  fs.mkdirSync(path.join(assetsDir, "dock"), { recursive: true });
  fs.writeFileSync(path.join(assetsDir, "wallpaper.png"), "");
  fs.writeFileSync(path.join(assetsDir, "dock", "tint2rc"), "");

  let logs = "";
  const child = spawn(process.execPath, [SERVER_PATH], {
    env: {
      ...cleanProxyEnv(),
      PATH: `${binDir}:${process.env.PATH || "/usr/bin:/bin"}`,
      DESKTOP_PORT: String(port),
      DESKTOP_DATA: dataDir,
      DESKTOP_ASSETS: assetsDir,
      DESKTOP_TOKEN: token,
      DESKTOP_LANG: "zh-CN",
      DESKTOP_BROWSER: "chromium",
      DESKTOP_RESOLUTION: "1280x800",
      DESKTOP_RUNTIME_DIR: path.join(rootDir, "runtime"),
      DESKTOP_AUTO_RESTORE_PACKAGES: "0",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (d) => { logs += d.toString("utf8"); });
  child.stderr.on("data", (d) => { logs += d.toString("utf8"); });

  async function req(method, urlPath, { body, rawBody, authToken = token } = {}) {
    const headers = {};
    if (authToken !== null) headers.authorization = `Bearer ${authToken}`;
    let payload;
    if (rawBody !== undefined) {
      payload = rawBody;
    } else if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl}${urlPath}`, { method, headers, body: payload });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    return { status: res.status, json, text };
  }

  await waitFor(
    async () => {
      if (child.exitCode !== null) throw new Error(`desktopd 提前退出 (${child.exitCode}):\n${logs}`);
      try {
        return (await req("GET", "/api/health")).status === 200;
      } catch {
        return false;
      }
    },
    { timeoutMs: 8000, label: "desktopd ready" },
  );

  async function stop() {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch {}
          resolve();
        }, 4000);
        child.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }

  return { port, baseUrl, wsUrl: `ws://127.0.0.1:${port}`, token, req, stop, getLogs: () => logs };
}

test("POST /api/screens/:id/promote: 能力声明、权限与参数校验、运行中无损零重启转正、幂等保持 keepRunning", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-desktop-promote-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const { binDir, browserPidsFile } = createMockBinDir(root, dataDir);
  const srv = await startDesktopd({ rootDir: root, dataDir, binDir });
  t.after(async () => {
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 1. /api/health 暴露 screen-promote 能力
  const health0 = await srv.req("GET", "/api/health");
  assert.equal(health0.status, 200);
  assert.ok(health0.json.capabilities.includes("screen-promote"));

  // 2. 权限与不存在的屏幕
  assert.equal((await srv.req("POST", "/api/screens/ep-missing/promote", { authToken: null, body: { title: "x" } })).status, 401);
  assert.equal((await srv.req("POST", "/api/screens/ep-missing/promote", { authToken: dockTokenFor(srv.token, "ep-missing"), body: { title: "x" } })).status, 401);
  const notFound = await srv.req("POST", "/api/screens/ep-missing/promote", { body: { title: "不存在" } });
  assert.equal(notFound.status, 404);
  assert.equal(notFound.json.error.code, "screen_not_found");

  // 3. 禁止在 promote 请求中传入不可变更或环境字段
  for (const [field, val] of [
    ["isolated", false],
    ["proxy", null],
    ["proxyUrl", "http://127.0.0.1:8888"],
    ["timezone", "Asia/Tokyo"],
    ["lang", "ja-JP"],
    ["keepRunning", true],
  ]) {
    const bad = await srv.req("POST", "/api/screens/ep-live/promote", { body: { title: "ok", [field]: val } });
    assert.equal(bad.status, 400, `field ${field} should be rejected`);
    assert.equal(bad.json.error.code, "bad_request");
  }
  assert.equal((await srv.req("POST", "/api/screens/ep-live/promote", { body: { title: 123 } })).status, 400);

  // 4. 监听 /api/events 验证广播 ephemeral: false
  const events = [];
  const ws = new WebSocket(`${srv.wsUrl}/api/events`, { headers: { authorization: `Bearer ${srv.token}` } });
  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "screens") events.push(msg.screens);
    } catch {}
  });
  await new Promise((resolve) => ws.once("open", resolve));
  t.after(() => ws.close());

  // 5. 启动带独立登录、时区、语言和文件区的运行中临时屏（含假浏览器进程）
  const startRes = await srv.req("POST", "/api/screens/ep-live/browser/start", {
    body: {
      isolated: true,
      ephemeral: true,
      title: "临时检查",
      timezone: "Asia/Tokyo",
      lang: "ja-JP",
    },
  });
  assert.equal(startRes.status, 200);
  const uploadRes = await srv.req("PUT", "/api/screens/ep-live/files/content?path=inbox/note.txt", {
    rawBody: Buffer.from("keep-this-file"),
  });
  assert.equal(uploadRes.status, 201);
  const cookieSentinel = path.join(dataDir, "profiles", "ep-live", "Default", "Cookies");
  fs.mkdirSync(path.dirname(cookieSentinel), { recursive: true });
  fs.writeFileSync(cookieSentinel, "mock-cookie-db");

  const pidsBefore = JSON.parse(fs.readFileSync(browserPidsFile, "utf8"));
  const pidBefore = pidsBefore["ep-live"];
  assert.ok(Number.isInteger(pidBefore) && pidBefore > 0);

  // 6. 原地转为长期屏
  const promoteRes = await srv.req("POST", "/api/screens/ep-live/promote", { body: { title: "东京长期工作台" } });
  assert.equal(promoteRes.status, 200);
  assert.equal(promoteRes.json.ok, true);
  assert.equal(promoteRes.json.id, "ep-live");
  assert.equal(promoteRes.json.alreadyPermanent, false);
  assert.equal(promoteRes.json.meta.ephemeral, false);
  assert.equal(promoteRes.json.meta.isolated, true);
  assert.equal(promoteRes.json.meta.timezone, "Asia/Tokyo");
  assert.equal(promoteRes.json.meta.lang, "ja-JP");
  assert.equal(promoteRes.json.meta.title, "东京长期工作台");

  // 浏览器 PID 不变（零重启），文件区与 Cookie 文件完整保留
  const pidsAfter = JSON.parse(fs.readFileSync(browserPidsFile, "utf8"));
  assert.equal(pidsAfter["ep-live"], pidBefore);
  assert.equal(fs.readFileSync(cookieSentinel, "utf8"), "mock-cookie-db");
  assert.equal(fs.readFileSync(path.join(dataDir, "files", "ep-live", "inbox", "note.txt"), "utf8"), "keep-this-file");

  // screen-meta 持久化为 ephemeral: false
  const stored = JSON.parse(fs.readFileSync(path.join(dataDir, "screen-meta", "ep-live.json"), "utf8"));
  assert.equal(stored.ephemeral, false);
  assert.equal(stored.isolated, true);
  assert.equal(stored.timezone, "Asia/Tokyo");
  assert.equal(stored.lang, "ja-JP");
  assert.equal(stored.title, "东京长期工作台");

  // 事件广播更新为 ephemeral: false
  await waitFor(
    () => events.some((list) => list.some((s) => s.id === "ep-live" && s.ephemeral === false)),
    { label: "promote broadcast event" },
  );

  // 转正后可立即开启保持运行，重复 promote 幂等且保留 keepRunning: true
  const keepRes = await srv.req("PUT", "/api/screens/ep-live/keep-running", { body: { keepRunning: true } });
  assert.equal(keepRes.status, 200);
  const idemRes = await srv.req("POST", "/api/screens/ep-live/promote", { body: { title: "东京长期工作台-v2" } });
  assert.equal(idemRes.status, 200);
  assert.equal(idemRes.json.alreadyPermanent, true);
  assert.equal(idemRes.json.meta.title, "东京长期工作台-v2");
  const storedAfterIdem = JSON.parse(fs.readFileSync(path.join(dataDir, "screen-meta", "ep-live.json"), "utf8"));
  assert.equal(storedAfterIdem.ephemeral, false);
  assert.equal(storedAfterIdem.keepRunning, true);
});

test("ep- 前缀转正后（含无 profile 目录与已停止状态）不被孤儿 GC 误删，而真正孤儿仍被清理", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-desktop-promote-gc-"));
  const dataDir = path.join(root, "data");
  const metaDir = path.join(dataDir, "screen-meta");
  const filesDir = path.join(dataDir, "files");
  fs.mkdirSync(metaDir, { recursive: true });
  fs.mkdirSync(filesDir, { recursive: true });

  const oldDate = new Date(Date.now() - 10 * 60_000);
  const oldIso = oldDate.toISOString();

  // 1) 无 profile 目录、仅 meta(ephemeral: false) + files 的 ep- 前缀长期屏（必须保留！）
  fs.writeFileSync(
    path.join(metaDir, "ep-no-profile.json"),
    JSON.stringify({
      version: 1,
      isolated: true,
      ephemeral: false,
      keepRunning: false,
      title: "无Profile长期屏",
      createdAt: oldIso,
      stoppedAt: oldIso,
    }),
  );
  fs.mkdirSync(path.join(filesDir, "ep-no-profile", "inbox"), { recursive: true });
  const keepFile = path.join(filesDir, "ep-no-profile", "inbox", "keep.txt");
  fs.writeFileSync(keepFile, "must-survive");
  fs.utimesSync(keepFile, oldDate, oldDate);
  fs.utimesSync(path.join(filesDir, "ep-no-profile", "inbox"), oldDate, oldDate);
  fs.utimesSync(path.join(filesDir, "ep-no-profile"), oldDate, oldDate);

  // 2) 对照：真正过期孤儿临时屏文件区（无 meta、无 profile、ep- 前缀，必须被清理）
  fs.mkdirSync(path.join(filesDir, "ep-orphan-tmp", "inbox"), { recursive: true });
  const orphanFile = path.join(filesDir, "ep-orphan-tmp", "inbox", "stale.txt");
  fs.writeFileSync(orphanFile, "should-be-swept");
  fs.utimesSync(orphanFile, oldDate, oldDate);
  fs.utimesSync(path.join(filesDir, "ep-orphan-tmp", "inbox"), oldDate, oldDate);
  fs.utimesSync(path.join(filesDir, "ep-orphan-tmp"), oldDate, oldDate);

  const { binDir } = createMockBinDir(root, dataDir);
  const srv = await startDesktopd({
    rootDir: root,
    dataDir,
    binDir,
    extraEnv: { DESKTOP_EPHEMERAL_ORPHAN_MINUTES: "0.01" },
  });
  t.after(async () => {
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 3) 运行后停止 → 转正 → 等待多个 GC 周期，确认 profile/meta/files 均保留
  assert.equal((await srv.req("POST", "/api/screens/ep-stopped/start", { body: { isolated: false, ephemeral: true, title: "将停屏" } })).status, 200);
  assert.equal((await srv.req("PUT", "/api/screens/ep-stopped/files/content?path=inbox/data.txt", { rawBody: Buffer.from("persist-me") })).status, 201);
  assert.equal((await srv.req("POST", "/api/screens/ep-stopped/stop")).status, 200);
  const promoteStopped = await srv.req("POST", "/api/screens/ep-stopped/promote", { body: { title: "停屏已转正" } });
  assert.equal(promoteStopped.status, 200);
  assert.equal(promoteStopped.json.meta.ephemeral, false);

  await waitFor(() => !fs.existsSync(path.join(filesDir, "ep-orphan-tmp")), {
    timeoutMs: 4000,
    label: "ep-orphan-tmp swept",
  });
  await new Promise((r) => setTimeout(r, 1200));

  assert.equal(fs.existsSync(keepFile), true, "ep-no-profile 的文件区不得被孤儿 GC 误删");
  assert.equal(fs.existsSync(path.join(metaDir, "ep-no-profile.json")), true);
  assert.equal(fs.existsSync(path.join(dataDir, "files", "ep-stopped", "inbox", "data.txt")), true);
  assert.equal(fs.existsSync(path.join(metaDir, "ep-stopped.json")), true);
});

test("apps.mjs: ep- 前缀长期屏（meta.ephemeral === false）不被识别为孤儿临时屏跳过自启", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-desktop-apps-promote-"));
  const dataDir = path.join(root, "data");
  const appsDir = path.join(dataDir, "apps");
  fs.mkdirSync(appsDir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const now = new Date().toISOString();
  fs.writeFileSync(
    path.join(dataDir, "desktop-apps.json"),
    JSON.stringify({
      version: 1,
      apps: [
        {
          id: "ep-perm-app",
          name: "Promoted Screen App",
          screenId: "ep-promoted1",
          command: "echo hi",
          cwd: dataDir,
          env: {},
          autostart: true,
          restartPolicy: "never",
          desiredState: "running",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "ep-gone-app",
          name: "Orphan Ephemeral App",
          screenId: "ep-missing99",
          command: "echo hi",
          cwd: dataDir,
          env: {},
          autostart: true,
          restartPolicy: "never",
          desiredState: "running",
          createdAt: now,
          updatedAt: now,
        },
      ],
    }),
  );

  const spawned = [];
  const manager = new DesktopAppManager({
    dataDir,
    ensureScreen: async (screenId) => {
      spawned.push(screenId);
      return { id: screenId, display: ":99", env: {} };
    },
    getScreen: () => null,
    readScreenMeta: (screenId) => (screenId === "ep-promoted1" ? { ephemeral: false } : null),
    screenExists: () => false,
    execEnvFor: () => ({ ...process.env }),
    isSudoAvailable: () => false,
  });

  await manager.startAutostartApps();
  await manager.shutdown();

  assert.deepEqual(spawned, ["ep-promoted1"], "meta.ephemeral===false 的 ep- 屏幕应正常自启，真正缺失的 ep- 屏幕仍应跳过");
});

test("POST /api/screens/:id/promote: 屏幕启动中返回 409 screen_starting，避免回滚脑裂", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-desktop-promote-starting-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const { binDir } = createMockBinDir(root, dataDir);

  const startedMarker = path.join(root, "xdotool-entered");
  const releaseMarker = path.join(root, "xdotool-release");
  writeExecutable(
    path.join(binDir, "xdotool"),
    `#!/usr/bin/env node
import fs from "node:fs";
if (process.argv[2] === "getdisplaygeometry") {
  fs.writeFileSync(${JSON.stringify(startedMarker)}, "1");
  const deadline = Date.now() + 8000;
  while (!fs.existsSync(${JSON.stringify(releaseMarker)}) && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
  }
  console.log("1280 800");
}
process.exit(0);
`,
  );

  const srv = await startDesktopd({ rootDir: root, dataDir, binDir });
  t.after(async () => {
    fs.writeFileSync(releaseMarker, "1");
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 发起启动但阻塞在 startDisplay 内的 xdotool（running.starting === true）
  const startPromise = srv.req("POST", "/api/screens/ep-starting/start", {
    body: { isolated: true, ephemeral: true, title: "启动中临时屏" },
  });
  await waitFor(() => fs.existsSync(startedMarker), { timeoutMs: 5000, label: "startDisplay entered xdotool" });

  // 启动窗口内 promote 必须返回 409 screen_starting 且不得改写 screen-meta
  const blocked = await srv.req("POST", "/api/screens/ep-starting/promote", { body: { title: "提前转正" } });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.json.error.code, "screen_starting");
  const storedDuringStart = JSON.parse(fs.readFileSync(path.join(dataDir, "screen-meta", "ep-starting.json"), "utf8"));
  assert.equal(storedDuringStart.ephemeral, true);
  assert.equal(storedDuringStart.title, "启动中临时屏");

  // 放行启动完成后状态仍为 ephemeral: true，再重试 promote 可无损成功
  fs.writeFileSync(releaseMarker, "1");
  const startRes = await startPromise;
  assert.equal(startRes.status, 200);
  const storedAfterStart = JSON.parse(fs.readFileSync(path.join(dataDir, "screen-meta", "ep-starting.json"), "utf8"));
  assert.equal(storedAfterStart.ephemeral, true);

  const okRes = await srv.req("POST", "/api/screens/ep-starting/promote", { body: { title: "启动后转正" } });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.json.alreadyPermanent, false);
  assert.equal(okRes.json.meta.ephemeral, false);
  assert.equal(okRes.json.meta.title, "启动后转正");
});
