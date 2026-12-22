// 浏览器冷启动受限长度 stderr 采集、流排空与错误分类模块。
// 保持默认沙箱安全策略：仅当进程异常退出且确认为内核沙箱不可用时，才允许上层在首次尝试后降级 --no-sandbox 重试；
// 普通警告、未知错误或超时一律不触发降级并明确上报真实诊断行。
import fs from "node:fs";
import path from "node:path";

const DEFAULT_DRI_DIR = "/dev/dri";
const RENDER_NODE_RE = /^renderD\d+$/;
export const PROXY_BYPASS_LIST = "localhost;127.0.0.1;[::1]";
// Chrome --host-resolver-rules requires unbracketed ::1 (bracketed [::1] breaks IPv6 loopback).
export const PROXY_HOST_RESOLVER_RULES = "MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost , EXCLUDE ::1";

/**
 * Detect whether a readable/writable DRM render node (/dev/dri/renderD*) is mounted.
 */
export function hasHardwareGpu({
  driDir = DEFAULT_DRI_DIR,
  readdirSync = fs.readdirSync,
  accessSync = fs.accessSync,
} = {}) {
  let entries;
  try {
    entries = readdirSync(driDir);
  } catch {
    return false;
  }
  const rwMode = fs.constants.R_OK | fs.constants.W_OK;
  for (const name of entries) {
    if (!RENDER_NODE_RE.test(name)) continue;
    try {
      accessSync(path.join(driDir, name), rwMode);
      return true;
    } catch {
      // Ignore unreadable render nodes and continue checking remaining devices.
    }
  }
  return false;
}

/**
 * Return minimal GPU/WebGL flags for Chrome/Chromium:
 * - Hardware GPU present: pass no software-rendering overrides.
 * - Software-only container: enable SwiftShader fallback without forcing Mesa/X.org llvmpipe
 *   or --ignore-gpu-blocklist.
 */
export function gpuLaunchArgs({ hasGpu = false } = {}) {
  return hasGpu ? [] : ["--enable-unsafe-swiftshader"];
}

/**
 * Return proxy and DNS-leak-prevention flags when a screen uses the local loopback proxy bridge.
 */
export function proxyLaunchArgs(localProxyUrl) {
  if (!localProxyUrl) return [];
  return [
    `--proxy-server=${localProxyUrl}`,
    `--proxy-bypass-list=${PROXY_BYPASS_LIST}`,
    `--host-resolver-rules=${PROXY_HOST_RESOLVER_RULES}`,
  ];
}

const DEFAULT_MAX_STDERR_CHARS = 8192;
const DEFAULT_SUMMARY_MAX_LEN = 300;
const TRUNCATED_MARKER = "\n...[stderr truncated]...\n";

// 无歧义的 Chromium/Chrome 内核沙箱启动失败强特征（不受前面普通警告行干扰）。
const STRONG_SANDBOX_FAILURE_PATTERNS = [
  /\bNo usable sandbox!/i,
  /\bFailed to move to new namespace\b/i,
  /The SUID sandbox helper binary was found,\s*but is not configured correctly/i,
  /Running as root without --no-sandbox is not supported/i,
  /\bCannot initialize (?:the )?sandbox\b/i,
];

// 仅在非 WARNING/INFO 行生效的沙箱致命错误特征。
const FATAL_SANDBOX_FAILURE_PATTERNS = [
  /\bFATAL:[^\]\n]*(?:sandbox|zygote_host_impl_linux|setuid_sandbox_host|namespace_sandbox)/i,
  /\b(?:namespace_sandbox|setuid_sandbox_host|zygote_host_impl_linux)\.cc:\d+\].*(?:Check failed|Operation not permitted|not configured correctly|failed to move|No usable sandbox)/i,
  /\bFATAL:.*\b(?:sandbox|namespace)\b.*(?:Operation not permitted|not configured|not supported|unavailable|failed)/i,
  /\bSUID sandbox\b.*(?:not configured correctly|Operation not permitted|permission|failed)/i,
  /(?<![/\w-])sandbox\b[^/\n]*(?:not supported|unavailable|failed to initialize|not configured correctly)/i,
];

const NON_FATAL_LOG_LEVEL_RE = /^(?:\[\d+:\d+:[^\]]*:(?:WARNING|INFO):|(?:WARNING|INFO):)/i;

