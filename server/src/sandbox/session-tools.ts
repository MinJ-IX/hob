// 会话里的命令和文件工具换到沙箱里执行：名字、参数、返回和引擎自带的一样，只换在哪里跑。
import { constants } from "node:os";
import { resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  createEditToolDefinition, createFindToolDefinition, createGrepToolDefinition, createLsToolDefinition, createReadToolDefinition, createWriteToolDefinition,
  createBashTool, type BashOperations, type BashSpawnHook, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { writablePath } from "../write-protection.ts";
import type { RemoteSandbox } from "./index.ts";

const FILE_TOOLS = { read: createReadToolDefinition, edit: createEditToolDefinition, write: createWriteToolDefinition, grep: createGrepToolDefinition, find: createFindToolDefinition, ls: createLsToolDefinition };

/**
 * names 里属于文件工具的那几个。能写到哪由挂载定死（别的一律只读）；
 * 写之前再按 guard 看一眼，是为了照单机那样说清楚该写到哪里，不是靠它挡。
 */
export function sandboxFileTools(sandbox: RemoteSandbox, cwd: string, names: string[], guard?: { home: string; roots: () => string[] }): ToolDefinition[] {
  return names.filter((name): name is keyof typeof FILE_TOOLS => name in FILE_TOOLS).map((name) => ({
    ...(FILE_TOOLS[name](cwd) as unknown as ToolDefinition),
    execute: async (_id: string, args: unknown, signal: AbortSignal | undefined) => {
      const requested = (args as { path?: unknown }).path;
      if (guard && (name === "edit" || name === "write") && typeof requested === "string") writablePath(guard.home, guard.roots(), resolve(cwd, requested.replace(/^@/, "")));
      return await sandbox.tool(name, cwd, args, signal) as Awaited<ReturnType<ToolDefinition["execute"]>>;
    },
  }));
}

/**
 * 在流上按行抹掉密码：引擎会把完整输出另存成文件，所以要在交给它之前抹；
 * 没到换行的先留着，断在两段之间的密码接起来再抹。
 * 攒一小会儿才抹一次：那头一个字节一个字节地发，也不会占住大家共用的进程。
 */
export function redactedLines(redact: (text: string) => string, emit: (data: Buffer) => void): { push: (chunk: Buffer) => void; end: () => void } {
  const decoder = new StringDecoder("utf8");
  let held = "", waiting: Buffer[] = [], size = 0, timer: NodeJS.Timeout | undefined;
  const out = (to: number) => {
    if (to > 0) emit(Buffer.from(held.slice(0, to)));
    held = held.slice(to);
  };
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    held = redact(held + decoder.write(Buffer.concat(waiting)));
    waiting = [];
    size = 0;
    const line = Math.max(held.lastIndexOf("\n"), held.lastIndexOf("\r")) + 1;
    // 一直不换行的不能无限攒：放掉前面的，末尾留够一个密码那么长
    out(line || (held.length > 8192 ? held.length - 4096 : 0));
  };
  return {
    push(chunk) {
      waiting.push(chunk);
      size += chunk.length;
      if (size >= 4096) flush(); else timer ??= setTimeout(flush, 50);
    },
    end() {
      flush();
      held = redact(held + decoder.end());
      out(held.length);
    },
  };
}

/** 引擎的 bash 工具照旧管输出截断、超时说明；这里只管把命令送进去跑。报错的写法是引擎认的那几种。 */
export function remoteBash(sandbox: Pick<RemoteSandbox, "spawn">, redact?: (text: string) => string): BashOperations {
  return {
    exec: async (command, cwd, { onData, signal, timeout, env }) => {
      if (signal?.aborted) throw new Error("aborted");
      const child = sandbox.spawn("bash", ["-c", command], { cwd, env: env ?? {}, detached: true });
      let timedOut = false;
      const abort = () => { child.kill("SIGKILL"); };
      const timer = timeout === undefined ? undefined : setTimeout(() => { timedOut = true; abort(); }, timeout * 1000);
      signal?.addEventListener("abort", abort, { once: true });
      // 标准输出和错误各攒各的，一行不会被另一边插断
      const lines = redact ? [redactedLines(redact, onData), redactedLines(redact, onData)] : undefined;
      try {
        child.stdout!.on("data", lines?.[0]!.push ?? onData);
        child.stderr!.on("data", lines?.[1]!.push ?? onData);
        await new Promise<void>((done, fail) => { child.on("error", fail); child.on("close", () => done()); });
        if (signal?.aborted) throw new Error("aborted");
        if (timedOut) throw new Error(`timeout:${timeout}`);
        return { exitCode: child.exitCode ?? (child.signalCode ? 128 + (constants.signals[child.signalCode] ?? 0) : 1) };
      } finally { lines?.forEach((line) => line.end()); clearTimeout(timer); signal?.removeEventListener("abort", abort); }
    },
  };
}

/** 和本机不一样、又看不出来的几件事写在工具说明里 */
const NOTE = "命令在这个用户自己的沙箱里运行：能上公网，连不到内网；能写的是工作目录、应用和定时任务的目录、/tmp。大约十分钟没有命令和应用在跑，沙箱就停掉，留在后台的进程和 /tmp 里的文件跟着没了，下次用时重新打开；要一直跑着的程序做成应用。";

export function sandboxBashTool(sandbox: RemoteSandbox, cwd: string, spawnHook?: BashSpawnHook) {
  const tool = createBashTool(cwd, { operations: remoteBash(sandbox), ...(spawnHook ? { spawnHook } : {}) });
  return { ...tool, description: `${tool.description}\n\n${NOTE}` };
}
