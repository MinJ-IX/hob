import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import type { Browser, Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../server/src/http.ts";
import { attachWebSockets } from "../../server/src/main.ts";
import { makeHob, type TestHob } from "../../server/test/helpers.ts";
import { launchTestBrowser, startTestVite, type TestViteServer } from "./chrome.ts";

let hob: TestHob;
let apiServer: ReturnType<typeof serve>;
let detachWs: () => void;
let vite: TestViteServer;
let browser: Browser;
let page: Page;
let baseUrl = "";

const TIMEOUT = 90_000;

beforeAll(async () => {
  hob = makeHob();
  const app = createApp(hob.runtime, { home: hob.home });
  apiServer = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  detachWs = attachWebSockets(apiServer, hob.runtime);
  await once(apiServer, "listening");
  const apiPort = (apiServer.address() as AddressInfo).port;
  const apiTarget = `http://127.0.0.1:${apiPort}`;

  vite = await startTestVite("hob-empty-loading-vite-", {
    server: {
      proxy: {
        "/api": {
          target: apiTarget,
          changeOrigin: true,
          ws: true,
        },
      },
    },
  });
  baseUrl = vite.url;

  browser = await launchTestBrowser();
  page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
  page.setDefaultTimeout(60_000);
  page.setDefaultNavigationTimeout(60_000);
  await page.goto(baseUrl);
  await page.locator(".login input[type='password']").fill("test");
  await page.locator(".login button.hob-btn-primary").click();
  await page.waitForSelector(".rail");
}, TIMEOUT);

afterAll(async () => {
  await browser?.close();
  await vite?.close();
  detachWs?.();
  await new Promise<void>((resolve) => apiServer?.close(() => resolve()));
  hob?.close();
});

async function resetHome() {
  await page.goto(`${baseUrl}/`);
  await page.waitForSelector(".rail");
}

describe("空、加载、出错三种状态（浏览器集成）", () => {
  it("对话页：接口慢 1 秒显示骨架不闪空状态；500 显示错误和重试并可恢复", async () => {
    await resetHome();
    const slowPattern = "**/api/assistants/hob/items*";
    let mode: "slow" | "error" | "ok" = "slow";
    await page.route(slowPattern, async (route) => {
      if (mode === "slow") {
        await new Promise((r) => setTimeout(r, 1000));
        await route.continue();
      } else if (mode === "error") {
        await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "模拟对话接口失败" }) });
      } else {
        await route.continue();
      }
    });

    // 1) 1 秒延迟：>300ms 出现对话骨架，且期间不出现空状态
    await page.locator(".pins .pin").first().click();
    await page.waitForSelector(".hob-sk-chat", { timeout: 5000 });
    expect(await page.locator(".hello").count()).toBe(0);
    await page.waitForSelector(".hello", { timeout: 5000 });

    // 2) 重新打开并让接口返回 500：出现错误状态与重试按钮，顶栏和输入框保留
    await resetHome();
    mode = "error";
    await page.locator(".pins .pin").first().click();
    await page.waitForSelector(".hob-error-state", { timeout: 5000 });
    expect(await page.locator(".chead").count()).toBe(1);
    expect(await page.locator(".comp").count()).toBe(1);
    expect(await page.locator(".hob-error-state").innerText()).toContain("模拟对话接口失败");

    // 3) 点击重试恢复正常
    mode = "ok";
    await page.locator(".hob-error-state button", { hasText: "重试" }).click();
    await page.waitForSelector(".hello", { timeout: 5000 });
    expect(await page.locator(".hob-error-state").count()).toBe(0);
    await page.unroute(slowPattern);
  }, TIMEOUT);

  it("应用页：接口慢 1 秒显示骨架不闪空状态；500 显示错误和重试并可恢复", async () => {
    let mode: "slow" | "error" | "ok" = "slow";
    const pattern = "**/api/apps";
    await page.route(pattern, async (route) => {
      if (mode === "slow") {
        await new Promise((r) => setTimeout(r, 1000));
        await route.continue();
      } else if (mode === "error") {
        await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "模拟应用接口失败" }) });
      } else {
        await route.continue();
      }
    });

    // 刷新首页，让 bootstrap 阶段 /api/apps 处于慢加载；立刻切到应用页观察骨架
    await page.goto(`${baseUrl}/`);
    await page.waitForSelector(".rail-apps", { timeout: 5000 });
    await page.locator(".rail-apps").click();
    await page.waitForSelector(".hob-sk-cards", { timeout: 5000 });
    expect(await page.locator(".hob-empty-state").count()).toBe(0);
    await page.waitForSelector(".hob-empty-state", { timeout: 5000 });
    expect(await page.locator(".hob-empty-state").innerText()).toContain("暂无应用");
    expect(await page.locator(".hob-empty-state").innerText()).toContain("让 Hob 做一个");

    // 500 出错与重试恢复
    mode = "error";
    await page.goto(`${baseUrl}/`);
    await page.waitForSelector(".rail-apps", { timeout: 5000 });
    await page.locator(".rail-apps").click();
    await page.waitForSelector(".hob-error-state", { timeout: 5000 });
    expect(await page.locator(".hob-error-state").innerText()).toContain("模拟应用接口失败");

    mode = "ok";
    await page.locator(".hob-error-state button", { hasText: "重试" }).click();
    await page.waitForSelector(".hob-empty-state", { timeout: 5000 });
    expect(await page.locator(".hob-empty-state").innerText()).toContain("暂无应用");
    await page.unroute(pattern);
  }, TIMEOUT);

  it("知识库页：接口慢 1 秒显示骨架不闪空状态；500 显示错误和重试并可恢复", async () => {
    await resetHome();
    let mode: "slow" | "error" | "ok" = "slow";
    const pattern = "**/api/knowledge*";
    await page.route(pattern, async (route) => {
      if (mode === "slow") {
        await new Promise((r) => setTimeout(r, 1000));
        await route.continue();
      } else if (mode === "error") {
        await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "模拟知识库失败" }) });
      } else {
        await route.continue();
      }
    });

    await page.locator(".rail-knowledge").click();
    await page.waitForSelector(".knowledge-main .hob-sk-list", { timeout: 5000 });
    expect(await page.locator(".knowledge-main .hob-empty-state").count()).toBe(0);
    await page.waitForSelector(".knowledge-main .hob-empty-state", { timeout: 5000 });
    expect(await page.locator(".knowledge-main .hob-empty-state").innerText()).toContain("上传文件");

    // 切回首页清空状态再测试 500
    await page.locator(".rail .side-home").click();
    mode = "error";
    await page.locator(".rail-knowledge").click();
    await page.waitForSelector(".knowledge-main .hob-error-state", { timeout: 5000 });
    expect(await page.locator(".knowledge-main .hob-error-state").innerText()).toContain("模拟知识库失败");

    mode = "ok";
    await page.locator(".knowledge-main .hob-error-state button", { hasText: "重试" }).click();
    await page.waitForSelector(".knowledge-main .hob-empty-state", { timeout: 5000 });
    await page.unroute(pattern);
  }, TIMEOUT);

  it("右栏技能：接口慢 1 秒显示骨架不闪空状态；500 显示错误和重试并可恢复", async () => {
    let mode: "slow" | "error" | "ok" = "slow";
    const pattern = "**/api/assistants/hob/skills";
    await page.route(pattern, async (route) => {
      if (mode === "slow") {
        await new Promise((r) => setTimeout(r, 1000));
        await route.continue();
      } else if (mode === "error") {
        await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "模拟技能失败" }) });
      } else {
        await route.continue();
      }
    });

    await resetHome();
    await page.locator(".pins .pin").first().click();
    await page.waitForSelector(".panel .sidebar-info");
    await page.locator(".panel button", { hasText: "技能" }).click({ force: true });
    await page.waitForSelector(".sidebar-page-skills .hob-sk-list", { timeout: 5000 });
    expect(await page.locator(".sidebar-page-skills .hob-empty-state").count()).toBe(0);
    await page.waitForSelector(".sidebar-page-skills .hob-empty-state", { timeout: 5000 });
    expect(await page.locator(".sidebar-page-skills .hob-empty-state").innerText()).toContain("暂无技能");

    // 重新进入并让接口返回 500：绝对不能显示空状态，而要显示错误与重试
    mode = "error";
    await page.goto(`${baseUrl}/`);
    await page.waitForSelector(".pins .pin");
    await page.locator(".pins .pin").first().click();
    await page.waitForSelector(".panel .sidebar-info");
    await page.locator(".panel button", { hasText: "技能" }).click({ force: true });
    await page.waitForSelector(".sidebar-page-skills .hob-error-state", { timeout: 5000 });
    expect(await page.locator(".sidebar-page-skills .hob-empty-state").count()).toBe(0);
    expect(await page.locator(".sidebar-page-skills .hob-error-state").innerText()).toContain("模拟技能失败");

    mode = "ok";
    await page.locator(".sidebar-page-skills .hob-error-state button", { hasText: "重试" }).click();
    await page.waitForSelector(".sidebar-page-skills .hob-empty-state", { timeout: 5000 });
    await page.unroute(pattern);
  }, TIMEOUT);
});
