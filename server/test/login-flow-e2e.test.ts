// 第一阶段纯代码云桌面登录推进、提交后回查、通行密钥拒绝与原任务恢复端到端测试（真 Chrome + 自建本地假站 + 假密码库，零真实站点、零模型调用）。
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer as createHttpServer, request as httpRequest, type Server as HttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { mkdtempSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";
import type { Approval, HobEvent } from "../../shared/types.ts";
import { answerApproval } from "../src/actions.ts";
import { readLoginAuto } from "../src/login-auto.ts";
import { passkeySessions } from "../src/passkey.ts";
import { call, makeHob, text, waitFor, type TestHob } from "./helpers.ts";
import { startFakeDesktopd } from "./fixtures/fake-desktopd.mjs";
import { startFakeSites } from "./fixtures/fake-sites.mjs";
import { existsSync, readFileSync, rmSync, writeFileSync } from "./stored-files.ts";

const chromePath = process.env.HOB_TEST_CHROME ?? [
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
].find((path) => existsSync(path));

const describeE2E = chromePath ? describe : describe.skip;
const FORBIDDEN_SUCCESS_RE = /已用通行密钥登录|已登录成功|网站验证通过|成功登录|登录成功/;

const FLOW_TOTP = "MFRGGZDFMZTWQ2LKNNWG23TP";
const PASSWORDS = {
  flow: "FlowSecret#409A",
  passkey: "PasskeyFlow#409B",
  manual: "ManualOnly#409C",
};

function totpCodesFor(secret: string, now = Date.now()): string[] {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of secret.replace(/[\s=-]/g, "").toUpperCase()) {
    value = (value << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  const key = Buffer.from(bytes);
  const counter = Math.floor(now / 30_000);
  return [counter - 1, counter].map((count) => {
    const msg = Buffer.alloc(8);
    msg.writeBigUInt64BE(BigInt(count));
    const digest = createHmac("sha1", key).update(msg).digest();
    const offset = digest[digest.length - 1]! & 0x0f;
    const binary = ((digest[offset]! & 0x7f) << 24)
      | (digest[offset + 1]! << 16)
      | (digest[offset + 2]! << 8)
      | digest[offset + 3]!;
    return String(binary % 1_000_000).padStart(6, "0");
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

function walk(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root).flatMap((name) => {
    const path = join(root, name);
    return statSync(path).isDirectory() ? walk(path) : statSync(path).size < 5 * 1024 * 1024 ? [path] : [];
  });
}

describeE2E("第一阶段纯代码登录推进、回查与原任务恢复端到端（真 Chrome）", () => {
  let hob: TestHob;
  let chrome: ChildProcess | undefined;
  let desktopd: Awaited<ReturnType<typeof startFakeDesktopd>>;
  let fakeSites: Awaited<ReturnType<typeof startFakeSites>>;
  let flowServer: HttpServer | undefined;
  let proxyServer: HttpServer | undefined;
  let harness: Browser;
  let page: Page;
  let tmp: string;
  let vaultPath: string;
  let logPath: string;
  let failPath: string;
  let passkey: { credentialId: string; userHandle: string; keyValue: string; publicKey: string; counter: number };

  const events: HobEvent[] = [];
  const logs: string[] = [];
  const secrets: string[] = [PASSWORDS.flow, PASSWORDS.passkey, FLOW_TOTP];
  const flowHits: Array<{ host: string; path: string; method: string; body: Record<string, string> }> = [];

  const pending = () => hob.runtime.store.approvals().filter((a) => a.status === "pending");
  const approvals = () => hob.runtime.store.approvals();
  const goto = async (url: string) => {
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(80);
  };
  const eventText = (messages: unknown[]): string => {
    const last = (messages as Array<{ role?: string; content?: unknown }>).filter((m) => m.role === "user").at(-1);
    const content = last?.content;
    const raw = typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((p) => (p as { text?: string })?.text ?? "").join("")
        : "";
    return raw.slice(raw.lastIndexOf("[hob-event]")).replace(/^\[hob-event\]\s*/, "");
  };
  const lastResult = (toolName: string): { text: string; isError: boolean } => {
    const file = join(hob.home, "assistants", "hob", "router.jsonl");
    const results = readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { message?: { role?: string; toolName?: string; isError?: boolean; content?: { text?: string }[] } })
      .filter((entry) => entry.message?.role === "toolResult" && entry.message.toolName === toolName);
    const hit = results.at(-1)?.message;
    if (!hit) throw new Error(`没有 ${toolName} 的工具结果`);
    return { text: hit.content?.map((p) => p.text ?? "").join("\n") ?? "", isError: Boolean(hit.isError) };
  };
  const turn = async (toolName: string, args: Record<string, unknown>, userText = "帮我登录") => {
    hob.faux.setResponses([call(toolName, args), text("好的。")]);
    await hob.runtime.router.send("hob", { text: userText });
    await hob.runtime.router.waitIdle("hob");
    return lastResult(toolName);
  };
  const login = (args: Record<string, unknown>, userText?: string) => turn("login", { action: "password", reason: "查看页面数据要先登录", ...args }, userText);
  const approve = async (body: { key: "A" | "B" | "C"; candidateId?: string }) => {
    const approval = pending().at(-1);
    if (!approval) throw new Error("没有待答复的卡");
    const before = logs.length;
    hob.faux.setResponses([(ctx: { messages: unknown[] }) => { logs.push(JSON.stringify(ctx.messages)); return text("收到。"); }]);
    const response = await answerApproval(hob.runtime, approval.id, body);
    expect(response.status).toBe(200);
    await waitFor(() => logs.length > before, 15_000);
    await hob.runtime.router.waitIdle("hob");
    return { response, approval: hob.runtime.store.approval(approval.id)!, event: eventText(JSON.parse(logs.at(-1)!) as unknown[]) };
  };
  const expectNoSecrets = () => {
    const haystack = [...walk(hob.home).map((p) => readFileSync(p, "utf8")), JSON.stringify(events), ...logs].join("\n");
    for (const secret of secrets.filter(Boolean)) {
      expect(haystack, `凭据泄漏到持久化/事件/日志：${secret.slice(0, 4)}…`).not.toContain(secret);
    }
  };

  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), "hob-login-flow-e2e-"));
    const profile = join(tmp, "chrome-profile");
    vaultPath = join(tmp, "vault.json");
    logPath = join(tmp, "vault.log");
    failPath = join(tmp, "fail.txt");

    const [fakeSitesPort, flowPort, cdpPort, desktopPort] = await Promise.all([freePort(), freePort(), freePort(), freePort()]);

    fakeSites = await startFakeSites({
      port: fakeSitesPort,
      expected: { passkey: { username: "lin@example.com", password: PASSWORDS.passkey } },
    });
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    passkey = {
      credentialId: randomBytes(32).toString("base64"),
      userHandle: createHash("sha256").update("lin@example.com").digest().subarray(0, 16).toString("base64"),
      keyValue: pair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
      publicKey: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
      counter: 3,
    };
    fakeSites.seedPasskey({ ...passkey, userName: "lin@example.com" });
    secrets.push(passkey.keyValue);

    const html = (title: string, body: string) => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1>${body}</body></html>`;
    const readFormBody = async (req: import("node:http").IncomingMessage): Promise<Record<string, string>> => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      return Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString("utf8")));
    };

    flowServer = createHttpServer(async (req, res) => {
      const host = (req.headers.host ?? "auth-flow.example.test").split(":")[0]!.toLowerCase();
      const url = new URL(req.url ?? "/", `http://${host}`);
      const send = (status: number, body: string, headers: Record<string, string> = {}) => {
        res.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers });
        res.end(body);
      };

      if (host === "evil-sso.example.test") {
        if (url.pathname === "/password" && req.method === "GET") {
          return send(200, html("异域登录", `<form method="post" action="/password"><label>密码<input type="password" name="password" autocomplete="current-password"></label><button type="submit">登录</button></form>`));
        }
        if (url.pathname === "/password" && req.method === "POST") {
          const body = await readFormBody(req);
          flowHits.push({ host, path: url.pathname, method: "POST", body });
          return send(200, html("已收到", "<p>captured</p>"));
        }
        return send(404, html("404", "<p>not found</p>"));
      }

      // auth-flow.example.test
      const proofRoute = /^\/check-(match|wrong|public|unavailable|welcome)$/.exec(url.pathname);
      if (proofRoute) {
        if (req.method === "GET") return send(200, html("示例工作台", `<form method="post"><input name="user" autocomplete="username"><input type="password" name="password" autocomplete="current-password"><button type="submit">登录</button></form>`));
        const body = await readFormBody(req);
        flowHits.push({ host, path: url.pathname, method: "POST", body: { ok: String(body.user === "flow@example.test" && body.password === PASSWORDS.flow) } });
        return send(302, "", { location: `/result-${proofRoute[1]}?code=SIMULATED_RETURN_VALUE_9912#private` });
      }
      if (url.pathname.startsWith("/result-")) {
        const user = url.pathname === "/result-wrong" ? "other@example.test" : "flow@example.test";
        const account = `<header>已登录：${user}。<a href="/logout">退出登录</a></header>`;
        const content = url.pathname === "/result-unavailable" ? "无权访问该项目" : "我的待办：3 项";
        if (url.pathname === "/result-public") return send(200, html("介绍", "<p>公开资讯</p>"));
        if (url.pathname === "/result-welcome") return send(200, html("首页", `<p>欢迎，${user}。</p>`));
        return send(200, html("工作台", `${account}<main>${content}</main>`));
      }
      if (url.pathname === "/login-2fa" && req.method === "GET") {
        return send(200, html("示例工作台 · 登录", `<form method="post" action="/login-2fa"><label>邮箱<input type="email" name="user" autocomplete="username" required></label><label>密码<input type="password" name="password" autocomplete="current-password" required></label><button type="submit">登录</button></form>`));
      }
      if (url.pathname === "/login-2fa" && req.method === "POST") {
        const body = await readFormBody(req);
        flowHits.push({ host, path: url.pathname, method: "POST", body: { user: body.user ?? "", ok: String(body.password === PASSWORDS.flow) } });
        if (body.user === "flow@example.test" && body.password === PASSWORDS.flow) {
          return send(302, "", { location: "/otp" });
        }
        return send(401, html("示例工作台 · 登录", `<p role="alert">密码错误，请重试</p><form method="post" action="/login-2fa"><label>邮箱<input type="email" name="user" autocomplete="username"></label><label>密码<input type="password" name="password" autocomplete="current-password"></label><button type="submit">登录</button></form>`));
      }
      if (url.pathname === "/otp" && req.method === "GET") {
        return send(200, html("示例工作台 · 验证器验证", `<p>请输入验证器应用（TOTP）中的 6 位动态口令</p><form method="post" action="/otp"><label>动态口令<input type="text" name="otp" autocomplete="one-time-code" inputmode="numeric" required></label><button type="submit">验证</button></form>`));
      }
      if (url.pathname === "/otp" && req.method === "POST") {
        const body = await readFormBody(req);
        const otpOk = totpCodesFor(FLOW_TOTP).includes(body.otp ?? "");
        flowHits.push({ host, path: url.pathname, method: "POST", body: { otpOk: String(otpOk) } });
        if (otpOk) return send(302, "", { location: "/dashboard" });
        return send(401, html("示例工作台 · 验证器验证", `<p role="alert">验证码错误或已过期</p><form method="post" action="/otp"><label>动态口令<input type="text" name="otp" autocomplete="one-time-code"></label><button type="submit">验证</button></form>`));
      }
      if (url.pathname === "/dashboard") {
        return send(200, html("示例工作台 · 概览", "<p>欢迎回来，flow@example.test。待办：3 项。</p><a href='/logout'>退出登录</a>"));
      }

      // 密码 -> 短信验证码页（即使开了代填 TOTP 也绝不能把 TOTP 填进短信框）
      if (url.pathname === "/login-sms" && req.method === "GET") {
        return send(200, html("示例工作台 · 登录", `<form method="post" action="/login-sms"><label>邮箱<input type="email" name="user" autocomplete="username"></label><label>密码<input type="password" name="password" autocomplete="current-password"></label><button type="submit">登录</button></form>`));
      }
      if (url.pathname === "/login-sms" && req.method === "POST") {
        const body = await readFormBody(req);
        flowHits.push({ host, path: url.pathname, method: "POST", body: { user: body.user ?? "" } });
        return send(302, "", { location: "/sms" });
      }
      if (url.pathname === "/sms" && req.method === "GET") {
        return send(200, html("手机短信验证", `<p>我们已向您的手机发送了 6 位短信验证码，请查收短信。</p><form method="post" action="/sms"><label>短信验证码<input type="text" name="otp" autocomplete="one-time-code" inputmode="numeric"></label><button type="submit">验证</button></form>`));
      }
      if (url.pathname === "/sms" && req.method === "POST") {
        flowHits.push({ host, path: url.pathname, method: "POST", body: { unexpected: "sms-submitted" } });
        return send(200, html("手机短信验证", "<p>received</p>"));
      }

      // 错密码 HTTP 401
      if (url.pathname === "/login-wrong" && req.method === "GET") {
        return send(200, html("示例工作台 · 登录", `<form method="post" action="/login-wrong"><label>邮箱<input type="email" name="user" autocomplete="username"></label><label>密码<input type="password" name="password" autocomplete="current-password"></label><button type="submit">登录</button></form>`));
      }
      if (url.pathname === "/login-wrong" && req.method === "POST") {
        flowHits.push({ host, path: url.pathname, method: "POST", body: { hit: "1" } });
        return send(401, html("示例工作台 · 登录", `<div role="alert">用户名或密码错误</div><form method="post" action="/login-wrong"><label>邮箱<input type="email" name="user" autocomplete="username"></label><label>密码<input type="password" name="password" autocomplete="current-password"></label><button type="submit">登录</button></form>`));
      }

      // 提交后跳到空白页
      if (url.pathname === "/login-blank" && req.method === "GET") {
        return send(200, html("示例工作台 · 登录", `<form method="post" action="/login-blank"><label>邮箱<input type="email" name="user" autocomplete="username"></label><label>密码<input type="password" name="password" autocomplete="current-password"></label><button type="submit">登录</button></form>`));
      }
      if (url.pathname === "/login-blank" && req.method === "POST") {
        flowHits.push({ host, path: url.pathname, method: "POST", body: { hit: "1" } });
        return send(302, "", { location: "/blank" });
      }
      if (url.pathname === "/blank") {
        return send(200, "<!doctype html><html><head><meta charset='utf-8'></head><body></body></html>");
      }

      // 死按钮（点提交没有任何页面变化）
      if (url.pathname === "/login-dead" && req.method === "GET") {
        return send(200, html("示例工作台 · 登录", `<form id="dead"><label>邮箱<input type="email" name="user" autocomplete="username"></label><label>密码<input type="password" name="password" autocomplete="current-password"></label><button type="submit">登录</button></form><script>window.__deadClicks=0;document.getElementById("dead").addEventListener("submit",(e)=>{e.preventDefault();window.__deadClicks++;});</script>`));
      }

      // 第三方授权/敏感按钮页
      if (url.pathname === "/login-consent" && req.method === "GET") {
        return send(200, html("第三方应用授权", `<p>外部应用请求访问你的账号，授予以下权限：读取并修改全部数据。</p><form method="post" action="/login-consent"><label>邮箱<input type="email" name="user" autocomplete="username"></label><label>密码<input type="password" name="password" autocomplete="current-password"></label><button type="submit">同意并授权</button></form>`));
      }
      if (url.pathname === "/login-consent" && req.method === "POST") {
        flowHits.push({ host, path: url.pathname, method: "POST", body: { unexpected: "consent-submitted" } });
        return send(200, html("已授权", "<p>granted</p>"));
      }

      // 分步中途跳到异域主机
      if (url.pathname === "/login-redirect-evil" && req.method === "GET") {
        return send(200, html("示例工作台 · 分步登录", `<form method="post" action="/login-redirect-evil"><label>邮箱<input type="email" name="user" autocomplete="username"></label><button type="submit">下一步</button></form>`));
      }
      if (url.pathname === "/login-redirect-evil" && req.method === "POST") {
        flowHits.push({ host, path: url.pathname, method: "POST", body: { step: "1" } });
        return send(302, "", { location: "http://evil-sso.example.test/password" });
      }

      // 慢速两步登录（用于测中途用户接管立即中止）
      if (url.pathname === "/login-slow" && req.method === "GET") {
        return send(200, html("示例工作台 · 慢速登录", `<form method="post" action="/login-slow"><label>邮箱<input type="email" name="user" autocomplete="username"></label><button type="submit">下一步</button></form>`));
      }
      if (url.pathname === "/login-slow" && req.method === "POST") {
        flowHits.push({ host, path: url.pathname, method: "POST", body: { step: "1" } });
        await new Promise((r) => setTimeout(r, 700));
        return send(200, html("示例工作台 · 输入密码", `<form method="post" action="/login-slow-pw"><label>密码<input type="password" name="password" autocomplete="current-password"></label><button type="submit">登录</button></form>`));
      }
      if (url.pathname === "/login-slow-pw" && req.method === "POST") {
        flowHits.push({ host, path: url.pathname, method: "POST", body: { unexpected: "after-takeover" } });
        return send(302, "", { location: "/dashboard" });
      }

      // 用户手动登录页
      if (url.pathname === "/manual" && req.method === "GET") {
        return send(200, html("手动登录页", `<form method="post" action="/manual"><label>邮箱<input type="email" name="user" autocomplete="username"></label><label>密码<input type="password" name="password" autocomplete="current-password"></label><button type="submit">登录</button></form>`));
      }
      if (url.pathname === "/manual" && req.method === "POST") {
        return send(302, "", { location: "/dashboard" });
      }

      return send(404, html("404", "<p>not found</p>"));
    });
    await new Promise<void>((resolve, reject) => flowServer!.once("error", reject).listen(flowPort, "127.0.0.1", resolve));

    proxyServer = createHttpServer((req, res) => {
      const target = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      const targetPort = target.hostname === "passkey.example.org"
        ? fakeSitesPort
        : (target.hostname === "auth-flow.example.test" || target.hostname === "evil-sso.example.test")
          ? flowPort
          : undefined;
      if (!targetPort) { res.writeHead(404); res.end(); return; }
      const upstream = httpRequest({ host: "127.0.0.1", port: targetPort, method: req.method, path: `${target.pathname}${target.search}`, headers: req.headers }, (upRes) => {
        res.writeHead(upRes.statusCode ?? 500, upRes.headers);
        upRes.pipe(res);
      });
      upstream.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
      req.pipe(upstream);
    });
    await new Promise<void>((resolve, reject) => proxyServer!.once("error", reject).listen(0, "127.0.0.1", resolve));
    const proxyPort = (proxyServer.address() as { port: number }).port;

    writeFileSync(vaultPath, JSON.stringify({
      folders: [],
      items: [
        {
          id: "login-flow",
          type: 1,
          name: "示例工作台",
          login: { username: "flow@example.test", password: PASSWORDS.flow, totp: FLOW_TOTP, uris: [{ uri: "https://auth-flow.example.test/" }] },
        },
        {
          id: "login-passkey",
          type: 1,
          name: "Example 钥匙站",
          login: {
            username: "lin@example.com",
            password: PASSWORDS.passkey,
            uris: [{ uri: "https://passkey.example.org/" }],
            fido2Credentials: [{ credentialId: passkey.credentialId, rpId: "passkey.example.org", userHandle: passkey.userHandle, keyValue: passkey.keyValue, counter: passkey.counter, discoverable: true, userName: "lin@example.com" }],
          },
        },
      ],
    }, null, 2));

    chrome = spawn(chromePath!, [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable,HttpsFirstModeV2ForEngagedSites,HttpsFirstModeV2ForTypicallySecureUsers",
      "--unsafely-treat-insecure-origin-as-secure=http://passkey.example.org",
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${profile}`,
      `--proxy-server=http://127.0.0.1:${proxyPort}`,
      "--proxy-bypass-list=<-loopback>",
      "about:blank",
    ], { stdio: "ignore", detached: true });
    for (const start = Date.now(); !(await fetch(`http://127.0.0.1:${cdpPort}/json/version`).then((r) => r.ok, () => false));) {
      if (Date.now() - start > 15_000) throw new Error("Chrome 调试口 15 秒未就绪");
      await new Promise((r) => setTimeout(r, 100));
    }

    const desktopToken = "flow-token";
    desktopd = await startFakeDesktopd({ port: desktopPort, cdp: `http://127.0.0.1:${cdpPort}`, token: desktopToken });
    process.env.HOB_DESKTOP_URL = desktopd.url;
    process.env.HOB_DESKTOP_TOKEN = desktopToken;

    hob = makeHob({}, { memory: "off" });
    hob.runtime.bus.subscribe((ev) => events.push(ev));
    const host = hob.runtime.plugins;
    host.store.addCustom("vault", {
      command: process.execPath,
      args: [join(import.meta.dirname, "fixtures", "credentials-fixture.mjs")],
      env: { HOB_FAKE_VAULT: vaultPath, HOB_FAKE_LOG: logPath, HOB_FAKE_FAIL_FILE: failPath },
    });
    const manifestPath = join(hob.home, "plugins", "vault", "plugin.json");
    writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(readFileSync(manifestPath, "utf8")), displayName: "测试密码库" }, null, 2));
    await host.start();
    host.store.patch("vault", { fillTotp: true, usePasskeys: true });

    harness = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
    page = harness.contexts()[0]!.pages()[0]!;
  }, 60_000);

  afterAll(async () => {
    delete process.env.HOB_DESKTOP_URL;
    delete process.env.HOB_DESKTOP_TOKEN;
    await harness?.close().catch(() => {});
    await hob?.runtime.plugins.close();
    hob?.close();
    await desktopd?.close();
    await fakeSites?.close();
    if (flowServer) {
      flowServer.closeAllConnections();
      await new Promise<void>((resolve) => flowServer!.close(() => resolve()));
    }
    if (proxyServer) {
      proxyServer.closeAllConnections();
      await new Promise<void>((resolve) => proxyServer!.close(() => resolve()));
    }
    if (chrome?.pid) {
      const exited = new Promise((resolve) => chrome!.once("exit", resolve));
      try { process.kill(-chrome.pid, "SIGTERM"); } catch { chrome.kill("SIGTERM"); }
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
    }
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* ignore */ }
  }, 60_000);

  it("密码和验证器分步提交，下一步仍在批准范围内", async () => {
    hob.runtime.plugins.store.patch("vault", { fillTotp: true });
    await goto("http://auth-flow.example.test/login-2fa");
    await login({ site: "auth-flow.example.test" });
    const card = pending().at(-1)!;
    expect(card.login?.fillLogin?.scope).toEqual({ methods: ["password", "totp"], autoSubmit: true });
    expect(card.detail).toContain("只用所选账号填写并提交登录");
    expect(card.login?.fillLogin?.candidates[0]?.capabilities?.fillTotp).toBe(true);

    // 批准执行推进期间不发生任何额外模型调用（只有答复后回送给主助手的那 1 次）
    const beforeCalls = hob.faux.state.callCount;
    const { approval, event } = await approve({ key: "C" });
    expect(hob.faux.state.callCount).toBe(beforeCalls + 1);
    expect(approval.login?.fillLogin?.state).toBe("filled");
    expect(approval.login?.flow).toMatchObject({phase:"submitted",steps:["password"]});
    expect(event).toContain("one-time-code");
    await login({site:"auth-flow.example.test",action:"totp"});
    expect(page.url()).toBe("http://auth-flow.example.test/dashboard");
    expect(await page.locator("body").innerText()).toContain("待办：3 项");

    // 已有授权后再次登录：不出卡、直接连续推进密码 + TOTP
    await goto("http://auth-flow.example.test/login-2fa");
    const countBefore = approvals().length;
    const direct = await login({ site: "auth-flow.example.test" });
    expect(approvals().length).toBe(countBefore);
    expect(direct.text).toContain("已提交password");
    await login({site:"auth-flow.example.test",action:"totp"});
    expect(page.url()).toBe("http://auth-flow.example.test/dashboard");
    rmSync(join(hob.home, "system", "login-auto.json"));
    expectNoSecrets();
  }, 60_000);

  it("未开启代填 TOTP 时在密码提交后停在验证码页，绝不越权代填验证码；遇到短信验证码页同样拒填 TOTP", async () => {
    // 1. 关掉 fillTotp：即使账号存了 totp，审批范围也不含 totp，提交密码后停在 /otp
    hob.runtime.plugins.store.patch("vault", { fillTotp: false });
    await goto("http://auth-flow.example.test/login-2fa");
    // 先清掉短时缓存避免复用上条用例的授权
    const { clearLoginScreenCache } = await import("../src/login.ts");
    clearLoginScreenCache(hob.runtime, "hob");

    await login({ site: "auth-flow.example.test" });
    const card = pending().at(-1)!;
    expect(card.login?.fillLogin?.scope).toEqual({ methods: ["password"], autoSubmit: true });
    const { approval, event } = await approve({ key: "B" });
    expect(approval.login?.flow?.phase).toBe("submitted");
    expect(page.url()).toBe("http://auth-flow.example.test/otp");
    expect(await page.locator('input[name="otp"]').inputValue()).toBe("");
    expect(event).toContain("one-time-code");

    expectNoSecrets();
  }, 60_000);

  it("短信验证页保留本人验证状态，开启验证器代填也不提交短信表单", async () => {
    const { clearLoginScreenCache } = await import("../src/login.ts");
    // 2. 打开 fillTotp，但网站给的是短信验证码页：识别为 sms，绝不填 TOTP
    hob.runtime.plugins.store.patch("vault", { fillTotp: true });
    clearLoginScreenCache(hob.runtime, "hob");
    const smsHitsBefore = flowHits.filter((h) => h.path === "/sms").length;
    await goto("http://auth-flow.example.test/login-sms");
    await login({ site: "auth-flow.example.test" });
    const { approval: smsAppr, event: smsEvent } = await approve({ key: "B" });
    expect(smsAppr.login?.flow?.phase).toBe("submitted");
    expect(page.url()).toBe("http://auth-flow.example.test/sms");
    expect(await page.locator('input[name="otp"]').inputValue()).toBe("");
    expect(flowHits.filter((h) => h.path === "/sms").length).toBe(smsHitsBefore);
    expect(smsEvent).toContain("one-time-code");
    expectNoSecrets();
  }, 60_000);

  it.each(["match", "wrong", "public", "unavailable", "welcome"])("提交后核实原站身份和目标内容，隔离跳转参数 %s", async (kind) => {
    const { clearLoginScreenCache } = await import("../src/login.ts");
    clearLoginScreenCache(hob.runtime, "hob");
    const path = `/check-${kind}`;
    await goto(`http://auth-flow.example.test${path}?state=SIMULATED_INITIAL_VALUE_4128#more-private`);
    await login({ site: "auth-flow.example.test", account: "flow@example.test" });
    const { approval, event } = await approve({ key: "B" });
    expect(flowHits.filter(hit => hit.path === path).map(hit => hit.body.ok)).toEqual(["true"]);
    expect(approval.login?.flow?.phase).not.toBe("completed");
    expect(event).not.toMatch(FORBIDDEN_SUCCESS_RE);
    expect(JSON.stringify([approval, event])).not.toMatch(/SIMULATED_RETURN_VALUE_9912|SIMULATED_INITIAL_VALUE_4128|#more-private|#private|other@example\.test/);
  }, 60_000);

  it("错密码 HTTP 401 拒绝：绝不宣称成功、不重复提交、且即便选了「以后都允许」也不落盘 login-auto.json", async () => {
    const { clearLoginScreenCache } = await import("../src/login.ts");
    clearLoginScreenCache(hob.runtime, "hob");
    const hitsBefore = flowHits.filter((h) => h.path === "/login-wrong").length;
    await goto("http://auth-flow.example.test/login-wrong");
    await login({ site: "auth-flow.example.test" });
    const { approval, event } = await approve({ key: "C" });
    expect(approval.login?.fillLogin?.state).toBe("failed");
    expect(approval.login?.flow).toMatchObject({ phase: "failed", reason: "site_rejected" });
    expect([event, approval.login?.fillLogin?.result ?? ""].join(" ")).not.toMatch(FORBIDDEN_SUCCESS_RE);
    expect(flowHits.filter((h) => h.path === "/login-wrong").length).toBe(hitsBefore + 1);
    expect(readLoginAuto(hob.home)).toEqual([]);
    expectNoSecrets();
  }, 60_000);

  it("敏感授权按钮、分步异域跳转、提交后空白页与死按钮：均安全停下交还助手检查，绝不越权或重复提交", async () => {
    const { clearLoginScreenCache } = await import("../src/login.ts");

    // 1. 第三方授权按钮：不点「同意并授权」
    clearLoginScreenCache(hob.runtime, "hob");
    const consentBefore = flowHits.filter((h) => h.path === "/login-consent").length;
    await goto("http://auth-flow.example.test/login-consent");
    const consent = await login({site:"auth-flow.example.test",action:"inspect"});
    expect(consent.text).toContain("observed");
    expect(pending()).toHaveLength(0);
    expect(flowHits.filter((h) => h.path === "/login-consent").length).toBe(consentBefore);

    // 2. 分步中途跳到未授权异域主机：绝不在 evil-sso.example.test 填密码
    clearLoginScreenCache(hob.runtime, "hob");
    const evilBefore = flowHits.filter((h) => h.host === "evil-sso.example.test").length;
    await goto("http://auth-flow.example.test/login-redirect-evil");
    await login({ site: "auth-flow.example.test" });
    const { approval: evilAppr } = await approve({ key: "B" });
    expect(evilAppr.login?.flow).toMatchObject({ phase: "needs_assistant", reason: "origin_changed" });
    expect(page.url()).toBe("http://evil-sso.example.test/password");
    expect(await page.locator('input[name="password"]').inputValue()).toBe("");
    expect(flowHits.filter((h) => h.host === "evil-sso.example.test").length).toBe(evilBefore);

    // 3. 提交后跳到空白页：判为 page_blank_or_loading，绝不报成功
    clearLoginScreenCache(hob.runtime, "hob");
    await goto("http://auth-flow.example.test/login-blank");
    await login({ site: "auth-flow.example.test" });
    const { approval: blankAppr, event: blankEvent } = await approve({ key: "B" });
    expect(blankAppr.login?.flow?.phase).toBe("submitted");
    expect([blankEvent, blankAppr.login?.fillLogin?.result ?? ""].join(" ")).not.toMatch(FORBIDDEN_SUCCESS_RE);

    // 4. 未写 method 的 SPA 死按钮表单：只允许安全填写（autoSubmit: false），绝不自动提交或触发点击
    clearLoginScreenCache(hob.runtime, "hob");
    await goto("http://auth-flow.example.test/login-dead");
    await login({ site: "auth-flow.example.test" });
    expect(pending().at(-1)?.login?.fillLogin?.scope).toEqual({ methods: ["password", "totp"], autoSubmit: false });
    const { approval: deadAppr } = await approve({ key: "B" });
    expect(deadAppr.login?.flow).toMatchObject({ phase: "needs_assistant", reason: "filled_only" });
    expect(await page.evaluate(() => (window as unknown as { __deadClicks: number }).__deadClicks)).toBe(0);
    expectNoSecrets();
  }, 90_000);

  it("后台任务中的通行密钥被站点 HTTP 401 拒绝：卡面不得宣称已登录，且后到拒绝结果精准回送原任务一次", async () => {
    const { clearLoginScreenCache } = await import("../src/login.ts");
    clearLoginScreenCache(hob.runtime, "hob");
    await goto("http://passkey.example.org/logout");
    const loginUrl = "http://passkey.example.org/login";
    let intercepted = false;
    await page.route(loginUrl, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      intercepted = true;
      return route.fulfill({ status: 401, json: { ok: false, reason: "验证请求已失效" } });
    });
    const relay = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
    const workerSaw: string[] = [];
    try {
      let releaseAfterMount!: () => void;
      const holdWorker = new Promise<void>((resolve) => { releaseAfterMount = resolve; });

      hob.faux.setResponses([
        call("login", { site: "passkey.example.org", reason: "查看钥匙站", action: "passkey" }),
        async () => {
          await holdWorker;
          return text("已触发通行密钥按钮，等待网站响应。");
        },
        (ctx: { messages: Array<{ role?: string; content?: unknown }> }) => {
          const lastUser = [...ctx.messages].reverse().find((m) => m.role === "user");
          const raw = typeof lastUser?.content === "string"
            ? lastUser.content
            : Array.isArray(lastUser?.content)
              ? lastUser.content.map((p: { text?: string }) => p.text ?? "").join("")
              : "";
          workerSaw.push(raw);
          return call("report", { outcome: "stuck", result: "通行密钥被网站拒绝" });
        },
      ]);

      const job = await hob.runtime.jobs.start("hob", { title: "钥匙站任务", instruction: "用通行密钥登录钥匙站" });
      await waitFor(() => hob.runtime.store.job(job.id)?.status === "waiting", 10_000);
      const card = hob.runtime.store.approvals().find((a) => a.jobId === job.id && a.status === "pending")!;
      expect(card.login?.fillLogin?.scope).toEqual({ methods: ["passkey"], autoSubmit: false });

      const res = await answerApproval(hob.runtime, card.id, { key: "B" });
      expect(res.status).toBe(200);
      await waitFor(() => passkeySessions(hob.runtime).length === 1, 5_000);

      // 触发网页上的通行密钥登录按钮，拦截返回 HTTP 401
      await page.click("#signin");
      await page.waitForFunction(() => document.querySelector("#status")?.textContent?.includes("登录失败") === true, undefined, { timeout: 5_000 });
      await waitFor(() => passkeySessions(hob.runtime).length === 0, 10_000);
      expect(intercepted).toBe(true);

      const settledCard = hob.runtime.store.approval(card.id)!;
      const cardResult = settledCard.login?.fillLogin?.result ?? "";
      expect(settledCard.login?.flow).toMatchObject({ phase: "failed", reason: "site_rejected" });
      expect(cardResult).toContain("网站拒绝了验证");
      expect(cardResult).not.toMatch(FORBIDDEN_SUCCESS_RE);

      // 放行任务当前轮次，验证后到的拒绝消息精准回送给原任务一次
      releaseAfterMount();
      await hob.runtime.jobs.waitIdle(10_000);
      expect(hob.runtime.store.job(job.id)?.status).toBe("stuck");
      expect(workerSaw).toHaveLength(1);
      expect(workerSaw[0]).toContain("网站拒绝了本次验证");
      expect(workerSaw[0]).not.toMatch(FORBIDDEN_SUCCESS_RE);
      expectNoSecrets();
    } finally {
      await page.unroute(loginUrl);
      relay.mockRestore();
    }
  }, 60_000);

  it("用户接管云桌面时立即中止自动推进；释放控制权不代答，完成原卡后复查并单次唤醒原任务；停止任务清理残留认证器", async () => {
    const { clearLoginScreenCache } = await import("../src/login.ts");
    clearLoginScreenCache(hob.runtime, "hob");

    // 1. 慢速两步登录中途用户接管 -> 立即中止，绝不填写第二步密码
    const afterTakeoverBefore = flowHits.filter((h) => h.path === "/login-slow-pw").length;
    await goto("http://auth-flow.example.test/login-slow");
    await login({ site: "auth-flow.example.test" });
    const slowCard = pending().at(-1)!;
    const beforeLog = logs.length;
    hob.faux.setResponses([(ctx: { messages: unknown[] }) => { logs.push(JSON.stringify(ctx.messages)); return text("已停下。"); }]);
    const approvePromise = answerApproval(hob.runtime, slowCard.id, { key: "B" });
    // 等第一步提交发出后立即模拟用户接管云桌面
    await waitFor(() => flowHits.some((h) => h.path === "/login-slow"), 5_000);
    hob.runtime.bus.emit({ type: "desktop-control", screen: "hob", taken: true });
    const slowRes = await approvePromise;
    expect(slowRes.status).toBe(200);
    await waitFor(() => logs.length > beforeLog, 10_000);
    await hob.runtime.router.waitIdle("hob");
    expect(hob.runtime.store.approval(slowCard.id)?.login?.flow).toMatchObject({ phase: "cancelled", reason: "user_takeover" });
    expect(flowHits.filter((h) => h.path === "/login-slow-pw").length).toBe(afterTakeoverBefore);
    hob.runtime.bus.emit({ type: "desktop-control", screen: "hob", taken: false });

    // 2. 后台任务出自己登录卡：用户手动登完并交还控制权 -> 自动复查页面已到 /dashboard，收卡并唤醒任务一次，重复点「已登录」返回 409 不再唤醒
    await goto("http://auth-flow.example.test/manual");
    const relay = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
    let workerWakeCount = 0;
    try {
      hob.faux.setResponses([
        call("login", { site: "http://auth-flow.example.test/manual", reason: "手动登录", action: "self" }),
        () => {
          workerWakeCount += 1;
          return call("report", { outcome: "done", result: "已恢复继续" });
        },
      ]);
      const job = await hob.runtime.jobs.start("hob", { title: "手动交还任务", instruction: "请用户手动登录" });
      await waitFor(() => hob.runtime.store.job(job.id)?.status === "waiting", 10_000);
      const selfCard = hob.runtime.store.approvals().find((a) => a.jobId === job.id && a.status === "pending")!;

      // 用户先接管、用已有密码手动填表并提交跳转到 /dashboard（不触发抓密保存确认），然后交还控制权
      hob.runtime.bus.emit({ type: "desktop-control", screen: "hob", taken: true });
      await page.locator('input[name="user"]').fill("flow@example.test");
      await page.locator('input[name="password"]').fill(PASSWORDS.flow);
      await Promise.all([page.waitForURL("http://auth-flow.example.test/dashboard"), page.locator('button[type="submit"]').click()]);
      hob.runtime.bus.emit({ type: "desktop-control", screen: "hob", taken: false });
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(workerWakeCount).toBe(0);
      expect(hob.runtime.store.approval(selfCard.id)?.status).toBe("pending");
      expect((await answerApproval(hob.runtime, selfCard.id, { key: "A" })).status).toBe(200);
      await waitFor(() => hob.runtime.store.job(job.id)?.status === "done", 10_000);
      await hob.runtime.jobs.waitIdle(10_000);
      expect(hob.runtime.store.job(job.id)?.status).toBe("done");
      expect(workerWakeCount).toBe(1);
      // Manual sign-in supplied no expected username. The original task must verify the account.
      expect(hob.runtime.store.approval(selfCard.id)).toMatchObject({ status: "answered", login: { flow: { phase: "needs_assistant", reason: "user_reported_done" } } });

      // 再重复点卡片「已登录」返回 409，绝不二次唤醒
      const dup = await answerApproval(hob.runtime, selfCard.id, { key: "A" });
      expect(dup.status).toBe(409);
      expect(workerWakeCount).toBe(1);

      // 3. 停止任务时清理已挂载的通行密钥会话，不触发超时唤醒
      clearLoginScreenCache(hob.runtime, "hob");
      await goto("http://passkey.example.org/logout");
      let holdSecond!: () => void;
      const waitHold = new Promise<void>((resolve) => { holdSecond = resolve; });
      hob.faux.setResponses([
        call("login", { site: "passkey.example.org", reason: "停任务清理测试", action: "passkey" }),
        async () => { await waitHold; return text("挂好了"); },
      ]);
      const stopJob = await hob.runtime.jobs.start("hob", { title: "待停止任务", instruction: "登录钥匙站" });
      await waitFor(() => hob.runtime.store.job(stopJob.id)?.status === "waiting", 10_000);
      const stopCard = hob.runtime.store.approvals().find((a) => a.jobId === stopJob.id && a.status === "pending")!;
      await answerApproval(hob.runtime, stopCard.id, { key: "B" });
      await waitFor(() => passkeySessions(hob.runtime).length === 1, 5_000);
      await hob.runtime.jobs.stop(stopJob.id, "用户取消任务");
      holdSecond();
      await waitFor(() => passkeySessions(hob.runtime).length === 0, 5_000);
      expect(hob.runtime.store.job(stopJob.id)?.status).toBe("stopped");
      expectNoSecrets();
    } finally {
      relay.mockRestore();
    }
  }, 90_000);
});
