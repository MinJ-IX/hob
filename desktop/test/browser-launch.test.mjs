import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  classifyBrowserStartupFailure,
  createBoundedStderrCollector,
  isSandboxUnavailableLine,
  pickBrowserErrorSummary,
  waitPortFile,
} from "../desktopd/browser-launch.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, "../desktopd/server.mjs");
const ENTRYPOINT_PATH = path.resolve(__dirname, "../entrypoint.sh");
const DOCKERFILE_PATH = path.resolve(__dirname, "../Dockerfile");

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

function writeExecutable(file, content) {
  fs.writeFileSync(file, content, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
}

async function waitFor(fn, { timeoutMs = 8000, intervalMs = 40, label = "condition" } = {}) {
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

// ---------- 1. 有界 stderr 收集与错误分类 ----------

test("createBoundedStderrCollector 严格限制长度且不丢失中间关键沙箱/FATAL 诊断行", () => {
  const collector = createBoundedStderrCollector({ maxBytes: 1024 });
  collector.append("[1:1:ERROR:browser_dm_token_storage_linux.cc:118] Error: /etc/machine-id contains 0 characters (32 were expected).\n");
  for (let i = 0; i < 60; i++) {
    collector.append(`WARNING: noisy line ${i} ${"x".repeat(60)}\n`);
  }
  collector.append("Failed to move to new namespace: PID namespaces supported, Network namespace supported, but failed: errno = Operation not permitted\n");
  for (let i = 0; i < 80; i++) {
    collector.append(`stack frame #${i} ${"y".repeat(60)}\n`);
  }

  assert.equal(collector.isTruncated(), true);
  const text = collector.text();
  assert.ok(text.length < 2400, `有界 stderr 不应膨胀，实际长度=${text.length}`);
  assert.match(text, /Failed to move to new namespace/);

  const classified = classifyBrowserStartupFailure({ exited: true, code: null, signal: "SIGTRAP", stderr: text });
  assert.equal(classified.sandboxUnavailable, true);
  assert.match(classified.summary, /Failed to move to new namespace/);
});

test("浏览器启动错误分类：首行警告+后续沙箱失败正确识别，普通警告/其他错误/超时绝不误判", () => {
  // 1. 首行 machine-id 警告 + 后续 namespace 失败（QA 实测主场景）
  const race1 = classifyBrowserStartupFailure({
    exited: true,
    code: null,
    signal: "SIGTRAP",
    stderr: [
      "[10928:10928:1213/074050.900488:ERROR:chrome/browser/policy/browser_dm_token_storage_linux.cc:118] Error: /etc/machine-id contains 0 characters (32 were expected).",
      "Failed to move to new namespace: PID namespaces supported, Network namespace supported, but failed: errno = Operation not permitted",
    ].join("\n"),
  });
  assert.equal(race1.sandboxUnavailable, true);
  assert.match(race1.summary, /Failed to move to new namespace/);

  // 2. 首行 machine-id 警告 + 后续 SUID sandbox FATAL
  const race2 = classifyBrowserStartupFailure({
    exited: true,
    code: null,
    signal: "SIGTRAP",
    stderr: [
      "[10952:10952:1213/074051.081703:ERROR:chrome/browser/policy/browser_dm_token_storage_linux.cc:118] Error: /etc/machine-id contains 0 characters (32 were expected).",
      "[10952:10952:1213/074051.082000:FATAL:sandbox/linux/suid/client/setuid_sandbox_host.cc:166] The SUID sandbox helper binary was found, but is not configured correctly.",
    ].join("\n"),
  });
  assert.equal(race2.sandboxUnavailable, true);
  assert.match(race2.summary, /SUID sandbox helper binary/);

  // 3. 多条普通噪音警告 + 后续 No usable sandbox!
  const race3 = classifyBrowserStartupFailure({
    exited: true,
    code: 1,
    signal: null,
    stderr: [
      "libva error: vaGetDriverNames() failed with unknown libva error",
      "[10:10:1213/074051:WARNING:bluez_dbus_manager.cc:248] Floss manager not present, cannot set Floss enable/disable.",
      "[10:10:1213/074051:FATAL:content/browser/zygote_host/zygote_host_impl_linux.cc:127] No usable sandbox! Update your kernel",
    ].join("\n"),
  });
  assert.equal(race3.sandboxUnavailable, true);
  assert.match(race3.summary, /No usable sandbox!/);

  // 4. 单纯普通警告（含 machine-id 与含 sandbox/namespace 字样的 WARNING）绝不误判为沙箱不可用
  for (const benignStderr of [
    "[10928:10928:1213/074050.900488:ERROR:chrome/browser/policy/browser_dm_token_storage_linux.cc:118] Error: /etc/machine-id contains 0 characters (32 were expected).",
    "[100:100:1213/074050:WARNING:sandbox/linux/services/credentials.cc:127] Ignoring non-fatal check",
    "WARNING: XML namespace mismatch in policy file\nlibva error: vaGetDriverNames() failed",
    "",
  ]) {
    const res = classifyBrowserStartupFailure({ exited: true, code: 1, signal: null, stderr: benignStderr });
    assert.equal(res.sandboxUnavailable, false, `普通警告不应触发 --no-sandbox: ${benignStderr}`);
  }

  // 5. 其他真实非沙箱错误（即使含路径/flag 名带 sandbox/namespace）绝不误判，且保留真正错误摘要
  const nonSandboxCases = [
    {
      stderr: [
        "Error: /etc/machine-id contains 0 characters (32 were expected).",
        "[10:10:1213/074051:FATAL:content/browser/browser_main_loop.cc:123] Missing X server or $DISPLAY",
      ].join("\n"),
      expectSummary: /Missing X server or \$DISPLAY/,
    },
    {
      stderr: "error while loading shared libraries: libnss3.so: cannot open shared object file",
      expectSummary: /libnss3\.so/,
    },
    {
      stderr: "[10:10:1213/074051:ERROR:chrome/browser/extensions.cc:42] Failed to load /tmp/sandbox/ext: not supported",
      expectSummary: /\/tmp\/sandbox\/ext/,
    },
    {
      stderr: "[10:10:1213/074051:ERROR:xml_parser.cc:88] Unknown XML namespace URI",
      expectSummary: /Unknown XML namespace URI/,
    },
    {
      stderr: "[10:10:1213/074051:ERROR:chrome/browser/process_singleton_posix.cc:320] The profile appears to be in use",
      expectSummary: /profile appears to be in use/,
    },
  ];
  for (const tc of nonSandboxCases) {
    const res = classifyBrowserStartupFailure({ exited: true, code: 1, signal: null, stderr: tc.stderr });
    assert.equal(res.sandboxUnavailable, false, `非沙箱错误不应误判：${tc.stderr}`);
    assert.match(res.summary, tc.expectSummary);
  }

  // 6. 超时未退出（exited=false）或正常退出（code=0）绝不触发 --no-sandbox
  const timeoutRes = classifyBrowserStartupFailure({
    exited: false,
    code: null,
    signal: null,
    stderr: "Failed to move to new namespace: errno = Operation not permitted",
  });
  assert.equal(timeoutRes.sandboxUnavailable, false);

  const cleanExitRes = classifyBrowserStartupFailure({
    exited: true,
    code: 0,
    signal: null,
    stderr: "Failed to move to new namespace: errno = Operation not permitted",
  });
  assert.equal(cleanExitRes.sandboxUnavailable, false);

  assert.equal(isSandboxUnavailableLine("WARNING: sandbox hint"), false);
  assert.equal(pickBrowserErrorSummary(""), "");
});

test("waitPortFile 在子进程 SIGTRAP 退出后等待 stderr 排空，不丢失紧随其后的沙箱失败行", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-waitport-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const portFile = path.join(root, "DevToolsActivePort");

  const script = `
    process.stderr.write("[1:1:ERROR:browser_dm_token_storage_linux.cc:118] Error: /etc/machine-id contains 0 characters (32 were expected).\\n");
    setTimeout(() => {
      process.stderr.write("Failed to move to new namespace: PID namespaces supported, but failed: errno = Operation not permitted\\n", () => {
        process.kill(process.pid, "SIGTRAP");
      });
    }, 15);
  `;
  const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "ignore", "pipe"] });
  const collector = createBoundedStderrCollector();
  child.stderr.on("data", (d) => collector.append(d));

  await assert.rejects(
    () => waitPortFile(child, portFile, 5000, () => collector.text()),
    (err) => {
      assert.equal(err.exited, true);
      assert.equal(err.signal, "SIGTRAP");
      assert.equal(err.classification.sandboxUnavailable, true);
      assert.match(err.message, /Failed to move to new namespace/);
      return true;
    },
  );
});

