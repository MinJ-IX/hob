import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser, startTestVite, type TestViteServer } from "./chrome.ts";

let server: TestViteServer;
let browser: Browser;
let base: string;
const TIMEOUT = 90_000;

beforeAll(async () => {
  server = await startTestVite("hob-t8-safety-vite-");
  base = server.url;
  browser = await launchTestBrowser();
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

async function openPage(
  url: string,
  options: Parameters<Browser["newContext"]>[0],
): Promise<{ context: Awaited<ReturnType<Browser["newContext"]>>; page: Page }> {
  const context = await browser.newContext(options);
  const page = await context.newPage();
  page.setDefaultTimeout(60_000);
  await page.addInitScript(() => localStorage.setItem("hob.push-prompt-dismissed", "1"));
  await page.goto(url, { waitUntil: "load" });
  return { context, page };
}

describe("505 T8 防误操作与失败恢复", () => {
  it("C28: 195px 窄任务卡下确认停止与取消按钮不裁切且完整在卡内", async () => {
    const { context, page } = await openPage(
      `${base}/?mock=1&scene=job-after&lang=zh-CN`,
      { viewport: { width: 195, height: 600 }, locale: "zh-CN", isMobile: true, hasTouch: true },
    );
    try {
      const card = page.locator(".b.jobcard").filter({ has: page.locator(".job-stop") }).first();
      const stopBtn = card.locator(".job-stop");
      await stopBtn.waitFor();
      await stopBtn.click();
      const cancelBtn = card.locator(".job-stop-cancel");
      await cancelBtn.waitFor();
      const bounds = await card.evaluate((el) => {
        const cardRect = el.getBoundingClientRect();
        const stop = el.querySelector(".job-stop")!.getBoundingClientRect();
        const cancel = el.querySelector(".job-stop-cancel")!.getBoundingClientRect();
        return {
          cardLeft: cardRect.left,
          cardRight: cardRect.right,
          stopLeft: stop.left,
          stopRight: stop.right,
          cancelLeft: cancel.left,
          cancelRight: cancel.right,
          gap: cancel.top - stop.bottom,
        };
      });
      expect(bounds.stopLeft).toBeGreaterThanOrEqual(bounds.cardLeft - 1);
      expect(bounds.stopRight).toBeLessThanOrEqual(bounds.cardRight + 1);
      expect(bounds.cancelLeft).toBeGreaterThanOrEqual(bounds.cardLeft - 1);
      expect(bounds.cancelRight).toBeLessThanOrEqual(bounds.cardRight + 1);
      expect(bounds.gap).toBeGreaterThanOrEqual(6);
    } finally {
      await context.close();
    }
  }, TIMEOUT);

  it("C29: 连续取消两项关注 7 秒后仍在原位且区分目标，仅恢复第二项不影响第一项，可显式收起", async () => {
    const { context, page } = await openPage(
      `${base}/?mock=1&scene=s1&lang=zh-CN#/feed`,
      { viewport: { width: 390, height: 844 }, locale: "zh-CN", isMobile: true, hasTouch: true },
    );
    try {
      await page.locator(".feed-watch-entry").click();
      await page.locator(".watch-item").first().waitFor();
      const initialTargets = await page.locator(".watch-item .watch-target").allTextContents();
      expect(initialTargets.length).toBeGreaterThanOrEqual(2);
      const firstTarget = initialTargets[0]!;
      const secondTarget = initialTargets[1]!;

      // 连续取消前两项
      await page.locator(".watch-item:not(.watch-item-removed)").first().locator("button", { hasText: "取消关注" }).click();
      await page.locator(".watch-item:not(.watch-item-removed)").first().locator("button", { hasText: "取消关注" }).click();

      // 等待超过 7 秒，两条恢复入口均仍在
      await page.waitForTimeout(7100);
      const removedRows = page.locator(".watch-item-removed");
      expect(await removedRows.count()).toBe(2);
      const removedTargets = await removedRows.locator(".watch-target").allTextContents();
      expect(removedTargets).toContain(firstTarget);
      expect(removedTargets).toContain(secondTarget);

      // 单独恢复第二项，第一项恢复入口不受影响
      const secondRow = page.locator(".watch-item-removed").filter({ hasText: secondTarget });
      await secondRow.getByRole("button", { name: new RegExp(`恢复关注.*${secondTarget.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) }).click();
      await page.waitForFunction((target) => {
        return [...document.querySelectorAll(".watch-item:not(.watch-item-removed) .watch-target")]
          .some((el) => el.textContent === target);
      }, secondTarget);
      expect(await page.locator(".watch-item-removed").count()).toBe(1);
      expect(await page.locator(".watch-item-removed .watch-target").textContent()).toBe(firstTarget);

      // 显式收起第一项恢复入口
      await page.locator(".watch-item-removed").getByRole("button", { name: /收起/ }).click();
      expect(await page.locator(".watch-item-removed").count()).toBe(0);
    } finally {
      await context.close();
    }
  }, TIMEOUT);

  it("H02: 存储设置立即清理无论自动清理是否开启均先弹窗确认，取消不执行、确认才执行", async () => {
    const { context, page } = await openPage(
      `${base}/?mock=1&scene=s1&lang=zh-CN#/settings/storage`,
      { viewport: { width: 390, height: 844 }, locale: "zh-CN", isMobile: true, hasTouch: true },
    );
    try {
      const cleanupBtn = page.locator(".sb-cleanup-foot button", { hasText: "立即清理" });
      await cleanupBtn.waitFor();
      await cleanupBtn.click();

      const dialog = page.locator(".gcreate[role='dialog']");
      await dialog.waitFor();
      const dialogText = await dialog.textContent();
      expect(dialogText).toContain("将保留");
      expect(dialogText).toContain("无法撤销");
      expect(dialogText).not.toMatch(/预计释放|1\.7/);

      // 取消：不执行清理
      await dialog.getByRole("button", { name: "取消" }).click();
      expect(await dialog.count()).toBe(0);
      expect(await page.locator(".sb-cleanup-foot .okline").count()).toBe(0);

      // 再打开并按 Esc：同样不执行
      await cleanupBtn.click();
      await dialog.waitFor();
      await page.keyboard.press("Escape");
      expect(await dialog.count()).toBe(0);
      expect(await page.locator(".sb-cleanup-foot .okline").count()).toBe(0);

      // 确认清理：执行一次
      await cleanupBtn.click();
      await dialog.waitFor();
      await dialog.getByRole("button", { name: "确认清理" }).click();
      await page.locator(".sb-cleanup-foot .okline").waitFor();
    } finally {
      await context.close();
    }
  }, TIMEOUT);

  it("H05: 手机缩略图直达全屏只看，桌面点缩略图展开侧栏（不再渲染灰框打断提示条）", async () => {
    const { context, page } = await openPage(
      `${base}/?mock=1&scene=readme-desktop&desktop=ready&lang=zh-CN`,
      { viewport: { width: 390, height: 844 }, locale: "zh-CN", isMobile: true, hasTouch: true },
    );
    try {
      await page.locator(".mhead button[aria-label='详情'], .mhead button[title='详情'], .chead .hob-icon-btn").last().click();
      await page.locator(".now-screen").waitFor();

      // 缩略图不再渲染灰框打断提示条
      expect(await page.locator(".now-take-warn").count()).toBe(0);

      // 手机点缩略图主体进入全屏只看（不直接接管）
      const hitLabel = await page.locator(".now-hit").getAttribute("aria-label");
      expect(hitLabel).toBe("全屏查看云桌面");
      await page.locator(".now-hit").click();
      await page.locator(".desktop-overlay").waitFor();
      expect(await page.locator(".desktop-bar .hob-tag").first().textContent()).toBe("只看");
      expect(await page.locator(".desktop-primary-btn").textContent()).toBe("接管");

      // 桌面对照：点缩略图主体展开侧栏而非全屏，也不渲染灰框提示条
      const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
      const desktopPage = await desktopCtx.newPage();
      await desktopPage.addInitScript(() => localStorage.setItem("hob.push-prompt-dismissed", "1"));
      await desktopPage.goto(`${base}/?mock=1&scene=readme-desktop&desktop=ready&lang=zh-CN`, { waitUntil: "load" });
      await desktopPage.locator(".now-screen").waitFor();
      expect(await desktopPage.locator(".now-hit").getAttribute("aria-label")).toBe("在侧栏展开");
      await desktopPage.locator(".now-hit").click();
      await desktopPage.locator(".focus-head").waitFor();
      expect(await desktopPage.locator(".now-take-warn").count()).toBe(0);
      expect(await desktopPage.locator(".desktop-overlay").count()).toBe(0);
      await desktopCtx.close();
    } finally {
      await context.close();
    }
  }, TIMEOUT);

  it("M03: 大图和文件正文 503 失败后支持原位重试，仅重新请求当前资源，保留翻页与下载", async () => {
    const { context, page } = await openPage(
      `${base}/?mock=1&scene=bubbles&lang=zh-CN`,
      { viewport: { width: 390, height: 844 }, locale: "zh-CN", isMobile: true, hasTouch: true },
    );
    try {
      let mdFailsLeft = 2;
      let mdRequests = 0;
      await page.route((url) => decodeURIComponent(url.pathname).endsWith("/火星日落示意图.md"), (route) => {
        mdRequests += 1;
        if (mdFailsLeft > 0) {
          mdFailsLeft -= 1;
          return route.fulfill({ status: 503, contentType: "text/plain", body: "unavailable" });
        }
        return route.fulfill({ status: 200, contentType: "text/markdown; charset=utf-8", body: "# 已恢复\n\n正文加载成功。" });
      });

      await page.locator(".filecard", { hasText: "火星日落示意图.md" }).click();
      const bodyErr = page.locator(".fp-body .hob-error-state");
      await bodyErr.waitFor();
      expect(await bodyErr.textContent()).toContain("503");
      expect(await page.locator(".fphead a[download]").isVisible()).toBe(true);

      // 第一次重试仍 503，继续报错
      await bodyErr.getByRole("button", { name: "重试" }).click();
      await page.waitForFunction(() => Boolean(document.querySelector(".fp-body .hob-error-state")));
      expect(mdRequests).toBe(2);

      // 第二次重试返回 200，正常展示
      await bodyErr.getByRole("button", { name: "重试" }).click();
      await page.locator(".fp-md", { hasText: "正文加载成功" }).waitFor();
      expect(mdRequests).toBe(3);

      // 测大图失败重试（新开 image-viewer 场景并预先拦截，避免文档内图片缓存复用）
      const ivCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: "zh-CN", isMobile: true, hasTouch: true });
      const ivPage = await ivCtx.newPage();
      ivPage.setDefaultTimeout(60_000);
      await ivPage.addInitScript(() => localStorage.setItem("hob.push-prompt-dismissed", "1"));
      let failImg1 = true;
      let img1Requests = 0;
      let img2Requests = 0;
      const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/j0kAAAAASUVORK5CYII=", "base64");
      await ivPage.route("**/mock/photo.jpg", (route) => {
        img1Requests += 1;
        if (failImg1) {
          return route.fulfill({ status: 503, headers: { "cache-control": "no-store" }, contentType: "text/plain", body: "unavailable" });
        }
        return route.fulfill({ status: 200, headers: { "cache-control": "no-store" }, contentType: "image/png", body: png });
      });
      await ivPage.route("**/mock/photo2.jpg", (route) => {
        img2Requests += 1;
        return route.fulfill({ status: 200, contentType: "image/png", body: png });
      });
      await ivPage.goto(`${base}/?mock=1&scene=image-viewer&lang=zh-CN`, { waitUntil: "load" });
      await ivPage.locator("button.imgcard").first().click();
      const ivError = ivPage.locator(".iv-error-box");
      await ivError.waitFor();
      expect(await ivError.textContent()).toContain("图片未能加载，请稍后重试");
      // 翻页按钮保持可用且实际命中未被错误遮罩拦截
      expect(await ivPage.locator(".iv-nav.next").isEnabled()).toBe(true);
      const nextHitsButton = await ivPage.evaluate(() => {
        const next = document.querySelector(".iv-nav.next");
        if (!next) return false;
        const r = next.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return Boolean(hit && next.contains(hit));
      });
      expect(nextHitsButton).toBe(true);

      // 第一次重试仍返回 503，持续报错
      const reqsBefore1 = img1Requests;
      const reqsOtherBefore1 = img2Requests;
      await Promise.all([
        ivPage.waitForResponse((res) => res.url().endsWith("/mock/photo.jpg") && res.status() === 503),
        ivError.getByRole("button", { name: "重试" }).click(),
      ]);
      await ivError.waitFor();
      expect(img1Requests).toBe(reqsBefore1 + 1);
      expect(img2Requests).toBe(reqsOtherBefore1);

      // 第二次重试返回 200，正常展示
      failImg1 = false;
      const reqsBefore2 = img1Requests;
      const reqsOtherBefore2 = img2Requests;
      await Promise.all([
        ivPage.waitForResponse((res) => res.url().endsWith("/mock/photo.jpg") && res.status() === 200),
        ivError.getByRole("button", { name: "重试" }).click(),
      ]);
      await ivPage.waitForFunction(() => !document.querySelector(".iv-error-box") && Boolean(document.querySelector(".iv-img")));
      expect(img1Requests).toBe(reqsBefore2 + 1);
      expect(img2Requests).toBe(reqsOtherBefore2);

      // 翻页仍可正常切到下一张
      const beforeCount = (await ivPage.locator(".iv-count").textContent())?.trim() ?? "";
      const beforeIndex = Number(beforeCount.split("/")[0]?.trim());
      await ivPage.locator(".iv-nav.next").click();
      await ivPage.waitForFunction((expected) => {
        const text = document.querySelector(".iv-count")?.textContent?.trim() ?? "";
        return text.startsWith(`${expected} /`);
      }, beforeIndex + 1);
      await ivCtx.close();
    } finally {
      await context.close();
    }
  }, TIMEOUT);
});
