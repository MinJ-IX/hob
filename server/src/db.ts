// 一个用户的结构化数据，存在 SQLite 里（HOB_HOME/system/hob.db）。
//
// 键沿用以前 JSON 文件的相对路径：dir 是目录（"assistants/hob"），name 是文件名（"approvals.json"）。
// 迁移、导出、备份因此只要一张对照表（storage-map.ts），归档助手就是改 dir 的前缀。
//
// 接口是同步的，读写的永远是这一份。服务器部署配了 PostgreSQL 时，每次改动在同一个事务里再记一条到 outbox，
// 由 db-remote.ts 按顺序补交过去；补交前断电也不会丢，下次启动接着交。
import { createRequire } from "node:module";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";
import { isItemFile, isSealedFile } from "./storage-map.ts";
import { sealer, type Sealer } from "./storage-seal.ts";

/** 一次改动。换数据库时，驱动只要会执行这几种。 */
export type DbOp =
  | { op: "put"; dir: string; name: string; id: string; seq: number; data: string; at: number }
  | { op: "delete"; dir: string; name: string; id?: string }
  | { op: "put-line"; dir: string; name: string; seq: number; data: string; at: number }
  /** 删掉 seq 不小于 from 的行 */
  | { op: "cut-log"; dir: string; name: string; from: number; at: number }
  | { op: "delete-dir"; dir: string }
  | { op: "move-dir"; from: string; to: string };

/** 和 PostgreSQL 对账用：writer 是这份副本的编号，空串是说正在从那边拉、还没拉完；seq 是最后一条待补交改动的编号。 */
export interface SyncState {
  writer: string;
  seq: number;
}

/** 一份日志现在的样子：rev 没变就只在 seq 后面多了行，变了说明旧的行改过、整份换过；at 是最后一次写的时间。 */
export interface LogStat {
  rev: number;
  seq: number;
  at: number;
}

