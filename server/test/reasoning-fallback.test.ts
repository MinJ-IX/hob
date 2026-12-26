import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { isReasoningEffortRejectedError } from "../src/reasoning-fallback.ts";
import { bindingForProvider, providerBindingSecretName, providerKeyName } from "../src/providers.ts";
import { writeSecret } from "../src/secrets.ts";
import { makeHob, text } from "./helpers.ts";

interface RecordedRequest {
  model?: string;
  reasoning?: { effort?: string; summary?: string };
  input?: unknown;
}

type FakeResponsesReply =
  | { status: 200; text: string; inputTokens?: number; outputTokens?: number }
  | { status: number; body: Record<string, unknown> };

interface FakeResponsesServer {
  baseUrl: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}

async function startFakeResponsesServer(
  handler: (body: RecordedRequest, index: number) => FakeResponsesReply,
): Promise<FakeResponsesServer> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as RecordedRequest;
      const index = requests.length;
      requests.push(parsed);
      const reply = handler(parsed, index);
      if (reply.status !== 200) {
        res.writeHead(reply.status, { "content-type": "application/json" });
        res.end(JSON.stringify(reply.body));
        return;
      }
      const id = `resp_${index + 1}`;
      const msgId = `msg_${index + 1}`;
      const inputTokens = reply.inputTokens ?? 100;
      const outputTokens = reply.outputTokens ?? 20;
      const events = [
        { type: "response.created", response: { id } },
        {
          type: "response.output_item.added",
          output_index: 0,
          item: { id: msgId, type: "message", role: "assistant", content: [] },
        },
        { type: "response.output_text.delta", output_index: 0, delta: reply.text },
        {
          type: "response.output_item.done",
          output_index: 0,
          item: { id: msgId, type: "message", role: "assistant", content: [{ type: "output_text", text: reply.text }] },
        },
        {
          type: "response.completed",
          response: {
            id,
            status: "completed",
            output: [{ id: msgId, type: "message", role: "assistant", content: [{ type: "output_text", text: reply.text }] }],
            usage: { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: inputTokens + outputTokens },
          },
        },
      ];
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      for (const event of events) {
        res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      }
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function makeCustomHob(baseUrl: string, modelId: string, thinking: "off" | "high" = "off", contextWindow = 128_000) {
  const ref = `gw/${modelId}`;
  const hob = makeHob(
    {},
    {
      memory: "off",
      providers: [
        {
          kind: "custom",
          id: "gw",
          name: "Test Gateway",
          api: "openai-responses",
          baseUrl,
          models: [{ id: modelId, name: modelId, reasoning: true, contextWindow, maxTokens: 4096 }],
        },
      ],
      settings: {
        models: {
          roster: [{ ref, note: "" }],
          conversation: { ref, thinking },
          work: { ref, thinking },
        },
      },
    },
  );
  const gwProvider = hob.runtime.settings.settings.providers.find((p) => p.id === "gw")!;
  writeSecret(hob.home, providerKeyName("gw"), "sk-test-key");
  writeSecret(hob.home, providerBindingSecretName("gw"), JSON.stringify(bindingForProvider(gwProvider)));
  return { hob, ref };
}

describe("isReasoningEffortRejectedError", () => {
  it("matches 400 errors rejecting reasoning effort or disabled thinking", () => {
    expect(
      isReasoningEffortRejectedError(
        'gw API error (400): {"message":"my-reasoner does not support reasoning effort \\"none\\"; supported: low, medium, high"}',
        400,
      ),
    ).toBe(true);
    expect(
      isReasoningEffortRejectedError(
        'OpenAI API error (400): {"error":{"message":"Unsupported value: \'none\' is not supported with the \'o3\' model.","type":"invalid_request_error","param":"reasoning.effort","code":"unsupported_value"}}',
        400,
      ),
    ).toBe(true);
    expect(
      isReasoningEffortRejectedError('400 {"error":{"message":"Unknown parameter: \'reasoning\'."}}', 400),
    ).toBe(true);
    expect(
      isReasoningEffortRejectedError('400 {"message":"Thinking mode cannot be disabled for this model"}', 400),
    ).toBe(true);
    expect(
      isReasoningEffortRejectedError('gw API error (400): {"message":"model does not support reasoning effort \\"xhigh\\""}'),
    ).toBe(true);
  });

  it("ignores unrelated 400 errors and non-400 errors", () => {
    expect(
      isReasoningEffortRejectedError(
        'gw API error (400): {"error":{"type":"invalid_request_error","code":"context_length_exceeded","message":"Your input exceeds the context window of this model."}}',
        400,
      ),
    ).toBe(false);
    expect(
      isReasoningEffortRejectedError(
        'gw API error (400): {"error":{"type":"invalid_request_error","message":"Item \'rs_123\' of type \'reasoning\' was provided without its required following item."}}',
        400,
      ),
    ).toBe(false);
    expect(
      isReasoningEffortRejectedError(
        'gw API error (400): {"error":{"type":"invalid_request_error","message":"Invalid schema for function \'foo\'"}}',
        400,
      ),
    ).toBe(false);
    expect(
      isReasoningEffortRejectedError(
        'gw API error (429): {"message":"rate limit for reasoning effort"}',
        429,
      ),
    ).toBe(false);
    expect(
      isReasoningEffortRejectedError(
        'gw API error (500): {"message":"does not support reasoning effort \\"none\\""}',
        500,
      ),
    ).toBe(false);
  });
});

