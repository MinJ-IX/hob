// 电脑上的连接程序打成的一个文件：Hob 这边提供下载，那边发现和 Hob 的不一样就换成新的。
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readCurrentVersion } from "../update-check.ts";

const run = promisify(execFile);
/** 现在 3 MB */
const MAX_PROGRAM = 64 * 1024 * 1024;

export interface ProgramInfo { version: string; /** 没有就是这台 Hob 还没构建过，没有能下载的 */ sha256?: string }
export const sha256 = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");

// ---------- Hob 这一头 ----------

const BUILT = fileURLToPath(new URL("../../../dist/web/connect.mjs", import.meta.url));
let known: { path: string; mtimeMs: number; size: number; sha256: string } | undefined;

/** 能下载的那一份；没构建过就没有。文件没变就不重算 */
export function builtProgram(path = BUILT): { path: string; sha256: string } | undefined {
  const found = statSync(path, { throwIfNoEntry: false });
  if (!found) return undefined;
  if (known?.path !== path || known.mtimeMs !== found.mtimeMs || known.size !== found.size) known = { path, mtimeMs: found.mtimeMs, size: found.size, sha256: sha256(readFileSync(path)) };
  return { path, sha256: known.sha256 };
}

/** 连上来的电脑要知道的：Hob 是哪个版本，能下载的是哪一份 */
export function programInfo(): ProgramInfo {
  const program = builtProgram();
  return { version: readCurrentVersion(), ...(program ? { sha256: program.sha256 } : {}) };
}

/** 从哪里下载：多用户的地址带 /u/<用户 id>，程序是大家共用的 */
export const programUrl = (address: string): string => `${address.replace(/\/u\/[a-z0-9]+$/, "")}/connect.mjs`;

// ---------- 电脑这一头 ----------

/** 程序退出时用这个号，表示换好了新的，重新起一次 */
export const REPLACED_ITSELF = 75;
const beside = (program: string, word: string) => program.replace(/\.mjs$/, `.${word}.mjs`);
/** 换新之前的那一份。新的连上过一次就删掉，所以它还在就说明新的没成功过 */
export const previous = (program: string): string => beside(program, "old");

/** 从配对的那台 Hob 下载，核对内容、试着起一次，都对了才换上 */
export async function replaceProgram(program: string, address: string, wanted: Required<ProgramInfo>, signal: AbortSignal): Promise<void> {
  const response = await fetch(programUrl(address), { redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]) });
  if (!response.ok) throw new Error(`下载失败（HTTP ${response.status}）`);
  const pieces: Uint8Array[] = [];
  let size = 0;
  for await (const piece of response.body as unknown as AsyncIterable<Uint8Array>) {
    if ((size += piece.length) > MAX_PROGRAM) throw new Error("下载的内容过大");
    pieces.push(piece);
  }
  const data = Buffer.concat(pieces), draft = beside(program, "new");
  if (sha256(data) !== wanted.sha256) throw new Error("下载的内容和 Hob 提供的不一致");
  try {
    writeFileSync(draft, data, { mode: 0o600 });
    const { stdout } = await run(process.execPath, [draft, "--version"], { timeout: 60_000, windowsHide: true });
    if (stdout.trim() !== wanted.version) throw new Error(`下载的版本是 ${stdout.trim().slice(0, 40)}，应为 ${wanted.version}`);
    copyFileSync(program, previous(program));
    renameSync(draft, program);
  } catch (error) { rmSync(draft, { force: true }); throw error; }
}

/**
 * 看着实际工作的那个进程：它换了新的就重新起；新的还没连上过就退出，换回旧的，并且不再试那一份。
 * 后台运行的意外退出也重新起。
 */
export async function supervise(program: string, args: string[], background: boolean, signal: AbortSignal, wait = 5000): Promise<number> {
  let bad: string | undefined;
  for (;;) {
    const child = spawn(process.execPath, [program, ...args, "--worker", ...(background ? ["--background"] : []), ...(bad ? ["--skip", bad] : [])], { stdio: ["ignore", "inherit", "inherit", "ipc"], windowsHide: true });
    // 断开就是让它停；这一头意外没了，它也跟着停
    let late: NodeJS.Timeout | undefined;
    const stop = () => { if (child.connected) child.disconnect(); late = setTimeout(() => child.kill("SIGKILL"), 15_000); };
    if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true });
    const code = await new Promise<number>((done) => { child.on("error", () => done(1)); child.on("exit", (value) => done(value ?? 1)); });
    signal.removeEventListener("abort", stop);
    clearTimeout(late);
    if (signal.aborted || code === 0) return 0;
    if (code === REPLACED_ITSELF) continue;
    if (existsSync(previous(program))) { bad = sha256(readFileSync(program)); renameSync(previous(program), program); continue; }
    if (!background) return code;
    await sleep(wait, undefined, { signal }).catch(() => {});
    if (signal.aborted) return 0;
  }
}

/** 正在运行的这一份在哪；不是打成一个文件的那种就没有 */
declare const HOB_CONNECT_VERSION: string | undefined;
export const bundled: { path: string; version: string } | undefined = typeof HOB_CONNECT_VERSION === "string" ? { path: fileURLToPath(import.meta.url), version: HOB_CONNECT_VERSION } : undefined;
/** 每个 Hob 用自己那一份，版本不同也不互相覆盖 */
export const programIn = (dir: string): string => join(dir, "connect.mjs");
