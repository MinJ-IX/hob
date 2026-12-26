// 手机端两个线上修复的真实浏览器验收测试：
// 1. DelegationCard（单聊 / 群聊、浅深色、390×844 与 1440×900）不再因 container-type: inline-size 塌缩成 ~32px 细竖条；
// 2. 从通知冷启动进入群话题后，返回话题列表与首页的历史栈、层叠 z-index、pointer-events 与命中层保持严格隔离，点击话题行不会穿透命中首页任务。
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, BrowserContext } from "playwright-core";
import { launchTestBrowser } from "./chrome.ts";

const SHOTS_DIR = process.env.HOB_MOBILE_FIX_SHOTS ? resolve(process.env.HOB_MOBILE_FIX_SHOTS) : null;

describe("手机端委派卡宽度与通知返回穿透修复", () => {
  let server: ViteDevServer;
  let cacheDir: string;
  let base: string;
  let browser: Browser;

  beforeAll(async () => {
    cacheDir = mkdtempSync(join(tmpdir(), "hob-mobile-fixes-"));
    server = await createServer({ cacheDir, server: { port: 0, host: "127.0.0.1" } });
    await server.listen();
    await server.transformRequest("/src/main.tsx");
    const addr = server.httpServer!.address();
    if (!addr || typeof addr === "string") throw new Error("no vite port");
    base = `http://127.0.0.1:${addr.port}`;
    browser = await launchTestBrowser();
    if (SHOTS_DIR) mkdirSync(SHOTS_DIR, { recursive: true });
  });

  afterAll(async () => {
    await browser?.close();
    await server?.close();
    if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
  });

  async function withPage(
    size: { width: number; height: number },
    dark: boolean,
    fn: (context: BrowserContext, page: Awaited<ReturnType<BrowserContext["newPage"]>>) => Promise<void>,
  ) {
    const context = await browser.newContext({
      viewport: size,
      deviceScaleFactor: 2,
      locale: "zh-CN",
      timezoneId: "Asia/Tokyo",
      colorScheme: dark ? "dark" : "light",
      reducedMotion: "reduce",
      hasTouch: size.width < 768,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    await page.addInitScript(() => {
      try { localStorage.setItem("hob.push-prompt-dismissed", "1"); } catch { /* ignore */ }
    });
    try {
      await fn(context, page);
    } finally {
      await context.close();
    }
  }

  it("DelegationCard 在 390×844（浅/深色）与 1440×900 单聊及群聊容器中均保持正常宽度", async () => {
    for (const [label, size, dark] of [
      ["delegation-mobile-light-390x844", { width: 390, height: 844 }, false],
      ["delegation-mobile-dark-390x844", { width: 390, height: 844 }, true],
      ["delegation-desktop-light-1440x900", { width: 1440, height: 900 }, false],
    ] as const) {
      await withPage(size, dark, async (_ctx, page) => {
        const themeQuery = dark ? "&dark=1" : "&light=1";
        await page.goto(`${base}/?mock=1&scene=d-waiting${themeQuery}`, { waitUntil: "load" });
        const card = page.locator(".delegation-card").first();
        await card.waitFor();
        await page.waitForTimeout(300);

        const metrics = await page.evaluate(() => {
          const el = document.querySelector<HTMLElement>(".delegation-card");
          const wrap = el?.closest<HTMLElement>(".hov");
          const col = el?.closest<HTMLElement>(".col");
          if (!el || !wrap || !col) return null;
          const cr = el.getBoundingClientRect();
          const wr = wrap.getBoundingClientRect();
          const cor = col.getBoundingClientRect();
          const pad = parseFloat(getComputedStyle(col).paddingLeft) + parseFloat(getComputedStyle(col).paddingRight);
          return {
            cardW: cr.width,
            cardH: cr.height,
            wrapW: wr.width,
            colInnerW: cor.width - pad,
          };
        });
        expect(metrics).not.toBeNull();
        // 绝不塌缩成 ~32px 细竖条
        expect(metrics!.cardW).toBeGreaterThanOrEqual(size.width < 768 ? 280 : 379);
        expect(Math.abs(metrics!.cardW - metrics!.wrapW)).toBeLessThanOrEqual(2);
        expect(metrics!.wrapW).toBeLessThanOrEqual(metrics!.colInnerW + 2);
        if (size.width < 768) {
          // 手机 .mmsgs .hov 统一上限 88%，卡片与气泡/任务卡右边缘对齐（不再塌缩成 ~32px 细竖条）
          expect(metrics!.wrapW).toBeGreaterThanOrEqual(metrics!.colInnerW * 0.85);
          expect(metrics!.wrapW).toBeLessThanOrEqual(metrics!.colInnerW + 2);
        }

        // 同时模拟群聊 .gblock-main 与触屏 .message-card-gesture 容器，确认同样不塌缩
        const groupWidth = await page.evaluate(() => {
          const original = document.querySelector<HTMLElement>(".hov:has(> .delegation-card)");
          const col = original?.closest<HTMLElement>(".col");
          if (!original || !col) return null;
          const gblock = document.createElement("div");
          gblock.className = "gblock";
          const av = document.createElement("div");
          av.className = "gblock-av";
          const main = document.createElement("div");
          main.className = "gblock-main";
          const gesture = document.createElement("div");
          gesture.className = "message-row message-card-gesture";
          const clone = original.cloneNode(true) as HTMLElement;
          gesture.appendChild(clone);
          main.appendChild(gesture);
          gblock.append(av, main);
          col.appendChild(gblock);
          const rect = clone.querySelector<HTMLElement>(".delegation-card")!.getBoundingClientRect();
          const mainRect = main.getBoundingClientRect();
          gblock.remove();
          return { cardW: rect.width, mainW: mainRect.width };
        });
        expect(groupWidth).not.toBeNull();
        expect(groupWidth!.cardW).toBeGreaterThanOrEqual(size.width < 768 ? 260 : 379);
        expect(groupWidth!.cardW).toBeLessThanOrEqual(groupWidth!.mainW + 2);

        if (SHOTS_DIR) {
          await page.screenshot({ path: join(SHOTS_DIR, `${label}.png`), animations: "disabled" });
        }
      });
    }
  }, 120_000);

  it("手机端通知进入群话题 → 返回话题列表 → 点击话题行不穿透首页 → 连续返回与残留 popstate 均同步", async () => {
    await withPage({ width: 390, height: 844 }, false, async (_ctx, page) => {
      await page.goto(`${base}/?mock=1&scene=readme-mobile-todos#/group/t-readme`, { waitUntil: "load" });
      await page.waitForSelector(".mpane.chat .mmsgs");
      await page.waitForTimeout(300);

      // 冷启动完成后：history.state.hobDepth === 2，三层 z-index 严格递增，list 禁用命中
      const initial = await page.evaluate(() => {
        const list = document.querySelector<HTMLElement>(".mpane.list")!;
        const topics = document.querySelector<HTMLElement>(".mpane.topics")!;
        const chat = document.querySelector<HTMLElement>(".mpane.chat")!;
        const ls = getComputedStyle(list);
        const ts = getComputedStyle(topics);
        const cs = getComputedStyle(chat);
        return {
          hobDepth: (history.state as { hobDepth?: number } | null)?.hobDepth,
          listZ: Number(ls.zIndex),
          topicsZ: Number(ts.zIndex),
          chatZ: Number(cs.zIndex),
          listPe: ls.pointerEvents,
          topicsPe: ts.pointerEvents,
          topicsContain: ts.contain,
        };
      });
      expect(initial.hobDepth).toBe(2);
      expect(initial.listZ).toBeLessThan(initial.topicsZ);
      expect(initial.topicsZ).toBeLessThan(initial.chatZ);
      expect(initial.listPe).toBe("none");
      expect(initial.topicsPe).toBe("none");
      expect(initial.topicsContain).not.toContain("layout");
      expect(initial.topicsContain).not.toContain("paint");

      // 点 < 返回话题列表
      await page.locator(".mpane.chat .chead-btn.left").click();
      await page.waitForSelector(".mpane.topics .gtopics-head");
      await page.waitForTimeout(350);

      const onTopics = await page.evaluate(() => {
        const list = document.querySelector<HTMLElement>(".mpane.list")!;
        const topics = document.querySelector<HTMLElement>(".mpane.topics")!;
        const ls = getComputedStyle(list);
        const rows = Array.from(document.querySelectorAll<HTMLElement>(".mpane.topics .home-row.topic-row"));
        const hits = rows.slice(0, 3).map((row) => {
          const r = row.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return Boolean(hit && topics.contains(hit) && !list.contains(hit));
        });
        return {
          hobDepth: (history.state as { hobDepth?: number } | null)?.hobDepth,
          listPe: ls.pointerEvents,
          listVis: ls.visibility,
          hits,
        };
      });
      expect(onTopics.hobDepth).toBe(1);
      expect(onTopics.listPe).toBe("none");
      expect(onTopics.listVis).toBe("hidden");
      expect(onTopics.hits.length).toBeGreaterThan(0);
      expect(onTopics.hits.every(Boolean)).toBe(true);

      // 点击话题列表里的另一个话题：应打开对话页，绝不弹出任务详情 (.jd)
      await page.locator(".mpane.topics .home-row.topic-row:not(.general-row)").first().click();
      await page.waitForSelector(".mpane.chat .mmsgs");
      await page.waitForTimeout(250);
      expect(await page.locator(".jd").count()).toBe(0);
      expect(await page.evaluate(() => (history.state as { hobDepth?: number } | null)?.hobDepth)).toBe(2);

      // 连续两次浏览器后退（话题对话 -> 话题列表 -> 首页）
      await page.goBack();
      await page.waitForTimeout(250);
      expect(await page.evaluate(() => (history.state as { hobDepth?: number } | null)?.hobDepth)).toBe(1);
      expect(await page.locator(".mpane.topics").isVisible()).toBe(true);

      await page.goBack();
      await page.waitForTimeout(350);
      const onHome = await page.evaluate(() => {
        const list = document.querySelector<HTMLElement>(".mpane.list")!;
        const ls = getComputedStyle(list);
        return {
          hobDepth: (history.state as { hobDepth?: number } | null)?.hobDepth,
          hash: location.hash,
          listPe: ls.pointerEvents,
          listVis: ls.visibility,
          topicsCount: document.querySelectorAll(".mpane.topics").length,
          chatCount: document.querySelectorAll(".mpane.chat").length,
        };
      });
      expect(onHome.hobDepth).toBe(0);
      expect(onHome.hash).toBe("");
      expect(onHome.listPe).not.toBe("none");
      expect(onHome.listVis).toBe("visible");
      expect(onHome.topicsCount).toBe(0);
      expect(onHome.chatCount).toBe(0);

      // 模拟残留旧会话 popstate（hobDepth=2 与 null）：停留在首页且状态覆写为 hobDepth=0
      const afterStale = await page.evaluate(async () => {
        window.dispatchEvent(new PopStateEvent("popstate", { state: { hobDepth: 2 } }));
        await Promise.resolve();
        window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
        await Promise.resolve();
        return {
          hobDepth: (history.state as { hobDepth?: number } | null)?.hobDepth,
          hash: location.hash,
          topicsCount: document.querySelectorAll(".mpane.topics").length,
          chatCount: document.querySelectorAll(".mpane.chat").length,
        };
      });
      expect(afterStale).toEqual({ hobDepth: 0, hash: "", topicsCount: 0, chatCount: 0 });
    });
  }, 120_000);
});
