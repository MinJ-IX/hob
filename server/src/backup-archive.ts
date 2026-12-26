import {
  createReadStream,
  existsSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { createGunzip, createGzip } from "node:zlib";
import { BACKUP_CATEGORIES } from "../../shared/backup.ts";
import type {
  BackupAppManifestEntry,
  BackupCategory,
  BackupDeliverableEntry,
  BackupManifest,
} from "../../shared/types.ts";
import {
  decryptBackupStream,
  encryptBackupStream,
  isEncryptedBackupHeader,
  peekEncryptedBackupStream,
} from "./backup-crypto.ts";
import { formatBackupFilename } from "./backup-retention.ts";
import { realInside } from "./sandbox/workspace.ts";
import {
  ALWAYS_SKIP_NAMES,
  calculateAssistantWorkBytes,
  categoryForHomePath,
  discoverApps,
  discoverDeliverables,
  isAssistantWorkSubpath,
  isExcludedHomePath,
  isInside,
  isJobWorkSubpath,
  tryRealpath,
  walkTree,
  type AppEntry,
  type WalkedNode,
} from "./backup-scope.ts";
import {
  createTarStream,
  extractTarToDirectory,
  readTarEntries,
  type TarEntryInput,
} from "./backup-tar.ts";
import { existingDb } from "./db.ts";
import { jsonFilesOf } from "./storage-files.ts";
import { isSealedFile } from "./storage-map.ts";
import { readCurrentVersion } from "./update-check.ts";
import { userToolsHomeExcludeDir } from "./user-tools.ts";

export { calculateAssistantWorkBytes };

export interface CreateBackupStreamOptions {
  home: string;
  encrypt: boolean;
  password?: string;
  categories?: BackupCategory[];
  includeAssistantWork: boolean;
  includeJobWork?: boolean;
  /** 未加密备份是否包含导入凭据（默认 false：排除 system/engine/auth.json、system/secrets.json 与 system/passwords.json）。 */
  includeCredentialsInUnencryptedBackup?: boolean;
  excludeDirs?: string[];
  env?: NodeJS.ProcessEnv;
  hobVersion?: string;
  createdAt?: Date;
  preRestore?: boolean;
}

/** 含导入凭据与密钥的敏感文件（含原子写/恢复临时残留）：未加密备份默认不打包。 */
export function isUnencryptedExcludedCredentialPath(relPosix: string): boolean {
  return (
    relPosix === "system/engine/auth.json" ||
    relPosix.startsWith("system/engine/auth.json.") ||
    relPosix.startsWith("system/engine/.auth.") ||
    relPosix.startsWith("system/engine/.restore.") ||
    relPosix === "system/secrets.json" ||
    relPosix.startsWith("system/secrets.json.") ||
    relPosix.startsWith("system/.secrets.") ||
    relPosix === "system/passwords.json" ||
    relPosix.startsWith("system/passwords.json.") ||
    relPosix.startsWith("system/.passwords.") ||
    relPosix.startsWith("system/.restore.")
  );
}

/** 原子写入与恢复中途产生的临时残留文件：无论是否加密一律不归档。 */
export function isTransientBackupTempPath(relPosix: string): boolean {
  return (
    relPosix.startsWith("system/.restore.") ||
    relPosix.startsWith("system/engine/.restore.") ||
    relPosix.startsWith("system/.secrets.") ||
    relPosix.startsWith("system/.passwords.") ||
    relPosix.startsWith("system/.settings.") ||
    relPosix.startsWith("system/engine/.auth.") ||
    relPosix.startsWith("system/engine/.models.")
  );
}

/** 引擎派生配置文件（仅存放从 settings 生成的思考档）：恢复时一律排除并由已验证设置重建。 */
export function isDerivedEngineModelsPath(relPosix: string): boolean {
  return (
    relPosix === "system/engine/models.json" ||
    relPosix.startsWith("system/engine/models.json.") ||
    relPosix.startsWith("system/engine/.models.")
  );
}

export interface BackupStreamHandle {
  archiveName: string;
  manifest: BackupManifest;
  stream: Readable;
}

function toTarEntry(archivePath: string, node: WalkedNode): TarEntryInput {
  if (node.kind === "symlink") {
    return {
      archivePath,
      kind: "symlink",
      mode: node.mode,
      mtime: node.mtime,
      linkname: node.linkname ?? "",
    };
  }
  if (node.kind === "dir") {
    return {
      archivePath,
      kind: "dir",
      mode: node.mode,
      mtime: node.mtime,
    };
  }
  return {
    archivePath,
    kind: "file",
    mode: node.mode,
    mtime: node.mtime,
    size: node.size,
    ...(node.content ? { content: node.content } : { sourcePath: node.fullPath }),
  };
}

/**
 * 构建纯流式备份输出流：tar（USTAR+PAX，首条目为 manifest.json）-> gzip -> 可选 AES-256-GCM 加密。
 * 全程不在 os.tmpdir() 落地临时包。
 */
export function createBackupStream(options: CreateBackupStreamOptions): BackupStreamHandle {
  if (options.encrypt && !options.password) {
    throw new Error("未设置备份口令，无法创建加密备份。");
  }
  const createdAt = options.createdAt ?? new Date();
  const archiveName = formatBackupFilename(createdAt, options.encrypt, Boolean(options.preRestore));

  const customUserToolsDir = userToolsHomeExcludeDir(options.home, options.env);
  const realExcludeDirs = [
    ...new Set([
      ...(options.excludeDirs ?? []),
      ...(customUserToolsDir ? [customUserToolsDir] : []),
    ].map((dir) => tryRealpath(dir))),
  ];
  const selected = new Set<BackupCategory>(options.categories ?? BACKUP_CATEGORIES);
  const includeJobWork = Boolean(options.includeJobWork);
  const deliverables = (selected.has("conversations") || includeJobWork)
    ? discoverDeliverables(options.home)
    : [];
  const apps = selected.has("apps") ? discoverApps(options.home) : [];

  // 打包要读很久，期间照常能聊：用这一刻的只读副本
  const db = existingDb(options.home)?.snapshot();
  const homeWalk = walkTree(options.home, (relPosix, _name, fullPath, realPath, isDirectory) => {
    const resolvedReal = isDirectory ? realPath : tryRealpath(fullPath);
    return isExcludedHomePath(relPosix, {
      includeAssistantWork: options.includeAssistantWork,
      includeJobWork,
      excludeRealDirs: realExcludeDirs,
      realPath: resolvedReal,
    });
  });

  const excludeUnencryptedCredentials = !options.encrypt && !options.includeCredentialsInUnencryptedBackup;
  const shouldKeepHomeFile = (relPosix: string): boolean => {
    if (isDerivedEngineModelsPath(relPosix) || isTransientBackupTempPath(relPosix)) return false;
    if (excludeUnencryptedCredentials && isUnencryptedExcludedCredentialPath(relPosix)) return false;
    if (isJobWorkSubpath(relPosix)) return includeJobWork;
    if (isAssistantWorkSubpath(relPosix)) return options.includeAssistantWork;
    const cat = categoryForHomePath(relPosix);
    return cat === undefined || selected.has(cat);
  };

  const dirMeta = new Map<string, WalkedNode>();
  const walkedFileDirs = new Set<string>();
  const homeMap = new Map<string, WalkedNode>();
  for (const node of homeWalk.nodes) {
    if (node.kind === "dir") {
      dirMeta.set(node.relPosix, node);
      continue;
    }
    const parts = node.relPosix.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      walkedFileDirs.add(parts.slice(0, i).join("/"));
    }
    if (shouldKeepHomeFile(node.relPosix)) {
      homeMap.set(node.relPosix, node);
    }
  }

  // 数据库里的数据按原来的 JSON 文件放进包里，恢复的一头不用管它来自哪里
  for (const { path, at, size, content } of db ? jsonFilesOf(db, shouldKeepHomeFile) : []) {
    homeMap.set(path, { relPosix: path, fullPath: join(options.home, path), kind: "file", mode: isSealedFile(path) ? 0o600 : 0o644, mtime: at ? new Date(at) : createdAt, size, content });
  }

  const ensureParentDirs = (relPosix: string) => {
    const parts = relPosix.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      const dirRel = parts.slice(0, i).join("/");
      if (homeMap.has(dirRel)) continue;
      const existing = dirMeta.get(dirRel);
      if (existing) {
        homeMap.set(dirRel, existing);
        continue;
      }
      const dirFull = join(options.home, dirRel);
      let mtime = createdAt;
      let mode = 0o755;
      try {
        const st = statSync(dirFull);
        mtime = st.mtime;
        mode = st.mode & 0o777;
      } catch { /* ignore */ }
      homeMap.set(dirRel, {
        relPosix: dirRel,
        fullPath: dirFull,
        kind: "dir",
        mode,
        mtime,
        size: 0,
      });
    }
  };

  for (const relPosix of [...homeMap.keys()]) {
    ensureParentDirs(relPosix);
  }

  const deliverableRelSet = new Set<string>();
  const manifestDeliverables: BackupDeliverableEntry[] = [];
  for (const deliv of deliverables) {
    ensureParentDirs(deliv.relFromHome);
    deliverableRelSet.add(deliv.relFromHome);
    if (!homeMap.has(deliv.relFromHome)) {
      try {
        const st = statSync(deliv.realPath);
        if (st.isFile()) {
          homeMap.set(deliv.relFromHome, {
            relPosix: deliv.relFromHome,
            fullPath: deliv.realPath,
            kind: "file",
            mode: st.mode & 0o777,
            mtime: st.mtime,
            size: st.size,
          });
        }
      } catch { /* ignore */ }
    }
    manifestDeliverables.push({
      assistantId: deliv.assistantId,
      jobId: deliv.jobId,
      originalPath: deliv.realPath,
      archivePath: `home/${deliv.relFromHome}`,
      ...(deliv.archived ? { archived: true, archiveFolder: deliv.archiveFolder } : {}),
    });
  }

  // 保留原本就为空且属于选中范围的目录（多类别容器目录仅在包含已保留子项时才保留）
  const isContainerDir = (relPosix: string): boolean => {
    const parts = relPosix.split("/");
    if (parts[0] === "assistants" && (parts.length <= 2 || (parts[2] === "jobs" && parts.length <= 4))) return true;
    if (parts[0] === "groups" && parts.length <= 2) return true;
    if (parts[0] === "archive" && (parts.length <= 3 || (parts[1] === "assistants" && parts[3] === "jobs" && parts.length <= 5))) return true;
    return false;
  };
  for (const [dirRel, node] of dirMeta) {
    if (homeMap.has(dirRel)) continue;
    if (walkedFileDirs.has(dirRel) || isContainerDir(dirRel)) continue;
    if (shouldKeepHomeFile(dirRel)) {
      ensureParentDirs(dirRel);
      homeMap.set(dirRel, node);
    }
  }

  const sortedHomeNodes = [...homeMap.values()].sort((a, b) => a.relPosix.localeCompare(b.relPosix));

  const appWalks: Array<{ app: AppEntry; archivePrefix: string; nodes: WalkedNode[] }> = [];
  const manifestApps: BackupAppManifestEntry[] = [];
  let appFileCount = 0;
  let appRawBytes = 0;

  for (const app of apps) {
    // 应用的目录路上有 Hob 建的链接，先解开；服务器版里解开后跑到自己目录外面的不要
    let appDir: string;
    try { appDir = realInside(options.home, app.dir); } catch { continue; }
    if (!statSync(appDir, { throwIfNoEntry: false })?.isDirectory()) continue;
    const walked = walkTree(appDir, (_rel, name, fullPath, realPath, isDirectory) => {
      if (ALWAYS_SKIP_NAMES.has(name)) return true;
      const targetReal = isDirectory ? realPath : tryRealpath(fullPath);
      if (realExcludeDirs.some((ex) => isInside(ex, targetReal))) return true;
      return false;
    });
    const archivePrefix = `apps/${app.assistantId}/${app.id}`;
    appWalks.push({ app, archivePrefix, nodes: walked.nodes });
    manifestApps.push({
      id: app.id,
      assistantId: app.assistantId,
      name: app.name,
      dir: app.dir,
      archivePrefix,
    });
    appFileCount += walked.fileCount;
    appRawBytes += walked.rawBytes;
  }

  const categorySet = new Set<BackupCategory>();
  let homeFileCount = 0;
  let homeRawBytes = 0;
  for (const node of sortedHomeNodes) {
    if (node.kind !== "dir") {
      homeFileCount += 1;
      homeRawBytes += node.size;
    }
    if (isJobWorkSubpath(node.relPosix)) {
      if (selected.has("conversations") && deliverableRelSet.has(node.relPosix)) {
        categorySet.add("conversations");
      }
      continue;
    }
    if (isAssistantWorkSubpath(node.relPosix)) {
      if (selected.has("conversations")) categorySet.add("conversations");
      continue;
    }
    const cat = categoryForHomePath(node.relPosix);
    if (cat && selected.has(cat)) categorySet.add(cat);
  }
  if (manifestApps.length > 0 && selected.has("apps")) categorySet.add("apps");

  const manifest: BackupManifest = {
    formatVersion: 1,
    hobVersion: options.hobVersion ?? readCurrentVersion(),
    createdAt: createdAt.toISOString(),
    categories: [...categorySet],
    fileCount: homeFileCount + appFileCount,
    rawBytes: homeRawBytes + appRawBytes,
    includeAssistantWork: options.includeAssistantWork,
    ...(includeJobWork ? { includeJobWork: true } : {}),
    ...(excludeUnencryptedCredentials ? { credentialsExcluded: true } : {}),
    apps: manifestApps,
    ...(manifestDeliverables.length ? { deliverables: manifestDeliverables } : {}),
  };

  const manifestBuf = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  async function* tarEntries(): AsyncGenerator<TarEntryInput> {
    yield {
      archivePath: "manifest.json",
      kind: "file",
      mode: 0o644,
      mtime: createdAt,
      size: manifestBuf.length,
      content: manifestBuf,
    };
    for (const node of sortedHomeNodes) {
      yield toTarEntry(`home/${node.relPosix}`, node);
    }
    for (const walk of appWalks) {
      for (const node of walk.nodes) {
        yield toTarEntry(`${walk.archivePrefix}/${node.relPosix}`, node);
      }
    }
  }

  const tarStream = createTarStream(tarEntries());
  const gzipStream = createGzip();
  const out = new PassThrough();

  tarStream.on("error", (err) => {
    gzipStream.destroy(err);
    out.destroy(err);
  });
  gzipStream.on("error", (err) => {
    tarStream.destroy(err);
    out.destroy(err);
  });

  if (options.encrypt) {
    const encrypted = encryptBackupStream(tarStream.pipe(gzipStream), options.password!);
    encrypted.on("error", (err) => out.destroy(err));
    encrypted.pipe(out);
  } else {
    tarStream.pipe(gzipStream).pipe(out);
  }

  return { archiveName, manifest, stream: out };
}

