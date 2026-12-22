import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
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

function writeExecutable(file, content) {
  fs.writeFileSync(file, content, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
}

async function waitFor(fn, { timeoutMs = 10000, intervalMs = 50, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`等待超时：${label}`);
}

function assertPortClosed(port) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1");
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`端口 127.0.0.1:${port} 仍在监听或超时未拒绝`));
    }, 2000);
    sock.once("connect", () => {
      clearTimeout(timer);
      sock.destroy();
      reject(new Error(`端口 127.0.0.1:${port} 应当已关闭，但仍接受连接`));
    });
    sock.once("error", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function sendHttpViaProxy(proxyPort, { method = "GET", url, hostHeader, timeoutMs = 5000 }) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, "127.0.0.1");
    const chunks = [];
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("经本地代理桥请求超时"));
    }, timeoutMs);
    socket.on("connect", () => {
      const parsed = new URL(url);
      const host = hostHeader || parsed.host;
      socket.write(`${method} ${url} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
    });
    socket.on("data", (c) => chunks.push(c));
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    socket.on("end", () => {
      clearTimeout(timer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const sep = raw.indexOf("\r\n\r\n");
      const head = sep >= 0 ? raw.slice(0, sep) : raw;
      const body = sep >= 0 ? raw.slice(sep + 4) : "";
      const status = Number(/^HTTP\/1\.[01]\s+(\d{3})/.exec(head)?.[1] || 0);
      resolve({ status, head, body, raw });
    });
  });
}

function startOriginServer(tag) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push({ method: req.method, url: req.url, host: req.headers.host });
    const body = JSON.stringify({ origin: tag, url: req.url, host: req.headers.host });
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body), connection: "close" });
    res.end(body);
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: server.address().port,
        hits,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function startFakeHttpProxy({ username = "", password = "", forwardOriginPort }) {
  const requests = [];
  const expectedAuth = username || password
    ? `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`
    : null;
  const server = http.createServer((req, res) => {
    const auth = req.headers["proxy-authorization"] || "";
    requests.push({ type: "http", url: req.url, authOk: !expectedAuth || auth === expectedAuth });
    if (expectedAuth && auth !== expectedAuth) {
      res.writeHead(407, { "proxy-authenticate": 'Basic realm="mock"', connection: "close" });
      res.end("auth required");
      return;
    }
    const targetUrl = new URL(req.url);
    const up = http.request({
      host: "127.0.0.1",
      port: forwardOriginPort,
      method: req.method,
      path: `${targetUrl.pathname}${targetUrl.search}`,
      headers: { host: targetUrl.host, connection: "close" },
    }, (upRes) => {
      res.writeHead(upRes.statusCode || 200, upRes.headers);
      upRes.pipe(res);
    });
    up.on("error", (err) => {
      res.writeHead(502, { connection: "close" });
      res.end(err.message);
    });
    req.pipe(up);
  });
  server.on("connect", (req, clientSocket, head) => {
    const auth = req.headers["proxy-authorization"] || "";
    requests.push({ type: "connect", target: req.url, authOk: !expectedAuth || auth === expectedAuth });
    if (expectedAuth && auth !== expectedAuth) {
      clientSocket.write("HTTP/1.1 407 Proxy Authentication Required\r\nConnection: close\r\n\r\n");
      clientSocket.destroy();
      return;
    }
    const up = net.connect(forwardOriginPort, "127.0.0.1", () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) up.write(head);
      clientSocket.pipe(up);
      up.pipe(clientSocket);
    });
    up.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => up.destroy());
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: server.address().port,
        requests,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function startFakeSocks5Proxy({ username = "", password = "", forwardOriginPort }) {
  const requests = [];
  const requireAuth = Boolean(username || password);
  const sockets = new Set();

  function readExact(socket, bufState, n) {
    return new Promise((resolve, reject) => {
      const check = () => {
        if (bufState.buf.length >= n) {
          const out = bufState.buf.subarray(0, n);
          bufState.buf = bufState.buf.subarray(n);
          cleanup();
          resolve(out);
        }
      };
      const onData = (c) => { bufState.buf = Buffer.concat([bufState.buf, c]); check(); };
      const onEnd = () => { cleanup(); reject(new Error("eof")); };
      const onErr = (e) => { cleanup(); reject(e); };
      const cleanup = () => {
        socket.off("data", onData);
        socket.off("end", onEnd);
        socket.off("error", onErr);
      };
      socket.on("data", onData);
      socket.on("end", onEnd);
      socket.on("error", onErr);
      check();
    });
  }

  const server = net.createServer(async (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    const bufState = { buf: Buffer.alloc(0) };
    try {
      const greeting = await readExact(socket, bufState, 2);
      assert.equal(greeting[0], 0x05);
      const methods = await readExact(socket, bufState, greeting[1]);
      if (requireAuth) {
        if (!methods.includes(0x02)) {
          socket.write(Buffer.from([0x05, 0xff]));
          socket.destroy();
          return;
        }
        socket.write(Buffer.from([0x05, 0x02]));
        const verUlen = await readExact(socket, bufState, 2);
        const u = (await readExact(socket, bufState, verUlen[1])).toString("utf8");
        const plen = (await readExact(socket, bufState, 1))[0];
        const p = (await readExact(socket, bufState, plen)).toString("utf8");
        const ok = u === username && p === password;
        if (!ok) {
          requests.push({ authOk: false });
          socket.write(Buffer.from([0x01, 0x01]));
          socket.destroy();
          return;
        }
        socket.write(Buffer.from([0x01, 0x00]));
      } else {
        socket.write(Buffer.from([0x05, 0x00]));
      }

      const reqHead = await readExact(socket, bufState, 4);
      const atyp = reqHead[3];
      let host = "";
      if (atyp === 0x01) {
        const ip = await readExact(socket, bufState, 4);
        host = [...ip].join(".");
      } else if (atyp === 0x03) {
        const len = (await readExact(socket, bufState, 1))[0];
        host = (await readExact(socket, bufState, len)).toString("utf8");
      } else if (atyp === 0x04) {
        const ip6 = await readExact(socket, bufState, 16);
        host = ip6.toString("hex");
      }
      const portBuf = await readExact(socket, bufState, 2);
      const dstPort = portBuf.readUInt16BE(0);
      requests.push({ authOk: true, atyp, host, dstPort });

      const up = net.connect(forwardOriginPort, "127.0.0.1", () => {
        socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
        if (bufState.buf.length) up.write(bufState.buf);
        socket.pipe(up);
        up.pipe(socket);
      });
      up.on("error", () => socket.destroy());
      socket.on("error", () => up.destroy());
    } catch {
      socket.destroy();
    }
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: server.address().port,
        requests,
        close: () => new Promise((r) => {
          for (const s of sockets) s.destroy();
          server.close(r);
        }),
      });
    });
  });
}

function createMockBinDir(rootDir, dataDir) {
  const binDir = path.join(rootDir, "mock-bin");
  fs.mkdirSync(binDir, { recursive: true });
  const browserLogFile = path.join(dataDir, "mock-browser-launches.jsonl");
  const tint2LogFile = path.join(dataDir, "mock-tint2-launches.jsonl");
  const vncLogFile = path.join(dataDir, "mock-vnc-launches.jsonl");
  const localeArchiveFile = path.join(dataDir, "mock-locale-archive.txt");
  const localeLogFile = path.join(dataDir, "mock-localedef-events.jsonl");
  const localeFailFlag = path.join(dataDir, "mock-localedef-fail");
  const localeDelayFile = path.join(dataDir, "mock-localedef-delay-ms");
  const failDisplayFlag = path.join(dataDir, "mock-fail-display");

  fs.writeFileSync(localeArchiveFile, "zh_CN.utf8\nen_US.utf8\n");

  writeExecutable(
    path.join(binDir, "Xtigervnc"),
    `#!/usr/bin/env node
import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(vncLogFile)}, JSON.stringify({
  screen: process.env.DESKTOP_SCREEN ?? null,
  HTTP_PROXY: process.env.HTTP_PROXY ?? null,
  TZ: process.env.TZ ?? null,
  LANG: process.env.LANG ?? null,
}) + "\\n");
const failFlag = ${JSON.stringify(failDisplayFlag)};
if (fs.existsSync(failFlag)) {
  process.stderr.write("mock Xtigervnc forced failure\\n");
  process.exit(1);
}
const timer = setInterval(() => {}, 60000);
process.on("SIGTERM", () => { clearInterval(timer); process.exit(0); });
process.on("SIGINT", () => { clearInterval(timer); process.exit(0); });
`,
  );

  writeExecutable(
    path.join(binDir, "openbox"),
    `#!/usr/bin/env node
const timer = setInterval(() => {}, 60000);
process.on("SIGTERM", () => { clearInterval(timer); process.exit(0); });
process.on("SIGINT", () => { clearInterval(timer); process.exit(0); });
`,
  );

  writeExecutable(
    path.join(binDir, "tint2"),
    `#!/usr/bin/env node
import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(tint2LogFile)}, JSON.stringify({
  screen: process.env.DESKTOP_SCREEN ?? null,
  TZ: process.env.TZ ?? null,
  LANG: process.env.LANG ?? null,
  LANGUAGE: process.env.LANGUAGE ?? null,
  HTTP_PROXY: process.env.HTTP_PROXY ?? null,
  HTTPS_PROXY: process.env.HTTPS_PROXY ?? null,
  ALL_PROXY: process.env.ALL_PROXY ?? null,
  NO_PROXY: process.env.NO_PROXY ?? null,
  no_proxy: process.env.no_proxy ?? null,
  DESKTOP_PORT: process.env.DESKTOP_PORT ?? null,
  DESKTOP_DOCK_TOKEN: process.env.DESKTOP_DOCK_TOKEN ?? null,
  DESKTOP_TOKEN: process.env.DESKTOP_TOKEN ?? null,
  DESKTOP_FILES_DIR: process.env.DESKTOP_FILES_DIR ?? null,
}) + "\\n");
const timer = setInterval(() => {}, 60000);
process.on("SIGTERM", () => { clearInterval(timer); process.exit(0); });
process.on("SIGINT", () => { clearInterval(timer); process.exit(0); });
`,
  );

  writeExecutable(path.join(binDir, "hsetroot"), "#!/bin/sh\nexit 0\n");

  writeExecutable(
    path.join(binDir, "dbus-daemon"),
    `#!/usr/bin/env node
