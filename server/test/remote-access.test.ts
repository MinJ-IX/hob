import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appsResponse } from "../src/apps-serve.ts";
import { appTools } from "../src/apps-tools.ts";
import { createApp } from "../src/http.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { answerConfirmCard } from "../src/setup-cards.ts";
import type { TailscaleExec } from "../src/tailscale.ts";
import { makeHob, type TestHob } from "./helpers.ts";

const TS_HOST = "box.tail1234.ts.net";
const RUNNING = JSON.stringify({ BackendState: "Running", Self: { DNSName: `${TS_HOST}.` } });

function makeFakeExec(opts: { fail8443?: boolean } = {}): TailscaleExec {
  let serveStatus: Record<string, unknown> = {};
  return async (_file, args) => {
    if (args[0] === "status") return { stdout: RUNNING, stderr: "" };
    if (args[0] === "serve" && args[1] === "status") return { stdout: JSON.stringify(serveStatus), stderr: "" };
    if (args[0] === "serve" && args.at(-1) === "off") {
      serveStatus = {};
      return { stdout: "", stderr: "" };
    }
    if (args[0] === "serve" || args[0] === "funnel") {
      const port = args.find((a) => a.startsWith("--https="))!.split("=")[1]!;
      if (port === "8443" && opts.fail8443) {
        const err = new Error("exit 1") as Error & { stderr?: string };
        err.stderr = "8443 busy";
        throw err;
      }
      serveStatus = {
        ...serveStatus,
        Web: {
          ...((serveStatus.Web as Record<string, unknown>) ?? {}),
          [`${TS_HOST}:${port}`]: { Handlers: { "/": { Proxy: args.at(-1)! } } },
        },
      };
      return { stdout: "", stderr: "" };
    }
    throw new Error(`unexpected: ${args.join(" ")}`);
  };
}

async function loginCookie(app: ReturnType<typeof createApp>): Promise<string> {
  const res = await app.request("http://127.0.0.1:30148/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "test" }),
  });
  return res.headers.get("set-cookie")!.split(";")[0]!;
}

async function createStaticApp(hob: TestHob, name: string, dir: string) {
  const tool = appTools(hob.runtime, "hob", undefined, dir).find((t) => t.name === "start_app")!;
  await tool.execute("test", { name, summary: "静态网页", dir, web: true } as never, undefined as never, undefined as never, undefined as never);
  return hob.runtime.apps.get(name)!;
}

