import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { BackupCategory, StorageCategoryKey } from "../../shared/types.ts";
import { existingDb } from "./db.ts";
import { isDirectoryPath, listSubdirs } from "./fs-scan.ts";
import { dataFilesOnDisk } from "./storage-map.ts";
import { VAULT_BACKUP_PREFIX } from "./passwords.ts";
import { DESKTOP_DIR, SANDBOX_TRASH } from "./sandbox/wire.ts";
import { originalPath, scanDir, workDirTarget } from "./sandbox/workspace.ts";

export const ALWAYS_SKIP_NAMES = new Set(["node_modules", ".venv", "__pycache__"]);
/** 下载来的运行环境（Bun）：跟机器的系统走，少了会自动重新下载，不备份，也不算进「设置和密钥」 */
const isRuntime = (relPosix: string) => /^system\/runtime(?:\/|$)/.test(relPosix);
/** desktop 是服务器给他开的云桌面的数据：里面有浏览器登录状态，不进导出包，也不往别处存；整机备份（hob.sh）里有 */
export const ROOT_SKIP_NAMES = new Set(["cache", "local", "users", DESKTOP_DIR, ".restore-pending"]);
export const ROOT_SKIP_PREFIXES = ["backup-", ".backup-stage-", ".plugin-stage-", ".restore-pending-stage-"];

export function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return !rel || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function normalizePosix(rel: string): string {
  return rel.split(sep).join("/");
}

export function tryRealpath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

export function isJobWorkSubpath(relPosix: string): boolean {
  const parts = originalPath(relPosix).split("/");
  if (parts[0] === "assistants" && parts[2] === "jobs" && parts[4] === "work") return true;
  if (parts[0] === "archive" && parts[1] === "assistants" && parts[3] === "jobs" && parts[5] === "work") return true;
  return false;
}

export function isAssistantWorkSubpath(relPosix: string): boolean {
  const parts = originalPath(relPosix).split("/");
  if (parts[0] === "assistants" && parts.length >= 3 && parts[2] === "work") return true;
  if (parts[0] === "archive" && parts[1] === "assistants" && parts.length >= 4 && parts[3] === "work") return true;
  return false;
}

export interface HomeExclusionOptions {
  includeAssistantWork: boolean;
  includeJobWork?: boolean;
  excludeRealDirs?: string[];
  realPath?: string;
}

/**
 * 打包与恢复共用的单一排除判定：
 * 返回 true 表示该路径不属于备份覆盖范围（打包时不打入，恢复时一律不删除、不覆盖）。
 */
export function isExcludedHomePath(relPosix: string, options: HomeExclusionOptions): boolean {
  const parts = relPosix.split("/").filter(Boolean);
  if (parts.length === 0) return false;
  if (parts.some((seg) => ALWAYS_SKIP_NAMES.has(seg))) return true;

  const top = parts[0]!;
  if (ROOT_SKIP_NAMES.has(top)) return true;
  if (ROOT_SKIP_PREFIXES.some((prefix) => top.startsWith(prefix))) return true;
  // 数据库的内容按原来的 JSON 文件打包和恢复，不搬数据库文件本身；主密钥只留在本机
  if (/^system\/(?:hob\.lock(?:\.db)?|hob\.db(?:-wal|-shm|-journal)?|master-key)$/.test(relPosix)) return true;
  if (top === "system" && parts[1]?.startsWith(VAULT_BACKUP_PREFIX)) return true;
  if (isRuntime(relPosix)) return true;
  if (top === "workspace" && parts[1]?.startsWith(SANDBOX_TRASH)) return true;

  if (options.realPath && options.excludeRealDirs?.some((ex) => isInside(ex, options.realPath!))) {
    return true;
  }

  if (isJobWorkSubpath(relPosix)) return !options.includeJobWork;
  if (!options.includeAssistantWork && isAssistantWorkSubpath(relPosix)) return true;

  return false;
}

/** 助手目录下归「应用」的条目：记录、图标、市场应用的代码、数据和发布导出（票 365、366）。 */
const APP_ENTRIES = new Set(["apps.json", "app-icons", "app-code", "app-data", "app-releases"]);