import fs from "node:fs";
const addrArg = process.argv.find((a) => a.startsWith("--address=unix:path="));
const sockPath = addrArg ? addrArg.slice("--address=unix:path=".length) : "";
if (sockPath) fs.writeFileSync(sockPath, "mock-dbus");
const timer = setInterval(() => {}, 60000);
process.on("SIGTERM", () => { clearInterval(timer); process.exit(0); });
process.on("SIGINT", () => { clearInterval(timer); process.exit(0); });
`,
  );

  writeExecutable(
    path.join(binDir, "localedef"),
    `#!/usr/bin/env node
import fs from "node:fs";
const archiveFile = ${JSON.stringify(localeArchiveFile)};
const logFile = ${JSON.stringify(localeLogFile)};
const failFlag = ${JSON.stringify(localeFailFlag)};
const delayFile = ${JSON.stringify(localeDelayFile)};
const args = process.argv.slice(2);
if (args[0] === "--list-archive") {
  process.stdout.write(fs.existsSync(archiveFile) ? fs.readFileSync(archiveFile, "utf8") : "");
  process.exit(0);
}
const iIdx = args.indexOf("-i");
const posix = iIdx >= 0 ? args[iIdx + 1] : "unknown";
fs.appendFileSync(logFile, JSON.stringify({ event: "start", posix, at: Date.now(), pid: process.pid }) + "\\n");
const delayMs = fs.existsSync(delayFile) ? Number(fs.readFileSync(delayFile, "utf8").trim()) || 0 : 0;
if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
if (fs.existsSync(failFlag)) {
  fs.appendFileSync(logFile, JSON.stringify({ event: "fail", posix, at: Date.now(), pid: process.pid }) + "\\n");
  process.stderr.write("cannot write locale archive: permission denied\\n");
  process.exit(1);
}
const entry = posix + ".utf8\\n";
const existing = fs.existsSync(archiveFile) ? fs.readFileSync(archiveFile, "utf8") : "";
if (!existing.includes(entry)) fs.appendFileSync(archiveFile, entry);
fs.appendFileSync(logFile, JSON.stringify({ event: "end", posix, at: Date.now(), pid: process.pid }) + "\\n");
process.exit(0);
`,
  );

  writeExecutable(
    path.join(binDir, "xdotool"),
    `#!/usr/bin/env node
import fs from "node:fs";
const failFlag = ${JSON.stringify(failDisplayFlag)};
const args = process.argv.slice(2);
if (args[0] === "getdisplaygeometry") {
  if (fs.existsSync(failFlag)) process.exit(1);
  process.stdout.write("1280 800\\n");
  process.exit(0);
}
if (args[0] === "search") {
  const clsArg = args[args.length - 1] || "";
  const profile = clsArg.replace(/^\\^/, "").replace(/\\$$/, "").replace(/^hob-/, "");
  process.stdout.write("0x01000001\\n");
  process.exit(0);
}
if (args[0] === "getactivewindow") {
  process.stdout.write("16777217\\n");
  process.exit(0);
}
if (args[0] === "getwindowgeometry") {
  process.stdout.write("WINDOW=16777217\\nX=0\\nY=0\\nWIDTH=1200\\nHEIGHT=760\\nSCREEN=0\\n");
  process.exit(0);
}
process.exit(0);
`,
  );

  writeExecutable(
    path.join(binDir, "wmctrl"),
    `#!/bin/sh
echo "0x01000001  0 12345 0 0 1200 760 browser.Chromium host Mock Window"
exit 0
`,
  );

  writeExecutable(
    path.join(binDir, "xprop"),
    `#!/bin/sh
echo "_NET_WM_WINDOW_TYPE(ATOM) = _NET_WM_WINDOW_TYPE_NORMAL"
echo "_NET_WM_STATE(ATOM) ="
exit 0
`,
  );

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

fs.appendFileSync(${JSON.stringify(browserLogFile)}, JSON.stringify({
  profile,
  args,
  env: {
    TZ: process.env.TZ ?? null,
    LANG: process.env.LANG ?? null,
    LANGUAGE: process.env.LANGUAGE ?? null,
    HTTP_PROXY: process.env.HTTP_PROXY ?? null,
    HTTPS_PROXY: process.env.HTTPS_PROXY ?? null,
    ALL_PROXY: process.env.ALL_PROXY ?? null,
    http_proxy: process.env.http_proxy ?? null,
    https_proxy: process.env.https_proxy ?? null,
    all_proxy: process.env.all_proxy ?? null,
    NO_PROXY: process.env.NO_PROXY ?? null,
    no_proxy: process.env.no_proxy ?? null,
    DESKTOP_FILES_DIR: process.env.DESKTOP_FILES_DIR ?? null,
    DESKTOP_SCREEN: process.env.DESKTOP_SCREEN ?? null,
    DESKTOP_TOKEN: process.env.DESKTOP_TOKEN ?? null,
    DESKTOP_DOCK_TOKEN: process.env.DESKTOP_DOCK_TOKEN ?? null,
  },
}) + "\\n");

const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/devtools/browser/mock" });
wss.on("listening", () => {
  const { port } = wss.address();
  fs.writeFileSync(path.join(userDir, "DevToolsActivePort"), port + "\\n/devtools/browser/mock\\n");
});
wss.on("connection", (ws) => {
  ws.on("message", (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.method === "Storage.getCookies") {
      ws.send(JSON.stringify({ id: msg.id, result: { cookies: [] } }));
      return;
    }
    if (msg.method === "Browser.close") {
      ws.send(JSON.stringify({ id: msg.id, result: {} }), () => {
        for (const c of wss.clients) c.terminate();
        wss.close(() => process.exit(0));
      });
      return;
    }
    ws.send(JSON.stringify({ id: msg.id, result: {} }));
  });
});
process.on("SIGTERM", () => { for (const c of wss.clients) c.terminate(); wss.close(() => process.exit(0)); });
process.on("SIGINT", () => { for (const c of wss.clients) c.terminate(); wss.close(() => process.exit(0)); });
`,
  );

  return {
    binDir,
    browserLogFile,
    tint2LogFile,
    vncLogFile,
    localeArchiveFile,
    localeLogFile,
    localeFailFlag,
    localeDelayFile,
    failDisplayFlag,
  };
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function collectFilesText(dir) {
  let out = "";
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out += collectFilesText(full);
    else if (entry.isFile()) {
      try { out += "\n" + fs.readFileSync(full, "utf8"); } catch {}
    }
  }
  return out;
}

