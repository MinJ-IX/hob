import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai";
import { setLocale } from "../../shared/i18n.ts";
import "../src/i18n/en/index.ts";
import { PiHost } from "../src/pi.ts";
import {
  briefCompactionError,
  compactionLogPath,
  compactionStartActivityLabel,
  decideCompactionNotice,
  type CompactionRecord,
} from "../src/compaction/index.ts";
import { overflowCompactionFailureText, overflowCompactionModelNote } from "../src/text.ts";
import { IDLE_COMPACTION_IDLE_MS } from "../src/router.ts";
import { makeHob, text, waitFor } from "./helpers.ts";
import { existsSync, fileOf, logAt, readFileSync, rmSync } from "./stored-files.ts";

/** 测试辅助：直接读取并解析会话旁的 `.compaction.ndjson` 文件，将 verification 回填到对应记录上。 */
function loadCompactionLog(sessionFile: string): CompactionRecord[] {
  const file = compactionLogPath(sessionFile);
  if (!existsSync(file)) return [];
  const records: CompactionRecord[] = [];
  const byId = new Map<string, CompactionRecord>();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    if (obj.kind === "attempt") {
      const { kind: _kind, ...rest } = obj;
      const rec = rest as unknown as CompactionRecord;
      records.push(rec);
      byId.set(rec.id, rec);
    } else if (obj.kind === "verification") {
      const target = byId.get(String(obj.recordId));
      if (target) {
        target.effective = obj.effective as CompactionRecord["effective"];
        target.realInputTokensAfter = obj.realInputTokensAfter as number;
      }
    }
  }
  return records;
}

afterEach(() => setLocale("zh-CN"));