export function categoryForHomePath(relPosix: string): BackupCategory | undefined {
  const parts = originalPath(relPosix).split("/");
  const top = parts[0];
  if (!top) return undefined;
  if (top === "knowledge") return "knowledge";
  if (top === "avatars") return "avatars";
  if (top === "skills") return "skills";
  if (top === "system" || top === "rules.json" || top === "layout.json" || top === "plugins" || top === "plugin-data") {
    return "settings";
  }
  if (top === "feed") return "conversations";
  if (top === "groups") {
    if (parts[2] === "skills") return "skills";
    return "conversations";
  }
  if (top === "assistants") {
    if (parts[2] === "skills") return "skills";
    if (APP_ENTRIES.has(parts[2] ?? "")) return "apps";
    return "conversations";
  }
  if (top === "archive") {
    if (parts[1] === "assistants") {
      if (parts[3] === "skills") return "skills";
      if (APP_ENTRIES.has(parts[3] ?? "")) return "apps";
      return "conversations";
    }
    if (parts[1] === "groups") {
      if (parts[3] === "skills") return "skills";
      return "conversations";
    }
    return undefined;
  }
  return undefined;
}

/** 存储占用统计分类：与备份共用 categoryForHomePath，另外区分缓存、迁移备份、助手工作目录与任务工作目录。 */
export function storageCategoryForHomePath(relPosix: string): StorageCategoryKey {
  const parts = relPosix.split("/").filter(Boolean);
  const top = parts[0];
  if (top === "cache") return "cache";
  if (top?.startsWith("backup-") || (top === "system" && parts[1]?.startsWith(VAULT_BACKUP_PREFIX))) return "backups";
  if (isJobWorkSubpath(relPosix)) return "jobWork";
  if (isAssistantWorkSubpath(relPosix)) return "assistantWork";
  if (isRuntime(relPosix)) return "other";
  return categoryForHomePath(relPosix) ?? "other";
}

export interface AppEntry {
  id: string;
  assistantId: string;
  name: string;
  dir: string;
}

export interface JobDeliverable {
  assistantId: string;
  jobId: string;
  workRealDir: string;
  realPath: string;
  relFromWork: string;
  relFromHome: string;
  archived?: boolean;
  archiveFolder?: string;
}

function readJsonSafe<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

/** 各个目录里叫这个名字的数据：先看数据库；还没搬进去的（恢复到一半、刚升级没启动过）看文件。 */
function dataNamed<T>(home: string, name: string): { dir: string; value: T | undefined }[] {
  const db = existingDb(home);
  const dirs = db?.allDirs("", name) ?? [];
  const known = new Set(dirs);
  const files = dataFilesOnDisk(home).filter((path) => path.endsWith(`/${name}`)).map((path) => path.slice(0, -name.length - 1)).filter((dir) => !known.has(dir));
  return [
    ...dirs.map((dir) => ({ dir, value: db!.read<T | undefined>(`${dir}/${name}`, undefined) })),
    ...files.map((dir) => ({ dir, value: readJsonSafe<T>(join(home, dir, name)) })),
  ];
}

