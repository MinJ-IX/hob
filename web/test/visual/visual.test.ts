// 界面截图对比（票 345）：改样式时看不出「别处长什么样了」，功能测试也只看按钮在不在。
// 这里用演示模式（?mock=1&scene=…）打开一组固定页面，电脑 1440×900、手机 390×844 各截一张，
// 和 web/test/visual/__screenshots__/ 里的基准图逐像素比；超过阈值就失败，并把「基准 / 现在 / 差异」
// 三张图写进一个临时目录，失败信息里给出路径。
//
// 页面要稳：固定时钟（演示数据里所有「几分钟前」都按这一刻算）、关掉动画和过渡、等字体和图片，
// 同一份代码连跑两次必须一样。基准图有意变化时用 `npm run test:visual -- --update` 重拍并提交。
//
// 不放进 `npm test`：一条一条开浏览器太慢，改样式后单独跑（见 AGENTS.md 的测试那一条）。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";

import { findChromeExecutable } from "../chrome.ts";

const CHROME = findChromeExecutable();
/** `npm run test:visual -- --update` 重拍基准图；配置里把命令行的 --update 转成这个环境变量。 */
const UPDATE = process.env.HOB_VISUAL_UPDATE === "1";
const SHOTS = fileURLToPath(new URL("./__screenshots__/", import.meta.url));
/** 演示数据合适的一天：周五下午两点（首页「今天」那块会写这个日期）。 */
const FIXED_TIME = new Date("2026-05-15T14:00:00+09:00");
const TIMEZONE = "Asia/Tokyo"; // 演示设置里的时区，界面上的钟点按它算，和跑测试的机器无关
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 390, height: 844 };
/** 每个通道允许的差：抗锯齿的边缘会有 1–2 的抖动，真正的样式变化远大于它。 */
const PIXEL_TOLERANCE = 2;
/** 超过这个像素数算失败；1440×900 的千分之一。 */
const MAX_CHANGED = 1_300;
const TIMEOUT = 180_000;

const FREEZE_CSS = `*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important;scroll-behavior:auto!important}`;

type View = {
  /** 基准图名字：<id>-<宽>x<高>.png */
  id: string;
  scene: string;
  hash: string;
  /** hash 之前的额外查询参数（收藏页的演示数据要 starsDemo=1） */
  query?: string;
  size: { width: number; height: number };
  /** 演示模式会先选中一个对话，首页要点一下左栏的首页按钮 */
  click?: string;
  /** 等这个选择器出现才算画好 */
  ready: string;
  /** 手机上换一个选择器（对话页在手机上是另一套结构） */
  mobileReady?: string;
};

