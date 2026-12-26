import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ItemsPage } from "../../shared/types.ts";
import { createApp } from "../src/http.ts";
import { MAX_ITEM_CACHE_SESSIONS, RouterManager, USER_TYPE } from "../src/router.ts";
import { makeHob } from "./helpers.ts";
import { appendFileSync, fileOf, rmSync, writeFileSync } from "./stored-files.ts";

const entry = (id: string, text: string) => JSON.stringify({ type: "custom", id, parentId: null, timestamp: new Date().toISOString(), customType: "hob.item", data: { kind: "note", icon: "info", text } }) + "\n";

const assistantLine = (id: string, parentId: string | null, at: string, body: string) =>
  JSON.stringify({
    type: "message",
    id,
    parentId,
    timestamp: at,
    message: {
      role: "assistant",
      api: "openai-completions",
      provider: "hob-faux",
      model: "faux-1",
      stopReason: "stop",
      timestamp: Date.parse(at),
      usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: "text", text: body }],
    },
  }) + "\n";

const userLine = (id: string, parentId: string | null, at: string, body: string, quote?: { itemId: string; text: string }) =>
  JSON.stringify({
    type: "custom",
    customType: USER_TYPE,
    id,
    parentId,
    timestamp: at,
    data: { text: body, ...(quote ? { quote } : {}) },
  }) + "\n";

