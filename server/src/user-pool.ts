// 一台服务器上的用户们：谁的服务现在加载着。有人用、有事做时加载，没人用也没事做就停掉，内存还回来。
//
// 停掉不影响定时：停之前算好下一次什么时候有事，写进账号的 wakeAt，到点前由 tick 加载回来。
// 加载着的人 wakeAt 都是过去的时间，所以进程崩了再启动，他们会先被加载，接上没做完的事。
import { createHmac } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Hono } from "hono";
import type { HobEvent } from "../../shared/types.ts";
import { applyPendingRestore } from "./backup-restore.ts";
import { issueCookie } from "./auth/cookie.ts";
import { OWNER_ID } from "./auth/accounts.ts";
import { letOthersRun } from "./bounds.ts";
import { engineDir, systemDir, type HobConfig } from "./config.ts";
import { closeDb } from "./db.ts";
import { attachRemote, detachRemote } from "./db-remote.ts";
import { createDesktopUpgrade } from "./desktop-control.ts";
import { createEventsUpgrade, type UpgradeEndpoint } from "./events-ws.ts";
import { createApp } from "./http.ts";
import { prepareHome } from "./layout.ts";
import { isIdle, nextWake, startRuntime, stopRuntime } from "./lifecycle.ts";
import { PiHost } from "./pi.ts";
import { OFFICIAL_SOURCE_URL, OfficialMarketCache } from "./plugin-sources.ts";
import { ensurePlaywrightCli } from "./playwright-cli.ts";
import type { LegacyModels } from "./settings.ts";
import { UsagePrices } from "./usage-prices.ts";
import { createRuntime, userContextFor, type CreateRuntimeOptions, type HobRuntime } from "./runtime.ts";
import { createUserContext, runInUserContext } from "./user-context.ts";
import { ensureUserToolsDirs } from "./user-tools.ts";

/** 用完多久没再来就停掉。 */
const IDLE_MS = 10 * 60_000;
/** 到点前多久加载好；到点后多久没事就停掉。 */
const WAKE_AHEAD_MS = 2 * 60_000;
const WAKE_LINGER_MS = 60_000;

export interface LoadedUser {
  id: string;
  runtime: HobRuntime;
  app: Hono;
  /** 认出是他以后，用这个 Cookie 把请求交给他自己的服务 */
  cookie: string;
  events: UpgradeEndpoint;
  desktop: UpgradeEndpoint;
}

interface Slot {
  user: Promise<LoadedUser>;
  /** 正在处理的请求和连着的连接 */
  leases: number;
  keepUntil: number;
  closing?: Promise<void>;
}

export interface UserPoolOptions {
  home: string;
  config: HobConfig;
  webDir: string;
  port: number;
  shutdownSignal: AbortSignal;
  /** 这个人还在、没停用 */
  active: (id: string) => Promise<boolean>;
  setWake: (id: string, at: Date | undefined) => Promise<void>;
  dueWakes: (before: Date) => Promise<string[]>;
  /** 测试注入假模型 */
  createPi?: (home: string) => PiHost;
  runtimeOptions?: Partial<CreateRuntimeOptions>;
  /** 主人的 config.json 里还没搬走的模型设置 */
  legacyModels?: LegacyModels;
  now?: () => number;
  /** 服务建好、还没开始做事时叫一次：放进共用模型 */
  prepare?: (id: string, runtime: HobRuntime) => Promise<void>;
}

export class UserPool {
  private readonly slots = new Map<string, Slot>();
  /** 模型的单价对谁都一样，不用每个人各下载一份 */
  private readonly prices: UsagePrices;
  /** 官方插件市场对谁都一样，整台服务器共用一份索引、图标和包 */
  private readonly officialMarket: OfficialMarketCache;
  private ownerProxy = () => ({ proxy: "", noProxy: "" });

