import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import type { Browser, Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { createApp } from "../../server/src/http.ts";
import { DESKTOP_LOCALE_CAPABILITY, DESKTOP_PROXY_CAPABILITY, proxyPresetSecretKey } from "../../server/src/desktop-proxy.ts";
import { MULTI_SCREEN_CAPABILITIES } from "../../server/src/desktop-screens.ts";
import { systemDir } from "../../server/src/config.ts";
import { readSecrets, writeSecret } from "../../server/src/secrets.ts";
import { makeHob } from "../../server/test/helpers.ts";
import { readFileSync } from "../../server/test/stored-files.ts";
import { findChromeExecutable, launchTestBrowser, startTestVite, type TestViteServer } from "./chrome.ts";

const CHROME = findChromeExecutable();
const DESKTOP = { width: 1440, height: 900 };
const NARROW_DESKTOP = { width: 900, height: 900 };
const MOBILE = { width: 390, height: 844 };
const TIMEOUT = 90_000;

let server: TestViteServer;
let browser: Browser;

beforeAll(async () => {
  if (!CHROME) return;
  server = await startTestVite("hob-desktop-env-vite-");
  browser = await launchTestBrowser();
}, TIMEOUT);

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

async function newPage(
  viewport = DESKTOP,
  locale = "zh-CN",
  options: { hasTouch?: boolean } = {},
): Promise<{ page: Page; errors: string[] }> {
  const context = await browser.newContext({ viewport, locale, ...(options.hasTouch ? { hasTouch: true } : {}) });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
  });
  await page.addInitScript(() => {
    if (window === window.top) {
      localStorage.setItem("hob.push-prompt-dismissed", "1");
    }
  });
  return { page, errors };
}

async function startFakeDesktopd(initialCaps: string[]) {
  let capabilities = [...initialCaps];
  const token = "mock-desktopd-token-env-ui";
  const screens = new Map<string, {
    id: string;
    isolated: boolean;
    ephemeral: boolean;
    title: string | null;
    timezone: string | null;
    lang: string | null;
    proxy: { protocol: "http" | "https" | "socks5"; host: string; port: number; hasAuth: boolean } | null;
    running: boolean;
    browserRunning: boolean;
    viewers: number;
    managedAppsRunning: number;
  }>();
  screens.set("hob", {
    id: "hob",
    isolated: false,
    ephemeral: false,
    title: "Hob",
    timezone: null,
    lang: null,
    proxy: null,
    running: true,
    browserRunning: true,
    viewers: 0,
    managedAppsRunning: 0,
  });

  const readBody = (req: IncomingMessage) => new Promise<Record<string, unknown>>((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw) as Record<string, unknown>); } catch { resolve({}); }
    });
  });

  const sendJson = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  const httpServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    if (req.headers.authorization !== `Bearer ${token}`) {
      return sendJson(res, 401, { error: "unauthorized" });
    }
    if (method === "GET" && url.pathname === "/api/health") {
      return sendJson(res, 200, {
        version: "1.28.0",
        display: { width: 1280, height: 800 },
        maxScreens: 6,
        capabilities,
        screens: [...screens.values()].map((s) => ({
          id: s.id,
          running: s.running,
          browserRunning: s.browserRunning,
          viewers: s.viewers,
          lastActiveAt: null,
          isolated: s.isolated,
          ephemeral: s.ephemeral,
          ...(s.timezone ? { timezone: s.timezone } : {}),
          ...(s.lang ? { lang: s.lang } : {}),
          ...(s.proxy ? { proxy: s.proxy } : {}),
          managedAppsRunning: s.managedAppsRunning,
        })),
      });
    }
    const metaMatch = /^\/api\/screens\/([^/]+)\/meta$/.exec(url.pathname);
    if (method === "PATCH" && metaMatch) {
      const id = decodeURIComponent(metaMatch[1]!);
      const body = await readBody(req);
      const cur = screens.get(id);
      if (!cur) return sendJson(res, 404, { error: "not_found" });
      if (cur.viewers > 0 || cur.managedAppsRunning > 0) {
        return sendJson(res, 409, { code: "screen_busy", error: "屏幕正在使用中，请等待空闲后再修改" });
      }
      if (Object.hasOwn(body, "timezone")) cur.timezone = body.timezone ? String(body.timezone) : null;
      if (Object.hasOwn(body, "lang")) cur.lang = body.lang ? String(body.lang) : null;
      if (Object.hasOwn(body, "proxy")) {
        cur.proxy = body.proxy ? (body.proxy as typeof cur.proxy) : null;
      }
      if (cur.running) {
        cur.running = false;
        cur.browserRunning = false;
      }
      return sendJson(res, 200, { ok: true });
    }
    const actionMatch = /^\/api\/screens\/([^/]+)\/(start|browser\/start|stop)$/.exec(url.pathname);
    if (method === "POST" && actionMatch) {
      const id = decodeURIComponent(actionMatch[1]!);
      const action = actionMatch[2]!;
      const body = await readBody(req);
      if (action === "stop") {
        const cur = screens.get(id);
        if (cur) { cur.running = false; cur.browserRunning = false; }
        return sendJson(res, 200, {});
      }
      const prev = screens.get(id);
      screens.set(id, {
        id,
        isolated: prev?.isolated ?? Boolean(body.isolated),
        ephemeral: prev?.ephemeral ?? Boolean(body.ephemeral),
        title: prev?.title ?? (typeof body.title === "string" ? body.title : null),
        timezone: typeof body.timezone === "string" ? body.timezone : (prev?.timezone ?? null),
        lang: typeof body.lang === "string" ? body.lang : (prev?.lang ?? null),
        proxy: (body.proxy as typeof prev extends undefined ? never : NonNullable<typeof prev>["proxy"]) ?? prev?.proxy ?? null,
        running: true,
        browserRunning: action === "browser/start" || Boolean(prev?.browserRunning),
        viewers: prev?.viewers ?? 0,
        managedAppsRunning: prev?.managedAppsRunning ?? 0,
      });
      return sendJson(res, 200, action === "browser/start" ? { cdp: `/cdp/${id}` } : {});
    }
    const delMatch = /^\/api\/screens\/([^/]+)$/.exec(url.pathname);
    if (method === "DELETE" && delMatch) {
      screens.delete(decodeURIComponent(delMatch[1]!));
      return sendJson(res, 200, { deleted: true });
    }
    return sendJson(res, 404, { error: "not_found" });
  });

  const wss = new WebSocketServer({ noServer: true });
  const snapshotScreens = () => [...screens.values()].map((s) => ({
    id: s.id,
    running: s.running,
    browserRunning: s.browserRunning,
    viewers: s.viewers,
    lastActiveAt: null,
    isolated: s.isolated,
    ephemeral: s.ephemeral,
    ...(s.timezone ? { timezone: s.timezone } : {}),
    ...(s.lang ? { lang: s.lang } : {}),
    ...(s.proxy ? { proxy: s.proxy } : {}),
    managedAppsRunning: s.managedAppsRunning,
  }));
  httpServer.on("upgrade", (req, socket, head) => {
    if (req.url === "/api/events" && req.headers.authorization === `Bearer ${token}`) {
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.send(JSON.stringify({ type: "screens", screens: snapshotScreens() }));
      });
    } else {
      socket.destroy();
    }
  });

  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
  const port = (httpServer.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    token,
    screens,
    setCapabilities(next: string[]) { capabilities = [...next]; },
    close: () => new Promise<void>((resolve) => {
      for (const client of wss.clients) client.terminate();
      wss.close(() => httpServer.close(() => resolve()));
    }),
  };
}

