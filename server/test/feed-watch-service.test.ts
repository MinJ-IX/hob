// 关注清单在动态服务里的行为：巡查基线、去重、安静时段攒着、判断会话、30 分钟间隔、每日两上限、候选过期。
// 网络全部是假的：RSS 用假的 fetch，网页用 WebSearch.prototype.fetch 的桩，不连真实网站。
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { dirname } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { feedSettings } from "../../shared/feed.ts";
import type { Assistant, FeedWatchKind } from "../../shared/types.ts";
import { WebSearch } from "../src/search.ts";
import { createApp } from "../src/http.ts";
import { makeHob, type TestHob } from "./helpers.ts";
import { fileOf, readFileSync, writeFileSync } from "./stored-files.ts";

function withFeed(hob: TestHob, feed: Partial<{ enabled: boolean; dailyLimit: number }>): void {
  const revision = hob.runtime.settings.get().revision;
  hob.runtime.settings.patch(revision, { general: { feed: { ...feedSettings(hob.runtime.settings.settings.general), ...feed } } });
}

function rss(entries: { title: string; link: string; guid: string; date?: string; summary?: string }[]): string {
  return `<rss version="2.0"><channel>${entries.map((entry) => `
    <item><title>${entry.title}</title><link>${entry.link}</link><guid>${entry.guid}</guid>${entry.date ? `<pubDate>${entry.date}</pubDate>` : ""}${entry.summary ? `<description>${entry.summary}</description>` : ""}</item>`).join("")}</channel></rss>`;
}

function feedResponse(xml: string): Response {
  return new Response(xml, { status: 200, headers: { "content-type": "application/rss+xml" } });
}

async function userSaid(hob: TestHob, assistantId: string, text: string): Promise<void> {
  await hob.runtime.router.addItem(assistantId, { kind: "user", text });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("关注清单格式和替换", () => {
  it("按助手保存，设置页按助手分组；同一个目标保留巡查状态，why 可以改", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => feedResponse(rss([{ title: "旧条目", link: "https://example.test/a", guid: "a" }]))));
    const hob = makeHob({}, { memory: "off" });
    try {
      const now = new Date("2026-12-03T12:00:00Z");
      const first = hob.runtime.feed.setWatch("hob", [
        { kind: "rss", target: "https://example.test/feed.xml", why: "用户说「等这个项目的更新」" },
      ], now);
      expect(first.ok).toBe(true);
      expect(hob.runtime.feed.watchView().groups).toMatchObject([{ assistantId: "hob", items: [{ kind: "rss", target: "https://example.test/feed.xml" }] }]);

      await hob.runtime.feed.patrol(now);
      const before = hob.runtime.feed.watchItems("hob")[0]!;
      expect(before.checkedAt).toBe(now.toISOString());
      expect(before.seen).toEqual(["a"]);

      const again = hob.runtime.feed.setWatch("hob", [
        { kind: "rss", target: "https://example.test/feed.xml/", why: "用户说「出了新版告诉我」" },
      ], new Date(now.getTime() + 60 * 60_000));
      expect(again.ok).toBe(true);
      const after = hob.runtime.feed.watchItems("hob")[0]!;
      expect(after.id).toBe(before.id);
      expect(after.checkedAt).toBe(before.checkedAt);
      expect(after.seen).toEqual(["a"]);
      expect(after.why).toContain("出了新版");
    } finally {
      hob.close();
    }
  });

  it("格式不对说清哪一项：kind、地址、why、重复目标、超过 12 项都挡下", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const badKind = hob.runtime.feed.setWatch("hob", [{ kind: "wiki", target: "x", why: "因为" }]);
      expect(badKind.ok).toBe(false);
      if (!badKind.ok) expect(badKind.reason).toContain("第 1 项");
      const badTarget = hob.runtime.feed.setWatch("hob", [{ kind: "github", target: "https://github.com/acme/tool", why: "因为" }]);
      expect(badTarget.ok).toBe(false);
      if (!badTarget.ok) expect(badTarget.reason).toContain("owner/repo");
      const noWhy = hob.runtime.feed.setWatch("hob", [{ kind: "search", target: "绿道 规划", why: " " }]);
      expect(noWhy.ok).toBe(false);
      if (!noWhy.ok) expect(noWhy.reason).toContain("why 是空的");
      const duplicate = hob.runtime.feed.setWatch("hob", [
        { kind: "page", target: "https://example.test/a", why: "一" },
        { kind: "page", target: "https://example.test/a/", why: "二" },
      ]);
      expect(duplicate.ok).toBe(false);
      if (!duplicate.ok) expect(duplicate.reason).toContain("同一个目标");
      const tooMany = hob.runtime.feed.setWatch("hob", Array.from({ length: 13 }, (_, index) => ({ kind: "search" as FeedWatchKind, target: `搜索 ${index}`, why: "因为" })));
      expect(tooMany.ok).toBe(false);
      if (!tooMany.ok) expect(tooMany.reason).toContain("最多盯 12 项");
      expect(hob.runtime.feed.watchItems("hob")).toEqual([]);
    } finally {
      hob.close();
    }
  });
});

