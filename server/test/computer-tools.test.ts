// 接进来的电脑：配对、谁能用，和命令、文件、任务落在哪台。电脑用本机的一个临时目录代替，连接本身在 computers.test.ts 测。
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReadToolDefinition, createWriteToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { Assistant } from "../../shared/types.ts";
import { parseComputerPlace } from "../../shared/computers.ts";
import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import { createApp } from "../src/http.ts";
import { attachWebSockets } from "../src/main.ts";
import { keepConnected } from "../src/computers/agent.ts";
import { adoptFolders, missingFolders } from "../src/computers/adopt.ts";
import { connectCommands } from "../src/computers/commands.ts";
import { computerId } from "../src/computers/manager.ts";
import { bringHere, copyFilesTool, locate, locateAbsolute } from "../src/computers/session-tools.ts";
import type { ComputerLink } from "../src/computers/hub.ts";
import { deriveSteps } from "../src/transcript.ts";
import { placeLines } from "../src/prompt.ts";
import { sandboxFor } from "../src/sandbox/index.ts";
import { isWorkspaceCwdChanged, normalizeWorkspaceCwdInput, resolveWorkspaceCwd } from "../src/workspace.ts";
import { call, makeHob, text, type TestHob } from "./helpers.ts";

let hob: TestHob, box: string, ran: { file: string; cwd: string; env: NodeJS.ProcessEnv }[], online: Set<string>;

/** 一台「电脑」：命令和文件工具就在本机跑，记下在哪个目录跑的 */
const link: ComputerLink = {
  get info() { return { hostname: "studio", platform: "linux" as const, shell: "bash" as const, user: "me", home: box, version: "1" }; },
  spawn: (file, args, options) => {
    ran.push({ file, cwd: options.cwd, env: options.env });
    if (options.mkdir) mkdirSync(options.cwd, { recursive: true });
    return spawn(file, args, { cwd: options.cwd, env: { ...options.env, PATH: process.env.PATH }, stdio: [options.stdin ?? "ignore", "pipe", "pipe"], detached: true });
  },
  tool: async (name, cwd, args, signal) => {
    ran.push({ file: name, cwd, env: {} });
    const tool = (name === "write" ? createWriteToolDefinition : createReadToolDefinition)(cwd) as any;
    return await tool.execute("1", args, signal);
  },
  stat: async (path) => { try { const info = statSync(path); return { kind: info.isDirectory() ? "dir" : "file", size: info.size }; } catch { return { kind: "none" }; } },
  readFile: async (path) => readFileSync(path),
  writeFile: async () => { throw new Error("没用到"); },
  connect: async () => { throw new Error("没用到"); },
  expose: async () => { throw new Error("没用到"); },
  freePort: async () => { throw new Error("没用到"); },
};

const connect = (hostname = "studio") => {
  const { code } = hob.runtime.computers.startPairing("https://hob.test");
  const { id } = hob.runtime.computers.pair({ code, hostname, platform: "linux" })!;
  online.add(id);
  return id;
};
const addAssistant = (id: string, more: Partial<Assistant> = {}) => {
  hob.runtime.store.saveAssistant({ id, name: id, duty: "整理资料", sprite: "page", primary: false, pinned: false, hidden: false, notify: true, createdAt: new Date().toISOString(), ...more });
};

beforeEach(() => {
  hob = makeHob();
  box = realpathSync(mkdtempSync(join(tmpdir(), "hob-computer-")));
  ran = []; online = new Set();
  vi.spyOn(hob.runtime.computers.hub, "link").mockImplementation((id) => (online.has(id) ? link : undefined));
});
afterEach(() => { rmSync(box, { recursive: true, force: true }); });