const SQLITE_BUSY = 5;
const SCHEMA_VERSION = 2;
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS records (
    dir TEXT NOT NULL, name TEXT NOT NULL, id TEXT NOT NULL,
    seq INTEGER NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY (dir, name, id)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS records_by_name ON records (name, id);
  CREATE TABLE IF NOT EXISTS logs (
    id INTEGER PRIMARY KEY, dir TEXT NOT NULL, name TEXT NOT NULL, rev INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    UNIQUE (dir, name)
  );
  CREATE TABLE IF NOT EXISTS log_lines (
    log INTEGER NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY (log, seq)
  );
  CREATE TABLE IF NOT EXISTS sync (writer TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, op TEXT NOT NULL);
`;

/** node:sqlite 在 Node 22 上每次加载都会打一行「实验功能」的警告，用户看了只会疑惑；只滤掉这一条。 */
export function loadSqlite(): typeof import("node:sqlite") {
  const original = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (String(warning).includes("SQLite is an experimental feature")) return;
    (original as (...args: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    return createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  } catch (error) {
    throw new Error(`这个版本的 Node（${process.version}）没有内置 SQLite。Hob 需要 Node 22.13 或更新的版本。`, { cause: error });
  } finally {
    process.emitWarning = original;
  }
}

/** 目录前缀的范围：parent/ 开头的都在 [parent + "/", parent + "0") 里，"0" 是 "/" 的后一个字符。 */
const under = (dir: string): [string, string] => (dir ? [`${dir}/`, `${dir}0`] : ["", "\u{10ffff}"]);

function split(path: string): [dir: string, name: string] {
  const at = path.lastIndexOf("/");
  return at < 0 ? ["", path] : [path.slice(0, at), path.slice(at + 1)];
}

/** 能一条一条存的数组：每条都有不重复的字符串 id。不满足就整份存，保证读出来和写进去一样。 */
function itemIds(value: unknown[]): string[] | undefined {
  const ids = value.map((item) => (item as { id?: unknown } | null)?.id);
  return ids.every((id): id is string => typeof id === "string" && id !== "") && new Set(ids).size === ids.length ? ids : undefined;
}

export class UserDb {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private depth = 0;
  /** 这一次提交里有没有记进 outbox 的 */
  private queued = false;
  private tracked = false;
  /** 有新的改动等着补交。 */
  onQueued?: () => void;

  /** file 不填就是内存库（测试用）。 */
  constructor(private readonly file?: string, private readonly seal?: Sealer) {
    const { DatabaseSync } = loadSqlite();
    if (file) mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file ?? ":memory:");
    if (file) chmodSync(file, 0o600);
    this.db.exec("PRAGMA busy_timeout = 5000");
    // 网络盘上开不了 WAL 时 SQLite 会留在原来的模式，照样能用，只是写的时候别的进程要等
    if (file) this.useWal();
    this.db.exec("PRAGMA synchronous = NORMAL");
    const version = Number((this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
    if (version > SCHEMA_VERSION) {
      this.db.close();
      throw new Error(`数据库 ${file} 是更新版本的 Hob 建的（结构版本 ${version}，这个版本只认到 ${SCHEMA_VERSION}）。请升级 Hob。`);
    }
    if (version < SCHEMA_VERSION) this.db.exec(`BEGIN IMMEDIATE; ${SCHEMA} PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT`);
    this.tracked = this.syncState() !== undefined;
  }

  /** 几个进程同时第一次打开同一个新库时，切 WAL 马上报忙，不理 busy_timeout，所以在这里等 */
  private useWal(): void {
    for (const until = Date.now() + 5_000; ;) {
      try { return this.db.exec("PRAGMA journal_mode = WAL"); }
      catch (error) {
        if ((error as { errcode?: number }).errcode !== SQLITE_BUSY || Date.now() > until) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
  }

  private closed = false;
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.statements.clear();
    this.db.close();
  }

  private statement(sql: string): StatementSync {
    let found = this.statements.get(sql);
    if (!found) this.statements.set(sql, (found = this.db.prepare(sql)));
    return found;
  }
  private all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.statement(sql).all(...params) as T[];
  }
  private one<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.statement(sql).get(...params) as T | undefined;
  }

  /** 里面的改动一起成功或一起不算；可以嵌套，最外层提交。 */
  transaction<T>(run: () => T): T {
    if (this.depth > 0) return run();
    this.db.exec("BEGIN IMMEDIATE");
    this.depth = 1;
    let result: T;
    try {
      result = run();
      this.db.exec("COMMIT");
    } catch (error) {
      this.queued = false;
      this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.depth = 0;
    }
    if (this.queued) {
      this.queued = false;
      this.onQueued?.();
    }
    return result;
  }

  /** 所有改动都走这里；要补交给 PostgreSQL 的，同一个事务里记进 outbox。 */
  private apply(op: DbOp): void {
    this.transaction(() => {
      switch (op.op) {
        case "put":
          this.statement(`INSERT INTO records (dir, name, id, seq, data, updated_at) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT (dir, name, id) DO UPDATE SET seq = excluded.seq, data = excluded.data, updated_at = excluded.updated_at`)
            .run(op.dir, op.name, op.id, op.seq, op.data, op.at);
          break;
        case "delete":
          if (op.id === undefined) this.statement("DELETE FROM records WHERE dir = ? AND name = ?").run(op.dir, op.name);
          else this.statement("DELETE FROM records WHERE dir = ? AND name = ? AND id = ?").run(op.dir, op.name, op.id);
          break;
        case "put-line":
          this.putLine(op);
          break;
        case "cut-log":
          this.cutLog(op);
          break;
        case "delete-dir":
          this.statement("DELETE FROM log_lines WHERE log IN (SELECT id FROM logs WHERE dir = ? OR (dir >= ? AND dir < ?))").run(op.dir, ...under(op.dir));
          for (const table of ["records", "logs"]) this.statement(`DELETE FROM ${table} WHERE dir = ? OR (dir >= ? AND dir < ?)`).run(op.dir, ...under(op.dir));
          break;
        case "move-dir":
          for (const table of ["records", "logs"]) {
            this.statement(`UPDATE ${table} SET dir = ? || substr(dir, LENGTH(?) + 1) WHERE dir = ? OR (dir >= ? AND dir < ?)`)
              .run(op.to, op.from, op.from, ...under(op.from));
          }
          break;
      }
      if (!this.tracked) return;
      this.statement("INSERT INTO outbox (op) VALUES (?)").run(JSON.stringify(op));
      this.queued = true;
    });
  }

  private logId(dir: string, name: string): number | undefined {
    return this.one<{ id: number }>("SELECT id FROM logs WHERE dir = ? AND name = ?", dir, name)?.id;
  }

  /** 写一行；那一行已经有了就换掉，rev 加一（只往后加不动它，增量读的一方靠它知道旧行变没变）。 */
  private putLine({ dir, name, seq, data, at }: { dir: string; name: string; seq: number; data: string; at: number }): void {
    let log = this.logId(dir, name);
    if (log === undefined) log = Number(this.statement("INSERT INTO logs (dir, name, rev, updated_at) VALUES (?, ?, ?, ?)").run(dir, name, Date.now(), at).lastInsertRowid);
    else this.statement("UPDATE logs SET rev = rev + ?, updated_at = ? WHERE id = ?").run(seq <= this.lastSeqOf(log) ? 1 : 0, at, log);
    this.statement("INSERT INTO log_lines (log, seq, data) VALUES (?, ?, ?) ON CONFLICT (log, seq) DO UPDATE SET data = excluded.data").run(log, seq, data);
  }

  /** 删掉 seq 不小于 from 的行；从 0 开始就是整份删掉。 */
  private cutLog({ dir, name, from, at }: { dir: string; name: string; from: number; at: number }): void {
    const log = this.logId(dir, name);
    if (log === undefined) return;
    this.statement("DELETE FROM log_lines WHERE log = ? AND seq >= ?").run(log, from);
    if (from <= 0) this.statement("DELETE FROM logs WHERE id = ?").run(log);
    else this.statement("UPDATE logs SET rev = rev + 1, updated_at = ? WHERE id = ?").run(at, log);
  }

  private lastSeqOf(log: number): number {
    return this.one<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM log_lines WHERE log = ?", log)?.seq ?? 0;
  }

  private encode(path: string, value: unknown): string {
    const json = JSON.stringify(value);
    if (json === undefined) throw new Error(`${path} 要存的内容不是 JSON`);
    return this.seal && isSealedFile(path) ? this.seal.seal(json) : json;
  }
  private decode<T>(path: string, data: string): T {
    try {
      return JSON.parse(this.seal && isSealedFile(path) ? this.seal.open(data) : data) as T;
    } catch (error) {
      throw new Error(`读取 ${path} 失败：${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }


  // ---------- 一份一份的 ----------

  has(path: string): boolean {
    const [dir, name] = split(path);
    return this.one("SELECT 1 FROM records WHERE dir = ? AND name = ? LIMIT 1", dir, name) !== undefined
      || this.one("SELECT 1 FROM logs WHERE dir = ? AND name = ? LIMIT 1", dir, name) !== undefined;
  }

  /** 整份读出来；没有就给 fallback。 */
  read<T>(path: string, fallback: T): T {
    const [dir, name] = split(path);
    const rows = this.all<{ id: string; data: string }>("SELECT id, data FROM records WHERE dir = ? AND name = ? ORDER BY seq", dir, name);
    if (!rows.length) return fallback;
    if (rows[0]!.id === "") return this.decode<T>(path, rows[0]!.data);
    return rows.map((row) => this.decode(path, row.data)) as T;
  }

  /** 最后一次写的时间（毫秒）；没有这份数据就没有。 */
  updatedAt(path: string): number | undefined {
    const [dir, name] = split(path);
    return this.one<{ at: number | null }>("SELECT MAX(updated_at) AS at FROM records WHERE dir = ? AND name = ?", dir, name)?.at ?? this.logStat(path)?.at;
  }

  /** 整份写进去。按条存的数组只动有变化的那几条；整份存的每次都更新时间，内容没变也算写过一次。 */
  write(path: string, value: unknown, at = Date.now()): void {
    const [dir, name] = split(path);
    const ids = isItemFile(path) && Array.isArray(value) && value.length ? itemIds(value) : undefined;
    const old = new Map(this.all<{ id: string; seq: number; data: string }>("SELECT id, seq, data FROM records WHERE dir = ? AND name = ?", dir, name).map((row) => [row.id, row]));
    this.transaction(() => {
      let last = 0;
      for (const [index, id] of (ids ?? [""]).entries()) {
        const before = old.get(id);
        old.delete(id);
        const data = this.encode(path, ids ? (value as unknown[])[index] : value);
        const seq = before && before.seq > last ? before.seq : last + 1;
        last = seq;
        if (!ids || before?.seq !== seq || before.data !== data) this.apply({ op: "put", dir, name, id, seq, data, at });
      }
      for (const id of old.keys()) this.apply({ op: "delete", dir, name, id });
    });
  }

  remove(path: string): void {
    const [dir, name] = split(path);
    this.transaction(() => {
      if (this.one("SELECT 1 FROM records WHERE dir = ? AND name = ? LIMIT 1", dir, name)) this.apply({ op: "delete", dir, name });
      if (this.one("SELECT 1 FROM logs WHERE dir = ? AND name = ? LIMIT 1", dir, name)) this.apply({ op: "cut-log", dir, name, from: 0, at: Date.now() });
    });
  }

  // ---------- 数组里的一条 ----------

  /** 存一条：同 id 的换掉，放到最后。 */
  putItem(path: string, item: { id: string }): void {
    const [dir, name] = split(path);
    this.transaction(() => {
      // 空数组，或者有的条目没有 id、整份存着：并进去整份重写
      if (this.one("SELECT 1 FROM records WHERE dir = ? AND name = ? AND id = ''", dir, name)) {
        this.write(path, [...this.read<{ id: string }[]>(path, []).filter((old) => old?.id !== item.id), item]);
        return;
      }
      this.apply({ op: "put", dir, name, id: item.id, seq: this.one<{ seq: number }>("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM records WHERE dir = ? AND name = ?", dir, name)!.seq, data: this.encode(path, item), at: Date.now() });
    });
  }

  removeItem(path: string, id: string): void {
    const [dir, name] = split(path);
    this.transaction(() => {
      if (this.one("SELECT 1 FROM records WHERE dir = ? AND name = ? AND id = ''", dir, name)) {
        const list = this.read<{ id: string }[]>(path, []);
        const next = list.filter((item) => item?.id !== id);
        if (next.length !== list.length) this.write(path, next);
        return;
      }
      if (!this.one("SELECT 1 FROM records WHERE dir = ? AND name = ? AND id = ?", dir, name, id)) return;
      this.apply({ op: "delete", dir, name, id });
      // 删完最后一条，留一份空数组：有过这份数据和从来没有是两回事
      if (!this.has(path)) this.write(path, []);
    });
  }

  /** 各个目录里叫这个名字的，一条一条给出来（同一个助手的挨在一起，按存进去的先后）。 */
  items<T>(name: string, parent = ""): { dir: string; at: number; item: T }[] {
    return this.all<{ dir: string; id: string; data: string; at: number }>(
      "SELECT dir, id, data, updated_at AS at FROM records WHERE name = ? AND dir >= ? AND dir < ? ORDER BY dir, seq", name, ...under(parent),
    ).flatMap((row) => {
      const value = this.decode<T | T[]>(row.dir ? `${row.dir}/${name}` : name, row.data);
      return (row.id === "" && Array.isArray(value) ? value : [value as T]).map((item) => ({ dir: row.dir, at: row.at, item }));
    });
  }

  /** 各个目录里 id 是这个的那几条（正常只有一条）。 */
  itemsById<T>(name: string, id: string): { dir: string; at: number; item: T }[] {
    const direct = this.all<{ dir: string; data: string; at: number }>("SELECT dir, data, updated_at AS at FROM records WHERE name = ? AND id = ?", name, id)
      .map((row) => ({ dir: row.dir, at: row.at, item: this.decode<T>(`${row.dir}/${name}`, row.data) }));
    const whole = this.all<{ dir: string; data: string; at: number }>("SELECT dir, data, updated_at AS at FROM records WHERE name = ? AND id = ''", name)
      .flatMap((row) => {
        const list = this.decode<unknown>(`${row.dir}/${name}`, row.data);
        return Array.isArray(list) ? list.filter((item) => item?.id === id).map((item) => ({ dir: row.dir, at: row.at, item: item as T })) : [];
      });
    return [...direct, ...whole];
  }

  // ---------- 只追加的 ----------

  append(path: string, line: unknown): void {
    const [dir, name] = split(path);
    this.transaction(() => this.apply({ op: "put-line", dir, name, seq: (this.logStat(path)?.seq ?? 0) + 1, data: this.encode(path, line), at: Date.now() }));
  }

  /** 按先后给出每一行；limit 只要最后几行。整份的一行一行读：原文用完就放掉，不和结果一起占着内存。 */
  lines<T>(path: string, limit?: number): T[] {
    if (limit !== undefined) return this.rawLines(path, limit).map((line) => this.decode<T>(path, line));
    const log = this.logId(...split(path)), out: T[] = [];
    if (log === undefined) return out;
    for (const row of this.statement("SELECT data FROM log_lines WHERE log = ? ORDER BY seq").iterate(log) as IterableIterator<{ data: string }>) out.push(this.decode<T>(path, row.data));
    return out;
  }

  /** 第 seq 行的 JSON 原文。 */
  rawLine(path: string, seq: number): string | undefined {
    const log = this.logId(...split(path));
    return log === undefined ? undefined : this.one<{ data: string }>("SELECT data FROM log_lines WHERE log = ? AND seq = ?", log, seq)?.data;
  }

  /** 每一行存着的 JSON 原文。 */
  rawLines(path: string, limit?: number): string[] {
    const log = this.logId(...split(path));
    if (log === undefined) return [];
    const rows = limit === undefined
      ? this.all<{ data: string }>("SELECT data FROM log_lines WHERE log = ? ORDER BY seq", log)
      : this.all<{ data: string }>("SELECT data FROM log_lines WHERE log = ? ORDER BY seq DESC LIMIT ?", log, limit).reverse();
    return rows.map((row) => row.data);
  }

  /**
   * 读一段原文，够 size 个字符就停（至少一行），按先后排。after 是从这个 seq 后面往后读，before 是从这个 seq 前面往回读。
   * done 是说这个方向上没有了。长日志一段一段地读：不用整份装进内存，段和段之间可以让别的请求先跑。
   */
  chunk(path: string, range: { after: number } | { before: number }, size: number): { lines: { seq: number; data: string }[]; done: boolean } {
    const log = this.logId(...split(path));
    if (log === undefined) return { lines: [], done: true };
    const forward = "after" in range;
    const rows = this.statement(`SELECT seq, data FROM log_lines WHERE log = ? AND seq ${forward ? ">" : "<"} ? ORDER BY seq ${forward ? "" : "DESC"}`)
      .iterate(log, forward ? range.after : range.before) as IterableIterator<{ seq: number; data: string }>;
    const lines: { seq: number; data: string }[] = [];
    let done = true;
    let read = 0;
    for (const row of rows) {
      if (read >= size && lines.length) {
        done = false;
        break;
      }
      lines.push(row);
      read += row.data.length;
    }
    return { lines: forward ? lines : lines.reverse(), done };
  }

  /** 没有这份就没有。 */
  logStat(path: string): LogStat | undefined {
    const row = this.one<{ id: number; rev: number; at: number }>("SELECT id, rev, updated_at AS at FROM logs WHERE dir = ? AND name = ?", ...split(path));
    return row && { rev: row.rev, seq: this.lastSeqOf(row.id), at: row.at };
  }

  /** 所有日志现在的样子，按路径排。 */
  allLogs(): (LogStat & { path: string })[] {
    return this.all<LogStat & { dir: string; name: string }>("SELECT dir, name, rev, updated_at AS at, COALESCE((SELECT MAX(seq) FROM log_lines WHERE log = logs.id), 0) AS seq FROM logs ORDER BY dir, name")
      .map(({ dir, name, rev, seq, at }) => ({ path: dir ? `${dir}/${name}` : name, rev, seq, at }));
  }

  /** 这个目录里各份日志的名字，按名字排。 */
  logNames(dir: string): string[] {
    return this.all<{ name: string }>("SELECT name FROM logs WHERE dir = ? ORDER BY name", dir).map((row) => row.name);
  }

  /** 整份换掉；没变的行不动。 */
  replaceLines(path: string, lines: unknown[], at?: number): void {
    this.replaceRawLines(path, lines.map((line) => this.encode(path, line)), at);
  }

  /** 每行已经是 JSON 原文的整份换掉：导入时一个字节都不改。 */
  replaceRawLines(path: string, lines: string[], at = Date.now()): void {
    const [dir, name] = split(path);
    const log = this.logId(dir, name);
    const old = log === undefined ? [] : this.all<{ seq: number; data: string }>("SELECT seq, data FROM log_lines WHERE log = ? ORDER BY seq", log);
    this.transaction(() => {
      let last = 0;
      lines.forEach((data, index) => {
        const before = old[index];
        last = before?.seq ?? last + 1;
        if (before?.data !== data) this.apply({ op: "put-line", dir, name, seq: last, data, at });
      });
      if (old.length > lines.length) this.apply({ op: "cut-log", dir, name, from: last + 1, at });
    });
  }

  // ---------- 目录 ----------

  /** parent 下面任意一层里有 name 这份数据的目录，按名字排。 */
  allDirs(parent: string, name: string): string[] {
    return this.all<{ dir: string }>("SELECT DISTINCT dir FROM records WHERE name = ? AND dir >= ? AND dir < ? ORDER BY dir", name, ...under(parent)).map((row) => row.dir);
  }

  /** parent 下一层里有 name 这份数据的目录名，按名字排。 */
  dirs(parent: string, name: string): string[] {
    const skip = parent ? parent.length + 1 : 0;
    return this.allDirs(parent, name).map((dir) => dir.slice(skip)).filter((rest) => rest !== "" && !rest.includes("/"));
  }

  removeDir(dir: string): void {
    if (this.dirHasData(dir)) this.apply({ op: "delete-dir", dir });
  }

  moveDir(from: string, to: string): void {
    if (this.dirHasData(from)) this.apply({ op: "move-dir", from, to });
  }

  private dirHasData(dir: string): boolean {
    return ["records", "logs"].some((table) => this.one(`SELECT 1 FROM ${table} WHERE dir = ? OR (dir >= ? AND dir < ?) LIMIT 1`, dir, ...under(dir)) !== undefined);
  }

  // ---------- 整库 ----------

  /** 每一份数据的路径、种类和字节数（导出、备份、存储统计用）；日志按写成文件算，每行带一个换行。 */
  paths(): { path: string; kind: "records" | "log"; bytes: number }[] {
    const list = (kind: "records" | "log", sql: string) => this.all<{ dir: string; name: string; bytes: number }>(sql)
      .map((row) => ({ path: row.dir ? `${row.dir}/${row.name}` : row.name, kind, bytes: row.bytes }));
    return [
      ...list("records", "SELECT dir, name, SUM(LENGTH(CAST(data AS BLOB))) AS bytes FROM records GROUP BY dir, name ORDER BY dir, name"),
      ...list("log", `SELECT dir, name, COALESCE((SELECT SUM(LENGTH(CAST(data AS BLOB)) + 1) FROM log_lines WHERE log = logs.id), 0) AS bytes FROM logs ORDER BY dir, name`),
    ];
  }

  /** 每一份数据多大，和 paths 算的一样，一份一份算：几 GB 的对话一口气加完要好几秒，中间让别的请求先跑。 */
  async *sizes(): AsyncGenerator<{ path: string; bytes: number }> {
    yield* this.all<{ path: string; bytes: number }>("SELECT CASE dir WHEN '' THEN name ELSE dir || '/' || name END AS path, SUM(LENGTH(CAST(data AS BLOB))) AS bytes FROM records GROUP BY dir, name");
    for (const { path } of this.closed ? [] : this.allLogs()) {
      await nextTurn();
      if (this.closed) return;
      const log = this.logId(...split(path));
      if (log !== undefined) yield { path, bytes: this.one<{ bytes: number }>("SELECT COALESCE(SUM(LENGTH(CAST(data AS BLOB)) + 1), 0) AS bytes FROM log_lines WHERE log = ?", log)!.bytes };
    }
  }

  // ---------- 和 PostgreSQL 对账（db-remote.ts 用） ----------

  /** 没和 PostgreSQL 对过账的就没有。 */
  syncState(): SyncState | undefined {
    const row = this.one<{ writer: string }>("SELECT writer FROM sync");
    return row && { writer: row.writer, seq: this.one<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = 'outbox'")?.seq ?? 0 };
  }

  /** 从现在起改动都记进 outbox；填 undefined 是不再补交，待补交的也不要了。 */
  track(writer: string | undefined): void {
    this.transaction(() => {
      this.db.exec("DELETE FROM sync");
      if (writer === undefined) this.db.exec("DELETE FROM outbox");
      else this.statement("INSERT INTO sync (writer) VALUES (?)").run(writer);
    });
    this.tracked = writer !== undefined;
  }

  /** 最早的一批待补交改动，够 size 个字符就停（至少一条）。 */
  outbox(size: number): { seq: number; op: DbOp }[] {
    const batch: { seq: number; op: DbOp }[] = [];
    let read = 0;
    for (const row of this.statement("SELECT seq, op FROM outbox ORDER BY seq").iterate() as IterableIterator<{ seq: number; op: string }>) {
      if (read >= size && batch.length) break;
      batch.push({ seq: row.seq, op: JSON.parse(row.op) as DbOp });
      read += row.op.length;
    }
    return batch;
  }

  /** 到这一条为止都交到了。 */
  sent(seq: number): void {
    this.statement("DELETE FROM outbox WHERE seq <= ?").run(seq);
  }

  /** 库里现在的全部内容，写成改动一条一条给出来。 */
  *everything(): Generator<DbOp> {
    for (const row of this.statement("SELECT dir, name, id, seq, data, updated_at AS at FROM records").iterate() as IterableIterator<Omit<DbOp & { op: "put" }, "op">>) yield { op: "put", ...row };
    for (const row of this.statement("SELECT dir, name, seq, data, updated_at AS at FROM log_lines JOIN logs ON logs.id = log_lines.log ORDER BY logs.id, seq").iterate() as IterableIterator<Omit<DbOp & { op: "put-line" }, "op">>) yield { op: "put-line", ...row };
  }

  /** 照着改动做一遍，不记进 outbox：从 PostgreSQL 拉过来的内容用它写。 */
  replay(ops: DbOp[]): void {
    const tracked = this.tracked;
    this.tracked = false;
    try {
      this.transaction(() => ops.forEach((op) => this.apply(op)));
    } finally {
      this.tracked = tracked;
    }
  }

  /**
   * 现在这一刻的只读副本：备份要读很久，期间照常能写，副本里看到的不变。用完要 close。
   */
  snapshot(): UserDb {
    if (!this.file) throw new Error("内存库没有第二个连接，做不了副本");
    const copy = new UserDb(this.file, this.seal);
    copy.db.exec("BEGIN");
    // 读第一下时才定住
    copy.db.prepare("SELECT COUNT(*) FROM logs").get();
    return copy;
  }

  /** 到这里为止写的都落到盘上：平时断电可能丢掉最后几次提交（不会坏），要删掉别处的那份之前先调它。 */
  sync(): void {
    if (this.file) this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }

  /** 清空（恢复备份之前）。 */
  clear(): void {
    this.transaction(() => {
      for (const { path, kind } of this.paths()) {
        const [dir, name] = split(path);
        this.apply(kind === "log" ? { op: "cut-log", dir, name, from: 0, at: Date.now() } : { op: "delete", dir, name });
      }
    });
  }
}

// ---------- 数据目录 → 数据库 ----------

export const dbFile = (home: string): string => join(home, "system", "hob.db");

const opened = new Map<string, UserDb>();

/** 这个数据目录的数据库。同一个目录在进程里只开一份。 */
export function userDb(home: string): UserDb {
  const key = resolve(home);
  let db = opened.get(key);
  if (!db) opened.set(key, (db = new UserDb(dbFile(key), sealer(key))));
  return db;
}

/** 只读取、不新建：命令行在 Hob 没装好或还没迁移时用。 */
export function existingDb(home: string): UserDb | undefined {
  return opened.has(resolve(home)) || existsSync(dbFile(home)) ? userDb(home) : undefined;
}

/** 数据库里整存整取的一份，用起来像以前的一个 JSON 文件。 */
export interface DataDoc {
  read<T>(fallback: T): T;
  write(value: unknown): void;
  updatedAt(): number | undefined;
}

export function dataDoc(home: string, path: string): DataDoc {
  return {
    read: (fallback) => userDb(home).read(path, fallback),
    write: (value) => userDb(home).write(path, value),
    updatedAt: () => userDb(home).updatedAt(path),
  };
}

export function closeDb(home: string): void {
  const key = resolve(home);
  opened.get(key)?.close();
  opened.delete(key);
}
