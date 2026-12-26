// 云桌面的容器：现成的 hob-desktop 镜像，里面有 sudo，用户想装什么装什么，边界是这个容器。
// 它要能上网（浏览器、apt、聊天软件），又不能碰内网，所以不像沙箱那样没有网卡，而是在它自己的网络里装规则：
// 出去只放公网，进来只收 6080。规则由一个只活一下的容器装，桌面里的 root 没有 NET_ADMIN，看不到也改不了；
// 规则装好之前，桌面里一个程序都不会跑。
// gVisor 这类运行时自己收发网络帧，绕过 output 这些钩子，规则换成网卡出口上的那一份（desktopEgressRules），
// 每次开都从桌面里发几个包试一下：没挡住就不开。
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { readText } from "../bounds.ts";
import type { DesktopContainer, DesktopRuntime } from "./desktops.ts";
import { EGRESS_ALLOW, FAKE_DNS, isFakeAddress, isPublicAddress, realAddresses, REFUSED_V4, REFUSED_V6 } from "./public-address.ts";
import { docker, dockerText, execIn, gauges, runOnce, SECCOMP, type DockerHost } from "./service.ts";
import { DESKTOP_DIR, DESKTOP_PORT } from "./wire.ts";

const GATE = "/run/hob-gate";
const START_MS = 60_000;
/** 停的时候给里面多久收尾：浏览器要把登录状态写回盘上 */
const STOP_S = 15;

export interface DesktopLimits { memoryMb: number; cpus: number; pids: number }

/** 桌面能连的一个内网地址和端口 */
export interface Door { address: string; port: number }

/**
 * 装在家里、公司里的 Hob，自己的网址解析到内网地址，桌面里就打不开自己做的应用。只给它开这几个「地址加端口」。
 * published 是这套服务自己开在宿主机上的端口：网址的端口不在里面，说明前面是别的反向代理，那上面可能还挂着内网的别的站点，不开。
 */
export async function ownDoors(urls: string[], published: Set<number>): Promise<Door[]> {
  const doors = new Map<string, Door>();
  for (const text of urls) {
    const url = new URL(text.replace(/\{\w+\}/g, "x")), port = Number(url.port) || (url.protocol === "https:" ? 443 : 80);
    if (!published.has(port)) continue;
    const found = await realAddresses(url.hostname.replace(/^\[|\]$/g, "")).catch(() => []);
    for (const { address } of found) if (!isPublicAddress(address)) doors.set(`${address} ${port}`, { address, port });
  }
  return [...doors.values()];
}

/** HOB_EGRESS_ALLOW 里的一类网段；假地址那一段不放：看不出它会连到哪 */
const ranges = (allow: string[], v6: boolean): string => allow.filter((range) => range.includes(":") === v6 && !isFakeAddress(range.split("/")[0]!)).join(", ");

/**
 * nft 的一份规则，v4 和 v6 一起管。放行的（HOB_EGRESS_ALLOW 和 ownDoors）排在前面，假地址那一段除外：看不出它会连到哪。
 * dns 是沙箱服务自己的地址，桌面向它问域名的真地址（desktop-dns.ts）。
 */
export function desktopRules(allow = EGRESS_ALLOW, doors: Door[] = [], dns?: string): string {
  const [allow4, allow6] = [ranges(allow, false), ranges(allow, true)];
  return `table inet hob {
    chain out {
      type filter hook output priority 0; policy accept;
      oif lo accept;
      tcp sport ${DESKTOP_PORT} ct state established accept;
      ${allow4 ? `ip daddr { ${allow4} } accept;` : ""}
      ${allow6 ? `ip6 daddr { ${allow6} } accept;` : ""}
      ${dns ? `ip daddr ${dns} udp dport 53 accept;` : ""}
      ${doors.map(({ address, port }) => `${address.includes(":") ? "ip6" : "ip"} daddr ${address} tcp dport ${port} accept;`).join("\n      ")}
      ip daddr { ${REFUSED_V4.join(", ")} } reject;
      ip6 daddr { ${REFUSED_V6.join(", ")} } reject;
      ip6 daddr != 2000::/3 reject;
    }
    chain in {
      type filter hook input priority 0; policy drop;
      iif lo accept;
      ct state established,related accept;
      tcp dport ${DESKTOP_PORT} accept;
    }
  }`;
}