export function discoverApps(home: string): AppEntry[] {
  const out: AppEntry[] = [];
  const seen = new Set<string>();
  for (const { dir: owner, value: list } of dataNamed<Array<{ id?: unknown; name?: unknown; assistantId?: unknown; dir?: unknown }>>(home, "apps.json")) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const id = typeof item?.id === "string" ? item.id.trim() : "";
      const dir = typeof item?.dir === "string" ? item.dir.trim() : "";
      const assistantId = typeof item?.assistantId === "string" && item.assistantId.trim()
        ? item.assistantId.trim()
        : owner.slice(owner.lastIndexOf("/") + 1);
      const appName = typeof item?.name === "string" ? item.name : id;
      if (!id || !dir) continue;
      const key = `${assistantId}:${id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ id, assistantId, name: appName, dir: resolve(dir) });
    }
  }
  return out;
}

export function discoverDeliverables(home: string): JobDeliverable[] {
  const all: JobDeliverable[] = [];
  for (const { dir, value: job } of dataNamed<{ id?: unknown; assistantId?: unknown; files?: unknown }>(home, "job.json")) {
    if (!job || !Array.isArray(job.files) || job.files.length === 0) continue;
    // assistants/<助手>/jobs/<任务>，归档的前面多一层 archive
    const parts = dir.split("/");
    const archived = parts[0] === "archive";
    const [owner, , jobDir] = parts.slice(archived ? 2 : 1) as [string, string, string];
    const workDir = join(home, dir, "work");
    if (!isDirectoryPath(workDir)) continue;
    const workRealDir = tryRealpath(workDir);
    const assistantId = typeof job.assistantId === "string" ? job.assistantId : owner;
    const jobId = typeof job.id === "string" ? job.id : jobDir;
    for (const rawFile of job.files) {
      if (typeof rawFile !== "string" || !rawFile.trim()) continue;
      const abs = resolve(rawFile.trim());
      if (!existsSync(abs)) continue;
      const realPath = tryRealpath(abs);
      if (!isInside(workRealDir, realPath)) continue;
      const relFromWork = normalizePosix(relative(workRealDir, realPath));
      if (!relFromWork || relFromWork.startsWith("..")) continue;
      const relFromHome = normalizePosix(relative(home, join(workDirTarget(home, workDir) ?? workDir, relFromWork)));
      all.push({
        assistantId,
        jobId,
        workRealDir,
        realPath,
        relFromWork,
        relFromHome,
        ...(archived ? { archived: true, archiveFolder: owner } : {}),
      });
    }
  }
  return all;
}

export interface WalkedNode {
  relPosix: string;
  fullPath: string;
  kind: "file" | "dir" | "symlink";
  mode: number;
  mtime: Date;
  size: number;
  linkname?: string;
  /** 不是磁盘上的文件，内容在这里（数据库里的数据） */
  /** 不来自文件的内容（数据库里的数据） */
  content?: () => Iterable<Buffer>;
}

export interface WalkResult {
  nodes: WalkedNode[];
  fileCount: number;
  rawBytes: number;
}

function ignoreGone<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** onUnreadable：哪个目录读不了（没有权限、正好被换掉）就告诉它，接着扫别的；不给就抛错。 */
export function walkTree(
  root: string,
  shouldSkip: (relPosix: string, name: string, fullPath: string, realPath: string, isDir: boolean) => boolean,
  onUnreadable?: (relPosix: string, error: unknown) => void,
): WalkResult {
  const nodes: WalkedNode[] = [];
  let fileCount = 0;
  let rawBytes = 0;

  const visit = (dir: string, relDir: string) => {
    // 扫的时候还在用：刚列出来就被删掉的跳过
    let entries: ReturnType<typeof scanDir>;
    try {
      entries = ignoreGone(() => scanDir(dir)) ?? [];
    } catch (error) {
      if (!onUnreadable) throw error;
      onUnreadable(relDir, error);
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const { name, stat, link } of entries) {
      const fullPath = join(dir, name);
      const relPosix = relDir ? `${relDir}/${name}` : name;
      const isDirectory = stat.isDirectory();
      const realPath = isDirectory ? tryRealpath(fullPath) : resolve(fullPath);
      if (shouldSkip(relPosix, name, fullPath, realPath, isDirectory)) continue;
      if (isDirectory) {
        nodes.push({
          relPosix,
          fullPath,
          kind: "dir",
          mode: stat.mode & 0o777,
          mtime: stat.mtime,
          size: 0,
        });
        visit(fullPath, relPosix);
      } else if (stat.isSymbolicLink()) {
        nodes.push({
          relPosix,
          fullPath,
          kind: "symlink",
          mode: stat.mode & 0o777,
          mtime: stat.mtime,
          size: 0,
          linkname: link,
        });
        fileCount += 1;
      } else if (stat.isFile()) {
        nodes.push({
          relPosix,
          fullPath,
          kind: "file",
          mode: stat.mode & 0o777,
          mtime: stat.mtime,
          size: stat.size,
        });
        fileCount += 1;
        rawBytes += stat.size;
      }
    }
  };

  if (isDirectoryPath(root)) visit(root, "");
  return { nodes, fileCount, rawBytes };
}

/** 计算 assistants/asterisk/work 的总字节数（排除 node_modules/.venv/__pycache__）。 */
export function calculateAssistantWorkBytes(home: string): number {
  const assistantsRoot = join(home, "assistants");
  let total = 0;
  for (const name of listSubdirs(assistantsRoot, { followSymlinks: false })) {
    const linked = join(assistantsRoot, name, "work"), workDir = workDirTarget(home, linked) ?? linked;
    if (!isDirectoryPath(workDir, { followSymlinks: false })) continue;
    const walked = walkTree(workDir, (_rel, entryName) => ALWAYS_SKIP_NAMES.has(entryName));
    total += walked.rawBytes;
  }
  return total;
}
