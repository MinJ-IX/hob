import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, "../desktopd/server.mjs");
const DOCK_BROWSER_PATH = path.resolve(__dirname, "../desktopd/dock-browser.mjs");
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

// 竞态测试用：核对屏的 mock 进程都被回收，没有孤儿残留
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}
function recordedPids(dataDir, screenIds) {
  let entries = [];
  try {
    entries = fs.readFileSync(path.join(dataDir, "mock-pids.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {}
  return entries.filter((e) => screenIds.includes(e.screen));
}

function writeExecutable(file, content) {
  fs.writeFileSync(file, content, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
}

function createMockBinDir(rootDir, dataDir) {
  const binDir = path.join(rootDir, "mock-bin");
  fs.mkdirSync(binDir, { recursive: true });
  const x11StateFile = path.join(dataDir, "mock-x11.json");

  // 并行安全的假 Xtigervnc：只保活进程，不绑 5901 这类固定 TCP 端口，
  // 避免其他工作树并行跑测试时抢端口；记 pid 供竞态测试核对无孤儿进程。
  writeExecutable(
    path.join(binDir, "Xtigervnc"),
    `#!/usr/bin/env node
import fs from "node:fs";
import net from "node:net";
const pidLog = ${JSON.stringify(path.join(dataDir, "mock-pids.jsonl"))};
fs.appendFileSync(pidLog, JSON.stringify({ proc: "Xtigervnc", pid: process.pid, screen: process.env.DESKTOP_SCREEN ?? null }) + "\\n");
let srv = null;
if (process.env.MOCK_VNC_BIND === "1") {
  const idx = process.argv.indexOf("-rfbport");
  const port = idx >= 0 ? Number(process.argv[idx + 1]) : 0;
  if (port > 0) {
    srv = net.createServer((sock) => { sock.on("error", () => {}); });
    srv.on("error", () => {});
    srv.listen(port, "127.0.0.1");
  }
}
const timer = setInterval(() => {}, 60000);
const stop = () => { clearInterval(timer); if (srv) srv.close(() => process.exit(0)); else process.exit(0); };
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
`,
  );

  for (const daemon of ["openbox", "tint2"]) {
    writeExecutable(
      path.join(binDir, daemon),
      `#!/usr/bin/env node
import fs from "node:fs";
const pidLog = ${JSON.stringify(path.join(dataDir, "mock-pids.jsonl"))};
fs.appendFileSync(pidLog, JSON.stringify({ proc: ${JSON.stringify(daemon)}, pid: process.pid, screen: process.env.DESKTOP_SCREEN ?? null }) + "\\n");
const timer = setInterval(() => {}, 60000);
process.on("SIGTERM", () => { clearInterval(timer); process.exit(0); });
process.on("SIGINT", () => { clearInterval(timer); process.exit(0); });
`,
    );
  }

  writeExecutable(path.join(binDir, "hsetroot"), "#!/bin/sh\nexit 0\n");

  writeExecutable(
    path.join(binDir, "localedef"),
    `#!/bin/sh
if [ "$1" = "--list-archive" ]; then
  printf 'zh_CN.utf8\\nen_US.utf8\\n'
fi
exit 0
`,
  );

  writeExecutable(
    path.join(binDir, "xdotool"),
    `#!/usr/bin/env node
import fs from "node:fs";
const stateFile = ${JSON.stringify(x11StateFile)};
const args = process.argv.slice(2);
function load() {
  try { return JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch { return { windows: {}, history: [] }; }
}
if (args[0] === "getdisplaygeometry") {
  // 竞态测试屏障：hold-start 存在时阻塞等待并写标记文件，释放后才返回几何信息
  const holdFile = ${JSON.stringify(path.join(dataDir, "hold-start"))};
  const markerFile = ${JSON.stringify(path.join(dataDir, "marker-x11"))};
  if (fs.existsSync(holdFile)) {
    fs.writeFileSync(markerFile, String(process.pid));
    while (fs.existsSync(holdFile)) await new Promise((r) => setTimeout(r, 20));
  }
  process.stdout.write("1280 800\\n");
  process.exit(0);
}
if (args[0] === "search") {
  const clsArg = args[args.length - 1] || "";
  const profile = clsArg.replace(/^\\^/, "").replace(/\\$$/, "").replace(/^hob-/, "");
  const st = load();
  const winId = "win-" + profile;
  if (st.windows[winId]) process.stdout.write(winId + "\\n");
  process.exit(0);
}
if (args[0] === "getwindowname") {
  const st = load();
  const title = st.windows[args[1]] || "";
  if (title) process.stdout.write(title + "\\n");
  process.exit(0);
}
process.exit(0);
`,
  );

  writeExecutable(
    path.join(binDir, "xprop"),
    `#!/usr/bin/env node
import fs from "node:fs";
const stateFile = ${JSON.stringify(x11StateFile)};
const args = process.argv.slice(2);
const idIdx = args.indexOf("-id");
const setIdx = args.indexOf("-set");
if (idIdx >= 0 && setIdx >= 0) {
  const winId = args[idIdx + 1];
  const value = args[setIdx + 2] ?? "";
  let st = { windows: {}, history: [] };
  try { st = JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch {}
  st.windows[winId] = value;
  st.history.push({ winId, value });
  fs.writeFileSync(stateFile, JSON.stringify(st, null, 2));
}
process.exit(0);
`,
  );

  // Mock Chromium: real local CDP WebSocket server + persistent profile-local cookies + reload log + x11 window registration
  writeExecutable(
    path.join(binDir, "chromium"),
    `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { WebSocketServer } from ${JSON.stringify(WS_MODULE_URL)};

const args = process.argv.slice(2);
const userDirArg = args.find((a) => a.startsWith("--user-data-dir="));
const classArg = args.find((a) => a.startsWith("--class="));
const userDir = userDirArg ? userDirArg.slice("--user-data-dir=".length) : "";
const profile = classArg ? classArg.slice("--class=hob-".length) : path.basename(userDir);
const cookiesFile = path.join(userDir, "mock-cookies.json");
const reloadLogFile = path.join(userDir, "mock-reloads.json");
const cdpLogFile = path.join(userDir, "mock-cdp-log.jsonl");
const x11StateFile = ${JSON.stringify(x11StateFile)};

function recordCdp(method) {
  if (method === "Storage.getCookies" || method === "Storage.setCookies" || method === "Page.reload") {
    fs.appendFileSync(cdpLogFile, JSON.stringify({ method, at: Date.now() }) + "\\n");
  }
}

function loadCookies() {
  try { return JSON.parse(fs.readFileSync(cookiesFile, "utf8")); } catch { return []; }
}
function saveCookies(list) {
  fs.writeFileSync(cookiesFile, JSON.stringify(list, null, 2));
}
function cookieKey(c) {
  return [c.name, c.domain, c.path, c.partitionKey ?? ""].join("\\u0000");
}
function recordReload(url) {
  let list = [];
  try { list = JSON.parse(fs.readFileSync(reloadLogFile, "utf8")); } catch {}
  list.push({ url, at: Date.now() });
  fs.writeFileSync(reloadLogFile, JSON.stringify(list, null, 2));
}
function registerWindow() {
  let st = { windows: {}, history: [] };
  try { st = JSON.parse(fs.readFileSync(x11StateFile, "utf8")); } catch {}
  const winId = "win-" + profile;
  if (!st.windows[winId]) st.windows[winId] = "Example Page";
  fs.writeFileSync(x11StateFile, JSON.stringify(st, null, 2));
}
function unregisterWindow() {
  try {
    const st = JSON.parse(fs.readFileSync(x11StateFile, "utf8"));
    delete st.windows["win-" + profile];
    fs.writeFileSync(x11StateFile, JSON.stringify(st, null, 2));
  } catch {}
}

// 记 pid（竞态测试核对 chromium 被回收）；hold-browser 存在时就绪前阻塞并写标记文件
const pidLog = ${JSON.stringify(path.join(dataDir, "mock-pids.jsonl"))};
fs.appendFileSync(pidLog, JSON.stringify({ proc: "chromium", pid: process.pid, screen: profile }) + "\\n");
const holdFile = ${JSON.stringify(path.join(dataDir, "hold-browser"))};
const markerFile = ${JSON.stringify(path.join(dataDir, "marker-browser"))};
if (fs.existsSync(holdFile)) {
  fs.writeFileSync(markerFile, String(process.pid));
  while (fs.existsSync(holdFile)) await new Promise((r) => setTimeout(r, 20));
}

const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/devtools/browser/mock" });
wss.on("listening", () => {
  const { port } = wss.address();
  registerWindow();
  fs.writeFileSync(path.join(userDir, "DevToolsActivePort"), port + "\\n/devtools/browser/mock\\n");
});

wss.on("connection", (ws) => {
  ws.on("message", (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    const { id, method, params = {} } = msg;
    recordCdp(method);
    if (method === "Storage.getCookies") {
      ws.send(JSON.stringify({ id, result: { cookies: loadCookies() } }));
      return;
    }
    if (method === "Storage.setCookies") {
      const map = new Map(loadCookies().map((c) => [cookieKey(c), c]));
      for (const c of params.cookies ?? []) {
        const key = cookieKey(c);
        if (c.expires === 0) map.delete(key);
        else map.set(key, c);
      }
      saveCookies([...map.values()]);
      ws.send(JSON.stringify({ id, result: {} }));
      return;
    }
    if (method === "Target.getTargets") {
      ws.send(JSON.stringify({ id, result: { targetInfos: [{ targetId: "page-1", type: "page", url: "https://shop.example/home" }] } }));
      return;
    }
    if (method === "Target.attachToTarget") {
      ws.send(JSON.stringify({ id, result: { sessionId: "sess-1" } }));
      return;
    }
    if (method === "Page.reload") {
      recordReload("https://shop.example/home");
      ws.send(JSON.stringify({ id, result: {} }));
      return;
    }
    if (method === "Browser.close") {
      ws.send(JSON.stringify({ id, result: {} }));
      unregisterWindow();
      for (const client of wss.clients) client.terminate();
      wss.close(() => process.exit(0));
      return;
    }
    ws.send(JSON.stringify({ id, result: {} }));
  });
});

process.on("SIGTERM", () => { unregisterWindow(); for (const c of wss.clients) c.terminate(); wss.close(() => process.exit(0)); });
process.on("SIGINT", () => { unregisterWindow(); for (const c of wss.clients) c.terminate(); wss.close(() => process.exit(0)); });
`,
  );

  return { binDir, x11StateFile };
}

async function waitFor(fn, { timeoutMs = 8000, intervalMs = 50, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`等待超时：${label}${lastErr ? ` (${lastErr.message})` : ""}`);
}

async function cdpCall(wsUrl, token, method, params = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${token}` } });
    const timer = setTimeout(() => { ws.terminate(); reject(new Error(`CDP ${method} 超时`)); }, 5000);
    ws.on("open", () => ws.send(JSON.stringify({ id: 1, method, params })));
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.id !== 1) return;
      clearTimeout(timer);
      ws.close();
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    });
    ws.on("error", (err) => { clearTimeout(timer); reject(err); });
  });
}

async function startDesktopd({ dataDir, binDir, token = "master-secret-token", extraEnv = {} }) {
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}`;
  let stderr = "";
  const child = spawn(process.execPath, [SERVER_PATH], {
    env: {
      ...cleanProxyEnv(),
      PATH: `${binDir}:${process.env.PATH}`,
      DESKTOP_DATA: dataDir,
      DESKTOP_PORT: String(port),
      DESKTOP_TOKEN: token,
      DESKTOP_BROWSER: "chromium",
      DESKTOP_LANG: "zh-CN",
      TZ: "UTC",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (d) => { stderr += d.toString(); });

  let exitedError = null;
  child.once("exit", (code, sig) => {
    exitedError = new Error(`desktopd 提前退出 code=${code} sig=${sig}: ${stderr}`);
  });

  await waitFor(async () => {
    if (exitedError) return true;
    const res = await fetch(`${baseUrl}/api/health`, { headers: { Authorization: `Bearer ${token}` } });
    return res.status === 200;
  }, { timeoutMs: 8000, label: "desktopd /api/health" });
  if (exitedError) throw exitedError;

  async function req(method, route, { body, rawBody, authToken = token } = {}) {
    const headers = {};
    if (authToken !== null) headers.Authorization = `Bearer ${authToken}`;
    let payload;
    if (rawBody !== undefined) {
      payload = rawBody;
    } else if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl}${route}`, { method, headers, body: payload });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    return { status: res.status, text, json };
  }

  async function stop() {
    if (child.exitCode !== null) return;
    child.kill("SIGTERM");
    await new Promise((resolve) => {
      const t = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} resolve(); }, 5000);
      child.once("exit", () => { clearTimeout(t); resolve(); });
    });
  }

  return { port, baseUrl, wsUrl, token, child, req, stop, getStderr: () => stderr };
}

test("向后兼容、capabilities/events 字段、dockToken 权限边界与 PATCH /meta", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-desktop-compat-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const { binDir } = createMockBinDir(root, dataDir);
  const srv = await startDesktopd({ dataDir, binDir });
  t.after(async () => {
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // WS /api/events 首次和更新消息均携带 isolated / ephemeral
  const events = [];
  const evWs = new WebSocket(`${srv.wsUrl}/api/events`, { headers: { Authorization: `Bearer ${srv.token}` } });
  await new Promise((resolve, reject) => {
    evWs.once("message", (m) => { events.push(JSON.parse(m.toString())); resolve(); });
    evWs.once("error", reject);
  });
  evWs.on("message", (m) => events.push(JSON.parse(m.toString())));
  t.after(() => evWs.close());

  const health0 = await srv.req("GET", "/api/health");
  assert.equal(health0.status, 200);
  for (const cap of ["screen-delete", "screen-isolation", "screen-ephemeral"]) {
    assert.ok(health0.json.capabilities.includes(cap), `missing capability ${cap}`);
  }

  // 空 body start / browser/start 100% 向后兼容且不写 meta
  assert.equal((await srv.req("POST", "/api/screens/legacy/start")).status, 200);
  assert.equal((await srv.req("POST", "/api/screens/legacy/browser/start")).status, 200);
  assert.equal(fs.existsSync(path.join(dataDir, "screen-meta", "legacy.json")), false);

  const health1 = await srv.req("GET", "/api/health");
  const legacyScreen = health1.json.screens.find((s) => s.id === "legacy");
  assert.equal(legacyScreen.running, true);
  assert.equal(legacyScreen.browserRunning, true);
  assert.equal(legacyScreen.isolated, false);
  assert.equal(legacyScreen.ephemeral, false);

  await waitFor(() => events.some((e) => e.screens?.some((s) => s.id === "legacy" && s.isolated === false && s.ephemeral === false)), { label: "WS legacy screen event" });

  // dockToken 权限边界 + 真实 dock-browser.mjs 启动验证
  const dockTok = dockTokenFor(srv.token, "legacy");
  assert.equal((await srv.req("POST", "/api/screens/legacy/browser/start", { authToken: dockTok })).status, 200);
  assert.equal((await srv.req("POST", "/api/screens/legacy/browser/focus", { authToken: dockTok })).status, 200);
  const dockExit = await new Promise((resolve) => {
    const p = spawn(process.execPath, [DOCK_BROWSER_PATH], {
      env: { ...cleanProxyEnv(), DESKTOP_SCREEN: "legacy", DESKTOP_DOCK_TOKEN: dockTok, DESKTOP_PORT: String(srv.port) },
      stdio: "ignore",
    });
    p.once("exit", resolve);
  });
  assert.equal(dockExit, 0);
  // 带 body（哪怕空对象或字段）调 browser/start 必须被拒
  assert.equal((await srv.req("POST", "/api/screens/legacy/browser/start", { authToken: dockTok, body: { isolated: false } })).status, 403);
  assert.equal((await srv.req("POST", "/api/screens/legacy/browser/start", { authToken: dockTok, rawBody: "{}" })).status, 403);
  // 跨屏、DELETE、PATCH /meta 均返回 401
  assert.equal((await srv.req("POST", "/api/screens/other/browser/start", { authToken: dockTok })).status, 401);
  assert.equal((await srv.req("DELETE", "/api/screens/legacy", { authToken: dockTok })).status, 401);
  assert.equal((await srv.req("PATCH", "/api/screens/legacy/meta", { authToken: dockTok, body: { title: "nope" } })).status, 401);

  // 非法参数校验返回 400
  assert.equal((await srv.req("POST", "/api/screens/badopts/start", { body: { isolated: "true" } })).status, 400);
  assert.equal((await srv.req("POST", "/api/screens/badopts/start", { body: { ephemeral: 1 } })).status, 400);
  assert.equal((await srv.req("POST", "/api/screens/badopts/start", { body: { title: 123 } })).status, 400);
  assert.equal((await srv.req("POST", "/api/screens/badopts/start", { rawBody: "[]" })).status, 400);
  assert.equal((await srv.req("POST", "/api/screens/badopts/start", { rawBody: "{bad" })).status, 400);

  // PATCH /meta 允许更新 title，拒绝修改 isolated/ephemeral，不存在屏幕返回 404
  assert.equal((await srv.req("PATCH", "/api/screens/missing/meta", { body: { title: "x" } })).status, 404);
  const patched = await srv.req("PATCH", "/api/screens/legacy/meta", { body: { title: "主工作台" } });
  assert.equal(patched.status, 200);
  assert.deepEqual(patched.json, { isolated: false, ephemeral: false, title: "主工作台" });
  const metaMode = fs.statSync(path.join(dataDir, "screen-meta", "legacy.json")).mode & 0o777;
  assert.equal(metaMode, 0o600);
  assert.equal((await srv.req("PATCH", "/api/screens/legacy/meta", { body: { isolated: true } })).status, 400);
  assert.equal((await srv.req("PATCH", "/api/screens/legacy/meta", { body: { ephemeral: true } })).status, 400);
});

test("双向 Cookie 隔离、休眠与重启保持隔离、409 不可变冲突校验与 browser/sync 跳过", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-desktop-iso-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const { binDir } = createMockBinDir(root, dataDir);
  let srv = await startDesktopd({ dataDir, binDir });
  t.after(async () => {
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 1. 启动主共享屏 main 与第二个共享屏 shared2，在 main 写入共享 cookie
  assert.equal((await srv.req("POST", "/api/screens/main/browser/start")).status, 200);
  await cdpCall(`${srv.wsUrl}/cdp/main`, srv.token, "Storage.setCookies", {
    cookies: [{ name: "sid", value: "shared-A", domain: "shop.example", path: "/" }],
  });
  const syncMain = await srv.req("POST", "/api/screens/main/browser/sync");
  assert.equal(syncMain.status, 200);
  assert.equal(syncMain.json.cookies, 1);

  assert.equal((await srv.req("POST", "/api/screens/shared2/browser/start")).status, 200);
  const shared2Cookies = await cdpCall(`${srv.wsUrl}/cdp/shared2`, srv.token, "Storage.getCookies");
  assert.ok(shared2Cookies.cookies.some((c) => c.name === "sid" && c.value === "shared-A"));

  // 2. 启动独立登录屏 iso-1，验证 meta 位置与权限、不继承共享 cookie
  const startIso = await srv.req("POST", "/api/screens/iso-1/browser/start", {
    body: { isolated: true, title: "客户B后台" },
  });
  assert.equal(startIso.status, 200);
  const metaPath = path.join(dataDir, "screen-meta", "iso-1.json");
  assert.equal(fs.existsSync(metaPath), true);
  assert.equal(fs.statSync(metaPath).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(path.join(dataDir, "profiles", "iso-1", "iso-1.json")), false);

  const isoCookies0 = await cdpCall(`${srv.wsUrl}/cdp/iso-1`, srv.token, "Storage.getCookies");
  assert.deepEqual(isoCookies0.cookies, []);

  // 3. 在 iso-1 写入独立账号 cookie；手动 sync 返回 { cookies: 0, skipped: true } 且不污染全局
  await cdpCall(`${srv.wsUrl}/cdp/iso-1`, srv.token, "Storage.setCookies", {
    cookies: [{ name: "sid", value: "isolated-B", domain: "shop.example", path: "/" }],
  });
  const syncIso = await srv.req("POST", "/api/screens/iso-1/browser/sync");
  assert.equal(syncIso.status, 200);
  assert.deepEqual(syncIso.json, { cookies: 0, skipped: true });

  // 4. 在 main 更新共享 cookie：shared2 收到推送，iso-1 既不收到 cookie 也不收到刷新
  await cdpCall(`${srv.wsUrl}/cdp/main`, srv.token, "Storage.setCookies", {
    cookies: [{ name: "sid", value: "shared-A2", domain: "shop.example", path: "/" }],
  });
  await srv.req("POST", "/api/screens/main/browser/sync");
  const shared2After = await cdpCall(`${srv.wsUrl}/cdp/shared2`, srv.token, "Storage.getCookies");
  assert.equal(shared2After.cookies.find((c) => c.name === "sid")?.value, "shared-A2");

  const isoAfterPush = await cdpCall(`${srv.wsUrl}/cdp/iso-1`, srv.token, "Storage.getCookies");
  assert.deepEqual(isoAfterPush.cookies.map((c) => c.value), ["isolated-B"]);
  assert.equal(fs.existsSync(path.join(dataDir, "profiles", "iso-1", "mock-reloads.json")), false);

  // 5. 等过一轮 5 秒定时同步，验证 iso-1 仍未污染 shared-login/cookies.json 且未被覆盖
  await new Promise((r) => setTimeout(r, 5500));
  const sharedStoreJson = JSON.parse(fs.readFileSync(path.join(dataDir, "shared-login", "cookies.json"), "utf8"));
  assert.equal(sharedStoreJson.cookies.find((c) => c.name === "sid")?.value, "shared-A2");
  assert.equal(sharedStoreJson.cookies.some((c) => c.value === "isolated-B"), false);
  const sharedStateJson = JSON.parse(fs.readFileSync(path.join(dataDir, "shared-login", "state.json"), "utf8"));
  assert.equal(Object.hasOwn(sharedStateJson.profiles, "iso-1"), false);

  // 6. 冲突校验：iso-1 改 isolated: false 返回 409；既有无 meta 的共享 profile (main) 改 isolated: true 返回 409
  const conflictIso = await srv.req("POST", "/api/screens/iso-1/start", { body: { isolated: false } });
  assert.equal(conflictIso.status, 409);
  assert.equal(conflictIso.json.error.code, "screen_isolation_mismatch");

  assert.equal((await srv.req("POST", "/api/screens/main/stop")).status, 200);
  const conflictLegacy = await srv.req("POST", "/api/screens/main/start", { body: { isolated: true } });
  assert.equal(conflictLegacy.status, 409);
  assert.equal(conflictLegacy.json.error.code, "screen_isolation_mismatch");
  // 既有无 meta 的共享主屏以 isolated: false 启动合法
  assert.equal((await srv.req("POST", "/api/screens/main/start", { body: { isolated: false, ephemeral: false, title: "主屏" } })).status, 200);

  // 7. 休眠停屏 + 重启 desktopd 后，空 body（或 dockToken）重开 iso-1 依然保持隔离且不泄漏 cookie
  assert.equal((await srv.req("POST", "/api/screens/iso-1/stop")).status, 200);
  const stoppedMeta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  assert.equal(typeof stoppedMeta.stoppedAt, "string");
  const sharedAfterStop = JSON.parse(fs.readFileSync(path.join(dataDir, "shared-login", "cookies.json"), "utf8"));
  assert.equal(sharedAfterStop.cookies.some((c) => c.value === "isolated-B"), false);

  await srv.stop();
  srv = await startDesktopd({ dataDir, binDir });
  // 重启后不传 isolated 启动 iso-1，应严格沿用磁盘 meta 的 isolated: true
  assert.equal((await srv.req("POST", "/api/screens/iso-1/start")).status, 200);
  const isoDockTok = dockTokenFor(srv.token, "iso-1");
  assert.equal((await srv.req("POST", "/api/screens/iso-1/browser/start", { authToken: isoDockTok })).status, 200);

  const healthAfterRestart = await srv.req("GET", "/api/health");
  const isoHealth = healthAfterRestart.json.screens.find((s) => s.id === "iso-1");
  assert.equal(isoHealth.isolated, true);
  assert.equal(isoHealth.ephemeral, false);

  const isoReopenedCookies = await cdpCall(`${srv.wsUrl}/cdp/iso-1`, srv.token, "Storage.getCookies");
  assert.deepEqual(isoReopenedCookies.cookies.map((c) => c.value), ["isolated-B"]);
  assert.equal((await srv.req("POST", "/api/screens/iso-1/browser/start", { body: { isolated: false } })).status, 409);
});

test("DELETE /api/screens/:id 停屏删目录与 meta、forgetProfile、保留共享 Cookie 本体、幂等与符号链接防护", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-desktop-del-"));
  const dataDir = path.join(root, "data");
  const outsideDir = path.join(root, "outside-secret");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  const outsideFile = path.join(outsideDir, "keep.txt");
  fs.writeFileSync(outsideFile, "precious");
  const { binDir } = createMockBinDir(root, dataDir);
  const srv = await startDesktopd({ dataDir, binDir });
  t.after(async () => {
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 共享屏 a 与 b 登录同步后删除运行中的 b
  assert.equal((await srv.req("POST", "/api/screens/a/browser/start")).status, 200);
  assert.equal((await srv.req("POST", "/api/screens/b/browser/start", { body: { isolated: false, ephemeral: true, title: "临时屏" } })).status, 200);
  await cdpCall(`${srv.wsUrl}/cdp/b`, srv.token, "Storage.setCookies", {
    cookies: [{ name: "shared_from_b", value: "keep-me", domain: "shop.example", path: "/" }],
  });

  const delB = await srv.req("DELETE", "/api/screens/b");
  assert.equal(delB.status, 200);
  assert.deepEqual(delB.json, { deleted: true });
  assert.equal(fs.existsSync(path.join(dataDir, "profiles", "b")), false);
  assert.equal(fs.existsSync(path.join(dataDir, "screen-meta", "b.json")), false);

  // shared-login/state.json 已清除 b，但 cookies.json 保留共享 Cookie 本体
  const state = JSON.parse(fs.readFileSync(path.join(dataDir, "shared-login", "state.json"), "utf8"));
  assert.equal(Object.hasOwn(state.profiles, "b"), false);
  assert.equal(state.profiles.a, true);
  const sharedCookies = JSON.parse(fs.readFileSync(path.join(dataDir, "shared-login", "cookies.json"), "utf8"));
  assert.ok(sharedCookies.cookies.some((c) => c.name === "shared_from_b" && c.value === "keep-me"));

  // 独立屏 iso-del 带本地 cookie 删除时不得污染 shared-login/cookies.json
  assert.equal((await srv.req("POST", "/api/screens/iso-del/browser/start", { body: { isolated: true, ephemeral: true } })).status, 200);
  await cdpCall(`${srv.wsUrl}/cdp/iso-del`, srv.token, "Storage.setCookies", {
    cookies: [{ name: "iso_only", value: "secret-iso", domain: "shop.example", path: "/" }],
  });
  const delIso = await srv.req("DELETE", "/api/screens/iso-del");
  assert.equal(delIso.status, 200);
  assert.deepEqual(delIso.json, { deleted: true });
  assert.equal(fs.existsSync(path.join(dataDir, "profiles", "iso-del")), false);
  assert.equal(fs.existsSync(path.join(dataDir, "screen-meta", "iso-del.json")), false);
  const sharedAfterIsoDel = JSON.parse(fs.readFileSync(path.join(dataDir, "shared-login", "cookies.json"), "utf8"));
  assert.equal(sharedAfterIsoDel.cookies.some((c) => c.name === "iso_only"), false);

  // 重复删除与删除不存在屏幕均幂等返回 200 { deleted: false }
  const delB2 = await srv.req("DELETE", "/api/screens/b");
  assert.equal(delB2.status, 200);
  assert.deepEqual(delB2.json, { deleted: false });
  const delNever = await srv.req("DELETE", "/api/screens/never-existed");
  assert.equal(delNever.status, 200);
  assert.deepEqual(delNever.json, { deleted: false });

  // 非法屏幕 ID 与路径穿越/符号链接攻击防护
  for (const badId of ["bad_id", "UPPER", "..%2Foutside", "a".repeat(65)]) {
    const r = await srv.req("DELETE", `/api/screens/${badId}`);
    assert.equal(r.status, 400, `期望拒绝非法 ID ${badId}`);
    assert.equal(r.json.error.code, "bad_profile");
  }
  const rawTraversalStatus = await new Promise((resolve, reject) => {
    const r = http.request(
      { host: "127.0.0.1", port: srv.port, method: "DELETE", path: "/api/screens/%2e%2e", headers: { Authorization: `Bearer ${srv.token}` } },
      (res) => { res.resume(); resolve(res.statusCode); },
    );
    r.on("error", reject);
    r.end();
  });
  assert.ok(rawTraversalStatus === 400 || rawTraversalStatus === 404);

  fs.symlinkSync(outsideDir, path.join(dataDir, "profiles", "sym-prof"));
  const delSymProf = await srv.req("DELETE", "/api/screens/sym-prof");
  assert.equal(delSymProf.status, 400);
  assert.equal(delSymProf.json.error.code, "bad_profile");
  assert.equal(fs.existsSync(outsideFile), true);

  fs.symlinkSync(outsideFile, path.join(dataDir, "screen-meta", "sym-meta.json"));
  const delSymMeta = await srv.req("DELETE", "/api/screens/sym-meta");
  assert.equal(delSymMeta.status, 400);
  assert.equal(delSymMeta.json.error.code, "bad_profile");
  assert.equal(fs.existsSync(outsideFile), true);
});

test("孤儿临时屏 GC 清理已停屏超时临时目录，不误删运行中临时屏和非临时屏", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-desktop-gc-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(path.join(dataDir, "profiles", "ep-crash"), { recursive: true });
  fs.mkdirSync(path.join(dataDir, "screen-meta"), { recursive: true });
  // 模拟进程崩溃遗留：stoppedAt 为 null 但 createdAt 已过期
  fs.writeFileSync(
    path.join(dataDir, "screen-meta", "ep-crash.json"),
    JSON.stringify({
      version: 1,
      isolated: true,
      ephemeral: true,
      title: "崩溃残留",
      createdAt: new Date(Date.now() - 60_000).toISOString(),
      stoppedAt: null,
    }),
  );

  const { binDir } = createMockBinDir(root, dataDir);
  const srv = await startDesktopd({
    dataDir,
    binDir,
    extraEnv: { DESKTOP_EPHEMERAL_ORPHAN_MINUTES: "0.01", DESKTOP_IDLE_MINUTES: "30" }, // 0.6s 阈值，每 300ms 扫一次
  });
  t.after(async () => {
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 启动即清理掉 ep-crash
  await waitFor(() => !fs.existsSync(path.join(dataDir, "profiles", "ep-crash")) && !fs.existsSync(path.join(dataDir, "screen-meta", "ep-crash.json")), {
    timeoutMs: 3000,
    label: "ep-crash orphan swept",
  });

  // 1) 创建并停掉的临时屏 ep-stopped -> 超过阈值后自动清理
  assert.equal((await srv.req("POST", "/api/screens/ep-stopped/browser/start", { body: { isolated: false, ephemeral: true } })).status, 200);
  assert.equal((await srv.req("POST", "/api/screens/ep-stopped/stop")).status, 200);
  // 2) 创建并保持运行的临时屏 ep-running -> 不被误删
  assert.equal((await srv.req("POST", "/api/screens/ep-running/browser/start", { body: { isolated: true, ephemeral: true } })).status, 200);
  // 3) 创建并停掉的持久屏 perm-stopped -> 不被删
  assert.equal((await srv.req("POST", "/api/screens/perm-stopped/browser/start", { body: { isolated: true, ephemeral: false } })).status, 200);
  assert.equal((await srv.req("POST", "/api/screens/perm-stopped/stop")).status, 200);

  await waitFor(() => !fs.existsSync(path.join(dataDir, "profiles", "ep-stopped")) && !fs.existsSync(path.join(dataDir, "screen-meta", "ep-stopped.json")), {
    timeoutMs: 4000,
    label: "ep-stopped orphan swept",
  });

  // 再等一轮确保运行中临时屏和持久屏均完好
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(fs.existsSync(path.join(dataDir, "profiles", "ep-running")), true);
  assert.equal(fs.existsSync(path.join(dataDir, "screen-meta", "ep-running.json")), true);
  assert.equal(fs.existsSync(path.join(dataDir, "profiles", "perm-stopped")), true);
  assert.equal(fs.existsSync(path.join(dataDir, "screen-meta", "perm-stopped.json")), true);

  const health = await srv.req("GET", "/api/health");
  assert.equal(health.json.screens.some((s) => s.id === "ep-stopped"), false);
  assert.equal(health.json.screens.some((s) => s.id === "ep-running" && s.running && s.ephemeral), true);
  assert.equal(health.json.screens.some((s) => s.id === "perm-stopped" && !s.running && !s.ephemeral), true);
});

test("自定义标题展示、非法字符/换行清理、64 字裁剪与 PATCH 动态改标题不叠前缀", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-desktop-title-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const { binDir, x11StateFile } = createMockBinDir(root, dataDir);
  const srv = await startDesktopd({ dataDir, binDir });
  t.after(async () => {
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const dirtyTitle = `  客户B\r\n\t后台\x00\x1b${"测".repeat(80)}  `;
  assert.equal((await srv.req("POST", "/api/screens/sc-title/browser/start", { body: { isolated: true, title: dirtyTitle } })).status, 200);

  const savedMeta = JSON.parse(fs.readFileSync(path.join(dataDir, "screen-meta", "sc-title.json"), "utf8"));
  assert.equal(Array.from(savedMeta.title).length, 64);
  assert.doesNotMatch(savedMeta.title, /[\r\n\t\x00-\x1f\x7f-\x9f]/);
  assert.ok(savedMeta.title.startsWith("客户B 后台测"));

  // 等待 startBrowserTitles (3s tick) 写入 _NET_WM_NAME
  await waitFor(() => {
    try {
      const st = JSON.parse(fs.readFileSync(x11StateFile, "utf8"));
      return st.windows["win-sc-title"] === `${savedMeta.title} 的浏览器 — Example Page`;
    } catch { return false; }
  }, { timeoutMs: 6000, label: "initial custom window title" });

  // 通过 PATCH 更新标题，验证新前缀替换旧前缀而不叠双层
  const patchRes = await srv.req("PATCH", "/api/screens/sc-title/meta", { body: { title: "对账\n工作台" } });
  assert.equal(patchRes.status, 200);
  assert.equal(patchRes.json.title, "对账 工作台");

  await waitFor(() => {
    try {
      const st = JSON.parse(fs.readFileSync(x11StateFile, "utf8"));
      return st.windows["win-sc-title"] === "对账 工作台 的浏览器 — Example Page";
    } catch { return false; }
  }, { timeoutMs: 6000, label: "updated custom window title" });

  // 清空标题后回退到 <id> 的浏览器
  const clearRes = await srv.req("PATCH", "/api/screens/sc-title/meta", { body: { title: "   \n\t  " } });
  assert.equal(clearRes.status, 200);
  assert.equal(clearRes.json.title, null);

  await waitFor(() => {
    try {
      const st = JSON.parse(fs.readFileSync(x11StateFile, "utf8"));
      return st.windows["win-sc-title"] === "sc-title 的浏览器 — Example Page";
    } catch { return false; }
  }, { timeoutMs: 6000, label: "fallback screen id window title" });
});

test("非法的 DESKTOP_EPHEMERAL_ORPHAN_MINUTES 启动即报错退出", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-desktop-bad-env-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const { binDir } = createMockBinDir(root, dataDir);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  for (const badVal of ["0", "-5", "abc"]) {
    const port = await getFreePort();
    let stderr = "";
    const code = await new Promise((resolve) => {
      const child = spawn(process.execPath, [SERVER_PATH], {
        env: {
          ...cleanProxyEnv(),
          PATH: `${binDir}:${process.env.PATH}`,
          DESKTOP_DATA: dataDir,
          DESKTOP_PORT: String(port),
          DESKTOP_TOKEN: "test-token",
          DESKTOP_EPHEMERAL_ORPHAN_MINUTES: badVal,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stderr.on("data", (d) => { stderr += d.toString(); });
      child.once("exit", (c) => resolve(c));
    });
    assert.notEqual(code, 0, `期望非法值 ${badVal} 拒绝启动`);
    assert.match(stderr, /DESKTOP_EPHEMERAL_ORPHAN_MINUTES/);
  }
});

test("达到 DESKTOP_MAX_SCREENS 返回 429 时不写入残留 screen-meta", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-desktop-cap-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const { binDir } = createMockBinDir(root, dataDir);
  const srv = await startDesktopd({ dataDir, binDir, extraEnv: { DESKTOP_MAX_SCREENS: "1" } });
  t.after(async () => {
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  assert.equal((await srv.req("POST", "/api/screens/s1/start")).status, 200);
  const full = await srv.req("POST", "/api/screens/s2/start", { body: { isolated: true, ephemeral: true, title: "被拒屏" } });
  assert.equal(full.status, 429);
  assert.equal(full.json.error.code, "too_many_screens");
  assert.equal(fs.existsSync(path.join(dataDir, "screen-meta", "s2.json")), false);
});

test("损坏的 screen-meta 防降级：start/browser/start（含 dockToken）/PATCH meta 一律 500 bad_screen_meta", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-desktop-badmeta-"));
  const dataDir = path.join(root, "data");
  const metaDir = path.join(dataDir, "screen-meta");
  fs.mkdirSync(metaDir, { recursive: true });
  const broken = {
    "bad-json-1": "{oops", // 非法 JSON
    "bad-json-2": "\"just a string\"", // 非对象 JSON（字符串）
    "bad-json-3": "[1,2,3]", // 非对象 JSON（数组）
    "bad-version": JSON.stringify({ version: 2, isolated: false, ephemeral: false, title: "旧版本" }), // version !== 1
  };
  for (const [id, content] of Object.entries(broken)) fs.writeFileSync(path.join(metaDir, `${id}.json`), content);
  const { binDir } = createMockBinDir(root, dataDir);
  const srv = await startDesktopd({ dataDir, binDir });
  t.after(async () => {
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  for (const id of Object.keys(broken)) {
    const start = await srv.req("POST", `/api/screens/${id}/start`, { body: {} });
    assert.equal(start.status, 500, `${id} start 应拒绝`);
    assert.equal(start.json.error.code, "bad_screen_meta", `${id} start 错误码`);
    const dockTok = dockTokenFor(srv.token, id);
    const browserDock = await srv.req("POST", `/api/screens/${id}/browser/start`, { authToken: dockTok });
    assert.equal(browserDock.status, 500, `${id} browser/start(dockToken) 应拒绝`);
    assert.equal(browserDock.json.error.code, "bad_screen_meta", `${id} browser/start(dockToken) 错误码`);
    const browserMaster = await srv.req("POST", `/api/screens/${id}/browser/start`, { body: {} });
    assert.equal(browserMaster.status, 500, `${id} browser/start 应拒绝`);
    assert.equal(browserMaster.json.error.code, "bad_screen_meta", `${id} browser/start 错误码`);
    const patch = await srv.req("PATCH", `/api/screens/${id}/meta`, { body: { title: "改标题" } });
    assert.equal(patch.status, 500, `${id} PATCH meta 应拒绝`);
    assert.equal(patch.json.error.code, "bad_screen_meta", `${id} PATCH meta 错误码`);
    // 绝不静默降级为共享屏：屏没在跑、profile 目录没被创建、损坏的 meta 原样保留
    const health = await srv.req("GET", "/api/health");
    const entry = health.json.screens.find((s) => s.id === id);
    assert.equal(entry?.running, false, `${id} 不应在运行`);
    assert.equal(fs.existsSync(path.join(dataDir, "profiles", id)), false, `${id} profile 目录不应被创建`);
    assert.equal(fs.readFileSync(path.join(metaDir, `${id}.json`), "utf8"), broken[id], `${id} meta 不应被改写`);
  }
});

test("并发 start/browser/start 与 DELETE 竞态：删除先介入不误报成功，最终零残留无孤儿进程", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-desktop-race-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const { binDir } = createMockBinDir(root, dataDir);
  const srv = await startDesktopd({ dataDir, binDir });
  const holdStart = path.join(dataDir, "hold-start");
  const holdBrowser = path.join(dataDir, "hold-browser");
  t.after(async () => {
    try { fs.rmSync(holdStart, { force: true }); fs.rmSync(holdBrowser, { force: true }); } catch {}
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 正常启动不回归：没有删除介入时 start 与 browser/start 照常 200
  assert.equal((await srv.req("POST", "/api/screens/ok/start", { body: {} })).status, 200);
  assert.equal((await srv.req("POST", "/api/screens/ok/browser/start")).status, 200);

  // 竞态 A：start 进行中 DELETE 先介入（xdotool 屏障）→ 不得误报 200
  fs.writeFileSync(holdStart, "1");
  const startA = srv.req("POST", "/api/screens/race-a/start", { body: { title: "竞态A" } });
  await waitFor(() => fs.existsSync(path.join(dataDir, "marker-x11")), { label: "race-a xdotool 阻塞标记" });
  const delA = srv.req("DELETE", "/api/screens/race-a");
  // health 确认：race-a 变为 running:false，说明 DELETE 已进入 stopScreen（s.stopping 已置位）
  await waitFor(async () => {
    const health = await srv.req("GET", "/api/health");
    return health.json.screens.find((s) => s.id === "race-a")?.running === false;
  }, { label: "race-a stopScreen 确认" });
  fs.rmSync(holdStart);
  const startARes = await startA;
  assert.equal(startARes.status, 409, "DELETE 先介入时 start 不得报成功");
  assert.equal(startARes.json.error.code, "screen_stopping");
  const delARes = await delA;
  assert.equal(delARes.status, 200);
  assert.deepEqual(delARes.json, { deleted: true });
  assert.equal(fs.existsSync(path.join(dataDir, "profiles", "race-a")), false);
  assert.equal(fs.existsSync(path.join(dataDir, "screen-meta", "race-a.json")), false);

  // 竞态 B：browser 就绪中 DELETE 先介入（chromium 屏障）→ 不得误报 200
  fs.writeFileSync(holdBrowser, "1");
  const browserB = srv.req("POST", "/api/screens/race-b/browser/start");
  await waitFor(() => fs.existsSync(path.join(dataDir, "marker-browser")), { label: "race-b chromium 阻塞标记" });
  const delB = srv.req("DELETE", "/api/screens/race-b");
  await waitFor(async () => {
    const health = await srv.req("GET", "/api/health");
    return health.json.screens.find((s) => s.id === "race-b")?.running === false;
  }, { label: "race-b stopScreen 确认" });
  fs.rmSync(holdBrowser);
  const browserBRes = await browserB;
  assert.equal(browserBRes.status, 409, "DELETE 先介入时 browser/start 不得报成功");
  assert.equal(browserBRes.json.error.code, "screen_stopping");
  const delBRes = await delB;
  assert.equal(delBRes.status, 200);
  assert.deepEqual(delBRes.json, { deleted: true });
  assert.equal(fs.existsSync(path.join(dataDir, "profiles", "race-b")), false);
  assert.equal(fs.existsSync(path.join(dataDir, "screen-meta", "race-b.json")), false);

  // 无孤儿进程：竞态屏记录到的 mock 进程全部退出
  const racePids = recordedPids(dataDir, ["race-a", "race-b"]);
  assert.ok(racePids.length >= 6, `竞态屏应记录到足够多的 mock 进程，实际 ${racePids.length}`);
  await waitFor(() => racePids.every((e) => !pidAlive(e.pid)), { timeoutMs: 8000, label: "竞态 mock 进程退出" });

  // 正常屏不受竞态影响，仍在运行
  const healthFinal = await srv.req("GET", "/api/health");
  const ok = healthFinal.json.screens.find((s) => s.id === "ok");
  assert.ok(ok && ok.running && ok.browserRunning, "ok 屏应仍正常运行");
  assert.equal(healthFinal.json.screens.some((s) => s.id === "race-a" && s.running), false);
  assert.equal(healthFinal.json.screens.some((s) => s.id === "race-b" && s.running), false);
});

function countCdpMethods(dataDir, profile) {
  const file = path.join(dataDir, "profiles", profile, "mock-cdp-log.jsonl");
  const counts = { getCookies: 0, setCookies: 0, reload: 0 };
  try {
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      if (!line) continue;
      const { method } = JSON.parse(line);
      if (method === "Storage.getCookies") counts.getCookies++;
      else if (method === "Storage.setCookies") counts.setCookies++;
      else if (method === "Page.reload") counts.reload++;
    }
  } catch {}
  return counts;
}

function readMockCookies(dataDir, profile) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDir, "profiles", profile, "mock-cookies.json"), "utf8"));
  } catch {
    return [];
  }
}

function writeMockCookies(dataDir, profile, cookies) {
  fs.writeFileSync(path.join(dataDir, "profiles", profile, "mock-cookies.json"), JSON.stringify(cookies, null, 2));
}

function openWs(url, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
    const timer = setTimeout(() => { ws.terminate(); reject(new Error(`WS 连接超时：${url}`)); }, 5000);
    ws.once("open", () => { clearTimeout(timer); resolve(ws); });
    ws.once("error", (err) => { clearTimeout(timer); reject(err); });
  });
}

test("活跃期暂停 CDP 轮询与刷新、延迟队列恢复合并、preview 不阻塞且风控 Cookie 零同步", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-desktop-sync-hygiene-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const { binDir } = createMockBinDir(root, dataDir);
  const srv = await startDesktopd({
    dataDir,
    binDir,
    extraEnv: { DESKTOP_COOKIE_SYNC_MS: "150", MOCK_VNC_BIND: "1" },
  });
  t.after(async () => {
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 启动两个共享屏 src 与 busy，并建立初始基线
  assert.equal((await srv.req("POST", "/api/screens/src/browser/start")).status, 200);
  assert.equal((await srv.req("POST", "/api/screens/busy/browser/start")).status, 200);
  await cdpCall(`${srv.wsUrl}/cdp/src`, srv.token, "Storage.setCookies", {
    cookies: [
      { name: "sid", value: "v1", domain: "shop.example", path: "/" },
      { name: "keep", value: "init", domain: "shop.example", path: "/" },
    ],
  });
  assert.equal((await srv.req("POST", "/api/screens/src/browser/sync")).status, 200);
  await waitFor(() => {
    const list = readMockCookies(dataDir, "busy");
    return list.some((c) => c.name === "sid" && c.value === "v1") && list.some((c) => c.name === "keep" && c.value === "init");
  }, { timeoutMs: 3000, label: "busy 收到初始共享 Cookie" });
  await new Promise((r) => setTimeout(r, 250));

  // (a)+(b) 普通 VNC viewer（不带 preview=1，viewers > 0）期间零后台 CDP 活动，断开后自动合并延迟推入与本地变更并刷新
  const vncWs = await openWs(`${srv.wsUrl}/vnc/busy`, srv.token);
  await waitFor(async () => {
    const health = await srv.req("GET", "/api/health");
    return health.json.screens.find((s) => s.id === "busy")?.viewers === 1;
  }, { timeoutMs: 3000, label: "busy viewers === 1" });

  const cdpBeforeVnc = countCdpMethods(dataDir, "busy");
  // 模拟用户在忙碌屏本地修改了 keep Cookie
  const busyLocal = readMockCookies(dataDir, "busy").map((c) => (c.name === "keep" ? { ...c, value: "from-busy" } : c));
  writeMockCookies(dataDir, "busy", busyLocal);
  // 另一共享屏 src 写入共享 Cookie 与风控 Cookie 并立即同步
  await cdpCall(`${srv.wsUrl}/cdp/src`, srv.token, "Storage.setCookies", {
    cookies: [
      { name: "sid", value: "from-src-vnc", domain: "shop.example", path: "/" },
      { name: "new_key", value: "from-src", domain: "shop.example", path: "/" },
      { name: "cf_clearance", value: "bot-vnc", domain: "shop.example", path: "/" },
    ],
  });
  assert.equal((await srv.req("POST", "/api/screens/src/browser/sync")).status, 200);

  await new Promise((r) => setTimeout(r, 700));
  const cdpDuringVnc = countCdpMethods(dataDir, "busy");
  assert.equal(cdpDuringVnc.getCookies - cdpBeforeVnc.getCookies, 0, "viewers > 0 期间不应调用 Storage.getCookies");
  assert.equal(cdpDuringVnc.setCookies - cdpBeforeVnc.setCookies, 0, "viewers > 0 期间不应调用 Storage.setCookies");
  assert.equal(cdpDuringVnc.reload - cdpBeforeVnc.reload, 0, "viewers > 0 期间不应调用 Page.reload");

  vncWs.close();
  await waitFor(async () => {
    const health = await srv.req("GET", "/api/health");
    return health.json.screens.find((s) => s.id === "busy")?.viewers === 0;
  }, { timeoutMs: 3000, label: "busy viewers === 0" });

  await waitFor(() => {
    const b = readMockCookies(dataDir, "busy");
    const s = readMockCookies(dataDir, "src");
    return b.some((c) => c.name === "sid" && c.value === "from-src-vnc")
      && b.some((c) => c.name === "new_key" && c.value === "from-src")
      && b.some((c) => c.name === "keep" && c.value === "from-busy")
      && s.some((c) => c.name === "keep" && c.value === "from-busy")
      && countCdpMethods(dataDir, "busy").reload > cdpBeforeVnc.reload;
  }, { timeoutMs: 4000, label: "VNC 断开后应用延迟推入、同步本地变更并刷新" });

  // (a)+(b) CDP 连接（cdpClients > 0）期间零后台 CDP 活动，断开后本地优先覆盖生效
  const cdpWs = await openWs(`${srv.wsUrl}/cdp/busy`, srv.token);
  const cdpBeforeClient = countCdpMethods(dataDir, "busy");
  // 忙碌屏本地把 sid 改成 busy-wins
  const busyLocal2 = readMockCookies(dataDir, "busy").map((c) => (c.name === "sid" ? { ...c, value: "busy-wins" } : c));
  writeMockCookies(dataDir, "busy", busyLocal2);
  // src 同时修改同名 sid 和另一个键 extra
  await cdpCall(`${srv.wsUrl}/cdp/src`, srv.token, "Storage.setCookies", {
    cookies: [
      { name: "sid", value: "src-loses", domain: "shop.example", path: "/" },
      { name: "extra", value: "from-src-extra", domain: "shop.example", path: "/" },
    ],
  });
  assert.equal((await srv.req("POST", "/api/screens/src/browser/sync")).status, 200);

  await new Promise((r) => setTimeout(r, 700));
  const cdpDuringClient = countCdpMethods(dataDir, "busy");
  assert.equal(cdpDuringClient.getCookies - cdpBeforeClient.getCookies, 0, "cdpClients > 0 期间不应调用 Storage.getCookies");
  assert.equal(cdpDuringClient.setCookies - cdpBeforeClient.setCookies, 0, "cdpClients > 0 期间不应调用 Storage.setCookies");
  assert.equal(cdpDuringClient.reload - cdpBeforeClient.reload, 0, "cdpClients > 0 期间不应调用 Page.reload");

  // 忙碌屏还在用，这时新开的共享屏也拿得到它刚登录的状态
  assert.equal((await srv.req("POST", "/api/screens/late/browser/start")).status, 200);
  assert.equal(readMockCookies(dataDir, "late").find((c) => c.name === "sid")?.value, "busy-wins");

  cdpWs.close();
  await waitFor(() => {
    const b = readMockCookies(dataDir, "busy");
    const s = readMockCookies(dataDir, "src");
    return b.some((c) => c.name === "sid" && c.value === "busy-wins")
      && b.some((c) => c.name === "extra" && c.value === "from-src-extra")
      && s.some((c) => c.name === "sid" && c.value === "busy-wins");
  }, { timeoutMs: 4000, label: "CDP 断开后保留本地优先改动并应用其他延迟键" });

  // (c) preview=1 右栏只读预览不阻塞空闲同步
  const previewWs = await openWs(`${srv.wsUrl}/vnc/busy?preview=1`, srv.token);
  await new Promise((r) => setTimeout(r, 150));
  const healthPreview = await srv.req("GET", "/api/health");
  assert.equal(healthPreview.json.screens.find((s) => s.id === "busy")?.viewers, 0);
  const cdpBeforePreview = countCdpMethods(dataDir, "busy");
  await cdpCall(`${srv.wsUrl}/cdp/src`, srv.token, "Storage.setCookies", {
    cookies: [{ name: "preview_ok", value: "yes", domain: "shop.example", path: "/" }],
  });
  assert.equal((await srv.req("POST", "/api/screens/src/browser/sync")).status, 200);
  await waitFor(() => {
    return readMockCookies(dataDir, "busy").some((c) => c.name === "preview_ok" && c.value === "yes")
      && countCdpMethods(dataDir, "busy").getCookies > cdpBeforePreview.getCookies;
  }, { timeoutMs: 3000, label: "preview=1 下空闲同步照常进行" });
  previewWs.close();

  // (d) 仅写入风控 Cookie 零同步零刷新；连同普通 sid 写入时仅同步 sid，原屏风控 Cookie 保持完好
  await new Promise((r) => setTimeout(r, 250));
  const wafNames = ["cf_clearance", "__cf_bm", "_abck", "datadome", "incap_ses_1"];
  const reloadBeforeWaf = countCdpMethods(dataDir, "busy").reload;
  await cdpCall(`${srv.wsUrl}/cdp/src`, srv.token, "Storage.setCookies", {
    cookies: wafNames.map((name) => ({ name, value: `waf-${name}`, domain: "shop.example", path: "/" })),
  });
  assert.equal((await srv.req("POST", "/api/screens/src/browser/sync")).status, 200);
  await new Promise((r) => setTimeout(r, 450));

  const storeAfterWafOnly = JSON.parse(fs.readFileSync(path.join(dataDir, "shared-login", "cookies.json"), "utf8"));
  for (const name of wafNames) {
    assert.equal(storeAfterWafOnly.cookies.some((c) => c.name === name), false, `shared-login 不应包含 ${name}`);
    assert.equal(readMockCookies(dataDir, "busy").some((c) => c.name === name), false, `busy 不应收到 ${name}`);
  }
  assert.equal(countCdpMethods(dataDir, "busy").reload, reloadBeforeWaf, "仅风控 Cookie 变化不应触发刷新");

  await cdpCall(`${srv.wsUrl}/cdp/src`, srv.token, "Storage.setCookies", {
    cookies: [{ name: "auth_sid", value: "ok", domain: "shop.example", path: "/" }],
  });
  assert.equal((await srv.req("POST", "/api/screens/src/browser/sync")).status, 200);
  await waitFor(() => readMockCookies(dataDir, "busy").some((c) => c.name === "auth_sid" && c.value === "ok"), {
    timeoutMs: 3000,
    label: "普通 auth_sid 正常同步到 busy",
  });

  const storeFinal = JSON.parse(fs.readFileSync(path.join(dataDir, "shared-login", "cookies.json"), "utf8"));
  assert.equal(storeFinal.cookies.some((c) => c.name === "auth_sid" && c.value === "ok"), true);
  const srcFinal = readMockCookies(dataDir, "src");
  const busyFinal = readMockCookies(dataDir, "busy");
  for (const name of wafNames) {
    assert.equal(storeFinal.cookies.some((c) => c.name === name), false, `最终 shared-login 不应包含 ${name}`);
    assert.equal(busyFinal.some((c) => c.name === name), false, `最终 busy 不应包含 ${name}`);
    assert.equal(srcFinal.some((c) => c.name === name && c.value === `waf-${name}`), true, `原屏本地 ${name} 应完好保留`);
  }
});
