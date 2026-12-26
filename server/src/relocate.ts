// 数据目录换了位置：搬进 Docker、在另一台机器上恢复备份、改了 HOB_HOME。
// 知识库、任务、应用、定时任务里记的都是完整路径，不改就全指着旧的地方。
import { existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { movesFile, writeAtomic } from "./config.ts";
import { userDb, type UserDb } from "./db.ts";
import { movesIndex, readJsonFile } from "./layout.ts";
import { importJsonFiles } from "./storage-files.ts";

const BLOB = /^(\/.+)\/knowledge\/(?:blobs|pages)\/[0-9a-f]{64}(?:\.[^/]+)?$/;

/** 没记着原来在哪的（以前的版本不记，刚从备份恢复的不能信本机记的）：从任务自己的目录和知识库的文件看出来。 */
function homesIn(db: UserDb): string[] {
  const found = new Set<string>();
  for (const { path } of db.paths()) {
    if (path.endsWith("/job.json")) {
      const own = `/${path.slice(0, -"/job.json".length)}/work`, { cwd } = db.read<{ cwd?: string }>(path, {});
      if (cwd?.startsWith("/") && cwd.endsWith(own)) found.add(cwd.slice(0, -own.length));
    }
  }
  for (const entry of db.read<{ path?: string }[]>("knowledge/entries.json", [])) {
    const home = BLOB.exec(entry.path ?? "")?.[1];
    if (home) found.add(home);
  }
  return [...found];
}

/**
 * 每次启动都看一眼，没换就什么都不做。会话原文不改：里面的旧路径在取文件时靠 moves.json 换过来。
 * 用户自己的文件（技能脚本、项目）里写死的路径也不动。
 */
export function relocate(at: string): void {
  const home = resolve(at), file = movesFile(home), db = userDb(home);
  const stored = existsSync(file) ? readJsonFile<{ home?: string }>(file) : undefined;
  if (stored?.home === home) return;
  // 旧版的数据还是文件：先搬进数据库，不然看到的是空库，一份没改就记成改完了
  importJsonFiles(home, { db });
  const from = (stored?.home ? [stored.home] : homesIn(db)).filter((old) => old !== home);
  let entries = movesIndex(home).toJSON();
  if (from.length) {
    // 后面跟着的是数据目录里有的才换：旧目录叫 /data 这种名字时，文字里的 /data/别的 不是说它
    const own = new Set(readdirSync(home));
    const change = (old: string) => {
      const where = new RegExp(`(?:(?<=file://)|(?<![\\w./:-]))${old.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w.-])(?:(?=/([^/\\s"'\`)]+))|)`, "g");
      return (text: string) => text.replace(where, (found, next?: string) => (next === undefined || own.has(next) ? home : found));
    };
    const rewrite = from.map(change).reduce((first, then) => (text) => then(first(text)));
    const walk = (value: unknown): unknown => (typeof value === "string" ? rewrite(value)
      : Array.isArray(value) ? value.map(walk)
        : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item)])) : value);
    let count = 0;
    db.transaction(() => {
      for (const { path, kind } of db.paths()) {
        if (kind !== "records") continue;
        const before = db.read<unknown>(path, undefined), after = walk(before);
        if (JSON.stringify(before) === JSON.stringify(after)) continue;
        db.write(path, after, db.updatedAt(path));
        count += 1;
      }
    });
    const moved = (to: string): string => { const old = from.find((dir) => `${to}/`.startsWith(`${dir}/`)); return old ? home + to.slice(old.length) : to; };
    entries = [...entries.map((entry) => ({ from: entry.from, to: moved(entry.to) })), ...from.map((old) => ({ from: old, to: home }))];
    console.log(`数据目录从 ${from.join("、")} 换到了 ${home}，改好 ${count} 份记录里的路径`);
  }
  // 记录改完才记下新位置：中途断了，下次启动接着改
  writeAtomic(file, `${JSON.stringify({ version: 1, movedAt: new Date().toISOString(), ...stored, home, entries }, null, 2)}\n`);
}

/** 恢复备份以后：里面的路径可能是另一台机器的，下次启动重新看一遍。 */
export function forgetHome(home: string): void {
  const file = movesFile(home), stored = existsSync(file) ? readJsonFile<{ home?: string }>(file) : undefined;
  if (stored?.home) writeAtomic(file, `${JSON.stringify({ ...stored, home: undefined }, null, 2)}\n`);
}
