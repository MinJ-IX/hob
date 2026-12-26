import type { NetworkInterfaceInfo } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { checkAddress } from "../src/computers/cli-connect.ts";
import { hobAddresses, pickHobAddress } from "../src/hob-address.ts";
import { createApp } from "../src/http.ts";
import { answerConfirmCard, answerSetupCard, askComputer, askConfirm } from "../src/setup-cards.ts";
import type { TailscaleExec } from "../src/tailscale.ts";
import { makeHob, type TestHob } from "./helpers.ts";

const TS_HOST = "studio.tail1234.ts.net";
const RUNNING = JSON.stringify({ BackendState: "Running", Self: { DNSName: `${TS_HOST}.` } });

function makeTsExec(): TailscaleExec {
  return async (_file, args) => {
    if (args[0] === "status") return { stdout: RUNNING, stderr: "" };
    if (args[0] === "serve" && args[1] === "status") return { stdout: "{}", stderr: "" };
    return { stdout: "", stderr: "" };
  };
}

function iface(address: string, internal = false, family: "IPv4" | "IPv6" = "IPv4"): NetworkInterfaceInfo {
  return {
    address,
    netmask: "255.255.255.0",
    family,
    mac: "00:00:00:00:00:00",
    internal,
    cidr: `${address}/24`,
  } as NetworkInterfaceInfo;
}

