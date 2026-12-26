import { constants, existsSync, lstatSync, realpathSync, type Stats } from "node:fs";
import { open, readlink, type FileHandle } from "node:fs/promises";
import { basename, isAbsolute, posix, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import type { DesktopScreenMeta } from "../../shared/types.ts";
import { DesktopScreenError, SCREEN_ID_RE, type DesktopFileLimits } from "./desktop-screens.ts";
import { checkSensitivePath } from "./files.ts";
import type { HobRuntime } from "./runtime.ts";
import { resolveUserToolsDir } from "./user-tools.ts";
import { inContainers, realInside } from "./sandbox/workspace.ts";

export const DESKTOP_FILES_CAPABILITY = "screen-files";
export const UPGRADE_DESKTOP_FILES_ERROR = "当前云桌面镜像版本不支持桌面文件传输，请升级 hob-desktop 镜像。";
export const DEFAULT_MAX_FILE_BYTES = 100 * 1024 * 1024; // 100 MiB
export const DEFAULT_MAX_SCREEN_FILES_BYTES = 1024 * 1024 * 1024; // 1 GiB
export const MULTIPART_MIN_OVERHEAD_BYTES = 16 * 1024; // 16 KiB
export const MULTIPART_MAX_OVERHEAD_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MULTIPART_HARD_MAX_BYTES = DEFAULT_MAX_FILE_BYTES + MULTIPART_MAX_OVERHEAD_BYTES; // 102 MiB
export const FILE_TRANSFER_TIMEOUT_MS = 5 * 60_000;
export const FILE_META_TIMEOUT_MS = 15_000;

const MAX_PATH_BYTES = 1024;
const MAX_SEGMENT_BYTES = 255;
const MAX_DEPTH = 16;
const RESERVED_ROOT_DIRS = new Set(["inbox", "downloads"]);
const TEMP_FILE_RE = /^\.hob-up-[0-9a-f]+\.tmp$/i;
const INCOMPLETE_DOWNLOAD_RE = /\.(?:crdownload|part|tmp)$/i;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DESKTOP_FILES_ABS_RE = /^\/data\/files\/([^/]+)(?:\/(.*))?$/;

type StreamingRequestInit = RequestInit & { duplex?: "half" };

export type DesktopFileConflictMode = "rename" | "overwrite" | "fail";

export interface DesktopFileEntry {
  path: string;
  desktopPath: string;
  name: string;
  dir: string;
  type: "file" | "dir";
  size: number;
  modifiedAt: string;
  mtime?: string;
  incomplete?: boolean;
}

export interface DesktopFileListResult {
  root: string;
  dir: string;
  entries: DesktopFileEntry[];
  truncated: boolean;
  totalBytes: number;
}

export interface DesktopFileUploadResult {
  path: string;
  desktopPath: string;
  name: string;
  size: number;
  sha256: string;
}

export interface DesktopFileDeleteResult {
  deleted: boolean;
}

export interface DesktopFileDownloadHandle {
  response: Response;
  relPath: string;
  filename: string;
  desktopPath: string;
  desktopPathHeader: string;
  contentType: string;
  contentDisposition: string;
  contentLength?: string;
}

export interface ListScreenFilesOptions {
  dir?: string;
  prefix?: string;
  recursive?: boolean;
  limit?: number;
  signal?: AbortSignal;
}

export interface UploadStreamOptions {
  conflict?: DesktopFileConflictMode;
  contentLength?: number;
  contentType?: string;
  signal?: AbortSignal;
}

export interface PushFileOptions {
  cwd?: string;
  overwrite?: boolean;
  conflict?: DesktopFileConflictMode;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

export interface DeleteScreenFileOptions {
  signal?: AbortSignal;
}

export interface DownloadStreamOptions {
  signal?: AbortSignal;
}

function boundedSignal(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function lstatOrNull(target: string): Stats | null {
  try {
    return lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  }
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return !rel || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function splitNameAndExt(filename: string): { stem: string; ext: string } {
  if (filename.startsWith(".") && filename.indexOf(".", 1) === -1) {
    return { stem: filename, ext: "" };
  }
  const ext = posix.extname(filename);
  const stem = filename.slice(0, filename.length - ext.length);
  return { stem, ext };
}

function trimUtf8ToBytes(str: string, maxBytes: number): string {
  let out = "";
  let used = 0;
  for (const ch of str) {
    const bytes = Buffer.byteLength(ch, "utf8");
    if (used + bytes > maxBytes) break;
    out += ch;
    used += bytes;
  }
  return out;
}

/**
 * 计算单次 multipart/form-data 请求的内存读取预算上限：
 * 按单文件上限加少量表单开销并设硬总量封顶，不拿整屏磁盘配额（如 1 GiB）当作内存预算。
 */
export function multipartRequestLimitBytes(limits: DesktopFileLimits): number {
  const base = Math.max(0, Math.min(limits.maxFileBytes, limits.maxScreenFilesBytes));
  const overhead = Math.min(
    MULTIPART_MAX_OVERHEAD_BYTES,
    Math.max(MULTIPART_MIN_OVERHEAD_BYTES, Math.floor(base * 0.05)),
  );
  return Math.min(MULTIPART_HARD_MAX_BYTES, base + overhead);
}

function trimUtf8Filename(filename: string, maxBytes: number): string {
  if (Buffer.byteLength(filename, "utf8") <= maxBytes) return filename;
  const { stem, ext } = splitNameAndExt(filename);
  const extBytes = Buffer.byteLength(ext, "utf8");
  if (extBytes > 0 && extBytes < maxBytes) {
    const safeStem = trimUtf8ToBytes(stem, maxBytes - extBytes);
    if (safeStem) {
      const candidate = `${safeStem}${ext}`;
      if (candidate !== "." && candidate !== "..") return candidate;
    }
  }
  const trimmed = trimUtf8ToBytes(filename, maxBytes);
  if (trimmed && trimmed !== "." && trimmed !== "..") return trimmed;
  return "file";
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.floor(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${units[unit]}`;
}

export function isIncompleteDownloadName(name: string): boolean {
  return INCOMPLETE_DOWNLOAD_RE.test(name);
}

/**
 * 强制生成 attachment 下载头，并对 ASCII fallback 与 RFC 5987 UTF-8 文件名做安全编码。
 */
export function formatContentDisposition(filename: string): string {
  const clean = String(filename || "download").replace(CONTROL_CHAR_RE, "_");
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

/** 清理浏览器上传的文件名：去除目录前缀、控制字符与非法/保留名。 */
export function sanitizeUploadFilename(raw: string | undefined): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  const leaf = trimmed.split(/[/\\]/).filter(Boolean).pop() ?? "";
  const cleaned = leaf.replace(CONTROL_CHAR_RE, "_").trim();
  if (!cleaned || cleaned === "." || cleaned === ".." || TEMP_FILE_RE.test(cleaned)) {
    return "file";
  }
  const bounded = trimUtf8Filename(cleaned, MAX_SEGMENT_BYTES);
  if (!bounded || bounded === "." || bounded === ".." || TEMP_FILE_RE.test(bounded)) {
    return "file";
  }
  return bounded;
}

function sanitizeHeaderValue(value: string | null | undefined, fallback: string): string {
  if (!value) return fallback;
  const cleaned = value.replace(/[\r\n\0]+/g, " ").trim();
  return cleaned || fallback;
}

function decodeDesktopPathHeader(value: string | null, fallback: string): string {
  if (!value) return fallback;
  const cleaned = value.replace(/[\r\n\0]+/g, "").trim();
  if (!cleaned) return fallback;
  try {
    return decodeURI(cleaned);
  } catch {
    return cleaned;
  }
}

export interface NormalizeDesktopRelPathOptions {
  allowEmpty?: boolean;
  stripTrailingSlash?: boolean;
  rejectTrailingSlash?: boolean;
  defaultFilename?: string;
}

/**
 * 校验并归一化桌面屏幕内路径：
 * - 自动剥离当前屏幕绝对路径前缀 `/data/files/<screenId>/`；
 * - 拒绝指向其他屏幕的绝对路径 `/data/files/<other>/...`；
 * - 拒绝容器内其他绝对路径（如 `/etc/passwd`、`/data/token`）及 `..` / `.` / `\` / 控制字符。
 */
export function normalizeDesktopRelPath(
  screenId: string,
  rawPath: string | undefined,
  options: NormalizeDesktopRelPathOptions = {},
): string {
  if (!SCREEN_ID_RE.test(screenId)) {
    throw new DesktopScreenError(400, "invalid_screen_id", "屏幕 id 无效。");
  }
  let input = rawPath === undefined || rawPath === null ? "" : String(rawPath);
  if (input.includes("\0") || input.includes("\\") || CONTROL_CHAR_RE.test(input)) {
    throw new DesktopScreenError(400, "invalid_path", "桌面文件路径包含非法字符。");
  }
  input = input.trim();

  if (input.startsWith("/")) {
    const match = DESKTOP_FILES_ABS_RE.exec(input);
    if (!match) {
      throw new DesktopScreenError(
        400,
        "invalid_path",
        `桌面路径必须位于当前屏幕文件区（/data/files/${screenId}/）或使用相对路径，不允许访问其他绝对路径。`,
      );
    }
    const targetScreen = match[1]!;
    if (targetScreen !== screenId) {
      throw new DesktopScreenError(
        403,
        "cross_screen_path",
        `不允许跨屏幕访问文件：目标属于屏幕 ${targetScreen}，当前屏幕为 ${screenId}。`,
      );
    }
    input = match[2] ?? "";
  }

  if (options.defaultFilename) {
    if (!input) {
      input = `inbox/${options.defaultFilename}`;
    } else if (input.endsWith("/")) {
      input = `${input}${options.defaultFilename}`;
    } else if (RESERVED_ROOT_DIRS.has(input)) {
      input = `${input}/${options.defaultFilename}`;
    }
  }

  if (!input) {
    if (options.allowEmpty) return "";
    throw new DesktopScreenError(400, "invalid_path", "缺少云桌面文件路径。");
  }

  if (input.endsWith("/")) {
    if (options.rejectTrailingSlash) {
      throw new DesktopScreenError(400, "invalid_path", "请指定具体文件路径，不能以目录斜杠结尾。");
    }
    if (options.stripTrailingSlash) {
      input = input.slice(0, -1);
      if (!input) {
        if (options.allowEmpty) return "";
        throw new DesktopScreenError(400, "invalid_path", "缺少云桌面文件路径。");
      }
    }
  }

  if (Buffer.byteLength(input, "utf8") > MAX_PATH_BYTES) {
    throw new DesktopScreenError(400, "invalid_path", `桌面文件路径不能超过 ${MAX_PATH_BYTES} 字节。`);
  }

  const segments = input.split("/");
  if (segments.length > MAX_DEPTH) {
    throw new DesktopScreenError(400, "invalid_path", `目录深度不能超过 ${MAX_DEPTH} 层。`);
  }
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new DesktopScreenError(400, "invalid_path", "桌面文件路径包含非法路径段。");
    }
    if (Buffer.byteLength(seg, "utf8") > MAX_SEGMENT_BYTES) {
      throw new DesktopScreenError(400, "invalid_path", `单段文件名不能超过 ${MAX_SEGMENT_BYTES} 字节。`);
    }
    if (TEMP_FILE_RE.test(seg)) {
      throw new DesktopScreenError(400, "invalid_path", "文件名与内部临时文件冲突。");
    }
  }
  return input;
}

function validatePrefix(prefix: string | undefined): string {
  if (!prefix) return "";
  if (prefix.includes("\0") || prefix.includes("\\") || CONTROL_CHAR_RE.test(prefix) || prefix.startsWith("/")) {
    throw new DesktopScreenError(400, "invalid_path", "prefix 包含非法字符。");
  }
  if (Buffer.byteLength(prefix, "utf8") > MAX_PATH_BYTES) {
    throw new DesktopScreenError(400, "invalid_path", `prefix 不能超过 ${MAX_PATH_BYTES} 字节。`);
  }
  if (prefix.split("/").some((seg) => seg === "." || seg === "..")) {
    throw new DesktopScreenError(400, "invalid_path", "prefix 包含非法路径段。");
  }
  return prefix;
}

function checkPushLocalPath(runtime: HobRuntime, candidatePath: string, env: NodeJS.ProcessEnv = process.env): void {
  const sensitive = checkSensitivePath(candidatePath, runtime.home);
  if (sensitive) {
    throw new DesktopScreenError(403, "sensitive_path", `安全限制：不允许将敏感文件上传到云桌面（${candidatePath}）。`);
  }
  let userToolsDir: string | undefined;
  try {
    userToolsDir = resolveUserToolsDir(runtime.home, env);
  } catch {
    userToolsDir = undefined;
  }
  if (userToolsDir) {
    const resolvedTarget = resolve(candidatePath);
    const resolvedTools = resolve(userToolsDir);
    const realTools = existsSync(resolvedTools) ? realpathSync(resolvedTools) : resolvedTools;
    const candidates = [resolvedTarget];
    try {
      const realTarget = realpathSync(resolvedTarget);
      if (realTarget !== resolvedTarget) candidates.push(realTarget);
    } catch {
      // 目标尚不存在时仍检查原路径
    }
    for (const item of candidates) {
      if (isInside(resolvedTools, item) || isInside(realTools, item)) {
        throw new DesktopScreenError(403, "sensitive_path", `安全限制：不允许将敏感文件上传到云桌面（${candidatePath}）。`);
      }
    }
  }
}

/**
 * 校验目标屏幕存活且远端 desktopd 具备 `screen-files` 能力；
 * 能力尚未加载时主动探测一次 `/api/health`，旧镜像诚实报错提示升级，绝不静默失败。
 */
export async function ensureScreenFilesReady(
  runtime: HobRuntime,
  screenId: string,
  signal?: AbortSignal,
): Promise<{ meta: DesktopScreenMeta; limits: DesktopFileLimits }> {
  if (!SCREEN_ID_RE.test(screenId)) {
    throw new DesktopScreenError(400, "invalid_screen_id", "屏幕 id 无效。");
  }
  const meta = runtime.desktopScreens.resolve(screenId);
  if (!meta) {
    throw new DesktopScreenError(404, "screen_not_found", "屏幕不存在或已销毁。");
  }
  // 校验云桌面已启用且配置完整
  runtime.desktop.connection();

  if (runtime.desktopScreens.capabilities() === undefined) {
    await runtime.desktopScreens.refreshHealth(boundedSignal(signal, FILE_META_TIMEOUT_MS));
  }
  if (!runtime.desktopScreens.hasCapability(DESKTOP_FILES_CAPABILITY)) {
    throw new DesktopScreenError(409, "desktop_upgrade_required", UPGRADE_DESKTOP_FILES_ERROR);
  }
  const limits = runtime.desktopScreens.fileLimits() ?? {
    maxFileBytes: DEFAULT_MAX_FILE_BYTES,
    maxScreenFilesBytes: DEFAULT_MAX_SCREEN_FILES_BYTES,
  };
  return { meta, limits };
}

/** 列出指定屏幕文件区内容（不拉起 X/Chrome）。 */
export async function listScreenFiles(
  runtime: HobRuntime,
  screenId: string,
  options: ListScreenFilesOptions = {},
): Promise<DesktopFileListResult> {
  await ensureScreenFilesReady(runtime, screenId, options.signal);
  const dir = options.dir ? normalizeDesktopRelPath(screenId, options.dir, { allowEmpty: true, stripTrailingSlash: true }) : "";
  const prefix = validatePrefix(options.prefix);
  const query = new URLSearchParams();
  if (dir) query.set("dir", dir);
  if (prefix) query.set("prefix", prefix);
  if (options.recursive) query.set("recursive", "1");
  if (options.limit !== undefined) {
    if (!Number.isSafeInteger(options.limit) || options.limit < 1) {
      throw new DesktopScreenError(400, "invalid_limit", "limit 须为正整数。");
    }
    query.set("limit", String(options.limit));
  }
  const qs = query.toString();
  const urlPath = `/api/screens/${encodeURIComponent(screenId)}/files${qs ? `?${qs}` : ""}`;
  const response = await runtime.desktop.request(urlPath, {
    signal: boundedSignal(options.signal, FILE_META_TIMEOUT_MS),
  });
  return await response.json() as DesktopFileListResult;
}

/** 将字节流流式上传到指定屏幕文件区（供本机 push 与前端代理上传共用）。 */
export async function uploadScreenFileStream(
  runtime: HobRuntime,
  screenId: string,
  destRelPath: string,
  body: ReadableStream<Uint8Array> | Uint8Array | null,
  options: UploadStreamOptions = {},
): Promise<DesktopFileUploadResult> {
  const { limits } = await ensureScreenFilesReady(runtime, screenId, options.signal);
  const relPath = normalizeDesktopRelPath(screenId, destRelPath, { allowEmpty: false, rejectTrailingSlash: true });
  if (RESERVED_ROOT_DIRS.has(relPath)) {
    throw new DesktopScreenError(400, "invalid_path", "不能直接向顶层目录名写入文件。");
  }
  const conflict: DesktopFileConflictMode = options.conflict ?? "rename";
  if (conflict !== "rename" && conflict !== "overwrite" && conflict !== "fail") {
    throw new DesktopScreenError(400, "invalid_conflict", "conflict 参数仅支持 rename、overwrite 或 fail。");
  }

  const knownLength = options.contentLength !== undefined && Number.isFinite(options.contentLength) && options.contentLength >= 0
    ? Math.floor(options.contentLength)
    : undefined;
  if (knownLength !== undefined && knownLength > limits.maxFileBytes) {
    if (body && !(body instanceof Uint8Array)) {
      await body.cancel().catch(() => {});
    }
    throw new DesktopScreenError(
      413,
      "file_too_large",
      `上传文件过大（${formatBytes(knownLength)}），超过云桌面单文件上限（${formatBytes(limits.maxFileBytes)}）。`,
    );
  }
  if (body instanceof Uint8Array && body.byteLength > limits.maxFileBytes) {
    throw new DesktopScreenError(
      413,
      "file_too_large",
      `上传文件过大（${formatBytes(body.byteLength)}），超过云桌面单文件上限（${formatBytes(limits.maxFileBytes)}）。`,
    );
  }

  const query = new URLSearchParams({ path: relPath, conflict });
  const urlPath = `/api/screens/${encodeURIComponent(screenId)}/files/content?${query.toString()}`;
  const headers: Record<string, string> = {
    "content-type": sanitizeHeaderValue(options.contentType, "application/octet-stream"),
  };

  let requestBody: BodyInit;
  let limitError: DesktopScreenError | undefined;
  let duplex = false;

  if (body === null || knownLength === 0) {
    if (body && !(body instanceof Uint8Array)) {
      await body.cancel().catch(() => {});
    }
    requestBody = new Uint8Array(0);
  } else if (body instanceof Uint8Array) {
    requestBody = body as unknown as BodyInit;
  } else {
    if (knownLength !== undefined) {
      headers["content-length"] = String(knownLength);
    }
    let streamedBytes = 0;
    const maxFileBytes = limits.maxFileBytes;
    const limited = body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        streamedBytes += chunk.byteLength;
        if (streamedBytes > maxFileBytes) {
          limitError = new DesktopScreenError(
            413,
            "file_too_large",
            `上传文件超过云桌面单文件上限（${formatBytes(maxFileBytes)}）。`,
          );
          controller.error(limitError);
          return;
        }
        controller.enqueue(chunk);
      },
    }));
    requestBody = limited as unknown as BodyInit;
    duplex = true;
  }

  const init: StreamingRequestInit = {
    method: "PUT",
    headers,
    body: requestBody,
    signal: boundedSignal(options.signal, FILE_TRANSFER_TIMEOUT_MS),
    ...(duplex ? { duplex: "half" } : {}),
  };

  let response: Response;
  try {
    response = await runtime.desktop.request(urlPath, init);
  } catch (error) {
    if (limitError) throw limitError;
    throw error;
  }
  return await response.json() as DesktopFileUploadResult;
}

/**
 * 将 Hob 本机文件安全流式上传到指定屏幕：
 * - 先经 files.ts 的敏感路径校验拦截 secrets.json、.env、私钥、/data/local 等；
 * - 仅允许常规文件（拒绝目录/特殊文件与敏感软链目标）；
 * - 核对单文件大小上限后流式 PUT 到 desktopd。
 */
export async function pushFileToScreen(
  runtime: HobRuntime,
  screenId: string,
  localPath: string,
  destRelPath?: string,
  options: PushFileOptions = {},
): Promise<DesktopFileUploadResult> {
  const { limits } = await ensureScreenFilesReady(runtime, screenId, options.signal);
  if (typeof localPath !== "string" || !localPath.trim() || localPath.includes("\0")) {
    throw new DesktopScreenError(400, "invalid_path", "缺少有效的本地文件路径 local_path。");
  }
  const resolvedLocal = resolve(options.cwd ?? process.cwd(), localPath.trim());
  checkPushLocalPath(runtime, resolvedLocal, options.env);

  let realLocal: string;
  try {
    realLocal = realInside(runtime.home, resolvedLocal);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      throw new DesktopScreenError(404, "local_not_found", `本地文件不存在：${resolvedLocal}`);
    }
    if (code === "EACCES") {
      throw new DesktopScreenError(403, "local_forbidden", `没有权限读取本地文件：${resolvedLocal}`);
    }
    throw error;
  }
  checkPushLocalPath(runtime, realLocal, options.env);

  const preStat = lstatOrNull(realLocal);
  if (!preStat) {
    throw new DesktopScreenError(404, "local_not_found", `本地文件不存在：${resolvedLocal}`);
  }
  if (!preStat.isFile()) {
    throw new DesktopScreenError(400, "not_a_file", `只能上传普通文件，不能上传目录或特殊文件：${resolvedLocal}`);
  }

  const openFlags = constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0);
  let fh: FileHandle | undefined;
  let readStream: Readable | undefined;
  try {
    fh = await open(realLocal, openFlags);
    const stat = await fh.stat();
    if (inContainers() && await readlink(`/proc/self/fd/${fh.fd}`) !== realLocal) throw new DesktopScreenError(409, "changed", "文件刚刚被换掉了，再试一次。");
    if (!stat.isFile()) {
      throw new DesktopScreenError(400, "not_a_file", `只能上传普通文件，不能上传目录或特殊文件：${resolvedLocal}`);
    }
    if (stat.size > limits.maxFileBytes) {
      throw new DesktopScreenError(
        413,
        "file_too_large",
        `本地文件过大（${formatBytes(stat.size)}），超过云桌面单文件上限（${formatBytes(limits.maxFileBytes)}）。`,
      );
    }

    const defaultFilename = sanitizeUploadFilename(basename(resolvedLocal));
    const relPath = normalizeDesktopRelPath(screenId, destRelPath, {
      allowEmpty: false,
      rejectTrailingSlash: false,
      defaultFilename,
    });
    const conflict: DesktopFileConflictMode = options.conflict ?? (options.overwrite ? "overwrite" : "rename");

    if (stat.size === 0) {
      return await uploadScreenFileStream(runtime, screenId, relPath, new Uint8Array(0), {
        conflict,
        contentLength: 0,
        contentType: "application/octet-stream",
        signal: options.signal,
      });
    }

    readStream = fh.createReadStream({ autoClose: true });
    const webStream = Readable.toWeb(readStream) as unknown as ReadableStream<Uint8Array>;
    return await uploadScreenFileStream(runtime, screenId, relPath, webStream, {
      conflict,
      contentLength: stat.size,
      contentType: "application/octet-stream",
      signal: options.signal,
    });
  } finally {
    readStream?.destroy();
    await fh?.close().catch(() => {});
  }
}

/** 打开云桌面文件流式下载响应（供本机 pull 与前端 HTTP 下载代理共用）。 */
export async function openScreenFileDownload(
  runtime: HobRuntime,
  screenId: string,
  desktopRelPath: string,
  options: DownloadStreamOptions = {},
): Promise<DesktopFileDownloadHandle> {
  await ensureScreenFilesReady(runtime, screenId, options.signal);
  const relPath = normalizeDesktopRelPath(screenId, desktopRelPath, {
    allowEmpty: false,
    rejectTrailingSlash: true,
  });
  if (RESERVED_ROOT_DIRS.has(relPath)) {
    throw new DesktopScreenError(400, "is_directory", "不能下载目录，请指定具体文件路径。");
  }
  const query = new URLSearchParams({ path: relPath });
  const urlPath = `/api/screens/${encodeURIComponent(screenId)}/files/content?${query.toString()}`;
  const response = await runtime.desktop.request(urlPath, {
    signal: boundedSignal(options.signal, FILE_TRANSFER_TIMEOUT_MS),
    passThrough: true,
  });
  const filename = posix.basename(relPath);
  const fallbackDesktopPath = `/data/files/${screenId}/${relPath}`;
  const rawDesktopPathHeader = response.headers.get("x-desktop-path");
  const desktopPath = decodeDesktopPathHeader(rawDesktopPathHeader, fallbackDesktopPath);
  const desktopPathHeader = sanitizeHeaderValue(
    rawDesktopPathHeader,
    /^[\x20-\x7e]+$/.test(fallbackDesktopPath) ? fallbackDesktopPath : encodeURI(fallbackDesktopPath),
  );
  const rawLen = response.headers.get("content-length")?.trim();
  const contentLength = rawLen && /^\d+$/.test(rawLen) ? rawLen : undefined;
  return {
    response,
    relPath,
    filename,
    desktopPath,
    desktopPathHeader,
    contentType: sanitizeHeaderValue(response.headers.get("content-type"), "application/octet-stream"),
    contentDisposition: formatContentDisposition(filename),
    ...(contentLength ? { contentLength } : {}),
  };
}

/** 删除指定屏幕文件区内的文件或空子目录（禁止删除顶层 inbox/downloads）。 */
export async function deleteScreenFile(
  runtime: HobRuntime,
  screenId: string,
  desktopRelPath: string,
  options: DeleteScreenFileOptions = {},
): Promise<DesktopFileDeleteResult> {
  await ensureScreenFilesReady(runtime, screenId, options.signal);
  const relPath = normalizeDesktopRelPath(screenId, desktopRelPath, {
    allowEmpty: false,
    stripTrailingSlash: true,
  });
  if (RESERVED_ROOT_DIRS.has(relPath)) {
    throw new DesktopScreenError(400, "protected_path", `不能删除顶层目录 ${relPath}。`);
  }
  const query = new URLSearchParams({ path: relPath });
  const urlPath = `/api/screens/${encodeURIComponent(screenId)}/files/content?${query.toString()}`;
  const response = await runtime.desktop.request(urlPath, {
    method: "DELETE",
    signal: boundedSignal(options.signal, FILE_META_TIMEOUT_MS),
  });
  return await response.json() as DesktopFileDeleteResult;
}
