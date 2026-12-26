import { isIP } from "node:net";
import { bodyLimit } from "hono/body-limit";
import { t } from "../../../shared/i18n.ts";
import { isPrivateOrLocalHost } from "../deepseek-search.ts";

/** 没登录就能发的那几条用：先整个收下来再看，一个很大的请求就能把内存占满。 */
export const smallBody = bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: t("内容过大，未接收。"), code: "too_large" }, 413) });

/** 按一个键（邮箱、客户端地址）数最近错了几次；到上限就要等。只在内存里，重启清零。 */
export class AttemptLimit {
  private readonly misses = new Map<string, number[]>();

  constructor(private readonly options: { max: number; windowMs: number; now?: () => number }) {}

  private recent(key: string): number[] {
    const now = (this.options.now ?? Date.now)();
    const list = (this.misses.get(key) ?? []).filter((at) => now - at < this.options.windowMs);
    if (list.length) this.misses.set(key, list);
    else this.misses.delete(key);
    return list;
  }

  /** 还要等几秒；0 是现在就能试。 */
  wait(key: string): number {
    const list = this.recent(key);
    if (list.length < this.options.max) return 0;
    return Math.max(1, Math.ceil((list[list.length - this.options.max]! + this.options.windowMs - (this.options.now ?? Date.now)()) / 1000));
  }

  miss(key: string): void {
    const list = this.recent(key);
    list.push((this.options.now ?? Date.now)());
    this.misses.set(key, list);
    // 有人拿一堆随便写的邮箱来试：满了先扔最早的，不让它一直长
    if (this.misses.size > 10_000) this.misses.delete(this.misses.keys().next().value!);
  }

  clear(key: string): void {
    this.misses.delete(key);
  }
}

/**
 * 限速用的客户端地址。连过来的是公网地址就是它本人，自己写的 X-Forwarded-For 不算数；
 * 连过来的是本机或内网（前面有反代），取反代写上的最后一个公网地址。
 * ponytail: 前面还有一层 CDN 时取到的是 CDN 的地址，真有这种部署再加「认哪个头」的配置。
 */
export function clientAddress(headers: Headers, remote: string | undefined): string {
  const peer = remote ?? "";
  if (peer && !isPrivateOrLocalHost(peer)) return peer;
  const chain = (headers.get("x-forwarded-for") ?? "").split(",").map((item) => item.trim()).filter((item) => isIP(item));
  return chain.findLast((item) => !isPrivateOrLocalHost(item)) ?? chain.at(-1) ?? peer;
}