describe("推理模型拒绝 effort: none 的自动回退与记忆（OpenAI Responses 假服务器）", () => {
  const servers: FakeResponsesServer[] = [];

  afterEach(async () => {
    while (servers.length) await servers.pop()!.close();
  });

  it("对话关闭思考时对 none 回 400：首次去掉 reasoning 重试成功，第二次起直接不发 reasoning", async () => {
    const server = await startFakeResponsesServer((body, index) => {
      if (body.reasoning?.effort === "none") {
        return {
          status: 400,
          body: { message: 'new-reasoner does not support reasoning effort "none"; use low/medium/high' },
        };
      }
      return { status: 200, text: `正常回复 ${index}` };
    });
    servers.push(server);

    const { hob } = makeCustomHob(server.baseUrl, "new-reasoner", "off");
    try {
      await hob.runtime.providers.apply();

      // 第一轮：首次发 effort: "none" 被 400，紧接着不带 reasoning 重试并成功
      await hob.runtime.router.send("hob", { text: "第一轮消息" });
      await hob.runtime.router.waitIdle("hob");
      expect(server.requests).toHaveLength(2);
      expect(server.requests[0]!.reasoning).toEqual({ effort: "none" });
      expect(server.requests[1]!.reasoning).toBeUndefined();
      expect(hob.runtime.router.items("hob").items).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: "assistant", text: "正常回复 1" })]),
      );

      // 第二轮：进程内已记住该模型不认关闭档，直接不发 reasoning（只需 1 次请求）
      await hob.runtime.router.send("hob", { text: "第二轮消息" });
      await hob.runtime.router.waitIdle("hob");
      expect(server.requests).toHaveLength(3);
      expect(server.requests[2]!.reasoning).toBeUndefined();
      expect(hob.runtime.router.items("hob").items).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: "assistant", text: "正常回复 2" })]),
      );

      // 直接调 completeSimple（后台任务/推荐提问等路径）共享同一份记忆，也不发 none
      const piRuntime = await hob.runtime.pi.runtime();
      const model = await hob.runtime.pi.model("gw/new-reasoner");
      const direct = await piRuntime.completeSimple(
        model,
        { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
        { reasoning: "off" } as unknown as Parameters<typeof piRuntime.completeSimple>[2],
      );
      expect(direct.stopReason).toBe("stop");
      expect(server.requests).toHaveLength(4);
      expect(server.requests[3]!.reasoning).toBeUndefined();
    } finally {
      hob.close();
    }
  });

  it("门槛自动压缩与二次压缩：对话用 high，压缩剥离思考触发 none 400 后重试成功，第二次压缩不再发 none", async () => {
    const server = await startFakeResponsesServer((body) => {
      if (body.reasoning?.effort === "none") {
        return {
          status: 400,
          body: { message: 'reasoner-t does not support reasoning effort "none"' },
        };
      }
      const isSummary =
        JSON.stringify(body.input ?? "").includes("summarization") ||
        JSON.stringify(body.input ?? "").includes("Update the existing summary") ||
        JSON.stringify(body.input ?? "").includes("checkpoint");
      return { status: 200, text: isSummary ? "## Goal\n已整理历史对话" : `回复：${"段".repeat(12_000)}` };
    });
    servers.push(server);

    const { hob } = makeCustomHob(server.baseUrl, "reasoner-t", "high");
    try {
      await hob.runtime.providers.apply();

      // 积累足够历史（超过 keepRecentTokens = 20k），正常对话用 high
      for (let i = 0; i < 6; i++) {
        await hob.runtime.router.send("hob", { text: `历史 ${i}：${"问".repeat(4_000)}` });
        await hob.runtime.router.waitIdle("hob");
      }
      expect(server.requests.every((r) => r.reasoning?.effort === "high")).toBe(true);

      const state = await hob.runtime.router.ensure("hob");
      const setHighUsage = () => {
        const last = [...state.session!.messages].reverse().find((m) => m.role === "assistant");
        if (last && last.role === "assistant") last.usage.totalTokens = 120_000;
      };

      // 第一次门槛自动压缩：先发 effort: "none" 被 400 -> 去掉 reasoning 重试成功 -> 随后正常回复（high）
      setHighUsage();
      const beforeFirst = server.requests.length;
      await hob.runtime.router.send("hob", { text: "触发第一次门槛压缩" });
      await hob.runtime.router.waitIdle("hob");

      const firstBatch = server.requests.slice(beforeFirst);
      expect(firstBatch.map((r) => r.reasoning?.effort)).toEqual(["none", undefined, "high"]);
      expect(state.manager!.getEntries().filter((e) => e.type === "compaction")).toHaveLength(1);

      // 再积累一段历史后触发第二次门槛压缩：直接不发 reasoning（不再踩 400）
      for (let i = 0; i < 6; i++) {
        await hob.runtime.router.send("hob", { text: `后续 ${i}：${"问".repeat(4_000)}` });
        await hob.runtime.router.waitIdle("hob");
      }
      setHighUsage();
      const beforeSecond = server.requests.length;
      await hob.runtime.router.send("hob", { text: "触发第二次门槛压缩" });
      await hob.runtime.router.waitIdle("hob");

      const secondBatch = server.requests.slice(beforeSecond);
      expect(secondBatch.at(-1)?.reasoning?.effort).toBe("high");
      const secondCompactions = secondBatch.slice(0, -1);
      expect(secondCompactions.length).toBeGreaterThanOrEqual(1);
      expect(secondCompactions.every((r) => r.reasoning === undefined)).toBe(true);
      expect(state.manager!.getEntries().filter((e) => e.type === "compaction")).toHaveLength(2);
    } finally {
      hob.close();
    }
  });

  it("溢出自动恢复（overflow）：对话报 context_length_exceeded 后压缩去掉 reasoning 成功并继续回复，再次溢出不再发 none", async () => {
    let overflowNextChat = false;
    const server = await startFakeResponsesServer((body) => {
      if (body.reasoning?.effort === "none") {
        return {
          status: 400,
          body: { message: 'reasoner-ov does not support reasoning effort "none"' },
        };
      }
      const rawInput = JSON.stringify(body.input ?? "");
      const isSummary =
        rawInput.includes("summarization") ||
        rawInput.includes("Update the existing summary") ||
        rawInput.includes("checkpoint");
      if (!isSummary && overflowNextChat) {
        overflowNextChat = false;
        return {
          status: 400,
          body: {
            error: {
              type: "invalid_request_error",
              code: "context_length_exceeded",
              message: "Your input exceeds the context window of this model.",
            },
          },
        };
      }
      return { status: 200, text: isSummary ? "## Goal\n溢出恢复摘要" : `溢出回复：${"段".repeat(12_000)}` };
    });
    servers.push(server);

    const { hob } = makeCustomHob(server.baseUrl, "reasoner-ov", "high");
    try {
      await hob.runtime.providers.apply();

      for (let i = 0; i < 6; i++) {
        await hob.runtime.router.send("hob", { text: `铺垫 ${i}：${"问".repeat(4_000)}` });
        await hob.runtime.router.waitIdle("hob");
      }

      // 第一次溢出：chat (high) -> 400 context_length_exceeded（不触发 reasoning 重试！）
      // -> overflow compaction (effort: none -> 400 -> retry without reasoning -> 200)
      // -> chat retry (high) -> 200
      overflowNextChat = true;
      const beforeFirst = server.requests.length;
      await hob.runtime.router.send("hob", { text: "第一次溢出消息" });
      await hob.runtime.router.waitIdle("hob");

      const firstBatch = server.requests.slice(beforeFirst);
      expect(firstBatch.map((r) => r.reasoning?.effort)).toEqual(["high", "none", undefined, "high"]);
      const state = await hob.runtime.router.ensure("hob");
      expect(state.manager!.getEntries().filter((e) => e.type === "compaction")).toHaveLength(1);

      // 第二次溢出：chat (high) -> 400 context_length_exceeded -> overflow compaction 直接不发 reasoning -> chat retry (high) -> 200
      for (let i = 0; i < 6; i++) {
        await hob.runtime.router.send("hob", { text: `铺垫二 ${i}：${"问".repeat(4_000)}` });
        await hob.runtime.router.waitIdle("hob");
      }
      overflowNextChat = true;
      const beforeSecond = server.requests.length;
      await hob.runtime.router.send("hob", { text: "第二次溢出消息" });
      await hob.runtime.router.waitIdle("hob");

      const secondBatch = server.requests.slice(beforeSecond);
      expect(secondBatch[0]?.reasoning?.effort).toBe("high");
      expect(secondBatch.at(-1)?.reasoning?.effort).toBe("high");
      const secondCompactions = secondBatch.slice(1, -1);
      expect(secondCompactions.length).toBeGreaterThanOrEqual(1);
      expect(secondCompactions.every((r) => r.reasoning === undefined)).toBe(true);
      expect(state.manager!.getEntries().filter((e) => e.type === "compaction")).toHaveLength(2);
    } finally {
      hob.close();
    }
  });

  it("对照：支持 effort: none 的模型照常发 none，行为不变", async () => {
    const server = await startFakeResponsesServer((_body, index) => ({
      status: 200,
      text: `支持关闭思考 ${index}`,
    }));
    servers.push(server);

    const { hob } = makeCustomHob(server.baseUrl, "supports-none", "off");
    try {
      await hob.runtime.providers.apply();

      await hob.runtime.router.send("hob", { text: "第一句" });
      await hob.runtime.router.waitIdle("hob");
      await hob.runtime.router.send("hob", { text: "第二句" });
      await hob.runtime.router.waitIdle("hob");

      expect(server.requests).toHaveLength(2);
      expect(server.requests[0]!.reasoning).toEqual({ effort: "none" });
      expect(server.requests[1]!.reasoning).toEqual({ effort: "none" });
    } finally {
      hob.close();
    }
  });

  it("无关的 400 报错（如上下文超长）不触发 reasoning 重试", async () => {
    const server = await startFakeResponsesServer(() => ({
      status: 400,
      body: {
        error: {
          type: "invalid_request_error",
          code: "context_length_exceeded",
          message: "Your input exceeds the context window of this model.",
        },
      },
    }));
    servers.push(server);

    const { hob } = makeCustomHob(server.baseUrl, "plain-400", "off");
    try {
      await hob.runtime.providers.apply();
      const piRuntime = await hob.runtime.pi.runtime();
      const model = await hob.runtime.pi.model("gw/plain-400");
      const result = await piRuntime.completeSimple(
        model,
        { messages: [{ role: "user", content: "too long", timestamp: Date.now() }] },
        {},
      );
      expect(result.stopReason).toBe("error");
      expect(result.errorMessage).toContain("context_length_exceeded");
      // 只发了 1 次请求，没有重试
      expect(server.requests).toHaveLength(1);
    } finally {
      hob.close();
    }
  });

  it("非关闭档（如 xhigh）被 400 拒绝时去掉 reasoning 重试成功，且不误记为关闭档不可用", async () => {
    const server = await startFakeResponsesServer((body, index) => {
      if (body.reasoning?.effort === "xhigh") {
        return {
          status: 400,
          body: {
            error: {
              message: "Unsupported value: 'xhigh' is not supported with this model.",
              type: "invalid_request_error",
              param: "reasoning.effort",
              code: "unsupported_value",
            },
          },
        };
      }
      return { status: 200, text: `ok ${index}` };
    });
    servers.push(server);

    const { hob } = makeCustomHob(server.baseUrl, "no-xhigh", "off");
    try {
      await hob.runtime.providers.apply();
      const piRuntime = await hob.runtime.pi.runtime();
      const model = await hob.runtime.pi.model("gw/no-xhigh");

      const first = await piRuntime.completeSimple(
        model,
        { messages: [{ role: "user", content: "try xhigh", timestamp: Date.now() }] },
        { reasoning: "xhigh" },
      );
      expect(first.stopReason).toBe("stop");
      expect(server.requests).toHaveLength(2);
      expect(server.requests[0]!.reasoning?.effort).toBe("xhigh");
      expect(server.requests[1]!.reasoning).toBeUndefined();

      // 之后走关闭思考档仍正常发 effort: "none"（未被 xhigh 报错误记）
      const second = await piRuntime.completeSimple(
        model,
        { messages: [{ role: "user", content: "try off", timestamp: Date.now() }] },
        {},
      );
      expect(second.stopReason).toBe("stop");
      expect(server.requests).toHaveLength(3);
      expect(server.requests[2]!.reasoning).toEqual({ effort: "none" });
    } finally {
      hob.close();
    }
  });
});

