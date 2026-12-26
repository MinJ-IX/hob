// 能不能连：服务器版里，用户能影响地址的请求只许去公网，不许碰内网、本机和云厂商的元数据地址。
// 沙箱的上网代理和 Hob 自己的出站请求共用这一套。先解析再判断解析出来的地址，域名指到内网也拦得住。
import type { LookupAddress, LookupOptions } from "node:dns";
import { lookup } from "node:dns/promises";
import { BlockList, connect, isIP, type LookupFunction, type Socket } from "node:net";
import { resolve } from "node:path";

const refused = new BlockList();
/** 不能连的 IPv4；云桌面的网络规则（desktop-docker.ts）也用这几份。168.63.129.16 看着是公网，其实是 Azure 给每台机器的管理接口 */
export const REFUSED_V4 = [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24",
  "192.88.99.0/24", "192.168.0.0/16", "168.63.129.16/32", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3",
];
for (const range of REFUSED_V4) addRange(refused, range);
// IPv6 只有 2000::/3 是公网单播，这里再去掉其中的保留段和会把 IPv4 包进去的 6to4、Teredo
export const REFUSED_V6 = ["2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20"];
for (const range of REFUSED_V6) addRange(refused, range);
const global6 = new BlockList();
addRange(global6, "2000::/3");

/** 管理员另外放行的网段（HOB_EGRESS_ALLOW，逗号分开的 CIDR）：比如内网里的模型服务，或透明代理用的假地址段。 */
export const EGRESS_ALLOW = (process.env.HOB_EGRESS_ALLOW ?? "").split(",").map((item) => item.trim()).filter(Boolean);
const allowed = new BlockList();
for (const range of EGRESS_ALLOW) addRange(allowed, range);

/**
 * 透明代理的网络里，域名解析出来的是 198.18 开头的假地址，路由器再按域名转到真的地方：看着假地址不知道会连到哪，也可能是内网。
 * 管理员放行了这一段，意思是「这里的域名会解析成假地址」，不是这些地址可以连：域名另外问出真地址再连，直接写假地址的一律不连。
 */
const fake = new BlockList();
addRange(fake, "198.18.0.0/15");
export const isFakeAddress = (address: string): boolean => isIP(address) === 4 && fake.check(address);
export const FAKE_DNS = allowed.check("198.18.0.1");

function addRange(list: BlockList, range: string): void {
  const [address = "", bits] = range.split("/");
  const family = isIP(address);
  if (!family) throw new Error(`不是网段：${range}`);
  list.addSubnet(address, bits === undefined ? (family === 4 ? 32 : 128) : Number(bits), family === 4 ? "ipv4" : "ipv6");
}

export class PrivateAddressError extends Error {
  readonly code = "EHOBPRIVATE";
  constructor(host: string) { super(`${host} 是内网或本机地址，不允许连接`); }
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (!family) return false;
  const type = family === 4 ? "ipv4" : "ipv6";
  if (allowed.check(address, type) && !isFakeAddress(address)) return true;
  if (family === 6 && !global6.check(address, "ipv6")) return false;
  return !refused.check(address, type);
}

/**
 * Hob 自己在 127.0.0.1 上替某个用户开着的端口：他容器里应用的网页、他自己的模型转发。
 * 替这个用户发请求时，公网以外只放行这些；别人的不算。
 */
const ownPorts = new Map<number, string>();
export function openOwnPort(home: string, port: number): () => void {
  const owner = resolve(home);
  ownPorts.set(port, owner);
  return () => { if (ownPorts.get(port) === owner) ownPorts.delete(port); };
}
export const isOwnPort = (home: string, port: number): boolean => ownPorts.get(port) === resolve(home);

/** 和 dns.lookup 一个用法，只给公网地址；一个都没有就报 PrivateAddressError。填给 net.connect、undici 的 connect.lookup。 */
export const publicLookup: LookupFunction = (hostname, options, callback) => {
  realAddresses(hostname, options).then((found) => {
    const usable = found.filter((entry) => isPublicAddress(entry.address));
    if (!usable.length) callback(new PrivateAddressError(hostname), "", 0);
    else if (options.all) callback(null, usable);
    else callback(null, usable[0]!.address, usable[0]!.family);
  }, (error: Error) => callback(error, "", 0));
};

const DOH = process.env.HOB_EGRESS_DOH?.trim() || "https://223.5.5.5/resolve";
const known = new Map<string, { found: LookupAddress[]; until: number }>();
/** 解析域名。解析出来是假地址的（见 isFakeAddress），用加密 DNS 问出真地址；内网的也照实给，能不能连由用的人判断。 */
export async function realAddresses(hostname: string, options: LookupOptions = {}): Promise<LookupAddress[]> {
  const found = await lookup(hostname, { ...options, all: true });
  if (!FAKE_DNS || !found.some((entry) => isFakeAddress(entry.address))) return found;
  const hit = known.get(hostname);
  if (hit && hit.until > Date.now()) return hit.found;
  const response = await fetch(`${DOH}?name=${encodeURIComponent(hostname)}&type=A`, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`查 ${hostname} 的地址时，${new URL(DOH).host} 回了 ${response.status}`);
  const { Answer = [] } = await response.json() as { Answer?: { type: number; data: string }[] };
  const real = Answer.filter((entry) => entry.type === 1 && isIP(entry.data) === 4).map((entry) => ({ address: entry.data, family: 4 }));
  // 假地址是不管有没有这个域名都给的，所以这里才知道有没有
  if (!real.length) throw Object.assign(new Error(`没有 ${hostname} 这个域名`), { code: "ENOTFOUND" });
  if (known.size > 5000) known.clear();
  known.set(hostname, { found: real, until: Date.now() + 60_000 });
  return real;
}

/** 连一个公网地址。直接写 IP 时 net.connect 不会走 lookup，所以在这里先判断。 */
export function connectPublic(host: string, port: number): Socket {
  const bare = host.replace(/^\[|\]$/g, "");
  if (isIP(bare) && !isPublicAddress(bare)) throw new PrivateAddressError(bare);
  return connect({ host: bare, port, lookup: publicLookup });
}
