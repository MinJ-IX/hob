import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser, startTestVite, type TestViteServer } from "./chrome.ts";

let server: TestViteServer;
let browser: Browser;
let page: Page;

beforeAll(async () => {
  server = await startTestVite("hob-providers-ui-vite-");
  browser = await launchTestBrowser();
  page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
  page.setDefaultTimeout(30_000);
});
afterAll(async () => { await browser?.close(); await server?.close(); });

describe("服务商详情", () => {
  it("管理模型、思考档和连接修改，并保护默认模型", async () => {
    await page.goto(`${server.url}/?mock=1&lang=zh-CN#/settings/providers`);
    await page.getByRole("button", { name: /我的代理/ }).click();
    expect(await page.getByRole("button", { name: "保存", exact: true }).count()).toBe(0);
    const gpt = page.locator(".provider-model").filter({ hasText: "GPT X" });
    expect(await gpt.count()).toBe(1);
    const roster = gpt.getByRole("button", { name: "加入可用模型" });
    expect(await roster.getAttribute("aria-pressed")).toBe("false");
    await roster.click();
    await expect.poll(() => roster.getAttribute("aria-pressed")).toBe("true");
    await roster.click();
    await expect.poll(() => roster.getAttribute("aria-pressed")).toBe("false");
    await roster.click();
    await expect.poll(() => roster.getAttribute("aria-pressed")).toBe("true");

    await gpt.locator(".provider-model-label").click();
    const image = gpt.getByRole("button", { name: "图像输入", exact: true });
    expect(await image.getAttribute("aria-pressed")).toBe("true");
    await image.click();
    await expect.poll(() => image.getAttribute("aria-pressed")).toBe("false");
    await gpt.locator(".think-levels > .disclosure-row").click();
    const level = gpt.getByLabel("关闭");
    await level.fill("off-value");
    await level.blur();
    await expect.poll(() => gpt.getByText("已保存思考档").isVisible()).toBe(true);

    await page.evaluate(async () => {
      const load = new Function("return import('/src/store.ts')") as () => Promise<{ saveSettings: (patch: unknown) => Promise<boolean> }>;
      const store = await load();
      await store.saveSettings({ models: { conversation: { ref: "my-proxy/gpt-x", thinking: "off" } } });
    });
    await expect.poll(() => gpt.getByText("默认模型", { exact: true }).count()).toBe(1);
    expect(await gpt.getByRole("button", { name: "加入可用模型" }).count()).toBe(0);

    const gemini = page.locator(".provider-model").filter({ hasText: "Gemini Sample" });
    await gemini.locator(".provider-model-label").click();
    await gemini.getByRole("button", { name: "从这个服务商移除这个模型" }).click();
    await gemini.getByRole("button", { name: "确认移除" }).click();
    await expect.poll(() => gemini.count()).toBe(0);

    await page.locator(".formcard input").first().fill("示例代理");
    expect(await page.getByRole("button", { name: "保存", exact: true }).isVisible()).toBe(true);
    expect(await page.getByRole("button", { name: "取消", exact: true }).isVisible()).toBe(true);
  }, 90_000);

  it("服务商页把添加服务商放最上、Claude 不可用时收成一行，兼容接口保存放表单最后", async () => {
    await page.goto(`${server.url}/?mock=1&lang=zh-CN#/settings/providers`);
    await page.waitForSelector(".claude-compact");

    // 「添加服务商」在「已配置的服务商」和「Claude 订阅」之上，且 Claude 不可用时不显示「保存」
    const layout = await page.evaluate(() => {
      const addBtn = [...document.querySelectorAll(".setmain button")].find((el) => el.textContent?.includes("添加服务商"));
      const configuredLbl = [...document.querySelectorAll(".setmain .lbl")].find((el) => el.textContent?.trim() === "已配置的服务商");
      const claude = document.querySelector(".claude-compact");
      const saveBtns = [...document.querySelectorAll(".setmain button")].filter((el) => el.textContent?.trim() === "保存");
      return {
        addTop: addBtn?.getBoundingClientRect().top ?? -1,
        configuredTop: configuredLbl?.getBoundingClientRect().top ?? -1,
        claudeTop: claude?.getBoundingClientRect().top ?? -1,
        saveCount: saveBtns.length,
      };
    });
    expect(layout.addTop).toBeGreaterThan(0);
    expect(layout.configuredTop).toBeGreaterThan(layout.addTop);
    expect(layout.claudeTop).toBeGreaterThan(layout.configuredTop);
    expect(layout.saveCount).toBe(0);

    // 点进添加兼容接口：保存按钮在模型区块下面
    await page.getByRole("button", { name: "添加服务商" }).click();
    expect(await page.getByText("提供完整的模型目录").count()).toBe(0);
    expect(await page.getByText("填写服务地址、协议与模型").count()).toBe(0);
    await page.getByRole("button", { name: /兼容接口/ }).click();
    const formOrder = await page.evaluate(() => {
      const modelsLbl = [...document.querySelectorAll(".setmain .lbl")].find((el) => el.textContent?.trim() === "模型");
      const saveBtn = [...document.querySelectorAll(".setmain button")].find((el) => el.textContent?.trim() === "保存");
      const formCard = document.querySelector(".setmain .formcard");
      return {
        modelsTop: modelsLbl?.getBoundingClientRect().top ?? -1,
        saveTop: saveBtn?.getBoundingClientRect().top ?? -1,
        saveInsideFormCard: Boolean(formCard && saveBtn && formCard.contains(saveBtn)),
      };
    });
    expect(formOrder.modelsTop).toBeGreaterThan(0);
    expect(formOrder.saveTop).toBeGreaterThan(formOrder.modelsTop);
    expect(formOrder.saveInsideFormCard).toBe(false);
  }, 90_000);

  it("添加兼容接口只有一块模型列表，开关能加能去，新建隐藏标识、保存按名称生成、编辑时显示标识", async () => {
    await page.goto(`${server.url}/?mock=1&lang=zh-CN#/settings/providers`);
    await page.getByRole("button", { name: "添加服务商" }).click();
    await page.getByRole("button", { name: /兼容接口/ }).click();

    // 新建时不显示标识，更多收起着
    expect(await page.locator(".provider-heading").innerText()).not.toContain("标识");
    expect(await page.locator(".setmain .formcard input").count()).toBe(3);
    expect(await page.locator(".provider-more-card").count()).toBe(0);

    const inputs = page.locator(".setmain .formcard input");
    await inputs.nth(0).fill("My Demo Proxy");
    await inputs.nth(1).fill("http://127.0.0.1:8080/v1");
    await inputs.nth(2).fill("sk-demo");
    expect(await page.locator(".provider-heading").innerText()).not.toContain("标识");

    // 获取模型列表后只有一块模型列表（「接口上的模型」不再单独出现）
    await page.getByRole("button", { name: "获取模型列表" }).click();
    await expect.poll(() => page.locator(".provider-model").count()).toBe(3);
    expect(await page.getByText("接口上的模型").count()).toBe(0);

    // 开关能加能去
    const firstSwitch = page.locator(".provider-model").first().getByRole("button", { name: "加入模型" });
    expect(await firstSwitch.getAttribute("aria-pressed")).toBe("false");
    await firstSwitch.click();
    await expect.poll(() => firstSwitch.getAttribute("aria-pressed")).toBe("true");
    await firstSwitch.click();
    await expect.poll(() => firstSwitch.getAttribute("aria-pressed")).toBe("false");
    await firstSwitch.click();
    await expect.poll(() => firstSwitch.getAttribute("aria-pressed")).toBe("true");

    // 手动添加在同一块里
    await page.getByRole("button", { name: "手动添加" }).click();
    await page.getByPlaceholder("手动填写模型 ID，如 gpt-4o-mini").fill("custom-model");
    await page.getByRole("button", { name: "添加", exact: true }).click();
    await expect.poll(() => page.locator(".provider-model").count()).toBe(4);

    // 展开「更多」可以看到可选的标识输入框（不填则保存时按名称生成）
    await page.getByRole("button", { name: "更多" }).click();
    await page.waitForSelector(".provider-more-card");
    expect(await page.locator(".provider-more-card input").getAttribute("placeholder")).toBe("my-demo-proxy");

    // 保存后回到列表，再点进编辑可以看到按名称生成的标识，且获取模型仍在一块里
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await page.getByRole("button", { name: /My Demo Proxy/ }).click();
    expect(await page.locator(".provider-heading").innerText()).toContain("标识 my-demo-proxy");
    await page.getByRole("button", { name: "获取模型列表" }).click();
    await expect.poll(() => page.locator(".provider-model").count()).toBe(4);
    expect(await page.getByText("接口上的模型").count()).toBe(0);
  }, 90_000);

  it("只有一个可用模型时不标「请确认用途」，多个时才标", async () => {
    await page.goto(`${server.url}/?mock=1&lang=zh-CN#/settings/models`);
    await page.waitForSelector(".model-row");
    // 将可用模型设为 1 个未确认用途的模型
    await page.evaluate(async () => {
      const load = new Function("return import('/src/store.ts')") as () => Promise<{ saveSettings: (patch: unknown) => Promise<boolean> }>;
      const store = await load();
      await store.saveSettings({
        models: {
          roster: [{ ref: "faux/fast", note: "", scoresConfirmed: false }],
          conversation: { ref: "faux/fast", thinking: "low" },
          work: { ref: "faux/fast", thinking: "low" },
        },
      });
    });
    await expect.poll(() => page.locator(".model-row").count()).toBe(1);
    expect(await page.locator(".model-use-warning").count()).toBe(0);

    // 多个可用模型时显示「请确认用途」
    await page.evaluate(async () => {
      const load = new Function("return import('/src/store.ts')") as () => Promise<{ saveSettings: (patch: unknown) => Promise<boolean> }>;
      const store = await load();
      await store.saveSettings({
        models: {
          roster: [
            { ref: "faux/fast", note: "", scoresConfirmed: false },
            { ref: "faux/smart", note: "", scoresConfirmed: false },
          ],
        },
      });
    });
    await expect.poll(() => page.locator(".model-row").count()).toBe(2);
    expect(await page.locator(".model-use-warning").count()).toBe(2);
  }, 90_000);
});
