// 每块配了出口代理的云桌面屏，在 desktopd 进程里起一个只听 127.0.0.1 随机端口的
// 「本地代理桥」。浏览器和桌面程序只看得到无认证的 http://127.0.0.1:<端口>，真正的
// 上游代理（http/https/socks5，可能带账密）由 desktopd 在内存里连：
//   - Chrome 的 --proxy-server 不支持内联 user:pass@，撞上 407 会弹原生认证框，卡住无人值守；
//   - Chromium 网络栈没实现 RFC 1929 的 SOCKS5 用户名/密码认证；
//   - 凭据放进命令行，容器里 /proc/<pid>/cmdline 就能读到。
// 桥把这三条都挡掉：本地侧无认证，上游认证在进程内存里做，凭据不落盘、不进日志。
// 只用 node:net / node:tls / node:url，不引第三方依赖。
import net from "node:net";
import tls from "node:tls";
import { X509Certificate } from "node:crypto";
import { URL } from "node:url";

const LOOPBACK = "127.0.0.1";
// socks5h 只是「域名交给上游解析」的写法，桥对 SOCKS5 一律这么做，所以归一成 socks5。
const PROTOCOLS = new Map([
  ["http:", "http"],
  ["https:", "https"],
  ["socks5:", "socks5"],
  ["socks5h:", "socks5"],
]);
const DEFAULT_PORTS = { http: 80, https: 443, socks5: 1080 };
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_HEAD_BYTES = 64 * 1024;
// 协议阶段（读请求头 / 握手）在缓冲里允许的字节上限，超了就当对端在灌数据
const MAX_PROTOCOL_BYTES = 1024 * 1024;
const REDACTED = "[已隐藏]";
// 逐跳头不往上游转：Connection 系列由桥自己管，Proxy-* 由桥按上游配置注入。
const HOP_BY_HOP = new Set(["connection", "proxy-connection", "keep-alive", "te", "trailer", "upgrade", "proxy-authenticate", "proxy-authorization"]);
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
// URL 里的 ? 和 # 一律不许：末尾空着的 "?" 让 URL.search 是空串，光看 search 挡不住
const FORBIDDEN_IN_URL = /[\s;,#?]|[\x00-\x1f\x7f]/;

/** 桥的报错：code 给调用方分支用，message 已脱敏，可直接进日志或回给界面。 */
export class ProxyBridgeError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ProxyBridgeError";
    this.code = code;
  }
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function tryDecode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * 校验并拆开一个上游代理地址。
 * 只收 http / https / socks5 / socks5h；host 非空、端口 1..65535（没写端口按协议默认）；
 * 不许带路径、查询串、空白、控制字符、分号和逗号；用户名密码按 percent-encoding 解码。
 * 返回里带 info：只有 protocol/host/port/hasAuth，是给界面和日志看的脱敏结构。
 */
export function parseProxyUrl(raw) {
  const fail = (detail) => {
    throw new ProxyBridgeError("invalid_proxy_url", `代理地址不合法：${detail}`);
  };
  const value = String(raw ?? "").trim();
  if (!value) fail("是空的");
  if (FORBIDDEN_IN_URL.test(value)) fail("里有空白、控制字符、分号、逗号、? 或 #");
  let url;
  try {
    url = new URL(value);
  } catch {
    fail("解析不了（要形如 socks5://user:pass@host:1080）");
  }
  const protocol = PROTOCOLS.get(url.protocol);
  if (!protocol) fail(`协议只支持 http、https、socks5、socks5h，收到 ${url.protocol}`);
  if (url.search || url.hash) fail("不许带查询串或片段");
  if (url.pathname && url.pathname !== "/") fail("不许带路径");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!host || /[\s/@?]/.test(host)) fail("host 不合法");
  let port = url.port ? Number(url.port) : DEFAULT_PORTS[protocol];
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`端口要在 1..65535，收到 ${url.port || "(空)"}`);
  let username = "";
  let password = "";
  try {
    username = url.username ? decodeURIComponent(url.username) : "";
    password = url.password ? decodeURIComponent(url.password) : "";
  } catch {
    fail("用户名或密码的 percent-encoding 解不开");
  }
  return {
    protocol,
    host,
    port,
    username,
    password,
    hasAuth: Boolean(username || password),
    // 不含凭据，打日志安全
    upstream: `${protocol}://${host}:${port}`,
    info: { protocol, host, port, hasAuth: Boolean(username || password) },
  };
}

