// desktopd 侧非浏览器 GUI 常驻应用托管与监督器。
// 持久化注册表：/data/desktop-apps.json（version: 1，0o600 原子写）。
// 提供：指数退避重启与 10 分钟 4 次熔断、500 行环形日志、进程组优雅停止（含 sudo 兜底）、
// 开机按 createdAt 自动拉起（等待系统包补装完成）、禁止 autostart 绑 ephemeral 临时屏。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { validateExtraEnv } from "./env.mjs";

export const APPS_FILE_VERSION = 1;
export const APP_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const SCREEN_ID_RE = /^[a-z0-9-]{1,64}$/;
export const VALID_RESTART_POLICIES = new Set(["on-failure", "always", "never"]);

export const DEFAULT_APP_TIMING = {
  restartDelaysMs: [2000, 10000, 60000],
  restartWindowMs: 10 * 60_000,
  maxExits: 4,
  stopGraceMs: 5000,
  maxLogLines: 500,
};

const MAX_COMMAND_LENGTH = 4096;
const MAX_LINE_LENGTH = 4096;
const MAX_NAME_CHARS = 40;
const MAX_LOG_QUERY_LINES = 200;
const DEFAULT_LOG_QUERY_LINES = 50;
const FAILED_TAIL_LINES = 20;
const FAILED_TAIL_MAX_CHARS = 2000;
const SUDO_KILL_TIMEOUT_MS = 2000;
const POST_SIGKILL_WAIT_MS = 1500;

export class DesktopAppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = "DesktopAppError";
    this.status = status;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export function parseAppTimingFromEnv(env = process.env) {
  const timing = {
    restartDelaysMs: [...DEFAULT_APP_TIMING.restartDelaysMs],
    restartWindowMs: DEFAULT_APP_TIMING.restartWindowMs,
    maxExits: DEFAULT_APP_TIMING.maxExits,
    stopGraceMs: DEFAULT_APP_TIMING.stopGraceMs,
    maxLogLines: DEFAULT_APP_TIMING.maxLogLines,
  };
  if (typeof env.DESKTOP_APP_RESTART_DELAYS_MS === "string" && env.DESKTOP_APP_RESTART_DELAYS_MS.trim()) {
    const parsed = env.DESKTOP_APP_RESTART_DELAYS_MS.split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n >= 0);
    if (parsed.length > 0) timing.restartDelaysMs = parsed;
  }
  const win = Number(env.DESKTOP_APP_RESTART_WINDOW_MS);
  if (Number.isFinite(win) && win > 0) timing.restartWindowMs = win;
  const maxExits = Number(env.DESKTOP_APP_MAX_EXITS);
  if (Number.isInteger(maxExits) && maxExits >= 1) timing.maxExits = maxExits;
  const grace = Number(env.DESKTOP_APP_STOP_GRACE_MS);
  if (Number.isFinite(grace) && grace >= 0) timing.stopGraceMs = grace;
  const maxLogLines = Number(env.DESKTOP_APP_MAX_LOG_LINES);
  if (Number.isInteger(maxLogLines) && maxLogLines >= 1) timing.maxLogLines = maxLogLines;
  return timing;
}

function charLength(value) {
  return [...value].length;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function atomicWrite(file, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let stat = null;
  try {
    stat = fs.lstatSync(file);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  if (stat?.isSymbolicLink()) {
    throw new DesktopAppError(500, "invalid_registry", "desktop-apps.json 不能是符号链接");
  }
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, content, { mode });
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
}

function deriveAppId(name, existingIds) {
  const slug = String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const base = slug && /^[a-z0-9]/.test(slug) ? slug : `app-${crypto.randomBytes(4).toString("hex")}`;
  if (!existingIds.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base.slice(0, 58)}-${i}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `app-${crypto.randomBytes(6).toString("hex")}`;
}

function normalizeName(raw) {
  if (typeof raw !== "string" || raw.includes("\0")) {
    throw new DesktopAppError(400, "invalid_name", "应用名称须为 1–40 字的合法字符串");
  }
  const trimmed = raw.replace(/[\r\n]+/g, " ").trim();
  if (!trimmed || charLength(trimmed) > MAX_NAME_CHARS) {
    throw new DesktopAppError(400, "invalid_name", "应用名称须为 1–40 字");
  }
  return trimmed;
}

function normalizeCommand(raw) {
  if (typeof raw !== "string" || raw.includes("\0")) {
    throw new DesktopAppError(400, "invalid_command", "command 须为非空命令字符串");
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_COMMAND_LENGTH) {
    throw new DesktopAppError(400, "invalid_command", `command 不能为空且不能超过 ${MAX_COMMAND_LENGTH} 字符`);
  }
  return trimmed;
}

function normalizeScreenId(raw) {
  if (typeof raw !== "string" || !SCREEN_ID_RE.test(raw)) {
    throw new DesktopAppError(400, "invalid_screen_id", "无效的屏幕 ID");
  }
  return raw;
}

function normalizeCwd(raw, defaultCwd) {
  if (raw === undefined || raw === null || raw === "") {
    fs.mkdirSync(defaultCwd, { recursive: true });
    return defaultCwd;
  }
  if (typeof raw !== "string" || raw.includes("\0")) {
    throw new DesktopAppError(400, "invalid_cwd", "cwd 须为合法路径字符串");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    fs.mkdirSync(defaultCwd, { recursive: true });
    return defaultCwd;
  }
  if (!path.isAbsolute(trimmed)) {
    throw new DesktopAppError(400, "invalid_cwd", "cwd 须为绝对路径");
  }
  if (trimmed === defaultCwd) {
    fs.mkdirSync(defaultCwd, { recursive: true });
    return defaultCwd;
  }
  let stat;
  try {
    stat = fs.statSync(trimmed);
  } catch {
    throw new DesktopAppError(400, "invalid_cwd", `工作目录不存在：${trimmed}`);
  }
  if (!stat.isDirectory()) {
    throw new DesktopAppError(400, "invalid_cwd", `工作目录不是目录：${trimmed}`);
  }
  return trimmed;
}

function normalizeRestartPolicy(raw, fallback = "on-failure") {
  if (raw === undefined) return fallback;
  if (typeof raw !== "string" || !VALID_RESTART_POLICIES.has(raw)) {
    throw new DesktopAppError(400, "invalid_restart_policy", "restartPolicy 只能是 on-failure、always 或 never");
  }
  return raw;
}

function normalizeEnv(raw) {
  const checked = validateExtraEnv(raw);
  if (!checked.ok) {
    throw new DesktopAppError(400, "invalid_env", checked.reason);
  }
  return checked.env;
}

function resolveShell() {
  return fs.existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
}

function isGroupAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

function waitForExit(child, ms) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return resolve(true);
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener("exit", onExit);
      resolve(ok);
    };
    const onExit = () => done(true);
    const timer = setTimeout(() => done(false), ms);
    child.once("exit", onExit);
  });
}

