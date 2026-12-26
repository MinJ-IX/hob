// 每人一个容器的沙箱：起进程、连端口、上网规矩、收尾，以及 Hob 读写工作目录的规矩。服务和两头都是真的，只有容器是假的。
import { execFileSync } from "node:child_process";
import { createWriteStream, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { createServer as createHttp2Server } from "node:http2";
import { connect, createServer as createNetServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { freePort } from "../src/apps.ts";
import { createBackupStream, extractBackupArchive } from "../src/backup-archive.ts";
import { categoryForHomePath, isAssistantWorkSubpath, isExcludedHomePath, isJobWorkSubpath } from "../src/backup-scope.ts";
import { closeDb, userDb } from "../src/db.ts";
import { ContainerSandbox, endSandbox, listSandboxes, settle } from "../src/sandbox/container.ts";
import { ownEnvironment } from "../src/sandbox/remote.ts";
import { createEgressProxy } from "../src/sandbox/egress.ts";
import { clearInSandbox, pipeLines, sandboxFor, sandboxProblem, stopSandbox, type SandboxChild } from "../src/sandbox/index.ts";
import { replayLoopbackCallback } from "../src/provider-plugins.ts";
import { isOwnPort, isPublicAddress } from "../src/sandbox/public-address.ts";
import { ensureWorkDir, guardHostPrograms, listInside, moveWorkDirs, readInside, relinkWorkDirs, removeWorkDir, removeWorkDirs } from "../src/sandbox/workspace.ts";
import { FRAME } from "../src/sandbox/wire.ts";
import { createUserContext, runInUserContext } from "../src/user-context.ts";
import { INSIDE, startLocalSandbox, type LocalSandbox } from "./fixtures/local-sandbox.ts";

/** 上限和量目录是 quota.ts 的事，那份可以换掉：这里换一份记得住的，看沙箱问没问 */
const quota = vi.hoisted(() => ({ limits: new Map<string, { memoryMb?: number }>(), measured: [] as string[] }));
vi.mock("../src/quota.ts", async (original) => ({ ...await original<typeof import("../src/quota.ts")>(), limitsOf: (home: string) => quota.limits.get(home) ?? {}, measureDisk: async (home: string) => { quota.measured.push(home); } }));

let local: LocalSandbox;
let home: string;
const open: ContainerSandbox[] = [];
const sandbox = (idleMs?: number, at = home) => { const item = new ContainerSandbox(at, local.service.socketPath, idleMs); open.push(item); return item; };

const run = (child: SandboxChild) => new Promise<{ code: number | null; signal: string | null; out: Buffer; err: string }>((resolve, reject) => {
  const out: Buffer[] = []; let err = "";
  child.stdout!.on("data", (chunk: Buffer) => out.push(chunk));
  child.stderr!.on("data", (chunk: Buffer) => { err += chunk.toString(); });
  child.on("error", reject);
  child.on("close", (code, signal) => resolve({ code, signal, out: Buffer.concat(out), err }));
});
const sh = (box: ContainerSandbox, command: string, env: NodeJS.ProcessEnv = {}) => run(box.spawn("sh", ["-c", command], { cwd: home, env }));
/** 从里面打开 Hob 这边的端口，不走出站代理 */
const askHob = (port: number) => `${process.execPath} -e 'require("http").get("http://${INSIDE}:${port}/", { agent: new (require("http").Agent)() }, (r) => r.pipe(process.stdout)).on("error", (e) => console.log(e.code))'`;

beforeAll(async () => {
  local = await startLocalSandbox();
  home = join(local.data, "users", "lin");
  mkdirSync(home, { recursive: true });
});
afterEach(async () => { await Promise.all(open.splice(0).map((item) => item.stop())); local.reason = undefined; });
afterAll(async () => { await local.close(); });

describe("每人一个容器的沙箱", () => {
  it("起进程：输出、退出码、标准输入都和本机一样，大段输出不丢不乱", async () => {
    const box = sandbox();
    expect(await sh(box, "echo 出; echo 错 >&2; exit 3")).toMatchObject({ code: 3, signal: null, out: Buffer.from("出\n"), err: "错\n" });
    const cat = box.spawn("cat", [], { cwd: home, env: {}, stdin: "pipe" });
    const big = Buffer.alloc(5 * 1024 * 1024, "数据");
    const done = run(cat);
    cat.stdin!.end(big);
    expect((await done).out.equals(big)).toBe(true);
    await expect(run(box.spawn("没有这个命令", [], { cwd: home, env: {} }))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("两头同时送大块数据不会卡死；程序不读输入时照样结束得掉", async () => {
    const box = sandbox();
    const big = Buffer.alloc(5 * 1024 * 1024, "x");
    const echo = () => { const cat = box.spawn("cat", [], { cwd: home, env: {}, stdin: "pipe" }); const done = run(cat); cat.stdin!.end(big); return done; };
    for (let round = 0; round < 4; round += 1) for (const { out } of await Promise.all([echo(), echo(), echo()])) expect(out.length).toBe(big.length);
    const deaf = box.spawn("sleep", ["60"], { cwd: home, env: {}, stdin: "pipe" });
    const done = run(deaf);
    deaf.stdin!.on("error", () => {});
    deaf.stdin!.end(big);
    setTimeout(() => deaf.kill("SIGTERM"), 50);
    expect(await done).toMatchObject({ code: null, signal: "SIGTERM" });
  });

  it("环境：只带调用的地方加的变量，Hob 自己的一个都不进去；上网设置固定", async () => {
    process.env.SANDBOX_TEST_DATABASE_URL = "postgres://secret";
    try {
      const { out } = await sh(sandbox(), "env", { ...process.env, TASK_ID: "t1", HTTP_PROXY: "http://elsewhere:1" });
      const env = out.toString();
      expect(env).toContain("TASK_ID=t1");
      expect(env).toContain("INSIDE=yes");
      expect(env).toContain(`HTTP_PROXY=http://127.0.0.1:${local.egressPort}`);
      expect(env).not.toContain("secret");
      expect(env).not.toContain("HOB_SANDBOX");
      expect(ownEnvironment({ ...process.env, PATH: "/x" })).toEqual({ PATH: "/x" });
    } finally { delete process.env.SANDBOX_TEST_DATABASE_URL; }
  });

  it("结束：连孙进程一起；跑完以后留在后台的程序不动", async () => {
    const box = sandbox();
    const child = box.spawn("sh", ["-c", "sleep 60 & echo $!; wait"], { cwd: home, env: {} });
    const pid = Number(await new Promise<string>((resolve) => child.stdout!.once("data", (chunk: Buffer) => resolve(chunk.toString()))));
    const ended = new Promise<unknown[]>((resolve) => child.once("exit", (...args) => resolve(args)));
    child.kill("SIGKILL");
    expect(await ended).toEqual([null, "SIGKILL"]);
    await expect.poll(() => existsSync(`/proc/${pid}`) && !/State:\s+Z/.test(readFileSync(`/proc/${pid}/status`, "utf8"))).toBe(false);
    const background = Number((await sh(box, "sleep 60 >/dev/null 2>&1 & echo $!")).out.toString());
    expect(existsSync(`/proc/${background}`)).toBe(true);
    process.kill(background, "SIGKILL");
  });

  it("端口：里面开的网页 Hob 连得到，Hob 开的服务里面也连得到；没人听就说没有", async () => {
    const box = sandbox();
    const port = await freePort();
    const app = box.spawn(process.execPath, ["-e", `require("http").createServer((q, s) => s.end("网页 " + q.url)).listen(${port}, "${INSIDE}", () => console.log("ok"))`], { cwd: home, env: {} });
    await new Promise((resolve) => app.stdout!.once("data", resolve));
    await box.forward(port);
    expect(await (await fetch(`http://127.0.0.1:${port}/a`)).text()).toBe("网页 /a");
    box.unforward(port);
    const none = await freePort();
    await expect(box.connect(none)).rejects.toThrow("没有程序在听");

    const server = createServer((_req, res) => res.end("来自 Hob"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const own = (server.address() as AddressInfo).port;
    const release = await box.expose(own);
    const ask = askHob(own);
    expect((await sh(box, ask)).out.toString()).toBe("来自 Hob");
    // 容器停了再开，端口跟着回来
    app.kill("SIGKILL");
    await box.stop();
    expect((await sh(box, ask)).out.toString()).toBe("来自 Hob");
    release();
    await expect.poll(async () => (await sh(box, ask)).out.toString().trim()).toBe("ECONNREFUSED");
    server.close();
  });

  it("登录回调只送进自己的容器：同一个端口上 Hob 这边的程序收不到；端口归谁有登记", async () => {
    const box = sandbox();
    let outside = 0;
    const other = createServer((_req, res) => { outside += 1; res.end(); });
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    const port = (other.address() as AddressInfo).port;
    const listener = box.spawn(process.execPath, ["-e", `require("http").createServer((q, s) => { console.log(q.url); s.statusCode = 204; s.end(); }).listen(${port}, "${INSIDE}", () => console.log("ok"))`], { cwd: home, env: {} });
    let printed = "";
    listener.stdout!.on("data", (chunk: Buffer) => { printed += chunk.toString(); });
    await expect.poll(() => printed).toContain("ok");
    const replay = () => replayLoopbackCallback([String(port)], `http://localhost:${port}/callback?code=abc`, undefined, (at) => box.connect(at));
    expect((await replay()).status).toBe(204);
    await expect.poll(() => printed).toContain("/callback?code=abc");
    listener.kill("SIGKILL");
    await new Promise((resolve) => listener.once("close", resolve));
    await expect(replay()).rejects.toThrow("回调端口已关闭");
    expect(outside).toBe(0);
    other.close();

    const page = await freePort();
    await box.forward(page);
    expect(isOwnPort(home, page)).toBe(true);
    expect(isOwnPort(join(local.data, "users", "chen"), page)).toBe(false);
    await box.close();
    expect(isOwnPort(home, page)).toBe(false);
    await expect(fetch(`http://127.0.0.1:${page}/`)).rejects.toThrow();
  });

  it("沙箱中途没了：在跑的程序按被结束算，并说出原因；再用时重新开", async () => {
    const box = sandbox();
    const child = box.spawn("sleep", ["60"], { cwd: home, env: {} });
    const done = run(child);
    await sh(box, "true");
    local.reason = sleep(200, "沙箱内存不够（上限 512 MB），被系统停掉了");
    local.agent!.kill("SIGKILL");
    expect(await done).toMatchObject({ code: null, signal: "SIGKILL", err: expect.stringContaining("内存不够") });
    expect((await sh(box, "echo 又好了")).out.toString()).toBe("又好了\n");
  });

  it("名额满了：正好在这时候留的端口不跟着失败，等有了名额再开，里面照样连得到", async () => {
    const small = await startLocalSandbox(1);
    const [lin, wu] = ["lin", "wu"].map((name) => join(small.data, "users", name)) as [string, string];
    const boxes = [lin, wu].map((at) => { mkdirSync(at, { recursive: true }); return new ContainerSandbox(at, small.service.socketPath); });
    const server = createServer((_req, res) => res.end("来自 Hob"));
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      const ask = () => sh(boxes[1]!, askHob(port));
      expect((await run(boxes[0]!.spawn("echo", ["占着"], { cwd: lin, env: {} }))).code).toBe(0);
      const refused = expect(ask()).rejects.toThrow("等别人空出来再试");
      await boxes[1]!.expose(port);
      await refused;
      await boxes[0]!.stop();
      expect((await ask()).out.toString()).toBe("来自 Hob");
    } finally { server.close(); await Promise.all(boxes.map((box) => box.close())); await small.close(); }
  });

  it("硬盘快满：停掉写得最多的那个人，说清楚原因，马上重量他的占用；别人的不动；重新打开后能删文件", async () => {
    const full = await startLocalSandbox(2, Number.MAX_SAFE_INTEGER);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const [lin, wu] = ["lin", "wu"].map((name) => join(full.data, "users", name)) as [string, string];
    const boxes = [lin, wu].map((at) => { mkdirSync(at, { recursive: true }); return new ContainerSandbox(at, full.service.socketPath); });
    try {
      let wrote = 0, writing = true;
      full.written = (at) => at === lin && writing ? wrote += 200 * 1024 ** 2 : 0;
      const other = run(boxes[1]!.spawn("sh", ["-c", "sleep 60"], { cwd: wu, env: {} }));
      const mine = run(boxes[0]!.spawn("sh", ["-c", "mkdir -p workspace; head -c 3000000 /dev/zero > workspace/big; sleep 60"], { cwd: lin, env: {} }));
      expect(await mine).toMatchObject({ signal: "SIGKILL", err: expect.stringContaining("服务器磁盘空间不足，写入量最大的程序已停止") });
      expect(logged).toHaveBeenCalledWith(expect.stringMatching(/停掉写得最多的沙箱：.*lin，刚写了 200 MB/));
      await expect.poll(() => quota.measured).toContain(lin);
      writing = false;
      expect(await run(boxes[0]!.spawn("sh", ["-c", "rm workspace/big && ls workspace"], { cwd: lin, env: {} }))).toMatchObject({ code: 0, out: Buffer.from("") });
      expect((await run(boxes[1]!.spawn("sh", ["-c", "echo 还在"], { cwd: wu, env: {} }))).out.toString()).toBe("还在\n");
      expect(full.started).toBe(3);
      await boxes[1]!.stop();
      expect((await other).err).not.toContain("硬盘");
    } finally { logged.mockRestore(); await Promise.all(boxes.map((box) => box.close())); await full.close(); }
  }, 20_000);

  it("闲着就停，用到再开；同一个用户只有一个，满了说清楚", async () => {
    const box = sandbox(100);
    const before = local.started;
    await Promise.all([sh(box, "true"), sh(box, "true")]);
    expect(local.started).toBe(before + 1);
    const pid = local.agent!.pid;
    await expect.poll(() => existsSync(`/proc/${pid}`)).toBe(false);
    await sh(box, "true");
    expect(local.started).toBe(before + 2);
    for (const name of ["chen", "wu", "zhao"]) mkdirSync(join(local.data, "users", name), { recursive: true });
    await box.stop();
    const others = ["chen", "wu", "zhao"].map((name) => sandbox(undefined, join(local.data, "users", name)));
    await sh(others[1]!, "true");
    await others[0]!.writeFile(join(local.data, "users", "chen", "a", "b.txt"), "一");
    expect(readFileSync(join(local.data, "users", "chen", "a", "b.txt"), "utf8")).toBe("一");
    await expect(sh(others[2]!, "true")).rejects.toThrow("已经有 2 个");
    // 有人刚停，下一个人马上来：等它收完，不说满了
    void others[1]!.stop();
    expect((await sh(others[2]!, "echo 轮到了")).out.toString()).toBe("轮到了\n");
  });

  it("后台看得到开着哪些、停得掉其中一个；被停的说得出原因，别人的不受影响", async () => {
    const chen = join(local.data, "users", "chen");
    mkdirSync(chen, { recursive: true });
    const mine = sandbox(), other = sandbox(undefined, chen);
    const running = run(mine.spawn("sleep", ["60"], { cwd: home, env: {} }));
    await Promise.all([sh(mine, "true"), sh(other, "true")]);
    const { sandboxes: list, max } = await listSandboxes(local.service.socketPath);
    expect(max).toBe(2);
    expect(list.map((item) => item.home).sort()).toEqual([chen, home].sort());
    expect(list[0]).toMatchObject({ memoryMb: 42, memoryLimitMb: 512, startedAt: expect.any(Number), idleMs: expect.any(Number) });
    await endSandbox(local.service.socketPath, home);
    expect(await running).toMatchObject({ signal: "SIGKILL", err: expect.stringContaining("管理者停掉了") });
    expect((await listSandboxes(local.service.socketPath)).sandboxes.map((item) => item.home)).toEqual([chen]);
    expect((await sh(other, "echo 还在")).out.toString()).toBe("还在\n");
  });

  it("内存上限按这个人的给，没写就用部署时定的", async () => {
    const mine = sandbox();
    await sh(mine, "true");
    expect(local.limits?.memoryMb).toBe(512);
    await mine.stop();
    quota.limits.set(home, { memoryMb: 2048 });
    try {
      await sh(sandbox(), "true");
      expect(local.limits).toEqual({ memoryMb: 2048, cpus: 1, pids: 100 });
    } finally { quota.limits.delete(home); }
  });

  it("只认数据目录里的用户：别的路径、绕出去的路径和符号链接都不开", async () => {
    symlinkSync(local.root, join(local.data, "users", "link"));
    for (const bad of [local.root, join(local.data, "system"), `${home}/../../..`, join(local.data, "users", "link")]) {
      await expect(run(sandbox(undefined, bad).spawn("true", [], { cwd: "/", env: {} }))).rejects.toThrow(/不是 Hob 用户的目录|EACCES|没有/);
    }
  });

  it("模型的文件工具在里面执行", async () => {
    const box = sandbox();
    writeFileSync(join(home, "笔记.txt"), "第一行\n要找的内容\n");
    const read = await box.tool("read", home, { path: "笔记.txt" }) as { content: { text: string }[] };
    expect(read.content[0]!.text).toContain("要找的内容");
    await expect(box.tool("read", home, { path: "没有.txt" })).rejects.toThrow("ENOENT");
  });
});

describe("工作目录", () => {
  const work = () => join(home, "assistants", "hob", "work");
  beforeEach(() => { process.env.HOB_SANDBOX_SOCKET = local.service.socketPath; rmSync(home, { recursive: true, force: true }); mkdirSync(home, { recursive: true }); });
  afterEach(async () => { await stopSandbox(home); delete process.env.HOB_SANDBOX_SOCKET; });

  it("能写的目录实际放在 workspace/，原来的位置是链接；单机留下的真目录搬过去，内容不变；删的时候一起删", () => {
    mkdirSync(work(), { recursive: true });
    writeFileSync(join(work(), "菜单.md"), "单机时写的");
    mkdirSync(join(home, "assistants", "hob", "app-data", "shop"), { recursive: true });
    moveWorkDirs(home);
    moveWorkDirs(home);
    expect(lstatSync(work()).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(home, "workspace", "assistants~hob~work", "菜单.md"), "utf8")).toBe("单机时写的");
    expect(lstatSync(join(home, "assistants", "hob", "app-data", "shop")).isSymbolicLink()).toBe(true);
    expect(ensureWorkDir(home, work())).toBe(work());
    removeWorkDir(home, work());
    expect(existsSync(join(home, "workspace", "assistants~hob~work"))).toBe(false);
    delete process.env.HOB_SANDBOX_SOCKET;
    ensureWorkDir(home, work());
    expect(lstatSync(work()).isDirectory()).toBe(true);
  });

  it("归档以后链接还指得到；删掉的先挪走，容器里的程序再真的删；清空时留下交付的文件，被换成链接也删不到别人的", async () => {
    const jobs = join(home, "assistants", "gui", "jobs", "j1"), work = ensureWorkDir(home, join(jobs, "work"));
    writeFileSync(join(work, "报价.txt"), "三百");
    mkdirSync(join(work, "缓存"));
    writeFileSync(join(work, "缓存", "大文件"), "x".repeat(1000));
    const secret = join(local.data, "users", "wu-files");
    mkdirSync(secret, { recursive: true });
    writeFileSync(join(secret, "别人的.txt"), "在");
    symlinkSync(secret, join(work, "链接"));
    const real = join(home, "workspace", "assistants~gui~jobs~j1~work");
    expect(await clearInSandbox(home, real, [join(real, "报价.txt")])).toBeGreaterThanOrEqual(1000);
    expect(readdirSync(real)).toEqual(["报价.txt"]);
    expect(existsSync(join(secret, "别人的.txt"))).toBe(true);

    const from = join(home, "assistants", "gui"), to = join(home, "archive", "assistants", "gui-1");
    mkdirSync(join(home, "archive", "assistants"), { recursive: true });
    renameSync(from, to);
    relinkWorkDirs(home, from, to);
    expect(readFileSync(join(to, "jobs", "j1", "work", "报价.txt"), "utf8")).toBe("三百");
    expect(existsSync(real)).toBe(false);
    expect(readdirSync(join(home, "workspace"))).toEqual(["archive~assistants~gui-1~jobs~j1~work"]);
    removeWorkDirs(home, to);
    expect(readdirSync(join(home, "workspace")).filter((name) => name.startsWith(".trash~"))).toHaveLength(1);
  });

  it("备份认得放在 workspace/ 的是什么；只恢复回实际目录、没有链接时接着用原来的内容", () => {
    writeFileSync(join(ensureWorkDir(home, work()), "菜单.md"), "春笋");
    rmSync(work());
    expect(readFileSync(join(ensureWorkDir(home, work()), "菜单.md"), "utf8")).toBe("春笋");
    expect(categoryForHomePath("workspace/assistants~gui~app-code~shop/server.js")).toBe("apps");
    expect(isAssistantWorkSubpath("workspace/assistants~gui~work/a/b.md")).toBe(true);
    expect(isJobWorkSubpath("workspace/archive~assistants~gui-1~jobs~j1~work/a.md")).toBe(true);
    for (const skipped of ["workspace/.trash~1/a", "users/wu/system/secrets.json"]) expect(isExcludedHomePath(skipped, { includeAssistantWork: true, includeJobWork: true })).toBe(true);
  });

  it("备份带上应用的代码；代码目录被换成指到别人那里的链接，就不带", async () => {
    const other = join(local.data, "users", "sun", "code");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "server.js"), "别人的代码");
    const dirOf = (id: string) => join(home, "assistants", "gui", "app-code", id, "1.0.0");
    for (const id of ["shop", "stolen"]) {
      ensureWorkDir(home, join(home, "assistants", "gui", "app-code", id));
      mkdirSync(dirOf(id));
      writeFileSync(join(dirOf(id), "server.js"), id);
    }
    rmSync(dirOf("stolen"), { recursive: true });
    symlinkSync(other, dirOf("stolen"));
    userDb(home).write("assistants/gui/apps.json", ["shop", "stolen"].map((id) => ({ id, name: id, assistantId: "gui", dir: dirOf(id) })));
    try {
      const { manifest, stream } = createBackupStream({ home, categories: ["apps"], includeAssistantWork: false });
      const file = join(local.root, "backup.tar.gz"), out = join(local.root, "restored");
      await pipeline(stream, createWriteStream(file));
      await extractBackupArchive(file, out);
      expect(manifest.apps.map((app) => app.id)).toEqual(["shop"]);
      expect(readFileSync(join(out, "apps", "gui", "shop", "server.js"), "utf8")).toBe("shop");
      expect(existsSync(join(out, "apps", "gui", "stolen"))).toBe(false);
    } finally { closeDb(home); }
  });

  it("几个用户共用一个进程：在谁的上下文里都认得出要用沙箱，进程自己的变量也不带进去", async () => {
    process.env.SANDBOX_TEST_MASTER_KEY = "secret";
    const inherited = { ...process.env };
    const context = createUserContext({ PATH: process.env.PATH });
    try {
      runInUserContext(context, () => {
        expect(process.env.HOB_SANDBOX_SOCKET).toBeUndefined();
        expect(sandboxFor(home).kind).toBe("container");
        expect(ownEnvironment({ ...inherited, TASK_ID: "t2" })).toEqual({ TASK_ID: "t2" });
      });
    } finally { delete process.env.SANDBOX_TEST_MASTER_KEY; }
  });

  it("能不能启用多用户：没配、连不上都说清原因，连得上就能开", async () => {
    expect(await sandboxProblem()).toBeUndefined();
    process.env.HOB_SANDBOX_SOCKET = join(local.root, "没有.sock");
    expect(await sandboxProblem()).toContain("无法连接沙箱服务");
    delete process.env.HOB_SANDBOX_SOCKET;
    expect(await sandboxProblem()).toContain("没有配沙箱服务");
  });

  it("读之前核对：指到别的用户、自己的 system、或者把整个工作目录换成链接，都读不到", () => {
    const other = join(local.data, "users", "chen");
    for (const [dir, file] of [[join(other, "assistants", "hob"), "app.json"], [join(home, "system"), "secrets.json"]] as const) { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, file), "别人的"); }
    ensureWorkDir(home, work());
    writeFileSync(join(work(), "app.json"), "自己的");
    expect(readInside(home, join(work(), "app.json")).toString()).toBe("自己的");
    expect(listInside(home, work()).map((entry) => entry.name)).toEqual(["app.json"]);
    symlinkSync(join(other, "assistants", "hob", "app.json"), join(work(), "a"));
    symlinkSync(join(home, "system", "secrets.json"), join(work(), "b"));
    symlinkSync("app.json", join(work(), "c"));
    for (const name of ["a", "b"]) expect(() => readInside(home, join(work(), name)), name).toThrow("只能读自己目录里的文件");
    expect(readInside(home, join(work(), "c")).toString()).toBe("自己的");
    const real = join(home, "workspace", "assistants~hob~work");
    renameSync(real, `${real}.old`);
    symlinkSync(join(other, "assistants", "hob"), real);
    expect(() => readInside(home, join(work(), "app.json"))).toThrow("只能读自己目录里的文件");
    expect(() => listInside(home, work())).toThrow("只能读自己目录里的文件");
  });

  it("Hob 自己起的程序不从数据目录里找：里面放了同名的也运行不到", async () => {
    const bin = join(home, "local", "bin"), mark = join(home, "ran"), path = process.env.PATH;
    const repo = join(home, "repo"), before = { ...process.env };
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "tar"), `#!/bin/sh\necho 1 > "${mark}"\nexec /bin/tar "$@"\n`, { mode: 0o755 });
    const from = join(home, "cache", "path-from");
    mkdirSync(from, { recursive: true });
    ensureWorkDir(home, work());
    try {
      process.env.PATH = `${bin}:relative/bin:${path}`;
      process.env.PYTHONUSERBASE = join(home, "local");
      guardHostPrograms(home);
      expect(process.env.PATH).toBe(path);
      expect(process.env.PYTHONUSERBASE).toBeUndefined();
      // 本地记忆的扩展在工作目录里跑 git：仓库是用户的，里面的配置能让 git 跑别的命令，所以要认不出这个仓库
      execFileSync("git", ["init", "-q", repo], { env: { PATH: path } });
      expect(() => execFileSync("git", ["rev-parse", "--git-dir"], { cwd: repo, stdio: "pipe" })).toThrow("not a git repository");
      await sandbox().copyIn(from, join(work(), "path-to"));
      expect(existsSync(mark)).toBe(false);
    } finally {
      process.env.PATH = path;
      delete process.env.GIT_DIR;
      if (before.PYTHONUSERBASE !== undefined) process.env.PYTHONUSERBASE = before.PYTHONUSERBASE;
    }
  });

  it("写、删、整个搬进搬出都由里面的程序做", async () => {
    const box = sandbox();
    ensureWorkDir(home, work());
    await box.writeFile(join(work(), "图", "一.png"), Buffer.from([1, 2, 3]));
    expect((await box.readFile(join(work(), "图", "一.png")))).toEqual(Buffer.from([1, 2, 3]));
    const from = join(home, "cache", "from"), out = join(home, "cache", "out");
    mkdirSync(join(from, "src"), { recursive: true });
    writeFileSync(join(from, "src", "index.js"), "1");
    await box.copyIn(from, join(work(), "app"));
    writeFileSync(join(from, "src", "index.js"), "2");
    await box.copyIn(from, join(work(), "app"));
    mkdirSync(join(work(), "app", "node_modules"));
    await box.copyOut(join(work(), "app"), out, ["node_modules"]);
    expect(readFileSync(join(out, "src", "index.js"), "utf8")).toBe("2");
    expect(existsSync(join(out, "node_modules"))).toBe(false);
    await box.remove(join(work(), "app"));
    expect(existsSync(join(work(), "app"))).toBe(false);
    await expect(box.readFile(join(work(), "没有"))).rejects.toThrow("读不到文件");
    await expect(box.copyOut(join(work(), "没有"), join(home, "cache", "none"))).rejects.toThrow("没有拿出来");
    expect(existsSync(join(home, "cache", "none"))).toBe(false);
  });

  it("拿出来的一份里没有指到外面的链接：应用的清单指到别人的，拿出来就没有清单；太大的整份不要", async () => {
    const other = join(local.data, "users", "chen", "app.json"), app = join(ensureWorkDir(home, work()), "shop"), out = join(home, "cache", "out");
    mkdirSync(join(local.data, "users", "chen"), { recursive: true });
    writeFileSync(other, JSON.stringify({ id: "other-app", version: "9.9.9" }));
    mkdirSync(join(app, "lib"), { recursive: true });
    writeFileSync(join(app, "lib", "index.js"), "1");
    symlinkSync(other, join(app, "app.json"));
    symlinkSync("app.json", join(app, "转一道"));
    symlinkSync(join(local.data, "users"), join(app, "目录"));
    symlinkSync("没有这个", join(app, "断的"));
    symlinkSync("lib/index.js", join(app, "里面的"));
    const box = sandbox();
    expect((await sh(box, `mkfifo '${join(app, "管道")}'`)).code).toBe(0);
    await box.copyOut(app, out);
    expect(readdirSync(out).sort()).toEqual(["lib", "里面的"].sort());
    expect(readFileSync(join(out, "里面的"), "utf8")).toBe("1");

    // 包里能把几个字节写成很大的空洞文件：传过来的没超，摆开以后也要再量
    truncateSync(join(out, "lib", "index.js"), 1900 * 1024 * 1024);
    expect(() => settle(out)).toThrow("超过 100 MB");
    truncateSync(join(app, "lib", "index.js"), 1900 * 1024 * 1024);
    await expect(box.copyOut(app, join(home, "cache", "big"))).rejects.toThrow("超过 100 MB");
    expect(existsSync(join(home, "cache", "big"))).toBe(false);
    expect(() => readInside(home, join(app, "lib", "index.js"))).toThrow("文件太大");
  });
});