// 把「要擦掉的东西」摊成一组字面：原样、percent-encoding、解码后，以及 Basic 认证用到的
// base64("user:pass") 和整条含密 URL。错误文本里出现哪种都擦得掉。
function secretForms(input) {
  const found = new Set();
  const add = (value) => {
    const text = String(value ?? "");
    if (!text) return;
    found.add(text);
    const encoded = encodeURIComponent(text);
    if (encoded !== text) found.add(encoded);
    const decoded = tryDecode(text);
    if (decoded !== text) found.add(decoded);
  };
  const walk = (value) => {
    if (value == null) return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (typeof value === "string") {
      add(value);
      return;
    }
    if (typeof value !== "object") return;
    for (const key of ["url", "proxyUrl", "href"]) add(value[key]);
    const username = String(value.username ?? "");
    const password = String(value.password ?? "");
    add(username);
    add(password);
    if (username || password) add(Buffer.from(`${username}:${password}`, "utf8").toString("base64"));
    // 整条含密 URL 不当一个字面来擦：那样连 host:port 一起擦掉了，排查时看不到连的是哪儿。
    // 用户名和密码各自整段擦干净就够了，URL 里的 host:port 留着。
  };
  walk(input);
  return [...found];
}

/** 把文本里的代理凭据（含 URL 编码与 Basic base64 形式）换成占位符，用于日志和报错。 */
export function redactProxySecrets(text, secrets) {
  // 所有字面按长度降序排进同一个正则、一遍扫完：同一处文字里最长的先中。
  // 一个一个替换的话，用户名 "user" 是密码 "user12345" 的前缀时，
  // 先擦短的会把密码的尾巴 "12345" 留在日志里。
  const forms = secretForms(secrets)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .map((form) => {
      // 两三个字符的字面（用户名 "12"、密码 "a" 这种）不加边界会擦进不相干的数字和单词里，
      // 只在前后都不是字母数字时才认它。
      const guard = form.length <= 3 ? "(?<![0-9A-Za-z])" : "";
      const guardEnd = form.length <= 3 ? "(?![0-9A-Za-z])" : "";
      return `${guard}${escapeRegExp(form)}${guardEnd}`;
    });
  if (!forms.length) return String(text ?? "");
  return String(text ?? "").replace(new RegExp(forms.join("|"), "gi"), REDACTED);
}

// 一条 socket 上按协议逐段读：read(n) 读定长，readUntil(regexp) 读到分隔符。
// 隧道接管前要把剩下的字节交回调用方，所以留 peek/take。
function socketReader(socket) {
  let buffer = Buffer.alloc(0);
  let failure = null;
  let rest = null;
  const waiters = [];
  const settle = (waiter, result) => {
    const index = waiters.indexOf(waiter);
    if (index >= 0) waiters.splice(index, 1);
    if (waiter.timer) clearTimeout(waiter.timer);
    if (result.error) waiter.reject(result.error);
    else waiter.resolve(result.value);
  };
  const flush = () => {
    for (const waiter of [...waiters]) {
      const result = waiter.take(buffer);
      if (result) settle(waiter, result);
    }
  };
  const fail = (error) => {
    failure = failure ?? error;
    for (const waiter of [...waiters]) settle(waiter, { error });
  };
  // 协议阶段结束后（rest 设上了）字节直接给回调，不再堆在缓冲里：隧道会一直跑
  socket.on("data", (chunk) => {
    if (rest) {
      if (buffer.length) {
        const held = buffer;
        buffer = Buffer.alloc(0);
        rest(held);
      }
      rest(chunk);
      return;
    }
    buffer = Buffer.concat([buffer, chunk]);
    // 协议阶段等的是几十字节的头，堆到兆级说明对端在灌数据：直接判失败，别把内存吃光
    if (buffer.length > MAX_PROTOCOL_BYTES) {
      fail(new ProxyBridgeError("bad_request", "代理请求头太大，等不到完整的一行"));
      return;
    }
    flush();
  });
  socket.on("error", fail);
  socket.on("close", () => fail(new Error("连接被对端关闭")));
  const add = (take, timeoutMs) =>
    new Promise((resolve, reject) => {
      if (failure) {
        reject(failure);
        return;
      }
      const waiter = {
        take,
        resolve,
        reject,
        timer: timeoutMs > 0 ? setTimeout(() => settle(waiter, { error: new Error("上游代理响应超时") }), timeoutMs) : null,
      };
      const immediate = take(buffer);
      if (immediate) {
        settle(waiter, immediate);
        return;
      }
      waiters.push(waiter);
    });
  return {
    // 协议阶段读完了：之后的字节交给 sink（通常是透传的另一端），不再进缓冲
    setRest: (sink) => {
      rest = typeof sink === "function" ? sink : () => {};
    },
    take: () => {
      const out = buffer;
      buffer = Buffer.alloc(0);
      return out;
    },
    read: (size, timeoutMs = 0) =>
      add((buf) => {
        if (buf.length < size) return null;
        buffer = buf.subarray(size); // 读过的字节不再留在缓冲里，detach 才能只拿到剩下的
        return { value: buf.subarray(0, size) };
      }, timeoutMs),
    readUntil: (regexp, timeoutMs = 0) =>
      add((buf) => {
        const match = regexp.exec(buf.toString("latin1"));
        if (!match) return null;
        buffer = buf.subarray(match.index + match[0].length);
        return { value: { text: buf.toString("latin1").slice(0, match.index), match, rest: buffer } };
      }, timeoutMs),
  };
}

