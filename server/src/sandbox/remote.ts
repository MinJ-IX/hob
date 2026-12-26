// 在别处起进程，Hob 这一头：沙箱容器（container.ts）和用户自己的电脑（computers/hub.ts）共用。另一头在 serve.ts。
import { EventEmitter, once } from "node:events";
import { connect as connectHttp2, type ClientHttp2Session, type ClientHttp2Stream, type IncomingHttpHeaders, type IncomingHttpStatusHeader } from "node:http2";
import { connect, createServer, type Server } from "node:net";
import { PassThrough, type Duplex } from "node:stream";
import { hostEnv } from "../user-context.ts";
import { FRAME, frame, MAX_FRAME, onFrames, send, type SpawnExit, type SpawnSpec } from "./wire.ts";

/** 大块数据拆开送，一个流不会把整条连接占住 */
export const PIECE = 64 * 1024;
/** 文件工具一次最多返回这么多（带图片） */
const MAX_REPLY = 32 * 1024 * 1024;
/** 一个端口同时最多替那头接这么多条连接 */
const MAX_TAKEN = 256;

export function http2Client(connection: Duplex): ClientHttp2Session {
  const session = connectHttp2("http://sandbox", { createConnection: () => connection, maxSessionMemory: 64, peerMaxConcurrentStreams: 1000, settings: { initialWindowSize: 1024 * 1024, enablePush: false } });
  session.on("error", () => {});
  return session;
}

/** 长得像 ChildProcess 的替身。没有本机 pid，结束时总是整组结束。 */
export class RemoteChild extends EventEmitter {
  readonly pid = undefined;
  readonly stdin: PassThrough | null;
  readonly stdout = new PassThrough({ highWaterMark: 1024 * 1024 });
  readonly stderr = new PassThrough({ highWaterMark: 1024 * 1024 });
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  /** 连接断了、那头没了，不是程序自己退出的 */
  lost = false;
  private signal?: (signal: NodeJS.Signals) => void;
  private pendingSignal?: NodeJS.Signals;
  private over = false;
  private closing = false;

  constructor(stdin: boolean) {
    super();
    this.stdin = stdin ? new PassThrough() : null;
  }

  attach(stream: ClientHttp2Stream, spec: SpawnSpec, signal: (signal: NodeJS.Signals) => void, reason: () => Promise<string>): void {
    this.signal = signal;
    stream.on("error", () => {});
    const first = frame(FRAME.spec, JSON.stringify(spec));
    if (first.length > MAX_FRAME) { this.fail({ message: "命令太长，写进文件再运行", code: "E2BIG" }); stream.close(); return; }
    stream.write(first);
    if (this.pendingSignal) this.kill(this.pendingSignal);
    this.stdin?.on("data", (chunk: Buffer) => {
      for (let at = 0; at < chunk.length; at += PIECE) send(stream, frame(FRAME.stdin, chunk.subarray(at, at + PIECE)), this.stdin!);
    });
    this.stdin?.on("end", () => { if (!stream.destroyed) stream.write(frame(FRAME.stdinEnd)); });
    onFrames(stream, (type, body) => {
      if (type === FRAME.stdout) send(this.stdout, body, stream);
      else if (type === FRAME.stderr) send(this.stderr, body, stream);
      else if (type === FRAME.exit) {
        const { code, signal, oom } = JSON.parse(body.toString()) as SpawnExit;
        if (oom) this.stderr.write("\n沙箱内存不够，程序被系统结束了\n");
        this.finish(code, signal);
      } else if (type === FRAME.error) this.fail(JSON.parse(body.toString()) as { message: string; code?: string });
    });
    // 那头说完了就关掉这个流，不然一直算在用；没说怎么结束就断的，等 close 去问原因
    stream.on("end", () => { if (this.over) this.closeOutput(); stream.close(); });
    stream.on("close", () => {
      // 没说怎么结束就断了：沙箱没了
      if (this.over) { this.closeOutput(); return; }
      void reason().then((why) => { this.lost = true; this.stderr.write(`\n${why}\n`); this.finish(null, "SIGKILL"); this.closeOutput(); });
    });
  }

  fail(error: { message: string; code?: string }): void {
    if (this.over) return;
    this.over = true;
    this.stdin?.destroy();
    this.emit("error", Object.assign(new Error(error.message), error.code ? { code: error.code } : {}));
    this.closeOutput();
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (this.over) return false;
    if (this.signal) this.signal(signal);
    else this.pendingSignal = signal;
    return true;
  }