describe("对话缓存", () => {
  it("未打开会话时复用结果，文件变动后刷新", () => {
    const hob = makeHob();
    try {
      const router = hob.runtime.router;
      const file = fileOf(hob.runtime.store.routerLog("hob"));
      writeFileSync(file, entry("1", "第一条"));
      const first = router.items("hob").items;
      expect(router.items("hob").items[0]).toBe(first[0]);
      appendFileSync(file, entry("2", "第二条"));
      expect(router.items("hob").items.map((item) => item.id)).toEqual(["1", "2"]);
    } finally { hob.close(); }
  });

  it("打开会话时不重复取条目，追加后失效；分页只读取引用任务", async () => {
    const hob = makeHob();
    try {
      const state = await hob.runtime.router.ensure("hob");
      const getEntries = vi.spyOn(state.manager!, "getEntries");
      const jobs = vi.spyOn(hob.runtime.store, "jobs");
      await hob.runtime.router.addItem("hob", {kind: "job", jobId: "missing"});
      const page = hob.runtime.router.items("hob");
      const calls = getEntries.mock.calls.length;
      hob.runtime.router.items("hob");
      hob.runtime.router.last("hob");
      expect(getEntries).toHaveBeenCalledTimes(calls);
      expect(jobs).not.toHaveBeenCalled();
      expect(page.items).toHaveLength(1);
      await hob.runtime.router.addItem("hob", {kind: "note", icon: "info", text: "追加"});
      expect(hob.runtime.router.items("hob").items).toHaveLength(2);
      expect(getEntries.mock.calls.length).toBeGreaterThan(calls);
    } finally { hob.close(); }
  });

  it("itemCache 超过上限按 LRU 淘汰，被淘汰的会话重新打开走尾部读且结果一致", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const base = hob.runtime.store.assistant("hob")!;
      const totalAssistants = MAX_ITEM_CACHE_SESSIONS + 5;
      const t0 = Date.UTC(2026, 0, 1);

      for (let i = 0; i < totalAssistants; i += 1) {
        const id = i === 0 ? "hob" : `a-${i}`;
        if (i > 0) hob.runtime.store.saveAssistant({ ...base, id, name: `助手${i}`, primary: false });
        const file = fileOf(hob.runtime.store.routerLog(id));
        let raw = "";
        for (let m = 0; m < 4; m += 1) {
          const at = new Date(t0 + (i * 10 + m) * 1000).toISOString();
          raw += userLine(`u-${i}-${m}`, null, at, `问 ${i}-${m}`);
          raw += assistantLine(`m-${i}-${m}`, `u-${i}-${m}`, at, `答 ${i}-${m}`);
        }
        writeFileSync(file, raw);
      }

      const router = hob.runtime.router;
      const cacheMap = (router as unknown as { itemCache: Map<string, unknown> }).itemCache;

      for (let i = 0; i < totalAssistants; i += 1) {
        const id = i === 0 ? "hob" : `a-${i}`;
        const page = router.items(id, { limit: 10 });
        expect(page.items.map((item) => item.id)).toEqual([
          `u-${i}-0`, "a-1", `u-${i}-1`, "a-2", `u-${i}-2`, "a-3", `u-${i}-3`, "a-4",
        ]);
        expect(cacheMap.size).toBeLessThanOrEqual(MAX_ITEM_CACHE_SESSIONS);
      }

      // 最早的 hob 已经被淘汰，重新打开依然返回完整一致的 id 和内容
      expect(cacheMap.has("hob")).toBe(false);
      const reopened = router.items("hob", { limit: 4 });
      expect(reopened.items.map((item) => item.id)).toEqual(["u-0-2", "a-3", "u-0-3", "a-4"]);
      expect(reopened.hasMore).toBe(true);
      expect(cacheMap.has("hob")).toBe(true);
      expect(cacheMap.size).toBe(MAX_ITEM_CACHE_SESSIONS);
    } finally { hob.close(); }
  });

  it("摘要和文件对不上或删掉 state.json 时自动从尾部恢复，收藏与引用的老 a-N 编号不变", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const file = fileOf(hob.runtime.store.routerLog("hob"));
      const t0 = Date.UTC(2026, 0, 1);
      // 写 150 轮对话（> 64 KB，保证从末尾只读一小段也覆盖测试）
      const pad = "天文观测台校准记录：".repeat(30);
      let raw = "";
      for (let i = 0; i < 150; i += 1) {
        const at = new Date(t0 + i * 2000).toISOString();
        raw += userLine(`u-${i}`, null, at, `提问 ${i} ${pad}`);
        raw += assistantLine(`m-${i}`, `u-${i}`, at, `回复 ${i} ${pad}`);
      }
      writeFileSync(file, raw);

      // 收藏第 1 条助手消息 (a-1) 并在新消息里引用第 10 条 (a-10)
      hob.runtime.store.saveStar({
        conversation: { kind: "assistant", id: "hob" },
        itemId: "a-1",
        speaker: "hob",
        text: `回复 0 ${pad}`,
        at: new Date(t0).toISOString(),
        starredAt: new Date(t0).toISOString(),
      });
      hob.runtime.store.saveState("hob", { readAt: new Date(t0 + 148 * 2000).toISOString() });

      // 首次读会建 head（bootstrap 只读尾部，不先数总数）
      expect(hob.runtime.router.unread("hob")).toBe(1);
      expect(hob.runtime.router.last("hob")?.text).toContain("回复 149");

      // 删掉 state.json 并用新 RouterManager 重启，验证能恢复摘要且老 a-1 / a-10 编号不变
      rmSync(join(hob.home, "assistants", "hob", "state.json"), { force: true });
      const router2 = new RouterManager(hob.runtime);
      try {
        expect(router2.last("hob")?.text).toContain("回复 149");
        // 未读此时会初始化 readAt，之后外部追加新回复又能察觉文件大小变化
        router2.read("hob");
        const beforeUnread = router2.unread("hob");
        expect(beforeUnread).toBe(0);

        const extraAt = new Date(Date.now() + 5000).toISOString();
        appendFileSync(file, userLine("u-ext", null, extraAt, "引用老消息", { itemId: "a-10", text: `回复 9 ${pad}` }));
        appendFileSync(file, assistantLine("m-ext", "u-ext", extraAt, "外部追加新回复"));

        expect(router2.last("hob")?.text).toBe("外部追加新回复");
        expect(router2.unread("hob")).toBe(1);

        // 跳到收藏的 a-1 和引用的 a-10，验证编号与正文都还在同一条上
        const starred = hob.runtime.store.stars()[0]!;
        const p1 = router2.items("hob", { around: starred.itemId, limit: 5 });
        expect(p1.items.find((item) => item.id === starred.itemId)).toMatchObject({ id: "a-1", text: starred.text });
        const p10 = router2.items("hob", { around: "a-10", limit: 5 });
        expect(p10.items.find((item) => item.id === "a-10")).toMatchObject({ id: "a-10", text: `回复 9 ${pad}` });
        const latest = router2.items("hob", { limit: 2 });
        expect(latest.items[0]).toMatchObject({ kind: "user", quote: { itemId: "a-10", text: `回复 9 ${pad}` } });
        expect(latest.items[1]).toMatchObject({ kind: "assistant", id: "a-151", text: "外部追加新回复" });
      } finally {
        router2.disposeAll();
      }
    } finally { hob.close(); }
  });

  it("HTTP /items 支持 around= 定位（单聊和助手话题）与边界处理", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const base = hob.runtime.store.assistant("hob")!;
      hob.runtime.store.saveAssistant({ ...base, id: "writer", name: "写手", primary: false, topics: true });
      const topic = { id: "tp-1", assistantId: "writer", name: "长文", createdAt: new Date().toISOString(), createdBy: "user" };
      hob.runtime.store.saveAssistantTopic(topic);

      const t0 = Date.UTC(2026, 0, 1);
      let dmRaw = "";
      let topicRaw = "";
      for (let i = 0; i < 30; i += 1) {
        const at = new Date(t0 + i * 1000).toISOString();
        dmRaw += userLine(`du-${i}`, null, at, `单聊 ${i}`);
        dmRaw += assistantLine(`dm-${i}`, `du-${i}`, at, `单聊答 ${i}`);
        topicRaw += userLine(`tu-${i}`, null, at, `话题 ${i}`);
        topicRaw += assistantLine(`tm-${i}`, `tu-${i}`, at, `话题答 ${i}`);
      }
      mkdirSync(dirname(fileOf(hob.runtime.store.assistantTopicLog("writer", "tp-1"))), { recursive: true });
      writeFileSync(fileOf(hob.runtime.store.routerLog("hob")), dmRaw);
      writeFileSync(fileOf(hob.runtime.store.assistantTopicLog("writer", "tp-1")), topicRaw);

      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0];

      // 中间位置 a-15 (总共 60 条：du-0, a-1 ... du-29, a-30)
      const midRes = await app.request("/api/assistants/hob/items?around=a-15&limit=10", { headers: { cookie } });
      expect(midRes.status).toBe(200);
      const mid = (await midRes.json()) as ItemsPage;
      expect(mid.items).toHaveLength(10);
      expect(mid.items.some((item) => item.id === "a-15")).toBe(true);
      expect(mid.hasMore).toBe(true);
      expect(mid.hasMoreAfter).toBe(true);

      // 第一条
      const firstRes = await app.request("/api/assistants/hob/items?around=du-0&limit=10", { headers: { cookie } });
      const first = (await firstRes.json()) as ItemsPage;
      expect(first.items[0]?.id).toBe("du-0");
      expect(first.items).toHaveLength(10);
      expect(first.hasMore).toBe(false);
      expect(first.hasMoreAfter).toBe(true);

      // 最后一条
      const lastRes = await app.request("/api/assistants/hob/items?around=a-30&limit=10", { headers: { cookie } });
      const last = (await lastRes.json()) as ItemsPage;
      expect(last.items.at(-1)?.id).toBe("a-30");
      expect(last.items).toHaveLength(10);
      expect(last.hasMore).toBe(true);
      expect(last.hasMoreAfter).toBe(false);

      // 不存在的 id 回到最新一页
      const missRes = await app.request("/api/assistants/hob/items?around=no-such-id&limit=10", { headers: { cookie } });
      const miss = (await missRes.json()) as ItemsPage;
      expect(miss.items.at(-1)?.id).toBe("a-30");
      expect(miss.hasMore).toBe(true);
      expect(miss.hasMoreAfter).toBe(false);

      // 助手话题 around=
      const topicRes = await app.request("/api/assistants/writer/topics/tp-1/items?around=a-10&limit=8", { headers: { cookie } });
      expect(topicRes.status).toBe(200);
      const topicPage = (await topicRes.json()) as ItemsPage;
      expect(topicPage.items).toHaveLength(8);
      expect(topicPage.items.some((item) => item.id === "a-10")).toBe(true);
      expect(topicPage.hasMore).toBe(true);
      expect(topicPage.hasMoreAfter).toBe(true);
    } finally { hob.close(); }
  });
});
