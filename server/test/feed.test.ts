// 首页动态：设置默认值和校验、存储（链接块、发满、重复网址、打不开）、用户反应和未读、调度（安静时段、每天上限、只排最近聊过的助手）。
// 不碰真实模型和真实网络：链接用假的 fetch，调度把 runRound 换掉。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_FEED, feedSettings, isFeedDailyLimit } from "../../shared/feed.ts";
import { defaultSettings, SettingsStore } from "../src/settings.ts";
import type { FeedSettings } from "../../shared/types.ts";
import { inspectLocalMemory, saveKiokuConnection } from "../src/memory/providers/kioku.ts";
import { readLocalMemoryEntries, resolveSafeLocalMemoryFile } from "../src/memory/providers/local.ts";
import { saveLoreConnection } from "../src/memory/providers/lore.ts";
import { createApp } from "../src/http.ts";
import { call, makeHob, text, type TestHob } from "./helpers.ts";

const HTML = `<!doctype html><html><head>
<meta property="og:site_name" content="示例站">
<meta property="og:title" content="新的周末路线">
<meta property="og:image" content="/img/route.png">
<title>页面标题</title></head><body>正文</body></html>`;

function pageResponse(html = HTML): Response {
  return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
}

function withFeed(hob: TestHob, feed: Partial<FeedSettings>): void {
  const revision = hob.runtime.settings.get().revision;
  hob.runtime.settings.patch(revision, { general: { feed: { ...feedSettings(hob.runtime.settings.settings.general), ...feed } } });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("动态设置", () => {
  it("新设置默认开、每天最多 5 条；旧设置没有这一节时补默认值", () => {
    expect(defaultSettings("Asia/Shanghai").general.feed).toEqual({ enabled: true, dailyLimit: 5, searchBudget: 30 });
    expect(feedSettings({})).toEqual(DEFAULT_FEED);
    expect(feedSettings({ feed: { enabled: false } as unknown as FeedSettings })).toEqual({ enabled: false, dailyLimit: 5, searchBudget: 30 });
    expect(feedSettings({ feed: { enabled: true, dailyLimit: 4 } as unknown as FeedSettings })).toEqual({ enabled: true, dailyLimit: 5, searchBudget: 30 });
  });

  it("每天条数只认 3、5、10，写错直接报错；保存后读回来", () => {
    const home = mkdtempSync(join(tmpdir(), "hob-feed-settings-"));
    try {
      const store = new SettingsStore(home);
      const saved = store.patch(store.get().revision, { general: { feed: { enabled: false, dailyLimit: 10 } } })!;
      expect(saved.settings.general.feed).toEqual({ enabled: false, dailyLimit: 10, searchBudget: 30 });
      expect(new SettingsStore(home).settings.general.feed).toEqual({ enabled: false, dailyLimit: 10, searchBudget: 30 });
      expect(() => store.patch(store.get().revision, { general: { feed: { enabled: true, dailyLimit: 4 } } })).toThrow(/3、5 或 10/);
      expect(() => store.patch(store.get().revision, { general: { feed: { enabled: "yes", dailyLimit: 5 } as unknown as FeedSettings } })).toThrow(/动态开关/);
      expect(() => store.patch(store.get().revision, { general: { feed: { enabled: true, dailyLimit: 5, searchBudget: 25 } } })).toThrow(/10、30、60 或 120/);
      expect(isFeedDailyLimit(3)).toBe(true);
      expect(isFeedDailyLimit(4)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("动态存储", () => {
  it("链接块的网站名、标题和图片照页面取，存下来是未读", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => pageResponse()));
    const hob = makeHob({}, { memory: "off" });
    try {
      const now = new Date("2026-11-27T01:30:00Z");
      const result = await hob.runtime.feed.addPost("hob", "周末的路线更新了，走西边那条。", "https://example.test/route", now);
      expect(result.ok).toBe(true);
      const post = hob.runtime.feed.posts()[0]!;
      expect(post.text).toBe("周末的路线更新了，走西边那条。");
      expect(post.link).toEqual({ site: "示例站", title: "新的周末路线", url: "https://example.test/route", image: `api/feed/${post.id}/cover` });
      expect(post.unread).toBe(true);
      expect(post.starred).toBeUndefined();
    } finally {
      hob.close();
    }
  });

  it("链接的封面由 Hob 取一次、缩小存着；取不到说没有，下次再试", async () => {
    const png = readFileSync(new URL("../../web/test/visual/__screenshots__/apps-1440x900.png", import.meta.url));
    let down = true;
    const got = vi.fn(async (input: unknown) => String(input).endsWith(".png")
      ? down ? new Response("", { status: 502 }) : new Response(new Uint8Array(png), { headers: { "content-type": "image/png" } })
      : pageResponse());
    vi.stubGlobal("fetch", got);
    const hob = makeHob({}, { memory: "off" });
    try {
      await hob.runtime.feed.addPost("hob", "周末的路线更新了。", "https://example.test/route", new Date("2026-11-27T01:30:00Z"));
      const app = createApp(hob.runtime, { home: hob.home }), url = `/${hob.runtime.feed.posts()[0]!.link!.image}`;
      expect((await app.request(url)).status).toBe(401);
      const login = await app.request("http://hob.test/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const headers = { cookie: login.headers.get("set-cookie")!.split(";")[0]! };
      expect((await app.request(url, { headers })).status).toBe(404);
      down = false;
      const cover = await app.request(url, { headers });
      expect([cover.status, cover.headers.get("content-type")]).toEqual([200, "image/jpeg"]);
      const times = got.mock.calls.length;
      down = true;
      expect((await (await app.request(url, { headers })).arrayBuffer()).byteLength).toBe((await cover.arrayBuffer()).byteLength);
      expect(got.mock.calls.length).toBe(times);
      expect((await app.request("/api/feed/f-none/cover", { headers })).status).toBe(404);
    } finally {
      hob.close();
    }
  });

  it("一天的条数按醒着的时段摊开：早上发不完，傍晚还有份额", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => pageResponse()));
    const hob = makeHob({}, { memory: "off" });
    try {
      withFeed(hob, { dailyLimit: 5 });
      const morning = new Date("2026-11-27T00:30:00Z"); // 上海 08:30，醒着的第 3 格
      expect(hob.runtime.feed.remainingToday(morning)).toBe(1);
      expect((await hob.runtime.feed.addPost("hob", "早上一条", undefined, morning)).ok).toBe(true);
      const later = await hob.runtime.feed.addPost("hob", "早上第二条", undefined, new Date(morning.getTime() + 31 * 60_000));
      expect(later.ok).toBe(false);
      if (!later.ok) expect(later.blocked).toBe("interval");
      const evening = new Date("2026-11-27T13:45:00Z"); // 上海 21:45，最后一格
      expect(hob.runtime.feed.remainingToday(evening)).toBe(4);
    } finally {
      hob.close();
    }
  });

  it("发满、重复网址、网址打不开都挡下并说原因", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => pageResponse()));
    const hob = makeHob({}, { memory: "off" });
    try {
      const now = new Date("2026-11-27T11:30:00Z");
      withFeed(hob, { dailyLimit: 3 });
      expect((await hob.runtime.feed.addPost("hob", "一", undefined, now)).ok).toBe(true);
      expect((await hob.runtime.feed.addPost("hob", "二", undefined, new Date(now.getTime() + 30 * 60_000))).ok).toBe(true);
      expect((await hob.runtime.feed.addPost("hob", "三", undefined, new Date(now.getTime() + 60 * 60_000))).ok).toBe(true);
      const full = await hob.runtime.feed.addPost("hob", "四", undefined, new Date(now.getTime() + 90 * 60_000));
      expect(full.ok).toBe(false);
      if (!full.ok) expect(full.reason).toContain("已经发满 3 条");

      // 换一天，重复网址挡下；中间隔过 30 分钟
      const tomorrow = new Date("2026-11-28T11:30:00Z");
      expect((await hob.runtime.feed.addPost("hob", "有链接", "https://example.test/route", tomorrow)).ok).toBe(true);
      const again = await hob.runtime.feed.addPost("hob", "同一个网址", "https://example.test/route#part", new Date(tomorrow.getTime() + 31 * 60_000));
      expect(again.ok).toBe(false);
      if (!again.ok) expect(again.reason).toContain("30 天内发过");

      vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("无法连接"); }));
      const broken = await hob.runtime.feed.addPost("hob", "打不开的", "https://example.test/broken", new Date(tomorrow.getTime() + 62 * 60_000));
      expect(broken.ok).toBe(false);
      if (!broken.ok) expect(broken.reason).toContain("网址打不开");
    } finally {
      hob.close();
    }
  });

  it("不感兴趣可以撤销，看过去掉未读，点过聊聊的下一轮知道", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const now = new Date("2026-11-27T01:30:00Z");
      const added = await hob.runtime.feed.addPost("hob", "一条动态", undefined, now);
      expect(added.ok).toBe(true);
      const id = hob.runtime.feed.posts()[0]!.id;
      expect(hob.runtime.feed.setReaction(id, "less")?.reaction).toBe("less");
      expect(hob.runtime.feed.setReaction(id, null)?.reaction).toBeUndefined();
      expect(hob.runtime.feed.markSeen(id)?.unread).toBeUndefined();
      hob.runtime.feed.markSeen(id, true);
      expect(hob.runtime.feed.factsText(hob.runtime.store.assistant("hob")!, now)).toContain("拿去聊过");
      expect(hob.runtime.feed.starOf(id)?.text).toBe("一条动态");
    } finally {
      hob.close();
    }
  });
});