// ---------- 2. 真实 desktopd 并行冷启动与沙箱降级安全策略端到端测试 ----------

function createBrowserLaunchMockBin(rootDir, stateDir) {
  const binDir = path.join(rootDir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const invocationsFile = path.join(stateDir, "browser-invocations.jsonl");
  const modeFile = path.join(stateDir, "browser-mode.json");
  fs.writeFileSync(invocationsFile, "");
  fs.writeFileSync(modeFile, JSON.stringify({ mode: "sandbox-race" }));

  // mock Xtigervnc（不绑定 5901 等固定端口，避免并发端口冲突）
  writeExecutable(
    path.join(binDir, "Xtigervnc"),
    `#!/usr/bin/env node
const t = setInterval(() => {}, 60000);
process.on("SIGTERM", () => { clearInterval(t); process.exit(0); });
process.on("SIGINT", () => { clearInterval(t); process.exit(0); });
`,
  );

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
  echo "1280 800"
  exit 0
fi
exit 0
`,
  );

  writeExecutable(
    path.join(binDir, "openbox"),
    `#!/usr/bin/env node
const t = setInterval(() => {}, 60000);
process.on("SIGTERM", () => { clearInterval(t); process.exit(0); });
process.on("SIGINT", () => { clearInterval(t); process.exit(0); });
`,
  );
  writeExecutable(
    path.join(binDir, "tint2"),
    `#!/usr/bin/env node
const t = setInterval(() => {}, 60000);
process.on("SIGTERM", () => { clearInterval(t); process.exit(0); });
process.on("SIGINT", () => { clearInterval(t); process.exit(0); });
`,
  );
  writeExecutable(path.join(binDir, "hsetroot"), "#!/bin/sh\nexit 0\n");
  writeExecutable(
    path.join(binDir, "xprop"),
    `#!/bin/sh
for a in "$@"; do
  if [ "$a" = "_NET_SUPPORTING_WM_CHECK" ]; then
    echo "_NET_SUPPORTING_WM_CHECK(WINDOW): window id # 0x100"
    exit 0
  fi
done
exit 0
`,
  );
  writeExecutable(
    path.join(binDir, "dbus-daemon"),
    `#!/usr/bin/env node
import net from "node:net";
import fs from "node:fs";
const arg = process.argv.slice(2).find((a) => a.startsWith("--address=")) || "";
const sockPath = arg.replace(/^--address=unix:path=/, "");
if (sockPath) {
  try { fs.unlinkSync(sockPath); } catch {}
  const srv = net.createServer((c) => c.end());
  srv.listen(sockPath);
  process.on("SIGTERM", () => { try { fs.unlinkSync(sockPath); } catch {} srv.close(() => process.exit(0)); });
} else {
  setInterval(() => {}, 60000);
}
`,
  );
  writeExecutable(path.join(binDir, "sudo"), "#!/bin/sh\nexit 1\n");

  // mock google-chrome-stable / chromium：按 modeFile 控制行为并记录全部调用参数
  const chromeScript = `#!/usr/bin/env node
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocketServer } from ${JSON.stringify(import.meta.resolve("ws"))};

const args = process.argv.slice(2);
const noSandbox = args.includes("--no-sandbox");
const userDirArg = args.find((a) => a.startsWith("--user-data-dir=")) || "";
const userDir = userDirArg.slice("--user-data-dir=".length);
const clsArg = args.find((a) => a.startsWith("--class=")) || "";
const profile = clsArg.replace(/^--class=hob-/, "");
const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(modeFile)}, "utf8"));
fs.appendFileSync(${JSON.stringify(invocationsFile)}, JSON.stringify({ profile, noSandbox, mode: cfg.mode, at: Date.now() }) + "\\n");