// 协议字节读完了，这条 socket 接下来要双向透传：把剩下的字节交回给调用方补写，
// 之后的字节由 reader 直接转给 sink（不再进缓冲，长连接才不会把内存吃光）。
// 这里只 pause：pipe() 自己会 resume。
function detach(reader, socket, sink) {
  const leftover = reader.take();
  socket.pause();
  reader.setRest(sink);
  return leftover;
}

function parseHead(text) {
  const lines = String(text).split(/\r?\n/);
  const [requestLine, ...headerLines] = lines;
  const parts = String(requestLine).trim().split(/\s+/);
  if (parts.length !== 3 || !/^[A-Za-z]{3,10}$/.test(parts[0]) || !/^HTTP\/1\.[01]$/i.test(parts[2])) return null;
  const headers = [];
  for (const line of headerLines) {
    if (!line) continue;
    const at = line.indexOf(":");
    if (at <= 0) continue;
    headers.push({ name: line.slice(0, at).trim().toLowerCase(), value: line.slice(at + 1).trim() });
  }
  return { method: parts[0].toUpperCase(), target: parts[1], version: parts[2], headers };
}

function getHeader(headers, name) {
  return headers.find((h) => h.name === name)?.value ?? "";
}

function setHeader(headers, name, value) {
  const kept = headers.filter((h) => h.name !== name);
  kept.push({ name, value });
  return kept;
}

function removeHeaders(headers, names) {
  return headers.filter((h) => !names.has(h.name));
}

function serializeHead(headers) {
  return headers.map((h) => `${h.name}: ${h.value}`).join("\r\n");
}

function reply(socket, status, phrase) {
  socket.write(`HTTP/1.1 ${status} ${phrase}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`, () => socket.end());
}

function isIpv4(host) {
  const m = IPV4_RE.exec(host);
  return Boolean(m) && m.slice(1).every((part) => Number(part) <= 255);
}

function isIpv6(host) {
  if (!host.includes(":")) return false;
  const head = host.split("%")[0];
  const groups = head.split(":");
  return groups.length >= 3 && groups.every((g) => g === "" || /^[0-9a-f]{1,4}$/i.test(g));
}

// CONNECT 的 host:port，兼容 [::1]:443 这种 IPv6 字面量
function parseConnectTarget(target) {
  const text = String(target ?? "").trim();
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(text);
  if (bracketed) return { host: bracketed[1], port: Number(bracketed[2] ?? 0) };
  const at = text.lastIndexOf(":");
  if (at <= 0) return { host: text, port: 0 };
  return { host: text.slice(0, at), port: Number(text.slice(at + 1)) };
}

// IPv6 字面量转 16 字节（ATYP 0x04 要用）。 "::" 压缩段按 0 补齐，内嵌 IPv4 也认。
function ipv6ToBytes(host) {
  const text = host.split("%")[0];
  const halves = text.split("::");
  let groups;
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves[1] ? halves[1].split(":") : [];
    groups = [...left, ...new Array(8 - left.length - right.length).fill("0"), ...right];
  } else {
    groups = text.split(":");
  }
  if (groups.length !== 8) throw new ProxyBridgeError("invalid_proxy_url", `IPv6 地址 ${host} 写不全`);
  const bytes = [];
  for (const group of groups) {
    if (group.includes(".")) {
      const octets = group.split(".").map(Number);
      if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) throw new ProxyBridgeError("invalid_proxy_url", `IPv6 地址 ${host} 里内嵌的 IPv4 不对`);
      bytes.push(...octets);
      continue;
    }
    const value = Number.parseInt(group || "0", 16);
    if (!Number.isFinite(value) || value < 0 || value > 0xffff) throw new ProxyBridgeError("invalid_proxy_url", `IPv6 地址 ${host} 里有非法段`);
    bytes.push((value >> 8) & 0xff, value & 0xff);
  }
  return Buffer.from(bytes);
}