function runSudoKill(execFileFn, signalName, pid) {
  return new Promise((resolve) => {
    try {
      execFileFn(
        "sudo",
        ["-n", "kill", `-${signalName}`, "--", `-${pid}`],
        { timeout: SUDO_KILL_TIMEOUT_MS, env: { PATH: process.env.PATH || "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C" } },
        () => resolve(),
      );
    } catch {
      resolve();
    }
  });
}

function attachLineReader(stream, streamName, onLine) {
  if (!stream) return;
  stream.setEncoding("utf8");
  let rest = "";
  const emitChunk = (line) => {
    onLine(streamName, line.replace(/\r$/, ""));
  };
  stream.on("data", (chunk) => {
    rest += chunk;
    let idx = rest.indexOf("\n");
    while (idx !== -1) {
      const line = rest.slice(0, idx);
      rest = rest.slice(idx + 1);
      emitChunk(line.length > MAX_LINE_LENGTH ? line.slice(0, MAX_LINE_LENGTH) : line);
      idx = rest.indexOf("\n");
    }
    while (rest.length > MAX_LINE_LENGTH) {
      emitChunk(rest.slice(0, MAX_LINE_LENGTH));
      rest = rest.slice(MAX_LINE_LENGTH);
    }
  });
  stream.on("end", () => {
    if (rest.length > 0) {
      emitChunk(rest);
      rest = "";
    }
  });
  stream.on("error", () => {});
}

function formatTail(logs, maxLines = FAILED_TAIL_LINES, maxChars = FAILED_TAIL_MAX_CHARS) {
  const slice = logs.slice(-maxLines).map((l) => `[${l.at}] [${l.stream}] ${l.text}`).join("\n");
  if (slice.length <= maxChars) return slice;
  return slice.slice(-maxChars);
}

function createEmptyRuntime() {
  return {
    status: "stopped",
    pid: null,
    startedAt: null,
    restartCount: 0,
    lastExitCode: null,
    lastSignal: null,
    lastError: null,
    exits: [],
    logs: [],
    child: null,
    timer: null,
    manualStopping: false,
    bootTouched: false,
    runToken: 0,
  };
}

export class DesktopAppManager {
  constructor({
    dataDir = "/data",
    ensureScreen,
    getScreen = () => null,
    readScreenMeta = () => null,
    screenExists = () => false,
    execEnvFor,
    isSudoAvailable = () => false,
    onStateChange = () => {},
    onAppFailed = () => {},
    timing = {},
    spawnFn = spawn,
    execFileFn = execFile,
    now = () => Date.now(),
    shell = resolveShell(),
  } = {}) {
    if (typeof ensureScreen !== "function") throw new Error("DesktopAppManager 缺少 ensureScreen");
    if (typeof execEnvFor !== "function") throw new Error("DesktopAppManager 缺少 execEnvFor");
    this.dataDir = dataDir;
    this.registryFile = path.join(dataDir, "desktop-apps.json");
    this.defaultCwd = path.join(dataDir, "home");
    this.ensureScreen = ensureScreen;
    this.getScreen = getScreen;
    this.readScreenMeta = readScreenMeta;
    this.screenExists = screenExists;
    this.execEnvFor = execEnvFor;
    this.isSudoAvailable = isSudoAvailable;
    this.onStateChange = onStateChange;
    this.onAppFailed = onAppFailed;
    this.spawnFn = spawnFn;
    this.execFileFn = execFileFn;
    this.now = now;
    this.shell = shell;
    this.timing = {
      restartDelaysMs: Array.isArray(timing.restartDelaysMs) && timing.restartDelaysMs.length > 0
        ? [...timing.restartDelaysMs]
        : [...DEFAULT_APP_TIMING.restartDelaysMs],
      restartWindowMs: timing.restartWindowMs ?? DEFAULT_APP_TIMING.restartWindowMs,
      maxExits: timing.maxExits ?? DEFAULT_APP_TIMING.maxExits,
      stopGraceMs: timing.stopGraceMs ?? DEFAULT_APP_TIMING.stopGraceMs,
      maxLogLines: timing.maxLogLines ?? DEFAULT_APP_TIMING.maxLogLines,
    };

    this.records = new Map();
    this.runtimes = new Map();
    this.locks = new Map();
    this.shuttingDown = false;
    this._loadRegistry();
  }

