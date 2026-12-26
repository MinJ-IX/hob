import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { delimiter } from "node:path";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import { fileURLToPath } from "node:url";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { strictTools } from "./pi.ts";
import type { ComputerLink } from "./computers/hub.ts";
import { sandboxFor } from "./sandbox/index.ts";

export type ScriptTool = ToolDefinition<any, any> & { hidden?: boolean };

/** A single allowlist keeps conversation-only tools out; plugin host can append its tools here. */
export function scriptToolList(tools: ScriptTool[], knowledgeEnabled: boolean, pluginTools: ScriptTool[] = [], commandTools: ScriptTool[] = []): ScriptTool[] {
  const names = new Set(["web_search", "web_fetch", "find_knowledge", "generate_image", "browser", ...(knowledgeEnabled ? ["search_knowledge"] : [])]);
  return [...strictTools(tools.filter((tool) => names.has(tool.name))), ...pluginTools, ...commandTools];
}

export function prependPath(env: NodeJS.ProcessEnv, dirs: string[]): NodeJS.ProcessEnv {
  const prefix = [...new Set(dirs.filter(Boolean))];
  if (!prefix.length) return env;
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const existing = (env[pathKey] ?? "").split(delimiter).filter(Boolean);
  const prefixSet = new Set(prefix);
  const merged = [...prefix, ...existing.filter((entry) => !prefixSet.has(entry))];
  return { ...env, [pathKey]: merged.join(delimiter) };
}
export interface ScriptToolContext {
  tools: () => Promise<ScriptTool[]>;
  onCall?: (tool: ScriptTool) => void;
}

const PRELOAD = fileURLToPath(new URL("./script-tools-preload.mjs", import.meta.url));
/** 预先加载的那段直接写在变量里：`node --import "$HOB_TOOLS_PRELOAD"` 在哪台上都能用，不往那边放文件 */
const preloadData = () => `data:text/javascript;base64,${readFileSync(PRELOAD).toString("base64")}`;

/** Credentials are private to a running session or check and never contain plugin secrets. */
export class ScriptToolCredentials {
  private readonly contexts = new Map<string, ScriptToolContext>();
  url = "";
  private server?: Server;
  private starting?: Promise<void>;
  private unexpose?: () => void;

  constructor(private readonly home: string) {}

  async start(): Promise<void> {
    if (this.url) return;
    this.starting ??= new Promise<void>((resolve, reject) => {
      const server = createServer((request, response) => {
        void (async () => {
          const token = request.headers.authorization?.replace(/^Bearer /, "") ?? "";
          const context = this.get(token);
          const send = (status: number, body: unknown) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
          if (!context) return send(401, { error: "这次运行已经结束，tools 不可用" });
          if (request.method !== "POST" || request.url !== "/") return send(404, { error: "接口不存在" });
          let body = "";
          for await (const chunk of request) {
            body += chunk;
            if (body.length > 1_000_000) return send(413, { error: "请求过大" });
          }
          try {
            const input = JSON.parse(body) as { name: string; args?: unknown };
            const tools = await context.tools();
            if (input.name === "$list") return send(200, tools.filter((item) => !item.hidden).map(({ name, label, description, parameters }) => ({ name, label, description, parameters })));
            const tool = tools.find((item) => item.name === input.name);
            if (!tool) return send(404, { error: `工具不可用：${input.name}` });
            let args: unknown;
            try { args = validateToolArguments(tool as never, { type: "toolCall", id: "script", name: input.name, arguments: (tool.prepareArguments ? tool.prepareArguments(input.args ?? {}) : input.args ?? {}) as never }); }
            catch (error) { return send(400, { error: error instanceof Error ? error.message : String(error) }); }
            context.onCall?.(tool);
            const result = await tool.execute(randomUUID(), args, undefined, undefined, undefined as never);
            const text = result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
            if (result.isError) return send(400, { error: text });
            return send(200, { value: result.structuredContent ?? text });
          } catch (error) { return send(500, { error: error instanceof Error ? error.message : String(error) }); }
        })().catch((error) => { response.writeHead(500); response.end(String(error)); });
      });
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") return reject(new Error("脚本工具服务未能启动"));
        this.server = server;
        server.unref();
        sandboxFor(this.home).expose(address.port).then((release) => {
          this.unexpose = release;
          this.url = `http://127.0.0.1:${address.port}/`;
          resolve();
        }, (error) => { server.close(); reject(error); });
      });
    }).catch((error) => { this.starting = undefined; throw error; }); // 下次换个端口再来
    return this.starting;
  }

  close(): void { this.contexts.clear(); this.unexpose?.(); this.server?.close(); this.url = ""; this.starting = undefined; this.server = undefined; }

  issue(context: ScriptToolContext): { token: string; revoke: () => void } {
    const token = randomBytes(32).toString("hex");
    this.contexts.set(token, context);
    return { token, revoke: () => { this.contexts.delete(token); } };
  }

  get(token: string): ScriptToolContext | undefined { return this.contexts.get(token); }

  /** 开不了端口的连接程序，记下来，后面的命令不再白等一个来回；它更新重启后是新的 info */
  private readonly closedTo = new WeakSet<ComputerLink["info"]>();

  /** 那台电脑上的程序调工具要的变量：工具服务的端口在那边也开着 */
  private async remoteEnvironment(computer: ComputerLink, token: string): Promise<Record<string, string>> {
    await this.start();
    const port = await computer.expose(Number(new URL(this.url).port));
    return { HOB_TOOLS_URL: `http://127.0.0.1:${port}/`, HOB_TOOLS_TOKEN: token, HOB_TOOLS_PRELOAD: preloadData() };
  }

  /** 在用户电脑上跑的应用和检查脚本：脚本是给 Hob 写的，node 直接带上 tools */
  async environmentOn(computer: ComputerLink, token: string): Promise<Record<string, string>> {
    const env = await this.remoteEnvironment(computer, token);
    return { ...env, NODE_OPTIONS: `--import ${env.HOB_TOOLS_PRELOAD}` };
  }

  /**
   * 对话和任务里在电脑上跑的命令。不设 NODE_OPTIONS：用户的项目可能用旧版 Node，设了每个 node 命令都起不来。
   * 开不了端口就不带这几个变量，命令照常跑。
   */
  async commandEnvironment(computer: ComputerLink, issue: () => string): Promise<Record<string, string>> {
    if (this.closedTo.has(computer.info)) return {};
    const { info } = computer;
    try { return await this.remoteEnvironment(computer, issue()); }
    catch { this.closedTo.add(info); return {}; }
  }

  environment(env: NodeJS.ProcessEnv, token: string, binDirs: string[] = []): NodeJS.ProcessEnv {
    const quoted = JSON.stringify(PRELOAD);
    const withPath = prependPath(env, binDirs);
    return { ...withPath, HOB_TOOLS_URL: this.url, HOB_TOOLS_TOKEN: token, HOB_TOOLS_PRELOAD: preloadData(), NODE_OPTIONS: `${withPath.NODE_OPTIONS ?? ""} --import ${quoted}`.trim() };
  }
}