function openGunzipTarStream(input: Readable, encrypted: boolean, password?: string): Readable {
  const plainStream = encrypted ? decryptBackupStream(input, password ?? "") : input;
  const gunzip = createGunzip();
  plainStream.on("error", (err) => gunzip.destroy(err));
  return plainStream.pipe(gunzip);
}

async function resolveBackupStreamEncryption(
  input: Readable,
  expectedEncrypted: boolean | undefined,
): Promise<{ encrypted: boolean; stream: Readable }> {
  const peeked = await peekEncryptedBackupStream(input);
  if (expectedEncrypted === true && !peeked.encrypted) {
    peeked.stream.destroy();
    throw new Error("备份文件格式无效：不是 Hob 加密备份。");
  }
  if (expectedEncrypted === false && peeked.encrypted) {
    peeked.stream.destroy();
    throw new Error("该备份已加密，请提供备份口令。");
  }
  return peeked;
}

export async function inspectBackupStream(
  input: Readable,
  encrypted: boolean | undefined,
  password?: string,
): Promise<BackupManifest> {
  const resolved = await resolveBackupStreamEncryption(input, encrypted);
  const tarStream = openGunzipTarStream(resolved.stream, resolved.encrypted, password);
  let manifest: BackupManifest | undefined;
  await readTarEntries(tarStream, async (meta, readContent) => {
    if (meta.path === "manifest.json" && meta.kind === "file") {
      const buf = (await readContent()) as Buffer;
      const parsed = JSON.parse(buf.toString("utf8")) as Partial<BackupManifest>;
      if (parsed.formatVersion !== 1 || typeof parsed.hobVersion !== "string" || !Array.isArray(parsed.categories)) {
        throw new Error("备份清单（manifest.json）格式无效。");
      }
      manifest = parsed as BackupManifest;
      // 注意：继续消费完整个流以让 GCM authTag 和 gzip CRC 完整校验，但不写磁盘
    }
  });
  if (!manifest) {
    throw new Error("备份包中缺少有效的 manifest.json。");
  }
  return manifest;
}

