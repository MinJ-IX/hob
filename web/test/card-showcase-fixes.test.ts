// 421：卡片展示集（票 418）里看到的显示问题，一条一条量 DOM 几何。
// 用的是四个真实模型写的原始回复（?mock=1&scene=card-showcase-*），不是另做的演示卡。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { launchTestBrowser } from "./chrome.ts";
import { trendLabelIndices } from "simple-intelligent-ui";

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1440, height: 900 };
const TIMEOUT = 90_000;

let server: ViteDevServer;
let browser: Browser;
let base: string;

async function useTouchMedia(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setEmulatedMedia", {
    features: [
      { name: "hover", value: "none" },
      { name: "pointer", value: "coarse" },
    ],
  });
}

/** 打开一个演示场景；手机尺寸按触屏模拟，和线上手机一致。 */
async function openScene(scene: string, size: { width: number; height: number }): Promise<{ context: BrowserContext; page: Page; scroller: string }> {
  const mobile = size.width < 768;
  const context = await browser.newContext({ viewport: size, locale: "zh-CN", ...(mobile ? { hasTouch: true } : {}) });
  await context.addInitScript(() => localStorage.setItem("hob.push-prompt-dismissed", "1"));
  const page = await context.newPage();
  page.setDefaultTimeout(60_000);
  if (mobile) await useTouchMedia(page);
  await page.goto(`${base}/?mock=1&scene=${scene}`, { waitUntil: "load" });
  await page.waitForSelector(mobile ? ".mmsgs .hc" : ".msgs .hc");
  return { context, page, scroller: mobile ? ".mmsgs" : ".msgs" };
}

/** 顺着虚拟列表滚一遍，把需要检查的卡片带进 DOM，并把它停在离容器顶 120px 的地方。 */
async function scrollToCard(page: Page, selector: string, titleText: string) {
  const scroller = page.locator(selector).first();
  await scroller.waitFor();
  // 没滚到的条目高度是估的，滚过去量出来会变长，总高每次重新读
  for (let y = 0, height = 0; y <= height + 600; y += 300) {
    height = await scroller.evaluate((el, top) => { el.scrollTop = top; return el.scrollHeight; }, y);
    await page.waitForTimeout(70);
    const placed = await page.evaluate(({ selector, titleText }) => {
      const box = document.querySelector<HTMLElement>(selector);
      const card = [...(box?.querySelectorAll<HTMLElement>(".hc") ?? [])].find((el) => (el.textContent ?? "").includes(titleText));
      if (!box || !card) return false;
      box.scrollTop += card.getBoundingClientRect().top - box.getBoundingClientRect().top - 120;
      return true;
    }, { selector, titleText });
    if (!placed) continue;
    await page.waitForTimeout(120);
    const hit = page.locator(".hc", { hasText: titleText }).first();
    if (await hit.count()) return hit;
  }
  throw new Error(`找不到卡片「${titleText}」`);
}

