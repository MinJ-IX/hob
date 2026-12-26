// 服务器部署：数据保存在 PostgreSQL（HOB_DATABASE_URL），本机的 hob.db 是工作副本。
//
// 平时读写都在副本上，每次改动同一个事务里记进它的 outbox，这里按顺序补交，通常一秒内就到。
// PostgreSQL 一时连不上不影响使用，恢复以后接着交。
//
// 一个用户同一时间只有一份副本能写：hob_users 里记着是哪一份（writer）、交到了第几条（seq）。
// 换一台机器加载这个用户时，新的副本把 writer 换成自己的，旧的那份再来补交会被拒绝，不会互相盖掉。
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Pool } from "pg";
import { existingDb, userDb, type DbOp, type UserDb } from "./db.ts";
import { clearBucket, FILES_PENDING, openMirror, type FileMirror } from "./file-mirror.ts";
import { hostEnv } from "./user-context.ts";

/** pg 的连接和连接池都是这个样子。 */
export interface Sql {
  query<T = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: T[] }>;
}
export interface RemoteDb {
  /** 里面的几句一起成功或一起不算 */
  transaction<T>(run: (sql: Sql) => Promise<T>): Promise<T>;
}

/** 目录名按字节比较："a/" 到 "a0" 之间正好是 a 下面的全部。 */
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS hob_users (
    id TEXT PRIMARY KEY, writer TEXT NOT NULL, seq BIGINT NOT NULL, ready BOOLEAN NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS hob_records (
    user_id TEXT NOT NULL REFERENCES hob_users (id) ON DELETE CASCADE,
    dir TEXT COLLATE "C" NOT NULL, name TEXT COLLATE "C" NOT NULL, id TEXT COLLATE "C" NOT NULL,
    seq BIGINT NOT NULL, data TEXT NOT NULL, updated_at BIGINT NOT NULL,
    PRIMARY KEY (user_id, dir, name, id)
  );
  CREATE TABLE IF NOT EXISTS hob_logs (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES hob_users (id) ON DELETE CASCADE,
    dir TEXT COLLATE "C" NOT NULL, name TEXT COLLATE "C" NOT NULL, updated_at BIGINT NOT NULL,
    UNIQUE (user_id, dir, name)
  );
  CREATE TABLE IF NOT EXISTS hob_log_lines (
    log BIGINT NOT NULL REFERENCES hob_logs (id) ON DELETE CASCADE,
    seq BIGINT NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY (log, seq)
  );
`;

/** 一次补交、一次拉取大约这么多字符。 */
const BATCH = 1024 * 1024;
const RETRY_MS = [1_000, 5_000, 15_000, 30_000];

/** 建表；几个进程同时启动时一个一个来。 */
export async function prepareRemote(remote: RemoteDb): Promise<void> {
  await remote.transaction(async (sql) => {
    await sql.query("SELECT pg_advisory_xact_lock(480215)");
    await sql.query(SCHEMA);
  });
}

type Put = DbOp & { op: "put" };
type PutLine = DbOp & { op: "put-line" };

/** 同一个位置写了几次的只留最后一次：一条语句里不能把同一行改两遍。 */
const last = <T>(ops: T[], key: (op: T) => string): T[] => [...new Map(ops.map((op) => [key(op), op])).values()];

const UNDER = "user_id = $1 AND (dir = $2::text OR (dir >= $2::text || '/' AND dir < $2::text || '0'))";

/** 按顺序执行。连着的同一种合成一条语句，网络来回少。 */
async function applyOps(sql: Sql, user: string, ops: DbOp[]): Promise<void> {
  for (let from = 0, to = 0; from < ops.length; from = to) {
    const op = ops[from]!;
    to = from + 1;
    if (op.op === "put" || op.op === "put-line") while (ops[to]?.op === op.op) to += 1;
    switch (op.op) {
      case "put": {
        const rows = last(ops.slice(from, to) as Put[], (row) => JSON.stringify([row.dir, row.name, row.id]));
        await sql.query(
          `INSERT INTO hob_records (user_id, dir, name, id, seq, data, updated_at)
           SELECT $1, * FROM unnest($2::text[], $3::text[], $4::text[], $5::bigint[], $6::text[], $7::bigint[])
           ON CONFLICT (user_id, dir, name, id) DO UPDATE SET seq = excluded.seq, data = excluded.data, updated_at = excluded.updated_at`,
          [user, rows.map((row) => row.dir), rows.map((row) => row.name), rows.map((row) => row.id), rows.map((row) => row.seq), rows.map((row) => row.data), rows.map((row) => row.at)],
        );
        break;
      }
      case "put-line": {
        const rows = last(ops.slice(from, to) as PutLine[], (row) => JSON.stringify([row.dir, row.name, row.seq]));
        const logs = last(rows, (row) => JSON.stringify([row.dir, row.name]));
        await sql.query(
          `INSERT INTO hob_logs (user_id, dir, name, updated_at) SELECT $1, * FROM unnest($2::text[], $3::text[], $4::bigint[])
           ON CONFLICT (user_id, dir, name) DO UPDATE SET updated_at = excluded.updated_at`,
          [user, logs.map((row) => row.dir), logs.map((row) => row.name), logs.map((row) => row.at)],
        );
        await sql.query(
          `INSERT INTO hob_log_lines (log, seq, data)
           SELECT hob_logs.id, line.seq, line.data FROM unnest($2::text[], $3::text[], $4::bigint[], $5::text[]) AS line (dir, name, seq, data)
           JOIN hob_logs ON hob_logs.user_id = $1 AND hob_logs.dir = line.dir AND hob_logs.name = line.name
           ON CONFLICT (log, seq) DO UPDATE SET data = excluded.data`,
          [user, rows.map((row) => row.dir), rows.map((row) => row.name), rows.map((row) => row.seq), rows.map((row) => row.data)],
        );
        break;
      }
      case "delete":
        if (op.id === undefined) await sql.query("DELETE FROM hob_records WHERE user_id = $1 AND dir = $2 AND name = $3", [user, op.dir, op.name]);
        else await sql.query("DELETE FROM hob_records WHERE user_id = $1 AND dir = $2 AND name = $3 AND id = $4", [user, op.dir, op.name, op.id]);
        break;
      case "cut-log":
        if (op.from <= 0) await sql.query("DELETE FROM hob_logs WHERE user_id = $1 AND dir = $2 AND name = $3", [user, op.dir, op.name]);
        else {
          const { rows: [log] } = await sql.query<{ id: string }>("UPDATE hob_logs SET updated_at = $4 WHERE user_id = $1 AND dir = $2 AND name = $3 RETURNING id", [user, op.dir, op.name, op.at]);
          await sql.query("DELETE FROM hob_log_lines WHERE log = $1 AND seq >= $2", [log?.id, op.from]);
        }
        break;
      case "delete-dir":
        for (const table of ["hob_records", "hob_logs"]) await sql.query(`DELETE FROM ${table} WHERE ${UNDER}`, [user, op.dir]);
        break;
      case "move-dir":
        for (const table of ["hob_records", "hob_logs"]) await sql.query(`UPDATE ${table} SET dir = $3::text || substr(dir, length($2::text) + 1) WHERE ${UNDER}`, [user, op.from, op.to]);
        break;
    }
  }
}

/** 本机的数据整份交上去：第一次接 PostgreSQL，或者换了一个空的库。中途断了下次从头来。 */
async function pushAll(remote: RemoteDb, user: string, db: UserDb): Promise<void> {
  const writer = randomUUID();
  await remote.transaction(async (sql) => {
    await sql.query("DELETE FROM hob_users WHERE id = $1", [user]);
    await sql.query("INSERT INTO hob_users (id, writer, seq, ready) VALUES ($1, $2, 0, FALSE)", [user, writer]);
  });
  let batch: DbOp[] = [];
  let size = 0;
  const send = async () => {
    await remote.transaction((sql) => applyOps(sql, user, batch));
    batch = [];
    size = 0;
  };
  for (const op of db.everything()) {
    batch.push(op);
    size += "data" in op ? op.data.length : 0;
    if (size >= BATCH) await send();
  }
  await send();
  db.track(undefined);
  db.track(writer);
  await remote.transaction((sql) => sql.query("UPDATE hob_users SET seq = $2, ready = TRUE WHERE id = $1", [user, db.syncState()!.seq]));
}

/** PostgreSQL 里的整份拉下来，换掉本机的。中途断了，本机这份会标着「没拉完」，下次重新拉。 */
async function pullAll(remote: RemoteDb, home: string, user: string, db: UserDb): Promise<void> {
  mkdirSync(join(home, "system"), { recursive: true });
  writeFileSync(join(home, FILES_PENDING), "");
  db.track(undefined);
  db.track("");
  db.replay(db.paths().map(({ path, kind }): DbOp => {
    const at = path.lastIndexOf("/");
    const place = { dir: path.slice(0, Math.max(0, at)), name: path.slice(at + 1) };
    return kind === "log" ? { op: "cut-log", ...place, from: 0, at: 0 } : { op: "delete", ...place };
  }));
  const writer = randomUUID();
  await remote.transaction(async (sql) => {
    // 先占住：从这一刻起，别处的副本补交不进来，读到的就是最后的样子
    await sql.query("UPDATE hob_users SET writer = $2, seq = $3 WHERE id = $1", [user, writer, db.syncState()!.seq]);
    const read = async (op: "put" | "put-line", select: string) => {
      await sql.query(`DECLARE pull NO SCROLL CURSOR FOR ${select}`, [user]);
      for (;;) {
        const { rows } = await sql.query<Record<string, unknown>>("FETCH 200 FROM pull");
        if (!rows.length) break;
        db.replay(rows.map((row) => ({ ...row, op, seq: Number(row.seq), at: Number(row.at) }) as unknown as DbOp));
      }
      await sql.query("CLOSE pull");
    };
    await read("put", "SELECT dir, name, id, seq, data, updated_at AS at FROM hob_records WHERE user_id = $1");
    await read("put-line", "SELECT l.dir, l.name, x.seq, x.data, l.updated_at AS at FROM hob_logs l JOIN hob_log_lines x ON x.log = l.id WHERE l.user_id = $1 ORDER BY l.id, x.seq");
    // 本机先落盘、标成拉完，再提交占用
    db.track(writer);
    db.sync();
  });
}

class RemoteSync {
  private running?: Promise<void>;
  private again = false;
  private stopped = false;
  private hurry?: () => void;
  /** 别处加载了这个用户，这里不能再写了 */
  lost = false;

  constructor(private readonly remote: RemoteDb, private readonly user: string, private readonly db: UserDb, private readonly onLost?: () => void) {
    db.onQueued = () => this.kick();
    this.kick();
  }

  private kick(): void {
    this.again = true;
    this.running ??= this.drain();
  }

  private async drain(): Promise<void> {
    // 让 running 先记下，再开始
    await Promise.resolve();
    let failures = 0;
    try {
      while (this.again && !this.lost) {
        this.again = false;
        for (let batch; !this.lost && (batch = this.db.outbox(BATCH)).length;) {
          try {
            await this.send(batch);
            if (failures) console.log(`数据库恢复连接，用户 ${this.user} 的改动接着保存。`);
            failures = 0;
          } catch (error) {
            // 正在关：不再等了，没交完的留在 outbox 里
            if (this.stopped) throw error;
            if (!failures) console.error(`用户 ${this.user} 的改动暂时没能保存到数据库，会一直重试：`, error);
            await this.pause(RETRY_MS[Math.min(failures, RETRY_MS.length - 1)]!);
            failures += 1;
          }
        }
      }
    } finally {
      this.running = undefined;
    }
  }

  /** 等一会儿再试；要关了就马上试最后一次。 */
  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref();
      this.hurry = () => { clearTimeout(timer); resolve(); };
    });
  }

  private async send(batch: { seq: number; op: DbOp }[]): Promise<void> {
    const writer = this.db.syncState()!.writer;
    const seq = batch.at(-1)!.seq;
    const mine = await this.remote.transaction(async (sql) => {
      const { rows: [row] } = await sql.query<{ writer: string; seq: string }>("SELECT writer, seq FROM hob_users WHERE id = $1 FOR UPDATE", [this.user]);
      if (row?.writer !== writer) return false;
      // 上次交成功了、回话没收到：交过的不再做一遍
      const rest = batch.filter((item) => item.seq > Number(row.seq));
      if (!rest.length) return true;
      await applyOps(sql, this.user, rest.map((item) => item.op));
      await sql.query("UPDATE hob_users SET seq = $2, updated_at = now() WHERE id = $1", [this.user, seq]);
      return true;
    });
    if (mine) return this.db.sent(seq);
    this.lost = true;
    console.error(`用户 ${this.user} 已经在别处加载，这里停止保存。`);
    this.onLost?.();
  }

  /** 停下之前把剩下的交完；交不完的留在本机，下次加载时接着交。 */
  async close(): Promise<void> {
    this.stopped = true;
    this.hurry?.();
    this.kick();
    this.db.onQueued = undefined;
    await this.running;
  }
}

/** 让本机的副本和 PostgreSQL 一致，之后的改动开始补交。 */
export async function syncWith(remote: RemoteDb, home: string, user: string, onLost?: () => void): Promise<RemoteSync> {
  const db = userDb(home);
  const local = db.syncState();
  const { rows: [row] } = await remote.transaction((sql) => sql.query<{ writer: string; seq: string; ready: boolean }>("SELECT writer, seq, ready FROM hob_users WHERE id = $1", [user]));
  if (!row?.ready) {
    if (local?.writer === "") throw new Error(`数据库里没有用户 ${user} 的完整数据，本机数据也未同步完成。请检查 HOB_DATABASE_URL 是否指向原来的数据库。`);
    await pushAll(remote, user, db);
  } else if (local?.writer === row.writer && local.seq >= Number(row.seq)) {
    // 交过的不会再留在本机。数据库要的下一条本机已经没有了，就是它退回了旧的样子，接着交会一直缺中间那段
    if ((db.outbox(1)[0]?.seq ?? local.seq + 1) > Number(row.seq) + 1) {
      throw new Error(`用户 ${user} 在数据库中的数据早于本机记录，可能是数据库曾从备份恢复。如使用数据库中的数据，请将 ${join(home, "system", "hob.db")} 移走后再启动；如使用本机数据，请先在数据库中执行 DELETE FROM hob_users WHERE id = '${user}'，启动时会重新上传全部数据。`);
    }
    db.sent(Number(row.seq));
  } else {
    if (!local && db.paths().length) {
      throw new Error(`用户 ${user} 的数据同时存在于数据库和 ${home}（未连接过数据库），无法确定使用哪一份。如使用数据库中的数据，请将 ${join(home, "system", "hob.db")} 移走后再启动；如使用本机数据，请更换为空数据库。`);
    }
    // 别处用过了，这里没交上去的几条不能再盖过去：另存一份，别悄悄丢掉
    const unsent = local?.writer ? db.outbox(Infinity) : [];
    if (unsent.length) {
      const file = join(home, "system", `unsent-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
      writeFileSync(file, `${JSON.stringify(unsent.map((item) => item.op), null, 2)}\n`, { mode: 0o600 });
      console.error(`用户 ${user} 在别处更新过，本机有 ${unsent.length} 条改动没来得及保存，存在 ${file}。`);
    }
    await pullAll(remote, home, user, db);
  }
  return new RemoteSync(remote, user, db, onLost);
}