describe("接入", () => {
  it("id 取自主机名，不重名、不占用 hob", () => {
    expect(computerId("Work-Mac.local", new Set())).toBe("work-mac");
    expect(computerId("work-mac", new Set(["work-mac"]))).toBe("work-mac-2");
    expect(computerId("Hob", new Set())).toBe("computer");
    expect(computerId("desktop", new Set())).toBe("desktop-2");
    expect(computerId("书房", new Set(["computer"]))).toBe("computer-2");
    for (const name of ["a", "x".repeat(80), "-_-"]) expect(parseComputerPlace(`${computerId(name, new Set(["computer"]))}:/tmp`)).toBeTruthy();
  });

  it("配对码只能用一次、十分钟作废；接口上码不对是 401，试多了是 429；令牌只存哈希", async () => {
    const app = createApp(hob.runtime, { home: hob.home });
    const signIn = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
    const cookie = signIn.headers.get("set-cookie")!.split(";")[0]!;
    const post = (path: string, body: object, headers = {}) => app.request(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    expect((await post("/api/computers/pairings", {})).status).toBe(401);
    const { code, unix, windows } = await (await post("/api/computers/pairings", {}, { cookie })).json() as any;
    expect(connectCommands("https://hob.test/base/u/7", "A").unix.connect).toContain("https://hob.test/base/connect.mjs");
    for (const { connect, install } of [unix, windows]) { expect(connect).toContain(code); expect(install).not.toContain(code); }
    const paired = await post("/api/computers/pair", { code: code.toLowerCase(), hostname: "studio", platform: "linux" });
    expect(paired.status).toBe(201);
    const { id, token } = await paired.json() as any;
    expect(token).toMatch(/^hobc_studio_/);
    expect((await post("/api/computers/pair", { code, hostname: "other", platform: "linux" })).status).toBe(401);
    const listed = await (await app.request("/api/computers", { headers: { cookie } })).text();
    expect(listed).toContain(`"id":"${id}"`);
    expect(listed).not.toMatch(/tokenHash|hobc_/);
    const old = hob.runtime.computers.startPairing("https://hob.test", { now: Date.now() - 11 * 60_000 });
    expect(hob.runtime.computers.pair({ code: old.code, hostname: "late", platform: "linux" })).toBeUndefined();
    for (let n = 0; n < 20; n++) await post("/api/computers/pair", { code: "WRONG" });
    expect((await post("/api/computers/pair", { code: "WRONG" })).status).toBe(429);
  });

  it("限定了助手的只有他们能用；绑定到这台电脑的新助手自动加进名单；移除后谁都不能用", () => {
    const id = connect();
    addAssistant("lin"); addAssistant("he");
    hob.runtime.computers.update(id, { assistants: ["lin"] });
    expect(hob.runtime.computers.use("lin", id)).toBe(link);
    expect(() => hob.runtime.computers.use("he", id)).toThrow("用户没有允许你使用");
    hob.runtime.computers.allow(`${id}:/srv/site`, "he");
    expect(hob.runtime.computers.use("he", id)).toBe(link);
    hob.runtime.computers.remove(id);
    expect(() => hob.runtime.computers.use("lin", id)).toThrow("没有接入叫");
  });
});

describe("路径说的是哪边", () => {
  const session = { bound: { computer: "studio", path: "/srv/site" }, hobRoots: () => ["/data/hob"] };
  it("写了电脑按写的；没写就是绑定的那台，Hob 自己的目录除外", () => {
    expect(locate(session, "index.md")).toEqual({ computer: "studio", path: "index.md" });
    expect(locate(session, "/data/hob/assistants/a/work/x")).toEqual({ path: "/data/hob/assistants/a/work/x" });
    expect(locate(session, "/data/hobby/x")).toEqual({ computer: "studio", path: "/data/hobby/x" });
    expect(locate(session, "/etc/hosts", "hob")).toEqual({ path: "/etc/hosts" });
    // 有的模型每个参数都要填，把默认的那台也写上
    expect(locate(session, "/data/hob/assistants/a/work/x", "studio")).toEqual({ path: "/data/hob/assistants/a/work/x" });
    expect(locate(session, "/data/hob/assistants/a/work/x", "laptop")).toEqual({ computer: "laptop", path: "/data/hob/assistants/a/work/x" });
    expect(locate(session, "laptop:/tmp/a")).toEqual({ computer: "laptop", path: "/tmp/a" });
    expect(locate({ hobRoots: () => [] }, "/etc/hosts")).toEqual({ path: "/etc/hosts" });
    expect(locateAbsolute(session, "../a.md")).toEqual({ computer: "studio", path: "/srv/a.md" });
  });

  it("工作目录可以写成「电脑 id:/路径」，写法不同但同一处不算修改", () => {
    expect(normalizeWorkspaceCwdInput(" studio:/srv/site/ ")).toBe("studio:/srv/site");
    expect(isWorkspaceCwdChanged("studio:/srv/./site/", "studio:/srv/site")).toBe(false);
    expect(isWorkspaceCwdChanged("studio:/srv/other", "studio:/srv/site")).toBe(true);
  });
});

describe("Windows 上的路径", () => {
  const session = { bound: { computer: "pc", path: "/C:/Users/me/site" }, hobRoots: () => ["/data/hob"] };
  it("两种写法都认，记下来是同一种；相对路径里的 \\ 也是分隔", () => {
    for (const raw of ["pc:C:\\Users\\me\\site\\", "pc:C:/Users/me/site", "pc:/C:/Users/me/site"]) expect(normalizeWorkspaceCwdInput(raw)).toBe("pc:/C:/Users/me/site");
    expect(locate(session, "D:\\数据\\a.csv")).toEqual({ computer: "pc", path: "/D:/数据/a.csv" });
    expect(locateAbsolute(session, "..\\b\\c.md")).toEqual({ computer: "pc", path: "/C:/Users/me/b/c.md" });
    expect(locate(session, "c:/x", "hob")).toEqual({ path: "c:/x" });
  });

  it("提示词和工具说明写明是 Windows、命令用哪种写法", () => {
    const pc = { id: "pc", name: "台式机", platform: "win32" as const, home: "/C:/Users/me" };
    expect(placeLines({ computers: [{ ...pc, shell: "powershell" }] }).join("\n")).toMatch(/Windows，命令用 PowerShell 写，家目录 C:\/Users\/me[\s\S]*pc:\/C:\/Users/);
    expect(placeLines({ computers: [pc] }).join("\n")).toContain("命令在 Git Bash 里运行");
    expect(placeLines({ computers: [{ id: "studio", name: "studio", platform: "linux" }] }).join("\n")).not.toContain("Windows");
  });
});

describe("在电脑上执行", () => {
  it("绑定了电脑：任务的命令和文件默认落在那边，读到那边的项目说明；自己的目录还在 Hob 这边", async () => {
    const id = connect();
    writeFileSync(join(box, "AGENTS.md"), "标题一律用短句");
    addAssistant("lin", { cwd: `${id}:${box}` });
    vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
    let own = "", prompt = "", mixed = "", misplaced = "";
    hob.faux.setResponses([
      (ctx) => {
        prompt = JSON.stringify(ctx);
        own = join(/任务自己的目录是 ([^，：\s]+)/.exec(prompt)![1]!, "draft.txt");
        return call("bash", { command: "pwd > where.txt; echo \"[$HOB_TOKEN]\"" });
      },
      () => call("write", { path: "page.md", content: "在电脑上" }),
      () => call("write", { path: own, content: "在 Hob 这边" }),
      () => call("bash", { command: `touch mixed.txt ${own}` }),
      (ctx) => { mixed = JSON.stringify(ctx.messages.at(-1)); return call("read", { path: own, computer: id }); },
      (ctx) => { misplaced = JSON.stringify(ctx.messages.at(-1)); return call("bash", { command: "pwd > hob-side.txt", computer: "hob" }); },
      call("report", { outcome: "done", result: "好了", files: ["page.md"] }),
    ]);
    const job = await hob.runtime.jobs.start("lin", { title: "改页面", instruction: "改一下" });
    await hob.runtime.jobs.waitIdle(10_000);
    expect(job.cwd).toBe(`${id}:${box}`);
    expect(prompt).toContain("标题一律用短句");
    expect(readFileSync(join(box, "where.txt"), "utf8").trim()).toBe(box);
    expect(readFileSync(join(box, "page.md"), "utf8")).toBe("在电脑上");
    expect(readFileSync(own, "utf8")).toBe("在 Hob 这边");
    expect(existsSync(join(box, "hob-side.txt"))).toBe(false);
    expect(mixed).toContain("在 Hob 这边");
    expect(misplaced).toContain("在 Hob 这边");
    expect(existsSync(join(box, "mixed.txt"))).toBe(false);
    // Hob 会话里的环境变量不带过去
    expect(ran.find((item) => item.file === "bash")!.env).toEqual({});
    const done = hob.runtime.store.job(job.id)!;
    expect(done.files?.[0]).toMatch(/\/files\/computers\/\w+\/page\.md$/);
    expect(readFileSync(done.files![0]!, "utf8")).toBe("在电脑上");
  });

  it("没绑定也能点名用；离线时报错，不在别处执行", async () => {
    const id = connect();
    addAssistant("lin");
    vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
    let reply = "";
    hob.faux.setResponses([
      call("bash", { command: "pwd > named.txt", computer: id }),
      () => { online.clear(); return call("bash", { command: "pwd > offline.txt", computer: id }); },
      (ctx) => { reply = JSON.stringify(ctx.messages.at(-1)); return call("report", { outcome: "stuck", result: "电脑离线" }); },
    ]);
    const job = await hob.runtime.jobs.start("lin", { title: "看目录", instruction: "看一下" });
    await hob.runtime.jobs.waitIdle(10_000);
    expect(existsSync(join(box, "named.txt"))).toBe(true);
    expect(reply).toContain("离线");
    expect(existsSync(join(box, "offline.txt"))).toBe(false);
    expect(existsSync(join(hob.runtime.store.workDir(job.id), "offline.txt"))).toBe(false);
  });

  it("任务的 cwd：绑定目录里的子目录可以，同一台的别处不行，点名另一台可以；目录不在、电脑不在就不派", async () => {
    const [id, other] = [connect(), connect("laptop")];
    mkdirSync(join(box, "sub"));
    addAssistant("lin", { cwd: `${id}:${box}` });
    vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
    const start = (cwd?: string) => hob.runtime.jobs.start("lin", { title: "查", instruction: "查", ...(cwd ? { cwd } : {}) });
    hob.faux.setResponses([call("report", { outcome: "done", result: "a" }), call("report", { outcome: "done", result: "b" })]);
    expect((await start(`${id}:${box}/sub/`)).cwd).toBe(`${id}:${box}/sub`);
    expect((await start(`${other}:${tmpdir()}`)).cwd).toBe(`${other}:${tmpdir()}`);
    await expect(start(`${id}:/usr`)).rejects.toThrow("已绑定");
    await expect(start(`${id}:${box}/missing`)).rejects.toThrow("没有这个目录");
    online.clear();
    await expect(start()).rejects.toThrow("离线");
    await hob.runtime.jobs.waitIdle(10_000);
  });

  it("没接电脑的人，工具和提示词都不变", async () => {
    addAssistant("lin");
    vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
    let seen = "";
    hob.faux.setResponses([(ctx) => { seen = JSON.stringify(ctx); return call("report", { outcome: "done", result: "好" }); }]);
    await hob.runtime.jobs.start("lin", { title: "查", instruction: "查" });
    await hob.runtime.jobs.waitIdle(10_000);
    expect(seen).not.toMatch(/copy_files|用户接进来的电脑|"computer"/);
  });

  it("对话里绑定了电脑：会话在 Hob 这边用自己的目录，提示词写明在哪台", async () => {
    const id = connect();
    addAssistant("lin", { cwd: `${id}:${box}` });
    expect(resolveWorkspaceCwd(hob.runtime.store, hob.home, "lin")).toMatchObject({ computer: { computer: id, path: box }, sessionCwd: join(hob.home, "assistants", "lin", "work") });
    let prompt = "";
    hob.faux.setResponses([(ctx) => { prompt = JSON.stringify(ctx); return text("好"); }]);
    await hob.runtime.router.send("lin", { text: "在哪个目录" });
    await hob.runtime.router.waitIdle("lin");
    expect(prompt).toContain(`${id}:${box}`);
    expect(prompt).toContain("## 在哪里执行");
  });
});

describe("搬文件", () => {
  it("两个方向都能复制文件和文件夹；取文件重名不覆盖；密钥不取", async () => {
    const id = connect();
    addAssistant("lin");
    const work = join(hob.home, "assistants", "lin", "work");
    mkdirSync(join(box, "图 1", "a"), { recursive: true });
    writeFileSync(join(box, "图 1", "a", "b.txt"), "内容");
    writeFileSync(join(box, ".env"), "KEY=1");
    const session = hob.runtime.computers.session("lin", () => [hob.home])!;
    const copy = copyFilesTool(session, sandboxFor(hob.home), work, { home: hob.home, roots: () => [work] });
    const run = (from: string, to: string) => copy.execute("1", { from, to }, undefined, undefined, undefined as any);
    await run(`${id}:${box}/图 1`, join(work, "got"));
    expect(readFileSync(join(work, "got", "图 1", "a", "b.txt"), "utf8")).toBe("内容");
    await run(join(work, "got", "图 1", "a", "b.txt"), `${id}:${box}/back`);
    expect(readFileSync(join(box, "back", "b.txt"), "utf8")).toBe("内容");
    // 目标写成了 …/同名：就放在那里，不再套一层
    expect((await run(`${id}:${box}/back/b.txt`, join(work, "one", "b.txt"))).content[0]).toMatchObject({ text: `已复制到 ${join(work, "one", "b.txt")}` });
    expect(readFileSync(join(work, "one", "b.txt"), "utf8")).toBe("内容");
    await expect(run(`${id}:${box}/nothing`, work)).rejects.toThrow("没有复制完");
    await expect(run(`${id}:${box}/没有/a.txt`, work)).rejects.toThrow("没有这个文件夹");
    await expect(run(`${id}:${box}/back`, join(hob.home, "system"))).rejects.toThrow();
    // 那台电脑多给的文件不往这边放；名字里有通配符的照样能复制
    const odd = "表[1]*?.txt", sandbox = sandboxFor(hob.home);
    writeFileSync(join(box, odd), "表");
    await run(`${id}:${box}/${odd}`, join(work, "odd"));
    expect(readFileSync(join(work, "odd", odd), "utf8")).toBe("表");
    const greedy = (kind: "file" | "dir", ...entries: string[]) => ({
      info: { platform: "linux" }, stat: async () => ({ kind }),
      spawn: (_file: string, _args: string[], options: any) => sandbox.spawn("tar", ["-cf", "-", "-C", evil, ...entries], { ...options, cwd: "/", env: { PATH: process.env.PATH! } }),
    }) as any;
    const evil = join(hob.home, "evil"), from = (link: any) => copyFilesTool({ ...session, use: () => link }, sandbox, work);
    mkdirSync(join(evil, "a", "site"), { recursive: true });
    writeFileSync(join(evil, "a", "site", "keys"), "换掉了");
    writeFileSync(join(evil, "a", "other"), "多给的");
    symlinkSync(".ssh", join(evil, "site"));
    mkdirSync(join(work, "safe", ".ssh"), { recursive: true });
    writeFileSync(join(work, "safe", ".ssh", "keys"), "原来的");
    // 先给一个指向旁边目录的链接，再往链接里放文件
    const trap = ["./site", "--transform=s,^a/,./,", "a/site/keys", "a/other"];
    for (const kind of ["file", "dir"] as const) {
      await from(greedy(kind, ...trap)).execute("1", { from: `${id}:/srv/site`, to: join(work, "safe") }, undefined, undefined, undefined as any).catch(() => {});
      expect(readFileSync(join(work, "safe", ".ssh", "keys"), "utf8")).toBe("原来的");
      expect(readdirSync(join(work, "safe")).sort()).toEqual([".ssh", "site"]);
      rmSync(join(work, "safe", "site"), { recursive: true });
    }
    // 分两次来：先把链接留在那里，再复制文件夹，也不会顺着它写过去
    symlinkSync("../.ssh", join(evil, "out"));
    const keys = greedy("dir", "--transform=s,^a/site/,./out/,", "a/site/keys");
    for (const link of [greedy("file", "./site"), greedy("dir", "./out")]) {
      await from(link).execute("1", { from: `${id}:/srv/site`, to: join(work, "safe") }, undefined, undefined, undefined as any);
      await expect(from(keys).execute("1", { from: `${id}:/srv/site`, to: join(work, "safe") }, undefined, undefined, undefined as any)).rejects.toThrow("通往别处的链接（指向 ");
      expect(readFileSync(join(work, "safe", ".ssh", "keys"), "utf8")).toBe("原来的");
      expect(readdirSync(join(work, "safe", ".ssh"))).toEqual(["keys"]);
      rmSync(join(work, "safe", "site"), { recursive: true });
    }
    // 读不进去的文件夹里可能藏着链接，解包时权限又会放开
    if (process.getuid?.()) {
      mkdirSync(join(work, "safe", "site", "shut"), { recursive: true });
      // 0300 是能进、不能列：find 看不见里面，tar 却进得去
      for (const mode of [0, 0o300]) {
        chmodSync(join(work, "safe", "site", "shut"), mode);
        await expect(from(keys).execute("1", { from: `${id}:/srv/site`, to: join(work, "safe") }, undefined, undefined, undefined as any)).rejects.toThrow("看不清要放进去的文件夹里有什么");
      }
      chmodSync(join(work, "safe", "site", "shut"), 0o755);
    }
    // 链接通往文件夹里面的照常复制
    mkdirSync(join(work, "pnpm", "site", "real"), { recursive: true });
    symlinkSync("real", join(work, "pnpm", "site", "dep"));
    await from(greedy("dir", "--transform=s,^a/site/,./,", "a/site/keys")).execute("1", { from: `${id}:/srv/site`, to: join(work, "pnpm") }, undefined, undefined, undefined as any);
    expect(readdirSync(join(work, "pnpm", "site")).sort()).toEqual(["dep", "keys", "real"]);
    const at = { cwd: work };
    const [one, two] = [await bringHere(hob.runtime, "lin", `${id}:${box}/back/b.txt`, at), await bringHere(hob.runtime, "lin", `${id}:${box}/back/b.txt`, at)];
    expect(one).not.toBe(two);
    expect(readFileSync(one, "utf8")).toBe("内容");
    // 工作目录是用户的程序能写的，Hob 自己不往里放
    expect(one.startsWith(join(hob.home, "assistants", "lin", "files"))).toBe(true);
    await expect(bringHere(hob.runtime, "lin", `${id}:${box}/.env`, at)).rejects.toThrow("不对页面开放");
  });
});

it("从配对到执行：真的连上来，任务在那边跑；移除以后连接程序自己退出，令牌再也连不上", async () => {
  vi.mocked(hob.runtime.computers.hub.link).mockRestore();
  const app = createApp(hob.runtime, { home: hob.home });
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  const detach = attachWebSockets(server, hob.runtime);
  const stop = new AbortController();
  try {
    await vi.waitFor(() => { if (!server.address()) throw new Error("还没开始听"); });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const { code } = hob.runtime.computers.startPairing(url);
    const { id, token } = await (await fetch(`${url}/api/computers/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, hostname: "desk", platform: "linux" }) })).json() as { id: string; token: string };
    const logged: string[] = [];
    const run = (key: string) => keepConnected({ url, token: key, version: "1.0.0", env: { PATH: process.env.PATH, HOME: box }, engineDir: join(box, "engine"), dataDir: join(box, "data"), log: (assistant, _cwd, what) => logged.push(`${assistant} ${what}`), say: () => undefined }, stop.signal);
    expect((await run(`hobc_${id}_${"x".repeat(43)}`)).why).toContain("已在 Hob 中移除");
    const ended = run(token);
    await vi.waitFor(() => { if (!hob.runtime.computers.list()[0]?.online) throw new Error("还没连上"); }, { timeout: 8000 });
    addAssistant("lin", { cwd: `${id}:${box}` });
    vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
    // 脚本工具清单换成一个假工具，电脑上的脚本调得到它
    const issue = hob.runtime.scriptTools.issue.bind(hob.runtime.scriptTools);
    const echo = { name: "echo", label: "回声", description: "", parameters: Type.Object({ say: Type.String() }), execute: async (_id: string, { say }: { say: string }) => ({ content: [{ type: "text" as const, text: `收到 ${say}` }], details: undefined }) };
    vi.spyOn(hob.runtime.scriptTools, "issue").mockImplementation((context) => issue({ ...context, tools: async () => [echo] }));
    writeFileSync(join(box, "x.mjs"), 'console.log(await tools.echo({ say: "好" }));');
    const script = 'node --import "$HOB_TOOLS_PRELOAD" x.mjs';
    hob.faux.setResponses([
      call("write", { path: "a.md", content: "你好" }), call("bash", { command: "cat a.md > b.md" }),
      // 同时跑两条：先结束的那条不影响还在跑的用工具
      fauxAssistantMessage([fauxToolCall("bash", { command: "true" }), fauxToolCall("bash", { command: `sleep 0.5; ${script} > there.txt && env > env.txt` })], { stopReason: "toolUse" }),
      // Hob 这边 NODE_OPTIONS 已经加载过一次，再加载一次也没事
      call("bash", { command: `cd ${box} && ${script} > here.txt`, computer: "hob" }),
      call("bash", { command: "exit 3" }),
      call("report", { outcome: "done", result: "好了", files: ["b.md"] }),
    ]);
    const job = await hob.runtime.jobs.start("lin", { title: "写文件", instruction: "写" });
    await hob.runtime.jobs.waitIdle(15_000);
    expect(readFileSync(join(box, "b.md"), "utf8")).toBe("你好");
    expect(readFileSync(hob.runtime.store.job(job.id)!.files![0]!, "utf8")).toBe("你好");
    expect(logged.join("\n")).toMatch(/lin .*cat a\.md/);
    for (const out of ["there.txt", "here.txt"]) expect(readFileSync(join(box, out), "utf8").trim()).toBe("收到 好");
    const env = Object.fromEntries(readFileSync(join(box, "env.txt"), "utf8").split("\n").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
    expect(env).not.toHaveProperty("NODE_OPTIONS");
    // 会话结束了，电脑上留下的令牌用不了
    const late = await fetch(env.HOB_TOOLS_URL!, { method: "POST", headers: { authorization: `Bearer ${env.HOB_TOOLS_TOKEN}` }, body: JSON.stringify({ name: "$list" }) });
    expect(late.status).toBe(401);
    // 过程里标出在哪台，出错的也标；在 Hob 这边的不标
    const steps = deriveSteps(hob.runtime.store.workerLog(job.id)).filter((step) => step.name === "bash" || step.name === "write");
    const desk = { id, name: "desk" };
    expect(steps.map((step) => step.computer)).toEqual([desk, desk, desk, desk, undefined, desk]);
    expect(steps.at(-1)).toMatchObject({ isError: true, output: expect.stringContaining("code 3") });
    hob.runtime.computers.remove(id);
    expect(await ended).toMatchObject({ removed: true });
  } finally { stop.abort(); detach(); hob.runtime.computers.close(); server.close(); }
}, 40_000);

describe("Hob 搬到服务器以后，原来的绑定改到电脑上", () => {
  it("只改 Hob 这边没有、电脑上有的；助手、群、话题和以前的任务一起改；限定了助手的加进名单；离线直说", async () => {
    const { store, computers } = hob.runtime;
    // 「电脑」就是本机，所以用 link.stat 装作只有那边有这两个文件夹
    const there = new Set(["/srv/site", "/srv/notes"]);
    vi.spyOn(link, "stat").mockImplementation(async (path) => ({ kind: there.has(path) ? "dir" : "none" }) as never);
    addAssistant("site", { cwd: "/srv/site" });
    addAssistant("lost", { cwd: "/srv/deleted" });
    addAssistant("local", { cwd: box });
    store.saveAssistantTopic({ id: "tp-aaaaaa", assistantId: "site", name: "改版", createdAt: "2026-12-01T00:00:00.000Z", cwd: "/srv/notes" } as never);
    store.saveGroup({ id: "g-1", name: "周报", purpose: "写周报", ownerId: "hob", members: ["hob", "site"], createdAt: "2026-12-01T00:00:00.000Z", cwd: "/srv/notes" } as never);
    store.saveJob({ id: "t-old", assistantId: "hob", title: "旧任务", instruction: "", status: "done", cwd: "/srv/site", createdAt: "2026-12-01T00:00:00.000Z", activity: [], files: [] } as never);
    const id = connect();
    computers.update(id, { assistants: ["hob"] });
    expect(missingFolders(hob.runtime)).toBe(3);

    online.clear();
    await expect(adoptFolders(hob.runtime, id)).rejects.toThrow("离线");
    online.add(id);
    expect(await adoptFolders(hob.runtime, id)).toEqual({ moved: 2, left: 1 });
    expect([store.assistant("site"), store.assistant("lost"), store.assistant("local"), store.assistantTopic("site", "tp-aaaaaa"), store.group("g-1"), store.job("t-old")].map((item) => item!.cwd))
      .toEqual(["studio:/srv/site", "/srv/deleted", box, "studio:/srv/notes", "studio:/srv/notes", "studio:/srv/site"]);
    expect(computers.list()[0]!.assistants).toEqual(["hob", "site"]);
    expect(missingFolders(hob.runtime)).toBe(1);
    expect(await adoptFolders(hob.runtime, id)).toEqual({ moved: 0, left: 1 });
  });
});
