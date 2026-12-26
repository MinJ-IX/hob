// 沙箱服务：唯一能动 Docker 的进程，和 Hob 分开跑。Hob 只能说「给这个用户开一个」「为什么停了」「现在开着哪些」「停掉这个用户的」，
// 镜像、挂载、权限、网络都在这里写死，传不进来；用户目录也要在约定的位置上才认。
// 每个用户一个容器，没有网卡；容器里的 agent 从只读挂进去的目录里的 unix socket 连出来，这里把它和 Hob 接在一起，只搬字节。
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdirSync, readFileSync, realpathSync, rmSync, statfsSync } from "node:fs";
import { request } from "node:http";
import { createServer, type Server, type Socket } from "node:net";
import { hostname } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { DiskGuard, diskFloor } from "./disk-guard.ts";
import { createEgressProxy } from "./egress.ts";
import type { Desktops } from "./desktops.ts";
import { DESKTOP_REFUSED, DISK_FULL, EGRESS_PORT, firstLine, LINK_WINDOW, READ_ONLY_DIRS, SANDBOX_RUN_DIR, SANDBOX_TMP, SANDBOX_TRASH, WRITABLE_DIRS, type SandboxInfo } from "./wire.ts";

const START_MS = 30_000;

export interface SandboxLimits { memoryMb: number; cpus: number; pids: number }
/** 起停容器的那几下。测试里换成直接在本机起 agent。 */
export interface SandboxRuntime {
  start(home: string, runDir: string, limits: SandboxLimits): Promise<Container>;
}
interface Container { id: string; /** 停下并删掉，说出它为什么停 */ remove(): Promise<string | undefined>; /** 现在占多少内存 */ memoryMb?(): Promise<number>; /** 从开到现在往盘上写了多少字节 */ written?(): Promise<number> }

export interface SandboxServiceOptions {
  /** 放 control.sock 和每个用户的 socket 目录；只有 Hob 和这个服务挂着它 */
  runDir: string;
  /** HOB_HOME */
  dataRoot: string;
  limits: SandboxLimits;
  /** 同时最多开几个 */
  max: number;
  runtime: SandboxRuntime;
  /** 数据盘剩余低于这么多字节，就停掉写得最多的那个；不写就按盘的大小定 */
  diskFloor?: number;
  /** 每人一个云桌面；不写就是没有 */
  desktops?: Desktops;
}

interface Running { startedAt: number; activeAt: number; memoryLimitMb: number; container?: Container; /** 通到 Hob 的那条 */ hob: Socket; finish: () => Promise<void> }

export class SandboxService {
  private readonly control: Server;
  private readonly running = new Map<string, Running>();
  private readonly reasons = new Map<string, string>();
  /** 同一个用户的开和停一件一件来 */
  private readonly queue = new Map<string, Promise<void>>();

  private readonly options: SandboxServiceOptions;
  private readonly closing = new AbortController();
  readonly diskGuard: DiskGuard;

  // 这几个文件直接用 node 跑，写法都要能去掉类型就能用
  constructor(options: SandboxServiceOptions) {
    this.options = options;
    const disk = () => { const { bavail, blocks, bsize } = statfsSync(options.dataRoot); return { free: bavail * bsize, total: blocks * bsize }; };
    this.diskGuard = new DiskGuard({
      floor: options.diskFloor ?? diskFloor(disk().total),
      free: () => disk().free,
      written: async () => new Map((await Promise.all([...[...this.running.values()].map(({ container }) => container), ...(this.desktops?.containers() ?? []).map(({ container }) => container)].map(async (container) => {
        const bytes = await container?.written?.().catch(() => undefined);
        return bytes === undefined ? [] : [[container!.id, bytes] as const];
      }))).flat()),
      stop: async (id, recent) => {
        const [home, item] = [...this.running].find(([, { container }]) => container?.id === id) ?? [];
        const desktop = this.desktops?.containers().find(({ container }) => container.id === id);
        const whose = home ?? desktop?.home;
        if (!whose) return;
        console.error(`数据盘快满了（还剩 ${Math.round(disk().free / 1024 ** 2)} MB），停掉写得最多的${desktop ? "云桌面" : "沙箱"}：${whose}，刚写了 ${Math.round(recent / 1024 ** 2)} MB`);
        if (desktop) return this.desktops!.stop(whose, { reason: DISK_FULL, atOnce: true });
        this.reasons.set(whose, DISK_FULL);
        await item!.finish();
      },
    });
    this.control = createServer((socket) => {
      socket.on("error", () => socket.destroy());
      void this.serve(socket).catch((error: unknown) => {
        if (!socket.destroyed) socket.end(`${JSON.stringify({ error: error instanceof Error ? error.message : String(error), code: (error as { code?: unknown } | undefined)?.code })}\n`);
      });
    });
  }

