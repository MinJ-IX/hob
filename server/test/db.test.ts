import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UserDb, closeDb, dbFile, userDb } from "../src/db.ts";
import { exportJsonFiles, importJsonFiles } from "../src/storage-files.ts";
import { dataFilesOnDisk, isDataFile } from "../src/storage-map.ts";

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "hob-db-")); });
afterEach(() => { closeDb(home); rmSync(home, { recursive: true, force: true }); vi.restoreAllMocks(); });

const put = (path: string, text: string) => {
  mkdirSync(dirname(join(home, path)), { recursive: true });
  writeFileSync(join(home, path), text);
};
const APPROVALS = "assistants/hob/approvals.json";

describe("UserDb", () => {
  it("别人正在建同一个新库：等它建完，不报 database is locked", async () => {
    const other = new Worker(`
      const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(join(home, "hob.db"))});
      db.exec("BEGIN IMMEDIATE; CREATE TABLE other (id)");
      require("node:worker_threads").parentPort.postMessage("在写");
      setTimeout(() => { db.exec("COMMIT"); db.close(); }, 300);
    `, { eval: true });
    await new Promise((resolve) => other.once("message", resolve));
    const db = new UserDb(join(home, "hob.db"));
    db.write(APPROVALS, [{ id: "a" }]);
    expect(db.read(APPROVALS, [])).toEqual([{ id: "a" }]);
    db.close();
    await other.terminate();
  });

  it("整份读写：没有给 fallback，null、空数组和特殊字符原样回来", () => {
    const db = new UserDb();
    expect(db.read("rules.json", "none")).toBe("none");
    for (const value of [null, [], {}, { b: 1, a: "\u0000\ud800 中文" }, [{ text: "没有 id" }], [{ id: "x" }, { id: "x" }]]) {
      db.write(APPROVALS, value);
      expect(db.read(APPROVALS, "none")).toEqual(value);
      expect(db.has(APPROVALS)).toBe(true);
    }
    db.remove(APPROVALS);
    expect(db.has(APPROVALS)).toBe(false);
  });

  it("按条存的数组：改一条只动一条，顺序跟着数组走", () => {
    const db = new UserDb();
    db.write(APPROVALS, [{ id: "a" }, { id: "b" }, { id: "c" }]);
    db.track("w");
    db.write(APPROVALS, [{ id: "a" }, { id: "b", ok: true }, { id: "c" }]);
    expect(db.outbox(1e6).map((item) => item.op)).toMatchObject([{ op: "put", id: "b" }]);
    db.write(APPROVALS, [{ id: "c" }, { id: "a" }]);
    expect(db.read(APPROVALS, [])).toEqual([{ id: "c" }, { id: "a" }]);
    db.putItem(APPROVALS, { id: "c", n: 2 } as { id: string });
    expect(db.read(APPROVALS, [])).toEqual([{ id: "a" }, { id: "c", n: 2 }]);
    db.removeItem(APPROVALS, "a");
    db.removeItem(APPROVALS, "c");
    expect(db.read(APPROVALS, "none")).toEqual([]);
    db.putItem(APPROVALS, { id: "d" });
    expect(db.read(APPROVALS, [])).toEqual([{ id: "d" }]);
  });

  it("跨目录找：items、itemsById、dirs 只认这一层和这个名字", () => {
    const db = new UserDb();
    db.write("assistants/a/approvals.json", [{ id: "1" }, { id: "2" }]);
    db.write("archive/assistants/b-1/approvals.json", [{ id: "3" }, { noId: true }]);
    db.write("assistants/a/topics/t/topic.json", { id: "t" });
    db.write("assistants/a/profile.json", { id: "a" });
    db.write("assistantsx/profile.json", { id: "no" });
    expect(db.items("approvals.json", "assistants").map((row) => row.item)).toEqual([{ id: "1" }, { id: "2" }]);
    expect(db.items("approvals.json")).toHaveLength(4);
    expect(db.itemsById("approvals.json", "3")).toMatchObject([{ dir: "archive/assistants/b-1", item: { id: "3" } }]);
    expect(db.itemsById("approvals.json", "2")).toMatchObject([{ dir: "assistants/a", item: { id: "2" } }]);
    expect(db.dirs("assistants", "profile.json")).toEqual(["a"]);
    expect(db.dirs("assistants/a/topics", "topic.json")).toEqual(["t"]);
    expect(db.dirs("", "profile.json")).toEqual(["assistantsx"]);
  });

  it("搬目录、删目录只影响这个目录自己", () => {
    const db = new UserDb();
    for (const id of ["猫", "猫2"]) {
      db.write(`assistants/${id}/profile.json`, { id });
      db.append(`assistants/${id}/worklog.jsonl`, { id });
    }
    db.moveDir("assistants/猫", "archive/assistants/猫-1");
    expect(db.read("archive/assistants/猫-1/profile.json", null)).toEqual({ id: "猫" });
    expect(db.lines("archive/assistants/猫-1/worklog.jsonl")).toEqual([{ id: "猫" }]);
    expect(db.dirs("assistants", "profile.json")).toEqual(["猫2"]);
    db.removeDir("archive/assistants/猫-1");
    expect(db.has("archive/assistants/猫-1/worklog.jsonl")).toBe(false);
    expect(db.read("assistants/猫2/profile.json", null)).toEqual({ id: "猫2" });
  });

  it("事务失败全部撤销，也不记进待补交的改动", () => {
    const db = new UserDb();
    db.track("w");
    expect(() => db.transaction(() => { db.write("rules.json", [1]); db.append("feed/posts.jsonl", 1); throw new Error("停"); })).toThrow("停");
    expect(db.paths()).toEqual([]);
    expect(db.outbox(1e6)).toEqual([]);
    db.transaction(() => { db.write("rules.json", [1]); db.append("feed/posts.jsonl", 1); });
    expect(db.outbox(1e6).map((item) => item.op.op)).toEqual(["put", "put-line"]);
  });

  it("照着记下的改动重放一遍，得到一样的数据", () => {
    const source = new UserDb();
    source.track("w");
    source.write(APPROVALS, [{ id: "a" }, { id: "b" }]);
    source.putItem(APPROVALS, { id: "a", n: 1 } as { id: string });
    source.append("assistants/hob/worklog.jsonl", { n: 1 });
    source.replaceLines("feed/posts.jsonl", [1, 2, 3]);
    source.moveDir("assistants/hob", "archive/assistants/hob-1");
    source.removeItem("archive/assistants/hob-1/approvals.json", "b");
    const same = (mirror: UserDb) => {
      for (const { path } of source.paths()) expect(mirror.read(path, null) ?? mirror.lines(path)).toEqual(source.read(path, null) ?? source.lines(path));
      expect(mirror.paths()).toEqual(source.paths());
    };
    const [step, whole] = [new UserDb(), new UserDb()];
    step.replay(source.outbox(1e6).map((item) => item.op));
    same(step);
    whole.replay([...source.everything()]);
    same(whole);
  });

  it("日志：先后不变，limit 取最后几行", () => {
    const db = new UserDb();
    for (let n = 1; n <= 12; n++) db.append("feed/posts.jsonl", { n });
    expect(db.lines<{ n: number }>("feed/posts.jsonl", 3).map((line) => line.n)).toEqual([10, 11, 12]);
    expect(db.lines("feed/posts.jsonl")).toHaveLength(12);
  });

  it("密钥在库里是密文；主密钥丢了、换了都说得清", () => {
    userDb(home).write("system/secrets.json", { imageApiKey: "sk-plain-text" });
    expect(userDb(home).read("system/secrets.json", {})).toEqual({ imageApiKey: "sk-plain-text" });
    closeDb(home);
    const raw = readdirSync(join(home, "system")).filter((name) => name.startsWith("hob.db")).map((name) => readFileSync(join(home, "system", name), "latin1")).join("");
    expect(raw).toContain("enc1:");
    expect(raw).not.toContain("sk-plain-text");
    expect(statSync(dbFile(home)).mode & 0o777).toBe(0o600);
    const key = join(home, "system", "master-key");
    expect(statSync(key).mode & 0o777).toBe(0o600);
    const saved = readFileSync(key, "utf8");
    rmSync(key);
    expect(() => userDb(home).read("system/secrets.json", {})).toThrow("不见了");
    writeFileSync(key, `${"0".repeat(64)}\n`);
    expect(() => userDb(home).read("system/secrets.json", {})).toThrow("不是同一把");
    // 放回原来那把：重新打开（重启）就能读
    writeFileSync(key, saved);
    closeDb(home);
    expect(userDb(home).read("system/secrets.json", {})).toEqual({ imageApiKey: "sk-plain-text" });
  });

  it("更新版本建的数据库不硬读", () => {
    userDb(home).write("rules.json", []);
    closeDb(home);
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const raw = new DatabaseSync(dbFile(home));
    raw.exec("PRAGMA user_version = 99");
    raw.close();
    expect(() => userDb(home)).toThrow("请升级 Hob");
  });

  it("以前版本建的数据库打开时补上新加的表，数据还在", () => {
    userDb(home).write("rules.json", ["留着"]);
    closeDb(home);
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const raw = new DatabaseSync(dbFile(home));
    raw.exec("DROP TABLE sync; DROP TABLE outbox; PRAGMA user_version = 1");
    raw.close();
    userDb(home).track("w");
    userDb(home).write("rules.json", ["新的"]);
    expect(userDb(home).outbox(1)).toHaveLength(1);
  });
});

