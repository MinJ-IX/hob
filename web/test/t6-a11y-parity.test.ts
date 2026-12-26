import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser, startTestVite, type TestViteServer } from "./chrome.ts";

let server: TestViteServer;
let browser: Browser;
let base: string;
const TIMEOUT = 90_000;

beforeAll(async () => {
  server = await startTestVite("hob-t6-a11y-vite-");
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
  page.setDefaultTimeout(30_000);
  await page.addInitScript(() => localStorage.setItem("hob.push-prompt-dismissed", "1"));
  await page.goto(url, { waitUntil: "load" });
  return { context, page };
}

describe("505 T6 让读屏结果与画面一致 (C18–C23)", () => {
  it("C18: 推荐提问为 ul > li > button 有名按钮，只读待办不含假按钮", async () => {
    for (const lang of ["zh-CN", "en"] as const) {
      const { context, page } = await openPage(
        `${base}/?mock=1&scene=assistant-topics&lang=${lang}#/chat/planner/topic/tp-move`,
        { viewport: { width: 390, height: 844 }, locale: lang, isMobile: true, hasTouch: true },
      );
      try {
        const strip = page.locator(".followup-strip").first();
        await strip.waitFor();
        const structure = await strip.evaluate((el) => ({
          tag: el.tagName,
          liCount: el.querySelectorAll(":scope > li").length,
          btnCount: el.querySelectorAll(":scope > li > button").length,
        }));
        expect(structure.tag).toBe("UL");
        expect(structure.liCount).toBeGreaterThan(0);
        expect(structure.btnCount).toBe(structure.liCount);
        const snap = await strip.ariaSnapshot();
        const buttonLines = snap.split("\n").filter((line) => line.includes("- button "));
        expect(buttonLines.length).toBe(structure.btnCount);
        expect(snap).toContain(lang === "zh-CN" ? "推荐提问" : "Follow-up suggestions");
      } finally {
        await context.close();
      }

      const todoCtx = await openPage(
        `${base}/?mock=1&scene=readme-mobile-todos&lang=${lang}#/group/t-readme`,
        { viewport: { width: 390, height: 844 }, locale: lang, isMobile: true, hasTouch: true },
      );
      try {
        const toggle = todoCtx.page.locator(".todobar").first();
        await toggle.waitFor();
        await toggle.click();
        const list = todoCtx.page.locator(".todo-list").first();
        await list.waitFor();
        expect(await list.locator("button").count()).toBe(0);
        const snap = await list.ariaSnapshot();
        expect(snap).not.toContain("- button ");
        expect(snap).toContain(lang === "zh-CN" ? "已完成" : "Done");
      } finally {
        await todoCtx.context.close();
      }
    }
  }, TIMEOUT);

  it("C19: 搜索框、外观6组、设置字段、思考档、密码页、应用复制与头像22格均有清晰唯一AX名", async () => {
    for (const lang of ["zh-CN", "en"] as const) {
      // 1. 知识库、市场、收藏搜索框
      for (const route of [
        { scene: "readme-knowledge", hash: "#/knowledge", sel: ".knowledge-search input" },
        { scene: "readme-plugins", hash: "#/plugins/market", sel: ".plugin-search input" },
        { scene: "s1&starsDemo=1", hash: "#/stars", sel: ".knowledge-search input" },
      ]) {
        const { context, page } = await openPage(`${base}/?mock=1&scene=${route.scene}&lang=${lang}${route.hash}`, { viewport: { width: 1440, height: 900 }, locale: lang });
        try {
          const input = page.locator(route.sel).first();
          await input.waitFor();
          const ariaLabel = await input.getAttribute("aria-label");
          expect(ariaLabel?.trim().length ?? 0).toBeGreaterThan(0);
          const snap = await input.ariaSnapshot();
          expect(snap).toMatch(/textbox ".+"/);
        } finally {
          await context.close();
        }
      }

      // 2. 外观 6 个 radiogroup 全有名
      {
        const { context, page } = await openPage(`${base}/?mock=1&scene=s1&lang=${lang}#/settings/appearance`, { viewport: { width: 1440, height: 900 }, locale: lang });
        try {
          await page.locator(".palettes").waitFor();
          const groupNames = await page.evaluate(() =>
            [...document.querySelectorAll('[role="radiogroup"]')].map((el) => {
              const direct = el.getAttribute("aria-label")?.trim();
              if (direct) return direct;
              const by = el.getAttribute("aria-labelledby");
              return by ? document.getElementById(by)?.textContent?.trim() ?? "" : "";
            }),
          );
          expect(groupNames.length).toBeGreaterThanOrEqual(4);
          for (const name of groupNames) expect(name.length).toBeGreaterThan(0);
          expect(new Set(groupNames).size).toBe(groupNames.length);
        } finally {
          await context.close();
        }
      }

      // 3. 头像全家福 22 格全有唯一 AX 名
      {
        const { context, page } = await openPage(`${base}/?mock=1&scene=s1&lang=${lang}#/settings/appearance/series/animals-flat`, { viewport: { width: 1440, height: 900 }, locale: lang });
        try {
          const grid = page.locator(".series-family");
          await grid.waitFor();
          const labels = await grid.locator(".series-cell").evaluateAll((els) => els.map((el) => el.getAttribute("aria-label")?.trim() ?? ""));
          expect(labels.length).toBeGreaterThanOrEqual(18);
          for (const label of labels) {
            expect(label.length).toBeGreaterThan(0);
            if (lang === "en") expect(label).not.toContain("、");
          }
          expect(new Set(labels).size).toBe(labels.length);
        } finally {
          await context.close();
        }
      }
    }

    // 4. 通用设置（称呼/语言/其他/不走代理）、图像生成、Webhook、思考档、应用复制、密码页
    {
      const { context, page } = await openPage(`${base}/?mock=1&scene=s1&lang=zh-CN#/settings/general`, { viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
      try {
        await page.locator("label", { hasText: "称呼" }).waitFor();
        const names = await page.evaluate(() => {
          const find = (text: string) => {
            const label = [...document.querySelectorAll("label")].find((el) => el.textContent?.trim() === text);
            const id = label?.getAttribute("for");
            return id ? document.getElementById(id)?.tagName : null;
          };
          return {
            noProxy: find("不走代理的地址"),
            aboutName: find("称呼"),
            aboutLang: find("语言"),
            aboutNotes: find("其他"),
          };
        });
        expect(names.noProxy).toBe("INPUT");
        expect(names.aboutName).toBe("INPUT");
        expect(names.aboutLang).toBe("INPUT");
        expect(names.aboutNotes).toBe("TEXTAREA");
      } finally {
        await context.close();
      }
    }

    {
      const { context, page } = await openPage(`${base}/?mock=1&scene=s1&lang=zh-CN#/settings/image`, { viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
      try {
        await page.locator('[role="radiogroup"]').first().waitFor();
        const sourceLabel = await page.locator('[role="radiogroup"]').first().evaluate((el) => {
          const by = el.getAttribute("aria-labelledby");
          return by ? document.getElementById(by)?.textContent?.trim() ?? "" : "";
        });
        expect(sourceLabel).toBe("生成方式");
        await page.getByRole("radio", { name: "OpenAI 兼容接口" }).click();
        await page.locator("label", { hasText: "服务地址" }).waitFor();
        const snap = await page.locator(".formcard").ariaSnapshot();
        expect(snap).toContain('textbox "服务地址"');
        expect(snap).toContain('textbox "模型名称"');
        expect(snap).toContain('textbox "API Key"');
      } finally {
        await context.close();
      }
    }

    {
      const { context, page } = await openPage(`${base}/?mock=1&scene=s1&lang=zh-CN#/settings/webhooks`, { viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
      try {
        await page.locator(".wh-limit-input").first().waitFor();
        const limitLabels = await page.locator(".wh-limit-input").evaluateAll((els) => els.map((el) => el.getAttribute("aria-label") ?? ""));
        expect(limitLabels.length).toBeGreaterThanOrEqual(1);
        for (const lbl of limitLabels) expect(lbl).not.toBe("总并发上限");
        expect(new Set(limitLabels).size).toBe(limitLabels.length);
        await page.getByRole("button", { name: "新建" }).first().click();
        const form = page.locator(".wh-form").first();
        await form.waitFor();
        const spinSnap = await form.locator('input[type="number"]').ariaSnapshot();
        expect(spinSnap).toContain("未完成任务数上限");
        const rgNames = await form.locator('[role="radiogroup"]').evaluateAll((els) =>
          els.map((el) => {
            const by = el.getAttribute("aria-labelledby");
            return by ? document.getElementById(by)?.textContent?.trim() ?? "" : "";
          }),
        );
        expect(rgNames).toEqual(["收到后的操作", "发送方身份验证"]);
      } finally {
        await context.close();
      }
    }

    {
      const { context, page } = await openPage(`${base}/?mock=1&scene=s1&lang=zh-CN#/settings/apps`, { viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
      try {
        const copyBtns = page.locator(".app-config-head button");
        await copyBtns.first().waitFor();
        const copyLabels = await copyBtns.evaluateAll((els) => els.map((el) => el.getAttribute("aria-label")?.trim() ?? ""));
        expect(copyLabels.length).toBe(6);
        for (const lbl of copyLabels) expect(lbl).toMatch(/^复制：.+/);
        expect(new Set(copyLabels).size).toBe(6);
      } finally {
        await context.close();
      }
    }

    {
      const { context, page } = await openPage(`${base}/?mock=1&scene=s1&lang=zh-CN#/settings/passwords`, { viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
      try {
        await page.getByRole("textbox", { name: "搜索名称、用户名或网址" }).waitFor();
        const rows = page.locator("button.pw-row");
        await rows.first().waitFor();
        const names = (await Promise.all((await rows.all()).map((row) => row.ariaSnapshot()))).map((name) => name.trim());
        expect(names.length).toBeGreaterThanOrEqual(6);
        for (const name of names) expect(name).toMatch(/^- button ".+"$/);
        expect(new Set(names).size).toBe(names.length);
      } finally {
        await context.close();
      }
    }

    {
      const { context, page } = await openPage(`${base}/?mock=1&scene=s1&lang=zh-CN#/settings/providers`, { viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
      try {
        await page.getByRole("button", { name: /我的代理/ }).click();
        const gpt = page.locator(".provider-model").filter({ hasText: "GPT X" });
        await gpt.waitFor();
        await gpt.locator(".provider-model-label").click();
        const thinkToggle = gpt.locator(".think-levels > .disclosure-row");
        await thinkToggle.waitFor();
        await thinkToggle.click();
        const thinkInputs = gpt.locator(".thinkrow input.ttext");
        await thinkInputs.first().waitFor();
        const labels = await thinkInputs.evaluateAll((els) =>
          els.map((el) => {
            const id = el.getAttribute("id");
            return id ? document.querySelector(`label[for="${id}"]`)?.textContent?.trim() ?? "" : "";
          }),
        );
        expect(labels.length).toBeGreaterThanOrEqual(2);
        for (const lbl of labels) expect(lbl.length).toBeGreaterThan(0);
        expect(new Set(labels).size).toBe(labels.length);
        const firstDesc = await thinkInputs.first().getAttribute("aria-describedby");
        expect(firstDesc).toBeTruthy();
        const hint = await page.evaluate((id) => id ? document.getElementById(id)?.textContent?.trim() ?? "" : "", firstDesc);
        expect(hint).toContain("留空则按服务商协议的默认值发送");
      } finally {
        await context.close();
      }
    }
  }, TIMEOUT);

  it("C20: 访问权限、市场分类、右栏页签、代表色与可分派模型选中态进入 AX 树", async () => {
    // 访问权限三选一 (Apps)
    {
      const { context, page } = await openPage(`${base}/?mock=1&scene=readme-apps&lang=zh-CN#/apps/ledger`, { viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
      try {
        const rg = page.locator(".app-seg");
        await rg.waitFor();
        expect(await rg.getAttribute("role")).toBe("radiogroup");
        const checked = await rg.locator('[role="radio"][aria-checked="true"]').count();
        expect(checked).toBe(1);
        const total = await rg.locator('[role="radio"]').count();
        expect(total).toBe(3);
      } finally {
        await context.close();
      }
    }

    // 市场分类筛选 (Plugins)
    {
      const { context, page } = await openPage(`${base}/?mock=1&scene=readme-plugins&lang=zh-CN#/plugins/market`, { viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
      try {
        const bar = page.locator(".plugin-category-filter");
        await bar.waitFor();
        expect(await bar.locator('button[aria-pressed="true"]').count()).toBe(1);
        const second = bar.locator("button").nth(1);
        await second.click();
        expect(await second.getAttribute("aria-pressed")).toBe("true");
        expect(await bar.locator('button[aria-pressed="true"]').count()).toBe(1);
      } finally {
        await context.close();
      }
    }

    // 右栏页签 (PanelRootDetails)
    {
      const { context, page } = await openPage(`${base}/?mock=1&scene=s1&lang=zh-CN#/chat/hob`, { viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
      try {
        const tablist = page.locator('.sidebar-tabs [role="tablist"]');
        await tablist.waitFor();
        const checkTabLinks = async () => {
          return await tablist.locator('[role="tab"]').evaluateAll((els) =>
            els.map((el) => {
              const ctrl = el.getAttribute("aria-controls");
              return {
                text: el.textContent?.trim() ?? "",
                selected: el.getAttribute("aria-selected"),
                tabIndex: (el as HTMLElement).tabIndex,
                controls: ctrl,
                targetExists: ctrl ? Boolean(document.getElementById(ctrl)) : null,
                focused: el === document.activeElement,
              };
            }),
          );
        };

        const initialTabs = await checkTabLinks();
        expect(initialTabs.filter((t) => t.selected === "true").length).toBe(1);
        expect(initialTabs.filter((t) => t.tabIndex === 0).length).toBe(1);
        expect(initialTabs.filter((t) => t.controls !== null).length).toBe(1);
        for (const tab of initialTabs) {
          if (tab.controls) expect(tab.targetExists).toBe(true);
          else expect(tab.selected).toBe("false");
        }

        const filesTab = tablist.getByRole("tab", { name: "文件" });
        await filesTab.click();
        expect(await filesTab.getAttribute("aria-selected")).toBe("true");
        expect(await page.locator('[role="tabpanel"]').count()).toBe(1);
        const afterClick = await checkTabLinks();
        for (const tab of afterClick) {
          if (tab.controls) expect(tab.targetExists).toBe(true);
        }

        // APG 方向键与 Home/End 切换并同步焦点
        await filesTab.focus();
        await page.keyboard.press("ArrowLeft");
        const afterLeft = await checkTabLinks();
        expect(afterLeft[0]?.selected).toBe("true");
        expect(afterLeft[0]?.focused).toBe(true);
        expect(afterLeft[0]?.tabIndex).toBe(0);
        expect(afterLeft[0]?.targetExists).toBe(true);
        expect(afterLeft.slice(1).every((t) => t.controls === null && t.tabIndex === -1)).toBe(true);

        await page.keyboard.press("End");
        const afterEnd = await checkTabLinks();
        const last = afterEnd[afterEnd.length - 1]!;
        expect(last.selected).toBe("true");
        expect(last.focused).toBe(true);
        expect(last.targetExists).toBe(true);

        await page.keyboard.press("Home");
        const afterHome = await checkTabLinks();
        expect(afterHome[0]?.selected).toBe("true");
        expect(afterHome[0]?.focused).toBe(true);
      } finally {
        await context.close();
      }
    }

    // 代表色 1/8 + 可分派模型多选 (AssistantRows / Panel)
    {
      const { context, page } = await openPage(`${base}/?mock=1&scene=readme-profile&lang=zh-CN#/chat/page/assistant`, { viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
      try {
        await page.getByRole("button", { name: /代表色/ }).first().click();
        const colorGroup = page.locator('[role="radiogroup"][aria-label="代表色"]');
        await colorGroup.waitFor();
        expect(await colorGroup.locator('[role="radio"]').count()).toBe(8);
        expect(await colorGroup.locator('[role="radio"][aria-checked="true"]').count()).toBe(1);
      } finally {
        await context.close();
      }

      const allowedCtx = await openPage(`${base}/?mock=1&scene=readme-profile&lang=zh-CN#/chat/page/assistant`, { viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
      try {
        await allowedCtx.page.getByRole("button", { name: /可分派的模型/ }).first().click();
        const modelGroup = allowedCtx.page.locator('[role="group"][aria-label="可分派的模型"]');
        await modelGroup.waitFor();
        const checkedVisual = await modelGroup.locator(".pickrow.on").count();
        const checkedAria = await modelGroup.locator('[role="checkbox"][aria-checked="true"]').count();
        expect(checkedAria).toBe(checkedVisual);
        expect(checkedVisual).toBeGreaterThanOrEqual(1);
      } finally {
        await allowedCtx.context.close();
      }
    }
  }, TIMEOUT);

  it("C21: 桌面竖栏和手机「我」标签更新圆点进入按钮无障碍名称（含英文）", async () => {
    for (const lang of ["zh-CN", "en"] as const) {
      const { context, page } = await openPage(`${base}/?mock=1&scene=s1&lang=${lang}`, { viewport: { width: 1440, height: 900 }, locale: lang });
      try {
        await page.locator("nav.rail").waitFor();
        const railButtons = await page.locator("nav.rail button.rail-i").evaluateAll((els) =>
          els.map((el) => ({
            cls: el.className,
            hasDot: Boolean(el.querySelector(".rail-dot")),
            ariaLabel: el.getAttribute("aria-label") ?? "",
          })),
        );
        const withDots = railButtons.filter((b) => b.hasDot);
        expect(withDots.length).toBeGreaterThanOrEqual(1);
        for (const btn of withDots) {
          expect(btn.ariaLabel.length).toBeGreaterThan(2);
          expect(btn.ariaLabel).toMatch(lang === "zh-CN" ? /新版本|需要更新/ : /New version|has an update|have updates|needs an update/i);
        }
        for (const btn of railButtons.filter((b) => !b.hasDot)) {
          expect(btn.ariaLabel).toBe("");
        }
      } finally {
        await context.close();
      }

      const mCtx = await openPage(`${base}/?mock=1&scene=s1&lang=${lang}`, { viewport: { width: 390, height: 844 }, locale: lang, isMobile: true, hasTouch: true });
      try {
        const meBtn = mCtx.page.locator("nav.mtabs .mtab").last();
        await meBtn.waitFor();
        expect(await meBtn.locator(".tab-dot").count()).toBe(1);
        const label = await meBtn.getAttribute("aria-label");
        expect(label ?? "").toMatch(lang === "zh-CN" ? /我，.*新版本/ : /Me, .*New version/i);
      } finally {
        await mCtx.context.close();
      }
    }
  }, TIMEOUT);

  it("C22: 应用 14 天访问统计图准确播报总计与峰值并提供逐日列表，全零场景语义自然", async () => {
    // ledger: 14 天 [1,0,2,1,0,0,1,1,0,1,0,0,1,1] => 总 9 峰 2
    {
      const { context, page } = await openPage(`${base}/?mock=1&scene=readme-apps&lang=zh-CN#/apps/ledger`, { viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
      try {
        const chart = page.locator(".app-stats-chart");
        await chart.waitFor();
        expect(await chart.getAttribute("aria-label")).toBe("最近 14 天访问统计");
        const label = await chart.locator(".app-stats-bars").getAttribute("aria-label");
        expect(label).toBe("最近 14 天共访问 9 次，单日最多 2 次");
        const dayItems = await chart.locator("ul.sr-only li").allTextContents();
        expect(dayItems.length).toBe(14);
        expect(dayItems.every((t) => /次访问$/.test(t))).toBe(true);
      } finally {
        await context.close();
      }
    }

    // English check
    {
      const { context, page } = await openPage(`${base}/?mock=1&scene=readme-apps&lang=en#/apps/ledger`, { viewport: { width: 1440, height: 900 }, locale: "en" });
      try {
        const chart = page.locator(".app-stats-chart");
        await chart.waitFor();
        expect(await chart.getAttribute("aria-label")).toBe("Last 14 days visit stats");
        expect(await chart.locator(".app-stats-bars").getAttribute("aria-label")).toBe(
          "9 visits over the last 14 days, up to 2 in a single day",
        );
      } finally {
        await context.close();
      }
    }

    // stock: 全零样本
    {
      const { context, page } = await openPage(`${base}/?mock=1&scene=readme-apps&lang=zh-CN#/apps/stock`, { viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
      try {
        const empty = page.locator(".app-stats-empty");
        await empty.waitFor();
        expect((await empty.textContent())?.trim()).toBe("暂无访问记录");
      } finally {
        await context.close();
      }
    }
  }, TIMEOUT);

  it("C23: 消耗热力图仅占 1 个 Tab 停靠点，方向键逐日切换、点按固定，无需悬停读取精确数字", async () => {
    const { context, page } = await openPage(`${base}/?mock=1&scene=s1&lang=zh-CN#/settings/usage`, { viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
    try {
      const cells = page.locator(".u-cells");
      await cells.waitFor();
      const tabStops = await page.locator(".u-heat").evaluate((el) =>
        [...el.querySelectorAll<HTMLElement>("[tabindex], button, a, input")].filter((node) => node.tabIndex >= 0).length,
      );
      expect(tabStops).toBe(1);

      const readout = page.locator(".u-readout-val");
      const liveText = await page.locator(".u-readout [aria-live=\"polite\"]").textContent();
      expect(liveText?.trim()).toBe((await readout.textContent())?.trim());
      expect(liveText ?? "").not.toContain("点按或用方向键切换日期");
      expect(await page.locator(".u-readout").getAttribute("aria-live")).toBeNull();
      const initial = (await readout.textContent())?.trim() ?? "";
      expect(initial).toMatch(/次请求.*token/);

      await cells.focus();
      await page.keyboard.press("ArrowLeft");
      const afterLeft = (await readout.textContent())?.trim() ?? "";
      expect(afterLeft).not.toBe(initial);

      await page.keyboard.press("ArrowUp");
      const afterUp = (await readout.textContent())?.trim() ?? "";
      expect(afterUp).not.toBe(afterLeft);

      await page.keyboard.press("End");
      const afterEnd = (await readout.textContent())?.trim() ?? "";
      expect(afterEnd).toBe(initial);

      // 点按固定一个格子
      const cell = page.locator(".u-cells i[data-day]").nth(20);
      const day = await cell.getAttribute("data-day");
      await cell.click();
      expect(await page.locator(".u-cells i.selected").getAttribute("data-day")).toBe(day);
      expect(await cells.evaluate((el) => el === document.activeElement)).toBe(true);
    } finally {
      await context.close();
    }
  }, TIMEOUT);
});