  _nowIso() {
    return new Date(this.now()).toISOString();
  }

  _loadRegistry() {
    let stat = null;
    try {
      stat = fs.lstatSync(this.registryFile);
    } catch (e) {
      if (e.code !== "ENOENT") {
        console.error(`desktopd: 读取应用注册表状态失败：${e.message || e}`);
      }
      return;
    }
    if (stat.isSymbolicLink()) {
      console.error(`desktopd: 拒绝加载符号链接应用注册表：${this.registryFile}`);
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(this.registryFile, "utf8"));
    } catch (e) {
      console.error(`desktopd: 应用注册表 JSON 损坏，已忽略：${e.message || e}`);
      return;
    }
    if (!parsed || typeof parsed !== "object" || parsed.version !== APPS_FILE_VERSION || !Array.isArray(parsed.apps)) {
      console.error(`desktopd: 应用注册表格式不兼容，已忽略：${this.registryFile}`);
      return;
    }
    for (const item of parsed.apps) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      if (typeof item.id !== "string" || !APP_ID_RE.test(item.id)) continue;
      if (typeof item.name !== "string" || !item.name.trim()) continue;
      if (typeof item.screenId !== "string" || !SCREEN_ID_RE.test(item.screenId)) continue;
      if (typeof item.command !== "string" || !item.command.trim()) continue;
      const checkedEnv = validateExtraEnv(item.env ?? {});
      const cleanEnv = checkedEnv.ok ? checkedEnv.env : {};
      const restartPolicy = VALID_RESTART_POLICIES.has(item.restartPolicy) ? item.restartPolicy : "on-failure";
      const desiredState = item.desiredState === "stopped" ? "stopped" : "running";
      const autostart = typeof item.autostart === "boolean" ? item.autostart : true;
      const cwd = typeof item.cwd === "string" && path.isAbsolute(item.cwd) && !item.cwd.includes("\0")
        ? item.cwd
        : this.defaultCwd;
      const createdAt = typeof item.createdAt === "string" ? item.createdAt : this._nowIso();
      const updatedAt = typeof item.updatedAt === "string" ? item.updatedAt : createdAt;
      const rec = {
        id: item.id,
        name: [...item.name.replace(/[\r\n]+/g, " ").trim()].slice(0, MAX_NAME_CHARS).join(""),
        screenId: item.screenId,
        command: item.command.trim().slice(0, MAX_COMMAND_LENGTH),
        cwd,
        env: cleanEnv,
        autostart,
        restartPolicy,
        desiredState,
        createdAt,
        updatedAt,
      };
      this.records.set(rec.id, rec);
      this.runtimes.set(rec.id, createEmptyRuntime());
    }
  }

  _saveRegistry() {
    const apps = [...this.records.values()].sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
    );
    const payload = { version: APPS_FILE_VERSION, apps };
    atomicWrite(this.registryFile, JSON.stringify(payload, null, 2) + "\n", 0o600);
  }

  _withAppLock(id, fn) {
    const prev = this.locks.get(id) ?? Promise.resolve();
    let release;
    const gate = new Promise((r) => { release = r; });
    const next = prev.catch(() => {}).then(() => gate);
    this.locks.set(id, next);
    return prev.catch(() => {}).then(async () => {
      try {
        return await fn();
      } finally {
        release();
        if (this.locks.get(id) === next) this.locks.delete(id);
      }
    });
  }

  _isEphemeralScreen(screenId) {
    const running = this.getScreen(screenId);
    if (running && typeof running.ephemeral === "boolean") return running.ephemeral;
    const meta = this.readScreenMeta(screenId);
    return Boolean(meta?.ephemeral);
  }

  _assertEphemeralPolicy(screenId, autostart, restartPolicy) {
    if (this._isEphemeralScreen(screenId) && (autostart || restartPolicy !== "never")) {
      throw new DesktopAppError(
        400,
        "ephemeral_screen_not_allowed",
        "临时屏幕会随任务或会话结束自动销毁，不能绑定开机自启或自动重启的常驻桌面应用；请改用长期屏幕/主屏，或将 autostart 设为 false 且 restartPolicy 设为 never 运行一次性 GUI 程序。",
      );
    }
  }

  _appendLog(rt, stream, text) {
    rt.logs.push({ at: this._nowIso(), stream, text });
    if (rt.logs.length > this.timing.maxLogLines) {
      rt.logs.splice(0, rt.logs.length - this.timing.maxLogLines);
    }
  }

  _notifyStateChange(screenId) {
    try {
      this.onStateChange(screenId);
    } catch (e) {
      console.error(`desktopd: 应用状态回调异常：${e.message || e}`);
    }
  }

  _notifyAppFailed(record, rt) {
    try {
      this.onAppFailed({
        id: record.id,
        name: record.name,
        screenId: record.screenId,
        lastExitCode: rt.lastExitCode,
        lastError: rt.lastError,
        tail: formatTail(rt.logs),
      });
    } catch (e) {
      console.error(`desktopd: 应用熔断回调异常：${e.message || e}`);
    }
  }

  _toSummary(record, rt = this.runtimes.get(record.id) ?? createEmptyRuntime()) {
    return {
      id: record.id,
      name: record.name,
      screenId: record.screenId,
      command: record.command,
      cwd: record.cwd,
      envKeys: Object.keys(record.env),
      autostart: record.autostart,
      restartPolicy: record.restartPolicy,
      desiredState: record.desiredState,
      status: rt.status,
      pid: rt.pid,
      startedAt: rt.startedAt,
      restartCount: rt.restartCount,
      lastExitCode: rt.lastExitCode,
      lastSignal: rt.lastSignal,
      lastError: rt.lastError,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  listApps(screenId) {
    if (screenId !== undefined && screenId !== null && screenId !== "") {
      normalizeScreenId(screenId);
    }
    const list = [];
    for (const record of this.records.values()) {
      if (screenId && record.screenId !== screenId) continue;
      list.push(this._toSummary(record));
    }
    list.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    return list;
  }

  getApp(id, { lines = DEFAULT_LOG_QUERY_LINES } = {}) {
    if (typeof id !== "string" || !APP_ID_RE.test(id)) {
      throw new DesktopAppError(400, "bad_app_id", "无效的应用 ID");
    }
    const record = this.records.get(id);
    if (!record) throw new DesktopAppError(404, "not_found", `找不到应用：${id}`);
    const rt = this.runtimes.get(id) ?? createEmptyRuntime();
    const count = Math.min(MAX_LOG_QUERY_LINES, Math.max(0, Number(lines) || 0));
    const logs = count === 0 ? [] : rt.logs.slice(-count).map((l) => ({ ...l }));
    return { app: this._toSummary(record, rt), logs };
  }

  runningAppsForScreen(screenId) {
    const out = [];
    for (const record of this.records.values()) {
      if (record.screenId !== screenId) continue;
      const rt = this.runtimes.get(record.id);
      if (rt && (rt.status === "running" || rt.status === "restarting")) {
        out.push(this._toSummary(record, rt));
      }
    }
    out.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    return out;
  }

  managedAppsRunningCount(screenId) {
    let count = 0;
    for (const record of this.records.values()) {
      if (record.screenId !== screenId) continue;
      const rt = this.runtimes.get(record.id);
      if (rt && (rt.status === "running" || rt.status === "restarting")) count++;
    }
    return count;
  }

  screenAppsSummary(screenId) {
    const running = [];
    let total = 0;
    for (const record of this.records.values()) {
      if (record.screenId !== screenId) continue;
      total++;
      const rt = this.runtimes.get(record.id);
      if (rt && (rt.status === "running" || rt.status === "restarting")) {
        running.push(record);
      }
    }
    running.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    return {
      managedAppsRunning: running.length,
      managedAppsTotal: total,
      managedAppNames: running.slice(0, 3).map((r) => r.name),
    };
  }

  async _killChildProcessGroup(child) {
    if (!child) return;
    const pid = child.pid;
    let termPermDenied = false;
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(-pid, "SIGTERM");
      } catch (e) {
        if (e?.code === "EPERM") {
          termPermDenied = true;
        } else if (e?.code !== "ESRCH") {
          try { child.kill("SIGTERM"); } catch {}
        }
      }
      if (termPermDenied && this.isSudoAvailable()) {
        await runSudoKill(this.execFileFn, "TERM", pid);
      }
    } else {
      try { child.kill("SIGTERM"); } catch {}
    }

    const exited = await waitForExit(child, this.timing.stopGraceMs);
    const groupStillAlive = Number.isInteger(pid) && pid > 0 && isGroupAlive(pid);
    if (!exited || groupStillAlive) {
      let killPermDenied = false;
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch (e) {
          if (e?.code === "EPERM") killPermDenied = true;
        }
      }
      try { child.kill("SIGKILL"); } catch {}
      if (Number.isInteger(pid) && pid > 0 && this.isSudoAvailable() && (killPermDenied || isGroupAlive(pid))) {
        await runSudoKill(this.execFileFn, "KILL", pid);
      }
      await waitForExit(child, POST_SIGKILL_WAIT_MS);
    }
    try { child.stdout?.destroy(); } catch {}
    try { child.stderr?.destroy(); } catch {}
  }

  async _stopRuntimeUnlocked(record, rt, { preserveDesiredState = false } = {}) {
    rt.manualStopping = true;
    rt.runToken += 1;
    if (rt.timer) {
      clearTimeout(rt.timer);
      rt.timer = null;
    }
    if (!preserveDesiredState) {
      record.desiredState = "stopped";
      record.updatedAt = this._nowIso();
      this._saveRegistry();
    }
    const child = rt.child;
    if (child) {
      await this._killChildProcessGroup(child);
    }
    if (rt.child === child) {
      rt.child = null;
      rt.pid = null;
    }
    rt.status = "stopped";
    rt.manualStopping = false;
    this._notifyStateChange(record.screenId);
  }

  async _spawnUnlocked(record, rt, { isRestart = false } = {}) {
    if (this.shuttingDown) {
      throw new DesktopAppError(503, "shutting_down", "桌面正在关闭");
    }
    const myToken = ++rt.runToken;
    rt.manualStopping = false;
    if (rt.timer) {
      clearTimeout(rt.timer);
      rt.timer = null;
    }

    const screen = await this.ensureScreen(record.screenId);
    if (
      this.shuttingDown
      || rt.manualStopping
      || rt.runToken !== myToken
      || record.desiredState !== "running"
      || this.records.get(record.id) !== record
    ) {
      return;
    }

    if (record.cwd === this.defaultCwd) {
      fs.mkdirSync(this.defaultCwd, { recursive: true });
    }
    const env = this.execEnvFor(screen, record.env);
    let child;
    try {
      child = this.spawnFn(this.shell, ["-c", record.command], {
        cwd: record.cwd,
        env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      this._handleSpawnFailure(record, rt, myToken, e);
      return;
    }

    rt.child = child;
    rt.pid = child.pid ?? null;
    rt.startedAt = this._nowIso();
    rt.status = "running";
    if (isRestart) rt.restartCount += 1;
    this._notifyStateChange(record.screenId);

    attachLineReader(child.stdout, "stdout", (streamName, line) => {
      this._appendLog(rt, streamName, line);
    });
    attachLineReader(child.stderr, "stderr", (streamName, line) => {
      this._appendLog(rt, streamName, line);
    });

    let settled = false;
    const onFinished = (code, signal, spawnErr = null) => {
      if (settled) return;
      settled = true;
      if (rt.child === child) {
        rt.child = null;
        rt.pid = null;
      }
      if (spawnErr) {
        this._appendLog(rt, "stderr", `启动失败：${spawnErr.message || spawnErr}`);
      }
      rt.lastExitCode = typeof code === "number" ? code : null;
      rt.lastSignal = signal ?? null;

      if (
        this.shuttingDown
        || rt.manualStopping
        || rt.runToken !== myToken
        || record.desiredState !== "running"
        || this.records.get(record.id) !== record
      ) {
        if (!this.shuttingDown && rt.runToken === myToken && rt.status !== "stopped") {
          rt.status = "stopped";
          this._notifyStateChange(record.screenId);
        }
        return;
      }

      if (record.restartPolicy === "never") {
        rt.status = "stopped";
        record.desiredState = "stopped";
        record.updatedAt = this._nowIso();
        try { this._saveRegistry(); } catch {}
        this._notifyStateChange(record.screenId);
        return;
      }

      if (record.restartPolicy === "on-failure" && code === 0 && !signal && !spawnErr) {
        rt.status = "stopped";
        record.desiredState = "stopped";
        record.updatedAt = this._nowIso();
        try { this._saveRegistry(); } catch {}
        this._notifyStateChange(record.screenId);
        return;
      }

      this._scheduleRestartOrTrip(record, rt, myToken, spawnErr);
    };

    child.on("error", (err) => onFinished(-1, null, err));
    child.on("exit", (code, signal) => onFinished(code, signal, null));
  }

  _handleSpawnFailure(record, rt, myToken, err) {
    const msg = err?.message || String(err);
    this._appendLog(rt, "stderr", `启动失败：${msg}`);
    rt.child = null;
    rt.pid = null;
    rt.lastExitCode = -1;
    rt.lastSignal = null;
    if (record.restartPolicy === "never") {
      rt.status = "failed";
      rt.lastError = `启动失败：${msg}`;
      this._notifyStateChange(record.screenId);
      this._notifyAppFailed(record, rt);
      return;
    }
    this._scheduleRestartOrTrip(record, rt, myToken, err);
  }

  _scheduleRestartOrTrip(record, rt, myToken, spawnErr = null) {
    const nowMs = this.now();
    rt.exits = rt.exits.filter((ts) => nowMs - ts < this.timing.restartWindowMs);
    rt.exits.push(nowMs);

    if (rt.exits.length >= this.timing.maxExits) {
      rt.status = "failed";
      const exitDesc = spawnErr
        ? `启动失败：${spawnErr.message || spawnErr}`
        : rt.lastSignal
          ? `被信号 ${rt.lastSignal} 终止`
          : `退出码 ${rt.lastExitCode ?? "未知"}`;
      const windowMin = Math.max(1, Math.round(this.timing.restartWindowMs / 60_000));
      rt.lastError = `${windowMin} 分钟内异常退出 ${rt.exits.length} 次（最后一次${exitDesc}），已熔断停止重启`;
      this._notifyStateChange(record.screenId);
      this._notifyAppFailed(record, rt);
      return;
    }

    const delayIdx = Math.min(rt.exits.length - 1, this.timing.restartDelaysMs.length - 1);
    const delayMs = this.timing.restartDelaysMs[delayIdx];
    rt.status = "restarting";
    rt.lastError = spawnErr ? `启动失败：${spawnErr.message || spawnErr}` : null;
    this._notifyStateChange(record.screenId);

    const timer = setTimeout(() => {
      if (rt.timer === timer) rt.timer = null;
      void this._withAppLock(record.id, async () => {
        if (
          this.shuttingDown
          || rt.manualStopping
          || rt.runToken !== myToken
          || record.desiredState !== "running"
          || this.records.get(record.id) !== record
        ) {
          return;
        }
        try {
          await this._spawnUnlocked(record, rt, { isRestart: true });
        } catch (err) {
          if (this.shuttingDown) return;
          rt.status = "failed";
          rt.lastError = err?.code === "too_many_screens"
            ? "屏幕数量已达上限，无法重启应用"
            : `重启失败：${err?.message || err}`;
          this._notifyStateChange(record.screenId);
          this._notifyAppFailed(record, rt);
        }
      });
    }, delayMs);
    timer.unref?.();
    rt.timer = timer;
  }

  async registerOrUpdate(body) {
    if (this.shuttingDown) {
      throw new DesktopAppError(503, "shutting_down", "桌面正在关闭");
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new DesktopAppError(400, "bad_request", "请求体须为 JSON 对象");
    }

    let explicitId;
    if (body.id !== undefined && body.id !== null && body.id !== "") {
      if (typeof body.id !== "string" || !APP_ID_RE.test(body.id)) {
        throw new DesktopAppError(400, "bad_app_id", "应用 ID 只能包含小写字母、数字和连字符（1–64 字符）");
      }
      explicitId = body.id;
    }

    const takenIds = new Set([...this.records.keys(), ...this.locks.keys()]);
    const appId = explicitId ?? deriveAppId(body.name, takenIds);

    return this._withAppLock(appId, async () => {
      const existing = this.records.get(appId);
      const created = !existing;

      const name = body.name !== undefined ? normalizeName(body.name) : (existing ? existing.name : normalizeName(body.name));
      const screenId = body.screenId !== undefined
        ? normalizeScreenId(body.screenId)
        : (existing ? existing.screenId : normalizeScreenId(body.screenId));
      const command = body.command !== undefined
        ? normalizeCommand(body.command)
        : (existing ? existing.command : normalizeCommand(body.command));
      const cwd = body.cwd !== undefined
        ? normalizeCwd(body.cwd, this.defaultCwd)
        : (existing ? existing.cwd : normalizeCwd(undefined, this.defaultCwd));
      const env = body.env !== undefined ? normalizeEnv(body.env) : (existing ? { ...existing.env } : {});
      if (body.autostart !== undefined && typeof body.autostart !== "boolean") {
        throw new DesktopAppError(400, "invalid_autostart", "autostart 须为布尔值");
      }
      const autostart = body.autostart !== undefined ? body.autostart : (existing ? existing.autostart : true);
      const restartPolicy = normalizeRestartPolicy(body.restartPolicy, existing ? existing.restartPolicy : "on-failure");

      // 核心不变量：临时屏严禁开机自启或自动重启，只允许一次性托管进程（autostart: false + restartPolicy: "never"）
      this._assertEphemeralPolicy(screenId, autostart, restartPolicy);

      // 唤醒屏幕后再提交新建记录，避免 429 留下僵尸注册项
      await this.ensureScreen(screenId);

      const nowIso = this._nowIso();
      if (existing) {
        const oldScreenId = existing.screenId;
        const rt = this.runtimes.get(appId) ?? createEmptyRuntime();
        this.runtimes.set(appId, rt);
        rt.bootTouched = true;
        if (rt.child || rt.timer) {
          await this._stopRuntimeUnlocked(existing, rt, { preserveDesiredState: true });
        }
        existing.name = name;
        existing.screenId = screenId;
        existing.command = command;
        existing.cwd = cwd;
        existing.env = env;
        existing.autostart = autostart;
        existing.restartPolicy = restartPolicy;
        existing.desiredState = "running";
        existing.updatedAt = nowIso;
        rt.exits = [];
        rt.restartCount = 0;
        rt.lastExitCode = null;
        rt.lastSignal = null;
        rt.lastError = null;
        this._saveRegistry();
        if (oldScreenId !== screenId) this._notifyStateChange(oldScreenId);
        await this._spawnUnlocked(existing, rt, { isRestart: false });
        return { app: this._toSummary(existing, rt), created: false };
      }

      const record = {
        id: appId,
        name,
        screenId,
        command,
        cwd,
        env,
        autostart,
        restartPolicy,
        desiredState: "running",
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const rt = createEmptyRuntime();
      rt.bootTouched = true;
      this.records.set(appId, record);
      this.runtimes.set(appId, rt);
      this._saveRegistry();
      await this._spawnUnlocked(record, rt, { isRestart: false });
      return { app: this._toSummary(record, rt), created: true };
    });
  }

  async startApp(id) {
    if (typeof id !== "string" || !APP_ID_RE.test(id)) {
      throw new DesktopAppError(400, "bad_app_id", "无效的应用 ID");
    }
    return this._withAppLock(id, async () => {
      const record = this.records.get(id);
      if (!record) throw new DesktopAppError(404, "not_found", `找不到应用：${id}`);
      const rt = this.runtimes.get(id) ?? createEmptyRuntime();
      this.runtimes.set(id, rt);
      rt.bootTouched = true;

      this._assertEphemeralPolicy(record.screenId, record.autostart, record.restartPolicy);

      if (rt.status === "running" && rt.child) {
        if (record.desiredState !== "running") {
          record.desiredState = "running";
          record.updatedAt = this._nowIso();
          this._saveRegistry();
        }
        return this._toSummary(record, rt);
      }

      if (rt.timer) {
        clearTimeout(rt.timer);
        rt.timer = null;
      }
      record.desiredState = "running";
      record.updatedAt = this._nowIso();
      rt.exits = [];
      rt.restartCount = 0;
      rt.lastExitCode = null;
      rt.lastSignal = null;
      rt.lastError = null;
      this._saveRegistry();
      await this._spawnUnlocked(record, rt, { isRestart: false });
      return this._toSummary(record, rt);
    });
  }

  async stopApp(id) {
    if (typeof id !== "string" || !APP_ID_RE.test(id)) {
      throw new DesktopAppError(400, "bad_app_id", "无效的应用 ID");
    }
    return this._withAppLock(id, async () => {
      const record = this.records.get(id);
      if (!record) throw new DesktopAppError(404, "not_found", `找不到应用：${id}`);
      const rt = this.runtimes.get(id) ?? createEmptyRuntime();
      this.runtimes.set(id, rt);
      rt.bootTouched = true;
      await this._stopRuntimeUnlocked(record, rt, { preserveDesiredState: false });
      return this._toSummary(record, rt);
    });
  }

  async restartApp(id) {
    if (typeof id !== "string" || !APP_ID_RE.test(id)) {
      throw new DesktopAppError(400, "bad_app_id", "无效的应用 ID");
    }
    return this._withAppLock(id, async () => {
      const record = this.records.get(id);
      if (!record) throw new DesktopAppError(404, "not_found", `找不到应用：${id}`);
      const rt = this.runtimes.get(id) ?? createEmptyRuntime();
      this.runtimes.set(id, rt);
      rt.bootTouched = true;

      this._assertEphemeralPolicy(record.screenId, record.autostart, record.restartPolicy);

      if (rt.child || rt.timer) {
        await this._stopRuntimeUnlocked(record, rt, { preserveDesiredState: true });
      }
      record.desiredState = "running";
      record.updatedAt = this._nowIso();
      rt.exits = [];
      rt.restartCount = 0;
      rt.lastExitCode = null;
      rt.lastSignal = null;
      rt.lastError = null;
      this._saveRegistry();
      await this._spawnUnlocked(record, rt, { isRestart: false });
      return this._toSummary(record, rt);
    });
  }

  async removeApp(id) {
    if (typeof id !== "string" || !APP_ID_RE.test(id)) {
      throw new DesktopAppError(400, "bad_app_id", "无效的应用 ID");
    }
    return this._withAppLock(id, async () => {
      const record = this.records.get(id);
      if (!record) throw new DesktopAppError(404, "not_found", `找不到应用：${id}`);
      const rt = this.runtimes.get(id) ?? createEmptyRuntime();
      rt.bootTouched = true;
      await this._stopRuntimeUnlocked(record, rt, { preserveDesiredState: true });
      this.records.delete(id);
      this.runtimes.delete(id);
      this._saveRegistry();
      this._notifyStateChange(record.screenId);
      return { deleted: true, id };
    });
  }

  async stopAppsForScreen(screenId, { preserveDesiredState = false } = {}) {
    const ids = [...this.records.values()]
      .filter((r) => r.screenId === screenId)
      .map((r) => r.id);
    await Promise.all(ids.map((id) => this._withAppLock(id, async () => {
      const record = this.records.get(id);
      const rt = this.runtimes.get(id);
      if (!record || !rt) return;
      rt.bootTouched = true;
      await this._stopRuntimeUnlocked(record, rt, { preserveDesiredState });
    })));
    return ids.length;
  }

  async removeAppsForScreen(screenId) {
    const ids = [...this.records.values()]
      .filter((r) => r.screenId === screenId)
      .map((r) => r.id);
    let removed = 0;
    await Promise.all(ids.map((id) => this._withAppLock(id, async () => {
      const record = this.records.get(id);
      const rt = this.runtimes.get(id);
      if (!record) return;
      if (rt) {
        rt.bootTouched = true;
        await this._stopRuntimeUnlocked(record, rt, { preserveDesiredState: true });
      }
      this.records.delete(id);
      this.runtimes.delete(id);
      removed += 1;
    })));
    if (removed > 0) {
      this._saveRegistry();
      this._notifyStateChange(screenId);
    }
    return removed;
  }

  async startAutostartApps() {
    if (this.shuttingDown) return;
    const candidates = [...this.records.values()]
      .filter((r) => r.autostart && r.desiredState === "running")
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));

    for (const candidate of candidates) {
      if (this.shuttingDown) break;
      await this._withAppLock(candidate.id, async () => {
        if (this.shuttingDown) return;
        const record = this.records.get(candidate.id);
        const rt = this.runtimes.get(candidate.id);
        if (!record || !rt) return;
        // 补装期间若已被 API 显式启停或修改，则不覆盖最新操作
        if (rt.bootTouched || !record.autostart || record.desiredState !== "running") return;

        // 跳过临时屏或已不存在的临时屏
        const meta = this.readScreenMeta(record.screenId);
        if (meta?.ephemeral === true || (!meta && record.screenId.startsWith("ep-") && !this.screenExists(record.screenId))) {
          console.log(`desktopd: 跳过已不存在或临时屏 ${record.screenId} 的自启应用 ${record.id}`);
          return;
        }

        try {
          await this._spawnUnlocked(record, rt, { isRestart: false });
        } catch (err) {
          if (this.shuttingDown) return;
          rt.status = "failed";
          rt.lastError = err?.code === "too_many_screens" || err?.status === 429
            ? "屏幕数已达上限，无法自动拉起应用"
            : `自动拉起失败：${err?.message || err}`;
          this._notifyStateChange(record.screenId);
          this._notifyAppFailed(record, rt);
          console.error(`desktopd: 自动拉起应用 ${record.id} 失败：${rt.lastError}`);
        }
      });
    }
  }

  /** 容器优雅关机：停掉所有运行中进程组，绝不改写 desiredState。 */
  async shutdown() {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    const tasks = [];
    for (const [id, rt] of this.runtimes) {
      rt.runToken += 1;
      if (rt.timer) {
        clearTimeout(rt.timer);
        rt.timer = null;
      }
      if (rt.child) {
        const child = rt.child;
        tasks.push(
          this._killChildProcessGroup(child)
            .catch((e) => console.error(`desktopd: 停止应用 ${id} 失败：${e.message || e}`))
            .finally(() => {
              if (rt.child === child) {
                rt.child = null;
                rt.pid = null;
              }
            }),
        );
      }
    }
    await Promise.allSettled(tasks);
  }
}

