// 市场应用安装确认卡（AppInstallCard）与应用环境变量安全配置卡（AppEnvCard）前端端到端交互测试。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser, startTestVite, type TestViteServer } from "./chrome.ts";

let server: TestViteServer;
let browser: Browser;
let page: Page;
let baseUrl: string;

beforeAll(async () => {
  server = await startTestVite("hob-app-action-cards-vite-");
  baseUrl = server.url;
  browser = await launchTestBrowser();
  page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
  page.setDefaultTimeout(30_000);
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

async function visit(url: string, width = 1440, height = 900) {
  await page.setViewportSize({ width, height });
  await page.goto("about:blank");
  await page.goto(`${baseUrl}${url}`, { waitUntil: "load" });
  await page.waitForSelector(".app-action-card");
}

describe("市场应用安装确认卡与安全配置卡交互", () => {
  it("安装确认卡：必填校验、展开详情、填密钥提交后收成一行零明文、取消态与 TOCTOU 过期态", async () => {
    await visit("/?mock=1&lang=zh-CN&scene=app-market-env-cards", 1440, 900);

    const openInstallCard = page.locator(".app-action-card", { hasText: "Webhook 转发器" });
    await openInstallCard.waitFor({ state: "visible" });
    expect(await openInstallCard.textContent()).toContain("第三方");
    // 卡面上只有要填的、风险提醒和按钮；用途、来源、命令、变量名都收在「详情」里
    expect(await openInstallCard.locator(".aac-risk").textContent()).toContain("以 Hob 的权限运行");
    for (const text of ["我帮你预填了巡检周期", "npm ci --omit=dev", "API_TOKEN"]) expect(await openInstallCard.textContent()).not.toContain(text);
    await openInstallCard.locator(".disclosure-row", { hasText: "详情" }).click();
    for (const text of ["我帮你预填了巡检周期", "健康状态自检频率"]) expect(await openInstallCard.textContent()).toContain(text);
    expect(await openInstallCard.textContent()).toContain("npm ci --omit=dev");
    expect(await openInstallCard.textContent()).toContain("node server.mjs");
    expect(await openInstallCard.textContent()).toContain("API_TOKEN");

    // 预填值 CHECK_INTERVAL 为 30
    const intervalInput = openInstallCard.locator("[data-env-key='CHECK_INTERVAL'] input");
    expect(await intervalInput.inputValue()).toBe("30");

    // 这一项的说明写在输入框里
    const tokenField = openInstallCard.locator("[data-env-key='API_TOKEN']");
    expect(await tokenField.locator("input").getAttribute("placeholder")).toBe("用于上游接口签名验证的访问令牌");
    // 点进去以后移到框下面，别的项的说明不出来
    const hints = openInstallCard.locator(".aac-hint");
    const seen = () => hints.evaluateAll((all) => all.filter((el) => el.clientHeight > 0).map((el) => el.textContent));
    expect(await seen()).toEqual([]);
    await tokenField.locator("input").focus();
    expect(await seen()).toEqual(["用于上游接口签名验证的访问令牌"]);
    // 离开输入框也不收，不然下面的按钮往上跑，按下去的那一下点空
    await openInstallCard.locator(".hc-actions .hob-btn-primary").focus();
    expect(await seen()).toEqual(["用于上游接口签名验证的访问令牌"]);

    // 不填必填敏感项 API_TOKEN 直接点「安装」→ 就地标红，保持待处理态
    await openInstallCard.locator(".hc-actions .hob-btn-primary").click();
    await tokenField.locator(".hc-error", { hasText: "此项为必填" }).waitFor({ state: "visible" });

    // 填入敏感令牌并点击「安装」→ 整张卡收成一行，DOM 中绝无明文
    const SECRET = "ui-install-secret-998877";
    await tokenField.locator("input").fill(SECRET);
    await openInstallCard.locator(".hc-actions .hob-btn-primary").click();

    await openInstallCard.locator(".aac-compact", { hasText: "已安装 Webhook 转发器 v1.3.0" }).waitFor({ state: "visible" });
    expect(await openInstallCard.locator(".aac-link", { hasText: "打开" }).count()).toBe(1);
    expect(await openInstallCard.locator(".hc-actions").count()).toBe(0);
    expect(await page.evaluate(() => document.body.innerHTML)).not.toContain(SECRET);

    // 验证取消态与 TOCTOU 过期态（均收成一行）
    const cancelledCard = page.locator(".app-action-card", { hasText: "订阅聚合" });
    expect(await cancelledCard.getAttribute("class")).toContain("hc-disabled");
    expect(await cancelledCard.textContent()).toContain("已取消安装 订阅聚合 v0.9.2");
    expect(await cancelledCard.locator(".hc-actions").count()).toBe(0);

    const expiredCard = page.locator(".app-action-card", { hasText: "值班排班表" });
    expect(await expiredCard.getAttribute("class")).toContain("hc-disabled");
    expect(await expiredCard.textContent()).toContain("发卡后市场应用清单或文件已变动");
    expect(await expiredCard.locator(".hc-actions").count()).toBe(0);

    // 官方源安装卡不显示第三方提醒
    await visit("/?mock=1&lang=zh-CN&scene=app-market-env-cards&card=install-official", 1440, 900);
    const officialCard = page.locator(".app-action-card", { hasText: "站点巡检" });
    await officialCard.waitFor({ state: "visible" });
    expect(await officialCard.textContent()).toContain("官方");
    await officialCard.locator(".disclosure-row", { hasText: "详情" }).click();
    expect(await officialCard.textContent()).not.toContain("以 Hob 的权限运行");
  });

  it("应用环境变量安全配置卡：留空保留、清空/取消清空、勾选与主按钮文案联动、收成一行零明文", async () => {
    await visit("/?mock=1&lang=zh-CN&scene=app-market-env-cards", 1440, 900);

    // 1. 运行中应用配置卡（站点巡检）：标题含状态，验证清空 / 取消清空 与 留空保留 + 保存并重启
    const runningCard = page.locator("[data-item-id='ame-c5'] .app-action-card");
    await runningCard.waitFor({ state: "visible" });
    expect(await runningCard.locator(".qt").textContent()).toContain("站点巡检 · 环境变量");
    expect(await runningCard.locator(".app-status").textContent()).toContain("运行中");
    expect(await runningCard.locator(".hc-actions .hob-btn-primary").textContent()).toContain("保存并重启");

    const apiField = runningCard.locator("[data-env-key='API_TOKEN']");
    expect(await apiField.locator("input").getAttribute("placeholder")).toBe("已设置，留空不改");
    const clearBtn = apiField.locator("button", { hasText: "清空" });
    await clearBtn.click();
    await apiField.locator("button", { hasText: "取消清空" }).waitFor({ state: "visible" });
    await apiField.locator("button", { hasText: "取消清空" }).click();
    await apiField.locator("button", { hasText: "清空" }).waitFor({ state: "visible" });

    // 留空 API_TOKEN（保持不变），填写必填自定义敏感项 SLACK_WEBHOOK，提交保存并重启 → 收成一行写清改了 1 项
    const ENV_SECRET = "ui-slack-secret-665544";
    await runningCard.locator("[data-env-key='SLACK_WEBHOOK'] input").fill(ENV_SECRET);
    await runningCard.locator(".hc-actions .hob-btn-primary").click();

    await runningCard.locator(".aac-compact", { hasText: "已保存并重启 站点巡检 · 改了 1 项" }).waitFor({ state: "visible" });
    expect(await runningCard.locator(".hc-actions").count()).toBe(0);
    expect(await page.evaluate(() => document.body.innerHTML)).not.toContain(ENV_SECRET);

    // 2. 停机缺必填应用配置卡（告警中继）：验证「保存后启动」勾选联动「保存并启动」↔「保存」
    const stoppedCard = page.locator("[data-item-id='ame-c6'] .app-action-card");
    await stoppedCard.waitFor({ state: "visible" });
    expect(await stoppedCard.locator(".app-status").textContent()).toContain("已停止");
    const primaryBtn = stoppedCard.locator(".hc-actions .hob-btn-primary");
    const startCheck = stoppedCard.locator(".aac-check-inline input[type='checkbox']");

    expect(await startCheck.isChecked()).toBe(true);
    expect(await primaryBtn.textContent()).toContain("保存并启动");

    await startCheck.uncheck();
    expect(await startCheck.isChecked()).toBe(false);
    expect(await primaryBtn.textContent()).toBe("保存");

    await startCheck.check();
    expect(await startCheck.isChecked()).toBe(true);
    expect(await primaryBtn.textContent()).toContain("保存并启动");

    // 填写必填项并提交 → 收成一行写清改了 2 项
    const RELAY_SECRET = "ui-relay-secret-332211";
    await stoppedCard.locator("[data-env-key='API_TOKEN'] input").fill(RELAY_SECRET);
    await stoppedCard.locator("[data-env-key='WEBHOOK_URL'] input").fill("https://hooks.example.test/alerts");
    await primaryBtn.click();

    await stoppedCard.locator(".aac-compact", { hasText: "已保存并启动 告警中继 · 改了 2 项" }).waitFor({ state: "visible" });
    expect(await page.evaluate(() => document.body.innerHTML)).not.toContain(RELAY_SECRET);

    // 3. 验证已保存含 restartError 定格态（写清改了 2 项并保留报错原因）
    const savedWithErrCard = page.locator(".app-action-card", { hasText: "但重启未成功" });
    expect(await savedWithErrCard.textContent()).toContain("改了 2 项");
    expect(await savedWithErrCard.textContent()).toContain("15 秒内未就绪");
  });

  it("桌面 1440×900 与手机 390×844 下零横向溢出（含深色模式）", async () => {
    for (const [scene, width, height] of [
      ["app-market-env-cards", 1440, 900],
      ["app-market-env-cards", 390, 844],
      ["app-market-env-cards-dark", 390, 844],
    ] as const) {
      await visit(`/?mock=1&lang=zh-CN&scene=${scene}`, width, height);
      const overflow = await page.evaluate(() => {
        const doc = document.documentElement;
        const cards = [...document.querySelectorAll<HTMLElement>(".app-action-card")];
        const cardOverflows = cards.filter((el) => el.scrollWidth > el.clientWidth + 1).length;
        return {
          pageOverflow: doc.scrollWidth > doc.clientWidth + 1,
          scrollWidth: doc.scrollWidth,
          clientWidth: doc.clientWidth,
          cardOverflows,
          cardCount: cards.length,
        };
      });
      expect(overflow.cardCount).toBeGreaterThanOrEqual(7);
      expect(overflow.pageOverflow, `${scene} @ ${width}x${height} page overflow (${overflow.scrollWidth} > ${overflow.clientWidth})`).toBe(false);
      expect(overflow.cardOverflows, `${scene} @ ${width}x${height} card overflow`).toBe(0);
    }
  });
});
