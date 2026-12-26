import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CardRecord, ChannelLineView, ChannelSetup, ChannelsView } from "../../../shared/types.ts";
import { mockChannels } from "../mock-channels.ts";
import { setupCardsDemo } from "../mock-setup.ts";

const state = vi.hoisted(() => ({ channels: null as ChannelsView | null, channelsError: null as string | null }));
vi.mock("../store.ts", () => ({ useApp: () => state }));

import { SetupCard } from "./SetupCards.tsx";

const line = (patch: Partial<ChannelLineView>): ChannelLineView => ({ id: "ln-1", platform: "telegram", config: {}, secrets: { token: true }, botName: "@demo_bot", createdAt: "2026-12-01T00:00:00Z", status: { state: "online" }, ...patch });
const record = (setup: Partial<ChannelSetup> = {}, status: CardRecord["status"] = "open"): CardRecord => ({
  id: "c-1", owner: { type: "assistant", assistantId: "hob" }, version: 1, status, createdAt: "2026-12-01T00:00:00Z",
  card: { schema: "2.0", body: { elements: [] } },
  setup: { kind: "channel", platform: "telegram", platformName: "Telegram", node: { kind: "assistant", assistantId: "hob" }, nodeName: "Hob", ...setup },
});
const html = (card: CardRecord, readOnly = false) => renderToStaticMarkup(createElement(SetupCard, { record: card, fresh: false, itemId: "i-1", readOnly }));

beforeEach(() => {
  state.channelsError = null;
  state.channels = {
    platforms: [
      { id: "telegram", name: "Telegram", config: [{ key: "token", title: "机器人令牌", sensitive: true, required: true }] },
      { id: "weixin", name: "微信", hasLogin: true, config: [] },
    ],
    lines: [],
  };
});

describe("渠道接入卡", () => {
  it("没有线路时：填令牌的平台给表单，扫码的平台给二维码", () => {
    const form = html(record());
    expect(form).toContain("接入渠道：Telegram");
    expect(form).toContain("对话对象：Hob");
    expect(form).toContain('type="password"');
    expect(form).toContain("保存并继续");
    expect(form).not.toContain("测试连接");
    expect(form).toContain('data-app-card="channel"');
    expect(html(record({ platform: "weixin", platformName: "微信" }))).toContain("正在获取二维码…");
  });

  it("只读时不发起登录、按钮不能点", () => {
    const out = html(record({ platform: "weixin", platformName: "微信" }), true);
    expect(out).not.toContain("二维码");
    expect(out).toMatch(/<button[^>]*disabled=""[^>]*>取消/);
  });

  it("建好线路以后：先配对，认了主人等在线，出错写原因", () => {
    state.channels!.lines = [line({ pairing: { code: "ABCD2345", expiresAt: "2099-01-01T00:00:00Z" } })];
    const pairing = html(record({ line: "ln-1" }));
    expect(pairing).toContain("ABCD2345");
    expect(pairing).toContain("复制配对码");
    const owner = { userId: "1", name: "A", chatId: "1" };
    state.channels!.lines = [line({ owner, status: { state: "connecting" } })];
    expect(html(record({ line: "ln-1" }))).toContain("正在连接…");
    state.channels!.lines = [line({ owner, status: { state: "error", detail: "令牌已作废" } })];
    const failed = html(record({ line: "ln-1" }));
    expect(failed).toContain("令牌已作废");
    expect(failed).not.toContain("正在连接…");
  });

  it("平台不在了、列表没拉到时照实说", () => {
    expect(html(record({ platform: "gone", platformName: "Gone" }))).toContain("该平台已不可用");
    state.channels = null;
    state.channelsError = "网络不通";
    expect(html(record())).toContain("网络不通");
  });

  it("完成后一行", () => {
    const done = html(record({ outcome: "joined" }, "done"));
    expect(done).toContain("已接入渠道「Telegram」，对话对象为「Hob」。");
    expect(done).toContain("渠道设置");
    expect(html(record({ outcome: "joined", nodeName: "" }, "done"))).toContain("尚未选择对话对象");
    expect(html(record({ outcome: "cancelled" }, "done"))).toContain("已取消接入渠道「Telegram」");
    expect(html(record({ outcome: "replaced" }, "done"))).toContain("接入渠道「Telegram」的卡片已由新的取代");
    expect(html(record({ outcome: "removed" }, "done"))).toContain("线路已删除，渠道「Telegram」未接入");
  });

  it("卡上填的令牌只交给服务端，卡片记录里没有", async () => {
    const card = setupCardsDemo("channel-token").card;
    const cards = { [card.id]: card };
    const api = mockChannels({ db: { assistants: [], assistantTopics: [], groups: [], items: {}, groupItems: {}, cards }, emit: () => undefined, L: (zh) => zh, scene: "setup-cards" });
    await api.createChannel({ platform: "telegram", values: { token: "123456:secret-token" }, card: card.id });
    expect((cards[card.id]!.setup as ChannelSetup).line).toBeTruthy();
    expect(JSON.stringify(cards[card.id])).not.toContain("secret-token");
  });
});

describe("电脑接入卡地址选择", () => {
  it("有多个候选地址时显示地址选择与网络提示", () => {
    const card = setupCardsDemo("user").card;
    const out = html(card);
    expect(out).toContain("https://hob-box.tail9a21.ts.net（Tailscale）");
    expect(out).toContain("该电脑需要登录同一个 Tailscale 网络。");
  });

  it("选中 local 地址时提示先开启远程访问；老卡片没有 addresses 时照旧渲染", () => {
    const baseCard = setupCardsDemo("user").card;
    const localCard: CardRecord = {
      ...baseCard,
      setup: {
        ...(baseCard.setup as Extract<CardRecord["setup"], { kind: "computer" }>),
        address: "http://127.0.0.1:30148",
      },
    };
    const localOut = html(localCard);
    expect(localOut).toContain("该地址只能在运行 Hob 的电脑上使用。接入其他电脑前，请先开启远程访问。");
    expect(localOut).toContain("远程访问");

    const { address: _a, addresses: _b, ...legacySetup } = baseCard.setup as Extract<CardRecord["setup"], { kind: "computer" }>;
    const legacyOut = html({ ...baseCard, setup: legacySetup });
    expect(legacyOut).toContain("接入电脑：书房电脑");
    expect(legacyOut).not.toContain("Hob 的地址");
  });
});