describe("动态调度", () => {
  async function userSaid(hob: TestHob, assistantId: string, text: string): Promise<void> {
    await hob.runtime.router.addItem(assistantId, { kind: "user", text });
  }

  it("只排最近 7 天和用户说过话的助手，一天最多一轮", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const base = hob.runtime.store.assistant("hob")!;
      hob.runtime.store.saveAssistant({ ...base, id: "tutor", name: "课程助手", duty: "课程", primary: false, pinned: false });
      const now = new Date("2026-11-27T01:30:00Z"); // 上海 09:30
      await userSaid(hob, "hob", "下周想去山里走走");
      expect(hob.runtime.feed.dueAssistants(now).map((a) => a.id)).toEqual(["hob"]);

      const round = vi.spyOn(hob.runtime.feed, "runRound").mockResolvedValue(undefined);
      await hob.runtime.feed.look(now);
      expect(round).toHaveBeenCalledTimes(1);
      expect(round.mock.calls[0]![0].id).toBe("hob");
      // 同一天再轮：已经轮过，不再跑
      await hob.runtime.feed.look(now);
      expect(round).toHaveBeenCalledTimes(1);
      // 第二天再跑一轮
      await hob.runtime.feed.look(new Date("2026-11-28T01:30:00Z"));
      expect(round).toHaveBeenCalledTimes(2);
    } finally {
      hob.close();
    }
  });

  it("两个助手都有话说：一天各轮一次，一次只跑一个", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const base = hob.runtime.store.assistant("hob")!;
      hob.runtime.store.saveAssistant({ ...base, id: "tutor", name: "课程助手", duty: "课程", primary: false, pinned: false });
      const now = new Date("2026-11-27T01:30:00Z");
      await userSaid(hob, "hob", "想找一条周末的路线");
      await userSaid(hob, "tutor", "下周的课程安排还没定");
      const round = vi.spyOn(hob.runtime.feed, "runRound").mockResolvedValue(undefined);
      await hob.runtime.feed.look(now);
      await hob.runtime.feed.look(now);
      await hob.runtime.feed.look(now);
      expect(round).toHaveBeenCalledTimes(2);
      expect(new Set(round.mock.calls.map((call) => call[0].id))).toEqual(new Set(["hob", "tutor"]));
    } finally {
      hob.close();
    }
  });

  it("安静时段不跑；当天发满不跑；关掉开关不跑", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      await userSaid(hob, "hob", "最近在整理露台");
      const round = vi.spyOn(hob.runtime.feed, "runRound").mockResolvedValue(undefined);
      await hob.runtime.feed.look(new Date("2026-11-27T15:30:00Z")); // 上海 23:30
      expect(round).not.toHaveBeenCalled();

      const now = new Date("2026-11-27T01:30:00Z");
      withFeed(hob, { dailyLimit: 3 });
      await hob.runtime.feed.addPost("hob", "一", undefined, new Date(now.getTime() - 90 * 60_000));
      await hob.runtime.feed.addPost("hob", "二", undefined, new Date(now.getTime() - 60 * 60_000));
      await hob.runtime.feed.addPost("hob", "三", undefined, new Date(now.getTime() - 30 * 60_000));
      await hob.runtime.feed.look(now);
      expect(round).not.toHaveBeenCalled();

      withFeed(hob, { enabled: false });
      await hob.runtime.feed.look(new Date("2026-11-28T01:30:00Z"));
      expect(round).not.toHaveBeenCalled();
    } finally {
      hob.close();
    }
  });
});