describe("巡查", () => {
  it("第一次只记基线；之后只把没见过的指纹记成候选，同一批不重复", async () => {
    const fetchMock = vi.fn(async () => feedResponse(rss([{ title: "1.7 发布", link: "https://example.test/170", guid: "r-170" }])));
    vi.stubGlobal("fetch", fetchMock);
    const hob = makeHob({}, { memory: "off" });
    try {
      const start = new Date("2026-12-03T12:00:00Z");
      hob.runtime.feed.setWatch("hob", [{ kind: "rss", target: "https://example.test/feed.xml", why: "用户在用这个项目" }], start);
      await hob.runtime.feed.patrol(start);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(hob.runtime.feed.pendingCandidates(start)).toEqual([]);
      expect(hob.runtime.feed.watchItems("hob")[0]!.seen).toEqual(["r-170"]);

      // 没到 30 分钟不查
      await hob.runtime.feed.patrol(new Date(start.getTime() + 10 * 60_000));
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // 30 分钟后多了一条：只记新的那条
      fetchMock.mockImplementation(async () => feedResponse(rss([
        { title: "1.7 发布", link: "https://example.test/170", guid: "r-170" },
        { title: "1.8 修了薄板夹持", link: "https://example.test/180", guid: "r-180", summary: "修掉薄板夹不稳的问题。" },
      ])));
      const later = new Date(start.getTime() + 30 * 60_000);
      await hob.runtime.feed.patrol(later);
      const candidates = hob.runtime.feed.pendingCandidates(later);
      expect(candidates).toHaveLength(1);
      expect(candidates[0]).toMatchObject({ assistantId: "hob", kind: "rss", target: "https://example.test/feed.xml", title: "1.8 修了薄板夹持", url: "https://example.test/180", summary: "修掉薄板夹不稳的问题。" });
      expect(hob.runtime.feed.watchItems("hob")[0]!.foundAt).toBe(later.toISOString());

      // 同样的内容再查：不重复记
      await hob.runtime.feed.patrol(new Date(later.getTime() + 30 * 60_000));
      expect(hob.runtime.feed.pendingCandidates(new Date(later.getTime() + 30 * 60_000))).toHaveLength(1);
    } finally {
      hob.close();
    }
  });

  it("GitHub 抓 releases.atom，网页变了附上变化的那一段", async () => {
    const fetchMock = vi.fn(async () => feedResponse(rss([{ title: "v2", link: "https://github.com/acme/tool/releases/tag/v2", guid: "v2" }])));
    vi.stubGlobal("fetch", fetchMock);
    const hob = makeHob({}, { memory: "off" });
    try {
      const start = new Date("2026-12-03T12:00:00Z");
      hob.runtime.feed.setWatch("hob", [
        { kind: "github", target: "acme/tool", why: "用户在等新版" },
        { kind: "page", target: "https://example.test/notice", why: "用户在等公告" },
      ], start);
      // 网页直接去对方网站取，不经过搜索服务商的抓取接口
      const providerFetch = vi.spyOn(WebSearch.prototype, "fetch");
      let notice = "公告 第一版 截止 12 月 10 日";
      fetchMock.mockImplementation(async (url: string) => String(url).includes("example.test/notice")
        ? new Response(`<html><head><title>公告</title></head><body><p>${notice}</p></body></html>`, { status: 200, headers: { "content-type": "text/html" } })
        : feedResponse(rss([{ title: "v2", link: "https://github.com/acme/tool/releases/tag/v2", guid: "v2" }])));
      await hob.runtime.feed.patrol(start);
      expect(fetchMock.mock.calls[0]![0]).toBe("https://github.com/acme/tool/releases.atom");
      notice = "公告 第二版 截止 12 月 20 日";
      const later = new Date(start.getTime() + 2 * 60 * 60_000);
      await hob.runtime.feed.patrol(later);
      const candidate = hob.runtime.feed.pendingCandidates(later).find((entry) => entry.kind === "page");
      expect(candidate?.summary).toContain("二版");
      expect(candidate?.summary).toContain("12 月 2");
      expect(candidate?.title).toBe("公告");
      expect(providerFetch).not.toHaveBeenCalled();
    } finally {
      hob.close();
    }
  });

  it("时间戳与计数器连跳时首次报、后续不再报，真正新增或偶发数字变化照常进判断事实", async () => {
    let timeText = "09:00:00";
    let visits = 12041;
    let extraSection = "";
    const renderHtml = () => [
      "<!doctype html><html><head><title>海洋馆开馆公告</title></head><body>",
      `<nav><p>站内时间：${timeText} | 首页 | 票务 | 交通指引 | 展区介绍</p></nav>`,
      "<main>",
      "<h1>冬季展区运行通知</h1>",
      "<p>极地馆每日上午九点半起正常迎客。</p>",
      extraSection,
      "</main>",
      `<footer><p>今日访问计数：${visits}</p></footer>`,
      "</body></html>",
    ].join("");

    vi.stubGlobal("fetch", vi.fn(async () => new Response(renderHtml(), { status: 200, headers: { "content-type": "text/html; charset=utf-8" } })));
    const hob = makeHob({}, { memory: "off" });
    try {
      const start = new Date("2026-12-03T12:00:00Z");
      hob.runtime.feed.setWatch("hob", [{ kind: "page", target: "https://example.test/aquarium", why: "用户在关注极地馆开放通知" }], start);

      // 第一次巡查：无旧快照，只记基线，不出候选
      await hob.runtime.feed.patrol(start);
      expect(hob.runtime.feed.pendingCandidates(start)).toEqual([]);
      expect(hob.runtime.feed.watchItems("hob")[0]!.volatileSkeletons).toBeUndefined();

      // 第二次巡查：时间戳与计数器第一次跳动，按规定报一次，同时记录骨架
      timeText = "11:05:30";
      visits = 12988;
      const second = new Date(start.getTime() + 2 * 60 * 60_000);
      await hob.runtime.feed.patrol(second);
      expect(hob.runtime.feed.pendingCandidates(second)).toHaveLength(1);
      expect(hob.runtime.feed.watchItems("hob")[0]!.volatileSkeletons).toHaveLength(2);

      // 第三、四次巡查：时间戳继续变、计数器连跳三次，不再产生新候选
      timeText = "13:20:45";
      visits = 13502;
      const third = new Date(second.getTime() + 2 * 60 * 60_000);
      await hob.runtime.feed.patrol(third);
      expect(hob.runtime.feed.pendingCandidates(third)).toHaveLength(1);

      timeText = "15:40:10";
      visits = 14099;
      const fourth = new Date(third.getTime() + 2 * 60 * 60_000);
      await hob.runtime.feed.patrol(fourth);
      expect(hob.runtime.feed.pendingCandidates(fourth)).toHaveLength(1);

      // 第五次巡查：计数器仍在跳，同时正文新增一段通知；新候选只带出新增段落
      timeText = "17:55:00";
      visits = 14880;
      extraSection = "<p>白鲸剧场周六起加开下午四点场次。</p>";
      const fifth = new Date(fourth.getTime() + 2 * 60 * 60_000);
      await hob.runtime.feed.patrol(fifth);
      const candidates = hob.runtime.feed.pendingCandidates(fifth);
      expect(candidates).toHaveLength(2);
      expect(candidates[1]!.summary).toContain("+ 白鲸剧场周六起加开下午四点场次。");
      expect(candidates[1]!.summary).not.toContain("17:55:00");
      expect(candidates[1]!.summary).not.toContain("+ 今日访问计数");

      const facts = hob.runtime.feed.judgeFactsText(hob.runtime.store.assistant("hob")!, [candidates[1]!], fifth);
      expect(facts).toContain("白鲸剧场周六起加开下午四点场次。");
      expect(facts).toContain("\n    + 白鲸剧场周六起加开下午四点场次。");
    } finally {
      hob.close();
    }
  });

  it("偶发价格、无 v 版本号、活动日期与文字数字同行变化每次都报，停止跳动后再次变化仍报", async () => {
    let version = "Release 2.4.0";
    let price = "年费 198";
    let eventDate = "12月9日发布会";
    let stock = "展位余票：12";
    const renderHtml = () => [
      "<!doctype html><html><head><title>工具套件动态</title></head><body>",
      `<p>${version}</p>`,
      `<p>${price}</p>`,
      `<p>${eventDate}</p>`,
      `<p>${stock}</p>`,
      "</body></html>",
    ].join("");

    vi.stubGlobal("fetch", vi.fn(async () => new Response(renderHtml(), { status: 200, headers: { "content-type": "text/html; charset=utf-8" } })));
    const hob = makeHob({}, { memory: "off" });
    try {
      const start = new Date("2026-12-03T12:00:00Z");
      hob.runtime.feed.setWatch("hob", [{ kind: "page", target: "https://example.test/release", why: "用户在关注发布与报名" }], start);
      await hob.runtime.feed.patrol(start);

      // 第一次变化：无 v 版本号、价格、日期、同一行文字和数字一起变
      version = "Release 2.5.0";
      price = "年费 248";
      eventDate = "12月16日发布会";
      stock = "展位余票：0（已满员）";
      const t1 = new Date(start.getTime() + 2 * 60 * 60_000);
      await hob.runtime.feed.patrol(t1);
      expect(hob.runtime.feed.pendingCandidates(t1)).toHaveLength(1);
      expect(hob.runtime.feed.pendingCandidates(t1)[0]!.summary).toContain("Release 2.5.0");
      expect(hob.runtime.feed.pendingCandidates(t1)[0]!.summary).toContain("年费 248");
      expect(hob.runtime.feed.pendingCandidates(t1)[0]!.summary).toContain("12月16日发布会");
      expect(hob.runtime.feed.pendingCandidates(t1)[0]!.summary).toContain("展位余票：0（已满员）");

      // 下一拍保持不变：不出候选，波动骨架记录清空
      const t2 = new Date(t1.getTime() + 2 * 60 * 60_000);
      await hob.runtime.feed.patrol(t2);
      expect(hob.runtime.feed.pendingCandidates(t2)).toHaveLength(1);
      expect(hob.runtime.feed.watchItems("hob")[0]!.volatileSkeletons).toBeUndefined();

      // 隔了一拍后版本号再次更新：因为不是连着两拍都在跳，照常报
      version = "Release 2.6.0";
      const t3 = new Date(t2.getTime() + 2 * 60 * 60_000);
      await hob.runtime.feed.patrol(t3);
      expect(hob.runtime.feed.pendingCandidates(t3)).toHaveLength(2);
      expect(hob.runtime.feed.pendingCandidates(t3)[1]!.summary).toContain("Release 2.6.0");
    } finally {
      hob.close();
    }
  });

  it("老数据没有骨架记录时：页面未变不报，之后连跳两次时第一次报、第二次不报", async () => {
    let visits = 300;
    const renderHtml = () => [
      "<!doctype html><html><head><title>招生专栏</title></head><body>",
      "<p>2026年招生简章已发布</p>",
      `<p>页面浏览量：${visits}</p>`,
      "</body></html>",
    ].join("");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(renderHtml(), { status: 200, headers: { "content-type": "text/html; charset=utf-8" } })));

    const hob = makeHob({}, { memory: "off" });
    try {
      const watchPath = `${hob.home}/feed/watch.json`;
      const start = new Date("2026-12-03T12:00:00Z");
      hob.runtime.feed.setWatch("hob", [{ kind: "page", target: "https://example.test/admission", why: "用户在等招生简章" }], start);
      await hob.runtime.feed.patrol(start);

      // 模拟老版本写下的 watch.json：有 snapshot 与旧格式 seen，没有 volatileSkeletons 字段
      const raw = JSON.parse(readFileSync(watchPath, "utf8")) as { assistants: Record<string, Record<string, unknown>[]> };
      const oldItem = raw.assistants.hob![0]!;
      delete oldItem.volatileSkeletons;
      oldItem.seen = ["legacy-fingerprint"];
      writeFileSync(watchPath, `${JSON.stringify(raw, null, 2)}\n`);

      // 页面内容未变：即使 seen 里是旧格式指纹，也不会误报候选
      const t1 = new Date(start.getTime() + 2 * 60 * 60_000);
      await hob.runtime.feed.patrol(t1);
      expect(hob.runtime.feed.pendingCandidates(t1)).toEqual([]);

      // 之后计数器首次跳动：报一次并建立骨架记录
      visits = 315;
      const t2 = new Date(t1.getTime() + 2 * 60 * 60_000);
      await hob.runtime.feed.patrol(t2);
      expect(hob.runtime.feed.pendingCandidates(t2)).toHaveLength(1);

      // 计数器紧接着第二次跳动：不再报
      visits = 342;
      const t3 = new Date(t2.getTime() + 2 * 60 * 60_000);
      await hob.runtime.feed.patrol(t3);
      expect(hob.runtime.feed.pendingCandidates(t3)).toHaveLength(1);
    } finally {
      hob.close();
    }
  });

  it("安静时段攒着；结束后的第一拍判断、不起每日一轮；下一拍才轮到每日一轮", async () => {
    const start = new Date("2026-12-03T12:00:00Z");
    const fetchMock = vi.fn(async () => feedResponse(rss([{ title: "旧", link: "https://example.test/a", guid: "a" }])));
    vi.stubGlobal("fetch", fetchMock);
    const hob = makeHob({}, { memory: "off" });
    try {
      await userSaid(hob, "hob", "最近在等这个项目的更新");
      hob.runtime.feed.setWatch("hob", [{ kind: "rss", target: "https://example.test/feed.xml", why: "用户说在等更新" }], start);
      await hob.runtime.feed.patrol(start);
      const judge = vi.spyOn(hob.runtime.feed, "runJudge").mockResolvedValue(undefined);
      const round = vi.spyOn(hob.runtime.feed, "runRound").mockResolvedValue(undefined);

      fetchMock.mockImplementation(async () => feedResponse(rss([
        { title: "旧", link: "https://example.test/a", guid: "a" },
        { title: "夜里刚发的新版", link: "https://example.test/b", guid: "b" },
      ])));
      const night = new Date("2026-12-03T15:30:00Z"); // 上海 23:30
      await hob.runtime.feed.look(night);
      expect(judge).not.toHaveBeenCalled();
      expect(round).not.toHaveBeenCalled();
      expect(hob.runtime.feed.pendingCandidates(night)).toHaveLength(1);

      const firstBeat = new Date("2026-12-04T00:07:00Z"); // 上海 08:07，安静结束后的第一拍
      await hob.runtime.feed.look(firstBeat);
      expect(judge).toHaveBeenCalledTimes(1);
      expect(round).not.toHaveBeenCalled();
      expect(hob.runtime.feed.pendingCandidates(firstBeat)).toHaveLength(1);

      const secondBeat = new Date("2026-12-04T00:22:00Z"); // 上海 08:22
      await hob.runtime.feed.look(secondBeat);
      expect(round).toHaveBeenCalledTimes(1);
    } finally {
      hob.close();
    }
  });

  it("第一次查失败时不记基线，下一次成功仍只记基线", async () => {
    const fetchMock = vi.fn(async () => { throw new Error("无法连接"); });
    vi.stubGlobal("fetch", fetchMock);
    const hob = makeHob({}, { memory: "off" });
    try {
      const start = new Date("2026-12-03T12:00:00Z");
      hob.runtime.feed.setWatch("hob", [{ kind: "rss", target: "https://example.test/feed.xml", why: "用户在等" }], start);
      await hob.runtime.feed.patrol(start);
      const failed = hob.runtime.feed.watchItems("hob")[0]!;
      expect(failed.error).toContain("无法连接");
      expect(failed.checkedAt).toBeUndefined();
      expect(failed.seen).toEqual([]);

      fetchMock.mockImplementation(async () => feedResponse(rss([
        { title: "旧", link: "https://example.test/a", guid: "a" },
        { title: "也旧", link: "https://example.test/b", guid: "b" },
      ])));
      // 失败了也等到下一个间隔：15 分钟后不重试
      await hob.runtime.feed.patrol(new Date(start.getTime() + 15 * 60_000));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(hob.runtime.feed.watchItems("hob")[0]!.error).toContain("无法连接");
      await hob.runtime.feed.patrol(new Date(start.getTime() + 30 * 60_000));
      const recovered = hob.runtime.feed.watchItems("hob")[0]!;
      expect(recovered.error).toBeUndefined();
      expect(recovered.seen).toEqual(["a", "b"]);
      expect(hob.runtime.feed.pendingCandidates(new Date(start.getTime() + 30 * 60_000))).toEqual([]);
    } finally {
      hob.close();
    }
  });

  it("动态关掉时巡查、判断、每日一轮都不跑；没有候选就不起判断会话", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const hob = makeHob({}, { memory: "off" });
    try {
      const now = new Date("2026-12-03T12:00:00Z");
      await userSaid(hob, "hob", "想看看的项目");
      hob.runtime.feed.setWatch("hob", [{ kind: "rss", target: "https://example.test/feed.xml", why: "用户在等" }], now);
      const judge = vi.spyOn(hob.runtime.feed, "runJudge");
      const round = vi.spyOn(hob.runtime.feed, "runRound");
      withFeed(hob, { enabled: false });
      await hob.runtime.feed.look(now);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(judge).not.toHaveBeenCalled();
      expect(round).not.toHaveBeenCalled();

      withFeed(hob, { enabled: true });
      // 第一次巡查只记基线，没有候选；每日一轮照常可以轮，但不该起判断会话
      fetchMock.mockImplementation(async () => feedResponse(rss([{ title: "旧", link: "https://example.test/a", guid: "a" }])));
      await hob.runtime.feed.look(now);
      expect(judge).not.toHaveBeenCalled();
      expect(round).toHaveBeenCalledTimes(1);
    } finally {
      hob.close();
    }
  });

  it("候选超过 3 天没判断就丢掉，文件里也只留还在 3 天内的", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const now = new Date("2026-12-10T02:00:00Z");
      const file = `${hob.home}/feed/candidates.jsonl`;
      mkdirSync(dirname(file), { recursive: true });
      const base = { assistantId: "hob", itemId: "w-1", kind: "rss", target: "https://example.test/feed.xml", why: "用户在意", title: "旧" };
      writeFileSync(file, [
        JSON.stringify({ ...base, id: "c-old", foundAt: new Date(now.getTime() - 4 * 86_400_000).toISOString() }),
        JSON.stringify({ ...base, id: "c-new", title: "新", foundAt: new Date(now.getTime() - 2 * 86_400_000).toISOString() }),
      ].join("\n") + "\n");
      expect(hob.runtime.feed.pendingCandidates(now).map((entry) => entry.id)).toEqual(["c-new"]);
    } finally {
      hob.close();
    }
  });
});

