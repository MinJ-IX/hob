import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

export const PROFILE_RE = /^[a-z0-9-]{1,64}$/;
export const DEFAULT_MAX_FILE_BYTES = 100 * 1024 * 1024; // 100 MiB
export const DEFAULT_MAX_SCREEN_FILES_BYTES = 1024 * 1024 * 1024; // 1 GiB
const MAX_PATH_BYTES = 1024;
const MAX_SEGMENT_BYTES = 255;
const MAX_DEPTH = 16;
const DEFAULT_LIST_LIMIT = 200;
const MAX_LIST_LIMIT = 500;
const RESERVED_ROOT_DIRS = new Set(["inbox", "downloads"]);
const TEMP_FILE_RE = /^\.hob-up-[0-9a-f]+\.tmp$/;
const INCOMPLETE_FILE_RE = /\.(?:crdownload|part|tmp)$/i;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const MIME_BY_EXT = new Map([
  [".txt", "text/plain; charset=utf-8"],
  [".md", "text/markdown; charset=utf-8"],
  [".csv", "text/csv; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".xml", "application/xml; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".htm", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".pdf", "application/pdf"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".svg", "image/svg+xml"],
  [".zip", "application/zip"],
  [".gz", "application/gzip"],
  [".tar", "application/x-tar"],
  [".mp4", "video/mp4"],
  [".mp3", "audio/mpeg"],
]);

const screenLocks = new Map();
const screenInFlightBytes = new Map();

export class ScreenFileError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function withScreenLock(screenId, task) {
  const prev = screenLocks.get(screenId) ?? Promise.resolve();
  const next = prev.then(task, task);
  const cleanup = next.then(
    () => {
      if (screenLocks.get(screenId) === cleanup) screenLocks.delete(screenId);
    },
    () => {
      if (screenLocks.get(screenId) === cleanup) screenLocks.delete(screenId);
    },
  );
  screenLocks.set(screenId, cleanup);
  return next;
}

function parsePositiveIntEnv(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const trimmed = String(raw).trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`无效的 ${name} "${raw}"（要大于 0 的整数）`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`无效的 ${name} "${raw}"（要大于 0 的安全整数）`);
  }
  return value;
}

export function parseScreenFilesLimits(env = process.env) {
  return {
    maxFileBytes: parsePositiveIntEnv(env, "DESKTOP_MAX_FILE_BYTES", DEFAULT_MAX_FILE_BYTES),
    maxScreenFilesBytes: parsePositiveIntEnv(env, "DESKTOP_MAX_SCREEN_FILES_BYTES", DEFAULT_MAX_SCREEN_FILES_BYTES),
  };
}

export function screenFilesBaseDir(dataDir) {
  return path.join(dataDir, "files");
}

export function screenFilesRoot(dataDir, screenId) {
  if (typeof screenId !== "string" || !PROFILE_RE.test(screenId)) {
    throw new ScreenFileError(400, "bad_profile", "无效的屏幕 ID");
  }
  return path.join(screenFilesBaseDir(dataDir), screenId);
}

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

function verifyRealParent(parentDir, childPath) {
  const realParent = fs.realpathSync(parentDir);
  const realChild = fs.realpathSync(childPath);
  if (path.dirname(realChild) !== realParent) {
    throw new ScreenFileError(403, "symlink_forbidden", "路径越界或包含符号链接");
  }
  return { realParent, realChild };
}

function verifyRealWithin(rootDir, targetPath) {
  const realRoot = fs.realpathSync(rootDir);
  const realTarget = fs.realpathSync(targetPath);
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
    throw new ScreenFileError(403, "symlink_forbidden", "路径越界或包含符号链接");
  }
  return { realRoot, realTarget };
}

export function initFilesBaseDir(dataDir) {
  const filesBase = screenFilesBaseDir(dataDir);
  const existing = lstatOrNull(filesBase);
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new ScreenFileError(403, "symlink_forbidden", "文件根目录不能是符号链接");
    }
    if (!existing.isDirectory()) {
      throw new ScreenFileError(400, "not_a_directory", "文件根目录不是目录");
    }
    return filesBase;
  }
  fs.mkdirSync(filesBase, { recursive: true, mode: 0o700 });
  const created = fs.lstatSync(filesBase);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new ScreenFileError(403, "symlink_forbidden", "文件根目录不能是符号链接");
  }
  fs.chmodSync(filesBase, 0o700);
  return filesBase;
}

