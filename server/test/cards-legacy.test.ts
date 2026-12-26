import { describe, expect, it } from "vitest";
import { fileOf, readFileSync } from "./stored-files.ts";
import type { CardRecord, Item } from "../../shared/types.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { buildSystemPrompt } from "../src/prompt.ts";
import { makeHob, text } from "./helpers.ts";

const card = (id: string): CardRecord => ({
  id,
  owner: { type: "assistant", assistantId: "hob" },
  card: { schema: "2.0", header: { title: "出行偏好" }, body: { elements: [{ tag: "form", name: "trip", elements: [
    { tag: "input", name: "days", label: "天数", required: true },
    { tag: "button", text: "按这个排", type: "primary_filled", form_action_type: "submit" },
  ] }] } },
  status: "open",
  createdAt: "2026-01-01T00:00:00.000Z",
});

describe("send_card 退场以后", () => {
  it("工具清单里没有 send_card（单聊和群里都没有），系统提示词也不再讲它", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const names = buildRouterTools(hob.runtime, "hob").map((tool) => tool.name);
      expect(names).not.toContain("send_card");
      expect(buildRouterTools(hob.runtime, "hob", { groupId: "g-none" }).map((tool) => tool.name)).not.toContain("send_card");
      const prompt = buildSystemPrompt(hob.runtime.store, "hob", { timezone: "Asia/Shanghai", aboutYou: { name: "", language: "", notes: "" }, memory: "off" });
      expect(prompt).not.toContain("send_card");
      expect(prompt).toContain("<card");
    } finally {
      hob.close();
    }
  });

  it("对话里已有的旧卡片照旧显示、照样能提交；给模型看的历史是摘要，不报错", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      // 升级前 send_card 落下的卡片：时间线里一条 kind:"card"，记录在 cards.json
      await hob.runtime.router.addCard("hob", card("c-legacy"));
      const page = hob.runtime.router.items("hob");
      const item = page.items.find((entry) => entry.kind === "card") as Extract<Item, { kind: "card" }> | undefined;
      expect(item?.cardId).toBe("c-legacy");
      expect(page.cards?.map((entry) => entry.id)).toEqual(["c-legacy"]);
      // 之后用户又说了话、模型回复：会话里有旧的 send_card 调用也不影响
      hob.faux.setResponses([text("收到，接着办。")]);
      await hob.runtime.router.send("hob", { text: "继续" });
      await hob.runtime.router.waitIdle("hob");
      expect(hob.runtime.router.items("hob").items.some((entry) => entry.kind === "assistant" && entry.text.includes("接着办"))).toBe(true);
      const { answerCard } = await import("../src/actions.ts");
      const answered = await answerCard(hob.runtime, "c-legacy", { action: { tag: "button" }, button_text: "按这个排", form_value: { days: "3" } });
      expect(answered.status).toBe(200);
      expect(hob.runtime.store.card("c-legacy")).toMatchObject({ status: "done", result: { buttonText: "按这个排", fields: { days: "3" } } });
      hob.faux.setResponses([text("收到偏好，我开始排了。")]);
      await hob.runtime.router.waitIdle("hob");
      const transcript = readFileSync(fileOf(hob.runtime.store.routerLog("hob")), "utf8");
      expect(transcript).toContain("[hob-event] 用户在卡片「出行偏好」上点了「按这个排」，填写的内容：");
      expect(transcript).toContain("- 天数：3");
    } finally {
      hob.close();
    }
  });
});