  constructor(private readonly options: UserPoolOptions) {
    const { fetchImpl } = options.runtimeOptions ?? {};
    this.prices = new UsagePrices({ home: options.home, ...(fetchImpl ? { fetchImpl } : {}) });
    this.officialMarket = options.runtimeOptions?.officialMarket ?? new OfficialMarketCache(
      options.home,
      () => this.ownerProxy(),
      process.env.HOB_PLUGIN_OFFICIAL_URL || OFFICIAL_SOURCE_URL,
      {
        ...(options.runtimeOptions?.officialFallbackUrl ? { fallbackUrl: options.runtimeOptions.officialFallbackUrl } : {}),
        ...(options.runtimeOptions?.pluginFetchImpl ? { fetchImpl: options.runtimeOptions.pluginFetchImpl } : {}),
      },
    );
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /** 主人的数据就在 HOB_HOME，别人在 HOB_HOME/users/<id>。 */
  homeOf(id: string): string {
    return id === OWNER_ID ? this.options.home : join(this.options.home, "users", id);
  }

  loadedIds(): string[] {
    return [...this.slots.keys()];
  }

  /** 现在加载着的那份服务，没加载就没有；只看一眼，不会把他加载起来。 */
  async peek(id: string): Promise<HobRuntime | undefined> {
    const slot = this.slots.get(id);
    return slot?.closing ? undefined : (await slot?.user.catch(() => undefined))?.runtime;
  }

  /** 借用这个人的服务；用完要调 release，借着的时候不会被停掉。 */
  async acquire(id: string, keepMs = IDLE_MS): Promise<{ user: LoadedUser; release: () => void }> {
    let slot = this.slots.get(id);
    while (slot?.closing) {
      await slot.closing.catch(() => undefined);
      slot = this.slots.get(id);
    }
    if (!slot) {
      slot = { user: this.load(id), leases: 0, keepUntil: 0 };
      this.slots.set(id, slot);
    }
    const mine = slot;
    mine.leases += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      mine.leases -= 1;
      mine.keepUntil = Math.max(mine.keepUntil, this.now() + keepMs);
    };
    try {
      return { user: await mine.user, release };
    } catch (error) {
      if (this.slots.get(id) === mine) this.slots.delete(id);
      throw error;
    }
  }