export function validateScreenFilesDir(dataDir, screenId) {
  const screenRoot = screenFilesRoot(dataDir, screenId);
  const filesBase = screenFilesBaseDir(dataDir);
  const resolvedBase = path.resolve(filesBase);
  const resolvedRoot = path.resolve(screenRoot);
  if (resolvedRoot.slice(0, resolvedBase.length + 1) !== resolvedBase + path.sep) {
    throw new ScreenFileError(400, "bad_profile", "文件区路径越界");
  }
  const baseStat = lstatOrNull(filesBase);
  if (!baseStat) {
    return { filesBase, screenRoot, exists: false, stat: null };
  }
  if (baseStat.isSymbolicLink()) {
    throw new ScreenFileError(403, "symlink_forbidden", "文件根目录不能是符号链接");
  }
  if (!baseStat.isDirectory()) {
    throw new ScreenFileError(400, "not_a_directory", "文件根目录不是目录");
  }
  const rootStat = lstatOrNull(screenRoot);
  if (!rootStat) {
    return { filesBase, screenRoot, exists: false, stat: null };
  }
  if (rootStat.isSymbolicLink()) {
    throw new ScreenFileError(403, "symlink_forbidden", "屏幕文件根目录不能是符号链接");
  }
  if (!rootStat.isDirectory()) {
    throw new ScreenFileError(400, "not_a_directory", "屏幕文件根目录不是目录");
  }
  verifyRealParent(filesBase, screenRoot);
  return { filesBase, screenRoot, exists: true, stat: rootStat };
}

function ensureSafeSubdir(parentDir, name) {
  const dirPath = path.join(parentDir, name);
  let st = lstatOrNull(dirPath);
  if (!st) {
    fs.mkdirSync(dirPath, { mode: 0o700 });
    fs.chmodSync(dirPath, 0o700);
    st = fs.lstatSync(dirPath);
  }
  if (st.isSymbolicLink()) {
    throw new ScreenFileError(403, "symlink_forbidden", `禁止访问符号链接：${name}`);
  }
  if (!st.isDirectory()) {
    throw new ScreenFileError(400, "not_a_directory", `路径不是目录：${name}`);
  }
  verifyRealParent(parentDir, dirPath);
  return dirPath;
}

export function ensureScreenFilesDirs(dataDir, screenId) {
  const screenRoot = screenFilesRoot(dataDir, screenId);
  const filesBase = initFilesBaseDir(dataDir);
  let rootStat = lstatOrNull(screenRoot);
  if (!rootStat) {
    fs.mkdirSync(screenRoot, { mode: 0o700 });
    fs.chmodSync(screenRoot, 0o700);
    rootStat = fs.lstatSync(screenRoot);
  }
  if (rootStat.isSymbolicLink()) {
    throw new ScreenFileError(403, "symlink_forbidden", "屏幕文件根目录不能是符号链接");
  }
  if (!rootStat.isDirectory()) {
    throw new ScreenFileError(400, "not_a_directory", "屏幕文件根目录不是目录");
  }
  verifyRealParent(filesBase, screenRoot);
  const inboxDir = ensureSafeSubdir(screenRoot, "inbox");
  const downloadsDir = ensureSafeSubdir(screenRoot, "downloads");
  return { filesBase, screenRoot, inboxDir, downloadsDir };
}

function validateRelativePath(relPath, { allowEmpty = false, stripTrailingSlash = false } = {}) {
  if (relPath === undefined || relPath === null || relPath === "") {
    if (allowEmpty) return { normalized: "", segments: [] };
    throw new ScreenFileError(400, "bad_path", "缺少文件路径");
  }
  if (typeof relPath !== "string") {
    throw new ScreenFileError(400, "bad_path", "文件路径须为字符串");
  }
  if (relPath.includes("\0") || relPath.includes("\\") || CONTROL_CHAR_RE.test(relPath)) {
    throw new ScreenFileError(400, "bad_path", "文件路径包含非法字符");
  }
  if (relPath.startsWith("/")) {
    throw new ScreenFileError(400, "bad_path", "文件路径不能是绝对路径");
  }
  const normalized = stripTrailingSlash && relPath.endsWith("/") ? relPath.slice(0, -1) : relPath;
  if (normalized === "") {
    if (allowEmpty) return { normalized: "", segments: [] };
    throw new ScreenFileError(400, "bad_path", "文件路径不能为空");
  }
  if (Buffer.byteLength(normalized, "utf8") > MAX_PATH_BYTES) {
    throw new ScreenFileError(400, "bad_path", `文件路径不能超过 ${MAX_PATH_BYTES} 字节`);
  }
  const segments = normalized.split("/");
  if (segments.length > MAX_DEPTH) {
    throw new ScreenFileError(400, "bad_path", `目录深度不能超过 ${MAX_DEPTH} 层`);
  }
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new ScreenFileError(400, "bad_path", "文件路径包含非法路径段");
    }
    if (Buffer.byteLength(seg, "utf8") > MAX_SEGMENT_BYTES) {
      throw new ScreenFileError(400, "bad_path", `单段文件名不能超过 ${MAX_SEGMENT_BYTES} 字节`);
    }
  }
  return { normalized, segments };
}

/**
 * Unified safe path resolver for /data/files/<screenId>/<relPath>.
 * Validates screenId and relPath syntax, walks existing segments with lstatSync
 * to block symlinks at any level, and verifies realpath containment.
 */