  private get desktops(): Desktops | undefined { return this.options.desktops; }

  get socketPath(): string { return join(this.options.runDir, "control.sock"); }

  async listen(): Promise<void> {
    rmSync(join(this.options.runDir, "users"), { recursive: true, force: true });
    mkdirSync(join(this.options.runDir, "users"), { recursive: true });
    await listenAt(this.control, this.socketPath);
    void this.diskGuard.run(this.closing.signal);
  }

  async close(): Promise<void> {
    this.closing.abort();
    this.control.close();
    await Promise.all([this.desktops?.close(), ...[...this.running.values()].map((item) => item.finish())]);
  }

  private async serve(socket: Socket): Promise<void> {
    const line = await firstLine(socket);
    const { action, home, memoryMb, ...rest } = JSON.parse(line) as { action?: string; home?: string; memoryMb?: number; token?: string; timezone?: string; lang?: string; watch?: boolean; remove?: boolean };
    const answer = (reply: object) => { socket.end(`${JSON.stringify(reply)}\n`); };
    if (action === "list") { socket.end(`${JSON.stringify({ sandboxes: await this.list(), max: this.options.max })}\n`); return; }
    if (action === "desktops") return answer({ desktops: await this.desktops?.list() ?? [], max: this.desktops?.max ?? 0, problem: this.desktops?.problem });
    const place = this.checkHome(home);
    if (action?.startsWith("desktop-")) return this.desktop(action, place, socket, rest, answer);
    if (action === "reason") {
      // Hob 一断线就来问，这时容器多半还在收，收完才知道是不是内存不够。Docker 不理人时也不让命令一直没有结果
      const ending = this.running.get(place);
      if (ending?.hob.destroyed || ending?.hob.writableEnded) await Promise.race([ending.finish(), sleep(5000, undefined, { ref: false })]);
      socket.end(`${JSON.stringify({ reason: this.reasons.get(place) })}\n`);
      return;
    }
    if (action === "stop") {
      const running = this.running.get(place);
      if (running) { this.reasons.set(place, "沙箱被服务器的管理者停掉了"); await running.finish(); }
      socket.end(`${JSON.stringify({ ok: true })}\n`);
      return;
    }
    if (action !== "open") throw new Error("沙箱服务不认识这个请求");
    const before = this.queue.get(place) ?? Promise.resolve();
    const turn = before.catch(() => {}).then(() => this.open(place, socket, memoryMb));
    this.queue.set(place, turn);
    await turn.finally(() => { if (this.queue.get(place) === turn) this.queue.delete(place); });
  }

  private async desktop(action: string, home: string, socket: Socket, { token, timezone, lang, watch, remove }: { token?: string; timezone?: string; lang?: string; watch?: boolean; remove?: boolean }, answer: (reply: object) => void): Promise<void> {
    const { desktops } = this;
    if (!desktops && action === "desktop-stop") return answer({ ok: true });
    if (!desktops) throw Object.assign(new Error("没有云桌面"), { code: DESKTOP_REFUSED.none });
    if (action === "desktop-state") return answer(desktops.state(home));
    if (action === "desktop-stop") { await desktops.stop(home, { remove: remove === true }); return answer({ ok: true }); }
    if (action === "desktop-size") return answer({ bytes: await desktops.size(home) });
    // 令牌要写进容器的环境，只收 Hob 自己生成的那种
    if (typeof token !== "string" || !/^[\w-]{32,}$/.test(token)) throw new Error("没有云桌面的令牌");
    // 认不出的时区和语言会让桌面起不来，当没说
    const opening = { token, timezone: zoneName(timezone), ...(lang === "zh-CN" || lang === "en-US" ? { lang } : {}) };
    if (action === "desktop-open") { await desktops.wake(home, opening); return answer({ ok: true }); }
    if (action === "desktop-link") return desktops.link(home, opening, socket, watch === true);
    throw new Error("沙箱服务不认识这个请求");
  }