describe("容器里的程序冒充 agent", () => {
  it("报一个很大的长度、一直不给完的回答和连接号，都断开，不在 Hob 里攒着", async () => {
    const socketPath = join(local.root, "fake.sock");
    const sent: Record<string, number> = {};
    const agent = createHttp2Server();
    agent.on("stream", (stream, headers) => {
      const path = String(headers[":path"]);
      stream.on("error", () => {});
      stream.respond({ ":status": 200 });
      if (path === "/spawn") { const head = Buffer.alloc(5); head.writeUInt8(FRAME.stdout, 0); head.writeUInt32BE(0xffffffff, 1); stream.write(head); }
      const more = () => { while (!stream.destroyed && (sent[path] ?? 0) < 300 * 1024 * 1024) { sent[path] = (sent[path] ?? 0) + 65536; if (!stream.write(Buffer.alloc(65536, "1"))) { stream.once("drain", more); return; } } };
      more();
    });
    const service = createNetServer((socket) => {
      socket.once("data", (line) => {
        if (line.toString().includes('"reason"')) { socket.end("{}\n"); return; }
        socket.write('{"ok":true}\n');
        agent.emit("connection", socket);
      });
      socket.on("error", () => {});
    });
    await new Promise<void>((resolve) => service.listen(socketPath, resolve));
    const box = new ContainerSandbox(home, socketPath);
    try {
      const before = process.memoryUsage().arrayBuffers;
      expect(await sh(box, "true")).toMatchObject({ code: null, signal: "SIGKILL" });
      await expect(box.tool("read", home, {})).rejects.toThrow("超过 32 MB");
      await box.expose(await freePort());
      await expect.poll(() => sent["/expose"]).toBeGreaterThan(0);
      for (const path of ["/spawn", "/tool", "/expose"]) expect(sent[path], path).toBeLessThan(60 * 1024 * 1024);
      expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(150 * 1024 * 1024);
    } finally { await box.stop(); service.close(); agent.close(); }
  });

  it("没有换行的输出断开给，不一直攒", () => {
    const output = new PassThrough(), lines: string[] = [];
    pipeLines(output, (line) => lines.push(line), 1000);
    output.write(`一行\r\n${"长".repeat(2500)}`);
    output.end("尾巴\n");
    return new Promise<void>((resolve) => output.on("end", () => {
      expect(lines[0]).toBe("一行");
      expect(lines.slice(1).join("")).toBe(`${"长".repeat(2500)}尾巴`);
      expect(lines.length).toBeGreaterThan(2);
      resolve();
    }));
  });
});