export async function extractBackupStreamWithMeta(
  input: Readable,
  encrypted: boolean | undefined,
  destDir: string,
  password?: string,
  filter: (archivePath: string) => boolean = () => true,
): Promise<{ manifest: BackupManifest; encrypted: boolean }> {
  const resolved = await resolveBackupStreamEncryption(input, encrypted);
  const tarStream = openGunzipTarStream(resolved.stream, resolved.encrypted, password);
  let manifest: BackupManifest | undefined;
  await extractTarToDirectory(tarStream, destDir, (archivePath) => {
    if (archivePath === "manifest.json") return true;
    return filter(archivePath);
  });
  const manifestPath = join(destDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error("备份包中缺少 manifest.json。");
  }
  const { readFileSync } = await import("node:fs");
  const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as Partial<BackupManifest>;
  if (parsed.formatVersion !== 1 || typeof parsed.hobVersion !== "string" || !Array.isArray(parsed.categories)) {
    throw new Error("备份清单（manifest.json）格式无效。");
  }
  manifest = parsed as BackupManifest;
  return { manifest, encrypted: resolved.encrypted };
}

export async function extractBackupStream(
  input: Readable,
  encrypted: boolean | undefined,
  destDir: string,
  password?: string,
  filter: (archivePath: string) => boolean = () => true,
): Promise<BackupManifest> {
  const { manifest } = await extractBackupStreamWithMeta(input, encrypted, destDir, password, filter);
  return manifest;
}

export async function inspectBackupArchive(archivePath: string, password?: string): Promise<BackupManifest> {
  const encrypted = isEncryptedBackupHeader(archivePath);
  return await inspectBackupStream(createReadStream(archivePath), encrypted, password);
}

export async function extractBackupArchive(
  archivePath: string,
  destDir: string,
  password?: string,
  filter?: (archivePath: string) => boolean,
): Promise<BackupManifest> {
  const encrypted = isEncryptedBackupHeader(archivePath);
  return await extractBackupStream(createReadStream(archivePath), encrypted, destDir, password, filter);
}