describe("发的时间", () => {
  it("所有助手合计两条动态至少隔 30 分钟；到点放行", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const now = new Date("2026-12-03T12:00:00Z");
      expect((await hob.runtime.feed.addPost("hob", "第一条", undefined, now)).ok).toBe(true);
      const early = await hob.runtime.feed.addPost("hob", "太近", undefined, new Date(now.getTime() + 29 * 60_000));
      expect(early.ok).toBe(false);
      if (!early.ok) {
        expect(early.blocked).toBe("interval");
        expect(early.reason).toContain("至少隔 30 分钟");
        expect(early.reason).toMatch(/\d{2}:\d{2} 之后/);
      }
      expect((await hob.runtime.feed.addPost("hob", "到点", undefined, new Date(now.getTime() + 30 * 60_000))).ok).toBe(true);
    } finally {
      hob.close();
    }
  });

  it("每日一轮的 post_feed 一次最多发 2 条", async () => {
    vi.useFakeTimers();
    const now = new Date("2026-12-03T12:00:00Z");
    vi.setSystemTime(now);
    const hob = makeHob({}, { memory: "off" });
    try {
      const tool = hob.runtime.feed.postFeedTool("hob", { maxPosts: 2 });
      const first = await tool.execute("c1", { text: "一" }, undefined as never, undefined as never, undefined as never) as { isError?: boolean };
      expect(first.isError).toBeUndefined();
      vi.setSystemTime(new Date(now.getTime() + 31 * 60_000));
      const second = await tool.execute("c2", { text: "二" }, undefined as never, undefined as never, undefined as never) as { isError?: boolean };
      expect(second.isError).toBeUndefined();
      vi.setSystemTime(new Date(now.getTime() + 62 * 60_000));
      const third = await tool.execute("c3", { text: "三" }, undefined as never, undefined as never, undefined as never) as { content: { text: string }[]; isError?: boolean };
      expect(third.isError).toBe(true);
      expect(third.content[0]!.text).toContain("这一轮最多发 2 条");
      expect(hob.runtime.feed.posts()).toHaveLength(2);
    } finally {
      hob.close();
    }
  });

  it("同一轮里接着发的第二条不受 30 分钟间隔限制", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-03T12:00:00Z"));
    const hob = makeHob({}, { memory: "off" });
    try {
      const tool = hob.runtime.feed.postFeedTool("hob", { maxPosts: 2 });
      const first = await tool.execute("c1", { text: "一" }, undefined as never, undefined as never, undefined as never) as { isError?: boolean };
      const second = await tool.execute("c2", { text: "二" }, undefined as never, undefined as never, undefined as never) as { isError?: boolean };
      expect(first.isError).toBeUndefined();
      expect(second.isError).toBeUndefined();
      // 另起一轮的第一条照样要隔 30 分钟
      const other = await hob.runtime.feed.postFeedTool("hob").execute("c3", { text: "三" }, undefined as never, undefined as never, undefined as never) as { isError?: boolean };
      expect(other.isError).toBe(true);
    } finally {
      hob.close();
    }
  });

  it("离上一条不到 30 分钟：这一拍不起判断，也不起每日一轮、不记成今天轮过", async () => {
    const start = new Date("2026-12-03T12:00:00Z"); // 上海 20:00
    const fetchMock = vi.fn(async () => feedResponse(rss([{ title: "旧", link: "https://example.test/a", guid: "a" }])));
    vi.stubGlobal("fetch", fetchMock);
    const hob = makeHob({}, { memory: "off" });
    try {
      await userSaid(hob, "hob", "最近在等这个项目的更新");
      hob.runtime.feed.setWatch("hob", [{ kind: "rss", target: "https://example.test/feed.xml", why: "用户说在等更新" }], start);
      await hob.runtime.feed.patrol(start);
      fetchMock.mockImplementation(async () => feedResponse(rss([
        { title: "旧", link: "https://example.test/a", guid: "a" },
        { title: "新版", link: "https://example.test/b", guid: "b" },
      ])));
      const posted = new Date(start.getTime() + 25 * 60_000);
      expect((await hob.runtime.feed.addPost("a-other", "别的助手刚发的", undefined, posted)).ok).toBe(true);
      const judge = vi.spyOn(hob.runtime.feed, "runJudge").mockResolvedValue(undefined);
      const round = vi.spyOn(hob.runtime.feed, "runRound").mockResolvedValue(undefined);

      const soon = new Date(start.getTime() + 37 * 60_000); // 巡查到期，离那一条才 12 分钟
      await hob.runtime.feed.look(soon);
      expect(judge).not.toHaveBeenCalled();
      expect(round).not.toHaveBeenCalled();
      expect(hob.runtime.feed.dueAssistants(soon).map((a) => a.id)).toContain("hob");
      expect(hob.runtime.feed.pendingCandidates(soon)).toHaveLength(1);

      const later = new Date(start.getTime() + 56 * 60_000); // 离那一条 31 分钟
      await hob.runtime.feed.look(later);
      expect(judge).toHaveBeenCalledTimes(1);
      expect(round).toHaveBeenCalledTimes(1);
    } finally {
      hob.close();
    }
  });

  it("每日一轮的会话把 post_feed 的上限带成 2", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const now = new Date("2026-12-03T12:00:00Z");
      hob.runtime.settings.setSearch(hob.runtime.settings.get().revision, [{ name: "searxng", enabled: true, baseUrl: "http://127.0.0.1:9" }]);
      const open = vi.spyOn(hob.runtime.pi, "open").mockResolvedValue({ session: { prompt: async () => undefined, dispose: () => undefined } } as never);
      const tool = vi.spyOn(hob.runtime.feed, "postFeedTool");
      await hob.runtime.feed.runRound(hob.runtime.store.assistant("hob")!, now);
      expect(open).toHaveBeenCalledTimes(1);
      expect(tool).toHaveBeenCalledWith("hob", { maxPosts: 2 });
    } finally {
      hob.close();
    }
  });
});

