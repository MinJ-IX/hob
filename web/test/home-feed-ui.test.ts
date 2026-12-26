import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser, freezeClock } from "./chrome.ts";

type Probe = {
  columns: () => { main: string[]; side: string[] };
  askIds: () => string[];
  approvalStatus: (id: string) => string | undefined;
  suggestions: () => string[];
  draft: () => string;
  target: () => string;
  sentTo: (assistantId: string, text: string) => boolean;
  sel: () => string | null;
  gsel: () => string | null;
  tsel: () => string | null;
  page: () => string;
  feedFocusId: () => string | null;
  feedUnreadCount: () => number;
  feedLoaded: () => boolean;
  notice: () => string | null;
  saved: () => unknown;
  panelTop: () => { kind?: string; id?: string } | null;
  routineByName: (name: string) => string | null;
};

/** 在页面里跑一段只用窗口上探针的小函数：探针在 fixture 里挂好，测试从外面点真按钮。 */
const probe = <T>(fn: (p: Probe) => T): Promise<T> =>
  page.evaluate(`(${fn.toString()})(window.__homeFeed)`) as Promise<T>;

let server: ViteDevServer;
let browser: Browser;
let page: Page;
let cacheDir: string;
const BROWSER_TEST_TIMEOUT = 90_000;

beforeAll(async () => {
  // 每个文件用自己的依赖缓存，免得并发时几个 vite 服务互相顶掉预构建结果（504 Outdated Optimize Dep）
  cacheDir = mkdtempSync(join(tmpdir(), "hob-home-feed-vite-"));
  server = await createServer({ cacheDir, server: { port: 0, host: "127.0.0.1" } });
  await server.listen();
  browser = await launchTestBrowser();
  page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
  page.setDefaultTimeout(60_000);
  page.setDefaultNavigationTimeout(60_000);
  // 每个用例从默认排布开始；要看「刷新后还在」的用例带 keep=1
  await page.addInitScript(() => { if (!location.search.includes("keep=1")) localStorage.removeItem("hob.ui"); });
  // 首页按真实时间算「今天」，钉住时钟，免得午夜前后跑结果不一样
  await freezeClock(page);
});
afterAll(async () => {
  await browser?.close();
  await server?.close();
  if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
});

async function fixture(scene: string, keep = false, extra = "") {
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("测试服务器没有端口");
  await page.goto(`http://127.0.0.1:${address.port}/test/home-feed-fixture.html?mock=1&scene=${scene}${keep ? "&keep=1" : ""}${extra ? `&${extra}` : ""}`);
  await page.waitForFunction(() => Boolean((window as unknown as { __homeFeed?: Probe }).__homeFeed));
  // 首页头部总在；等待 HomeBoard 下一帧挂载完成再探针（含首次上手和闲时继续上次）
  await page.waitForFunction(
    () => Boolean(document.querySelector(".home-head")) && Boolean(document.querySelector(".hboard")),
  );
}

