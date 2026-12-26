import { serve } from "@hono/node-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser, startTestVite, type TestViteServer } from "./chrome.ts";
import { CARDS_V2_ENTRIES } from "../src/mock-cards-v2.ts";
import { validateCard } from "simple-intelligent-ui";
import { createApp } from "../../server/src/http.ts";
import { attachWebSockets } from "../../server/src/main.ts";
import { makeHob, text, waitFor } from "../../server/test/helpers.ts";

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1440, height: 900 };
const TIMEOUT = 90_000;

let server: TestViteServer;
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

/** 顺着虚拟列表滚一遍，把需要检查的卡片或表单带进 DOM。 */
async function scrollToCard(page: Page, selector: string, titleText: string) {
  const scroller = page.locator(selector).first();
  await scroller.waitFor();
  const maxScroll = await scroller.evaluate((el) => el.scrollHeight);
  for (let y = 0; y <= maxScroll + 600; y += 350) {
    await scroller.evaluate((el, top) => { el.scrollTop = top; }, y);
    await page.waitForTimeout(80);
    const hit = page.locator(".hc", { hasText: titleText }).first();
    if (await hit.count()) {
      await hit.scrollIntoViewIfNeeded();
      await page.waitForTimeout(80);
      return hit;
    }
  }
  throw new Error(`找不到卡片「${titleText}」`);
}

describe("407 卡片改版演示数据校验", () => {
  it("cards-v2 演示里的每张卡片都通过服务端 validateCard 校验", () => {
    for (const entry of CARDS_V2_ENTRIES) {
      const result = validateCard(entry.card);
      expect(result.ok, `演示卡片 ${entry.id} 校验失败：${result.ok ? "" : result.error.error}`).toBe(true);
    }
  });
});

