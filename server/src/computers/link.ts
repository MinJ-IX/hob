// Hob 和用户电脑之间的一条连接，断了能接着传。下面是 WebSocket，上面跑 HTTP/2；换了 WebSocket，上面的命令感觉不到。
// 每段数据按先后算第几段，对方说收到之前留着；重连时两头各说自己收到第几段，没收到的重发。
// 消息第一个字节是类型：0 数据，1 我收到第几段了，2 刚连上时的招呼（是不是新开的、我收到第几段了）。
import { Duplex } from "node:stream";
import type { RawData, WebSocket } from "ws";

const DATA = 0, ACK = 1, GREET = 2;
const PIECE = 64 * 1024;
/** 对方没说收到的最多留这么多，满了就不再收上面的，命令的输出跟着停下 */
const MAX_UNSEEN = 8 * 1024 * 1024;
/** 每收到这么多说一声 */
const ACK_EVERY = 256 * 1024;
/** 一条消息最大多少字节，填给 ws 的 maxPayload */
export const MAX_MESSAGE = PIECE + 64;

/** 上面的事都结束了，不用等着重连 */
export const OVER = 1000;
/** 同一台电脑上另一个连接程序连上来了 */
export const REPLACED = 4001;

export interface Times { ping: number; silent: number; grace: number }
/** 20 秒问一次；45 秒没有动静算断；断了 5 分钟没有接上就结束 */
export const TIMES: Times = { ping: 20_000, silent: 45_000, grace: 5 * 60_000 };

const numbered = (type: number, count: number, extra = 0) => {
  const out = Buffer.alloc(8);
  out.writeUInt8(type, 0);
  out.writeUInt8(extra, 1);
  out.writeUIntBE(count, 2, 6);
  return out;
};

/** 连上后对方的第一句话；不是招呼就没有 */
export function greeting(data: RawData): { fresh: boolean; received: number } | undefined {
  const message = data as Buffer;
  return message.length === 8 && message[0] === GREET ? { fresh: message[1] === 1, received: message.readUIntBE(2, 6) } : undefined;
}

export class Link extends Duplex {
  private readonly times: Times;
  /** 对方还没说收到的；第一个是第 first 段 */
  private unseen: Buffer[] = [];
  private unseenBytes = 0;
  private first = 0;
  private received = 0;
  private sinceAck = 0;
  private ws?: WebSocket;
  /** 对方打过招呼、补发完了，可以直接发 */
  private open = false;
  private held?: (error?: Error | null) => void;
  private gone?: NodeJS.Timeout;
  private farewell: [number, string] = [OVER, ""];

  constructor(times = TIMES) {
    // 上面的 HTTP/2 自己管流量，这里只管搬
    super({ allowHalfOpen: false });
    this.times = times;
  }

  /** 接到一个刚连上的 WebSocket；原来那个不要了。fresh 告诉对方这是新开的一条。met 是已经读到的招呼。 */
  attach(ws: WebSocket, { fresh = false, met }: { fresh?: boolean; met?: { received: number } } = {}): void {
    const old = this.ws;
    this.ws = ws;
    this.open = false;
    clearTimeout(this.gone);
    old?.terminate();
    const dead = setTimeout(() => ws.terminate(), this.times.silent);
    const ping = setInterval(() => ws.ping(), this.times.ping);
    const alive = () => { dead.refresh(); };
    ws.on("ping", alive);
    ws.on("pong", alive);
    ws.on("error", () => {});
    ws.on("message", (data) => { alive(); if (this.ws === ws) this.receive(data as Buffer); });
    ws.on("close", (code) => {
      clearTimeout(dead);
      clearInterval(ping);
      if (this.ws !== ws) return;
      this.ws = undefined;
      this.open = false;
      if (code === OVER) this.destroy();
      else this.gone = setTimeout(() => this.destroy(), this.times.grace);
    });
    ws.send(numbered(GREET, this.received, fresh ? 1 : 0));
    this.sinceAck = 0;
    if (met) this.resend(met.received);
  }

  /** 不要了，告诉对方为什么 */
  leave(code: number, reason: string): void {
    this.farewell = [code, reason];
    this.destroy();
  }

  private receive(message: Buffer): void {
    if (this.destroyed) return;
    const type = message[0];
    if (type === DATA && this.open) {
      this.received += 1;
      this.push(message.subarray(1));
      this.sinceAck += message.length;
      if (this.sinceAck >= ACK_EVERY) { this.sinceAck = 0; this.ws?.send(numbered(ACK, this.received)); }
      return;
    }
    if (type === ACK && this.open && message.length === 8) { this.seen(message.readUIntBE(2, 6)); return; }
    const met = this.open ? undefined : greeting(message);
    if (met) this.resend(met.received); else this.destroy();
  }

  private resend(count: number): void {
    if (!this.seen(count)) return;
    this.open = true;
    for (const frame of this.unseen) this.ws!.send(frame);
  }

  /** 对方收到第 count 段了：前面的不用留 */
  private seen(count: number): boolean {
    const done = count - this.first;
    // 说的数对不上，接不下去
    if (done < 0 || done > this.unseen.length) { this.destroy(); return false; }
    for (const frame of this.unseen.splice(0, done)) this.unseenBytes -= frame.length;
    this.first = count;
    if (this.held && this.unseenBytes < MAX_UNSEEN) { const go = this.held; this.held = undefined; go(); }
    return true;
  }

  override _read(): void {}

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
    for (let at = 0; at < chunk.length; at += PIECE) {
      const frame = Buffer.concat([Buffer.of(DATA), chunk.subarray(at, at + PIECE)]);
      this.unseen.push(frame);
      this.unseenBytes += frame.length;
      if (this.open) this.ws!.send(frame);
    }
    if (this.unseenBytes < MAX_UNSEEN) done(); else this.held = done;
  }

  /** HTTP/2 一次写好几小块，合起来发 */
  override _writev(chunks: { chunk: Buffer; encoding: BufferEncoding }[], done: (error?: Error | null) => void): void {
    this._write(Buffer.concat(chunks.map((item) => item.chunk)), "utf8", done);
  }

  override _destroy(error: Error | null, done: (error?: Error | null) => void): void {
    clearTimeout(this.gone);
    const { ws, held } = this;
    this.ws = undefined;
    this.open = false;
    this.unseen = [];
    this.held = undefined;
    held?.(error ?? new Error("连接结束了"));
    // 原因最多 123 字节
    ws?.close(this.farewell[0], Buffer.from(this.farewell[1]).subarray(0, 120).toString().replace(/\uFFFD+$/, ""));
    done(error);
  }
}