describe("判断会话的事实", () => {
  it("带上这一批、为什么盯它、今天别的助手的动态和最近 24 小时主动联系说过的话", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const now = new Date("2026-12-03T12:00:00Z");
      const base = hob.runtime.store.assistant("hob")!;
      const tutor: Assistant = { ...base, id: "tutor", name: "课程助手", duty: "课程安排", primary: false, pinned: false, hidden: false };
      hob.runtime.store.saveAssistant(tutor);
      await hob.runtime.feed.addPost("tutor", "另一件事的进展", undefined, new Date(now.getTime() - 90 * 60_000));
      await hob.runtime.feed.addPost("hob", "自己以前发过的一条", undefined, new Date(now.getTime() - 60 * 60_000));
      await userSaid(hob, "hob", "我在等绿道规划的公告");
      const router = fileOf(hob.runtime.store.routerLog("hob"));
      mkdirSync(dirname(router), { recursive: true });
      writeFileSync(router, [
        JSON.stringify({ type: "custom_message", customType: "hob.event", details: { proactive: true }, timestamp: new Date(now.getTime() - 2 * 60 * 60_000).toISOString() }),
        JSON.stringify({ type: "message", timestamp: new Date(now.getTime() - 2 * 60 * 60_000).toISOString(), message: { role: "assistant", content: [{ type: "text", text: "昨晚提过：绿道规划下周开始征集意见。" }] } }),
        JSON.stringify({ type: "message", timestamp: new Date(now.getTime() - 60 * 60_000).toISOString(), message: { role: "user", content: [{ type: "text", text: "知道了" }] } }),
        JSON.stringify({ type: "message", timestamp: new Date(now.getTime() - 50 * 60_000).toISOString(), message: { role: "assistant", content: [{ type: "text", text: "这句不是主动联系说的。" }] } }),
      ].join("\n") + "\n");
      const facts = hob.runtime.feed.judgeFactsText(base, [{
        id: "c-1", assistantId: "hob", itemId: "w-1", kind: "page", target: "https://example.test/notice", why: "用户说「我在等绿道规划的公告」", title: "意见征集开始了", url: "https://example.test/notice", date: "2026-12-02", summary: "征集到 12 月 20 日。", foundAt: now.toISOString(),
      }], now);
      expect(facts).toContain("意见征集开始了");
      expect(facts).toContain("[page] https://example.test/notice——用户说「我在等绿道规划的公告」");
      expect(facts).toContain("课程助手：另一件事的进展");
      expect(facts).toContain("昨晚提过：绿道规划下周开始征集意见。");
      expect(facts).not.toContain("这句不是主动联系说的。");
      expect(facts).toContain("自己以前发过的一条");
    } finally {
      hob.close();
    }
  });

  it("判断前先把现在可用的模型列表拉一遍；拉不到就不起会话", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const now = new Date("2026-12-03T12:00:00Z");
      const assistant = hob.runtime.store.assistant("hob")!;
      const get = vi.spyOn(hob.runtime.models, "get").mockResolvedValue([]);
      const open = vi.spyOn(hob.runtime.pi, "open");
      await hob.runtime.feed.runJudge(assistant, [{
        id: "c-1", assistantId: "hob", itemId: "w-1", kind: "rss", target: "https://example.test/feed.xml", why: "用户说在等", title: "新版本", foundAt: now.toISOString(),
      }], now);
      expect(get).toHaveBeenCalledTimes(1);
      expect(open).not.toHaveBeenCalled();
    } finally {
      hob.close();
    }
  });

  it("系统提示词照票里的两段原文，判断会话复用身份和职责", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const assistant = hob.runtime.store.assistant("hob")!;
      const daily = hob.runtime.feed.systemPrompt(assistant);
      expect(daily).toContain("除了发动态，你还要维护一份关注清单。");
      expect(daily).toContain("你是「Hob」，职责：主助手。");
      const judge = hob.runtime.feed.judgeSystemPrompt(assistant);
      expect(judge).toContain("这一轮不是在对话，用户不在。你替用户盯着几件他在意的事");
      expect(judge).toContain("你是「Hob」，职责：主助手。");
      expect(judge).not.toContain("除了发动态，你还要维护一份关注清单。");
    } finally {
      hob.close();
    }
  });
});

