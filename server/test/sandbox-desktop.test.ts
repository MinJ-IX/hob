// 每人一个云桌面：什么时候开、什么时候停、谁能用、各连各的。沙箱服务和 Hob 这头都是真的，只有容器是假的；网络隔离在部署演练里用真容器验。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WebSocketServer, WebSocket } from "ws";
import { holding } from "../src/bounds.ts";
import { closeDb } from "../src/db.ts";
import { CleanupService } from "../src/cleanup.ts";
import { DesktopService, relay, type DesktopRequestInit } from "../src/desktop.ts";
import { guardGuestRequests } from "../src/network-proxy.ts";
import { answerDns } from "../src/sandbox/desktop-dns.ts";
import { desktopEgressRules, desktopRules, openScreens, ownDoors, proveRules } from "../src/sandbox/desktop-docker.ts";
import { DesktopLink, desktopBytes, endDesktop, listDesktops } from "../src/sandbox/desktop-link.ts";
import { Desktops, type DesktopContainer } from "../src/sandbox/desktops.ts";
import { SandboxService } from "../src/sandbox/service.ts";
import { SettingsStore } from "../src/settings.ts";
import { createUserContext, runInUserContext } from "../src/user-context.ts";

// 这个文件里没有放行假地址段，answerDns 走的是 resolve4
vi.mock("node:dns/promises", async (original) => ({
  ...await original<typeof import("node:dns/promises")>(),
  resolve4: async (name: string) => {
    if (name === "outside.example") return ["93.184.216.34"];
    throw Object.assign(new Error(name), { code: name === "empty.example" ? "ENODATA" : name === "nowhere.example" ? "ENOTFOUND" : "ETIMEOUT" });
  },
}));
/** 给不给用云桌面是 quota.ts 的事，那份可以换掉：这里换一份由测试定的 */
const limits = vi.hoisted(() => new Map<string, { desktop?: boolean }>());
vi.mock("../src/quota.ts", async (original) => ({ ...await original<typeof import("../src/quota.ts")>(), limitsOf: (home: string) => limits.get(home) ?? {} }));

/** 一个假桌面：答得出自己是谁的，屏幕几块由测试定 */
interface Fake { home: string; token: string; timezone?: string; lang?: string; server: Server; screens: number; stopped?: "atOnce" | "gently" }
let root: string, data: string, service: SandboxService, fakes: Fake[], ready: boolean, startDelay: number, written: (home: string) => number;
/** 不是 0 就回这么多 MB */
let huge = 0;
const services: DesktopService[] = [];
const oldSocket = process.env.HOB_SANDBOX_SOCKET;

async function serve(options: { max?: number; idleMs?: number; yieldMs?: number; diskFloor?: number; problem?: string } = {}): Promise<void> {
  const { max = 2, diskFloor = 0, problem, ...times } = options;
  service = new SandboxService({
    runDir: join(root, "run"), dataRoot: data, max: 1, diskFloor, limits: { memoryMb: 512, cpus: 1, pids: 100 },
    runtime: { start: async () => { throw new Error("这里不测沙箱"); } },
    desktops: new Desktops({
      max, memoryMb: 1024, ...times, ...(problem ? { checking: Promise.resolve(problem) } : {}),
      runtime: {
        prepare: async () => ready,
        start: async (home, { token, ...place }) => {
          await new Promise((done) => setTimeout(done, startDelay));
          const fake: Fake = { home, token, ...place, screens: 0, server: createServer((req, res) => {
            res.setHeader("connection", "close"); // 用完就断，不等保持的连接过期
            if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401).end("{}"); return; }
            if (huge) { res.end(Buffer.alloc(Math.round(huge * 1024 * 1024))); return; }
            res.end(JSON.stringify({ whose: home, path: req.url }));
          }) };
          fakes.push(fake);
          await new Promise<void>((done) => fake.server.listen(0, "127.0.0.1", done));
          return {
            id: `d${fakes.length}`, host: "127.0.0.1", port: (fake.server.address() as AddressInfo).port,
            memoryMb: async () => 200, written: async () => written(home), screens: async () => fake.screens,
            remove: async (atOnce) => { fake.stopped = atOnce ? "atOnce" : "gently"; fake.server.closeAllConnections(); fake.server.close(); return undefined; },
          } satisfies DesktopContainer;
        },
        clear: async (home) => { rmSync(join(home, "desktop"), { recursive: true, force: true }); mkdirSync(join(home, "desktop")); },
        size: async (home) => { const said = readFileSync(join(home, "desktop", "size"), "utf8"); if (!said) throw new Error("量不出"); return Number(said); },
      },
    }),
  });
  await service.listen();
  process.env.HOB_SANDBOX_SOCKET = service.socketPath;
}
/** 一个用户的 Hob 这头 */
async function user(name: string) {
  const home = join(data, "users", name);
  mkdirSync(home, { recursive: true });
  const settings = new SettingsStore(home);
  const desktop = new DesktopService(home, settings, {});
  services.push(desktop);
  await desktop.start();
  const ask = async () => await (await desktop.request("/api/health")).json() as { whose: string };
  return { home, settings, desktop, ask };
}
const running = () => fakes.filter((fake) => !fake.stopped);

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "hob-desktops-")));
  data = join(root, "data");
  mkdirSync(data);
  fakes = []; ready = true; startDelay = 0; written = () => 0;
});
afterEach(async () => {
  for (const item of services.splice(0)) item.close();
  await service.close();
  for (const name of ["lin", "zhou", "chen"]) { limits.delete(join(data, "users", name)); closeDb(join(data, "users", name)); }
  if (oldSocket === undefined) delete process.env.HOB_SANDBOX_SOCKET; else process.env.HOB_SANDBOX_SOCKET = oldSocket;
  rmSync(root, { recursive: true, force: true });
});

