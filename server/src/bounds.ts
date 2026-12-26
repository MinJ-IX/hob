// 几个人共用一个进程：一段同步代码停不下来，或者一个人的内容把内存占满，所有人都跟着没反应。
// 处理外面来的内容（网页、订阅、别人填的正则、上传、各家接口的回应）时，从这里限时、限量。
import { totalmem } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { Script } from "node:vm";
import { HTTPException } from "hono/http-exception";
import { t } from "../../shared/i18n.ts";

const MB = 1024 * 1024;
const slot = globalThis as unknown as { hobTimed?: () => unknown };
const runSlot = new Script("hobTimed()");

/**
 * 限时跑一段同步代码，到点就断开并抛错，正则回溯也断得了。
 * 只给纯计算用：断在半路时，它已经改过的东西不会还原。
 */
export function timed<T>(ms: number, work: () => T): T {
  const outer = slot.hobTimed;
  slot.hobTimed = work;
  try {
    return runSlot.runInThisContext({ timeout: ms }) as T;
  } catch (error) {
    if ((error as { code?: string }).code !== "ERR_SCRIPT_EXECUTION_TIMEOUT") throw error;
    throw new Error(t("内容过于复杂，{seconds} 秒内未能处理完成，已中止。", { seconds: ms / 1000 }));
  } finally {
    slot.hobTimed = outer;
  }
}

/** 我们自己的一大步同步活（加载一个人的数据）做完歇一下，够别人排着的请求整个做完：一次请求要来回几趟，只让一趟不够。 */
export const letOthersRun = (): Promise<void> => sleep(30);

/** 回应的正文，只要前 max 字节，后面的不再收。 */
export async function readText(response: Response, max: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (response.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    chunks.push(chunk);
    if ((size += chunk.length) >= max) break;
  }
  return new TextDecoder().decode(Buffer.concat(chunks).subarray(0, max));
}

/**
 * 同时在收的内容，一个人的加起来最多 max，所有人的加起来最多 all（能用的内存的三分之一）。
 * 整个读进内存的地方很多，一处处限不过来，也挡不住同时来很多份。
 */
export const holding = { max: 256 * MB, all: Math.max(256 * MB, Math.min(process.constrainedMemory() || Infinity, totalmem()) / 3) };
/** 一份在这以内的不算进去：小的占不了多少，免得读了一半没人管的那些一直占着数 */
const FREE = MB / 4;
const held = new Map<string, number>();
let heldByAll = 0;

/** 边收边数：这一份超过 max，或者手上的加起来超过 holding，就断开。 */
export function metered(who: string, body: ReadableStream<Uint8Array>, max = Infinity): ReadableStream<Uint8Array> {
  let size = 0, counted = 0;
  const done = () => {
    const rest = (held.get(who) ?? 0) - counted;
    heldByAll -= counted;
    counted = 0;
    if (rest > 0) held.set(who, rest); else held.delete(who);
  };
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      size += chunk.byteLength;
      if (size > FREE) {
        counted += chunk.byteLength;
        heldByAll += chunk.byteLength;
        held.set(who, (held.get(who) ?? 0) + chunk.byteLength);
      }
      const tooBig = size > max || (held.get(who) ?? 0) > holding.max;
      if (!tooBig && (!counted || heldByAll <= holding.all)) return controller.enqueue(chunk);
      done();
      const error = tooBig ? t("内容过大，接收已中止。") : t("服务器正在接收的内容过多，请稍后再试。"), status = tooBig ? 413 : 503;
      // 读到一半才知道收不下，抛到最外面时由 Hono 回这一份，不然只剩一个没有原因的 500
      throw new HTTPException(status, { message: error, res: Response.json({ error, code: tooBig ? "too_large" : "busy" }, { status }) });
    },
    flush: done,
    // 读的人不要了、来的那头断了，都走这里；类型里还没有这一项
    cancel: done,
  } as Transformer<Uint8Array, Uint8Array>));
}
