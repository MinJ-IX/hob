// 透明代理的网络里，域名解析成 198.18 开头的假地址，看不出真正连到哪：另外问出真地址再连，指到内网的不连，直接写假地址的也不连。
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { answerDns, serveDesktopDns } from "../src/sandbox/desktop-dns.ts";
import { desktopRules, ownDoors } from "../src/sandbox/desktop-docker.ts";
import { connectPublic, publicLookup } from "../src/sandbox/public-address.ts";

vi.hoisted(() => {
  process.env.HOB_EGRESS_ALLOW = "198.18.0.0/15,10.9.0.0/24";
  // compose 把没填的设置传成空字符串
  process.env.HOB_EGRESS_DOH = "";
});
vi.mock("node:dns/promises", async (original) => ({
  ...await original<typeof import("node:dns/promises")>(),
  lookup: async (host: string) => [{ address: host.startsWith("plain") ? "93.184.216.40" : "198.18.4.9", family: 4 }],
}));
let asked: string[];
beforeEach(() => {
  asked = [];
  vi.stubGlobal("fetch", async (url: string) => {
    asked.push(new URL(url).origin);
    const name = new URL(url).searchParams.get("name")!;
    if (name.startsWith("broken")) return new Response("", { status: 503 });
    const data = name.startsWith("inside") ? ["192.168.1.8"] : name.startsWith("nowhere") ? [] : ["93.184.216.34", "93.184.216.35"];
    return Response.json({ Answer: [{ type: 5, data: "alias.example." }, ...data.map((item) => ({ type: 1, data: item }))] });
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

it("连的是问出来的真地址；真地址在内网的不连；直接写假地址的不连", async () => {
  const find = (host: string) => promisify(publicLookup as never as (host: string, options: object, done: (error: Error | null, address: string) => void) => void)(host, {});
  expect(await find("outside.example")).toBe("93.184.216.34");
  await expect(find("inside.example")).rejects.toMatchObject({ code: "EHOBPRIVATE" });
  await expect(find("nowhere.example")).rejects.toMatchObject({ code: "ENOTFOUND" });
  await expect(find("broken.example")).rejects.toThrow("503");
  expect(asked).toEqual(Array.from({ length: 4 }, () => "https://223.5.5.5"));
  expect(await find("plain.example")).toBe("93.184.216.40");
  expect(asked).toHaveLength(4);
  expect(() => connectPublic("198.18.4.9", 443)).toThrow("内网或本机地址");
});

it("云桌面的网络规则不放假地址，只多开一个问域名的口；Hob 自己的网址按真地址开", async () => {
  const rules = desktopRules(undefined, [], "172.20.0.2").split("\n").map((line) => line.trim());
  expect(rules).toContain("ip daddr { 10.9.0.0/24 } accept;");
  expect(rules).toContain("ip daddr 172.20.0.2 udp dport 53 accept;");
  expect(rules.filter((line) => line.includes("198.18.0.0/15"))).toEqual([expect.stringMatching(/reject;$/)]);
  expect(await ownDoors(["https://inside.example:31443", "https://outside.example:31443"], new Set([31443]))).toEqual([{ address: "192.168.1.8", port: 31443 }]);
});

/** 一个查询：编号 0x1234，问 name 的 type */
const query = (name: string, type = 1) => Buffer.concat([
  Buffer.from([0x12, 0x34, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0]),
  ...name.split(".").map((label) => Buffer.from([label.length, ...Buffer.from(label)])), Buffer.from([0, 0, type, 0, 1]),
]);

it("给桌面答域名：真地址照实给，IPv6 答没有，没这个域名和问不到各有各的说法，看不懂的不理", async () => {
  const outside = (await answerDns(query("outside.example")))!;
  expect([...outside.subarray(0, 12)]).toEqual([0x12, 0x34, 0x81, 0x80, 0, 1, 0, 2, 0, 0, 0, 0]);
  expect(outside.subarray(12, -32)).toEqual(query("outside.example").subarray(12));
  expect([...outside.subarray(-16)]).toEqual([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 93, 184, 216, 35]);
  expect([...(await answerDns(query("inside.example")))!.subarray(-4)]).toEqual([192, 168, 1, 8]);
  const told = async (item: Buffer) => { const reply = (await answerDns(item))!; return [reply[3]! & 15, reply.readUInt16BE(6)]; };
  expect(await told(query("outside.example", 28))).toEqual([0, 0]);
  expect(await told(query("nowhere.example"))).toEqual([3, 0]);
  expect(await told(query("broken.example"))).toEqual([2, 0]);
  const good = query("outside.example"), reply = Buffer.from(good);
  reply[2]! |= 0x80;
  for (const bad of [Buffer.alloc(0), good.subarray(0, 14), good.subarray(0, -1), reply, Buffer.concat([good.subarray(0, 12), Buffer.from([0xc0, 12, 0, 1, 0, 1])])]) expect(await answerDns(bad)).toBeUndefined();
});

it("真的开一个口问一次；一下子问太多的不理，后面照常答", async () => {
  const server = await serveDesktopDns(0), client = createSocket("udp4"), { port } = server.address();
  try {
    let heard = 0, release = () => {};
    const held = new Promise<void>((done) => { release = done; }), real = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string) => { await held; return real(url); });
    client.on("message", () => { heard += 1; });
    for (let n = 0; n < 230; n += 1) client.send(query(`busy${n}.example`), port, "127.0.0.1");
    await new Promise((done) => setTimeout(done, 200));
    release();
    await expect.poll(() => heard).toBeGreaterThan(0);
    await new Promise((done) => setTimeout(done, 200));
    expect(heard).toBeLessThanOrEqual(200);
    client.removeAllListeners("message");
    client.send(query("later.example"), port, "127.0.0.1");
    const [reply] = await once(client, "message") as [Buffer];
    expect(reply.readUInt16BE(6)).toBe(2);
  } finally { client.close(); server.close(); }
});