export function resolveScreenFilePath(dataDir, screenId, relPath, options = {}) {
  const { allowEmpty = false, ensureRoot = false, stripTrailingSlash = false } = options;
  const screenRoot = screenFilesRoot(dataDir, screenId);
  const { normalized, segments } = validateRelativePath(relPath, { allowEmpty, stripTrailingSlash });

  let rootInfo;
  if (ensureRoot) {
    const ensured = ensureScreenFilesDirs(dataDir, screenId);
    rootInfo = { filesBase: ensured.filesBase, screenRoot: ensured.screenRoot, exists: true, stat: fs.lstatSync(ensured.screenRoot) };
  } else {
    rootInfo = validateScreenFilesDir(dataDir, screenId);
  }

  const targetPath = segments.length > 0 ? path.join(screenRoot, ...segments) : screenRoot;
  if (!rootInfo.exists) {
    return {
      filesBase: rootInfo.filesBase,
      screenRoot,
      targetPath,
      relPath: normalized,
      segments,
      exists: false,
      stat: null,
    };
  }

  if (segments.length === 0) {
    return {
      filesBase: rootInfo.filesBase,
      screenRoot,
      targetPath: screenRoot,
      relPath: "",
      segments: [],
      exists: true,
      stat: rootInfo.stat,
    };
  }

  let cur = screenRoot;
  for (let i = 0; i < segments.length; i++) {
    cur = path.join(cur, segments[i]);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (err?.code === "ENOENT") {
        return {
          filesBase: rootInfo.filesBase,
          screenRoot,
          targetPath,
          relPath: normalized,
          segments,
          exists: false,
          stat: null,
        };
      }
      if (err?.code === "ENOTDIR") {
        throw new ScreenFileError(400, "not_a_directory", "父路径不是目录");
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new ScreenFileError(403, "symlink_forbidden", "禁止访问符号链接");
    }
    if (i < segments.length - 1 && !st.isDirectory()) {
      throw new ScreenFileError(400, "not_a_directory", "父路径不是目录");
    }
    if (i === segments.length - 1) {
      verifyRealWithin(screenRoot, cur);
      return {
        filesBase: rootInfo.filesBase,
        screenRoot,
        targetPath: cur,
        relPath: normalized,
        segments,
        exists: true,
        stat: st,
      };
    }
  }

  return {
    filesBase: rootInfo.filesBase,
    screenRoot,
    targetPath,
    relPath: normalized,
    segments,
    exists: false,
    stat: null,
  };
}

function ensureParentDirsSafe(screenRoot, parentSegments) {
  let cur = screenRoot;
  for (const seg of parentSegments) {
    const next = path.join(cur, seg);
    let st = lstatOrNull(next);
    if (!st) {
      fs.mkdirSync(next, { mode: 0o700 });
      fs.chmodSync(next, 0o700);
      st = fs.lstatSync(next);
    }
    if (st.isSymbolicLink()) {
      throw new ScreenFileError(403, "symlink_forbidden", "父目录不能是符号链接");
    }
    if (!st.isDirectory()) {
      throw new ScreenFileError(400, "not_a_directory", "父路径不是目录");
    }
    verifyRealParent(cur, next);
    cur = next;
  }
  return cur;
}

export function computeScreenFilesUsage(screenRoot) {
  const rootStat = lstatOrNull(screenRoot);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return 0;
  let total = 0;
  const walk = (dir, depth) => {
    if (depth > MAX_DEPTH) return;
    let dirents;
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      if (d.isSymbolicLink() || TEMP_FILE_RE.test(d.name)) continue;
      const full = path.join(dir, d.name);
      const st = lstatOrNull(full);
      if (!st || st.isSymbolicLink()) continue;
      if (st.isFile()) total += st.size;
      else if (st.isDirectory()) walk(full, depth + 1);
    }
  };
  walk(screenRoot, 0);
  return total;
}

function validatePrefix(prefix) {
  if (!prefix) return "";
  if (typeof prefix !== "string") {
    throw new ScreenFileError(400, "bad_path", "prefix 须为字符串");
  }
  if (prefix.includes("\0") || prefix.includes("\\") || CONTROL_CHAR_RE.test(prefix) || prefix.startsWith("/")) {
    throw new ScreenFileError(400, "bad_path", "prefix 包含非法字符");
  }
  if (Buffer.byteLength(prefix, "utf8") > MAX_PATH_BYTES) {
    throw new ScreenFileError(400, "bad_path", `prefix 不能超过 ${MAX_PATH_BYTES} 字节`);
  }
  const parts = prefix.split("/");
  if (parts.some((seg) => seg === "." || seg === "..")) {
    throw new ScreenFileError(400, "bad_path", "prefix 包含非法路径段");
  }
  return prefix;
}

function buildEntry(screenRoot, relPath, st) {
  const name = path.posix.basename(relPath);
  const parent = path.posix.dirname(relPath);
  const dir = parent === "." ? "" : parent;
  const type = st.isDirectory() ? "dir" : "file";
  const iso = st.mtime.toISOString();
  const incomplete = type === "file" && INCOMPLETE_FILE_RE.test(name);
  return {
    path: relPath,
    desktopPath: path.join(screenRoot, ...relPath.split("/")),
    name,
    dir,
    type,
    size: type === "file" ? st.size : 0,
    modifiedAt: iso,
    mtime: iso,
    ...(incomplete ? { incomplete: true } : {}),
    _mtimeMs: st.mtimeMs,
  };
}