// RFC 1928 握手 + RFC 1929 用户名/密码认证，返回 { socket, reader }：socket 已连到 target，
// reader 留着给调用方读后面的 HTTP 响应（SOCKS5 上游跑的是裸 TCP）。
// 目标地址对非 IP 字面量一律发 ATYP=0x03 域名，由上游代理远程解析：桌面容器本地不查 DNS。
async function socks5Tunnel(socket, target, credentials, timeoutMs) {
  const { host, port } = target;
  const wantsAuth = Boolean(credentials.username || credentials.password);
  const reader = socketReader(socket);
  const methods = wantsAuth ? [0x02, 0x00] : [0x00];
  socket.write(Buffer.from([0x05, methods.length, ...methods]));
  const hello = await reader.read(2, timeoutMs);
  if (hello[0] !== 0x05) throw new ProxyBridgeError("upstream_handshake_failed", `上游 SOCKS5 代理版本不对（收到 0x${hello[0].toString(16)}）`);
  if (hello[1] === 0xff) throw new ProxyBridgeError("upstream_auth_failed", "上游 SOCKS5 代理不接受任何认证方式（这里只支持无认证和用户名/密码）");
  if (hello[1] === 0x02) {
    if (!wantsAuth) throw new ProxyBridgeError("upstream_auth_failed", "上游 SOCKS5 代理要用户名/密码认证，但没给凭据");
    const user = Buffer.from(credentials.username, "utf8");
    const pass = Buffer.from(credentials.password, "utf8");
    // RFC 1929 的长度字段只有 1 字节：超了会被上游截断成另一个密码，不如先挡住
    if (user.length > 255 || pass.length > 255) throw new ProxyBridgeError("invalid_proxy_url", "上游 SOCKS5 代理的用户名或密码超过 255 字节");
    socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
    const verdict = await reader.read(2, timeoutMs);
    if (verdict[0] !== 0x01) throw new ProxyBridgeError("upstream_handshake_failed", "上游 SOCKS5 代理的认证回复版本不对");
    if (verdict[1] !== 0x00) throw new ProxyBridgeError("upstream_auth_failed", `上游 SOCKS5 代理拒绝了用户名/密码认证（status 0x${verdict[1].toString(16)}）`);
  } else if (hello[1] !== 0x00) {
    throw new ProxyBridgeError("upstream_handshake_failed", `上游 SOCKS5 代理选了这里不支持的认证方式（0x${hello[1].toString(16)}）`);
  }
  let address;
  if (isIpv4(host)) {
    address = Buffer.concat([Buffer.from([0x01]), Buffer.from(host.split(".").map(Number))]);
  } else if (isIpv6(host)) {
    address = Buffer.concat([Buffer.from([0x04]), ipv6ToBytes(host)]);
  } else {
    const bytes = Buffer.byteLength(host);
    if (bytes > 255) throw new ProxyBridgeError("invalid_proxy_url", `目标域名超过 255 字节：${host}`);
    address = Buffer.concat([Buffer.from([0x03, bytes]), Buffer.from(host, "utf8")]);
  }
  socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), address, Buffer.from([port >> 8, port & 0xff])]));
  const head = await reader.read(4, timeoutMs);
  if (head[0] !== 0x05) throw new ProxyBridgeError("upstream_handshake_failed", "上游 SOCKS5 代理的应答版本不对");
  if (head[1] !== 0x00) throw new ProxyBridgeError("upstream_connect_failed", `上游 SOCKS5 代理拒绝建立到 ${host}:${port} 的隧道（rep 0x${head[1].toString(16)}）`);
  // 域名地址先读到的那 1 字节就是长度本身，别再 +1：多读 1 字节会把后面的响应头切错
  const tail = head[3] === 0x01 ? 4 : head[3] === 0x04 ? 16 : head[3] === 0x03 ? (await reader.read(1, timeoutMs))[0] : -1;
  if (tail < 0) throw new ProxyBridgeError("upstream_handshake_failed", `上游 SOCKS5 代理应答里地址类型不对（0x${head[3].toString(16)}）`);
  // 应答里绑定地址后面还有 2 字节绑定端口，得一起吃掉：留着会混进后面的 HTTP 响应头里
  await reader.read(tail + 2, timeoutMs);
  return { socket, reader };
}