// 每页电脑、手机各一张；首页和对话再加深色。手机上的首页是「首页」标签，对话和设置这些整页照常。
const VIEWS: View[] = [
  { id: "home", scene: "s1", hash: "", size: DESKTOP, click: ".side-home", ready: "main.home .hboard" },
  { id: "home", scene: "s1", hash: "", size: MOBILE, ready: ".mtabpage.mhome main.ph" },
  // 深色首页：同一份数据换个主题（?dark=1 是演示模式切深色的开关）
  { id: "home-dark", scene: "s1", query: "&dark=1", hash: "", size: DESKTOP, click: ".side-home", ready: "main.home .hboard" },
  { id: "home-dark", scene: "s1", query: "&dark=1", hash: "", size: MOBILE, ready: ".mtabpage.mhome main.ph" },
  // 一条工具行（「搜索：最新 AI 动态」）加一张应用卡
  { id: "chat", scene: "act-tool", hash: "#/chat/hob", size: DESKTOP, ready: "main.chat .appcard" },
  { id: "chat", scene: "act-tool", hash: "#/chat/hob", size: MOBILE, ready: "main.chat .appcard", mobileReady: ".mpane.chat .appcard" },
  { id: "chat-dark", scene: "act-dark", hash: "#/chat/hob", size: DESKTOP, ready: "main.chat .appcard" },
  { id: "chat-dark", scene: "act-dark", hash: "#/chat/hob", size: MOBILE, ready: "main.chat .appcard", mobileReady: ".mpane.chat .appcard" },
  ...[DESKTOP, MOBILE].flatMap(size => [false, true].map(dark => ({
    id: dark ? "card-calc-dark" : "card-calc", scene: "charts-calc", query: dark ? "&dark=1" : "&light=1",
    hash: "#/chat/hob", size, ready: ".hob-card .hc-trend-svg",
  }))),
  // 电脑上放不下的表格放宽（data-wide），手机上不标、照旧在框里滑
  { id: "wide-cards", scene: "wide-cards", hash: "#/chat/hob", size: DESKTOP, ready: ".hov > .hc[data-wide] .hc-table" },
  { id: "wide-cards", scene: "wide-cards", hash: "#/chat/hob", size: MOBILE, ready: ".hov > .hc:not([data-wide]) .hc-table" },
  ...[DESKTOP, MOBILE].flatMap(size => [false, true].map(dark => ({
    id: dark ? "image-viewer-dark" : "image-viewer", scene: "image-viewer", query: dark ? "&dark=1" : "&light=1",
    hash: "#/chat/hob", size, click: ".imgcard[data-item-id='folio-food']", ready: ".iv .iv-count",
  }))),
  { id: "group", scene: "readme-mobile-todos", hash: "#/group/t-readme", size: DESKTOP, ready: "main.chat .msgs" },
  { id: "group", scene: "readme-mobile-todos", hash: "#/group/t-readme", size: MOBILE, ready: "main.chat .msgs", mobileReady: ".mpane.chat .mmsgs" },
  // 电脑上是右栏，手机上是整页
  { id: "profile", scene: "readme-profile", hash: "#/chat/page/assistant", size: DESKTOP, ready: "aside.panel" },
  { id: "profile", scene: "readme-profile", hash: "#/chat/page/assistant", size: MOBILE, ready: "aside.panel" },
  { id: "settings", scene: "s1", hash: "#/settings", size: DESKTOP, ready: ".setpage.settings-page" },
  { id: "settings", scene: "s1", hash: "#/settings", size: MOBILE, ready: ".setpage.settings-page" },
  // 票 370：关注清单从设置挪到了动态页和助手信息，这里只留一行入口
  { id: "settings-background", scene: "s1", hash: "#/settings/background", size: DESKTOP, ready: "[data-feed-watch]" },
  { id: "settings-background", scene: "s1", hash: "#/settings/background", size: MOBILE, ready: "[data-feed-watch]" },
  { id: "settings-passwords", scene: "s1", hash: "#/settings/passwords", size: DESKTOP, ready: ".settings-page .pw-row" },
  { id: "settings-passwords", scene: "s1", hash: "#/settings/passwords", size: MOBILE, ready: ".settings-page .pw-row" },
  { id: "settings-remote-access", scene: "s1", query: "&remote=on", hash: "#/settings/remote-access", size: DESKTOP, ready: ".ra-url" },
  { id: "settings-remote-access", scene: "s1", query: "&remote=on", hash: "#/settings/remote-access", size: MOBILE, ready: ".ra-url" },
  { id: "plugins", scene: "readme-plugins", hash: "#/plugins", size: DESKTOP, ready: ".setpage.plugins" },
  { id: "plugins", scene: "readme-plugins", hash: "#/plugins", size: MOBILE, ready: ".setpage.plugins" },
  { id: "knowledge", scene: "readme-knowledge", hash: "#/knowledge", size: DESKTOP, ready: ".setpage.knowledge" },
  { id: "knowledge", scene: "readme-knowledge", hash: "#/knowledge", size: MOBILE, ready: ".setpage.knowledge" },
  { id: "apps", scene: "readme-apps", hash: "#/apps", size: DESKTOP, ready: ".setpage.apps-page" },
  { id: "apps", scene: "readme-apps", hash: "#/apps", size: MOBILE, ready: ".setpage.apps-page" },
  { id: "stars", scene: "s1", query: "&starsDemo=1", hash: "#/stars", size: DESKTOP, ready: ".setpage.stars-page" },
  { id: "stars", scene: "s1", query: "&starsDemo=1", hash: "#/stars", size: MOBILE, ready: ".setpage.stars-page" },
  // 多用户才有的：登录页、注册页宽屏分两栏、手机是一张卡；账号页；主人管其他用户的那一页；普通用户的服务商页，只有管理员提供的那一家
  ...[DESKTOP, MOBILE].flatMap((size): View[] => [
    { id: "login", scene: "s1", query: "&account=login", hash: "", size, ready: ".login-account form" },
    // 注册页三格（称呼、邮箱、密码），光标在「称呼」
    { id: "sign-up", scene: "s1", query: "&account=register", hash: "", size, click: ".login-links button:last-child", ready: ".login-account input[autocomplete=name]:focus" },
    { id: "settings-account", scene: "s1", query: "&account=owner", hash: "#/settings/account", size, ready: ".settings-page .devices .hob-row" },
    { id: "settings-multi-user", scene: "s1", query: "&account=owner", hash: "#/settings/multi-user", size, ready: ".settings-page .mu-list .hob-row" },
    { id: "settings-providers-member", scene: "s1", query: "&account=trial", hash: "#/settings/providers", size, ready: ".providers-list .hob-row" },
  ]),
];