export function listScreenFiles(dataDir, screenId, { dir = "", prefix = "", recursive = false, limit = DEFAULT_LIST_LIMIT } = {}) {
  const cleanPrefix = validatePrefix(prefix);
  const resolved = resolveScreenFilePath(dataDir, screenId, dir, {
    allowEmpty: true,
    stripTrailingSlash: true,
  });

  if (resolved.exists && !resolved.stat.isDirectory()) {
    throw new ScreenFileError(400, "not_a_directory", "目标路径不是目录");
  }

  const totalBytes = computeScreenFilesUsage(resolved.screenRoot);
  if (!resolved.exists) {
    return {
      root: resolved.screenRoot,
      dir: resolved.relPath,
      entries: [],
      truncated: false,
      totalBytes,
    };
  }

  const collected = [];
  const readDirEntries = (absDir, relPrefix, depth, recurse) => {
    if (depth > MAX_DEPTH) return;
    let dirents;
    try {
      dirents = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      if (d.isSymbolicLink() || TEMP_FILE_RE.test(d.name)) continue;
      const full = path.join(absDir, d.name);
      const st = lstatOrNull(full);
      if (!st || st.isSymbolicLink()) continue;
      if (!st.isFile() && !st.isDirectory()) continue;
      const rel = relPrefix ? `${relPrefix}/${d.name}` : d.name;

      // At screen root (dir === ""), expand built-in inbox/ and downloads/ containers directly.
      if (depth === 0 && resolved.relPath === "" && st.isDirectory() && RESERVED_ROOT_DIRS.has(d.name)) {
        readDirEntries(full, rel, depth + 1, recurse);
        continue;
      }

      collected.push(buildEntry(resolved.screenRoot, rel, st));
      if (recurse && st.isDirectory()) {
        readDirEntries(full, rel, depth + 1, true);
      }
    }
  };

  readDirEntries(resolved.targetPath, resolved.relPath, resolved.segments.length, Boolean(recursive));

  const filtered = cleanPrefix
    ? collected.filter((entry) => {
        // Without a dir, prefix matches the entry path relative to the screen root.
        if (!resolved.relPath) return entry.path.startsWith(cleanPrefix);
        // With a dir, prefix matches the path relative to the dir. A prefix that
        // explicitly carries the dir path (e.g. dir=inbox, prefix=inbox/in) also
        // matches against the full path; matching the full path unconditionally
        // would let prefix=in hit every inbox/* entry.
        const relToDir = entry.path.slice(resolved.relPath.length + 1);
        if (relToDir.startsWith(cleanPrefix)) return true;
        return cleanPrefix.startsWith(`${resolved.relPath}/`) && entry.path.startsWith(cleanPrefix);
      })
    : collected;

  filtered.sort((a, b) => (b._mtimeMs - a._mtimeMs) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const truncated = filtered.length > limit;
  const entries = (truncated ? filtered.slice(0, limit) : filtered).map(({ _mtimeMs, ...rest }) => rest);
  return {
    root: resolved.screenRoot,
    dir: resolved.relPath,
    entries,
    truncated,
    totalBytes,
  };
}

function splitNameAndExt(filename) {
  if (filename.startsWith(".") && filename.indexOf(".", 1) === -1) {
    return { stem: filename, ext: "" };
  }
  const ext = path.posix.extname(filename);
  const stem = filename.slice(0, filename.length - ext.length);
  return { stem, ext };
}

function trimUtf8ToBytes(str, maxBytes) {
  let out = "";
  let used = 0;
  for (const ch of str) {
    const b = Buffer.byteLength(ch, "utf8");
    if (used + b > maxBytes) break;
    out += ch;
    used += b;
  }
  return out;
}

function pickRenamedTarget(parentDir, originalName) {
  const { stem, ext } = splitNameAndExt(originalName);

  // Assemble stem' + suffix + ext' so the name always fits one path segment
  // (<= MAX_SEGMENT_BYTES) and cuts only on UTF-8 character boundaries. When the
  // extension alone leaves no room for a stem (over-long extension), trim the
  // extension instead of forcing a 1-byte stem, otherwise the name would exceed
  // 255 bytes and rename would fail with ENAMETOOLONG on Linux.
  const buildCandidate = (suffix) => {
    let budget = MAX_SEGMENT_BYTES - Buffer.byteLength(suffix, "utf8");
    let extPart = ext;
    if (Buffer.byteLength(extPart, "utf8") > budget) {
      extPart = trimUtf8ToBytes(extPart, budget);
    }
    budget -= Buffer.byteLength(extPart, "utf8");
    const stemPart = Buffer.byteLength(stem, "utf8") > budget ? trimUtf8ToBytes(stem, budget) : stem;
    return `${stemPart}${suffix}${extPart}`;
  };

  for (let n = 2; n <= 10000; n++) {
    const candidateName = buildCandidate(`-${n}`);
    // Digits are hex, so a stem of ".hob-up" with ext ".tmp" would make every
    // numbered candidate look like an internal temp file (hidden from listings,
    // rejected on later uploads); skip those shapes.
    if (TEMP_FILE_RE.test(candidateName)) continue;
    const candidatePath = path.join(parentDir, candidateName);
    if (!lstatOrNull(candidatePath)) {
      return { name: candidateName, fullPath: candidatePath };
    }
  }
  // Random fallback. "r" is not a hex digit, so this shape can never match
  // TEMP_FILE_RE even when every numbered candidate would collide.
  const rand = crypto.randomBytes(4).toString("hex");
  const candidateName = buildCandidate(`-r${rand}`);
  return { name: candidateName, fullPath: path.join(parentDir, candidateName) };
}

export async function uploadScreenFile(dataDir, screenId, relPath, readable, { conflict = "rename", contentLength, limits }) {
  const effectiveLimits = limits ?? parseScreenFilesLimits();
  const screenRoot = screenFilesRoot(dataDir, screenId);
  const { normalized, segments } = validateRelativePath(relPath, { allowEmpty: false });
  if (segments.length === 1 && RESERVED_ROOT_DIRS.has(segments[0])) {
    throw new ScreenFileError(400, "bad_path", "不能直接向顶层目录名写入文件");
  }
  if (segments.some((seg) => TEMP_FILE_RE.test(seg))) {
    throw new ScreenFileError(400, "bad_path", "文件名与内部临时文件冲突");
  }

  // Validate existing path chain before any quota or write work (catches symlinks early)
  const initial = resolveScreenFilePath(dataDir, screenId, normalized, { allowEmpty: false });
  if (initial.exists) {
    if (conflict === "fail") {
      throw new ScreenFileError(409, "file_exists", `文件已存在：${normalized}`);
    }
    if (conflict === "overwrite") {
      if (initial.stat.isDirectory()) {
        throw new ScreenFileError(409, "is_directory", `目标路径是目录，不能覆盖：${normalized}`);
      }
      if (!initial.stat.isFile()) {
        throw new ScreenFileError(400, "not_a_file", "目标路径不是普通文件");
      }
    }
  }

  const parsedLength = contentLength !== undefined && contentLength !== null && contentLength !== "" ? Number(contentLength) : NaN;
  const hasLength = Number.isFinite(parsedLength) && parsedLength >= 0;
  if (hasLength && parsedLength > effectiveLimits.maxFileBytes) {
    throw new ScreenFileError(413, "file_too_large", `单个文件不能超过 ${effectiveLimits.maxFileBytes} 字节`);
  }

  const baseDiskBytes = computeScreenFilesUsage(screenRoot);
  const initialReplacedBytes = conflict === "overwrite" && initial.exists && initial.stat.isFile() ? initial.stat.size : 0;
  const currentInFlight = screenInFlightBytes.get(screenId) ?? 0;
  if (hasLength && baseDiskBytes - initialReplacedBytes + currentInFlight + parsedLength > effectiveLimits.maxScreenFilesBytes) {
    throw new ScreenFileError(507, "screen_storage_full", `屏幕文件区超出 ${effectiveLimits.maxScreenFilesBytes} 字节配额`);
  }

  const ensured = ensureScreenFilesDirs(dataDir, screenId);
  const parentSegments = segments.slice(0, -1);
  const leafName = segments[segments.length - 1];
  const parentDir = ensureParentDirsSafe(ensured.screenRoot, parentSegments);

  const tmpName = `.hob-up-${crypto.randomBytes(8).toString("hex")}.tmp`;
  const tmpPath = path.join(parentDir, tmpName);
  const openFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;

  let fh = null;
  let renamed = false;
  let writtenBytes = 0;
  const hash = crypto.createHash("sha256");

  try {
    fh = await fs.promises.open(tmpPath, openFlags, 0o600);
    const writeStream = fh.createWriteStream({ autoClose: true });
    fh = null; // owned by writeStream now

    const meter = new Transform({
      transform(chunk, _encoding, cb) {
        const len = chunk.length;
        writtenBytes += len;
        const nextInFlight = (screenInFlightBytes.get(screenId) ?? 0) + len;
        screenInFlightBytes.set(screenId, nextInFlight);

        if (writtenBytes > effectiveLimits.maxFileBytes) {
          cb(new ScreenFileError(413, "file_too_large", `单个文件不能超过 ${effectiveLimits.maxFileBytes} 字节`));
          return;
        }
        if (baseDiskBytes - initialReplacedBytes + nextInFlight > effectiveLimits.maxScreenFilesBytes) {
          cb(new ScreenFileError(507, "screen_storage_full", `屏幕文件区超出 ${effectiveLimits.maxScreenFilesBytes} 字节配额`));
          return;
        }
        hash.update(chunk);
        cb(null, chunk);
      },
    });

    await pipeline(readable, meter, writeStream);

    const result = await withScreenLock(screenId, () => {
      // Re-verify entire path chain before commit to prevent TOCTOU symlink swap
      const fresh = resolveScreenFilePath(dataDir, screenId, normalized, { allowEmpty: false });
      const freshDiskBytes = computeScreenFilesUsage(ensured.screenRoot);
      const freshReplacedBytes = conflict === "overwrite" && fresh.exists && fresh.stat.isFile() ? fresh.stat.size : 0;
      if (freshDiskBytes - freshReplacedBytes + writtenBytes > effectiveLimits.maxScreenFilesBytes) {
        throw new ScreenFileError(507, "screen_storage_full", `屏幕文件区超出 ${effectiveLimits.maxScreenFilesBytes} 字节配额`);
      }

      let finalRelPath = normalized;
      let finalTargetPath = fresh.targetPath;
      let finalName = leafName;

      if (fresh.exists) {
        if (conflict === "fail") {
          throw new ScreenFileError(409, "file_exists", `文件已存在：${normalized}`);
        }
        if (conflict === "overwrite") {
          if (fresh.stat.isDirectory()) {
            throw new ScreenFileError(409, "is_directory", `目标路径是目录，不能覆盖：${normalized}`);
          }
          if (!fresh.stat.isFile()) {
            throw new ScreenFileError(400, "not_a_file", "目标路径不是普通文件");
          }
        } else {
          const picked = pickRenamedTarget(parentDir, leafName);
          finalName = picked.name;
          finalTargetPath = picked.fullPath;
          finalRelPath = parentSegments.length > 0 ? `${parentSegments.join("/")}/${finalName}` : finalName;
        }
      }

      // Final symlink check on destination & temp file
      const tmpStat = lstatOrNull(tmpPath);
      if (!tmpStat || tmpStat.isSymbolicLink() || !tmpStat.isFile()) {
        throw new ScreenFileError(403, "symlink_forbidden", "临时文件异常");
      }
      const destStat = lstatOrNull(finalTargetPath);
      if (destStat && destStat.isSymbolicLink()) {
        throw new ScreenFileError(403, "symlink_forbidden", "禁止覆盖符号链接");
      }

      fs.renameSync(tmpPath, finalTargetPath);
      renamed = true;
      return {
        path: finalRelPath,
        desktopPath: finalTargetPath,
        name: finalName,
        size: writtenBytes,
        sha256: hash.digest("hex"),
      };
    });

    return result;
  } finally {
    if (writtenBytes > 0) {
      const rem = (screenInFlightBytes.get(screenId) ?? 0) - writtenBytes;
      if (rem <= 0) screenInFlightBytes.delete(screenId);
      else screenInFlightBytes.set(screenId, rem);
    }
    if (fh) {
      await fh.close().catch(() => {});
    }
    if (!renamed) {
      fs.rmSync(tmpPath, { force: true });
    }
  }
}

export function formatContentDisposition(filename) {
  const clean = String(filename).replace(CONTROL_CHAR_RE, "_");
  const asciiFallback = clean
    .replace(/[^\x20-\x7e]/g, "_")
    .replace(/["\\;]/g, "_")
    .trim() || "download";
  const encoded = encodeURIComponent(clean).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

function headerSafePath(desktopPath) {
  return /^[\x20-\x7e]+$/.test(desktopPath) ? desktopPath : encodeURI(desktopPath);
}

function contentTypeFor(filename) {
  const ext = path.posix.extname(filename).toLowerCase();
  return MIME_BY_EXT.get(ext) ?? "application/octet-stream";
}

export async function openScreenFileForDownload(dataDir, screenId, relPath) {
  const resolved = resolveScreenFilePath(dataDir, screenId, relPath, { allowEmpty: false });
  if (!resolved.exists) {
    throw new ScreenFileError(404, "not_found", `文件不存在：${resolved.relPath}`);
  }
  if (resolved.stat.isDirectory()) {
    throw new ScreenFileError(400, "is_directory", "不能下载目录");
  }
  if (!resolved.stat.isFile()) {
    throw new ScreenFileError(400, "not_a_file", "目标不是普通文件");
  }

  const openFlags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | (fs.constants.O_NONBLOCK ?? 0);
  let fh;
  try {
    fh = await fs.promises.open(resolved.targetPath, openFlags);
  } catch (err) {
    if (err?.code === "ELOOP") {
      throw new ScreenFileError(403, "symlink_forbidden", "禁止访问符号链接");
    }
    if (err?.code === "ENOENT") {
      throw new ScreenFileError(404, "not_found", `文件不存在：${resolved.relPath}`);
    }
    if (err?.code === "EISDIR") {
      throw new ScreenFileError(400, "is_directory", "不能下载目录");
    }
    throw err;
  }

  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      await fh.close().catch(() => {});
      throw new ScreenFileError(400, "not_a_file", "目标不是普通文件");
    }
    const name = path.posix.basename(resolved.relPath);
    return {
      fh,
      stat: st,
      name,
      relPath: resolved.relPath,
      desktopPath: resolved.targetPath,
      contentType: contentTypeFor(name),
      contentDisposition: formatContentDisposition(name),
      desktopPathHeader: headerSafePath(resolved.targetPath),
    };
  } catch (err) {
    await fh.close().catch(() => {});
    throw err;
  }
}

export function deleteScreenFile(dataDir, screenId, relPath) {
  const resolved = resolveScreenFilePath(dataDir, screenId, relPath, { allowEmpty: false });
  if (resolved.segments.length === 1 && RESERVED_ROOT_DIRS.has(resolved.segments[0])) {
    throw new ScreenFileError(400, "protected_path", `不能删除顶层目录 ${resolved.segments[0]}`);
  }
  if (!resolved.exists) {
    return { deleted: false };
  }
  if (resolved.stat.isDirectory()) {
    try {
      fs.rmdirSync(resolved.targetPath);
    } catch (err) {
      if (err?.code === "ENOTEMPTY" || err?.code === "EEXIST") {
        throw new ScreenFileError(409, "directory_not_empty", "目录非空，请先删除目录内文件");
      }
      if (err?.code === "ENOENT") return { deleted: false };
      throw err;
    }
    return { deleted: true };
  }
  if (!resolved.stat.isFile()) {
    throw new ScreenFileError(400, "not_a_file", "只能删除普通文件或空目录");
  }
  try {
    fs.unlinkSync(resolved.targetPath);
  } catch (err) {
    if (err?.code === "ENOENT") return { deleted: false };
    throw err;
  }
  return { deleted: true };
}

export function removeScreenFiles(dataDir, screenId) {
  const info = validateScreenFilesDir(dataDir, screenId);
  if (!info.exists) return false;
  fs.rmSync(info.screenRoot, { recursive: true, force: true });
  return true;
}

function maxTreeMtimeMs(rootDir) {
  const rootStat = lstatOrNull(rootDir);
  if (!rootStat || rootStat.isSymbolicLink()) return NaN;
  let maxMs = rootStat.mtimeMs;
  const walk = (dir, depth) => {
    if (depth > MAX_DEPTH) return;
    let dirents;
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      if (d.isSymbolicLink()) continue;
      const full = path.join(dir, d.name);
      const st = lstatOrNull(full);
      if (!st || st.isSymbolicLink()) continue;
      if (st.mtimeMs > maxMs) maxMs = st.mtimeMs;
      if (st.isDirectory()) walk(full, depth + 1);
    }
  };
  walk(rootDir, 0);
  return maxMs;
}

export function gcOrphanEphemeralFiles(dataDir, { orphanMs, now = Date.now(), skipIds = new Set() } = {}) {
  const filesBase = screenFilesBaseDir(dataDir);
  const baseStat = lstatOrNull(filesBase);
  if (!baseStat || baseStat.isSymbolicLink() || !baseStat.isDirectory()) return [];
  let entries;
  try {
    entries = fs.readdirSync(filesBase, { withFileTypes: true });
  } catch {
    return [];
  }
  const removed = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const id = entry.name;
    if (!id.startsWith("ep-") || !PROFILE_RE.test(id)) continue;
    if (skipIds.has(id)) continue;
    const screenRoot = path.join(filesBase, id);
    const latestMs = maxTreeMtimeMs(screenRoot);
    if (!Number.isFinite(latestMs) || now - latestMs < orphanMs) continue;
    try {
      if (removeScreenFiles(dataDir, id)) removed.push(id);
    } catch {
      // Skip symlinked or concurrently modified entries safely.
    }
  }
  return removed;
}

