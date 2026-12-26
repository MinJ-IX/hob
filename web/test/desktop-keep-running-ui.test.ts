import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { findChromeExecutable, launchTestBrowser, startTestVite, type TestViteServer } from "./chrome.ts";

const CHROME = findChromeExecutable();
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 390, height: 844 };
const TIMEOUT = 90_000;

let server: TestViteServer;
let browser: Browser;

beforeAll(async () => {
  if (!CHROME) return;
  server = await startTestVite("hob-desktop-keep-vite-");
  browser = await launchTestBrowser();
}, TIMEOUT);

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

async function newPage(viewport = DESKTOP, locale: "zh-CN" | "en" = "zh-CN"): Promise<Page> {
  const context = await browser.newContext({ viewport, locale: locale === "en" ? "en-US" : "zh-CN" });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  await page.addInitScript((loc) => {
    if (window !== window.top) return;
    try {
      localStorage.setItem("hob.push-prompt-dismissed", "1");
      if (loc === "en") localStorage.setItem("hob.locale", "en");
      else localStorage.removeItem("hob.locale");
    } catch { /* ignore sandboxed frame */ }
  }, locale);
  return page;
}

describe.skipIf(!CHROME)("极简云桌面「保持运行」对照版（真实浏览器集成验证）", () => {
  it("主屏/长期屏在「更多」菜单可切换且无看板/无新增顶栏按钮，临时屏不允许开启，与文件抽屉共存", async () => {
    const page = await newPage(DESKTOP);
    try {
      await page.goto(`${server.url}/?mock=1&mock_desktop=keep`, { waitUntil: "load" });
      await page.waitForSelector(".now-desk .now-screen");

      // 切到长期屏「项目演示后台」：右栏显示「独立登录 · 保持运行」且零横向截断
      await page.locator(".now-screen-tab", { hasText: "项目演示后台" }).click();
      await page.waitForFunction(() => document.querySelector(".now-desk .now-live-text")?.textContent === "独立登录 · 保持运行");
      const liveOverflow = await page.locator(".now-desk .now-live-text").evaluate((el) => el.scrollWidth - el.clientWidth);
      expect(liveOverflow).toBeLessThanOrEqual(0);

      // 打开全屏：顶栏唯一主按钮（接管），仅 3 颗中性图标按钮（文件/更多/关闭），无应用看板入口
      await page.locator('.now-desk button[aria-label="全屏查看云桌面"]').click();
      await page.waitForSelector(".desktop-overlay .desktop-bar");
      expect(await page.locator(".desktop-overlay .desktop-bar .hob-btn-primary").count()).toBe(1);
      expect(await page.locator(".desktop-overlay .desktop-bar .desktop-bar-btn").count()).toBe(3);
      expect(await page.locator(".desktop-keep-tag").textContent()).toContain("保持运行");

      // 文件抽屉打开时，「更多」菜单与抽屉共存，上方为保持运行开关 + 说明，分隔线下方为删除屏幕
      await page.locator(".desktop-files-btn").click();
      await page.waitForSelector("#desktop-files-drawer .desktop-file-row");
      await page.locator(".desktop-more-btn").click();
      await page.waitForSelector("#desktop-more-menu");
      expect(await page.locator("#desktop-files-drawer").count()).toBe(1);
      expect(await page.locator("#desktop-more-menu .amenu-sep").count()).toBe(1);
      const keepToggle = page.locator('#desktop-more-menu button[role="menuitemcheckbox"]');
      expect(await keepToggle.getAttribute("aria-checked")).toBe("true");
      expect(await keepToggle.textContent()).toContain("保持运行");
      expect(await keepToggle.textContent()).toContain("已开启");
      const noteText = await page.locator("#desktop-more-menu .desktop-more-note").textContent();
      expect(noteText).toContain("不因空闲休眠");
      expect(noteText).toContain("屏幕名额");
      expect(noteText).toContain("不立即停止进程");
      expect(noteText).not.toContain("自动恢复");
      expect(await page.locator('#desktop-more-menu button[role="menuitem"]', { hasText: "删除屏幕" }).count()).toBe(1);
      expect(await page.locator("#desktop-more-menu").textContent()).not.toContain("常驻应用");

      // 在菜单内点击关闭「保持运行」：菜单内变为已关闭，顶栏保持运行标签消失
      await keepToggle.click();
      await page.waitForFunction(() =>
        document.querySelector('#desktop-more-menu button[role="menuitemcheckbox"]')?.getAttribute("aria-checked") === "false",
      );
      expect(await page.locator(".desktop-keep-tag").count()).toBe(0);

      // 再次点击重新开启
      await keepToggle.click();
      await page.waitForFunction(() =>
        document.querySelector('#desktop-more-menu button[role="menuitemcheckbox"]')?.getAttribute("aria-checked") === "true",
      );
      expect(await page.locator(".desktop-keep-tag").count()).toBe(1);

      // Esc 关闭菜单，焦点回到「更多」按钮，且文件抽屉保持打开
      await page.keyboard.press("Escape");
      expect(await page.locator("#desktop-more-menu").count()).toBe(0);
      await page.waitForTimeout(180);
      expect(await page.evaluate(() => document.activeElement?.classList.contains("desktop-more-btn"))).toBe(true);
      expect(await page.locator("#desktop-files-drawer").count()).toBe(1);

      // 切到主屏（默认关闭）：「更多」菜单仅有「保持运行（已关闭）」，无分隔线、无删除屏幕
      await page.locator(".desktop-bar button.desktop-open").click();
      await page.locator(".select-popup button", { hasText: "主屏" }).click();
      expect(await page.locator(".desktop-keep-tag").count()).toBe(0);
      await page.locator(".desktop-more-btn").click();
      await page.waitForSelector("#desktop-more-menu");
      expect(await page.locator("#desktop-more-menu .amenu-sep").count()).toBe(0);
      expect(await page.locator('#desktop-more-menu button[role="menuitem"]').count()).toBe(0);
      expect(await page.locator('#desktop-more-menu button[role="menuitemcheckbox"]').getAttribute("aria-checked")).toBe("false");
      await page.locator('#desktop-more-menu button[role="menuitemcheckbox"]').click();
      await page.waitForFunction(() =>
        document.querySelector('#desktop-more-menu button[role="menuitemcheckbox"]')?.getAttribute("aria-checked") === "true",
      );
      expect(await page.locator(".desktop-keep-tag").count()).toBe(1);
      await page.keyboard.press("Escape");

      // 切到临时屏「文档站核查」：不允许开启保持运行，「更多」菜单有「转为长期屏幕」与「关闭临时屏」
      await page.locator(".desktop-bar button.desktop-open").click();
      await page.locator(".select-popup button", { hasText: "文档站核查" }).click();
      expect(await page.locator(".desktop-keep-tag").count()).toBe(0);
      await page.locator(".desktop-more-btn").click();
      await page.waitForSelector("#desktop-more-menu");
      expect(await page.locator('#desktop-more-menu button[role="menuitemcheckbox"]').count()).toBe(0);
      expect(await page.locator("#desktop-more-menu .amenu-sep").count()).toBe(1);
      expect(await page.locator('#desktop-more-menu button[role="menuitem"]', { hasText: "转为长期屏幕" }).count()).toBe(1);
      expect(await page.locator('#desktop-more-menu button[role="menuitem"]', { hasText: "关闭临时屏" }).count()).toBe(1);

      // 删除确认语义原样保留
      await page.locator('#desktop-more-menu button[role="menuitem"]', { hasText: "关闭临时屏" }).click();
      await page.waitForSelector(".desktop-delete-dialog");
      expect(await page.locator(".desktop-delete-dialog .gcreate-note").textContent()).toContain("立即停止并销毁该临时环境");
      await page.locator(".desktop-delete-dialog button", { hasText: "取消" }).click();
    } finally {
      await page.context().close();
    }
  }, TIMEOUT);

  it("旧镜像无入口，请求失败不假装成功，并发延迟禁用防重入，断线准确清理", async () => {
    // 1. 旧镜像不支持 screen-keep-running：主屏不显示「更多」按钮，长期屏仅有删除屏幕
    const legacyPage = await newPage(DESKTOP);
    try {
      await legacyPage.goto(`${server.url}/?mock=1&mock_desktop=keep-legacy`, { waitUntil: "load" });
      await legacyPage.waitForSelector(".now-desk .now-screen");
      await legacyPage.locator('.now-desk button[aria-label="全屏查看云桌面"]').click();
      await legacyPage.waitForSelector(".desktop-overlay .desktop-bar");
      expect(await legacyPage.locator(".desktop-more-btn").count()).toBe(0);
      expect(await legacyPage.locator(".desktop-keep-tag").count()).toBe(0);

      await legacyPage.locator(".desktop-bar button.desktop-open").click();
      await legacyPage.locator(".select-popup button", { hasText: "旧版演示屏" }).click();
      await legacyPage.waitForSelector(".desktop-more-btn");
      await legacyPage.locator(".desktop-more-btn").click();
      await legacyPage.waitForSelector("#desktop-more-menu");
      expect(await legacyPage.locator('#desktop-more-menu button[role="menuitemcheckbox"]').count()).toBe(0);
      expect(await legacyPage.locator('#desktop-more-menu button[role="menuitem"]', { hasText: "删除屏幕" }).count()).toBe(1);
    } finally {
      await legacyPage.context().close();
    }

    // 2. 请求失败：不乐观改状态，菜单内明确报错，切屏后错误不串到新屏
    const errPage = await newPage(DESKTOP);
    try {
      await errPage.goto(`${server.url}/?mock=1&mock_desktop=keep&mock_desktop_keep_error=1`, { waitUntil: "load" });
      await errPage.waitForSelector(".now-desk .now-screen");
      await errPage.locator(".now-screen-tab", { hasText: "项目演示后台" }).click();
      await errPage.locator('.now-desk button[aria-label="全屏查看云桌面"]').click();
      await errPage.locator(".desktop-more-btn").click();
      const toggle = errPage.locator('#desktop-more-menu button[role="menuitemcheckbox"]');
      expect(await toggle.getAttribute("aria-checked")).toBe("true");
      await toggle.click();
      await errPage.waitForSelector("#desktop-more-menu .desktop-more-err");
      expect(await errPage.locator("#desktop-more-menu .desktop-more-err").textContent()).toContain("未更改保持运行状态");
      // 状态仍然准确为已开启
      expect(await toggle.getAttribute("aria-checked")).toBe("true");
      expect(await errPage.locator(".desktop-keep-tag").count()).toBe(1);

      // 切到主屏后旧屏错误不串屏
      await errPage.locator(".desktop-bar button.desktop-open").click();
      await errPage.locator(".select-popup button", { hasText: "主屏" }).click();
      await errPage.locator(".desktop-more-btn").click();
      expect(await errPage.locator("#desktop-more-menu .desktop-more-err").count()).toBe(0);
    } finally {
      await errPage.context().close();
    }

    // 3. 并发请求与断线：请求中禁用开关防止重复点击，断线后移除保持运行入口不误显示
    const slowPage = await newPage(DESKTOP);
    try {
      await slowPage.goto(`${server.url}/?mock=1&mock_desktop=keep&mock_desktop_keep_delay=260`, { waitUntil: "load" });
      await slowPage.waitForSelector(".now-desk .now-screen");
      await slowPage.locator(".now-screen-tab", { hasText: "主屏" }).click();
      await slowPage.locator('.now-desk button[aria-label="全屏查看云桌面"]').click();
      await slowPage.locator(".desktop-more-btn").click();
      const toggle = slowPage.locator('#desktop-more-menu button[role="menuitemcheckbox"]');
      await toggle.click();
      expect(await toggle.isDisabled()).toBe(true);
      await slowPage.waitForFunction(() => {
        const el = document.querySelector<HTMLButtonElement>('#desktop-more-menu button[role="menuitemcheckbox"]');
        return Boolean(el && !el.disabled && el.getAttribute("aria-checked") === "true");
      });

      // 模拟断线：connected=false，隐藏保持运行入口与标签
      await slowPage.evaluate(() => {
        window.dispatchEvent(new CustomEvent("hob-mock-desktop", {
          detail: {
            screens: [],
            profiles: { hob: "hob" },
            catalog: [{ id: "hob", assistantId: "hob", kind: "primary", loginIsolation: "shared", keepRunning: true }],
            users: {},
            connected: false,
            capabilities: ["screen-delete", "screen-isolation", "screen-ephemeral", "screen-files", "screen-keep-running"],
          },
        }));
      });
      await slowPage.waitForFunction(() => document.querySelectorAll(".desktop-keep-tag").length === 0);
      expect(await slowPage.locator(".desktop-more-btn").count()).toBe(0);
    } finally {
      await slowPage.context().close();
    }
  }, TIMEOUT);

  it("QA t-0e2j 回归：当前临时屏从非空 catalog 卸载时幂等处理、零更新深度循环警告，可切回主屏", async () => {
    const page = await newPage(DESKTOP);
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error" || /Maximum update depth/i.test(msg.text())) consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));

    try {
      await page.goto(`${server.url}/?mock=1&mock_desktop=keep`, { waitUntil: "load" });
      await page.waitForSelector(".now-desk .now-screen");
      await page.locator(".now-screen-tab", { hasText: "文档站核查" }).click();
      await page.locator('.now-desk button[aria-label="全屏查看云桌面"]').click();
      await page.waitForSelector(".desktop-overlay .desktop-bar");

      // 从非空 catalog 卸载当前临时屏 ep-task01，并重复推送多次快照
      await page.evaluate(() => {
        const payload = {
          screens: [
            { id: "hob", running: true, browserRunning: true, viewers: 0, lastActiveAt: null, keepRunning: false },
            { id: "sc-demo01", running: true, browserRunning: true, viewers: 0, lastActiveAt: null, isolated: true, keepRunning: true },
          ],
          profiles: { hob: "hob" },
          catalog: [
            { id: "hob", assistantId: "hob", kind: "primary", loginIsolation: "shared" },
            { id: "sc-demo01", assistantId: "hob", kind: "named", name: "项目演示后台", loginIsolation: "isolated", keepRunning: true },
          ],
          users: {},
          connected: true,
          capabilities: ["screen-delete", "screen-isolation", "screen-ephemeral", "screen-files", "screen-keep-running"],
        };
        window.dispatchEvent(new CustomEvent("hob-mock-desktop", { detail: payload }));
        setTimeout(() => window.dispatchEvent(new CustomEvent("hob-mock-desktop", { detail: { ...payload } })), 40);
      });

      await page.waitForSelector(".desktop-vanished");
      expect(await page.locator(".desktop-vanished").textContent()).toContain("该临时屏幕已随任务结束关闭");
      await page.waitForTimeout(200);
      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);

      // 切回主屏恢复正常
      await page.locator(".desktop-vanished button", { hasText: "切回主屏" }).click();
      await page.waitForFunction(() => document.querySelectorAll(".desktop-vanished").length === 0);
      expect(await page.locator(".desktop-primary-btn").isDisabled()).toBe(false);
    } finally {
      await page.context().close();
    }
  }, TIMEOUT);

  it("窄屏 900px 内嵌接管、手机 390px（中/英文）顶栏与菜单零溢出且保持运行交互正常", async () => {
    // 1. 窄屏 900×900 内嵌接管 + 保持运行已开启 + 菜单展开
    const narrowPage = await newPage({ width: 900, height: 900 });
    try {
      await narrowPage.goto(`${server.url}/?mock=1&mock_desktop=keep`, { waitUntil: "load" });
      await narrowPage.waitForSelector(".now-desk .now-screen");
      await narrowPage.locator(".now-screen-tab", { hasText: "项目演示后台" }).click();
      await narrowPage.locator(".now-desk .now-btn", { hasText: "接管" }).click();
      await narrowPage.waitForSelector(".desktop-overlay.embedded .desktop-more-btn");
      expect(await narrowPage.locator(".desktop-overlay.embedded .desktop-keep-tag").count()).toBe(1);

      const barCheck = await narrowPage.locator(".desktop-overlay.embedded").evaluate((root) => {
        const acts = root.querySelector<HTMLElement>(".desktop-bar-acts")!;
        const filesBtn = root.querySelector<HTMLElement>(".desktop-files-btn")!.getBoundingClientRect();
        const primaryBtn = root.querySelector<HTMLElement>(".desktop-primary-btn")!.getBoundingClientRect();
        const closeBtn = root.querySelector<HTMLElement>(".desktop-close-btn")!.getBoundingClientRect();
        return {
          overflowX: acts.scrollWidth - acts.clientWidth,
          sameRow: Math.abs(filesBtn.top - primaryBtn.top) <= 2 && Math.abs(primaryBtn.top - closeBtn.top) <= 2,
        };
      });
      expect(barCheck.overflowX).toBeLessThanOrEqual(1);
      expect(barCheck.sameRow).toBe(true);

      await narrowPage.locator(".desktop-overlay.embedded .desktop-more-btn").click();
      await narrowPage.waitForSelector("#desktop-more-menu");
      const menuRect = await narrowPage.locator("#desktop-more-menu").evaluate((el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, vw: window.innerWidth };
      });
      expect(menuRect.left).toBeGreaterThanOrEqual(0);
      expect(menuRect.right).toBeLessThanOrEqual(menuRect.vw);
    } finally {
      await narrowPage.context().close();
    }

    // 2. 手机 390×844（中/英文）
    for (const locale of ["zh-CN", "en"] as const) {
      const mobilePage = await newPage(MOBILE, locale);
      try {
        await mobilePage.goto(`${server.url}/?mock=1&mock_desktop=keep#/chat/hob`, { waitUntil: "load" });
        const infoTitle = locale === "en" ? "Assistant info" : "助手信息";
        await mobilePage.waitForSelector(`.mpane.chat button[title="${infoTitle}"]`);
        await mobilePage.locator(`.mpane.chat button[title="${infoTitle}"]`).click();
        await mobilePage.waitForSelector(".now-desk .now-screen");
        const tabLabel = locale === "en" ? "Staging Console" : "项目演示后台";
        await mobilePage.locator(".now-screen-tab", { hasText: tabLabel }).click();
        const fullLabel = locale === "en" ? "View cloud desktop full screen" : "全屏查看云桌面";
        await mobilePage.locator(`.now-desk .now-btn[aria-label="${fullLabel}"]`).click();
        await mobilePage.waitForSelector(".desktop-overlay .desktop-more-btn");

        const layout = await mobilePage.locator(".desktop-overlay").evaluate((root) => {
          const bar = root.querySelector<HTMLElement>(".desktop-bar")!;
          const acts = root.querySelector<HTMLElement>(".desktop-bar-acts")!;
          return {
            barOverflow: bar.scrollWidth - bar.clientWidth,
            actsOverflow: acts.scrollWidth - acts.clientWidth,
          };
        });
        expect(layout.barOverflow).toBeLessThanOrEqual(0);
        expect(layout.actsOverflow).toBeLessThanOrEqual(0);

        await mobilePage.locator(".desktop-more-btn").click();
        await mobilePage.waitForSelector("#desktop-more-menu");
        const toggle = mobilePage.locator('#desktop-more-menu button[role="menuitemcheckbox"]');
        expect(await toggle.getAttribute("aria-checked")).toBe("true");
        if (locale === "en") {
          expect(await toggle.textContent()).toContain("Keep running");
          expect(await toggle.textContent()).toContain("On");
        } else {
          expect(await toggle.textContent()).toContain("保持运行");
          expect(await toggle.textContent()).toContain("已开启");
        }
      } finally {
        await mobilePage.context().close();
      }
    }
  }, TIMEOUT);
});

