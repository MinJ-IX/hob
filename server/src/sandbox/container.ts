// 每人一个容器的那种沙箱，Hob 这一头。真正动 Docker 的是另一个服务（service.ts），
// Hob 只告诉它「给这个用户开一个」，之后就在同一条连接上和容器里的 agent（agent.ts）说话。
// 连接断了，沙箱就结束了：在跑的进程都按被结束处理，下次要用再开。
import { spawn as spawnLocal } from "node:child_process";
import { once } from "node:events";
import { lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import type { ClientHttp2Session, ClientHttp2Stream } from "node:http2";
import { connect, type Server, type Socket } from "node:net";
import { join, sep } from "node:path";
import { PassThrough, Readable, Transform, Writable, type Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
import { t } from "../../../shared/i18n.ts";
import { limitsOf, measureDisk } from "../quota.ts";
import { openOwnPort } from "./public-address.ts";
import type { RemoteSandbox, SandboxChild, SandboxSpawnOptions } from "./index.ts";
import { accepted, exchange, exposePort, http2Client, ownEnvironment, relayServer, RemoteChild } from "./remote.ts";
import { moveWorkDirs } from "./workspace.ts";
import { DISK_FULL, firstLine, LINK_WINDOW, READ_ONLY_DIRS, SANDBOX_TMP, WRITABLE_DIRS, type SandboxInfo, type SpawnSpec } from "./wire.ts";

/** 没有进程、没有连接这么久就停掉容器，下次要用再开（约一秒） */
const IDLE_MS = 10 * 60_000;
const MAX_READ = 100 * 1024 * 1024;

/** 向沙箱服务说一句话，拿回一行 JSON；open 成功后这条连接就直通容器。 */
export async function ask(socketPath: string, message: object): Promise<{ socket: Socket; reply: Record<string, unknown> }> {
  const socket = connect(socketPath);
  try { await once(socket, "connect"); }
  catch (error) { throw new Error(`无法连接沙箱服务：${error instanceof Error ? error.message : String(error)}`); }
  socket.write(`${JSON.stringify(message)}\n`);
  const reply = JSON.parse(await firstLine(socket)) as Record<string, unknown>;
  if (typeof reply.error === "string") { socket.destroy(); throw Object.assign(new Error(reply.error), { code: reply.code }); }
  return { socket, reply };
}

/** 现在开着的沙箱，所有用户的，和同时最多能开几个 */
export async function listSandboxes(socketPath: string): Promise<{ sandboxes: SandboxInfo[]; max: number }> {
  const { socket, reply } = await ask(socketPath, { action: "list" });
  socket.destroy();
  return reply as unknown as { sandboxes: SandboxInfo[]; max: number };
}

/** 停掉一个用户的沙箱，里面在跑的都结束。不管是哪个 Hob 进程开的。他再用到时会重新开。 */
export async function endSandbox(socketPath: string, home: string): Promise<void> {
  (await ask(socketPath, { action: "stop", home })).socket.destroy();
}

export class ContainerSandbox implements RemoteSandbox {
  readonly kind = "container";
  timezone?: () => string;
  private session?: Promise<ClientHttp2Session>;
  private current?: ClientHttp2Session;
  /** 这条连接上已经在容器里开好的端口 */
  private readonly opened = new Map<number, { stream: ClientHttp2Stream; ready: Promise<unknown> }>();
  private busy = 0;
  private nextId = 0;
  private weighing?: Promise<unknown>;
  private idle?: NodeJS.Timeout;
  /** Hob 本机的这些端口在容器里也开着（脚本工具、云桌面转发）；容器重开后跟着重开 */
  private readonly exposed = new Map<number, number>();
  private readonly forwards = new Map<number, { server: Server; release: () => void }>();

  readonly home: string;
  private readonly socketPath: string;
  private readonly idleMs: number;

  constructor(home: string, socketPath: string, idleMs = IDLE_MS) {
    this.home = home;
    this.socketPath = socketPath;
    this.idleMs = idleMs;
  }

  spawn(file: string, args: readonly string[], { cwd, env, stdin = "ignore", mkdir }: SandboxSpawnOptions): SandboxChild {
    const child = new RemoteChild(stdin === "pipe");
    const timezone = this.timezone?.();
    const spec: SpawnSpec = { file, args: [...args], cwd, env: { ...(timezone ? { TZ: timezone } : {}), ...ownEnvironment(env) }, stdin: stdin === "pipe", ...(mkdir ? { mkdir } : {}) };
    const id = String(this.nextId++);
    const signal = (stream: ClientHttp2Stream, name: NodeJS.Signals) => { (stream.session as ClientHttp2Session | undefined)?.request({ ":method": "POST", ":path": "/signal", "x-id": id, "x-signal": name }).on("error", () => {}).resume(); };
    this.stream("/spawn", { "x-id": id }).then((stream) => child.attach(stream, spec, (name) => signal(stream, name), () => this.lastReason()), (error: Error) => child.fail(error));
    return child as unknown as SandboxChild;
  }

  async connect(port: number): Promise<Duplex> {
    const stream = await this.stream("/connect", { "x-port": String(port) });
    await accepted(stream, `沙箱里的 ${port} 端口没有程序在听`);
    return stream;
  }

  /** 容器里的 127.0.0.1:port 接到 Hob 本机的同号端口。返回的函数用完时调一次。 */
  async expose(port: number): Promise<() => void> {
    const count = this.exposed.get(port) ?? 0;
    this.exposed.set(port, count + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const left = (this.exposed.get(port) ?? 1) - 1;
      if (left > 0) this.exposed.set(port, left);
      else { this.exposed.delete(port); this.opened.get(port)?.stream.close(); this.opened.delete(port); }
    };
    try {
      // 正在开的没开成（比如名额满了）不算这里失败：端口已经记下，下次开起来时会接上
      const running = await this.session?.catch(() => undefined);
      if (running) await this.openExposed(running, port);
    } catch (error) { release(); throw error; }
    return release;
  }

  /** Hob 本机开一个同号端口，接到容器里的那个（应用的网页）。已经开着就不动。 */
  async forward(port: number): Promise<void> {
    if (this.forwards.has(port)) return;
    const server = relayServer(() => this.connect(port));
    const entry = { server, release: () => {} };
    this.forwards.set(port, entry);
    server.listen(port, "127.0.0.1");
    try { await once(server, "listening"); server.unref(); entry.release = openOwnPort(this.home, port); }
    catch (error) { this.forwards.delete(port); throw error; }
  }

  unforward(port: number): void {
    const entry = this.forwards.get(port);
    entry?.release();
    entry?.server.close();
    this.forwards.delete(port);
  }

  async tool(name: string, cwd: string, args: unknown, signal?: AbortSignal): Promise<unknown> {
    return exchange(await this.stream("/tool"), { name, cwd, args }, () => this.lastReason(), signal);
  }

  async readFile(path: string): Promise<Buffer> {
    const pieces: Buffer[] = [];
    const collect = new Writable({ write(chunk: Buffer, _encoding, done) { pieces.push(chunk); done(); } });
    await this.shell(`读不到文件：${path}`, 'cat -- "$1"', [path], { through: capped(), to: collect });
    return Buffer.concat(pieces);
  }

  async writeFile(path: string, data: Buffer | string | Readable, signal?: AbortSignal): Promise<void> {
    const source = data instanceof Readable ? data : Readable.from([data]);
    await this.shell(`文件没有写进去：${path}`, 'mkdir -p "$(dirname "$1")" && cat > "$1.$$.tmp" && mv -T "$1.$$.tmp" "$1"', [path], { from: source, signal });
  }

  async remove(path: string): Promise<void> {
    await this.shell(`没有删掉：${path}`, 'rm -rf -- "$1"', [path]);
  }

  async copyIn(from: string, to: string): Promise<void> {
    const pack = spawnLocal("tar", ["-C", from, "-cf", "-", "."], { stdio: ["ignore", "pipe", "ignore"] });
    await this.shell(`没有放进去：${to}`, 'rm -rf -- "$1.$$.tmp" && mkdir -p "$1.$$.tmp" && tar -C "$1.$$.tmp" -xf - && cat >/dev/null && rm -rf -- "$1" && mv -T "$1.$$.tmp" "$1"', [to], { from: pack.stdout });
  }

  async copyOut(from: string, to: string, skip: readonly string[] = []): Promise<void> {
    mkdirSync(to, { recursive: true });
    // tar 见到结尾就退，不等管道关；后面的 cat 把管道读到头，免得这头当成中途断了
    const unpack = spawnLocal("sh", ["-c", 'tar -C "$1" --no-same-owner --no-same-permissions -xf -; code=$?; cat >/dev/null; exit $code', "sh", to], { stdio: ["pipe", "ignore", "ignore"] });
    const unpacked = once(unpack, "close") as Promise<[number | null]>;
    unpack.stdin.on("error", () => {});
    try {
      await this.shell(`没有拿出来：${from}`, 'dir=$1; shift; tar -C "$dir" "$@" -cf - .', [from, ...skip.map((name) => `--exclude=${name}`)], { through: capped(), to: unpack.stdin });
      if ((await unpacked)[0] !== 0) throw new Error(`没有拿出来：${from}`);
      settle(to);
    } catch (error) {
      // 拿了一半、没走过一遍的不能留下给别处读
      await unpacked;
      rmSync(to, { recursive: true, force: true });
      throw error;
    }
  }

  /** 在里面跑一小段 sh，路径当参数传，不拼进命令 */
  private async shell(failed: string, script: string, args: string[], pipes: { from?: Readable; through?: Transform; to?: Writable; signal?: AbortSignal } = {}): Promise<void> {
    const child = this.spawn("sh", ["-c", script, "sh", ...args], { cwd: "/", env: {}, stdin: pipes.from ? "pipe" : "ignore" });
    let detail = "", broken: unknown;
    child.stderr!.on("data", (chunk: Buffer) => { detail = (detail + chunk.toString()).slice(-8000); });
    const ended = new Promise<number | null>((done, fail) => { child.on("error", fail); child.on("close", (code) => done(code)); });
    ended.catch(() => {});
    try {
      if (pipes.from) await pipeline(pipes.from, child.stdin!, { signal: pipes.signal });
      if (pipes.to) await pipeline(child.stdout!, pipes.through ?? new PassThrough(), pipes.to);
    } catch (error) {
      child.kill("SIGKILL");
      if (pipes.signal?.aborted || error instanceof TooBigError) throw error;
      broken = error;
    }
    const code = await ended;
    if (code === 0 && !broken) return;
    // 里面的程序先失败、管道跟着断的，用它自己说的原因
    const why = detail.trim().slice(-300) || (broken instanceof Error ? broken.message : "");
    throw new Error(`${failed}${why ? `（${why}）` : ""}`);
  }

  get running(): boolean { return this.current !== undefined; }

  async stop(): Promise<void> {
    clearTimeout(this.idle);
    const running = await this.session?.catch(() => undefined);
    this.session = undefined;
    this.opened.clear();
    if (!running || running.destroyed) return;
    running.destroy();
    await once(running, "close");
  }

  /** 不再用了：连替它开的端口一起关。stop 只是先停下，端口留着，有人连就重新开 */
  async close(): Promise<void> {
    for (const port of [...this.forwards.keys()]) this.unforward(port);
    await this.stop();
  }

  /** 正在用：等所有流都关了再开始算闲置 */
  private async stream(path: string, headers: Record<string, string> = {}): Promise<ClientHttp2Stream> {
    this.busy += 1;
    clearTimeout(this.idle);
    const done = () => {
      this.busy -= 1;
      if (this.busy) return;
      this.idle = setTimeout(() => void this.stop(), this.idleMs);
      this.idle.unref();
    };
    try {
      const session = await this.open();
      const stream = session.request({ ":method": "POST", ":path": path, ...headers }, { endStream: false });
      stream.once("close", done);
      return stream;
    } catch (error) { done(); throw error; }
  }

  private open(): Promise<ClientHttp2Session> {
    if (this.session) return this.session;
    const opening = this.dial();
    this.session = opening;
    opening.catch(() => { if (this.session === opening) this.session = undefined; });
    return opening;
  }

  private async dial(): Promise<ClientHttp2Session> {
    // 挂载的目录要先有：由 Hob 建，属主才对
    moveWorkDirs(this.home);
    for (const dir of [...WRITABLE_DIRS, ...READ_ONLY_DIRS, SANDBOX_TMP]) mkdirSync(join(this.home, dir), { recursive: true });
    const { socket } = await ask(this.socketPath, { action: "open", home: this.home, memoryMb: limitsOf(this.home).memoryMb });
    const session = http2Client(socket);
    session.on("close", () => { if (this.current !== session) return; this.current = undefined; this.session = undefined; this.opened.clear(); });
    this.current = session;
    await once(session, "connect");
    session.setLocalWindowSize(LINK_WINDOW);
    await Promise.all([...this.exposed.keys()].map((port) => this.openExposed(session, port)));
    return session;
  }

  private openExposed(session: ClientHttp2Session, port: number): Promise<unknown> {
    let entry = this.opened.get(port);
    if (!entry) {
      this.opened.set(port, entry = exposePort(session, port, port, `沙箱里的 ${port} 端口已经被占用`));
      entry.ready.catch(() => this.opened.delete(port));
    }
    return entry.ready;
  }

  private async lastReason(): Promise<string> {
    try {
      const { socket, reply } = await ask(this.socketPath, { action: "reason", home: this.home });
      socket.destroy();
      if (reply.reason === DISK_FULL) {
        // 占用每十分钟才量一次，这时候马上量：有上限又超了的，接着开新任务会被拦下
        this.weighing ??= measureDisk(this.home).catch((error: unknown) => console.error("没能量出占了多少空间", error)).finally(() => { this.weighing = undefined; });
        return t("服务器磁盘空间不足，写入量最大的程序已停止。请删除不需要的文件后继续。");
      }
      if (typeof reply.reason === "string") return reply.reason;
    } catch { /* 沙箱服务也不在了 */ }
    return "沙箱停止了，程序没有跑完";
  }
}

/**
 * 刚拿出来的一份，用户已经改不到了，交给别处读之前走一遍：指到外面的和断掉的链接、管道和设备都删掉，
 * 不然 Hob 会跟着链接读到别人的文件。文件再量一次大小：包里可以把几个字节写成几十 GB 的空洞文件。
 */
export function settle(root: string): void {
  const inside = realpathSync(root) + sep;
  let size = 0;
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) { size += lstatSync(path).size; if (size > MAX_READ) throw new TooBigError(); }
      else if (!entry.isSymbolicLink() || !pointsInside(path, inside)) unlinkSync(path);
    }
  };
  walk(root);
}
function pointsInside(link: string, inside: string): boolean {
  try { return realpathSync(link).startsWith(inside); } catch { return false; }
}

class TooBigError extends Error { constructor() { super(`超过 ${MAX_READ / 1024 / 1024} MB，拿不出来`); } }
function capped(): Transform {
  let size = 0;
  return new Transform({ transform(chunk: Buffer, _encoding, done) { size += chunk.length; if (size > MAX_READ) done(new TooBigError()); else done(null, chunk); } });
}
