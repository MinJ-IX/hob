// 执行接口：助手的命令、应用、定时检查、插件服务、供应商宿主都从这里起进程。
// 单机就是本机的 child_process；多用户时换成每人一个容器，调用的地方不用知道区别。
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import type { Duplex, Readable } from "node:stream";
import { killProcessGroup } from "../shell.ts";
import { ContainerSandbox, endSandbox, listSandboxes } from "./container.ts";
import { endDesktop, listDesktops } from "./desktop-link.ts";
import type { DesktopInfo, SandboxInfo } from "./wire.ts";
import { sandboxSocket } from "./workspace.ts";

export type { DesktopInfo, SandboxInfo };

/** spawn 的返回：本机就是 ChildProcess，容器里是长得一样的替身（没有本机 pid）。 */
export type SandboxChild = Pick<ChildProcess, "pid" | "stdin" | "stdout" | "stderr" | "exitCode" | "signalCode" | "kill" | "on" | "once" | "off"> & { /** 替身才有：连接断了、那头没了，不是程序自己退出的 */ lost?: boolean };

export interface SandboxSpawnOptions {
  cwd: string;
  /** 完整的环境，不再继承 Hob 自己的 */
  env: NodeJS.ProcessEnv;
  /** 默认不给标准输入；插件服务、供应商宿主这类靠标准输入说话的写 pipe */
  stdin?: "ignore" | "pipe";
  /** 单独成组，用 killProcessGroup 连孙进程一起结束。容器里总是成组。 */
  detached?: boolean;
  /** cwd 没有就先建，连同上级目录 */
  mkdir?: boolean;
}

interface SandboxCommon {
  spawn(file: string, args: readonly string[], options: SandboxSpawnOptions): SandboxChild;
  /** Hob 在本机 127.0.0.1:port 开的服务，让里面的程序用同一个地址连得到。返回的函数用完时调一次。 */
  expose(port: number): Promise<() => void>;
  /** 里面的程序在 127.0.0.1:port 听，让 Hob 用同一个地址连得到（应用的网页）。 */
  forward(port: number): Promise<void>;
  unforward(port: number): void;
}

/**
 * 每人一个容器。这时助手能写的目录 Hob 自己一律不写，也不整棵去读：用户的程序可以在里面放符号链接，把 Hob 引到别人那里。
 * 写、删、整棵搬都叫容器里的程序做（下面几个方法），骗也只骗得到自己；读单个文件用 workspace.ts 的 openChecked。
 */
export interface RemoteSandbox extends SandboxCommon {
  readonly kind: "container";
  /** 他在设置里选的时区，起程序时带进去。容器自己是 UTC，不带的话「今天」会差几个小时 */
  timezone?: () => string;
  /** 容器现在开着没有 */
  readonly running: boolean;
  /** 读里面看得到的一个文件，最多 100 MB */
  readFile(path: string): Promise<Buffer>;
  /** 写一个文件，上级目录没有就建；写完才换上去 */
  writeFile(path: string, data: Buffer | string | Readable, signal?: AbortSignal): Promise<void>;
  remove(path: string): Promise<void>;
  /** Hob 这边的一个目录整个放进去，换掉原来的 */
  copyIn(from: string, to: string): Promise<void>;
  /** 里面的一个目录整个拿出来，放到 Hob 自己的一个新目录，最多 100 MB；skip 是不要的子目录名 */
  copyOut(from: string, to: string, skip?: readonly string[]): Promise<void>;
  /** 执行引擎自带的文件工具 */
  tool(name: string, cwd: string, args: unknown, signal?: AbortSignal): Promise<unknown>;
  /** 接到里面 127.0.0.1:port 上的程序 */
  connect(port: number): Promise<Duplex>;
  stop(): Promise<void>;
}

export type Sandbox = (SandboxCommon & { readonly kind: "local" }) | RemoteSandbox;

/** 跑完一条命令拿输出，用法照 execFile：退出码不是 0 就抛错，错误上带 stdout、stderr、code。 */
export async function runInSandbox(home: string, file: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; maxBytes?: number; signal?: AbortSignal }): Promise<{ stdout: Buffer; stderr: string }> {
  const child = sandboxFor(home).spawn(file, args, { cwd: options.cwd, env: options.env, detached: true });
  const out: Buffer[] = [];
  let size = 0, stderr = "", stopped = "";
  const stop = (why: string) => { stopped ||= why; killProcessGroup(child, "SIGKILL"); };
  const timer = setTimeout(() => stop(`${options.timeoutMs / 1000} 秒没有完成`), options.timeoutMs);
  const cancel = () => stop("取消了");
  options.signal?.addEventListener("abort", cancel, { once: true });
  if (options.signal?.aborted) cancel();
  child.stdout!.on("data", (chunk: Buffer) => { size += chunk.length; if (size > (options.maxBytes ?? 1024 * 1024)) stop("输出太大"); else out.push(chunk); });
  child.stderr!.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-8000); });
  try {
    const code = await new Promise<number | null>((done, fail) => { child.on("error", fail); child.on("close", (value) => done(value)); });
    const stdout = Buffer.concat(out);
    if (code !== 0 || stopped) throw Object.assign(new Error(stopped || stderr.trim() || `退出码 ${code}`), { stdout, stderr, code });
    return { stdout, stderr };
  } finally { clearTimeout(timer); options.signal?.removeEventListener("abort", cancel); }
}

