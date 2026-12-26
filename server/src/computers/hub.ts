// 用户接到 Hob 的电脑，Hob 这一头。电脑上的连接程序（agent.ts）向外连过来，之后在同一条连接上起进程、读写文件。
// 那台电脑归用户自己管，上面的程序说什么都不能当真：回来的东西都有上限，也只影响这一台。
import { once } from "node:events";
import type { ClientHttp2Session, ClientHttp2Stream } from "node:http2";
import { Readable, type Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { WebSocket } from "ws";
import type { SandboxChild, SandboxSpawnOptions } from "../sandbox/index.ts";
import { accepted, exchange, exposePort, http2Client, ownEnvironment, PIECE, RemoteChild } from "../sandbox/remote.ts";
import { FRAME, frame, LINK_WINDOW, onFrames, type SpawnSpec } from "../sandbox/wire.ts";
import { Link, OVER, REPLACED, TIMES } from "./link.ts";
import { programInfo, type ProgramInfo } from "./program.ts";

export { MAX_MESSAGE } from "./link.ts";

export interface ComputerInfo { hostname: string; platform: "linux" | "darwin" | "win32"; /** 命令用哪种 shell 跑 */ shell: "bash" | "powershell"; user: string; home: string; version: string; /** 应用和检查脚本存东西的目录都在这下面 */ data?: string; /** 限定了能用的文件夹；没限定就没有 */ folders?: string[] }

export interface ComputerSpawnOptions extends SandboxSpawnOptions {
  /** 一直跑着的应用：env 里的同名变量反过来盖过那台电脑自己的，连接程序要更新时不等它跑完 */
  service?: boolean;
  /** 应用或定时任务的编号：在那台电脑上给它一个存东西的目录，路径写进 HOB_APP_DATA；cwd 留空就在里面跑 */
  data?: string;
}

export interface ComputerLink {
  readonly info: ComputerInfo;
  /** env 只放额外的变量；同名的以那台电脑自己的为准 */
  spawn(file: string, args: readonly string[], options: ComputerSpawnOptions): SandboxChild;
  /** 引擎自带的 read / write / edit / grep / find / ls */
  tool(name: string, cwd: string, args: unknown, signal?: AbortSignal): Promise<unknown>;
  stat(path: string): Promise<{ kind: "file" | "dir" | "other" | "none"; /** 解开链接以后的 */ real?: string; size?: number }>;
  /** 默认最多 100 MB */
  readFile(path: string, maxBytes?: number): Promise<Buffer>;
  /** 上级目录没有就建，写完才换上去 */
  writeFile(path: string, data: Buffer | Readable, signal?: AbortSignal): Promise<void>;
  /** 接到那台电脑 127.0.0.1:port 上的程序 */
  connect(port: number): Promise<Duplex>;
  /** Hob 本机的 port 端口在那台电脑的 127.0.0.1 上也开着，返回那边是几号。断开重连以后要再要一次 */
  expose(port: number): Promise<number>;
  /** 那台电脑上现在空着的一个端口 */
  freePort(): Promise<number>;
  /** 云桌面的命令输出和文字结果要抹掉代填过的密码 */
  redact?(text: string): string;
  /** 开始跑命令时问一次：结果后面要补的一句话，没有就是空的 */
  note?(): Promise<string>;
}

const MAX_READ = 100 * 1024 * 1024;
/** 连上以后这么久没说自己是谁，就不要了 */
const HELLO_MS = 30_000;
const TOO_OLD = "那台电脑上的连接程序版本较旧，还不能在上面运行应用和检查脚本。它会自己更新，过几分钟再试；用 npm 安装的要请用户更新 hob-bot";

/** 一条能用的连接：电脑连进来的（Session），或者 Hob 自己接到云桌面里的（desktop.ts） */
export type Connection = Pick<Session, "http2" | "lost" | "nextId" | "exposed">;

/** 问那头是谁 */
export async function greetComputer(connection: Connection, about: ProgramInfo): Promise<ComputerInfo> {
  const stream = connection.http2.request({ ":method": "POST", ":path": "/hello" }, { endStream: false });
  return asInfo(await exchange(stream, about, async () => connection.lost));
}

class Session {
  readonly resume: string | undefined;
  readonly link: Link;
  readonly http2: ClientHttp2Session;
  info?: ComputerInfo;
  /** Hob 的这些端口在那台电脑上也开着，各是几号 */
  readonly exposed = new Map<number, Promise<number>>();
  /** 连接为什么没了，写在没跑完的命令后面 */
  lost: string;
  nextId = 0;

  constructor(resume: string | undefined, times: typeof TIMES) {
    this.resume = resume;
    this.link = new Link(times);
    this.lost = `电脑断开连接超过 ${Math.round(times.grace / 60_000)} 分钟，没有跑完的命令已经结束`;
    this.link.on("error", () => {});
    this.http2 = http2Client(this.link);
    this.http2.setLocalWindowSize(LINK_WINDOW);
  }

  end(code: number, reason: string, lost = reason): void {
    this.lost = lost;
    this.link.leave(code, reason);
    this.http2.destroy();
  }
}

/** 一台连着的电脑，替某个助手用 */
export class Computer implements ComputerLink {
  readonly info: ComputerInfo;
  private readonly session: Connection;
  private readonly headers: Record<string, string>;

  constructor(session: Connection, info: ComputerInfo, assistant: string | undefined) {
    this.session = session;
    this.info = info;
    this.headers = assistant ? { "x-assistant": encodeURIComponent(assistant) } : {};
  }

  spawn(file: string, args: readonly string[], { cwd, env, stdin = "ignore", mkdir, service, data }: ComputerSpawnOptions): SandboxChild {
    const child = new RemoteChild(stdin === "pipe");
    const id = String(this.session.nextId++);
    const spec: SpawnSpec = { file, args: [...args], cwd, env: service ? env as Record<string, string> : ownEnvironment(env), stdin: stdin === "pipe", ...(mkdir ? { mkdir } : {}), ...(service ? { service } : {}), ...(data ? { data } : {}) };
    const signal = (name: NodeJS.Signals) => { this.request("/signal", { "x-id": id, "x-signal": name }).then((stream) => stream.resume(), () => {}); };
    this.request("/spawn", { "x-id": id }).then((stream) => child.attach(stream, spec, signal, this.lost), (error: Error) => { child.lost = true; child.fail(error); });
    return child as unknown as SandboxChild;
  }

  async tool(name: string, cwd: string, args: unknown, signal?: AbortSignal): Promise<unknown> {
    return exchange(await this.request("/tool"), { name, cwd, args }, this.lost, signal);
  }

  async stat(path: string): ReturnType<ComputerLink["stat"]> {
    const { kind, real, size } = (await exchange(await this.request("/stat"), { path }, this.lost) ?? {}) as Record<string, unknown>;
    if (kind !== "file" && kind !== "dir" && kind !== "other") return { kind: "none" };
    return { kind, ...(typeof real === "string" ? { real } : {}), ...(typeof size === "number" ? { size } : {}) };
  }

  async readFile(path: string, maxBytes = MAX_READ): Promise<Buffer> {
    const stream = await this.request("/read");
    const pieces: Buffer[] = [];
    let size = 0;
    const done = this.finished(stream, (piece) => {
      size += piece.length;
      if (size > maxBytes) stream.destroy(new Error(`${path} 超过 ${Math.round(maxBytes / 1024 / 1024)} MB`)); else pieces.push(piece);
    });
    stream.end(JSON.stringify({ path, maxBytes }));
    await done;
    return Buffer.concat(pieces);
  }

  async writeFile(path: string, data: Buffer | Readable, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const stream = await this.request("/write", { "x-path": encodeURIComponent(path) });
    const refused = new AbortController();
    const done = this.finished(stream);
    done.catch(() => refused.abort());
    const over = signal ? AbortSignal.any([signal, refused.signal]) : refused.signal;
    const pump = pipeline(data instanceof Readable ? data : Readable.from([data]), async function* (source: Readable) {
      for await (const chunk of source as AsyncIterable<Buffer | string>) {
        const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        for (let at = 0; at < bytes.length; at += PIECE) yield frame(FRAME.stdin, bytes.subarray(at, at + PIECE));
      }
      // 说了「完了」那边才换上去；中途断的不算
      yield frame(FRAME.stdinEnd);
    }, stream, { signal: over });
    // 来源自己停不下来时，pipeline 会一直等它，取消不能跟着等
    const cut = new Promise<never>((_resolve, fail) => over.addEventListener("abort", () => fail(over.reason as Error), { once: true }));
    // 那边先说了不行的，用它的原因；来源坏了、取消了的，用这边的
    const failed = await Promise.race([pump, cut]).then(() => undefined, (error: unknown) => refused.signal.aborted ? undefined : error);
    if (failed) { stream.close(); throw failed; }
    await done;
  }

  async connect(port: number): Promise<Duplex> {
    const stream = await this.request("/connect", { "x-port": String(port) });
    await accepted(stream, `电脑上的 ${port} 端口没有程序在听`);
    return stream;
  }

  async expose(port: number): Promise<number> {
    const { exposed } = this.session;
    let at = exposed.get(port);
    if (!at) {
      const opened = this.open(port);
      exposed.set(port, at = opened.ready);
      opened.stream.on("close", () => exposed.delete(port));
    }
    return at;
  }

  async freePort(): Promise<number> {
    // 让它随便开一个再关掉，号就是空着的；开着的这一下没有人会连，连了也接不到哪里
    const { stream, ready } = this.open(0);
    try { return await ready; } finally { stream.close(); }
  }

  private open(port: number): ReturnType<typeof exposePort> {
    const { http2, lost } = this.session;
    if (http2.destroyed || http2.closed) throw new Error(lost);
    const { stream, ready } = exposePort(http2, port, 0, TOO_OLD);
    return { stream, ready: ready.catch((error: unknown) => { throw http2.destroyed || http2.closed ? new Error(this.session.lost) : error; }) };
  }

  /** 等那边说做完了，或者为什么没做成 */
  private finished(stream: ClientHttp2Stream, onData: (piece: Buffer) => void = () => {}): Promise<void> {
    return new Promise((resolve, reject) => {
      stream.on("error", reject);
      stream.on("close", () => void this.lost().then((why) => reject(new Error(why))));
      onFrames(stream, (type, body) => {
        if (type === FRAME.stdout) onData(body);
        else if (type === FRAME.exit) resolve();
        else if (type === FRAME.error) reject(new Error((JSON.parse(body.toString()) as { message: string }).message));
      });
    });
  }

  private readonly lost = async () => this.session.lost;

  private async request(path: string, headers: Record<string, string> = {}): Promise<ClientHttp2Stream> {
    const { http2, lost } = this.session;
    if (http2.destroyed || http2.closed) throw new Error(lost);
    const stream = http2.request({ ":method": "POST", ":path": path, ...this.headers, ...headers }, { endStream: false });
    stream.on("error", () => {});
    return stream;
  }
}

export class ComputerHub {
  private readonly sessions = new Map<string, Session>();
  private readonly onChange: (id: string, online: boolean) => void;
  private readonly times: typeof TIMES;
  private readonly about: typeof programInfo;

  constructor(onChange: (id: string, online: boolean) => void, times = TIMES, about = programInfo) {
    this.about = about;
    this.onChange = onChange;
    this.times = times;
  }

  /** 令牌已经核过；resume 是请求头 x-hob-resume，和上次一样就接着上次的传 */
  attach(id: string, ws: WebSocket, resume: string | undefined): void {
    const known = this.sessions.get(id);
    if (known && resume && known.resume === resume && !known.link.destroyed) { known.link.attach(ws); return; }
    if (known) {
      // 新的这次不一定连得成，先算离线
      this.sessions.delete(id);
      known.end(REPLACED, "这台电脑上有另一个连接程序连上来了", "电脑上的连接程序重新启动过，没有跑完的命令已经结束");
      if (known.info) this.onChange(id, false);
    }
    const session = new Session(resume, this.times);
    this.sessions.set(id, session);
    session.http2.on("close", () => {
      if (this.sessions.get(id) !== session) return;
      this.sessions.delete(id);
      if (session.info) this.onChange(id, false);
    });
    session.link.attach(ws, { fresh: true });
    void this.greet(id, session);
  }

  /** 在线才有，包括断了不到 5 分钟、在等它重连的。assistant 是替哪个助手用，记在那台电脑的日志里 */
  link(id: string, assistant?: string): ComputerLink | undefined {
    const session = this.sessions.get(id);
    return session?.info && !session.link.destroyed ? new Computer(session, session.info, assistant) : undefined;
  }

  /** 移除电脑、停用账号：没跑完的命令一起结束 */
  drop(id: string, reason: string): void {
    this.sessions.get(id)?.end(OVER, reason);
  }

  close(): void {
    for (const id of [...this.sessions.keys()]) this.drop(id, "Hob 正在重新启动");
  }

  private async greet(id: string, session: Session): Promise<void> {
    const late = setTimeout(() => session.end(OVER, "连接程序没有回应"), HELLO_MS);
    try {
      session.info = await greetComputer(session, this.about());
      if (this.sessions.get(id) === session) this.onChange(id, true);
    } catch (error) {
      session.end(OVER, error instanceof Error ? error.message : String(error));
    } finally { clearTimeout(late); }
  }
}

const plain = (item: string, max: number) => item.replace(/\p{Cc}/gu, "").slice(0, max);

/** 电脑自己报的，只当文字用：不认识的不要，换行去掉，太长的截掉 */
function asInfo(value: unknown): ComputerInfo {
  const raw = (value ?? {}) as Record<string, unknown>;
  const word = (key: string) => { const item = raw[key]; if (typeof item !== "string" || !item) throw new Error(`连接程序没有说明 ${key}，请更新后再试`); return plain(item, 1024); };
  const platform = word("platform");
  if (platform !== "linux" && platform !== "darwin" && platform !== "win32") throw new Error(`不支持这个系统：${platform}`);
  const folders = Array.isArray(raw.folders) ? raw.folders.filter((item): item is string => typeof item === "string").slice(0, 100).map((item) => plain(item, 4096)) : undefined;
  return { hostname: word("hostname"), platform, shell: raw.shell === "powershell" ? "powershell" : "bash", user: word("user"), home: word("home"), version: word("version"), ...(typeof raw.data === "string" ? { data: plain(raw.data, 4096) } : {}), ...(folders ? { folders } : {}) };
}
