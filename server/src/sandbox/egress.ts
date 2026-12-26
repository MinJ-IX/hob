// 沙箱上网的出口：一个普通的 HTTP 代理（CONNECT 和 http:// 转发），只连公网。
// 沙箱自己没有网卡，程序认 HTTP_PROXY 才上得了网；域名在这里解析，沙箱里不需要 DNS。
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import { connectPublic, PrivateAddressError } from "./public-address.ts";

/** 发垃圾邮件用的端口不通；其余端口照常（git over https、数据库、自定义端口的接口都会用到）。 */
const REFUSED_PORTS = new Set([25]);
const IDLE_MS = 10 * 60_000;
const HOP_HEADERS = new Set(["connection", "proxy-connection", "proxy-authorization", "keep-alive", "te", "trailer", "transfer-encoding", "upgrade"]);

const explain = (error: unknown) => error instanceof PrivateAddressError ? { status: 403, text: `Hob: ${error.message}` } : { status: 502, text: `Hob: ${error instanceof Error ? error.message : String(error)}` };

function open(host: string, port: number) {
  if (REFUSED_PORTS.has(port)) throw new PrivateAddressError(`${host}:${port}`);
  const socket = connectPublic(host, port);
  socket.setTimeout(IDLE_MS, () => socket.destroy());
  return socket;
}

function forwardHeaders(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !HOP_HEADERS.has(name)));
}

export function createEgressProxy(): Server {
  const server = createServer((req, res) => {
    const refuse = (status: number, text: string) => { if (res.headersSent) res.destroy(); else res.writeHead(status, { "content-type": "text/plain; charset=utf-8" }).end(text); };
    let url: URL;
    try { url = new URL(req.url ?? ""); } catch { refuse(400, "Hob: 这里是代理，要用完整的网址"); return; }
    if (url.protocol !== "http:") { refuse(400, "Hob: 只转发 http，https 用 CONNECT"); return; }
    try {
      const upstream = request({
        method: req.method, path: `${url.pathname}${url.search}`, headers: { ...forwardHeaders(req.headers), host: url.host },
        createConnection: () => open(url.hostname, Number(url.port) || 80),
      }, (reply) => { res.writeHead(reply.statusCode ?? 502, forwardHeaders(reply.headers)); reply.pipe(res); });
      upstream.on("error", (error) => { const { status, text } = explain(error); refuse(status, text); });
      res.on("close", () => upstream.destroy());
      req.pipe(upstream);
    } catch (error) { const { status, text } = explain(error); refuse(status, text); }
  });
  server.on("connect", (req, duplex: Duplex, head: Buffer) => {
    const client = duplex as Socket;
    client.on("error", () => client.destroy());
    const refuse = (error: unknown) => {
      const { status, text } = explain(error);
      client.end(`HTTP/1.1 ${status} ${status === 403 ? "Forbidden" : "Bad Gateway"}\r\ncontent-type: text/plain; charset=utf-8\r\nconnection: close\r\n\r\n${text}`);
    };
    try {
      const target = new URL(`https://${req.url}`); // 用 https 解析：:443 会被当默认端口省掉，:80 不会
      const upstream = open(target.hostname, Number(target.port) || 443);
      let connected = false;
      upstream.once("connect", () => {
        connected = true;
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        upstream.pipe(client).pipe(upstream);
      });
      upstream.on("error", (error) => { if (connected) client.destroy(); else refuse(error); });
      // 对面发完就关了，这边可能还没送完：送完再关，不然最后一段会丢
      upstream.on("close", () => { if (connected) client.destroySoon(); });
      client.on("close", () => upstream.destroy());
    } catch (error) { refuse(error); }
  });
  server.on("clientError", (_error, socket) => socket.destroy());
  return server;
}