  private finish(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.over) return;
    this.over = true;
    this.exitCode = code;
    this.signalCode = signal;
    this.stdin?.destroy();
    this.emit("exit", code, signal);
  }

  private closeOutput(): void {
    if (this.closing) return;
    this.closing = true;
    let open = 2;
    const closed = () => { if (--open === 0) this.emit("close", this.exitCode, this.signalCode); };
    for (const out of [this.stdout, this.stderr]) {
      // 读的那头可能已经先关了它，不会再有 close
      if (out.closed) { closed(); continue; }
      out.once("close", closed);
      out.end();
      // 没人读的输出丢掉，不然等不到结束
      if (out.readableFlowing === null && !out.listenerCount("readable")) out.resume();
    }
  }
}

export async function accepted(stream: ClientHttp2Stream, otherwise: string): Promise<IncomingHttpHeaders> {
  const failed = once(stream, "close").then(() => { throw new Error(otherwise); });
  const [headers] = await Promise.race([once(stream, "response"), failed]) as [IncomingHttpHeaders & IncomingHttpStatusHeader];
  failed.catch(() => {});
  if (headers[":status"] !== 200) { stream.close(); throw new Error(otherwise); }
  return headers;
}

/**
 * Hob 本机的 port 端口在那头也开着，用 at 号；at 是 0 就由那头挑一个空的。ready 给出实际是几号，关掉 stream 就收回。
 * 那头有人连，就说一个号，这边带着号去取，接到本机的 port 上：连到哪里只由这边定。
 */
export function exposePort(session: ClientHttp2Session, port: number, at: number, refused: string): { stream: ClientHttp2Stream; ready: Promise<number> } {
  const stream = session.request({ ":method": "POST", ":path": "/expose", "x-port": String(at) }, { endStream: false });
  stream.on("error", () => {});
  const ready = accepted(stream, refused).then((headers) => Number(headers["x-port"]) || at);
  stream.setEncoding("utf8");
  let rest = "", taking = 0;
  stream.on("data", (chunk: string) => {
    const ids = (rest + chunk).split("\n");
    rest = ids.pop() ?? "";
    if (rest.length > 64) { stream.close(); return; }
    for (const id of ids) {
      if (taking >= MAX_TAKEN) continue;
      taking += 1;
      const socket = connect(port, "127.0.0.1");
      const taken = session.request({ ":method": "POST", ":path": "/take", "x-id": id }, { endStream: false });
      taken.pipe(socket).pipe(taken);
      taken.on("error", () => socket.destroy());
      taken.on("close", () => { taking -= 1; socket.destroySoon(); });
      socket.on("error", () => taken.close());
      socket.on("close", () => { if (!taken.closed) taken.close(); });
    }
  });
  return { stream, ready };
}

/** 本机的一个服务，每条连接都接到 dial 拿到的那头（应用的网页）。听哪个端口由调用的人定。 */
export function relayServer(dial: () => Promise<Duplex>): Server {
  return createServer((socket) => {
    socket.on("error", () => socket.destroy());
    dial().then((stream) => {
      socket.pipe(stream).pipe(socket);
      stream.on("error", () => socket.destroy());
      // 那头发完就关了，这边可能还没送完：送完再关，不然最后一段会丢
      stream.on("close", () => socket.destroySoon());
      socket.on("close", () => stream.destroy());
    }, () => socket.destroy());
  });
}

/** 一问一答：送去一段 JSON，拿回结果；没有回话就断了的，用 lost 说原因 */
export async function exchange(stream: ClientHttp2Stream, message: unknown, lost: () => Promise<string>, signal?: AbortSignal): Promise<unknown> {
  const abort = () => stream.close();
  if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true });
  try {
    stream.end(JSON.stringify(message));
    const pieces: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_REPLY) throw new Error(`结果超过 ${MAX_REPLY / 1024 / 1024} MB，分几次取`);
      pieces.push(chunk);
    }
    const body = Buffer.concat(pieces).toString();
    if (signal?.aborted) throw new Error("Operation aborted");
    if (!body) throw new Error(await lost());
    const reply = JSON.parse(body) as { result?: unknown; error?: string };
    if (reply.error !== undefined) throw new Error(reply.error);
    return reply.result;
  } finally { signal?.removeEventListener("abort", abort); }
}

/**
 * 只送调用的地方自己加的变量：和 Hob 进程里一字不差的就是继承来的，容器有自己的一份，Hob 的不带进去。
 * 一个进程装几个用户时 process.env 是各人的那份，进程自己的也要对一遍。
 */
export function ownEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined && entry[1] !== process.env[entry[0]] && entry[1] !== hostEnv[entry[0]]));
}