it("各开各的、各有各的令牌；不用时不开，同时来的几件事只开一个；地址和令牌不给界面", async () => {
  await serve();
  const lin = await user("lin"), zhou = await user("zhou");
  expect(await lin.desktop.state()).toEqual({ open: false, starting: false, used: 0, max: 2 });
  expect(fakes).toHaveLength(0);
  startDelay = 30;
  expect((await Promise.all([lin.ask(), lin.ask(), zhou.ask()])).map(({ whose }) => whose)).toEqual([lin.home, lin.home, zhou.home]);
  expect(fakes).toHaveLength(2);
  expect(fakes[0]!.token).not.toBe(fakes[1]!.token);
  expect(await lin.desktop.state()).toMatchObject({ open: true, used: 2 });
  expect(lin.desktop.clientView()).toMatchObject({ url: "", enabled: true, managed: { allowed: true } });
  expect(JSON.stringify(lin.desktop.clientView())).not.toContain(fakes[0]!.token);
  expect((await listDesktops(service.socketPath)).desktops).toMatchObject([{ home: lin.home, memoryMb: 200, memoryLimitMb: 1024 }, { home: zhou.home }]);
});

it("桌面里的时间和语言跟着这个人自己的设置；认不出的不带，用部署时定的", async () => {
  await serve({ max: 3 });
  const lin = await user("lin"), zhou = await user("zhou"), chen = await user("chen");
  for (const [who, general] of [[lin, { timezone: "america/new_york", locale: "en" }], [zhou, { timezone: "Asia/Tokyo", locale: "zh-CN" }], [chen, { timezone: "+08:00" }]] as const) {
    who.settings.patch(who.settings.get().revision, { general });
  }
  await lin.ask(); await zhou.ask(); await chen.ask();
  expect(fakes.map(({ timezone, lang }) => [timezone, lang])).toEqual([["America/New_York", "en-US"], ["Asia/Tokyo", "zh-CN"], [undefined, undefined]]);
});

it("只盯着屏幕状态不把桌面叫起来，也不算在用；桌面开了才接得上", async () => {
  await serve();
  const lin = await user("lin");
  const { url, token } = lin.desktop.connection({ watch: true });
  const watch = () => fetch(`${url}/api/events`, { headers: { authorization: `Bearer ${token}` } });
  await expect(watch()).rejects.toThrow();
  expect(fakes).toHaveLength(0);
  let woken = 0;
  lin.desktop.onWake = () => { woken += 1; };
  await lin.ask();
  expect(woken).toBe(1);
  expect((await watch()).status).toBe(200);
});

it("闲着就停，数据留着，再用再开；里面还有屏幕开着就不停", async () => {
  await serve({ idleMs: 40 });
  const lin = await user("lin");
  await lin.ask();
  fakes[0]!.screens = 1;
  await new Promise((done) => setTimeout(done, 200));
  expect(running()).toHaveLength(1);
  fakes[0]!.screens = 0;
  await expect.poll(() => fakes[0]!.stopped).toBe("gently");
  expect(await lin.desktop.state()).toMatchObject({ open: false, used: 0 });
  // 停着也不算断开：右栏留着「已休眠」那一行，点开就启动
  expect(lin.desktop.wakes).toBe(true);
  expect((await lin.ask()).whose).toBe(lin.home);
  expect(fakes).toHaveLength(2);
});