describe("搜索预算", () => {
  // 测试环境的时区是上海，安静时段 22:00–08:00：一天醒着 14 小时，56 个 15 分钟格子
  function searchHob(budget: number) {
    const hob = makeHob({}, { memory: "off" });
    withFeed(hob, { searchBudget: budget } as never);
    hob.runtime.settings.setSearch(hob.runtime.settings.get().revision, [{ name: "tavily", enabled: true }]);
    const search = vi.spyOn(WebSearch.prototype, "search").mockImplementation(async (query: string) => ({ results: [{ title: query, url: `https://example.test/${encodeURIComponent(query)}/${Date.now()}`, snippet: "", sources: [] }], errors: [], providers: ["tavily"] }) as never);
    return { hob, search };
  }

  it("按醒着的时段平均摊开：早上只放一点，傍晚放到大半，到深夜正好用完不超", () => {
    const { hob } = searchHob(30);
    try {
      expect(hob.runtime.feed.searchAllowance(new Date("2026-12-03T23:00:00Z"))).toBe(0); // 07:00 安静时段
      expect(hob.runtime.feed.searchAllowance(new Date("2026-12-04T00:07:00Z"))).toBe(0); // 08:07 第一格，30/56 不到 1
      expect(hob.runtime.feed.searchAllowance(new Date("2026-12-04T07:07:00Z"))).toBe(15); // 15:07，过了一半
      expect(hob.runtime.feed.searchAllowance(new Date("2026-12-04T13:52:00Z"))).toBe(30); // 21:52，最后一格
    } finally {
      hob.close();
    }
  });

  it("一天搜的次数不超过预算；最久没查的先查，几个搜索词轮流", async () => {
    const { hob, search } = searchHob(10);
    try {
      const start = new Date("2026-12-04T00:07:00Z"); // 08:07
      hob.runtime.feed.setWatch("hob", [
        { kind: "search", target: "甲", why: "一" },
        { kind: "search", target: "乙", why: "二" },
        { kind: "search", target: "丙", why: "三" },
      ], start);
      for (let beat = 0; beat < 56; beat += 1) await hob.runtime.feed.patrol(new Date(start.getTime() + beat * 15 * 60_000));
      expect(search).toHaveBeenCalledTimes(10);
      expect(hob.runtime.feed.searchesToday(new Date(start.getTime() + 55 * 15 * 60_000))).toBe(10);
      const counts = new Map<string, number>();
      for (const call of search.mock.calls) counts.set(String(call[0]), (counts.get(String(call[0])) ?? 0) + 1);
      // 10 次分给 3 个词：每个 3 或 4 次
      expect([...counts.values()].sort()).toEqual([3, 3, 4]);
      // 夜里不搜
      await hob.runtime.feed.patrol(new Date("2026-12-04T15:07:00Z"));
      expect(search).toHaveBeenCalledTimes(10);
    } finally {
      hob.close();
    }
  });

  it("预算多、搜索词少时，同一个词也至少隔一小时", async () => {
    const { hob, search } = searchHob(120);
    try {
      const start = new Date("2026-12-04T04:07:00Z"); // 12:07，已经攒了一大截预算
      hob.runtime.feed.setWatch("hob", [{ kind: "search", target: "甲", why: "一" }], start);
      await hob.runtime.feed.patrol(start);
      await hob.runtime.feed.patrol(new Date(start.getTime() + 15 * 60_000));
      await hob.runtime.feed.patrol(new Date(start.getTime() + 45 * 60_000));
      expect(search).toHaveBeenCalledTimes(1);
      await hob.runtime.feed.patrol(new Date(start.getTime() + 60 * 60_000));
      expect(search).toHaveBeenCalledTimes(2);
    } finally {
      hob.close();
    }
  });
});

