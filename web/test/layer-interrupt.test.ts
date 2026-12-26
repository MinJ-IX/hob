import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright-core";
import { launchTestBrowser, startTestVite, type TestViteServer } from "./chrome.ts";

let server: TestViteServer;
let browser: Browser;
let base: string;
const TIMEOUT = 90_000;

beforeAll(async () => {
  server = await startTestVite("hob-layer-interrupt-vite-");
  base = server.url;
  browser = await launchTestBrowser();
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

describe("面板退场从当前位置开始", () => {
  it("打开任务页 100ms 后按返回，逐帧 transform 不会先跳回完全进场位置", async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
    const page = await context.newPage();
    page.setDefaultTimeout(60_000);
    try {
      await page.addInitScript(() => localStorage.setItem("hob.push-prompt-dismissed", "1"));
      await page.goto(`${base}/?mock=1&scene=job-after&lang=zh-CN`, { waitUntil: "load" });
      await page.waitForSelector(".jobcard");

      await page.evaluate(() => {
        const frames: { t: number; tx: number; leaving: boolean }[] = [];
        (window as unknown as { __frames: typeof frames }).__frames = frames;
        const start = performance.now();
        let active = true;
        (window as unknown as { __stopFrames: () => void }).__stopFrames = () => { active = false; };
        const step = () => {
          const el = document.querySelector(".panel-layer");
          if (el) {
            const raw = getComputedStyle(el).transform;
            const tx = raw && raw !== "none" ? new DOMMatrix(raw).m41 : 0;
            frames.push({ t: performance.now() - start, tx, leaving: el.classList.contains("leaving") });
          }
          if (active) requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      });

      await page.locator(".jobcard").first().click();
      await page.waitForSelector(".panel-layer");
      await page.waitForTimeout(100);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(260);
      await page.evaluate(() => (window as unknown as { __stopFrames: () => void }).__stopFrames());

      const frames = await page.evaluate(() => (window as unknown as { __frames: { t: number; tx: number; leaving: boolean }[] }).__frames);
      const entering = frames.filter((f) => !f.leaving);
      const leaving = frames.filter((f) => f.leaving);
      expect(entering.length).toBeGreaterThan(2);
      expect(leaving.length).toBeGreaterThan(2);

      const lastEnter = entering.at(-1)!;
      const firstLeave = leaving[0]!;
      // 进场还没到终点时就开始退场，且退场首帧不先跳回 0
      expect(lastEnter.tx).toBeGreaterThan(5);
      expect(firstLeave.tx).toBeGreaterThanOrEqual(lastEnter.tx - 0.5);

      // 退场阶段单帧位移和相邻帧变化不能跳变；尤其第一帧转折处不能出现往回跳的大位移
      const enterSteps = entering.slice(1).map((f, i) => Math.abs(f.tx - entering[i]!.tx));
      const normalStep = Math.max(...enterSteps, 20);
      expect(Math.abs(firstLeave.tx - lastEnter.tx)).toBeLessThanOrEqual(normalStep * 2);
      for (let i = 1; i < leaving.length; i++) {
        expect(leaving[i]!.tx).toBeGreaterThanOrEqual(leaving[i - 1]!.tx - 0.5);
      }
    } finally {
      await context.close();
    }
  }, TIMEOUT);

  it("手机端任务页 100ms 后按返回，.mlayer 退场同样从当前位置开始", async () => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: "zh-CN" });
    const page = await context.newPage();
    page.setDefaultTimeout(60_000);
    try {
      await page.addInitScript(() => localStorage.setItem("hob.push-prompt-dismissed", "1"));
      await page.goto(`${base}/?mock=1&scene=job-after&lang=zh-CN`, { waitUntil: "load" });
      await page.waitForSelector(".jobcard");

      await page.evaluate(() => {
        const frames: { t: number; tx: number; leaving: boolean }[] = [];
        (window as unknown as { __frames: typeof frames }).__frames = frames;
        const start = performance.now();
        let active = true;
        (window as unknown as { __stopFrames: () => void }).__stopFrames = () => { active = false; };
        const step = () => {
          const el = document.querySelector(".mlayer");
          if (el) {
            const raw = getComputedStyle(el).transform;
            const tx = raw && raw !== "none" ? new DOMMatrix(raw).m41 : 0;
            frames.push({ t: performance.now() - start, tx, leaving: el.classList.contains("leaving") });
          }
          if (active) requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      });

      await page.locator(".jobcard").first().click();
      await page.waitForSelector(".mlayer");
      await page.waitForTimeout(100);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(260);
      await page.evaluate(() => (window as unknown as { __stopFrames: () => void }).__stopFrames());

      const frames = await page.evaluate(() => (window as unknown as { __frames: { t: number; tx: number; leaving: boolean }[] }).__frames);
      const entering = frames.filter((f) => !f.leaving);
      const leaving = frames.filter((f) => f.leaving);
      expect(entering.length).toBeGreaterThan(2);
      expect(leaving.length).toBeGreaterThan(2);

      const lastEnter = entering.at(-1)!;
      const firstLeave = leaving[0]!;
      expect(lastEnter.tx).toBeGreaterThan(5);
      expect(firstLeave.tx).toBeGreaterThanOrEqual(lastEnter.tx - 0.5);
      for (let i = 1; i < leaving.length; i++) {
        expect(leaving[i]!.tx).toBeGreaterThanOrEqual(leaving[i - 1]!.tx - 0.5);
      }
    } finally {
      await context.close();
    }
  }, TIMEOUT);

  it("窄屏设置页退场使用整屏向右滑出的 page-out 动画，宽屏保持原地淡出", async () => {
    const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: "zh-CN" });
    const mpage = await mobile.newPage();
    mpage.setDefaultTimeout(60_000);
    try {
      await mpage.goto(`${base}/?mock=1&lang=zh-CN#/settings`, { waitUntil: "load" });
      await mpage.waitForSelector(".setpage.narrow");
      await mpage.waitForTimeout(260);
      await mpage.locator(".setpage .hob-icon-btn").first().click();
      // 退场只有一瞬间：等到它出现的同时就读动画名，分两步读时它可能已经没了
      const animName = await mpage.waitForFunction((sel) => {
        const el = document.querySelector(sel);
        return el && getComputedStyle(el).animationName;
      }, ".setpage.narrow.leaving");
      expect(await animName.jsonValue()).toBe("page-out");
    } finally {
      await mobile.close();
    }

    const desktop = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
    const dpage = await desktop.newPage();
    dpage.setDefaultTimeout(60_000);
    try {
      await dpage.goto(`${base}/?mock=1&lang=zh-CN#/settings`, { waitUntil: "load" });
      await dpage.waitForSelector(".setpage:not(.narrow)");
      await dpage.waitForTimeout(260);
      await dpage.locator(".setpage .setnav-head button").first().click();
      // 退场只有一瞬间：等到它出现的同时就读动画名，分两步读时它可能已经没了
      const animName = await dpage.waitForFunction((sel) => {
        const el = document.querySelector(sel);
        return el && getComputedStyle(el).animationName;
      }, ".setpage.leaving:not(.narrow)");
      expect(await animName.jsonValue()).toBe("leave-fade");
    } finally {
      await desktop.close();
    }
  }, TIMEOUT);
});