function startReadyCdp() {
  const srv = http.createServer((req, res) => {
    if (req.url === "/json/version") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ webSocketDebuggerUrl: "ws://127.0.0.1:" + srv.address().port + "/devtools/browser/mock" }));
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end("[]");
  });
  const wss = new WebSocketServer({ noServer: true });
  srv.on("upgrade", (req, sock, head) => {
    wss.handleUpgrade(req, sock, head, (ws) => {
      ws.on("message", (raw) => {
        try {
          const msg = JSON.parse(raw.toString());
          if (msg.method === "Network.getAllCookies") {
            ws.send(JSON.stringify({ id: msg.id, result: { cookies: [] } }));
          } else if (msg.method === "Browser.close") {
            ws.send(JSON.stringify({ id: msg.id, result: {} }));
            setTimeout(() => process.exit(0), 10);
          } else {
            ws.send(JSON.stringify({ id: msg.id, result: {} }));
          }
        } catch {}
      });
    });
  });
  srv.listen(0, "127.0.0.1", () => {
    const port = srv.address().port;
    fs.writeFileSync(path.join(userDir, "DevToolsActivePort"), port + "\\n/devtools/browser/mock\\n");
  });
  process.on("SIGTERM", () => process.exit(0));
  process.on("SIGINT", () => process.exit(0));
}

