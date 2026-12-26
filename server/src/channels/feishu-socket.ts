// 飞书的长连接：事件从一条 WebSocket 推过来，不用公网地址。帧是 protobuf，字段照官方 SDK 的 pbbp2.Frame。
// 不用官方 SDK：它一加载就多占 60 MB 内存，WebSocket 也不走 Hob 设的代理。
import { t } from "../../../shared/i18n.ts";
import { PlatformError, request, unreachable } from "./net.ts";

export interface FeishuEvent {
  header: { event_type: string };
  event: any;
}

const bytesOf = (value: bigint): Buffer => {
  const out: number[] = [];
  for (; value > 127n; value >>= 7n) out.push(Number(value & 127n) | 128);
  return Buffer.from([...out, Number(value)]);
};
const field = (id: number, value: bigint | Uint8Array | string): Buffer => {
  if (typeof value === "bigint") return Buffer.concat([bytesOf(BigInt(id << 3)), bytesOf(value)]);
  const data = Buffer.from(value as Uint8Array);
  return Buffer.concat([bytesOf(BigInt((id << 3) | 2)), bytesOf(BigInt(data.length)), data]);
};
const header = (key: string, value: string) => field(5, Buffer.concat([field(1, key), field(2, value)]));

function fieldsOf(data: Buffer): [number, bigint | Buffer][] {
  const out: [number, bigint | Buffer][] = [];
  let at = 0;
  const number = () => {
    let value = 0n;
    for (let shift = 0n; ; shift += 7n) {
      const byte = data[at++];
      if (byte === undefined) throw new Error("飞书推来的帧不完整");
      value |= BigInt(byte & 127) << shift;
      if (byte < 128) return value;
    }
  };
  while (at < data.length) {
    const key = Number(number());
    if ((key & 7) === 0) out.push([key >> 3, number()]);
    else if ((key & 7) === 2) { const size = Number(number()); out.push([key >> 3, data.subarray(at, at += size)]); }
    else throw new Error(`飞书推来的帧读不懂（${key}）`);
  }
  return out;
}

/** 连一次，断了才返回。onEvent 的返回值要在 3 秒内给，会原样回给飞书。 */
export async function listen(options: { base: string; appId: string; secret: string; signal: AbortSignal; onOpen(): void; onEvent(event: FeishuEvent): Promise<unknown> }): Promise<void> {
  const { base, signal } = options;
  const reply = await (await request("飞书", `${base}/callback/ws/endpoint`, { method: "POST", signal, timeout: 15_000, headers: { "content-type": "application/json", locale: "zh" }, body: JSON.stringify({ AppID: options.appId, AppSecret: options.secret }) })).json() as { code: number; msg: string; data?: { URL: string; ClientConfig?: { PingInterval?: number } } };
  if (reply.code || !reply.data) throw new PlatformError(reply.code, reply.msg, t("无法建立飞书长连接：{reason}", { reason: reply.msg }));
  const { URL: url, ClientConfig } = reply.data, every = ClientConfig?.PingInterval || 120, service = BigInt(new URL(url).searchParams.get("service_id") ?? 0);
  const socket = new WebSocket(url), parts = new Map<string, Buffer[]>();
  socket.binaryType = "arraybuffer";
  let heard = Date.now(), beat: NodeJS.Timeout | undefined;

  const receive = async (frame: Buffer) => {
    const all = fieldsOf(frame), info: Record<string, string> = {};
    for (const [id, value] of all) if (id === 5) { const [[, key], [, text]] = fieldsOf(value as Buffer) as [[number, Buffer], [number, Buffer]]; info[key.toString()] = text.toString(); }
    if (info.type !== "event") return;
    let payload = (all.find(([id]) => id === 8)?.[1] ?? Buffer.alloc(0)) as Buffer;
    // 大的事件分成几帧
    if (Number(info.sum) > 1) {
      const got = parts.get(info.message_id!) ?? [];
      got[Number(info.seq)] = payload;
      parts.set(info.message_id!, got);
      if (got.filter(Boolean).length < Number(info.sum)) return;
      parts.delete(info.message_id!);
      payload = Buffer.concat(got);
    }
    const answer = { code: 200, data: undefined as string | undefined };
    try {
      const result = await options.onEvent(JSON.parse(payload.toString()));
      if (result) answer.data = Buffer.from(JSON.stringify(result)).toString("base64");
    } catch {
      answer.code = 500;
    }
    if (socket.readyState === WebSocket.OPEN) socket.send(Buffer.concat([...all.filter(([id]) => id !== 8).map(([id, value]) => field(id, value)), field(8, JSON.stringify(answer))]));
  };

  await new Promise<void>((done, fail) => {
    const close = () => socket.close();
    signal.addEventListener("abort", close, { once: true });
    socket.onopen = () => {
      options.onOpen();
      beat = setInterval(() => {
        // 对面一直没有回音：连接其实已经断了
        if (Date.now() - heard > every * 2500) return socket.close();
        socket.send(Buffer.concat([field(1, 0n), field(2, 0n), field(3, service), field(4, 0n), header("type", "ping")]));
      }, every * 1000);
    };
    socket.onmessage = ({ data }) => { heard = Date.now(); void receive(Buffer.from(data as ArrayBuffer)).catch(() => undefined); };
    socket.onerror = (event) => fail(new Error(unreachable(t("飞书"), (event as ErrorEvent).message || "WebSocket")));
    socket.onclose = () => { signal.removeEventListener("abort", close); done(); };
  }).finally(() => clearInterval(beat));
}
