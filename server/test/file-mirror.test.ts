import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, userDb } from "../src/db.ts";
import { FileMirror, openMirror, type BlobStore } from "../src/file-mirror.ts";
import { sandboxFor, stopSandbox } from "../src/sandbox/index.ts";
import { ensureWorkDir } from "../src/sandbox/workspace.ts";
import { startLocalSandbox, type LocalSandbox } from "./fixtures/local-sandbox.ts";

const key = Buffer.alloc(32, 7);
let objects: Map<string, Buffer>;
let down = false;
let puts = 0;
const blobs: BlobStore = {
  async put(name, content) { if (down) throw new Error("无法连接"); objects.set(name, await buffer(content)); puts += 1; },
  async get(name) { const found = objects.get(name); if (down || !found) throw new Error("拿不到"); return Readable.from([found.subarray(0, 5), found.subarray(5)]); },
  async remove(name) { objects.delete(name); },
};
let homes: string[];
const newHome = () => { const home = realpathSync(mkdtempSync(join(tmpdir(), "hob-mirror-"))); homes.push(home); return home; };
const put = (home: string, path: string, content: string | Buffer) => { mkdirSync(dirname(join(home, path)), { recursive: true }); writeFileSync(join(home, path), content); };
const read = (home: string, path: string) => readFileSync(join(home, path), "utf8");
/** 清单平时跟着 PostgreSQL 走，这里直接搬过去。 */
const moveIndex = (from: string, to: string) => userDb(to).write("system/file-index.json", userDb(from).read("system/file-index.json", []));

beforeEach(() => { objects = new Map(); homes = []; down = false; puts = 0; });
afterEach(() => { vi.restoreAllMocks(); for (const home of homes) { closeDb(home); rmSync(home, { recursive: true, force: true }); } });