let server: ViteDevServer;
let cacheDir: string;
let base: string;
let browser: Browser;
let comparePage: Page;
/** 失败时留下「基准 / 现在 / 差异」，全过了就删掉 */
let artifactDir: string;
let failed = false;

beforeAll(async () => {
  cacheDir = mkdtempSync(join(tmpdir(), "hob-visual-cache-"));
  artifactDir = mkdtempSync(join(tmpdir(), "hob-visual-"));
  server = await createServer({ cacheDir, server: { port: 0, host: "127.0.0.1" } });
  await server.listen();
  // 先把入口编译一遍：开发服务器第一次请求时才预打包依赖，直接开浏览器会撞上整页重载
  await server.transformRequest("/src/main.tsx");
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("测试服务器没有端口");
  base = `http://127.0.0.1:${address.port}`;
  if (!CHROME) return;
  browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox", "--hide-scrollbars", "--force-device-scale-factor=1"] });
  comparePage = await browser.newPage();
});

afterAll(async () => {
  await comparePage?.close();
  await browser?.close();
  await server?.close();
  if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
  if (artifactDir && !failed) rmSync(artifactDir, { recursive: true, force: true });
});

/** 打开一页，等它画稳，截一张。 */
async function capture(view: View): Promise<Buffer> {
  const context: BrowserContext = await browser.newContext({
    viewport: view.size,
    deviceScaleFactor: 1,
    locale: "zh-CN",
    timezoneId: TIMEZONE,
    colorScheme: "light",
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  try {
    // 固定时钟要在打开页面之前设好：演示数据里的时间都按这一刻算。
    // 用 setFixedTime 不用 install：install 的钟还在走，同一份数据里两件事会差几毫秒，列表顺序每次都可能翻。
    await page.clock.setFixedTime(FIXED_TIME);
    await page.addInitScript(() => {
      try {
        localStorage.setItem("hob.push-prompt-dismissed", "1");
      } catch {
        // 打不开 localStorage 就算了，通知提示条只是多一块
      }
    });
    await page.goto(`${base}/?mock=1&scene=${view.scene}${view.query ?? ""}${view.hash}`, { waitUntil: "load" });
    if (view.click) await page.locator(view.click).first().click();
    await page.waitForSelector(view.size.width <= MOBILE.width ? view.mobileReady ?? view.ready : view.ready, { timeout: 60_000 });
    await page.addStyleTag({ content: FREEZE_CSS });
    await settle(page);
    return await page.screenshot({ animations: "disabled", caret: "hide" });
  } finally {
    await context.close();
  }
}

/** 字体、图片和卡片里的内嵌页都画完再截；最后再让一帧，等布局落定。 */
async function settle(page: Page) {
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() =>
    Promise.all(
      // 藏着的标签页（手机根的首页 / 对话 / 动态）里的懒加载图不会开始加载，别等它们
      Array.from(document.images)
        .filter((img) => img.getClientRects().length > 0)
        .map((img) =>
          img.complete
            ? Promise.resolve()
            : new Promise<void>((resolve) => {
                img.addEventListener("load", () => resolve(), { once: true });
                img.addEventListener("error", () => resolve(), { once: true });
              }),
        ),
    ),
  );
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue;
    await frame.waitForLoadState("load").catch(() => undefined);
  }
  await page.waitForTimeout(400);
}

