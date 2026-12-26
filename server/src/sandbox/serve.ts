// 替 Hob 起进程、连端口、开端口、执行文件工具的那一头：沙箱容器里的 agent.ts 和用户自己电脑上的连接程序（computers/agent.ts）共用。
// 沙箱里直接用 node 跑 TypeScript（去类型），所以只用能直接去掉的写法。
import { fork, spawn, type ChildProcess, type ForkOptions } from "node:child_process";
import { createServer as createHttp2Server, type Http2Server, type IncomingHttpHeaders, type ServerHttp2Stream } from "node:http2";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { constants } from "node:os";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import type { ToolCall, ToolReply } from "./tools.ts";
import { FRAME, frame, LINK_WINDOW, onFrames, send, type SpawnExit, type SpawnSpec } from "./wire.ts";

type Call = Omit<ToolCall, "id">;

/** oom 说它是不是因为内存不够被系统结束的 */
export interface Prepared { cwd: string; env: NodeJS.ProcessEnv; /** 换成这台机器上的写法 */ file?: string; args?: string[]; /** 停掉它和它的后代。不写就按进程组停；Windows 没有进程组。last 是我们这个程序马上要退出 */ kill?: (child: ChildProcess, last: boolean) => void; /** 写了 kill 又要让它自成进程组的 */ detached?: boolean; oom?: (signal: NodeJS.Signals | null) => boolean }

export interface ServeHost {
  /** 连这个地址上的端口 */
  loopback: string;
  /** 起进程之前：定下起始目录和完整的环境。抛错就不起，原因回给 Hob */
  prepare(spec: SpawnSpec, headers: IncomingHttpHeaders): Prepared | Promise<Prepared>;
  /** 执行文件工具之前：可以换掉路径，抛错就不执行 */
  prepareTool?(call: Call, headers: IncomingHttpHeaders): Call | Promise<Call>;
  /** 每个新起的进程 */
  started?(pid: number | undefined): void;
  /** 起文件工具那个进程用的；file 不写就是旁边的 tools.ts */
  tools: { env: NodeJS.ProcessEnv; execArgv?: string[]; file?: string; args?: string[]; stdio?: ForkOptions["stdio"] };
}

const reason = (error: unknown) => error instanceof Error ? error.message : String(error);

export function http2Server(route: (stream: ServerHttp2Stream, headers: IncomingHttpHeaders) => void): Http2Server {
  const server = createHttp2Server({ maxSessionMemory: 64, settings: { initialWindowSize: 1024 * 1024 } });
  server.on("stream", route);
  server.on("session", (session) => { session.setLocalWindowSize(LINK_WINDOW); session.on("error", () => {}); });
  return server;
}

/** 两头接起来，任一头断了，另一头把手上的送完也断 */
function join2(stream: ServerHttp2Stream, socket: Socket): void {
  stream.pipe(socket).pipe(stream);
  stream.on("error", () => socket.destroy());
  stream.on("close", () => socket.destroySoon());
  socket.on("error", () => stream.close());
  socket.on("close", () => { if (!stream.closed) stream.close(); });
}

