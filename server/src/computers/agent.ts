// 装在用户自己电脑上的连接程序：主动连到 Hob，替他的助手在这台电脑上起进程、读写文件。命令行那层在 cli-connect.ts。
// Hob 说什么都按不可信的处理：路径解开链接再判断，格式不对的只回一句错误，不会让这个程序停下来。
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { chmod, lstat, mkdir, open, readlink, realpath, rename, rm, stat } from "node:fs/promises";
import type { IncomingHttpHeaders, ServerHttp2Stream } from "node:http2";
import { createRequire } from "node:module";
import { homedir, hostname, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { text } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { Duplex } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WebSocket } from "ws";
import { shownPath, slashPath } from "../../../shared/computers.ts";
import { answer, http2Server, serve } from "../sandbox/serve.ts";
import { FRAME, frame, onFrames, send } from "../sandbox/wire.ts";
import type { ComputerInfo } from "./hub.ts";
import type { ProgramInfo } from "./program.ts";
import { greeting, Link, MAX_MESSAGE, OVER, REPLACED, TIMES } from "./link.ts";
import { windowsEnv, windowsPath, windowsShell, windowsSpawn } from "./windows.ts";

export interface ConnectOptions {
  /** Hob 的地址，多用户的带 /u/<用户 id> */
  url: string;
  token: string;
  version: string;
  /** 只许用这些文件夹；没有就不限 */
  folders?: string[];
  /** 命令的环境，见 loginEnv */
  env: NodeJS.ProcessEnv;
  /** 打成一个文件时，这个文件在哪：文件工具也在里面 */
  program?: string;
  /** Hob 说了它的版本和能下载的程序。busy 是现在有没有命令在跑、文件在传 */
  onHob?(about: ProgramInfo, busy: () => boolean): void;
  /** 文件搜索要用的 rg、fd 这台电脑上没有时，下载到这里 */
  engineDir: string;
  /** 在这台电脑上跑的应用和检查脚本，各自在这里有一个存东西的目录 */
  dataDir: string;
  /** 记一笔：谁、在哪、做了什么 */
  log(assistant: string, cwd: string, what: string): void;
  /** 连接状态有变化 */
  say(message: string): void;
  times?: typeof TIMES;
}

const reason = (error: unknown) => error instanceof Error ? error.message : String(error);
const missing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

declare const HOB_CONNECT_VERSION: string | undefined;

/** Windows 上 Hob 说的是 /C:/x 这种，回给它的也写成这样 */
const windows = process.platform === "win32";
const inside = (folder: string, path: string) => { const rest = relative(folder, path); return rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest); };

/** 解开所有链接以后的路径；还没有的那一段接在最近的上级后面，断掉的链接看它指到哪 */
export async function realPath(path: string): Promise<string> {
  try { return await realpath(path); }
  catch (error) { if (!missing(error) || dirname(path) === path) throw error; }
  const target = await readlink(path).catch(() => undefined);
  return target === undefined ? join(await realPath(dirname(path)), basename(path)) : realPath(resolve(await realPath(dirname(path)), target));
}

/** 两份环境变量合起来，同名的用后一份的；NODE_OPTIONS 两份都要 */
function mergeEnv(first: NodeJS.ProcessEnv, last: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const both = windows ? windowsEnv(first, last) : { ...first, ...last };
  if (first.NODE_OPTIONS && last.NODE_OPTIONS) both.NODE_OPTIONS = `${first.NODE_OPTIONS} ${last.NODE_OPTIONS}`;
  return both;
}

