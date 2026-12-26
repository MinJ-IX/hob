import { utimesSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxText, fauxThinking } from "@earendil-works/pi-ai";
import type { Approval, Job } from "../../shared/types.ts";
import { IDLE_COMPACTION_IDLE_MS, RouterManager } from "../src/router.ts";
import { computeCompactionThreshold } from "../src/compaction/index.ts";
import { makeHob, text, waitFor } from "./helpers.ts";
import { fileOf, readFileSync, utimesSync, writeFileSync } from "./stored-files.ts";

function thresholdFor(hob: ReturnType<typeof makeHob>): number {
  const model = hob.faux.models[0]!;
  return computeCompactionThreshold({ contextWindow: model.contextWindow, maxTokens: model.maxTokens });
}

function overThresholdContext(hob: ReturnType<typeof makeHob>) {
  const model = hob.faux.models[0]!;
  return { tokens: thresholdFor(hob) + 1, contextWindow: model.contextWindow, percent: 80 };
}

async function openIdleConversation(hob: ReturnType<typeof makeHob>, groupId?: string) {
  hob.faux.setResponses([text("旧回复")]);
  if (groupId) {
    await hob.runtime.groups.send(groupId, { text: "旧消息" });
    await hob.runtime.router.waitIdle("hob", 15_000, { groupId });
  } else {
    await hob.runtime.router.send("hob", { text: "旧消息" });
    await hob.runtime.router.waitIdle("hob");
  }
  const state = await hob.runtime.router.ensure("hob", groupId ? { groupId } : undefined);
  vi.spyOn(state.session!, "getContextUsage").mockReturnValue(overThresholdContext(hob));
  return state;
}

function activeJob(id: string, status: Job["status"], groupId?: string): Job {
  return {
    id,
    assistantId: "hob",
    title: id,
    instruction: "测试任务",
    status,
    createdAt: new Date().toISOString(),
    stats: { reads: 0, commands: 0, edits: 0 },
    activity: [],
    ...(groupId ? { groupId } : {}),
  };
}

/** 把会话文件改成 6 小时以前结束的样子：助手消息的时间和文件修改时间都往前拨；可选改写最后一次用量的 token 数。 */
function ageSession(file: string, tokens?: number) {
  const old = new Date(Date.now() - IDLE_COMPACTION_IDLE_MS - 1_000);
  const entries = readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => {
    const entry = JSON.parse(line) as { type?: string; timestamp?: string; message?: { role?: string; usage?: Record<string, unknown> } };
    if (entry.type !== "message" || entry.message?.role !== "assistant") return line;
    const message = tokens !== undefined
      ? {
          ...entry.message,
          usage: {
            ...(entry.message.usage ?? {}),
            input: tokens,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: tokens,
          },
        }
      : entry.message;
    return JSON.stringify({ ...entry, timestamp: old.toISOString(), message });
  });
  writeFileSync(file, `${entries.join("\n")}\n`);
  utimesSync(file, old, old);
}

/** 之后打开的会话：上下文超过阈值，compact 换成假的，并记下被整理过的会话文件。 */
function mockOpenedSessions(hob: ReturnType<typeof makeHob>, compactedFiles: string[] = []) {
  const originalOpen = hob.runtime.pi.open.bind(hob.runtime.pi);
  return vi.spyOn(hob.runtime.pi, "open").mockImplementation(async (options) => {
    const result = await originalOpen(options);
    vi.spyOn(result.session, "getContextUsage").mockReturnValue(overThresholdContext(hob));
    vi.spyOn(result.session, "compact").mockImplementation(async () => {
      compactedFiles.push(fileOf(options.log));
    });
    return result;
  });
}

