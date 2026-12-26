import { describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { Model, Api, Context } from "@earendil-works/pi-ai";
import {
  CONTEXT_OVERFLOW_ERROR,
  isTinyLengthOverflow,
  wouldClampToTinyOutput,
} from "../src/context-overflow.ts";
import type { Item } from "../../shared/types.ts";
import { makeHob, text, waitFor } from "./helpers.ts";

function model(contextWindow: number, maxTokens: number): Model<Api> {
  return {
    id: "test-model",
    name: "test-model",
    api: "openai-completions",
    provider: "test",
    baseUrl: "http://127.0.0.1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens,
  } as Model<Api>;
}

function contextWithUsage(input: number, cacheRead = 0): Context {
  return {
    messages: [
      { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 },
      {
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        api: "openai-completions",
        provider: "test",
        model: "test-model",
        usage: {
          input,
          output: 10,
          cacheRead,
          cacheWrite: 0,
          totalTokens: input + cacheRead + 10,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: 2,
      },
    ],
  };
}

const notes = (items: Item[]) => items.filter((item) => item.kind === "note");

describe("上下文窗口溢出保护", () => {
  it("128K 窗口的会话达到 66 万 token 时识别为会把 max_tokens 压成 1", () => {
    expect(wouldClampToTinyOutput(model(128_000, 8_192), contextWithUsage(660_000), 8_192)).toBe(true);
    expect(wouldClampToTinyOutput(model(128_000, 8_192), contextWithUsage(130_000), 8_192)).toBe(true);
    expect(wouldClampToTinyOutput(model(128_000, 8_192), contextWithUsage(120_000), 8_192)).toBe(false);
  });

  it("窗口够大或调用方明确只要 1 个 token 时不拦截", () => {
    expect(wouldClampToTinyOutput(model(1_000_000, 128_000), contextWithUsage(660_000), 128_000)).toBe(false);
    expect(wouldClampToTinyOutput(model(128_000, 8_192), contextWithUsage(660_000), 1)).toBe(false);
  });

  it("识别 length + output<=1 + 输入占满窗口的溢出（兼容 output=1）", () => {
    const usage = (input: number, output: number, cacheRead = 0) => ({
      input,
      output,
      cacheRead,
      cacheWrite: 0,
      totalTokens: input + output + cacheRead,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    });
    expect(isTinyLengthOverflow({ stopReason: "length", usage: usage(127_000, 1) }, 128_000)).toBe(true);
    expect(isTinyLengthOverflow({ stopReason: "length", usage: usage(100_000, 0, 27_000) }, 128_000)).toBe(true);
    expect(isTinyLengthOverflow({ stopReason: "length", usage: usage(127_000, 2) }, 128_000)).toBe(false);
    expect(isTinyLengthOverflow({ stopReason: "stop", usage: usage(127_000, 1) }, 128_000)).toBe(false);
    expect(isTinyLengthOverflow({ stopReason: "length", usage: usage(1_000, 1) }, 128_000)).toBe(false);
  });

  it("会话上下文已超过模型窗口时，整轮给出上下文上限处理建议而不是空回复", async () => {
    const hob = makeHob({}, { memory: "off", models: [{ id: "small", contextWindow: 128_000, maxTokens: 8_192 }] });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      hob.faux.setResponses([text("不该被调用")]);
      await hob.runtime.router.send("hob", { text: "长".repeat(500_000) });
      await hob.runtime.router.waitIdle("hob");
      expect(hob.faux.state.callCount).toBe(0);
      const items = hob.runtime.router.items("hob").items;
      const lastNote = notes(items).at(-1);
      expect(lastNote?.kind).toBe("note");
      if (lastNote?.kind === "note") {
        expect(lastNote.text).toContain("对话已达到模型上下文上限");
        expect(lastNote.text).toContain("当前内容已无法继续压缩");
        expect(lastNote.text).not.toContain("简版摘要");
        expect(lastNote.text).toContain("更换上下文更大的模型");
      }
    } finally {
      errSpy.mockRestore();
      hob.close();
    }
  });

  it("会话超窗时不再向模型发 max_tokens=1 的请求，直接返回可识别的溢出错误", async () => {
    const hob = makeHob({}, { memory: "off", models: [{ id: "small", contextWindow: 128_000, maxTokens: 8_192 }] });
    try {
      const piRuntime = await hob.runtime.pi.runtime();
      const small = await hob.runtime.pi.model("hob-faux/small");
      const huge = "a".repeat(700_000);
      const result = await piRuntime.completeSimple(
        small,
        { messages: [{ role: "user", content: [{ type: "text", text: huge }], timestamp: Date.now() }] },
        {},
      );
      expect(result.stopReason).toBe("error");
      expect(result.errorMessage).toBe(CONTEXT_OVERFLOW_ERROR);
      expect(hob.faux.state.callCount).toBe(0);

      // 明确只要 1 个 token 的调用（如缓存预热）不被拦截
      hob.faux.setResponses([text("ok")]);
      const warm = await piRuntime.completeSimple(
        small,
        { messages: [{ role: "user", content: [{ type: "text", text: huge }], timestamp: Date.now() }] },
        { maxTokens: 1 },
      );
      expect(warm.stopReason).toBe("stop");
      expect(hob.faux.state.callCount).toBe(1);
    } finally {
      hob.close();
    }
  });
});

describe("溢出与空截断回复的用户提示", () => {
  const onSessionEvent = (hob: ReturnType<typeof makeHob>, state: unknown, event: unknown) => {
    const routers = hob.runtime.router as unknown as {
      onSessionEvent: (state: unknown, assistantId: string, event: unknown) => void;
    };
    routers.onSessionEvent(state, "hob", event);
  };

  it("只有 overflow 整理失败（没有 turnError）时也写出上下文上限提示", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const state = await hob.runtime.router.ensure("hob");
      onSessionEvent(hob, state, {
        type: "compaction_end",
        reason: "overflow",
        aborted: false,
        errorMessage: "Context overflow recovery failed: Summarization failed: generation hit the token cap and the summary is incomplete",
      });
      onSessionEvent(hob, state, { type: "agent_settled" });
      await waitFor(() => notes(hob.runtime.router.items("hob").items).some((item) => item.kind === "note" && item.text.includes("对话已达到模型上下文上限")));
      const last = notes(hob.runtime.router.items("hob").items).at(-1);
      expect(last).toMatchObject({ kind: "note", icon: "info" });
      if (last?.kind === "note") {
        expect(last.text).toContain("自动整理未能完成");
        expect(last.text).toContain("更换上下文更大的模型");
      }
    } finally {
      hob.close();
    }
  });

  it("stopReason=length 且内容为空时写出截断提示，不再静默", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const state = await hob.runtime.router.ensure("hob");
      onSessionEvent(hob, state, { type: "message_end", message: fauxAssistantMessage("", { stopReason: "length" }) });
      onSessionEvent(hob, state, { type: "agent_settled" });
      await waitFor(() => notes(hob.runtime.router.items("hob").items).some((item) => item.kind === "note" && item.text.includes("「单次最多输出」上限")));
      const last = notes(hob.runtime.router.items("hob").items).at(-1);
      expect(last?.kind).toBe("note");
      if (last?.kind === "note") {
        expect(last.text).toContain("未能回复");
        expect(last.text).toContain("可重新发送");
        expect(last.text).toContain("设置 → 服务商");
      }
    } finally {
      hob.close();
    }
  });

  it("被长度上限截断但已写出正文时不写截断提示（服务商不报用量、output 记成 0）", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const state = await hob.runtime.router.ensure("hob");
      const message = fauxAssistantMessage("这是一段已经写出来的较长回复正文，只是到了输出上限被截断。", { stopReason: "length" });
      expect(message.usage.output).toBe(0);
      onSessionEvent(hob, state, { type: "message_end", message });
      onSessionEvent(hob, state, { type: "agent_settled" });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(notes(hob.runtime.router.items("hob").items).some((item) => item.kind === "note" && item.text.includes("「单次最多输出」上限"))).toBe(false);
    } finally {
      hob.close();
    }
  });

  it("length 空回复且 overflow 整理失败时优先给出上下文上限的处理建议", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const state = await hob.runtime.router.ensure("hob");
      onSessionEvent(hob, state, { type: "message_end", message: fauxAssistantMessage("\n\n", { stopReason: "length" }) });
      onSessionEvent(hob, state, {
        type: "compaction_end",
        reason: "overflow",
        aborted: false,
        errorMessage: "Context overflow recovery failed: Summarization failed: generation hit the token cap and the summary is incomplete",
      });
      onSessionEvent(hob, state, { type: "agent_settled" });
      await waitFor(() => notes(hob.runtime.router.items("hob").items).some((item) => item.kind === "note" && item.text.includes("对话已达到模型上下文上限")));
      const last = notes(hob.runtime.router.items("hob").items).at(-1);
      expect(last?.kind).toBe("note");
      if (last?.kind === "note") {
        expect(last.text).not.toContain("「单次最多输出」上限");
        expect(last.text).toContain("自动整理未能完成");
      }
    } finally {
      hob.close();
    }
  });
});
