// 会话里的命令和文件工具可以在用户接进来的电脑上执行：每个工具多一个 computer 参数，不填就在这个会话绑定的地方。
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { pipeline } from "node:stream/promises";
import { isAbsolute, join, posix, resolve } from "node:path";
import { Type } from "typebox";
import {
  createBashTool, createEditToolDefinition, createFindToolDefinition, createGrepToolDefinition, createLsToolDefinition, createReadToolDefinition, createWriteToolDefinition,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { computerPlace, DESKTOP, HOB_SIDE, parseComputerPlace, shownPath, slashPath, SYSTEMS, type ComputerPlace, type ComputerView } from "../../../shared/computers.ts";
import type { Group } from "../../../shared/types.ts";
import type { DesktopToolSession } from "../desktop-tools.ts";
import type { HobRuntime } from "../runtime.ts";
import { sandboxFor, type Sandbox, type SandboxChild } from "../sandbox/index.ts";
import { remoteBash } from "../sandbox/session-tools.ts";
import { bundledPlaywrightSkillDir, visibleSkills } from "../skills.ts";
import { splitCommands } from "../transcript.ts";
import { isInside } from "../workspace.ts";
import { writablePath } from "../write-protection.ts";
import type { ComputerLink } from "./hub.ts";

type AnyTool = ToolDefinition<any, any>;
const DEFAULTS: Record<string, (cwd: string) => AnyTool> = {
  bash: (cwd) => createBashTool(cwd) as unknown as AnyTool,
  read: createReadToolDefinition as (cwd: string) => AnyTool, edit: createEditToolDefinition as (cwd: string) => AnyTool, write: createWriteToolDefinition as (cwd: string) => AnyTool,
  grep: createGrepToolDefinition as (cwd: string) => AnyTool, find: createFindToolDefinition as (cwd: string) => AnyTool, ls: createLsToolDefinition as (cwd: string) => AnyTool,
};

/** 一个会话能用哪些电脑、默认在哪台 */
export interface SessionComputers {
  bound?: ComputerPlace;
  list: ComputerView[];
  /** 云桌面能不能当一个地方用 */
  desktop?: boolean;
  /** 连不上、不让用会抛错。云桌面要现接，所以可能是 Promise */
  use(id: string): ComputerLink | Promise<ComputerLink>;
  /** 这些目录只在 Hob 这边有（数据目录、技能）：绑定了电脑，读它们也不用写 computer */
  hobRoots(): string[];
  /** 在那台电脑上跑一条命令时要带的变量（Hob 的工具） */
  environment?(link: ComputerLink): Promise<Record<string, string>>;
}

/**
 * 一条路径说的是哪边：写了电脑的按写的；没写就是绑定的那台，Hob 自己的目录除外。computer 没有就是 Hob 这边。
 * computer 参数写的就是绑定的那台时和没写一样：有的模型每个参数都要填，填的是默认值。
 */
export function locate(session: Pick<SessionComputers, "bound" | "hobRoots">, path: string, computer?: string): { computer?: string; path: string } {
  const named = parseComputerPlace(path);
  const at = named?.path ?? path;
  const hobOnly = () => isAbsolute(at) && (at.startsWith(join(tmpdir(), "pi-")) || session.hobRoots().some((root) => isInside(root, at)));
  const id = named?.computer ?? (computer === session.bound?.computer ? undefined : computer) ?? (session.bound && !hobOnly() ? session.bound.computer : HOB_SIDE);
  return id === HOB_SIDE ? { path: at } : { computer: id, path: slashPath(at) };
}

/** 同上，并把相对路径接到那边的工作目录上；Hob 这边的相对路径接到 cwd 上由调用的人做。 */
export function locateAbsolute(session: Pick<SessionComputers, "bound" | "hobRoots">, path: string): { computer?: string; path: string } {
  const at = locate(session, path);
  // 绑定的是 Windows 上的文件夹，相对路径里的 \ 也是分隔
  if (/^\/[A-Za-z]:/.test(session.bound?.path ?? "") && at.computer === session.bound!.computer) at.path = at.path.replaceAll("\\", "/");
  return at.computer && at.computer === session.bound?.computer ? { ...at, path: posix.resolve(session.bound.path, at.path) } : at;
}

/** otherwise 说不填时在哪 */
export function computerParameter({ bound, list, desktop }: Pick<SessionComputers, "bound" | "list" | "desktop">, otherwise = `就在 ${bound?.computer ?? HOB_SIDE}`) {
  const ids = [...new Set([...(bound ? [bound.computer] : []), ...list.map((item) => item.id), ...(desktop ? [DESKTOP] : []), HOB_SIDE])];
  const names = ids.map((id) => {
    const view = list.find((item) => item.id === id);
    if (id === DESKTOP && desktop) return "desktop（云桌面，你当前的屏幕）";
    return id === HOB_SIDE ? "hob（Hob 自己这边）" : view ? `${id}（${view.name === id ? "" : `${view.name}，`}${SYSTEMS[view.platform]}${view.shell ? "，命令用 PowerShell 写" : ""}）` : id;
  });
  return Type.Optional(Type.Unsafe<string>({ type: "string", enum: ids, description: `在哪里执行，不填${otherwise}。可以填：${names.join("、")}。` }));
}

/** 给 names 里的命令和文件工具加上 computer 参数；tools 里没有的先用引擎自带的那份补上。 */
export function computerTools(tools: AnyTool[], names: string[], cwd: string, session: SessionComputers): AnyTool[] {
  const parameter = computerParameter(session);
  const wrap = (base: AnyTool): AnyTool => ({
    ...base,
    parameters: { ...base.parameters, properties: { ...base.parameters.properties, computer: parameter } },
    execute: async (id, { computer, ...args }: Record<string, unknown> & { computer?: string }, signal, onUpdate, ctx) => {
      const at = typeof args.path === "string" ? locate(session, args.path, computer) : { computer: computer ?? session.bound?.computer, path: undefined };
      const input = at.path === undefined ? args : { ...args, path: at.path };
      if (!at.computer || at.computer === HOB_SIDE) return base.execute(id, input, signal, onUpdate, ctx);
      // 过程里要看得到在哪执行。抛错的话引擎会丢掉 details，所以出错也当结果返回
      const place = { id: at.computer, name: at.computer === DESKTOP ? "云桌面" : session.list.find((item) => item.id === at.computer)?.name ?? at.computer };
      const mark = <T extends { details?: unknown }>(result: T): T => ({ ...result, details: { ...(result.details as object | undefined), computer: place } });
      const failed = (error: unknown) => ({ content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], details: undefined, isError: true });
      try {
        const link = await session.use(at.computer);
        const dir = at.computer === session.bound?.computer ? session.bound.path : link.info.home;
        if (base.name !== "bash") return mark(await link.tool(base.name, dir, input, signal) as Awaited<ReturnType<AnyTool["execute"]>>);
        // 没写在哪台、命令里又有 Hob 这边的路径：多半是忘了写，在那台电脑上跑会建出没用的目录
        const mixed = computer ? undefined : session.hobRoots().find((root) => String(input.command).includes(root));
        if (mixed) throw new Error(`没有执行：命令里的 ${mixed} 在 Hob 这边，这条命令会在 ${at.computer} 上运行。要在 Hob 这边运行就写 computer: "hob"；${at.computer} 上要用那边的文件，先用 copy_files 复制过去。`);
        // 引擎优先用会话的 cwd，那是 Hob 这边的目录：不管它传什么，都在那台电脑的 dir 里跑。Hob 这边的环境变量不带过去
        const shell = remoteBash(link, link.redact);
        const exec: typeof shell.exec = async (command, _cwd, options) => shell.exec(command, dir, { ...options, env: at.computer === DESKTOP ? {} : await session.environment?.(link) ?? {} });
        const started = link.note?.();
        const result = await (createBashTool(dir, { operations: { exec } }) as unknown as AnyTool).execute(id, input, signal, onUpdate && ((partial) => onUpdate(mark(partial))), ctx).catch(failed);
        const notes = [
          await started ?? "",
          session.desktop && at.computer !== DESKTOP && runsPlaywright(String(input.command)) ? `（playwright-cli 在 ${at.computer} 上运行，用的是那台电脑自己的浏览器，不是云桌面。要操作云桌面里的网页，用 browser 工具。）` : "",
        ].filter(Boolean);
        return mark({ ...result, content: [...result.content, ...notes.map((note) => ({ type: "text" as const, text: `\n${note}` }))] });
      } catch (error) {
        const wrong = at.path !== undefined && session.hobRoots().some((root) => isInside(root, at.path!));
        const result = failed(error);
        return mark(wrong ? { ...result, content: [...result.content, { type: "text" as const, text: `\n（这个路径在 Hob 这边，computer 要写 "hob"。）` }] } : result);
      }
    },
  });
  const wrapped = names.filter((name) => name in DEFAULTS);
  return [
    ...tools.filter((tool) => !wrapped.includes(tool.name)),
    ...wrapped.map((name) => wrap(tools.findLast((tool) => tool.name === name) ?? DEFAULTS[name]!(cwd))),
  ];
}