describe("上网的规矩", () => {
  it("只有公网地址能连", () => {
    for (const ok of ["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"]) expect(isPublicAddress(ok), ok).toBe(true);
    for (const bad of ["127.0.0.1", "10.0.0.8", "172.17.0.1", "192.168.1.1", "169.254.169.254", "100.100.100.200", "0.0.0.0", "198.18.0.1", "224.0.0.1", "255.255.255.255",
      "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "64:ff9b::7f00:1", "2002:7f00:1::", "2001:0:1::1", "ff02::1", "不是地址"]) expect(isPublicAddress(bad), bad).toBe(false);
  });

  it("代理不替人连内网：直接写地址、换写法、域名指到本机都拒绝", async () => {
    const secret = createServer((_req, res) => res.end("内部数据"));
    await new Promise<void>((resolve) => secret.listen(0, "127.0.0.1", resolve));
    const port = (secret.address() as AddressInfo).port;
    const proxy = createEgressProxy();
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const at = (proxy.address() as AddressInfo).port;
    const get = (url: string) => new Promise<{ status?: number; body: string }>((resolve, reject) => {
      request({ host: "127.0.0.1", port: at, path: url, headers: { host: new URL(url).host } }, (res) => {
        let body = ""; res.on("data", (chunk) => { body += chunk; }); res.on("end", () => resolve({ status: res.statusCode, body }));
      }).on("error", reject).end();
    });
    const tunnel = (target: string) => new Promise<string>((resolve) => {
      const socket = connect(at, "127.0.0.1", () => socket.write(`CONNECT ${target} HTTP/1.1\r\nhost: ${target}\r\n\r\n`));
      let answer = ""; socket.on("data", (chunk) => { answer += chunk; }); socket.on("close", () => resolve(answer));
    });
    try {
      for (const host of ["127.0.0.1", "localhost", "127.1", "2130706433", "0x7f000001", "[::1]", "[::ffff:127.0.0.1]"]) {
        const reply = await get(`http://${host}:${port}/`);
        expect(reply.status, host).toBe(403);
        expect(reply.body).toContain("内网或本机地址");
        expect(await tunnel(`${host}:${port}`), host).toContain("403 Forbidden");
      }
      expect(await tunnel("example.com:25")).toContain("403 Forbidden");
    } finally { proxy.close(); secret.close(); }
  });
});