// 连上游代理：https 上游走 TLS（可选 options.tls 覆盖，测试里用来传自签 CA）
function connectUpstream(state, inFlight) {
  return new Promise((resolve, reject) => {
    const secure = state.protocol === "https";
    // servername 只给域名：IP 字面量（IPv4、IPv6 都一样）走证书里的 IP SAN，
    // 传进去会触发 DEP0123，校验也对不上；%zone 也不进证书比对
    const host = state.host.split("%")[0];
    const literalIp = net.isIP(host) !== 0;
    const options = { host: state.host, port: state.port, servername: literalIp ? undefined : state.host, ...state.tlsOptions };
    // 调用方给了自己的校验逻辑就用它的；没给就补上 IPv6 IP SAN 的比对
    if (!options.checkServerIdentity) options.checkServerIdentity = (h, cert) => checkIdentity(host, cert);
    const socket = secure ? tls.connect(options) : net.connect({ host: state.host, port: state.port });
    // 握手还没结束就可能被 close() 或客户端取消收掉：先登记，让调用方能找到它
    state.track?.(socket);
    inFlight?.add(socket);
    let timer = null;
    let settled = false;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      socket.off("error", onError);
      socket.off(secure ? "secureConnect" : "connect", onOpen);
      socket.off("close", onClosed);
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(error);
    };
    const onError = (error) => fail(new ProxyBridgeError("upstream_connect_failed", `连不上上游代理 ${state.upstream}（${error.code || error.message}）`));
    // close() 或客户端取消收掉在飞的连接时只触发 close、不触发 error：不接住的话，
    // 这个 Promise 和定时器要悬到超时才结束，close() 很久之后还会误报一次超时
    const onClosed = () => fail(new ProxyBridgeError("upstream_connect_failed", `连接上游代理 ${state.upstream} 时连接被关掉`));
    const onOpen = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    };
    timer = setTimeout(() => fail(new ProxyBridgeError("upstream_connect_failed", `连接上游代理 ${state.upstream} 超时`)), state.timeoutMs);
    socket.once("error", onError);
    socket.once(secure ? "secureConnect" : "connect", onOpen);
    socket.once("close", onClosed);
  });
}