  private async list(): Promise<SandboxInfo[]> {
    const now = Date.now();
    return Promise.all([...this.running].map(async ([home, item]) => ({
      home, startedAt: item.startedAt, idleMs: now - item.activeAt, memoryLimitMb: item.memoryLimitMb,
      // 问的时候正好停了的，内存就不写
      memoryMb: await item.container?.memoryMb?.().catch(() => undefined),
    })));
  }

  /** 只认数据目录本身和 users/ 下面一层；路径上有符号链接的不认。 */
  private checkHome(home: unknown): string {
    const root = realpathSync(this.options.dataRoot);
    if (typeof home !== "string") throw new Error("没有说是哪个用户的目录");
    const path = resolve(home);
    const known = path === root || (dirname(path) === join(root, "users") && /^[A-Za-z0-9_-]+$/.test(basename(path)));
    if (!known || realpathSync(path) !== path) throw new Error("这不是 Hob 用户的目录");
    return path;
  }

  /** memoryMb：给这个人定的内存上限，没写就用部署时定的 */
  private async open(home: string, hob: Socket, memoryMb = this.options.limits.memoryMb): Promise<void> {
    if (!(Number.isSafeInteger(memoryMb) && memoryMb > 0)) throw new Error("内存上限要是大于 0 的整数");
    // 同一个用户又来开：旧的那条连接已经不用了（Hob 重启过），先收掉
    await this.running.get(home)?.finish();
    // 刚停的还要一会儿才收完，等一等再说满了
    for (let wait = 0; wait < 20 && this.running.size >= this.options.max; wait += 1) await sleep(100);
    if (this.running.size >= this.options.max) throw new Error(`同时在用的沙箱已经有 ${this.options.max} 个，等别人空出来再试`);
    this.reasons.delete(home);
    const runDir = join(this.options.runDir, "users", createHash("sha256").update(home).digest("hex").slice(0, 16));
    rmSync(runDir, { recursive: true, force: true });
    mkdirSync(runDir, { recursive: true, mode: 0o755 });
    const agents = createServer(), egress = createEgressProxy();
    egress.maxConnections = 256;
    let container: Container | undefined;
    let ending: Promise<void> | undefined;
    const finish = () => ending ??= (async () => {
      hob.destroy();
      agents.close();
      egress.close();
      egress.closeAllConnections();
      const reason = await container?.remove().catch((error: unknown) => { console.error("沙箱没有删干净", error); return undefined; });
      if (reason) this.reasons.set(home, reason);
      this.running.delete(home);
      rmSync(runDir, { recursive: true, force: true });
    })();
    const item: Running = { startedAt: Date.now(), activeAt: Date.now(), memoryLimitMb: memoryMb, hob, finish };
    this.running.set(home, item);
    try {
      await Promise.all([listenAt(agents, join(runDir, "agent.sock")), listenAt(egress, join(runDir, "egress.sock"))]);
      const arrived = once(agents, "connection") as Promise<[Socket]>;
      arrived.catch(() => {});
      item.container = container = await this.options.runtime.start(home, runDir, { ...this.options.limits, memoryMb });
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("沙箱没有在 30 秒内启动")), START_MS); });
      const [agent] = await Promise.race([arrived, late]).finally(() => clearTimeout(timer));
      // 一个容器只接一条：用户的程序也看得到这个 socket，不让它再连一条冒充
      agents.close();
      if (hob.destroyed) throw new Error("Hob 已经不等了");
      hob.write(`${JSON.stringify({ ok: true })}\n`);
      const active = () => { item.activeAt = Date.now(); };
      relay(hob, agent, active);
      relay(agent, hob, active);
      agent.on("error", () => agent.destroy());
      agent.on("close", () => void finish());
      hob.on("close", () => { agent.destroy(); void finish(); });
    } catch (error) {
      if (!hob.destroyed) hob.end(`${JSON.stringify({ error: error instanceof Error ? error.message : String(error) })}\n`);
      await new Promise((done) => setTimeout(done, 20));
      await finish();
    }
  }
}