  private async load(id: string): Promise<LoadedUser> {
    // 停用和删号的同时可能有请求刚认完人：这里再看一次，免得把删掉的目录又建出来
    if (!(await this.options.active(id))) throw new Error(`用户 ${id} 不存在或已停用`);
    const home = this.homeOf(id);
    const { config, webDir, port, shutdownSignal } = this.options;
    const publicUrl = config.multiUser!.url;
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const context = id === OWNER_ID ? createUserContext({ ...process.env }, { host: true }) : userContextFor(home);
    context.env!.HOB_WEBHOOK_BASE_URL = `${publicUrl}/u/${id}`;
    return runInUserContext(context, async () => {
      // 主人的在进程启动时就接上了（main.ts）。别处加载了这个人，这边再写也存不进去，停掉
      if (id !== OWNER_ID) await attachRemote(home, id, () => {
        console.error(`用户 ${id} 的数据已经被另一个 Hob 打开，这里停掉他的服务。`);
        void this.unload(id).catch((error) => console.error(`没能停掉用户 ${id}：`, error));
      });
      applyPendingRestore(home);
      prepareHome(home);
      ensureUserToolsDirs(home, process.env);
      ensurePlaywrightCli(engineDir(home));
      const runtime = createRuntime({
        ...this.options.runtimeOptions,
        prices: this.prices,
        officialMarket: this.officialMarket,
        home,
        config: {
          ...config,
          // 登录由账号那边管，这里不留密码
          passwordHash: "",
          cookieSecret: createHmac("sha256", config.cookieSecret).update(`user:${id}`).digest("hex"),
          apps: { ...config.apps, ...(config.apps.url ? { url: config.apps.url.replace("{user}", id) } : {}) },
        },
        ...(id === OWNER_ID && this.options.legacyModels ? { legacyModels: this.options.legacyModels } : {}),
        // 「从本机导入技能」读的是这台机器主人的目录，别人指到不存在的地方
        ...(id === OWNER_ID ? {} : { userHome: join(systemDir(home), "no-local-import") }),
        pi: this.options.createPi?.(home) ?? new PiHost({ home, engineDir: engineDir(home) }),
      });
      if (id === OWNER_ID) {
        this.ownerProxy = () => {
          const { proxy, noProxy } = runtime.settings.settings.general;
          return { proxy, noProxy };
        };
      }
      runtime.apps.hobPort = port;
      const open = new URL(publicUrl);
      runtime.apps.recordOrigin(new Request(publicUrl, { headers: { host: open.host, "x-forwarded-proto": open.protocol.slice(0, -1) } }));
      try {
        await this.options.prepare?.(id, runtime);
        await letOthersRun();
        await startRuntime(runtime);
        const app = createApp(runtime, { webDir, home, shutdownSignal });
        void runtime.apps.resume();
        await this.options.setWake(id, new Date(this.now()));
        // 接下来就是他自己的第一个请求，也要读不少
        await letOthersRun();
        return { id, runtime, app, cookie: issueCookie(runtime.config), events: createEventsUpgrade(runtime), desktop: createDesktopUpgrade(runtime) };
      } catch (error) {
        await stopRuntime(runtime, { recordInterrupted: false }).catch(() => undefined);
        throw error;
      }
    }).catch(async (error: unknown) => {
      // 还没建出服务就失败了：接上的数据库要断开，不然下次加载还当它开着
      if (id !== OWNER_ID) { await detachRemote(home).catch(() => undefined); closeDb(home); }
      throw error;
    });
  }

  /** 停掉这个人的服务。没做完的事按重启处理：下次加载时接上。 */
  async unload(id: string): Promise<void> {
    const slot = this.slots.get(id);
    if (!slot) return;
    slot.closing ??= (async () => {
      const user = await slot.user.catch(() => undefined);
      if (user) await runInUserContext(user.runtime.context, async () => {
        const wake = isIdle(user.runtime) ? nextWake(user.runtime) : new Date(this.now());
        user.events.close();
        user.desktop.close();
        await stopRuntime(user.runtime, { recordInterrupted: true });
        await this.options.setWake(id, wake);
      });
    })().finally(() => this.slots.delete(id));
    await slot.closing;
  }

  /** 每分钟一次：到点前把有事的人加载起来，把没人用也没事做的人停掉。主人一直在。 */
  async tick(): Promise<void> {
    const now = this.now();
    for (const id of await this.options.dueWakes(new Date(now + WAKE_AHEAD_MS))) {
      if (this.slots.has(id)) continue;
      await this.acquire(id, WAKE_AHEAD_MS + WAKE_LINGER_MS).then(({ release }) => release(), (error) => console.error(`没能加载用户 ${id}：`, error));
    }
    for (const [id, slot] of this.slots) {
      if (id === OWNER_ID || slot.closing || slot.leases || slot.keepUntil > now) continue;
      const user = await slot.user.catch(() => undefined);
      if (!user || slot.leases || !isIdle(user.runtime)) continue;
      const wake = runInUserContext(user.runtime.context, () => nextWake(user.runtime));
      if (wake && wake.getTime() <= now + WAKE_AHEAD_MS) continue;
      await this.unload(id).catch((error) => console.error(`没能停掉用户 ${id}：`, error));
    }
  }

  broadcast(event: HobEvent): void {
    for (const slot of this.slots.values()) void slot.user.then((user) => user.runtime.bus.emit(event), () => undefined);
  }

  async close(): Promise<void> {
    await Promise.all(this.loadedIds().map((id) => this.unload(id).catch((error) => console.error(`没能停掉用户 ${id}：`, error))));
    await this.officialMarket.close();
  }
}