// Node 22 在 IPv6 字面量上比对证书里的 IP SAN 会对不上：握手回调里拿到的证书是旧式对象，
// 只有小写的 subjectaltname，直接交给 tls.checkServerIdentity 会说地址不在证书里
// （::1 和证书里的 0:0:0:0:0:0:0:1 被当成两个地址）。这里把证书还原成 X509Certificate、
// 按 16 字节比 IP SAN，压缩写法和展开写法都能对上；对不上时仍旧走 Node 自己的比对，
// 校验强度不降。
function checkIdentity(host, cert) {
  if (net.isIP(host) === 6) {
    let want = null;
    try {
      want = ipv6ToBytes(host);
    } catch {
      want = null;
    }
    // 只为了读 SAN 才重建证书；交给 Node 自己比对时仍旧用它给的原对象
    const x509 = cert instanceof X509Certificate ? cert : new X509Certificate(cert.raw);
    const listed = [...String(x509.subjectAltName ?? "").matchAll(/IP Address:\s*([^,]+)/gi)]
      .map((item) => {
        try {
          return ipv6ToBytes(item[1].trim());
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    if (want && listed.some((bytes) => bytes.equals(want))) return undefined;
  }
  return tls.checkServerIdentity(host, cert);
}

// 上游是 http/https 代理时，CONNECT 转发过去，等它回 2xx 再算隧道建成；返回 { socket, reader }
async function httpProxyTunnel(socket, target, state) {
  const reader = socketReader(socket);
  const auth = state.authHeader ? `${state.authHeader}\r\n` : "";
  socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth}\r\n`);
  const { text } = await reader.readUntil(/\r?\n\r?\n/, state.timeoutMs);
  const status = Number(/^HTTP\/1\.[01]\s+(\d{3})/.exec(text)?.[1] ?? 0);
  if (status === 407) throw new ProxyBridgeError("upstream_auth_failed", `上游代理拒绝了凭据（407）：${state.upstream}`);
  if (status < 200 || status > 299) throw new ProxyBridgeError("upstream_connect_failed", `上游代理没有为 ${target} 建隧道（HTTP ${status}）：${state.upstream}`);
  return { socket, reader };
}

// CONNECT 行的目标：IPv6 字面量必须带方括号，写成 2001:db8::1:443 上游分不清地址和端口
function connectTarget({ host, port }) {
  return net.isIP(host.split("%")[0]) === 6 ? `[${host}]:${port}` : `${host}:${port}`;
}

// 建一条到 target 的隧道：SOCKS5 上游走握手，http/https 上游转发 CONNECT。
// target 是 { host, port }；返回 { socket, reader}
async function openTunnel(target, state, inFlight) {
  const socket = await connectUpstream(state, inFlight);
  try {
    if (state.protocol === "socks5") return await socks5Tunnel(socket, target, state, state.timeoutMs);
    return await httpProxyTunnel(socket, connectTarget(target), state);
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

// 一次只服务一个请求，所以回给客户端的响应头要明说 Connection: close：
// 不然浏览器以为这条连接还能复用，下次拿它发请求就没人应答了。
function forceCloseResponseHead(text) {
  const [headPart] = String(text).split(/\r?\n\r?\n/);
  const lines = headPart.split(/\r?\n/);
  const statusLine = lines.shift() ?? "";
  const headers = [];
  for (const line of lines) {
    const at = line.indexOf(":");
    if (at <= 0) continue;
    const name = line.slice(0, at).trim().toLowerCase();
    if (name === "connection") continue;
    headers.push({ name, value: line.slice(at + 1).trim() });
  }
  headers.push({ name: "connection", value: "close" });
  return `${statusLine}\r\n${serializeHead(headers)}\r\n\r\n`;
}

// chunked 请求体的终止块扫描：逐帧走，遇到 size 0 再读到空行才算结束。
// 状态机式推进，内存里不留整个请求体。
// 客户端后面的字节原样转给上游。请求体有多长由请求头说明（Content-Length 或 chunked 的
// 结束块），框架交给上游自己解析：桥不数帧、也不提前半关上游写侧。
//   - 请求体和请求头分开发送（慢客户端、TCP 分片）时，最后一块照样送到；
//   - 头后面紧跟半个块体也不会错位（自己数 chunked 框架时，一分片就错位、请求就废了）。
// 客户端写完就半关（发完请求直接 FIN）时不再往上游发 FIN：请求有多长由请求头说明，
// 提前半关会让上游以为连接没了、把还没发的响应体切断。
function pumpRequestBody(client, up) {
  let stopped = false;
  const onData = (chunk) => {
    if (stopped || up.destroyed || up.writableEnded) return;
    if (!up.write(chunk)) client.pause(); // 上游顶住了就先别读客户端
  };
  const onDrain = () => client.resume();
  const onEnd = () => stop();
  function stop() {
    if (stopped) return;
    stopped = true;
    client.off("data", onData);
    client.off("end", onEnd);
    up.off("drain", onDrain);
  }
  client.on("data", onData);
  client.on("end", onEnd);
  up.on("drain", onDrain);
  client.resume(); // detach 时 pause 过，得恢复才收得到请求体
  return stop; // 最终响应头出去之后调它：后面的字节只往浏览器方向流
}

export async function createProxyBridge(upstreamUrl, options = {}) {
  const parsed = parseProxyUrl(upstreamUrl);
  // 握手阶段的上游 socket：还没挂到客户端连接上，close() 时要单独收掉
  const pending = new Set();
  const track = (socket) => {
    pending.add(socket);
    socket.once("close", () => pending.delete(socket));
  };
  const state = {
    protocol: parsed.protocol,
    host: parsed.host,
    port: parsed.port,
    upstream: parsed.upstream,
    timeoutMs: Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS,
    tlsOptions: options.tls && typeof options.tls === "object" ? { ...options.tls } : {},
    track,
    // 凭据只活在这里的闭包里：不落盘、不进命令行、不进日志
    username: parsed.username,
    password: parsed.password,
    authHeader: parsed.hasAuth ? `Proxy-Authorization: Basic ${Buffer.from(`${parsed.username}:${parsed.password}`, "utf8").toString("base64")}` : "",
  };
  const active = new Set();
  let closed = false;
  const describe = (error) => new ProxyBridgeError(error?.code ?? "proxy_bridge_failed", redactProxySecrets(error?.message ?? String(error), state));
  const report = (error) => {
    // 桥已经关了：在飞连接结算出来的错误是收尾的副产品，不是要给人看的问题
    if (closed) return error;
    if (typeof options.onError === "function") options.onError(describe(error));
    return error;
  };

  async function serveConnect(socket, request, leftover = Buffer.alloc(0)) {
    const { host, port } = parseConnectTarget(request.target);
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      reply(socket, 400, "Bad Request");
      socket.destroy();
      return;
    }
    let opened;
    // 上游握手可能要一会儿：客户端在这期间断了（RST 或关连接），得立刻把在飞的上游
    // 连接收掉，不能等握手走完才发现。握手结束后由下面的正常清理接管。
    const inFlight = new Set();
    const onClientGone = () => {
      for (const socket of inFlight) socket.destroy();
      inFlight.clear();
    };
    socket.once("close", onClientGone);
    socket.once("error", onClientGone);
    try {
      opened = await openTunnel({ host, port }, state, inFlight);
    } catch (error) {
      // 客户端自己走了不是上游的错，不当失败报
      if (socket.destroyed) return;
      report(error);
      if (!socket.destroyed) reply(socket, 502, "Bad Gateway");
      socket.destroy();
      return;
    }
    socket.off("close", onClientGone);
    socket.off("error", onClientGone);
    const tunnel = opened.socket;
    if (socket.destroyed) {
      tunnel.destroy();
      return;
    }
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    // CONNECT 头和首段数据可能在同一个包里：跟过来的那段得补写进隧道，不能丢
    if (leftover.length) tunnel.write(leftover);
    // 握手之后上游可能已经回了字节（比如 TLS 的 ServerHello），先补写给浏览器再透传
    const rest = detach(opened.reader, tunnel, () => {});
    if (rest.length) socket.write(rest);
    tunnel.pipe(socket);
    socket.pipe(tunnel);
    socket.on("error", () => tunnel.destroy());
    tunnel.on("error", () => socket.destroy());
    socket.on("close", () => tunnel.destroy());
    // 上游发完就关了，浏览器这边可能还没送完：送完再关，不然最后一段会丢
    tunnel.on("close", () => socket.destroySoon());
  }

  async function servePlain(socket, request, leftover) {
    let target;
    try {
      target = new URL(request.target);
    } catch {
      reply(socket, 400, "Bad Request");
      socket.destroy();
      return;
    }
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      reply(socket, 400, "Bad Request");
      socket.destroy();
      return;
    }
    // 入站的 Proxy-Authorization 一律丢掉：本地桥不认认证，上游用什么由桥决定。
    let headers = removeHeaders(request.headers, HOP_BY_HOP);
    if (!getHeader(headers, "host")) headers = setHeader(headers, "host", target.host);
    // 明说发完就关：上游回完响应会自己收尾，这条连接才不会两边都留着。
    headers = setHeader(headers, "connection", "close");
    // SOCKS5 上游拿到的是裸 TCP，request-target 得写成路径形态
    const requestTarget = state.protocol === "socks5" ? `${target.pathname}${target.search}` : request.target;
    const lines = [`${request.method} ${requestTarget} HTTP/1.1`, ...headers.map((h) => `${h.name}: ${h.value}`)];
    if (state.authHeader) lines.push(state.authHeader); // 认证头必须在空行之前
    const requestHead = `${lines.join("\r\n")}\r\n\r\n`;

    let up;
    let opened = null;
    // 上游握手可能要一会儿：客户端在这期间断了（RST 或关连接），得立刻把在飞的上游
    // 连接收掉，不能等握手走完才发现。握手结束后由下面的正常清理接管。
    const inFlight = new Set();
    const onClientGone = () => {
      for (const socket of inFlight) socket.destroy();
      inFlight.clear();
    };
    socket.once("close", onClientGone);
    socket.once("error", onClientGone);
    try {
      if (state.protocol === "socks5") {
        const targetPort = target.port ? Number(target.port) : target.protocol === "https:" ? 443 : 80;
        // URL 里的 IPv6 字面量带方括号，SOCKS5 的地址字段要裸地址
        const targetHost = target.hostname.replace(/^\[(.*)\]$/, "$1");
        opened = await openTunnel({ host: targetHost, port: targetPort }, state, inFlight);
        up = opened.socket;
      } else {
        up = await connectUpstream(state, inFlight);
      }
    } catch (error) {
      // 客户端自己走了不是上游的错，不当失败报
      if (socket.destroyed) return;
      report(error);
      if (!socket.destroyed) reply(socket, 502, "Bad Gateway");
      socket.destroy();
      return;
    }
    socket.off("close", onClientGone);
    socket.off("error", onClientGone);
    // 上游握手花了时间，浏览器可能早就不等了：这时别再往上游发请求，两边一起收掉
    if (socket.destroyed) {
      up.destroy();
      return;
    }
    socket.on("close", () => up.destroy());
    up.on("error", () => socket.destroy());
    const reader = opened ? opened.reader : socketReader(up);
    let responded = false;
    try {
      up.write(Buffer.concat([Buffer.from(requestHead, "latin1"), leftover]));
      const stopPumping = pumpRequestBody(socket, up);
      // 上游可能先回 1xx（Expect: 100-continue 的 100 Continue 这类）：原样转给客户端，
      // 请求体接着发，一直读到最终响应头为止。
      let head = "";
      for (;;) {
        const read = await reader.readUntil(/\r?\n\r?\n/, state.timeoutMs);
        head = read.text;
        const status = Number(/^HTTP\/1\.[01]\s+(\d{3})/.exec(head)?.[1] ?? 0);
        if (status === 407) throw new ProxyBridgeError("upstream_auth_failed", `上游代理拒绝了凭据（407）：${state.upstream}`);
        if (!status) throw new ProxyBridgeError("upstream_bad_response", `上游代理的响应不是 HTTP（${state.upstream}）`);
        if (status < 200) {
          if (!socket.destroyed) socket.write(`${head}\r\n\r\n`);
          continue;
        }
        break;
      }
      stopPumping(); // 最终响应头到了，请求体到此为止，后面的字节只往浏览器方向流
      if (!socket.destroyed) socket.write(forceCloseResponseHead(head));
      responded = true;
      // 响应头之后的字节直接透传，等上游把响应发完：它发了 Connection: close 就会自己收尾，
      // 上游一关，pipe 顺手把浏览器这边也收掉。这里不能提前半关上游——那会把还没发的响应体切断。
      const rest = detach(reader, up, () => {});
      if (rest.length && !socket.destroyed) socket.write(rest);
      up.pipe(socket);
    } catch (error) {
      if (responded) {
        // 响应头已经出去了，后面的断开不再当失败报，也不用再回 502
        up.destroy();
        socket.destroy();
        return;
      }
      report(error);
      up.destroy();
      if (!socket.destroyed) reply(socket, 502, "Bad Gateway");
      socket.destroy();
    }
  }

  async function serveConnection(socket) {
    const reader = socketReader(socket);
    try {
      const { text } = await reader.readUntil(/\r?\n\r?\n/, state.timeoutMs);
      if (text.length > MAX_HEAD_BYTES) throw new ProxyBridgeError("bad_request", "代理请求头超过 64 KiB");
      const request = parseHead(text);
      if (!request) throw new ProxyBridgeError("bad_request", "代理请求行不合法");
      const leftover = detach(reader, socket);
      if (request.method === "CONNECT") await serveConnect(socket, request, leftover);
      else await servePlain(socket, request, leftover);
    } catch (error) {
      if (!socket.destroyed) reply(socket, error.code === "bad_request" ? 400 : 502, error.code === "bad_request" ? "Bad Request" : "Bad Gateway");
      socket.destroy();
    }
  }

  // allowHalfOpen：客户端写完请求就半关（发完 FIN）时，这条连接还得能收响应。
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    active.add(socket);
    socket.on("close", () => active.delete(socket));
    socket.on("error", () => socket.destroy());
    serveConnection(socket);
  });

  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off("error", onError);
      reject(new ProxyBridgeError("bridge_listen_failed", `本地代理桥监听失败：${error.message}`));
    };
    server.once("error", onError);
    server.listen(0, LOOPBACK, () => {
      server.off("error", onError);
      resolve();
    });
  });

  const port = server.address().port;
  return {
    localUrl: `http://${LOOPBACK}:${port}`,
    port,
    info: parsed.info,
    /** 停监听、销毁所有活跃隧道，并把闭包里的凭据引用清掉。可重复调用。 */
    async close() {
      if (closed) return;
      closed = true;
      for (const socket of active) socket.destroy();
      active.clear();
      // 握手阶段的上游 socket 还没挂到客户端连接上，得单独收掉
      for (const socket of pending) socket.destroy();
      pending.clear();
      await new Promise((resolve) => server.close(resolve));
      state.username = "";
      state.password = "";
      state.authHeader = "";
      parsed.username = "";
      parsed.password = "";
      parsed.hasAuth = false;
      parsed.info.hasAuth = false;
    },
  };
}