/** 一条和 Hob 的连接上，这台电脑能做的事。embedded 是在云桌面里：标准输出就是那条连接 */
function serveComputer({ folders, env, engineDir, dataDir, version, program, onHob, log }: ConnectOptions, embedded = false) {
  const shell = windows ? windowsShell() : undefined;
  shell?.catch(() => {});
  const allowed = async (said: unknown): Promise<string> => {
    const path = windows && typeof said === "string" ? windowsPath(said) : said;
    if (typeof path !== "string" || !isAbsolute(path)) throw new Error(`要写完整的路径：${String(path)}`);
    const real = await realPath(path);
    if (folders && !folders.some((folder) => inside(folder, real))) throw new Error(`${path} 不在这台电脑允许使用的文件夹里。能用的是：${folders.join("、")}`);
    return real;
  };
  /** 应用和检查脚本存东西的目录，名字是它在 Hob 里的编号 */
  const ownDir = async (name: unknown): Promise<string> => {
    if (typeof name !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/i.test(name)) throw new Error(`编号不对：${String(name)}`);
    const dir = join(dataDir, name);
    await mkdir(dir, { recursive: true });
    return dir;
  };
  const who = (headers: IncomingHttpHeaders) => { try { return decodeURIComponent(String(headers["x-assistant"] ?? "")); } catch { return ""; } };
  const base = serve({
    loopback: "127.0.0.1",
    prepare: async (spec, headers) => {
      const own = spec.data === undefined ? undefined : await ownDir(spec.data);
      log(who(headers), spec.cwd || own || "", /(^|\/)(ba|z|da)?sh$/.test(spec.file) && spec.args[0] === "-c" ? String(spec.args[1]) : [spec.file, ...spec.args].join(" "));
      const cwd = !spec.cwd && own ? own : await allowed(spec.cwd);
      if (spec.mkdir) await mkdir(cwd, { recursive: true });
      const found = await stat(cwd).catch(() => undefined);
      if (!found?.isDirectory()) throw Object.assign(new Error(`电脑上没有这个文件夹：${spec.cwd}`), { code: "ENOENT" });
      const given = own ? { ...spec.env, HOB_APP_DATA: shownPath(slashPath(own)) } : spec.env;
      // 同名的以这台电脑自己的为准：Hob 那边的 PATH、HOME 在这里没有意义。应用的是用户专门给它设的，反过来
      const whole = spec.service ? mergeEnv(env, given) : mergeEnv(given, env);
      if (!shell) return { cwd, env: whole, ...(embedded ? { kill: killWithSudo, detached: true } : {}) };
      const { env: more, ...how } = windowsSpawn(spec, await shell);
      return { cwd, env: { ...whole, ...more }, ...how };
    },
    prepareTool: async (raw, headers) => {
      const args = raw.args as { path?: unknown }, call = windows ? { ...raw, cwd: windowsPath(raw.cwd) } : raw;
      log(who(headers), call.cwd, `${call.name} ${typeof args?.path === "string" ? args.path : ""}`);
      // 引擎认的写法：开头可以带 @，~ 是主目录
      const said = typeof args?.path === "string" ? args.path.replace(/^@/, "").replace(/^~(?=[\\/]|$)/, homedir()) : ".";
      const path = windows && /^(\/|[A-Za-z]:)/.test(said) ? windowsPath(said) : said;
      if (!folders) return path === said ? call : { ...call, args: { ...args, path } };
      // 换成解开以后的完整路径再交给它，检查的和打开的就是同一个
      return { ...call, cwd: await allowed(call.cwd), args: { ...args, path: await allowed(resolve(call.cwd, path)) } };
    },
    tools: {
      env: { ...env, PI_CODING_AGENT_DIR: engineDir },
      // fork 默认把输出接到自己的标准输出上，会混进协议里
      ...(embedded ? { stdio: ["ignore", 2, 2, "ipc"] as const } : {}),
      // npm 装的包在 node_modules 里，node 不肯直接跑里面的 TypeScript
      ...(program ? { file: program, args: ["--tools"] } : { execArgv: ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href] }),
    },
  });

  const hello = async (): Promise<ComputerInfo> => ({ hostname: hostname(), platform: process.platform as ComputerInfo["platform"], shell: (await shell)?.kind ?? "bash", user: userInfo().username, home: slashPath(homedir()), version, data: slashPath(dataDir), ...(folders ? { folders: folders.map(slashPath) } : {}) });

  const look = async (stream: ServerHttp2Stream) => {
    const real = await allowed((JSON.parse(await text(stream)) as { path?: unknown }).path);
    try {
      const found = await stat(real);
      return { kind: found.isFile() ? "file" : found.isDirectory() ? "dir" : "other", real: slashPath(real), size: found.size };
    } catch (error) { if (missing(error)) return { kind: "none" }; throw error; }
  };

  const read = async (stream: ServerHttp2Stream, headers: IncomingHttpHeaders) => {
    const { path, maxBytes } = JSON.parse(await text(stream)) as { path: string; maxBytes?: number };
    log(who(headers), "", `read ${path}`);
    // 管道没人写时，打开就会一直等
    const file = await open(await allowed(path), constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const found = await file.stat();
      if (!found.isFile()) throw new Error(`${path} 不是文件`);
      if (maxBytes !== undefined && found.size > maxBytes) throw new Error(`${path} 有 ${Math.ceil(found.size / 1024 / 1024)} MB，超过了 ${Math.round(maxBytes / 1024 / 1024)} MB`);
      const source = file.createReadStream();
      stream.on("close", () => source.destroy());
      source.on("data", (chunk) => send(stream, frame(FRAME.stdout, chunk as Buffer), source));
      await new Promise<void>((done, fail) => { source.on("end", done); source.on("close", done); source.on("error", fail); });
    } finally { await file.close().catch(() => {}); }
  };

  const write = async (stream: ServerHttp2Stream, headers: IncomingHttpHeaders) => {
    const path = decodeURIComponent(String(headers["x-path"]));
    log(who(headers), "", `write ${path}`);
    const real = await allowed(path);
    const before = await lstat(real).catch(() => undefined);
    if (before && !before.isFile()) throw new Error(`${path} 不是文件，不能覆盖`);
    await mkdir(dirname(real), { recursive: true });
    const draft = join(dirname(real), `.hob-${randomUUID()}.tmp`);
    const mode = before ? before.mode & 0o777 : 0o666;
    const out = createWriteStream(draft, { flags: "wx", mode });
    try {
      let whole = false;
      await new Promise<void>((done, fail) => {
        out.on("error", fail);
        out.on("finish", done);
        stream.on("close", () => { if (!whole) fail(new Error("没有传完")); });
        if (stream.destroyed) { fail(new Error("没有传完")); return; }
        onFrames(stream, (type, body) => {
          if (type === FRAME.stdin) send(out, body, stream);
          else if (type === FRAME.stdinEnd) { whole = true; out.end(); }
        });
      });
      if (before) await chmod(draft, mode);
      await rename(draft, real);
    } catch (error) { out.destroy(); await rm(draft, { force: true }); throw error; }
  };

  let moving = 0;
  /** 收发文件内容的那两个：做完了说一声，没做成说原因 */
  const report = async (stream: ServerHttp2Stream, work: Promise<unknown>) => {
    moving += 1;
    void work.catch(() => {}).then(() => { moving -= 1; });
    stream.on("error", () => {});
    stream.respond({ ":status": 200 });
    const last = await work.then(() => frame(FRAME.exit), (error: unknown) => frame(FRAME.error, JSON.stringify({ message: reason(error) })));
    if (!stream.destroyed) stream.end(last);
  };

  const server = http2Server((stream, headers) => {
    switch (headers[":path"]) {
      case "/hello":
        void answer(stream, hello());
        void text(stream).then((said) => {
          const { version: at, sha256: hash } = JSON.parse(said) as Record<string, unknown>;
          if (typeof at === "string") onHob?.({ version: at, ...(typeof hash === "string" ? { sha256: hash } : {}) }, () => base.busy() || moving > 0);
        }).catch(() => {});
        return;
      case "/stat": void answer(stream, look(stream)); return;
      case "/read": void report(stream, read(stream, headers)); return;
      case "/write": void report(stream, write(stream, headers)); return;
      default: if (base.route(stream, headers)) return;
    }
    stream.respond({ ":status": 404 });
    stream.end();
  });
  return { server, end: () => base.end() };
}