export function alignChromiumPreferences(userDir, screenFiles, { proxyEnabled = false } = {}) {
  const defaultDir = path.join(userDir, "Default");
  let dirStat = lstatOrNull(defaultDir);
  if (!dirStat) {
    fs.mkdirSync(defaultDir, { recursive: true, mode: 0o700 });
    dirStat = lstatOrNull(defaultDir);
  }
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    console.error(`desktopd: 跳过预写 Preferences（Default 目录异常：${defaultDir}）`);
    return { updated: false, reason: "bad_default_dir" };
  }
  const prefsFile = path.join(defaultDir, "Preferences");
  let existing = {};
  const fileStat = lstatOrNull(prefsFile);
  if (fileStat) {
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      console.error(`desktopd: 跳过预写 Preferences（文件是符号链接或非常规文件：${prefsFile}）`);
      return { updated: false, reason: "bad_prefs_file" };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(prefsFile, "utf8"));
      if (!isPlainObject(parsed)) {
        console.error(`desktopd: Preferences 不是 JSON 对象，跳过预写：${prefsFile}`);
        return { updated: false, reason: "corrupt_json" };
      }
      existing = parsed;
    } catch {
      console.error(`desktopd: Preferences JSON 损坏，跳过预写（将由 CDP 对齐）：${prefsFile}`);
      return { updated: false, reason: "corrupt_json" };
    }
  }

  const merged = {
    ...existing,
    download: {
      ...(isPlainObject(existing.download) ? existing.download : {}),
      default_directory: screenFiles.downloadsDir,
      prompt_for_download: false,
      directory_upgrade: true,
    },
    savefile: {
      ...(isPlainObject(existing.savefile) ? existing.savefile : {}),
      default_directory: screenFiles.downloadsDir,
    },
    selectfile: {
      ...(isPlainObject(existing.selectfile) ? existing.selectfile : {}),
      last_directory: screenFiles.inboxDir,
    },
  };
  if (proxyEnabled) {
    merged.dns_prefetching = {
      ...(isPlainObject(existing.dns_prefetching) ? existing.dns_prefetching : {}),
      enabled: false,
    };
    merged.net = {
      ...(isPlainObject(existing.net) ? existing.net : {}),
      network_prediction_options: 2,
    };
  } else {
    if (isPlainObject(existing.dns_prefetching)) {
      const nextDns = { ...existing.dns_prefetching };
      delete nextDns.enabled;
      if (Object.keys(nextDns).length > 0) merged.dns_prefetching = nextDns;
      else delete merged.dns_prefetching;
    }
    if (isPlainObject(existing.net)) {
      const nextNet = { ...existing.net };
      delete nextNet.network_prediction_options;
      if (Object.keys(nextNet).length > 0) merged.net = nextNet;
      else delete merged.net;
    }
  }

  const tmp = `${prefsFile}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, JSON.stringify(merged, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, prefsFile);
  return { updated: true, prefsFile };
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function parseConflictParam(searchParams) {
  const conflictParam = searchParams.get("conflict");
  const overwriteParam = searchParams.get("overwrite");
  if (conflictParam !== null && conflictParam !== "") {
    if (conflictParam === "rename" || conflictParam === "overwrite" || conflictParam === "fail") {
      return conflictParam;
    }
    throw new ScreenFileError(400, "bad_request", "conflict 参数仅支持 rename、overwrite 或 fail");
  }
  if (overwriteParam !== null && overwriteParam !== "") {
    if (overwriteParam === "1" || overwriteParam === "true") return "overwrite";
    if (overwriteParam === "0" || overwriteParam === "false") return "rename";
    throw new ScreenFileError(400, "bad_request", "overwrite 参数仅支持 true/false/1/0");
  }
  return "rename";
}

function parseListLimit(raw) {
  if (raw === null || raw === "") return DEFAULT_LIST_LIMIT;
  if (!/^\d+$/.test(raw)) throw new ScreenFileError(400, "bad_request", "limit 须为正整数");
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) throw new ScreenFileError(400, "bad_request", "limit 须为正整数");
  return Math.min(MAX_LIST_LIMIT, n);
}

function parseBooleanQuery(raw) {
  if (raw === null || raw === "") return false;
  if (raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  throw new ScreenFileError(400, "bad_request", "布尔参数仅支持 true/false/1/0");
}

export async function handleScreenFilesRequest(req, res, { screenId, isContent, searchParams, dataDir, limits }) {
  try {
    if (!isContent) {
      if (req.method !== "GET") {
        return sendJson(res, 404, { error: { code: "not_found", message: `没有这个接口：${req.method} /api/screens/${screenId}/files` } });
      }
      const dir = searchParams.get("dir") ?? "";
      const prefix = searchParams.get("prefix") ?? "";
      const recursive = parseBooleanQuery(searchParams.get("recursive"));
      const limit = parseListLimit(searchParams.get("limit"));
      const result = listScreenFiles(dataDir, screenId, { dir, prefix, recursive, limit });
      return sendJson(res, 200, result);
    }

    const relPath = searchParams.get("path");
    if (req.method === "PUT") {
      const conflict = parseConflictParam(searchParams);
      const uploaded = await uploadScreenFile(dataDir, screenId, relPath, req, {
        conflict,
        contentLength: req.headers["content-length"],
        limits,
      });
      return sendJson(res, 201, uploaded);
    }

    if (req.method === "GET") {
      const opened = await openScreenFileForDownload(dataDir, screenId, relPath);
      const stream = opened.fh.createReadStream({ autoClose: true });
      try {
        res.writeHead(200, {
          "content-type": opened.contentType,
          "content-length": String(opened.stat.size),
          "content-disposition": opened.contentDisposition,
          "x-content-type-options": "nosniff",
          "x-desktop-path": opened.desktopPathHeader,
        });
        await pipeline(stream, res);
      } catch (err) {
        stream.destroy();
        await opened.fh.close().catch(() => {});
        if (!res.headersSent) throw err;
        res.destroy();
      }
      return;
    }

    if (req.method === "DELETE") {
      const deleted = deleteScreenFile(dataDir, screenId, relPath);
      return sendJson(res, 200, deleted);
    }

    return sendJson(res, 404, { error: { code: "not_found", message: `没有这个接口：${req.method} /api/screens/${screenId}/files/content` } });
  } catch (err) {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const closeHeader = req.method === "PUT" && !req.readableEnded ? { connection: "close" } : {};
    if (err instanceof ScreenFileError) {
      return sendJson(res, err.status, { error: { code: err.code, message: err.message } }, closeHeader);
    }
    console.error("desktopd: screen-files:", err);
    return sendJson(res, 500, { error: { code: "internal", message: String(err?.message || err) } }, closeHeader);
  }
}