/** 一条和 Hob 的连接用一份：进程的编号是 Hob 起的，换一条连接会从头数。route 认得这个路径就返回 true。 */
export function serve(host: ServeHost): { route(stream: ServerHttp2Stream, headers: IncomingHttpHeaders): boolean; /** 有没有命令或文件工具在跑，一直跑着的应用不算 */ busy(): boolean; end(): void } {
  /** 信号单独走一个流：程序不读标准输入时，排在它后面的话送不到 */
  const signals = new Map<string, (signal: NodeJS.Signals, last?: boolean) => void>();
  let services = 0;

  function runProcess(stream: ServerHttp2Stream, headers: IncomingHttpHeaders): void {
    const id = String(headers["x-id"]);
    stream.respond({ ":status": 200 });
    let child: ChildProcess | undefined, stop: Prepared["kill"];
    let early: NodeJS.Signals | undefined, killed: NodeJS.Signals | undefined;
    const kill = (signal: NodeJS.Signals, last = false) => {
      if (!child) { early = signal; return; }
      if (!child.pid) return;
      if (stop) {
        killed = signal;
        stop(child, last);
        // 漏掉的后代还占着输出的话，这条命令会一直不结束
        setTimeout(() => { child!.stdout?.destroy(); child!.stderr?.destroy(); }, 3000).unref();
        return;
      }
      try { process.kill(-child.pid, signal); } catch { child.kill(signal); }
    };
    // 还没跑完那头就断了、不要了：整组结束，不留孤儿。跑完了的不动，命令放到后台的程序和本机一样留着
    let finished = false;
    signals.set(id, (signal, last) => { if (!finished) kill(signal, last); });
    stream.on("close", () => { signals.delete(id); if (!finished) kill("SIGKILL"); });
    stream.on("error", () => {});
    const fail = (error: unknown) => { finished = true; stream.end(frame(FRAME.error, JSON.stringify({ message: reason(error), code: (error as NodeJS.ErrnoException).code }))); };
    const start = async (body: Buffer) => {
      const spec = JSON.parse(body.toString()) as SpawnSpec;
      if (spec.service) { services += 1; stream.on("close", () => { services -= 1; }); }
      const ready = host.prepare(spec, headers);
      // 不用等的不要让出去，后面跟着的标准输入才接得上
      const { cwd, env, file = spec.file, args = spec.args, kill: how, detached = !how, oom } = ready instanceof Promise ? await ready : ready;
      if (stream.destroyed) return;
      stop = how;
      const started = child = spawn(file, args, { cwd, env, detached, windowsHide: true, stdio: [spec.stdin ? "pipe" : "ignore", "pipe", "pipe"] });
      host.started?.(started.pid);
      started.stdin?.on("error", () => {});
      started.stdout!.on("data", (chunk: Buffer) => send(stream, frame(FRAME.stdout, chunk), started.stdout!));
      started.stderr!.on("data", (chunk: Buffer) => send(stream, frame(FRAME.stderr, chunk), started.stderr!));
      started.on("error", fail);
      started.on("exit", (code, signal) => {
        const exit: SpawnExit = { ...(killed ? { code: null, signal: killed } : { code, signal }), ...(oom?.(signal) ? { oom: true } : {}) };
        stream.write(frame(FRAME.exit, JSON.stringify(exit)));
      });
      started.on("close", () => { finished = true; stream.end(); });
      if (early) kill(early);
    };
    const feed = (type: number, body: Buffer) => {
      if (type === FRAME.stdin) { if (child?.stdin) send(child.stdin, body, stream); }
      else if (type === FRAME.stdinEnd) child?.stdin?.end();
    };
    let starting: Promise<void> | undefined;
    onFrames(stream, (type, body) => {
      if (type !== FRAME.spec) {
        if (child || !starting) feed(type, body); else void starting.then(() => feed(type, body));
        return;
      }
      if (starting) return;
      starting = start(body).catch(fail);
      if (child) return;
      // 目录要查一下才能起：这期间先不收后面的标准输入
      stream.pause();
      void starting.then(() => stream.resume());
    });
  }

  function connectPort(stream: ServerHttp2Stream, port: number): void {
    if (!(port > 0 && port < 65536)) { stream.respond({ ":status": 400 }); stream.end(); return; }
    const socket = connect(port, host.loopback);
    socket.once("error", (error) => { if (!stream.headersSent && !stream.destroyed) { stream.respond({ ":status": 502 }); stream.end(error.message); } });
    socket.once("connect", () => { stream.respond({ ":status": 200 }); join2(stream, socket); });
  }

  /** Hob 本机的一个端口搬进来：这里开 port 号端口（0 是挑一个空的，回话里说是几号），有人连就告诉 Hob 一个号，Hob 带着号来取。流断了就关。 */
  const waiting = new Map<string, Socket>();
  let nextId = 0;
  function exposePort(stream: ServerHttp2Stream, port: number): void {
    if (!(port >= 0 && port < 65536)) { stream.respond({ ":status": 400 }); stream.end(); return; }
    const server = createServer({ pauseOnConnect: true }, (socket) => {
      const id = String(nextId++);
      waiting.set(id, socket);
      socket.on("error", () => socket.destroy());
      socket.on("close", () => waiting.delete(id));
      stream.write(`${id}\n`);
    });
    server.once("error", (error) => { stream.respond({ ":status": 409 }); stream.end(error.message); });
    server.listen(port, host.loopback, () => {
      if (stream.destroyed) server.close();
      else stream.respond({ ":status": 200, "x-port": String((server.address() as AddressInfo).port) });
    });
    stream.on("error", () => {});
    stream.on("close", () => server.close());
  }

  function takeConnection(stream: ServerHttp2Stream, id: string): void {
    const socket = waiting.get(id);
    if (!socket) { stream.respond({ ":status": 404 }); stream.end(); return; }
    stream.respond({ ":status": 200 });
    join2(stream, socket);
    socket.resume();
  }

  /** 模型的文件工具交给 tools.ts 那个进程；它闲了会自己退，用到再起。 */
  let tools: ChildProcess | undefined;
  let nextCall = 0;
  const calls = new Map<number, (reply: ToolReply) => void>();
  const owners = new Map<number, ChildProcess>();
  function toolProcess(): ChildProcess {
    if (tools?.connected) return tools;
    const child = tools = fork(host.tools.file ?? fileURLToPath(new URL("./tools.ts", import.meta.url)), host.tools.args ?? [], { ...host.tools, windowsHide: true } as ForkOptions);
    host.started?.(child.pid);
    child.on("message", (reply: ToolReply) => { calls.get(reply.id)?.(reply); calls.delete(reply.id); });
    child.on("error", (error) => console.error(error));
    child.on("exit", () => {
      if (tools === child) tools = undefined;
      for (const [id, answer] of calls) if (owners.get(id) === child) { calls.delete(id); answer({ id, error: "文件工具中途停了，再试一次" }); }
    });
    return child;
  }

  async function runTool(stream: ServerHttp2Stream, headers: IncomingHttpHeaders): Promise<unknown> {
    const id = nextCall++;
    let child: ChildProcess | undefined;
    stream.on("close", () => { if (calls.delete(id) && child?.connected) child.send({ abort: id }); owners.delete(id); });
    let call = JSON.parse(await text(stream)) as Call;
    if (host.prepareTool) call = await host.prepareTool(call, headers);
    if (stream.destroyed) return undefined;
    const process = child = toolProcess();
    owners.set(id, process);
    const reply = await new Promise<ToolReply>((resolve) => { calls.set(id, resolve); process.send({ ...call, id }, (error) => { if (error) resolve({ id, error: error.message }); }); });
    if (reply.error !== undefined) throw new Error(reply.error);
    return reply.result;
  }

  return {
    route(stream, headers) {
      const port = Number(headers["x-port"]);
      switch (headers[":path"]) {
        case "/spawn": runProcess(stream, headers); return true;
        case "/signal": if (String(headers["x-signal"]) in constants.signals) signals.get(String(headers["x-id"]))?.(headers["x-signal"] as NodeJS.Signals); stream.respond({ ":status": 200 }, { endStream: true }); return true;
        case "/connect": connectPort(stream, port); return true;
        case "/expose": exposePort(stream, port); return true;
        case "/take": takeConnection(stream, String(headers["x-id"])); return true;
        case "/tool": void answer(stream, runTool(stream, headers)); return true;
        default: return false;
      }
    },
    busy: () => signals.size - services + calls.size > 0,
    end() {
      for (const kill of signals.values()) kill("SIGKILL", true);
      if (tools?.connected) tools.disconnect();
    },
  };
}

/** 一问一答的那几个：结果或者原因，一段 JSON */
export async function answer(stream: ServerHttp2Stream, work: Promise<unknown>): Promise<void> {
  stream.on("error", () => {});
  const reply = await work.then((result) => ({ result }), (error: unknown) => ({ error: reason(error) }));
  if (stream.destroyed) return;
  stream.respond({ ":status": 200 });
  stream.end(JSON.stringify(reply));
}
