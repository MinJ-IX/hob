import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { closeDb, userDb, type UserDb } from "../src/db.ts";
import { openPool, poolRemote, prepareRemote, syncWith, type RemoteDb, type Sql } from "../src/db-remote.ts";

/** 平时用内嵌的 PostgreSQL；填了 HOB_TEST_DATABASE_URL 就连真的跑一遍。 */
const url = process.env.HOB_TEST_DATABASE_URL;
let base: RemoteDb;
let close: () => Promise<void>;
/** 下一次事务怎么坏：连不上，或者已经提交了但回话没收到。 */
let fail: "down" | "lost-reply" | undefined;
let sent = 0;
const remote: RemoteDb = {
  async transaction(run) {
    if (fail === "down") throw new Error("无法连接");
    const result = await base.transaction(run);
    sent += 1;
    if (fail === "lost-reply") { fail = undefined; throw new Error("回话没收到"); }
    return result;
  },
};

const homes: string[] = [];
const newHome = (): string => {
  const home = mkdtempSync(join(tmpdir(), "hob-remote-"));
  homes.push(home);
  return home;
};
const dump = (db: UserDb) => db.paths().map(({ path, kind }) => ({ path, at: db.updatedAt(path), data: kind === "log" ? db.rawLines(path) : db.read(path, null) }));
let users = 0;
const newUser = (): string => `u${users += 1}`;

beforeAll(async () => {
  if (url) {
    const { default: pg } = await import("pg");
    const pool = new pg.Pool({ connectionString: url });
    base = poolRemote(pool);
    close = () => pool.end();
    await base.transaction((sql) => sql.query("DROP TABLE IF EXISTS hob_log_lines, hob_logs, hob_records, hob_users"));
  } else {
    const { PGlite } = await import("@electric-sql/pglite");
    const pg = new PGlite();
    base = {
      transaction: (run) => pg.transaction((tx) => run({
        query: async (text: string, values?: unknown[]) => (values ? await tx.query(text, values) : (await tx.exec(text)).at(-1) ?? { rows: [] }) as { rows: never[] },
      } as Sql)),
    };
    close = () => pg.close();
  }
  await prepareRemote(remote);
  await prepareRemote(remote);
});
afterAll(() => close());
afterEach(() => {
  fail = undefined;
  vi.restoreAllMocks();
  for (const home of homes.splice(0)) { closeDb(home); rmSync(home, { recursive: true, force: true }); }
});

function someWork(db: UserDb): void {
  db.write("assistants/猫/profile.json", { id: "猫", text: "引号\"、反斜杠\\、\u0000 和 {花括号}" });
  db.write("assistants/猫2/profile.json", { id: "猫2" });
  db.write("assistants/猫/approvals.json", [{ id: "a" }, { id: "b" }, { id: "c" }]);
  db.putItem("assistants/猫/approvals.json", { id: "a", n: 1 } as { id: string });
  db.removeItem("assistants/猫/approvals.json", "b");
  for (let n = 0; n < 5; n += 1) db.append("assistants/猫/router.jsonl", { n });
  db.append("assistants/猫2/router.jsonl", { n: "别人的" });
  db.replaceLines("assistants/猫/router.jsonl", [{ n: 0 }, { n: "改过" }]);
  db.moveDir("assistants/猫", "archive/assistants/猫-1");
  db.append("assistants/猫/router.jsonl", { n: "同名的新助手" });
  db.write("feed/state.json", { n: 1 });
  db.remove("feed/state.json");
  db.write("system/secrets.json", { "provider:x": "sk-very-secret" });
  db.write("rules.json", []);
}

