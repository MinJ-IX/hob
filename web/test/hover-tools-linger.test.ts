// 475：消息悬停工具条移开鼠标后延迟约 250ms 再收起，斜移鼠标点工具条按钮不再中途消失。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser, startTestVite, type TestViteServer } from "./chrome.ts";

const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };
const TIMEOUT = 90_000;

let server: TestViteServer;
let browser: Browser;
let base: string;

async function newDesktopPage(reducedMotion: "no-preference" | "reduce" = "no-preference") {
  const ctx = await browser.newContext({ viewport: DESKTOP, locale: "zh-CN", reducedMotion });
  const page = await ctx.newPage();
  page.setDefaultTimeout(30_000);
  await page.addInitScript(() => {
    localStorage.setItem("hob.push-prompt-dismissed", "1");
    (window as unknown as { __copied?: string }).__copied = "";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          (window as unknown as { __copied?: string }).__copied = text;
        },
      },
    });
  });
  return { ctx, page };
}

/** 计算指定消息气泡外、工具条外的安全空白坐标（在消息列顶部空白或同列气泡右侧远端）。 */
async function measureMessage(page: Page, selector: string) {
  const info = await page.locator(selector).first().evaluate((hov) => {
    hov.scrollIntoView({ block: "center" });
    const bubble = hov.querySelector<HTMLElement>(".b, .u")!;
    const tools = hov.querySelector<HTMLElement>(".tools")!;
    const copy = tools.querySelector<HTMLElement>('button[aria-label="复制"], button[aria-label="已复制"]')!;
    const br = bubble.getBoundingClientRect();
    const tr = tools.getBoundingClientRect();
    const cr = copy.getBoundingClientRect();
    // 选一个明显在气泡和工具条之外的点（上方 24px 且在工具条右侧 60px，保证不落在气泡或工具条上）
    const outsideX = Math.min(window.innerWidth - 20, Math.max(br.right, tr.right) + 60);
    const outsideY = Math.max(80, br.top - 24);
    return {
      bubbleCenter: { x: br.left + br.width / 2, y: br.top + Math.min(20, br.height / 2) },
      copyCenter: { x: cr.left + cr.width / 2, y: cr.top + cr.height / 2 },
      outside: { x: outsideX, y: outsideY },
      toolsBox: { left: tr.left, right: tr.right, top: tr.top, bottom: tr.bottom },
      bubbleBox: { left: br.left, right: br.right, top: br.top, bottom: br.bottom },
    };
  });
  expect(info.outside.x).toBeGreaterThan(info.toolsBox.right);
  return info;
}

async function toolsStyle(page: Page, selector: string) {
  return page.locator(`${selector} .tools`).first().evaluate((el) => {
    const cs = getComputedStyle(el);
    return { opacity: Number(cs.opacity), pointerEvents: cs.pointerEvents, delay: cs.transitionDelay };
  });
}

/** 移到外面，80ms 后看工具条还能不能点，click 时顺手点它。在页面里计时：和浏览器来回几趟，机器忙时就超过 250ms 了。 */
async function leave(page: Page, selector: string, m: Awaited<ReturnType<typeof measureMessage>>, click = true) {
  await page.locator(selector).first().evaluate((hov, { x, y, click }) => {
    (window as unknown as { __left?: Promise<unknown> }).__left = new Promise((done) => hov.addEventListener("mouseleave", () => setTimeout(() => {
      const cs = getComputedStyle(hov.querySelector(".tools")!);
      const state = { hover: hov.matches(":hover"), opacity: Number(cs.opacity), pointerEvents: cs.pointerEvents };
      if (click) document.elementFromPoint(x, y)?.closest<HTMLElement>(".tools button")?.click();
      done(state);
    }, 80), { once: true }));
  }, { ...m.copyCenter, click });
  await page.mouse.move(m.outside.x, m.outside.y);
  expect(await page.evaluate(() => (window as unknown as { __left?: Promise<unknown> }).__left)).toEqual({ hover: false, opacity: 1, pointerEvents: "auto" });
}