describe.skipIf(!CHROME)("云桌面自动展开时接管", () => {
  it.each(["右栏", "全屏", "无接管"])("助手断开时保留用户操作，结束后自动收起（%s）", async (mode) => {
    const page = await newPage();
    // 接管会断开助手的浏览器连接，此时画面仍在，只有使用者列表变空。
    const activity = (active: boolean) => page.evaluate(async (busy) => {
      window.dispatchEvent(new CustomEvent("hob-mock-desktop", { detail: {
        screens: [{ id: "hob", running: true, browserRunning: true, viewers: 0, lastActiveAt: null }],
        profiles: { hob: "hob" },
        catalog: [{ id: "hob", assistantId: "hob", kind: "primary", loginIsolation: "shared" }],
        users: busy ? { hob: [{ assistantId: "hob", place: {} }] } : {},
        connected: true,
      } }));
      await new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));
    }, active);
    try {
      await page.goto(`${server.url}/?mock=1&desktop=ready`, { waitUntil: "load" });
      const mini = page.locator(".now-desk .now-screen");
      await mini.waitFor({ timeout: 8_000 });
      await activity(false);
      await activity(true);
      await page.locator(".focus-head .focus-take").waitFor({ timeout: 4_000 });
      if (mode === "无接管") {
        await activity(false);
        await mini.waitFor({ timeout: 4_000 });
        return;
      }
      if (mode === "全屏") {
        await page.locator('.focus-head [aria-label="全屏查看云桌面"]').click();
        await page.locator(".desktop-overlay .desktop-primary-btn").click();
      } else {
        await page.locator(".focus-head .focus-take").click();
      }
      const overlay = page.locator(".desktop-overlay");
      const handBack = overlay.getByRole("button", { name: "交还", exact: true });
      await handBack.waitFor({ timeout: 4_000 });
      const before = await overlay.elementHandle();
      await activity(false);
      await activity(false);
      expect(await before!.evaluate((el) => el.isConnected)).toBe(true);
      expect(await handBack.isVisible()).toBe(true);
      await handBack.click();
      await overlay.locator(".desktop-close-btn").click();
      await mini.waitFor({ timeout: 4_000 });
    } finally {
      await page.context().close();
    }
  }, TIMEOUT);
});