/** 程序的输出一行一行给。一行超过 max 个字就先断开给出去：没有换行的输出不能一直攒在 Hob 里。 */
export function pipeLines(stream: Readable | null, onLine: (line: string) => void, max = 64 * 1024): void {
  if (!stream) return;
  stream.setEncoding("utf8");
  let rest = "";
  stream.on("data", (chunk: string) => {
    const parts = (rest + chunk).split("\n");
    rest = parts.pop() ?? "";
    for (const line of parts) onLine(line.replace(/\r$/, ""));
    if (rest.length > max) { onLine(rest); rest = ""; }
  });
  stream.on("end", () => { if (rest) onLine(rest); rest = ""; });
}

const CLEAR = `const fs = require("fs"), path = require("path"), keep = new Set(JSON.parse(process.argv[2])); let freed = 0;
const clear = (dir) => { let kept = false; for (const item of fs.readdirSync(dir, { withFileTypes: true })) { const file = path.join(dir, item.name);
  try { if (keep.has(file)) kept = true; else if (item.isDirectory()) { if (clear(file)) kept = true; else fs.rmdirSync(file); } else { const { size } = fs.lstatSync(file); fs.unlinkSync(file); freed += size; } } catch { kept = true; } } return kept; };
clear(process.argv[1]); console.log(freed);`;

/** 清空用户的程序能写的一个目录，keep 里的文件留着，返回腾出多少字节。只在容器模式用：由里面的程序删，被换成链接也只删得到自己的。 */
export async function clearInSandbox(home: string, dir: string, keep: Iterable<string> = []): Promise<number> {
  const { stdout } = await runInSandbox(home, "node", ["-e", CLEAR, dir, JSON.stringify([...keep])], { cwd: "/", env: {}, timeoutMs: 10 * 60_000 });
  return Number(stdout.toString());
}

const local: Sandbox = {
  kind: "local",
  spawn: (file, args, { cwd, env, stdin = "ignore", detached = false, mkdir = false }) => {
    if (mkdir) mkdirSync(cwd, { recursive: true });
    return spawn(file, args, { cwd, env, detached: detached && process.platform !== "win32", stdio: [stdin, "pipe", "pipe"] });
  },
  expose: async () => () => {},
  forward: async () => {},
  unforward: () => {},
};

const containers = new Map<string, ContainerSandbox>();

/** 这个用户的命令在哪里跑。和 userDb(home) 一个用法：拿到 home 就是拿到了用户。配了 HOB_SANDBOX_SOCKET（沙箱服务）就在容器里。 */
export function sandboxFor(home: string): Sandbox {
  const socket = sandboxSocket();
  if (!socket) return local;
  const key = resolve(home);
  let sandbox = containers.get(key);
  if (!sandbox) containers.set(key, sandbox = new ContainerSandbox(key, socket));
  return sandbox;
}

/** Hob 退出、用户被删或停用时：停掉这个用户的容器 */
export async function stopSandbox(home: string): Promise<void> {
  const key = resolve(home), sandbox = containers.get(key);
  containers.delete(key);
  await sandbox?.close();
}

/** 能不能让几个人共用这台服务器：每个人的命令要在自己的容器里跑。返回原因就是不能。 */
export async function sandboxProblem(): Promise<string | undefined> {
  if (!sandboxSocket()) return "没有配沙箱服务（环境变量 HOB_SANDBOX_SOCKET）。几个人共用时，每个人的命令和应用要在自己的容器里跑，不然一个人的命令能读到所有人的数据。";
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("沙箱服务 15 秒没有回应")), 15_000); });
  try { await Promise.race([openSandboxes(), late]); return undefined; }
  catch (error) { return error instanceof Error ? error.message : String(error); }
  finally { clearTimeout(timer); }
}

/** 给管服务器的人看的：现在开着的沙箱，所有用户的，和同时最多能开几个。单机没有沙箱，是空的。 */
export async function openSandboxes(): Promise<{ sandboxes: SandboxInfo[]; max: number }> {
  const socket = sandboxSocket();
  return socket ? listSandboxes(socket) : { sandboxes: [], max: 0 };
}

/** 现在开着的云桌面，和同时最多能开几个；没有这项功能时是 0 */
export async function openDesktops(): Promise<{ desktops: DesktopInfo[]; max: number; problem?: string }> {
  const socket = sandboxSocket();
  return socket ? listDesktops(socket) : { desktops: [], max: 0 };
}

/** 停掉一个用户的云桌面，不管是哪个 Hob 进程开的；remove 是连他的桌面数据一起删 */
export async function endUserDesktop(home: string, { remove = false } = {}): Promise<void> {
  const socket = sandboxSocket();
  // 从没登录过的人还没有目录，也就没有桌面
  if (socket && existsSync(home)) await endDesktop(socket, resolve(home), remove);
}

/** 停掉一个用户的沙箱。只停这一次，不想让他再开要停用账号。 */
export async function endUserSandbox(home: string): Promise<void> {
  const socket = sandboxSocket();
  if (socket && existsSync(home)) await endSandbox(socket, resolve(home));
}