/** 命令里有一条运行的是 playwright-cli（认命令名，参数里提到的不算）。 */
const runsPlaywright = (command: string): boolean => splitCommands(command).commands.some((words) => {
  const at = words.findIndex((word) => !/^[A-Za-z_]\w*=/.test(word));
  return /(?:^|\/)playwright-cli$/.test(words[words[at] === "npx" ? at + 1 : at] ?? "");
});

const bothClosed = (child: SandboxChild): Promise<string | undefined> => new Promise((done) => {
  let stderr = "";
  child.stderr!.on("data", (chunk: Buffer) => { stderr = (stderr + chunk).slice(-2000); });
  // 起始目录不在时，Node 说的是「spawn tar ENOENT」，看不出是哪里不对
  child.on("error", (error: NodeJS.ErrnoException) => done(error.syscall?.startsWith("spawn") && error.code === "ENOENT" ? "没有这个文件夹" : error.message));
  child.on("close", (code) => done(code === 0 ? undefined : stderr.trim() || `退出码 ${code}`));
});

/**
 * 要放进去的文件夹（$1）会不会把东西带到别处：它自己是链接，或者里面有通往外面的目录链接（第二段）。
 * 旧一点的 GNU tar 会顺着上一次复制来的链接写出去；macOS 和 Windows 自带的 tar 自己会拦，不看第二段。
 * 通往里面的不算（pnpm 装的依赖全是这种）；有读不进去的文件夹就看不全，按失败算。
 */
