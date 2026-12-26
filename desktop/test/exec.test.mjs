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
import {
  EXEC_STREAM_LIMIT_BYTES,
  ScreenExecManager,
} from "../desktopd/exec.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, "../desktopd/server.mjs");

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

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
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

function createMockBinDir(rootDir, dataDir) {
  const binDir = path.join(rootDir, "mock-bin");
  const browserLaunchLog = path.join(dataDir, "chromium-launched.log");
  fs.mkdirSync(binDir, { recursive: true });

  // 不绑定固定 5901 端口，避免与并行测试冲突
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
const stop = () => {
  srv.close(() => {
    try { fs.rmSync(sockPath, { force: true }); } catch {}
    process.exit(0);
  });
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
`,
  );

  for (const daemon of ["openbox", "tint2"]) {
    writeExecutable(
      path.join(binDir, daemon),
      `#!/usr/bin/env node
const t = setInterval(() => {}, 60000);
process.on("SIGTERM", () => { clearInterval(t); process.exit(0); });
process.on("SIGINT", () => { clearInterval(t); process.exit(0); });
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
  echo "1280 800"
fi
exit 0
`,
  );
  writeExecutable(path.join(binDir, "xprop"), "#!/bin/sh\nexit 0\n");
  writeExecutable(
    path.join(binDir, "chromium"),
    `#!/usr/bin/env node
import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(browserLaunchLog)}, "launched\\n");
process.exit(0);
`,
  );
  writeExecutable(
    path.join(binDir, "sudo"),
    `#!/bin/sh
if [ "$1" = "-n" ] && [ "$2" = "true" ]; then
  exit 0
fi
exit 1
`,
  );

  return { binDir, browserLaunchLog };
}

async function startDesktopd(t, { extraEnv = {} } = {}) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "hob-exec-test-"));
  const dataDir = path.join(rootDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const { binDir, browserLaunchLog } = createMockBinDir(rootDir, dataDir);
  const port = await getFreePort();
  const masterToken = `master-tok-${crypto.randomBytes(8).toString("hex")}`;

  const env = {
    ...cleanProxyEnv(process.env),
    PATH: `${binDir}:${process.env.PATH || "/usr/bin:/bin"}`,
    DESKTOP_PORT: String(port),
    DESKTOP_DATA: dataDir,
    DESKTOP_TOKEN: masterToken,
    DESKTOP_TOKEN_EXPORT: path.join(rootDir, "exported-token"),
    DESKTOP_DOCK_TOKEN: "stale-outer-dock-token",
    DESKTOP_AUTO_RESTORE_PACKAGES: "0",
    DESKTOP_LANG: "zh-CN",
    HOB_INTERNAL_SECRET: "hob-secret-must-not-leak",
    HOB_API_TOKEN: "hob-api-token-must-not-leak",
    TZ: "UTC",
    ...extraEnv,
  };

  let logs = "";
  const proc = spawn(process.execPath, [SERVER_PATH], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout.on("data", (d) => { logs += d; });
  proc.stderr.on("data", (d) => { logs += d; });

  t.after(async () => {
    if (proc.exitCode === null && !proc.killed) {
      proc.kill("SIGTERM");
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try { proc.kill("SIGKILL"); } catch {}
          resolve();
        }, 4000);
        proc.once("exit", () => { clearTimeout(timer); resolve(); });
      });
    }
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const api = (urlPath, { method = "GET", token = masterToken, body, signal } = {}) => {
    const headers = {};
    if (token !== null) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    return fetch(`${baseUrl}${urlPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    });
  };

  await waitFor(async () => {
    if (proc.exitCode !== null) throw new Error(`desktopd 提前退出 (${proc.exitCode}): ${logs}`);
    const r = await api("/api/health");
    return r.status === 200;
  }, { timeoutMs: 8000, label: "desktopd /api/health 就绪" });

  return { rootDir, dataDir, port, baseUrl, masterToken, browserLaunchLog, api, proc };
}

