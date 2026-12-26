// 模型的读写、搜索工具：用引擎自带的那份在沙箱里执行，看到的就是命令看到的文件。
// 单独一个进程：引擎载入要一百多 MB，闲一分钟就退，agent 自己一直很小。
import { createEditTool, createFindTool, createGrepTool, createLsTool, createReadTool, createWriteTool } from "@earendil-works/pi-coding-agent";

const makers = { read: createReadTool, write: createWriteTool, edit: createEditTool, grep: createGrepTool, find: createFindTool, ls: createLsTool };
const running = new Map<number, AbortController>();
let idle: NodeJS.Timeout | undefined;
const rest = () => { clearTimeout(idle); if (!running.size) idle = setTimeout(() => process.exit(0), 60_000); };

export interface ToolCall { id: number; name: string; cwd: string; args: unknown }
export interface ToolReply { id: number; result?: unknown; error?: string }

process.on("message", async (message: ToolCall | { abort: number }) => {
  if ("abort" in message) { running.get(message.abort)?.abort(); return; }
  const { id, name, cwd, args } = message;
  const abort = new AbortController();
  running.set(id, abort);
  clearTimeout(idle);
  let reply: ToolReply;
  try {
    const make = makers[name as keyof typeof makers];
    if (!make) throw new Error(`没有这个工具：${name}`);
    const tool = make(cwd) as { execute(id: string, args: unknown, signal: AbortSignal): Promise<unknown> };
    reply = { id, result: await tool.execute("sandbox", args, abort.signal) };
  } catch (error) { reply = { id, error: error instanceof Error ? error.message : String(error) }; }
  running.delete(id);
  process.send!(reply);
  rest();
});
process.on("disconnect", () => process.exit(0));
rest();