async function startDesktopd({ dataDir, binDir, token = "test-master-token", extraEnv = {} }) {
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}`;
  const env = cleanProxyEnv({
    ...process.env,
    PATH: `${binDir}:${process.env.PATH || "/usr/bin:/bin"}`,
    DESKTOP_DATA: dataDir,
    DESKTOP_PORT: String(port),
    DESKTOP_TOKEN: token,
    DESKTOP_BROWSER: "chromium",
    DESKTOP_LANG: "zh-CN",
    DESKTOP_AUTO_RESTORE_PACKAGES: "0",
    TZ: "UTC",
    ...extraEnv,
  });

  let stdout = "";
  let stderr = "";
  const child = spawn(process.execPath, [SERVER_PATH], { env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
  child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });

  async function req(method, pathname, { authToken = token, body, rawBody, headers = {} } = {}) {
    const reqHeaders = { ...headers };
    if (authToken !== null) reqHeaders.Authorization = `Bearer ${authToken}`;
    let payload;
    if (rawBody !== undefined) {
      payload = rawBody;
      if (!reqHeaders["content-type"]) reqHeaders["content-type"] = "application/json";
    } else if (body !== undefined) {
      payload = JSON.stringify(body);
      reqHeaders["content-type"] = "application/json";
    }
    const res = await fetch(`${baseUrl}${pathname}`, { method, headers: reqHeaders, body: payload });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    return { status: res.status, json, text };
  }

  await waitFor(async () => {
    if (child.exitCode !== null) throw new Error(`desktopd 提前退出（code=${child.exitCode}）：${stderr}`);
    try {
      const r = await req("GET", "/api/health");
      return r.status === 200;
    } catch {
      return false;
    }
  }, { timeoutMs: 10000, label: "desktopd ready" });

  async function stop() {
    if (child.exitCode !== null) return;
    child.kill("SIGTERM");
    await new Promise((resolve) => {
      const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} resolve(); }, 5000);
      child.once("exit", () => { clearTimeout(timer); resolve(); });
    });
  }

  return {
    port,
    baseUrl,
    wsUrl,
    token,
    req,
    stop,
    getLogs: () => `${stdout}\n${stderr}`,
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

function assertNoSecretLeaks(haystack, secrets, label) {
  for (const secret of secrets) {
    assert.equal(haystack.includes(secret), false, `${label} 不应包含敏感值 "${secret}"`);
    const enc = encodeURIComponent(secret);
    if (enc !== secret) {
      assert.equal(haystack.includes(enc), false, `${label} 不应包含编码后的敏感值`);
    }
  }
}

test("能力宣告、向后兼容、权限边界、输入校验与无密报错", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-p2a3-compat-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const mocks = createMockBinDir(root, dataDir);
  const srv = await startDesktopd({ dataDir, binDir: mocks.binDir });
  t.after(async () => {
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 1. capabilities 包含 screen-proxy 和 screen-locale，保留全部既有能力
  const health = await srv.req("GET", "/api/health");
  assert.equal(health.status, 200);
  for (const cap of [
    "screen-delete",
    "screen-isolation",
    "screen-ephemeral",
    "screen-files",
    "screen-proxy",
    "screen-locale",
    "system-packages",
    "exec",
    "desktop-apps",
    "windows",
  ]) {
    assert.ok(health.json.capabilities.includes(cap), `缺少 capability ${cap}`);
  }

  // 2. 老式主屏空体请求：不写 screen-meta，不加 --proxy-server，沿用 x-hob-timezone > TZ 与容器默认语言
  const legacyStart = await srv.req("POST", "/api/screens/primary/browser/start", {
    headers: { "x-hob-timezone": "Asia/Shanghai" },
  });
  assert.equal(legacyStart.status, 200);
  assert.equal(fs.existsSync(path.join(dataDir, "screen-meta", "primary.json")), false);
  const legacyBrowser = readJsonl(mocks.browserLogFile).find((r) => r.profile === "primary");
  assert.ok(legacyBrowser);
  assert.equal(legacyBrowser.args.some((a) => a.startsWith("--proxy-server=")), false);
  assert.ok(legacyBrowser.args.includes("--lang=zh-CN"));
  assert.ok(legacyBrowser.args.includes("--accept-lang=zh-CN,zh"));
  assert.equal(legacyBrowser.env.TZ, "Asia/Shanghai");
  assert.equal(legacyBrowser.env.LANG, "zh_CN.UTF-8");
  assert.equal(legacyBrowser.env.HTTP_PROXY, null);

  // health.screens 中未配置覆盖的旧屏不包含 timezone/lang/proxy 冗余键
  const hLegacy = (await srv.req("GET", "/api/health")).json.screens.find((s) => s.id === "primary");
  assert.equal(Object.hasOwn(hLegacy, "timezone"), false);
  assert.equal(Object.hasOwn(hLegacy, "lang"), false);
  assert.equal(Object.hasOwn(hLegacy, "proxy"), false);

  // 3. 共享屏 / 主屏严禁配置代理
  const sharedReject1 = await srv.req("POST", "/api/screens/shared-a/start", {
    body: { isolated: false, proxyUrl: "http://127.0.0.1:18080" },
  });
  assert.equal(sharedReject1.status, 400);
  assert.equal(sharedReject1.json.error.code, "proxy_requires_isolation");
  assert.equal(fs.existsSync(path.join(dataDir, "screen-meta", "shared-a.json")), false);

  const sharedReject2 = await srv.req("POST", "/api/screens/shared-b/start", {
    body: { proxy: { protocol: "http", host: "127.0.0.1", port: 18080, hasAuth: false } },
  });
  assert.equal(sharedReject2.status, 400);
  assert.equal(sharedReject2.json.error.code, "proxy_requires_isolation");

  // 共享屏只有明确标记为默认来源时才允许带代理启动，并在 health 中标明跟随默认
  const defaultProxyStart = await srv.req("POST", "/api/screens/shared-default/browser/start", {
    body: { isolated: false, proxySource: "default", proxyUrl: "http://127.0.0.1:18080" },
  });
  assert.equal(defaultProxyStart.status, 200);
  const defaultScreen = (await srv.req("GET", "/api/health")).json.screens.find((s) => s.id === "shared-default");
  assert.equal(defaultScreen.proxySource, "default");
  assert.equal(defaultScreen.proxy.host, "127.0.0.1");
  assert.equal((await srv.req("POST", "/api/screens/shared-default/stop")).status, 200);

  const patchSharedProxy = await srv.req("PATCH", "/api/screens/primary/meta", {
    body: { proxy: { protocol: "http", host: "127.0.0.1", port: 18080, hasAuth: false } },
  });
  assert.equal(patchSharedProxy.status, 400);
  assert.equal(patchSharedProxy.json.error.code, "proxy_requires_isolation");

  // 默认来源必须按每次启动请求重新写入，不能沿用上一次的代理元数据。
  const transitionId = "shared-default-transition";
  for (const host of ["proxy-a.example.test", "proxy-b.example.test"]) {
    const response = await srv.req("POST", `/api/screens/${transitionId}/browser/start`, {
      body: { isolated: false, proxySource: "default", proxy: { protocol: "http", host, port: 8080, hasAuth: false }, proxyUrl: `http://${host}:8080` },
    });
    assert.equal(response.status, 200);
    const stored = JSON.parse(fs.readFileSync(path.join(dataDir, "screen-meta", `${transitionId}.json`), "utf8"));
    assert.equal(stored.proxySource, "default");
    assert.equal(stored.proxy.host, host);
    await srv.req("POST", `/api/screens/${transitionId}/stop`);
  }
  const directTransition = await srv.req("POST", `/api/screens/${transitionId}/browser/start`, {
    body: { isolated: false, proxySource: "direct", proxy: null },
  });
  assert.equal(directTransition.status, 200);
  const directStored = JSON.parse(fs.readFileSync(path.join(dataDir, "screen-meta", `${transitionId}.json`), "utf8"));
  // 直连不单独记：没有代理、也没有 default 来源就是直连
  assert.equal(Object.hasOwn(directStored, "proxySource"), false);
  assert.equal(Object.hasOwn(directStored, "proxy"), false);
  await srv.req("POST", `/api/screens/${transitionId}/stop`);
  const defaultAgain = await srv.req("POST", `/api/screens/${transitionId}/browser/start`, {
    body: { isolated: false, proxySource: "default", proxy: { protocol: "http", host: "proxy-a.example.test", port: 8080, hasAuth: false }, proxyUrl: "http://proxy-a.example.test:8080" },
  });
  assert.equal(defaultAgain.status, 200);
  const defaultAgainStored = JSON.parse(fs.readFileSync(path.join(dataDir, "screen-meta", `${transitionId}.json`), "utf8"));
  assert.equal(defaultAgainStored.proxySource, "default");
  assert.equal(defaultAgainStored.proxy.host, "proxy-a.example.test");
  await srv.req("POST", `/api/screens/${transitionId}/stop`);

  // 4. 非法参数与凭据零回显校验（含缺少协议前缀的畸形 proxyUrl）
  const badTz = await srv.req("POST", "/api/screens/bad-tz/start", { body: { isolated: true, timezone: "Asia/NoSuchPlace" } });
  assert.equal(badTz.status, 400);
  assert.equal(badTz.json.error.code, "invalid_timezone");

  const badLangSyntax = await srv.req("POST", "/api/screens/bad-lang/start", { body: { isolated: true, lang: "bad_lang!@#" } });
  assert.equal(badLangSyntax.status, 400);
  assert.equal(badLangSyntax.json.error.code, "invalid_lang");

  const badLangMissing = await srv.req("POST", "/api/screens/bad-lang2/start", { body: { isolated: true, lang: "zz-ZZ" } });
  assert.equal(badLangMissing.status, 400);
  assert.equal(badLangMissing.json.error.code, "invalid_lang");
  assert.equal(fs.existsSync(path.join(dataDir, "screen-meta", "bad-lang2.json")), false);

  const leakedUser = "leakuser-9981";
  const leakedPass = "leakpass!7766";
  const malformedNoScheme = await srv.req("POST", "/api/screens/bad-url/start", {
    body: { isolated: true, proxyUrl: `${leakedUser}:${leakedPass}@127.0.0.1:1080` },
  });
  assert.equal(malformedNoScheme.status, 400);
  assert.equal(malformedNoScheme.json.error.code, "invalid_proxy_url");
  assertNoSecretLeaks(malformedNoScheme.text, [leakedUser, leakedPass], "malformed proxyUrl error response");

  const malformedCredInMeta = await srv.req("POST", "/api/screens/bad-meta-proxy/start", {
    body: { isolated: true, proxy: { protocol: "socks5", host: "127.0.0.1", port: 1080, hasAuth: true, username: leakedUser, password: leakedPass } },
  });
  assert.equal(malformedCredInMeta.status, 400);
  assert.equal(malformedCredInMeta.json.error.code, "invalid_proxy");
  assertNoSecretLeaks(malformedCredInMeta.text, [leakedUser, leakedPass], "proxy meta cred error response");

  const patchProxyUrl = await srv.req("PATCH", "/api/screens/primary/meta", {
    body: { proxyUrl: `http://${leakedUser}:${leakedPass}@127.0.0.1:8080` },
  });
  assert.equal(patchProxyUrl.status, 400);
  assert.equal(patchProxyUrl.json.error.code, "invalid_proxy");
  assertNoSecretLeaks(patchProxyUrl.text, [leakedUser, leakedPass], "PATCH proxyUrl error response");

  const mismatchProxy = await srv.req("POST", "/api/screens/bad-mismatch/start", {
    body: {
      isolated: true,
      proxy: { protocol: "http", host: "127.0.0.1", port: 18080, hasAuth: true },
      proxyUrl: "http://127.0.0.1:18080",
    },
  });
  assert.equal(mismatchProxy.status, 400);
  assert.equal(mismatchProxy.json.error.code, "proxy_mismatch");

  // dockToken 权限隔离
  const dockTok = dockTokenFor(srv.token, "primary");
  assert.equal((await srv.req("POST", "/api/screens/primary/start", { authToken: dockTok, body: {} })).status, 401);
  assert.equal((await srv.req("PATCH", "/api/screens/primary/meta", { authToken: dockTok, body: { timezone: "Asia/Tokyo" } })).status, 401);
  assert.equal((await srv.req("POST", "/api/screens/primary/browser/start", { authToken: dockTok, body: { proxyUrl: "http://127.0.0.1:8080" } })).status, 403);

  assertNoSecretLeaks(srv.getLogs(), [leakedUser, leakedPass], "desktopd logs");
});