test("鉴权与能力：无令牌与 dockToken 调 /exec 全部 401，health 包含 exec 能力", async (t) => {
  const d = await startDesktopd(t);

  const healthRes = await d.api("/api/health");
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.ok(Array.isArray(health.capabilities));
  assert.ok(health.capabilities.includes("exec"), `capabilities 应包含 exec: ${JSON.stringify(health.capabilities)}`);

  const dockTok = dockTokenFor(d.masterToken, "main");
  const badCases = [
    { token: null, label: "无令牌" },
    { token: dockTok, label: "dockToken" },
    { token: "wrong-token", label: "错误令牌" },
  ];

  for (const { token, label } of badCases) {
    const rPost = await d.api("/api/screens/main/exec", { method: "POST", token, body: { command: "echo hi" } });
    assert.equal(rPost.status, 401, `${label} POST /exec 应返回 401`);

    const rGet = await d.api("/api/screens/main/exec", { method: "GET", token });
    assert.equal(rGet.status, 401, `${label} GET /exec 应返回 401`);

    const rKill = await d.api("/api/screens/main/exec/ex-12345678/kill", { method: "POST", token });
    assert.equal(rKill.status, 401, `${label} POST /exec/:id/kill 应返回 401`);
  }

  // 确认 WS /api/events 仍正常连通（使用标准 ws 导入）
  const ws = new WebSocket(`ws://127.0.0.1:${d.port}/api/events`, {
    headers: { Authorization: `Bearer ${d.masterToken}` },
  });
  const firstEvent = await new Promise((resolve, reject) => {
    ws.once("message", (data) => resolve(JSON.parse(data.toString())));
    ws.once("error", reject);
  });
  ws.close();
  assert.equal(firstEvent.type, "screens");
});

test("环境脱敏与注入：env 无 DESKTOP_TOKEN/DESKTOP_DOCK_TOKEN/HOB_*，含 DISPLAY/DBUS/FILES_DIR/PATH，敏感 extra env 被拒", async (t) => {
  const d = await startDesktopd(t);

  const res = await d.api("/api/screens/main/exec", {
    method: "POST",
    body: {
      command: "env",
      env: { CUSTOM_EXEC_FLAG: "yes-42" },
    },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.exitCode, 0);
  assert.equal(body.signal, null);
  assert.equal(body.timedOut, false);
  assert.equal(body.truncated, false);
  assert.match(body.execId, /^ex-[a-f0-9]{8,}$/);
  assert.equal(typeof body.durationMs, "number");

  const envMap = Object.fromEntries(
    body.stdout
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => {
        const idx = line.indexOf("=");
        return [line.slice(0, idx), line.slice(idx + 1)];
      }),
  );

  // 绝不能泄露敏感环境变量或令牌值
  assert.equal(body.stdout.includes(d.masterToken), false, "输出绝不能包含主令牌值");
  assert.equal(Object.hasOwn(envMap, "DESKTOP_TOKEN"), false);
  assert.equal(Object.hasOwn(envMap, "DESKTOP_TOKEN_EXPORT"), false);
  assert.equal(Object.hasOwn(envMap, "DESKTOP_DOCK_TOKEN"), false);
  assert.equal(Object.hasOwn(envMap, "DESKTOP_PORT"), false);
  assert.equal(Object.hasOwn(envMap, "DESKTOP_DATA"), false);
  for (const key of Object.keys(envMap)) {
    assert.equal(/^HOB_/i.test(key), false, `不应包含 HOB_* 变量：${key}`);
  }

  // 必须包含屏幕隔离和持久路径环境
  assert.equal(envMap.DISPLAY, ":1");
  assert.equal(envMap.DESKTOP_SCREEN, "main");
  assert.ok(envMap.DBUS_SESSION_BUS_ADDRESS?.startsWith("unix:path="), `应注入 per-screen DBUS_SESSION_BUS_ADDRESS，实际：${envMap.DBUS_SESSION_BUS_ADDRESS}`);
  assert.equal(envMap.DESKTOP_FILES_DIR, path.join(d.dataDir, "files", "main"));
  assert.equal(envMap.HOME, path.join(d.dataDir, "home"));
  assert.ok(
    envMap.PATH.startsWith(`${path.join(d.dataDir, "home", ".local", "bin")}:${path.join(d.dataDir, "apps", "bin")}:`),
    `PATH 应包含持久用户目录：${envMap.PATH}`,
  );
  assert.equal(envMap.CUSTOM_EXEC_FLAG, "yes-42");

  // 切到另一屏幕应获得不同的 DISPLAY 与 DESKTOP_FILES_DIR
  const res2 = await d.api("/api/screens/second/exec", {
    method: "POST",
    body: { command: "printf '%s|%s|%s' \"$DISPLAY\" \"$DESKTOP_SCREEN\" \"$DESKTOP_FILES_DIR\"" },
  });
  assert.equal(res2.status, 200);
  const body2 = await res2.json();
  assert.equal(body2.stdout, `:2|second|${path.join(d.dataDir, "files", "second")}`);

  // body.env 传敏感键全部被拒 400
  for (const badEnv of [
    { DESKTOP_TOKEN: "evil" },
    { DESKTOP_DOCK_TOKEN: "evil" },
    { DESKTOP_SCREEN: "other" },
    { DESKTOP_FILES_DIR: "/etc" },
    { HOB_SECRET: "evil" },
    { PATH: "/tmp/evil" },
    { "BAD-NAME": "1" },
  ]) {
    const badRes = await d.api("/api/screens/main/exec", {
      method: "POST",
      body: { command: "echo hi", env: badEnv },
    });
    assert.equal(badRes.status, 400, `敏感 env ${JSON.stringify(badEnv)} 应返回 400`);
    const errBody = await badRes.json();
    assert.equal(errBody.error.code, "bad_env");
  }
});

