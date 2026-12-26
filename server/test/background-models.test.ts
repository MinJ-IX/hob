import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import {
  BACKGROUND_MODEL_CATEGORIES,
  BACKGROUND_MODEL_FALLBACK,
  BACKGROUND_MODEL_LABELS,
  configuredBackgroundModels,
  mergeBackgroundModels,
  savedBackgroundModel,
} from "../../shared/background.ts";
import type { Assistant, BackgroundModelCategory, ModelInfo, ModelSettings } from "../../shared/types.ts";
import { repairCards } from "../src/card-repair.ts";
import { backgroundModelPick, checkModelsPatch, type ModelCatalog } from "../src/models.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { SettingsStore, defaultSettings } from "../src/settings.ts";
import { UsageService } from "../src/usage.ts";
import type { UsagePrices } from "../src/usage-prices.ts";
import { makeHob, waitFor } from "./helpers.ts";
import { rmSync, writeFileSync } from "./stored-files.ts";

function fakeInfo(ref: string, reasoning = false): ModelInfo {
  const slash = ref.indexOf("/");
  return {
    ref,
    provider: ref.slice(0, slash),
    id: ref.slice(slash + 1),
    name: ref,
    reasoning,
    thinkingLevels: reasoning ? ["off", "low", "medium", "high"] : ["off"],
    input: ["text"],
    contextWindow: 128_000,
    maxTokens: 8_192,
    cost: { input: 0, output: 0 },
  };
}

function fakeCatalog(refs: Array<string | { ref: string; reasoning?: boolean }>): ModelCatalog {
  const list = refs.map((item) => (typeof item === "string" ? fakeInfo(item) : fakeInfo(item.ref, item.reasoning)));
  return {
    get: async () => list,
    find: (ref: string) => list.find((item) => item.ref === ref),
    current: (ref: string) => list.find((item) => item.ref === ref),
  } as unknown as ModelCatalog;
}

function baseModels(overrides: Partial<ModelSettings> = {}): ModelSettings {
  return {
    roster: [
      { ref: "p/conv", note: "" },
      { ref: "p/work", note: "" },
      { ref: "p/cheap", note: "" },
      { ref: "p/assistant-conv", note: "" },
      { ref: "p/assistant-work", note: "" },
    ],
    conversation: { ref: "p/conv", thinking: "low" },
    work: { ref: "p/work", thinking: "high" },
    ...overrides,
  };
}

const assistantWithOverride = {
  id: "writer",
  name: "写作助手",
  duty: "写作",
  primary: false,
  models: {
    conversation: { ref: "p/assistant-conv", thinking: "medium" },
    work: { ref: "p/assistant-work", thinking: "high" },
  },
} as Assistant;