/** 整组杀掉；云桌面里常用 sudo 装软件，root 的子进程要再用 sudo 杀一次 */
function killWithSudo(child: ChildProcess): void {
  const group = -child.pid!;
  try { process.kill(group, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return; }
  try { execFileSync("sudo", ["-n", "kill", "-KILL", "--", String(group)], { stdio: "ignore", timeout: 5000 }); } catch { /* 没有 sudo，或者组里已经没有别人 */ }
}

/** connect.mjs --serve：标准输入输出当成和 Hob 的那条连接。不登录、不更新、不读配对信息，环境就用给它的 */
export function serveStdio(): void {
  // 标准输出只能有协议的字节
  console.log = console.info = console.debug = console.error;
  const data = join(homedir(), ".cache", "hob-link");
  const declared = typeof HOB_CONNECT_VERSION === "string" ? HOB_CONNECT_VERSION : "dev";
  const { server, end } = serveComputer({ url: "", token: "", version: declared, env: process.env, program: fileURLToPath(import.meta.url), engineDir: join(data, "engine"), dataDir: join(data, "data"), log: () => {}, say: () => {} }, true);
  const over = () => { end(); process.exit(0); };
  const connection = Duplex.from({ readable: process.stdin, writable: process.stdout });
  connection.on("error", over);
  connection.on("close", over);
  process.stdin.on("end", over);
  process.stdout.on("error", over);
  for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) process.on(signal, over);
  server.emit("connection", connection);
}

