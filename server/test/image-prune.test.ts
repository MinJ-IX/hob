import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ImagePruneSettings } from "../../shared/types.ts";
import { PiHost } from "../src/pi.ts";
import { SettingsStore } from "../src/settings.ts";
import {
  DEFAULT_IMAGE_PRUNE_KEEP,
  IMAGE_PRUNE_PLACEHOLDER,
  imagePruneApplies,
  normalizeImagePrune,
  pruneHistoryImages,
} from "../src/image-prune.ts";

const image = (data: string) => ({ type: "image" as const, data, mimeType: "image/png" });
const text = (value: string) => ({ type: "text" as const, text: value });

function message(role: "user" | "toolResult", content: unknown, extra: Record<string, unknown> = {}) {
  return { role, content, timestamp: 1, ...extra };
}

function imagesIn(messages: Array<{ content: unknown }>): number {
  let count = 0;
  for (const item of messages) {
    if (!Array.isArray(item.content)) continue;
    for (const block of item.content) {
      if (block && typeof block === "object" && (block as { type?: string }).type === "image") count += 1;
    }
  }
  return count;
}

function placeholdersIn(messages: Array<{ content: unknown }>): number {
  let count = 0;
  for (const item of messages) {
    if (!Array.isArray(item.content)) continue;
    for (const block of item.content) {
      if (block && typeof block === "object" && (block as { type?: string; text?: string }).type === "text" && (block as { text?: string }).text === IMAGE_PRUNE_PLACEHOLDER) count += 1;
    }
  }
  return count;
}

describe("历史图片瘦身：纯函数", () => {
  it("默认保留最近 3 张，更早的图片换成文字占位，跨用户消息与工具结果混排", () => {
    const messages = [
      message("user", [text("第一问"), image("1")]),
      message("toolResult", [text("截图"), image("2")], { toolCallId: "t1", toolName: "desktop_screenshot", isError: false }),
      message("user", [image("3"), text("中间文字")]),
      message("toolResult", [image("4"), text("结果")], { toolCallId: "t2", toolName: "read", isError: false }),
      message("user", [text("最后"), image("5")]),
    ];
    const before = JSON.stringify(messages);
    const pruned = pruneHistoryImages(messages);

    expect(DEFAULT_IMAGE_PRUNE_KEEP).toBe(3);
    expect(imagesIn(pruned)).toBe(3);
    expect(placeholdersIn(pruned)).toBe(2);
    // 最后 3 张真图保持原样
    expect((pruned[2]!.content as any[])[0]).toMatchObject({ type: "image", data: "3" });
    expect((pruned[3]!.content as any[])[0]).toMatchObject({ type: "image", data: "4" });
    expect((pruned[4]!.content as any[])[1]).toMatchObject({ type: "image", data: "5" });
    // 旧图换成占位，同一条消息里的文字保留
    expect((pruned[0]!.content as any[])[0]).toEqual(text("第一问"));
    expect((pruned[0]!.content as any[])[1]).toEqual(text(IMAGE_PRUNE_PLACEHOLDER));
    expect((pruned[1]!.content as any[])[0]).toEqual(text("截图"));
    expect((pruned[1]!.content as any[])[1]).toEqual(text(IMAGE_PRUNE_PLACEHOLDER));
    expect((pruned[2]!.content as any[])[1]).toEqual(text("中间文字"));
    // 原消息对象和内容数组都未被修改
    expect(JSON.stringify(messages)).toBe(before);
    expect(pruned[0]).not.toBe(messages[0]);
    expect(pruned[0]!.content).not.toBe(messages[0]!.content);
    expect(pruned[4]).toBe(messages[4]);
  });

  it("keep 可指定，覆盖工具结果里的旧截图", () => {
    const messages = [
      message("toolResult", [image("a"), image("b"), text("说明")], { toolCallId: "t", toolName: "read", isError: false }),
    ];
    const pruned = pruneHistoryImages(messages, { keep: 1 });
    expect(imagesIn(pruned)).toBe(1);
    expect(placeholdersIn(pruned)).toBe(1);
    expect((pruned[0]!.content as any[])[2]).toEqual(text("说明"));
  });

  it("没有图片时原样返回", () => {
    const messages = [message("user", [text("只有字")]), message("user", "字符串内容")];
    expect(pruneHistoryImages(messages)).toBe(messages);
    expect(pruneHistoryImages([])).toEqual([]);
  });

  it("normalizeImagePrune 补默认值、钳制 keep、清理 models", () => {
    expect(normalizeImagePrune(undefined)).toEqual({ enabled: false, keep: 3, models: [] });
    expect(normalizeImagePrune({ keep: 0 })).toMatchObject({ keep: 1 });
    expect(normalizeImagePrune({ keep: 99 })).toMatchObject({ keep: 20 });
    expect(normalizeImagePrune({ keep: 4.9 })).toMatchObject({ keep: 4 });
    expect(normalizeImagePrune({ keep: Number.NaN })).toMatchObject({ keep: 3 });
    expect(normalizeImagePrune({ enabled: true, keep: 5, models: [" a/b ", "", "a/b", "c/d"] })).toEqual({
      enabled: true,
      keep: 5,
      models: ["a/b", "c/d"],
    });
  });

  it("imagePruneApplies：关闭不处理；models 为空全部生效；指定模型只匹配当前 ref", () => {
    const on: ImagePruneSettings = { enabled: true, keep: 3, models: [] };
    expect(imagePruneApplies(undefined, "p/m")).toBe(false);
    expect(imagePruneApplies({ enabled: false, keep: 3, models: [] }, "p/m")).toBe(false);
    expect(imagePruneApplies(on, "p/m")).toBe(true);
    expect(imagePruneApplies({ enabled: true, keep: 3, models: ["p/m"] }, "p/m")).toBe(true);
    expect(imagePruneApplies({ enabled: true, keep: 3, models: ["p/other"] }, "p/m")).toBe(false);
  });
});