describe("JSON 文件搬进数据库", () => {
  const files: Record<string, string> = {
    "rules.json": `${JSON.stringify([{ id: "r-1", text: "先问我" }], null, 2)}\n`,
    "system/secrets.json": `${JSON.stringify({ key: "sk-1" }, null, 2)}\n`,
    "assistants/hob/profile.json": `${JSON.stringify({ id: "hob", name: "Hob" }, null, 2)}\n`,
    [APPROVALS]: `${JSON.stringify([{ id: "a" }, { id: "b" }], null, 2)}\n`,
    "assistants/hob/worklog.jsonl": '{"n":1}\n{"n":2}\n',
    "assistants/hob/jobs/t-1/job.json": `${JSON.stringify({ id: "t-1" }, null, 2)}\n`,
    // 会话逐字节照搬：键的顺序、数字和转义的写法都不变
    "assistants/hob/router.jsonl": '{"type":"session","v":1.0,"b":"\\u4e2d"}\n{"id":"x"}\n',
    "assistants/hob/jobs/t-1/worker.jsonl": '{"type":"session"}\n',
    "groups/g-1/timeline.jsonl": '{"id":"g-1"}\n',
    "groups/g-1/members/hob.jsonl": '{"type":"session"}\n',
    "archive/groups/g-1/topics/g-2/group.json": `${JSON.stringify({ id: "g-2" }, null, 2)}\n`,
  };
  const stay = ["system/config.json", "layout.json", "assistants/hob/work/profile.json", "assistants/hob/skills/skills.json"];
  const seed = () => { for (const [path, text] of Object.entries(files)) put(path, text); for (const path of stay) put(path, "{}\n"); };

  it("搬进去、旧文件挪进备份目录，工作文件不碰；再启动什么都不做", () => {
    seed();
    const first = importJsonFiles(home);
    expect(first).toMatchObject({ imported: Object.keys(files).length, ignored: [], broken: [] });
    for (const [path, text] of Object.entries(files)) {
      expect(existsSync(join(home, path))).toBe(false);
      expect(readFileSync(join(first.backupDir!, path), "utf8")).toBe(text);
    }
    for (const path of stay) expect(existsSync(join(home, path))).toBe(true);
    expect(userDb(home).read(APPROVALS, [])).toEqual([{ id: "a" }, { id: "b" }]);
    expect(importJsonFiles(home)).toEqual({ imported: 0, ignored: [], broken: [] });
  });

  it("导出的文件和原来逐字节一样，再导回来也一样", () => {
    seed();
    importJsonFiles(home);
    const target = join(home, "out");
    expect(exportJsonFiles(userDb(home), target).sort()).toEqual(Object.keys(files).sort());
    for (const [path, text] of Object.entries(files)) expect(readFileSync(join(target, path), "utf8")).toBe(text);
    expect(statSync(join(target, "system/secrets.json")).mode & 0o777).toBe(0o600);
  });

  it("坏文件：停下来，文件都在原地；修好以后重来，中间改过的以文件为准", () => {
    seed();
    put("assistants/hob/profile.json", "{坏了");
    expect(() => importJsonFiles(home)).toThrow(join(home, "assistants/hob/profile.json"));
    // 停下以后退回旧版本用了一阵，文件比数据库里的新
    put("rules.json", '[{"id":"later"}]');
    expect(existsSync(join(home, APPROVALS))).toBe(true);
    put("assistants/hob/profile.json", files["assistants/hob/profile.json"]!);
    expect(importJsonFiles(home).ignored).toEqual([]);
    expect(userDb(home).read("rules.json", [])).toEqual([{ id: "later" }]);
    expect(dataFilesOnDisk(home)).toEqual([]);
    // 搬完以后又回到平时的规矩：以数据库为准
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    put("rules.json", "[]");
    expect(importJsonFiles(home).ignored).toEqual(["rules.json"]);
  });

  it("单个坏任务跳过、留在原地；日志里坏掉的一行跳过", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    put("assistants/hob/jobs/t-1/job.json", "{");
    put("assistants/hob/worklog.jsonl", '{"n":1}\n{"n":');
    expect(importJsonFiles(home)).toMatchObject({ imported: 1, broken: ["assistants/hob/jobs/t-1/job.json"] });
    expect(existsSync(join(home, "assistants/hob/jobs/t-1/job.json"))).toBe(true);
    expect(userDb(home).lines("assistants/hob/worklog.jsonl")).toEqual([{ n: 1 }]);
  });

  it("提交完、没来得及挪走就断电：下次把一样的文件挪走，数据不重复", () => {
    seed();
    importJsonFiles(home);
    put(APPROVALS, files[APPROVALS]!);
    put("assistants/hob/worklog.jsonl", files["assistants/hob/worklog.jsonl"]!);
    expect(importJsonFiles(home)).toMatchObject({ imported: 0, ignored: [] });
    expect(existsSync(join(home, APPROVALS))).toBe(false);
    expect(userDb(home).lines("assistants/hob/worklog.jsonl")).toHaveLength(2);
  });

  it("库里已经有不一样的：不覆盖、说一声；明确要求时才换", () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => undefined);
    userDb(home).write(APPROVALS, [{ id: "new" }]);
    put(APPROVALS, files[APPROVALS]!);
    expect(importJsonFiles(home).ignored).toEqual([APPROVALS]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("hob db import"));
    expect(userDb(home).read(APPROVALS, [])).toEqual([{ id: "new" }]);
    expect(importJsonFiles(home, { overwrite: true }).imported).toBe(1);
    expect(userDb(home).read(APPROVALS, [])).toEqual([{ id: "a" }, { id: "b" }]);
  });

  it("读不了的文件报错，不当成没有", () => {
    if (process.getuid?.() === 0) return;
    put("rules.json", "[]");
    chmodSync(join(home, "rules.json"), 0o000);
    expect(() => importJsonFiles(home)).toThrow("rules.json");
  });
});

