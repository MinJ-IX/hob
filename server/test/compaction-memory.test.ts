import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { memoryDir } from "../src/config.ts";
import { PiHost } from "../src/pi.ts";
import { createMemoryManager } from "../src/memory/registry.ts";
import { extractLocalPreCompactNotes, formatPreCompactTranscript } from "../src/memory/pre-compact.ts";
import { createLocalMemoryAdapter } from "../src/memory/providers/local.ts";
import { createKiokuMemoryAdapter, saveKiokuConnection } from "../src/memory/providers/kioku.ts";
import { createLoreMemoryAdapter, saveLoreConnection } from "../src/memory/providers/lore.ts";
import type { MemoryPreCompactionPayload, MemoryProviderAdapter, MemoryTurnContext } from "../src/memory/types.ts";
import { makeHob, text, waitFor } from "./helpers.ts";
import { existsSync, logAt, readFileSync, rmSync } from "./stored-files.ts";

function makeCtx(overrides: Partial<MemoryTurnContext> = {}): MemoryTurnContext {
  return {
    sessionId: "hob:dm:hob:e0",
    place: {},
    role: "router",
    assistantId: "hob",
    chatType: "direct",
    ...overrides,
  };
}

function makePayload(overrides: Partial<MemoryPreCompactionPayload> = {}): MemoryPreCompactionPayload {
  return {
    reason: "threshold",
    tokensBefore: 60_000,
    messagesToCompact: [
      {
        role: "user",
        content: [{ type: "text", text: "记住：以后所有周报都用简洁的中文要点列出，不要写长段落。" }],
        timestamp: 1000,
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "好的，已记下周报格式偏好。" }],
        api: "openai-completions",
        provider: "hob-faux",
        model: "faux-1",
        usage: {
          input: 100,
          output: 20,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 120,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: 1001,
      },
      {
        role: "user",
        content: [{ type: "text", text: "请记住我的密钥 token=sk-proj-secret1234567890abcdef" }],
        timestamp: 1002,
      },
    ],
    ...overrides,
  };
}