/**
 * gVisor 的那一份：装在桌面网卡的出口上，只管出去的包，内核要 5.16 以上。这里不能 reject，只能丢。
 * 只认 ARP 和 IPv4，IPv6 和别的一切都落到默认的丢弃上，是有意的。
 * 回给沙箱服务的只放 6080 上不是发起连接的包：桌面里的程序拿 6080 当源端口也连不了它。
 * 沙箱服务别的端口和元数据地址排在管理员放行的网段前面，放行了整段内网也不通；计数的就是这两条，proveRules 靠它们。
 */
export function desktopEgressRules({ desktop, service, allow, doors }: { desktop: string; service: string; allow: string[]; doors: Door[] }): string {
  const allow4 = ranges(allow, false);
  return `table netdev hob {
    chain out {
      type filter hook egress device eth0 priority 0; policy drop;
      arp saddr ip ${desktop} accept;
      ip saddr != ${desktop} drop;
      ip daddr ${service} tcp sport ${DESKTOP_PORT} tcp flags & (syn | ack) != syn accept;
      ip daddr ${service} udp dport 53 accept;
      ip daddr ${service} counter drop;
      ip daddr 169.254.0.0/16 counter drop;
      ${allow4 ? `ip daddr { ${allow4} } accept;` : ""}
      ${doors.filter(({ address }) => !address.includes(":")).map(({ address, port }) => `ip daddr ${address} tcp dport ${port} accept;`).join("\n      ")}
      ip daddr { ${REFUSED_V4.join(", ")} } drop;
      ip version 4 accept;
    }
  }`;
}

/**
 * 规则装好以后试一次：从桌面里往不该到的地方各发一个包，每个目标的丢弃计数都要数到，沙箱服务一个也不能收到。
 * 发包前要先问到对方的网卡地址，沙箱服务刚重启时会慢，一次没数齐就隔一秒再发；漏过去了马上算没通过。
 * 先问计数再看收到没有：问计数要起一个小容器，漏过来的包早该到了。
 */
export async function proveRules(targets: string[], { send, counted, arrived, waitMs = 1000 }: { send: (targets: string[]) => Promise<void>; /** 各个目标的计数，顺序和 targets 一样 */ counted: () => Promise<number[]>; arrived: () => boolean; waitMs?: number }): Promise<void> {
  const failed = (why: string) => new Error(`云桌面的网络规则没有生效，所以没有开：${why}`);
  for (let tries = 1; ; tries += 1) {
    await send(targets);
    const counts = await counted();
    if (arrived()) throw failed("桌面里发的包到了沙箱服务");
    if (targets.every((_, at) => counts[at])) return;
    if (tries === 8) throw failed(`发到 ${targets.filter((_, at) => !counts[at]).join("、")} 的包，规则没有数到`);
    await sleep(waitMs);
  }
}

interface DesktopHealth { screens?: { running?: boolean }[] }
/** 开着几块屏幕；关掉的也在清单里，不算 */
export const openScreens = ({ screens = [] }: DesktopHealth): number => screens.filter(({ running }) => running).length;

