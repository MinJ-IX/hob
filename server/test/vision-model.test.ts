import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { checkModelsPatch, jobModel } from "../src/models.ts";
import { describeImages, visionModelRef } from "../src/vision.ts";
import { makeHob } from "./helpers.ts";

function fakeCompleteMessage(model: Model<any>, content: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: content }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const MODELS: { id: string; input: ("text" | "image")[] }[] = [
  { id: "chat", input: ["text"] },
  { id: "see", input: ["text", "image"] },
];

function visionHob(vision?: { ref: string; thinking: "off" }) {
  return makeHob({}, {
    models: MODELS,
    settings: {
      models: {
        roster: [{ ref: "hob-faux/chat", note: "" }, { ref: "hob-faux/see", note: "" }],
        conversation: { ref: "hob-faux/chat", thinking: "off" },
        work: { ref: "hob-faux/chat", thinking: "off" },
        ...(vision ? { vision } : {}),
      },
    },
  });
}

describe("视图模型", () => {
  it("设置里选了能看图的模型才算可用，没选或选了不能看图的都不启用", async () => {
    const hob = visionHob({ ref: "hob-faux/see", thinking: "off" });
    try {
      await hob.runtime.models.get();
      const settings = hob.runtime.settings.settings.models;
      expect(visionModelRef(settings, hob.runtime.models)).toBe("hob-faux/see");
      expect(visionModelRef({ ...settings, vision: undefined }, hob.runtime.models)).toBeUndefined();
      expect(visionModelRef({ ...settings, vision: { ref: "hob-faux/chat", thinking: "off" } }, hob.runtime.models)).toBeUndefined();
    } finally {
      hob.close();
    }
  });

  it("checkModelsPatch 校验视图模型须在名单里且支持图片输入", async () => {
    const hob = visionHob();
    try {
      await hob.runtime.models.get();
      const current = hob.runtime.settings.settings.models;
      await expect(checkModelsPatch({ models: { vision: { ref: "hob-faux/chat", thinking: "off" } } }, current, hob.runtime.models)).rejects.toThrow("不支持图片输入");
      await expect(checkModelsPatch({ models: { vision: { ref: "hob-faux/see", thinking: "off" } } }, current, hob.runtime.models)).resolves.toBeUndefined();
      await expect(checkModelsPatch({ models: { vision: { ref: "hob-faux/missing", thinking: "off" } } }, current, hob.runtime.models)).rejects.toThrow("不在模型列表中");
    } finally {
      hob.close();
    }
  });

  it("保存和清空视图模型设置", () => {
    const hob = visionHob();
    try {
      const store = hob.runtime.settings;
      let saved = store.patch(store.get().revision, { models: { vision: { ref: "hob-faux/see", thinking: "off" } } });
      expect(saved?.settings.models.vision).toEqual({ ref: "hob-faux/see", thinking: "off" });
      saved = store.patch(store.get().revision, { models: { vision: { ref: "", thinking: "off" } } });
      expect(saved?.settings.models.vision).toBeUndefined();
    } finally {
      hob.close();
    }
  });

  it("describeImages 调视图模型并把用量记在 vision 来源下", async () => {
    const hob = visionHob({ ref: "hob-faux/see", thinking: "off" });
    try {
      await hob.runtime.models.get();
      const piRuntime = await hob.runtime.pi.runtime();
      const calls: { model: string; content: unknown }[] = [];
      vi.spyOn(piRuntime, "completeSimple").mockImplementation((async (model: Model<any>, context: any) => {
        calls.push({ model: `${model.provider}/${model.id}`, content: context.messages.at(-1).content });
        return fakeCompleteMessage(model, "一碗红烧肉。");
      }) as typeof piRuntime.completeSimple);
      const text = await describeImages(hob.runtime, "hob", [{ type: "image", data: PNG.toString("base64"), mimeType: "image/png" }]);
      expect(text).toContain("[视图模型图片描述]");
      expect(text).toContain("一碗红烧肉。");
      expect(calls[0].model).toBe("hob-faux/see");
      expect((calls[0].content as { type: string }[]).some((block) => block.type === "image")).toBe(true);
      const usage = readFileSync(join(hob.home, "system", "background-usage.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
      expect(usage.at(-1)).toMatchObject({ source: "vision", model: "see", assistantId: "hob" });
    } finally {
      hob.close();
    }
  });

  it("对话模型看不了图时，把图片交给视图模型转成文字给主模型", async () => {
    const hob = visionHob({ ref: "hob-faux/see", thinking: "off" });
    try {
      const png = join(hob.home, "assistants", "hob", "files", "uploads", "u-abc123-饭.png");
      mkdirSync(join(hob.home, "assistants", "hob", "files", "uploads"), { recursive: true });
      writeFileSync(png, PNG);
      const piRuntime = await hob.runtime.pi.runtime();
      vi.spyOn(piRuntime, "completeSimple").mockImplementation((async (model: Model<any>) => fakeCompleteMessage(model, "图片里是一碗红烧肉。")) as typeof piRuntime.completeSimple);
      let seen: unknown;
      hob.faux.setResponses([
        (context: any) => {
          seen = context.messages.at(-1)?.content;
          return fauxAssistantMessage("是红烧肉。");
        },
      ]);
      await hob.runtime.router.send("hob", { text: "我吃的啥", files: [png] });
      await hob.runtime.router.waitIdle("hob");
      const text = JSON.stringify(seen);
      expect(text).toContain("图片里是一碗红烧肉。");
      expect(text).toContain(png);
      expect((Array.isArray(seen) ? seen : []).some((part: any) => part?.type === "image")).toBe(false);
    } finally {
      hob.close();
    }
  });

  it("任务带图片时，设了视图模型就沿用任务模型，不另换能看图的模型", async () => {
    const hob = visionHob({ ref: "hob-faux/see", thinking: "off" });
    try {
      await hob.runtime.models.get();
      const settings = hob.runtime.settings.settings.models;
      const assistant = hob.runtime.store.assistant("hob")!;
      const withVision = jobModel({ settings, assistant, catalog: hob.runtime.models, hasImages: true });
      expect(withVision.model.ref).toBe("hob-faux/chat");
      expect(withVision.modelReason).toBeUndefined();
      const withoutVision = jobModel({ settings: { ...settings, vision: undefined }, assistant, catalog: hob.runtime.models, hasImages: true });
      expect(withoutVision.model.ref).toBe("hob-faux/see");
    } finally {
      hob.close();
    }
  });
});