beforeAll(async () => {
  server = await startTestVite("hob-hover-tools-linger-");
  base = server.url;
  browser = await launchTestBrowser();
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

describe("消息悬停工具条延迟收起", () => {
  it("悬停气泡后移出气泡与工具条，100ms 内仍可点中「复制」，移回工具条保持显示，移出 600ms 后不可点", async () => {
    const { ctx, page } = await newDesktopPage();
    try {
      await page.goto(`${base}/?mock=1&lang=zh-CN&scene=s1#/chat/hob`, { waitUntil: "load" });
      await page.waitForSelector(".hov.msg .b");

      const msgSel = ".hov.msg:has(.b)";
      const m = await measureMessage(page, msgSel);

      // 初始隐藏且不可点
      const initial = await toolsStyle(page, msgSel);
      expect(initial.opacity).toBe(0);
      expect(initial.pointerEvents).toBe("none");

      // 悬停气泡：立即变为可点并显示
      await page.mouse.move(m.bubbleCenter.x, m.bubbleCenter.y);
      const onHover = await toolsStyle(page, msgSel);
      expect(onHover.pointerEvents).toBe("auto");
      await page.waitForFunction(
        (sel) => Number(getComputedStyle(document.querySelector(`${sel} .tools`)!).opacity) === 1,
        msgSel,
      );

      // 移到气泡外、工具条外，确认已经离开 :hover，80ms（<100ms）内点击「复制」仍能命中并触发复制
      await leave(page, msgSel, m);
      await page.waitForSelector(`${msgSel} .tools button.copied`, { timeout: 2000 });
      const copied = await page.evaluate(() => (window as unknown as { __copied?: string }).__copied ?? "");
      expect(copied.length).toBeGreaterThan(0);

      // 取消按钮焦点（避免 :focus-within 维持显示），移到气泡外等 600ms，验证工具条已收起且不可点
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await page.mouse.move(m.bubbleCenter.x, m.bubbleCenter.y);
      await page.waitForFunction(
        (sel) => Number(getComputedStyle(document.querySelector(`${sel} .tools`)!).opacity) === 1,
        msgSel,
      );

      // 移出后 100ms 内再移到工具条上：保持一直显示
      await page.mouse.move(m.outside.x, m.outside.y);
      await page.waitForTimeout(100);
      await page.mouse.move(m.copyCenter.x, m.copyCenter.y);
      await page.waitForTimeout(450);
      const stayedOnTools = await toolsStyle(page, msgSel);
      expect(stayedOnTools.opacity).toBe(1);
      expect(stayedOnTools.pointerEvents).toBe("auto");

      // 再移到外面等 600ms：工具条已完全透明且不可点
      await page.mouse.move(m.outside.x, m.outside.y);
      await page.waitForTimeout(600);
      const afterHide = await toolsStyle(page, msgSel);
      expect(afterHide.opacity).toBe(0);
      expect(afterHide.pointerEvents).toBe("none");
      const hitTools = await page.evaluate(({ x, y }) => Boolean(document.elementFromPoint(x, y)?.closest(".tools")), m.copyCenter);
      expect(hitTools).toBe(false);
    } finally {
      await ctx.close();
    }
  }, TIMEOUT);

  it("群聊消息的悬停工具条同样延迟收起", async () => {
    const { ctx, page } = await newDesktopPage();
    try {
      await page.goto(`${base}/?mock=1&lang=zh-CN&scene=readme-mobile-todos#/group/t-readme`, { waitUntil: "load" });
      await page.waitForSelector(".gblock-main .hov.msg .b");

      const msgSel = ".gblock-main .hov.msg:has(.b)";
      const m = await measureMessage(page, msgSel);

      await page.mouse.move(m.bubbleCenter.x, m.bubbleCenter.y);
      await page.waitForFunction(
        (sel) => Number(getComputedStyle(document.querySelector(`${sel} .tools`)!).opacity) === 1,
        msgSel,
      );

      await leave(page, msgSel, m);
      await page.waitForSelector(`${msgSel} .tools button.copied`, { timeout: 2000 });

      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await page.mouse.move(m.outside.x, m.outside.y);
      await page.waitForTimeout(600);
      const afterHide = await toolsStyle(page, msgSel);
      expect(afterHide.opacity).toBe(0);
      expect(afterHide.pointerEvents).toBe("none");
    } finally {
      await ctx.close();
    }
  }, TIMEOUT);

  it("减弱动效与键盘聚焦保持预期，触屏端不显示悬停工具条", async () => {
    // prefers-reduced-motion: reduce 仍保留防误消失延迟，键盘聚焦立即显示
    const { ctx, page } = await newDesktopPage("reduce");
    try {
      await page.goto(`${base}/?mock=1&lang=zh-CN&scene=s1#/chat/hob`, { waitUntil: "load" });
      await page.waitForSelector(".hov.msg .b");

      const msgSel = ".hov.msg:has(.b)";
      const m = await measureMessage(page, msgSel);

      // 键盘聚焦：无延迟立即显示且可点
      await page.locator(`${msgSel} .tools button`).first().focus();
      const onFocus = await toolsStyle(page, msgSel);
      expect(onFocus.pointerEvents).toBe("auto");
      expect(onFocus.delay).toBe("0s");
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await page.waitForTimeout(500);

      // 减弱动效下鼠标离开 80ms 内仍可点，600ms 后不可点
      await page.mouse.move(m.bubbleCenter.x, m.bubbleCenter.y);
      await page.waitForFunction(
        (sel) => Number(getComputedStyle(document.querySelector(`${sel} .tools`)!).opacity) === 1,
        msgSel,
      );
      await leave(page, msgSel, m, false);
      await page.waitForTimeout(550);
      const hidden = await toolsStyle(page, msgSel);
      expect(hidden.opacity).toBe(0);
      expect(hidden.pointerEvents).toBe("none");
    } finally {
      await ctx.close();
    }

    // 手机触屏（hover: none）照旧不显示悬停工具条
    const phoneCtx = await browser.newContext({ viewport: PHONE, hasTouch: true, isMobile: true, locale: "zh-CN" });
    const phone = await phoneCtx.newPage();
    phone.setDefaultTimeout(30_000);
    try {
      const cdp = await phoneCtx.newCDPSession(phone);
      await cdp.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "hover", value: "none" },
          { name: "pointer", value: "coarse" },
        ],
      });
      await phone.goto(`${base}/?mock=1&lang=zh-CN&scene=s1#/chat/hob`, { waitUntil: "load" });
      await phone.waitForSelector(".hov.msg .b");
      const display = await phone.locator(".hov.msg > .tools:not(.menu)").first().evaluate((el) => getComputedStyle(el).display);
      expect(display).toBe("none");
    } finally {
      await phoneCtx.close();
    }
  }, TIMEOUT);
});
