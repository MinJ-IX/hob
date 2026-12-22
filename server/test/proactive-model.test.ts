import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { BACKGROUND_MODEL_CATEGORIES, BACKGROUND_MODEL_FALLBACK, BACKGROUND_MODEL_LABELS } from "../../shared/background.ts";
import { backgroundModelPick, checkModelsPatch } from "../src/models.ts";
import { makeHob } from "./helpers.ts";

const MODELS = [{ id: "chat" }, { id: "mid" }, { id: "work" }];

function proactiveHob(proactive?: { ref: string; thinking: "off" }) {
  return makeHob({}, {
    models: MODELS,
    settings: {
      models: {
        roster: [{ ref: "hob-faux/chat", note: "" }, { ref: "hob-faux/mid", note: "" }, { ref: "hob-faux/work", note: "" }],
        conversation: { ref: "hob-faux/chat", thinking: "off" },
        work: { ref: "hob-faux/work", thinking: "off" },
        ...(proactive ? { background: { proactive } } : {}),
      },
    },
  });
}

describe("主动联系模型", () => {
  it("分类、名称和默认跟随", () => {
    expect(BACKGROUND_MODEL_CATEGORIES).toContain("proactive");
    expect(BACKGROUND_MODEL_LABELS.proactive).toBe("主动联系");
    expect(BACKGROUND_MODEL_FALLBACK.proactive).toBe("conversation");
  });

  it("backgroundModelPick 按主动联系配置选模型，没配就跟随对话模型", async () => {
    const hob = proactiveHob({ ref: "hob-faux/mid", thinking: "off" });
    try {
      await hob.runtime.models.get();
      const settings = hob.runtime.settings.settings.models;
      expect(backgroundModelPick("proactive", settings, hob.runtime.models)?.ref).toBe("hob-faux/mid");
      expect(backgroundModelPick("proactive", { ...settings, background: undefined }, hob.runtime.models)?.ref).toBe("hob-faux/chat");
    } finally { hob.close(); }
  });

  it("checkModelsPatch 校验主动联系模型在名单里", async () => {
    const hob = proactiveHob();
    try {
      await hob.runtime.models.get();
      const current = hob.runtime.settings.settings.models;
      await expect(checkModelsPatch({ models: { background: { proactive: { ref: "hob-faux/mid", thinking: "off" } } } }, current, hob.runtime.models)).resolves.toBeUndefined();
      await expect(checkModelsPatch({ models: { background: { proactive: { ref: "hob-faux/missing", thinking: "off" } } } }, current, hob.runtime.models)).rejects.toThrow("主动联系模型");
    } finally { hob.close(); }
  });

  it("主动联系那一轮用主动联系模型，普通对话和之后一轮回到对话模型", async () => {
    const hob = proactiveHob({ ref: "hob-faux/mid", thinking: "off" });
    try {
      await hob.runtime.models.get();
      const used: string[] = [];
      const step = (_context: unknown, _options: unknown, _state: unknown, model: { provider: string; id: string }) => {
        used.push(`${model.provider}/${model.id}`);
        return fauxAssistantMessage("好。");
      };
      hob.faux.setResponses([step, step, step]);
      await hob.runtime.router.send("hob", { text: "你好" });
      await hob.runtime.router.waitIdle("hob");
      await hob.runtime.router.event("hob", "主动看一眼清单", { proactive: true, userInitiated: true });
      await hob.runtime.router.waitIdle("hob");
      await hob.runtime.router.send("hob", { text: "再说一句" });
      await hob.runtime.router.waitIdle("hob");
      expect(used).toEqual(["hob-faux/chat", "hob-faux/mid", "hob-faux/chat"]);
    } finally { hob.close(); }
  });

  it("没配主动联系模型时主动联系也用对话模型", async () => {
    const hob = proactiveHob();
    try {
      await hob.runtime.models.get();
      const used: string[] = [];
      const step = (_context: unknown, _options: unknown, _state: unknown, model: { provider: string; id: string }) => {
        used.push(`${model.provider}/${model.id}`);
        return fauxAssistantMessage("好。");
      };
      hob.faux.setResponses([step]);
      await hob.runtime.router.event("hob", "主动看一眼清单", { proactive: true, userInitiated: true });
      await hob.runtime.router.waitIdle("hob");
      expect(used).toEqual(["hob-faux/chat"]);
    } finally { hob.close(); }
  });
});
