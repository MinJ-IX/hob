// 给云桌面答域名的 DNS，两种时候开：
// 域名会解析成假地址的网络（public-address.ts 的 FAKE_DNS）：桌面的网络规则按地址判断，拿到真地址才看得出连的是公网还是内网；
// 桌面跑在 gVisor 这类运行时上：Docker 自带的 127.0.0.11 在里面用不了。
import { createSocket, type Socket } from "node:dgram";
import { resolve4 } from "node:dns/promises";
import { once } from "node:events";
import { FAKE_DNS, realAddresses } from "./public-address.ts";

/** 桌面里的程序可以一直问，而这个进程管着所有人的容器：同时只问这么多个，再多的不理 */
const MOST = 200;
const A = 1, NAME_ERROR = 3, SERVER_FAILURE = 2;

/** 答一个查询；看不懂的不答。只有 IPv4 的地址有内容，别的类型答「没有」，程序会改问 IPv4 的。 */
export async function answerDns(query: Buffer): Promise<Buffer | undefined> {
  const labels: string[] = [];
  let at = 12;
  for (let size = query[at]; size; size = query[at]) {
    if (size > 63) return undefined;
    labels.push(query.toString("latin1", at + 1, at + 1 + size));
    at += 1 + size;
  }
  const end = at + 5;
  // 头 12 个字节、一个问题、不是别人的回答
  if (query.length < end || !labels.length || query.readUInt16BE(4) !== 1 || query[2]! & 0x80) return undefined;
  let code = 0, found: string[] = [];
  if (query.readUInt16BE(at + 1) === A) {
    try {
      const name = labels.join(".");
      // 没有假地址时不用 dns.lookup：它和读写文件挤同一个线程池，一个桌面问一堆很慢的名字会拖住所有人
      found = (FAKE_DNS ? (await realAddresses(name, { family: 4 })).map(({ address }) => address) : await resolve4(name)).slice(0, 16);
    } catch (error) {
      const why = (error as NodeJS.ErrnoException).code;
      code = why === "ENODATA" ? 0 : why === "ENOTFOUND" ? NAME_ERROR : SERVER_FAILURE;
    }
  }
  const head = Buffer.alloc(12);
  query.copy(head, 0, 0, 2);
  head.writeUInt16BE(0x8180 | code, 2);
  head.writeUInt16BE(1, 4);
  head.writeUInt16BE(found.length, 6);
  // 名字指回问题里的那个；类型 A、互联网、记 60 秒、4 个字节的地址
  return Buffer.concat([head, query.subarray(12, end), ...found.map((address) => Buffer.from([0xc0, 12, 0, A, 0, 1, 0, 0, 0, 60, 0, 4, ...address.split(".").map(Number)]))]);
}

export async function serveDesktopDns(port: number): Promise<Socket> {
  const socket = createSocket("udp4");
  let asking = 0;
  socket.on("message", (query, from) => {
    if (asking >= MOST) return;
    asking += 1;
    void answerDns(query).then((reply) => { if (reply) socket.send(reply, from.port, from.address, () => {}); }, () => {}).finally(() => { asking -= 1; });
  });
  socket.bind(port);
  await once(socket, "listening");
  socket.on("error", (error) => console.error("给云桌面答域名时出错", error));
  return socket;
}
