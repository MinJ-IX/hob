// 沙箱里能写的目录怎么放。容器里 assistants/、groups/ 整个只读，用户的程序改不了 Hob 的记录；
// 真要写的那几种（工作目录、应用的代码和数据、定时检查的目录）实际放在 workspace/ 下，原来的位置是一个指过去的链接。
// 链接由 Hob 建、放在只读的地方，用户的程序换不掉；新建助手、任务时不用重开容器。
// 单机模式就是普通目录，什么都不变。
import { closeSync, constants, createReadStream, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, type Dirent, type Stats } from "node:fs";
import { randomUUID } from "node:crypto";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ReadableStream as WebStream } from "node:stream/web";
import { hostEnv } from "../user-context.ts";
import { SANDBOX_TRASH } from "./wire.ts";

/**
 * 沙箱服务在哪；没有就是单机。一定从 hostEnv 读：process.env 是当前用户自己的那份，里面没有这一项，
 * 看漏了就会把别人的命令放到 Hob 这边来跑。
 */
export const sandboxSocket = (): string | undefined => hostEnv.HOB_SANDBOX_SOCKET;
/** 用户的程序在不在容器里 */
export const inContainers = (): boolean => Boolean(sandboxSocket());

/**
 * 启动时叫一次。服务器版里用户的程序能写数据目录里的一部分，Hob 自己起的程序不能受那里面的东西影响。沙箱里的环境另有一份，不受影响。
 */
export function guardHostPrograms(home: string): void {
  if (!inContainers()) return;
  const root = resolve(home);
  const inside = (path: string) => !relative(root, path).startsWith("..");
  // 镜像的 PATH 最前面是主人装工具的地方，沙箱里的程序往那放一个假的 tar，就会在 Hob 这边运行
  hostEnv.PATH = (hostEnv.PATH ?? "").split(delimiter).filter((dir) => isAbsolute(dir) && !inside(dir)).join(delimiter);
  // 镜像里还有一批指到那里的（PYTHONUSERBASE、NPM_CONFIG_PREFIX……），道理一样
  for (const [key, value] of Object.entries(hostEnv)) if (key !== "HOB_HOME" && key !== "PATH" && value && isAbsolute(value) && inside(value)) delete hostEnv[key];
  // 本地记忆的扩展会在工作目录里跑 git，而仓库的配置是用户的程序写的，能让 git 去跑别的命令。
  // 指到一个没有的仓库，它就只读文件；Hob 自己在服务器版里不用 git
  hostEnv.GIT_DIR = "/nonexistent";
}

const workspaceDir = (home: string) => join(home, "workspace");
/** 实际放在哪由原来的位置定，所以只看名字就知道是谁的；备份恢复以后也接得回去 */
const placeFor = (home: string, path: string) => join(workspaceDir(home), relative(home, path).split(sep).join("~"));
/** 反过来：workspace/ 里的相对路径（/ 分隔）换回原来的位置，别的原样 */
export function originalPath(rel: string): string {
  const [top, name, ...rest] = rel.split("/");
  return top === "workspace" && name && !name.startsWith(SANDBOX_TRASH) ? [...name.split("~"), ...rest].join("/") : rel;
}
const kindOf = (path: string) => {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat?.isSymbolicLink() ? "link" : stat?.isDirectory() ? "dir" : stat ? "other" : undefined;
};

/** 建一个助手能写的目录，返回原来的路径。 */
export function ensureWorkDir(home: string, path: string): string {
  if (!inContainers()) { mkdirSync(path, { recursive: true }); return path; }
  const kind = kindOf(path);
  if (kind === "link") {
    // 只恢复了一部分备份时，链接在、实际的目录不在
    const real = workDirTarget(home, path);
    if (real && !kindOf(real)) mkdirSync(real, { recursive: true });
    return path;
  }
  if (kind === "other") throw new Error(`${path} 不是目录`);
  const real = placeFor(home, path), there = kindOf(real);
  mkdirSync(workspaceDir(home), { recursive: true });
  // 那个位置上已经有目录、这边没有：恢复备份以后就是这样，接着用。别的情况都让开
  if (there && (there !== "dir" || kind === "dir")) toTrash(home, real);
  // 单机时留下的真目录搬过去，同一块盘上就是改个名
  if (kind === "dir") renameSync(path, real); else mkdirSync(real, { recursive: true });
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(relative(dirname(path), real), path);
  return path;
}