export function poolRemote(pool: Pool): RemoteDb {
  return {
    async transaction(run) {
      const client = await pool.connect();
      let broken: Error | undefined;
      try {
        await client.query("BEGIN");
        const result = await run(client as unknown as Sql);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch((failure: Error) => { broken = failure; });
        throw error;
      } finally {
        client.release(broken);
      }
    },
  };
}

/** 连接断了只是换一条，不能让整个进程退出。空闲的由池子报；正用着的报在连接自己身上，用着它的那次查询会失败，这里只要有人听着。 */
export async function openPool(url: string): Promise<Pool> {
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: url, max: 10, connectionTimeoutMillis: 10_000 });
  pool.on("error", (error) => console.error("数据库连接断开：", error.message));
  pool.on("connect", (client) => { client.on("error", () => undefined); });
  return pool;
}

let connected: Promise<{ remote: RemoteDb; pool: Pool }> | undefined;

function connect(url: string): Promise<{ remote: RemoteDb; pool: Pool }> {
  return (connected ??= (async () => {
    const pool = await openPool(url);
    const remote = poolRemote(pool);
    await prepareRemote(remote);
    return { remote, pool };
  })().catch((error: unknown) => {
    connected = undefined;
    throw new Error(`无法连接数据库（HOB_DATABASE_URL）：${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }));
}

const remoteUrl = (): string | undefined => hostEnv.HOB_DATABASE_URL?.trim() || undefined;

/** 连接池，账号库和用户数据共用；没配 HOB_DATABASE_URL 就没有。 */
export async function remotePool(): Promise<Pool | undefined> {
  const url = remoteUrl();
  return url ? (await connect(url)).pool : undefined;
}

const attached = new Map<string, { sync: RemoteSync; mirror?: FileMirror }>();

/**
 * 加载一个用户之前调（要在读写他的数据之前）。没配 HOB_DATABASE_URL 就只用本机的 SQLite。
 * onLost：这个用户在别的进程或机器上加载了，这边要停掉他，之后的改动不会再保存。
 */
export async function attachRemote(home: string, user: string, onLost?: () => void): Promise<void> {
  const url = remoteUrl();
  if (!url) {
    const db = existingDb(home);
    if (!db?.syncState()) return;
    if (db.syncState()!.writer === "") throw new Error(`${home} 的数据尚未从 PostgreSQL 同步完成，不能单独使用。请配置原来的 HOB_DATABASE_URL 后再启动。`);
    console.log(`${home} 以前接着 PostgreSQL，这次没有配 HOB_DATABASE_URL：从现在起数据只保存在本机。`);
    db.track(undefined);
    return;
  }
  await detachRemote(home);
  const mirror = openMirror(home, user);
  const sync = await syncWith((await connect(url)).remote, home, user, onLost);
  attached.set(resolve(home), { sync, mirror });
  const pending = join(home, FILES_PENDING);
  if (existsSync(pending) && (!mirror || (await mirror.pull()))) rmSync(pending);
  mirror?.start();
}

/** 停掉一个用户时调，在关他的库之前：把还没补交的数据和文件交完。 */
export async function detachRemote(home: string): Promise<void> {
  const found = attached.get(resolve(home));
  if (!found) return;
  attached.delete(resolve(home));
  // 文件的清单也在库里，先交文件
  if (found.sync.lost) found.mirror?.stop();
  else await found.mirror?.close().catch((error: unknown) => console.error("有文件没能存进文件存储，下次启动接着存：", error));
  await found.sync.close();
}

/** 删号时调，在停掉他以后：PostgreSQL 和存储桶里他的东西都删掉。中途失败可以再调一次。 */
export async function forgetRemote(user: string): Promise<void> {
  await clearBucket(user);
  const url = remoteUrl();
  if (url) await (await connect(url)).remote.transaction((sql) => sql.query("DELETE FROM hob_users WHERE id = $1", [user]));
}

/** 进程退出前调，关掉连接池。 */
export async function closeRemote(): Promise<void> {
  const open = connected;
  connected = undefined;
  await (await open?.catch(() => undefined))?.pool.end();
}