function parseLinesParam(searchParams) {
  const raw = searchParams.get("lines");
  if (raw === null || raw === "") return DEFAULT_LOG_QUERY_LINES;
  if (!/^\d+$/.test(raw)) {
    throw new DesktopAppError(400, "bad_request", "lines 须为 0–200 的整数");
  }
  return Math.min(MAX_LOG_QUERY_LINES, Number(raw));
}

function decodeAppId(raw) {
  let id;
  try {
    id = decodeURIComponent(raw);
  } catch {
    throw new DesktopAppError(400, "bad_app_id", "无效的应用 ID 编码");
  }
  if (!APP_ID_RE.test(id)) {
    throw new DesktopAppError(400, "bad_app_id", "无效的应用 ID");
  }
  return id;
}

/**
 * 挂载 /api/desktop-apps* 路由（调用方必须先验证仅总令牌可访问）。
 * 返回 true 表示已处理；返回 false 表示非本模块路由。
 */
export async function handleDesktopAppsRequest(req, res, { pathname, searchParams, readJson, appManager }) {
  if (pathname === "/api/desktop-apps") {
    if (req.method === "GET") {
      const screenId = searchParams.get("screenId") || undefined;
      sendJson(res, 200, { apps: appManager.listApps(screenId) });
      return true;
    }
    if (req.method === "POST") {
      const body = await readJson(req);
      const result = await appManager.registerOrUpdate(body);
      sendJson(res, result.created ? 201 : 200, result);
      return true;
    }
    throw new DesktopAppError(405, "method_not_allowed", `不支持的方法：${req.method}`);
  }

  const actionMatch = /^\/api\/desktop-apps\/([^/]+)\/(start|stop|restart)$/.exec(pathname);
  if (actionMatch) {
    if (req.method !== "POST") {
      throw new DesktopAppError(405, "method_not_allowed", `不支持的方法：${req.method}`);
    }
    const id = decodeAppId(actionMatch[1]);
    const action = actionMatch[2];
    if (action === "start") {
      sendJson(res, 200, { app: await appManager.startApp(id) });
      return true;
    }
    if (action === "stop") {
      sendJson(res, 200, { app: await appManager.stopApp(id) });
      return true;
    }
    if (action === "restart") {
      sendJson(res, 200, { app: await appManager.restartApp(id) });
      return true;
    }
  }

  const itemMatch = /^\/api\/desktop-apps\/([^/]+)$/.exec(pathname);
  if (itemMatch) {
    const id = decodeAppId(itemMatch[1]);
    if (req.method === "GET") {
      const lines = parseLinesParam(searchParams);
      sendJson(res, 200, appManager.getApp(id, { lines }));
      return true;
    }
    if (req.method === "DELETE") {
      sendJson(res, 200, await appManager.removeApp(id));
      return true;
    }
    throw new DesktopAppError(405, "method_not_allowed", `不支持的方法：${req.method}`);
  }

  return false;
}