/** 删掉的先改个名，容器下次开的时候由里面的程序真的删 */
const toTrash = (home: string, real: string) => renameSync(real, join(workspaceDir(home), `${SANDBOX_TRASH}${randomUUID()}`));

/** 工作目录实际放在 workspace/ 的哪里；不是这样放的（单机）就没有 */
export function workDirTarget(home: string, path: string, from = path): string | undefined {
  if (kindOf(path) !== "link") return undefined;
  const real = resolve(dirname(from), readlinkSync(path));
  return dirname(real) === workspaceDir(home) ? real : undefined;
}

/** 连同实际放东西的地方一起删。Hob 不进去一个个删：删的时候可能被换成链接，引到别人那里。 */
export function removeWorkDir(home: string, path: string): void {
  const real = workDirTarget(home, path);
  if (real && kindOf(real)) {
    if (inContainers()) toTrash(home, real);
    else rmSync(real, { recursive: true, force: true });
  }
  rmSync(path, { recursive: true, force: true });
}

const listDirs = (dir: string) => existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => join(dir, entry.name)) : [];
const listEntries = (dir: string) => existsSync(dir) ? readdirSync(dir).map((name) => join(dir, name)) : [];
/** 一个助手目录下所有能写的目录 */
const workDirsOf = (assistant: string) => [
  join(assistant, "work"),
  ...listDirs(join(assistant, "jobs")).map((job) => join(job, "work")),
  ...["app-code", "app-data", "routines"].flatMap((kind) => listEntries(join(assistant, kind))),
];

/** 助手的目录改了位置（归档）以后：放在 workspace/ 的跟着改名，链接重写 */
export function relinkWorkDirs(home: string, from: string, to: string): void {
  for (const path of workDirsOf(to)) {
    const real = workDirTarget(home, path, join(from, relative(to, path)));
    if (!real) continue;
    rmSync(path);
    if (kindOf(real)) renameSync(real, placeFor(home, path));
    symlinkSync(relative(dirname(path), placeFor(home, path)), path);
  }
}

/** 删一个助手之前，把它放在 workspace/ 的一起删 */
export function removeWorkDirs(home: string, assistant: string): void {
  for (const path of workDirsOf(assistant)) if (workDirTarget(home, path)) removeWorkDir(home, path);
}

/** 从单机换过来、从备份恢复以后：把已有的工作目录都搬到能写的地方。每次开容器前跑，搬过的不动。 */
export function moveWorkDirs(home: string): void {
  const move = (path: string) => { if (kindOf(path) === "dir") ensureWorkDir(home, path); };
  for (const assistant of listDirs(join(home, "assistants"))) workDirsOf(assistant).forEach(move);
  for (const group of listDirs(join(home, "groups"))) listDirs(join(group, "routines")).forEach(move);
}

/**
 * 用户的程序能写的地方，读之前都过这里：解开链接后还在这个用户自己的目录里才算数。
 * 不能只和工作目录比——工作目录自己也在能写的地方，可以被整个换成链接。单机时用户就是机器的主人，不查。
 */
export function realInside(home: string, path: string): string {
  const real = realpathSync(path);
  if (!inContainers()) return real;
  const rel = relative(realpathSync(home), real);
  const top = rel.split(sep)[0];
  if (!rel || top === ".." || isAbsolute(rel) || top === "system" || top === "users") throw new Error("只能读自己目录里的文件");
  return real;
}