it("名额满了：闲着的让出来；都在用就说一句看得懂的话，别人的不动", async () => {
  await serve({ max: 1, yieldMs: 0 });
  const lin = await user("lin"), zhou = await user("zhou");
  await lin.ask();
  fakes[0]!.screens = 1;
  await expect(zhou.ask()).rejects.toThrow("云桌面名额已满，请稍后再打开。");
  expect(running()).toHaveLength(1);
  expect(await zhou.desktop.state()).toEqual({ open: false, starting: false, used: 1, max: 1 });
  fakes[0]!.screens = 0;
  // 那条连接还没断干净时也算在用
  await expect.poll(() => zhou.ask().then(({ whose }) => whose, () => "")).toBe(zhou.home);
  expect(running().map(({ home }) => home)).toEqual([zhou.home]);
});

it("第一次要下载镜像：说清楚，下好了就能开", async () => {
  await serve();
  const lin = await user("lin");
  ready = false;
  await expect(lin.ask()).rejects.toThrow("首次启动云桌面，正在下载");
  ready = true;
  expect((await lin.ask()).whose).toBe(lin.home);
});

it("用户把里面的服务停了，下次用就重新开一个", async () => {
  await serve();
  const lin = await user("lin");
  await lin.ask();
  fakes[0]!.server.closeAllConnections();
  await new Promise((done) => fakes[0]!.server.close(done));
  expect((await lin.ask()).whose).toBe(lin.home);
  expect(fakes).toHaveLength(2);
});

it("不给用的用不了，自己也能关；关了不叫醒，设置页看得出来", async () => {
  await serve();
  const lin = await user("lin");
  limits.set(lin.home, { desktop: false });
  expect(lin.desktop.clientView()).toMatchObject({ enabled: false, managed: { allowed: false } });
  expect(lin.desktop.wakes).toBe(false);
  await expect(lin.ask()).rejects.toThrow("当前账号无法使用云桌面。");
  limits.delete(lin.home);
  lin.settings.setDesktop(lin.settings.get().revision, { url: "", enabled: false, off: true });
  expect(lin.desktop.clientView()).toMatchObject({ enabled: false, managed: { allowed: true } });
  expect(lin.desktop.wakes).toBe(false);
  await expect(lin.ask()).rejects.toThrow("请在「设置 → 云桌面」中开启");
  expect(fakes).toHaveLength(0);
});

it("自己填了地址的照旧连自己的，清空就换回来", async () => {
  await serve();
  const lin = await user("lin");
  lin.settings.setDesktop(lin.settings.get().revision, { url: "http://desk.example.test:6080", enabled: true });
  expect(lin.desktop.clientView()).toMatchObject({ url: "http://desk.example.test:6080", enabled: true });
  expect(lin.desktop.managed).toBeUndefined();
  expect(lin.desktop.wakes).toBe(false);
  expect(await lin.desktop.state()).toBeUndefined();
  lin.settings.setDesktop(lin.settings.get().revision, { url: "", enabled: true });
  expect((await lin.ask()).whose).toBe(lin.home);
});

it("停用只停；删号连数据一起删；占的空间量得出来", async () => {
  await serve();
  const lin = await user("lin");
  writeFileSync(join(lin.home, "desktop", "size"), String(300 * 1024 * 1024));
  expect(await desktopBytes(service.socketPath, lin.home)).toBe(300 * 1024 * 1024);
  // 存储页单列一项，读不了的由沙箱服务量
  const cleanup = new CleanupService({ home: lin.home, store: { apps: () => [], jobs: () => [] } as never, settings: lin.settings });
  expect((await cleanup.computeStorageStats()).categories.find(({ key }) => key === "desktop")?.bytes).toBe(300 * 1024 * 1024);
  await lin.ask();
  await endDesktop(service.socketPath, lin.home, false);
  expect(running()).toHaveLength(0);
  expect(existsSync(join(lin.home, "desktop", "size"))).toBe(true);
  await lin.ask();
  await endDesktop(service.socketPath, lin.home, true);
  expect(running()).toHaveLength(0);
  expect(existsSync(join(lin.home, "desktop", "size"))).toBe(false);
});