describe("407 卡片样式与手机交互", () => {
  beforeAll(async () => {
    server = await startTestVite("hob-cards-v2-vite-");
    base = server.url;
    browser = await launchTestBrowser();
  });

  afterAll(async () => {
    await browser?.close();
    await server?.close();
  });

  it("桌面端演示场景出现全部新组件，卡片和气泡同一种底色、没有边框、大圆角", async () => {
    const context = await browser.newContext({ viewport: DESKTOP, locale: "zh-CN" });
    const page = await context.newPage();
    page.setDefaultTimeout(60_000);
    try {
      await page.goto(`${base}/?mock=1&scene=cards-v2`, { waitUntil: "load" });
      await page.waitForSelector(".msgs .hc");

      const shell = await page.evaluate(() => {
        const el = document.querySelector<HTMLElement>(".msgs .hc")!;
        const cs = getComputedStyle(el);
        return {
          bg: cs.backgroundColor,
          bubble: getComputedStyle(document.querySelector<HTMLElement>(".msgs .b") ?? el).backgroundColor,
          borderWidth: cs.borderTopWidth,
          radius: cs.borderTopLeftRadius,
        };
      });
      expect(shell.bg).toBe(shell.bubble);
      expect(shell.borderWidth).toBe("0px");
      expect(shell.radius).toBe("20px");

      const seen = new Set<string>();
      const scroller = page.locator(".msgs").first();
      const collect = async () => {
        const found = await page.evaluate(() => {
          const out: string[] = [];
          for (const sel of [
            ".hc-stats", ".hc-stat", ".hc-badge", ".hc-items", ".hc-item",
            ".hc-progress-steps", ".hc-progress-segs", ".hc-callout",
            ".hc-table td.num", ".hc-done-badge", ".hc-radio-dot",
          ]) {
            if (document.querySelector(sel)) out.push(sel);
          }
          return out;
        });
        for (const item of found) seen.add(item);
      };

      const total = await scroller.evaluate((el) => el.scrollHeight);
      for (let y = 0; y <= total + 600; y += 450) {
        await scroller.evaluate((el, top) => { el.scrollTop = top; }, y);
        await page.waitForTimeout(80);
        await collect();
      }

      for (const expected of [
        ".hc-stats", ".hc-stat", ".hc-badge", ".hc-items", ".hc-item",
        ".hc-progress-steps", ".hc-progress-segs", ".hc-callout",
        ".hc-table td.num", ".hc-done-badge", ".hc-radio-dot",
      ]) {
        expect(seen.has(expected), `演示场景里缺少 ${expected}`).toBe(true);
      }
    } finally {
      await context.close();
    }
  }, TIMEOUT);

  it("手机端点击区不小于 44px、输入框字号不小于 16px、宽表首列固定、长选项底部面板盖住顶栏、单选与开关不重复", async () => {
    const context = await browser.newContext({ viewport: PHONE, hasTouch: true, locale: "zh-CN" });
    const page = await context.newPage();
    page.setDefaultTimeout(60_000);
    await page.addInitScript(() => localStorage.setItem("hob.push-prompt-dismissed", "1"));
    await useTouchMedia(page);
    try {
      await page.goto(`${base}/?mock=1&scene=cards-v2`, { waitUntil: "load" });
      await page.waitForSelector(".mmsgs .hc");

      // 检查宽表格首列粘性固定
      const tableCard = await scrollToCard(page, ".mmsgs", "照片冷备存储对比");
      const stickyPos = await tableCard.locator(".hc-table-sticky th:first-child").evaluate((el) => getComputedStyle(el).position);
      expect(stickyPos).toBe("sticky");

      // 检查表单卡片的输入框字号、触屏点击区高度、单选无重复勾、开关无重复标题、校验提示、以及底部选择面板覆盖顶栏
      const formCard = await scrollToCard(page, ".mmsgs", "科普分享会场地预约");
      const metrics = await formCard.evaluate((card) => {
        const inputs = [...card.querySelectorAll<HTMLElement>(".hc-input, .hc-select-button, .hc-date")].map((el) => ({
          cls: el.className,
          fontSize: parseFloat(getComputedStyle(el).fontSize),
          height: el.getBoundingClientRect().height,
        }));
        const controls = [...card.querySelectorAll<HTMLElement>(".hob-btn, .hc-option-row, .hc-checker")].map((el) => ({
          text: el.textContent?.trim() ?? "",
          height: el.getBoundingClientRect().height,
        }));
        const chips = [...card.querySelectorAll<HTMLElement>(".hc-options .hob-chip")].map((el) => {
          const rect = el.getBoundingClientRect();
          const after = getComputedStyle(el, "::after");
          const top = parseFloat(after.top) || 0;
          const bottom = parseFloat(after.bottom) || 0;
          const hitHeight = after.content && after.content !== "none" ? rect.height - top - bottom : rect.height;
          return { text: el.textContent?.trim() ?? "", hitHeight };
        });
        const radioSvgs = card.querySelectorAll(".hc-option-row.active > svg").length;
        const checkerField = card.querySelector(".hc-field:has(.hc-checker)");
        const checkerOuterLabel = checkerField?.querySelector(".hc-label")?.textContent?.trim() ?? null;
        return { inputs, controls, chips, radioSvgs, checkerOuterLabel };
      });

      expect(metrics.radioSvgs).toBe(0);
      expect(metrics.checkerOuterLabel).toBeNull();

      expect(metrics.inputs.length).toBeGreaterThan(0);
      for (const item of metrics.inputs) {
        expect(item.fontSize, `${item.cls} 字号小于 16px`).toBeGreaterThanOrEqual(16);
        expect(item.height, `${item.cls} 高度小于 44px`).toBeGreaterThanOrEqual(43.5);
      }
      for (const ctrl of metrics.controls) {
        expect(ctrl.height, `控件「${ctrl.text}」高度小于 44px`).toBeGreaterThanOrEqual(43.5);
      }
      for (const chip of metrics.chips) {
        expect(chip.hitHeight, `胶囊「${chip.text}」点击区高度小于 44px`).toBeGreaterThanOrEqual(43.5);
      }

      // 点击 8 个选项的单选：弹出底部面板并验证遮罩盖住顶栏头像和返回键
      await formCard.locator(".hc-field", { hasText: "可选时段" }).locator(".hc-select-button").click();
      await page.waitForSelector(".hc-sheet");
      const maskCoversHeader = await page.evaluate(() => {
        const back = document.querySelector<HTMLElement>(".chead.mobile .chead-btn.left");
        const av = document.querySelector<HTMLElement>(".chead.mobile .ccap-face");
        const hitAt = (el: HTMLElement | null) => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.className ?? null;
        };
        return {
          z: Number(getComputedStyle(document.querySelector(".hc-sheet-mask")!).zIndex),
          backHit: hitAt(back),
          avHit: hitAt(av),
        };
      });
      expect(maskCoversHeader.z).toBeGreaterThanOrEqual(1300);
      expect(maskCoversHeader.backHit).toBe("hc-sheet-mask");
      expect(maskCoversHeader.avHit).toBe("hc-sheet-mask");
      expect(await page.locator(".hc-sheet-opt").count()).toBe(8);
      await page.locator(".hc-sheet-opt", { hasText: "周六 14:00" }).click();
      await page.waitForSelector(".hc-sheet", { state: "detached" });
      expect(await formCard.locator(".hc-field", { hasText: "可选时段" }).locator(".hc-select-button").textContent()).toContain("周六 14:00");

      // 点击 7 项多选：弹出底部面板、勾一项再点「完成」
      await formCard.locator(".hc-field", { hasText: "配套器材" }).locator(".hc-select-button").click();
      await page.waitForSelector(".hc-sheet");
      await page.locator(".hc-sheet-opt", { hasText: "翻页激光笔" }).click();
      await page.locator(".hc-sheet-close").click();
      await page.waitForSelector(".hc-sheet", { state: "detached" });
      expect(await formCard.locator(".hc-field", { hasText: "配套器材" }).locator(".hc-select-button").textContent()).toContain("翻页激光笔");

      // 不填必填项「分享主题」直接提交：看到报错和底部汇总提示
      await formCard.locator('button[type="submit"]').click();
      await formCard.locator(".hc-error").first().waitFor();
      expect(await formCard.locator(".hc-error").first().textContent()).toContain("这是必填项");
      expect(await formCard.locator(".hc-error-summary").textContent()).toContain("需要检查");
    } finally {
      await context.close();
    }
  }, TIMEOUT);

  it("回复里写的表单卡片：点选项、拨开关只改值，点提交按钮才一起交", async () => {
    const page = await browser.newPage({ viewport: DESKTOP, locale: "zh-CN" });
    try {
      await page.goto(`${base}/?mock=1&scene=inline-cards`, { waitUntil: "load" });
      const card = page.locator(".hc", { hasText: "定下一期的时间" }).first();
      await card.waitFor();
      await card.locator(".hc-option-row", { hasText: "周日 10:00–12:00" }).click();
      await card.locator(".hc-checker input").click();
      await page.waitForTimeout(300);
      expect(await card.evaluate((el) => el.classList.contains("hc-disabled"))).toBe(false);
      expect(await card.locator(".hc-option-row.active").textContent()).toContain("周日 10:00–12:00");
      await card.getByRole("button", { name: "就定这个时间" }).click();
      await page.locator(".hc.hc-disabled", { hasText: "定下一期的时间" }).waitFor();
      expect(await card.locator(".hc-option-row.active").textContent()).toContain("周日 10:00–12:00");
      expect(await card.locator(".hc-checker input").isChecked()).toBe(false);
    } finally {
      await page.close();
    }
  }, TIMEOUT);

  it("416 卡片三种形态：问题卡改值刷新不丢且按按钮定格、活卡片保存并跨页同步且不定格、快捷提问点选即交", async () => {
    const hob = makeHob({}, { memory: "off" });
    const app = createApp(hob.runtime, { home: hob.home });
    const apiServer = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    const detachWs = attachWebSockets(apiServer, hob.runtime);
    let proxyVite: TestViteServer | undefined;
    try {
      await new Promise<void>((resolve) => {
        if (apiServer.listening) resolve();
        else apiServer.once("listening", () => resolve());
      });
      const apiAddr = apiServer.address();
      if (!apiAddr || typeof apiAddr === "string") throw new Error("API server address missing");
      const apiTarget = `http://127.0.0.1:${apiAddr.port}`;
      proxyVite = await startTestVite("hob-cards-v2-proxy-", {
        server: {
          proxy: {
            "/api": {
              target: apiTarget,
              changeOrigin: true,
              ws: true,
              configure: (proxy) => {
                const forwardHost = (proxyReq: { setHeader: (name: string, value: string) => void }, req: { headers: { host?: string } }) => {
                  if (req.headers.host) proxyReq.setHeader("x-forwarded-host", req.headers.host);
                };
                proxy.on("proxyReq", forwardHost);
                proxy.on("proxyReqWs", forwardHost);
              },
            },
          },
        },
      });
      const url = proxyVite.url;

      const threeCardsReply = [
        "先把这三张卡放这里：",
        "",
        '<card title="烘焙工作坊报名" subtitle="周六下午社区厨房" badge="待你定" tone="warning">',
        '<input name="note" label="口味偏好" placeholder="少糖 / 坚果过敏等" />',
        '<choice name="bread" label="想做什么" options="酸种欧包|碱水结|肉桂卷" default="酸种欧包" />',
        '<toggle name="apron" label="需要现场借围裙" />',
        "<button primary submit>确认报名</button>",
        "<button>下次再参加</button>",
        "</card>",
        "",
        '<card title="先发哪一份食谱">',
        '<choice name="recipe" label="挑一个先看" options="零失败法棍|低温发酵吐司|家庭可颂" />',
        "</card>",
        "",
        '<card title="揉面前准备清单">',
        '<toggle name="flour" label="高筋面粉 500g 已称好" />',
        '<toggle name="yeast" label="耐高糖酵母 5g" />',
        '<toggle name="oven" label="烤箱已提前预热" />',
        "</card>",
      ].join("\n");
      hob.faux.setResponses([text(threeCardsReply), text("收到，已记录！"), text("好，食谱这就发给你。")]);
      await hob.runtime.router.send("hob", { text: "准备周末烘焙工作坊" });
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => hob.runtime.store.cards().length === 3);

      const context = await browser.newContext({ viewport: DESKTOP, locale: "zh-CN" });
      await context.addInitScript(() => localStorage.setItem("hob.push-prompt-dismissed", "1"));
      const page = await context.newPage();
      const page2 = await context.newPage();
      page.setDefaultTimeout(60_000);
      page2.setDefaultTimeout(60_000);
      try {
        // 登录（两个页面共享同一 context 的登录 cookie）
        const loginRes = await context.request.post(`${url}/api/login`, { data: { password: "test" } });
        expect(loginRes.status()).toBe(200);
        await page.goto(`${url}/#/chat/hob`, { waitUntil: "load" });
        await page2.goto(`${url}/#/chat/hob`, { waitUntil: "load" });
        await page.locator(".hc", { hasText: "烘焙工作坊报名" }).waitFor();
        await page2.locator(".hc", { hasText: "揉面前准备清单" }).waitFor();

        // 1. 问题卡：改字段不定格，刷新后值还在
        const qCard = page.locator(".hc", { hasText: "烘焙工作坊报名" }).first();
        expect(await qCard.locator(".hc-head").textContent()).toContain("待你定");
        await qCard.locator('input[placeholder*="少糖"]').fill("少糖不要核桃");
        await qCard.locator(".hob-chip", { hasText: "肉桂卷" }).click();
        await qCard.locator(".hc-checker input").click();
        await page.waitForTimeout(500);
        expect(await qCard.evaluate((el) => el.classList.contains("hc-disabled"))).toBe(false);

        // 2. 活卡片：改了会保存、不定格，且另一页实时同步
        const liveCard = page.locator(".hc", { hasText: "揉面前准备清单" }).first();
        await liveCard.locator(".hc-checker", { hasText: "高筋面粉" }).locator("input").click();
        await page.waitForTimeout(500);
        expect(await liveCard.evaluate((el) => el.classList.contains("hc-disabled"))).toBe(false);
        const liveCardPage2 = page2.locator(".hc", { hasText: "揉面前准备清单" }).first();
        await waitFor(async () => await liveCardPage2.locator(".hc-checker", { hasText: "高筋面粉" }).locator("input").isChecked(), 5000);

        // 刷新页面：问题卡和活卡片的值都还在，且都没定格
        await page.reload({ waitUntil: "load" });
        const qCardReloaded = page.locator(".hc", { hasText: "烘焙工作坊报名" }).first();
        await qCardReloaded.waitFor();
        expect(await qCardReloaded.locator('input[placeholder*="少糖"]').inputValue()).toBe("少糖不要核桃");
        expect(await qCardReloaded.locator(".hob-chip.on").textContent()).toContain("肉桂卷");
        expect(await qCardReloaded.locator(".hc-checker input").isChecked()).toBe(true);
        expect(await qCardReloaded.evaluate((el) => el.classList.contains("hc-disabled"))).toBe(false);

        const liveCardReloaded = page.locator(".hc", { hasText: "揉面前准备清单" }).first();
        expect(await liveCardReloaded.locator(".hc-checker", { hasText: "高筋面粉" }).locator("input").isChecked()).toBe(true);
        expect(await liveCardReloaded.evaluate((el) => el.classList.contains("hc-disabled"))).toBe(false);

        // 3. 问题卡按按钮定格：「已提交」顶替「待你定」，显示交上去的值和按下的按钮
        await qCardReloaded.getByRole("button", { name: "确认报名" }).click();
        // 等「已提交」出来：点下去先 busy（也带 hc-disabled），定格要等服务端回话
        await qCardReloaded.locator(".hc-head", { hasText: "已提交" }).waitFor();
        await page.locator(".hc.hc-disabled", { hasText: "烘焙工作坊报名" }).waitFor();
        const qHeadText = await qCardReloaded.locator(".hc-head").textContent();
        expect(qHeadText).toContain("已提交");
        expect(qHeadText).not.toContain("待你定");
        expect(await qCardReloaded.locator(".hob-btn.hc-btn-chosen").textContent()).toContain("确认报名");
        expect(await qCardReloaded.locator('input[placeholder*="少糖"]').inputValue()).toBe("少糖不要核桃");

        // 4. 快捷提问：选项是按钮，点一下就交、定格并显示选中项
        const quickCard = page.locator(".hc", { hasText: "先发哪一份食谱" }).first();
        expect(await quickCard.locator(".hc-quick-choices .hob-btn").count()).toBe(3);
        await quickCard.locator(".hc-quick-choices .hob-btn", { hasText: "低温发酵吐司" }).click();
        await quickCard.locator(".hc-head", { hasText: "已提交" }).waitFor();
        await page.locator(".hc.hc-disabled", { hasText: "先发哪一份食谱" }).waitFor();
        expect(await quickCard.locator(".hc-head").textContent()).toContain("已提交");
        expect(await quickCard.locator(".hc-quick-choices .hob-btn.hc-btn-chosen").textContent()).toContain("低温发酵吐司");
      } finally {
        await context.close();
      }
    } finally {
      await proxyVite?.close();
      detachWs();
      apiServer.close();
      hob.close();
    }
  }, TIMEOUT);
});

