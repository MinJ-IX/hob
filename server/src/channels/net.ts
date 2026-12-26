// 内置平台连自己服务器时共用的：断了再发、断了再连。
import { setTimeout as sleep } from "node:timers/promises";
import { t } from "../../../shared/i18n.ts";
import { staff } from "../../../shared/service.ts";
import { currentUserContext } from "../user-context.ts";

/**
 * 平台明说了为什么不行，再试也一样；网络断了不算。
 * later：不是这条有问题，是平台现在不收（有的只让机器人回话，条数也有限）。Hob 停下来，等用户下次开口再发。
 */
export class PlatformError extends Error {
  constructor(readonly code: number, readonly reason: string, message: string, readonly later = false) {
    super(message);
  }
}

/** 回应的内容，一段一段地读：文件可能很大，不整个放进内存 */
export const bodyOf = (response: Response): AsyncIterable<Uint8Array> => (response.body ?? []) as unknown as AsyncIterable<Uint8Array>;

/** 连不上的原因和怎么办。代理是机器主人的设置，普通用户填不了，他的请求也不走。 */
export const unreachable = (name: string, reason: string): string => currentUserContext().guestHome
  ? t("无法连接到 {name}（{reason}）。请联系{admin}检查服务器的网络。", { name, reason, admin: staff() })
  : t("无法连接到 {name}（{reason}）。请检查 Hob 所在机器的网络；需要代理时，请在「设置 → 通用设置」中填写。", { name, reason });

/** 连接还没建起来就失败的：对方肯定没收到 */
const NEVER_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

/**
 * 连不上再来两次。发出去以后才断的，对方可能已经收到了：只有再来一遍也不要紧的（查询、取文件、改成同一个样子）写 repeat 才自动重来，
 * 发消息这类不写，免得用户看到两条一样的。
 */
export async function request(name: string, url: string, { signal, timeout = 60_000, repeat, ...init }: RequestInit & { timeout?: number; repeat?: boolean } = {}): Promise<Response> {
  for (let tries = 0; ; tries += 1) {
    try {
      return await fetch(url, { ...init, signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(timeout)]) });
    } catch (error) {
      const cause = (error as Error).cause as NodeJS.ErrnoException | undefined;
      if (signal?.aborted || tries >= 2 || !(repeat || NEVER_SENT.has(cause?.code ?? ""))) throw new Error(unreachable(name, cause?.message || (error as Error).message));
      await sleep(500 * (tries + 1), undefined, { signal: signal ?? undefined });
    }
  }
}

/**
 * 一直连着，直到 signal 停。run 是一次连接：连好了叫一声 alive，断了就返回或抛错，隔一会儿再来，越隔越久。
 * 偶尔断一下很平常，不算出错；连着两次不行，或者平台说了原因，才 report。连好了 report 不带参数。
 */
export async function stayConnected(signal: AbortSignal, run: (alive: () => void) => Promise<void>, report: (error?: Error) => void): Promise<void> {
  for (let wait = 1000, slips = 1, up = false; !signal.aborted;) {
    try {
      await run(() => {
        [wait, slips] = [1000, 0];
        if (!up) report();
        up = true;
      });
    } catch (error) {
      if (signal.aborted) return;
      slips += 1;
      if (slips > 1 || error instanceof PlatformError) {
        up = false;
        report(error as Error);
      }
    }
    await sleep(wait, undefined, { signal }).catch(() => undefined);
    wait = Math.min(wait * 2, 60_000);
  }
}