describe("压缩用户提示规则（A51）", () => {
  it("状态行文案与中英文翻译正确", () => {
    setLocale("zh-CN");
    expect(compactionStartActivityLabel()).toBe("正在压缩上下文…");
    expect(briefCompactionError("Compaction timed out after 120000ms")).toBe("整理超时");
    expect(briefCompactionError("Nothing compressible in current context")).toBe("当前内容无法再压缩");

    setLocale("en");
    expect(compactionStartActivityLabel()).toBe("Compacting context…");
    expect(briefCompactionError("Compaction timed out after 120000ms")).toBe("Organization timed out");
    expect(briefCompactionError("Nothing compressible in current context")).toBe(
      "Current content cannot be compressed further",
    );
  });

  it("routine 的模型摘要成功不刷屏，非 routine 成功留一行，兜底一律留一行", () => {
    // routine：常规 threshold / 后台闲置 / 定时任务回合 -> 不在对话留行
    expect(decideCompactionNotice({ outcome: "success", mode: "model", reason: "threshold" })).toBeUndefined();
    expect(decideCompactionNotice({ outcome: "success", mode: "model", reason: "manual", isIdle: true })).toBeUndefined();
    expect(
      decideCompactionNotice({ outcome: "success", mode: "model", reason: "overflow", isRoutineTurn: true }),
    ).toBeUndefined();
    expect(decideCompactionNotice({ outcome: "success", mode: "model" })).toBeUndefined();

    // 非 routine 成功 -> 留一行
    expect(decideCompactionNotice({ outcome: "success", mode: "model", reason: "overflow" })).toContain(
      "已自动整理较早内容",
    );
    expect(decideCompactionNotice({ outcome: "success", mode: "model", reason: "manual", isIdle: false })).toContain(
      "已整理较早的对话内容",
    );

    // 兜底（含 routine / 闲置 / 定时任务）：首次留一行，模型摘要恢复前常规触发不重复刷屏
    for (const ctx of [
      { reason: "threshold" as const },
      { reason: "manual" as const, isIdle: true },
      { reason: "overflow" as const, isRoutineTurn: true },
    ]) {
      const line = decideCompactionNotice({ outcome: "success", mode: "fallback", ...ctx });
      expect(line).toContain("简版摘要");
      expect(line).toContain("细节请以当前文件和实际状态为准");
      expect(
        decideCompactionNotice({ outcome: "success", mode: "fallback", fallbackAlreadyNotified: true, ...ctx }),
      ).toBeUndefined();
    }
    // 非常规触发（如 overflow 且非 routine 回合）即便此前提示过仍留一行
    expect(
      decideCompactionNotice({
        outcome: "success",
        mode: "fallback",
        reason: "overflow",
        fallbackAlreadyNotified: true,
      }),
    ).toContain("简版摘要");
  });

  it("失败提示按实际原因区分：超时不提简版摘要、服务商故障提示稍后再试；用户/模型文案分离", () => {
    const timeoutNotice = decideCompactionNotice({
      outcome: "failure",
      reason: "threshold",
      failure: { reason: "threshold", kind: "timeout", message: "Compaction timed out after 120000ms" },
    });
    expect(timeoutNotice).toBe("自动整理超时未能完成，原对话内容已保留。");
    expect(timeoutNotice).not.toContain("简版摘要");

    const providerNotice = decideCompactionNotice({
      outcome: "failure",
      reason: "threshold",
      failure: { reason: "threshold", kind: "provider_error", message: "模型服务返回 502：Bad Gateway" },
    });
    expect(providerNotice).toContain("稍后会再试");

    expect(
      decideCompactionNotice({
        outcome: "failure",
        reason: "threshold",
        failure: { reason: "threshold", kind: "anti_growth", message: "not smaller" },
      }),
    ).toContain("未能缩减内容");

    // overflow 超时：给用户看的文案按实际原因写（不误说「无法生成简版摘要」），给模型看的是不翻的事实说明
    setLocale("en");
    const overflowUserEn = overflowCompactionFailureText("Compaction timed out after 120000ms", "timeout");
    expect(overflowUserEn).toContain("timed out");
    expect(overflowUserEn).not.toContain("brief fallback summary");
    const overflowModel = overflowCompactionModelNote("Compaction timed out after 120000ms", "timeout");
    expect(overflowModel).toBe("上一轮对话已达到模型上下文上限，自动整理超时未能完成，未向用户发出回复。");
    setLocale("zh-CN");
    expect(overflowCompactionFailureText("Compaction timed out after 120000ms", "timeout")).toContain(
      "自动整理超时未能完成",
    );
    expect(overflowCompactionFailureText("Compaction timed out after 120000ms", "timeout")).not.toContain(
      "简版摘要",
    );

    // 断路器首次告警留一行，同一窗口内不再重复
    const firstBreaker = decideCompactionNotice({
      outcome: "failure",
      reason: "threshold",
      failure: {
        reason: "threshold",
        kind: "gate_blocked",
        blockReason: "circuit_breaker",
        message: "Auto-compaction paused (circuit_breaker)",
      },
      breakerAlreadyNotified: false,
    });
    expect(firstBreaker).toContain("自动整理已暂时暂停");
    expect(
      decideCompactionNotice({
        outcome: "failure",
        reason: "threshold",
        failure: {
          reason: "threshold",
          kind: "gate_blocked",
          blockReason: "circuit_breaker",
          message: "Auto-compaction paused (circuit_breaker)",
        },
        breakerAlreadyNotified: true,
      }),
    ).toBeUndefined();

    // 用户取消、结构性无操作、overflow（交由 #78 统一处理）不在此处重复写提示
    expect(
      decideCompactionNotice({ outcome: "failure", reason: "manual", abortedByUser: true, rawError: "aborted" }),
    ).toBeUndefined();
    expect(
      decideCompactionNotice({
        outcome: "failure",
        reason: "threshold",
        failure: { reason: "threshold", kind: "structural_no_op", message: "Nothing compressible" },
      }),
    ).toBeUndefined();
    expect(
      decideCompactionNotice({ outcome: "failure", reason: "overflow", rawError: "Compaction failed" }),
    ).toBeUndefined();
  });
});

