// 几个 Hob 进程共用的小数据：登录限速、登录状态的缓存。配了 HOB_REDIS_URL 就放 Redis，没配就放在本进程里，用起来一样。
// 这里的东西丢了只是重新计数、重新查一次，不放别处没有的数据。
import type { RedisClientType } from "@redis/client";
import { hostEnv } from "./user-context.ts";

/** 方法和 better-auth 的 secondaryStorage 一样，可以直接给它。时间都是秒。 */
export interface SharedKv {
  get(key: string): Promise<string | null>;
  getAndDelete(key: string): Promise<string | null>;
  set(key: string, value: string, ttl?: number): Promise<void>;
  delete(key: string): Promise<void>;
  /** 加一，返回加完是几；第一次加的时候开始计时，到点清零。 */
  increment(key: string, ttl: number): Promise<number>;
  close(): Promise<void>;
}

/** 本进程里最多记这么多条，满了先扔最早的。 */
const MAX_LOCAL = 50_000;

export function localKv(now: () => number = Date.now): SharedKv {
  const items = new Map<string, { value: string; until: number }>();
  const live = (key: string) => {
    const item = items.get(key);
    if (item && item.until <= now()) items.delete(key);
    return items.get(key);
  };
  const put = (key: string, value: string, until: number) => {
    items.set(key, { value, until });
    if (items.size <= MAX_LOCAL) return;
    for (const [old, item] of items) if (item.until <= now()) items.delete(old);
    if (items.size > MAX_LOCAL) items.delete(items.keys().next().value!);
  };
  return {
    get: async (key) => live(key)?.value ?? null,
    getAndDelete: async (key) => {
      const value = live(key)?.value ?? null;
      items.delete(key);
      return value;
    },
    set: async (key, value, ttl) => put(key, value, ttl ? now() + ttl * 1000 : Infinity),
    delete: async (key) => { items.delete(key); },
    increment: async (key, ttl) => {
      const item = live(key);
      const count = Number(item?.value ?? 0) + 1;
      put(key, String(count), item?.until ?? now() + ttl * 1000);
      return count;
    },
    close: async () => items.clear(),
  };
}

const PREFIX = "hob:";
/** 加一和定时间要一起做：中间断了，这个键就永远不过期。 */
const INCREMENT = "local n = redis.call('INCR', KEYS[1]) if n == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end return n";

async function redisKv(url: string): Promise<SharedKv> {
  const { createClient } = await import("@redis/client");
  const client = createClient({
    url,
    // 断线时马上报错，不让登录请求一直挂着等
    disableOfflineQueue: true,
    // 启动时连不上就报错退出；连上过以后断了，一直重连
    socket: { connectTimeout: 10_000, reconnectStrategy: (tries, cause) => (connected ? Math.min(200 * 2 ** tries, 10_000) : cause) },
  }) as RedisClientType;
  let connected = false;
  let down = false;
  client.on("error", (error: Error) => {
    if (connected && !down) console.error("Redis 连接断开，正在重连：", error.message);
    down = true;
  });
  client.on("ready", () => { down = false; });
  try {
    await client.connect();
    connected = true;
  } catch (error) {
    client.destroy();
    throw new Error(`无法连接 Redis（HOB_REDIS_URL）：${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  return {
    get: (key) => client.get(PREFIX + key),
    getAndDelete: (key) => client.getDel(PREFIX + key),
    set: async (key, value, ttl) => { await client.set(PREFIX + key, value, ttl ? { expiration: { type: "EX", value: Math.ceil(ttl) } } : {}); },
    delete: async (key) => { await client.del(PREFIX + key); },
    increment: async (key, ttl) => Number(await client.eval(INCREMENT, { keys: [PREFIX + key], arguments: [String(Math.ceil(ttl))] })),
    close: () => client.close(),
  };
}

export async function openKv(url = hostEnv.HOB_REDIS_URL?.trim()): Promise<SharedKv> {
  return url ? await redisKv(url) : localKv();
}