test("常规执行、非零退出码、cwd 解析与 bad_cwd、大输出截断、且不拉起 Chrome", async (t) => {
  const d = await startDesktopd(t);

  // 1. 常规执行 + 默认 cwd + stderr
  const r1 = await d.api("/api/screens/work/exec", {
    method: "POST",
    body: { command: "pwd && echo out-ok && echo err-ok >&2" },
  });
  assert.equal(r1.status, 200);
  const j1 = await r1.json();
  assert.equal(j1.exitCode, 0);
  assert.equal(j1.stdout, `${path.join(d.dataDir, "home")}\nout-ok\n`);
  assert.equal(j1.stderr, "err-ok\n");
  assert.equal(j1.truncated, false);

  // 验证未自动拉起 Chrome
  assert.equal(fs.existsSync(d.browserLaunchLog), false, "exec 不应自动拉起 Chrome");
  const health = await (await d.api("/api/health")).json();
  const workScreen = health.screens.find((s) => s.id === "work");
  assert.equal(workScreen?.running, true);
  assert.equal(workScreen?.browserRunning, false);

  // 2. 相对 cwd 按 /data/home 解析
  const subDir = path.join(d.dataDir, "home", "proj", "sub");
  fs.mkdirSync(subDir, { recursive: true });
  const rRel = await d.api("/api/screens/work/exec", {
    method: "POST",
    body: { command: "pwd", cwd: "proj/sub" },
  });
  assert.equal(rRel.status, 200);
  assert.equal((await rRel.json()).stdout.trim(), subDir);

  // 3. bad_cwd 400（不存在目录与普通文件）
  const rMissing = await d.api("/api/screens/work/exec", {
    method: "POST",
    body: { command: "pwd", cwd: "/definitely/nonexistent/path-xyz" },
  });
  assert.equal(rMissing.status, 400);
  assert.equal((await rMissing.json()).error.code, "bad_cwd");

  const notADir = path.join(d.dataDir, "home", "plain.txt");
  fs.writeFileSync(notADir, "hi");
  const rFile = await d.api("/api/screens/work/exec", {
    method: "POST",
    body: { command: "pwd", cwd: "plain.txt" },
  });
  assert.equal(rFile.status, 400);
  assert.equal((await rFile.json()).error.code, "bad_cwd");

  // 4. 参数校验（空命令、超长命令、非法 timeoutMs）
  assert.equal((await d.api("/api/screens/work/exec", { method: "POST", body: { command: "   " } })).status, 400);
  assert.equal((await d.api("/api/screens/work/exec", { method: "POST", body: { command: "a".repeat(32769) } })).status, 400);
  assert.equal((await d.api("/api/screens/work/exec", { method: "POST", body: { command: "echo 1", timeoutMs: 500 } })).status, 400);
  assert.equal((await d.api("/api/screens/work/exec", { method: "POST", body: { command: "echo 1", timeoutMs: 600_001 } })).status, 400);

  // 5. 非零退出码
  const rFail = await d.api("/api/screens/work/exec", {
    method: "POST",
    body: { command: "echo boom >&2; exit 23" },
  });
  assert.equal(rFail.status, 200);
  const jFail = await rFail.json();
  assert.equal(jFail.exitCode, 23);
  assert.equal(jFail.signal, null);
  assert.equal(jFail.timedOut, false);
  assert.equal(jFail.stderr, "boom\n");

  // 6. 大输出截断（stdout/stderr 各限 128 KiB，且中文多字节截断不产生乱码替换符）
  const rBig = await d.api("/api/screens/work/exec", {
    method: "POST",
    body: {
      command: `${JSON.stringify(process.execPath)} -e 'process.stdout.write("中".repeat(60000)); process.stderr.write("E".repeat(200000));'`,
    },
  });
  assert.equal(rBig.status, 200);
  const jBig = await rBig.json();
  assert.equal(jBig.exitCode, 0);
  assert.equal(jBig.truncated, true);
  assert.ok(Buffer.byteLength(jBig.stdout, "utf8") <= EXEC_STREAM_LIMIT_BYTES);
  assert.ok(Buffer.byteLength(jBig.stdout, "utf8") >= EXEC_STREAM_LIMIT_BYTES - 4);
  assert.equal(jBig.stdout.includes("\uFFFD"), false, "UTF-8 截断末尾不应产生乱码替换符");
  assert.equal(Buffer.byteLength(jBig.stderr, "utf8"), EXEC_STREAM_LIMIT_BYTES);
});