describe("Router 闲置会话整理", () => {
  it("满 6 小时且上下文超过阈值时只整理一次，分页条目保持完整", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const state = await openIdleConversation(hob);
      const compact = vi.spyOn(state.session!, "compact").mockResolvedValue(undefined as never);
      const before = hob.runtime.router.items("hob").items;

      await hob.runtime.router.compactIdleSessions(Date.now() + IDLE_COMPACTION_IDLE_MS);
      await hob.runtime.router.compactIdleSessions(Date.now() + IDLE_COMPACTION_IDLE_MS);

      expect(compact).toHaveBeenCalledTimes(1);
      expect(hob.runtime.router.items("hob").items).toEqual(before);
    } finally {
      hob.close();
    }
  });

  it("不到闲置时间或上下文没有超过阈值都不整理", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const state = await openIdleConversation(hob);
      const compact = vi.spyOn(state.session!, "compact").mockResolvedValue(undefined as never);
      await hob.runtime.router.compactIdleSessions(Date.now() + IDLE_COMPACTION_IDLE_MS / 2);
      expect(compact).not.toHaveBeenCalled();

      vi.spyOn(state.session!, "getContextUsage").mockReturnValue({
        ...overThresholdContext(hob),
        tokens: thresholdFor(hob),
      });
      await hob.runtime.router.compactIdleSessions(Date.now() + IDLE_COMPACTION_IDLE_MS);
      expect(compact).not.toHaveBeenCalled();
    } finally {
      hob.close();
    }
  });

  it.each(["running", "queued", "waiting"] as const)("有 %s 任务时不整理", async (status) => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const state = await openIdleConversation(hob);
      const compact = vi.spyOn(state.session!, "compact").mockResolvedValue(undefined as never);
      hob.runtime.store.saveJob(activeJob(`job-${status}`, status));
      await hob.runtime.router.compactIdleSessions(Date.now() + IDLE_COMPACTION_IDLE_MS);
      expect(compact).not.toHaveBeenCalled();
    } finally {
      hob.close();
    }
  });

  it("有进行中的转交或待答问题时不整理", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const state = await openIdleConversation(hob);
      const compact = vi.spyOn(state.session!, "compact").mockResolvedValue(undefined as never);
      const now = new Date().toISOString();
      hob.runtime.store.saveDelegation({ id: "dg-idle", from: "hob", to: "other", text: "交接", createdAt: now, status: "running", jobIds: [] });
      await hob.runtime.router.compactIdleSessions(Date.now() + IDLE_COMPACTION_IDLE_MS);
      expect(compact).not.toHaveBeenCalled();

      hob.runtime.store.saveDelegation({ id: "dg-idle", from: "hob", to: "other", text: "交接", createdAt: now, status: "done", jobIds: [], endedAt: now });
      const approval: Approval = {
        id: "approval-idle",
        assistantId: "hob",
        title: "要继续吗？",
        options: [{ key: "A", label: "继续" }],
        status: "pending",
        source: "router",
        createdAt: now,
      };
      hob.runtime.store.saveApproval(approval);
      await hob.runtime.router.compactIdleSessions(Date.now() + IDLE_COMPACTION_IDLE_MS);
      expect(compact).not.toHaveBeenCalled();
    } finally {
      hob.close();
    }
  });

  it("群会话只看本群的任务，不受助手单聊任务影响", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const group = hob.runtime.groups.create({ name: "测试群", purpose: "测试", ownerId: "hob", members: ["hob"] });
      const single = await openIdleConversation(hob);
      const member = await openIdleConversation(hob, group.id);
      const singleCompact = vi.spyOn(single.session!, "compact").mockResolvedValue(undefined as never);
      const memberCompact = vi.spyOn(member.session!, "compact").mockResolvedValue(undefined as never);
      const future = Date.now() + IDLE_COMPACTION_IDLE_MS;

      hob.runtime.store.saveJob(activeJob("single-job", "running"));
      await hob.runtime.router.compactIdleSessions(future);
      expect(singleCompact).not.toHaveBeenCalled();
      expect(memberCompact).toHaveBeenCalledTimes(1);

      hob.runtime.store.saveJob({ ...activeJob("single-job", "done"), endedAt: new Date().toISOString() });
      hob.runtime.store.saveJob(activeJob("group-job", "running", group.id));
      await hob.runtime.router.compactIdleSessions(future);
      expect(singleCompact).toHaveBeenCalledTimes(1);
      expect(memberCompact).toHaveBeenCalledTimes(1);
    } finally {
      hob.close();
    }
  });

  it("整理进行中收到新消息时等待整理完成，消息不丢", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const state = await openIdleConversation(hob);
      let release!: () => void;
      const compact = vi.spyOn(state.session!, "compact").mockImplementation(() => new Promise((resolve) => { release = () => resolve(undefined as never); }));
      const scan = hob.runtime.router.compactIdleSessions(Date.now() + IDLE_COMPACTION_IDLE_MS);
      await waitFor(() => compact.mock.calls.length === 1);

      hob.faux.setResponses([text("新回复")]);
      const send = hob.runtime.router.send("hob", { text: "整理期间的新消息" });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(hob.faux.getPendingResponseCount()).toBe(1);
      release();
      await scan;
      await send;
      await hob.runtime.router.waitIdle("hob");
      expect(hob.runtime.router.items("hob").items).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "user", text: "整理期间的新消息" }),
        expect.objectContaining({ kind: "assistant", text: "新回复" }),
      ]));
    } finally {
      hob.close();
    }
  });

  it("重启后第一次打开闲置会话时先整理再处理消息", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      await openIdleConversation(hob);
      ageSession(fileOf(hob.runtime.store.routerLog("hob")));
      hob.runtime.router.disposeAll();
      const open = mockOpenedSessions(hob);
      hob.faux.setResponses([text("重启后的回复")]);
      const state = await hob.runtime.router.ensure("hob");
      expect(open).toHaveBeenCalledTimes(1);
      expect(state.session!.compact).toHaveBeenCalledTimes(1);
      await hob.runtime.router.send("hob", { text: "重启后的消息" });
      await hob.runtime.router.waitIdle("hob");
      expect(hob.runtime.router.items("hob").items).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "assistant", text: "重启后的回复" }),
      ]));
    } finally {
      hob.close();
    }
  });

  it("已经从内存里放掉的会话，定时检查按会话文件找到并整理；压缩后立即释放且文件没变不再打开", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const group = hob.runtime.groups.create({ name: "测试群", purpose: "测试", ownerId: "hob", members: ["hob"] });
      await openIdleConversation(hob);
      await openIdleConversation(hob, group.id);
      const hobFile = fileOf(hob.runtime.store.routerLog("hob"));
      const groupFile = fileOf(hob.runtime.store.groupMemberLog(group.id, "hob"));
      ageSession(hobFile, thresholdFor(hob) + 1);
      ageSession(groupFile, thresholdFor(hob) + 1);
      hob.runtime.router.disposeAll();
      const compacted: string[] = [];
      const open = mockOpenedSessions(hob, compacted);

      await hob.runtime.router.compactIdleSessions();
      expect(open).toHaveBeenCalledTimes(2);
      expect(compacted).toEqual([hobFile, groupFile]);
      const routers = (hob.runtime.router as unknown as { routers: Map<string, { session?: unknown }> }).routers;
      expect(routers.size).toBe(0);

      await hob.runtime.router.compactIdleSessions();
      expect(open).toHaveBeenCalledTimes(2);
    } finally {
      hob.close();
    }
  });

  it("已关闭的话题和群不打开；未过线与刚压缩的会话重启后也不打开；过线会话压缩后不在内存里", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const base = hob.runtime.store.assistant("hob")!;
      hob.runtime.store.saveAssistant({ ...base, topics: true });
      hob.runtime.store.saveAssistant({ ...base, id: "low", name: "低用量", primary: false });
      hob.runtime.store.saveAssistant({ ...base, id: "compacted", name: "已压缩", primary: false });

      // 1. 过线待压缩的单聊会话
      const threshold = thresholdFor(hob);
      await openIdleConversation(hob);
      const hobFile = fileOf(hob.runtime.store.routerLog("hob"));
      ageSession(hobFile, threshold + 1);

      // 2. 未过线的会话
      hob.faux.setResponses([text("低用量回复")]);
      await hob.runtime.router.send("low", { text: "你好" });
      await hob.runtime.router.waitIdle("low");
      ageSession(fileOf(hob.runtime.store.routerLog("low")), threshold);

      // 3. 已压缩过的会话
      hob.faux.setResponses([text("已压缩回复")]);
      await hob.runtime.router.send("compacted", { text: "你好" });
      await hob.runtime.router.waitIdle("compacted");
      const compactedState = await hob.runtime.router.ensure("compacted");
      const firstId = compactedState.manager!.getEntries()[0]!.id;
      compactedState.manager!.appendCompaction("摘要", firstId, threshold + 10_000);
      ageSession(fileOf(hob.runtime.store.routerLog("compacted")), threshold + 50_000);

      // 4. 已关闭的助手话题（即使文件过线也不打开）；关闭话题会异步向主对话发说明，等空闲后再调主对话时间
      const closedTopic = (await hob.runtime.assistantTopics.create("hob", { title: "旧话题" })).topic;
      hob.faux.setResponses([text("旧话题回复")]);
      await hob.runtime.router.send("hob", { text: "话题消息" }, { topicId: closedTopic.id });
      await hob.runtime.router.waitIdle("hob", 15_000, { topicId: closedTopic.id });
      ageSession(fileOf(hob.runtime.store.assistantTopicLog("hob", closedTopic.id)), threshold + 1);
      hob.faux.setResponses([text("收到关闭")]);
      hob.runtime.assistantTopics.close("hob", closedTopic.id, "关闭");
      await hob.runtime.router.waitIdle("hob");
      ageSession(hobFile, threshold + 1);

      // 5. 已关闭的群话题（即使文件过线也不打开）
      const group = hob.runtime.groups.create({ name: "群", purpose: "测试", ownerId: "hob", members: ["hob"] });
      const closedGroupTopic = hob.runtime.groups.createTopic(group.id, "旧群话题", "user");
      await openIdleConversation(hob, closedGroupTopic.id);
      ageSession(fileOf(hob.runtime.store.groupMemberLog(closedGroupTopic.id, "hob")), threshold + 1);
      hob.runtime.groups.closeByUser(closedGroupTopic.id, "关闭");

      // 重启（新建 RouterManager）后执行检查：只打开需要压缩的 hob 主对话，且压缩写入 compaction 后从内存释放
      hob.runtime.router.disposeAll();
      hob.runtime.router = new RouterManager(hob.runtime);
      const originalOpen = hob.runtime.pi.open.bind(hob.runtime.pi);
      const openSpy = vi.spyOn(hob.runtime.pi, "open").mockImplementation(async (options) => {
        const result = await originalOpen(options);
        vi.spyOn(result.session, "getContextUsage").mockReturnValue(overThresholdContext(hob));
        vi.spyOn(result.session, "compact").mockImplementation(async () => {
          const keepId = result.manager.getEntries()[0]!.id;
          result.manager.appendCompaction("新摘要", keepId, threshold + 10_000);
          return undefined as never;
        });
        return result;
      });

      await hob.runtime.router.compactIdleSessions();
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(fileOf(openSpy.mock.calls[0]![0].log)).toBe(hobFile);
      const routers = (hob.runtime.router as unknown as { routers: Map<string, { session?: unknown }> }).routers;
      expect(routers.size).toBe(0);

      // 再重启一次（新的 RouterManager 清空 idleChecked）：刚刚压缩过的文件、未过线的、已关闭的都不再打开
      openSpy.mockClear();
      hob.runtime.router.disposeAll();
      hob.runtime.router = new RouterManager(hob.runtime);
      // 保留文件 mtime 为 6 小时前以模拟重启后文件仍满足闲置时间窗口
      const old = new Date(Date.now() - IDLE_COMPACTION_IDLE_MS - 1_000);
      utimesSync(hobFile, old, old);
      await hob.runtime.router.compactIdleSessions();
      expect(openSpy).not.toHaveBeenCalled();
    } finally {
      hob.close();
    }
  });

  it("带思考的模型在闲置整理和自动整理时关闭思考，避免摘要碰到输出上限", async () => {
    const hob = makeHob({}, {
      memory: "off",
      tokensPerSecond: -1,
      models: [{ id: "reasoner", reasoning: true }],
      settings: {
        models: {
          roster: [{ ref: "hob-faux/reasoner", note: "" }],
          conversation: { ref: "hob-faux/reasoner", thinking: "high" },
          work: { ref: "hob-faux/reasoner", thinking: "high" },
        },
      },
    });
    try {
      const seenReasoning: (string | undefined)[] = [];
      const largeReply = "段".repeat(16_000);
      const summarize = (_ctx: unknown, streamOptions?: { reasoning?: string }) => {
        seenReasoning.push(streamOptions?.reasoning);
        if (streamOptions?.reasoning) {
          return fauxAssistantMessage([fauxThinking("长思考".repeat(50)), fauxText("半截摘要")], { stopReason: "length" });
        }
        return fauxAssistantMessage("## Goal\n整理完成");
      };

      // 超过 keepRecentTokens（20k）才会触发真实摘要生成，按用户轮边界切分（单次摘要调用）
      for (let i = 0; i < 6; i++) {
        hob.faux.setResponses([(_ctx, streamOptions?: { reasoning?: string }) => {
          seenReasoning.push(streamOptions?.reasoning);
          return text(`${largeReply}-${i}`);
        }]);
        await hob.runtime.router.send("hob", { text: `第 ${i + 1} 轮：${"问".repeat(4_000)}` });
        await hob.runtime.router.waitIdle("hob");
      }
      expect(seenReasoning.every((r) => r === "high")).toBe(true);

      const state = await hob.runtime.router.ensure("hob");
      vi.spyOn(state.session!, "getContextUsage").mockReturnValue(overThresholdContext(hob));
      seenReasoning.length = 0;
      hob.faux.setResponses([summarize, summarize]);
      await hob.runtime.router.compactIdleSessions(Date.now() + IDLE_COMPACTION_IDLE_MS);

      expect(seenReasoning.length).toBeGreaterThanOrEqual(1);
      expect(seenReasoning.every((r) => r === undefined)).toBe(true);
      expect(state.manager!.getEntries().some((entry) => entry.type === "compaction")).toBe(true);

      // 正常对话触发阈值自动压缩时同样剥离思考档位
      for (let i = 0; i < 6; i++) {
        hob.faux.setResponses([text(`${largeReply}-auto-${i}`)]);
        await hob.runtime.router.send("hob", { text: `自动轮 ${i + 1}：${"问".repeat(4_000)}` });
        await hob.runtime.router.waitIdle("hob");
      }
      const lastAssistant = [...state.session!.messages].reverse().find((m) => m.role === "assistant")!;
      if (lastAssistant.role === "assistant") {
        lastAssistant.usage.totalTokens = 195_000;
      }
      seenReasoning.length = 0;
      hob.faux.setResponses([summarize, text("压缩后继续回复")]);
      await hob.runtime.router.send("hob", { text: "继续对话" });
      await hob.runtime.router.waitIdle("hob");
      expect(seenReasoning.length).toBeGreaterThanOrEqual(1);
      expect(seenReasoning.every((r) => r === undefined)).toBe(true);
      expect(state.manager!.getEntries().filter((entry) => entry.type === "compaction").length).toBeGreaterThanOrEqual(2);
    } finally {
      hob.close();
    }
  });

  it("闲置整理摘要超时失败后记下原因，不再每 10 分钟重复尝试，也不阻断后续发消息", async () => {
    const hob = makeHob(
      {},
      { memory: "off", tokensPerSecond: -1, compaction: { idleTimeoutMs: 40 } },
    );
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const largeReply = "内".repeat(32_000);
      for (let i = 0; i < 4; i++) {
        hob.faux.setResponses([text(`${largeReply}-${i}`)]);
        await hob.runtime.router.send("hob", { text: `消息 ${i}：${"文".repeat(4_000)}` });
        await hob.runtime.router.waitIdle("hob");
      }
      const state = await hob.runtime.router.ensure("hob");
      vi.spyOn(state.session!, "getContextUsage").mockReturnValue(overThresholdContext(hob));

      // 让压缩流挂起以触发超时（超时不兜底、不修改会话）
      const origStream = state.session!.agent.streamFunction;
      let compactCalls = 0;
      state.session!.agent.streamFunction = (reqModel, context, request) => {
        if (state.session!.isCompacting) {
          compactCalls += 1;
          return createAssistantMessageEventStream();
        }
        return origStream(reqModel, context, request);
      };

      const baseTime = Date.now() + IDLE_COMPACTION_IDLE_MS;
      await hob.runtime.router.compactIdleSessions(baseTime);

      expect(compactCalls).toBe(1);
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("闲置会话整理失败：hob"), expect.any(Error));
      expect(state.manager!.getEntries().some((entry) => entry.type === "compaction")).toBe(false);

      // 之后每 10 分钟扫一次不会重复白花钱试同一轮
      await hob.runtime.router.compactIdleSessions(baseTime + 10 * 60_000);
      await hob.runtime.router.compactIdleSessions(baseTime + 20 * 60_000);
      expect(compactCalls).toBe(1);

      // 即使会话释放后重新打开，同一轮也不会再试
      ageSession(fileOf(hob.runtime.store.routerLog("hob")));
      hob.runtime.router.disposeAll();
      const callsBeforeReopen = hob.faux.state.callCount;
      await hob.runtime.router.ensure("hob");
      expect(hob.faux.state.callCount).toBe(callsBeforeReopen);

      // 用户再发消息正常回复，不受之前压缩失败影响
      hob.faux.setResponses([text("正常收到")]);
      await hob.runtime.router.send("hob", { text: "新问题" });
      await hob.runtime.router.waitIdle("hob");
      expect(hob.runtime.router.items("hob").items).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "assistant", text: "正常收到" }),
      ]));
    } finally {
      errSpy.mockRestore();
      hob.close();
    }
  });

  it("自动压缩超时失败时不虚增 compactEpoch，且同模型下一轮不重复白试阈值压缩", async () => {
    const hob = makeHob(
      {},
      { memory: "off", tokensPerSecond: -1, compaction: { idleTimeoutMs: 40 } },
    );
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const largeReply = "长".repeat(32_000);
      for (let i = 0; i < 4; i++) {
        hob.faux.setResponses([text(`${largeReply}-${i}`)]);
        await hob.runtime.router.send("hob", { text: `历史 ${i}：${"字".repeat(4_000)}` });
        await hob.runtime.router.waitIdle("hob");
      }
      const state = await hob.runtime.router.ensure("hob");
      const lastAssistant = [...state.session!.messages].reverse().find((m) => m.role === "assistant")!;
      if (lastAssistant.role === "assistant") {
        lastAssistant.usage.totalTokens = 195_000;
      }

      const routerAny = hob.runtime.router as unknown as {
        routers: Map<string, { compactEpoch: number }>;
      };
      const epochBefore = routerAny.routers.get("hob")!.compactEpoch;

      // 让压缩流挂起以触发超时失败（不走兜底）
      const origStream = state.session!.agent.streamFunction;
      let compactCalls = 0;
      state.session!.agent.streamFunction = (reqModel, context, request) => {
        if (state.session!.isCompacting) {
          compactCalls += 1;
          return createAssistantMessageEventStream();
        }
        return origStream(reqModel, context, request);
      };

      // 第一轮触发阈值自动压缩并超时失败，随后仍完成本轮用户回复
      hob.faux.setResponses([
        text("第一轮回复"),
        text("第二轮回复"),
      ]);
      await hob.runtime.router.send("hob", { text: "第一轮" });
      await hob.runtime.router.waitIdle("hob");
      expect(compactCalls).toBe(1);
      expect(routerAny.routers.get("hob")!.compactEpoch).toBe(epochBefore);

      // 下一轮虽然上下文仍高，但同模型不再重复触发阈值自动压缩，直接用剩下的 1 个响应回复用户
      await hob.runtime.router.send("hob", { text: "第二轮" });
      await hob.runtime.router.waitIdle("hob");
      expect(compactCalls).toBe(1);
      expect(hob.faux.getPendingResponseCount()).toBe(0);
      expect(hob.runtime.router.items("hob").items).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "assistant", text: "第二轮回复" }),
      ]));
    } finally {
      errSpy.mockRestore();
      hob.close();
    }
  });

  it("闲置压缩按各模型上下文窗口使用同一套比例阈值，而不是固定 15 万", async () => {
    const hob64k = makeHob({}, { memory: "off", models: [{ id: "m64k", contextWindow: 64_000, maxTokens: 8_192 }] });
    const hob1m = makeHob({}, { memory: "off", models: [{ id: "m1m", contextWindow: 1_000_000, maxTokens: 65_536 }] });
    try {
      // 64K 模型的阈值是 47_436：50_000 token 就应当触发闲置压缩
      const state64 = await openIdleConversation(hob64k);
      vi.spyOn(state64.session!, "getContextUsage").mockReturnValue({ tokens: 50_000, contextWindow: 64_000, percent: 78 });
      const compact64 = vi.spyOn(state64.session!, "compact").mockResolvedValue(undefined as never);
      await hob64k.runtime.router.compactIdleSessions(Date.now() + IDLE_COMPACTION_IDLE_MS);
      expect(compact64).toHaveBeenCalledTimes(1);

      // 1M 模型的阈值是 467_232：160_000 token 远未过线，不触发闲置压缩
      const state1m = await openIdleConversation(hob1m);
      vi.spyOn(state1m.session!, "getContextUsage").mockReturnValue({ tokens: 160_000, contextWindow: 1_000_000, percent: 16 });
      const compact1m = vi.spyOn(state1m.session!, "compact").mockResolvedValue(undefined as never);
      await hob1m.runtime.router.compactIdleSessions(Date.now() + IDLE_COMPACTION_IDLE_MS);
      expect(compact1m).not.toHaveBeenCalled();

      // 超过 467_232 后才触发
      vi.spyOn(state1m.session!, "getContextUsage").mockReturnValue({ tokens: 468_000, contextWindow: 1_000_000, percent: 47 });
      await hob1m.runtime.router.compactIdleSessions(Date.now() + IDLE_COMPACTION_IDLE_MS);
      expect(compact1m).toHaveBeenCalledTimes(1);
    } finally {
      hob64k.close();
      hob1m.close();
    }
  });

  it("487 基础压缩不做闲置整理：即使上下文超过智能阈值也不压缩", async () => {
    const hob = makeHob({}, { memory: "off", settings: { models: { compaction: "basic" } } });
    try {
      const state = await openIdleConversation(hob);
      const compact = vi.spyOn(state.session!, "compact").mockResolvedValue(undefined as never);
      await hob.runtime.router.compactIdleSessions(Date.now() + IDLE_COMPACTION_IDLE_MS);
      await hob.runtime.router.compactIdleSessions(Date.now() + IDLE_COMPACTION_IDLE_MS);
      expect(compact).not.toHaveBeenCalled();
    } finally {
      hob.close();
    }
  });
});