const LEADS_OUT = `[ -L "./$1" ] && { readlink "./$1"; exit; }
[ -e "./$1" ] || exit 0
cd "./$1" || exit 1`;
const INNER_LINKS = `
set -o pipefail
here=$(pwd -P)
find . -type l -xtype d -exec readlink -f {} + | { while IFS= read -r to; do case "$to/" in "$here"/*) ;; *) echo "$to"; cat >/dev/null ;; esac; done; }`;

/** 两边各起一个 tar 接起来：文件和文件夹一个办法，权限和时间也带得过去。 */
export function copyFilesTool(session: SessionComputers, hob: Pick<Sandbox, "spawn">, cwd: string, guard?: { home: string; roots: () => string[] }): AnyTool {
  const side = async (raw: string) => {
    const { computer, path } = locateAbsolute(session, raw);
    const link = computer ? await session.use(computer) : undefined;
    const at = computer ? path : resolve(cwd, path);
    const env = computer ? { COPYFILE_DISABLE: "1" } : { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin" };
    // macOS 和没装 Git 的 Windows 是 bsdtar，解包时把名字当通配符
    const bsd = link ? link.info.platform === "darwin" || link.info.shell === "powershell" : process.platform === "darwin";
    // 从目标目录里起 tar，不用 -C：Git Bash 的 tar 会把 C: 当成远程主机
    const spawn = (file: string, args: string[], cwd: string, more: { stdin?: "pipe"; mkdir?: true } = {}) => (link ?? hob).spawn(file, args, { cwd, env, detached: true, ...more });
    const folder = async () => link ? (await link.stat(at)).kind === "dir" : await bothClosed(spawn("test", ["-d", at], "/")) === undefined;
    const leadsOut = async (into: string, name: string) => {
      if (link?.info.shell === "powershell") return "";
      const child = spawn("bash", ["-c", bsd ? LEADS_OUT : LEADS_OUT + INNER_LINKS, "bash", name], into, { mkdir: true });
      let found = "";
      child.stdout!.on("data", (chunk: Buffer) => { found += chunk; });
      const problem = await bothClosed(child);
      if (problem) throw new Error(`没有复制：看不清要放进去的文件夹里有什么。${problem}`);
      return found.trim();
    };
    return { at, folder, leadsOut, member: (name: string) => `./${bsd ? name.replace(/[\\*?[\]]/g, "\\$&") : name}`, label: computer ? computerPlace(computer, at) : at, local: !computer, noGit: link?.info.shell === "powershell", tar: (cwd: string, args: string[], more?: { stdin?: "pipe"; mkdir?: true }) => spawn("tar", args, cwd, more) };
  };
  return {
    name: "copy_files",
    label: "复制文件",
    description: "把一个文件或文件夹从一个地方复制到另一个地方：Hob 这边、云桌面、用户的电脑，任意两处之间都可以。",
    parameters: Type.Object({
      from: Type.String({ description: "要复制的文件或文件夹。在 Hob 这边的写 hob:/绝对路径，在云桌面的写 desktop:/绝对路径，在电脑上的写「电脑 id:/绝对路径」。" }),
      to: Type.String({ description: "放进哪个文件夹，写法和 from 一样；没有会新建，里面同名的文件会被覆盖。复制过去名字不变。" }),
    }, { additionalProperties: false }),
    execute: async (_id, { from, to }: { from: string; to: string }, signal) => {
      const source = await side(from), target = await side(to);
      signal?.throwIfAborted();
      if (target.local && guard) writablePath(guard.home, guard.roots(), target.at);
      const name = posix.basename(source.at);
      if (!name) throw new Error("from 要写具体的文件或文件夹，不能是整个磁盘。");
      // 按 cp 的习惯把目标写成了 …/同名：说的就是它自己，不再往里套一层
      const into = posix.basename(target.at) === name ? posix.dirname(target.at) : target.at;
      // 读的那头可能是别的电脑，不信它给的包：文件夹在同名的文件夹里解开，文件只认那一个名字，多塞的都落不到旁边。
      const whole = await source.folder();
      const elsewhere = whole && await target.leadsOut(into, name);
      if (elsewhere) throw new Error(`没有复制：${target.label} 里已有的 ${name} 带着通往别处的链接（指向 ${elsewhere}），复制进去会改到那边的文件。换一个放的位置，或者先看清这个链接是做什么的再处理。`);
      // 先起写的那头：目录建不了时直接抛错，读的那头还没起
      const unpack = whole ? target.tar(`${into.replace(/\/$/, "")}/${name}`, ["-xf", "-"], { stdin: "pipe", mkdir: true }) : target.tar(into, ["-xf", "-", "--no-recursion", target.member(name)], { stdin: "pipe", mkdir: true });
      const pack = whole ? source.tar(source.at, ["-cf", "-", "."]) : source.tar(posix.dirname(source.at), ["-cf", "-", `./${name}`]);
      const stop = () => { pack.kill("SIGKILL"); unpack.kill("SIGKILL"); };
      signal?.addEventListener("abort", stop, { once: true });
      try {
        const [packed, unpacked] = await Promise.all([bothClosed(pack), bothClosed(unpack), pipeline(pack.stdout!, unpack.stdin!).catch(stop)]);
        if (signal?.aborted) throw new Error("取消了，已经复制过去的部分还在那边。");
        if (packed || unpacked) throw new Error(`没有复制完：${[packed && `读 ${source.label}：${packed}`, unpacked && `写 ${target.label}：${unpacked}`].filter(Boolean).join("；")}${source.noGit || target.noGit ? "。这台 Windows 没有装 Git，文件名里有系统语言以外的字（比如表情）时复制不了：换个文件名，或者请用户装上 Git for Windows 再重新运行连接程序" : ""}`);
        return { content: [{ type: "text" as const, text: `已复制到 ${into === target.at ? `${target.label.replace(/\/$/, "")}/${name}` : target.label}` }], details: undefined };
      } finally { signal?.removeEventListener("abort", stop); }
    },
  };
}

/** 这个助手在这里只存在于 Hob 这边的目录：数据目录和看得到的技能。 */
export const hobRootsOf = (runtime: HobRuntime, assistantId: string, group?: Group) => (): string[] =>
  [runtime.home, bundledPlaywrightSkillDir(), ...visibleSkills(runtime, assistantId, group).map((skill) => skill.dir)];

/**
 * 工具收到的一条文件路径换成 Hob 这边的绝对路径，好发给用户、交给任务。
 * 在电脑上的先取一份；相对路径按会话的工作目录算。
 */
export async function bringHere(runtime: HobRuntime, assistantId: string, raw: string, at: { cwd: string; bound?: ComputerPlace; group?: Group; desktop?: Pick<DesktopToolSession, "computer"> }): Promise<string> {
  const { computer, path } = locateAbsolute({ ...(at.bound ? { bound: at.bound } : {}), hobRoots: hobRootsOf(runtime, assistantId, at.group) }, raw);
  if (!computer) return resolve(at.cwd, path);
  if (computer !== DESKTOP || !at.desktop) return runtime.computers.fetch(assistantId, { computer, path });
  return runtime.computers.fetch(assistantId, { computer, path }, await at.desktop.computer());
}

/** bringHere 反过来：把 Hob 这边的一个文件写到电脑或云桌面上。 */
export async function sendThere(runtime: HobRuntime, assistantId: string, { computer, path }: ComputerPlace, hobFile: string, desktop: Pick<DesktopToolSession, "computer">): Promise<void> {
  const sandbox = sandboxFor(runtime.home);
  const data = sandbox.kind === "container" ? await sandbox.readFile(hobFile) : await readFile(hobFile);
  const link = computer === DESKTOP ? await desktop.computer() : runtime.computers.use(assistantId, computer, true);
  await link.writeFile(path, data);
}
