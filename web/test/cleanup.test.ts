import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser, startTestVite, type TestViteServer } from "./chrome.ts";

let server: TestViteServer;
let browser: Browser;
let page: Page;
let base: string;
const BROWSER_TEST_TIMEOUT = 90_000;

beforeAll(async () => {
  server = await startTestVite("hob-cleanup-vite-", {
    server: { proxy: {} },
    plugins: [{ name: "cleanup-test-exports", enforce: "pre", transform(code, id) {
      if (id.endsWith("/components/Items.tsx")) return `${code}\nexport { QuestionCard, JobCard };`;
    } }],
  });
  await server.server.transformRequest("/src/main.tsx");
  await server.server.transformRequest("/test/cleanup-fixture.jsx");
  base = server.url;
  browser = await launchTestBrowser();
  page = await browser.newPage({ locale: "zh-CN" });
  page.setDefaultTimeout(60_000);
  page.setDefaultNavigationTimeout(60_000);
});
afterAll(async () => { await page?.close(); await browser?.close(); await server?.close(); });

async function fixture(name: string) { await page.goto(`${base}/test/cleanup-fixture.html?fixture=${name}&lang=zh-CN`); }
async function calls(key: string) { return page.evaluate((k) => (window as unknown as { cleanupCalls: Record<string, number> }).cleanupCalls[k], key); }