describe("background model data & resolution", () => {
  it("每个后台分类在单独选了 / 没选 / 选的模型不可用三种情况下都解析正确", () => {
    const catalog = fakeCatalog([
      { ref: "p/conv", reasoning: true },
      { ref: "p/work", reasoning: true },
      { ref: "p/cheap", reasoning: true },
      { ref: "p/assistant-conv", reasoning: true },
      { ref: "p/assistant-work", reasoning: true },
    ]);

    for (const category of BACKGROUND_MODEL_CATEGORIES) {
      const isWorkFallback = BACKGROUND_MODEL_FALLBACK[category] === "work";

      // 1. 单独选了且可用 -> 用所选模型
      const warnSelected = vi.fn();
      const selected = backgroundModelPick(
        category,
        baseModels({ background: { [category]: { ref: "p/cheap", thinking: "medium" } } }),
        catalog,
        { assistant: assistantWithOverride, warn: warnSelected },
      );
      expect(selected).toEqual({ ref: "p/cheap", thinking: "medium" });
      expect(warnSelected).not.toHaveBeenCalled();

      // 2. 没选 -> assist/upkeep 跟随对话模型，feed 跟随任务执行模型
      const warnFollow = vi.fn();
      const followAssistant = backgroundModelPick(category, baseModels(), catalog, {
        assistant: assistantWithOverride,
        warn: warnFollow,
      });
      expect(followAssistant).toEqual(
        isWorkFallback
          ? { ref: "p/assistant-work", thinking: "high" }
          : { ref: "p/assistant-conv", thinking: "medium" },
      );
      const followGlobal = backgroundModelPick(category, baseModels(), catalog, {
        warn: warnFollow,
      });
      expect(followGlobal).toEqual(
        isWorkFallback
          ? { ref: "p/work", thinking: "high" }
          : { ref: "p/conv", thinking: "low" },
      );
      expect(warnFollow).not.toHaveBeenCalled();

      // 3. 选的模型不可用 -> 退回该分类默认模型，并记一条警告日志
      const warnUnavailable = vi.fn();
      const fallback = backgroundModelPick(
        category,
        baseModels({
          roster: [...baseModels().roster, { ref: "gone/deleted", note: "" }],
          background: { [category]: { ref: "gone/deleted", thinking: "off" } },
        }),
        catalog,
        { assistant: assistantWithOverride, warn: warnUnavailable },
      );
      expect(fallback).toEqual(
        isWorkFallback
          ? { ref: "p/assistant-work", thinking: "high" }
          : { ref: "p/assistant-conv", thinking: "medium" },
      );
      expect(warnUnavailable).toHaveBeenCalledOnce();
      expect(warnUnavailable.mock.calls[0]?.[0]).toContain(BACKGROUND_MODEL_LABELS[category]);
      expect(warnUnavailable.mock.calls[0]?.[0]).toContain("gone/deleted");
      const expectedFallbackLabel =
        BACKGROUND_MODEL_FALLBACK[category] === "work"
          ? "任务执行模型"
          : BACKGROUND_MODEL_FALLBACK[category] === "session"
            ? "当前会话模型"
            : "对话模型";
      expect(warnUnavailable.mock.calls[0]?.[0]).toContain(expectedFallbackLabel);
    }
  });

  it("maxThinking 将动态判断的思考档收至不超过 low，同时保留更低的档位", () => {
    const catalog = fakeCatalog([
      { ref: "p/work", reasoning: true },
      { ref: "p/cheap", reasoning: true },
      { ref: "p/plain", reasoning: false },
    ]);
    const models = baseModels({
      roster: [...baseModels().roster, { ref: "p/plain", note: "" }],
    });

    // 未单独选 feed -> 跟随 work（high），判断收至 low
    expect(backgroundModelPick("feed", models, catalog, { maxThinking: "low" })).toEqual({
      ref: "p/work",
      thinking: "low",
    });

    // 单独选 feed 且思考为 medium -> 判断收至 low
    expect(
      backgroundModelPick("feed", { ...models, background: { feed: { ref: "p/cheap", thinking: "medium" } } }, catalog, {
        maxThinking: "low",
      }),
    ).toEqual({ ref: "p/cheap", thinking: "low" });

    // 单独选 feed 且思考为 off -> 保持 off，不抬高到 low
    expect(
      backgroundModelPick("feed", { ...models, background: { feed: { ref: "p/cheap", thinking: "off" } } }, catalog, {
        maxThinking: "low",
      }),
    ).toEqual({ ref: "p/cheap", thinking: "off" });

    // 非推理模型 -> 落到 off
    expect(
      backgroundModelPick("feed", { ...models, background: { feed: { ref: "p/plain", thinking: "high" } } }, catalog, {
        maxThinking: "low",
      }),
    ).toEqual({ ref: "p/plain", thinking: "off" });
  });

  it("旧设置文件（只有 conversation/work/suggest）读进来后 suggest 并入 assist，其余分类走各自默认", () => {
    const home = mkdtempSync(join(tmpdir(), "hob-bg-models-legacy-"));
    try {
      const base = defaultSettings("Asia/Shanghai");
      mkdirSync(join(home, "system"), { recursive: true });
      writeFileSync(
        join(home, "system", "settings.json"),
        JSON.stringify({
          revision: 3,
          settings: {
            ...base,
            models: {
              roster: [
                { ref: "p/conv", note: "" },
                { ref: "p/work", note: "" },
                { ref: "p/cheap", note: "" },
              ],
              conversation: { ref: "p/conv", thinking: "low" },
              work: { ref: "p/work", thinking: "high" },
              suggest: { ref: "p/cheap", thinking: "off" },
            },
          },
        }),
      );

      const store = new SettingsStore(home);
      expect(store.settings.models.suggest).toEqual({ ref: "p/cheap", thinking: "off" });
      expect(store.settings.models.background).toEqual({ assist: { ref: "p/cheap", thinking: "off" } });
      expect(savedBackgroundModel(store.settings.models, "assist")).toEqual({ ref: "p/cheap", thinking: "off" });
      expect(savedBackgroundModel(store.settings.models, "feed")).toBeUndefined();
      expect(savedBackgroundModel(store.settings.models, "upkeep")).toBeUndefined();

      const catalog = fakeCatalog([
        { ref: "p/conv", reasoning: true },
        { ref: "p/work", reasoning: true },
        { ref: "p/cheap", reasoning: false },
      ]);
      expect(backgroundModelPick("assist", store.settings.models, catalog, { thinking: "off" })).toEqual({
        ref: "p/cheap",
        thinking: "off",
      });
      expect(backgroundModelPick("feed", store.settings.models, catalog)).toEqual({
        ref: "p/work",
        thinking: "high",
      });
      expect(backgroundModelPick("upkeep", store.settings.models, catalog, { thinking: "off" })).toEqual({
        ref: "p/conv",
        thinking: "off",
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("SettingsStore.patch 支持局部更新、清空与 suggest 双向同步", () => {
    const home = mkdtempSync(join(tmpdir(), "hob-bg-models-patch-"));
    try {
      const store = new SettingsStore(home);
      const saved1 = store.patch(store.get().revision, {
        models: {
          roster: [
            { ref: "p/conv", note: "" },
            { ref: "p/work", note: "" },
            { ref: "p/cheap", note: "" },
            { ref: "p/fast", note: "" },
          ],
          conversation: { ref: "p/conv", thinking: "off" },
          work: { ref: "p/work", thinking: "medium" },
          background: {
            assist: { ref: "p/cheap", thinking: "off" },
            upkeep: { ref: "p/fast", thinking: "off" },
          },
        },
      })!;
      expect(saved1.settings.models.background).toEqual({
        assist: { ref: "p/cheap", thinking: "off" },
        upkeep: { ref: "p/fast", thinking: "off" },
      });
      expect(saved1.settings.models.suggest).toEqual({ ref: "p/cheap", thinking: "off" });

      // 局部补丁只改 feed，不冲掉已有的 assist 和 upkeep
      const saved2 = store.patch(saved1.revision, {
        models: { background: { feed: { ref: "p/fast", thinking: "low" } } },
      })!;
      expect(saved2.settings.models.background).toEqual({
        assist: { ref: "p/cheap", thinking: "off" },
        feed: { ref: "p/fast", thinking: "low" },
        upkeep: { ref: "p/fast", thinking: "off" },
      });

      // 清空 assist 时，background.assist 和 suggest 同步清空
      const saved3 = store.patch(saved2.revision, {
        models: { background: { assist: { ref: "", thinking: "off" } } },
      })!;
      expect(saved3.settings.models.suggest).toBeUndefined();
      expect(saved3.settings.models.background).toEqual({
        feed: { ref: "p/fast", thinking: "low" },
        upkeep: { ref: "p/fast", thinking: "off" },
      });

      // 通过旧字段 suggest 设置再清空，同样同步到 background.assist
      const saved4 = store.patch(saved3.revision, {
        models: { suggest: { ref: "p/cheap", thinking: "off" } },
      })!;
      expect(saved4.settings.models.background?.assist).toEqual({ ref: "p/cheap", thinking: "off" });
      const saved5 = store.patch(saved4.revision, {
        models: { suggest: { ref: "", thinking: "off" } },
      })!;
      expect(saved5.settings.models.background?.assist).toBeUndefined();
      expect(saved5.settings.models.suggest).toBeUndefined();

      // 从名单移走 p/fast 后，指向它的后台分类自动清回默认跟随
      const saved6 = store.patch(saved5.revision, {
        models: {
          roster: [
            { ref: "p/conv", note: "" },
            { ref: "p/work", note: "" },
            { ref: "p/cheap", note: "" },
          ],
        },
      })!;
      expect(saved6.settings.models.background).toBeUndefined();

      // 非法键名报错（含已废弃的细粒度键名）
      expect(() =>
        store.patch(saved6.revision, {
          models: { background: { followUp: { ref: "p/cheap", thinking: "off" } } as Partial<Record<BackgroundModelCategory, { ref: string; thinking: "off" }>> },
        }),
      ).toThrow(/后台功能模型不支持字段 followUp/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("checkModelsPatch 校验 background 的分类键名、名单与可用性", async () => {
    const current = baseModels();
    const catalog = fakeCatalog(["p/conv", "p/work"]); // p/cheap 不可用
    await expect(
      checkModelsPatch(
        { models: { background: { feed: { ref: "p/conv", thinking: "off" } } } },
        current,
        catalog,
      ),
    ).resolves.toBeUndefined();

    await expect(
      checkModelsPatch(
        { models: { background: { feed: { ref: "p/not-in-roster", thinking: "off" } } } },
        current,
        catalog,
      ),
    ).rejects.toThrow(/动态模型 p\/not-in-roster 不在模型列表中/);

    await expect(
      checkModelsPatch(
        { models: { background: { feed: { ref: "p/cheap", thinking: "off" } } } },
        current,
        catalog,
      ),
    ).rejects.toThrow(/动态模型 p\/cheap 当前不可用/);

    await expect(
      checkModelsPatch(
        { models: { background: { bogus: { ref: "p/conv", thinking: "off" } } as never } },
        current,
        catalog,
      ),
    ).rejects.toThrow(/后台功能模型不支持字段 bogus/);
  });

  it("shared helpers 正确合并与提取后台模型配置", () => {
    const merged = mergeBackgroundModels(
      { suggest: { ref: "p/cheap", thinking: "off" } },
      { background: { upkeep: { ref: "p/conv", thinking: "off" } } },
    );
    expect(merged).toEqual({
      assist: { ref: "p/cheap", thinking: "off" },
      upkeep: { ref: "p/conv", thinking: "off" },
    });
    expect(configuredBackgroundModels({ background: merged })).toEqual(merged);
  });
});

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

describe("background model call sites", () => {
  it("assist 与 upkeep 各调用点按分类选模型，并在未设或不可用时正确退回", async () => {
    const hob = makeHob({}, {
      followUpSuggestions: true,
      memory: "off",
      models: [{ id: "conv" }, { id: "work" }, { id: "assist-m" }, { id: "upkeep-m" }, { id: "group-conv" }],
      settings: {
        models: {
          roster: [
            { ref: "hob-faux/conv", note: "" },
            { ref: "hob-faux/work", note: "" },
            { ref: "hob-faux/assist-m", note: "" },
            { ref: "hob-faux/upkeep-m", note: "" },
            { ref: "hob-faux/group-conv", note: "" },
            { ref: "gone/missing", note: "" },
          ],
          conversation: { ref: "hob-faux/conv", thinking: "off" },
          work: { ref: "hob-faux/work", thinking: "off" },
          background: {
            assist: { ref: "hob-faux/assist-m", thinking: "off" },
            upkeep: { ref: "hob-faux/upkeep-m", thinking: "off" },
          },
        },
      },
    });
    try {
      const piRuntime = await hob.runtime.pi.runtime();
      const seenModels: string[] = [];
      const spy = vi.spyOn(piRuntime, "completeSimple").mockImplementation((async (model: Model<any>) => {
        seenModels.push(`${model.provider}/${model.id}`);
        return fakeCompleteMessage(model, '["继续整理"]');
      }) as typeof piRuntime.completeSimple);

      // 1. 推荐提问 -> assist
      hob.runtime.router.send("hob", { text: "帮我理一下计划" });
      await waitFor(() => !hob.runtime.router.isBusy("hob"));
      await hob.runtime.router.generateSuggestionsFor("hob");
      expect(seenModels.at(-1)).toBe("hob-faux/assist-m");

      // 2. 话题起名 -> assist
      hob.runtime.store.saveAssistant({ ...hob.runtime.store.assistant("hob")!, topics: true });
      spy.mockImplementationOnce((async (model: Model<any>) => {
        seenModels.push(`${model.provider}/${model.id}`);
        return fakeCompleteMessage(model, "周报整理");
      }) as typeof piRuntime.completeSimple);
      await hob.runtime.assistantTopics.create("hob", { text: "帮我整理这周的工作周报" });
      await waitFor(() => hob.runtime.assistantTopics.list("hob").some((topic) => topic.name === "周报整理"));
      expect(seenModels.at(-1)).toBe("hob-faux/assist-m");

      // 3. 头像标志物 -> assist
      hob.runtime.store.saveAssistant({
        id: "helper",
        name: "记账助手",
        duty: "记账和预算",
        sprite: "hob",
        primary: false,
        pinned: false,
        hidden: false,
        notify: true,
        createdAt: new Date().toISOString(),
      });
      spy.mockImplementationOnce((async (model: Model<any>) => {
        seenModels.push(`${model.provider}/${model.id}`);
        return fakeCompleteMessage(model, "算盘");
      }) as typeof piRuntime.completeSimple);
      const lookResult = await hob.runtime.assistantLook.write("helper", { rewrite: true });
      expect(lookResult.ok).toBe(true);
      expect(seenModels.at(-1)).toBe("hob-faux/assist-m");

      // 4. 头像构思 -> assist（需要配图像生成）
      hob.runtime.settings.setImage(hob.runtime.settings.get().revision, { source: "openai", baseUrl: "http://127.0.0.1:9", model: "gpt-image-1" });
      const beforeAvatar = seenModels.length;
      spy.mockImplementationOnce((async (model: Model<any>) => {
        seenModels.push(`${model.provider}/${model.id}`);
        return fakeCompleteMessage(model, "style: watercolor\nfox | 阿狐 | fox | holding a lantern\n");
      }) as typeof piRuntime.completeSimple);
      const started = hob.runtime.avatarDesign.start({ description: "童话小镇", styleId: "watercolor" });
      expect(started.error).toBeUndefined();
      await waitFor(() => seenModels.length > beforeAvatar);
      expect(seenModels.at(-1)).toBe("hob-faux/assist-m");

      // 5. 首页推荐 -> assist
      spy.mockImplementationOnce((async (model: Model<any>) => {
        seenModels.push(`${model.provider}/${model.id}`);
        return fakeCompleteMessage(model, '[{"assistantId":"hob","prompt":"整理一下今天待办","label":"理待办"}]');
      }) as typeof piRuntime.completeSimple);
      hob.runtime.store.saveRoutine({
        id: "r1",
        assistantId: "hob",
        name: "每日汇总",
        instruction: "汇总进展",
        schedules: ["0 9 * * *"],
        active: true,
        createdAt: new Date().toISOString(),
        runs: [],
      });
      await hob.runtime.homeSuggestions.refresh(new Date("2026-12-16T09:00:00+08:00"));
      expect(seenModels.at(-1)).toBe("hob-faux/assist-m");

      // 6. 修复卡片 -> upkeep
      spy.mockImplementationOnce((async (model: Model<any>) => {
        seenModels.push(`${model.provider}/${model.id}`);
        return fakeCompleteMessage(model, '<card><text content="修好了" /></card>');
      }) as typeof piRuntime.completeSimple);
      await repairCards(hob.runtime, "hob", "<card><text content=\"坏了\"", [0]);
      expect(seenModels.at(-1)).toBe("hob-faux/upkeep-m");

      // 7. 清空 upkeep 后，群里修复卡片跟随该群对话的对话模型
      const group = hob.runtime.groups.create({
        name: "设计讨论",
        purpose: "讨论方案",
        ownerId: "hob",
        members: ["hob", "helper"],
      });
      hob.runtime.store.saveGroup({
        ...group,
        models: { default: { ref: "hob-faux/group-conv", thinking: "off" } },
      });
      hob.runtime.settings.patch(hob.runtime.settings.get().revision, {
        models: { background: { upkeep: { ref: "", thinking: "off" } } },
      });
      spy.mockImplementationOnce((async (model: Model<any>) => {
        seenModels.push(`${model.provider}/${model.id}`);
        return fakeCompleteMessage(model, '<card><text content="群里修好了" /></card>');
      }) as typeof piRuntime.completeSimple);
      await repairCards(hob.runtime, "hob", "<card><text content=\"坏了\"", [0], { groupId: group.id });
      expect(seenModels.at(-1)).toBe("hob-faux/group-conv");

      // 8. 不可用模型退回对话模型并打告警日志
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      hob.runtime.settings.patch(hob.runtime.settings.get().revision, {
        models: { background: { assist: { ref: "gone/missing", thinking: "off" } } },
      });
      spy.mockImplementationOnce((async (model: Model<any>) => {
        seenModels.push(`${model.provider}/${model.id}`);
        return fakeCompleteMessage(model, "账本");
      }) as typeof piRuntime.completeSimple);
      const fallbackLook = await hob.runtime.assistantLook.write("helper", { rewrite: true });
      expect(fallbackLook.ok).toBe(true);
      expect(seenModels.at(-1)).toBe("hob-faux/conv");
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("辅助"));
      warnSpy.mockRestore();
    } finally {
      hob.close();
    }
  });

  it("动态生成和判断统一读取 feed 分类；未设时跟随任务执行模型（不再受 suggest/assist 影响）且判断收至 low", async () => {
    const hob = makeHob({}, {
      followUpSuggestions: true,
      memory: "off",
      models: [
        { id: "conv", reasoning: true },
        { id: "work", reasoning: true },
        { id: "assist-m", reasoning: true },
        { id: "feed-m", reasoning: true },
      ],
      settings: {
        general: {
          feed: { enabled: true, dailyLimit: 5, searchBudget: 3 },
        },
        models: {
          roster: [
            { ref: "hob-faux/conv", note: "" },
            { ref: "hob-faux/work", note: "" },
            { ref: "hob-faux/assist-m", note: "" },
            { ref: "hob-faux/feed-m", note: "" },
            { ref: "gone/missing", note: "" },
          ],
          conversation: { ref: "hob-faux/conv", thinking: "medium" },
          work: { ref: "hob-faux/work", thinking: "high" },
          background: {
            assist: { ref: "hob-faux/assist-m", thinking: "off" },
            feed: { ref: "hob-faux/feed-m", thinking: "high" },
          },
        },
      },
    });
    try {
      const opened: Array<{ model: string; thinking?: string }> = [];
      const openSpy = vi.spyOn(hob.runtime.pi, "open").mockImplementation((async (opts) => {
        opened.push({ model: opts.model, thinking: opts.thinking });
        return {
          session: {
            prompt: async () => undefined,
            dispose: () => undefined,
          },
          manager: {},
        } as never;
      }) as typeof hob.runtime.pi.open);

      hob.runtime.settings.setSearch(hob.runtime.settings.get().revision, [{ name: "tavily", enabled: true }]);
      const assistant = hob.runtime.store.assistant("hob")!;
      const noon = new Date("2026-12-16T12:00:00+08:00");
      const candidate = (id: string) => ({
        id,
        assistantId: "hob",
        itemId: "w1",
        kind: "rss" as const,
        target: "https://example.com/rss",
        why: "关注更新",
        title: `新文章-${id}`,
        foundAt: noon.toISOString(),
      });

      // 1. 单独选了 feed（high）：生成用 feed-m / high，判断用 feed-m / low
      await hob.runtime.feed.runRound(assistant, noon);
      expect(opened.at(-1)).toEqual({ model: "hob-faux/feed-m", thinking: "high" });

      await hob.runtime.feed.runJudge(assistant, [candidate("c1")], noon);
      expect(opened.at(-1)).toEqual({ model: "hob-faux/feed-m", thinking: "low" });

      // 2. 清掉 feed -> 生成和判断都跟随 work（不受 assist/suggest 影响），判断思考档收至 low
      hob.runtime.settings.patch(hob.runtime.settings.get().revision, {
        models: { background: { feed: { ref: "", thinking: "off" } } },
      });
      await hob.runtime.feed.runRound(assistant, noon);
      expect(opened.at(-1)).toEqual({ model: "hob-faux/work", thinking: "high" });

      await hob.runtime.feed.runJudge(assistant, [candidate("c2")], noon);
      expect(opened.at(-1)).toEqual({ model: "hob-faux/work", thinking: "low" });

      // 3. feed 指向不可用模型 -> 退回任务执行模型并打告警日志
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      hob.runtime.settings.patch(hob.runtime.settings.get().revision, {
        models: { background: { feed: { ref: "gone/missing", thinking: "medium" } } },
      });
      await hob.runtime.feed.runRound(assistant, noon);
      expect(opened.at(-1)).toEqual({ model: "hob-faux/work", thinking: "high" });
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("任务执行模型"));
      warnSpy.mockRestore();
      openSpy.mockRestore();
    } finally {
      hob.close();
    }
  });

  it("主助手 show_settings / update_settings 支持读写三类后台功能模型，且 usage 把它们算进配置模型单价表", async () => {
    const hob = makeHob({}, {
      memory: "off",
      models: [
        { id: "conv", reasoning: true },
        { id: "work", reasoning: true },
        { id: "assist-m" },
        { id: "feed-m", reasoning: true },
        { id: "upkeep-m" },
      ],
      settings: {
        models: {
          roster: [
            { ref: "hob-faux/conv", note: "" },
            { ref: "hob-faux/work", note: "" },
            { ref: "hob-faux/assist-m", note: "" },
            { ref: "hob-faux/feed-m", note: "" },
            { ref: "hob-faux/upkeep-m", note: "" },
          ],
          conversation: { ref: "hob-faux/conv", thinking: "low" },
          work: { ref: "hob-faux/work", thinking: "high" },
        },
      },
    });
    try {
      const tools = buildRouterTools(hob.runtime, "hob");
      const show = tools.find((tool) => tool.name === "show_settings") as {
        execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text?: string }>; isError?: boolean }>;
      };
      const update = tools.find((tool) => tool.name === "update_settings") as {
        execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text?: string }>; isError?: boolean }>;
      };

      // 初始读取显示 background 三类
      const before = await show.execute("s1", { area: "models" });
      expect(before.isError).toBeUndefined();
      const beforeText = before.content.map((c) => c.text ?? "").join("\n");
      expect(beforeText).toContain("assist");
      expect(beforeText).toContain("feed");
      expect(beforeText).toContain("upkeep");

      // 主助手一次改三类后台模型
      const updated = await update.execute("u1", {
        area: "models",
        changes: {
          background: {
            assist: { ref: "hob-faux/assist-m", thinking: "off" },
            feed: { ref: "hob-faux/feed-m", thinking: "medium" },
            upkeep: { ref: "hob-faux/upkeep-m", thinking: "off" },
          },
        },
      });
      expect(updated.isError).toBeUndefined();
      const updatedText = updated.content.map((c) => c.text ?? "").join("\n");
      expect(updatedText).toContain("辅助模型：hob-faux/assist-m");
      expect(updatedText).toContain("动态模型：hob-faux/feed-m（medium）");
      expect(updatedText).toContain("整理模型：hob-faux/upkeep-m");
      expect(hob.runtime.settings.settings.models.background).toEqual({
        assist: { ref: "hob-faux/assist-m", thinking: "off" },
        feed: { ref: "hob-faux/feed-m", thinking: "medium" },
        upkeep: { ref: "hob-faux/upkeep-m", thinking: "off" },
      });

      // 清空 feed 与 upkeep，验证详情分别写「跟随任务执行模型」和「跟随当前会话模型」
      const cleared = await update.execute("u2", {
        area: "models",
        changes: {
          background: {
            feed: { ref: "", thinking: "off" },
            upkeep: { ref: "", thinking: "off" },
          },
        },
      });
      expect(cleared.isError).toBeUndefined();
      const clearedText = cleared.content.map((c) => c.text ?? "").join("\n");
      expect(clearedText).toContain("动态模型：跟随任务执行模型");
      expect(clearedText).toContain("整理模型：跟随当前会话模型");
      expect(hob.runtime.settings.settings.models.background?.feed).toBeUndefined();
      expect(hob.runtime.settings.settings.models.background?.upkeep).toBeUndefined();

      // usage 单价表把 models.background 引用的模型（即使不在 roster 中）也纳入统计范围
      const baseSnap = hob.runtime.settings.settings;
      const settingsSpy = vi.spyOn(hob.runtime.settings, "settings", "get").mockReturnValue({
        ...baseSnap,
        models: {
          ...baseSnap.models,
          roster: [{ ref: "hob-faux/conv", note: "" }],
          background: {
            assist: { ref: "hob-faux/assist-only", thinking: "off" },
            feed: { ref: "hob-faux/feed-only", thinking: "low" },
            upkeep: { ref: "hob-faux/upkeep-only", thinking: "off" },
          },
        },
      });
      const samplePrice = { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 };
      const fakePrices = {
        ensure: async () => undefined,
        table: () => ({
          fetchedAt: new Date().toISOString(),
          prices: {
            "assist-only": samplePrice,
            "feed-only": samplePrice,
            "upkeep-only": samplePrice,
            "unused-other": samplePrice,
          },
        }),
      } as unknown as UsagePrices;
      const usage = new UsageService({
        home: hob.home,
        store: hob.runtime.store,
        settings: hob.runtime.settings,
        prices: fakePrices,
      });
      const view = await usage.view({ range: "today" });
      settingsSpy.mockRestore();
      expect(Object.keys(view.prices.models)).toEqual(
        expect.arrayContaining(["assist-only", "feed-only", "upkeep-only"]),
      );
      expect(view.prices.models["unused-other"]).toBeUndefined();
    } finally {
      hob.close();
    }
  });
});