describe("远程访问接口、应用地址与 baseUrl", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  function setup(overrides: Parameters<typeof makeHob>[0] = {}, options: Parameters<typeof makeHob>[1] = {}): TestHob {
    const hob = makeHob(overrides, options);
    cleanups.push(async () => {
      await hob.runtime.apps.close();
      hob.close();
    });
    return hob;
  }

  it("GET/PUT /api/remote-access：正常切换、mode 错误返回 400、多用户返回 404", async () => {
    const hob = setup({}, { tailscale: { exec: makeFakeExec(), inContainer: () => false } });
    const app = createApp(hob.runtime, { home: hob.home });
    const cookie = await loginCookie(app);

    const r1 = await app.request("http://127.0.0.1:30148/api/remote-access", { headers: { cookie } });
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({ state: "ready", mode: "off" });

    const bad = await app.request("http://127.0.0.1:30148/api/remote-access", {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ mode: "bogus" }),
    });
    expect(bad.status).toBe(400);

    const on = await app.request("http://127.0.0.1:30148/api/remote-access", {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ mode: "serve" }),
    });
    expect(on.status).toBe(200);
    expect(await on.json()).toEqual({ state: "ready", mode: "serve", url: `https://${TS_HOST}` });
    expect(hob.runtime.settings.own.tailscale).toBe("serve");

    // 其他 settings.patch 不应把 tailscale 冲掉
    const rev = hob.runtime.settings.get().revision;
    hob.runtime.settings.patch(rev, { general: { theme: "dark" } });
    expect(hob.runtime.settings.own.tailscale).toBe("serve");

    // 多用户模式：GET 和 PUT 一律 404
    const multi = setup(
      { multiUser: { url: "https://hob.example.com" } },
      { tailscale: { exec: makeFakeExec(), inContainer: () => false } },
    );
    const multiApp = createApp(multi.runtime, { home: multi.home });
    const multiCookie = await loginCookie(multiApp);
    expect((await multiApp.request("http://127.0.0.1:30148/api/remote-access", { headers: { cookie: multiCookie } })).status).toBe(404);
    expect((await multiApp.request("http://127.0.0.1:30148/api/remote-access", {
      method: "PUT",
      headers: { cookie: multiCookie, "content-type": "application/json" },
      body: JSON.stringify({ mode: "serve" }),
    })).status).toBe(404);
  });

  it("Tailscale 8443 应用地址、apps-serve 握手与 Cookie（含 8443 失败时的 unavailable）", async () => {
    const work = mkdtempSync(join(tmpdir(), "hob-ts-app-"));
    cleanups.push(() => rmSync(work, { recursive: true, force: true }));
    const siteDir = join(work, "site");
    mkdirSync(siteDir, { recursive: true });
    writeFileSync(join(siteDir, "index.html"), "<h1>tailscale app</h1>");

    const hob = setup({}, { tailscale: { exec: makeFakeExec(), inContainer: () => false } });
    hob.runtime.apps.hobPort = 31877;
    await hob.runtime.tailscale.setMode("serve");

    const rec = await createStaticApp(hob, "site", siteDir);

    // 从 Tailscale 地址打开 Hob
    const hobHeaders = { host: TS_HOST, "x-forwarded-proto": "https", "x-forwarded-host": TS_HOST };
    hob.runtime.apps.recordOrigin(new Request("http://127.0.0.1:31877/", { headers: hobHeaders }));
    expect(hob.runtime.apps.address(rec)).toEqual({ url: `https://${TS_HOST}:8443/site/` });

    // 登录握手全流程：带 host: <主机名>:8443、x-forwarded-proto: https、x-forwarded-host
    const app = createApp(hob.runtime, { home: hob.home });
    const cookie = await loginCookie(app);
    const appHeaders = { host: `${TS_HOST}:8443`, "x-forwarded-proto": "https", "x-forwarded-host": `${TS_HOST}:8443` };

    const denied = await appsResponse(hob.runtime, new Request("http://127.0.0.1:31878/site/?view=day", { headers: appHeaders }), "apps");
    expect(denied!.status).toBe(302);
    const authUrl = new URL(denied!.headers.get("location")!);
    expect(authUrl.origin).toBe(`https://${TS_HOST}`);
    expect(authUrl.pathname).toBe("/apps-auth");
    expect(authUrl.searchParams.get("next")).toBe(`https://${TS_HOST}:8443/site/?view=day`);

    const granted = await appsResponse(hob.runtime, new Request(`http://127.0.0.1:31877${authUrl.pathname}${authUrl.search}`, {
      headers: { ...hobHeaders, cookie },
    }), "hob");
    expect(granted!.status).toBe(302);
    const finishUrl = new URL(granted!.headers.get("location")!);
    expect(finishUrl.origin).toBe(`https://${TS_HOST}:8443`);
    expect(finishUrl.pathname).toBe("/site/.hob/auth");

    const finished = await appsResponse(hob.runtime, new Request(`http://127.0.0.1:31878${finishUrl.pathname}${finishUrl.search}`, {
      headers: appHeaders,
    }), "apps");
    expect(finished!.status).toBe(302);
    expect(finished!.headers.get("location")).toBe(`https://${TS_HOST}:8443/site/?view=day`);
    const appSetCookie = finished!.headers.get("set-cookie")!;
    expect(appSetCookie).toContain("hob-app-site=");
    expect(appSetCookie).toContain("Secure");

    const opened = await appsResponse(hob.runtime, new Request("http://127.0.0.1:31878/site/?view=day", {
      headers: { ...appHeaders, cookie: appSetCookie.split(";")[0]! },
    }), "apps");
    expect(opened!.status).toBe(200);
    expect(await opened!.text()).toBe("<h1>tailscale app</h1>");

    // 8443 没开成时，address() 返回 unavailable 说明原因
    const hobFail = setup({}, { tailscale: { exec: makeFakeExec({ fail8443: true }), inContainer: () => false } });
    hobFail.runtime.apps.hobPort = 31877;
    await hobFail.runtime.tailscale.setMode("serve");
    const recFail = await createStaticApp(hobFail, "site", siteDir);
    hobFail.runtime.apps.recordOrigin(new Request("http://127.0.0.1:31877/", { headers: hobHeaders }));
    expect(hobFail.runtime.apps.address(recFail)).toEqual({ unavailable: "8443 busy" });
  });

  it("webhooks.baseUrl 和 channels.baseUrl：只开 funnel 时生效，serve 不改，显式配置优先", async () => {
    const hob = setup({}, { tailscale: { exec: makeFakeExec(), inContainer: () => false } });
    // serve 不改 webhooks.baseUrl 和 channels.baseUrl
    await hob.runtime.tailscale.setMode("serve");
    expect(hob.runtime.webhooks.baseUrl("http://127.0.0.1:30148")).toBe("http://127.0.0.1:30148");
    expect(hob.runtime.channels.baseUrl()).toBeUndefined();

    // funnel 生效
    await hob.runtime.tailscale.setMode("funnel");
    expect(hob.runtime.webhooks.baseUrl("http://127.0.0.1:30148")).toBe(`https://${TS_HOST}`);
    expect(hob.runtime.channels.baseUrl()).toBe(`https://${TS_HOST}`);

    // 用户填了「Hob 的网址」时 channels 优先用它
    hob.runtime.channels.setPublicUrl("https://custom.example.com");
    expect(hob.runtime.channels.baseUrl()).toBe("https://custom.example.com");

    // 配了 HOB_WEBHOOK_BASE_URL 时 webhooks 优先用它
    const hobEnv = setup({}, {
      env: { HOB_WEBHOOK_BASE_URL: "https://hooks.example.com" },
      tailscale: { exec: makeFakeExec(), inContainer: () => false },
    });
    await hobEnv.runtime.tailscale.setMode("funnel");
    expect(hobEnv.runtime.webhooks.baseUrl("http://127.0.0.1:30148")).toBe("https://hooks.example.com");
  });

  it("助手设置工具：show_settings 列出 remote-access，serve 直接生效，funnel 和 off 经确认卡执行", async () => {
    const hob = setup({}, { tailscale: { exec: makeFakeExec(), inContainer: () => false } });
    const tools = buildRouterTools(hob.runtime, "hob");
    const show = tools.find((t) => t.name === "show_settings")!;
    const update = tools.find((t) => t.name === "update_settings")!;
    const textOf = (res: { content: Array<{ text?: string }> }) => res.content.map((c) => c.text ?? "").join("\n");

    const listRes = await show.execute("1", {} as never, undefined as never, undefined as never, undefined as never);
    expect(textOf(listRes)).toContain("remote-access");

    const readRes = await show.execute("2", { area: "remote-access" } as never, undefined as never, undefined as never, undefined as never);
    expect(textOf(readRes)).toContain('"state": "ready"');

    // serve 直接生效
    const serveRes = await update.execute("3", { area: "remote-access", changes: { mode: "serve" } } as never, undefined as never, undefined as never, undefined as never);
    expect(textOf(serveRes)).toContain(`https://${TS_HOST}`);
    expect(hob.runtime.settings.own.tailscale).toBe("serve");

    // funnel 先发确认卡，不直接改设置
    const funnelRes = await update.execute("4", { area: "remote-access", changes: { mode: "funnel" } } as never, undefined as never, undefined as never, undefined as never);
    expect((funnelRes as { terminate?: boolean }).terminate).toBe(true);
    expect(hob.runtime.settings.own.tailscale).toBe("serve");
    const funnelCard = hob.runtime.store.cards().find((c) => c.confirm?.action === "remote-access.set")!;
    expect(funnelCard).toBeDefined();
    expect(JSON.stringify(funnelCard.card)).toContain("开启后，公网上任何人都能打开 Hob 的登录页面，请确认登录密码足够安全。");

    let delivered = "";
    hob.runtime.router.deliverCardAnswer = async (cardId) => {
      delivered = hob.runtime.store.card(cardId)?.pendingDelivery?.text ?? "";
    };
    const confirmedFunnel = await answerConfirmCard(hob.runtime, funnelCard, { action: { kind: "confirm" }, button_text: "开启公网访问" });
    expect(confirmedFunnel.status).toBe(200);
    expect(hob.runtime.settings.own.tailscale).toBe("funnel");
    expect(delivered).toContain(`https://${TS_HOST}`);

    // off 也要先发确认卡
    const offRes = await update.execute("5", { area: "remote-access", changes: { mode: "off" } } as never, undefined as never, undefined as never, undefined as never);
    expect((offRes as { terminate?: boolean }).terminate).toBe(true);
    expect(hob.runtime.settings.own.tailscale).toBe("funnel");
    const offCard = hob.runtime.store.cards().find((c) => c.status === "open" && c.confirm?.action === "remote-access.set")!;
    expect(JSON.stringify(offCard.card)).toContain("关闭后，通过该地址打开的 Hob 会断开。");

    await answerConfirmCard(hob.runtime, offCard, { action: { kind: "confirm" }, button_text: "关闭" });
    expect(hob.runtime.settings.own.tailscale).toBeUndefined();
    expect(delivered).toContain("远程访问已关闭");
  });
});
