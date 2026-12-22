import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/http.ts";
import { decideCompactionNotice } from "../src/compaction/index.ts";
import { briefCompactionError } from "../src/text.ts";
import { makeHob, text, waitFor } from "./helpers.ts";

const MODELS = [{ id: "faux-1", contextWindow: 64_000, maxTokens: 8_192 }];

async function seedHistory(hob: ReturnType<typeof makeHob>) {
  for (let i = 0; i < 4; i++) {
    hob.faux.setResponses([text(`历史答复 ${i}：` + "答".repeat(16_000))]);
    await hob.runtime.router.send("hob", { text: `历史问题 ${i}：` + "问".repeat(4_000) });
    await hob.runtime.router.waitIdle("hob");
  }
  return hob.runtime.router.ensure("hob");
}

describe("主动压缩上下文（manual compact）", () => {
  it("手动压缩写入 compaction 条目、显示压缩状态并留一行完成提示", async () => {
    const hob = makeHob({}, { memory: "off", tokensPerSecond: -1, models: MODELS });
    try {
      const state = await seedHistory(hob);
      const activities: Array<string | null> = [];
      hob.runtime.bus.subscribe((event) => {
        if (event.type === "router-activity" && event.assistantId === "hob") {
          activities.push(event.activity?.label ?? null);
        }
      });

      hob.faux.setResponses([text("## Goal\n手动压缩摘要")]);
      const result = await hob.runtime.router.compactManual("hob");
      expect(result).toEqual({ ok: true, status: 200, compacted: true });

      expect(state.manager!.getEntries().some((entry) => entry.type === "compaction")).toBe(true);
      expect(activities).toContain("正在压缩上下文…");
      const items = hob.runtime.router.items("hob").items;
      expect(items.some((item) => item.kind === "note" && item.text.includes("已整理较早的对话内容"))).toBe(true);
    } finally {
      hob.close();
    }
  });

  it("已有压缩进行中或会话正在运行时拒绝并发，不会重复调用 compact", async () => {
    const hob = makeHob({}, { memory: "off", tokensPerSecond: -1, models: MODELS });
    try {
      const state = await seedHistory(hob);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const compact = vi.spyOn(state.session!, "compact").mockImplementation(async () => {
        await gate;
      });

      const first = hob.runtime.router.compactManual("hob");
      await waitFor(() => compact.mock.calls.length === 1);
      const second = await hob.runtime.router.compactManual("hob");
      expect(second).toMatchObject({ ok: false, status: 409 });
      if (!second.ok) expect(second.error).toContain("正在压缩");
      expect(compact).toHaveBeenCalledTimes(1);

      release();
      await expect(first).resolves.toMatchObject({ ok: true, status: 200 });

      const streaming = vi.spyOn(state.session!, "isStreaming", "get").mockReturnValue(true);
      const busy = await hob.runtime.router.compactManual("hob");
      expect(busy).toMatchObject({ ok: false, status: 409 });
      if (!busy.ok) expect(busy.error).toContain("等这一轮结束");
      expect(compact).toHaveBeenCalledTimes(1);
      streaming.mockRestore();
    } finally {
      hob.close();
    }
  });

  it("没有可压缩内容时返回明确原因，不写压缩条目", async () => {
    const hob = makeHob({}, { memory: "off", tokensPerSecond: -1, models: MODELS });
    try {
      hob.faux.setResponses([text("只有一条短回复")]);
      await hob.runtime.router.send("hob", { text: "你好" });
      await hob.runtime.router.waitIdle("hob");
      const state = await hob.runtime.router.ensure("hob");

      const result = await hob.runtime.router.compactManual("hob");
      expect(result).toMatchObject({ ok: false, status: 422 });
      if (!result.ok) expect(result.error).toContain("当前没有可压缩的较早对话");
      expect(state.manager!.getEntries().some((entry) => entry.type === "compaction")).toBe(false);
      const items = hob.runtime.router.items("hob").items;
      expect(items.some((item) => item.kind === "note" && item.text.includes("压缩上下文未能完成"))).toBe(false);
    } finally {
      hob.close();
    }
  });

  it("取消路径映射为友好中文原因，不把 Compaction cancelled 暴露给用户", async () => {
    const hob = makeHob({}, { memory: "off", tokensPerSecond: -1, models: MODELS });
    try {
      hob.faux.setResponses([text("只有一条短回复")]);
      await hob.runtime.router.send("hob", { text: "你好" });
      await hob.runtime.router.waitIdle("hob");
      const state = await hob.runtime.router.ensure("hob");
      vi.spyOn(state.session!, "compact").mockRejectedValueOnce(new Error("Compaction cancelled"));
      const result = await hob.runtime.router.compactManual("hob");
      expect(result).toEqual({ ok: false, status: 422, error: "压缩已取消，原对话内容已保留。" });
      expect(result.ok ? "" : result.error).not.toContain("Compaction cancelled");
      expect(briefCompactionError("Compaction cancelled")).toBe("压缩已取消");
      const items = hob.runtime.router.items("hob").items;
      expect(items.some((item) => item.kind === "note" && item.text.includes("压缩"))).toBe(false);
    } finally {
      hob.close();
    }
  });

  it("真实 HTTP 压缩响应不带空百分比，成功返回简洁形状并写入压缩记录", async () => {
    const hob = makeHob({}, { memory: "off", tokensPerSecond: -1, models: MODELS });
    try {
      const state = await seedHistory(hob);
      hob.faux.setResponses([text("## Goal\n手动压缩摘要")]);
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "test" }),
      });
      const cookie = login.headers.get("set-cookie")!.split(";")[0];
      const res = await app.request("/api/assistants/hob/compact", { method: "POST", headers: { cookie } });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, compacted: true });
      expect(state.manager!.getEntries().some((entry) => entry.type === "compaction")).toBe(true);
    } finally {
      hob.close();
    }
  });

  it("HTTP 路由返回结果与冲突状态，话题路由检查话题存在", async () => {
    const hob = makeHob({}, { memory: "off", tokensPerSecond: -1, models: MODELS });
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "test" }),
      });
      const cookie = login.headers.get("set-cookie")!.split(";")[0];

      const spy = vi.spyOn(hob.runtime.router, "compactManual").mockResolvedValueOnce({
        ok: true,
        status: 200,
        compacted: true,
        contextPercent: 12,
      });
      const okRes = await app.request("/api/assistants/hob/compact", { method: "POST", headers: { cookie } });
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toEqual({ ok: true, compacted: true, contextPercent: 12 });
      expect(spy).toHaveBeenCalledWith("hob");

      spy.mockResolvedValueOnce({ ok: false, status: 409, error: "上下文正在压缩中，请稍候。" });
      const conflict = await app.request("/api/assistants/hob/compact", { method: "POST", headers: { cookie } });
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toEqual({ error: "上下文正在压缩中，请稍候。" });

      const missingTopic = await app.request("/api/assistants/hob/topics/nope/compact", {
        method: "POST",
        headers: { cookie },
      });
      expect(missingTopic.status).toBe(404);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      hob.close();
    }
  });

  it("手动失败不再写时间线提示，只由 HTTP 错误返回一次；后台整理失败仍保留提示", () => {
    expect(decideCompactionNotice({
      outcome: "failure",
      reason: "manual",
      isIdle: false,
      failure: { reason: "manual", kind: "timeout", message: "Compaction timed out after 120000ms" },
    })).toBeUndefined();
    expect(decideCompactionNotice({
      outcome: "failure",
      reason: "manual",
      isIdle: false,
      failure: { reason: "manual", kind: "provider_error", message: "模型服务返回 502" },
    })).toBeUndefined();
    expect(decideCompactionNotice({
      outcome: "failure",
      reason: "manual",
      isIdle: true,
      failure: { reason: "manual", kind: "timeout", message: "Compaction timed out after 120000ms" },
    })).toBe("自动整理超时未能完成，原对话内容已保留。");
  });
});
