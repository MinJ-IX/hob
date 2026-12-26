// 连接程序在 Windows 上不一样的地方：路径写法、命令用哪种 shell、怎么停、登录时自动连接。
import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { connect, createServer } from "node:net";
import { homedir } from "node:os";
import { win32 } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import type { Prepared } from "../sandbox/serve.ts";
import type { SpawnSpec } from "../sandbox/wire.ts";

const run = promisify(execFile);
const system = (file: string) => win32.join(process.env.SystemRoot || "C:\\Windows", "System32", file);

/** Hob 说的路径换成 Windows 的：/C:/x、C:\x 都认，还有 Git Bash 的 /c/x；没有盘符的不猜 */
export function windowsPath(path: string): string {
  const [, drive, rest] = /^\/?([A-Za-z]):(?:[\\/](.*))?$/s.exec(path) ?? /^\/([A-Za-z])(?:\/(.*))?$/s.exec(path) ?? [];
  if (!drive) throw new Error(`这台电脑是 Windows，路径要带盘符，比如 C:/Users/me/site：${path}`);
  return win32.normalize(`${drive.toUpperCase()}:\\${rest ?? ""}`);
}

export interface WindowsShell { kind: "bash" | "powershell"; file: string; args: string[]; /** 命令放在这个环境变量里带进去 */ env?: string }

/** 有 Git Bash 用它，没有就用 PowerShell。引擎的找法会避开 WSL 那个 bash.exe，最后一步兜底找到的除外 */
export async function windowsShell(): Promise<WindowsShell> {
  const { getPowerShellConfig, getShellConfig } = await import("@earendil-works/pi-coding-agent");
  try {
    const { shell, args, commandTransport } = getShellConfig() as { shell: string; args: string[]; commandTransport?: string };
    if (commandTransport === "env") return { kind: "bash", file: shell, args, env: "PI_BASH_COMMAND" };
  } catch { /* 没有装 */ }
  const { shell, args } = getPowerShellConfig();
  return { kind: "powershell", file: shell, args };
}

// 5.1 默认按系统的语言输出（中文系统是 GBK），引擎也是这样改成 UTF-8 的
const UTF8 = "try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}\n";
// -Command 的退出码只有 0 和 1。最后一条是外部程序时用它自己的；5.1 把 2>&1 的错误输出当成失败，程序说成功的算成功
const EXIT = '\n;\nif ($?) { exit 0 }\nif ($LASTEXITCODE) { exit $LASTEXITCODE }\nif (($LASTEXITCODE -eq 0) -and ("$($Error[0].FullyQualifiedErrorId)" -like "NativeCommandError*")) { exit 0 }\nexit 1';
/** 环境变量和命令行都是 32767 个字符封顶 */
const MAX_COMMAND = 30_000;