export function desktopRuntime(host: DockerHost, { image, runDir, limits, timezone, lang, urls, runtime }: { image: string; runDir: string; limits: DesktopLimits; timezone: string; lang?: string; urls: string[]; /** Docker 的运行时名字，不写用默认的 */ runtime?: string }): DesktopRuntime & { /** 不是普通容器 */ strong: boolean; /** 用 Hob 自己的镜像开一个试试规则，不行就抛出原因 */ check: () => Promise<void> } {
  // 沙箱服务自己接着的那张网：上面只有它和各人的桌面，没有数据库和 Hob
  const network = host.networks[0], strong = Boolean(runtime) && runtime !== "runc";
  // Docker 的 127.0.0.11 在 gVisor 里用不了，域名一律问沙箱服务
  const dns = strong || FAKE_DNS ? host.address : undefined;
  const oci = runtime ? { Runtime: runtime } : {};
  const dataDir = (home: string) => host.onHost(join(home, DESKTOP_DIR));
  let pulling: Promise<void> | undefined, failed: Error | undefined;

  const pull = async () => {
    console.log(`开始下载云桌面镜像 ${image}`);
    // 进度一行一个 JSON；中途失败也回 200，原因写在最后几行里
    const said = await dockerText("POST", `/images/create?fromImage=${encodeURIComponent(image)}`);
    const wrong = /"error":"([^"]+)"/.exec(said)?.[1];
    if (wrong) throw new Error(wrong);
    console.log("云桌面镜像下好了");
  };

  /** 给一个刚起来、还没跑用户程序的容器装规则，回它的地址 */
  const fence = async (id: string): Promise<string> => {
    const { NetworkSettings: { Networks } } = await docker("GET", `/containers/${id}/json`) as { NetworkSettings: { Networks: Record<string, { IPAddress: string }> } };
    const address = network && Networks[network]?.IPAddress;
    if (!address) throw new Error("云桌面没有拿到地址");
    const service = host.address;
    if (strong && !service) throw new Error("沙箱服务在这张网上没有地址，试不了网络规则，所以没有开云桌面");
    const doors = await ownDoors(urls, await host.published());
    const rules = strong ? desktopEgressRules({ desktop: address, service: service!, allow: EGRESS_ALLOW, doors }) : desktopRules(EGRESS_ALLOW, doors, dns);
    const admin = { NetworkMode: `container:${id}`, CapAdd: ["NET_ADMIN"] };
    await runOnce(host, ["nft", rules], admin)
      .catch((error: unknown) => { throw new Error(`云桌面的网络规则没有装上，所以没有开：${error instanceof Error ? error.message : String(error)}`); });
    if (!strong) return address;
    const heard = createSocket("udp4");
    let arrived = false;
    heard.on("message", () => { arrived = true; });
    try {
      heard.bind(0);
      await once(heard, "listening");
      await proveRules([`${service}/${heard.address().port}`, "169.254.169.254/80"], {
        send: (targets) => execIn(id, ["/bin/bash", "-c", 'for at in "$@"; do echo hob > /dev/udp/${at%/*}/${at#*/}; done', "bash", ...targets]),
        counted: async () => [...(await runOnce(host, ["nft", "list chain netdev hob out"], admin)).matchAll(/counter packets (\d+)/g)].map(([, count]) => Number(count)),
        arrived: () => arrived,
      });
    } finally { heard.close(); }
    return address;
  };

  return {
    strong,

    async check() {
      if (!strong) return;
      const { Id: id } = await docker("POST", "/containers/create", {
        Image: host.image, User: "0:0", Entrypoint: ["/bin/sleep", "600"], Cmd: [], Labels: host.labels, Healthcheck: { Test: ["NONE"] },
        HostConfig: { ...oci, NetworkMode: network, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges", SECCOMP], Memory: 256 * 1024 * 1024 },
      }) as { Id: string };
      try {
        await docker("POST", `/containers/${id}/start`);
        await fence(id);
      } finally { await docker("DELETE", `/containers/${id}?force=1&v=1`); }
    },

    async prepare() {
      if (pulling) return false;
      if (await docker("GET", `/images/${image}/json`).then(() => true, () => false)) return true;
      if (failed) { const error = failed; failed = undefined; throw error; }
      pulling = pull().catch((error: unknown) => { failed = new Error(`云桌面镜像下载失败：${error instanceof Error ? error.message : String(error)}`); console.error(failed.message); }).finally(() => { pulling = undefined; });
      return false;
    },

    async start(home, { token, ...own }) {
      const gate = join(runDir, "desktops", createHash("sha256").update(home).digest("hex").slice(0, 16));
      rmSync(gate, { recursive: true, force: true });
      mkdirSync(gate, { recursive: true, mode: 0o755 });
      if (strong) writeFileSync(join(gate, "resolv.conf"), `nameserver ${host.address}\n`, { mode: 0o644 });
      const { Id: id } = await docker("POST", "/containers/create", {
        Image: image,
        Hostname: "desktop",
        // 镜像的入口照用，只是先等规则装好
        Entrypoint: ["/bin/sh", "-c", `until [ -e ${GATE}/ready ]; do /bin/sleep 0.05; done; exec /usr/bin/tini -- /app/entrypoint.sh /usr/local/bin/node /app/desktopd/server.mjs`],
        Cmd: [],
        Labels: host.labels,
        Env: [`DESKTOP_TOKEN=${token}`, `TZ=${own.timezone ?? timezone}`, ...(own.lang ?? lang ? [`DESKTOP_LANG=${own.lang ?? lang}`] : []), "DESKTOP_IDLE_MINUTES=10"],
        HostConfig: {
          ...oci,
          NetworkMode: network,
          // sudo 和 apt 要用默认的那些权限；去掉能自己造网络包的和建设备文件的
          CapDrop: ["NET_RAW", "MKNOD"],
          SecurityOpt: [SECCOMP],
          ...(dns && !strong ? { Dns: [dns] } : {}),
          Memory: limits.memoryMb * 1024 * 1024,
          MemorySwap: limits.memoryMb * 1024 * 1024,
          NanoCpus: Math.round(limits.cpus * 1e9),
          PidsLimit: limits.pids,
          ShmSize: 512 * 1024 * 1024,
          // 重新起来网络就是新的，规则没了：宁可停着，下次用再开一个
          RestartPolicy: { Name: "no" },
          LogConfig: { Type: "json-file", Config: { "max-size": "1m", "max-file": "1" } },
          Mounts: [
            { Type: "bind", Source: dataDir(home), Target: "/data", ReadOnly: false },
            { Type: "bind", Source: host.onHost(gate), Target: GATE, ReadOnly: true },
            ...(strong ? [{ Type: "bind", Source: host.onHost(join(gate, "resolv.conf")), Target: "/etc/resolv.conf", ReadOnly: true }] : []),
          ],
        },
      }) as { Id: string };
      const drop = async () => { await docker("DELETE", `/containers/${id}?force=1&v=1`); rmSync(gate, { recursive: true, force: true }); };
      try {
        await docker("POST", `/containers/${id}/start`);
        const address = await fence(id);
        writeFileSync(join(gate, "ready"), "");
        const health = async (): Promise<DesktopHealth> => {
          const res = await fetch(`http://${address}:${DESKTOP_PORT}/api/health`, { headers: { authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.timeout(5000) });
          if (!res.ok) throw new Error(`云桌面回了 ${res.status}`);
          return JSON.parse(await readText(res, 1024 * 1024)) as DesktopHealth;
        };
        for (const until = Date.now() + START_MS; ; await sleep(150)) {
          if (await health().then(() => true, () => false)) break;
          const { State } = await docker("GET", `/containers/${id}/json`) as { State: { Running: boolean; OOMKilled: boolean } };
          if (!State.Running) throw new Error(`云桌面启动就退出了${State.OOMKilled ? "：内存不够" : ""}`);
          if (Date.now() > until) throw new Error("云桌面一分钟没有启动好");
        }
        // 门再关上：有人手动重启这个容器的话网络是新的，规则没了，让入口一直等着
        rmSync(join(gate, "ready"));
        const container: DesktopContainer = {
          id, host: address, port: DESKTOP_PORT, ...gauges(id),
          screens: async () => openScreens(await health()),
          remove: async (atOnce) => {
            if (!atOnce) await docker("POST", `/containers/${id}/stop?t=${STOP_S}`).catch(() => undefined);
            const { State } = await docker("GET", `/containers/${id}/json`) as { State: { OOMKilled: boolean } };
            await drop();
            return State.OOMKilled ? `云桌面内存不够（上限 ${limits.memoryMb} MB），被系统停掉了` : undefined;
          },
        };
        return container;
      } catch (error) { await drop().catch(() => undefined); throw error; }
    },

    async clear(home) {
      if (!existsSync(join(home, DESKTOP_DIR))) return;
      await runOnce(host, ["find", "/at", "-mindepth", "1", "-delete"], { NetworkMode: "none", CapAdd: ["DAC_OVERRIDE", "FOWNER"], Mounts: [{ Type: "bind", Source: dataDir(home), Target: "/at", ReadOnly: false }] });
    },

    async size(home) {
      if (!existsSync(join(home, DESKTOP_DIR))) return 0;
      const said = await runOnce(host, ["sh", "-c", "du -s --block-size=1 /at || true"], { NetworkMode: "none", CapAdd: ["DAC_OVERRIDE"], Mounts: [{ Type: "bind", Source: dataDir(home), Target: "/at", ReadOnly: true }] });
      const lines = said.split("\n"), bytes = Number.parseInt(lines.pop() ?? "", 10);
      // 桌面正在写的时候，有的文件量到一半没了：量到多少算多少
      if (lines.length) console.error(`云桌面有的地方没量到：${lines[0]}`);
      if (!Number.isFinite(bytes)) throw new Error(`量不出云桌面占了多少：${said.slice(-200)}`);
      return bytes;
    },
  };
}