describe("文件存储", () => {
  it("交上去的在另一台拉下来一模一样；没变的不再传；桶里看不到内容", async () => {
    const [here, there] = [newHome(), newHome()];
    const big = Buffer.alloc(300_000, "大文件里的一段");
    put(here, "assistants/a/files/报告.md", "只有主人能看");
    put(here, "assistants/a/files/同样的.md", "只有主人能看");
    put(here, "assistants/a/work/big.bin", big);
    put(here, "assistants/a/work/空的.txt", "");
    put(here, "assistants/a/work/node_modules/x/index.js", "不用存");
    put(here, "users/别人/files/x.txt", "别人的");
    put(here, "cache/x", "能重建的");
    writeFileSync(join(here, "assistants/a/work/run.sh"), "echo", { mode: 0o755 });
    symlinkSync("run.sh", join(here, "assistants/a/work/link"));
    userDb(here).write("rules.json", []);
    const mirror = new FileMirror(here, blobs, key);
    await mirror.push();
    // 内容一样的只存一份
    expect(puts).toBe(4);
    await mirror.push();
    expect(puts).toBe(4);
    for (const [name, body] of objects) expect(name + body.toString("utf8")).not.toMatch(/主人|大文件|报告/);

    moveIndex(here, there);
    expect(await new FileMirror(there, blobs, key).pull()).toBe(true);
    expect(read(there, "assistants/a/files/报告.md")).toBe("只有主人能看");
    expect(readFileSync(join(there, "assistants/a/work/big.bin")).equals(big)).toBe(true);
    expect(read(there, "assistants/a/work/空的.txt")).toBe("");
    expect(statSync(join(there, "assistants/a/work/run.sh")).mode & 0o777).toBe(0o755);
    expect(readlinkSync(join(there, "assistants/a/work/link"))).toBe("run.sh");
    expect(["users", "cache/x", "assistants/a/work/node_modules"].filter((path) => existsSync(join(there, path)))).toEqual([]);
    // 拉下来的不会又当成改过
    await new FileMirror(there, blobs, key).push();
    expect(puts).toBe(4);
  });

  it("改过、删掉的跟着变；旧内容留几天再从桶里删", async () => {
    const home = newHome();
    put(home, "assistants/a/files/a.txt", "第一版");
    put(home, "assistants/a/files/b.txt", "要删的");
    const mirror = new FileMirror(home, blobs, key);
    await mirror.push();
    put(home, "assistants/a/files/a.txt", "第二版，长一点");
    rmSync(join(home, "assistants/a/files/b.txt"));
    await mirror.push();
    expect(userDb(home).read<{ id: string }[]>("system/file-index.json", []).map((file) => file.id)).toEqual(["assistants/a/files/a.txt"]);
    expect(objects.size).toBe(3);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 8 * 86_400_000);
    await mirror.push();
    expect(objects.size).toBe(1);
  });

  it("交到一半连不上：交好的记下，剩下的下一遍再交", async () => {
    const home = newHome();
    for (let n = 0; n < 20; n += 1) put(home, `assistants/a/files/${n}.txt`, `第 ${n} 份`);
    let left = 5;
    const flaky: BlobStore = { ...blobs, put: async (name, content) => { if ((left -= 1) < 0) throw new Error("断了"); return blobs.put(name, content); } };
    await expect(new FileMirror(home, flaky, key).push()).rejects.toThrow("断了");
    const saved = userDb(home).read<{ hash: string }[]>("system/file-index.json", []);
    expect(saved).toHaveLength(5);
    expect(saved.every((file) => objects.has(file.hash))).toBe(true);
    await new FileMirror(home, blobs, key).push();
    expect(puts).toBe(20);
  });

  it("拉的时候连不上：不当成被删掉，恢复以后补上；这期间用户自己新放的不覆盖", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const [here, there] = [newHome(), newHome()];
    put(here, "assistants/a/files/a.txt", "原来的 a");
    put(here, "assistants/a/files/b.txt", "原来的 b");
    await new FileMirror(here, blobs, key).push();
    moveIndex(here, there);
    const mirror = new FileMirror(there, blobs, key);
    down = true;
    expect(await mirror.pull()).toBe(false);
    await mirror.push();
    expect(userDb(there).read("system/file-index.json", [])).toHaveLength(2);
    put(there, "assistants/a/files/b.txt", "用户新放的 b");
    down = false;
    await mirror.push();
    expect(read(there, "assistants/a/files/a.txt")).toBe("原来的 a");
    expect(read(there, "assistants/a/files/b.txt")).toBe("用户新放的 b");
  });

  it("本机有旧的：换成清单里的；路上是符号链接的不顺着写到外面", async () => {
    const [here, there, outside] = [newHome(), newHome(), newHome()];
    put(here, "assistants/a/work/dir/x.txt", "新的");
    put(here, "assistants/a/files/a.txt", "新内容");
    await new FileMirror(here, blobs, key).push();
    moveIndex(here, there);
    put(there, "assistants/a/files/a.txt", "旧内容");
    utimesSync(join(there, "assistants/a/files/a.txt"), 1, 1);
    mkdirSync(join(there, "assistants/a/work"), { recursive: true });
    symlinkSync(outside, join(there, "assistants/a/work/dir"));
    await new FileMirror(there, blobs, key).pull();
    expect(read(there, "assistants/a/files/a.txt")).toBe("新内容");
    expect(read(there, "assistants/a/work/dir/x.txt")).toBe("新的");
    expect(existsSync(join(outside, "x.txt"))).toBe(false);
  });

  it("桶里的内容被改过：不用它，留着原来的提示", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const [here, there] = [newHome(), newHome()];
    put(here, "assistants/a/files/a.txt", "真的");
    await new FileMirror(here, blobs, key).push();
    moveIndex(here, there);
    const [name, body] = [...objects][0]!;
    objects.set(name, Buffer.concat([body.subarray(0, 13), Buffer.from([body[13]! ^ 1]), body.subarray(14)]));
    expect(await new FileMirror(there, blobs, key).pull()).toBe(false);
    expect(existsSync(join(there, "assistants/a/files/a.txt"))).toBe(false);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it.skipIf(process.getuid?.() === 0)("读不了的文件和目录：别的照样交，以前交过的留着", async () => {
    const home = newHome();
    for (const path of ["a/锁着.txt", "b/在里面.txt"]) put(home, `assistants/x/files/${path}`, path);
    const mirror = new FileMirror(home, blobs, key);
    await mirror.push();
    put(home, "assistants/x/files/a/锁着.txt", "改过，但是读不了");
    chmodSync(join(home, "assistants/x/files/a/锁着.txt"), 0);
    chmodSync(join(home, "assistants/x/files/b"), 0);
    for (let n = 0; n < 20; n += 1) put(home, `assistants/x/files/c/${n}.txt`, `第 ${n} 份`);
    try {
      await expect(mirror.push()).rejects.toThrow("EACCES");
      expect(userDb(home).read<{ id: string }[]>("system/file-index.json", [])).toHaveLength(22);
      expect(puts).toBe(22);
    } finally { chmodSync(join(home, "assistants/x/files/b"), 0o755); }
  });

  it("清单里一个地方既是链接又是别的文件的上级：不顺着链接写到外面", async () => {
    const [here, there, outside] = [newHome(), newHome(), newHome()];
    put(here, "workspace/a/x.txt", "用户放的");
    await new FileMirror(here, blobs, key).push();
    const index = userDb(here).read<object[]>("system/file-index.json", []);
    userDb(there).write("system/file-index.json", [{ id: "workspace/a", mtimeMs: 0, mode: 0o777, link: outside }, ...index]);
    await new FileMirror(there, blobs, key).pull();
    expect(existsSync(join(outside, "x.txt"))).toBe(false);
  });

  it("没配就没有；配了一半说清缺什么", () => {
    const s3 = { HOB_S3_BUCKET: "b", HOB_S3_ENDPOINT: "https://s3.example.com", HOB_S3_ACCESS_KEY: "a", HOB_S3_SECRET_KEY: "s" };
    expect(openMirror("/tmp/x", "u", {})).toBeUndefined();
    expect(() => openMirror("/tmp/x", "u", s3)).toThrow("HOB_MASTER_KEY");
    expect(() => openMirror("/tmp/x", "u", { ...s3, HOB_MASTER_KEY: "k" })).toThrow("HOB_DATABASE_URL");
    expect(openMirror("/tmp/x", "u", { ...s3, HOB_MASTER_KEY: "k", HOB_DATABASE_URL: "postgres://x" })).toBeInstanceOf(FileMirror);
  });
});

