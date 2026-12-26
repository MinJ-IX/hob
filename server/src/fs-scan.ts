// 数据目录扫描工具：统一区分真实目录/文件、指向目录/文件的合法符号链接、悬空/环状符号链接与系统元数据文件。
import { existsSync, lstatSync, readdirSync, statSync, statfsSync, type Dirent } from "node:fs";
import { dirname, join, resolve } from "node:path";

const OS_METADATA_FILES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);

/** macOS / Windows 常见的目录元数据垃圾文件（.DS_Store、Thumbs.db、desktop.ini、AppleDouble ._*）。 */
export function isOsMetadataFile(name: string): boolean {
  return name.startsWith("._") || OS_METADATA_FILES.has(name.toLowerCase());
}

/** 路径是否为可访问的目录；默认跟随符号链接，不存在、非目录或悬空/环状符号链接均返回 false。 */
export function isDirectoryPath(path: string, options: { followSymlinks?: boolean } = {}): boolean {
  const follow = options.followSymlinks ?? true;
  try {
    return (follow ? statSync(path) : lstatSync(path)).isDirectory();
  } catch {
    return false;
  }
}

/** 路径是否为可访问的普通文件；默认跟随符号链接，不存在、非文件或悬空/环状符号链接均返回 false。 */
export function isFilePath(path: string, options: { followSymlinks?: boolean } = {}): boolean {
  const follow = options.followSymlinks ?? true;
  try {
    return (follow ? statSync(path) : lstatSync(path)).isFile();
  } catch {
    return false;
  }
}

function isUnknownDirent(entry: Dirent): boolean {
  return !entry.isDirectory()
    && !entry.isFile()
    && !entry.isSymbolicLink()
    && !entry.isBlockDevice()
    && !entry.isCharacterDevice()
    && !entry.isFIFO()
    && !entry.isSocket();
}

/** 判断 readdirSync({ withFileTypes: true }) 条目是否为目录（含指向目录的合法符号链接与 DT_UNKNOWN 回退）。 */
export function isDirectoryEntry(dir: string, entry: Dirent, options: { followSymlinks?: boolean } = {}): boolean {
  if (entry.isDirectory()) return true;
  const follow = options.followSymlinks ?? true;
  if (entry.isSymbolicLink()) return follow && isDirectoryPath(join(dir, entry.name), { followSymlinks: true });
  if (isUnknownDirent(entry)) return isDirectoryPath(join(dir, entry.name), { followSymlinks: follow });
  return false;
}

/** 判断 readdirSync({ withFileTypes: true }) 条目是否为普通文件（含指向文件的合法符号链接与 DT_UNKNOWN 回退）。 */
export function isFileEntry(dir: string, entry: Dirent, options: { followSymlinks?: boolean } = {}): boolean {
  if (entry.isFile()) return true;
  const follow = options.followSymlinks ?? true;
  if (entry.isSymbolicLink()) return follow && isFilePath(join(dir, entry.name), { followSymlinks: true });
  if (isUnknownDirent(entry)) return isFilePath(join(dir, entry.name), { followSymlinks: follow });
  return false;
}

function readDirentsSafe(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return [];
    throw error;
  }
}

/**
 * 列出目录下的子目录名：跳过普通文件（如 .DS_Store / Thumbs.db / desktop.ini）与悬空/环状符号链接；
 * 默认识别指向目录的合法符号链接；目录不存在、本身不是目录或为环状符号链接时返回空数组，不吞 EACCES 等真实权限错误。
 */
export function listSubdirs(dir: string, options: { followSymlinks?: boolean; skipHidden?: boolean } = {}): string[] {
  const skipHidden = options.skipHidden ?? false;
  const out: string[] = [];
  for (const entry of readDirentsSafe(dir)) {
    if (skipHidden && entry.name.startsWith(".")) continue;
    if (isDirectoryEntry(dir, entry, options)) out.push(entry.name);
  }
  return out;
}

/**
 * 列出目录下的普通文件名：跳过子目录与悬空/环状符号链接，默认过滤系统元数据垃圾文件（.DS_Store / Thumbs.db / desktop.ini / ._*）；
 * 目录不存在、本身不是目录或为环状符号链接时返回空数组，不吞 EACCES 等真实权限错误。
 */
export function listFiles(dir: string, options: { followSymlinks?: boolean; skipOsMetadata?: boolean } = {}): string[] {
  const skipOsMetadata = options.skipOsMetadata ?? true;
  const out: string[] = [];
  for (const entry of readDirentsSafe(dir)) {
    if (skipOsMetadata && isOsMetadataFile(entry.name)) continue;
    if (isFileEntry(dir, entry, options)) out.push(entry.name);
  }
  return out;
}

/** 这个目录所在的盘还能写多少字节；目录还没有就看上层，查不到当作够用。 */
export function freeBytes(dir: string): number {
  let probe = resolve(dir);
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  try {
    const stats = statfsSync(probe);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}
