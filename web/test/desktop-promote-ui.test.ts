import type { Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findChromeExecutable, launchTestBrowser, startTestVite, type TestViteServer } from "./chrome.ts";

const CHROME = findChromeExecutable();
const TIMEOUT = 60_000;

let server: TestViteServer;
let browser: Browser;

beforeAll(async () => {
  if (!CHROME) return;
  server = await startTestVite("hob-desktop-promote-vite-");
  browser = await launchTestBrowser();
}, TIMEOUT);

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

async function openDesktopOverlay(page: import("playwright-core").Page, query: string) {
  await page.goto(`${server.url}/?mock=1&desktop=ready&${query}#/settings/desktop`, { waitUntil: "load" });
  await page.getByRole("button", { name: "打开桌面" }).click();
  const overlay = page.locator(".desktop-overlay");
  await overlay.waitFor({ state: "visible" });
  return overlay;
}

describe.skipIf(!CHROME)("desktop ephemeral screen promote UI", () => {
  it("promotes ephemeral screen from DesktopView More menu and unlocks keep running", async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
    const page = await context.newPage();
    try {
      const overlay = await openDesktopOverlay(page, "mock_desktop=keep");

      // 切换到临时屏 ep-task01
      await overlay.locator("button.desktop-open").click();
      await page.locator(".select-popup button", { hasText: "文档站核查" }).click();

      // 顶栏显示「临时」标签
      await overlay.locator(".desktop-screen-tag", { hasText: "临时" }).waitFor({ state: "visible" });

      // 打开「更多」菜单，看到「转为长期屏幕」
      await overlay.locator(".desktop-more-btn").click();
      const promoteItem = page.locator('#desktop-more-menu button[role="menuitem"]', { hasText: "转为长期屏幕" });
      await promoteItem.waitFor({ state: "visible" });
      expect(await promoteItem.isDisabled()).toBe(false);
      await promoteItem.click();

      // 填写名称与用途并提交
      const dialog = page.locator(".desktop-promote-dialog");
      await dialog.waitFor({ state: "visible" });
      await dialog.locator("input").nth(0).fill("常用文档核查台");
      await dialog.locator("input").nth(1).fill("长期保留登录态");
      await dialog.locator('button[type="submit"]').click();
      await dialog.waitFor({ state: "hidden" });

      // 「临时」标签消失，名称更新，「更多」菜单解锁「保持运行」
      await expect.poll(async () => overlay.locator(".desktop-screen-tag", { hasText: "临时" }).count()).toBe(0);
      expect(await overlay.locator("button.desktop-open").textContent()).toContain("常用文档核查台");
      await overlay.locator(".desktop-more-btn").click();
      await page.locator('#desktop-more-menu button[role="menuitemcheckbox"]', { hasText: "保持运行" }).waitFor({ state: "visible" });
    } finally {
      await context.close();
    }
  }, TIMEOUT);

  it("promotes ephemeral screen from Settings -> Cloud desktop row", async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
    const page = await context.newPage();
    try {
      await page.goto(`${server.url}/?mock=1&desktop=ready&mock_desktop=env#/settings/desktop`, { waitUntil: "load" });

      const section = page.locator('[data-desktop-screens-section="1"]');
      await section.locator("button", { hasText: "屏幕区域与网络" }).click();
      expect(await section.textContent()).toContain("临时屏可转为长期屏幕，使用中屏幕只读展示。");

      const row = page.locator('[data-desktop-screen-row="ep-check01"]');
      await row.waitFor({ state: "visible" });
      await row.getByRole("button", { name: "转为长期" }).click();

      const dialog = page.locator(".desktop-promote-dialog");
      await dialog.waitFor({ state: "visible" });
      await dialog.locator("input").nth(0).fill("比价长期屏");
      await dialog.locator('button[type="submit"]').click();
      await dialog.waitFor({ state: "hidden" });

      await expect.poll(async () => (await row.textContent()) ?? "").toContain("已转为长期屏幕");
      expect(await row.textContent()).toContain("比价长期屏");
      expect(await row.getByRole("button", { name: "修改" }).count()).toBe(1);
    } finally {
      await context.close();
    }
  }, TIMEOUT);

  it("disables promote action on legacy image lacking screen-promote capability", async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
    const page = await context.newPage();
    try {
      await page.goto(`${server.url}/?mock=1&desktop=ready&mock_desktop=locale-only#/settings/desktop`, { waitUntil: "load" });

      const section = page.locator('[data-desktop-screens-section="1"]');
      await section.locator("button", { hasText: "屏幕区域与网络" }).click();

      const row = page.locator('[data-desktop-screen-row="ep-check01"]');
      await row.waitFor({ state: "visible" });
      expect(await row.getByRole("button", { name: "转为长期" }).isDisabled()).toBe(true);
    } finally {
      await context.close();
    }
  }, TIMEOUT);

  it("disables promote menu item in DesktopView on legacy image without screen-promote", async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
    const page = await context.newPage();
    try {
      const overlay = await openDesktopOverlay(page, "mock_desktop=legacy");
      await overlay.locator("button.desktop-open").click();
      await page.locator(".select-popup button", { hasText: "临时比价核验任务" }).click();
      await overlay.locator(".desktop-more-btn").click();
      const promoteItem = page.locator('#desktop-more-menu button[role="menuitem"]', { hasText: "转为长期屏幕" });
      await promoteItem.waitFor({ state: "visible" });
      expect(await promoteItem.isDisabled()).toBe(true);
      expect(await page.locator("#desktop-more-menu").textContent()).toContain("请升级 hob-desktop 镜像");
    } finally {
      await context.close();
    }
  }, TIMEOUT);
});
