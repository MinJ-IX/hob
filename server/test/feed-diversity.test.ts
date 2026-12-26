import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CANDIDATE_SUMMARY_CHARS, mergeCandidates, roundRobinCandidates, type FeedCandidate } from "../src/feed-watch.ts";
import { FeedService } from "../src/feed.ts";
import { createApp } from "../src/http.ts";
import { makeHob } from "./helpers.ts";
import { writeFileSync } from "./stored-files.ts";

const DAY = 86_400_000;
const start = new Date("2026-12-01T13:00:00Z");
const at = (days: number) => new Date(start.getTime() + days * DAY);
function candidate(id: string, itemId = "w-a", kind: FeedCandidate["kind"] = "github"): FeedCandidate {
  return { id, assistantId: "hob", itemId, kind, target: kind === "github" ? "fiction/compiler" : "https://example.test/feed", why: "用户在用它", title: id, url: `https://example.test/${id}`, foundAt: start.toISOString() };
}
function seed(home: string, file: string, records: unknown[]) {
  mkdirSync(join(home, "feed"), { recursive: true });
  writeFileSync(join(home, "feed", file), records.map((record) => JSON.stringify(record)).join("\n") + "\n");
}
function page() { return new Response("<html><title>更新</title><body>新内容</body></html>", { headers: { "content-type": "text/html" } }); }
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe("动态来源与候选", () => {
  it("合并按 RFC 822 日期的实际时间排序，缺失或无效日期退回发现时间", () => {
    const older = { ...candidate("older", "w-rss", "rss"), date: "Wed, 02 Dec 2026 12:00:00 GMT", summary: "旧说明" };
    const newer = { ...candidate("newer", "w-rss", "rss"), date: "Thu, 03 Dec 2026 12:00:00 GMT", summary: "新说明" };
    expect(mergeCandidates([older, newer])).toMatchObject({ firstTitle: "older", lastTitle: "newer", url: newer.url });
    const invalid = { ...candidate("invalid"), date: "not a date", foundAt: at(-1).toISOString() };
    expect(mergeCandidates([invalid, newer]).url).toBe(newer.url);
    expect(mergeCandidates([newer, { ...invalid, foundAt: at(4).toISOString() }]).url).toBe(invalid.url);
    expect(mergeCandidates([newer, { ...candidate("undated"), foundAt: at(5).toISOString() }]).lastTitle).toBe("undated");
  });

  it("已合并候选再次合并时从原始摘要重建，保留标题且不嵌套其余更新", () => {
    const older = { ...candidate("v1"), date: at(0).toISOString(), summary: "旧说明" };
    const newer = { ...candidate("v3"), date: at(2).toISOString(), summary: "最新原始说明" };
    const middle = { ...candidate("v2"), date: at(1).toISOString(), summary: "中间说明" };
    const merged = mergeCandidates([newer, older]);
    const weekly = mergeCandidates([merged, middle], true);
    expect(weekly.summary?.match(/其余更新：/g)).toHaveLength(1);
    expect(weekly.summary).toContain("最新原始说明");
    expect(weekly.summary).toContain("v1");
    expect(weekly.summary).toContain("v2");
    expect(weekly.summary).not.toContain("中间说明");
    expect(weekly.count).toBe(3);
    expect(mergeCandidates([weekly], true).summary).toBe(weekly.summary);
    // 已落盘的旧版聚合没有原始摘要字段，也要在重建时去掉生成的附录。
    const legacy = { ...newer, count: 2, firstTitle: "v1", lastTitle: "v3", summary: "最新原始说明\n其余更新：\nv1" };
    expect(mergeCandidates([legacy, middle], true).summary?.match(/其余更新：/g)).toHaveLength(1);
  });

  it("周判断的一条候选沿用标题，其余更新只保留完整标题", () => {
    expect(mergeCandidates([candidate("只有一条")], true).title).toBe("只有一条");
    const latest = { ...candidate("最新"), date: at(3).toISOString(), summary: "最新说明" };
    const first = { ...candidate("甲".repeat(900)), date: at(2).toISOString() };
    const second = { ...candidate("乙".repeat(900)), date: at(1).toISOString() };
    const merged = mergeCandidates([latest, first, second]);
    expect(merged.summary).toContain(first.title);
    expect(merged.summary).not.toContain("乙");
    expect(merged.summary!.length).toBeLessThanOrEqual(CANDIDATE_SUMMARY_CHARS);
  });

  it("同批发布前入队和被来源门禁挡下的候选到期合并，已发布的排除", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at(1));
    vi.stubGlobal("fetch", vi.fn(async () => page()));
    const hob = makeHob({}, { memory: "off" });
    try {
      const batch = [0, 0.1, 0.2].map((day, index) => ({ ...candidate(`v${index + 1}`), foundAt: at(day).toISOString() }));
      seed(hob.home, "candidates.jsonl", batch);
      const outcomes: unknown[] = [];
      const open = vi.spyOn(hob.runtime.pi, "open").mockImplementation(async (options) => ({
        session: {
          prompt: async () => {
            const tool = options.customTools!.find((tool) => tool.name === "post_feed")!;
            outcomes.push(await tool.execute("first", { text: "第一条", candidateId: "v1" }));
            outcomes.push(await tool.execute("second", { text: "第二条", candidateId: "v2" }));
          },
          dispose: () => undefined,
        },
      }) as never);
      await hob.runtime.feed.runJudge(hob.runtime.store.assistant("hob")!, batch, at(1));
      expect(open).toHaveBeenCalledOnce();
      expect(outcomes[1]).toMatchObject({ isError: true });
      expect(hob.runtime.feed.posts()).toHaveLength(1);
      const run = vi.spyOn(hob.runtime.feed, "runJudge").mockResolvedValue();
      await hob.runtime.feed.judge(at(8));
      expect(run).toHaveBeenCalledOnce();
      expect(run.mock.calls[0]![1]).toHaveLength(1);
      expect(run.mock.calls[0]![1][0]).toMatchObject({ count: 2, firstTitle: "v2", lastTitle: "v3", title: "这周新增 2 个版本：最早 v2，最新 v3" });
    } finally { hob.close(); }
  });

  it("30 个版本一次巡查只产生一个候选，保留最新说明、最早/最新标题与其余标题", async () => {
    let releases = 0;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(`<feed xmlns="http://www.w3.org/2005/Atom">${Array.from({ length: releases + 1 }, (_, index) => {
      const n = releases - index;
      return `<entry><id>release-${n}</id><title>v${n}</title><updated>2026-12-01T${String(Math.floor(n / 2)).padStart(2, "0")}:${n % 2 ? "30" : "00"}:00Z</updated><link href="https://github.com/fiction/compiler/releases/tag/v${n}"/><content>${n === 30 ? "最新说明" + "长".repeat(70_000) : "小修复"}</content></entry>`;
    }).join("")}</feed>`)));
    const hob = makeHob({}, { memory: "off" });
    try {
      hob.runtime.feed.setWatch("hob", [{ kind: "github", target: "fiction/compiler", why: "编译项目依赖它" }], start);
      await hob.runtime.feed.patrol(start);
      releases = 30;
      await hob.runtime.feed.patrol(at(0.1));
      const pending = hob.runtime.feed.pendingCandidates(at(0.1));
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({ count: 30, firstTitle: "v1", lastTitle: "v30", url: "https://github.com/fiction/compiler/releases/tag/v30" });
      expect(pending[0]!.title).toContain("新增 30 个版本");
      expect(pending[0]!.summary).toContain("最新说明");
      expect(pending[0]!.summary).toContain("v29");
      expect(pending[0]!.summary!.length).toBeLessThanOrEqual(CANDIDATE_SUMMARY_CHARS);
      const legacy = { ...pending[0]!, summary: "长".repeat(70_000) };
      expect(hob.runtime.feed.judgeFactsText(hob.runtime.store.assistant("hob")!, [legacy], start).length).toBeLessThan(6_000);
    } finally { hob.close(); }
  });

  it("不同关注项轮流取，单项队列仍按原顺序", () => {
    const queue = [...Array.from({ length: 30 }, (_, i) => candidate(`a${i}`)), candidate("b", "w-b", "rss"), candidate("c", "w-c", "page")];
    expect(roundRobinCandidates(queue, 5).map((entry) => entry.id)).toEqual(["a0", "b", "c", "a1", "a2"]);
    expect(mergeCandidates([candidate("single")]).title).toBe("single");
  });

  it("7 天冷却的候选超过 3 天仍保留，到期只判断一次周合并，普通过期候选照常丢弃", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      seed(hob.home, "posts.jsonl", [{ id: "f-old", assistantId: "hob", at: start.toISOString(), text: "上次版本", source: { kind: "github", target: "fiction/compiler" } }]);
      seed(hob.home, "candidates.jsonl", [
        { ...candidate("v1"), foundAt: at(0.1).toISOString() },
        { ...candidate("v2"), foundAt: at(1).toISOString() },
        { ...candidate("unrelated", "w-b", "rss"), foundAt: start.toISOString() },
      ]);
      const run = vi.spyOn(hob.runtime.feed, "runJudge").mockResolvedValue();
      await hob.runtime.feed.judge(at(4));
      expect(run).not.toHaveBeenCalled();
      expect(hob.runtime.feed.pendingCandidates(at(4))).toHaveLength(1);
      await hob.runtime.feed.judge(at(7));
      expect(run).toHaveBeenCalledTimes(1);
      expect(run.mock.calls[0]![1]).toHaveLength(1);
      expect(run.mock.calls[0]![1][0]).toMatchObject({ count: 2, title: "这周新增 2 个版本：最早 v1，最新 v2", url: "https://example.test/v2" });
    } finally { hob.close(); }
  });

  it("发布入口按来源挡 7 天重复，GitHub 全局每天两条，旧记录与不同助手也计入", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => page()));
    const hob = makeHob({}, { memory: "off" });
    try {
      seed(hob.home, "posts.jsonl", [
        { id: "old-a", assistantId: "other", at: start.toISOString(), text: "旧数据", link: { url: "https://github.com/fiction/compiler/releases/tag/old" } },
        { id: "old-b", assistantId: "other", at: start.toISOString(), text: "另一个仓库", source: { kind: "github", target: "fiction/runtime" } },
      ]);
      expect(await hob.runtime.feed.addPost("hob", "同项目新版本", "https://github.com/Fiction/compiler/releases/tag/new", at(1))).toMatchObject({ ok: false, blocked: "source" });
      expect(await hob.runtime.feed.addPost("hob", "第三个仓库", "https://github.com/fiction/third/releases/tag/new", at(0.1))).toMatchObject({ ok: false, blocked: "source" });
      expect(await hob.runtime.feed.addPost("hob", "普通消息", "https://example.test/notice", at(0.1))).toMatchObject({ ok: true });
      expect(await hob.runtime.feed.addPost("hob", "一周后", "https://github.com/fiction/compiler/releases/tag/new", at(7))).toMatchObject({ ok: true });
    } finally { hob.close(); }
  });

  it("GitHub 当日发满时留队，其他来源仍可判断，次日再取被挡来源", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      seed(hob.home, "posts.jsonl", ["one", "two"].map((target) => ({ id: target, assistantId: "other", at: start.toISOString(), text: target, source: { kind: "github", target: `fiction/${target}` } })));
      seed(hob.home, "candidates.jsonl", [candidate("release"), candidate("article", "w-rss", "rss")]);
      const run = vi.spyOn(hob.runtime.feed, "runJudge").mockResolvedValue();
      await hob.runtime.feed.judge(at(0.03));
      expect(run.mock.calls[0]![1].map((entry) => entry.id)).toEqual(["article"]);
      expect(hob.runtime.feed.pendingCandidates(at(0.03)).map((entry) => entry.id)).toContain("release");
      await hob.runtime.feed.judge(at(1));
      expect(run.mock.calls[1]![1].map((entry) => entry.id)).toContain("release");
    } finally { hob.close(); }
  });

  it("判断工具用候选 id 绑定关注来源，拒绝不存在的 id", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start);
    vi.stubGlobal("fetch", vi.fn(async () => page()));
    const hob = makeHob({}, { memory: "off" });
    try {
      const entry = candidate("article", "w-rss", "rss");
      const tool = hob.runtime.feed.postFeedTool("hob", { candidates: [entry] });
      const invalid = await tool.execute("wrong", { text: "新消息", candidateId: "missing" });
      expect(invalid).toMatchObject({ isError: true });
      expect(hob.runtime.feed.posts()).toHaveLength(0);
      const valid = await tool.execute("right", { text: "新消息", candidateId: entry.id });
      expect(valid.isError).not.toBe(true);
      const post = hob.runtime.feed.posts()[0]!;
      expect(hob.runtime.feed.record(post.id)?.source).toEqual({ kind: entry.kind, target: entry.target });
    } finally { hob.close(); }
  });

  it("RSS 链向 GitHub 时保留关注归属，同时计入 GitHub 每日上限", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => page()));
    const hob = makeHob({}, { memory: "off" });
    try {
      const source = { kind: "rss" as const, target: "https://example.test/feed" };
      const first = await hob.runtime.feed.addPost("hob", "订阅里的发布", "https://github.com/fiction/one/releases/tag/v1", start, { source, sameSession: true });
      expect(first.ok).toBe(true);
      if (first.ok) expect(hob.runtime.feed.record(first.post.id)?.source).toEqual(source);
      await hob.runtime.feed.addPost("hob", "另一个项目", "https://github.com/fiction/two/releases/tag/v1", start, { sameSession: true });
      expect(await hob.runtime.feed.addPost("hob", "第三个项目", "https://github.com/fiction/three/releases/tag/v1", start, { sameSession: true })).toMatchObject({ ok: false, blocked: "source" });
      expect(await hob.runtime.feed.addPost("hob", "同订阅的新文章", "https://example.test/new", at(1), { source })).toMatchObject({ ok: false, blocked: "source" });
    } finally { hob.close(); }
  });

  it("主动做的结果不占外部动态额度、来源间隔或 URL 去重", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => page()));
    const hob = makeHob({}, { memory: "off" });
    try {
      const url = "https://github.com/fiction/compiler/releases/tag/new";
      seed(hob.home, "posts.jsonl", Array.from({ length: 5 }, (_, index) => ({ id: `done-${index}`, kind: "done", assistantId: "hob", at: start.toISOString(), text: "完成的事", link: { url } })));
      expect(hob.runtime.feed.postedToday(start)).toBe(0);
      expect(await hob.runtime.feed.addPost("hob", "外部新消息", url, start)).toMatchObject({ ok: true });
    } finally { hob.close(); }
  });

  it("并行抓链接完成后重查来源额度，多个调用不能越过每天两条", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => page()));
    const hob = makeHob({}, { memory: "off" });
    try {
      const results = await Promise.all(["one", "two", "three"].map((name) => hob.runtime.feed.addPost("hob", "更新", `https://github.com/fiction/${name}/releases/tag/new`, start, { sameSession: true })));
      expect(results.filter((result) => result.ok)).toHaveLength(2);
      expect(results.find((result) => !result.ok)).toMatchObject({ blocked: "source" });
    } finally { hob.close(); }
  });

  it.each([
    ["github", "fiction/compiler", "Fiction/Compiler"],
    ["rss", "https://example.test/feed", "https://example.test/feed/#latest"],
    ["page", "https://example.test/notices", "https://example.test/notices/"],
  ] as const)("%s 恢复状态按来源保留，清单移除后重建只累计新的负反馈", (kind, target, equivalent) => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const spec = [{ kind, target, why: "关注长期更新" }];
      hob.runtime.feed.setWatch("hob", spec, start);
      const originalId = hob.runtime.feed.watchItems("hob")[0]!.id;
      seed(hob.home, "posts.jsonl", ["old-1", "old-2", "new-1", "new-2"].map((id) => ({ id, assistantId: "hob", at: start.toISOString(), text: id, source: { kind, target } })));
      hob.runtime.feed.setReaction("old-1", "less");
      hob.runtime.feed.setReaction("old-2", "less");
      expect(hob.runtime.feed.watchItems("hob")[0]!.paused).toBe(true);
      hob.runtime.feed.resumeWatchItem("hob", originalId);
      hob.runtime.feed.setWatch("hob", [], at(1));
      // 新服务实例证明恢复基线落盘，而不是只留在旧关注项或内存里。
      const restarted = new FeedService(hob.runtime);
      expect(restarted.setWatch("hob", [{ ...spec[0]!, target: equivalent }], at(2)).ok).toBe(true);
      expect(restarted.watchItems("hob")[0]!.id).not.toBe(originalId);
      expect(restarted.watchItems("hob")[0]).toMatchObject({ paused: false, lessCount: 2 });
      restarted.setReaction("old-1", "less");
      restarted.setReaction("new-1", "less");
      expect(restarted.watchItems("hob")[0]).toMatchObject({ paused: false, lessCount: 3 });
      restarted.setReaction("new-2", "less");
      expect(restarted.watchItems("hob")[0]).toMatchObject({ paused: true, lessCount: 4 });
      restarted.setReaction("new-2", null);
      expect(restarted.watchItems("hob")[0]).toMatchObject({ paused: false, lessCount: 3 });
    } finally { hob.close(); }
  });

  it("旧关注项上的恢复基线迁移后，整份替换清单仍能保留", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const source = { kind: "rss" as const, target: "https://example.test/feed" };
      seed(hob.home, "posts.jsonl", ["a", "b"].map((id) => ({ id, assistantId: "hob", at: start.toISOString(), text: id, reaction: "less", source })));
      writeFileSync(join(hob.home, "feed/watch.json"), JSON.stringify({ assistants: { hob: [{ ...source, id: "old-watch", why: "旧版已恢复", createdAt: start.toISOString(), seen: [], paused: false, lessCount: 2, resumedLessIds: ["a", "b"] }] } }));
      hob.runtime.feed.setWatch("hob", [], start);
      new FeedService(hob.runtime).setWatch("hob", [{ ...source, why: "重新加入清单" }], start);
      expect(hob.runtime.feed.watchItems("hob")[0]).toMatchObject({ paused: false, lessCount: 2 });
    } finally { hob.close(); }
  });

  it("两次反馈暂停，重复反馈幂等，撤销恢复计数，界面恢复后继续巡查且替换清单保留状态", async () => {
    const fetchMock = vi.fn(async () => new Response("<rss><channel/></rss>"));
    vi.stubGlobal("fetch", fetchMock);
    const hob = makeHob({}, { memory: "off" });
    try {
      const spec = [{ kind: "rss", target: "https://example.test/feed", why: "关注生活里的新事" }];
      hob.runtime.feed.setWatch("hob", spec, start);
      const item = hob.runtime.feed.watchItems("hob")[0]!;
      seed(hob.home, "posts.jsonl", ["a", "b"].map((id) => ({ id, assistantId: "hob", at: start.toISOString(), text: id, source: { kind: item.kind, target: item.target } })));
      hob.runtime.feed.setReaction("a", "less");
      hob.runtime.feed.setReaction("a", "less");
      expect(hob.runtime.feed.watchItems("hob")[0]).toMatchObject({ lessCount: 1, paused: false });
      hob.runtime.feed.setReaction("b", "less");
      expect(hob.runtime.feed.watchView().groups[0]!.items[0]).toMatchObject({ lessCount: 2, paused: true });
      hob.runtime.feed.setWatch("hob", spec, start);
      await hob.runtime.feed.patrol(at(1));
      expect(fetchMock).not.toHaveBeenCalled();
      hob.runtime.feed.setReaction("b", null);
      expect(hob.runtime.feed.watchItems("hob")[0]).toMatchObject({ lessCount: 1, paused: false });
      hob.runtime.feed.setReaction("b", "less");
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const response = await app.request(`/api/feed/watch/hob/${item.id}/resume`, { method: "POST", headers: { cookie } });
      expect(response.status).toBe(200);
      hob.runtime.feed.setReaction("a", "less");
      expect(hob.runtime.feed.watchItems("hob")[0]!.paused).toBe(false);
      await hob.runtime.feed.patrol(at(2));
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(hob.runtime.feed.factsText(hob.runtime.store.assistant("hob")!, start)).toContain("不感兴趣");
    } finally { hob.close(); }
  });
});