describe("PostgreSQL", () => {
  it("改动按顺序补交；换一台机器加载，得到一样的数据，之后的改动又能传回来", async () => {
    const user = newUser();
    const [here, there] = [newHome(), newHome()];
    const sync = await syncWith(remote, here, user);
    someWork(userDb(here));
    // 一次事务里失败的不交
    expect(() => userDb(here).transaction(() => { userDb(here).write("rules.json", [1]); throw new Error("停"); })).toThrow("停");
    await sync.close();
    expect(userDb(here).outbox(1)).toEqual([]);

    // 主密钥不进数据库：另一台要有同一把
    mkdirSync(join(there, "system"));
    copyFileSync(join(here, "system", "master-key"), join(there, "system", "master-key"));
    const other = await syncWith(remote, there, user);
    expect(dump(userDb(there))).toEqual(dump(userDb(here)));
    expect(userDb(there).read("system/secrets.json", null)).toEqual({ "provider:x": "sk-very-secret" });
    expect(JSON.stringify((await base.transaction((sql) => sql.query("SELECT data FROM hob_records"))).rows)).not.toContain("sk-very-secret");
    userDb(there).append("archive/assistants/猫-1/router.jsonl", { n: "接着聊" });
    userDb(there).removeDir("assistants/猫2");
    await other.close();

    const back = await syncWith(remote, here, user);
    expect(dump(userDb(here))).toEqual(dump(userDb(there)));
    await back.close();
  });

  it("本来就有数据的：第一次接上整份交过去；停下再启动，不重新搬", async () => {
    const user = newUser();
    const [here, there] = [newHome(), newHome()];
    someWork(userDb(here));
    await (await syncWith(remote, here, user)).close();
    const before = sent;
    await (await syncWith(remote, here, user)).close();
    expect(sent - before).toBe(1);
    await (await syncWith(remote, there, user)).close();
    expect(userDb(there).paths()).toEqual(userDb(here).paths());
    expect(userDb(there).rawLines("archive/assistants/猫-1/router.jsonl")).toEqual(userDb(here).rawLines("archive/assistants/猫-1/router.jsonl"));
  });

  it("连不上：照常能写，恢复以后补上；关的时候还连不上，留到下次", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const user = newUser();
    const [here, there] = [newHome(), newHome()];
    const sync = await syncWith(remote, here, user);
    fail = "down";
    userDb(here).append("feed/posts.jsonl", 1);
    await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(1));
    userDb(here).append("feed/posts.jsonl", 2);
    fail = undefined;
    await vi.waitFor(() => expect(userDb(here).outbox(1)).toEqual([]), 3_000);
    fail = "down";
    userDb(here).append("feed/posts.jsonl", 3);
    await expect(sync.close()).rejects.toThrow("无法连接");
    closeDb(here);
    fail = undefined;
    await (await syncWith(remote, here, user)).close();
    await (await syncWith(remote, there, user)).close();
    expect(userDb(there).lines("feed/posts.jsonl")).toEqual([1, 2, 3]);
  });

  it("提交了但没收到回话：重交时不重复做", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const user = newUser();
    const [here, there] = [newHome(), newHome()];
    const sync = await syncWith(remote, here, user);
    fail = "lost-reply";
    // 重做一遍的话，新的 a 也会被搬走
    userDb(here).transaction(() => {
      userDb(here).write("assistants/a/profile.json", { id: "旧" });
      userDb(here).moveDir("assistants/a", "archive/assistants/a-1");
      userDb(here).write("assistants/a/profile.json", { id: "新" });
    });
    await vi.waitFor(() => expect(userDb(here).outbox(1)).toEqual([]), 3_000);
    await sync.close();
    await (await syncWith(remote, there, user)).close();
    expect(dump(userDb(there))).toEqual(dump(userDb(here)));
  });

  it("别处加载了：这边停止保存、说一声；再加载时用别处的，没交上的另存一份", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const user = newUser();
    const [here, there] = [newHome(), newHome()];
    const onLost = vi.fn();
    const mine = await syncWith(remote, here, user, onLost);
    userDb(here).write("rules.json", ["一起的"]);
    await vi.waitFor(() => expect(userDb(here).outbox(1)).toEqual([]));
    const theirs = await syncWith(remote, there, user);
    userDb(there).write("rules.json", ["那边改的"]);
    userDb(here).write("rules.json", ["这边晚了一步"]);
    await vi.waitFor(() => expect(onLost).toHaveBeenCalledTimes(1));
    await mine.close();
    await theirs.close();
    await (await syncWith(remote, here, user)).close();
    expect(userDb(here).read("rules.json", null)).toEqual(["那边改的"]);
    const saved = readdirSync(join(here, "system")).filter((name) => name.startsWith("unsent-"));
    expect(readFileSync(join(here, "system", saved[0]!), "utf8")).toContain("这边晚了一步");
    expect(error).toHaveBeenCalledWith(expect.stringContaining(saved[0]!));
  });

  it("搬到一半断了：交到一半的从头再交，拉到一半的重新拉，都不会当成完整的用", async () => {
    const user = newUser();
    const [here, there] = [newHome(), newHome()];
    someWork(userDb(here));
    const cut = (after: number): RemoteDb => ({ transaction: (run) => { if ((after -= 1) < 0) throw new Error("断了"); return remote.transaction(run); } });
    await expect(syncWith(cut(3), here, user)).rejects.toThrow("断了");
    await (await syncWith(remote, here, user)).close();
    await (await syncWith(remote, there, user)).close();
    expect(userDb(there).paths()).toEqual(userDb(here).paths());

    const halfway: RemoteDb = {
      transaction: (run) => remote.transaction((sql) => run({
        query: async (text, values) => { if (text.startsWith("FETCH")) { const page = await sql.query<never>(text, values); if (!page.rows.length) throw new Error("断了"); return page; } return sql.query(text, values); },
      })),
    };
    const third = newHome();
    await expect(syncWith(halfway, third, user)).rejects.toThrow("断了");
    closeDb(third);
    await (await syncWith(remote, third, user)).close();
    expect(userDb(third).paths()).toEqual(userDb(here).paths());
  });

  it("数据库恢复成了旧的，本机还留着新的：不接着交，说清两种办法，两种都走得通", async () => {
    const home = newHome(), user = newUser(), db = userDb(home);
    const first = await syncWith(remote, home, user);
    db.write("rules.json", ["备份时有的"]);
    await first.close();
    const { rows: [old] } = await remote.transaction((sql) => sql.query<{ seq: string }>("SELECT seq FROM hob_users WHERE id = $1", [user]));
    const second = await syncWith(remote, home, user);
    db.write("assistants/a/profile.json", { id: "备份以后加的" });
    db.write("rules.json", ["备份以后改的"]);
    await second.close();
    // 恢复成第一次的样子
    await remote.transaction(async (sql) => {
      await sql.query("DELETE FROM hob_records WHERE user_id = $1 AND name = 'profile.json'", [user]);
      await sql.query("UPDATE hob_records SET data = $2 WHERE user_id = $1", [user, JSON.stringify("备份时有的")]);
      await sql.query("UPDATE hob_users SET seq = $2 WHERE id = $1", [user, old!.seq]);
    });
    await expect(syncWith(remote, home, user)).rejects.toThrow("早于本机记录");
    // 还有没交的也一样看得出来
    db.write("layout.json", { version: 1 });
    await expect(syncWith(remote, home, user)).rejects.toThrow("早于本机记录");

    const fresh = newHome();
    await (await syncWith(remote, fresh, user)).close();
    expect(dump(userDb(fresh)).map(({ path }) => path)).toEqual(["rules.json"]);

    await remote.transaction((sql) => sql.query("DELETE FROM hob_users WHERE id = $1", [user]));
    await (await syncWith(remote, home, user)).close();
    const again = newHome();
    await (await syncWith(remote, again, user)).close();
    expect(dump(userDb(again))).toEqual(dump(db));
  });

  it("两边各有一份、从没对过账：不猜，让人来定", async () => {
    const user = newUser();
    const [here, there] = [newHome(), newHome()];
    userDb(here).write("rules.json", ["这台的"]);
    userDb(there).write("rules.json", ["那台的"]);
    await (await syncWith(remote, here, user)).close();
    await expect(syncWith(remote, there, user)).rejects.toThrow("无法确定使用哪一份");
    expect(userDb(there).read("rules.json", null)).toEqual(["那台的"]);
  });
});

