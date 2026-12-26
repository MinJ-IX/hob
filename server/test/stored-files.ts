// 测试里像读写文件一样看数据库里的数据：路径照旧写成 HOB_HOME 下的 JSON 文件，不是数据的路径原样交给 node:fs。
import * as fs from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { existingDb, userDb, type UserDb } from "../src/db.ts";
import { SessionLog } from "../src/session-log.ts";
import { isDataFile, isLogFile } from "../src/storage-map.ts";

/** 从上往下找第一个「剩下的部分是一份数据」的目录，那就是数据目录。 */
function locate(file: unknown): { home: string; path: string } | undefined {
  if (typeof file !== "string") return undefined;
  const parts = resolve(file).split("/");
  for (let at = 2; at < parts.length; at += 1) {
    const path = parts.slice(at).join("/");
    if (isDataFile(path)) return { home: parts.slice(0, at).join("/"), path };
  }
  // logAt 开在随便一个临时目录里的会话
  const home = dirname(resolve(file));
  return isLogFile(file) && existingDb(home)?.has(basename(file)) ? { home, path: basename(file) } : undefined;
}

/** 好的行；写坏的跳过，和启动时的导入一样。 */
const goodLines = (content: string): string[] => content.split("\n").filter((line) => { try { return line.trim() !== "" && JSON.parse(line) !== undefined; } catch { return false; } });

/** 这个文件路径上的会话记录。文件真在那里（测试自己写的）就先搬进来。 */
export function logAt(file: string): SessionLog {
  const found = locate(file) ?? { home: dirname(resolve(file)), path: basename(file) };
  if (!userDb(found.home).has(found.path) && fs.existsSync(file)) {
    userDb(found.home).replaceRawLines(found.path, goodLines(fs.readFileSync(file, "utf8")), Math.round(fs.statSync(file).mtimeMs));
  }
  return new SessionLog(found.home, found.path);
}

/** 会话记录对应的文件路径，给上面这几个函数用。 */
export const fileOf = (log: SessionLog): string => join(log.home, log.path);

const text = (db: UserDb, path: string): string => isLogFile(path)
  ? db.rawLines(path).map((line) => `${line}\n`).join("")
  : `${JSON.stringify(db.read(path, null), null, 2)}\n`;

export const readFileSync = ((file: string, ...rest: unknown[]) => {
  const found = locate(file);
  const db = found && existingDb(found.home);
  if (db?.has(found!.path)) return rest.length ? text(db, found!.path) : Buffer.from(text(db, found!.path));
  return (fs.readFileSync as (...args: unknown[]) => unknown)(file, ...rest);
}) as typeof fs.readFileSync;

export function existsSync(file: string): boolean {
  const found = locate(file);
  return Boolean(found && existingDb(found.home)?.has(found.path)) || fs.existsSync(file);
}

export const writeFileSync = ((file: string, content: string, ...rest: unknown[]) => {
  const found = locate(file);
  if (!found) return (fs.writeFileSync as (...args: unknown[]) => unknown)(file, content, ...rest);
  if (isLogFile(found.path)) userDb(found.home).replaceRawLines(found.path, goodLines(content));
  else userDb(found.home).write(found.path, JSON.parse(content));
}) as typeof fs.writeFileSync;

export const appendFileSync = ((file: string, content: string, ...rest: unknown[]) => {
  const found = locate(file);
  if (!found || !isLogFile(found.path)) return (fs.appendFileSync as (...args: unknown[]) => unknown)(file, content, ...rest);
  for (const line of goodLines(content)) userDb(found.home).append(found.path, JSON.parse(line));
}) as typeof fs.appendFileSync;

export const rmSync = ((file: string, ...rest: unknown[]) => {
  const found = locate(file);
  if (found) existingDb(found.home)?.remove(found.path);
  if (!found || fs.existsSync(file)) (fs.rmSync as (...args: unknown[]) => unknown)(file, ...rest);
}) as typeof fs.rmSync;

/** 数据库文件里真正躺着的字节：查明文密钥有没有落盘。 */
export const rawDb = (home: string): string =>
  ["hob.db", "hob.db-wal"].map((name) => join(home, "system", name)).filter((file) => fs.existsSync(file)).map((file) => fs.readFileSync(file, "latin1")).join("");

/** 只改最后写入时间。 */
export function utimesSync(file: string, atime: Date | number, mtime: Date | number): void {
  const found = locate(file);
  const db = found && existingDb(found.home);
  if (!db?.has(found!.path)) return fs.utimesSync(file, atime, mtime);
  const at = mtime instanceof Date ? mtime.getTime() : mtime * 1000;
  const lines = db.rawLines(found!.path);
  db.remove(found!.path);
  db.replaceRawLines(found!.path, lines, at);
}

/** 只管得到写入时间：数据没有自己的文件，权限、大小看不了。 */
export function mtimeOf(file: string): number | undefined {
  const found = locate(file);
  return found && existingDb(found.home)?.updatedAt(found.path);
}