test("超时终止整个进程组（含子进程零残留）", async (t) => {
  const d = await startDesktopd(t);
  const pidFile = path.join(d.dataDir, "home", "timeout-child.pid");

  const res = await d.api("/api/screens/main/exec", {
    method: "POST",
    body: {
      command: `sleep 60 & echo $! > ${JSON.stringify(pidFile)}; wait`,
      timeoutMs: 1000,
    },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.timedOut, true);
  assert.ok(body.signal === "SIGTERM" || body.signal === "SIGKILL" || body.exitCode !== 0);

  const childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
  assert.ok(Number.isInteger(childPid) && childPid > 0);
  assert.equal(isPidAlive(childPid), false, `超时后子进程 ${childPid} 应已终止且零残留`);
});

test("客户端断连立即终止进程组并清理运行中任务列表", async (t) => {
  const d = await startDesktopd(t);
  const pidFile = path.join(d.dataDir, "home", "abort-child.pid");
  const ac = new AbortController();

  const pending = d.api("/api/screens/main/exec", {
    method: "POST",
    body: {
      command: `sleep 60 & echo $! > ${JSON.stringify(pidFile)}; wait`,
      timeoutMs: 30000,
    },
    signal: ac.signal,
  }).catch(() => null);

  await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim().length > 0, {
    label: "子进程写入 pidFile",
  });
  const childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
  assert.equal(isPidAlive(childPid), true);

  // GET /exec 应列出该任务
  const listBefore = await (await d.api("/api/screens/main/exec")).json();
  assert.equal(listBefore.tasks.length, 1);
  assert.match(listBefore.tasks[0].execId, /^ex-/);
  assert.ok(listBefore.tasks[0].command.includes("sleep 60"));
  assert.equal(typeof listBefore.tasks[0].startedAt, "string");
  assert.equal(typeof listBefore.tasks[0].elapsedMs, "number");

  // 客户端主动断开连接
  ac.abort();
  await pending;

  await waitFor(() => !isPidAlive(childPid), { timeoutMs: 5000, label: `断连后子进程 ${childPid} 退出` });
  await waitFor(async () => {
    const listAfter = await (await d.api("/api/screens/main/exec")).json();
    return listAfter.tasks.length === 0;
  }, { timeoutMs: 5000, label: "运行中任务列表清空" });
});

test("GET /exec 与 POST /exec/:execId/kill 终止指定进程组", async (t) => {
  const d = await startDesktopd(t);
  const pidFile = path.join(d.dataDir, "home", "kill-child.pid");

  const execPromise = d.api("/api/screens/main/exec", {
    method: "POST",
    body: {
      command: `sleep 60 & echo $! > ${JSON.stringify(pidFile)}; wait`,
      timeoutMs: 30000,
    },
  });

  await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim().length > 0, {
    label: "kill 用例写入 pidFile",
  });
  const childPid = Number(fs.readFileSync(pidFile, "utf8").trim());

  const list = await (await d.api("/api/screens/main/exec")).json();
  assert.equal(list.tasks.length, 1);
  const execId = list.tasks[0].execId;

  // 在其他屏上 kill 同一 execId 应返回 404
  const wrongScreenKill = await d.api(`/api/screens/other/exec/${execId}/kill`, { method: "POST" });
  assert.equal(wrongScreenKill.status, 404);

  // 在本屏 kill 成功
  const killRes = await d.api(`/api/screens/main/exec/${execId}/kill`, { method: "POST" });
  assert.equal(killRes.status, 200);
  assert.deepEqual(await killRes.json(), { execId, killed: true });

  const execRes = await execPromise;
  assert.equal(execRes.status, 200);
  const execBody = await execRes.json();
  assert.equal(execBody.execId, execId);
  assert.equal(execBody.timedOut, false);
  assert.equal(isPidAlive(childPid), false, `kill 后子进程 ${childPid} 应零残留`);

  // 再次 kill 应返回 404
  const killAgain = await d.api(`/api/screens/main/exec/${execId}/kill`, { method: "POST" });
  assert.equal(killAgain.status, 404);
});