describe("压缩结构化记录（A52）", () => {
  it("记录文件紧邻会话文件（非 .jsonl），覆盖模型摘要、兜底摘要、失败与后续有效性核验，且不进模型上下文", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hob-compact-rec-"));
    const faux = fauxProvider({
      provider: "hob-faux",
      models: [{ id: "m-64k", contextWindow: 64_000, maxTokens: 8_192 }],
      tokensPerSecond: -1,
    });
    const host = new PiHost({
      home: dir,
      engineDir: join(dir, "engine"),
      nativeProviders: [faux.provider],
      retry: { maxRetries: 0, baseDelayMs: 1 },
      compaction: { idleTimeoutMs: 40 },
    });
    const sessionFile = join(dir, "router.jsonl");

    try {
      const opened = await host.open({
        log: logAt(sessionFile),
        cwd: dir,
        model: "hob-faux/m-64k",
        thinking: "off",
        systemPrompt: () => "你是一个测试助手。",
        tools: [],
        customTools: [],
      });

      // 拦截普通对话回复以注入受控真实 provider 输入 token
      let reportedInputTokens = 10_000;
      const origStream = opened.session.agent.streamFunction;
      let forceTimeout = false;
      opened.session.agent.streamFunction = (reqModel, context, request) => {
        if (opened.session.isCompacting && forceTimeout) {
          return createAssistantMessageEventStream();
        }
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
          wrapped.end(patchUsage(await inner.result()));
        })();
        return wrapped;
      };

      // 无可压缩内容跳过（没真的压缩）不写 .compaction.ndjson
      await expect(opened.session.compact()).rejects.toThrow();
      expect(existsSync(compactionLogPath(sessionFile))).toBe(false);

      for (let i = 0; i < 4; i++) {
        faux.setResponses([() => fauxAssistantMessage(`答复 ${i}：` + "答".repeat(16_000))]);
        await opened.session.prompt(`问题 ${i}：` + "问".repeat(4_000));
      }

      // 1. 正常模型摘要压缩 -> 记录 summaryKind="model", outcome="committed", effective="pending"
      faux.setResponses([() => fauxAssistantMessage("## Goal\n正常精简摘要")]);
      await opened.session.compact();

      const logFile = compactionLogPath(sessionFile);
      expect(logFile.endsWith(".compaction.ndjson")).toBe(true);
      expect(existsSync(logFile)).toBe(true);

      let records = loadCompactionLog(sessionFile);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        reason: "manual",
        model: "hob-faux/m-64k",
        summaryKind: "model",
        outcome: "committed",
        effective: "pending",
      });
      expect(records[0]!.tokensBefore).toBeGreaterThan(0);
      expect(records[0]!.tokensAfter).toBeGreaterThan(0);
      expect(records[0]!.tokensAfter!).toBeLessThan(records[0]!.tokensBefore);
      expect(records[0]!.durationMs).toBeGreaterThanOrEqual(0);

      // 下一次助手回复返回真实输入 20_000 < 阈值 47_436 -> 回填 effective="effective"
      reportedInputTokens = 20_000;
      for (let i = 0; i < 4; i++) {
        faux.setResponses([() => fauxAssistantMessage(`后续答复 ${i}：` + "新".repeat(16_000))]);
        await opened.session.prompt(`后续问题 ${i}：` + "问".repeat(4_000));
      }
      records = loadCompactionLog(sessionFile);
      expect(records[0]).toMatchObject({
        effective: "effective",
        realInputTokensAfter: 20_000,
      });

      // 2. 摘要输出被截断走确定性兜底 -> 记录 summaryKind="fallback", outcome="fallback", failureKind="truncated"
      faux.setResponses([
        () => fauxAssistantMessage("## Goal\n半截", { stopReason: "length" }),
        () => fauxAssistantMessage("## Goal\n半截", { stopReason: "length" }),
        () => fauxAssistantMessage("## Goal\n半截", { stopReason: "length" }),
      ]);
      await opened.session.compact();
      records = loadCompactionLog(sessionFile);
      expect(records).toHaveLength(2);
      expect(records[1]).toMatchObject({
        reason: "manual",
        summaryKind: "fallback",
        outcome: "fallback",
        failureKind: "truncated",
        effective: "pending",
      });

      // 3. 超时失败 -> 记录 outcome="failed", failureKind="timeout", effective="not_applicable"，且不改 session.jsonl
      for (let i = 0; i < 4; i++) {
        faux.setResponses([() => fauxAssistantMessage(`再攒历史 ${i}：` + "攒".repeat(16_000))]);
        await opened.session.prompt(`再攒问题 ${i}：` + "问".repeat(4_000));
      }
      const entriesBeforeTimeout = opened.manager.getEntries().length;
      forceTimeout = true;
      await expect(opened.session.compact()).rejects.toThrow(/cancelled/i);
      forceTimeout = false;

      expect(opened.manager.getEntries().length).toBe(entriesBeforeTimeout);
      records = loadCompactionLog(sessionFile);
      expect(records).toHaveLength(3);
      expect(records[2]).toMatchObject({
        reason: "manual",
        summaryKind: "none",
        outcome: "failed",
        failureKind: "timeout",
        effective: "not_applicable",
      });

      // 4. 门禁跳过（冷却期内 threshold 自动触发被门禁挡住，未真正压缩）不追加记录
      // 模拟再发一轮对话使 threshold 触发但被刚刚超时打开的 failure_cooldown 挡住
      const countBeforeGateSkip = loadCompactionLog(sessionFile).length;
      reportedInputTokens = 55_000;
      faux.setResponses([() => fauxAssistantMessage("短答复")]);
      await opened.session.prompt("触发门禁跳过");
      expect(loadCompactionLog(sessionFile)).toHaveLength(countBeforeGateSkip);

      // 确认记录文件不包含对话正文，且会话投影中没有任何记录条目
      const rawLog = readFileSync(logFile, "utf8");
      expect(rawLog).not.toContain("后续问题");
      expect(opened.manager.getEntries().some((e) => e.type === "custom" && e.customType === "hob.compaction.record")).toBe(
        false,
      );

      opened.session.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Router 端到端：兜底与失败在对话留一行提示，常规闲置成功不刷屏且状态行显示「正在压缩上下文…」", async () => {
    const hob = makeHob(
      {},
      { memory: "off", tokensPerSecond: -1, compaction: { idleTimeoutMs: 40 } },
    );
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const activities: Array<string | null> = [];
      hob.runtime.bus.subscribe((event) => {
        if (event.type === "router-activity" && event.assistantId === "hob") {
          activities.push(event.activity?.label ?? null);
        }
      });

      for (let i = 0; i < 4; i++) {
        hob.faux.setResponses([text(`历史答复 ${i}：` + "答".repeat(32_000))]);
        await hob.runtime.router.send("hob", { text: `历史问题 ${i}：` + "问".repeat(4_000) });
        await hob.runtime.router.waitIdle("hob");
      }

      const state = await hob.runtime.router.ensure("hob");
      const model = hob.faux.models[0]!;
      vi.spyOn(state.session!, "getContextUsage").mockReturnValue({
        tokens: 180_000,
        contextWindow: model.contextWindow,
        percent: 90,
      });

      // 1) 闲置整理模型正常摘要：状态行显示「正在压缩上下文…」，对话不刷屏
      const notesBefore = hob.runtime.router.items("hob").items.filter((i) => i.kind === "note").length;
      hob.faux.setResponses([() => fauxAssistantMessage("## Goal\n正常精简摘要")]);
      await hob.runtime.router.compactIdleSessions(Date.now() + IDLE_COMPACTION_IDLE_MS);
      expect(activities).toContain("正在压缩上下文…");
      expect(hob.runtime.router.items("hob").items.filter((i) => i.kind === "note")).toHaveLength(notesBefore);

      // 2) 再攒几轮，闲置整理摘要被截断走兜底 -> 第一次留一行，连续第二次常规兜底不重复刷屏
      for (let i = 0; i < 4; i++) {
        hob.faux.setResponses([text(`新历史 ${i}：` + "新".repeat(32_000))]);
        await hob.runtime.router.send("hob", { text: `新问题 ${i}：` + "问".repeat(4_000) });
        await hob.runtime.router.waitIdle("hob");
      }
      hob.faux.setResponses([
        () => fauxAssistantMessage("半截", { stopReason: "length" }),
        () => fauxAssistantMessage("半截", { stopReason: "length" }),
        () => fauxAssistantMessage("半截", { stopReason: "length" }),
      ]);
      await hob.runtime.router.compactIdleSessions(Date.now() + IDLE_COMPACTION_IDLE_MS * 2);
      await waitFor(() =>
        hob.runtime.router
          .items("hob")
          .items.some((i) => i.kind === "note" && i.text.includes("改用简版摘要整理较早的对话")),
      );
      expect(
        hob.runtime.router
          .items("hob")
          .items.filter((i) => i.kind === "note" && i.text.includes("改用简版摘要整理较早的对话")),
      ).toHaveLength(1);

      for (let i = 0; i < 4; i++) {
        hob.faux.setResponses([text(`二轮兜底历史 ${i}：` + "续".repeat(32_000))]);
        await hob.runtime.router.send("hob", { text: `二轮兜底问题 ${i}：` + "问".repeat(4_000) });
        await hob.runtime.router.waitIdle("hob");
      }
      hob.faux.setResponses([
        () => fauxAssistantMessage("又半截", { stopReason: "length" }),
        () => fauxAssistantMessage("又半截", { stopReason: "length" }),
        () => fauxAssistantMessage("又半截", { stopReason: "length" }),
      ]);
      await hob.runtime.router.compactIdleSessions(Date.now() + IDLE_COMPACTION_IDLE_MS * 3);
      expect(
        hob.runtime.router
          .items("hob")
          .items.filter((i) => i.kind === "note" && i.text.includes("改用简版摘要整理较早的对话")),
      ).toHaveLength(1);

      // 3) 再攒几轮，压缩超时失败 -> 对话留一行准确的超时提示（不误提简版摘要）
      for (let i = 0; i < 4; i++) {
        hob.faux.setResponses([text(`三轮历史 ${i}：` + "三".repeat(32_000))]);
        await hob.runtime.router.send("hob", { text: `三轮问题 ${i}：` + "问".repeat(4_000) });
        await hob.runtime.router.waitIdle("hob");
      }
      const origStream = state.session!.agent.streamFunction;
      state.session!.agent.streamFunction = (reqModel, context, request) => {
        if (state.session!.isCompacting) return createAssistantMessageEventStream();
        return origStream(reqModel, context, request);
      };
      await hob.runtime.router.compactIdleSessions(Date.now() + IDLE_COMPACTION_IDLE_MS * 4);
      await waitFor(() =>
        hob.runtime.router
          .items("hob")
          .items.some((i) => i.kind === "note" && i.text.includes("自动整理超时未能完成")),
      );

      // 检查会话旁的记录文件存在且包含这几次记录
      const records = loadCompactionLog(fileOf(hob.runtime.store.routerLog("hob")));
      expect(records.length).toBeGreaterThanOrEqual(4);
      expect(records.map((r) => r.outcome)).toEqual(expect.arrayContaining(["committed", "fallback", "failed"]));
    } finally {
      errSpy.mockRestore();
      hob.close();
    }
  });
});
