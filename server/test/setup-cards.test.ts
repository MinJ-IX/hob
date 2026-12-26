// 主助手在对话里帮用户接电脑、移除电脑：用户点头才做，接好了卡自己收尾。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CardRecord } from "../../shared/types.ts";
import { answerCard } from "../src/actions.ts";
import { publicCardRecord } from "../src/cards.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { watchComputers } from "../src/setup-cards.ts";
import { makeHob, type TestHob } from "./helpers.ts";

let hob: TestHob, told: string[];

const cards = (): CardRecord[] => hob.runtime.store.cards();
const use = async (name: string, params: object): Promise<{ text: string; end: boolean }> => {
  const tool = buildRouterTools(hob.runtime, "hob").find((item) => item.name === name)!;
  const result = await tool.execute("t", params as never, undefined as never, undefined as never, undefined as never) as { content: { text: string }[]; terminate?: boolean };
  return { text: result.content.map(({ text }) => text).join(""), end: result.terminate === true };
};
const press = (card: CardRecord, kind: string) => answerCard(hob.runtime, card.id, { action: { kind } });
/** 从命令里取配对码，照电脑那边的样子来配对 */
const pair = (command: string, hostname: string) => hob.runtime.computers.pair({ code: /(\S+) --install/.exec(command)![1]!, hostname, platform: "linux" });
const comesOnline = (id: string) => (hob.runtime.computers.hub as unknown as { onChange(id: string, online: boolean): void }).onChange(id, true);

beforeEach(() => {
  hob = makeHob(); told = [];
  // 结果交给助手的那句话在这里收下，不去叫模型
  vi.spyOn(hob.runtime.router, "deliverCardAnswer").mockImplementation(async (id) => { told.push(hob.runtime.store.card(id)!.pendingDelivery!.text); });
});
afterEach(() => hob.close());

describe("用户自己运行命令", () => {
  it("卡上给命令；配对、连上来以后卡自己完成，并告诉助手怎么用这台", async () => {
    const said = await use("connect_computer", { computers: [{ name: "书房电脑", system: "unix" }], run_by: "user" });
    expect(said.end).toBe(true);
    const [card] = cards();
    expect(card!.setup).toMatchObject({ kind: "computer", name: "书房电脑", system: "unix" });
    // 命令只给用户看：工具返回里没有
    expect(said.text).not.toContain("connect.mjs");

    const computer = pair(card!.setup!.unix.both, "den")!;
    expect(cards()[0]).toMatchObject({ status: "open", setup: { computer: computer.id, name: "den" } });
    comesOnline(computer.id);
    await vi.waitFor(() => expect(told).toHaveLength(1));
    expect(cards()[0]).toMatchObject({ status: "done", setup: { outcome: "joined" } });
    expect(told[0]).toContain(computer.id);
    // 以后每次断线重连都会再报在线，不重复通知
    comesOnline(computer.id);
    expect(told).toHaveLength(1);
  });

  it("重新获取后旧命令作废；取消后新命令也作废", async () => {
    await use("connect_computer", { computers: [{ name: "a", system: "unix" }], run_by: "user" });
    const first = cards()[0]!.setup!.unix.both;
    expect((await press(cards()[0]!, "renew")).status).toBe(200);
    const second = cards()[0]!.setup!.unix.both;
    expect(second).not.toBe(first);
    expect(pair(first, "x")).toBeUndefined();
    await press(cards()[0]!, "cancel");
    expect(pair(second, "x")).toBeUndefined();
    expect(cards()[0]).toMatchObject({ status: "done", setup: { outcome: "cancelled" } });
    expect(told[0]).toContain("取消");
    expect(hob.runtime.computers.list()).toEqual([]);
  });

  it("再发一张时旧的那张作废，对话里只留一条能用的命令；一次只接一台", async () => {
    await use("connect_computer", { computers: [{ name: "a", system: "unix" }], run_by: "user" });
    const old = cards()[0]!;
    await use("connect_computer", { computers: [{ name: "b", system: "windows" }], run_by: "user" });
    expect(hob.runtime.store.card(old.id)).toMatchObject({ status: "done", setup: { outcome: "replaced" } });
    expect(pair(old.setup!.unix.both, "x")).toBeUndefined();
    expect(cards().filter(({ status }) => status === "open")).toHaveLength(1);
    const many = await use("connect_computer", { computers: [{ name: "a", system: "unix" }, { name: "b", system: "unix" }], run_by: "user" });
    expect(many).toMatchObject({ end: false, text: expect.stringContaining("一次接一台") });
  });

  it("重启以后没配对的卡显示过期；配对过的不动", async () => {
    await use("connect_computer", { computers: [{ name: "a", system: "unix" }], run_by: "user" });
    watchComputers(hob.runtime);
    expect(Date.parse(cards()[0]!.setup!.expiresAt)).toBeLessThanOrEqual(Date.now());
    expect(cards()[0]!.status).toBe("open");
  });
});