it("硬盘快满：停掉写得最多的桌面，说得出原因，别人的不动", async () => {
  await serve({ diskFloor: Number.MAX_SAFE_INTEGER });
  const lin = await user("lin"), zhou = await user("zhou");
  await Promise.all([lin.ask(), zhou.ask()]);
  let bytes = 0;
  written = (home) => (home === lin.home ? (bytes += 50 * 1024 * 1024) : 0);
  await expect.poll(() => fakes.find(({ home }) => home === lin.home)!.stopped, { timeout: 15_000 }).toBe("atOnce");
  written = () => 0;
  expect((await lin.desktop.state())!.reason).toContain("磁盘空间不足");
  expect(running().map(({ home }) => home)).toEqual([zhou.home]);
}, 20_000);

it("别的目录、没有令牌都开不了", async () => {
  await serve();
  mkdirSync(join(data, "users", "lin"), { recursive: true });
  const link = new DesktopLink(join(root, "elsewhere-no"), service.socketPath, () => ({ timezone: "UTC" }));
  await expect(link.wake()).rejects.toThrow();
  expect(fakes).toHaveLength(0);
});

it("关掉的屏幕还在清单里，不算开着：不然桌面永远不会因为闲置停掉", () => {
  expect(openScreens({ screens: [{ running: false }, { running: true }] })).toBe(1);
  expect(openScreens({ screens: [{ running: false }] })).toBe(0);
  expect(openScreens({})).toBe(0);
});

it("网络规则：出去只放公网，放行的排在前面；进来只收一个端口", () => {
  const rules = desktopRules(["10.9.0.0/24", "fd00:1::/64"]);
  const line = (text: string) => rules.split("\n").findIndex((item) => item.includes(text));
  expect(line("ip daddr { 10.9.0.0/24 } accept")).toBeGreaterThan(0);
  expect(line("ip daddr { 10.9.0.0/24 } accept")).toBeLessThan(line("} reject"));
  const refused = rules.split("\n").find((item) => item.includes("ip daddr {") && item.includes("reject"))!;
  for (const range of ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "127.0.0.0/8"]) expect(refused).toContain(range);
  expect(rules).toMatch(/hook input priority 0; policy drop;[\s\S]*tcp dport 6080 accept/);
  expect(desktopRules([])).not.toContain("daddr {  }");
});

it("装在内网时，桌面只多连得到 Hob 自己的网址那一个端口；端口不是自己开的不放", async () => {
  const doors = await ownDoors(["http://192.168.1.8:31535", "http://[fd00::8]:31535", "https://192.168.1.8", "https://93.184.216.34:31535"], new Set([31535]));
  expect(doors).toEqual([{ address: "192.168.1.8", port: 31535 }, { address: "fd00::8", port: 31535 }]);
  const lines = desktopRules([], doors).split("\n").map((line) => line.trim());
  const door = lines.indexOf("ip daddr 192.168.1.8 tcp dport 31535 accept;");
  expect(door).toBeGreaterThan(0);
  expect(door).toBeLessThan(lines.findIndex((line) => line.endsWith("reject;")));
  expect(lines).toContain("ip6 daddr fd00::8 tcp dport 31535 accept;");
  expect(lines.filter((line) => line.includes("192.168.1.8"))).toHaveLength(1);
});