it("正用着的数据库连接断了：这一次报错，进程不退出，下一次换一条连接", async () => {
  // 只认得简单查询的假数据库：第一条连接开始事务后就断开
  const message = (type: string, body = Buffer.alloc(0)) => { const head = Buffer.alloc(5); head.write(type); head.writeInt32BE(body.length + 4, 1); return Buffer.concat([head, body]); };
  const ready = message("Z", Buffer.from("I")), done = message("C", Buffer.from("BEGIN\0"));
  let connections = 0;
  const server = createServer((socket) => {
    const first = (connections += 1) === 1;
    socket.on("error", () => undefined);
    socket.once("data", () => {
      socket.write(Buffer.concat([message("R", Buffer.alloc(4)), ready]));
      socket.on("data", (data) => {
        if (String.fromCharCode(data[0]!) !== "Q") return;
        socket.write(Buffer.concat([done, ready]), () => { if (first) socket.destroy(); });
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const crashed: unknown[] = [], crash = (error: unknown) => crashed.push(error);
  const others = process.listeners("uncaughtException");
  process.removeAllListeners("uncaughtException").on("uncaughtException", crash);
  const pool = await openPool(`postgres://hob@127.0.0.1:${(server.address() as AddressInfo).port}/hob`);
  try {
    const db = poolRemote(pool);
    await expect(db.transaction(async (sql) => { await new Promise((resolve) => setTimeout(resolve, 100)); return sql.query("SELECT 1"); })).rejects.toThrow();
    await expect(db.transaction(async () => "好了")).resolves.toBe("好了");
    expect(crashed).toEqual([]);
  } finally {
    process.off("uncaughtException", crash);
    for (const listener of others) process.on("uncaughtException", listener);
    await pool.end();
    server.close();
  }
});