it("对照表认得归档和话题，不认工作目录和别的 JSON", () => {
  for (const path of ["rules.json", "assistants/a/router.jsonl", "assistants/a/topics/t/router.jsonl", "assistants/a/jobs/t/worker.jsonl", "archive/groups/g/topics/t/members/a.jsonl", "groups/g/group.json", "archive/assistants/x-1/jobs/t/job.json", "assistants/a/app-stats/blog.json", "archive/groups/g/topics/t/group.json"]) expect(isDataFile(path)).toBe(true);
  for (const path of ["profile.json", "groups/g/members/._a.jsonl", "assistants/a/work/router.jsonl", "assistants/a/work/x/profile.json", "groups/g/topics/t/group.json", "system/config.json", "../rules.json"]) expect(isDataFile(path)).toBe(false);
  expect(dataFilesOnDisk(home)).toEqual([]);
});

it("一份一份量大小，和整个一起算的一样；量到一半关了库就停", async () => {
  const db = new UserDb();
  db.write("system/settings.json", { theme: "深色" });
  db.write("rules.json", [{ id: "r1", text: "先报潮位" }, { id: "r2", text: "再报风速" }]);
  for (const text of ["涨潮", "落潮"]) db.append("assistants/hob/router.jsonl", { text });
  db.append("feed/posts.jsonl", { text: "日志" });
  const read = async () => { const out: { path: string; bytes: number }[] = []; for await (const item of db.sizes()) out.push(item); return out.sort((a, b) => a.path.localeCompare(b.path)); };
  expect(await read()).toEqual(db.paths().map(({ path, bytes }) => ({ path, bytes })).sort((a, b) => a.path.localeCompare(b.path)));
  const sizes = db.sizes();
  await sizes.next();
  db.close();
  for await (const _ of sizes) { /* 不报错就行 */ }
});