test("双屏并行代理/时区/语言完全隔离、真实回环转发、全链路零凭据泄露与停屏回收", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-p2a3-parallel-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const mocks = createMockBinDir(root, dataDir);

  const originA = await startOriginServer("origin-jp");
  const originB = await startOriginServer("origin-us");
  const userA = "jp-acct-secret";
  const passA = "jp-p@ss!4321";
  const userB = "us-acct-secret";
  const passB = "us-p@ss!9876";
  const socksProxyA = await startFakeSocks5Proxy({ username: userA, password: passA, forwardOriginPort: originA.port });
  const httpProxyB = await startFakeHttpProxy({ username: userB, password: passB, forwardOriginPort: originB.port });

  const srv = await startDesktopd({ dataDir, binDir: mocks.binDir });
  t.after(async () => {
    await srv.stop();
    await Promise.all([socksProxyA.close(), httpProxyB.close(), originA.close(), originB.close()]);
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 订阅 WS /api/events 校验事件脱敏
  const wsEvents = [];
  const ws = new WebSocket(`${srv.wsUrl}/api/events`, { headers: { Authorization: `Bearer ${srv.token}` } });
  ws.on("message", (m) => wsEvents.push(m.toString("utf8")));
  t.after(() => ws.close());
  await waitFor(() => wsEvents.length > 0, { label: "ws initial event" });

  // 并行启动 A（SOCKS5+认证+东京+日语）、B（HTTP+认证+纽约+英语）、C（直连默认）
  const urlA = `socks5h://${encodeURIComponent(userA)}:${encodeURIComponent(passA)}@127.0.0.1:${socksProxyA.port}`;
  const urlB = `http://${encodeURIComponent(userB)}:${encodeURIComponent(passB)}@127.0.0.1:${httpProxyB.port}`;

  const [resA, resB, resC] = await Promise.all([
    srv.req("POST", "/api/screens/sc-jp/browser/start", {
      headers: { "x-hob-timezone": "Asia/Shanghai" },
      body: {
        isolated: true,
        ephemeral: false,
        title: "东京业务",
        timezone: "Asia/Tokyo",
        lang: "ja-JP",
        proxy: { protocol: "socks5", host: "127.0.0.1", port: socksProxyA.port, hasAuth: true, presetId: "jp-exit", presetName: "日本出口" },
        proxyUrl: urlA,
      },
    }),
    srv.req("POST", "/api/screens/sc-us/browser/start", {
      headers: { "x-hob-timezone": "Asia/Shanghai" },
      body: {
        isolated: true,
        ephemeral: false,
        title: "纽约业务",
        timezone: "America/New_York",
        lang: "en-US",
        proxyUrl: urlB,
      },
    }),
    srv.req("POST", "/api/screens/sc-direct/browser/start", {
      headers: { "x-hob-timezone": "Asia/Shanghai" },
    }),
  ]);
  assert.equal(resA.status, 200, resA.text);
  assert.equal(resB.status, 200, resB.text);
  assert.equal(resC.status, 200, resC.text);

  // 1. 核对三块屏浏览器启动参数与环境完全隔离
  const launches = readJsonl(mocks.browserLogFile);
  const bA = launches.find((l) => l.profile === "sc-jp");
  const bB = launches.find((l) => l.profile === "sc-us");
  const bC = launches.find((l) => l.profile === "sc-direct");
  assert.ok(bA && bB && bC);

  const proxyArgA = bA.args.find((a) => a.startsWith("--proxy-server="));
  const proxyArgB = bB.args.find((a) => a.startsWith("--proxy-server="));
  assert.match(proxyArgA, /^--proxy-server=http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(proxyArgB, /^--proxy-server=http:\/\/127\.0\.0\.1:\d+$/);
  assert.notEqual(proxyArgA, proxyArgB);
  assert.ok(bA.args.includes("--proxy-bypass-list=localhost;127.0.0.1;[::1]"));
  assert.ok(bB.args.includes("--proxy-bypass-list=localhost;127.0.0.1;[::1]"));
  assert.ok(bA.args.includes("--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost , EXCLUDE ::1"));
  assert.ok(bB.args.includes("--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost , EXCLUDE ::1"));
  assert.equal(bC.args.some((a) => a.startsWith("--proxy-server=")), false);
  assert.equal(bC.args.some((a) => a.startsWith("--host-resolver-rules=")), false);

  const prefsA = JSON.parse(fs.readFileSync(path.join(dataDir, "profiles", "sc-jp", "Default", "Preferences"), "utf8"));
  const prefsC = JSON.parse(fs.readFileSync(path.join(dataDir, "profiles", "sc-direct", "Default", "Preferences"), "utf8"));
  assert.equal(prefsA.dns_prefetching?.enabled, false);
  assert.equal(prefsA.net?.network_prediction_options, 2);
  assert.equal(prefsC.dns_prefetching, undefined);
  assert.equal(prefsC.net, undefined);

  assert.ok(bA.args.includes("--lang=ja-JP") && bA.args.includes("--accept-lang=ja-JP,ja"));
  assert.ok(bB.args.includes("--lang=en-US") && bB.args.includes("--accept-lang=en-US,en"));
  assert.ok(bC.args.includes("--lang=zh-CN") && bC.args.includes("--accept-lang=zh-CN,zh"));

  const bridgeUrlA = proxyArgA.slice("--proxy-server=".length);
  const bridgeUrlB = proxyArgB.slice("--proxy-server=".length);
  const portA = Number(new URL(bridgeUrlA).port);
  const portB = Number(new URL(bridgeUrlB).port);

  assert.equal(bA.env.TZ, "Asia/Tokyo");
  assert.equal(bA.env.LANG, "ja_JP.UTF-8");
  assert.equal(bA.env.LANGUAGE, "ja_JP:ja");
  assert.equal(bA.env.HTTP_PROXY, bridgeUrlA);
  assert.equal(bA.env.HTTPS_PROXY, bridgeUrlA);
  assert.equal(bA.env.ALL_PROXY, bridgeUrlA);
  assert.equal(bA.env.NO_PROXY, "localhost,127.0.0.1,::1");
  assert.equal(bA.env.no_proxy, "localhost,127.0.0.1,::1");
  assert.equal(bA.env.DESKTOP_TOKEN, null);

  assert.equal(bB.env.TZ, "America/New_York");
  assert.equal(bB.env.LANG, "en_US.UTF-8");
  assert.equal(bB.env.HTTP_PROXY, bridgeUrlB);
  assert.equal(bB.env.NO_PROXY, "localhost,127.0.0.1,::1");

  assert.equal(bC.env.TZ, "Asia/Shanghai");
  assert.equal(bC.env.LANG, "zh_CN.UTF-8");
  assert.equal(bC.env.HTTP_PROXY, null);

  // 2. 核对 /exec 与现有能力（files/windows）在带代理与自定义语言/时区屏上协同正常
  const execA = await srv.req("POST", "/api/screens/sc-jp/exec", {
    headers: { "x-hob-timezone": "Europe/Berlin" },
    body: { command: 'printf "%s|%s|%s|%s" "$TZ" "$LANG" "$HTTP_PROXY" "$NO_PROXY"' },
  });
  assert.equal(execA.status, 200);
  assert.equal(execA.json.stdout, `Asia/Tokyo|ja_JP.UTF-8|${bridgeUrlA}|localhost,127.0.0.1,::1`);

  const filesRes = await srv.req("GET", "/api/screens/sc-jp/files");
  assert.equal(filesRes.status, 200);
  const winRes = await srv.req("GET", "/api/screens/sc-jp/windows");
  assert.equal(winRes.status, 200);

  // 3. 真实流量分别经屏 A / 屏 B 回环桥走对应上游代理，验证 SOCKS5 ATYP=0x03 与 HTTP Basic 认证
  const respA = await sendHttpViaProxy(portA, { url: "http://tokyo-check.test/hello" });
  assert.equal(respA.status, 200);
  assert.equal(JSON.parse(respA.body).origin, "origin-jp");
  assert.equal(socksProxyA.requests.length, 1);
  assert.equal(socksProxyA.requests[0].authOk, true);
  assert.equal(socksProxyA.requests[0].atyp, 0x03, "SOCKS5 域名须走 ATYP=0x03 远程解析");
  assert.equal(socksProxyA.requests[0].host, "tokyo-check.test");
  assert.equal(httpProxyB.requests.length, 0);

  const respB = await sendHttpViaProxy(portB, { url: "http://ny-check.test/world" });
  assert.equal(respB.status, 200);
  assert.equal(JSON.parse(respB.body).origin, "origin-us");
  assert.equal(httpProxyB.requests.length, 1);
  assert.equal(httpProxyB.requests[0].authOk, true);
  assert.equal(socksProxyA.requests.length, 1);

  // 4. 校验 health / events / screen-meta（0o600）脱敏且无全局污染
  const healthAfter = await srv.req("GET", "/api/health");
  assert.equal(healthAfter.json.timezone, "UTC", "全局 TZ 不应被单屏污染");
  assert.equal(healthAfter.json.lang.tag, "zh-CN", "全局 lang 不应被单屏污染");
  const sA = healthAfter.json.screens.find((s) => s.id === "sc-jp");
  const sB = healthAfter.json.screens.find((s) => s.id === "sc-us");
  assert.deepEqual(sA.proxy, { protocol: "socks5", host: "127.0.0.1", port: socksProxyA.port, hasAuth: true });
  assert.equal(sA.timezone, "Asia/Tokyo");
  assert.equal(sA.lang, "ja-JP");
  assert.deepEqual(sB.proxy, { protocol: "http", host: "127.0.0.1", port: httpProxyB.port, hasAuth: true });
  assert.equal(sB.timezone, "America/New_York");
  assert.equal(sB.lang, "en-US");

  const metaAFile = path.join(dataDir, "screen-meta", "sc-jp.json");
  assert.equal(fs.statSync(metaAFile).mode & 0o777, 0o600);
  const metaA = JSON.parse(fs.readFileSync(metaAFile, "utf8"));
  assert.deepEqual(metaA.proxy, { protocol: "socks5", host: "127.0.0.1", port: socksProxyA.port, hasAuth: true });
  assert.equal(Object.hasOwn(metaA.proxy, "presetId"), false, "desktopd screen-meta 仅存脱敏四元组");

  const allSecrets = [
    userA,
    passA,
    userB,
    passB,
    Buffer.from(`${userA}:${passA}`).toString("base64"),
    Buffer.from(`${userB}:${passB}`).toString("base64"),
  ];
  assertNoSecretLeaks(healthAfter.text, allSecrets, "GET /api/health");
  assertNoSecretLeaks(wsEvents.join("\n"), allSecrets, "WS /api/events");
  assertNoSecretLeaks(collectFilesText(path.join(dataDir, "screen-meta")), allSecrets, "screen-meta dir");
  assertNoSecretLeaks(collectFilesText(path.join(dataDir, "profiles")), allSecrets, "profiles dir");
  assertNoSecretLeaks(fs.readFileSync(mocks.browserLogFile, "utf8"), allSecrets, "chromium argv/env");
  assertNoSecretLeaks(fs.readFileSync(mocks.tint2LogFile, "utf8"), allSecrets, "tint2 env");
  assertNoSecretLeaks(srv.getLogs(), allSecrets, "desktopd stdout/stderr");

  // 5. 停屏 A：仅关闭 A 的本地回环桥，B 与 C 毫发无损
  assert.equal((await srv.req("POST", "/api/screens/sc-jp/stop")).status, 200);
  await assertPortClosed(portA);

  const respBStill = await sendHttpViaProxy(portB, { url: "http://ny-still.test/ok" });
  assert.equal(respBStill.status, 200);
  assert.equal(JSON.parse(respBStill.body).origin, "origin-us");
});

test("Fail-Closed（缺凭据/上游认证失败）、dock 重开复用上下文、无密代理跨重启重建", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-p2a3-failclosed-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const mocks = createMockBinDir(root, dataDir);

  const origin = await startOriginServer("origin-fc");
  const goodUser = "fc-user";
  const goodPass = "fc-secret-pass-77";
  const badPass = "wrong-secret-pass-88";
  const authProxy = await startFakeHttpProxy({ username: goodUser, password: goodPass, forwardOriginPort: origin.port });
  const openProxy = await startFakeHttpProxy({ forwardOriginPort: origin.port });

  let srv = await startDesktopd({ dataDir, binDir: mocks.binDir });
  t.after(async () => {
    await srv.stop();
    await Promise.all([authProxy.close(), openProxy.close(), origin.close()]);
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 1. 启动带认证屏后停止
  const authUrl = `http://${goodUser}:${goodPass}@127.0.0.1:${authProxy.port}`;
  assert.equal((await srv.req("POST", "/api/screens/sc-auth/browser/start", {
    body: { isolated: true, timezone: "Asia/Tokyo", lang: "ja-JP", proxyUrl: authUrl },
  })).status, 200);

  // 2. 屏幕运行中：仅停浏览器，用真实 dock-browser.mjs 重开，验证复用同一桥端口与时区/语言上下文
  const launch1 = readJsonl(mocks.browserLogFile).filter((l) => l.profile === "sc-auth").at(-1);
  const bridgeArg1 = launch1.args.find((a) => a.startsWith("--proxy-server="));
  const tint2Env = readJsonl(mocks.tint2LogFile).find((e) => e.screen === "sc-auth");
  assert.ok(tint2Env && tint2Env.DESKTOP_DOCK_TOKEN);

  assert.equal((await srv.req("POST", "/api/screens/sc-auth/browser/stop")).status, 200);
  await new Promise((resolve, reject) => {
    execFile(process.execPath, [DOCK_BROWSER_PATH], {
      env: {
        PATH: process.env.PATH,
        DESKTOP_SCREEN: "sc-auth",
        DESKTOP_DOCK_TOKEN: tint2Env.DESKTOP_DOCK_TOKEN,
        DESKTOP_PORT: tint2Env.DESKTOP_PORT,
        HTTP_PROXY: tint2Env.HTTP_PROXY,
        NO_PROXY: tint2Env.NO_PROXY,
      },
    }, (err, _out, errText) => (err ? reject(new Error(`dock-browser failed: ${errText || err.message}`)) : resolve()));
  });
  const launch2 = readJsonl(mocks.browserLogFile).filter((l) => l.profile === "sc-auth").at(-1);
  assert.notEqual(launch2, launch1);
  assert.equal(launch2.args.find((a) => a.startsWith("--proxy-server=")), bridgeArg1, "dock 重开应复用运行中屏的同一本地代理桥");
  assert.equal(launch2.env.TZ, "Asia/Tokyo");
  assert.equal(launch2.env.LANG, "ja_JP.UTF-8");

  // 3. 停屏后不传 proxyUrl 唤醒：所有入口一律 409 proxy_credentials_required，绝不静默直连
  assert.equal((await srv.req("POST", "/api/screens/sc-auth/stop")).status, 200);
  const dockTok = dockTokenFor(srv.token, "sc-auth");

  for (const attempt of [
    await srv.req("POST", "/api/screens/sc-auth/start", { body: {} }),
    await srv.req("POST", "/api/screens/sc-auth/browser/start", { body: {} }),
    await srv.req("POST", "/api/screens/sc-auth/browser/start", { authToken: dockTok }),
    await srv.req("POST", "/api/screens/sc-auth/exec", { body: { command: "echo nope" } }),
    await srv.req("POST", "/api/desktop-apps", { body: { name: "App1", screenId: "sc-auth", command: "sleep 10" } }),
  ]) {
    assert.equal(attempt.status, 409, `缺凭据冷启动应返回 409，实际 ${attempt.status}: ${attempt.text}`);
    assert.equal(attempt.json.error.code, "proxy_credentials_required");
  }
  const hStopped = (await srv.req("GET", "/api/health")).json.screens.find((s) => s.id === "sc-auth");
  assert.equal(hStopped.running, false);

  // 4. 上游认证失败（错密码）：桥返回 502、绝不直连源站、日志无凭据
  const badUrl = `http://${goodUser}:${badPass}@127.0.0.1:${authProxy.port}`;
  assert.equal((await srv.req("POST", "/api/screens/sc-badauth/browser/start", {
    body: { isolated: true, proxyUrl: badUrl },
  })).status, 200);
  const badLaunch = readJsonl(mocks.browserLogFile).find((l) => l.profile === "sc-badauth");
  const badBridgePort = Number(new URL(badLaunch.args.find((a) => a.startsWith("--proxy-server=")).slice("--proxy-server=".length)).port);
  const originHitsBefore = origin.hits.length;
  const badResp = await sendHttpViaProxy(badBridgePort, { url: "http://blocked.test/secret" });
  assert.equal(badResp.status, 502);
  assert.equal(origin.hits.length, originHitsBefore, "上游 407 绝不能回退直连源站");
  assertNoSecretLeaks(srv.getLogs(), [goodUser, goodPass, badPass], "407 error logs");

  // 5. 无认证代理屏（hasAuth: false）：重启 desktopd 后空体冷启动自动重建本地桥并继续走代理
  assert.equal((await srv.req("POST", "/api/screens/sc-open/browser/start", {
    body: {
      isolated: true,
      timezone: "Europe/London",
      lang: "en-US",
      proxy: { protocol: "http", host: "127.0.0.1", port: openProxy.port, hasAuth: false },
    },
  })).status, 200);
  assert.equal((await srv.req("POST", "/api/screens/sc-open/stop")).status, 200);

  await srv.stop();
  srv = await startDesktopd({ dataDir, binDir: mocks.binDir });
  const hAfterRestart = (await srv.req("GET", "/api/health")).json.screens.find((s) => s.id === "sc-open");
  assert.equal(hAfterRestart.running, false);
  assert.deepEqual(hAfterRestart.proxy, { protocol: "http", host: "127.0.0.1", port: openProxy.port, hasAuth: false });
  assert.equal(hAfterRestart.timezone, "Europe/London");

  assert.equal((await srv.req("POST", "/api/screens/sc-open/browser/start", { body: {} })).status, 200);
  const openLaunch2 = readJsonl(mocks.browserLogFile).filter((l) => l.profile === "sc-open").at(-1);
  const openBridgePort = Number(new URL(openLaunch2.args.find((a) => a.startsWith("--proxy-server=")).slice("--proxy-server=".length)).port);
  const openResp = await sendHttpViaProxy(openBridgePort, { url: "http://open-after-restart.test/ok" });
  assert.equal(openResp.status, 200);
  assert.equal(openProxy.requests.length, 1);
});

test("时区优先级（屏幕 > 请求头 > 默认）与异步语言串行编译、缓存及失败重试", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-p2a3-tzlang-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const mocks = createMockBinDir(root, dataDir);
  fs.writeFileSync(mocks.localeDelayFile, "120");

  const srv = await startDesktopd({ dataDir, binDir: mocks.binDir, extraEnv: { TZ: "UTC" } });
  t.after(async () => {
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 1. 并发启动两块不同未编译语言屏，验证 localedef 严格串行（最大并发 = 1）
  const [r1, r2] = await Promise.all([
    srv.req("POST", "/api/screens/sc-fr/start", {
      headers: { "x-hob-timezone": "Asia/Shanghai" },
      body: { isolated: true, timezone: "Europe/Paris", lang: "fr-FR" },
    }),
    srv.req("POST", "/api/screens/sc-de/start", {
      headers: { "x-hob-timezone": "Asia/Shanghai" },
      body: { isolated: true, timezone: "Europe/Berlin", lang: "de-DE" },
    }),
  ]);
  assert.equal(r1.status, 200, r1.text);
  assert.equal(r2.status, 200, r2.text);

  const localeEvents = readJsonl(mocks.localeLogFile);
  let inFlight = 0;
  let maxInFlight = 0;
  for (const ev of localeEvents) {
    if (ev.event === "start") {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
    } else if (ev.event === "end" || ev.event === "fail") {
      inFlight--;
    }
  }
  assert.equal(maxInFlight, 1, "多屏并发语言编译必须串行，不能同时写 locale-archive");

  // 2. 第二块屏复用 fr-FR 命中内存缓存，不再调 localedef
  const startsBefore = readJsonl(mocks.localeLogFile).filter((e) => e.event === "start").length;
  assert.equal((await srv.req("POST", "/api/screens/sc-fr2/start", {
    body: { isolated: true, lang: "fr-fr" },
  })).status, 200);
  const startsAfter = readJsonl(mocks.localeLogFile).filter((e) => e.event === "start").length;
  assert.equal(startsAfter, startsBefore, "相同语言应命中缓存，不重复跑 localedef");

  // 3. 单屏 meta.timezone 优先级高于 x-hob-timezone；无单屏时区时沿用 x-hob-timezone 且 dock 重开不回退
  const tzExec = await srv.req("POST", "/api/screens/sc-fr/exec", {
    headers: { "x-hob-timezone": "America/Los_Angeles" },
    body: { command: 'printf "%s|%s" "$TZ" "$LANG"' },
  });
  assert.equal(tzExec.status, 200);
  assert.equal(tzExec.json.stdout, "Europe/Paris|fr_FR.UTF-8");

  assert.equal((await srv.req("POST", "/api/screens/sc-hdr/start", {
    headers: { "x-hob-timezone": "America/New_York" },
  })).status, 200);
  // dockToken 调用无 x-hob-timezone 头，仍保留该屏运行中时区 America/New_York
  assert.equal((await srv.req("POST", "/api/screens/sc-hdr/browser/start", {
    authToken: dockTokenFor(srv.token, "sc-hdr"),
  })).status, 200);
  const hdrBrowser = readJsonl(mocks.browserLogFile).find((l) => l.profile === "sc-hdr");
  assert.equal(hdrBrowser.env.TZ, "America/New_York");

  // 4. localedef 失败返回 500 locale_failed、不落盘、不缓存，修复后重试成功
  fs.writeFileSync(mocks.localeDelayFile, "0");
  fs.writeFileSync(mocks.localeFailFlag, "1");
  const failLocale = await srv.req("POST", "/api/screens/sc-es/start", {
    body: { isolated: true, lang: "es-ES" },
  });
  assert.equal(failLocale.status, 500);
  assert.equal(failLocale.json.error.code, "locale_failed");
  assert.equal(fs.existsSync(path.join(dataDir, "screen-meta", "sc-es.json")), false);

  fs.rmSync(mocks.localeFailFlag, { force: true });
  const retryLocale = await srv.req("POST", "/api/screens/sc-es/start", {
    body: { isolated: true, lang: "es-ES" },
  });
  assert.equal(retryLocale.status, 200, retryLocale.text);
});

test("长期屏空闲可改/忙碌拒改、运行中防覆盖与临时屏创建后不可改", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-p2a3-mutability-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const mocks = createMockBinDir(root, dataDir);
  const origin = await startOriginServer("origin-mut");
  const proxy1 = await startFakeHttpProxy({ username: "u1", password: "p1", forwardOriginPort: origin.port });
  const proxy2 = await startFakeHttpProxy({ username: "u2", password: "p2", forwardOriginPort: origin.port });

  const srv = await startDesktopd({ dataDir, binDir: mocks.binDir });
  t.after(async () => {
    await srv.stop();
    await Promise.all([proxy1.close(), proxy2.close(), origin.close()]);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const url1 = `http://u1:p1@127.0.0.1:${proxy1.port}`;
  const url1Rotated = `http://u1:p1-new@127.0.0.1:${proxy1.port}`;
  const url2 = `http://u2:p2@127.0.0.1:${proxy2.port}`;

  // 1. 临时屏（ephemeral: true）：幂等 start/browser/start 与 PATCH title 允许，改 env 一律 409 screen_ephemeral_immutable
  assert.equal((await srv.req("POST", "/api/screens/ep-1/start", {
    body: { isolated: true, ephemeral: true, title: "临时任务", timezone: "Asia/Tokyo", lang: "ja-JP", proxyUrl: url1 },
  })).status, 200);
  // 幂等重复传相同配置允许
  assert.equal((await srv.req("POST", "/api/screens/ep-1/browser/start", {
    body: { isolated: true, ephemeral: true, title: "临时任务", timezone: "Asia/Tokyo", lang: "ja-JP", proxyUrl: url1 },
  })).status, 200);
  // 仅改 title 允许
  assert.equal((await srv.req("PATCH", "/api/screens/ep-1/meta", { body: { title: "临时改名" } })).status, 200);
  // 运行中改 env 拒绝
  const epPatchRun = await srv.req("PATCH", "/api/screens/ep-1/meta", { body: { timezone: "Europe/London" } });
  assert.equal(epPatchRun.status, 409);
  assert.equal(epPatchRun.json.error.code, "screen_ephemeral_immutable");
  // 停屏后改 env 仍然拒绝（无论 PATCH 还是 start）
  assert.equal((await srv.req("POST", "/api/screens/ep-1/stop")).status, 200);
  assert.equal((await srv.req("PATCH", "/api/screens/ep-1/meta", { body: { lang: "en-US" } })).json.error.code, "screen_ephemeral_immutable");
  assert.equal((await srv.req("POST", "/api/screens/ep-1/start", { body: { isolated: true, ephemeral: true, timezone: "Europe/London", proxyUrl: url1 } })).json.error.code, "screen_ephemeral_immutable");

  // 2. 长期屏（ephemeral: false）：运行中冲突拒覆盖；有观看者/CDP/常驻应用/exec 时 PATCH 拒改（409 screen_busy）
  assert.equal((await srv.req("POST", "/api/screens/named-1/browser/start", {
    body: { isolated: true, ephemeral: false, title: "长期工作台", timezone: "Asia/Tokyo", lang: "ja-JP", proxyUrl: url1 },
  })).status, 200);
  const oldBridgePort = Number(new URL(
    readJsonl(mocks.browserLogFile).filter((l) => l.profile === "named-1").at(-1).args.find((a) => a.startsWith("--proxy-server=")).slice("--proxy-server=".length),
  ).port);

  // 运行中 start 传不同时区或轮换后的不同密码：409 screen_config_conflict
  const conflictTz = await srv.req("POST", "/api/screens/named-1/start", {
    body: { isolated: true, ephemeral: false, timezone: "Europe/London", proxyUrl: url1 },
  });
  assert.equal(conflictTz.status, 409);
  assert.equal(conflictTz.json.error.code, "screen_config_conflict");

  const conflictPass = await srv.req("POST", "/api/screens/named-1/start", {
    body: { isolated: true, ephemeral: false, timezone: "Asia/Tokyo", lang: "ja-JP", proxyUrl: url1Rotated },
  });
  assert.equal(conflictPass.status, 409);
  assert.equal(conflictPass.json.error.code, "screen_config_conflict");

  // 2a. 有 CDP 连接占用时：PATCH 改 env 返回 409 screen_busy，仅改 title 仍 200
  const cdpWs = new WebSocket(`${srv.wsUrl}/cdp/named-1`, { headers: { Authorization: `Bearer ${srv.token}` } });
  await new Promise((resolve, reject) => { cdpWs.once("open", resolve); cdpWs.once("error", reject); });
  const busyCdp = await srv.req("PATCH", "/api/screens/named-1/meta", { body: { timezone: "Europe/London" } });
  assert.equal(busyCdp.status, 409);
  assert.equal(busyCdp.json.error.code, "screen_busy");
  assert.equal((await srv.req("PATCH", "/api/screens/named-1/meta", { body: { title: "忙碌时改标题" } })).status, 200);
  cdpWs.close();
  await new Promise((r) => cdpWs.once("close", r));

  // 2b. 有运行中常驻应用时：PATCH 改 env 返回 409 screen_busy
  const appCreate = await srv.req("POST", "/api/desktop-apps", {
    body: { name: "BgTool", screenId: "named-1", command: "sleep 30", autostart: false, restartPolicy: "never" },
  });
  assert.equal(appCreate.status, 201);
  const busyApp = await srv.req("PATCH", "/api/screens/named-1/meta", { body: { lang: "en-US" } });
  assert.equal(busyApp.status, 409);
  assert.equal(busyApp.json.error.code, "screen_busy");
  assert.equal((await srv.req("DELETE", `/api/desktop-apps/${appCreate.json.app.id}`)).status, 200);

  // 2c. 有活跃 exec 时：PATCH 改 env 返回 409 screen_busy
  const longExecPromise = srv.req("POST", "/api/screens/named-1/exec", {
    body: { command: "sleep 2" },
  });
  await waitFor(async () => {
    const r = await srv.req("GET", "/api/screens/named-1/exec");
    return (r.json?.tasks?.length || 0) > 0;
  }, { label: "active exec on named-1" });
  const busyExec = await srv.req("PATCH", "/api/screens/named-1/meta", { body: { timezone: "Europe/London" } });
  assert.equal(busyExec.status, 409);
  assert.equal(busyExec.json.error.code, "screen_busy");
  await longExecPromise;

  // 3. 长期屏运行中且完全空闲：PATCH 改 proxy/timezone/lang 自动停屏关旧桥并保存新配置
  const idlePatch = await srv.req("PATCH", "/api/screens/named-1/meta", {
    body: {
      timezone: "America/New_York",
      lang: "en-US",
      proxy: { protocol: "http", host: "127.0.0.1", port: proxy2.port, hasAuth: true },
    },
  });
  assert.equal(idlePatch.status, 200, idlePatch.text);
  assert.deepEqual(idlePatch.json, {
    isolated: true,
    ephemeral: false,
    title: "忙碌时改标题",
    timezone: "America/New_York",
    lang: "en-US",
    proxy: { protocol: "http", host: "127.0.0.1", port: proxy2.port, hasAuth: true },
  });
  await assertPortClosed(oldBridgePort);

  // 4. 空体重启前验证不误覆盖已保存的新配置（缺 proxyUrl 返回 409 proxy_credentials_required）
  assert.equal((await srv.req("POST", "/api/screens/named-1/start", { body: {} })).json.error.code, "proxy_credentials_required");

  // 带新 proxyUrl 启动后生效新配置
  assert.equal((await srv.req("POST", "/api/screens/named-1/browser/start", { body: { proxyUrl: url2 } })).status, 200);
  const newLaunch = readJsonl(mocks.browserLogFile).filter((l) => l.profile === "named-1").at(-1);
  assert.equal(newLaunch.env.TZ, "America/New_York");
  assert.equal(newLaunch.env.LANG, "en_US.UTF-8");

  // 5. 停屏后用 null 清空 timezone/lang/proxy，验证省略字段返回
  assert.equal((await srv.req("POST", "/api/screens/named-1/stop")).status, 200);
  const cleared = await srv.req("PATCH", "/api/screens/named-1/meta", {
    body: { timezone: null, lang: null, proxy: null },
  });
  assert.equal(cleared.status, 200);
  assert.deepEqual(cleared.json, { isolated: true, ephemeral: false, title: "忙碌时改标题" });
});

test("空闲回收、删除、启动失败回滚与重启后常驻应用自启依赖（无认证代理成功 / 认证代理 Fail-Closed）", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-p2a3-lifecycle-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const mocks = createMockBinDir(root, dataDir);
  const origin = await startOriginServer("origin-lc");
  const openProxy = await startFakeHttpProxy({ forwardOriginPort: origin.port });
  const authProxy = await startFakeHttpProxy({ username: "auto-u", password: "auto-p", forwardOriginPort: origin.port });

  let srv = await startDesktopd({
    dataDir,
    binDir: mocks.binDir,
    extraEnv: { DESKTOP_IDLE_MINUTES: "0.02" },
  });
  t.after(async () => {
    await srv.stop();
    await Promise.all([openProxy.close(), authProxy.close(), origin.close()]);
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 1. 空闲自动回收关闭回环桥，保留 screen-meta
  assert.equal((await srv.req("POST", "/api/screens/sc-idle/browser/start", {
    body: { isolated: true, timezone: "Asia/Tokyo", lang: "ja-JP", proxyUrl: `http://127.0.0.1:${openProxy.port}` },
  })).status, 200);
  const idlePort = Number(new URL(
    readJsonl(mocks.browserLogFile).find((l) => l.profile === "sc-idle").args.find((a) => a.startsWith("--proxy-server=")).slice("--proxy-server=".length),
  ).port);
  await waitFor(async () => {
    const s = (await srv.req("GET", "/api/health")).json.screens.find((x) => x.id === "sc-idle");
    if (!s || s.running || s.browserRunning) return false;
    try {
      await assertPortClosed(idlePort);
      return true;
    } catch {
      return false;
    }
  }, { timeoutMs: 10000, label: "sc-idle reclaimed and bridge closed" });
  assert.equal(fs.existsSync(path.join(dataDir, "screen-meta", "sc-idle.json")), true);

  // 2. DELETE 删屏关闭回环桥并清空 meta / profile / files
  assert.equal((await srv.req("POST", "/api/screens/sc-del/browser/start", {
    body: { isolated: true, proxyUrl: `http://127.0.0.1:${openProxy.port}` },
  })).status, 200);
  const delPort = Number(new URL(
    readJsonl(mocks.browserLogFile).find((l) => l.profile === "sc-del").args.find((a) => a.startsWith("--proxy-server=")).slice("--proxy-server=".length),
  ).port);
  assert.equal((await srv.req("DELETE", "/api/screens/sc-del")).status, 200);
  await assertPortClosed(delPort);
  assert.equal(fs.existsSync(path.join(dataDir, "screen-meta", "sc-del.json")), false);
  assert.equal(fs.existsSync(path.join(dataDir, "profiles", "sc-del")), false);

  // 3. 启动失败回滚（startDisplay 失败）：回滚新建 screen-meta，不留运行记录，关闭已启动的回环桥不泄漏监听
  fs.writeFileSync(mocks.failDisplayFlag, "1");
  const failStart = await srv.req("POST", "/api/screens/sc-fail/start", {
    body: { isolated: true, timezone: "Asia/Tokyo", lang: "ja-JP", proxyUrl: `http://127.0.0.1:${openProxy.port}` },
  });
  fs.rmSync(mocks.failDisplayFlag, { force: true });
  assert.equal(failStart.status, 500);
  const failedVnc = readJsonl(mocks.vncLogFile).find((v) => v.screen === "sc-fail");
  assert.ok(failedVnc?.HTTP_PROXY, "启动失败前应当已创建本地代理桥并注入 Xtigervnc 环境");
  const failedBridgePort = Number(new URL(failedVnc.HTTP_PROXY).port);
  await assertPortClosed(failedBridgePort);
  assert.equal(fs.existsSync(path.join(dataDir, "screen-meta", "sc-fail.json")), false, "新建屏启动失败应回滚 screen-meta");
  const hFail = (await srv.req("GET", "/api/health")).json.screens.find((s) => s.id === "sc-fail");
  assert.equal(hFail, undefined);

  // 4. 服务退出（关闭桥监听）+ 重启 + 自启常驻应用依赖：
  //    - 无密代理屏上的自启应用自动拉起并继承该屏代理/时区/语言；
  //    - 认证代理屏上的自启应用在缺凭据时 fail-closed（标记 failed，绝不直连拉起屏幕）
  await srv.stop();
  srv = await startDesktopd({ dataDir, binDir: mocks.binDir, extraEnv: { DESKTOP_IDLE_MINUTES: "30" } });

  const openEnvFile = path.join(dataDir, "open-app-env.txt");
  assert.equal((await srv.req("POST", "/api/screens/sc-auto-open/start", {
    body: { isolated: true, timezone: "Asia/Tokyo", lang: "ja-JP", proxyUrl: `http://127.0.0.1:${openProxy.port}` },
  })).status, 200);
  const autoOpenBridgePort = Number(new URL(
    readJsonl(mocks.vncLogFile).filter((v) => v.screen === "sc-auto-open").at(-1).HTTP_PROXY,
  ).port);
  assert.equal((await srv.req("POST", "/api/desktop-apps", {
    body: {
      name: "OpenAutoApp",
      screenId: "sc-auto-open",
      command: `printf "%s|%s|%s" "$TZ" "$LANG" "$HTTP_PROXY" > ${JSON.stringify(openEnvFile)} && sleep 30`,
      autostart: true,
      restartPolicy: "on-failure",
    },
  })).status, 201);

  assert.equal((await srv.req("POST", "/api/screens/sc-auto-auth/start", {
    body: { isolated: true, timezone: "America/New_York", proxyUrl: `http://auto-u:auto-p@127.0.0.1:${authProxy.port}` },
  })).status, 200);
  const authAppRes = await srv.req("POST", "/api/desktop-apps", {
    body: {
      name: "AuthAutoApp",
      screenId: "sc-auto-auth",
      command: "sleep 30",
      autostart: true,
      restartPolicy: "on-failure",
    },
  });
  assert.equal(authAppRes.status, 201);
  const authAppId = authAppRes.json.app.id;

  // 优雅关闭服务并确认所有回环桥端口关闭，再重启服务
  fs.rmSync(openEnvFile, { force: true });
  await srv.stop();
  await assertPortClosed(autoOpenBridgePort);
  srv = await startDesktopd({ dataDir, binDir: mocks.binDir, extraEnv: { DESKTOP_IDLE_MINUTES: "30" } });

  // 等待无密代理屏的自启应用成功写入环境，且认证代理屏的自启应用进入 failed
  await waitFor(() => fs.existsSync(openEnvFile) && fs.readFileSync(openEnvFile, "utf8").length > 0, {
    timeoutMs: 8000,
    label: "unauth proxy autostart app ran",
  });
  const openAppEnv = fs.readFileSync(openEnvFile, "utf8");
  assert.match(openAppEnv, /^Asia\/Tokyo\|ja_JP\.UTF-8\|http:\/\/127\.0\.0\.1:\d+$/);

  await waitFor(async () => {
    const r = await srv.req("GET", `/api/desktop-apps/${authAppId}`);
    return r.status === 200 && r.json.app.status === "failed";
  }, { timeoutMs: 8000, label: "auth proxy autostart app fail-closed" });
  const authAppAfter = (await srv.req("GET", `/api/desktop-apps/${authAppId}`)).json.app;
  assert.match(authAppAfter.lastError || "", /认证|凭据|Hob/);
  const hAutoAuth = (await srv.req("GET", "/api/health")).json.screens.find((s) => s.id === "sc-auto-auth");
  assert.equal(hAutoAuth.running, false, "带认证代理屏的自启应用失败后绝不能直连拉起屏幕");
});
