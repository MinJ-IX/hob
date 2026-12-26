// browser：操作云桌面里当前屏幕的浏览器。命令写法同 playwright-cli，但不经过 shell，和 bash 在哪台电脑上执行没有关系。
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { Type } from "typebox";
import { truncateTail, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { computerPlace, DESKTOP, parseComputerPlace, type ComputerPlace } from "../../shared/computers.ts";
import type { Group } from "../../shared/types.ts";
import { bringHere, hobRootsOf, locateAbsolute, sendThere } from "./computers/session-tools.ts";
import { engineDir } from "./config.ts";
import { browserShellEnv, type DesktopToolSession } from "./desktop-tools.ts";
import { proxyEnvironment } from "./network-proxy.ts";
import { PLAYWRIGHT_CLI_DIR } from "./playwright-cli.ts";
import type { HobRuntime } from "./runtime.ts";
import { runInSandbox, sandboxFor } from "./sandbox/index.ts";
import { killProcessGroup } from "./shell.ts";
import { browserCommands } from "./transcript.ts";

// in：读它（网页上传、拖放的文件也是 Playwright 在 Hob 这边读出来再传给浏览器）；out：写它；keep：停录时才写，来不及送走
type Use = "in" | "out" | "keep";
/** 哪些命令的哪个参数是文件（照 help.json）："*" 是命令后面的位置参数。 */
const FILES: Record<string, Record<string, Use>> = {
  "run-code": { filename: "in" }, open: { config: "in" }, attach: { config: "in" }, drop: { path: "in" },
  upload: { "*": "in" }, "state-load": { "*": "in" }, "state-save": { "*": "out" }, "video-start": { "*": "keep" },
  ...Object.fromEntries(["snapshot", "find", "eval", "screenshot", "pdf", "request", "request-headers", "request-body", "response-headers", "response-body"].map((name) => [name, { filename: "out" as const }])),
};
const HELP = join(PLAYWRIGHT_CLI_DIR, "help.json");
const BOOLEANS = new Set<string>([...(JSON.parse(readFileSync(HELP, "utf8")) as { booleanOptions: string[] }).booleanOptions, "all", "full", "g", "help", "json", "raw", "version"]);
const DESKTOP_FILES = "/data/files/";
const OUTPUT_LIMIT = 10 * 1024 * 1024;

/** 一条命令里的文件参数：第几个词、词里路径前面那截（--filename=）、怎么用。分法照 playwright-cli 用的 minimist。 */
function fileArguments(words: string[]): { command: string; refs: { index: number; prefix: string; use: Use }[] } {
  const options: { index: number; prefix: string; key: string }[] = [];
  const positional: number[] = [];
  for (let index = 0; index < words.length; index++) {
    const word = words[index]!;
    const long = /^--([^=]+)(=)?/.exec(word);
    const next = words[index + 1];
    if (long?.[2]) options.push({ index, prefix: long[0], key: long[1]! });
    else if (long) { if (!BOOLEANS.has(long[1]!) && next !== undefined && !next.startsWith("-")) options.push({ index: ++index, prefix: "", key: long[1]! }); }
    else if (word === "-s") index++;
    else if (!/^-\D/.test(word)) positional.push(index);
  }
  const command = words[positional[0] ?? -1] ?? "";
  const uses = FILES[command] ?? {};
  return {
    command,
    refs: [
      ...options.flatMap(({ key, ...ref }) => uses[key] ? [{ ...ref, use: uses[key] }] : []),
      ...(uses["*"] ? positional.slice(1).map((index) => ({ index, prefix: "", use: uses["*"]! })) : []),
    ],
  };
}

export interface BrowserToolPlace { assistantId: string; /** 会话在 Hob 这边的目录 */ cwd: string; bound?: ComputerPlace; group?: Group }
type Desktop = Pick<DesktopToolSession, "cliEnvironment" | "execAllowed" | "computer">;

/** 有云桌面、并且能执行命令时才有。 */
export function browserTools(runtime: HobRuntime, desktop: Desktop | undefined, place: BrowserToolPlace): ToolDefinition<any, any>[] {
  if (!desktop?.execAllowed()) return [];
  const { assistantId, cwd, bound } = place;
  const snapshots = join(cwd, ".playwright-cli");
  const files = { ...(bound ? { bound } : {}), hobRoots: hobRootsOf(runtime, assistantId, place.group) };

  const makeDir = async (dir: string) => {
    if (sandboxFor(runtime.home).kind === "local") mkdirSync(dir, { recursive: true });
    else await runInSandbox(runtime.home, "mkdir", ["-p", dir], { cwd: "/", env: {}, timeoutMs: 30_000 });
  };
  const removeDir = async (dir: string) => {
    const sandbox = sandboxFor(runtime.home);
    if (sandbox.kind === "container") await sandbox.remove(dir);
    else rmSync(dir, { recursive: true, force: true });
  };

  /** 超长时和 bash 一样只给末尾，全文存成文件。 */
  const clip = async (text: string): Promise<string> => {
    const cut = truncateTail(text);
    if (!cut.truncated) return text;
    const path = join(snapshots, `output-${randomBytes(6).toString("hex")}.log`);
    const sandbox = sandboxFor(runtime.home);
    if (sandbox.kind === "container") await sandbox.writeFile(path, text);
    else { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); }
    return `${cut.content}\n\n[输出太长，这里只有最后 ${cut.outputLines} 行（共 ${cut.totalLines} 行）。完整输出在 ${path}]`;
  };

  const spawnCli = async (words: string[], signal?: AbortSignal): Promise<{ output: string; code: number | string }> => {
    signal?.throwIfAborted();
    const sandbox = sandboxFor(runtime.home);
    // 环境每次现取：切屏以后会变
    const env = proxyEnvironment(browserShellEnv(process.env, desktop.cliEnvironment(), runtime.memory), runtime.settings.settings.general);
    const child = sandbox.spawn(sandbox.kind === "local" ? process.execPath : "node", [join(engineDir(runtime.home), "bin", "playwright-cli"), ...words], { cwd, env, detached: true, mkdir: true });
    const chunks: Buffer[] = [];
    let size = 0;
    const collect = (chunk: Buffer) => { if (size < OUTPUT_LIMIT) chunks.push(chunk); size += chunk.length; };
    child.stdout!.on("data", collect);
    child.stderr!.on("data", collect);
    const stop = () => killProcessGroup(child, "SIGKILL");
    signal?.addEventListener("abort", stop, { once: true });
    let grace: NodeJS.Timeout | undefined;
    // 留在后台的进程可能还拿着输出管道：命令本身退出后不陪它等
    child.once("exit", () => { grace = setTimeout(() => { child.stdout!.destroy(); child.stderr!.destroy(); }, 500); });
    try {
      const code = await new Promise<number | string>((done, fail) => { child.on("error", fail); child.on("close", (value, killed) => done(value ?? String(killed))); });
      if (signal?.aborted) throw new Error("取消了。");
      return { output: Buffer.concat(chunks).toString("utf8").trimEnd(), code };
    } finally { clearTimeout(grace); signal?.removeEventListener("abort", stop); }
  };

  /** 跑一条命令：先把它读的文件备到它够得着的地方，跑完再把写的文件送到该去的地方。 */
  const runOne = async (given: string[], signal?: AbortSignal): Promise<{ output: string; code: number | string }> => {
    const words = [...given];
    const { command, refs } = fileArguments(words);
    const outputs: { temp: string; to: ComputerPlace }[] = [];
    const temps: string[] = [];
    const notes: string[] = [];
    try {
      for (const { index, prefix, use } of refs) {
        const raw = words[index]!.slice(prefix.length);
        const named = parseComputerPlace(raw);
        let path: string;
        // 下载好的文件，浏览器报的就是 /data/files/ 下的路径
        if (use === "in") path = await bringHere(runtime, assistantId, raw.startsWith(DESKTOP_FILES) ? computerPlace(DESKTOP, raw) : raw, { ...place, desktop });
        else {
          const at = locateAbsolute(files, raw);
          path = at.path;
          if (at.computer && use === "keep") {
            if (named) throw new Error(`${command} 的文件停录时才写出来，只能先写在 Hob 这边：换成相对路径，停录以后再复制到 ${at.computer}。`);
            path = raw;
            notes.push(`录像会写在 Hob 这边：${join(cwd, raw)}`);
          } else if (at.computer) {
            path = join(snapshots, `out-${randomBytes(6).toString("hex")}`, basename(at.path));
            temps.push(dirname(path));
            await makeDir(dirname(path));
            outputs.push({ temp: path, to: { computer: at.computer, path: at.path } });
          }
        }
        words[index] = prefix + path;
      }
      const result = await spawnCli(words, signal);
      // 脚本是模型自己刚写的，不用再念一遍
      if (command === "run-code") result.output = result.output.replace(/\n?### Ran Playwright code\n```js\n[\s\S]*?\n```/, "");
      for (const { temp, to } of outputs) {
        const target = computerPlace(to.computer, to.path);
        if (result.code === 0) {
          await sendThere(runtime, assistantId, to, temp, desktop);
          notes.push(`已写到 ${target}`);
        }
        result.output = result.output.replaceAll(temp, target).replaceAll(relative(cwd, temp), target);
      }
      // 会话在电脑上时，相对路径会被 read 当成那台电脑上的
      if (bound) result.output = result.output.replace(/(?<![\w./\\-])(?:\.\/)?\.playwright-cli(?=[/\\])/g, () => snapshots);
      return { ...result, output: [result.output, ...notes].filter(Boolean).join("\n") };
    } finally {
      for (const dir of temps) await removeDir(dir);
    }
  };

  return [{
    name: "browser",
    label: "浏览器",
    description: "操作云桌面里你当前屏幕的浏览器。网页总是在云桌面打开，用户看得到；和你的命令在哪里运行没有关系。命令的写法见技能 browser。",
    parameters: Type.Object({
      command: Type.Optional(Type.String({ description: '要执行的命令，比如 open https://example.com、snapshot、click e12、fill e5 "hello" --submit。一行一条，按顺序执行，有一条失败就停下。' })),
      code: Type.Optional(Type.String({ description: "Playwright 脚本，写成 async page => { … }，原样执行，不用处理引号。和 command 二选一。" })),
    }, { additionalProperties: false }),
    execute: async (_id, { command, code }: { command?: string; code?: string }, signal) => {
      if (!desktop.execAllowed()) throw new Error("用户关掉了执行命令的权限，不能操作浏览器了。");
      if (Boolean(command?.trim()) === Boolean(code?.trim())) throw new Error("command 和 code 要填一个，只填一个。");
      const { commands, shell } = code?.trim() ? { commands: [["run-code", code]], shell: undefined } : browserCommands(command!);
      if (shell) throw new Error(`没有执行：这里不是 shell，不支持 ${shell}。要处理结果，用 code 写脚本、返回需要的内容；要存成文件，用命令的 --filename。文字里有这些符号就用引号包起来。`);
      if (!commands.length) throw new Error("command 里没有命令。");
      const outputs: string[] = [];
      let failed: string | undefined;
      for (const [index, words] of commands.entries()) {
        let reason: string | undefined;
        try {
          const result = await runOne(words, signal);
          outputs.push(result.output);
          if (result.code !== 0) reason = typeof result.code === "number" ? `退出码 ${result.code}` : `被信号 ${result.code} 终止`;
        } catch (error) {
          reason = error instanceof Error ? error.message : String(error);
        }
        if (reason === undefined) continue;
        const rest = index < commands.length - 1 ? "，后面的没有执行" : "";
        failed = commands.length > 1 ? `[第 ${index + 1} 条（${words.join(" ").slice(0, 80)}）失败${rest}：${reason}]` : `[失败：${reason}]`;
        break;
      }
      const text = await clip([...outputs, failed].filter(Boolean).join("\n") || "(无输出)");
      return { content: [{ type: "text" as const, text }], details: undefined, ...(failed ? { isError: true } : {}) };
    },
  }];
}