if (cfg.mode === "sandbox-ok") {
  startReadyCdp();
} else if (cfg.mode === "sandbox-race") {
  if (!noSandbox) {
    process.stderr.write("[10928:10928:1213/074050.900488:ERROR:chrome/browser/policy/browser_dm_token_storage_linux.cc:118] Error: /etc/machine-id contains 0 characters (32 were expected).\\n");
    setTimeout(() => {
      process.stderr.write("Failed to move to new namespace: PID namespaces supported, Network namespace supported, but failed: errno = Operation not permitted\\n", () => {
        process.kill(process.pid, "SIGTRAP");
      });
    }, 25);
  } else {
    startReadyCdp();
  }
} else if (cfg.mode === "benign-warning-exit") {
  process.stderr.write("[10928:10928:1213/074050.900488:ERROR:chrome/browser/policy/browser_dm_token_storage_linux.cc:118] Error: /etc/machine-id contains 0 characters (32 were expected).\\n");
  process.stderr.write("[10928:10928:1213/074050.901000:WARNING:sandbox/linux/services/credentials.cc:127] benign warning\\n", () => {
    process.exit(1);
  });
} else if (cfg.mode === "other-fatal-after-warning") {
  process.stderr.write("[10928:10928:1213/074050.900488:ERROR:chrome/browser/policy/browser_dm_token_storage_linux.cc:118] Error: /etc/machine-id contains 0 characters (32 were expected).\\n");
  process.stderr.write("[10928:10928:1213/074050.902000:FATAL:content/browser/browser_main_loop.cc:123] Missing X server or $DISPLAY\\n", () => {
    process.exit(1);
  });
} else {
  process.exit(1);
}
`;
  writeExecutable(path.join(binDir, "google-chrome-stable"), chromeScript);
  writeExecutable(path.join(binDir, "chromium"), chromeScript);

  return {
    binDir,
    setMode: (mode) => fs.writeFileSync(modeFile, JSON.stringify({ mode })),
    readInvocations: () =>
      fs
        .readFileSync(invocationsFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    clearInvocations: () => fs.writeFileSync(invocationsFile, ""),
  };
}

test("desktopd 多屏并行冷启动：首行警告+后续沙箱错误正常降级重试；普通警告与其他错误绝不误用 --no-sandbox", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-browser-launch-"));
  const dataDir = path.join(root, "data");
  const runtimeDir = path.join(root, "runtime");
  const stateDir = path.join(root, "state");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(stateDir, { recursive: true });

  const mock = createBrowserLaunchMockBin(root, stateDir);
  const port = await getFreePort();
  const token = "browser-launch-test-token";

  const child = spawn(process.execPath, [SERVER_PATH], {
    detached: true,
    env: cleanProxyEnv({
      ...process.env,
      PATH: `${mock.binDir}:${process.env.PATH || "/usr/bin:/bin"}`,
      DESKTOP_DATA: dataDir,
      DESKTOP_RUNTIME_DIR: runtimeDir,
      DESKTOP_PORT: String(port),
      DESKTOP_TOKEN: token,
      DESKTOP_BROWSER: "chrome",
      DESKTOP_AUTO_RESTORE_PACKAGES: "0",
      DESKTOP_RESOLUTION: "1280x800",
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stdout.on("data", (d) => { logs += d.toString(); });
  child.stderr.on("data", (d) => { logs += d.toString(); });

  t.after(async () => {
    if (child.exitCode === null) {
      try { child.kill("SIGTERM"); } catch {}
      await new Promise((resolve) => {
        const tm = setTimeout(() => {
          try { process.kill(-child.pid, "SIGKILL"); } catch {}
          resolve();
        }, 8000);
        child.once("exit", () => { clearTimeout(tm); resolve(); });
      });
    }
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  });

  const api = async (method, urlPath, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json() };
  };

  await waitFor(async () => {
    try {
      const r = await api("GET", "/api/health");
      return r.status === 200;
    } catch {
      return false;
    }
  }, { label: "desktopd ready" });

  // 1. 三屏并发冷启动（sandbox-race）：全部首行输出 machine-id 警告 + 25ms 后输出 namespace 失败并 SIGTRAP
  mock.setMode("sandbox-race");
  mock.clearInvocations();
  const parallel = await Promise.all([
    api("POST", "/api/screens/par-a/browser/start", {}),
    api("POST", "/api/screens/par-b/browser/start", {}),
    api("POST", "/api/screens/par-c/browser/start", { isolated: true }),
  ]);
  for (const res of parallel) {
    assert.equal(res.status, 200, `并行冷启动应全部成功，实际：${JSON.stringify(res)}；logs=${logs.slice(-600)}`);
  }
  const parInvocations = mock.readInvocations();
  for (const id of ["par-a", "par-b", "par-c"]) {
    const calls = parInvocations.filter((c) => c.profile === id);
    assert.equal(calls.length, 2, `${id} 应恰好首次沙箱尝试 + 一次 --no-sandbox 重试`);
    assert.equal(calls[0].noSandbox, false, `${id} 首次尝试绝不能跳过默认沙箱`);
    assert.equal(calls[1].noSandbox, true, `${id} 仅在确认沙箱不可用后才降级重试`);
  }

  // 2. 单纯普通警告退出：绝不降级重试，直接返回 500 start_failed
  mock.setMode("benign-warning-exit");
  mock.clearInvocations();
  const benignRes = await api("POST", "/api/screens/warn-only/browser/start", {});
  assert.equal(benignRes.status, 500);
  assert.equal(benignRes.json.error.code, "start_failed");
  const benignCalls = mock.readInvocations().filter((c) => c.profile === "warn-only");
  assert.equal(benignCalls.length, 1, "单纯普通警告绝不可触发 --no-sandbox 重试");
  assert.equal(benignCalls[0].noSandbox, false);

  // 3. 首行普通警告 + 后续非沙箱 FATAL：绝不降级重试，且返回真实错误摘要而非首行警告
  mock.setMode("other-fatal-after-warning");
  mock.clearInvocations();
  const fatalRes = await api("POST", "/api/screens/other-fatal/browser/start", {});
  assert.equal(fatalRes.status, 500);
  assert.equal(fatalRes.json.error.code, "start_failed");
  assert.match(fatalRes.json.error.message, /Missing X server or \$DISPLAY/);
  assert.doesNotMatch(fatalRes.json.error.message, /machine-id/);
  const fatalCalls = mock.readInvocations().filter((c) => c.profile === "other-fatal");
  assert.equal(fatalCalls.length, 1, "非沙箱致命错误绝不可触发 --no-sandbox 重试");
  assert.equal(fatalCalls[0].noSandbox, false);

  // 4. 默认沙箱直接就绪：从不使用 --no-sandbox
  mock.setMode("sandbox-ok");
  mock.clearInvocations();
  const okRes = await api("POST", "/api/screens/safe-ok/browser/start", {});
  assert.equal(okRes.status, 200);
  const okCalls = mock.readInvocations().filter((c) => c.profile === "safe-ok");
  assert.equal(okCalls.length, 1);
  assert.equal(okCalls[0].noSandbox, false);
});

// ---------- 3. Dockerfile 与 entrypoint.sh 运行时 machine-id 初始化与边界测试 ----------

test("Dockerfile 不烘焙固定 machine-id，entrypoint.sh 满足每容器独立、重启稳定、只读挂载、非 root 与防符号链接边界", async (t) => {
  const dockerfile = fs.readFileSync(DOCKERFILE_PATH, "utf8");
  assert.doesNotMatch(dockerfile, /dbus-uuidgen\s+--ensure/, "Dockerfile 禁止构建期烘焙固定 machine-id");
  assert.match(dockerfile, /rm -f \/etc\/machine-id \/var\/lib\/dbus\/machine-id/);
  assert.match(dockerfile, /: > \/etc\/machine-id/);
  assert.match(dockerfile, /: > \/var\/lib\/dbus\/machine-id/);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hob-machine-id-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const HEX32_RE = /^[0-9a-f]{32}$/;

  const runEntry = (env, args = ["true"]) =>
    new Promise((resolve) => {
      const p = spawn("/bin/sh", [ENTRYPOINT_PATH, ...args], {
        env: { ...cleanProxyEnv(), ...env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      p.stdout.on("data", (d) => { out += d.toString(); });
      p.stderr.on("data", (d) => { err += d.toString(); });
      p.once("exit", (code) => resolve({ code, out, err }));
    });

  // 1. 非 root 模式（模拟 --user 1000:1000 配合镜像预建空文件）：首次生成合法 32 位 hex，两容器独立，同容器重启稳定
  const makeContainerPair = (name) => {
    const dir = path.join(root, name);
    const rt = path.join(dir, "rt");
    const etcId = path.join(dir, "etc-machine-id");
    const dbusId = path.join(dir, "dbus-machine-id");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(etcId, "", { mode: 0o644 });
    fs.writeFileSync(dbusId, "", { mode: 0o644 });
    return { rt, etcId, dbusId };
  };

  const c1 = makeContainerPair("c1");
  const c2 = makeContainerPair("c2");

  const r1 = await runEntry({
    DESKTOP_RUNTIME_DIR: c1.rt,
    DESKTOP_MACHINE_ID_FILE: c1.etcId,
    DESKTOP_DBUS_MACHINE_ID_FILE: c1.dbusId,
  });
  assert.equal(r1.code, 0, r1.err);
  const id1Etc = fs.readFileSync(c1.etcId, "utf8").trim();
  const id1Dbus = fs.readFileSync(c1.dbusId, "utf8").trim();
  assert.match(id1Etc, HEX32_RE);
  assert.notEqual(id1Etc, "0".repeat(32));
  assert.equal(id1Dbus, id1Etc, "同容器 /etc/machine-id 与 /var/lib/dbus/machine-id 应一致");

  // 容器 1 重启：保留原 ID（重启稳定）
  const r1Restart = await runEntry({
    DESKTOP_RUNTIME_DIR: c1.rt,
    DESKTOP_MACHINE_ID_FILE: c1.etcId,
    DESKTOP_DBUS_MACHINE_ID_FILE: c1.dbusId,
  });
  assert.equal(r1Restart.code, 0, r1Restart.err);
  assert.equal(fs.readFileSync(c1.etcId, "utf8").trim(), id1Etc);
  assert.equal(fs.readFileSync(c1.dbusId, "utf8").trim(), id1Etc);

  // 容器 2 首次启动：生成不同于容器 1 的独立 ID
  const r2 = await runEntry({
    DESKTOP_RUNTIME_DIR: c2.rt,
    DESKTOP_MACHINE_ID_FILE: c2.etcId,
    DESKTOP_DBUS_MACHINE_ID_FILE: c2.dbusId,
  });
  assert.equal(r2.code, 0, r2.err);
  const id2Etc = fs.readFileSync(c2.etcId, "utf8").trim();
  assert.match(id2Etc, HEX32_RE);
  assert.notEqual(id2Etc, id1Etc, "不同容器必须拥有独立的 machine-id");

  // 2. 尊重已有有效配置（包括 0444 只读挂载）并同步到另一侧空文件
  const roPresetDir = path.join(root, "ro-preset");
  fs.mkdirSync(roPresetDir, { recursive: true });
  const presetId = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
  const roEtc = path.join(roPresetDir, "etc-machine-id");
  const syncDbus = path.join(roPresetDir, "dbus-machine-id");
  fs.writeFileSync(roEtc, `${presetId}\n`, { mode: 0o444 });
  fs.chmodSync(roEtc, 0o444);
  fs.writeFileSync(syncDbus, "", { mode: 0o644 });

  const rPreset = await runEntry({
    DESKTOP_RUNTIME_DIR: path.join(roPresetDir, "rt"),
    DESKTOP_MACHINE_ID_FILE: roEtc,
    DESKTOP_DBUS_MACHINE_ID_FILE: syncDbus,
  });
  assert.equal(rPreset.code, 0, rPreset.err);
  assert.equal(fs.readFileSync(roEtc, "utf8").trim(), presetId);
  assert.equal(fs.readFileSync(syncDbus, "utf8").trim(), presetId);

  // 3. 只读空文件与不可写父目录（模拟 :ro 或 --read-only 或无权 UID）：告警跳过、不崩溃、返回 0
  const roEmptyDir = path.join(root, "ro-empty");
  const roSubDir = path.join(roEmptyDir, "ro-sub");
  fs.mkdirSync(roSubDir, { recursive: true });
  const roEmptyFile = path.join(roEmptyDir, "empty-ro");
  fs.writeFileSync(roEmptyFile, "", { mode: 0o444 });
  fs.chmodSync(roEmptyFile, 0o444);
  fs.chmodSync(roSubDir, 0o555);
  t.after(() => {
    try { fs.chmodSync(roSubDir, 0o755); } catch {}
    try { fs.chmodSync(roEmptyFile, 0o644); } catch {}
  });

  const rRo = await runEntry(
    {
      DESKTOP_RUNTIME_DIR: path.join(roEmptyDir, "rt"),
      DESKTOP_MACHINE_ID_FILE: roEmptyFile,
      DESKTOP_DBUS_MACHINE_ID_FILE: path.join(roSubDir, "dbus-machine-id"),
    },
    ["/bin/sh", "-c", "printf OK"],
  );
  assert.equal(rRo.code, 0, rRo.err);
  assert.equal(rRo.out, "OK");
  assert.equal(fs.readFileSync(roEmptyFile, "utf8"), "");

  // 4. 模拟 root 启动（缺失文件与目录自动新建，同时对符号链接目标与父目录绝不跟随）
  const mockRootBin = path.join(root, "mock-root-bin");
  fs.mkdirSync(mockRootBin, { recursive: true });
  writeExecutable(path.join(mockRootBin, "id"), "#!/bin/sh\necho 0\n");
  writeExecutable(path.join(mockRootBin, "rm"), '#!/bin/sh\nfor a in "$@"; do [ "$a" = "/etc/sudoers.d/hob" ] && exit 0; done\nexec /bin/rm "$@"\n');
  writeExecutable(path.join(mockRootBin, "chown"), "#!/bin/sh\nexit 0\n");
  writeExecutable(
    path.join(mockRootBin, "setpriv"),
    `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