describe("421 卡片展示集的显示问题", () => {
  beforeAll(async () => {
    server = await createServer({ server: { port: 0, host: "127.0.0.1" } });
    await server.listen();
    const address = server.httpServer!.address();
    if (!address || typeof address === "string") throw new Error("测试服务器没有端口");
    base = `http://127.0.0.1:${address.port}`;
    browser = await launchTestBrowser();
  });

  afterAll(async () => {
    await browser?.close();
    await server?.close();
  });

  it("1、7：手机上卡片内容压在输入栏下面，宽表右边有可以往右滑的提示", async () => {
    const { context, page, scroller } = await openScene("card-showcase-deepseek", PHONE);
    try {
      const card = await scrollToCard(page, scroller, "礼盒供应商比价 · 首批下单");
      // 卡片是一块独立的层叠上下文：里面的粘性首列不会盖到页面框架上
      expect(await card.evaluate((el) => getComputedStyle(el).isolation)).toBe("isolate");
      expect(await page.evaluate(() => getComputedStyle(document.querySelector(".mcomp-wrap")!).zIndex)).toBe("1");

      // 右边还有列时压一层渐隐；滑到最右就没有了；首列粘性固定时左侧不叠渐隐以免遮字
      const shell = card.locator(".hc-table-shell").first();
      expect(await shell.evaluate((el) => el.classList.contains("more-right"))).toBe(true);
      await card.locator(".hc-table-wrap").first().evaluate((el) => { el.scrollLeft = el.scrollWidth; });
      await page.waitForTimeout(150);
      expect(await shell.evaluate((el) => el.classList.contains("more-right"))).toBe(false);
      expect(await shell.evaluate((el) => el.classList.contains("more-left"))).toBe(true);
      expect(await shell.evaluate((el) => getComputedStyle(el, "::before").display)).toBe("none");

      // 把宽表挪到输入栏后面，重叠那一块点到的是输入栏，不是表格
      await page.evaluate(() => {
        const box = document.querySelector<HTMLElement>(".mmsgs")!;
        const td = document.querySelector<HTMLElement>(".hc-table-sticky td:first-child")!;
        const comp = document.querySelector<HTMLElement>(".mcomp")!;
        box.scrollTop += td.getBoundingClientRect().top - (comp.getBoundingClientRect().top + 16);
      });
      await page.waitForTimeout(150);
      const overlap = await page.evaluate(() => {
        const td = document.querySelector<HTMLElement>(".hc-table-sticky td:first-child")!;
        const comp = document.querySelector<HTMLElement>(".mcomp")!;
        const t = td.getBoundingClientRect();
        const c = comp.getBoundingClientRect();
        const left = Math.max(t.left, c.left);
        const right = Math.min(t.right, c.right);
        const top = Math.max(t.top, c.top);
        const bottom = Math.min(t.bottom, c.bottom);
        if (right - left < 20 || bottom - top < 10) return null;
        const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
        return { inComposer: Boolean(hit?.closest(".mcomp-wrap")), tag: hit?.tagName ?? "" };
      });
      expect(overlap, "宽表没和输入栏重叠，这条测不到").not.toBeNull();
      expect(overlap!.inComposer, `重叠处点到的是 ${overlap!.tag}`).toBe(true);
    } finally {
      await context.close();
    }
  }, TIMEOUT);

  it("2、3、11、13：手机上分栏上下排、省略标签仍对着柱子、三个关键数字三列并排、环形总数带单位", async () => {
    const { context, page, scroller } = await openScene("card-showcase-glm", PHONE);
    try {
      const columnsCard = await scrollToCard(page, scroller, "90㎡ 旧房翻新方案对比");
      const layout = await columnsCard.evaluate((card) => {
        const columns = [...card.querySelectorAll<HTMLElement>(".hc-column")].slice(0, 2).map((el) => {
          const r = el.getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
        });
        const nestedStats = [...card.querySelectorAll<HTMLElement>(".hc-column .hc-stat")].map((el) => el.getBoundingClientRect().width);
        return { columns, nestedStats };
      });
      expect(layout.columns).toHaveLength(2);
      // 上下排：两栏左边缘对齐，第二栏在第一栏下面，且栏间留出明显分隔
      expect(Math.abs(layout.columns[0]!.left - layout.columns[1]!.left)).toBeLessThanOrEqual(1);
      expect(layout.columns[1]!.top - layout.columns[0]!.bottom).toBeGreaterThanOrEqual(12);
      // 栏里嵌套的关键数字跟着排好：不再挤在 150px 里
      expect(Math.min(...layout.nestedStats)).toBeGreaterThan(120);

      // 3（手机省略标签）：6 根柱子只显示 4 个标签时，每个标签仍对着自己的柱子中心
      const marathonCard = await scrollToCard(page, scroller, "半年半马备战总览");
      const mobileBar = await marathonCard.evaluate((card) => {
        const trend = card.querySelector<HTMLElement>(".hc-trend-bar")!;
        const labels = [...trend.querySelectorAll<HTMLElement>(".hc-trend-xlabel")].map((el) => {
          const r = el.getBoundingClientRect();
          return r.left + r.width / 2;
        });
        const bars = [...trend.querySelectorAll<HTMLElement>(".hc-trend-col-slot")].map((slot) => {
          const bar = slot.querySelector<HTMLElement>(".hc-trend-col")!;
          const r = bar.getBoundingClientRect();
          return r.left + r.width / 2;
        });
        return { labels, bars };
      });
      const mobileIdx = trendLabelIndices(mobileBar.bars.length, 4);
      expect(mobileIdx.length).toBeLessThan(mobileBar.bars.length);
      expect(mobileBar.labels).toHaveLength(mobileIdx.length);
      mobileIdx.forEach((index, order) => {
        expect(Math.abs(mobileBar.labels[order]! - mobileBar.bars[index]!), `手机省略后第 ${index + 1} 根柱子标签偏了`).toBeLessThanOrEqual(2);
      });

      const gardenCard = await scrollToCard(page, scroller, "阳台菜园 · 春季种植计划");
      const stats = await gardenCard.evaluate((card) => {
        const group = card.querySelector<HTMLElement>(".hc-stats")!;
        const rects = [...group.querySelectorAll<HTMLElement>(".hc-stat")].map((el) => {
          const r = el.getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top };
        });
        return { groupWidth: group.getBoundingClientRect().width, rects };
      });
      expect(stats.rects).toHaveLength(3);
      // 三个关键数字在手机上排成三列同一行：不出现 2 + 1 右边留白
      expect(Math.abs(stats.rects[0]!.top - stats.rects[2]!.top)).toBeLessThanOrEqual(1);
      expect(stats.rects[1]!.left).toBeGreaterThan(stats.rects[0]!.right - 1);
      expect(stats.rects[2]!.left).toBeGreaterThan(stats.rects[1]!.right - 1);

      // 环形中间的总数带上写的单位
      const ringTotal = await gardenCard.evaluate((card) => card.querySelector(".hc-share-total")?.textContent ?? "");
      expect(ringTotal).toBe("420 元");
    } finally {
      await context.close();
    }
  }, TIMEOUT);

  it("14：手机上趋势纵轴顶部的单位标签不贴卡片左边框", async () => {
    const { context, page, scroller } = await openScene("card-showcase-deepseek", PHONE);
    try {
      const card = await scrollToCard(page, scroller, "社区健身房入场人次趋势");
      const info = await card.evaluate((card) => {
        const labels = [...card.querySelectorAll<HTMLElement>(".hc-trend-yaxis > span:not(.hc-trend-probe)")];
        const top = labels.reduce((best, el) => (el.getBoundingClientRect().top < best.getBoundingClientRect().top ? el : best), labels[0]!);
        return { labelLeft: top.getBoundingClientRect().left, text: top.textContent ?? "", cardLeft: card.getBoundingClientRect().left };
      });
      expect(info.text).toContain("人次");
      expect(info.labelLeft - info.cardLeft).toBeGreaterThanOrEqual(16);
    } finally {
      await context.close();
    }
  }, TIMEOUT);

  it("3、4、6、8：柱状趋势标签对着柱子、表格里混写的徽标、数字列间距、关键数字小字对齐", async () => {
    const { context, page, scroller } = await openScene("card-showcase-glm", DESKTOP);
    try {
      // 3. 柱状趋势：横轴标签对着柱子中心
      const marathon = await scrollToCard(page, scroller, "半年半马备战总览");
      const chart = await marathon.evaluate((card) => {
        const trend = card.querySelector<HTMLElement>(".hc-trend-bar")!;
        const labels = [...trend.querySelectorAll<HTMLElement>(".hc-trend-xlabel")].map((el) => {
          const r = el.getBoundingClientRect();
          return r.left + r.width / 2;
        });
        const bars = [...trend.querySelectorAll<HTMLElement>(".hc-trend-col-slot")].map((slot) => {
          const bar = slot.querySelector<HTMLElement>(".hc-trend-col");
          if (!bar) return null;
          const r = bar.getBoundingClientRect();
          return r.left + r.width / 2;
        });
        return { labels, bars };
      });
      const indices = trendLabelIndices(chart.bars.length, 6);
      expect(chart.labels).toHaveLength(indices.length);
      indices.forEach((index, order) => {
        expect(Math.abs(chart.labels[order]! - chart.bars[index]!), `第 ${index + 1} 根柱子的标签偏了`).toBeLessThanOrEqual(2);
      });

      // 4. 表格单元格里「文字 + 徽标」混写：照样画成胶囊
      const clinic = await scrollToCard(page, scroller, "年度体检档案");
      const mixed = clinic.locator("td", { hasText: "5.6 kg" }).first();
      expect(await mixed.locator(".hc-badge").count()).toBe(1);
      expect(await mixed.textContent()).toContain("5.6 kg");
      expect(await clinic.locator("td .hc-badge").count()).toBeGreaterThanOrEqual(5);

      // 8. 同一行里带走势线和不带的关键数字，说明小字底部对齐
      const noteBottoms = await clinic.evaluate((card) => [...card.querySelectorAll(".hc-stats")].map((group) => [...group.querySelectorAll<HTMLElement>(".hc-stat-note")].map((el) => el.getBoundingClientRect().bottom)));
      const mixedRow = noteBottoms.find((row) => row.length > 1)!;
      expect(mixedRow).toBeDefined();
      expect(Math.max(...mixedRow) - Math.min(...mixedRow)).toBeLessThanOrEqual(1);

      // 6. 右对齐的数字列紧邻文字列时留出间距
      const coffee = await scrollToCard(page, scroller, "家用半自动咖啡机对比");
      const gap = await coffee.evaluate((card) => {
        const textRect = (el: Element) => {
          const range = document.createRange();
          range.selectNodeContents(el);
          const rects = [...range.getClientRects()];
          return rects.reduce((box, r) => ({ left: Math.min(box.left, r.left), right: Math.max(box.right, r.right) }), { left: Infinity, right: -Infinity });
        };
        const cells = [...card.querySelectorAll<HTMLElement>(".hc-table tbody tr:first-child > td")];
        const index = cells.findIndex((cell) => cell.classList.contains("num"));
        return { index, gap: textRect(cells[index + 1]!).left - textRect(cells[index]!).right };
      });
      expect(gap.index).toBeGreaterThanOrEqual(0);
      expect(gap.gap).toBeGreaterThanOrEqual(20);

      // 10（关键数字接小标题）：栏内关键数字和后面的「核心亮点」之间留出明显间距
      const columns = await scrollToCard(page, scroller, "90㎡ 旧房翻新方案对比");
      const statSubheadGap = await columns.evaluate((card) => {
        const col = card.querySelector(".hc-column")!;
        const stats = col.querySelector(".hc-stats")!;
        const subhead = stats.nextElementSibling!;
        return subhead.getBoundingClientRect().top - stats.getBoundingClientRect().bottom;
      });
      expect(statSubheadGap).toBeGreaterThanOrEqual(13);
    } finally {
      await context.close();
    }
  }, TIMEOUT);

  it("5、13：列表里的行内徽标同一行；正负条形画出零轴", async () => {
    const { context, page, scroller } = await openScene("card-showcase-gemini", DESKTOP);
    try {
      // 5. 列表项里的徽标跟着文字排在同一行
      const clinic = await scrollToCard(page, scroller, "两只猫年度体检档案");
      // 0.2 的行内徽标和文字是同一个预排版段落的子节点。
      const badges = clinic.locator(".hc-md .hc-badge");
      expect(await badges.count()).toBeGreaterThanOrEqual(4);
      const firstRow = await badges.first().evaluate((el) => {
        const label = el.previousSibling!;
        const range = document.createRange();
        range.selectNodeContents(label);
        const r = [...range.getClientRects()].at(-1)!;
        const badge = el.getBoundingClientRect();
        return { height: badge.height, sameLine: badge.top < r.bottom && badge.bottom > r.top };
      });
      expect(firstRow.sameLine).toBe(true);
      expect(firstRow.height).toBeLessThan(34);

      // 13. 正负条形：零轴细线画在条形上面，看得见
      const station = await scrollToCard(page, scroller, "本月社区便民驿站盈亏");
      const zero = await station.evaluate((card) => {
        const el = card.querySelector<HTMLElement>(".hc-bars-zero");
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return { z: getComputedStyle(el).zIndex, visible: hit === el };
      });
      expect(zero).not.toBeNull();
      expect(zero!.z).toBe("1");
      expect(zero!.visible).toBe(true);
    } finally {
      await context.close();
    }
  }, TIMEOUT);

  it("9、10、12：没图标的条目也留出图标位、不同组件之间留出间距、没小字的条形行压紧", async () => {
    const { context, page, scroller } = await openScene("card-showcase-deepseek", DESKTOP);
    try {
      const projects = await scrollToCard(page, scroller, "老旧小区微改造项目");
      // 9. deepseek s18 前两项图标名写错（wrench / leaf）改画圆点占位，后两项带图标：整组文字左边缘仍对齐
      const itemAlignment = await projects.evaluate((card) => {
        const items = [...card.querySelectorAll<HTMLElement>(".hc-item")];
        const withIcon = items.filter((item) => item.querySelector(".hc-item-ic")).length;
        const fallbackDots = items.filter((item) => item.querySelector(".hc-item-ic svg.hc-icon-fallback")).length;
        const lefts = items.map((item) => Math.round(item.querySelector<HTMLElement>(".hc-item-title")!.getBoundingClientRect().left));
        return { total: items.length, withIcon, fallbackDots, lefts };
      });
      expect(itemAlignment.total).toBe(4);
      expect(itemAlignment.withIcon).toBe(4);
      expect(itemAlignment.fallbackDots).toBe(2);
      expect(new Set(itemAlignment.lefts).size, `条目的文字左边缘没对齐：${itemAlignment.lefts.join("、")}`).toBe(1);

      // 10. 条目接条形：两块之间比同类的行组之间松一点
      const itemGap = await projects.evaluate((card) => {
        const items = card.querySelector(".hc-items")!;
        const bars = card.querySelector(".hc-bars")!;
        return bars.getBoundingClientRect().top - items.getBoundingClientRect().bottom;
      });
      expect(itemGap).toBeGreaterThanOrEqual(15);

      const vendor = await scrollToCard(page, scroller, "礼盒供应商比价 · 首批下单");
      const barsGap = await vendor.evaluate((card) => {
        const bars = card.querySelector(".hc-bars")!;
        const table = card.querySelector(".hc-table-shell")!;
        return table.getBoundingClientRect().top - bars.getBoundingClientRect().bottom;
      });
      expect(barsGap).toBeGreaterThanOrEqual(15);

      // 12. 没有小字的条形行压紧；有小字的保持可读
      const clubs = await scrollToCard(page, scroller, "社区文化馆 · 14 个兴趣社团");
      const withNotes = await clubs.evaluate((card) => {
        const rows = [...card.querySelectorAll<HTMLElement>(".hc-bars-row")].map((el) => el.getBoundingClientRect().top);
        return rows[1]! - rows[0]!;
      });
      expect(withNotes).toBeGreaterThanOrEqual(50);
      await context.close();

      const second = await openScene("card-showcase-gemini", DESKTOP);
      try {
        const station = await scrollToCard(second.page, second.scroller, "本月社区便民驿站盈亏");
        const withoutNotes = await station.evaluate((card) => {
          const rows = [...card.querySelectorAll<HTMLElement>(".hc-bars-row")].map((el) => el.getBoundingClientRect().top);
          return rows[1]! - rows[0]!;
        });
        expect(withoutNotes).toBeLessThan(withNotes - 10);
      } finally {
        await second.context.close();
      }
    } finally {
      await context.close();
    }
  }, TIMEOUT);
});
