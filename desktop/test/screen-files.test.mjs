import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { alignChromiumPreferences, ensureScreenFilesDirs } from "../desktopd/screen-files.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, "../desktopd/server.mjs");
const FILES_DESKTOP_PATH = path.resolve(__dirname, "../dock/applications/files.desktop");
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

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function makeChunkedStream(buf, chunkSize = 16384) {
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset >= buf.length) {
        controller.close();
        return;
      }
      const end = Math.min(offset + chunkSize, buf.length);
      controller.enqueue(buf.subarray(offset, end));
      offset = end;
    },
  });
}

function listTempFilesRecursive(dir) {
  if (!fs.existsSync(dir)) return [];
  const found = [];
  const walk = (cur) => {
    for (const d of fs.readdirSync(cur, { withFileTypes: true })) {
      if (d.isSymbolicLink()) continue;
      const full = path.join(cur, d.name);
      if (d.name.startsWith(".hob-up-")) found.push(full);
      if (d.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return found;
}

function createMockBinDir(rootDir, dataDir) {
  const binDir = path.join(rootDir, "mock-bin");
  fs.mkdirSync(binDir, { recursive: true });
  const envLogFile = path.join(dataDir, "mock-env.jsonl");

  // Parallel-safe mock Xtigervnc: stays alive without binding fixed TCP port 5901.
  writeExecutable(
    path.join(binDir, "Xtigervnc"),
    `#!/usr/bin/env node
const timer = setInterval(() => {}, 60000);
process.on("SIGTERM", () => { clearInterval(timer); process.exit(0); });
process.on("SIGINT", () => { clearInterval(timer); process.exit(0); });
`,
  );

  for (const daemon of ["openbox", "tint2"]) {
    writeExecutable(
      path.join(binDir, daemon),
      `#!/usr/bin/env node
import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(envLogFile)}, JSON.stringify({
  proc: ${JSON.stringify(daemon)},
  screen: process.env.DESKTOP_SCREEN ?? null,
  filesDir: process.env.DESKTOP_FILES_DIR ?? null,
}) + "\\n");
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
    `#!/bin/sh
if [ "$1" = "getdisplaygeometry" ]; then
  printf '1280 800\\n'
fi
exit 0
`,
  );

  writeExecutable(path.join(binDir, "xprop"), "#!/bin/sh\nexit 0\n");

  // Mock Chromium: records env + all CDP calls (including Browser.setDownloadBehavior)
  writeExecutable(
    path.join(binDir, "chromium"),
    `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { WebSocketServer } from ${JSON.stringify(WS_MODULE_URL)};

const args = process.argv.slice(2);
const userDirArg = args.find((a) => a.startsWith("--user-data-dir="));
const userDir = userDirArg ? userDirArg.slice("--user-data-dir=".length) : "";
const cdpLogFile = path.join(userDir, "mock-cdp.json");
const envLogFile = ${JSON.stringify(envLogFile)};

fs.appendFileSync(envLogFile, JSON.stringify({
  proc: "chromium",
  screen: process.env.DESKTOP_SCREEN ?? null,
  filesDir: process.env.DESKTOP_FILES_DIR ?? null,
}) + "\\n");

function recordCdp(method, params) {
  let list = [];
  try { list = JSON.parse(fs.readFileSync(cdpLogFile, "utf8")); } catch {}
  list.push({ method, params });
  fs.writeFileSync(cdpLogFile, JSON.stringify(list, null, 2));
}

const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/devtools/browser/mock" });
wss.on("listening", () => {
  const { port } = wss.address();
  fs.writeFileSync(path.join(userDir, "DevToolsActivePort"), port + "\\n/devtools/browser/mock\\n");
});

wss.on("connection", (ws) => {
  ws.on("message", (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    const { id, method, params = {} } = msg;
    recordCdp(method, params);
    if (method === "Storage.getCookies") {
      ws.send(JSON.stringify({ id, result: { cookies: [] } }));
      return;
    }
    if (method === "Browser.close") {
      ws.send(JSON.stringify({ id, result: {} }), () => {
        for (const client of wss.clients) client.terminate();
        wss.close(() => process.exit(0));
      });
      return;
    }
    ws.send(JSON.stringify({ id, result: {} }));
  });
});

process.on("SIGTERM", () => { for (const c of wss.clients) c.terminate(); wss.close(() => process.exit(0)); });
process.on("SIGINT", () => { for (const c of wss.clients) c.terminate(); wss.close(() => process.exit(0)); });
`,
  );

  return { binDir, envLogFile };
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

async function startDesktopd({ dataDir, binDir, token = "master-files-token", extraEnv = {} }) {
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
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

  async function req(method, route, { body, rawBody, streamBody, headers = {}, authToken = token } = {}) {
    const reqHeaders = { ...headers };
    if (authToken !== null) reqHeaders.Authorization = `Bearer ${authToken}`;
    let payload;
    let duplex;
    if (streamBody !== undefined) {
      payload = streamBody;
      duplex = "half";
    } else if (rawBody !== undefined) {
      payload = rawBody;
    } else if (body !== undefined) {
      reqHeaders["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl}${route}`, { method, headers: reqHeaders, body: payload, ...(duplex ? { duplex } : {}) });
    const buf = Buffer.from(await res.arrayBuffer());
    const text = buf.toString("utf8");
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    return { status: res.status, headers: res.headers, buf, text, json };
  }

  async function stop() {
    if (child.exitCode !== null) return;
    child.kill("SIGTERM");
    await new Promise((resolve) => {
      const t = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} resolve(); }, 5000);
      child.once("exit", () => { clearTimeout(t); resolve(); });
    });
  }

  return { port, baseUrl, token, child, req, stop, getStderr: () => stderr };
}

