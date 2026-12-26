// 487 压缩方式切换：智能压缩（默认，Hob 自己的一套）与基础压缩（pi 原生行为）。
// 全部用 pi-ai 的假模型跑，不依赖真实模型。
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { SettingsManager, buildSessionProjection } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import type { CompactionMode } from "../../shared/types.ts";
import { compactionModeOf } from "../../shared/background.ts";
import { PiHost } from "../src/pi.ts";
import { applyCompactionPolicyToSettings } from "../src/compaction/index.ts";
import { SettingsStore } from "../src/settings.ts";
import { logAt, rmSync, writeFileSync } from "./stored-files.ts";

/** pi 原生默认：窗口 − 16K 触发、保留尾部 2 万 token（engine 的 settings-defaults）。 */
const NATIVE_RESERVE_TOKENS = 16_384;
const NATIVE_KEEP_RECENT_TOKENS = 20_000;

function makeTempPiHost(options: {
  models?: Array<{ id: string; contextWindow: number; maxTokens?: number }>;
  prune?: ConstructorParameters<typeof PiHost>[0]["prune"];
}) {
  const dir = mkdtempSync(join(tmpdir(), "hob-compact-mode-"));
  const faux = fauxProvider({
    provider: "hob-faux",
    models: options.models ?? [{ id: "m-128k", contextWindow: 128_000, maxTokens: 16_384 }],
    tokensPerSecond: -1,
  });
  const host = new PiHost({
    home: dir,
    engineDir: join(dir, "engine"),
    nativeProviders: [faux.provider],
    retry: { maxRetries: 0, baseDelayMs: 1 },
    ...(options.prune ? { prune: options.prune } : {}),
  });
  return {
    dir,
    faux,
    host,
    file: join(dir, "session.jsonl"),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** 用受控的输入用量包装非压缩对话流，模拟服务商返回的 prompt_tokens（触发点判定用它）。 */
function controlReportedInputTokens(opened: { session: { isCompacting: boolean; agent: { streamFunction: any } } }) {
  let reportedInputTokens = 0;
  const origStream = opened.session.agent.streamFunction;
  opened.session.agent.streamFunction = (reqModel: any, context: any, request: any) => {
    if (opened.session.isCompacting) return origStream(reqModel, context, request);
    const wrapped = createAssistantMessageEventStream();
    void (async () => {
      const inner = await origStream(reqModel, context, request);
      const patchUsage = (msg: any) => ({
        ...msg,
        usage: {
          input: reportedInputTokens,
          output: 50,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: reportedInputTokens + 50,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      });
      for await (const ev of inner) {
        if (ev.type === "done") {
          const patched = patchUsage(ev.message);
          wrapped.push({ ...ev, message: patched });
          wrapped.end(patched);
          return;
        }
        wrapped.push(ev);
      }
      const final = patchUsage(await inner.result());
      wrapped.end(final);
    })();
    return wrapped;
  };
  return {
    set: (tokens: number) => {
      reportedInputTokens = tokens;
    },
  };
}

function projectedTextOf(manager: { getBranch: () => unknown[] }): string {
  return JSON.stringify(buildSessionProjection(manager.getBranch() as never).messages);
}

describe("压缩方式：设置读取与策略放行", () => {
  it("基础压缩下 getCompactionSettings 原样返回 pi 原生默认，智能压缩按窗口比例改写", () => {
    const manager = SettingsManager.inMemory({ compaction: { enabled: true } });
    let mode: CompactionMode = "basic";
    applyCompactionPolicyToSettings(manager, undefined, () => mode);
    const model = { provider: "hob-faux", id: "m-128k", contextWindow: 128_000, maxTokens: 16_384 } as never;
    // 基础压缩：reserveTokens / keepRecentTokens 与 pi 自己的默认完全一致（触发点 = 窗口 − 16K）
    expect(manager.getCompactionSettings(model)).toEqual({
      enabled: true,
      reserveTokens: NATIVE_RESERVE_TOKENS,
      keepRecentTokens: NATIVE_KEEP_RECENT_TOKENS,
    });
    // 智能压缩：128K/16K 的触发线是有效输入窗口（111616）的 75% = 83712，尾部预算 1 万
    mode = "smart";
    const smart = manager.getCompactionSettings(model);
    expect(smart.enabled).toBe(true);
    expect(smart.reserveTokens).toBe(128_000 - 83_712);
    expect(smart.keepRecentTokens).toBe(10_000);
  });

  it("老设置文件没有 compaction 字段时读出来是智能压缩，只认 basic", () => {
    expect(compactionModeOf({})).toBe("smart");
    expect(compactionModeOf({ compaction: undefined })).toBe("smart");
    expect(compactionModeOf({ compaction: "basic" })).toBe("basic");
    expect(compactionModeOf({ compaction: "smart" })).toBe("smart");
  });
});

describe("压缩方式：设置存储", () => {
  it("旧设置文件没有 compaction 字段时按智能压缩；patch 可切换、落盘后仍是选中项，非法值拒绝", () => {
    const home = mkdtempSync(join(tmpdir(), "hob-compact-set-"));
    try {
      mkdirSync(join(home, "system"), { recursive: true });
      writeFileSync(
        join(home, "system", "settings.json"),
        JSON.stringify({
          revision: 3,
          settings: {
            models: { roster: [], conversation: { ref: "", thinking: "low" }, work: { ref: "", thinking: "high" } },
          },
        }),
      );
      const store = new SettingsStore(home);
      expect(store.settings.models.compaction).toBeUndefined();
      expect(compactionModeOf(store.settings.models)).toBe("smart");

      const saved = store.patch(store.get().revision, { models: { compaction: "basic" } });
      expect(saved?.settings.models.compaction).toBe("basic");
      // 重新读盘（刷新后仍是基础压缩）
      expect(new SettingsStore(home).settings.models.compaction).toBe("basic");

      // 切回智能压缩
      const back = store.patch(store.get().revision, { models: { compaction: "smart" } });
      expect(back?.settings.models.compaction).toBeUndefined();
      expect(compactionModeOf(store.settings.models)).toBe("smart");

      expect(() => store.patch(store.get().revision, { models: { compaction: "fast" as never } })).toThrow("压缩方式无效");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("压缩方式：端到端（假模型 + 真实 AgentSession）", () => {
  it("基础压缩按 pi 原生触发点与保留尾部压缩：90K 不压、120K 才压，摘要走 pi 自己的写法，压缩前仍通知记忆插件", async () => {
    // 128K 窗口 / 16K 输出：基础压缩触发线 = 128K − 16K = 111616；
    // 每轮真实体量约 12K token（用户 24K 字 + 回复 24K 字），四轮共约 48K，原生保留尾部 2 万 token。
    const env = makeTempPiHost({});
    try {
      const beforeCompact = vi.fn();
      const opened = await env.host.open({
        log: logAt(env.file),
        cwd: env.dir,
        model: "hob-faux/m-128k",
        thinking: "off",
        systemPrompt: () => "你是一个测试助手。",
        tools: [],
        customTools: [],
        compactionMode: () => "basic",
        onBeforeCompact: beforeCompact,
      });
      const usage = controlReportedInputTokens(opened as never);
      const compactions = () => opened.manager.getEntries().filter((e) => e.type === "compaction");

      const seed = async (tag: string, reported: number) => {
        usage.set(reported);
        env.faux.setResponses([() => fauxAssistantMessage(`${tag}回复：` + "答".repeat(24_000))]);
        await opened.session.prompt(`${tag}问题mark-${tag}：` + "问".repeat(24_000));
      };
      await seed("t1", 30_000);
      await seed("t2", 60_000);
      // 90K：超过智能触发线（83712）但低于基础触发线（111616），基础压缩不动
      await seed("t3", 90_000);
      expect(compactions()).toHaveLength(0);
      expect(projectedTextOf(opened.manager)).toContain("mark-t1");

      // 120K：本轮结束后按基础触发线压缩；排队里先消耗本轮回复，再由 pi 自己的摘要清空下一条
      usage.set(120_000);
      env.faux.setResponses([
        () => fauxAssistantMessage("t4回复：" + "答".repeat(24_000)),
        () => fauxAssistantMessage("## Goal\npi 原生格式的摘要"),
      ]);
      await opened.session.prompt("t4问题mark-t4：" + "问".repeat(24_000));
      expect(compactions()).toHaveLength(1);
      const basicEntry = compactions()[0]!;
      if (basicEntry.type !== "compaction") throw new Error("unreachable");
      expect(basicEntry.summary).toContain("pi 原生格式的摘要");
      expect((basicEntry.details as { hobCompaction?: unknown } | undefined)?.hobCompaction).toBeUndefined();

      // 保留尾部：按 2 万 token 保留最近对话（t3、t4），更早的 t1、t2 换成摘要
      const projected = projectedTextOf(opened.manager);
      expect(projected).not.toContain("mark-t1");
      expect(projected).not.toContain("mark-t2");
      expect(projected).toContain("mark-t3");
      expect(projected).toContain("mark-t4");
      expect(buildSessionProjection(opened.manager.getBranch()).messages.some((m) => m.role === "compactionSummary")).toBe(true);

      // 压缩前通知了记忆插件（481 与压缩方式无关），带上了要压缩的消息
      expect(beforeCompact).toHaveBeenCalledTimes(1);
      const payload = beforeCompact.mock.calls[0]![0] as { reason: string; messagesToCompact: unknown[] };
      expect(payload.reason).toBe("threshold");
      expect(payload.messagesToCompact.length).toBeGreaterThan(0);

      opened.session.dispose();
    } finally {
      env.cleanup();
    }
  });

  it("同一个已打开的会话上切回智能压缩：下一次判断就按智能触发线压缩，摘要走 Hob 自己的一套", async () => {
    const env = makeTempPiHost({});
    try {
      let mode: CompactionMode = "basic";
      const beforeCompact = vi.fn();
      const opened = await env.host.open({
        log: logAt(env.file),
        cwd: env.dir,
        model: "hob-faux/m-128k",
        thinking: "off",
        systemPrompt: () => "你是一个测试助手。",
        tools: [],
        customTools: [],
        compactionMode: () => mode,
        onBeforeCompact: beforeCompact,
      });
      const usage = controlReportedInputTokens(opened as never);
      const compactions = () => opened.manager.getEntries().filter((e) => e.type === "compaction");

      const seed = async (tag: string, reported: number) => {
        usage.set(reported);
        env.faux.setResponses([() => fauxAssistantMessage(`${tag}回复：` + "答".repeat(24_000))]);
        await opened.session.prompt(`${tag}问题：` + "问".repeat(24_000));
      };
      // 三轮共约 36K 真实体量（超过智能尾部预算 1 万，压缩有内容可压），90K 低于基础触发线
      await seed("t1", 30_000);
      await seed("t2", 60_000);
      await seed("t3", 90_000);
      expect(compactions()).toHaveLength(0);

      // 不重开会话，直接切回智能压缩：下一次判断（新一轮开始前）读到新设置，
      // 上一轮的 90K 已超过智能触发线 83712，先压缩再发本轮请求
      mode = "smart";
      usage.set(20_000); // 本轮对话回报低用量，避免压缩后立刻再次触发
      env.faux.setResponses([
        () => fauxAssistantMessage("## Goal\n智能压缩摘要"),
        () => fauxAssistantMessage("t4回复：" + "答".repeat(24_000)),
      ]);
      await opened.session.prompt("t4问题：" + "问".repeat(24_000));
      expect(compactions()).toHaveLength(1);
      const smartEntry = compactions()[0]!;
      expect((smartEntry.details as { hobCompaction?: unknown } | undefined)?.hobCompaction).toBeTruthy();
      expect(beforeCompact).toHaveBeenCalledTimes(1);

      opened.session.dispose();
    } finally {
      env.cleanup();
    }
  });

  it("基础压缩不做无 LLM 瘦身：大工具结果不写 context_edit；同样的会话在智能压缩下会瘦身", async () => {
    // 64K / 8K 输出：智能瘦身暖触发线 = 47600 × 0.6 ≈ 28560，6 份 24K 字（~6K token）文档会越过；
    // 基础压缩触发线 47616，全程约 40K 不会压缩。
    const env = makeTempPiHost({
      models: [{ id: "m-64k", contextWindow: 64_000, maxTokens: 8_192 }],
      prune: { warmMinReclaimTokens: 4_096 },
    });
    try {
      let mode: CompactionMode = "basic";
      let callSeq = 0;
      const openWith = async () =>
        env.host.open({
          log: logAt(env.file),
          cwd: env.dir,
          model: "hob-faux/m-64k",
          thinking: "off",
          systemPrompt: () => "你是一个测试助手。",
          tools: ["inspect_doc"],
          customTools: [
            {
              name: "inspect_doc",
              label: "inspect_doc",
              description: "读取长文档",
              parameters: Type.Object({ name: Type.String() }),
              execute: async (_id, params: { name: string }) => {
                callSeq += 1;
                return {
                  content: [{ type: "text", text: `DOC(${params.name}) #${callSeq}\n` + "文".repeat(24_000) }],
                  details: {},
                };
              },
            },
          ],
          compactionMode: () => mode,
        });
      const driveTurns = async (opened: Awaited<ReturnType<typeof openWith>>, tag: string) => {
        for (let i = 1; i <= 6; i++) {
          env.faux.setResponses([
            () => fauxAssistantMessage([fauxToolCall("inspect_doc", { name: `${tag}-${i}.md` })], { stopReason: "toolUse" }),
            () => fauxAssistantMessage(`已读完 ${tag}-${i}.md。`),
          ]);
          await opened.session.prompt(`请读取 ${tag}-${i}.md`);
        }
      };

      // 基础压缩：同样的大工具结果积累，不瘦身、不压缩
      const basic = await openWith();
      await driveTurns(basic, "basic");
      expect(basic.manager.getEntries().filter((e) => e.type === "context_edit")).toHaveLength(0);
      expect(basic.manager.getEntries().filter((e) => e.type === "compaction")).toHaveLength(0);
      basic.session.dispose();

      // 对照：同样负载在智能压缩下会先瘦身（479 的行为不变）
      mode = "smart";
      const smart = await openWith();
      await driveTurns(smart, "smart");
      expect(smart.manager.getEntries().filter((e) => e.type === "context_edit").length).toBeGreaterThan(0);
      smart.session.dispose();
    } finally {
      env.cleanup();
    }
  });
});
