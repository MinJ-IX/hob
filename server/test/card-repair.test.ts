import { describe, expect, it, vi } from "vitest";
import type { HobEvent } from "../../shared/types.ts";
import { deriveItems } from "../src/router.ts";
import { makeHob, text, waitFor } from "./helpers.ts";
import { fileOf, readFileSync } from "./stored-files.ts";

// 一张拍板卡片写到最后一个条目时断了（引号没闭合、也没写 </card>），后面还有正文
const BROKEN = [
  "两家搬家公司都回了报价。",
  "",
  '<card title="搬家公司怎么选" badge="待你定" tone="warning">',
  '<item icon="star" title="蓝鲸搬家" sub="3 人 + 4.2 米厢车，含拆装" value="1280 元" />',
  '<item icon="star" title="青石物流" sub="2 人 + 面包车，拆装另算',
  "",
  "两家都能排到周六上午。",
].join("\n");

const FIXED_CARD = [
  '<card title="搬家公司怎么选" badge="待你定" tone="warning">',
  '<item icon="star" title="蓝鲸搬家" sub="3 人 + 4.2 米厢车，含拆装" value="1280 元" />',
  '<item icon="star" title="青石物流" sub="2 人 + 面包车，拆装另算" value="860 元" />',
  '<choice name="mover" label="定哪家" options="蓝鲸搬家|青石物流" required />',
  "<button primary submit>就这家</button>",
  "</card>",
].join("\n");

describe("写坏的卡片在后台重写，原地换上", () => {
  it("单聊：先按还在写的样子占位，重写好以后同一条回复换成修好的正文，卡片照常建记录；刷新后也是修好的", async () => {
    const hob = makeHob({}, { memory: "off" });
    const events: HobEvent[] = [];
    const stop = hob.runtime.bus.subscribe((event) => events.push(event));
    try {
      vi.spyOn(hob.runtime.push, "send").mockResolvedValue({ sent: 1, removed: 0 });
      hob.faux.setResponses([text(BROKEN), text(`好的。\n\n${FIXED_CARD}`)]);
      await hob.runtime.router.send("hob", { text: "搬家公司定哪家" });
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => hob.runtime.router.items("hob").items.some((item) => item.kind === "assistant" && item.cards?.some(Boolean)));

      const held = events.find((event) => event.type === "item" && event.item.kind === "assistant" && event.item.holdCards?.length);
      expect(held && held.type === "item" ? held.item : undefined).toMatchObject({ text: BROKEN, holdCards: [0] });

      const reply = hob.runtime.router.items("hob").items.find((item) => item.kind === "assistant" && item.text.includes("两家搬家公司"));
      if (!reply || reply.kind !== "assistant") throw new Error("没找到回复");
      expect(reply.text).toBe(`两家搬家公司都回了报价。\n\n${FIXED_CARD}\n\n两家都能排到周六上午。`);
      expect(reply.holdCards).toBeUndefined();
      expect(hob.runtime.store.card(reply.cards![0]!)?.card.header?.title).toBe("搬家公司怎么选");
      // 界面上只有这一条回复，没有多出一条「重写」的消息；重写不进会话、不给模型留写法问题
      expect(hob.runtime.router.items("hob").items.filter((item) => item.kind === "assistant")).toHaveLength(1);
      expect(hob.faux.state.callCount).toBe(2);
      const entries = readFileSync(fileOf(hob.runtime.store.routerLog("hob")), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
      expect(entries.some((entry) => entry.type === "custom_message" && entry.customType === "hob.context")).toBe(false);
      const reloaded = deriveItems(entries).find((item) => item.kind === "assistant" && item.text.includes("两家搬家公司"));
      expect(reloaded?.kind === "assistant" ? reloaded.text : "").toContain('value="860 元"');
    } finally {
      stop();
      hob.close();
    }
  });

  it("重写的还是坏的：照宽松解析显示原文，不占位，写法问题记给模型", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      hob.faux.setResponses([text(BROKEN), text("这张卡片我写不出来。")]);
      await hob.runtime.router.send("hob", { text: "搬家公司定哪家" });
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => readFileSync(fileOf(hob.runtime.store.routerLog("hob")), "utf8").includes("hob.context"));
      const reply = hob.runtime.router.items("hob").items.find((item) => item.kind === "assistant");
      expect(reply?.kind === "assistant" ? reply.text : "").toBe(BROKEN);
      expect(readFileSync(fileOf(hob.runtime.store.routerLog("hob")), "utf8")).toContain("卡片写到一半断了");
    } finally {
      hob.close();
    }
  });

  it("没坏的卡片不重写：只调一次模型", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      hob.faux.setResponses([text(`两家都回了。\n\n${FIXED_CARD}`)]);
      await hob.runtime.router.send("hob", { text: "搬家公司定哪家" });
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => hob.runtime.router.items("hob").items.some((item) => item.kind === "assistant" && item.cards?.some(Boolean)));
      expect(hob.faux.state.callCount).toBe(1);
    } finally {
      hob.close();
    }
  });

  it("群里：同一个条目先占位，重写好以后换成修好的正文并建记录", async () => {
    const hob = makeHob({}, { memory: "off" });
    const events: HobEvent[] = [];
    const stop = hob.runtime.bus.subscribe((event) => events.push(event));
    try {
      vi.spyOn(hob.runtime.push, "send").mockResolvedValue({ sent: 1, removed: 0 });
      const grp = hob.runtime.groups.create({ name: "搬家群", purpose: "搬家", ownerId: "hob", members: ["hob"] });
      hob.faux.setResponses([text(BROKEN), text(FIXED_CARD)]);
      await hob.runtime.groups.send(grp.id, { text: "搬家公司定哪家" });
      await waitFor(() => hob.runtime.groups.items(grp.id).items.some((item) => item.kind === "assistant" && item.cards?.some(Boolean)));
      const held = events.find((event) => event.type === "group-item" && event.item.kind === "assistant" && event.item.holdCards?.length);
      expect(held && held.type === "group-item" ? held.item.holdCards : undefined).toEqual([0]);
      const replies = hob.runtime.groups.items(grp.id).items.filter((item) => item.kind === "assistant");
      expect(replies).toHaveLength(1);
      expect(replies[0]!.text).toContain('value="860 元"');
      expect(replies[0]!.text).toContain("两家都能排到周六上午。");
      if (held?.type === "group-item") expect(replies[0]!.id).toBe(held.item.id);
    } finally {
      stop();
      hob.close();
    }
  });
});