test("/api/health 暴露 screen-files 能力与限额，非法限额环境变量拒绝启动", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-desktop-files-health-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const { binDir } = createMockBinDir(root, dataDir);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const srvDefault = await startDesktopd({ dataDir, binDir });
  try {
    const health = await srvDefault.req("GET", "/api/health");
    assert.equal(health.status, 200);
    assert.ok(health.json.capabilities.includes("screen-files"));
    assert.deepEqual(health.json.limits, {
      maxFileBytes: 100 * 1024 * 1024,
      maxScreenFilesBytes: 1024 * 1024 * 1024,
    });
  } finally {
    await srvDefault.stop();
  }

  const srvCustom = await startDesktopd({
    dataDir,
    binDir,
    extraEnv: { DESKTOP_MAX_FILE_BYTES: "4096", DESKTOP_MAX_SCREEN_FILES_BYTES: "16384" },
  });
  try {
    const health = await srvCustom.req("GET", "/api/health");
    assert.equal(health.status, 200);
    assert.deepEqual(health.json.limits, { maxFileBytes: 4096, maxScreenFilesBytes: 16384 });
  } finally {
    await srvCustom.stop();
  }

  for (const [envName, badVal] of [
    ["DESKTOP_MAX_FILE_BYTES", "0"],
    ["DESKTOP_MAX_FILE_BYTES", "-10"],
    ["DESKTOP_MAX_FILE_BYTES", "1.5"],
    ["DESKTOP_MAX_SCREEN_FILES_BYTES", "abc"],
  ]) {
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
          [envName]: badVal,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stderr.on("data", (d) => { stderr += d.toString(); });
      child.once("exit", (c) => resolve(c));
    });
    assert.notEqual(code, 0, `期望非法 ${envName}=${badVal} 拒绝启动`);
    assert.match(stderr, new RegExp(envName));
  }
});

