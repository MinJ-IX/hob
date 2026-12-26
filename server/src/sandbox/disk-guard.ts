// 数据盘快写满时，停掉写得最多的那个用户的容器。盘是大家共用的，数据库也在上面：一个人几分钟就能写满，所有人跟着停。
import { setTimeout as sleep } from "node:timers/promises";

const MB = 1024 ** 2, GB = 1024 ** 3;
const EVERY_MS = 2_000;
/** 谁在写，看最近这么久 */
const WINDOW_MS = 10_000;

/** 剩余空间低于多少就动手：整块盘的 5%，最少 3 GB，最多 10 GB。全速写一秒就是几百 MB，留少了来不及 */
export const diskFloor = (total: number): number => Math.min(10 * GB, Math.max(3 * GB, total * 0.05));

export interface DiskGuardOptions {
  floor: number;
  /** 盘上现在还剩多少字节 */
  free(): number;
  /** 每个开着的容器从开到现在写了多少字节 */
  written(): Promise<Map<string, number>>;
  /** 停掉一个；recent 是它最近写了多少 */
  stop(id: string, recent: number): Promise<void>;
  now?: () => number;
}

export class DiskGuard {
  private samples: { at: number; written: Map<string, number> }[] = [];
  private told = false;
  private readonly options: DiskGuardOptions;

  constructor(options: DiskGuardOptions) { this.options = options; }

  /** 看一次，最多停一个；还低的话下一次再停下一个 */
  async check(): Promise<void> {
    const { floor, free, stop, now = Date.now } = this.options;
    // 问每个容器写了多少要花时间，离得还远就不问
    if (free() >= 2 * floor) { this.samples = []; this.told = false; return; }
    const written = await this.options.written(), at = now();
    this.samples = this.samples.filter((sample) => at - sample.at <= WINDOW_MS);
    const before = this.samples[0]?.written;
    // 这次没问到的（正在停，或 Docker 一时没答）留着上次的数，不然下次会把它从头到现在写的都算成最近
    this.samples.push({ at, written: new Map([...(this.samples.at(-1)?.written ?? []), ...written]) });
    if (!before) return;
    // 上次看的时候还没有它，就是刚开的，写的都算最近
    const recent = [...written].map(([id, bytes]) => ({ id, bytes: bytes - (before.get(id) ?? 0) }));
    // 有的文件系统（btrfs）写进去好几秒以后剩余空间才变，所以减掉最近写的；别的文件系统会算重，只是早停几秒
    // 剩余空间在这里重读：问的时候可能刚好有人删了大文件
    const remaining = free() - recent.reduce((sum, item) => sum + item.bytes, 0);
    if (remaining >= floor) { this.told = false; return; }
    const top = recent.sort((a, b) => b.bytes - a.bytes)[0];
    // 只写了一点的不是它占满的；真的快没有了，就不管写多写少
    if (!top || top.bytes < (remaining < GB ? MB : 50 * MB)) {
      if (!this.told) console.error(`数据盘只剩 ${(free() / GB).toFixed(1)} GB，没有哪个用户的容器在大量写，要管理的人自己看看是什么占的`);
      this.told = true;
      return;
    }
    await stop(top.id, top.bytes);
  }

  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      await this.check().catch((error: unknown) => console.error("没能看数据盘还剩多少", error));
      await sleep(EVERY_MS, undefined, { signal }).catch(() => {});
    }
  }
}