// 常见非致命启动噪音行：仅用于错误摘要优先级排序，不影响沙箱判定，也不隐藏纯警告时的错误文本。
const BENIGN_STARTUP_NOISE_PATTERNS = [
  /\/etc\/machine-id\b.*(?:contains 0 characters|32 were expected|No such file)/i,
  /browser_dm_token_storage_linux\.cc:\d+\].*machine-id/i,
  NON_FATAL_LOG_LEVEL_RE,
  /^libva error:/i,
  /^MESA(?:-INTEL|-LOADER)?:/i,
  /^Fontconfig warning:/i,
  /Floss manager not present/i,
  /Failed to connect to the bus:/i,
  /^\.\.\.\[stderr truncated\]\.\.\.$/,
];

/**
 * 创建有限长度 stderr 收集器（保留前部 headBudget、尾部 tailBudget，并流式保留少量关键诊断行，总长度严格有界）。
 * 既避免海量输出撑爆内存，也防止先到的警告或后到的堆栈把真实错误行挤掉。
 */
export function createBoundedStderrCollector({ maxBytes = DEFAULT_MAX_STDERR_CHARS } = {}) {
  const limit = Math.max(256, Math.floor(Number(maxBytes) || DEFAULT_MAX_STDERR_CHARS));
  const headBudget = Math.floor(limit / 2);
  const tailBudget = Math.max(1, limit - headBudget);
  const maxKeyLines = 4;
  let head = "";
  let tail = "";
  let truncated = false;
  let pendingLine = "";
  let keyLines = [];

  const inspectLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;
    if (isSandboxUnavailableLine(line) || /\bFATAL:/i.test(line)) {
      const clipped = line.slice(0, DEFAULT_SUMMARY_MAX_LEN);
      if (!keyLines.includes(clipped)) {
        if (keyLines.length < maxKeyLines) keyLines.push(clipped);
        else if (!isSandboxUnavailableLine(keyLines[keyLines.length - 1])) keyLines[keyLines.length - 1] = clipped;
      }
    }
  };

  return {
    append(chunk) {
      if (chunk === undefined || chunk === null) return;
      const str = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (!str) return;
      // 逐行扫描关键诊断行，确保即使中间段被截断也不丢沙箱/FATAL 线索
      const combinedLine = pendingLine + str;
      const parts = combinedLine.split(/\r?\n/);
      pendingLine = parts.pop() ?? "";
      if (pendingLine.length > 2048) {
        inspectLine(pendingLine);
        pendingLine = pendingLine.slice(-512);
      }
      for (const p of parts) inspectLine(p);

      if (!truncated) {
        const combined = head + str;
        if (combined.length <= limit) {
          head = combined;
          return;
        }
        truncated = true;
        head = combined.slice(0, headBudget);
        tail = combined.slice(-tailBudget);
        return;
      }
      tail = (tail + str).slice(-tailBudget);
    },
    text() {
      if (!truncated) return head;
      const missingKeyLines = keyLines.filter((line) => !head.includes(line) && !tail.includes(line));
      const middle = missingKeyLines.length
        ? `${TRUNCATED_MARKER}${missingKeyLines.join("\n")}${TRUNCATED_MARKER}`
        : TRUNCATED_MARKER;
      return `${head}${middle}${tail}`;
    },
    isTruncated() {
      return truncated;
    },
    reset() {
      head = "";
      tail = "";
      truncated = false;
      pendingLine = "";
      keyLines = [];
    },
  };
}

export function isSandboxUnavailableLine(line) {
  const s = String(line || "").trim();
  if (!s) return false;
  if (STRONG_SANDBOX_FAILURE_PATTERNS.some((re) => re.test(s))) return true;
  if (NON_FATAL_LOG_LEVEL_RE.test(s)) return false;
  return FATAL_SANDBOX_FAILURE_PATTERNS.some((re) => re.test(s));
}

function isBenignStartupNoiseLine(line) {
  const s = String(line || "").trim();
  if (!s) return true;
  return BENIGN_STARTUP_NOISE_PATTERNS.some((re) => re.test(s));
}

