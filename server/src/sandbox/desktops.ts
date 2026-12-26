// 每人一个云桌面：用到才开，没人用就停。这里只管什么时候开、什么时候停；容器怎么起、网络怎么挡在 desktop-docker.ts。
import { once } from "node:events";
import { connect, type Socket } from "node:net";
import { DESKTOP_REFUSED, type DesktopInfo } from "./wire.ts";

/** 没有屏幕开着、也没人连着这么久就停，数据都在，下次用再开（几秒） */
const IDLE_MS = 10 * 60_000;
/** 名额满了的时候，闲这么久的可以先让出来 */
const YIELD_MS = 60_000;
const SWEEP_MS = 30_000;

export interface DesktopContainer {
  id: string;
  host: string;
  port: number;
  memoryMb(): Promise<number>;
  written(): Promise<number>;
  /** 里面开着几块屏幕；问不到就抛错 */
  screens(): Promise<number>;
  /** 停掉并删掉容器。atOnce 是不等里面的程序收尾 */
  remove(atOnce: boolean): Promise<string | undefined>;
}

/** 开桌面要带的：令牌，和这个人用的时区、语言（没带就用部署时定的） */
export interface DesktopOpening { token: string; timezone?: string; lang?: string }

export interface DesktopRuntime {
  /** 镜像在不在。不在就开始下载，答 false；下载失败抛错 */
  prepare(): Promise<boolean>;
  start(home: string, opening: DesktopOpening): Promise<DesktopContainer>;
  /** 删掉这个人的桌面数据。里面有桌面里的 root 建的文件，Hob 自己删不了 */
  clear(home: string): Promise<void>;
  /** 桌面数据占多少字节 */
  size(home: string): Promise<number>;
}

export interface DesktopsOptions { max: number; memoryMb: number; runtime: DesktopRuntime; idleMs?: number; yieldMs?: number; /** 开第一个之前要先等的检查：答想开却开不了的原因，没问题就是 undefined */ checking?: Promise<string | undefined> }

interface Item {
  startedAt: number;
  usedAt: number;
  /** 正在用它的连接数；只是盯着屏幕状态的不算 */
  links: number;
  sockets: Set<Socket>;
  container?: DesktopContainer;
  starting?: Promise<DesktopContainer>;
  ready?: Promise<DesktopContainer>;
  ending?: Promise<void>;
}

async function reachable({ host, port }: DesktopContainer): Promise<boolean> {
  const socket = connect({ host, port, timeout: 3000 });
  try { return await new Promise((done) => socket.on("connect", () => done(true)).on("timeout", () => done(false)).on("error", () => done(false))); }
  finally { socket.destroy(); }
}

const refuse = (code: string) => Object.assign(new Error(code), { code });

export class Desktops {
  /** 开不了的原因，给管理员看 */
  problem: string | undefined;
  private readonly checked: Promise<void> | undefined;
  private readonly options: DesktopsOptions;
  private readonly items = new Map<string, Item>();
  /** 上次为什么停的 */
  readonly reasons = new Map<string, string>();
  /** 没开着的，量过一次就不会变 */
  private readonly sizes = new Map<string, number>();
  private readonly timer: NodeJS.Timeout;

  constructor(options: DesktopsOptions) {
    this.options = options;
    this.checked = options.checking?.then((problem) => { this.problem = problem; });
    this.timer = setInterval(() => void this.sweep(), Math.min(SWEEP_MS, options.idleMs ?? IDLE_MS));
    this.timer.unref();
  }

  /** 同时最多开几个；检查没通过就一个也不开 */
  get max(): number { return this.problem ? 0 : this.options.max; }

  /** 开着就用开着的，没开就开。开不了的原因在错误的 code 里 */
  async open(home: string, opening: DesktopOpening): Promise<DesktopContainer> {
    for (let item = this.items.get(home); item; item = this.items.get(home)) {
      if (!item.ending) { item.usedAt = Date.now(); return item.ready!; }
      await item.ending;
    }
    const item: Item = { startedAt: Date.now(), usedAt: Date.now(), links: 0, sockets: new Set() };
    this.items.set(home, item);
    item.ready = this.launch(home, opening, item).catch((error: unknown) => { if (!item.ending && this.items.get(home) === item) this.items.delete(home); throw error; });
    return item.ready;
  }

  private async launch(home: string, opening: DesktopOpening, item: Item): Promise<DesktopContainer> {
    await this.checked;
    const { max } = this, { runtime } = this.options;
    if (max <= 0) throw refuse(DESKTOP_REFUSED.none);
    if (!(await runtime.prepare())) throw refuse(DESKTOP_REFUSED.preparing);
    // 先来的先得：排在前面的已经占满，就看有没有闲着的能让
    const beyond = () => [...this.items.values()].indexOf(item) >= max;
    if (beyond()) await this.yieldOne();
    if (beyond()) throw refuse(DESKTOP_REFUSED.full);
    if (item.ending) throw new Error("云桌面停止了");
    this.reasons.delete(home);
    this.sizes.delete(home);
    item.starting = runtime.start(home, opening);
    item.container = await item.starting;
    return item.container;
  }