/** 在浏览器里用 canvas 逐像素比，顺便画一张「差异」图（底图变淡，变了的像素标红）。 */
async function compare(base64: string, current: string): Promise<{ changed: number; total: number; diff: string }> {
  return comparePage.evaluate(
    async ([before, after, tolerance]) => {
      const decode = async (source: string) => {
        const img = new Image();
        img.src = `data:image/png;base64,${source}`;
        await img.decode();
        return img;
      };
      const [old, now] = await Promise.all([decode(before), decode(after)]);
      const width = Math.max(old.width, now.width);
      const height = Math.max(old.height, now.height);
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
      ctx.drawImage(old, 0, 0);
      const a = ctx.getImageData(0, 0, width, height).data;
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(now, 0, 0);
      const b = ctx.getImageData(0, 0, width, height).data;
      const out = ctx.createImageData(width, height);
      let changed = 0;
      for (let i = 0; i < a.length; i += 4) {
        const differs = Math.abs(a[i] - b[i]) > tolerance || Math.abs(a[i + 1] - b[i + 1]) > tolerance || Math.abs(a[i + 2] - b[i + 2]) > tolerance || Math.abs(a[i + 3] - b[i + 3]) > tolerance;
        if (differs) changed++;
        // 没变的像素压成浅色底图，变了的地方涂红，一眼看出是哪一块
        out.data[i] = differs ? 255 : Math.round(a[i] * 0.35 + 255 * 0.65);
        out.data[i + 1] = differs ? 0 : Math.round(a[i + 1] * 0.35 + 255 * 0.65);
        out.data[i + 2] = differs ? 0 : Math.round(a[i + 2] * 0.35 + 255 * 0.65);
        out.data[i + 3] = 255;
      }
      ctx.putImageData(out, 0, 0);
      return { changed, total: width * height, diff: canvas.toDataURL("image/png").split(",")[1]! };
    },
    [base64, current, PIXEL_TOLERANCE] as const,
  );
}

function save(name: string, basePng: Buffer, nowPng: Buffer, diff: string) {
  writeFileSync(join(artifactDir, `${name}-base.png`), basePng);
  writeFileSync(join(artifactDir, `${name}-now.png`), nowPng);
  writeFileSync(join(artifactDir, `${name}-diff.png`), Buffer.from(diff, "base64"));
  return {
    base: join(artifactDir, `${name}-base.png`),
    now: join(artifactDir, `${name}-now.png`),
    diff: join(artifactDir, `${name}-diff.png`),
  };
}

describe.skipIf(!CHROME)("演示模式的页面和基准图一致", () => {
  for (const view of VIEWS) {
    const name = `${view.id}-${view.size.width}x${view.size.height}`;
    it(name, async () => {
      const png = await capture(view);
      const file = join(SHOTS, `${name}.png`);
      if (UPDATE) {
        mkdirSync(SHOTS, { recursive: true });
        writeFileSync(file, png);
        return;
      }
      expect(existsSync(file), `没有基准图 ${file}；先跑 npm run test:visual -- --update 拍一份并提交`).toBe(true);
      const result = await compare(readFileSync(file).toString("base64"), png.toString("base64"));
      if (result.changed > MAX_CHANGED) {
        failed = true;
        const paths = save(name, readFileSync(file), png, result.diff);
        expect.fail(
          `${name} 和基准不一样：${result.changed} 个像素变了（阈值 ${MAX_CHANGED}）\n` +
            `基准：${paths.base}\n现在：${paths.now}\n差异：${paths.diff}\n` +
            `改样式后如果这是有意的，跑 npm run test:visual -- --update 重拍基准并提交。`,
        );
      }
    }, TIMEOUT);
  }
});