describe("hobAddresses 与接入电脑地址选择", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  function setup(overrides: Parameters<typeof makeHob>[0] = {}, options: Parameters<typeof makeHob>[1] = {}): TestHob {
    const hob = makeHob(overrides, options);
    cleanups.push(async () => {
      await hob.runtime.apps.close();
      hob.close();
    });
    return hob;
  }

  it("checkAddress 允许 http 的 *.local 地址", () => {
    expect(checkAddress("http://studio.local:30148/")).toBe("http://studio.local:30148");
    expect(() => checkAddress("http://studio.example.com:30148")).toThrow();
  });

  it("排序、去重、过滤网卡与类型判断（https 在前，local 在后，funnel 下 *.ts.net 为 public）", async () => {
    const hob = setup({ host: "0.0.0.0", port: 30148 }, { tailscale: { exec: makeTsExec(), inContainer: () => false } });
    await hob.runtime.tailscale.setMode("serve");
    hob.runtime.channels.setPublicUrl("https://hob.example.com");

    const ifaces = () => ({
      lo0: [iface("127.0.0.1", true)],
      en0: [iface("192.168.1.50"), iface("fe80::1", false, "IPv6")],
      utun3: [iface("100.64.10.2")],
      docker0: [iface("172.17.0.1")],
      "br-abc": [iface("172.18.0.1")],
      veth123: [iface("172.18.0.2")],
      virbr0: [iface("192.168.122.1")],
    });

    const list = hobAddresses(hob.runtime, "http://127.0.0.1:30148", { interfaces: ifaces, inContainer: () => false });
    expect(list).toEqual([
      { url: "https://hob.example.com", kind: "public" },
      { url: `https://${TS_HOST}`, kind: "tailscale" },
      { url: "http://192.168.1.50:30148", kind: "lan" },
      { url: "http://100.64.10.2:30148", kind: "tailscale" },
      { url: "http://127.0.0.1:30148", kind: "local" },
    ]);

    // 切到 funnel 后，自己的 *.ts.net 变成 public
    await hob.runtime.tailscale.setMode("funnel");
    const funnelList = hobAddresses(hob.runtime, "http://studio.local:30148", { interfaces: () => ({}), inContainer: () => false });
    expect(funnelList).toEqual([
      { url: "https://hob.example.com", kind: "public" },
      { url: `https://${TS_HOST}`, kind: "public" },
      { url: "http://studio.local:30148", kind: "lan" },
    ]);

    // 容器里不扫宿主机网卡
    const containerList = hobAddresses(hob.runtime, "http://127.0.0.1:30148", { interfaces: ifaces, inContainer: () => true });
    expect(containerList.some((a) => a.url.includes("192.168.1.50"))).toBe(false);
  });

  it("多用户或配了 HOB_WEBHOOK_BASE_URL 时只返回那一个地址", () => {
    const multi = setup(
      { host: "0.0.0.0", multiUser: { url: "https://multi.example.com" } },
      { env: { HOB_WEBHOOK_BASE_URL: "https://multi.example.com/u/u_123" } },
    );
    expect(hobAddresses(multi.runtime, "http://192.168.1.50:30148")).toEqual([
      { url: "https://multi.example.com/u/u_123", kind: "public" },
    ]);

    const fixed = setup(
      { host: "0.0.0.0" },
      { env: { HOB_WEBHOOK_BASE_URL: "https://fixed.example.com" } },
    );
    expect(hobAddresses(fixed.runtime, "http://192.168.1.50:30148")).toEqual([
      { url: "https://fixed.example.com", kind: "public" },
    ]);
  });

  it("没有任何可用地址时给出明确报错", () => {
    const hob = setup({ host: "127.0.0.1" });
    expect(() => pickHobAddress(hob.runtime, "http://hob.example.com")).toThrow(
      "当前打开 Hob 的地址不能用于接入电脑，请改用 https 地址或 IP 地址打开 Hob 后重试。",
    );
  });

  it("POST /api/computers/pairings 支持指定候选地址，不在候选中返回 400", async () => {
    const hob = setup({ host: "127.0.0.1", port: 30148 }, { tailscale: { exec: makeTsExec(), inContainer: () => false } });
    await hob.runtime.tailscale.setMode("serve");
    const app = createApp(hob.runtime, { home: hob.home });
    const login = await app.request("http://127.0.0.1:30148/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "test" }),
    });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;

    // 默认选第一个（https 的 Tailscale 地址排在 127.0.0.1 前面）
    const defRes = await app.request("http://127.0.0.1:30148/api/computers/pairings", {
      method: "POST",
      headers: { cookie, host: "127.0.0.1:30148" },
    });
    expect(defRes.status).toBe(201);
    const defBody = await defRes.json() as { address: string; addresses: Array<{ url: string; kind: string }>; unix: { connect: string } };
    expect(defBody.address).toBe(`https://${TS_HOST}`);
    expect(defBody.addresses.map((a) => a.url)).toEqual([`https://${TS_HOST}`, "http://127.0.0.1:30148"]);
    expect(defBody.unix.connect).toContain(`https://${TS_HOST}`);

    // 显式选择候选里的第二个地址
    const pickRes = await app.request("http://127.0.0.1:30148/api/computers/pairings", {
      method: "POST",
      headers: { cookie, host: "127.0.0.1:30148", "content-type": "application/json" },
      body: JSON.stringify({ address: "http://127.0.0.1:30148" }),
    });
    expect(pickRes.status).toBe(201);
    const pickBody = await pickRes.json() as { address: string; unix: { connect: string } };
    expect(pickBody.address).toBe("http://127.0.0.1:30148");
    expect(pickBody.unix.connect).toContain("http://127.0.0.1:30148");

    // 非候选地址返回 400
    const badRes = await app.request("http://127.0.0.1:30148/api/computers/pairings", {
      method: "POST",
      headers: { cookie, host: "127.0.0.1:30148", "content-type": "application/json" },
      body: JSON.stringify({ address: "https://evil.example.com" }),
    });
    expect(badRes.status).toBe(400);
  });

  it("对话接入卡 renew 支持切换地址，CONFIRMED computers.pair 附带备选地址说明", async () => {
    const hob = setup({ host: "127.0.0.1", port: 30148 }, { tailscale: { exec: makeTsExec(), inContainer: () => false } });
    await hob.runtime.tailscale.setMode("serve");

    await askComputer(hob.runtime, "hob", undefined, { name: "工作站", system: "unix" });
    const card = hob.runtime.store.cards().find((c) => c.setup?.kind === "computer")!;
    expect(card.setup?.kind).toBe("computer");
    if (card.setup?.kind === "computer") {
      expect(card.setup.address).toBe(`https://${TS_HOST}`);
      expect(card.setup.addresses?.length).toBe(2);
    }

    // renew 切换到 127.0.0.1
    const renewed = await answerSetupCard(hob.runtime, card, { action: { kind: "renew", address: "http://127.0.0.1:30148" }, button_text: "重新获取" });
    expect(renewed.status).toBe(200);
    const updatedCard = (renewed.body as { card: typeof card }).card;
    if (updatedCard.setup?.kind === "computer") {
      expect(updatedCard.setup.address).toBe("http://127.0.0.1:30148");
      expect(updatedCard.setup.unix.both).toContain("http://127.0.0.1:30148");
    }

    // renew 非候选地址返回 400
    const badRenew = await answerSetupCard(hob.runtime, card, { action: { kind: "renew", address: "https://evil.example.com" }, button_text: "重新获取" });
    expect(badRenew.status).toBe(400);

    // CONFIRMED["computers.pair"] 返回写明使用的地址和备选地址
    await askConfirm(hob.runtime, "hob", undefined, {
      action: "computers.pair",
      args: { computers: [{ name: "服务器", system: "unix" }] },
      title: "接入电脑：服务器",
      lines: ["- 服务器"],
      button: "接入",
    });
    const confirmCard = hob.runtime.store.cards().find((c) => c.confirm?.action === "computers.pair")!;
    let deliveredText = "";
    hob.runtime.router.deliverCardAnswer = async (cardId) => {
      deliveredText = hob.runtime.store.card(cardId)?.pendingDelivery?.text ?? "";
    };
    const confirmed = await answerConfirmCard(hob.runtime, confirmCard, { action: { kind: "confirm" }, button_text: "接入" });
    expect(confirmed.status).toBe(200);
    expect(deliveredText).toContain(`https://${TS_HOST}`);
    expect(deliveredText).toContain("http://127.0.0.1:30148");
  });
});