const cmd = args.slice(args.indexOf("--") + 1);
const r = spawnSync(cmd[0], cmd.slice(1), { stdio: "inherit", env: process.env });
process.exit(r.status ?? 0);
`,
  );

  const rootTestDir = path.join(root, "root-mode");
  const rootData = path.join(rootTestDir, "data");
  const rootEtc = path.join(rootTestDir, "fresh-etc", "machine-id");
  const rootDbus = path.join(rootTestDir, "fresh-dbus", "machine-id");
  const rRootFresh = await runEntry(
    {
      PATH: `${mockRootBin}:${process.env.PATH}`,
      DESKTOP_ALLOW_SUDO: "0",
      DESKTOP_DATA: rootData,
      DESKTOP_RUNTIME_DIR: path.join(rootTestDir, "rt"),
      DESKTOP_MACHINE_ID_FILE: rootEtc,
      DESKTOP_DBUS_MACHINE_ID_FILE: rootDbus,
    },
    ["/bin/sh", "-c", 'printf "%s|%s" "${DESKTOP_MACHINE_ID_FILE:-unset}" "${DESKTOP_DBUS_MACHINE_ID_FILE:-unset}"'],
  );
  assert.equal(rRootFresh.code, 0, rRootFresh.err);
  assert.equal(rRootFresh.out, "unset|unset", "内部路径变量初始化后必须 unset 不泄漏");
  const idRootEtc = fs.readFileSync(rootEtc, "utf8").trim();
  assert.match(idRootEtc, HEX32_RE);
  assert.equal(fs.readFileSync(rootDbus, "utf8").trim(), idRootEtc);

  // 符号链接攻击：指向受害文件的链接 & 断链 & 符号链接父目录均绝不被写入或创建
  const symDir = path.join(root, "sym-attack");
  fs.mkdirSync(symDir, { recursive: true });
  const victim = path.join(symDir, "victim");
  const danglingTarget = path.join(symDir, "must-not-exist");
  const victimParent = path.join(symDir, "victim-parent");
  fs.mkdirSync(victimParent, { recursive: true });
  fs.writeFileSync(victim, "KEEP_ME", { mode: 0o644 });
  const linkEtc = path.join(symDir, "etc-link");
  const linkDbus = path.join(symDir, "dbus-dangling");
  const linkParent = path.join(symDir, "parent-link");
  fs.symlinkSync(victim, linkEtc);
  fs.symlinkSync(danglingTarget, linkDbus);
  fs.symlinkSync(victimParent, linkParent);

  const rSym1 = await runEntry({
    PATH: `${mockRootBin}:${process.env.PATH}`,
    DESKTOP_ALLOW_SUDO: "0",
    DESKTOP_DATA: rootData,
    DESKTOP_RUNTIME_DIR: path.join(symDir, "rt1"),
    DESKTOP_MACHINE_ID_FILE: linkEtc,
    DESKTOP_DBUS_MACHINE_ID_FILE: linkDbus,
  });
  assert.equal(rSym1.code, 0, rSym1.err);
  assert.equal(fs.readFileSync(victim, "utf8"), "KEEP_ME");
  assert.equal(fs.existsSync(danglingTarget), false);

  const rSym2 = await runEntry({
    PATH: `${mockRootBin}:${process.env.PATH}`,
    DESKTOP_ALLOW_SUDO: "0",
    DESKTOP_DATA: rootData,
    DESKTOP_RUNTIME_DIR: path.join(symDir, "rt2"),
    DESKTOP_MACHINE_ID_FILE: path.join(linkParent, "nested", "machine-id"),
    DESKTOP_DBUS_MACHINE_ID_FILE: rootDbus,
  });
  assert.equal(rSym2.code, 0, rSym2.err);
  assert.equal(fs.existsSync(path.join(victimParent, "nested")), false);
});