/** 一直读，不因为那头收得慢就停：HTTP/2 的两头都是自己这次没写完就不读，两边同时有大块数据时中间再一等，整条连接就卡死。
 *  攒多少由两头约好的窗口封顶；超出很多的不是在按约定说话，断开。 */
function relay(from: Socket, to: Socket, active: () => void): void {
  from.on("data", (chunk) => { active(); to.write(chunk); if (to.writableLength > 4 * LINK_WINDOW) from.destroy(); });
  from.on("end", () => to.end());
}

/** 换成系统里那个写法的 IANA 时区名；认不出就是 undefined */
function zoneName(timezone: unknown): string | undefined {
  if (typeof timezone !== "string" || !/^[\w+/-]+$/.test(timezone)) return undefined;
  try { return new Intl.DateTimeFormat("en", { timeZone: timezone }).resolvedOptions().timeZone; } catch { return undefined; }
}

async function listenAt(server: Server, path: string): Promise<void> {
  rmSync(path, { force: true });
  server.listen(path);
  await once(server, "listening");
  chmodSync(path, 0o666);
}

// ---- Docker ----

export const dockerText = async (method: string, path: string, body?: unknown): Promise<string> => {
  const req = request({ socketPath: "/var/run/docker.sock", method, path, headers: body ? { "content-type": "application/json" } : {} });
  req.end(body ? JSON.stringify(body) : undefined);
  const [res] = await once(req, "response") as [import("node:http").IncomingMessage];
  const answer = await text(res);
  if ((res.statusCode ?? 500) >= 400) throw Object.assign(new Error(`Docker：${(JSON.parse(answer || "{}") as { message?: string }).message ?? res.statusCode}`), { status: res.statusCode });
  return answer;
};
export const docker = async (method: string, path: string, body?: unknown): Promise<unknown> => {
  const answer = await dockerText(method, path, body);
  return answer.trim() ? JSON.parse(answer) : undefined;
};