describe.skipIf(process.platform === "win32")("文件存储：用户的程序在沙箱里", () => {
  let local: LocalSandbox;
  let home: string;
  beforeEach(async () => {
    local = await startLocalSandbox();
    home = join(local.data, "users", "lin");
    mkdirSync(home, { recursive: true });
    homes.push(home);
    process.env.HOB_SANDBOX_SOCKET = local.service.socketPath;
  });
  afterEach(async () => { await stopSandbox(home); delete process.env.HOB_SANDBOX_SOCKET; await local.close(); });

  it("扫的时候把目录换成指到别人那里的链接：别人的内容不会交上去", async () => {
    const other = join(local.data, "users", "chen", "files");
    put(other, "报价.txt", "别人的报价，不能出现");
    for (let n = 0; n < 12; n += 1) put(home, `workspace/a/${n}.txt`, `第 ${n} 份`);
    put(home, "workspace/b/报价.txt", "自己的");
    let swapped = false;
    const swapping: BlobStore = { ...blobs, put: async (name, content) => {
      if (!swapped) { swapped = true; renameSync(join(home, "workspace/b"), join(home, "workspace/b-old")); symlinkSync(other, join(home, "workspace/b")); }
      return blobs.put(name, content);
    } };
    await expect(new FileMirror(home, swapping, key).push()).rejects.toThrow("换掉");
    const there = newHome();
    moveIndex(home, there);
    delete process.env.HOB_SANDBOX_SOCKET;
    await new FileMirror(there, blobs, key).pull();
    expect(read(there, "workspace/a/11.txt")).toBe("第 11 份");
    expect(existsSync(join(there, "workspace/b/报价.txt"))).toBe(false);
    expect(objects.size).toBe(12);
  });

  it("换一台机器拉下来：工作目录的链接和内容都在；用着的时候补文件由沙箱里的程序放，权限和时间不变", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const work = ensureWorkDir(home, join(home, "assistants/a/work"));
    writeFileSync(join(work, "run.sh"), "echo", { mode: 0o755 });
    put(home, "assistants/a/files/a.txt", "上传的");
    await new FileMirror(home, blobs, key).push();
    const there = join(local.data, "users", "lin2");
    mkdirSync(there); homes.push(there);
    moveIndex(home, there);
    const mirror = new FileMirror(there, blobs, key);
    down = true;
    expect(await mirror.pull()).toBe(false);
    down = false;
    const files = () => userDb(there).read<{ hash?: string }[]>("system/file-index.json", []).filter((file) => file.hash);
    const before = files();
    await mirror.push();
    expect(local.started).toBe(1);
    expect(sandboxFor(there).kind).toBe("container");
    const file = join(there, "assistants/a/work/run.sh");
    expect(readFileSync(file, "utf8")).toBe("echo");
    expect(statSync(file).mode & 0o777).toBe(0o755);
    expect(read(there, "assistants/a/files/a.txt")).toBe("上传的");
    await mirror.push();
    expect(files()).toEqual(before);
    await stopSandbox(there);
  });
});