describe("前端失败路径", () => {
  it("云桌面展开默认 720，摆不下时左栏让位，拖到最宽按视口、左栏和高度封顶，刷新恢复左栏偏好和宽度", async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${base}/?mock=1&a=hob&desktop=ready&lang=zh-CN`);
    const prompt = page.getByRole("button", { name: "暂不开启" });
    if (await prompt.isVisible()) await prompt.click();
    const sideWidth = async () => Math.round((await page.locator(".sidestack").boundingBox())?.width ?? 0);
    const panel = page.locator(".panelwrap.focus");
    const panelWidth = async () => Math.round((await panel.boundingBox())?.width ?? 0);
    const dragFarLeft = async () => {
      const handle = (await page.locator(".panel-resize").boundingBox())!;
      await page.mouse.move(handle.x + 4, 400);
      await page.mouse.down();
      await page.mouse.move(handle.x - 2000, 400, { steps: 5 });
      await page.mouse.up();
    };
    expect(await sideWidth()).toBeGreaterThan(0);
    await page.getByRole("button", { name: "在侧栏展开", exact: true }).first().click();
    await expect.poll(panelWidth).toBe(720);
    expect(await panel.locator(".sidebar-card").count()).toBe(0);
    // 1440 宽放不下三栏：左栏让出来，对话头上出现展开左栏
    await expect.poll(sideWidth).toBe(0);
    await expect.poll(() => page.getByRole("button", { name: "展开左栏" }).isVisible()).toBe(true);
    // 往左拖很远也只到上限：给对话留 420px，算上图标栏
    await dragFarLeft();
    await expect.poll(panelWidth).toBe(948);
    // 用户硬要开左栏：开着，云桌面收到上限以内，拖过的宽度不变
    await page.getByRole("button", { name: "展开左栏" }).click();
    await expect.poll(sideWidth).toBe(296);
    await expect.poll(panelWidth).toBe(652);
    // 用户自己收起：记进偏好，云桌面回到拖过的宽度
    await page.getByRole("button", { name: "收起左栏" }).click();
    await expect.poll(panelWidth).toBe(948);
    // 矮一些的屏幕：按画面放满高度封顶
    await page.setViewportSize({ width: 1920, height: 700 });
    await dragFarLeft();
    await expect.poll(panelWidth).toBe(976);
    await page.reload();
    await expect.poll(() => page.getByRole("button", { name: "展开左栏" }).isVisible()).toBe(true);
    await page.getByRole("button", { name: "展开左栏" }).click();
    await page.getByRole("button", { name: "在侧栏展开", exact: true }).first().click();
    // 1920 宽摆得下：左栏不让
    await expect.poll(panelWidth).toBe(976);
    expect(await sideWidth()).toBe(296);
    await page.getByRole("button", { name: "缩小右栏", exact: true }).first().click();
    expect(await page.locator(".panelwrap .sidebar-card").count()).toBeGreaterThan(0);
  }, BROWSER_TEST_TIMEOUT);

  it("右栏各页只有一个离开这一步的键，收起展开后回到首页", async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const go = async (query: string) => {
      await page.goto(`${base}/${query}`);
      const prompt = page.getByRole("button", { name: "暂不开启" });
      if (await prompt.isVisible()) await prompt.click();
    };
    const root = page.locator(".panelwrap > .panel > .phead");
    const top = page.locator(".panel-layer:not(.leaving) .panel-head").last();
    const check = async (head: typeof top) => {
      // 一个头上只有一个离开这一步的键：桌面上根页是「收起右栏」，进到下一层是「返回」，不同时出现
      const leave = head.locator('button[title="收起右栏"]:visible, button[title="返回"]:visible');
      await expect.poll(() => leave.count()).toBe(1);
      expect(await leave.first().isVisible()).toBe(true);
      expect(await head.locator('button[title="关闭"]:visible').count()).toBe(0);
    };
    const back = async () => { await top.getByTitle("返回").click(); };
    await go("?mock=1&a=hob&desktop=ready&lang=zh-CN");
    await check(root);
    await page.locator('.now-acts button[title="在侧栏展开"]').click();
    await check(page.locator(".focus-head"));
    await page.locator('.focus-head button[title="收起右栏"]').click();
    await page.getByRole("button", { name: "展开右栏" }).click();
    await check(root);
    expect(await page.locator(".focus-head").count()).toBe(0);
    await root.getByTitle("编辑助手").click();
    await check(top);
    await back();
    for (const title of ["定时任务", "技能", "知识库", "规则"]) {
      await page.locator(".panelwrap > .panel .pbody").getByText(title, { exact: false }).first().click();
      await check(top);
      if (title === "定时任务") {
        await page.locator(".panel-layer:not(.leaving) .pbody button").first().click();
        await check(top);
        await back();
        await top.getByTitle("新建定时任务").click();
        await check(top);
        await back();
      }
      await back();
    }
    await page.locator(".chat").getByText("排查页面卡顿").first().click();
    await check(top);
    await top.getByTitle("切换全宽").click();
    await check(top);
    await back();
    await go("?mock=1&a=server&lang=zh-CN");
    await page.locator(".chat").getByText("清理旧日志").first().click();
    await page.locator(".panel-layer:not(.leaving)").getByText("log-cleanup-1031.md", { exact: false }).first().click();
    await check(top);
    await top.getByTitle("切换全宽").click();
    await check(top);
    await go("?mock=1&scene=topics&lang=zh-CN#/group/g-topics");
    await check(root);
    await root.getByTitle("编辑群").click();
    await check(top);
    await back();
    await page.locator(".panelwrap > .panel .gm-open").first().click();
    await check(top);
    await go("?mock=1&scene=topics&lang=zh-CN#/group/t-remember");
    await check(root);
    await go("?mock=1&lang=zh-CN");
    await page.locator('.rail button.side-home').click();
    await page.locator(".sidestack button.more").filter({ hasText: "全部" }).last().click();
    await check(top);

    await page.setViewportSize({ width: 390, height: 844 });
    await go("?mock=1&a=hob&desktop=ready&lang=zh-CN&tab=chats");
    await page.getByText("主助手", { exact: true }).first().click();
    await page.getByRole("button", { name: "助手信息" }).click();
    expect(await page.getByRole("button", { name: "收起右栏" }).count()).toBe(0);
    await page.getByTitle("编辑助手").last().click();
    expect(await page.getByRole("button", { name: "收起右栏" }).count()).toBe(0);
    await page.getByTitle("返回").last().click();
    await page.getByTitle("返回").last().click();
    await page.locator(".chat").getByText("排查页面卡顿").first().click();
    expect(await page.getByRole("button", { name: "收起右栏" }).count()).toBe(0);
  }, BROWSER_TEST_TIMEOUT);

  it("F19 混排保存后浏览器刷新仍按原顺序展示", async () => {
    await fixture("pins");
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await page.getByRole("button", { name: "保存顺序" }).click();
    await expect.poll(() => page.locator("output").textContent()).toBe("g,a,b");
    await expect.poll(() => page.evaluate(() => localStorage.getItem("fixture.assistants"))).toContain('"b":2');
    await page.reload();
    await expect.poll(() => page.locator("output").textContent()).toBe("g,a,b");
  }, BROWSER_TEST_TIMEOUT);
  it("F21 提交失败后单问题卡可重新选择", async () => {
    await fixture("question");
    await page.getByRole("button", { name: /继续/ }).click();
    await expect.poll(() => calls("answer")).toBe(1);
    await expect.poll(() => page.getByRole("button", { name: /暂停/ }).isEnabled()).toBe(true);
    await page.getByRole("button", { name: /暂停/ }).click();
    await expect.poll(() => calls("answer")).toBe(2);
  }, BROWSER_TEST_TIMEOUT);
  it("F22 任务详情里补话失败保留草稿，组字 Enter 不发送", async () => {
    await fixture("job");
    const input = page.getByPlaceholder("补充说明或更正方向");
    await input.fill("保留这段文字");
    await input.dispatchEvent("keydown", { key: "Enter", isComposing: true });
    expect(await calls("reply")).toBe(0);
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect.poll(() => calls("reply")).toBe(1);
    await expect.poll(() => input.inputValue()).toBe("保留这段文字");
  }, BROWSER_TEST_TIMEOUT);
  it("F29 翻页提示在深浅主题都使用 text3", async () => {
    await fixture("older");
    const color = async () => page.locator(".older-messages").evaluate(el => [getComputedStyle(el).color, getComputedStyle(document.documentElement).getPropertyValue("--text3").trim()]);
    for (const dark of [false, true]) {
      await page.evaluate(value => document.documentElement.classList.toggle("dark", value), dark);
      const [actual, variable] = await color();
      const expected = await page.evaluate(value => { const el = document.createElement("span"); el.style.color = value; document.body.append(el); const result = getComputedStyle(el).color; el.remove(); return result; }, variable);
      expect(actual).toBe(expected);
    }
  }, BROWSER_TEST_TIMEOUT);
  it("插件配置按类型显示，密钥留空不提交，OAuth 窗口保留 opener", async () => {
    await fixture("mcp");
    const connect = page.getByRole("button", { name: "连接", exact: true });
    await expect.poll(() => connect.isDisabled()).toBe(true);
    expect(await page.getByText("缺少：名称。填写并保存后自动连接。").isVisible()).toBe(true);
    expect(await page.getByLabel("密钥").getAttribute("type")).toBe("password");
    expect(await page.getByLabel("数量").getAttribute("min")).toBe("1");
    expect(await page.getByLabel("数量").getAttribute("max")).toBe("10");
    expect(await page.getByLabel("开关").isChecked()).toBe(true);
    expect((await page.getByLabel("选项").textContent())?.trim()).toBe("a");
    await page.getByLabel("名称").fill("example");
    await page.locator('input[type="file"]').setInputFiles({ name: "example-file", mimeType: "text/plain", buffer: Buffer.from("/tmp/example-file") });
    await page.getByLabel("目录路径").fill("/tmp/example-dir");
    await page.evaluate(() => { (window as any).open = (...args: unknown[]) => { (window as any).popupArgs = args; return { location: {}, closed: true, close() {} }; }; });
    await connect.click();
    await expect.poll(() => calls("oauth")).toBe(1);
    await expect.poll(() => calls("plugins")).toBeGreaterThanOrEqual(3);
    expect(await page.evaluate(() => (window as any).popupArgs)).toEqual(["", "_blank"]);
    const saved = await page.evaluate(() => (window as any).savedPluginValues);
    expect(saved).toEqual({ NAME: "example", FILE: "/tmp/example-file", DIR: "/tmp/example-dir" });
    expect(saved).not.toHaveProperty("SECRET");
  }, BROWSER_TEST_TIMEOUT);
  it("助手设置与手机入口使用插件范围", async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${base}/?mock=1&scene=plugin-demo&lang=zh-CN#/chat/hob/assistant`);
    const prompt = page.getByRole("button", { name: "暂不开启" });
    if (await prompt.isVisible()) await prompt.click();
    const toggle = page.getByRole("switch", { name: "GitHub" });
    await expect.poll(() => toggle.getAttribute("aria-checked")).toBe("true");
    await toggle.click();
    await expect.poll(() => toggle.getAttribute("aria-checked")).toBe("false");
    await page.locator(".rail-plugins").click();
    await page.locator(".setnav").getByRole("button", { name: /GitHub/ }).click();
    await expect.poll(() => page.locator(".plugin-content").getByRole("switch", { name: "Hob" }).getAttribute("aria-checked")).toBe("false");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${base}/?mock=1&scene=plugin-demo&lang=zh-CN`);
    const dismiss = page.getByRole("button", { name: "暂不开启" });
    if (await dismiss.isVisible()) await dismiss.click();
    // 手机上的插件入口在底部「我」页（顶栏只留头像、搜索、新建）
    await page.locator(".mtab", { hasText: "我" }).click();
    await page.locator(".mme .setitem", { hasText: "插件" }).click();
    await expect.poll(() => new URL(page.url()).hash).toBe("#/plugins");
  }, BROWSER_TEST_TIMEOUT);
  it("工具开关和助手范围保存到插件，没有提供方式的选项", async () => {
    await fixture("mcp");
    const tool = page.getByRole("switch", { name: "read" });
    await tool.click();
    await expect.poll(() => calls("mcp")).toBe(1);
    expect(await tool.getAttribute("aria-checked")).toBe("true");
    await tool.click();
    await expect.poll(() => tool.getAttribute("aria-checked")).toBe("false");
    expect(await page.evaluate(() => (window as any).lastPluginPatch.tools.read.enabled)).toBe(false);
    expect(await page.getByText("提供方式").count()).toBe(0);
    await page.getByRole("switch", { name: "示例助手" }).click();
    await expect.poll(() => page.evaluate(() => (window as any).lastPluginPatch.assistants)).toEqual(["hob"]);
  }, BROWSER_TEST_TIMEOUT);
  it("插件开关失败保留原状态并以服务端返回为准", async () => {
    await fixture("mcp");
    const openMenu = async () => {
      await page.getByRole("button", { name: "更多", exact: true }).click();
    };
    const toggle = () => page.getByRole("button", { name: /^(停用|启用)$/ }).first();
    await openMenu();
    await toggle().click();
    await expect.poll(() => calls("mcp")).toBe(1);
    await expect.poll(() => page.getByRole("alert").textContent()).toBe("测试失败");
    expect(await toggle().isVisible()).toBe(true);
    await toggle().click();
    await expect.poll(() => calls("mcp")).toBe(2);
    expect(await toggle().isVisible()).toBe(true);
    await toggle().click();
    await expect.poll(() => calls("mcp")).toBe(3);
    expect(await toggle().textContent()).toBe("启用");
  }, BROWSER_TEST_TIMEOUT);
});