describe("溢出自动整理的兜底恢复与兜底也做不了时的用户提示", () => {
  it("溢出整理摘要被截断时自动改用简版兜底摘要并继续完成本轮回复", async () => {
    const hob = makeHob({}, { memory: "off", tokensPerSecond: -1 });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const largeReply = "内".repeat(32_000);
      for (let i = 0; i < 4; i++) {
        hob.faux.setResponses([text(`${largeReply}-${i}`)]);
        await hob.runtime.router.send("hob", { text: `历史 ${i}：${"问".repeat(4_000)}` });
        await hob.runtime.router.waitIdle("hob");
      }

      // 本轮对话触发 context_length_exceeded，溢出整理摘要被截断（续写最多 2 次仍截断）-> 自动改用简版摘要并重试回复
      hob.faux.setResponses([
        () =>
          fauxAssistantMessage("", {
            stopReason: "error",
            errorMessage: 'API error (400): {"error":{"code":"context_length_exceeded","message":"maximum context length exceeded"}}',
          }),
        () => fauxAssistantMessage("半截摘要", { stopReason: "length" }),
        () => fauxAssistantMessage("半截摘要", { stopReason: "length" }),
        () => fauxAssistantMessage("半截摘要", { stopReason: "length" }),
        text("整理后已继续回复"),
      ]);
      await hob.runtime.router.send("hob", { text: "继续聊" });
      await hob.runtime.router.waitIdle("hob");

      const items = hob.runtime.router.items("hob").items;
      expect(items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "note", text: expect.stringContaining("改用简版摘要整理较早的对话") }),
          expect.objectContaining({ kind: "assistant", text: "整理后已继续回复" }),
        ]),
      );
      expect(items.some((i) => i.kind === "note" && i.text.includes("未能回复：对话已达到模型上下文上限"))).toBe(false);
    } finally {
      errSpy.mockRestore();
      hob.close();
    }
  });

  it("溢出整理连兜底也做不了（如超时）时，告知用户上下文已满并建议更换模型或创建新话题，而不是提示重发", async () => {
    const hob = makeHob(
      {},
      { memory: "off", tokensPerSecond: -1, compaction: { idleTimeoutMs: 40 } },
    );
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const largeReply = "内".repeat(32_000);
      for (let i = 0; i < 4; i++) {
        hob.faux.setResponses([text(`${largeReply}-${i}`)]);
        await hob.runtime.router.send("hob", { text: `历史 ${i}：${"问".repeat(4_000)}` });
        await hob.runtime.router.waitIdle("hob");
      }

      // 让溢出压缩流挂起以触发超时（超时不兜底），验证只在兜底也做不了时给出 #78 上下文上限失败提示
      const state = await hob.runtime.router.ensure("hob");
      const origStream = state.session!.agent.streamFunction;
      state.session!.agent.streamFunction = (reqModel, context, request) => {
        if (state.session!.isCompacting) return createAssistantMessageEventStream();
        return origStream(reqModel, context, request);
      };

      hob.faux.setResponses([
        () =>
          fauxAssistantMessage("", {
            stopReason: "error",
            errorMessage: 'API error (400): {"error":{"code":"context_length_exceeded","message":"maximum context length exceeded"}}',
          }),
      ]);
      await hob.runtime.router.send("hob", { text: "继续聊" });
      await hob.runtime.router.waitIdle("hob");

      const notes = hob.runtime.router.items("hob").items.filter((item) => item.kind === "note");
      const lastNote = notes.at(-1);
      expect(lastNote?.kind).toBe("note");
      if (lastNote?.kind === "note") {
        expect(lastNote.text).toContain("对话已达到模型上下文上限");
        expect(lastNote.text).toContain("自动整理超时未能完成");
        expect(lastNote.text).not.toContain("简版摘要");
        expect(lastNote.text).toContain("更换上下文更大的模型");
        expect(lastNote.text).toContain("创建新话题");
        expect(lastNote.text).not.toContain("可重新发送");
      }
    } finally {
      errSpy.mockRestore();
      hob.close();
    }
  });
});