function splitNonEmptyLines(stderr) {
  return String(stderr || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * 从多行有限 stderr 中挑选最具诊断价值的一行（最长 maxLen 字符），
 * 避免先到达的普通启动警告（如 /etc/machine-id）遮蔽后面的真实失败原因。
 */
export function pickBrowserErrorSummary(stderr, maxLen = DEFAULT_SUMMARY_MAX_LEN) {
  const lines = splitNonEmptyLines(stderr);
  if (!lines.length) return "";

  const sandboxLine = lines.find((line) => isSandboxUnavailableLine(line));
  if (sandboxLine) return sandboxLine.slice(0, maxLen);

  for (let i = lines.length - 1; i >= 0; i--) {
    if (/\bFATAL:/i.test(lines[i])) return lines[i].slice(0, maxLen);
  }

  const substantive = lines.find((line) => !isBenignStartupNoiseLine(line));
  if (substantive) return substantive.slice(0, maxLen);

  return lines[0].slice(0, maxLen);
}

/**
 * 对浏览器冷启动失败进行分类：
 * - 只有明确异常退出（非正常退出码或被信号终止）且有界 stderr 中出现真实内核沙箱失败行时，
 *   才判定 sandboxUnavailable=true；
 * - 超时未退出、正常退出、单纯普通警告或其他未知错误均判定 sandboxUnavailable=false。
 */
export function classifyBrowserStartupFailure({ exited = false, code = null, signal = null, stderr = "" } = {}) {
  const lines = splitNonEmptyLines(stderr);
  const matchedLine = lines.find((line) => isSandboxUnavailableLine(line)) ?? null;
  const abnormalExit = Boolean(exited) && ((signal !== null && signal !== undefined) || (code !== null && code !== undefined && code !== 0));
  const sandboxUnavailable = Boolean(abnormalExit && matchedLine);
  const summary = pickBrowserErrorSummary(stderr);
  return {
    sandboxUnavailable,
    matchedLine,
    summary,
  };
}

/**
 * 等待浏览器写出 DevToolsActivePort；若子进程提前退出，先等待 stderr 排空（受 drainMs 上限保护），
 * 防止多屏并发冷启动时 exit 先于 pipe 尾行到达而漏判真实启动失败原因。
 */
export function waitPortFile(child, file, ms, errRef, { drainMs = 250, pollMs = 150 } = {}) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    let done = false;
    let exiting = false;
    let drainTimer = null;

    const cleanup = () => {
      clearInterval(timer);
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = null;
      }
      child.removeListener("exit", onExit);
      child.removeListener("error", onError);
      child.removeListener("close", onCloseAfterExit);
      child.stderr?.removeListener("end", onCloseAfterExit);
    };

    const fail = (message, { exited, code, signal, stderr, classification }) => {
      if (done) return;
      done = true;
      cleanup();
      const resolvedClassification = classification ?? classifyBrowserStartupFailure({ exited, code, signal, stderr });
      const err = new Error(message || `chromium 启动失败：${resolvedClassification.summary}`);
      err.exited = exited;
      err.code = code;
      err.signal = signal;
      err.stderr = stderr;
      err.classification = resolvedClassification;
      reject(err);
    };

    const succeed = () => {
      if (done) return;
      done = true;
      cleanup();
      resolve();
    };

    let exitCode = null;
    let exitSignal = null;

    const settleExit = () => {
      if (done) return;
      const stderr = String(errRef() || "");
      const classification = classifyBrowserStartupFailure({
        exited: true,
        code: exitCode,
        signal: exitSignal,
        stderr,
      });
      const detail = classification.summary;
      fail(
        `chromium 启动即退出（code=${exitCode} signal=${exitSignal}）：${detail}`,
        { exited: true, code: exitCode, signal: exitSignal, stderr, classification },
      );
    };

    const onCloseAfterExit = () => {
      if (exiting) settleExit();
    };

    const onExit = (code, sig) => {
      if (done || exiting) return;
      exiting = true;
      exitCode = code;
      exitSignal = sig;
      clearInterval(timer);
      const stderrStream = child.stderr;
      if (!stderrStream || stderrStream.readableEnded || stderrStream.destroyed) {
        settleExit();
        return;
      }
      stderrStream.once("end", onCloseAfterExit);
      child.once("close", onCloseAfterExit);
      drainTimer = setTimeout(settleExit, Math.max(10, drainMs));
      drainTimer.unref?.();
    };

    const onError = (spawnErr) => {
      const stderr = String(errRef() || "");
      const reason = spawnErr?.message || String(spawnErr);
      fail(
        `chromium 启动失败：${reason}`,
        { exited: true, code: null, signal: null, stderr: stderr ? `${stderr}\n${reason}` : reason },
      );
    };

    const timer = setInterval(() => {
      if (exiting || done) return;
      if (fs.existsSync(file)) {
        try {
          const lines = fs.readFileSync(file, "utf8").split("\n");
          if (lines[0].trim() && lines[1] && lines[1].includes("/")) {
            succeed();
            return;
          }
        } catch {}
      }
      if (Date.now() - t0 > ms) {
        const stderr = String(errRef() || "");
        const summary = pickBrowserErrorSummary(stderr);
        fail(
          `chromium ${ms / 1000}s 内没就绪；stderr：${summary}`,
          { exited: false, code: null, signal: null, stderr },
        );
      }
    }, Math.max(10, pollMs));

    child.on("exit", onExit);
    child.on("error", onError);

    if (child.exitCode !== null || child.signalCode !== null) {
      onExit(child.exitCode, child.signalCode);
    }
  });
}