test("stopScreen 清理该屏仍在运行的 exec 进程组，且执行期间屏幕不被空闲回收", async (t) => {
  // 空闲阈值设 0.01 分钟（600ms），执行 1.2s 命令期间 activeRequests>0 应豁免回收
  const d = await startDesktopd(t, { extraEnv: { DESKTOP_IDLE_MINUTES: "0.01" } });

  const slowOk = await d.api("/api/screens/keepalive/exec", {
    method: "POST",
    body: { command: "sleep 1.1 && echo survived", timeoutMs: 10000 },
  });
  assert.equal(slowOk.status, 200);
  const slowJson = await slowOk.json();
  assert.equal(slowJson.exitCode, 0);
  assert.equal(slowJson.stdout, "survived\n");

  // 启动另一命令后立即停屏，验证 stopScreen 清理进程组
  const pidFile = path.join(d.dataDir, "home", "stop-screen-child.pid");
  const pending = d.api("/api/screens/stopme/exec", {
    method: "POST",
    body: { command: `sleep 60 & echo $! > ${JSON.stringify(pidFile)}; wait`, timeoutMs: 30000 },
  }).catch(() => null);

  await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim().length > 0, {
    label: "stopScreen 用例写入 pidFile",
  });
  const childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
  assert.equal(isPidAlive(childPid), true);

  const stopRes = await d.api("/api/screens/stopme/stop", { method: "POST" });
  assert.equal(stopRes.status, 200);
  await pending;
  assert.equal(isPidAlive(childPid), false, "stopScreen 后该屏 exec 进程组应已清理");
});

test("ScreenExecManager：忽略 SIGTERM 时升级 SIGKILL；遇 EPERM 且 sudo 可用时走 sudo -n kill 兜底", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hob-exec-unit-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const homeDir = path.join(tmpDir, "home");
  fs.mkdirSync(homeDir, { recursive: true });

  // 1. 忽略 SIGTERM 的进程应在 killGraceMs 后被 SIGKILL 强制杀掉
  const pidFile = path.join(homeDir, "trap-child.pid");
  const mgr1 = new ScreenExecManager({ dataDir: tmpDir, killGraceMs: 250 });
  const r1 = await mgr1.run({
    screenId: "s1",
    command: `trap '' TERM; sleep 60 & echo $! > ${JSON.stringify(pidFile)}; wait`,
    cwd: homeDir,
    timeoutMs: 400,
    env: { PATH: process.env.PATH || "/usr/bin:/bin", HOME: homeDir },
  });
  assert.equal(r1.timedOut, true);
  assert.equal(r1.signal, "SIGKILL");
  const trappedPid = Number(fs.readFileSync(pidFile, "utf8").trim());
  assert.equal(isPidAlive(trappedPid), false, "忽略 SIGTERM 的子进程应被 SIGKILL 清理");

  // 2. 模拟 EPERM（如 sudo 派生 root 子进程）：自动走 sudo -n kill -TERM/-KILL -- -<pgid>
  const sudoCalls = [];
  let killedBySudo = false;
  const mgr2 = new ScreenExecManager({
    dataDir: tmpDir,
    isSudoAvailable: () => true,
    killGraceMs: 120,
    killFn: (pid, sig) => {
      if (killedBySudo) {
        const err = new Error("ESRCH");
        err.code = "ESRCH";
        throw err;
      }
      // 模拟普通 uid 1000 收到 EPERM
      const err = new Error(`EPERM on ${pid} ${sig}`);
      err.code = "EPERM";
      throw err;
    },
    execFileFn: (cmd, args, _opts, cb) => {
      sudoCalls.push([cmd, ...args]);
      if (args.includes("-KILL")) {
        killedBySudo = true;
        // 真正结束子进程，避免残留
        const pgidArg = args[args.length - 1];
        const negPgid = Number(pgidArg);
        try { process.kill(negPgid, "SIGKILL"); } catch {}
      }
      cb(null, "", "");
    },
  });

  const r2 = await mgr2.run({
    screenId: "s2",
    command: "sleep 30",
    cwd: homeDir,
    timeoutMs: 200,
    env: { PATH: process.env.PATH || "/usr/bin:/bin", HOME: homeDir },
  });
  assert.equal(r2.timedOut, true);
  assert.ok(
    sudoCalls.some((c) => c[0] === "sudo" && c[1] === "-n" && c[2] === "kill" && c[3] === "-TERM" && c[4] === "--" && /^-\d+$/.test(c[5])),
    `应先调用 sudo -n kill -TERM -- -<pgid>，实际调用：${JSON.stringify(sudoCalls)}`,
  );
  assert.ok(
    sudoCalls.some((c) => c[0] === "sudo" && c[1] === "-n" && c[2] === "kill" && c[3] === "-KILL" && c[4] === "--" && /^-\d+$/.test(c[5])),
    `宽限期后应升级 sudo -n kill -KILL -- -<pgid>，实际调用：${JSON.stringify(sudoCalls)}`,
  );
});

