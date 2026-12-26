import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser, startTestVite, type TestViteServer } from "./chrome.ts";

let server: TestViteServer;
let browser: Browser;
let page: Page;
let base: string;

beforeAll(async () => {
  server = await startTestVite("hob-assistant-look-vite-");
  base = server.url;
  browser = await launchTestBrowser();
  page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
});

afterAll(async () => { await browser?.close(); await server?.close(); });

const settings = (id: string) => page.goto(`${base}/?mock=1&scene=s1#/chat/${id}/assistant`);
// 助手设置是右栏最上面那一层
const block = () => page.locator(".panel-layer:not(.leaving) .sidebar-page-assistant");
const row = (label: string) => block().locator(".arow", { hasText: label });
const value = (label: string) => row(label).locator(".v");

describe("助手设置里的头像那一组", () => {
  it("写好的：标志物和代表色各一行，点头开这一行才能改，旁边是「重新写」", async () => {
    await settings("bird");
    await block().getByText("基本信息").waitFor();
    // 头像和名字在顶上，头像特征不再是单独一组，页面上没有说明文字
    expect(await block().locator(".as-name").innerText()).toBe("行业动态");
    expect(await block().getByText("头像特征").count()).toBe(0);
    expect(await block().getByText("点击头像更换").count()).toBe(0);
    expect(await block().getByText("只在画头像时用，助手工作时看不到。").count()).toBe(0);

    expect(await value("标志物").innerText()).toBe("小望远镜");
    expect(await value("代表色").innerText()).toBe("蓝");
    // 改之前没有输入框，点整行才变成输入框
    expect(await block().getByLabel("标志物").count()).toBe(0);
    await row("标志物").click();
    expect(await block().getByLabel("标志物").inputValue()).toBe("小望远镜");
    expect(await block().getByRole("button", { name: "重新写" }).count()).toBe(1);
    await page.keyboard.press("Escape");
    expect(await block().getByLabel("标志物").count()).toBe(0);
    expect(await value("标志物").innerText()).toBe("小望远镜");
  }, 30000);

  it("从火苗道具推出来的标志物也照常显示和改，页面上不标来源", async () => {
    // 服务器没写过：标志物从道具推出来（小机箱）
    await settings("server");
    await block().getByText("基本信息").waitFor();
    expect(await value("标志物").innerText()).toBe("小机箱");
    expect(await block().getByText("来自火苗的道具").count()).toBe(0);
    await row("标志物").click();
    const input = block().getByLabel("标志物");
    expect(await input.inputValue()).toBe("小机箱");
    await input.fill("小机柜");
    await input.blur();
    await expect.poll(() => value("标志物").innerText()).toBe("小机柜");
  }, 30000);

  it("没写的：显示「还没写」；点开旁边是「让模型写」，写了以后这一行先显示正在写再填上", async () => {
    await settings("house");
    await block().getByText("基本信息").waitFor();
    expect(await value("标志物").innerText()).toBe("尚未填写");
    await row("标志物").click();
    expect(await block().getByLabel("标志物").inputValue()).toBe("");
    await block().getByRole("button", { name: "让模型写" }).click();
    await expect.poll(() => value("标志物").innerText()).toBe("正在写…");
    await expect.poll(() => value("标志物").innerText(), { timeout: 10_000 }).toBe("小相框");
    await row("标志物").click();
    expect(await block().getByRole("button", { name: "重新写" }).count()).toBe(1);
  }, 30000);

  it("主助手：没有标志物可写，代表色一行照旧能改", async () => {
    await settings("hob");
    await block().getByText("基本信息").waitFor();
    expect(await value("标志物").innerText()).toBe("主助手没有标志物");
    expect(await block().getByLabel("标志物").count()).toBe(0);
    expect(await value("代表色").innerText()).toBe("橙");
    // 代表色点开是颜色列表，选一个就回来
    await row("代表色").click();
    const picker = page.locator(".panel-layer:not(.leaving) .sidebar-page-assistantPick");
    await picker.locator(".pickrow").first().waitFor();
    await picker.getByRole("radio", { name: "蓝", exact: true }).click();
    await expect.poll(() => value("代表色").innerText()).toBe("蓝");
  }, 30000);
});