test("dockToken 调用全部 /files* 接口一律返回 401，未带令牌返回 401", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-desktop-files-auth-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const { binDir } = createMockBinDir(root, dataDir);
  const srv = await startDesktopd({ dataDir, binDir });
  t.after(async () => {
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 先用总令牌写入测试文件
  const up = await srv.req("PUT", "/api/screens/alpha/files/content?path=inbox/hello.txt", { rawBody: Buffer.from("secret") });
  assert.equal(up.status, 201);

  const ownDockTok = dockTokenFor(srv.token, "alpha");
  const otherDockTok = dockTokenFor(srv.token, "beta");

  for (const tok of [ownDockTok, otherDockTok, null]) {
    assert.equal((await srv.req("GET", "/api/screens/alpha/files", { authToken: tok })).status, 401);
    assert.equal((await srv.req("GET", "/api/screens/alpha/files?dir=inbox", { authToken: tok })).status, 401);
    assert.equal((await srv.req("GET", "/api/screens/alpha/files/content?path=inbox/hello.txt", { authToken: tok })).status, 401);
    assert.equal((await srv.req("PUT", "/api/screens/alpha/files/content?path=inbox/pwn.txt", { authToken: tok, rawBody: Buffer.from("x") })).status, 401);
    assert.equal((await srv.req("DELETE", "/api/screens/alpha/files/content?path=inbox/hello.txt", { authToken: tok })).status, 401);
  }
});

test("路径穿越、绝对路径、空字节、反斜杠、控制字符与非法屏幕 ID 全部返回 400", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-desktop-files-traversal-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const { binDir } = createMockBinDir(root, dataDir);
  const srv = await startDesktopd({ dataDir, binDir });
  t.after(async () => {
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const badPaths = [
    "../profiles/hob",
    "inbox/../../token",
    "/etc/passwd",
    "/data/token",
    "inbox\\..\\token",
    "inbox/evil\x00.txt",
    "inbox/line\nbreak.txt",
    "inbox/ctrl\x1f.txt",
    "inbox/./a.txt",
    "inbox//a.txt",
    "a/b/c/d/e/f/g/h/i/j/k/l/m/n/o/p/q.txt", // depth 17 > 16
    `inbox/${"a".repeat(256)}.txt`, // segment > 255 bytes
    Array.from({ length: 10 }, () => "x".repeat(120)).join("/"), // > 1024 bytes
  ];

  for (const p of badPaths) {
    const q = encodeURIComponent(p);
    const rList = await srv.req("GET", `/api/screens/s1/files?dir=${q}`);
    assert.equal(rList.status, 400, `list dir=${JSON.stringify(p)} 应返回 400，实际 ${rList.status}`);
    const rGet = await srv.req("GET", `/api/screens/s1/files/content?path=${q}`);
    assert.equal(rGet.status, 400, `get path=${JSON.stringify(p)} 应返回 400，实际 ${rGet.status}`);
    const rPut = await srv.req("PUT", `/api/screens/s1/files/content?path=${q}`, { rawBody: Buffer.from("x") });
    assert.equal(rPut.status, 400, `put path=${JSON.stringify(p)} 应返回 400，实际 ${rPut.status}`);
    const rDel = await srv.req("DELETE", `/api/screens/s1/files/content?path=${q}`);
    assert.equal(rDel.status, 400, `del path=${JSON.stringify(p)} 应返回 400，实际 ${rDel.status}`);
  }

  // 缺 path 与非法 screenId
  assert.equal((await srv.req("GET", "/api/screens/s1/files/content")).status, 400);
  assert.equal((await srv.req("PUT", "/api/screens/s1/files/content", { rawBody: Buffer.from("x") })).status, 400);
  assert.equal((await srv.req("DELETE", "/api/screens/s1/files/content")).status, 400);
  for (const badId of ["BAD", "bad_id", "..%2Foutside", "a".repeat(65)]) {
    const r = await srv.req("GET", `/api/screens/${badId}/files`);
    assert.equal(r.status, 400, `bad screenId ${badId}`);
    assert.equal(r.json.error.code, "bad_profile");
  }
  const rawTraversalStatus = await new Promise((resolve, reject) => {
    const r = http.request(
      { host: "127.0.0.1", port: srv.port, method: "GET", path: "/api/screens/%2e%2e/files", headers: { Authorization: `Bearer ${srv.token}` } },
      (res) => { res.resume(); resolve(res.statusCode); },
    );
    r.on("error", reject);
    r.end();
  });
  assert.ok(rawTraversalStatus === 400 || rawTraversalStatus === 404);
  const rawQueryTraversal = await new Promise((resolve, reject) => {
    const r = http.request(
      { host: "127.0.0.1", port: srv.port, method: "GET", path: "/api/screens/s1/files/content?path=%2e%2e%2ftoken", headers: { Authorization: `Bearer ${srv.token}` } },
      (res) => { res.resume(); resolve(res.statusCode); },
    );
    r.on("error", reject);
    r.end();
  });
  assert.equal(rawQueryTraversal, 400);
});

test("符号链接逃逸（指向 profiles/shared-login/token、软链父目录、悬空软链与根软链）一律 403 symlink_forbidden，命名管道不阻塞", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-desktop-files-symlink-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(path.join(dataDir, "profiles", "s1"), { recursive: true });
  fs.mkdirSync(path.join(dataDir, "shared-login"), { recursive: true });
  fs.writeFileSync(path.join(dataDir, "token"), "top-secret-token\n", { mode: 0o600 });
  fs.writeFileSync(path.join(dataDir, "profiles", "s1", "Cookies"), "profile-cookie-secret");
  fs.writeFileSync(path.join(dataDir, "shared-login", "cookies.json"), '{"secret":true}');

  const { binDir } = createMockBinDir(root, dataDir);
  const srv = await startDesktopd({ dataDir, binDir });
  t.after(async () => {
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 先建立合法文件以创建目录结构
  assert.equal((await srv.req("PUT", "/api/screens/s1/files/content?path=inbox/legit.txt", { rawBody: Buffer.from("ok") })).status, 201);

  const inboxDir = path.join(dataDir, "files", "s1", "inbox");
  fs.symlinkSync(path.join(dataDir, "token"), path.join(inboxDir, "tok-link"));
  fs.symlinkSync(path.join(dataDir, "profiles", "s1"), path.join(inboxDir, "prof-dir-link"));
  fs.symlinkSync(path.join(dataDir, "shared-login"), path.join(inboxDir, "shared-dir-link"));
  fs.symlinkSync(path.join(dataDir, "nonexistent-target"), path.join(inboxDir, "dangling-link"));
  fs.symlinkSync(path.join(dataDir, "profiles"), path.join(dataDir, "files", "sym-screen"));

  // 1. 列目录跳过全部符号链接，不暴露也不计入 totalBytes
  const listed = await srv.req("GET", "/api/screens/s1/files?dir=inbox");
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.json.entries.map((e) => e.name), ["legit.txt"]);
  assert.equal(listed.json.totalBytes, 2);

  // 2. 读/写/删软链文件与悬空软链均返回 403 symlink_forbidden
  for (const rel of ["inbox/tok-link", "inbox/dangling-link"]) {
    const g = await srv.req("GET", `/api/screens/s1/files/content?path=${encodeURIComponent(rel)}`);
    assert.equal(g.status, 403);
    assert.equal(g.json.error.code, "symlink_forbidden");

    const p = await srv.req("PUT", `/api/screens/s1/files/content?path=${encodeURIComponent(rel)}&overwrite=true`, { rawBody: Buffer.from("overwrite") });
    assert.equal(p.status, 403);
    assert.equal(p.json.error.code, "symlink_forbidden");

    const d = await srv.req("DELETE", `/api/screens/s1/files/content?path=${encodeURIComponent(rel)}`);
    assert.equal(d.status, 403);
    assert.equal(d.json.error.code, "symlink_forbidden");
  }
  // 确认 /data/token 原封不动
  assert.equal(fs.readFileSync(path.join(dataDir, "token"), "utf8"), "top-secret-token\n");

  // 3. 软链父目录逃逸全部 403 symlink_forbidden
  for (const rel of ["inbox/prof-dir-link/Cookies", "inbox/shared-dir-link/cookies.json", "inbox/prof-dir-link/new.txt"]) {
    assert.equal((await srv.req("GET", `/api/screens/s1/files/content?path=${encodeURIComponent(rel)}`)).json.error.code, "symlink_forbidden");
    assert.equal((await srv.req("PUT", `/api/screens/s1/files/content?path=${encodeURIComponent(rel)}`, { rawBody: Buffer.from("x") })).json.error.code, "symlink_forbidden");
    assert.equal((await srv.req("DELETE", `/api/screens/s1/files/content?path=${encodeURIComponent(rel)}`)).json.error.code, "symlink_forbidden");
  }
  assert.equal((await srv.req("GET", "/api/screens/s1/files?dir=inbox/prof-dir-link")).status, 403);

  // 4. 屏幕根本身是符号链接：读/写/删与 DELETE /api/screens/:id 均拒绝且不伤害目标
  assert.equal((await srv.req("GET", "/api/screens/sym-screen/files")).status, 403);
  assert.equal((await srv.req("PUT", "/api/screens/sym-screen/files/content?path=inbox/a.txt", { rawBody: Buffer.from("x") })).status, 403);
  const delSym = await srv.req("DELETE", "/api/screens/sym-screen");
  assert.equal(delSym.status, 403);
  assert.equal(delSym.json.error.code, "symlink_forbidden");
  assert.equal(fs.existsSync(path.join(dataDir, "profiles", "s1", "Cookies")), true);

  // 5. 命名管道 FIFO：列目录跳过且下载立即返回 400 不阻塞
  const fifoPath = path.join(inboxDir, "trap.fifo");
  let fifoCreated = false;
  try {
    execFileSync("mkfifo", [fifoPath]);
    fifoCreated = true;
  } catch {}
  if (fifoCreated) {
    const t0 = Date.now();
    const fifoGet = await srv.req("GET", "/api/screens/s1/files/content?path=inbox/trap.fifo");
    assert.equal(fifoGet.status, 400);
    assert.equal(fifoGet.json.error.code, "not_a_file");
    assert.ok(Date.now() - t0 < 2000, "读取命名管道不得阻塞");
    const listAfterFifo = await srv.req("GET", "/api/screens/s1/files?dir=inbox");
    assert.deepEqual(listAfterFifo.json.entries.map((e) => e.name), ["legit.txt"]);
  }
});

test("流式上传下载大文件 SHA-256 校验、Unicode 文件名、冲突重命名/覆盖/拒绝、列目录筛选与 incomplete 标记及删除保护", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-desktop-files-io-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const { binDir } = createMockBinDir(root, dataDir);
  const srv = await startDesktopd({ dataDir, binDir });
  t.after(async () => {
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 1. 3 MiB 随机二进制文件流式上传 + 下载 SHA-256 一致
  const bigBuf = crypto.randomBytes(3 * 1024 * 1024 + 137);
  const bigSha = sha256Hex(bigBuf);
  const upBig = await srv.req("PUT", "/api/screens/work1/files/content?path=inbox/archive.bin", {
    streamBody: makeChunkedStream(bigBuf, 32768),
  });
  assert.equal(upBig.status, 201);
  assert.equal(upBig.json.path, "inbox/archive.bin");
  assert.equal(upBig.json.desktopPath, path.join(dataDir, "files", "work1", "inbox", "archive.bin"));
  assert.equal(upBig.json.name, "archive.bin");
  assert.equal(upBig.json.size, bigBuf.length);
  assert.equal(upBig.json.sha256, bigSha);

  // 验证目录权限 0700 且不误报成活跃屏幕（/api/health 与 WS /api/events 均不含纯文件屏）
  assert.equal(fs.statSync(path.join(dataDir, "files", "work1")).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(dataDir, "files", "work1", "inbox")).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(dataDir, "files", "work1", "downloads")).mode & 0o777, 0o700);
  const health = await srv.req("GET", "/api/health");
  assert.equal(health.json.screens.some((s) => s.id === "work1"), false);
  const firstEvent = await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/api/events`, { headers: { Authorization: `Bearer ${srv.token}` } });
    ws.once("message", (m) => { ws.close(); resolve(JSON.parse(m.toString())); });
    ws.once("error", reject);
  });
  assert.equal(firstEvent.screens.some((s) => s.id === "work1"), false);

  const downBig = await srv.req("GET", "/api/screens/work1/files/content?path=inbox/archive.bin");
  assert.equal(downBig.status, 200);
  assert.equal(downBig.headers.get("content-length"), String(bigBuf.length));
  assert.equal(downBig.headers.get("x-content-type-options"), "nosniff");
  assert.match(downBig.headers.get("content-disposition"), /^attachment; filename="archive\.bin"; filename\*=UTF-8''archive\.bin$/);
  assert.equal(downBig.headers.get("x-desktop-path"), path.join(dataDir, "files", "work1", "inbox", "archive.bin"));
  assert.equal(sha256Hex(downBig.buf), bigSha);

  // 2. 中文文件名与引号安全下载头 + 0 字节文件
  const cnName = '报告 "2026" 汇总.txt';
  const cnBuf = Buffer.from("中文内容第一行\n", "utf8");
  const upCn = await srv.req("PUT", `/api/screens/work1/files/content?path=${encodeURIComponent(`inbox/${cnName}`)}`, { rawBody: cnBuf });
  assert.equal(upCn.status, 201);
  const downCn = await srv.req("GET", `/api/screens/work1/files/content?path=${encodeURIComponent(`inbox/${cnName}`)}`);
  assert.equal(downCn.status, 200);
  assert.deepEqual(downCn.buf, cnBuf);
  assert.match(downCn.headers.get("content-disposition"), /^attachment; filename="[^"]+"; filename\*=UTF-8''/);
  assert.ok(downCn.headers.get("x-desktop-path").includes(encodeURI(cnName)));

  const upEmpty = await srv.req("PUT", "/api/screens/work1/files/content?path=inbox/empty.txt", { rawBody: Buffer.alloc(0) });
  assert.equal(upEmpty.status, 201);
  assert.equal(upEmpty.json.size, 0);
  assert.equal(upEmpty.json.sha256, sha256Hex(Buffer.alloc(0)));

  // 3. 冲突策略：默认 rename / overwrite=false / conflict=fail / overwrite=true
  const c1 = await srv.req("PUT", "/api/screens/work1/files/content?path=inbox/doc.txt", { rawBody: Buffer.from("v1") });
  assert.equal(c1.status, 201);
  assert.equal(c1.json.path, "inbox/doc.txt");

  const c2 = await srv.req("PUT", "/api/screens/work1/files/content?path=inbox/doc.txt", { rawBody: Buffer.from("v2") });
  assert.equal(c2.status, 201);
  assert.equal(c2.json.path, "inbox/doc-2.txt");

  const c3 = await srv.req("PUT", "/api/screens/work1/files/content?path=inbox/doc.txt&overwrite=false", { rawBody: Buffer.from("v3") });
  assert.equal(c3.status, 201);
  assert.equal(c3.json.path, "inbox/doc-3.txt");

  const cFail = await srv.req("PUT", "/api/screens/work1/files/content?path=inbox/doc.txt&conflict=fail", { rawBody: Buffer.from("v4") });
  assert.equal(cFail.status, 409);
  assert.equal(cFail.json.error.code, "file_exists");

  const cOver = await srv.req("PUT", "/api/screens/work1/files/content?path=inbox/doc.txt&overwrite=true", { rawBody: Buffer.from("v-overwrite") });
  assert.equal(cOver.status, 201);
  assert.equal(cOver.json.path, "inbox/doc.txt");
  assert.equal((await srv.req("GET", "/api/screens/work1/files/content?path=inbox/doc.txt")).text, "v-overwrite");

  // 4. downloads 中的 .crdownload / .part / .tmp 标 incomplete: true，列目录 dir / prefix / recursive / limit
  fs.writeFileSync(path.join(dataDir, "files", "work1", "downloads", "invoice.pdf"), "pdf-bytes");
  fs.writeFileSync(path.join(dataDir, "files", "work1", "downloads", "big.zip.crdownload"), "partial");
  fs.writeFileSync(path.join(dataDir, "files", "work1", "downloads", "vid.part"), "part");
  assert.equal((await srv.req("PUT", "/api/screens/work1/files/content?path=inbox/nested/deep.txt", { rawBody: Buffer.from("deep") })).status, 201);

  const listDl = await srv.req("GET", "/api/screens/work1/files?dir=downloads");
  assert.equal(listDl.status, 200);
  const byName = new Map(listDl.json.entries.map((e) => [e.name, e]));
  assert.equal(byName.get("invoice.pdf").incomplete, undefined);
  assert.equal(byName.get("invoice.pdf").dir, "downloads");
  assert.equal(typeof byName.get("invoice.pdf").mtime, "string");
  assert.equal(typeof byName.get("invoice.pdf").modifiedAt, "string");
  assert.equal(byName.get("big.zip.crdownload").incomplete, true);
  assert.equal(byName.get("vid.part").incomplete, true);

  const listPrefix = await srv.req("GET", "/api/screens/work1/files?dir=inbox&prefix=doc");
  assert.equal(listPrefix.status, 200);
  assert.deepEqual(listPrefix.json.entries.map((e) => e.name).sort(), ["doc-2.txt", "doc-3.txt", "doc.txt"]);

  const listRec = await srv.req("GET", "/api/screens/work1/files?dir=inbox&recursive=1");
  assert.ok(listRec.json.entries.some((e) => e.path === "inbox/nested/deep.txt" && e.dir === "inbox/nested"));

  const listLimit = await srv.req("GET", "/api/screens/work1/files?limit=2");
  assert.equal(listLimit.status, 200);
  assert.equal(listLimit.json.entries.length, 2);
  assert.equal(listLimit.json.truncated, true);

  // 5. 删除保护：拒绝删 inbox / downloads、拒绝删非空子目录、单文件与空目录幂等删除
  for (const protectedDir of ["inbox", "downloads"]) {
    const r = await srv.req("DELETE", `/api/screens/work1/files/content?path=${protectedDir}`);
    assert.equal(r.status, 400);
    assert.equal(r.json.error.code, "protected_path");
    assert.equal(fs.existsSync(path.join(dataDir, "files", "work1", protectedDir)), true);
  }
  const delNonEmpty = await srv.req("DELETE", "/api/screens/work1/files/content?path=inbox/nested");
  assert.equal(delNonEmpty.status, 409);
  assert.equal(delNonEmpty.json.error.code, "directory_not_empty");

  assert.deepEqual((await srv.req("DELETE", "/api/screens/work1/files/content?path=inbox/nested/deep.txt")).json, { deleted: true });
  assert.deepEqual((await srv.req("DELETE", "/api/screens/work1/files/content?path=inbox/nested/deep.txt")).json, { deleted: false });
  assert.deepEqual((await srv.req("DELETE", "/api/screens/work1/files/content?path=inbox/nested")).json, { deleted: true });
  assert.equal((await srv.req("GET", "/api/screens/work1/files/content?path=inbox/nested/deep.txt")).status, 404);

  // 6. 非法查询参数与目录边界
  assert.equal((await srv.req("PUT", "/api/screens/work1/files/content?path=inbox", { rawBody: Buffer.from("x") })).status, 400);
  assert.equal((await srv.req("PUT", "/api/screens/work1/files/content?path=downloads", { rawBody: Buffer.from("x") })).status, 400);
  assert.equal((await srv.req("GET", "/api/screens/work1/files/content?path=inbox")).json.error.code, "is_directory");
  assert.equal((await srv.req("PUT", "/api/screens/work1/files/content?path=inbox/x.txt&conflict=invalid", { rawBody: Buffer.from("x") })).status, 400);
  assert.equal((await srv.req("PUT", "/api/screens/work1/files/content?path=inbox/x.txt&overwrite=maybe", { rawBody: Buffer.from("x") })).status, 400);
  assert.equal((await srv.req("GET", "/api/screens/work1/files?limit=0")).status, 400);
  assert.equal((await srv.req("GET", "/api/screens/work1/files?recursive=maybe")).status, 400);
  assert.equal((await srv.req("GET", "/api/screens/work1/files?prefix=../secret")).status, 400);
  assert.equal((await srv.req("POST", "/api/screens/work1/files")).status, 404);
});

test("单文件超限返回 413、单屏配额超限返回 507，且不残留临时文件", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-desktop-files-quota-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const { binDir } = createMockBinDir(root, dataDir);
  const srv = await startDesktopd({
    dataDir,
    binDir,
    extraEnv: {
      DESKTOP_MAX_FILE_BYTES: "8192",
      DESKTOP_MAX_SCREEN_FILES_BYTES: "14000",
    },
  });
  t.after(async () => {
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 1. 单文件超限（带 Content-Length 与流式 chunked）均返回 413 且无残留
  const overFileBuf = Buffer.alloc(10000, 0x41);
  const r413Len = await srv.req("PUT", "/api/screens/q1/files/content?path=inbox/too-big.bin", { rawBody: overFileBuf });
  assert.equal(r413Len.status, 413);
  assert.equal(r413Len.json.error.code, "file_too_large");

  const r413Stream = await srv.req("PUT", "/api/screens/q1/files/content?path=inbox/too-big-stream.bin", {
    streamBody: makeChunkedStream(overFileBuf, 2048),
  });
  assert.equal(r413Stream.status, 413);
  assert.equal(r413Stream.json.error.code, "file_too_large");
  assert.deepEqual(listTempFilesRecursive(path.join(dataDir, "files", "q1")), []);

  // 2. 先放 7000B，再传 7500B（单文件合法但总计 14500 > 14000）→ 507 且无残留
  assert.equal((await srv.req("PUT", "/api/screens/q1/files/content?path=inbox/a.bin", { rawBody: Buffer.alloc(7000, 1) })).status, 201);

  const overQuotaBuf = Buffer.alloc(7500, 2);
  const r507Len = await srv.req("PUT", "/api/screens/q1/files/content?path=inbox/b.bin", { rawBody: overQuotaBuf });
  assert.equal(r507Len.status, 507);
  assert.equal(r507Len.json.error.code, "screen_storage_full");

  const r507Stream = await srv.req("PUT", "/api/screens/q1/files/content?path=inbox/c.bin", {
    streamBody: makeChunkedStream(overQuotaBuf, 1024),
  });
  assert.equal(r507Stream.status, 507);
  assert.equal(r507Stream.json.error.code, "screen_storage_full");
  assert.deepEqual(listTempFilesRecursive(path.join(dataDir, "files", "q1")), []);

  // 3. overwrite 同名覆盖扣除原文件大小后应成功（7000 - 7000 + 7500 <= 14000）
  const rOver = await srv.req("PUT", "/api/screens/q1/files/content?path=inbox/a.bin&overwrite=true", { rawBody: overQuotaBuf });
  assert.equal(rOver.status, 201);
  assert.equal(rOver.json.size, 7500);

  // 4. 其余屏幕配额独立，不受 q1 影响；并发上传共同超出单屏配额时至多一个成功且不残留临时文件
  const rOther = await srv.req("PUT", "/api/screens/q2/files/content?path=inbox/a.bin", { rawBody: overQuotaBuf });
  assert.equal(rOther.status, 201);

  const raceBuf = Buffer.alloc(8000, 3);
  const [race1, race2] = await Promise.all([
    srv.req("PUT", "/api/screens/q3/files/content?path=inbox/r1.bin", { streamBody: makeChunkedStream(raceBuf, 1024) }),
    srv.req("PUT", "/api/screens/q3/files/content?path=inbox/r2.bin", { streamBody: makeChunkedStream(raceBuf, 1024) }),
  ]);
  const statuses = [race1.status, race2.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [201, 507]);
  assert.deepEqual(listTempFilesRecursive(path.join(dataDir, "files", "q3")), []);
  const q3List = await srv.req("GET", "/api/screens/q3/files");
  assert.equal(q3List.json.totalBytes, 8000);
});

test("Chrome Preferences 预写、CDP Browser.setDownloadBehavior 双保险、DESKTOP_FILES_DIR 注入与 files.desktop 回退", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-desktop-files-align-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(path.join(dataDir, "profiles", "sc-pref", "Default"), { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, "profiles", "sc-pref", "Default", "Preferences"),
    JSON.stringify({ homepage: "https://example.org", download: { extensions_to_open: "txt" } }),
  );
  // 损坏 JSON 的 profile 验证不崩溃且仍走 CDP 兜底
  fs.mkdirSync(path.join(dataDir, "profiles", "sc-corrupt", "Default"), { recursive: true });
  fs.writeFileSync(path.join(dataDir, "profiles", "sc-corrupt", "Default", "Preferences"), "{corrupt json");

  const { binDir, envLogFile } = createMockBinDir(root, dataDir);
  const srv = await startDesktopd({ dataDir, binDir });
  t.after(async () => {
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 1. 正常 profile：预写 Preferences 保留原有键 + 写对齐键 + CDP Browser.setDownloadBehavior
  assert.equal((await srv.req("POST", "/api/screens/sc-pref/browser/start")).status, 200);
  const expectedFilesDir = path.join(dataDir, "files", "sc-pref");
  const expectedDownloads = path.join(expectedFilesDir, "downloads");
  const expectedInbox = path.join(expectedFilesDir, "inbox");

  const prefs = JSON.parse(fs.readFileSync(path.join(dataDir, "profiles", "sc-pref", "Default", "Preferences"), "utf8"));
  assert.equal(prefs.homepage, "https://example.org");
  assert.equal(prefs.download.extensions_to_open, "txt");
  assert.equal(prefs.download.default_directory, expectedDownloads);
  assert.equal(prefs.download.prompt_for_download, false);
  assert.equal(prefs.download.directory_upgrade, true);
  assert.equal(prefs.savefile.default_directory, expectedDownloads);
  assert.equal(prefs.selectfile.last_directory, expectedInbox);

  const cdpCalls = JSON.parse(fs.readFileSync(path.join(dataDir, "profiles", "sc-pref", "mock-cdp.json"), "utf8"));
  const dlCall = cdpCalls.find((c) => c.method === "Browser.setDownloadBehavior");
  assert.ok(dlCall, "应调用 CDP Browser.setDownloadBehavior");
  assert.deepEqual(dlCall.params, {
    behavior: "allow",
    downloadPath: expectedDownloads,
    eventsEnabled: false,
  });

  // 校验 tint2（dock）和 chromium 进程均拿到 DESKTOP_FILES_DIR
  const envEntries = fs.readFileSync(envLogFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(envEntries.some((e) => e.proc === "tint2" && e.screen === "sc-pref" && e.filesDir === expectedFilesDir));
  assert.ok(envEntries.some((e) => e.proc === "chromium" && e.screen === "sc-pref" && e.filesDir === expectedFilesDir));

  // 非代理屏幕不应写入 dns_prefetching.enabled=false 或 net.network_prediction_options=2
  assert.equal(prefs.dns_prefetching, undefined);
  assert.equal(prefs.net, undefined);

  // 2. Preferences 损坏时跳过预写但不阻断启动，且仍发 CDP Browser.setDownloadBehavior 兜底
  assert.equal((await srv.req("POST", "/api/screens/sc-corrupt/browser/start")).status, 200);
  assert.equal(fs.readFileSync(path.join(dataDir, "profiles", "sc-corrupt", "Default", "Preferences"), "utf8"), "{corrupt json");
  const corruptCdp = JSON.parse(fs.readFileSync(path.join(dataDir, "profiles", "sc-corrupt", "mock-cdp.json"), "utf8"));
  assert.ok(corruptCdp.some((c) => c.method === "Browser.setDownloadBehavior" && c.params.downloadPath === path.join(dataDir, "files", "sc-corrupt", "downloads")));

  // 3. 验证 files.desktop 的 Exec 命令：有 DESKTOP_FILES_DIR 打开该目录，未设回退 /data/home
  const desktopFile = fs.readFileSync(FILES_DESKTOP_PATH, "utf8");
  const execLine = desktopFile.split("\n").find((l) => l.startsWith("Exec="));
  assert.ok(execLine, "files.desktop 应包含 Exec= 行");
  const fakeBin = path.join(root, "fake-fm-bin");
  fs.mkdirSync(fakeBin, { recursive: true });
  writeExecutable(path.join(fakeBin, "pcmanfm"), "#!/bin/sh\nprintf '%s' \"$1\"\n");
  const cmd = execLine.slice("Exec=".length);
  const outWithEnv = execFileSync("/bin/sh", ["-c", cmd], {
    env: { ...cleanProxyEnv(), PATH: `${fakeBin}:${process.env.PATH}`, DESKTOP_FILES_DIR: "/data/files/sc-pref" },
    encoding: "utf8",
  });
  assert.equal(outWithEnv, "/data/files/sc-pref");
  const envWithoutFiles = cleanProxyEnv();
  delete envWithoutFiles.DESKTOP_FILES_DIR;
  const outFallback = execFileSync("/bin/sh", ["-c", cmd], {
    env: { ...envWithoutFiles, PATH: `${fakeBin}:${process.env.PATH}` },
    encoding: "utf8",
  });
  assert.equal(outFallback, "/data/home");
});

test("DELETE /api/screens/:id 与孤儿临时屏 GC 同步清理 /data/files/<id>", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-desktop-files-gc-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(path.join(dataDir, "files", "ep-stale-only", "inbox"), { recursive: true });
  fs.writeFileSync(path.join(dataDir, "files", "ep-stale-only", "inbox", "old.txt"), "stale");
  const oldTime = new Date(Date.now() - 120_000);
  fs.utimesSync(path.join(dataDir, "files", "ep-stale-only", "inbox", "old.txt"), oldTime, oldTime);
  fs.utimesSync(path.join(dataDir, "files", "ep-stale-only", "inbox"), oldTime, oldTime);
  fs.utimesSync(path.join(dataDir, "files", "ep-stale-only"), oldTime, oldTime);

  // 非 ep- 命名的纯文件目录不应被孤儿临时屏 GC 误删
  fs.mkdirSync(path.join(dataDir, "files", "regular-only", "inbox"), { recursive: true });
  fs.writeFileSync(path.join(dataDir, "files", "regular-only", "inbox", "keep.txt"), "keep");
  fs.utimesSync(path.join(dataDir, "files", "regular-only", "inbox", "keep.txt"), oldTime, oldTime);
  fs.utimesSync(path.join(dataDir, "files", "regular-only", "inbox"), oldTime, oldTime);
  fs.utimesSync(path.join(dataDir, "files", "regular-only"), oldTime, oldTime);

  const { binDir } = createMockBinDir(root, dataDir);
  const srv = await startDesktopd({
    dataDir,
    binDir,
    extraEnv: { DESKTOP_EPHEMERAL_ORPHAN_MINUTES: "0.01", DESKTOP_IDLE_MINUTES: "30" },
  });
  t.after(async () => {
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 1. 纯残留孤儿文件区 ep-stale-only 在启动 GC 后被清掉，regular-only 保留
  await waitFor(() => !fs.existsSync(path.join(dataDir, "files", "ep-stale-only")), {
    timeoutMs: 3000,
    label: "ep-stale-only swept",
  });
  assert.equal(fs.existsSync(path.join(dataDir, "files", "regular-only", "inbox", "keep.txt")), true);

  // 2. DELETE /api/screens/:id 同步清掉运行中屏与纯文件屏的 /data/files/<id>
  assert.equal((await srv.req("POST", "/api/screens/del-run/browser/start", { body: { isolated: true } })).status, 200);
  assert.equal((await srv.req("PUT", "/api/screens/del-run/files/content?path=inbox/f.txt", { rawBody: Buffer.from("bye") })).status, 201);
  const delRun = await srv.req("DELETE", "/api/screens/del-run");
  assert.equal(delRun.status, 200);
  assert.deepEqual(delRun.json, { deleted: true });
  assert.equal(fs.existsSync(path.join(dataDir, "profiles", "del-run")), false);
  assert.equal(fs.existsSync(path.join(dataDir, "screen-meta", "del-run.json")), false);
  assert.equal(fs.existsSync(path.join(dataDir, "files", "del-run")), false);

  const delFilesOnly = await srv.req("DELETE", "/api/screens/regular-only");
  assert.equal(delFilesOnly.status, 200);
  assert.deepEqual(delFilesOnly.json, { deleted: true });
  assert.equal(fs.existsSync(path.join(dataDir, "files", "regular-only")), false);

  // 3. 停止后的临时屏 ep-stopped 超过阈值后同步删除 /data/files/ep-stopped，运行中临时屏与持久屏保留
  assert.equal((await srv.req("POST", "/api/screens/ep-stopped/browser/start", { body: { isolated: true, ephemeral: true } })).status, 200);
  assert.equal((await srv.req("PUT", "/api/screens/ep-stopped/files/content?path=inbox/a.txt", { rawBody: Buffer.from("tmp") })).status, 201);
  assert.equal((await srv.req("POST", "/api/screens/ep-stopped/stop")).status, 200);

  assert.equal((await srv.req("POST", "/api/screens/ep-running/browser/start", { body: { isolated: true, ephemeral: true } })).status, 200);
  assert.equal((await srv.req("PUT", "/api/screens/ep-running/files/content?path=inbox/a.txt", { rawBody: Buffer.from("live") })).status, 201);

  assert.equal((await srv.req("POST", "/api/screens/perm-stopped/browser/start", { body: { isolated: true, ephemeral: false } })).status, 200);
  assert.equal((await srv.req("PUT", "/api/screens/perm-stopped/files/content?path=inbox/a.txt", { rawBody: Buffer.from("keep") })).status, 201);
  assert.equal((await srv.req("POST", "/api/screens/perm-stopped/stop")).status, 200);

  await waitFor(
    () => !fs.existsSync(path.join(dataDir, "files", "ep-stopped"))
      && !fs.existsSync(path.join(dataDir, "profiles", "ep-stopped"))
      && !fs.existsSync(path.join(dataDir, "screen-meta", "ep-stopped.json")),
    { timeoutMs: 4000, label: "ep-stopped files+profile+meta swept" },
  );

  await new Promise((r) => setTimeout(r, 800));
  assert.equal(fs.existsSync(path.join(dataDir, "files", "ep-running", "inbox", "a.txt")), true);
  assert.equal(fs.existsSync(path.join(dataDir, "files", "perm-stopped", "inbox", "a.txt")), true);
});

test("dir+prefix 组合筛选边界与超长扩展名冲突重命名不超 255 字节", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-desktop-files-edge-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const { binDir } = createMockBinDir(root, dataDir);
  const srv = await startDesktopd({ dataDir, binDir });
  t.after(async () => {
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 1. dir+prefix：prefix 按相对 dir 的子路径匹配；显式带目录路径的 prefix 才按完整路径匹配
  assert.equal((await srv.req("PUT", "/api/screens/e1/files/content?path=inbox/invoice.txt", { rawBody: Buffer.from("inv") })).status, 201);
  assert.equal((await srv.req("PUT", "/api/screens/e1/files/content?path=inbox/abc.txt", { rawBody: Buffer.from("abc") })).status, 201);
  assert.equal((await srv.req("PUT", "/api/screens/e1/files/content?path=inbox/nested/in-deep.txt", { rawBody: Buffer.from("deep") })).status, 201);

  const listIn = await srv.req("GET", "/api/screens/e1/files?dir=inbox&prefix=in");
  assert.equal(listIn.status, 200);
  assert.deepEqual(listIn.json.entries.map((e) => e.path), ["inbox/invoice.txt"]);

  const listFull = await srv.req("GET", "/api/screens/e1/files?dir=inbox&prefix=inbox/in");
  assert.equal(listFull.status, 200);
  assert.deepEqual(listFull.json.entries.map((e) => e.path), ["inbox/invoice.txt"]);

  // 仅传 prefix（无 dir）仍按屏幕根起的完整路径匹配
  const listNoDir = await srv.req("GET", "/api/screens/e1/files?prefix=inbox/abc");
  assert.equal(listNoDir.status, 200);
  assert.deepEqual(listNoDir.json.entries.map((e) => e.path), ["inbox/abc.txt"]);

  // 2. 超长扩展名冲突重命名：扩展名本身吃掉 stem 空间时截断扩展名，名字恒 <= 255 字节且真实落盘
  const nameAscii = `a.${"x".repeat(253)}`; // ext 254 字节，整名 255 字节
  const upA1 = await srv.req("PUT", `/api/screens/e1/files/content?path=${encodeURIComponent(`inbox/${nameAscii}`)}`, { rawBody: Buffer.from("v1") });
  assert.equal(upA1.status, 201);
  const upA2 = await srv.req("PUT", `/api/screens/e1/files/content?path=${encodeURIComponent(`inbox/${nameAscii}`)}`, { rawBody: Buffer.from("v2") });
  assert.equal(upA2.status, 201);
  assert.notEqual(upA2.json.name, upA1.json.name);
  assert.ok(Buffer.byteLength(upA2.json.name, "utf8") <= 255, `重命名后应为 <=255 字节，实际 ${Buffer.byteLength(upA2.json.name, "utf8")}`);
  assert.equal(fs.readFileSync(path.join(dataDir, "files", "e1", "inbox", upA2.json.name), "utf8"), "v2");
  assert.equal(fs.readFileSync(path.join(dataDir, "files", "e1", "inbox", upA1.json.name), "utf8"), "v1");

  // 多字节 UTF-8 超长扩展名：截断落在完整字符边界，不产生半个字符
  const nameMb = `a.${"é".repeat(126)}x`; // ext 1+252+1=254 字节，整名 255 字节
  assert.equal(Buffer.byteLength(nameMb, "utf8"), 255);
  const upB1 = await srv.req("PUT", `/api/screens/e1/files/content?path=${encodeURIComponent(`inbox/${nameMb}`)}`, { rawBody: Buffer.from("m1") });
  assert.equal(upB1.status, 201);
  const upB2 = await srv.req("PUT", `/api/screens/e1/files/content?path=${encodeURIComponent(`inbox/${nameMb}`)}`, { rawBody: Buffer.from("m2") });
  assert.equal(upB2.status, 201);
  assert.ok(Buffer.byteLength(upB2.json.name, "utf8") <= 255, `重命名后应为 <=255 字节，实际 ${Buffer.byteLength(upB2.json.name, "utf8")}`);
  assert.ok(!upB2.json.name.includes("\uFFFD"), "截断不得产生非法字符");
  assert.equal(fs.readFileSync(path.join(dataDir, "files", "e1", "inbox", upB2.json.name), "utf8"), "m2");

  // 3. 冲突重命名不与内部临时文件正则相撞：.hob-up.tmp 可上传，重命名后两个文件都在列表中可见
  assert.equal((await srv.req("PUT", "/api/screens/e1/files/content?path=inbox/.hob-up.tmp", { rawBody: Buffer.from("t1") })).status, 201);
  const upT2 = await srv.req("PUT", "/api/screens/e1/files/content?path=inbox/.hob-up.tmp", { rawBody: Buffer.from("t2") });
  assert.equal(upT2.status, 201);
  assert.notEqual(upT2.json.name, ".hob-up.tmp");
  assert.ok(!/^\.hob-up-[0-9a-f]+\.tmp$/.test(upT2.json.name), `重命名后不应匹配临时文件正则：${upT2.json.name}`);
  const listT = await srv.req("GET", "/api/screens/e1/files?dir=inbox");
  assert.equal(listT.status, 200);
  const listNames = listT.json.entries.map((e) => e.name);
  assert.ok(listNames.includes(".hob-up.tmp") && listNames.includes(upT2.json.name), "两个文件都应在列表中可见");
});

test("alignChromiumPreferences 从代理屏切回直连时清理残留 DNS 禁用项并保留同级偏好", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-prefs-proxy-reset-"));
  try {
    const userDir = path.join(root, "profile");
    const defaultDir = path.join(userDir, "Default");
    fs.mkdirSync(defaultDir, { recursive: true });
    fs.writeFileSync(path.join(defaultDir, "Preferences"), JSON.stringify({
      dns_prefetching: { host_referral_list: ["keep.example"] },
      net: { http_server_properties: { version: 5 } },
    }));
    const screenFiles = ensureScreenFilesDirs(path.join(root, "data"), "sc-reset");

    alignChromiumPreferences(userDir, screenFiles, { proxyEnabled: true });
    let prefs = JSON.parse(fs.readFileSync(path.join(defaultDir, "Preferences"), "utf8"));
    assert.equal(prefs.dns_prefetching.enabled, false);
    assert.deepEqual(prefs.dns_prefetching.host_referral_list, ["keep.example"]);
    assert.equal(prefs.net.network_prediction_options, 2);
    assert.deepEqual(prefs.net.http_server_properties, { version: 5 });

    // 切回直连：清理代理写入的两项，保留同级其他键
    alignChromiumPreferences(userDir, screenFiles, { proxyEnabled: false });
    prefs = JSON.parse(fs.readFileSync(path.join(defaultDir, "Preferences"), "utf8"));
    assert.equal("enabled" in prefs.dns_prefetching, false);
    assert.deepEqual(prefs.dns_prefetching.host_referral_list, ["keep.example"]);
    assert.equal("network_prediction_options" in prefs.net, false);
    assert.deepEqual(prefs.net.http_server_properties, { version: 5 });

    // 原本无同级键时，切回直连后整块 dns_prefetching / net 键均清除
    fs.writeFileSync(path.join(defaultDir, "Preferences"), JSON.stringify({}));
    alignChromiumPreferences(userDir, screenFiles, { proxyEnabled: true });
    alignChromiumPreferences(userDir, screenFiles, { proxyEnabled: false });
    prefs = JSON.parse(fs.readFileSync(path.join(defaultDir, "Preferences"), "utf8"));
    assert.equal(prefs.dns_prefetching, undefined);
    assert.equal(prefs.net, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