describe("关注项巡查失败原因", () => {
  it("本地未监听端口、马上断开的连接和 404 都记下具体原因和 failedAt，不是 fetch failed", async () => {
    const probe = createNetServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const addr = probe.address();
    const closedPort = typeof addr === "object" && addr ? addr.port : 0;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const dropServer = createNetServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => dropServer.listen(0, "127.0.0.1", resolve));
    const dropAddr = dropServer.address();
    const dropPort = typeof dropAddr === "object" && dropAddr ? dropAddr.port : 0;

    const notFoundServer = createServer((_req, res) => {
      res.statusCode = 404;
      res.end("missing");
    });
    await new Promise<void>((resolve) => notFoundServer.listen(0, "127.0.0.1", resolve));
    const nfAddr = notFoundServer.address();
    const nfPort = typeof nfAddr === "object" && nfAddr ? nfAddr.port : 0;

    const hob = makeHob({}, { memory: "off" });
    try {
      const now = new Date("2026-12-03T12:00:00Z");
      hob.runtime.feed.setWatch("hob", [
        { kind: "rss", target: `http://127.0.0.1:${closedPort}/feed.xml`, why: "未监听端口" },
        { kind: "page", target: `http://127.0.0.1:${dropPort}/notice`, why: "立即断开连接" },
        { kind: "rss", target: `http://127.0.0.1:${nfPort}/feed.xml`, why: "页面已删" },
      ], now);
      await hob.runtime.feed.patrol(now);

      const view = hob.runtime.feed.watchView();
      const items = view.groups[0]!.items;
      expect(items[0]!.error).not.toBe("fetch failed");
      expect(items[0]!.error).toContain("ECONNREFUSED");
      expect(items[0]!.failedAt).toBe(now.toISOString());

      expect(items[1]!.error).not.toBe("fetch failed");
      expect(items[1]!.error).toMatch(/UND_ERR_SOCKET|ECONNRESET|other side closed/i);
      expect(items[1]!.failedAt).toBe(now.toISOString());

      expect(items[2]!.error).toContain("404");
      expect(items[2]!.failedAt).toBe(now.toISOString());
    } finally {
      hob.close();
      await new Promise<void>((resolve) => dropServer.close(() => resolve()));
      await new Promise<void>((resolve) => notFoundServer.close(() => resolve()));
    }
  });
});