it("桌面回多大由用户说了算：普通用户的照限量断开，下载文件是流过去的不限；看屏幕的人收得慢就先停下", async () => {
  await serve();
  const lin = await user("lin");
  huge = 8;
  // 和真的服务器一样：普通用户的请求有限量，全局的 Response 也被 hono 换过
  guardGuestRequests();
  getRequestListener(() => new Response());
  const max = holding.max;
  holding.max = 3 * 1024 * 1024;
  try {
    await runInUserContext(createUserContext(process.env, { guestHome: lin.home }), async () => {
      const read = async (init?: DesktopRequestInit) => (await (await lin.desktop.request("/api/health", init)).arrayBuffer()).byteLength;
      await expect(read()).rejects.toThrow();
      await expect(read({ headersTimeoutMs: 5000 })).rejects.toThrow();
      expect(await read({ passThrough: true })).toBe(8 * 1024 * 1024);
      huge = 0;
      expect((await lin.ask()).whose).toBe(lin.home);
    });
  } finally { holding.max = max; huge = 0; }

  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((done) => wss.once("listening", done));
  const from = { pause: vi.fn(), resume: vi.fn() } as unknown as WebSocket;
  const slow = new WebSocket(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}`);
  const [there] = await Promise.all([new Promise<WebSocket>((done) => wss.once("connection", done)), new Promise((done) => slow.once("open", done))]);
  slow.pause();
  for (let n = 0; n < 40; n += 1) relay(from, there, Buffer.alloc(1024 * 1024), true);
  expect(from.pause).toHaveBeenCalled();
  slow.resume();
  await expect.poll(() => vi.mocked(from.resume).mock.calls.length).toBeGreaterThan(0);
  slow.terminate(); wss.close();
});

it("收得慢的人也收得到最后一段：里面那头先发完、先断开", async () => {
  await serve();
  const lin = await user("lin");
  // 要最后一小块正好还没送出去才看得出来，所以大小各不相同，多试些次
  try {
    for (let round = 0; round < 60; round += 1) {
      const size = 300_000 + round * 6_789;
      huge = size / 1024 / 1024;
      const reply = await lin.desktop.request("/api/screens/hob/files", { passThrough: true });
      await new Promise((done) => setTimeout(done, 5));
      let got = 0;
      for await (const chunk of reply.body!) { got += (chunk as Uint8Array).byteLength; if (got % 3 === 0) await new Promise((done) => setTimeout(done, 1)); }
      expect(got).toBe(size);
    }
  } finally { huge = 0; }
});

it("gVisor 的网络规则：默认丢弃，只回 6080、只问沙箱服务的域名口；假地址和 IPv6 的门不放", () => {
  const rules = desktopEgressRules({ desktop: "172.20.0.3", service: "172.20.0.2", allow: ["10.9.0.0/24", "198.18.0.0/15", "fd00:1::/64"], doors: [{ address: "192.168.1.8", port: 31535 }, { address: "fd00::8", port: 31535 }] });
  const lines = rules.split("\n").map((line) => line.trim()).filter(Boolean);
  expect(lines).toContain("type filter hook egress device eth0 priority 0; policy drop;");
  const order = [
    "arp saddr ip 172.20.0.3 accept;", "ip saddr != 172.20.0.3 drop;",
    "ip daddr 172.20.0.2 tcp sport 6080 tcp flags & (syn | ack) != syn accept;", "ip daddr 172.20.0.2 udp dport 53 accept;",
    "ip daddr 172.20.0.2 counter drop;", "ip daddr 169.254.0.0/16 counter drop;", "ip daddr { 10.9.0.0/24 } accept;", "ip daddr 192.168.1.8 tcp dport 31535 accept;",
    lines.find((line) => line.includes("192.168.0.0/16"))!, "ip version 4 accept;",
  ].map((line) => lines.indexOf(line));
  expect(order[0]).toBeGreaterThan(0);
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(lines.filter((line) => line.includes("198.18.0.0/15"))).toEqual([expect.stringMatching(/} drop;$/)]);
  expect(rules).not.toContain("fd00");
  expect(rules).not.toContain("ip6");
});

it("规则试过有效才开：没数齐就再发，一直数不到或者包到了沙箱服务都不开", async () => {
  const prove = async (counts: number[][], arrived = false) => {
    let sent = 0;
    await proveRules(["a/1", "b/2"], { send: async () => { sent += 1; }, counted: async () => counts[Math.min(sent, counts.length) - 1]!, arrived: () => arrived, waitMs: 0 });
    return sent;
  };
  await expect(prove([[1, 1]])).resolves.toBe(1);
  await expect(prove([[0, 1], [1, 2]])).resolves.toBe(2);
  await expect(prove([[0, 5]])).rejects.toThrow("发到 a/1 的包，规则没有数到");
  await expect(prove([[]])).rejects.toThrow("没有数到");
  await expect(prove([[1, 1]], true)).rejects.toThrow("到了沙箱服务");
});

it("开不了云桌面的原因带给管理员", async () => {
  await serve({ problem: "内核太旧" });
  const lin = await user("lin");
  await expect(lin.ask()).rejects.toThrow("云桌面未配置或尚未启用");
  expect(fakes).toHaveLength(0);
  expect(await listDesktops(service.socketPath)).toEqual({ desktops: [], max: 0, problem: "内核太旧" });
});

it("没有假地址时用 resolve4 答域名：没有 A 记录答空，没这个域名、问不到各有说法", async () => {
  const told = async (name: string) => {
    const query = Buffer.concat([Buffer.from([0x12, 0x34, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0]), ...name.split(".").map((label) => Buffer.from([label.length, ...Buffer.from(label)])), Buffer.from([0, 0, 1, 0, 1])]);
    const reply = (await answerDns(query))!;
    return [reply[3]! & 15, reply.readUInt16BE(6)];
  };
  expect(await told("outside.example")).toEqual([0, 1]);
  expect(await told("empty.example")).toEqual([0, 0]);
  expect(await told("nowhere.example")).toEqual([3, 0]);
  expect(await told("broken.example")).toEqual([2, 0]);
});