test("link：推程序要核对 sha256，屏幕环境里起它并两头搬字节；连着不回收，停屏时进程结束", async (t) => {
  const d = await startDesktopd(t, { extraEnv: { DESKTOP_IDLE_MINUTES: "0.01" } });
  assert.ok((await (await d.api("/api/health")).json()).capabilities.includes("link"));

  // 假程序：先报自己的环境，再原样回话；标准输入关了就退出
  const program = `
    process.stdout.write(JSON.stringify({ pid: process.pid, argv: process.argv.slice(2), display: process.env.DISPLAY, token: process.env.DESKTOP_TOKEN ?? null }) + "\\n");
    process.stdin.pipe(process.stdout);
    process.stdin.on("end", () => process.exit(0));
  `;
  const sha = crypto.createHash("sha256").update(program).digest("hex");
  const push = (body, hash, token = d.masterToken) => fetch(`${d.baseUrl}/api/link-program`, { method: "PUT", headers: { authorization: `Bearer ${token}`, "x-hob-sha256": hash }, body });
  assert.equal((await push(program, sha, "wrong")).status, 401);
  assert.equal((await push("别的内容", sha)).status, 400);

  const open = (screen, hash = sha, token = d.masterToken) => new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${d.port}/link/${screen}?program=${hash}`, { headers: { Authorization: `Bearer ${token}` } });
    let text = "";
    ws.on("message", (data) => { text += data.toString(); });
    ws.once("open", () => resolve({ ws, read: () => text }));
    ws.once("unexpected-response", (_req, res) => { res.resume(); ws.terminate(); resolve({ status: res.statusCode }); });
    ws.once("error", reject);
  });
  assert.equal((await open("main", sha, "wrong")).status, 401);
  assert.equal((await open("main")).status, 409);
  assert.equal((await push(program, sha)).status, 200);
  assert.equal((await open("main")).status, 404);
  assert.equal((await d.api("/api/screens/main/start", { method: "POST", body: {} })).status, 200);

  const connect = async () => {
    const link = await open("main");
    const hello = await waitFor(() => link.read().includes("\n") && JSON.parse(link.read().split("\n")[0]), { label: "程序起来" });
    return { ...link, hello };
  };
  const link = await connect();
  assert.deepEqual([link.hello.argv, link.hello.display, link.hello.token], [["--serve"], ":1", null]);
  link.ws.send(Buffer.from("ping\n"));
  await waitFor(() => link.read().includes("ping"), { label: "回话" });

  const running = async () => (await (await d.api("/api/health")).json()).screens.some((screen) => screen.id === "main" && screen.running);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(await running(), true, "连着的屏幕不能被闲置回收");
  link.ws.close();
  await waitFor(() => !isPidAlive(link.hello.pid), { label: "断开后进程结束" });
  await waitFor(async () => !(await running()), { label: "断开后重新计时、到点回收" });

  await d.api("/api/screens/main/start", { method: "POST", body: {} });
  const again = await connect();
  const closed = new Promise((resolve) => again.ws.once("close", resolve));
  assert.equal((await d.api("/api/screens/main/stop", { method: "POST", body: {} })).status, 200);
  await closed;
  await waitFor(() => !isPidAlive(again.hello.pid), { label: "停屏后进程结束" });

  // 换了新版本，旧的删掉
  const next = `${program}\n// next`;
  assert.equal((await push(next, crypto.createHash("sha256").update(next).digest("hex"))).status, 200);
  await d.api("/api/screens/main/start", { method: "POST", body: {} });
  assert.equal((await open("main")).status, 409);
});
