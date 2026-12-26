import { describe, expect, it } from "vitest";
import { Store } from "../src/store.ts";
import { searchHistory } from "../src/history.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { createApp } from "../src/http.ts";
import { makeHob } from "./helpers.ts";
import { fileOf, rmSync, writeFileSync } from "./stored-files.ts";

describe("收藏和历史搜索", () => {
  it("持久化收藏并搜索已关闭话题，多词、大小写、排序和上限", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const group = hob.runtime.groups.create({ name: "植物研究", purpose: "整理观察", ownerId: "hob", members: ["hob"] });
      const topic = hob.runtime.groups.createTopic(group.id, "温室", "user");
      hob.runtime.groups.closeByUser(topic.id, "", "user");
      for (let i = 0; i < 55; i++) hob.runtime.store.appendGroupItem(topic.id, { kind: "assistant", id: `g-${i}`, speaker: "hob", at: new Date(1700000000000 + i * 1000).toISOString(), text: `Greenhouse Report ${i}` });
      const ref = { kind: "group" as const, id: topic.id };
      hob.runtime.store.saveStar({ conversation: ref, itemId: "g-1", speaker: "hob", at: new Date(1700000001000).toISOString(), starredAt: new Date().toISOString(), text: "Greenhouse Report 1" });
      expect(new Store(hob.home).stars()).toHaveLength(1);
      const result = await searchHistory(hob.runtime.store, { query: "report GREENHOUSE" });
      expect(result.total).toBe(55);
      expect(result.results).toHaveLength(50);
      expect(result.results[0].itemId).toBe("g-54");
      expect((await searchHistory(hob.runtime.store, { starred: true })).results[0].snippet).toBe("Greenhouse Report 1");
      rmSync(fileOf(hob.runtime.store.groupTimeline(topic.id)));
      expect((await searchHistory(hob.runtime.store, { starred: true })).total).toBe(1);
      hob.runtime.store.deleteStar(ref, "g-1");
      expect(new Store(hob.home).stars()).toEqual([]);
    } finally { hob.close(); }
  });

  it("工具参数、收藏过滤、截断和空结果", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const tool = buildRouterTools(hob.runtime, "hob").find((entry) => entry.name === "search_history")!;
      expect((await tool.execute("x", {})).content[0].text).toBe("query 和 starred 至少填一个");
      expect((await tool.execute("x", { starred: true })).content[0].text).toBe("用户还没有收藏过消息");
      const ref = { kind: "assistant" as const, id: "hob" };
      for (let i = 0; i < 22; i++) hob.runtime.store.saveStar({ conversation: ref, itemId: `m-${i}`, speaker: "hob", at: new Date(1700000000000 + i * 1000).toISOString(), starredAt: new Date().toISOString(), text: `${"前".repeat(100)} 树苗 ${"后".repeat(100)}` });
      const result = (await tool.execute("x", { starred: true, query: "树苗" })).content[0].text;
      expect(result.split("\n")).toHaveLength(21);
      expect(result).toContain("★[");
      expect(result).toContain("还有 2 条没列出");
      expect(result).not.toContain("前".repeat(100));
      expect((await tool.execute("x", { starred: true, query: "不存在" })).content[0].text).toBe("没找到包含「不存在」的消息");
    } finally { hob.close(); }
  });

  it("接口根据原消息存快照，并拒绝不存在的消息", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const file = fileOf(hob.runtime.store.routerLog("hob"));
      writeFileSync(file, `${JSON.stringify({ type: "custom", customType: "hob.user", id: "u-1", timestamp: "2026-01-01T00:00:00.000Z", data: { text: "种植记录" } })}\n`);
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0];
      const req = (path: string, method = "GET", body?: unknown) => app.request(path, { method, headers: { cookie, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const body = { conversation: { kind: "assistant", id: "hob" }, itemId: "u-1" };
      expect((await req("/api/stars", "POST", body)).status).toBe(200);
      expect((await (await req("/api/history/search?query=种植")).json() as any).total).toBe(1);
      expect((await req("/api/stars", "POST", { ...body, itemId: "missing" })).status).toBe(404);
      expect((await req("/api/stars", "DELETE", body)).status).toBe(200);
      expect((await (await req("/api/stars")).json() as any).stars).toEqual([]);
    } finally { hob.close(); }
  });

  it("bootstrap 返回 feedUnreadCount，items 返回当页 starredIds，/api/stars 支持按会话过滤", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const file = fileOf(hob.runtime.store.routerLog("hob"));
      writeFileSync(
        file,
        [
          { type: "session", version: 3, id: "sess-1", timestamp: "2026-01-01T00:00:00.000Z", cwd: hob.home },
          { type: "custom", customType: "hob.user", id: "u-1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", data: { text: "第一句" } },
        ].map((line) => JSON.stringify(line)).join("\n") + "\n",
      );
      const group = hob.runtime.groups.create({ name: "观察群", purpose: "记录", ownerId: "hob", members: ["hob"] });
      hob.runtime.store.appendGroupItem(group.id, { kind: "assistant", id: "g-1", speaker: "hob", at: "2026-01-01T00:00:02.000Z", text: "群消息" });
      hob.runtime.store.saveStar({ conversation: { kind: "assistant", id: "hob" }, itemId: "u-1", speaker: "user", at: "2026-01-01T00:00:00.000Z", starredAt: "2026-01-01T00:00:03.000Z", text: "第一句" });
      hob.runtime.store.saveStar({ conversation: { kind: "group", id: group.id }, itemId: "g-1", speaker: "hob", at: "2026-01-01T00:00:02.000Z", starredAt: "2026-01-01T00:00:04.000Z", text: "群消息" });
      const p1 = await hob.runtime.feed.addPost("hob", "未读动态 1", undefined, new Date("2026-01-01T02:00:00.000Z"));
      const p2 = await hob.runtime.feed.addPost("hob", "未读动态 2", undefined, new Date("2026-01-02T02:00:00.000Z"));
      const p3 = await hob.runtime.feed.addPost("hob", "已读动态", undefined, new Date("2026-01-03T02:00:00.000Z"));
      expect(p1.ok && p2.ok && p3.ok).toBe(true);
      if (p3.ok) hob.runtime.feed.markSeen(p3.post.id);

      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0];
      const get = (path: string) => app.request(path, { headers: { cookie } });

      const boot = await (await get("/api/bootstrap")).json() as { feedUnreadCount?: number };
      expect(boot.feedUnreadCount).toBe(2);

      const itemsPage = await (await get("/api/assistants/hob/items")).json() as { starredIds?: string[] };
      expect(itemsPage.starredIds).toEqual(["u-1"]);

      const groupPage = await (await get(`/api/groups/${group.id}/items`)).json() as { starredIds?: string[] };
      expect(groupPage.starredIds).toEqual(["g-1"]);

      const filtered = await (await get(`/api/stars?kind=group&id=${group.id}`)).json() as { stars: { itemId: string }[] };
      expect(filtered.stars.map((s) => s.itemId)).toEqual(["g-1"]);
    } finally { hob.close(); }
  });

  it("427-5：历史搜索只把助手消息里的卡片转文字，用户贴的卡片语法按原文搜", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const userCardSyntax = '<card title="排班"><toggle name="shift" checked label="夜班"/></card>';
      const assistantCard = '<card title="排班" subtitle="下周轮班表" badge="待确认" tone="warning"><toggle name="shift" checked label="夜班"/><toggle name="backup" label="备勤"/></card>';
      const file = fileOf(hob.runtime.store.routerLog("hob"));
      writeFileSync(
        file,
        [
          { type: "session", version: 3, id: "sess-card", timestamp: "2026-01-01T00:00:00.000Z", cwd: hob.home },
          { type: "custom", customType: "hob.user", id: "u-card", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", data: { text: `帮我解释这段：${userCardSyntax}` } },
          { type: "message", id: "m-card", parentId: "u-card", timestamp: "2026-01-01T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: assistantCard }] } },
        ].map((line) => JSON.stringify(line)).join("\n") + "\n",
      );
      const group = hob.runtime.groups.create({ name: "值班群", purpose: "排班", ownerId: "hob", members: ["hob"] });
      hob.runtime.store.appendGroupItem(group.id, { kind: "user", id: "gu-1", speaker: "user", at: "2026-01-01T00:00:03.000Z", text: userCardSyntax });
      hob.runtime.store.appendGroupItem(group.id, { kind: "assistant", id: "ga-1", speaker: "hob", at: "2026-01-01T00:00:04.000Z", text: assistantCard });

      // 搜字段名 shift：只命中用户贴的原文（单聊 + 群聊），不把助手卡片标签属性搜出来
      const byAttr = await searchHistory(hob.runtime.store, { query: "shift" });
      expect(byAttr.results.map((r) => r.itemId).sort()).toEqual(["gu-1", "u-card"]);
      expect(byAttr.results.every((r) => r.speaker === "user")).toBe(true);

      // 搜助手卡片的副标题、状态和已勾选开关文字：都能命中助手消息
      const bySub = await searchHistory(hob.runtime.store, { query: "下周轮班表" });
      expect(bySub.results.map((r) => r.itemId).sort()).toEqual(["a-1", "ga-1"]);
      const byBadge = await searchHistory(hob.runtime.store, { query: "[待确认]" });
      expect(byBadge.results.map((r) => r.itemId).sort()).toEqual(["a-1", "ga-1"]);
      const byChecked = await searchHistory(hob.runtime.store, { query: "☑ 夜班" });
      expect(byChecked.results.map((r) => r.itemId).sort()).toEqual(["a-1", "ga-1"]);
    } finally { hob.close(); }
  });
});