  /** 停掉闲得最久的一个：没人连着，里面也没有屏幕开着 */
  private async yieldOne(): Promise<void> {
    const idle = [...this.items].filter(([, item]) => item.container && !item.links && !item.ending && Date.now() - item.usedAt >= (this.options.yieldMs ?? YIELD_MS)).sort(([, a], [, b]) => a.usedAt - b.usedAt);
    for (const [home, item] of idle) if (await this.quiet(item)) { await this.finish(home, item); return; }
  }

  /** 里面没有屏幕开着；问不到就是已经坏了，也算 */
  private quiet = async (item: Item): Promise<boolean> => (await item.container!.screens().catch(() => 0)) === 0 && !item.links;

  private async sweep(): Promise<void> {
    for (const [home, item] of [...this.items]) {
      if (!item.container || item.ending || item.links || Date.now() - item.usedAt < (this.options.idleMs ?? IDLE_MS)) continue;
      if (await this.quiet(item)) await this.finish(home, item).catch((error: unknown) => console.error("云桌面没有停干净", error));
    }
  }

  private finish(home: string, item: Item, atOnce = false): Promise<void> {
    return item.ending ??= (async () => {
      for (const socket of item.sockets) socket.destroy();
      try {
        const container = item.container ?? await item.starting?.catch(() => undefined);
        const reason = await container?.remove(atOnce);
        if (reason) this.reasons.set(home, reason);
      } finally { if (this.items.get(home) === item) this.items.delete(home); }
    })();
  }

  /** 把 Hob 的一条连接接到他的桌面。watch 是只盯状态的：没开着就算了，不为它开，也不算在用 */
  async link(home: string, opening: DesktopOpening, hob: Socket, watch: boolean): Promise<void> {
    if (watch && !this.isOpen(home)) throw refuse(DESKTOP_REFUSED.off);
    const container = await this.open(home, opening), item = this.items.get(home);
    if (!item || item.container !== container || hob.destroyed) { hob.destroy(); return; }
    const inner = connect(container.port, container.host);
    item.sockets.add(hob).add(inner);
    if (!watch) item.links += 1;
    const done = () => {
      // 桌面那头发完就关了，这边可能还没送完：送完再关，不然最后一段会丢
      hob.destroySoon();
      inner.destroy();
      if (!item.sockets.delete(inner)) return;
      if (!watch) { item.links -= 1; item.usedAt = Date.now(); }
    };
    hob.on("close", () => { item.sockets.delete(hob); done(); });
    inner.on("close", done).on("error", done);
    try { await once(inner, "connect"); }
    catch (error) {
      // 里面的服务没了（用户自己停掉的，或者内存不够）：收掉，下次重新开
      await this.finish(home, item);
      throw error;
    }
    if (hob.destroyed) return;
    hob.write('{"ok":true}\n');
    hob.pipe(inner).pipe(hob);
  }

  /** 叫起来，等到真的连得上。开着却连不上的（用户自己把里面的服务停了）重新开一次 */
  async wake(home: string, opening: DesktopOpening): Promise<void> {
    const container = await this.open(home, opening);
    if (await reachable(container)) return;
    const item = this.items.get(home);
    if (item?.container === container) await this.finish(home, item, true);
    await this.open(home, opening);
  }

  isOpen(home: string): boolean {
    const item = this.items.get(home);
    return Boolean(item?.container && !item.ending);
  }

  state(home: string): { open: boolean; starting: boolean; used: number; max: number; reason?: string } {
    const item = this.items.get(home);
    return { open: this.isOpen(home), starting: Boolean(item && !item.container), used: this.items.size, max: this.max, ...(this.reasons.has(home) ? { reason: this.reasons.get(home) } : {}) };
  }

  /** remove 是连数据一起删 */
  async stop(home: string, { reason, atOnce = false, remove = false }: { reason?: string; atOnce?: boolean; remove?: boolean } = {}): Promise<void> {
    const item = this.items.get(home);
    if (item) { await this.finish(home, item, atOnce || remove); if (reason) this.reasons.set(home, reason); }
    if (!remove) return;
    await this.options.runtime.clear(home);
    this.sizes.delete(home);
    this.reasons.delete(home);
  }

  async size(home: string): Promise<number> {
    const known = this.sizes.get(home);
    if (known !== undefined) return known;
    const bytes = await this.options.runtime.size(home);
    if (!this.items.has(home)) this.sizes.set(home, bytes);
    return bytes;
  }

  /** 开着的容器，数据盘快满时要看谁在写 */
  containers(): { home: string; container: DesktopContainer }[] {
    return [...this.items].flatMap(([home, { container, ending }]) => (container && !ending ? [{ home, container }] : []));
  }

  async list(): Promise<DesktopInfo[]> {
    return Promise.all([...this.items].map(async ([home, item]) => {
      const memoryMb = await item.container?.memoryMb().catch(() => undefined);
      return { home, startedAt: item.startedAt, idleMs: item.links ? 0 : Date.now() - item.usedAt, ...(memoryMb === undefined ? {} : { memoryMb }), memoryLimitMb: this.options.memoryMb };
    }));
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    await Promise.all([...this.items].map(([home, item]) => this.finish(home, item)));
  }
}