describe("420 卡片存值失败要说出来；演示页的值刷新后还在", () => {
  let server: TestViteServer;
  let browser: Browser;
  let base: string;

  beforeAll(async () => {
    server = await startTestVite("hob-cards-v2-420-vite-");
    base = server.url;
    browser = await launchTestBrowser();
  });

  afterAll(async () => {
    await browser?.close();
    await server?.close();
  });

  /** 多选胶囊：看这一项是不是选中（一次选了好几项，不能拿 .on 的个数算）。 */
  async function chipPressed(card: import("playwright-core").Locator, text: string) {
    return await card.locator(".hob-chip", { hasText: text }).first().getAttribute("aria-pressed");
  }

  it("演示页上改的卡片值刷新后还在；saveFail 能看失败提示和重试", async () => {
    const context = await browser.newContext({ viewport: DESKTOP, locale: "zh-CN" });
    await context.addInitScript(() => localStorage.setItem("hob.push-prompt-dismissed", "1"));
    const page = await context.newPage();
    page.setDefaultTimeout(60_000);
    try {
      // 1. 改一个值，刷新后还在（假接口把值存进浏览器本地）
      await page.goto(`${base}/?mock=1&scene=card-states`, { waitUntil: "load" });
      const live = page.locator(".hc", { hasText: "进工坊前准备清单" }).first();
      await live.waitFor();
      await live.locator(".hob-chip", { hasText: "大号帆布袋" }).click();
      await live.locator(".hc-checker", { hasText: "开课前 2 小时提醒" }).locator("input").click();
      await page.waitForTimeout(500);
      expect(await live.locator(".hc-fail").count()).toBe(0);
      await page.reload({ waitUntil: "load" });
      const liveReloaded = page.locator(".hc", { hasText: "进工坊前准备清单" }).first();
      await liveReloaded.waitFor();
      expect(await chipPressed(liveReloaded, "大号帆布袋")).toBe("true");
      expect(await liveReloaded.locator(".hc-checker input").isChecked()).toBe(false);

      // 2. ?saveFail=1：存值一律失败，底部出一行，值不丢，点重试还是失败
      await page.goto(`${base}/?mock=1&scene=card-states&saveFail=1`, { waitUntil: "load" });
      const failing = page.locator(".hc", { hasText: "进工坊前准备清单" }).first();
      await failing.waitFor();
      await failing.locator(".hob-chip", { hasText: "保温杯" }).click();
      const failRow = failing.locator(".hc-fail");
      await failRow.waitFor();
      expect(await failRow.textContent()).toContain("保存失败：网络断了");
      expect(await chipPressed(failing, "保温杯")).toBe("true");
      await failRow.getByRole("button", { name: "重试" }).click();
      await page.waitForTimeout(500);
      expect(await failing.locator(".hc-fail").count()).toBe(1);
      expect(await chipPressed(failing, "保温杯")).toBe("true");

      // 3. ?saveFail=once：第一次存不上，点重试存上，提示消失，刷新后还在
      await page.goto(`${base}/?mock=1&scene=card-states&saveFail=once`, { waitUntil: "load" });
      const once = page.locator(".hc", { hasText: "进工坊前准备清单" }).first();
      await once.waitFor();
      await once.locator(".hob-chip", { hasText: "发圈袖套" }).click();
      await once.locator(".hc-fail").waitFor();
      await once.locator(".hc-fail").getByRole("button", { name: "重试" }).click();
      await once.locator(".hc-fail").waitFor({ state: "detached" });
      expect(await chipPressed(once, "发圈袖套")).toBe("true");
      await page.reload({ waitUntil: "load" });
      const onceReloaded = page.locator(".hc", { hasText: "进工坊前准备清单" }).first();
      await onceReloaded.waitFor();
      expect(await chipPressed(onceReloaded, "发圈袖套")).toBe("true");
    } finally {
      await context.close();
    }
  }, TIMEOUT);

  it("存值失败出提示、值不丢、重试成功后提示消失；已定格和提交失败各说各的", async () => {
    const hob = makeHob({}, { memory: "off" });
    const app = createApp(hob.runtime, { home: hob.home });
    const apiServer = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    const detachWs = attachWebSockets(apiServer, hob.runtime);
    let proxyVite: TestViteServer | undefined;
    try {
      await new Promise<void>((resolve) => {
        if (apiServer.listening) resolve();
        else apiServer.once("listening", () => resolve());
      });
      const apiAddr = apiServer.address();
      if (!apiAddr || typeof apiAddr === "string") throw new Error("API server address missing");
      proxyVite = await startTestVite("hob-cards-v2-420-proxy-", {
        server: {
          proxy: { "/api": { target: `http://127.0.0.1:${apiAddr.port}`, changeOrigin: true, ws: true } },
        },
      });
      const url = proxyVite.url;

      const reply = [
        "两张卡放这里：",
        "",
        '<card title="周末工作坊报名" subtitle="周六下午社区厨房" badge="待你定" tone="warning">',
        '<input name="note" label="口味偏好" placeholder="少糖 / 坚果过敏等" />',
        '<choice name="bread" label="想做什么" options="酸种欧包|碱水结|肉桂卷" default="酸种欧包" />',
        '<toggle name="apron" label="需要现场借围裙" />',
        "<button primary submit>确认报名</button>",
        "</card>",
        "",
        '<card title="揉面前准备清单">',
        '<toggle name="flour" label="高筋面粉 500g 已称好" />',
        '<toggle name="yeast" label="耐高糖酵母 5g" />',
        "</card>",
      ].join("\n");
      hob.faux.setResponses([text(reply), text("收到，已记录！")]);
      await hob.runtime.router.send("hob", { text: "准备周末的烘焙工作坊" });
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => hob.runtime.store.cards().length === 2);

      const context = await browser.newContext({ viewport: DESKTOP, locale: "zh-CN" });
      await context.addInitScript(() => localStorage.setItem("hob.push-prompt-dismissed", "1"));
      const page = await context.newPage();
      page.setDefaultTimeout(60_000);
      try {
        const loginRes = await context.request.post(`${url}/api/login`, { data: { password: "test" } });
        expect(loginRes.status()).toBe(200);
        await page.goto(`${url}/#/chat/hob`, { waitUntil: "load" });
        const card = page.locator(".hc", { hasText: "周末工作坊报名" }).first();
        await card.waitFor();

        // 1. 网络断了：底部出一行，值留在界面上，点重试存上以后这一行消失
        await page.route("**/api/cards/*/values", (route) => route.abort("failed"));
        await card.locator('input[placeholder*="少糖"]').fill("少糖不要核桃");
        await card.locator(".hob-chip", { hasText: "肉桂卷" }).click();
        const failRow = card.locator(".hc-fail");
        await failRow.waitFor();
        expect(await failRow.textContent()).toContain("保存失败：网络断了");
        expect(await card.locator('input[placeholder*="少糖"]').inputValue()).toBe("少糖不要核桃");
        expect(await card.locator(".hob-chip.on").textContent()).toContain("肉桂卷");
        expect(await card.evaluate((el) => el.classList.contains("hc-disabled"))).toBe(false);

        await page.unroute("**/api/cards/*/values");
        await failRow.getByRole("button", { name: "重试" }).click();
        await failRow.waitFor({ state: "detached" });
        await page.reload({ waitUntil: "load" });
        const reloaded = page.locator(".hc", { hasText: "周末工作坊报名" }).first();
        await reloaded.waitFor();
        expect(await reloaded.locator('input[placeholder*="少糖"]').inputValue()).toBe("少糖不要核桃");
        expect(await reloaded.locator(".hob-chip.on").textContent()).toContain("肉桂卷");

        // 2. 卡片已经交过了（409）：讲清卡已经交过、刚才的改动没存，不给重试
        await page.route("**/api/cards/*/values", (route) => route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "这张卡片已操作" }) }));
        await reloaded.locator(".hc-checker input").click();
        const doneRow = reloaded.locator(".hc-fail");
        await doneRow.waitFor();
        expect(await doneRow.textContent()).toContain("卡片已提交，刚才的修改未保存");
        expect(await doneRow.getByRole("button").count()).toBe(0);
        expect(await reloaded.locator(".hc-checker input").isChecked()).toBe(true);
        await page.unroute("**/api/cards/*/values");

        // 3. 按按钮提交失败：同一行、同一种说法（没交上），重试以后卡片定格
        await page.route("**/api/cards/*", (route) => route.request().method() === "POST"
          ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "internal" }) })
          : route.continue());
        await reloaded.getByRole("button", { name: "确认报名" }).click();
        const submitRow = reloaded.locator(".hc-fail", { hasText: "提交失败：Hob 内部错误" });
        await submitRow.waitFor();
        expect(await reloaded.evaluate((el) => el.classList.contains("hc-disabled"))).toBe(false);
        await page.unroute("**/api/cards/*");
        await submitRow.getByRole("button", { name: "重试" }).click();
        await reloaded.locator(".hc-head", { hasText: "已提交" }).waitFor();
        await page.locator(".hc.hc-disabled", { hasText: "周末工作坊报名" }).waitFor();
        expect(await reloaded.locator(".hc-fail").count()).toBe(0);
        expect(await reloaded.locator(".hc-head").textContent()).toContain("已提交");
      } finally {
        await context.close();
      }
    } finally {
      await proxyVite?.close();
      detachWs();
      apiServer.close();
      hob.close();
    }
  }, TIMEOUT);
});