describe("助手去运行", () => {
  it("用户同意以前拿不到命令；同意后每台一条，各用一次", async () => {
    const said = await use("connect_computer", { computers: [{ name: "homelab", system: "unix" }, { name: "客厅", system: "windows" }], run_by: "me" });
    expect(said.end).toBe(true);
    expect(said.text + JSON.stringify(publicCardRecord(cards()[0]!))).not.toContain("connect.mjs");
    expect(hob.runtime.computers.list()).toEqual([]);

    await press(cards()[0]!, "confirm");
    expect(cards()[0]!.status).toBe("done");
    const codes = [...told[0]!.matchAll(/(\S+) --install/g)].map((match) => match[1]);
    expect(new Set(codes).size).toBe(2);
    expect(told[0]).toContain("PowerShell");
    expect(pair(told[0]!, "homelab")).toBeTruthy();
    expect(pair(told[0]!, "homelab")).toBeUndefined();
  });

  it("用户不同意就什么都没有；点过的卡不能再点", async () => {
    await use("connect_computer", { computers: [{ name: "homelab", system: "unix" }], run_by: "me" });
    const card = cards()[0]!;
    await press(card, "cancel");
    expect(told).toEqual([expect.stringContaining("没有同意")]);
    expect(told[0]).not.toContain("connect.mjs");
    expect((await press(card, "confirm")).status).not.toBe(200);
    expect(told).toHaveLength(1);
  });
});

describe("改设置", () => {
  const join = (hostname: string) => hob.runtime.computers.pair({ code: hob.runtime.computers.startPairing("https://hob.test").code, hostname, platform: "linux" })!;

  it("改名、限定助手直接生效；没有的助手、没有的电脑说清楚", async () => {
    const { id } = join("studio");
    await use("update_settings", { area: "computers", changes: { id, name: "画图机", assistants: ["hob"] } });
    expect(hob.runtime.computers.list()[0]).toMatchObject({ name: "画图机", assistants: ["hob"] });
    expect((await use("update_settings", { area: "computers", changes: { id, assistants: ["nobody"] } })).text).toContain("nobody");
    expect((await use("update_settings", { area: "computers", changes: { id: "nope", name: "x" } })).text).toContain(id);
  });

  it("移除要用户在卡上确认，确认前那台还在", async () => {
    const { id } = join("studio");
    expect((await use("update_settings", { area: "computers", changes: { id, remove: true } })).end).toBe(true);
    expect(hob.runtime.computers.list()).toHaveLength(1);
    // 同一件事不重复发卡
    expect((await use("update_settings", { area: "computers", changes: { id, remove: true } })).text).toContain("已经有一张");
    await press(cards()[0]!, "confirm");
    expect(hob.runtime.computers.list()).toEqual([]);
    expect(told[0]).toContain("已经移除");
  });
});