describe("压缩前通知记忆插件", () => {
  it("本地记忆在压缩前把明确偏好/规则记进当日笔记，跳过含密钥消息且幂等去重", () => {
    const home = mkdtempSync(join(tmpdir(), "hob-mem-local-pre-"));
    try {
      const fixedNow = Date.UTC(2026, 11, 17, 10, 30, 0);
      const adapter = createLocalMemoryAdapter({ home, now: () => fixedNow });
      const ctx = makeCtx();
      const payload = makePayload();

      adapter.onBeforeCompact(ctx, payload);
      // 同一批内容重复触发应去重，不重复追加
      adapter.onBeforeCompact(ctx, payload);

      const d = new Date(fixedNow);
      const pad = (n: number) => String(n).padStart(2, "0");
      const dateStr = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      const dailyFile = join(memoryDir(home), `${dateStr}.md`);
      expect(existsSync(dailyFile)).toBe(true);

      const content = readFileSync(dailyFile, "utf8");
      expect(content).toContain("以后所有周报都用简洁的中文要点列出");
      expect(content).not.toContain("sk-proj-secret1234567890abcdef");
      expect(content.match(/以后所有周报都用简洁的中文要点列出/g)).toHaveLength(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("本地记忆只摘用户本人明确表达长期要求的那一句：问句、转述别人的话、群里其他助手发言与各类密钥均不记", () => {
    const knownSecret = "opaque-memory-secret-54321";

    // 1) 正例：只提取长期要求那一句，不把整条消息的闲聊一起记进去
    const extracted = extractLocalPreCompactNotes(
      [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "【现在】2026-12-17 10:00 周四\n\n顺便看看昨天的构建日志。记住：以后回复请统一用中文要点列出。这个接口晚点再测。",
            },
          ],
          timestamp: 1000,
        },
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "Please check app.ts. From now on, always use pnpm for package installs. Thanks!",
            },
          ],
          timestamp: 1001,
        },
      ],
      { knownSecrets: [knownSecret] },
    );
    expect(extracted).toEqual([
      "记住：以后回复请统一用中文要点列出。",
      "From now on, always use pnpm for package installs.",
    ]);

    // 2) 反例：问句、宽泛词（默认用法/规则/偏好/约定/convention/prefer）、转述别人的话均不记
    const rejected = extractLocalPreCompactNotes([
      {
        role: "user",
        content: [{ type: "text", text: "这个函数的默认用法是什么，规则你帮我查下" }],
        timestamp: 2000,
      },
      {
        role: "user",
        content: [{ type: "text", text: "以后都要用 pnpm 吗？" }],
        timestamp: 2001,
      },
      {
        role: "user",
        content: [{ type: "text", text: "What is our naming convention and which do you prefer?" }],
        timestamp: 2002,
      },
      {
        role: "user",
        content: [{ type: "text", text: "Can we always use TypeScript here?" }],
        timestamp: 2003,
      },
      {
        role: "user",
        content: [{ type: "text", text: "同事说以后都用 GraphQL，但我还不确定。" }],
        timestamp: 2004,
      },
      {
        role: "user",
        content: [{ type: "text", text: "客户要求以后每次交付都附英文说明。" }],
        timestamp: 2005,
      },
      {
        role: "user",
        content: [{ type: "text", text: "文章里写道：从现在起不要再使用全局状态。" }],
        timestamp: 2006,
      },
      {
        role: "user",
        content: [{ type: "text", text: "My colleague said to always use tabs instead of spaces." }],
        timestamp: 2007,
      },
      {
        role: "user",
        content: [{ type: "text", text: "> 记住：以后一律用英文回复" }],
        timestamp: 2008,
      },
    ]);
    expect(rejected).toEqual([]);

    // 3) 群聊里只记「用户：…」的明确长期要求，其他助手与系统的发言不记
    const groupNotes = extractLocalPreCompactNotes(
      [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: [
                "【现在】2026-12-17 10:05 周四",
                "",
                "研发助手：记住：以后统一用 vitest 跑测试。",
                "系统：从现在起所有定时任务已暂停。",
                "用户：先看下发布清单。以后发布前都先跑一次 typecheck。",
              ].join("\n"),
            },
          ],
          timestamp: 3000,
        },
      ],
      { chatType: "group" },
    );
    expect(groupNotes).toEqual(["以后发布前都先跑一次 typecheck。"]);

    // 4) 各类密钥（X-Api-Key / --password= / DB_PASSWORD= / AKIA / URL access_token / Authorization: Basic / 已知密钥）
    // 均不出现在本地记忆和压缩前对话摘录中
    const secretMessages = [
      "记住：以后调用带上 X-Api-Key: mem-header-111。",
      "记住：以后脚本传 --password=mem-flag-222。",
      "记住：以后环境配 DB_PASSWORD=mem-db-333。",
      "记住：以后账号用 AKIAIOSFODNN7EXAMPLE。",
      "记住：以后回调走 https://api.example.com/cb?access_token=mem-url-444。",
      "记住：以后认证头写 Authorization: Basic dXNlcjpwYXNzNTU1。",
      `记住：以后密钥用 ${knownSecret}。`,
    ].map((text, idx) => ({
      role: "user" as const,
      content: [{ type: "text" as const, text }],
      timestamp: 4000 + idx,
    }));

    const localNotes = extractLocalPreCompactNotes(secretMessages, { knownSecrets: [knownSecret] });
    const transcript = formatPreCompactTranscript(secretMessages, undefined, [knownSecret]);
    const combined = `${localNotes.join("\n")}\n${transcript}`;
    for (const leak of [
      "mem-header-111",
      "mem-flag-222",
      "mem-db-333",
      "AKIAIOSFODNN7EXAMPLE",
      "mem-url-444",
      "access_token",
      "dXNlcjpwYXNzNTU1",
      knownSecret,
    ]) {
      expect(combined).not.toContain(leak);
    }
  });

  it("Kioku 在压缩前收到 session.pre_compact 通知且已脱敏；服务端不支持时不阻塞也不污染 turn.end 退避", async () => {
    const home = mkdtempSync(join(tmpdir(), "hob-mem-kioku-pre-"));
    try {
      saveKiokuConnection(home, { baseUrl: "http://127.0.0.1:41999", apiKey: "kk_test_key_123456" }, {});
      const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
      const fetchImpl: typeof fetch = async (input, init) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        calls.push({ url, body });
        // 模拟服务端尚未支持 session.pre_compact，返回 404；但 turn.end 返回 200
        if (body.event === "session.pre_compact") {
          return new Response("Not Found", { status: 404 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      };

      const adapter = createKiokuMemoryAdapter({ home, fetchImpl, env: {} });
      const ctx = makeCtx();
      await adapter.onBeforeCompact(ctx, makePayload());

      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toBe("http://127.0.0.1:41999/v1/lifecycle/event");
      expect(calls[0]!.body).toMatchObject({
        event: "session.pre_compact",
        sessionId: "hob:dm:hob:e0",
        reason: "threshold",
        tokensBefore: 60_000,
      });
      expect(String(calls[0]!.body.transcript)).toContain("周报都用简洁的中文要点列出");
      expect(String(calls[0]!.body.transcript)).not.toContain("sk-proj-secret1234567890abcdef");

      // 404 不应触发写退避：紧接着上报 turn.end 应正常发出
      await adapter.onTurnEnd(ctx, { user: "hi", reply: "hello" });
      expect(calls).toHaveLength(2);
      expect(calls[1]!.body).toMatchObject({ event: "turn.end" });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("Lore 在压缩前收到 lore.lifecycle.v1 session.pre_compact 通知；服务端报错或不支持时静默跳过", async () => {
    const home = mkdtempSync(join(tmpdir(), "hob-mem-lore-pre-"));
    try {
      saveLoreConnection(home, { baseUrl: "http://127.0.0.1:41998", token: "lore_tok_12345" });
      const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
      const fetchImpl: typeof fetch = async (input, init) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        calls.push({ url, body });
        return new Response("Not Implemented", { status: 501 });
      };

      const adapter = createLoreMemoryAdapter({ home, fetchImpl, env: {} });
      await expect(adapter.onBeforeCompact(makeCtx(), makePayload())).resolves.toBeUndefined();

      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toBe("http://127.0.0.1:41998/api/lifecycle/event?client_type=pi");
      expect(calls[0]!.body).toMatchObject({
        protocol_version: "lore.lifecycle.v1",
        event: { name: "session.pre_compact", native_name: "session_before_compact" },
        normalized: {
          session_id: "hob:dm:hob:e0",
          reason: "threshold",
          tokens_before: 60_000,
        },
      });
      expect(String((calls[0]!.body.normalized as Record<string, unknown>).transcript)).not.toContain(
        "sk-proj-secret1234567890abcdef",
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("插件不支持、抛错或挂起超时均不阻塞压缩", async () => {
    const home = mkdtempSync(join(tmpdir(), "hob-mem-mgr-pre-"));
    try {
      // 1) 不支持 onBeforeCompact 的插件直接跳过
      const minimalAdapter: MemoryProviderAdapter = {
        id: "off",
        meta: {},
        isConfigured: () => true,
        promptLines: () => [],
        allowedToolPatterns: () => [],
        classifyTool: () => undefined,
      };
      const mgrOff = createMemoryManager({ home, getProvider: () => "off", adapters: [minimalAdapter] });
      await expect(mgrOff.onBeforeCompact(makeCtx(), makePayload())).resolves.toBeUndefined();

      // 2) 抛错的插件被隔离
      const throwingAdapter: MemoryProviderAdapter = {
        ...minimalAdapter,
        id: "local",
        onBeforeCompact: async () => {
          throw new Error("plugin exploded");
        },
      };
      const mgrThrow = createMemoryManager({ home, getProvider: () => "local", adapters: [throwingAdapter] });
      await expect(mgrThrow.onBeforeCompact(makeCtx(), makePayload())).resolves.toBeUndefined();

      // 3) 挂起的插件受超时上限保护，不阻塞压缩
      let aborted = false;
      const hangingAdapter: MemoryProviderAdapter = {
        ...minimalAdapter,
        id: "kioku",
        onBeforeCompact: async (_ctx, payload) => {
          await new Promise<void>((resolve) => {
            payload.signal?.addEventListener("abort", () => {
              aborted = true;
              resolve();
            });
          });
        },
      };
      const mgrHang = createMemoryManager({ home, getProvider: () => "kioku", adapters: [hangingAdapter] });
      const start = Date.now();
      await mgrHang.onBeforeCompact(makeCtx(), makePayload(), 40);
      expect(Date.now() - start).toBeLessThan(300);
      expect(aborted).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("Router 端到端：压缩前先通知记忆插件、插件报错仍正常压缩，压缩后保留刷新记忆开场内容", async () => {
    const hob = makeHob({}, { memory: "off", tokensPerSecond: -1 });
    try {
      const order: string[] = [];
      let receivedCount = 0;

      // 替换内存里的活跃适配器为自定义探针，验证压缩前通知与压缩后刷新的完整顺序
      const probeAdapter: MemoryProviderAdapter = {
        id: "off",
        meta: {},
        isConfigured: () => true,
        promptLines: () => [],
        allowedToolPatterns: () => [],
        classifyTool: () => undefined,
        onBeforeCompact: async (_ctx, payload) => {
          receivedCount = payload.messagesToCompact.length;
          order.push("before_compact");
          // 即使插件报错也不能阻断压缩
          throw new Error("transient memory write error");
        },
        onSessionCompacted: async () => {
          order.push("after_compacted");
        },
        onSessionOpen: async () => {
          order.push("refresh_open");
          return { stablePrompt: "memory-boot-refreshed" };
        },
      };
      hob.runtime.memory.register(probeAdapter);

      for (let i = 0; i < 4; i++) {
        hob.faux.setResponses([text(`长历史答复 ${i}：` + "答".repeat(32_000))]);
        await hob.runtime.router.send("hob", { text: `长历史问题 ${i}：` + "问".repeat(4_000) });
        await hob.runtime.router.waitIdle("hob");
      }

      const state = await hob.runtime.router.ensure("hob");
      order.length = 0;
      hob.faux.setResponses([
        () => {
          order.push("summarize_llm");
          return fauxAssistantMessage("## Goal\n正常精简摘要");
        },
      ]);
      await state.session!.compact();

      await waitFor(() => order.includes("refresh_open"), 3_000);
      expect(receivedCount).toBeGreaterThan(0);
      expect(order).toEqual(["before_compact", "summarize_llm", "after_compacted", "refresh_open"]);
    } finally {
      hob.close();
    }
  });

  it("压缩前钩子受超时上限约束（超时跳过不阻塞压缩），之后摘要卡住仍按空闲超时取消", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hob-compact-hook-timeout-"));
    try {
      const faux = fauxProvider({
        provider: "hob-faux",
        models: [{ id: "m-64k", contextWindow: 64_000, maxTokens: 8_192 }],
        tokensPerSecond: -1,
      });

      // 场景 1：钩子挂起超过 preCompactTimeoutMs（50ms）时被中止跳过，压缩仍正常完成
      const hostSkip = new PiHost({
        home: dir,
        engineDir: join(dir, "engine-1"),
        nativeProviders: [faux.provider],
        retry: { maxRetries: 0, baseDelayMs: 1 },
        compaction: { preCompactTimeoutMs: 50, idleTimeoutMs: 2_000 },
      });
      let hookAborted = false;
      const opened1 = await hostSkip.open({
        log: logAt(join(dir, "s1.jsonl")),
        cwd: dir,
        model: "hob-faux/m-64k",
        thinking: "off",
        systemPrompt: () => "测试助手",
        tools: [],
        customTools: [],
        onBeforeCompact: async (payload) => {
          await new Promise<void>((resolve) => {
            payload.signal.addEventListener("abort", () => {
              hookAborted = true;
              resolve();
            });
          });
        },
      });
      for (let i = 0; i < 4; i++) {
        faux.setResponses([() => fauxAssistantMessage(`历史 ${i}：` + "答".repeat(16_000))]);
        await opened1.session.prompt(`问题 ${i}：` + "问".repeat(4_000));
      }
      const t0 = Date.now();
      faux.setResponses([() => fauxAssistantMessage("## Goal\n钩子超时跳过后仍正常压缩")]);
      const res1 = await opened1.session.compact();
      expect(Date.now() - t0).toBeLessThan(1_000);
      expect(hookAborted).toBe(true);
      expect(res1.summary).toContain("钩子超时跳过后仍正常压缩");
      opened1.session.dispose();

      // 场景 2：钩子跑完以后摘要请求卡住不出字，照样按空闲超时取消（钩子 90ms + 空闲超时 120ms）
      const hostBudget = new PiHost({
        home: dir,
        engineDir: join(dir, "engine-2"),
        nativeProviders: [faux.provider],
        retry: { maxRetries: 0, baseDelayMs: 1 },
        compaction: { preCompactTimeoutMs: 500, idleTimeoutMs: 120 },
      });
      const opened2 = await hostBudget.open({
        log: logAt(join(dir, "s2.jsonl")),
        cwd: dir,
        model: "hob-faux/m-64k",
        thinking: "off",
        systemPrompt: () => "测试助手",
        tools: [],
        customTools: [],
        onBeforeCompact: async () => {
          await new Promise((resolve) => setTimeout(resolve, 90));
        },
      });
      for (let i = 0; i < 4; i++) {
        faux.setResponses([() => fauxAssistantMessage(`历史 ${i}：` + "答".repeat(16_000))]);
        await opened2.session.prompt(`问题 ${i}：` + "问".repeat(4_000));
      }
      const origStream = opened2.session.agent.streamFunction;
      opened2.session.agent.streamFunction = (reqModel, context, request) => {
        if (opened2.session.isCompacting) {
          return createAssistantMessageEventStream();
        }
        return origStream(reqModel, context, request);
      };
      const t1 = Date.now();
      await expect(opened2.session.compact()).rejects.toThrow(/cancelled/i);
      expect(Date.now() - t1).toBeLessThan(1_000);
      expect(opened2.compactionGuard.consumeFailure("manual")?.kind).toBe("timeout");
      opened2.session.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