/** 打开一个解开过链接的路径。判断和打开之间可能被换掉，所以打开以后再核对打开的到底是哪个；管道、设备不读。 */
export function openChecked(real: string, directory = false): number {
  const fd = openSync(real, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (directory ? !stat.isDirectory() : !stat.isFile()) throw new Error(directory ? "不是文件夹" : "不是普通文件");
    if (inContainers() && readlinkSync(`/proc/self/fd/${fd}`) !== real) throw new Error("文件刚刚被换掉了，再试一次");
    return fd;
  } catch (error) { closeSync(fd); throw error; }
}

/** 整个读进内存最多这么大。服务器上几个字节就能做出一个几十 GB 的空洞文件，一个人不能把大家的 Hob 撑爆 */
const MAX_READ = 100 * 1024 * 1024;

export function readChecked(real: string): Buffer {
  const fd = openChecked(real);
  try {
    if (!inContainers()) return readFileSync(fd);
    const { size } = fstatSync(fd);
    if (size > MAX_READ) throw new Error(`文件太大（${Math.ceil(size / 1024 / 1024)} MB），最多 ${MAX_READ / 1024 / 1024} MB`);
    // 按打开时的大小读：读的同时还在变长的，后来的不要
    const data = Buffer.alloc(size);
    let at = 0;
    for (let read = 1; at < size && read > 0; at += read) read = readSync(fd, data, at, size - at, at);
    return data.subarray(0, at);
  } finally { closeSync(fd); }
}

/** 读一个文件：解开链接、判断范围、打开、核对一次做完。 */
export const readInside = (home: string, path: string): Buffer => readChecked(realInside(home, path));

/** 边读边发，不进内存，多大都行；limit 是最多发多少。开始发才真的打开，没人收（HEAD 请求）就不会留下没关的文件。 */
export function streamChecked(real: string, limit = Infinity): { size: number; body: ReadableStream<Uint8Array> } {
  const fd = openChecked(real);
  let size: number;
  try { size = Math.min(fstatSync(fd).size, limit); } finally { closeSync(fd); }
  async function* pieces() {
    let left = size;
    if (left) for await (const chunk of createReadStream(real, { fd: openChecked(real), start: 0, end: size - 1 }) as AsyncIterable<Buffer>) { left -= chunk.length; yield new Uint8Array(chunk); }
    // 长度已经告诉对方了，少了就断开，不能让他以为收完了
    if (left) throw new Error("文件在发送途中变短了");
  }
  return { size, body: WebStream.from(pieces()) as unknown as ReadableStream<Uint8Array> };
}

/** 列一层目录，核对的办法和文件一样。 */
export function listInside(home: string, path: string): Dirent[] {
  if (!inContainers()) return readdirSync(path, { withFileTypes: true });
  const fd = openChecked(realInside(home, path), true);
  try { return readdirSync(`/proc/self/fd/${fd}`, { withFileTypes: true }); } finally { closeSync(fd); }
}

/**
 * 整棵扫的时候一层一层用：这层有什么，各自的大小时间，链接指到哪。dir 是解开过链接的路径。
 * 服务器版里从打开、核对过的那个目录里看，正在看的时候被换成链接也引不到别人那里。
 */
export function scanDir(dir: string): { name: string; stat: Stats; link?: string }[] {
  const fd = inContainers() ? openChecked(dir, true) : undefined;
  const at = fd === undefined ? dir : `/proc/self/fd/${fd}`;
  try {
    return readdirSync(at).flatMap((name) => {
      // 刚列出来就被删掉的跳过
      try {
        const stat = lstatSync(join(at, name));
        return [{ name, stat, ...(stat.isSymbolicLink() ? { link: readlinkSync(join(at, name)) } : {}) }];
      } catch { return []; }
    });
  } finally { if (fd !== undefined) closeSync(fd); }
}