/** 用 Hob 自己的镜像跑一下就删的小容器，返回它打印的话；退出码不是 0 就抛错。 */
export async function runOnce({ image, labels }: DockerHost, cmd: string[], host: Record<string, unknown>): Promise<string> {
  const { Id: id } = await docker("POST", "/containers/create", {
    Image: image, User: "0:0", Entrypoint: cmd, Cmd: [], Tty: true, Labels: labels, Healthcheck: { Test: ["NONE"] },
    HostConfig: { ReadonlyRootfs: true, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges"], Memory: 256 * 1024 * 1024, ...host },
  }) as { Id: string };
  try {
    await docker("POST", `/containers/${id}/start`);
    const { StatusCode: code } = await docker("POST", `/containers/${id}/wait`) as { StatusCode: number };
    const said = (await dockerText("GET", `/containers/${id}/logs?stdout=1&stderr=1`)).trim();
    if (code !== 0) throw new Error(said || `退出码 ${code}`);
    return said;
  } finally { await docker("DELETE", `/containers/${id}?force=1&v=1`); }
}

/** 用 root 在开着的容器里跑一条命令，等它跑完；它成没成不看 */
export async function execIn(id: string, cmd: string[]): Promise<void> {
  const { Id } = await docker("POST", `/containers/${id}/exec`, { Cmd: cmd, User: "0:0", AttachStdout: true, AttachStderr: true }) as { Id: string };
  await dockerText("POST", `/exec/${Id}/start`, { Detach: false });
}

interface Mount { Source: string; Destination: string }
/**
 * 容器里能用哪些系统调用：Docker 官方默认的那份规则，原样抄自 github.com/moby/profiles 的 seccomp/v0.3.0（Apache-2.0）。
 * 自己带着，Docker 没有升到最新的机器也用得上新规则（旧的那份放得过 AF_ALG 这类出过内核漏洞的 socket）。更新就是整个换成新版的文件。
 */
export const SECCOMP = `seccomp=${readFileSync(new URL("./seccomp.json", import.meta.url), "utf8")}`;

interface Inspect { Image: string; Config: { Labels: Record<string, string> }; Mounts: Mount[]; NetworkSettings: { Networks: Record<string, { IPAddress: string }> }; State: { OOMKilled: boolean; ExitCode: number; Running: boolean } }

/** 用 Docker 开容器要先知道的：自己是哪个镜像、宿主机上的路径、打什么标签。上次没收完的顺手删掉 */
export async function dockerHost(dataRoot: string): Promise<DockerHost> {
  const self = await docker("GET", `/containers/${hostname()}/json`) as Inspect;
  /** 容器里的路径换成宿主机的：开别的容器时 Docker 只认宿主机路径 */
  const onHost = (path: string): string => {
    const mount = self.Mounts.filter((item) => path === item.Destination || path.startsWith(`${item.Destination}/`)).sort((a, b) => b.Destination.length - a.Destination.length)[0];
    if (!mount) throw new Error(`${path} 没有挂进沙箱服务`);
    return join(mount.Source, relative(mount.Destination, path));
  };
  const label = `hob.sandbox=${createHash("sha256").update(onHost(realpathSync(dataRoot))).digest("hex").slice(0, 16)}`;
  const mine = await docker("GET", `/containers/json?all=1&filters=${encodeURIComponent(JSON.stringify({ label: [label] }))}`) as { Id: string }[];
  for (const { Id } of mine) await docker("DELETE", `/containers/${Id}?force=1&v=1`);
  const [name = "", value = ""] = label.split("=");
  const project = self.Config.Labels["com.docker.compose.project"];
  const published = async () => {
    const services = project ? await docker("GET", `/containers/json?filters=${encodeURIComponent(JSON.stringify({ label: [`com.docker.compose.project=${project}`] }))}`) as { Ports: { PublicPort?: number }[] }[] : [];
    return new Set(services.flatMap(({ Ports }) => Ports.flatMap(({ PublicPort }) => PublicPort ?? [])));
  };
  const { Networks } = self.NetworkSettings;
  return { image: self.Image, networks: Object.keys(Networks), address: Object.values(Networks)[0]?.IPAddress, onHost, published, labels: { [name]: value, "com.centurylinklabs.watchtower.enable": "false" } };
}
export interface DockerHost { image: string; networks: string[]; /** 沙箱服务自己在第一张网上的地址 */ address: string | undefined; onHost: (path: string) => string; /** 这套服务开在宿主机上的端口 */ published: () => Promise<Set<number>>; labels: Record<string, string> }

/** 一个容器用了多少内存、一共写了多少盘 */
export function gauges(id: string): { memoryMb: () => Promise<number>; written: () => Promise<number> } {
  const stats = async () => await docker("GET", `/containers/${id}/stats?stream=false&one-shot=true`) as {
    memory_stats: { usage: number; stats: { inactive_file: number } };
    blkio_stats: { io_service_bytes_recursive: { op: string; value: number }[] | null };
  };
  return {
    memoryMb: async () => {
      const { usage, stats: { inactive_file } } = (await stats()).memory_stats;
      return Math.round((usage - inactive_file) / 1024 / 1024);
    },
    // 一层叠一层的盘（阵列、加密）每层都记一遍同样的数，取最大的那个
    written: async () => Math.max(0, ...((await stats()).blkio_stats.io_service_bytes_recursive ?? []).filter(({ op }) => op.toLowerCase() === "write").map(({ value }) => value)),
  };
}

/** 沙箱容器。镜像和自己同一个，所以 Hob 的代码、引擎和工具在里外是同一份、同一个路径。 */
export function dockerRuntime({ image, onHost, labels }: DockerHost): SandboxRuntime {
  return {
    async start(home, runDir, limits) {
      const bind = (path: string, target: string, readOnly: boolean) => ({ Type: "bind", Source: onHost(path), Target: target, ReadOnly: readOnly });
      const tools = join(home, "local"), cache = join(home, "cache/tools");
      const { Id: id } = await docker("POST", "/containers/create", {
        Image: image,
        // 临时文件放在用户自己的盘上（不占内存），每次开都是空的；删掉的工作目录也在这时候真的删。写全路径：PATH 最前面是用户自己装东西的地方，
        // 他装坏一个同名的程序，不能让沙箱从此起不来
        Entrypoint: ["/bin/sh", "-c", '/usr/bin/find /tmp -mindepth 1 -delete; /usr/bin/find "$HOB_HOME/workspace" -maxdepth 1 -name "$0*" -exec /bin/rm -rf {} +; /bin/mkdir -p "$HOME"; exec /usr/local/bin/node --max-old-space-size=96 --max-semi-space-size=2 --disable-warning=ExperimentalWarning /app/server/src/sandbox/agent.ts'],
        Cmd: [SANDBOX_TRASH],
        User: "1000:1000",
        WorkingDir: "/tmp",
        Labels: labels,
        Healthcheck: { Test: ["NONE"] },
        Env: [
          `HOB_HOME=${home}`, `HOME=${join(tools, "home")}`, "LANG=C.UTF-8", `HOB_SANDBOX_EGRESS_PORT=${EGRESS_PORT}`,
          `PATH=${tools}/bin:${tools}/cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
          `HOB_USER_TOOLS_DIR=${tools}`, `NPM_CONFIG_PREFIX=${tools}`, `NPM_CONFIG_CACHE=${cache}/npm`, `PYTHONUSERBASE=${tools}`, `PIP_CACHE_DIR=${cache}/pip`,
          `UV_TOOL_BIN_DIR=${tools}/bin`, `UV_TOOL_DIR=${tools}/uv/tools`, `UV_PYTHON_INSTALL_DIR=${tools}/uv/python`, `UV_CACHE_DIR=${cache}/uv`,
          `XDG_BIN_HOME=${tools}/bin`, `GOBIN=${tools}/bin`, `GOPATH=${tools}/go`, `CARGO_HOME=${tools}/cargo`,
        ],
        HostConfig: {
          NetworkMode: "none",
          ReadonlyRootfs: true,
          CapDrop: ["ALL"],
          SecurityOpt: ["no-new-privileges", SECCOMP],
          Memory: limits.memoryMb * 1024 * 1024,
          MemorySwap: limits.memoryMb * 1024 * 1024,
          NanoCpus: Math.round(limits.cpus * 1e9),
          PidsLimit: limits.pids,
          Init: true,
          LogConfig: { Type: "json-file", Config: { "max-size": "1m", "max-file": "1" } },
          // 换成 gVisor 这类更强的隔离时在这里填名字
          ...(process.env.HOB_SANDBOX_RUNTIME ? { Runtime: process.env.HOB_SANDBOX_RUNTIME } : {}),
          Mounts: [
            ...READ_ONLY_DIRS.map((dir) => bind(join(home, dir), join(home, dir), true)),
            ...WRITABLE_DIRS.map((dir) => bind(join(home, dir), join(home, dir), false)),
            bind(join(home, SANDBOX_TMP), "/tmp", false),
            bind(runDir, SANDBOX_RUN_DIR, true),
          ],
        },
      }) as { Id: string };
      const remove = async () => {
        const state = (await docker("GET", `/containers/${id}/json`) as Inspect).State;
        await docker("DELETE", `/containers/${id}?force=1&v=1`);
        return state.OOMKilled ? `沙箱内存不够（上限 ${limits.memoryMb} MB），被系统停掉了` : undefined;
      };
      try { await docker("POST", `/containers/${id}/start`); }
      catch (error) { await docker("DELETE", `/containers/${id}?force=1&v=1`).catch(() => {}); throw error; }
      return { id, remove, ...gauges(id) };
    },
  };
}