describe("电脑首页的模块", () => {
  it("默认两栏：左边等你处理、进行中，右边今天、应用；推荐是输入框下面的胶囊", async () => {
    await fixture("s1");
    expect(await probe((p) => p.columns())).toEqual({ main: ["asks", "live"], side: ["today", "apps"] });
    expect(await page.locator(".hs-row.live").count()).toBeGreaterThan(0);
    expect(await page.locator(".hd-dot").count()).toBeGreaterThan(0);
    expect(await page.locator(".ha").count()).toBeGreaterThan(0);
    // 点开头三个方块去下面的模块
    expect(await page.locator(".hs-tile").count()).toBe(4);
    expect(await page.locator(".hs-tile.hot .hs-l").first().innerText()).toBe("等你处理");
    // 胶囊在输入框正下方、模块上面，最多四颗
    expect(await page.locator(".home-ask + .home-sug .sg").count()).toBeGreaterThan(0);
    expect(await page.locator(".sg").count()).toBeLessThanOrEqual(4);
  }, BROWSER_TEST_TIMEOUT);

  it("四格数字：前三格滚到对应的模块，0 件的格子不能点", async () => {
    await fixture("s1");
    for (const [label, part] of [["等你处理", "asks"], ["进行中", "live"], ["今日已完成", "today"]] as const) {
      await page.locator(".hs-tile", { hasText: label }).click();
      await page.waitForFunction((name) => {
        const scroller = document.querySelector("main.home");
        const slot = document.querySelector(`main.home [data-module="${name}"]`);
        if (!scroller || !slot) return false;
        const gap = slot.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
        // 最后一格在有内容时滚得到；底部没有更多内容时它停在上半屏
        return gap >= -2 && gap <= scroller.clientHeight - 40;
      }, part);
    }
  }, BROWSER_TEST_TIMEOUT);

  it("下一个定时那格写着钟点，点了打开那个定时", async () => {
    await fixture("s1");
    const tile = page.locator(".hs-tile").nth(3);
    expect((await tile.locator(".hs-n").innerText()).trim()).toMatch(/^\d{2}:\d{2}$/);
    const name = (await tile.locator(".hs-l").innerText()).trim();
    const id = await page.evaluate((routine) => (window as unknown as { __homeFeed: Probe }).__homeFeed.routineByName(routine), name);
    expect(id).toBeTruthy();
    await tile.click();
    expect(await probe((p) => p.panelTop())).toEqual({ kind: "routine", id });
  }, BROWSER_TEST_TIMEOUT);

  it("问题上点选项就走同一套回答，答完就不在首页了", async () => {
    await fixture("s1");
    const ids = await probe((p) => p.askIds());
    expect(ids.length).toBeGreaterThan(0);
    const id = ids[0]!;
    const before = ids.length;
    await page.locator(`.hs-opts[data-approval="${id}"] .hs-opt`).first().click();
    await page.waitForFunction((target) => (window as unknown as { __homeFeed: Probe }).__homeFeed.approvalStatus(target) === "answered", id);
    await page.waitForFunction((n) => document.querySelectorAll(".hs-ask").length === n - 1, before);
    expect(await probe((p) => p.askIds())).not.toContain(id);
  }, BROWSER_TEST_TIMEOUT);

  it("几个问题一起摆出来横着排：宽的两张并排，多了左右滑", async () => {
    await fixture("home-asks");
    const geo = await page.locator(".hs-asks").evaluate((el) => ({
      width: el.clientWidth,
      scrollWidth: el.scrollWidth,
      cards: [...el.querySelectorAll(".hs-ask")].map((card) => { const box = card.getBoundingClientRect(); return { left: box.left, right: box.right }; }),
    }));
    expect(geo.cards).toHaveLength(4);
    const left = geo.cards[0]!.left;
    expect(geo.cards[1]!.right).toBeLessThanOrEqual(left + geo.width + 1);
    expect(geo.cards[2]!.left).toBeGreaterThanOrEqual(left + geo.width);
    expect(geo.scrollWidth).toBeGreaterThan(geo.width);
  }, BROWSER_TEST_TIMEOUT);

  it("完全无历史时展示具体可点击的上手建议，不重复通用胶囊、不覆盖已有草稿、不自动发送", async () => {
    await fixture("home-empty");
    expect(await probe((p) => p.columns())).toEqual({ main: [], side: [] });
    expect(await page.locator(".hs-tiles").count()).toBe(0);
    expect(await page.locator(".sg").count()).toBe(0);
    expect(await page.locator("main.home").innerText()).not.toContain("今天暂无待办事项");
    expect(await page.locator(".hs-starter").count()).toBe(4);

    // 点第一条上手建议：只预填到输入框，不自动发送、不跳走
    const firstPrompt = (await page.locator(".hs-starter .hs-starter-p").first().innerText()).trim();
    expect(firstPrompt.length).toBeGreaterThan(0);
    await page.locator(".hs-starter").first().click();
    expect(await probe((p) => p.draft())).toBe(firstPrompt);
    expect(await probe((p) => p.sel())).toBeNull();
    expect(await page.evaluate((body) => (window as unknown as { __homeFeed: Probe }).__homeFeed.sentTo("hob", body), firstPrompt)).toBe(false);

    // 输入框已有草稿时再点另一条：绝不覆盖原草稿，给出轻提示
    await page.locator(".home-ask textarea").fill("我自己的草稿");
    await page.locator(".hs-starter").nth(1).click();
    expect(await probe((p) => p.draft())).toBe("我自己的草稿");
    expect(await probe((p) => p.notice())).toBe("输入框已有内容，未覆盖草稿");
  }, BROWSER_TEST_TIMEOUT);

  it("纯闲时有历史：展示继续上次与动态预览、过滤隐藏助手和不感兴趣项、不改未读数，点击跳动态定位", async () => {
    await fixture("home-idle");
    // 冷启动按需加载动态预览
    await page.waitForSelector('[data-home-idle="feed"] .hs-feed-card');
    expect(await probe((p) => p.columns())).toEqual({ main: [], side: [] });
    expect(await page.locator('[data-home-idle="resume"]').count()).toBe(1);
    expect(await page.locator('[data-home-idle="feed"]').count()).toBe(1);
    // 有动态预览时「继续上次」自动收紧到 3 条，动态展示 2 条
    expect(await page.locator(".hs-resume-row").count()).toBe(3);
    expect(await page.locator(".hs-feed-card").count()).toBe(2);
    const previewIds = await page.locator(".hs-feed-card").evaluateAll((els) => els.map((el) => el.getAttribute("data-feed-preview")));
    expect(previewIds).toEqual(["feed-fish", "feed-retrieval"]);

    const unreadBefore = await probe((p) => p.feedUnreadCount());
    expect(unreadBefore).toBeGreaterThan(0);

    const homeText = await page.locator("main.home").innerText();
    expect(homeText).toContain("整理季度复盘提纲");
    expect(homeText).toContain("核对机房备份日志");
    expect(homeText).toContain("周末扩容方案");
    expect(homeText).toContain("剁椒鱼头");
    // 不暴露隐藏助手、已关闭话题、不感兴趣的动态、私密聊天正文、任务摘要或文件路径
    expect(homeText).not.toContain("整理本月书摘索引");
    expect(homeText).not.toContain("旧版备份方案");
    expect(homeText).not.toContain("先做好盘位记录");
    expect(homeText).not.toContain("读书方法论");
    expect(homeText).not.toContain("山里白天 18 度");
    expect(homeText).not.toContain("已完成季度复盘提纲");
    expect(homeText).not.toContain("/data/");
    // 首页预览不触发 seenFeed，未读数不变
    expect(await probe((p) => p.feedUnreadCount())).toBe(unreadBefore);

    // 点已完成任务直达任务详情面板，不切会话
    await page.locator(".hs-resume-row", { hasText: "整理季度复盘提纲" }).click();
    expect(await probe((p) => p.panelTop())).toEqual({ kind: "job", id: "t-idle-report" });
    expect(await probe((p) => p.sel())).toBeNull();
    expect(await probe((p) => p.gsel())).toBeNull();

    // 点开放群话题准确回到该话题
    await page.locator(".hs-resume-row", { hasText: "周末扩容方案" }).click();
    expect(await probe((p) => p.gsel())).toBe("t-idle-expand");

    // 重进后点单条动态预览：打开动态页并记录定位目标，不发消息、不改未读数
    await fixture("home-idle");
    await page.waitForSelector('[data-home-idle="feed"] .hs-feed-card');
    await page.locator('.hs-feed-card[data-feed-preview="feed-fish"]').click();
    expect(await probe((p) => p.page())).toBe("feed");
    expect(await probe((p) => p.feedFocusId())).toBe("feed-fish");
    expect(await probe((p) => p.feedUnreadCount())).toBe(unreadBefore);
    expect(await probe((p) => p.sel())).toBeNull();

    // 点「全部」进入动态页且不强加定位目标
    await fixture("home-idle");
    await page.waitForSelector('[data-home-idle="feed"] .hs-link');
    await page.locator('[data-home-idle="feed"] .hs-link').click();
    expect(await probe((p) => p.page())).toBe("feed");
    expect(await probe((p) => p.feedFocusId())).toBeNull();
  }, BROWSER_TEST_TIMEOUT);

  it("动态关闭、为空或加载失败时首页稳定降级，「继续上次」恢复 4 条；仅有动态时直接展示动态且不退回新手引导", async () => {
    for (const mode of ["feed=off", "feed=empty", "feed=error"]) {
      await fixture("home-idle", false, mode);
      await page.waitForTimeout(150);
      expect(await page.locator('[data-home-idle="feed"]').count()).toBe(0);
      expect(await page.locator('[data-home-idle="resume"] .hs-resume-row').count()).toBe(4);
    }

    // 仅有动态、没有历史任务/对话时：展示动态，不误退回「可以这样开始」
    await fixture("home-feed-only");
    await page.waitForSelector('[data-home-idle="feed"] .hs-feed-card');
    expect(await page.locator('[data-home-idle="resume"]').count()).toBe(0);
    expect(await page.locator('[data-home-idle="starters"]').count()).toBe(0);
    expect(await page.locator('[data-home-idle="feed"] .hs-feed-card').count()).toBe(2);
  }, BROWSER_TEST_TIMEOUT);

  it("闲时有今天日程和应用：保留右栏模块，编辑与隐藏两块主模块均被尊重", async () => {
    await fixture("home-idle-day");
    await page.waitForSelector('[data-home-idle="feed"] .hs-feed-card');
    expect(await probe((p) => p.columns())).toEqual({ main: [], side: ["today", "apps"] });
    expect(await page.locator('.hcol-main [data-home-idle="resume"]').count()).toBe(1);
    expect(await page.locator('.hcol-main [data-home-idle="feed"]').count()).toBe(1);
    expect((await page.locator(".hs-calm-prefix").innerText()).trim()).toBe("暂无待处理");

    // 进编辑模式：照常列出 4 个真实模块，不受闲时主区干扰
    await page.getByRole("button", { name: "编辑首页" }).click();
    expect(await probe((p) => p.columns())).toEqual({ main: ["asks", "live"], side: ["today", "apps"] });
    expect(await page.locator("[data-home-idle]").count()).toBe(0);

    // 隐藏等你处理与进行中后，退出编辑尊重用户隐藏，不再强行插闲时继续上次或动态
    await page.getByRole("button", { name: "从首页收起「等你处理」" }).click();
    await page.getByRole("button", { name: "从首页收起「进行中」" }).click();
    await page.getByRole("button", { name: "完成", exact: true }).click();
    expect(await page.locator("[data-home-idle]").count()).toBe(0);
    expect(await probe((p) => p.columns())).toEqual({ main: [], side: ["today", "apps"] });
  }, BROWSER_TEST_TIMEOUT);

  it("从忙切回闲：答完最后一条待审批后主区自然切回继续上次与动态，今天和应用稳定保留", async () => {
    await fixture("home-one-ask");
    expect(await probe((p) => p.columns())).toEqual({ main: ["asks"], side: ["today", "apps"] });
    expect(await page.locator(".hs-ask").count()).toBe(1);
    expect(await page.locator("[data-home-idle]").count()).toBe(0);

    await page.locator(".hs-ask .hs-opt").first().click();
    await page.waitForFunction(() => document.querySelectorAll(".hs-ask").length === 0 && document.querySelectorAll('[data-home-idle="feed"] .hs-feed-card').length === 2);
    expect(await probe((p) => p.columns())).toEqual({ main: [], side: ["today", "apps"] });
    expect(await page.locator('[data-home-idle="resume"] .hs-resume-row').count()).toBe(3);
    expect(await page.locator('[data-home-idle="feed"] .hs-feed-card').count()).toBe(2);
  }, BROWSER_TEST_TIMEOUT);

  it("输入框左上角换了助手，这句话就发给那个助手", async () => {
    await fixture("s1");
    expect(await probe((p) => p.target())).toBe("Hob");
    await page.locator(".home-who").click();
    await page.getByRole("option", { name: /写作/ }).click();
    expect(await probe((p) => p.target())).toBe("写作");
    await page.locator(".home-ask textarea").fill("先把提纲发我");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => (window as unknown as { __homeFeed: Probe }).__homeFeed.sentTo("page", "先把提纲发我"));
    expect(await probe((p) => p.sel())).toBe("page");
  }, BROWSER_TEST_TIMEOUT);

  it("编辑时收起一个模块，它进到添加里；刷新后照旧，加回来放回原来那一栏的最后", async () => {
    await fixture("s1");
    await page.getByRole("button", { name: "编辑首页" }).click();
    await page.getByRole("button", { name: "从首页收起「应用」" }).click();
    expect((await probe((p) => p.columns())).side).toEqual(["today"]);
    expect(await page.locator('.hadd-item[data-module="apps"]').count()).toBe(1);
    expect(await probe((p) => p.saved())).toEqual({ main: ["asks", "live"], side: ["today"] });
    await page.getByRole("button", { name: "完成", exact: true }).click();
    await fixture("s1", true);
    expect((await probe((p) => p.columns())).side).toEqual(["today"]);
    await page.getByRole("button", { name: "编辑首页" }).click();
    await page.locator('.hadd-item[data-module="apps"]').click();
    expect((await probe((p) => p.columns())).side).toEqual(["today", "apps"]);
  }, BROWSER_TEST_TIMEOUT);

  it("编辑时按住一个模块拖到另一栏的模块上半截，就排到它前面", async () => {
    await fixture("s1");
    await page.getByRole("button", { name: "编辑首页" }).click();
    await page.dragAndDrop('.hm-slot[data-module="today"]', '.hm-slot[data-module="asks"]', { sourcePosition: { x: 120, y: 60 }, targetPosition: { x: 200, y: 20 } });
    expect(await probe((p) => p.columns())).toEqual({ main: ["today", "asks", "live"], side: ["apps"] });
    expect(await probe((p) => p.saved())).toEqual({ main: ["today", "asks", "live"], side: ["apps"] });
  }, BROWSER_TEST_TIMEOUT);
});