describe("取消关注与防加回", () => {
  it("删除接口删掉一项，撤销放回原位且巡查状态不丢；不存在时返回 404", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => feedResponse(rss([{ title: "1.0 发布", link: "https://example.test/1", guid: "v1" }]))));
    const hob = makeHob({}, { memory: "off" });
    try {
      const start = new Date("2026-12-03T12:00:00Z");
      hob.runtime.feed.setWatch("hob", [
        { kind: "rss", target: "https://example.test/a.xml", why: "第一项" },
        { kind: "rss", target: "https://example.test/b.xml", why: "第二项" },
        { kind: "rss", target: "https://example.test/c.xml", why: "第三项" },
      ], start);
      await hob.runtime.feed.patrol(start);
      const beforeSecond = hob.runtime.feed.watchItems("hob")[1]!;
      expect(beforeSecond.seen).toEqual(["v1"]);
      expect(beforeSecond.checkedAt).toBe(start.toISOString());

      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;

      const delMissing = await app.request("/api/feed/watch/hob/w-missing", { method: "DELETE", headers: { cookie } });
      expect(delMissing.status).toBe(404);

      const delRes = await app.request(`/api/feed/watch/hob/${beforeSecond.id}`, { method: "DELETE", headers: { cookie } });
      expect(delRes.status).toBe(200);
      const afterDel = await delRes.json() as { groups: { assistantId: string; items: { id: string; target: string }[] }[] };
      expect(afterDel.groups[0]!.items.map((item) => item.target)).toEqual([
        "https://example.test/a.xml",
        "https://example.test/c.xml",
      ]);

      const restoreRes = await app.request(`/api/feed/watch/hob/${beforeSecond.id}/restore`, { method: "POST", headers: { cookie } });
      expect(restoreRes.status).toBe(200);
      const afterRestore = await restoreRes.json() as { groups: { assistantId: string; items: { id: string; target: string }[] }[] };
      expect(afterRestore.groups[0]!.items.map((item) => item.target)).toEqual([
        "https://example.test/a.xml",
        "https://example.test/b.xml",
        "https://example.test/c.xml",
      ]);
      const restoredState = hob.runtime.feed.watchItems("hob")[1]!;
      expect(restoredState.id).toBe(beforeSecond.id);
      expect(restoredState.checkedAt).toBe(beforeSecond.checkedAt);
      expect(restoredState.seen).toEqual(["v1"]);
      expect(hob.runtime.feed.dismissedWatchTargets("hob")).toEqual([]);
    } finally {
      hob.close();
    }
  });

  it("用户取消过的目标 set_watch 再加时拒绝，带上 restore 参数时放行，且按助手隔离", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const base = hob.runtime.store.assistant("hob")!;
      hob.runtime.store.saveAssistant({ ...base, id: "dev", name: "开发助手", duty: "代码", primary: false, pinned: false, hidden: false });

      const t1 = new Date("2026-12-03T12:00:00Z"); // 20:00 Asia/Shanghai
      hob.runtime.feed.setWatch("hob", [
        { kind: "github", target: "acme/tool", why: "用户之前提过" },
        { kind: "search", target: "绿道 进度", why: "用户在等规划" },
      ], t1);
      const firstId = hob.runtime.feed.watchItems("hob")[0]!.id;
      const t2 = new Date("2026-12-04T02:00:00Z"); // 2026-12-04 Asia/Shanghai
      expect(hob.runtime.feed.removeWatchItem("hob", firstId, t2)).toBeDefined();

      // 另一个助手不受影响
      const otherAssistant = hob.runtime.feed.setWatch("dev", [
        { kind: "github", target: "acme/tool", why: "开发助手自己需要盯" },
      ], t2);
      expect(otherAssistant.ok).toBe(true);

      // set_watch 工具不带 restore 时拒绝
      const tool = hob.runtime.feed.setWatchTool("hob");
      const rejected = await tool.execute("w1", {
        items: [
          { kind: "search", target: "绿道 进度", why: "用户在等规划" },
          { kind: "github", target: "ACME/TOOL", why: "重新加回" },
        ],
      }, undefined as never, undefined as never, undefined as never) as { content: { text: string }[]; isError?: boolean };
      expect(rejected.isError).toBe(true);
      expect(rejected.content[0]!.text).toContain("用户在正在关注页取消过它（2026-12-04）");
      expect(hob.runtime.feed.watchItems("hob").map((item) => item.target)).toEqual(["绿道 进度"]);

      // 带上 restore 参数时放行并清掉已取消记录
      const allowed = await tool.execute("w2", {
        items: [
          { kind: "search", target: "绿道 进度", why: "用户在等规划" },
          { kind: "github", target: "acme/tool", why: "用户在对话里明确说重新关注" },
        ],
        restore: ["acme/tool"],
      }, undefined as never, undefined as never, undefined as never) as { content: { text: string }[]; isError?: boolean };
      expect(allowed.isError).toBeUndefined();
      expect(hob.runtime.feed.watchItems("hob").map((item) => item.target)).toEqual(["绿道 进度", "acme/tool"]);
      expect(hob.runtime.feed.dismissedWatchTargets("hob")).toEqual([]);
    } finally {
      hob.close();
    }
  });

  it("每日一轮清单事实里列出用户取消过的目标", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const assistant = hob.runtime.store.assistant("hob")!;
      const t1 = new Date("2026-12-05T04:00:00Z");
      hob.runtime.feed.setWatch("hob", [{ kind: "github", target: "acme/self-repo", why: "用户自己的项目" }], t1);
      const id = hob.runtime.feed.watchItems("hob")[0]!.id;
      hob.runtime.feed.removeWatchItem("hob", id, t1);

      const facts = hob.runtime.feed.factsText(assistant, new Date("2026-12-06T04:00:00Z"));
      expect(facts).toContain("取消过关注");
      expect(facts).toContain("[github] acme/self-repo");
      expect(facts).toContain("2026-12-05");
    } finally {
      hob.close();
    }
  });
});