/** Hob 发来的「bash -c 命令」换成这台电脑上的写法 */
export function windowsSpawn(spec: SpawnSpec, shell: WindowsShell): Required<Pick<Prepared, "file" | "args" | "kill">> & { env?: Record<string, string> } {
  const kill = stopTree;
  // 系统自带的 tar 按系统的语言认文件名，不说明是 UTF-8 中文就读不出来，系统语言里没有的字（表情、é）还是会报错；Git 的没有这个限制
  if (spec.file === "tar") return shell.env ? { file: shell.file, args: ["-c", 'exec tar "$@"', "tar", ...spec.args], kill } : { file: system("tar.exe"), args: ["--options", "hdrcharset=UTF-8", ...spec.args], kill };
  if (spec.file !== "bash" || spec.args[0] !== "-c") return { file: spec.file, args: spec.args, kill };
  const [, command = "", ...rest] = spec.args;
  if (command.length > MAX_COMMAND) throw Object.assign(new Error("命令太长，写进文件再运行"), { code: "E2BIG" });
  if (shell.env) {
    const mark = randomUUID();
    return { file: shell.file, args: [...shell.args, ...rest], env: { [shell.env]: command, [MARK]: mark }, kill: (child, last) => stopMarked(shell.file, mark, child, last) };
  }
  // 结尾的反引号会把后面接的一行也当成命令的一部分
  return { file: shell.file, args: [...shell.args, `${UTF8}${command}${command.endsWith("`") ? "" : EXIT}`], kill };
}

/** 两份合起来，同名的用后一份的。变量名不分大小写：Hob 那边的 PATH 不能把这台电脑的 Path 顶掉 */
export function windowsEnv(theirs: NodeJS.ProcessEnv, own: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const names = new Set(Object.keys(own).map((name) => name.toUpperCase()));
  return { ...Object.fromEntries(Object.entries(theirs).filter(([name]) => !names.has(name.toUpperCase()))), ...own };
}

/** Windows 没有进程组，按父子关系整棵停；中间那层已经退出的后代找不到。last：连接程序马上要退出，等它停完 */
function stopTree(child: ChildProcess, last: boolean): void {
  if (!child.pid || child.exitCode !== null) return;
  const args = ["/F", "/T", "/PID", String(child.pid)];
  if (last) spawnSync(system("taskkill.exe"), args, { stdio: "ignore", timeout: 5000, windowsHide: true });
  else spawn(system("taskkill.exe"), args, { stdio: "ignore", windowsHide: true }).on("error", () => child.kill());
}

/** 每条命令带一个自己的标记，它起的程序都会继承 */
const MARK = "HOB_RUN";
/** 参数是标记和 taskkill。先按父子关系停：cmd 这类程序起的，/proc 里没有 */
const STOP = `mark=$1 taskkill=$2
for i in 1 2 3; do
  found=$(grep -lsaz "^${MARK}=$mark\$" /proc/[0-9]*/environ | cut -d/ -f3)
  [ "$found" ] || break
  set --
  for pid in $found; do read -r win < /proc/$pid/winpid && set -- "$@" -PID "$win"; done
  "$taskkill" -F -T "$@"
  kill -9 $found
done 2>/dev/null`;

/** Git Bash 起程序会多隔一层，父子关系常常是断的；它的 /proc 看得到自己起的每个程序的环境变量，按标记找 */
function stopMarked(bash: string, mark: string, child: ChildProcess, last: boolean): void {
  const args = ["-c", STOP, "bash", mark, system("taskkill.exe")], how = { stdio: "ignore", timeout: 5000, windowsHide: true } as const;
  if (last) { spawnSync(bash, args, how); stopTree(child, last); }
  else spawn(bash, args, how).on("error", () => stopTree(child, last)).on("exit", () => stopTree(child, last));
}

// ---------- 登录时自动连接 ----------

const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
/** 后台那一份开着这条管道：连得上就是在运行，发一句话过去就停。管道只有本人写得进去 */
const pipeOf = (name: string) => `\\\\.\\pipe\\${name}-${createHash("sha256").update(homedir().toLowerCase()).digest("hex").slice(0, 12)}`;

export function listenForStop(name: string, stop: () => void): void {
  createServer((socket) => { socket.on("error", () => {}); socket.once("data", stop); }).on("error", () => {}).listen(pipeOf(name));
}

/** 当前用户的「启动」注册表项，不用管理员权限；conhost --headless 是为了不弹出窗口 */
export function windowsService(name: string, command: string[]) {
  const line = [system("conhost.exe"), "--headless", ...command].map((part) => (/[\s"]/.test(part) ? `"${part}"` : part)).join(" ");
  const reach = (said = "") => new Promise<boolean>((done) => {
    const socket = connect(pipeOf(name), () => { if (said) socket.end(said); else { socket.destroy(); done(true); } });
    socket.on("error", () => done(false));
    socket.on("close", () => done(true));
  });
  const running = () => reach();
  /** 等它变成在运行或者停下，最多 15 秒 */
  const settle = async (wanted: boolean) => {
    for (let tries = 0; tries < 150; tries += 1) { if (await running() === wanted) return true; await sleep(100); }
    return false;
  };
  const stop = async () => { if (await reach("stop") && !await settle(false)) throw new Error("后台程序没有停下来"); };
  return {
    where: `注册表 ${RUN_KEY} 中的 ${name}`,
    text: line,
    installed: () => run("reg", ["query", RUN_KEY, "/v", name], { windowsHide: true }).then(() => true, () => false),
    save: async () => { await run("reg", ["add", RUN_KEY, "/v", name, "/t", "REG_SZ", "/d", line, "/f"], { windowsHide: true }); },
    erase: async () => { await run("reg", ["delete", RUN_KEY, "/v", name, "/f"], { windowsHide: true }).catch(() => {}); },
    start: async () => {
      await stop();
      spawn(command[0]!, command.slice(1), { detached: true, stdio: "ignore", windowsHide: true }).on("error", () => {}).unref();
      if (!await settle(true)) throw new Error("后台程序没有启动起来");
    },
    stop,
    running,
  };
}
