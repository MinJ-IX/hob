// 数据库和以前的 JSON 文件之间互相搬：升级时导入，备份和 `hob db export` 时导出。
import { chmodSync, closeSync, copyFileSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { userDb, type UserDb } from "./db.ts";
import { freeBytes } from "./fs-scan.ts";
import { dataFilesOnDisk, isDataFile, isLogFile, isSealedFile } from "./storage-map.ts";

/** 搬进数据库以后，旧文件放在数据目录的 backup-json-<时间>/ 里。 */
export const JSON_BACKUP_PREFIX = "backup-json-";
const BACKUP_MARKER = ".hob-backup.json";
const SPACE_MARGIN = 100 * 1024 * 1024;

/** 这些坏了一份不影响别的，以前读到坏的也是跳过：留在原地、说一声。其余的坏了就停下，不能当成空的往下跑。 */
const SKIP_BROKEN = /(?:^|\/)(?:job|topic|apps)\.json$|\/app-stats\/|^feed\/|^system\/(?:webhooks|proactive|suggestions|home-suggestions|interrupted-turns|backup-state|desktop-screens|provider-plugins)\.json$/;

export interface ImportSummary {
  imported: number;
  /** 导入完的旧文件挪到了这里 */
  backupDir?: string;
  /** 数据库里已经有、内容又不一样的旧文件：没动，也没用它 */
  ignored: string[];
  /** 读不出来、留在原地的 */
  broken: string[];
}

/** 一行一条的文件，每行留着原文；写坏的行跳过（断电时最后一行常常只有半截）。 */
function goodLines(file: string, path: string): string[] {
  const lines: string[] = [];
  let bad = 0;
  // 按字节切行再转成文字：一份会话能有几百 MB，整份转成一个字符串会超过上限
  const data = readFileSync(file);
  for (let from = 0; from < data.length;) {
    const end = data.indexOf(10, from);
    const line = data.toString("utf8", from, end < 0 ? data.length : end).trim();
    from = end < 0 ? data.length : end + 1;
    if (!line) continue;
    try {
      JSON.parse(line);
      lines.push(line);
    } catch {
      bad += 1;
    }
  }
  if (bad) console.error(`${path} 里有 ${bad} 行写坏了，没有搬（原文件会留在备份目录里）`);
  return lines;
}

const current = (db: UserDb, path: string): unknown => (isLogFile(path) ? db.rawLines(path) : db.read<unknown>(path, undefined));

const mb = (bytes: number): string => `${Math.ceil(bytes / 1024 / 1024)} MB`;

/** 搬的过程中数据库里有这一份，搬完删掉：开始时看到它，说明上次没搬完。 */
const IMPORTING = "importing.json";

/**
 * 把数据目录里还是文件的数据搬进数据库。每次启动都查一遍：升级后第一次会搬，之后没有就什么都不做；恢复备份也靠它。
 * 一份一个事务，写完读回来比对，一致才提交。全部搬完并确实落盘以后，才把旧文件挪进 backup-json-<时间>/；
 * 中途停下（文件坏了、断电），旧文件都还在原地，下次重新搬，和数据库里的不一样时以文件为准。
 * 平时数据库里已经有的不动；overwrite 为真时换成文件里的。from 是从别的目录读（`hob db import`），那边的文件不挪走。
 */
export function importJsonFiles(home: string, options: { db?: UserDb; overwrite?: boolean; from?: string } = {}): ImportSummary {
  const db = options.db ?? userDb(home);
  const summary: ImportSummary = { imported: 0, ignored: [], broken: [] };
  const done: string[] = [];
  const source = options.from ?? home;
  const paths = dataFilesOnDisk(source);
  if (!paths.length) return summary;
  const bytes = paths.reduce((sum, path) => sum + statSync(join(source, path)).size, 0);
  // 旧文件还留着，数据库里再来一份
  const needed = Math.ceil(bytes * 1.2) + SPACE_MARGIN;
  const free = freeBytes(home);
  if (free < needed) throw new Error(`空间不够把数据搬进数据库：需要 ${mb(needed)}，现在只剩 ${mb(free)}。腾出空间后再启动，旧文件没有动。`);
  if (bytes > 50 * 1024 * 1024) console.log(`正在把数据搬进数据库（${paths.length} 份，${mb(bytes)}），数据多的话要等一会儿……`);
  const overwrite = options.overwrite || db.has(IMPORTING);
  db.write(IMPORTING, { at: new Date().toISOString() });
  for (const path of paths) {
    const file = join(source, path);
    let value: unknown;
    try {
      value = isLogFile(path) ? goodLines(file, path) : JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (!SKIP_BROKEN.test(path)) throw new Error(`读取 ${file} 失败：${reason}`, { cause: error });
      console.error(`跳过读不出来的 ${file}：${reason}`);
      summary.broken.push(path);
      continue;
    }
    if (db.has(path)) {
      // 上次搬完、还没来得及挪走就断了：内容一样，这次挪走就好
      const same = isDeepStrictEqual(current(db, path), value);
      if (same) done.push(path);
      else if (!overwrite) summary.ignored.push(path);
      if (same || !overwrite) continue;
    }
    db.transaction(() => {
      // 闲置压缩、重启续跑看「最后什么时候写的」，跟着文件的时间
      const at = Math.round(statSync(file).mtimeMs);
      if (isLogFile(path)) db.replaceRawLines(path, value as string[], at);
      else db.write(path, value, at);
      if (!isDeepStrictEqual(current(db, path), value)) throw new Error(`${file} 导入数据库后核对不上，已撤销，旧文件没有动。`);
    });
    done.push(path);
    summary.imported += 1;
  }
  // 旧文件挪走之前，数据库里的要真的写到盘上
  db.sync();
  if (options.from) {
    db.remove(IMPORTING);
    return summary;
  }
  if (done.length) {
    summary.backupDir = join(home, `${JSON_BACKUP_PREFIX}${new Date().toISOString().replace(/[:.]/g, "-")}`);
    for (const path of done) {
      const target = join(summary.backupDir, path);
      mkdirSync(dirname(target), { recursive: true });
      try {
        renameSync(join(home, path), target);
      } catch (error) {
        // 助手目录是指到别的盘的符号链接：换成复制再删
        if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
        copyFileSync(join(home, path), target);
        rmSync(join(home, path));
      }
    }
    // 自带密码库随后由 passwords.ts 自己搬，插件也会换成新版的。各留一份，这个文件夹整个复制回去才能退回旧版
    for (const dir of ["plugins/vault", "plugin-data/vault"]) {
      if (existsSync(join(home, dir))) cpSync(join(home, dir), join(summary.backupDir, dir), { recursive: true });
    }
    chmodSync(summary.backupDir, 0o700);
    // 和布局迁移的备份用同一种标记，自动清理按它里面的时间删
    writeFileSync(join(summary.backupDir, BACKUP_MARKER), `${JSON.stringify({ version: 1, createdAt: new Date().toISOString(), files: done.length })}\n`);
  }
  db.remove(IMPORTING);
  if (summary.imported) console.log(`数据已搬进数据库：${summary.imported} 份，旧文件在 ${relative(home, summary.backupDir!)}/`);
  for (const path of summary.ignored) console.error(`${join(home, path)} 没有使用：这份数据已经在数据库里，内容和文件不一样。要用文件里的内容，运行 hob db import。`);
  return summary;
}

export interface DataFile {
  path: string;
  at?: number;
  size: number;
  /** 内容，一段一段给：会话能有几百 MB，不整份装进内存 */
  content(): Iterable<Buffer>;
}

/** 数据库里的内容，按原来的路径和格式一份一份给出来。keep 可以只挑一部分。 */
export function* jsonFilesOf(db: UserDb, keep: (path: string) => boolean = () => true): Generator<DataFile> {
  for (const { path, kind, bytes } of db.paths()) {
    // 路径来自数据库，按同一张表再认一次，写不到目标目录外面去
    if (!isDataFile(path) || path.split("/").includes("..") || !keep(path)) continue;
    const at = db.updatedAt(path);
    if (kind === "log") {
      yield { path, at, size: bytes, content: () => logContent(db, path) };
    } else {
      const content = Buffer.from(`${JSON.stringify(db.read(path, null), null, 2)}\n`, "utf8");
      yield { path, at, size: content.length, content: () => [content] };
    }
  }
}

function* logContent(db: UserDb, path: string): Generator<Buffer> {
  for (let after = 0, done = false; !done;) {
    const chunk = db.chunk(path, { after }, 1024 * 1024);
    yield Buffer.from(chunk.lines.map((line) => `${line.data}\n`).join(""), "utf8");
    after = chunk.lines.at(-1)?.seq ?? after;
    done = chunk.done;
  }
}

/** 把数据库里的内容写成原来的文件；密钥是明文，只给自己读写。 */
export function exportJsonFiles(db: UserDb, target: string): string[] {
  const written: string[] = [];
  for (const { path, at, content } of jsonFilesOf(db)) {
    const file = join(target, path);
    mkdirSync(dirname(file), { recursive: true });
    // 先删再建：原来那里是符号链接也不会顺着写到别处去
    rmSync(file, { force: true });
    const fd = openSync(file, "wx", isSealedFile(path) ? 0o600 : 0o644);
    try {
      for (const part of content()) writeSync(fd, part);
    } finally {
      closeSync(fd);
    }
    // 待办的「多久没更新」看写的时间，导回来时靠文件时间带着
    if (at !== undefined) utimesSync(file, new Date(at), new Date(at));
    written.push(path);
  }
  return written;
}