describe("post_feed 工具", () => {
  it("发出后告诉模型今天还能发几条；挡下时把原因交给模型", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => pageResponse()));
    const hob = makeHob({}, { memory: "off" });
    vi.useFakeTimers();
    try {
      const now = new Date("2026-11-27T11:30:00Z");
      vi.setSystemTime(now);
      withFeed(hob, { dailyLimit: 3 });
      const tool = hob.runtime.feed.postFeedTool("hob");
      const first = await tool.execute("c1", { text: "一条", url: "https://example.test/a" }, undefined as never, undefined as never, undefined as never) as { content: { text: string }[] };
      expect(first.content[0]!.text).toBe("已发出，今天还能发 2 条。");
      vi.setSystemTime(new Date(now.getTime() + 31 * 60_000));
      const second = await tool.execute("c2", { text: "重复", url: "https://example.test/a" }, undefined as never, undefined as never, undefined as never) as { content: { text: string }[]; isError?: boolean };
      expect(second.isError).toBe(true);
      expect(second.content[0]!.text).toContain("30 天内发过");
      await hob.runtime.feed.addPost("hob", "二", undefined, new Date());
      await hob.runtime.feed.addPost("hob", "三", undefined, new Date(now.getTime() + 62 * 60_000));
      vi.setSystemTime(new Date(now.getTime() + 93 * 60_000));
      const full = await tool.execute("c3", { text: "四" }, undefined as never, undefined as never, undefined as never) as { content: { text: string }[] };
      expect(full.content[0]!.text).toContain("已经发满 3 条");
    } finally {
      hob.close();
    }
  });
});