describe("历史图片瘦身：设置存储", () => {
  it("旧设置文件没有 imagePrune 时默认关闭；patch 保存后重新读盘仍在，keep 钳制", () => {
    const home = mkdtempSync(join(tmpdir(), "hob-image-prune-set-"));
    try {
      mkdirSync(join(home, "system"), { recursive: true });
      writeFileSync(
        join(home, "system", "settings.json"),
        JSON.stringify({
          revision: 2,
          settings: { models: { roster: [], conversation: { ref: "", thinking: "off" }, work: { ref: "", thinking: "off" } } },
        }),
      );
      const store = new SettingsStore(home);
      expect(store.settings.models.imagePrune).toEqual({ enabled: false, keep: 3, models: [] });

      const saved = store.patch(store.get().revision, {
        models: { imagePrune: { enabled: true, keep: 99, models: ["p/m"] } },
      });
      expect(saved?.settings.models.imagePrune).toEqual({ enabled: true, keep: 20, models: ["p/m"] });
      expect(new SettingsStore(home).settings.models.imagePrune).toEqual({ enabled: true, keep: 20, models: ["p/m"] });

      const partial = new SettingsStore(home).patch(store.get().revision, {
        models: { imagePrune: { enabled: false } },
      });
      expect(partial?.settings.models.imagePrune).toEqual({ enabled: false, keep: 20, models: ["p/m"] });

      expect(() => store.patch(store.get().revision, { models: { imagePrune: { enabled: "yes" as never } } })).toThrow("历史图片瘦身开关无效");
      expect(() => store.patch(store.get().revision, { models: { imagePrune: { keep: "3" as never } } })).toThrow("历史图片瘦身保留张数无效");
      expect(() => store.patch(store.get().revision, { models: { imagePrune: { models: [1 as never] } } })).toThrow("历史图片瘦身生效模型格式无效");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("历史图片瘦身：pi.ts 请求包装层", () => {
  it("每次请求现读设置，只替换传给下游的 context.messages，不改会话记录", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hob-image-prune-pi-"));
    const faux = fauxProvider({
      provider: "hob-faux",
      models: [{ id: "m-128k", contextWindow: 128_000, maxTokens: 16_384 }],
      tokensPerSecond: -1,
    });
    const host = new PiHost({
      home: dir,
      engineDir: join(dir, "engine"),
      nativeProviders: [faux.provider],
      retry: { maxRetries: 0, baseDelayMs: 1 },
    });
    let settings: ImagePruneSettings | undefined = { enabled: true, keep: 2, models: [] };
    let captured: Array<{ role?: string; content?: unknown }> = [];
    try {
      const manager = SessionManager.inMemory();
      manager.appendMessage(message("user", [text("旧图"), image("1"), image("2")]) as never);
      manager.appendMessage(message("toolResult", [image("3"), text("截图结果")], { toolCallId: "c1", toolName: "read", isError: false }) as never);
      manager.appendMessage(message("user", [image("4")]) as never);
      const opened = await host.open({
        file: join(dir, "session.jsonl"),
        sessionManager: manager,
        cwd: dir,
        model: "hob-faux/m-128k",
        thinking: "off",
        systemPrompt: () => "测试",
        tools: [],
        customTools: [],
        imagePrune: () => settings,
      });
      const record = (context: { messages: Array<{ role?: string; content?: unknown }> }) => {
        captured = context.messages;
        return fauxAssistantMessage("好");
      };
      faux.setResponses([record, record, record, record]);

      await opened.session.prompt("继续");
      expect(imagesIn(captured)).toBe(2);
      expect(placeholdersIn(captured)).toBe(2);
      // 会话记录里的真图没有被改动
      expect(imagesIn(opened.session.agent.state.messages as never)).toBe(4);

      // 切换为关闭：对已打开的会话立即生效，历史原样传下去
      settings = { enabled: false, keep: 2, models: [] };
      await opened.session.prompt("继续2");
      expect(imagesIn(captured)).toBe(4);
      expect(placeholdersIn(captured)).toBe(0);

      // 指定不匹配的模型：不处理
      settings = { enabled: true, keep: 2, models: ["other/model"] };
      await opened.session.prompt("继续3");
      expect(imagesIn(captured)).toBe(4);

      // 指定匹配当前请求模型：生效
      settings = { enabled: true, keep: 2, models: ["hob-faux/m-128k"] };
      await opened.session.prompt("继续4");
      expect(imagesIn(captured)).toBe(2);
      expect(placeholdersIn(captured)).toBe(2);

      // 压缩/分支摘要使用临时随机 sessionId：即使开关打开且模型匹配，也不瘦身
      settings = { enabled: true, keep: 2, models: [] };
      faux.setResponses([record]);
      const summaryContext = { messages: opened.session.agent.state.messages };
      const summaryStream = opened.session.agent.streamFunction(
        faux.models[0] as never,
        summaryContext as never,
        { sessionId: "summary-random-session-id" } as never,
      );
      await (await Promise.resolve(summaryStream)).result();
      expect(imagesIn(captured)).toBe(4);
      expect(placeholdersIn(captured)).toBe(0);

      opened.session.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