describe.skipIf(!CHROME)("云桌面区域、时区及网络预设界面（真实浏览器集成验证）", () => {
  it("设置→云桌面默认折叠、按需展开，主屏/临时屏/使用中屏只读，空闲长期屏可改，长名称与手机窄屏无溢出，明暗色均正常", async () => {
    for (const [label, viewport, extraQuery] of [
      ["desktop-light", DESKTOP, ""],
      ["desktop-dark", DESKTOP, "&dark=1"],
      ["mobile-light", MOBILE, ""],
      ["mobile-dark", MOBILE, "&dark=1"],
    ] as const) {
      const { page, errors } = await newPage(viewport);
      try {
        await page.goto(`${server.url}/?mock=1&mock_desktop=env${extraQuery}#/settings/desktop`, { waitUntil: "load" });
        await page.waitForSelector('[data-desktop-proxies-section="1"]');
        await page.waitForSelector('[data-desktop-screens-section="1"]');

        // 默认收起：两个 Disclosure 初始均为 aria-expanded="false"
        const proxyToggle = page.locator('[data-desktop-proxies-section="1"] > .disclosure > .disclosure-row');
        const screenToggle = page.locator('[data-desktop-screens-section="1"] > .disclosure > .disclosure-row');
        expect(await proxyToggle.getAttribute("aria-expanded"), label).toBe("false");
        expect(await screenToggle.getAttribute("aria-expanded"), label).toBe("false");

        // 展开「出口代理预设」与「屏幕区域与网络」
        await proxyToggle.click();
        await screenToggle.click();
        await page.waitForSelector('[data-proxy-preset="jp-tokyo"]');
        await page.waitForSelector('[data-desktop-screen-row="sc-jp-idle"]');

        // 校验暗色类是否生效
        const isDark = await page.evaluate(() => document.documentElement.classList.contains("dark"));
        expect(isDark, label).toBe(extraQuery.includes("dark=1"));

        // 校验无水平溢出（含元素级边界，确保长预设名、长屏幕名和按钮在 390px 窄屏严格落在卡片内部）
        const overflow = await page.evaluate(() => {
          const cards = [...document.querySelectorAll<HTMLElement>(".desk-env-card")];
          const clipped: string[] = [];
          for (const card of cards) {
            const cr = card.getBoundingClientRect();
            for (const el of card.querySelectorAll<HTMLElement>(".desk-item-name, .desk-item-acts, .desk-endpoint")) {
              const r = el.getBoundingClientRect();
              if (r.width > 0 && r.right > cr.right + 1) {
                clipped.push(`${el.className}: ${Math.round(r.right)} > ${Math.round(cr.right)}`);
              }
            }
          }
          return {
            docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
            bodyOverflow: document.body.scrollWidth > document.body.clientWidth,
            clipped,
          };
        });
        expect(overflow.docOverflow, `${label} document overflow`).toBe(false);
        expect(overflow.bodyOverflow, `${label} body overflow`).toBe(false);
        expect(overflow.clipped, `${label} card element clipping`).toEqual([]);

        // 主屏只读、临时屏只读、使用中长期屏禁用修改、空闲长期屏允许修改
        const primaryRow = page.locator('[data-desktop-screen-row="hob"]');
        expect(await primaryRow.textContent()).toContain("默认：日本东京节点");
        expect(await primaryRow.locator("button", { hasText: "修改" }).count()).toBe(0);

        const ephemeralRow = page.locator('[data-desktop-screen-row="ep-check01"]');
        expect(await ephemeralRow.textContent()).toContain("临时屏幕在任务或会话结束后自动清理");
        expect(await ephemeralRow.locator("button", { hasText: "修改" }).count()).toBe(0);
        expect(await ephemeralRow.locator("button", { hasText: "转为长期" }).count()).toBe(1);

        const busyRow = page.locator('[data-desktop-screen-row="sc-us-busy"]');
        expect(await busyRow.textContent()).toContain("正在使用中");
        expect(await busyRow.locator("button", { hasText: "修改" }).isDisabled()).toBe(true);

        // 共享登录空闲长期屏：允许改时区/语言，代理给出只读说明
        const sharedRow = page.locator('[data-desktop-screen-row="sc-shared-idle"]');
        await sharedRow.locator("button", { hasText: "修改" }).click();
        await page.waitForSelector('[data-screen-editor="sc-shared-idle"]');
        expect(await page.locator('[data-screen-editor="sc-shared-idle"]').textContent()).toContain("仅独立登录屏幕可配置出口代理");
        await page.locator('[data-screen-editor="sc-shared-idle"] button', { hasText: "取消" }).click();

        // 独立登录空闲长期屏：可修改并立即保存
        if (label === "desktop-light") {
          const idleRow = page.locator('[data-desktop-screen-row="sc-jp-idle"]');
          await idleRow.locator("button", { hasText: "修改" }).click();
          const editor = page.locator('[data-screen-editor="sc-jp-idle"]');
          await editor.locator('input[aria-label="屏幕时区"]').fill("Asia/Singapore");
          await editor.locator('input[aria-label="屏幕语言"]').fill("en-US");
          await editor.locator("button", { hasText: "保存" }).click();
          await page.waitForFunction(
            () => document.querySelector('[data-desktop-screen-row="sc-jp-idle"]')?.textContent?.includes("Asia/Singapore"),
          );
          expect(await idleRow.textContent()).toContain("下次启动该屏幕时生效");

          // 主机栏粘贴含密 URL 立即本地拒绝且不回显密码
          await page.locator('[data-desktop-proxies-section="1"] button', { hasText: "新增代理预设" }).click();
          await page.locator('input[aria-label="预设名称"]').fill("测试节点");
          await page.locator('input[aria-label="预设标识"]').fill("bad-host");
          await page.locator('input[aria-label="代理主机"]').fill("http://fakeuser:NeverEchoPass99@bad.example.test:8080");
          await page.locator('[data-desktop-proxies-section="1"] button[type="submit"]').click();
          const errText = await page.locator('[data-desktop-proxies-section="1"] .desk-editor [role="alert"]').textContent();
          expect(errText).toContain("请勿粘贴完整地址或用户名密码");
          expect(errText).not.toContain("NeverEchoPass99");
          expect(errText).not.toContain("fakeuser");
        }

        expect(errors, `${label} console/page errors`).toEqual([]);
      } finally {
        await page.context().close();
      }
    }
  }, TIMEOUT);

  it("旧镜像与部分能力镜像隐藏不可用表单并如实提示；桌面顶栏零新增按钮/色块，仅在「更多」菜单显示脱敏摘要", async () => {
    // 1. 旧镜像（缺 screen-proxy 和 screen-locale）
    const { page: legacyPage, errors: legacyErrors } = await newPage(DESKTOP);
    try {
      await legacyPage.goto(`${server.url}/?mock=1&mock_desktop=legacy#/settings/desktop`, { waitUntil: "load" });
      await legacyPage.waitForSelector('[data-desktop-legacy-notice="1"]');
      expect(await legacyPage.locator('[data-desktop-legacy-notice="1"]').textContent()).toContain("不支持每屏出口代理与区域时区设置");
      expect(await legacyPage.locator('[data-desktop-proxies-section="1"]').count()).toBe(0);
      expect(await legacyPage.locator('[data-desktop-screens-section="1"]').count()).toBe(0);
      expect(legacyErrors).toEqual([]);
    } finally {
      await legacyPage.context().close();
    }

    // 2. 仅支持 screen-locale、缺少 screen-proxy
    const { page: localeOnlyPage, errors: localeOnlyErrors } = await newPage(DESKTOP);
    try {
      await localeOnlyPage.goto(`${server.url}/?mock=1&mock_desktop=locale-only#/settings/desktop`, { waitUntil: "load" });
      await localeOnlyPage.waitForSelector('[data-desktop-proxy-unsupported="1"]');
      expect(await localeOnlyPage.locator('[data-desktop-proxy-unsupported="1"]').textContent()).toContain("screen-proxy");
      // 屏幕区域仍可展开编辑时区/语言，但不出现代理下拉
      await localeOnlyPage.locator('[data-desktop-screens-section="1"] > .disclosure > .disclosure-row').click();
      await localeOnlyPage.locator('[data-desktop-screen-row="sc-jp-idle"] button', { hasText: "修改" }).click();
      await localeOnlyPage.waitForSelector('[data-screen-editor="sc-jp-idle"]');
      expect(await localeOnlyPage.locator('[data-screen-editor="sc-jp-idle"] [aria-label="屏幕出口代理"]').count()).toBe(0);
      expect(await localeOnlyPage.locator('[data-screen-editor="sc-jp-idle"] input[aria-label="屏幕时区"]').count()).toBe(1);
      expect(localeOnlyErrors).toEqual([]);
    } finally {
      await localeOnlyPage.context().close();
    }

    // 3. 仅支持 screen-proxy、缺少 screen-default-proxy：默认选择器灰掉，但独立屏代理仍可用
    const { page: proxyOnlyPage, errors: proxyOnlyErrors } = await newPage(DESKTOP);
    try {
      await proxyOnlyPage.goto(`${server.url}/?mock=1&mock_desktop=proxy-only#/settings/desktop`, { waitUntil: "load" });
      await proxyOnlyPage.waitForSelector('[data-desktop-proxies-section="1"]');
      await proxyOnlyPage.locator('[data-desktop-proxies-section="1"] > .disclosure > .disclosure-row').click();
      const defaultProxy = proxyOnlyPage.locator('[data-desktop-default-proxy="1"]');
      expect(await defaultProxy.textContent()).toContain("升级云桌面镜像后可用");
      expect(await defaultProxy.locator("select, button").count()).toBe(0);
      await proxyOnlyPage.locator('[data-desktop-screens-section="1"] > .disclosure > .disclosure-row').click();
      const isolatedRow = proxyOnlyPage.locator('[data-desktop-screen-row="sc-jp-idle"]');
      expect(await isolatedRow.textContent()).toContain("本屏：日本东京节点");
      expect(proxyOnlyErrors).toEqual([]);
    } finally {
      await proxyOnlyPage.context().close();
    }

    const { page: deskPage, errors: deskErrors } = await newPage(DESKTOP);
    try {
      await deskPage.goto(`${server.url}/?mock=1&mock_desktop=env#/settings/desktop`, { waitUntil: "load" });
      await deskPage.locator("button", { hasText: "打开桌面" }).click();
      await deskPage.waitForSelector(".desktop-overlay .desktop-bar");

      // 主屏只有保持运行，不能删除，也不显示代理摘要。
      const more = deskPage.locator(".desktop-bar .desktop-more-btn");
      const menu = deskPage.locator("#desktop-more-menu");
      const toggle = menu.getByRole("menuitemcheckbox");
      await more.click();
      await toggle.waitFor();
      expect(await menu.getByRole("menuitem").count()).toBe(0);
      expect(await menu.locator("[data-desktop-more-env]").count()).toBe(0);
      await deskPage.keyboard.press("Escape");
      expect(await deskPage.locator(".desktop-bar").textContent()).not.toContain("Asia/Tokyo");
      expect(await deskPage.locator(".desktop-bar").textContent()).not.toContain("socks5://");

      // 切到带代理/时区/语言的长期屏：顶栏依然不加常驻按钮或色块
      await deskPage.locator(".desktop-bar button.desktop-open").click();
      await deskPage.locator('[role="option"]', { hasText: "东京站点验收台" }).click();
      expect(await deskPage.locator(".desktop-bar").textContent()).not.toContain("Asia/Tokyo");
      expect(await deskPage.locator(".desktop-bar").textContent()).not.toContain("tokyo-gw.example.test");
      expect(await deskPage.locator(".desktop-bar .desktop-bar-btn").count()).toBe(3); // 文件抽屉 + 更多 + 关闭

      // 点开「更多」菜单：显示只读脱敏摘要，且 role="menuitem" 仍保持单个危险删除项
      await deskPage.locator(".desktop-bar .desktop-more-btn").click();
      await deskPage.waitForSelector("#desktop-more-menu [data-desktop-more-env='1']");
      const envText = await deskPage.locator("#desktop-more-menu [data-desktop-more-env='1']").textContent();
      expect(envText).toContain("日本东京节点");
      expect(envText).toContain("socks5://tokyo-gw.example.test:1080");
      expect(envText).toContain("Asia/Tokyo");
      expect(envText).toContain("ja-JP");
      expect(await menu.getByRole("menuitem").count()).toBe(1);
      expect(await toggle.getAttribute("aria-checked")).toBe("false");
      await toggle.click();
      await menu.locator('[role="menuitemcheckbox"][aria-checked="true"]').waitFor();
      expect(await menu.innerText()).toContain("Asia/Tokyo");

      const selectScreen = async (name: string) => {
        await deskPage.keyboard.press("Escape");
        await deskPage.locator(".desktop-bar button.desktop-open").click();
        await deskPage.getByRole("option", { name }).click();
        await more.click();
        await menu.waitFor();
      };
      await selectScreen("欧洲多语言");
      expect(await toggle.getAttribute("aria-checked")).toBe("false");
      expect(await menu.innerText()).toContain("Europe/Berlin");
      expect(await menu.innerText()).not.toContain("Asia/Tokyo");
      await selectScreen("临时比价");
      expect(await toggle.count()).toBe(0);
      expect(await menu.innerText()).toContain("America/Los_Angeles");
      await selectScreen("东京站点验收台");
      expect(await toggle.getAttribute("aria-checked")).toBe("true");
      expect(deskErrors).toEqual([]);
    } finally {
      await deskPage.context().close();
    }
  }, TIMEOUT);

  it("长期删屏确认卡（中英文）明确提示清除浏览器登录态、标签页以及收件箱和下载目录文件且不可恢复", async () => {
    for (const [lang, expected] of [
      ["zh-CN", ["浏览器登录态、标签页，以及收件箱和下载目录中的所有文件，无法恢复", "你确认之前不会删除"]],
      ["en", ["inbox and downloads", "cannot be undone"]],
    ] as const) {
      const { page, errors } = await newPage(DESKTOP, lang);
      try {
        await page.goto(`${server.url}/?mock=1&scene=desktop-delete-card&lang=${lang}#/chat/hob`, { waitUntil: "load" });
        await page.waitForSelector(".b.q");
        const text = await page.locator(".b.q").first().textContent();
        for (const snippet of expected) {
          expect(text).toContain(snippet);
        }
        expect(errors).toEqual([]);
      } finally {
        await page.context().close();
      }
    }
  }, TIMEOUT);

  it("真实 Hob HTTP 服务端全链路：鉴权 401、跨源拒绝 403、凭据隔离零回显、409 冲突刷新、引用保护与强删、接管占用拒改与空闲生效", async () => {
    const fakeDesktopd = await startFakeDesktopd([
      ...MULTI_SCREEN_CAPABILITIES,
      DESKTOP_PROXY_CAPABILITY,
      DESKTOP_LOCALE_CAPABILITY,
      "screen-files",
      "exec",
    ]);
    const hob = makeHob();
    hob.runtime.settings.setDesktop(hob.runtime.settings.get().revision, {
      url: fakeDesktopd.url,
      enabled: true,
    });
    writeSecret(hob.home, "desktop:token", fakeDesktopd.token);
    await hob.runtime.desktopScreens.refreshHealth();
    hob.runtime.desktopEvents.restart();
    const waitConnected = Date.now() + 5_000;
    while (!hob.runtime.desktopEvents.connected && Date.now() < waitConnected) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(hob.runtime.desktopEvents.connected).toBe(true);

    const namedScreen = await hob.runtime.desktopScreens.createScreen({
      assistantId: "hob",
      kind: "named",
      name: "真实联调长期屏",
      loginIsolation: "isolated",
    });
    fakeDesktopd.screens.set(namedScreen.id, {
      id: namedScreen.id,
      isolated: true,
      ephemeral: false,
      title: namedScreen.name ?? namedScreen.id,
      timezone: null,
      lang: null,
      proxy: null,
      running: false,
      browserRunning: false,
      viewers: 0,
      managedAppsRunning: 0,
    });

    const app = createApp(hob.runtime, { home: hob.home });
    const httpServer = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => {
      if (httpServer.listening) return resolve();
      httpServer.once("listening", () => resolve());
    });
    const hobPort = (httpServer.address() as AddressInfo).port;
    const hobUrl = `http://127.0.0.1:${hobPort}`;

    const liveVite = await startTestVite("hob-desktop-env-live-", {
      server: {
        port: 0,
        host: "127.0.0.1",
        proxy: {
          "/api": { target: hobUrl, ws: true, changeOrigin: false },
        },
      },
    });

    try {
      // 1. 验证后端 HTTP 层鉴权 401 与跨源拒绝 403（无真实代理连接）
      const unauthRes = await fetch(`${hobUrl}/api/desktop/proxies`, { method: "GET" });
      expect(unauthRes.status).toBe(401);

      const loginRes = await fetch(`${hobUrl}/api/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "test" }),
      });
      expect(loginRes.status).toBe(200);
      const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;

      const csrfRes = await fetch(`${hobUrl}/api/desktop/proxies/evil-try`, {
        method: "PUT",
        headers: {
          cookie,
          origin: "https://evil.example.test",
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "跨源试探", protocol: "http", host: "x.example.test", port: 8080 }),
      });
      expect(csrfRes.status).toBe(403);

      // 2. 真实浏览器登录并进入设置 → 云桌面，测试凭据安全保存与零回显
      const { page } = await newPage(DESKTOP);
      const secretUser = "synthetic-proxy-user";
      const secretPass = "SyntheticPass#2026!OnlyTest";
      const proxyResponses: string[] = [];
      page.on("response", async (res) => {
        if (res.url().includes("/api/desktop")) {
          try { proxyResponses.push(await res.text()); } catch { /* ignore */ }
        }
      });

      try {
        await page.goto(`${liveVite.url}/#/settings/desktop`, { waitUntil: "load" });
        await page.waitForSelector('.login input[type="password"]');
        await page.locator('.login input[type="password"]').fill("test");
        await page.locator(".login button.hob-btn-primary").click();
        await page.waitForSelector('[data-desktop-proxies-section="1"]');

        // 展开代理预设并新增带认证预设
        await page.locator('[data-desktop-proxies-section="1"] > .disclosure > .disclosure-row').click();
        await page.locator('[data-desktop-proxies-section="1"] button', { hasText: "新增代理预设" }).click();
        await page.locator('input[aria-label="预设名称"]').fill("大阪演示节点");
        await page.locator('input[aria-label="预设标识"]').fill("jp-osaka");
        await page.locator('input[aria-label="代理主机"]').fill("osaka-gw.example.test");
        await page.locator('input[aria-label="代理端口"]').fill("1080");
        await page.locator('.desk-check input[type="checkbox"]').check();
        await page.locator('input[aria-label="代理用户名"]').fill(secretUser);
        await page.locator('input[aria-label="代理密码"]').fill(secretPass);
        await page.locator('[data-desktop-proxies-section="1"] button[type="submit"]').click();

        await page.waitForSelector('[data-proxy-preset="jp-osaka"]');
        const rowText = await page.locator('[data-proxy-preset="jp-osaka"]').textContent();
        expect(rowText).toContain("已设凭据");
        expect(rowText).not.toContain(secretUser);
        expect(rowText).not.toContain(secretPass);

        // 核实 settings.json、页面 DOM 和所有 HTTP 响应均无明文账密，而 secrets.json 正确落盘
        const settingsRaw = readFileSync(join(systemDir(hob.home), "settings.json"), "utf8");
        expect(settingsRaw).not.toContain(secretUser);
        expect(settingsRaw).not.toContain(secretPass);
        const bodyHtml = await page.evaluate(() => document.body.innerHTML);
        expect(bodyHtml).not.toContain(secretUser);
        expect(bodyHtml).not.toContain(secretPass);
        for (const payload of proxyResponses) {
          expect(payload).not.toContain(secretUser);
          expect(payload).not.toContain(secretPass);
        }
        const secrets = readSecrets(hob.home);
        expect(secrets[proxyPresetSecretKey("jp-osaka")]).toBeDefined();

        // 再次点击编辑：用户名/密码框为空且不回显已存凭据
        await page.locator('[data-proxy-preset="jp-osaka"] button', { hasText: "编辑" }).click();
        expect(await page.locator('input[aria-label="代理用户名"]').inputValue()).toBe("");
        expect(await page.locator('input[aria-label="代理密码"]').inputValue()).toBe("");

        // 3. 制造 409 版本冲突：后台先改一次 revision，UI 再点保存 → 展示冲突提示并自动刷新最新列表
        hob.runtime.settings.setDesktop(hob.runtime.settings.get().revision, {
          url: fakeDesktopd.url,
          enabled: true,
        });
        await page.locator('input[aria-label="预设名称"]').fill("大阪冲突修改");
        await page.locator('[data-desktop-proxies-section="1"] button[type="submit"]').click();
        await page.waitForSelector('[data-desktop-proxies-section="1"] .desk-editor [role="alert"]');
        expect(await page.locator('[data-desktop-proxies-section="1"] .desk-editor [role="alert"]').textContent()).toContain("已被其他窗口修改");
        await page.locator('[data-desktop-proxies-section="1"] .desk-editor button', { hasText: "取消" }).click();

        // 4. 展开屏幕列表：给空闲长期屏绑定 jp-osaka + Asia/Tokyo + ja-JP
        await page.locator('[data-desktop-screens-section="1"] > .disclosure > .disclosure-row').click();
        await page.waitForSelector(`[data-desktop-screen-row="${namedScreen.id}"]`);
        await page.locator(`[data-desktop-screen-row="${namedScreen.id}"] button`, { hasText: "修改" }).click();
        const screenEd = page.locator(`[data-screen-editor="${namedScreen.id}"]`);
        const proxySelect = screenEd.locator('button[aria-label="屏幕出口代理"]');
        await proxySelect.scrollIntoViewIfNeeded();
        await proxySelect.click();
        await page.locator('[role="option"]', { hasText: "大阪演示节点" }).click();
        await screenEd.locator('input[aria-label="屏幕时区"]').fill("Asia/Tokyo");
        await screenEd.locator('input[aria-label="屏幕语言"]').fill("ja-JP");
        await screenEd.locator("button", { hasText: "保存" }).click();
        await page.waitForFunction(
          (sid) => document.querySelector(`[data-desktop-screen-row="${sid}"]`)?.textContent?.includes("下次启动该屏幕时生效"),
          namedScreen.id,
        );
        const persistedScreens = readFileSync(join(systemDir(hob.home), "desktop-screens.json"), "utf8");
        expect(persistedScreens).toContain("osaka-gw.example.test");
        expect(persistedScreens).not.toContain(secretPass);

        // 5. 模拟屏幕在打开编辑器后瞬间被用户接管 → 提交返回 409 screen_taken 并清晰展示错误提示
        await page.locator(`[data-desktop-screen-row="${namedScreen.id}"] button`, { hasText: "修改" }).click();
        const takeId = "55555555-5555-4555-8555-555555555555";
        hob.runtime.desktopControl.connected(takeId, namedScreen.id);
        hob.runtime.desktopControl.take(takeId, namedScreen.id);
        await page.locator(`[data-screen-editor="${namedScreen.id}"] input[aria-label="屏幕时区"]`).fill("Europe/Berlin");
        await page.locator(`[data-screen-editor="${namedScreen.id}"] button`, { hasText: "保存" }).click();
        await page.waitForSelector(`[data-screen-editor="${namedScreen.id}"] [role="alert"]`);
        expect(await page.locator(`[data-screen-editor="${namedScreen.id}"] [role="alert"]`).textContent()).toContain("接管");
        hob.runtime.desktopControl.release(takeId, namedScreen.id);
        hob.runtime.desktopControl.disconnected(takeId, namedScreen.id);
        await page.locator(`[data-screen-editor="${namedScreen.id}"] button`, { hasText: "取消" }).click();

        // 6. 删除被引用的预设 → 先弹 409 引用保护提示，再点「仍要强制删除」清除预设和 secrets.json
        await page.locator('[data-proxy-preset="jp-osaka"] button', { hasText: "删除" }).click();
        await page.locator('[data-proxy-preset="jp-osaka"] .desk-inline-confirm button', { hasText: "确认删除" }).click();
        await page.waitForFunction(
          () => document.querySelector('[data-proxy-preset="jp-osaka"] .desk-inline-confirm')?.textContent?.includes("正在被引用"),
        );
        await page.locator('[data-proxy-preset="jp-osaka"] .desk-inline-confirm button', { hasText: "仍要强制删除" }).click();
        await page.waitForFunction(() => document.querySelectorAll('[data-proxy-preset="jp-osaka"]').length === 0);
        expect(readSecrets(hob.home)[proxyPresetSecretKey("jp-osaka")]).toBeUndefined();

        // 6.5 测试连接后关闭「启用」并保存：不刷新页面也不应残留 testCapabilities，屏幕区立刻转为未连接只读
        await page.locator("button", { hasText: "测试连接" }).click();
        await page.waitForFunction(() => document.body.textContent?.includes("已连接 ·"));
        expect(await page.locator(`[data-desktop-screen-row="${namedScreen.id}"] button`, { hasText: "修改" }).isDisabled()).toBe(false);
        await page.locator('button[aria-label="启用云桌面"]').click();
        await page.locator(".formcard .sfoot button.hob-btn-primary", { hasText: "保存" }).first().click();
        // 设置变更事件可能先让屏幕区显示未连接，等连接表单完成保存再检查测试结果。
        await page.locator(".formcard .sfoot .okline", { hasText: /^已保存$/ }).waitFor();
        await page.waitForFunction(() => document.body.textContent?.includes("当前未连接云桌面"));
        expect(await page.locator(`[data-desktop-screen-row="${namedScreen.id}"] button`, { hasText: "修改" }).isDisabled()).toBe(true);
        expect(await page.locator(".okline", { hasText: "已连接 ·" }).count()).toBe(0);

        // 7. 清空浏览器登录 Cookie 后再尝试提交预设 → UI 展示 401 登录失效提示
        await page.context().clearCookies();
        await page.locator('[data-desktop-proxies-section="1"] button', { hasText: "新增代理预设" }).click();
        await page.locator('input[aria-label="预设名称"]').fill("掉登录测试");
        await page.locator('input[aria-label="预设标识"]').fill("unauth-try");
        await page.locator('input[aria-label="代理主机"]').fill("unauth.example.test");
        await page.locator('input[aria-label="代理端口"]').fill("8080");
        await page.locator('[data-desktop-proxies-section="1"] button[type="submit"]').click();
        await page.waitForSelector('[data-desktop-proxies-section="1"] .desk-editor [role="alert"]');
        expect(await page.locator('[data-desktop-proxies-section="1"] .desk-editor [role="alert"]').textContent()).toContain("登录状态已失效");
      } finally {
        await page.context().close();
      }
    } finally {
      await liveVite.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      hob.close();
      await fakeDesktopd.close();
    }
  }, TIMEOUT);

  it("OptionalTimezoneInput 与 OptionalLangInput 不遮挡保存、Tab/失焦收起、鼠标/触屏/键盘 Enter 可选、Esc 取消保留手填且端口校验表单内一致提示", async () => {
    // 1. 窄桌面 900x900：端口表单内错误态 + 浮层防遮挡 + Tab 失焦 + 鼠标/键盘选值 + Esc/手填/清空 + 屏幕编辑器同步复核
    {
      const { page, errors } = await newPage(NARROW_DESKTOP);
      try {
        await page.goto(`${server.url}/?mock=1&mock_desktop=env#/settings/desktop`, { waitUntil: "load" });
        await page.waitForSelector('[data-desktop-proxies-section="1"]');
        await page.locator('[data-desktop-proxies-section="1"] > .disclosure > .disclosure-row').click();
        await page.locator('[data-desktop-proxies-section="1"] button', { hasText: "新增代理预设" }).click();

        const form = page.locator('[data-desktop-proxies-section="1"] form.desk-editor');
        await form.locator('input[aria-label="预设名称"]').fill("回归测试预设");
        await form.locator('input[aria-label="预设标识"]').fill("qa-combo");
        await form.locator('input[aria-label="代理主机"]').fill("combo-gw.example.test");

        // 端口范围错误统一走表单内 [role="alert"]，不走浏览器原生气泡拦截
        for (const badPort of ["0", "70000", "80.5", "abc"]) {
          await form.locator('input[aria-label="代理端口"]').fill(badPort);
          await form.locator('button[type="submit"]').click();
          const alertText = await form.locator('[role="alert"]').textContent();
          expect(alertText, `port=${badPort}`).toContain("端口须为 1–65535 的整数");
          expect(await page.locator('[data-proxy-preset="qa-combo"]').count()).toBe(0);
        }
        await form.locator('input[aria-label="代理端口"]').fill("1080");

        const tzInput = form.locator('input[aria-label="预设默认时区"]');
        const langInput = form.locator('input[aria-label="预设默认语言"]');
        const cancelBtn = form.locator("button", { hasText: "取消" });
        const submitBtn = form.locator('button[type="submit"]');

        // 依次输入时区和语言：上一浮层自动关闭，当前浮层向上展开不遮挡取消与保存预设按钮
        await tzInput.click();
        await tzInput.fill("Asia/Tokyo");
        await page.waitForSelector('.desk-combo .tzlist[aria-label="预设默认时区"]');
        await langInput.click();
        await langInput.fill("ja-JP");
        await page.waitForSelector('.desk-combo .tzlist[aria-label="预设默认语言"]');
        expect(await page.locator(".desk-combo .tzlist").count()).toBe(1);

        const overlapCheck = await page.evaluate(() => {
          const list = document.querySelector<HTMLElement>('.desk-combo .tzlist[aria-label="预设默认语言"]')!;
          const input = document.querySelector<HTMLElement>('input[aria-label="预设默认语言"]')!;
          const submit = document.querySelector<HTMLElement>('[data-desktop-proxies-section="1"] form.desk-editor button[type="submit"]')!;
          const cancel = document.querySelector<HTMLElement>('[data-desktop-proxies-section="1"] form.desk-editor .sfoot button:first-child')!;
          const listRect = list.getBoundingClientRect();
          const inputRect = input.getBoundingClientRect();
          const submitRect = submit.getBoundingClientRect();
          const cancelRect = cancel.getBoundingClientRect();
          const hitSubmit = document.elementFromPoint(submitRect.left + submitRect.width / 2, submitRect.top + submitRect.height / 2);
          const hitCancel = document.elementFromPoint(cancelRect.left + cancelRect.width / 2, cancelRect.top + cancelRect.height / 2);
          return {
            opensUpward: listRect.bottom <= inputRect.top + 1,
            submitDirectHit: submit.contains(hitSubmit),
            cancelDirectHit: cancel.contains(hitCancel),
          };
        });
        expect(overlapCheck.opensUpward).toBe(true);
        expect(overlapCheck.submitDirectHit).toBe(true);
        expect(overlapCheck.cancelDirectHit).toBe(true);

        // 按 Tab 离开后浮层立刻收起
        await page.keyboard.press("Tab");
        expect(await page.locator(".desk-combo .tzlist").count()).toBe(0);

        // 清空按钮可清空且不误触表单提交
        await form.locator('button[aria-label="清空时区"]').click();
        expect(await tzInput.inputValue()).toBe("");
        expect(await form.count()).toBe(1);
        expect(await page.locator(".desk-combo .tzlist").count()).toBe(0);

        // 键盘 ArrowDown + Enter 在输入框内选值并收起，不误触表单提交
        await tzInput.click();
        await tzInput.fill("Singapore");
        await page.waitForSelector('.desk-combo .tzlist[aria-label="预设默认时区"] [role="option"]');
        await page.keyboard.press("ArrowDown");
        await page.keyboard.press("Enter");
        expect(await tzInput.inputValue()).toBe("Asia/Singapore");
        expect(await page.locator(".desk-combo .tzlist").count()).toBe(0);
        expect(await form.count()).toBe(1);

        // 键盘焦点直接移入选项按钮后按 Enter：准确选中并收起，焦点回输入框且不重开浮层、不误触表单
        await form.locator('button[aria-label="清空语言"]').click();
        await langInput.click();
        const deOpt = page.locator('.desk-combo .tzlist[aria-label="预设默认语言"] [role="option"]', { hasText: "de-DE" });
        await deOpt.waitFor({ state: "visible" });
        await deOpt.focus();
        await page.keyboard.press("Enter");
        expect(await langInput.inputValue()).toBe("de-DE");
        expect(await page.locator(".desk-combo .tzlist").count()).toBe(0);
        expect(await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))).toBe("预设默认语言");
        expect(await form.count()).toBe(1);

        // 鼠标点击选项选中并收起，不误触表单
        await form.locator('button[aria-label="清空语言"]').click();
        await langInput.click();
        await page.locator('.desk-combo .tzlist[aria-label="预设默认语言"] [role="option"]', { hasText: "fr-FR" }).click();
        expect(await langInput.inputValue()).toBe("fr-FR");
        expect(await page.locator(".desk-combo .tzlist").count()).toBe(0);
        expect(await form.count()).toBe(1);

        // Esc 取消收起浮层并保留手填自定义值，随后正常提交保存
        await langInput.click();
        await langInput.fill("en");
        await page.waitForSelector('.desk-combo .tzlist[aria-label="预设默认语言"]');
        await page.keyboard.press("Escape");
        expect(await page.locator(".desk-combo .tzlist").count()).toBe(0);
        expect(await langInput.inputValue()).toBe("en");
        await langInput.fill("en-AU");
        await submitBtn.click();
        await page.waitForSelector('[data-proxy-preset="qa-combo"]');
        const savedText = await page.locator('[data-proxy-preset="qa-combo"]').textContent();
        expect(savedText).toContain("Asia/Singapore");
        expect(savedText).toContain("en-AU");

        // 屏幕编辑器内时区/语言同样不遮挡保存且支持点击、Tab 与 Esc
        await page.locator('[data-desktop-screens-section="1"] > .disclosure > .disclosure-row').click();
        await page.locator('[data-desktop-screen-row="sc-jp-idle"] button', { hasText: "修改" }).click();
        const screenEd = page.locator('[data-screen-editor="sc-jp-idle"]');
        const sLang = screenEd.locator('input[aria-label="屏幕语言"]');
        await sLang.scrollIntoViewIfNeeded();
        await sLang.click();
        await page.waitForSelector('.desk-combo .tzlist[aria-label="屏幕语言"]');
        const screenSaveHit = await page.evaluate(() => {
          const btn = document.querySelector<HTMLElement>('[data-screen-editor="sc-jp-idle"] .sfoot button.hob-btn-primary')!;
          const r = btn.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return btn.contains(hit);
        });
        expect(screenSaveHit).toBe(true);
        await screenEd.locator('button[aria-label="清空语言"]').click();
        await sLang.click();
        await page.locator('.desk-combo .tzlist[aria-label="屏幕语言"] [role="option"]', { hasText: "ko-KR" }).click();
        expect(await sLang.inputValue()).toBe("ko-KR");
        expect(await page.locator(".desk-combo .tzlist").count()).toBe(0);
        expect(await cancelBtn.count()).toBe(0);
        expect(errors).toEqual([]);
      } finally {
        await page.context().close();
      }
    }

    // 2. 手机 390x844 触屏（hasTouch + tap）：点选时区/语言选项生效、不遮挡且可直接 tap 提交保存
    {
      const { page, errors } = await newPage(MOBILE, "zh-CN", { hasTouch: true });
      try {
        await page.goto(`${server.url}/?mock=1&mock_desktop=env#/settings/desktop`, { waitUntil: "load" });
        await page.waitForSelector('[data-desktop-proxies-section="1"]');
        await page.locator('[data-desktop-proxies-section="1"] > .disclosure > .disclosure-row').tap();
        await page.locator('[data-desktop-proxies-section="1"] button', { hasText: "新增代理预设" }).tap();

        const form = page.locator('[data-desktop-proxies-section="1"] form.desk-editor');
        await form.locator('input[aria-label="预设名称"]').fill("触屏节点");
        await form.locator('input[aria-label="预设标识"]').fill("touch-jp");
        await form.locator('input[aria-label="代理主机"]').fill("touch-gw.example.test");
        await form.locator('input[aria-label="代理端口"]').fill("1080");

        const tzInput = form.locator('input[aria-label="预设默认时区"]');
        await tzInput.scrollIntoViewIfNeeded();
        await tzInput.tap();
        await tzInput.fill("Tokyo");
        const tokyoOpt = page.locator('.desk-combo .tzlist[aria-label="预设默认时区"] [role="option"]', { hasText: "Asia/Tokyo" });
        await tokyoOpt.waitFor({ state: "visible" });
        await tokyoOpt.tap();
        expect(await tzInput.inputValue()).toBe("Asia/Tokyo");
        expect(await page.locator(".desk-combo .tzlist").count()).toBe(0);
        expect(await form.count()).toBe(1);

        const langInput = form.locator('input[aria-label="预设默认语言"]');
        await langInput.scrollIntoViewIfNeeded();
        await langInput.tap();
        const jaOpt = page.locator('.desk-combo .tzlist[aria-label="预设默认语言"] [role="option"]', { hasText: "ja-JP" });
        await jaOpt.waitFor({ state: "visible" });

        // 浮层打开状态下，下方保存预设按钮依然可直接触碰不被遮挡
        const submitBtn = form.locator('button[type="submit"]');
        await submitBtn.scrollIntoViewIfNeeded();
        const touchSubmitClear = await page.evaluate(() => {
          const btn = document.querySelector<HTMLElement>('[data-desktop-proxies-section="1"] form.desk-editor button[type="submit"]')!;
          const r = btn.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return btn.contains(hit);
        });
        expect(touchSubmitClear).toBe(true);

        await jaOpt.tap();
        expect(await langInput.inputValue()).toBe("ja-JP");
        expect(await page.locator(".desk-combo .tzlist").count()).toBe(0);
        expect(await form.count()).toBe(1);

        await submitBtn.tap();
        await page.waitForSelector('[data-proxy-preset="touch-jp"]');
        const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
        expect(mobileOverflow).toBe(false);
        expect(errors).toEqual([]);
      } finally {
        await page.context().close();
      }
    }
  }, TIMEOUT);

  it("上方空间不足时（近顶 68px 滚动、390x844/900x680/844x390）预设与单屏编辑器候选列表在流内留位，保存与取消可直接点到且不误改值", async () => {
    const scrollNearTop = async (page: Page, selector: string, offset = 68) => {
      const target = page.locator(selector);
      await target.evaluate((el) => el.scrollIntoView({ block: "start", behavior: "instant" }));
      await target.evaluate((el, px) => {
        for (let x = el.parentElement; x; x = x.parentElement) {
          if (x.scrollHeight > x.clientHeight && ["scroll", "auto", "overlay"].includes(getComputedStyle(x).overflowY)) {
            x.scrollBy({ top: -px, behavior: "instant" });
            break;
          }
        }
      }, offset);
      await page.waitForTimeout(180);
    };

    const inspectContainerButtons = async (page: Page, containerSel: string, saveSel: string, cancelSel: string) => {
      return page.evaluate(({ containerSel, saveSel, cancelSel }) => {
        const container = document.querySelector<HTMLElement>(containerSel)!;
        const list = container.querySelector<HTMLElement>(".tzlist");
        const save = container.querySelector<HTMLElement>(saveSel)!;
        const cancel = container.querySelector<HTMLElement>(cancelSel)!;
        const lr = list?.getBoundingClientRect();
        const sr = save.getBoundingClientRect();
        const cr = cancel.getBoundingClientRect();
        const sx = Math.round(sr.left + sr.width / 2);
        const sy = Math.round(sr.top + sr.height / 2);
        const cx = Math.round(cr.left + cr.width / 2);
        const cy = Math.round(cr.top + cr.height / 2);
        const hitSave = document.elementFromPoint(sx, sy);
        const hitCancel = document.elementFromPoint(cx, cy);
        const overlaps = (a: DOMRect | undefined, b: DOMRect) =>
          Boolean(a && a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top);
        return {
          hasList: Boolean(list),
          optionCount: list ? list.querySelectorAll('[role="option"]').length : 0,
          mode: list?.classList.contains("up") ? "up" : list?.classList.contains("inline") ? "inline" : "down",
          saveInView: sr.top >= 0 && sr.bottom <= window.innerHeight,
          cancelInView: cr.top >= 0 && cr.bottom <= window.innerHeight,
          canSave: save.contains(hitSave),
          canCancel: cancel.contains(hitCancel),
          listOverlapsSave: overlaps(lr, sr),
          listOverlapsCancel: overlaps(lr, cr),
          savePoint: [sx, sy] as [number, number],
          cancelPoint: [cx, cy] as [number, number],
        };
      }, { containerSel, saveSel, cancelSel });
    };

    // 1. 预设表单近顶 68px：覆盖 390x844（触屏真实提交）、900x680（鼠标真实提交 + 滚动动态切换 + IME）、844x390（真实触摸取消）
    for (const { viewport, id, action } of [
      { viewport: MOBILE, id: "near-top-mob", action: "touch-save" as const },
      { viewport: { width: 900, height: 680 }, id: "near-top-900", action: "mouse-save" as const },
      { viewport: { width: 844, height: 390 }, id: "near-top-844", action: "touch-cancel" as const },
    ]) {
      const { page, errors } = await newPage(viewport, "zh-CN", { hasTouch: true });
      try {
        await page.goto(`${server.url}/?mock=1&mock_desktop=env#/settings/desktop`, { waitUntil: "load" });
        await page.locator('[data-desktop-screens-section="1"] > .disclosure > .disclosure-row').tap();
        await page.locator('[data-desktop-proxies-section="1"] > .disclosure > .disclosure-row').tap();
        await page.locator('[data-desktop-proxies-section="1"] button', { hasText: "新增代理预设" }).tap();

        const form = page.locator('[data-desktop-proxies-section="1"] form.desk-editor');
        await form.locator('input[aria-label="预设名称"]').fill(`近顶节点-${viewport.width}`);
        await form.locator('input[aria-label="预设标识"]').fill(id);
        await form.locator('input[aria-label="代理主机"]').fill(`${id}.example.test`);
        await form.locator('input[aria-label="代理端口"]').fill("1080");

        for (const label of ["预设默认语言", "预设默认时区"]) {
          const sel = `[data-desktop-proxies-section="1"] form.desk-editor input[aria-label="${label}"]`;
          await scrollNearTop(page, sel, 68);
          await page.locator(sel).tap();
          await page.waitForSelector('.desk-combo .tzlist');
          const st = await inspectContainerButtons(
            page,
            '[data-desktop-proxies-section="1"] form.desk-editor',
            'button[type="submit"]',
            '.sfoot button:first-child',
          );
          expect(st.hasList, `${viewport.width}x${viewport.height} ${label}`).toBe(true);
          expect(st.optionCount, `${viewport.width}x${viewport.height} ${label} options`).toBeGreaterThan(0);
          expect(st.saveInView, `${viewport.width}x${viewport.height} ${label} saveInView`).toBe(true);
          expect(st.cancelInView, `${viewport.width}x${viewport.height} ${label} cancelInView`).toBe(true);
          expect(st.canSave, `${viewport.width}x${viewport.height} ${label} canSave`).toBe(true);
          expect(st.canCancel, `${viewport.width}x${viewport.height} ${label} canCancel`).toBe(true);
          expect(st.listOverlapsSave, `${viewport.width}x${viewport.height} ${label} overlapSave`).toBe(false);
          expect(st.listOverlapsCancel, `${viewport.width}x${viewport.height} ${label} overlapCancel`).toBe(false);
          if (label === "预设默认语言") {
            await page.locator(sel).blur();
          }
        }

        if (action === "touch-save") {
          // 保持默认时区列表打开，真实触摸保存按钮中心 → 成功提交且未误选任何默认时区/语言
          const st = await inspectContainerButtons(
            page,
            '[data-desktop-proxies-section="1"] form.desk-editor',
            'button[type="submit"]',
            '.sfoot button:first-child',
          );
          await page.touchscreen.tap(st.savePoint[0], st.savePoint[1]);
          await page.waitForSelector(`[data-proxy-preset="${id}"]`);
          const rowText = await page.locator(`[data-proxy-preset="${id}"]`).textContent();
          expect(rowText).toContain(`${id}.example.test:1080`);
          expect(rowText).not.toContain("zh-CN");
          expect(rowText).not.toContain("Africa/");
        } else if (action === "mouse-save") {
          // 额外验证 IME 组合态不误吞 Enter/Esc，再在近顶时选语言并保持时区列表打开，真实单击保存中心提交
          const langInput = form.locator('input[aria-label="预设默认语言"]');
          await scrollNearTop(page, '[data-desktop-proxies-section="1"] form.desk-editor input[aria-label="预设默认语言"]', 68);
          await langInput.click();
          await page.waitForSelector('.desk-combo .tzlist[aria-label="预设默认语言"]');
          await langInput.evaluate((el) => el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
          await page.keyboard.press("Escape");
          expect(await page.locator('.desk-combo .tzlist[aria-label="预设默认语言"]').count()).toBe(1);
          await langInput.evaluate((el) => el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
          await page.locator('.desk-combo .tzlist[aria-label="预设默认语言"] [role="option"]', { hasText: "ja-JP" }).click();
          expect(await langInput.inputValue()).toBe("ja-JP");

          // 再次聚焦时区近顶打开候选，直接真实单击「保存预设」中心：保存成功且仅含 ja-JP、未误填默认时区
          const tzSel = '[data-desktop-proxies-section="1"] form.desk-editor input[aria-label="预设默认时区"]';
          await scrollNearTop(page, tzSel, 68);
          await page.locator(tzSel).click();
          await page.waitForSelector('.desk-combo .tzlist[aria-label="预设默认时区"]');
          const st = await inspectContainerButtons(
            page,
            '[data-desktop-proxies-section="1"] form.desk-editor',
            'button[type="submit"]',
            '.sfoot button:first-child',
          );
          await page.mouse.click(st.savePoint[0], st.savePoint[1]);
          await page.waitForSelector(`[data-proxy-preset="${id}"]`);
          const rowText = await page.locator(`[data-proxy-preset="${id}"]`).textContent();
          expect(rowText).toContain("ja-JP");
          expect(rowText).not.toContain("Africa/");
        } else {
          // 844x390 矮横屏：保持列表打开，真实触摸「取消」中心直接关闭编辑器且不创建预设
          const st = await inspectContainerButtons(
            page,
            '[data-desktop-proxies-section="1"] form.desk-editor',
            'button[type="submit"]',
            '.sfoot button:first-child',
          );
          await page.touchscreen.tap(st.cancelPoint[0], st.cancelPoint[1]);
          await page.waitForFunction(() => document.querySelectorAll('[data-desktop-proxies-section="1"] form.desk-editor').length === 0);
          expect(await page.locator(`[data-proxy-preset="${id}"]`).count()).toBe(0);
        }

        expect(errors).toEqual([]);
      } finally {
        await page.context().close();
      }
    }

    // 2. 单屏编辑器近顶 68px（390x844 触屏与 844x390 矮横屏）：不遮挡保存/取消，选项可用，真实触摸保存验证值
    for (const viewport of [MOBILE, { width: 844, height: 390 }]) {
      const { page, errors } = await newPage(viewport, "zh-CN", { hasTouch: true });
      try {
        await page.goto(`${server.url}/?mock=1&mock_desktop=env#/settings/desktop`, { waitUntil: "load" });
        await page.locator('[data-desktop-screens-section="1"] > .disclosure > .disclosure-row').tap();
        await page.locator('[data-desktop-screen-row="sc-jp-idle"] button', { hasText: "修改" }).tap();
        const edSel = '[data-screen-editor="sc-jp-idle"]';

        for (const label of ["屏幕语言", "屏幕时区"]) {
          const sel = `${edSel} input[aria-label="${label}"]`;
          await scrollNearTop(page, sel, 68);
          await page.locator(sel).tap();
          await page.waitForSelector(`${edSel} .desk-combo .tzlist`);
          const st = await inspectContainerButtons(page, edSel, ".sfoot button.hob-btn-primary", ".sfoot button:first-child");
          expect(st.canSave, `screen ${viewport.width}x${viewport.height} ${label} canSave`).toBe(true);
          expect(st.canCancel, `screen ${viewport.width}x${viewport.height} ${label} canCancel`).toBe(true);
          expect(st.saveInView, `screen ${viewport.width}x${viewport.height} ${label} saveInView`).toBe(true);
          expect(st.cancelInView, `screen ${viewport.width}x${viewport.height} ${label} cancelInView`).toBe(true);
          expect(st.listOverlapsSave).toBe(false);
          expect(st.listOverlapsCancel).toBe(false);
          if (label === "屏幕语言") {
            await page.locator(`${edSel} button[aria-label="清空语言"]`).tap();
            await scrollNearTop(page, sel, 68);
            await page.locator(sel).tap();
            await page.locator(`${edSel} .desk-combo .tzlist [role="option"]`, { hasText: "en-GB" }).tap();
            expect(await page.locator(sel).inputValue()).toBe("en-GB");
          }
        }

        // 此时屏幕时区近顶列表仍打开，直接真实触摸「保存」中心：成功保存且保留 Asia/Tokyo 与 en-GB
        const st = await inspectContainerButtons(page, edSel, ".sfoot button.hob-btn-primary", ".sfoot button:first-child");
        await page.touchscreen.tap(st.savePoint[0], st.savePoint[1]);
        await page.waitForFunction(() => document.querySelectorAll('[data-screen-editor="sc-jp-idle"]').length === 0);
        const screenRowText = await page.locator('[data-desktop-screen-row="sc-jp-idle"]').textContent();
        expect(screenRowText).toContain("Asia/Tokyo");
        expect(screenRowText).toContain("en-GB");
        expect(errors).toEqual([]);
      } finally {
        await page.context().close();
      }
    }

    // 3. 聚焦时由下方（up）动态滚动到顶部附近（68px）→ 实时切换为流内留位且不挡保存
    {
      const { page, errors } = await newPage({ width: 900, height: 680 });
      try {
        await page.goto(`${server.url}/?mock=1&mock_desktop=env#/settings/desktop`, { waitUntil: "load" });
        await page.locator('[data-desktop-screens-section="1"] > .disclosure > .disclosure-row').click();
        await page.locator('[data-desktop-proxies-section="1"] > .disclosure > .disclosure-row').click();
        await page.locator('[data-desktop-proxies-section="1"] button', { hasText: "新增代理预设" }).click();
        const langSel = '[data-desktop-proxies-section="1"] form.desk-editor input[aria-label="预设默认语言"]';
        await page.locator(langSel).scrollIntoViewIfNeeded();
        await page.locator(langSel).click();
        await page.waitForSelector('.desk-combo .tzlist[aria-label="预设默认语言"]');
        const beforeScroll = await inspectContainerButtons(
          page,
          '[data-desktop-proxies-section="1"] form.desk-editor',
          'button[type="submit"]',
          '.sfoot button:first-child',
        );
        expect(beforeScroll.mode).toBe("up");
        expect(beforeScroll.canSave).toBe(true);

        await scrollNearTop(page, langSel, 68);
        await page.waitForTimeout(120);
        const afterScroll = await inspectContainerButtons(
          page,
          '[data-desktop-proxies-section="1"] form.desk-editor',
          'button[type="submit"]',
          '.sfoot button:first-child',
        );
        expect(afterScroll.mode).toBe("inline");
        expect(afterScroll.canSave).toBe(true);
        expect(afterScroll.canCancel).toBe(true);
        expect(afterScroll.listOverlapsSave).toBe(false);
        expect(errors).toEqual([]);
      } finally {
        await page.context().close();
      }
    }
  }, TIMEOUT);
});