/** 一直连着，断了就重连。返回就是不用再连了：why 是给用户看的原因，removed 是令牌已经作废。 */
export async function keepConnected(options: ConnectOptions, signal: AbortSignal): Promise<{ why: string; removed?: true }> {
  const { url, token, say, times = TIMES } = options;
  const address = `${url.replace(/^http/, "ws").replace(/\/+$/, "")}/api/computers/link`;
  let resume = randomUUID() as string;
  let link: Link | undefined;

  const start = (): Link => {
    link?.destroy();
    const { server, end } = serveComputer(options);
    const opened = link = new Link(times);
    opened.on("error", () => {});
    // 连接结束，上面没跑完的命令跟着结束
    opened.on("close", () => { end(); if (link === opened) { link = undefined; resume = randomUUID(); } });
    server.emit("connection", opened);
    return opened;
  };

  const once = () => new Promise<{ met: boolean; code: number; why: string; status?: number }>((done) => {
    const ws = new WebSocket(address, { headers: { authorization: `Bearer ${token}`, "x-hob-resume": resume }, perMessageDeflate: false, handshakeTimeout: 15_000, maxPayload: MAX_MESSAGE });
    let met = false, status: number | undefined, why = "";
    const stop = () => { if (link) link.leave(OVER, "连接程序已退出"); else ws.terminate(); setTimeout(() => ws.terminate(), 1000).unref(); };
    const quiet = setTimeout(() => ws.terminate(), times.silent);
    signal.addEventListener("abort", stop, { once: true });
    ws.on("unexpected-response", (_request, response) => { status = response.statusCode; response.resume(); ws.terminate(); });
    ws.on("error", (error) => { why ||= error.message; });
    ws.once("message", (data) => {
      const hello = greeting(data);
      clearTimeout(quiet);
      if (!hello || signal.aborted) { ws.terminate(); return; }
      met = true;
      // 说是新开的：Hob 重启过，或者断得太久，上次那条已经没了
      (hello.fresh || !link ? start() : link).attach(ws, { met: hello });
      say("已连接");
    });
    ws.on("close", (code, text) => { clearTimeout(quiet); signal.removeEventListener("abort", stop); done({ met, code, why: text.toString() || why, status }); });
  });

  let wait = 1000;
  try {
    while (!signal.aborted) {
      const { met, code, why, status } = await once();
      if (signal.aborted) break;
      if (status === 401) return { why: "这台电脑已在 Hob 中移除。需要继续使用时，请在 Hob 的「设置 → 电脑」中重新生成配对命令。", removed: true };
      if (code === REPLACED) return { why: "这台电脑上的另一个连接程序已连接到 Hob，本程序退出。" };
      if (met) wait = 1000;
      say(`${met ? "连接已断开" : "无法连接 Hob"}${status ? `（HTTP ${status}）` : why ? `（${why}）` : ""}，将自动重试`);
      // 错开一点，Hob 重启后不会所有电脑同一刻连上来
      await sleep(wait * (1 + Math.random() / 5), undefined, { signal }).catch(() => {});
      wait = Math.min(wait * 2, 30_000);
    }
    return { why: "已退出" };
  } finally { link?.destroy(); }
}

/** 不带进命令里的：Hob 自己的设置，npx 起这个程序时加的，和只对当时那个 shell 有意义的（bash 看到 SSH_CLIENT 会以为是远程登录，去读 .bashrc） */
const own = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
  // 开机启动的没有语言设置，中文文件名会显示成问号
  ...(env.LANG || env.LC_ALL ? {} : { LANG: process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8" }),
  ...Object.fromEntries(Object.entries(env).filter(([name]) => !/^(HOB_|npm_)|^(_|SHLVL|PWD|OLDPWD|INIT_CWD|SSH_CLIENT|SSH_CONNECTION|SSH_TTY)$/.test(name))),
});

/** 照用户平时打开终端那样取一次环境变量，nvm、Homebrew 装的命令才找得到；10 秒取不到就用当前的 */
export async function loginEnv(timeoutMs = 10_000): Promise<NodeJS.ProcessEnv> {
  const current = own(process.env), mark = randomUUID();
  // Windows 的环境变量存在注册表里，和打开终端时拿到的一样
  if (windows) return current;
  const shell = userInfo().shell || process.env.SHELL || "/bin/sh";
  const child = spawn(shell, ["-ilc", `'${process.execPath.replaceAll("'", "'\\''")}' -e 'process.stdout.write("${mark}" + JSON.stringify(process.env) + "${mark}")'`], { cwd: homedir(), env: current, detached: true, stdio: ["ignore", "pipe", "ignore"] });
  const stop = () => { if (child.pid) try { process.kill(-child.pid, "SIGKILL"); } catch { /* 已经退出 */ } };
  const timer = setTimeout(stop, timeoutMs);
  try {
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
    // 配置文件里可能把别的程序留在后台、一直占着输出，看到后一个记号就够了
    await new Promise<void>((done) => { child.on("error", () => done()); child.on("close", () => done()); child.stdout.on("data", () => { if (output.split(mark).length === 3) done(); }); });
    const found = output.split(mark)[1];
    return found ? own(JSON.parse(found) as NodeJS.ProcessEnv) : current;
  } catch { return current; }
  finally { clearTimeout(timer); child.stdout.destroy(); child.unref(); }
}