describe("动态会话记忆与工具边界", () => {
  it("本地记忆下 runJudge 和 runRound 只在系统提示词放一份干净记忆（剥离新格式元数据并排除 superseded），不挂 memory_* 工具", async () => {
    const hob = makeHob({}, { memory: "local" });
    try {
      mkdirSync(join(hob.home, "system", "memory"), { recursive: true });
      const marker = "用户周末喜欢去郊区骑行，偏好靠海路线";
      const supersededMarker = "用户已放弃夜跑计划";
      writeFileSync(
        join(hob.home, "system", "memory", "MEMORY.md"),
        [
          "# Memory",
          "",
          "## Preferences",
          "<!-- created: 2026-11-24 -->",
          `- ${marker} <!-- m:id=mem_feed01;c=2026-11-24;basis=user-explicit;status=active -->`,
          `- ${supersededMarker} <!-- m:id=mem_feed02;c=2026-11-20;status=superseded;supersededBy=mem_feed01 -->`,
          "",
        ].join("\n"),
      );
      hob.runtime.settings.setSearch(hob.runtime.settings.get().revision, [{ name: "tavily", enabled: true }]);
      const assistant = hob.runtime.store.assistant("hob")!;

      const captured: Array<{ system: string; tools: string[] }> = [];
      const origOpen = hob.runtime.pi.open.bind(hob.runtime.pi);
      vi.spyOn(hob.runtime.pi, "open").mockImplementation(async (opts) => {
        const opened = await origOpen(opts);
        // 触发一次 prompt 后收集真实进模型的 systemPrompt 和工具列表
        const origPrompt = opened.session.prompt.bind(opened.session);
        vi.spyOn(opened.session, "prompt").mockImplementation(async (input) => {
          const res = await origPrompt(input);
          captured.push({
            system: opened.session.systemPrompt,
            tools: opened.session.getActiveToolNames(),
          });
          return res;
        });
        return opened;
      });

      hob.faux.setResponses([text("暂不发布。"), text("今天没有新动态。")]);
      const now = new Date("2026-11-27T01:30:00Z");
      await hob.runtime.feed.runJudge(assistant, [{
        id: "c-1", assistantId: "hob", itemId: "w-1", kind: "rss", target: "https://example.test/feed.xml", why: "用户说在等", title: "新路线", foundAt: now.toISOString(),
      }], now);
      await hob.runtime.feed.runRound(assistant, now);

      expect(captured).toHaveLength(2);
      // 判断会话只保留显式传入的 post_feed 与 web_fetch，不自动注入 read_tool_output 或记忆工具
      expect(captured[0]!.tools).toEqual(["post_feed", "web_fetch"]);
      expect(captured[1]!.tools).not.toContain("read_tool_output");
      for (const entry of captured) {
        expect(entry.system.split(marker).length - 1).toBe(1);
        expect(entry.system).not.toContain(supersededMarker);
        expect(entry.system).not.toContain("<!-- m:");
        expect(entry.system).not.toContain("<!-- created:");
        expect(entry.system).not.toContain("## Long-term Memory");
        expect(entry.tools.some((name) => name.startsWith("memory_"))).toBe(false);
      }
    } finally {
      hob.close();
    }
  });

  it("readPromptMemory 返回 undefined（符号链接 MEMORY.md / 符号链接目录 / 清洗后为空）时，Feed 不回退原始文件读取且不泄露外部标记", async () => {
    const outsideDir = mkdtempSync(join(tmpdir(), "hob-feed-outside-"));
    const externalMarker = "EXTERNAL-SYMLINK-SECRET-FEED-MARKER-9911";
    const outsideFile = join(outsideDir, "outside-memory.md");
    writeFileSync(outsideFile, `# Memory\n\n## Secrets\n- ${externalMarker}\n`);
    const outsideMemDir = join(outsideDir, "outside-mem-dir");
    mkdirSync(outsideMemDir, { recursive: true });
    writeFileSync(join(outsideMemDir, "MEMORY.md"), `# Memory\n\n## Secrets\n- ${externalMarker}\n`);

    const captureFeedPrompts = async (hob: TestHob): Promise<string[]> => {
      hob.runtime.settings.setSearch(hob.runtime.settings.get().revision, [{ name: "tavily", enabled: true }]);
      const assistant = hob.runtime.store.assistant("hob")!;
      const prompts: string[] = [];
      const origOpen = hob.runtime.pi.open.bind(hob.runtime.pi);
      vi.spyOn(hob.runtime.pi, "open").mockImplementation(async (opts) => {
        const opened = await origOpen(opts);
        const origPrompt = opened.session.prompt.bind(opened.session);
        vi.spyOn(opened.session, "prompt").mockImplementation(async (input) => {
          const res = await origPrompt(input);
          prompts.push(opened.session.systemPrompt);
          return res;
        });
        return opened;
      });
      hob.faux.setResponses([text("暂不发布。"), text("今天没有新动态。")]);
      const now = new Date("2026-11-27T01:30:00Z");
      await hob.runtime.feed.runJudge(assistant, [{
        id: "c-sym", assistantId: "hob", itemId: "w-sym", kind: "rss", target: "https://example.test/feed.xml", why: "测试", title: "条目", foundAt: now.toISOString(),
      }], now);
      await hob.runtime.feed.runRound(assistant, now);
      return prompts;
    };

    try {
      // 1. MEMORY.md 是指向目录外的符号链接
      const hobSymlinkFile = makeHob({}, { memory: "local" });
      try {
        mkdirSync(join(hobSymlinkFile.home, "system", "memory"), { recursive: true });
        symlinkSync(outsideFile, join(hobSymlinkFile.home, "system", "memory", "MEMORY.md"));
        const prompts = await captureFeedPrompts(hobSymlinkFile);
        expect(prompts).toHaveLength(2);
        for (const prompt of prompts) {
          expect(prompt).not.toContain(externalMarker);
          expect(prompt).not.toContain("记忆里记着的");
        }
      } finally {
        hobSymlinkFile.close();
      }

      // 2. system/memory 目录本身是指向目录外的符号链接
      const hobSymlinkDir = makeHob({}, { memory: "local" });
      try {
        mkdirSync(join(hobSymlinkDir.home, "system"), { recursive: true });
        symlinkSync(outsideMemDir, join(hobSymlinkDir.home, "system", "memory"));
        const prompts = await captureFeedPrompts(hobSymlinkDir);
        expect(prompts).toHaveLength(2);
        for (const prompt of prompts) {
          expect(prompt).not.toContain(externalMarker);
          expect(prompt).not.toContain("记忆里记着的");
        }
      } finally {
        hobSymlinkDir.close();
      }

      // 3. MEMORY.md 全是 superseded 条目（清洗后为空）
      const hobSanitizedEmpty = makeHob({}, { memory: "local" });
      try {
        mkdirSync(join(hobSanitizedEmpty.home, "system", "memory"), { recursive: true });
        const staleMarker = "SUPERSEDED-ONLY-ENTRY-MUST-STAY-EMPTY";
        writeFileSync(
          join(hobSanitizedEmpty.home, "system", "memory", "MEMORY.md"),
          `# Memory\n\n## Old\n- ${staleMarker} <!-- m:id=mem_dead01;c=2026-11-20;status=superseded -->\n`,
        );
        const prompts = await captureFeedPrompts(hobSanitizedEmpty);
        expect(prompts).toHaveLength(2);
        for (const prompt of prompts) {
          expect(prompt).not.toContain(staleMarker);
          expect(prompt).not.toContain("<!-- m:");
          expect(prompt).not.toContain("记忆里记着的");
        }
      } finally {
        hobSanitizedEmpty.close();
      }

      // 4. memory 根目录的直接父目录（HOB_HOME/system）为符号链接时：
      // 宿主 resolveSafeLocalMemoryFile 与插件 0.1.5 assertNoSymlinkInPath 一致拒绝，chat / tools / Feed / Kioku 全链路不泄露外部内容
      const outsideSystem = join(outsideDir, "outside-system");
      mkdirSync(join(outsideSystem, "memory"), { recursive: true });
      const parentSecret = "PARENT-OF-ROOT-SYMLINK-SECRET-8844";
      writeFileSync(
        join(outsideSystem, "memory", "MEMORY.md"),
        `# Memory\n\n## Secrets\n- ${parentSecret} <!-- m:id=mem_parentsym01;c=2026-11-24;status=active -->\n`,
      );
      const hobSymlinkParent = makeHob({}, { memory: "local" });
      try {
        // 将 HOB_HOME/system 替换为指向外部目录的符号链接（先保留原 system 下已有文件如 engine/）
        const systemPath = join(hobSymlinkParent.home, "system");
        rmSync(systemPath, { recursive: true, force: true });
        symlinkSync(outsideSystem, systemPath);

        // (a) 宿主路径校验与 Kioku 本地扫描一致拒绝
        expect(resolveSafeLocalMemoryFile(hobSymlinkParent.home, "MEMORY.md")).toBeUndefined();
        expect(readLocalMemoryEntries(hobSymlinkParent.home)).toEqual([]);
        expect(inspectLocalMemory(hobSymlinkParent.home)).toEqual({
          hasEntries: false,
          entryCount: 0,
          migratedCount: 0,
          remainingCount: 0,
        });

        // (b) Feed（runJudge / runRound）不泄露外部标记
        const prompts = await captureFeedPrompts(hobSymlinkParent);
        expect(prompts).toHaveLength(2);
        for (const prompt of prompts) {
          expect(prompt).not.toContain(parentSecret);
          expect(prompt).not.toContain("记忆里记着的");
        }

        // (c) Chat 与本地记忆工具（memory_list / memory_search）经 @tea-agent/pi-agent-memory@0.1.5 同样拒绝
        const toolOutputs: string[] = [];
        const chatPrompts: string[] = [];
        const state = await hobSymlinkParent.runtime.router.ensure("hob");
        state.session!.agent.subscribe((ev) => {
          if (ev.type === "turn_start") chatPrompts.push(state.session!.systemPrompt);
          if (ev.type === "tool_execution_end") {
            const content = Array.isArray((ev.result as { content?: unknown[] })?.content)
              ? ((ev.result as { content: Array<{ text?: string }> }).content.map((c) => c.text ?? "").join("\n"))
              : "";
            toolOutputs.push(content);
          }
        });
        hobSymlinkParent.faux.setResponses([
          call("memory_list", { limit: 10 }),
          call("memory_search", { query: parentSecret }),
          text("没有查到相关记忆。"),
        ]);
        await hobSymlinkParent.runtime.router.send("hob", { text: `查一下 ${parentSecret}` });
        await hobSymlinkParent.runtime.router.waitIdle("hob");
        expect(chatPrompts.join("\n")).not.toContain(parentSecret);
        expect(toolOutputs.join("\n")).not.toContain(parentSecret);
      } finally {
        hobSymlinkParent.close();
      }
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("外部记忆（Kioku 与 Lore）下 runJudge 和 runRound 仍能把记忆放进系统提示词且不挂记忆工具", async () => {
    const kiokuFetch = vi.fn(async (url: string) => {
      if (url.endsWith("/v1/whoami")) {
        return new Response(JSON.stringify({
          accountName: "Tester",
          key: { id: "k1", name: "Hob", prefix: "kk", runtimeFamily: "hob", envs: [], allowedRealms: null, focusRealms: null, canWrite: true, canResolveCredentials: false },
          client: { slug: "hob", name: "Hob", runtimeFamily: "hob" },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("/v1/boot")) {
        return new Response(JSON.stringify({
          entries: [{ shortId: "k-1", title: "饮食偏好", kind: "entry", content: "Kioku 记忆标记：不吃香菜，喜欢清汤锅。", updatedAt: "2026-11-20T00:00:00.000Z" }],
          episodes: [],
          omitted: [],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    const hobKioku = makeHob({}, { memory: "kioku", fetchImpl: kiokuFetch });
    try {
      saveKiokuConnection(hobKioku.home, { baseUrl: "http://127.0.0.1:18999", apiKey: "kk_test" });
      hobKioku.runtime.settings.setSearch(hobKioku.runtime.settings.get().revision, [{ name: "tavily", enabled: true }]);
      const assistant = hobKioku.runtime.store.assistant("hob")!;
      const captured: Array<{ system: string; tools: string[] }> = [];
      const origOpen = hobKioku.runtime.pi.open.bind(hobKioku.runtime.pi);
      vi.spyOn(hobKioku.runtime.pi, "open").mockImplementation(async (opts) => {
        const opened = await origOpen(opts);
        const origPrompt = opened.session.prompt.bind(opened.session);
        vi.spyOn(opened.session, "prompt").mockImplementation(async (input) => {
          const res = await origPrompt(input);
          captured.push({ system: opened.session.systemPrompt, tools: opened.session.getActiveToolNames() });
          return res;
        });
        return opened;
      });
      hobKioku.faux.setResponses([text("不发。"), text("跳过。")]);
      const now = new Date("2026-11-27T01:30:00Z");
      await hobKioku.runtime.feed.runJudge(assistant, [{
        id: "c-1", assistantId: "hob", itemId: "w-1", kind: "rss", target: "https://example.test/feed.xml", why: "测试", title: "菜单", foundAt: now.toISOString(),
      }], now);
      await hobKioku.runtime.feed.runRound(assistant, now);
      expect(captured).toHaveLength(2);
      for (const entry of captured) {
        expect(entry.system.split("Kioku 记忆标记：不吃香菜，喜欢清汤锅。").length - 1).toBe(1);
        expect(entry.tools.some((name) => name.startsWith("kioku_"))).toBe(false);
      }
    } finally {
      hobKioku.close();
    }

    const loreFetch = vi.fn(async (url: string) => {
      if (url.includes("/api/lifecycle/event")) {
        return new Response(JSON.stringify({
          host_output: { mode: "return_value", value: { systemPromptAppend: "Lore 记忆标记：偏爱极简设计风格。" } },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

    const hobLore = makeHob({}, { memory: "lore", fetchImpl: loreFetch });
    try {
      saveLoreConnection(hobLore.home, { baseUrl: "http://127.0.0.1:18998", token: "lm_test" });
      hobLore.runtime.settings.setSearch(hobLore.runtime.settings.get().revision, [{ name: "tavily", enabled: true }]);
      const assistant = hobLore.runtime.store.assistant("hob")!;
      const captured: Array<{ system: string; tools: string[] }> = [];
      const origOpen = hobLore.runtime.pi.open.bind(hobLore.runtime.pi);
      vi.spyOn(hobLore.runtime.pi, "open").mockImplementation(async (opts) => {
        const opened = await origOpen(opts);
        const origPrompt = opened.session.prompt.bind(opened.session);
        vi.spyOn(opened.session, "prompt").mockImplementation(async (input) => {
          const res = await origPrompt(input);
          captured.push({ system: opened.session.systemPrompt, tools: opened.session.getActiveToolNames() });
          return res;
        });
        return opened;
      });
      hobLore.faux.setResponses([text("不发。"), text("跳过。")]);
      const now = new Date("2026-11-27T01:30:00Z");
      await hobLore.runtime.feed.runJudge(assistant, [{
        id: "c-1", assistantId: "hob", itemId: "w-1", kind: "rss", target: "https://example.test/feed.xml", why: "测试", title: "设计", foundAt: now.toISOString(),
      }], now);
      await hobLore.runtime.feed.runRound(assistant, now);
      expect(captured).toHaveLength(2);
      for (const entry of captured) {
        expect(entry.system.split("Lore 记忆标记：偏爱极简设计风格。").length - 1).toBe(1);
        expect(entry.tools.some((name) => name.startsWith("lore_"))).toBe(false);
      }
    } finally {
      hobLore.close();
    }
  });
});
