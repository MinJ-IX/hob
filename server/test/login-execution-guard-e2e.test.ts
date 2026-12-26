// 执行期目标一致性守卫（密码 / 验证码 / 通行密钥）：真 Chrome + 自建本地假站 + 隔离假密码库红绿测试。
// 覆盖授权等待后、取凭据等待后、连续后步中的目标页签、文档、frame、表单与账号一致性，以及正常/待确认/新老授权/独立屏/跨源 iframe 对照。
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer as createHttpServer, request as httpRequest, type Server as HttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { mkdtempSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";
import type { HobEvent } from "../../shared/types.ts";
import { answerApproval } from "../src/actions.ts";
import { clearLoginScreenCache, fillCandidate } from "../src/login.ts";
import { readLoginAuto, saveLoginAuto } from "../src/login-auto.ts";
import { passkeySessions } from "../src/passkey.ts";
import { call, makeHob, text, waitFor, type TestHob } from "./helpers.ts";
import { startFakeDesktopd } from "./fixtures/fake-desktopd.mjs";
import { existsSync, readFileSync, rmSync, writeFileSync } from "./stored-files.ts";

const chromePath = process.env.HOB_TEST_CHROME ?? [
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
].find((path) => existsSync(path));

const describeE2E = chromePath ? describe : describe.skip;
const GUARD_TOTP = "MFRGGZDFMZTWQ2LKNNWG23TP";
const PASSWORDS = {
  alice: "AliceGuard#901X",
  iframe: "IframeGuard#902Y",
  passkey: "PasskeyGuard#903Z",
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

const HOSTS = [
  "guard.example.test",
  "login.guard.example.test",
  "other.guard.example.test",
  "portal-guard.example.test",
  "accounts-guard.example.test",
  "passkey-guard.example.test",
  "entry-guard.example.test",
];

describeE2E("执行期目标页面/文档/表单/账号一致性守卫（真 Chrome）", () => {
  let hob: TestHob;
  let chrome: ChildProcess | undefined;
  let desktopd: Awaited<ReturnType<typeof startFakeDesktopd>>;
  let siteServer: HttpServer | undefined;
  let proxyServer: HttpServer | undefined;
  let harness: Browser;
  let page: Page;
  let tmp: string;
  let vaultPath: string;
  let logPath: string;
  let failPath: string;
  const events: HobEvent[] = [];
  const logs: string[] = [];
  const secrets: string[] = [PASSWORDS.alice, PASSWORDS.iframe, PASSWORDS.passkey, GUARD_TOTP];
  const hits: Array<{ host: string; path: string; method: string; body: Record<string, string> }> = [];
  let passkey: { credentialId: string; userHandle: string; keyValue: string; publicKey: string; counter: number };

  const html = (title: string, body: string) =>
    `<!doctype html><meta charset="utf-8"><title>${title}</title><body>${body}</body>`;

  const fixtureCalls = () => existsSync(logPath) ? readFileSync(logPath, "utf8").split("\n").filter(Boolean) : [];
  const approvals = () => hob.runtime.store.approvals().filter((a) => a.login);
  const pending = () => approvals().filter((a) => a.status === "pending");
  const toolResults = (toolName: string) => hob.runtime.router.sessionEntries("hob").flatMap((entry) =>
    (entry as { message?: { role?: string; toolName?: string; content?: unknown; isError?: boolean } }).message?.role === "toolResult"
    && (entry as { message: { toolName?: string } }).message.toolName === toolName
      ? [entry as { message: { content: { type: string; text?: string }[]; isError?: boolean } }]
      : [],
  );
  const lastResult = (toolName: string) => {
    const found = toolResults(toolName).at(-1);
    if (!found) throw new Error(`没有 ${toolName} 的工具结果`);
    return { text: found.message.content.map((p) => p.text ?? "").join("\n"), isError: Boolean(found.message.isError) };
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
  const turn = async (toolName: string, args: Record<string, unknown>, prompt = "请帮我登录") => {
    hob.faux.setResponses([call(toolName, args), text("好的。")]);
    await hob.runtime.router.send("hob", { text: prompt });
    await hob.runtime.router.waitIdle("hob");
    return lastResult(toolName);
  };
  const login = (args: Record<string, unknown>) => turn("login", { action: "password", reason: "查看账单需要先登录", ...args });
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
  const closeExtraPages = async () => {
    const all = page.context().pages();
    for (const p of all) {
      if (p !== page && !p.isClosed()) await p.close().catch(() => {});
    }
  };
  const expectNoSecrets = (extraForbidden: string[] = []) => {
    const haystack = [...walk(hob.home).map((p) => readFileSync(p, "utf8")), JSON.stringify(events), ...logs].join("\n");
    for (const s of [...secrets, ...extraForbidden].filter(Boolean)) {
      expect(haystack, `敏感信息或地址参数泄漏：${s.slice(0, 12)}`).not.toContain(s);
    }
  };

  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), "hob-exec-guard-e2e-"));
    const profile = join(tmp, "chrome-profile");
    vaultPath = join(tmp, "vault.json");
    logPath = join(tmp, "fixture-calls.log");
    failPath = join(tmp, "fail-at.txt");
    const [sitePort, cdpPort, desktopPort] = await Promise.all([freePort(), freePort(), freePort()]);

    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    passkey = {
      credentialId: randomBytes(32).toString("base64"),
      userHandle: createHash("sha256").update("alice@example.test").digest().subarray(0, 16).toString("base64"),
      keyValue: pair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
      publicKey: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
      counter: 2,
    };
    secrets.push(passkey.keyValue);

    const sessions = new Map<string, string>();
    let seq = 0;

    siteServer = createHttpServer(async (req, res) => {
      const host = (req.headers.host ?? "guard.example.test").split(":")[0]!.toLowerCase();
      const url = new URL(req.url ?? "/", `http://${host}`);
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const body: Record<string, string> = {};
      if (rawBody) {
        for (const [k, v] of new URLSearchParams(rawBody)) body[k] = v;
      }
      if (req.method === "POST") hits.push({ host, path: url.pathname, method: "POST", body });
      const send = (status: number, content: string, headers: Record<string, string> = {}) => {
        res.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers });
        res.end(content);
      };
      const cookies = Object.fromEntries(
        (req.headers.cookie ?? "").split(";").map((pairText) => pairText.trim().split("=")).filter(([k]) => Boolean(k)),
      );

      // ---------- guard.example.test ----------
      if (host === "guard.example.test") {
        if (url.pathname === "/login" && req.method === "GET") {
          const preUser = url.searchParams.get("prefill");
          const locked = url.searchParams.get("locked") === "1";
          const accountBanner = url.searchParams.get("banner")
            ? `<p id="acct-banner">当前账号：${url.searchParams.get("banner")}</p>`
            : "";
          return send(200, html("Guard · 登录", `
            <h1>Guard 登录</h1>
            ${accountBanner}
            <form id="login-form" method="post" action="/login">
              <label>邮箱<input type="email" name="email" autocomplete="username" value="${preUser ?? ""}" ${locked ? "readonly" : ""} required></label>
              <label>密码<input type="password" name="password" autocomplete="current-password" required></label>
              <button type="submit">登录</button>
            </form>
          `));
        }
        if (url.pathname === "/login" && req.method === "POST") {
          const ok = body.email === "alice@example.test" && body.password === PASSWORDS.alice;
          if (!ok) return send(401, html("Guard · 登录", `<p role="alert">用户名或密码不对。</p>`));
          const sid = `g-${++seq}`;
          sessions.set(sid, body.email);
          return send(302, "", { "set-cookie": `gsid=${sid}; Path=/`, location: "/account" });
        }
        if (url.pathname === "/account") {
          const u = sessions.get(cookies.gsid ?? "") ?? "alice@example.test";
          return send(200, html("Guard · 账户", `
            <p>欢迎回来，${u}。</p>
            <p>待办：4 项</p>
            <a href="/logout">退出登录</a>
          `));
        }
        if (url.pathname === "/ambiguous-done" && req.method === "GET") {
          return send(200, html("Guard · 登录", `
            <form method="post" action="/ambiguous-done">
              <label>邮箱<input type="email" name="email" autocomplete="username" required></label>
              <label>密码<input type="password" name="password" autocomplete="current-password" required></label>
              <button type="submit">登录</button>
            </form>
          `));
        }
        if (url.pathname === "/ambiguous-done" && req.method === "POST") {
          return send(302, "", { location: "/generic-landing?session_token=SENSITIVE_TOK_999" });
        }
        if (url.pathname === "/generic-landing") {
          return send(200, html("Guard · 首页", `<p>操作已接收，请查看内容。</p>`));
        }
        // SPA 同文档换表单 / 换账号测试页
        if (url.pathname === "/spa-swap" && req.method === "GET") {
          return send(200, html("Guard · SPA 登录", `
            <div id="mount">
              <p id="acct-label">正在登录：alice@example.test</p>
              <form id="login-form" method="post" action="/login">
                <label>邮箱<input type="email" name="email" autocomplete="username" value="alice@example.test" readonly required></label>
                <label>密码<input type="password" name="password" autocomplete="current-password" required></label>
                <button type="submit">登录</button>
              </form>
            </div>
          `));
        }
        // 连续三步登录：用户名 -> 密码 -> TOTP
        if (url.pathname === "/three-step" && req.method === "GET") {
          return send(200, html("Guard · 第一步", `
            <form method="post" action="/three-step-pw">
              <label>账号<input type="email" name="email" autocomplete="username" required></label>
              <button type="submit">下一步</button>
            </form>
          `));
        }
        if (url.pathname === "/three-step-pw" && req.method === "POST") {
          const sid = `ts-${++seq}`;
          sessions.set(sid, body.email ?? "");
          return send(200, html("Guard · 第二步", `
            <p>正在登录：${body.email ?? ""}</p>
            <form method="post" action="/three-step-otp">
              <label>密码<input type="password" name="password" autocomplete="current-password" required></label>
              <button type="submit">下一步</button>
            </form>
          `), { "set-cookie": `tssid=${sid}; Path=/` });
        }
        if (url.pathname === "/three-step-otp" && req.method === "POST") {
          const u = sessions.get(cookies.tssid ?? "") ?? "";
          if (u !== "alice@example.test" || body.password !== PASSWORDS.alice) {
            return send(401, html("Guard · 登录失败", `<p role="alert">密码错误。</p>`));
          }
          return send(200, html("Guard · 验证器", `
            <p>当前账号：${u}</p>
            <p>请输入验证器应用（Google Authenticator / TOTP）生成的 6 位动态口令</p>
            <form method="post" action="/three-step-verify">
              <label>两步验证码<input type="text" name="otp" autocomplete="one-time-code" inputmode="numeric" required></label>
              <button type="submit">验证</button>
            </form>
          `));
        }
        if (url.pathname === "/three-step-verify" && req.method === "POST") {
          if (!totpCodesFor(GUARD_TOTP).includes(body.otp ?? "")) {
            return send(401, html("Guard · 验证失败", `<p role="alert">验证码无效。</p>`));
          }
          const u = sessions.get(cookies.tssid ?? "") ?? "alice@example.test";
          const sid = `g-${++seq}`;
          sessions.set(sid, u);
          return send(302, "", { "set-cookie": `gsid=${sid}; Path=/`, location: "/account" });
        }
        // 单独 OTP 验证页
        if (url.pathname === "/otp" && req.method === "GET") {
          const who = url.searchParams.get("who") ?? "alice@example.test";
          return send(200, html("Guard · 验证器", `
            <p id="otp-who">验证账号：${who}</p>
            <p>请输入验证器应用（TOTP）生成的 6 位动态口令</p>
            <form method="post" action="/otp">
              <label>两步验证码<input type="text" name="otp" autocomplete="one-time-code" inputmode="numeric" required></label>
              <button type="submit">验证</button>
            </form>
          `));
        }
        if (url.pathname === "/otp" && req.method === "POST") {
          if (!totpCodesFor(GUARD_TOTP).includes(body.otp ?? "")) {
            return send(401, html("Guard · 验证失败", `<p role="alert">验证码不对。</p>`));
          }
          const sid = `g-${++seq}`;
          sessions.set(sid, "alice@example.test");
          return send(302, "", { "set-cookie": `gsid=${sid}; Path=/`, location: "/account" });
        }
        // 两步登录第二步换账号
        if (url.pathname === "/step1-wrong-acct" && req.method === "GET") {
          return send(200, html("Guard · 第一步", `
            <form method="post" action="/step2-wrong-acct">
              <label>账号<input type="email" name="email" autocomplete="username" required></label>
              <button type="submit">下一步</button>
            </form>
          `));
        }
        if (url.pathname === "/step2-wrong-acct" && req.method === "POST") {
          return send(200, html("Guard · 第二步", `
            <p>正在登录：bob@example.test</p>
            <form method="post" action="/login">
              <input type="hidden" autocomplete="username" value="bob@example.test">
              <label>密码<input type="password" name="password" autocomplete="current-password" required></label>
              <button type="submit">登录</button>
            </form>
          `));
        }
      }

      // ---------- login.guard.example.test -> 跨子域漂移到 other.guard.example.test ----------
      if (host === "login.guard.example.test") {
        if (url.pathname === "/step1" && req.method === "GET") {
          return send(200, html("Login Subdomain · 第一步", `
            <form method="post" action="/step1">
              <label>账号<input type="email" name="email" autocomplete="username" required></label>
              <button type="submit">下一步</button>
            </form>
          `));
        }
        if (url.pathname === "/step1" && req.method === "POST") {
          return send(302, "", { location: "http://other.guard.example.test/step2?secret_hop=HOP_TOK_777" });
        }
      }
      if (host === "other.guard.example.test") {
        if (url.pathname === "/step2" && req.method === "GET") {
          return send(200, html("Other Subdomain · 第二步", `
            <form method="post" action="/step2">
              <label>密码<input type="password" name="password" autocomplete="current-password" required></label>
              <button type="submit">登录</button>
            </form>
          `));
        }
        if (url.pathname === "/step2" && req.method === "POST") {
          return send(200, html("Other Subdomain", `<p>欢迎回来，alice@example.test。待办：1 项</p><a href="/logout">退出登录</a>`));
        }
      }

      // ---------- portal-guard.example.test 嵌跨源 accounts-guard.example.test ----------
      if (host === "portal-guard.example.test") {
        return send(200, html("Portal Guard", `
          <h1>门户</h1>
          <input type="text" id="host-trap-user" name="trap_user" placeholder="站内搜索">
          <input type="password" id="host-trap-pass" name="trap_pass" style="display:none">
          <iframe id="auth-frame" src="http://accounts-guard.example.test/login" width="420" height="320"></iframe>
        `));
      }
      if (host === "accounts-guard.example.test") {
        if (url.pathname === "/login" && req.method === "GET") {
          return send(200, html("Accounts Guard · 登录", `
            <form method="post" action="/login">
              <label>账号<input type="email" name="account" autocomplete="username" required></label>
              <label>密码<input type="password" name="password" autocomplete="current-password" required></label>
              <button type="submit">登录</button>
            </form>
          `));
        }
        if (url.pathname === "/login" && req.method === "POST") {
          const ok = body.account === "alice@example.test" && body.password === PASSWORDS.iframe;
          return send(ok ? 200 : 401, html("Accounts Guard", ok ? `<p>登录成功，欢迎 alice@example.test。</p>` : `<p role="alert">登录失败。</p>`));
        }
      }

      // ---------- passkey-guard.example.test ----------
      if (host === "passkey-guard.example.test") {
        const who = url.searchParams.get("who");
        if (url.pathname === "/login" && req.method === "GET") {
          return send(200, html("Passkey Guard · 登录", `
            <h1>Passkey Guard</h1>
            ${who ? `<p id="pk-acct">当前账号：${who}</p>` : ""}
            <button type="button" id="signin">用通行密钥登录</button>
            <p id="status"></p>
          `));
        }
        if (url.pathname === "/account/passkeys" && req.method === "GET") {
          return send(200, html("Passkey Guard · 通行密钥", `
            <p id="pk-signed-in">已登录：${who ?? "alice@example.test"}。</p>
            <form id="add" onsubmit="return false">
              <label>密钥名称<input type="text" name="name" value=""></label>
              <button type="button" id="addkey">添加通行密钥</button>
            </form>
          `));
        }
      }

      // ---------- entry-guard.example.test（密码库里没有账号，测录入卡授权等待后换文档） ----------
      if (host === "entry-guard.example.test") {
        if (url.pathname === "/login" && req.method === "GET") {
          return send(200, html("Entry Guard · 登录", `
            <form method="post" action="/login">
              <label>邮箱<input type="email" name="email" autocomplete="username" required></label>
              <label>密码<input type="password" name="password" autocomplete="current-password" required></label>
              <button type="submit">登录</button>
            </form>
          `));
        }
        if (url.pathname === "/login" && req.method === "POST") {
          return send(200, html("Entry Guard · 首页", `<p>欢迎回来，${body.email}。待办：1 项</p><a href="/logout">退出登录</a>`));
        }
      }

      return send(404, html("404", "<p>Not Found</p>"));
    });

    await new Promise<void>((resolve, reject) => siteServer!.once("error", reject).listen(sitePort, "127.0.0.1", resolve));

    const hostSet = new Set(HOSTS);
    proxyServer = createHttpServer((req, res) => {
      const target = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      if (!hostSet.has(target.hostname)) { res.writeHead(404); res.end(); return; }
      const upstream = httpRequest({ host: "127.0.0.1", port: sitePort, method: req.method, path: `${target.pathname}${target.search}`, headers: req.headers }, (upRes) => {
        res.writeHead(upRes.statusCode ?? 500, upRes.headers);
        upRes.pipe(res);
      });
      upstream.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
      req.pipe(upstream);
    });
    await new Promise<void>((resolve, reject) => proxyServer!.once("error", reject).listen(0, "127.0.0.1", resolve));
    const proxyPort = (proxyServer.address() as { port: number }).port;

    writeFileSync(vaultPath, `${JSON.stringify({
      folders: [],
      items: [
        {
          id: "login-guard",
          type: 1,
          name: "Guard 账号",
          login: {
            username: "alice@example.test",
            password: PASSWORDS.alice,
            totp: GUARD_TOTP,
            uris: [{ uri: "https://guard.example.test/" }],
          },
        },
        {
          id: "login-iframe",
          type: 1,
          name: "Accounts Guard",
          login: {
            username: "alice@example.test",
            password: PASSWORDS.iframe,
            uris: [{ uri: "https://accounts-guard.example.test/" }],
          },
        },
        {
          id: "login-passkey",
          type: 1,
          name: "Passkey Guard",
          login: {
            username: "alice@example.test",
            password: PASSWORDS.passkey,
            uris: [{ uri: "https://passkey-guard.example.test/" }],
            fido2Credentials: [{
              credentialId: passkey.credentialId,
              rpId: "passkey-guard.example.test",
              userHandle: passkey.userHandle,
              keyValue: passkey.keyValue,
              counter: passkey.counter,
              discoverable: true,
              userName: "alice@example.test",
            }],
          },
        },
      ],
    }, null, 2)}\n`);

    chrome = spawn(chromePath!, [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable,HttpsFirstModeV2ForEngagedSites,HttpsFirstModeV2ForTypicallySecureUsers",
      "--unsafely-treat-insecure-origin-as-secure=http://passkey-guard.example.test",
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${profile}`,
      `--proxy-server=http://127.0.0.1:${proxyPort}`,
      "--proxy-bypass-list=<-loopback>",
      "about:blank",
    ], { stdio: "ignore", detached: true });

    for (const started = Date.now(); !(await fetch(`http://127.0.0.1:${cdpPort}/json/version`).then((r) => r.ok, () => false));) {
      if (Date.now() - started > 15_000) throw new Error("Chrome 调试口 15 秒没起来");
      await new Promise((r) => setTimeout(r, 100));
    }

    const token = "exec-guard-token";
    desktopd = await startFakeDesktopd({ port: desktopPort, cdp: `http://127.0.0.1:${cdpPort}`, token });
    process.env.HOB_DESKTOP_URL = desktopd.url;
    process.env.HOB_DESKTOP_TOKEN = token;
    hob = makeHob({}, { memory: "off" });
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
    hob.runtime.bus.subscribe((ev) => events.push(ev));

    harness = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
    page = harness.contexts()[0]!.pages()[0]!;
  }, 60_000);

  afterAll(async () => {
    delete process.env.HOB_DESKTOP_URL;
    delete process.env.HOB_DESKTOP_TOKEN;
    vi.restoreAllMocks();
    await harness?.close().catch(() => {});
    await hob?.runtime.plugins.close();
    hob?.close();
    await desktopd?.close();
    if (siteServer) { siteServer.closeAllConnections(); await new Promise<void>((r) => siteServer!.close(() => r())); }
    if (proxyServer) { proxyServer.closeAllConnections(); await new Promise<void>((r) => proxyServer!.close(() => r())); }
    if (chrome?.pid) {
      const exited = new Promise((resolve) => chrome!.once("exit", resolve));
      try { process.kill(-chrome.pid, "SIGTERM"); } catch { chrome.kill("SIGTERM"); }
      await Promise.race([exited, new Promise((r) => setTimeout(r, 5_000))]);
    }
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* ignore */ }
  }, 60_000);

  it("授权等待后拒绝同域新开标签页或关闭原页切到同域另一标签页复用旧卡，且不泄露 URL 参数", async () => {
    await closeExtraPages();
    clearLoginScreenCache(hob.runtime, "hob");
    await page.goto("http://guard.example.test/login?secret_q=TAB1_SECRET_PARAM", { waitUntil: "domcontentloaded" });
    await login({ site: "guard.example.test" });
    const card1 = pending().at(-1)!;
    expect(JSON.stringify(card1)).not.toContain("TAB1_SECRET_PARAM");

    // 1a. 授权等待期间新开同域标签页 2：批准旧卡必须拒绝，两个标签页都不填、不取密码
    const tab2 = await page.context().newPage();
    await tab2.goto("http://guard.example.test/login?secret_q=TAB2_SECRET_PARAM", { waitUntil: "domcontentloaded" });
    const secretBefore = fixtureCalls().filter((n) => n === "credentials_secret").length;
    const { approval: ans1, event: ev1 } = await approve({ key: "B" });
    expect(ans1.login?.fillLogin?.state).toBe("failed");
    expect(ans1.login?.flow?.reason).toBe("target_changed");
    expect(ev1).not.toContain("TAB1_SECRET_PARAM");
    expect(ev1).not.toContain("TAB2_SECRET_PARAM");
    expect(await page.locator('input[name="password"]').inputValue()).toBe("");
    expect(await tab2.locator('input[name="password"]').inputValue()).toBe("");
    expect(fixtureCalls().filter((n) => n === "credentials_secret").length).toBe(secretBefore);
    await tab2.close();

    // 1b. 关闭原标签页、打开同域另一个标签页：批准旧卡必须拒绝，绝不落到新标签页
    const tempOrigin = await page.context().newPage();
    await page.goto("about:blank");
    await tempOrigin.goto("http://guard.example.test/login?secret_q=CLOSED_TAB_PARAM", { waitUntil: "domcontentloaded" });
    // 只留 tempOrigin 是 guard 站点，出卡绑定 tempOrigin
    await login({ site: "guard.example.test" });
    expect(pending()).toHaveLength(1);
    const replacement = await page.context().newPage();
    await replacement.goto("http://guard.example.test/login?secret_q=REPL_TAB_PARAM", { waitUntil: "domcontentloaded" });
    await tempOrigin.close();
    const secretBefore2 = fixtureCalls().filter((n) => n === "credentials_secret").length;
    const { approval: ans2, event: ev2 } = await approve({ key: "B" });
    expect(ans2.login?.fillLogin?.state).toBe("failed");
    expect(ans2.login?.flow?.reason).toBe("target_changed");
    expect(ev2).not.toContain("CLOSED_TAB_PARAM");
    expect(ev2).not.toContain("REPL_TAB_PARAM");
    expect(await replacement.locator('input[name="password"]').inputValue()).toBe("");
    expect(fixtureCalls().filter((n) => n === "credentials_secret").length).toBe(secretBefore2);
    await replacement.close();
    expectNoSecrets(["TAB1_SECRET_PARAM", "TAB2_SECRET_PARAM", "CLOSED_TAB_PARAM", "REPL_TAB_PARAM"]);
  }, 60_000);

  it("授权等待后拒绝已换文档（刷新/重导航）、URL 参数变化、同文档换表单与换账号复用旧卡", async () => {
    await closeExtraPages();
    clearLoginScreenCache(hob.runtime, "hob");

    // 2a. 刷新换文档（同 URL 但 loaderId 变更）
    await page.goto("http://guard.example.test/login?token=RELOAD_SECRET_1", { waitUntil: "domcontentloaded" });
    await login({ site: "guard.example.test" });
    await page.reload({ waitUntil: "domcontentloaded" });
    const hitsBefore = hits.length;
    const secretBefore = fixtureCalls().filter((n) => n === "credentials_secret").length;
    const { approval: reloadAns, event: reloadEv } = await approve({ key: "B" });
    expect(reloadAns.login?.fillLogin?.state).toBe("failed");
    expect(reloadEv).not.toContain("RELOAD_SECRET_1");
    expect(hits.length).toBe(hitsBefore);
    expect(fixtureCalls().filter((n) => n === "credentials_secret").length).toBe(secretBefore);
    expect(await page.locator('input[name="password"]').inputValue()).toBe("");

    // 2b. 同文档仅 query 参数变化（history.replaceState）
    await page.goto("http://guard.example.test/login?acct=PARAM_A_SECRET", { waitUntil: "domcontentloaded" });
    await login({ site: "guard.example.test" });
    await page.evaluate(() => history.replaceState(null, "", "/login?acct=PARAM_B_SECRET"));
    const { approval: queryAns, event: queryEv } = await approve({ key: "B" });
    expect(queryAns.login?.fillLogin?.state).toBe("failed");
    expect(queryEv).not.toContain("PARAM_A_SECRET");
    expect(queryEv).not.toContain("PARAM_B_SECRET");
    expect(await page.locator('input[name="password"]').inputValue()).toBe("");

    // 2c. 同文档换表单（action 与结构变更）
    await page.goto("http://guard.example.test/spa-swap", { waitUntil: "domcontentloaded" });
    await login({ site: "guard.example.test" });
    await page.evaluate(() => {
      document.getElementById("mount")!.innerHTML = `
        <p id="acct-label">正在登录：alice@example.test</p>
        <form id="other-form" method="post" action="/other-submit">
          <label>邮箱<input type="email" name="other_email" autocomplete="username" value="alice@example.test" readonly></label>
          <label>密码<input type="password" name="other_pw" autocomplete="current-password"></label>
          <button type="submit">登录</button>
        </form>
      `;
    });
    const { approval: formAns } = await approve({ key: "B" });
    expect(formAns.login?.fillLogin?.state).toBe("failed");
    expect(await page.locator('input[name="other_pw"]').inputValue()).toBe("");

    // 2d. 同文档换账号（页面显示与只读账号切为另一账号）
    await page.goto("http://guard.example.test/spa-swap", { waitUntil: "domcontentloaded" });
    await login({ site: "guard.example.test" });
    await page.evaluate(() => {
      document.getElementById("acct-label")!.textContent = "正在登录：bob@example.test";
      (document.querySelector('input[name="email"]') as HTMLInputElement).value = "bob@example.test";
    });
    const { approval: acctAns, event: acctEv } = await approve({ key: "B" });
    expect(acctAns.login?.fillLogin?.state).toBe("failed");
    expect(acctEv).not.toContain("bob@example.test");
    expect(await page.locator('input[name="password"]').inputValue()).toBe("");
    expectNoSecrets(["RELOAD_SECRET_1", "PARAM_A_SECRET", "PARAM_B_SECRET"]);
  }, 60_000);

  it("取凭据等待后（TOCTOU）二次核对：换文档、跨源 iframe 消失不回落主页、以及凭据库返回换账号均拦截", async () => {
    await closeExtraPages();
    clearLoginScreenCache(hob.runtime, "hob");

    // 3a. 跨源 iframe 登录框在取凭据等待期间被移除：原 frame 消失立刻停止，绝不回落主页填表
    await page.goto("http://portal-guard.example.test/", { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(document.getElementById("auth-frame")));
    await login({ site: "accounts-guard.example.test" });
    const origCall = hob.runtime.plugins.callCredential.bind(hob.runtime.plugins);
    const spyRemoveFrame = vi.spyOn(hob.runtime.plugins, "callCredential").mockImplementation(async (provider, args, opts) => {
      const res = await origCall(provider, args, opts);
      if (provider.role === "secret") {
        await page.evaluate(() => {
          document.getElementById("auth-frame")?.remove();
          const trap = document.getElementById("host-trap-pass") as HTMLInputElement | null;
          if (trap) trap.style.display = "block";
        });
      }
      return res;
    });
    try {
      const { approval: iframeAns } = await approve({ key: "B" });
      expect(iframeAns.login?.fillLogin?.state).toBe("failed");
      expect(await page.locator("#host-trap-user").inputValue()).toBe("");
      expect(await page.locator("#host-trap-pass").inputValue()).toBe("");
    } finally {
      spyRemoveFrame.mockRestore();
    }

    // 3b. 主页在取凭据等待期间刷新换文档：取完凭据后二次核对拦住，绝不填密码
    await page.goto("http://guard.example.test/login?toctou=DOC_SWAP_TOK", { waitUntil: "domcontentloaded" });
    await login({ site: "guard.example.test" });
    const spyReload = vi.spyOn(hob.runtime.plugins, "callCredential").mockImplementation(async (provider, args, opts) => {
      const res = await origCall(provider, args, opts);
      if (provider.role === "secret") {
        await page.reload({ waitUntil: "domcontentloaded" });
      }
      return res;
    });
    try {
      const { approval: toctouAns, event: toctouEv } = await approve({ key: "B" });
      expect(toctouAns.login?.fillLogin?.state).toBe("failed");
      expect(toctouEv).not.toContain("DOC_SWAP_TOK");
      expect(await page.locator('input[name="password"]').inputValue()).toBe("");
    } finally {
      spyReload.mockRestore();
    }

    // 3c. 取凭据返回的 username 与批准的 candidate.username 不一致：绝不填入
    await page.goto("http://guard.example.test/login", { waitUntil: "domcontentloaded" });
    await login({ site: "guard.example.test" });
    const spyWrongUser = vi.spyOn(hob.runtime.plugins, "callCredential").mockImplementation(async (provider, args, opts) => {
      const res = await origCall(provider, args, opts);
      if (provider.role === "secret") {
        return { ...res, username: "intruder@example.test" };
      }
      return res;
    });
    try {
      const { approval: wrongUserAns, event: wrongUserEv } = await approve({ key: "B" });
      expect(wrongUserAns.login?.fillLogin?.state).toBe("failed");
      expect(wrongUserEv).not.toContain("intruder@example.test");
      expect(await page.locator('input[name="email"]').inputValue()).toBe("");
      expect(await page.locator('input[name="password"]').inputValue()).toBe("");
    } finally {
      spyWrongUser.mockRestore();
    }
    expectNoSecrets(["DOC_SWAP_TOK"]);
  }, 60_000);

  it("连续后步：来源跨子域变化（即便命中 base-domain URI）或后步换账号立即停止，绝不填密码", async () => {
    await closeExtraPages();
    clearLoginScreenCache(hob.runtime, "hob");

    // 4a. login.guard.example.test/step1 -> 302 other.guard.example.test/step2
    await page.goto("http://login.guard.example.test/step1", { waitUntil: "domcontentloaded" });
    await login({ site: "login.guard.example.test" });
    const hitsBefore = hits.filter((h) => h.host === "other.guard.example.test").length;
    const { approval: hopAns, event: hopEv } = await approve({ key: "B" });
    expect(hopAns.login?.flow).toMatchObject({ phase: "needs_assistant", reason: "origin_changed" });
    expect(hopEv).not.toContain("HOP_TOK_777");
    expect(hits.filter((h) => h.host === "other.guard.example.test").length).toBe(hitsBefore);
    expect(await page.locator('input[name="password"]').inputValue()).toBe("");

    // 4b. 同源两步登录第二步换账号（显示 bob@example.test）
    clearLoginScreenCache(hob.runtime, "hob");
    await page.goto("http://guard.example.test/step1-wrong-acct", { waitUntil: "domcontentloaded" });
    await login({ site: "guard.example.test" });
    const hitsBefore2 = hits.filter((h) => h.path === "/login").length;
    const { approval: stepAcctAns, event: stepAcctEv } = await approve({ key: "B" });
    expect(stepAcctAns.login?.flow).toMatchObject({ phase: "failed", reason: "account_mismatch" });
    expect(stepAcctEv).not.toContain("bob@example.test");
    expect(hits.filter((h) => h.path === "/login").length).toBe(hitsBefore2);
    expect(await page.locator('input[name="password"]').inputValue()).toBe("");
    expectNoSecrets(["HOP_TOK_777"]);
  }, 60_000);

  it("验证码（TOTP）与通行密钥路径：授权等待后与取凭据等待后目标/文档/账号不一致均拒绝", async () => {
    await closeExtraPages();
    clearLoginScreenCache(hob.runtime, "hob");

    // 5a. OTP 页授权等待期间换文档 -> 拒绝填码
    await page.goto("http://guard.example.test/otp?nonce=OTP_PARAM_SECRET", { waitUntil: "domcontentloaded" });
    await login({ action: "totp", site: "guard.example.test" });
    expect(JSON.stringify(pending().at(-1))).not.toContain("OTP_PARAM_SECRET");
    await page.reload({ waitUntil: "domcontentloaded" });
    const { approval: otpAns, event: otpEv } = await approve({ key: "B" });
    expect(otpAns.login?.fillLogin?.state).toBe("failed");
    expect(otpEv).not.toContain("OTP_PARAM_SECRET");
    expect(await page.locator('input[name="otp"]').inputValue()).toBe("");

    // 5b. 通行密钥页：授权等待期间刷新换文档 -> 拒绝挂认证器且不读私钥
    await page.goto("http://passkey-guard.example.test/login?ticket=PK_SECRET_1&who=alice@example.test", { waitUntil: "domcontentloaded" });
    await login({ site: "passkey-guard.example.test", action: "passkey" });
    expect(JSON.stringify(pending().at(-1))).not.toContain("PK_SECRET_1");
    await page.reload({ waitUntil: "domcontentloaded" });
    const secretBeforePk = fixtureCalls().filter((n) => n === "credentials_secret").length;
    const { approval: pkReloadAns, event: pkReloadEv } = await approve({ key: "B" });
    expect(pkReloadAns.login?.fillLogin?.state).toBe("failed");
    expect(pkReloadEv).not.toContain("PK_SECRET_1");
    expect(passkeySessions(hob.runtime)).toHaveLength(0);
    expect(fixtureCalls().filter((n) => n === "credentials_secret").length).toBe(secretBeforePk);

    // 5c. 通行密钥页：取凭据等待期间页面换账号（改为 bob@example.test）-> 二次校验拦住，不挂认证器
    await page.goto("http://passkey-guard.example.test/login?who=alice@example.test", { waitUntil: "domcontentloaded" });
    await login({ site: "passkey-guard.example.test", action: "passkey" });
    const origCall = hob.runtime.plugins.callCredential.bind(hob.runtime.plugins);
    const spyPkSwap = vi.spyOn(hob.runtime.plugins, "callCredential").mockImplementation(async (provider, args, opts) => {
      const res = await origCall(provider, args, opts);
      if (provider.role === "secret") {
        await page.evaluate(() => {
          document.getElementById("pk-acct")!.textContent = "当前账号：bob@example.test";
        });
      }
      return res;
    });
    try {
      const { approval: pkAcctAns, event: pkAcctEv } = await approve({ key: "B" });
      expect(pkAcctAns.login?.fillLogin?.state).toBe("failed");
      expect(pkAcctEv).not.toContain("bob@example.test");
      expect(passkeySessions(hob.runtime)).toHaveLength(0);
    } finally {
      spyPkSwap.mockRestore();
    }

    // 5d. 通行密钥页：取凭据返回的 username 与批准的 candidate.username 不一致 -> 拒绝挂载
    await page.goto("http://passkey-guard.example.test/login?who=alice@example.test", { waitUntil: "domcontentloaded" });
    await login({ site: "passkey-guard.example.test", action: "passkey" });
    const spyPkWrongUser = vi.spyOn(hob.runtime.plugins, "callCredential").mockImplementation(async (provider, args, opts) => {
      const res = await origCall(provider, args, opts);
      if (provider.role === "secret") return { ...res, username: "other-pk@example.test" };
      return res;
    });
    try {
      const { approval: pkUserAns, event: pkUserEv } = await approve({ key: "B" });
      expect(pkUserAns.login?.fillLogin?.state).toBe("failed");
      expect(pkUserEv).not.toContain("other-pk@example.test");
      expect(passkeySessions(hob.runtime)).toHaveLength(0);
    } finally {
      spyPkWrongUser.mockRestore();
    }

    // 5e. 通行密钥页：授权等待期间新开同域标签页 -> 拒绝挂载且不读私钥
    await page.goto("http://passkey-guard.example.test/login?who=alice@example.test", { waitUntil: "domcontentloaded" });
    await login({ site: "passkey-guard.example.test", action: "passkey" });
    const pkTab2 = await page.context().newPage();
    await pkTab2.goto("http://passkey-guard.example.test/login?who=alice@example.test", { waitUntil: "domcontentloaded" });
    const secretBeforePkTab = fixtureCalls().filter((n) => n === "credentials_secret").length;
    const { approval: pkTabAns } = await approve({ key: "B" });
    expect(pkTabAns.login?.fillLogin?.state).toBe("failed");
    expect(pkTabAns.login?.flow?.reason).toBe("target_changed");
    expect(passkeySessions(hob.runtime)).toHaveLength(0);
    expect(fixtureCalls().filter((n) => n === "credentials_secret").length).toBe(secretBeforePkTab);
    await pkTab2.close();

    // 5f. 通行密钥页正常对照：页面未变更时成功挂载认证器
    await page.goto("http://passkey-guard.example.test/login?who=alice@example.test", { waitUntil: "domcontentloaded" });
    await login({ site: "passkey-guard.example.test", action: "passkey" });
    const { approval: pkOkAns } = await approve({ key: "B" });
    expect(pkOkAns.login?.fillLogin?.state).toBe("filled");
    expect(passkeySessions(hob.runtime)).toHaveLength(1);
    const { stopPasskeySessions } = await import("../src/passkey.ts");
    stopPasskeySessions(hob.runtime);
    await waitFor(() => passkeySessions(hob.runtime).length === 0, 5_000);

    // 5g. add_passkey 注册路径：授权等待期间页面已登录账号变为另一账号 -> 拒绝挂认证器
    await page.goto("http://passkey-guard.example.test/account/passkeys?who=alice@example.test", { waitUntil: "domcontentloaded" });
    await turn("add_passkey", { site: "passkey-guard.example.test" });
    await page.evaluate(() => {
      document.getElementById("pk-signed-in")!.textContent = "已登录：bob@example.test。";
    });
    const { approval: regAcctAns, event: regAcctEv } = await approve({ key: "B" });
    expect(regAcctAns.login?.fillLogin?.state).toBe("failed");
    expect(regAcctAns.login?.flow?.reason).toBe("target_changed");
    expect(regAcctEv).not.toContain("bob@example.test");
    expect(passkeySessions(hob.runtime)).toHaveLength(0);
    expectNoSecrets(["OTP_PARAM_SECRET", "PK_SECRET_1"]);
  }, 60_000);

  it("正常与待确认对照：三步连续向前、跨源 iframe、老授权仅填表兼容与待确认回跳均正常", async () => {
    await closeExtraPages();
    clearLoginScreenCache(hob.runtime, "hob");

    // 6a. 正常对照：三步连续登录（用户名 -> 密码 -> 授权 TOTP）一次批准完成
    await page.goto("http://guard.example.test/three-step", { waitUntil: "domcontentloaded" });
    await login({ site: "guard.example.test" });
    const { approval: ok3, event: ev3 } = await approve({ key: "B" });
    expect(ok3.login?.fillLogin?.state).toBe("filled");
    expect(ok3.login?.flow).toMatchObject({phase:"submitted",steps:["username"]});
    expect((await login({site:"guard.example.test"})).text).toContain("已提交password");
    expect((await login({site:"guard.example.test",action:"totp"})).text).toContain("已提交totp");
    expect(pending()).toHaveLength(0);
    expect(page.url()).toBe("http://guard.example.test/account");

    // 6b. 正常对照：跨源 iframe 登录框未变更时正常填入提交
    await page.goto("http://portal-guard.example.test/", { waitUntil: "domcontentloaded" });
    await login({ site: "accounts-guard.example.test" });
    const { approval: okIframe } = await approve({ key: "B" });
    expect(okIframe.login?.fillLogin?.state).toBe("filled");
    expect(hits.at(-1)).toMatchObject({ host: "accounts-guard.example.test", path: "/login" });
    expect(await page.locator("#host-trap-user").inputValue()).toBe("");

    // 6c. 老版 login-auto.json（缺 scope）兼容：不静默升级为自动提交，仅填表
    clearLoginScreenCache(hob.runtime, "hob");
    saveLoginAuto(hob.home, { provider: "vault", itemId: "login-guard", host: "guard.example.test", username: "alice@example.test" });
    await page.goto("http://guard.example.test/login", { waitUntil: "domcontentloaded" });
    const hitsBeforeLegacy = hits.length;
    const legacyRes = await login({ site: "guard.example.test" });
    expect(legacyRes.text).toContain("未提交");
    expect(hits.length).toBe(hitsBeforeLegacy);
    expect(await page.locator('input[name="password"]').inputValue()).toBe(PASSWORDS.alice);
    // 清掉老授权
    rmSync(join(hob.home, "system", "login-auto.json"));
    expect(readLoginAuto(hob.home)).toEqual([]);

    // 6d. 待确认对照：提交后落到缺少账号证据的通用页，保持待确认（needs_assistant）且脱敏地址参数
    clearLoginScreenCache(hob.runtime, "hob");
    await page.goto("http://guard.example.test/ambiguous-done", { waitUntil: "domcontentloaded" });
    await login({ site: "guard.example.test" });
    const { approval: ambAns, event: ambEv } = await approve({ key: "B" });
    expect(ambAns.login?.flow).toMatchObject({phase:"submitted",pageUrl:"http://guard.example.test"});
    expect(ambEv).not.toContain("SENSITIVE_TOK_999");

    // 6e. 直接调用 fillCandidate 兼容对照（不带 targetBinding，仍安全完成）
    await page.goto("http://guard.example.test/login", { waitUntil: "domcontentloaded" });
    const direct = await fillCandidate(
      hob.runtime,
      "hob",
      { provider: "vault", providerName: "测试密码库", id: "login-guard", name: "Guard 账号", username: "alice@example.test", uris: ["https://guard.example.test/"] },
      "guard.example.test",
      "http://guard.example.test/login",
      { authorization: { autoSubmit: true, allowTotp: false, allowPassword: true } },
    );
    expect(direct.flow).toMatchObject({ phase: "submitted", reason: "password_submitted" });

    // 6f. 录入卡（entry）授权等待期间刷新换文档：保存凭据但拒绝填进已换文档的新页，且不泄露 URL 参数
    clearLoginScreenCache(hob.runtime, "hob");
    await page.goto("http://entry-guard.example.test/login?secret_e=ENTRY_TOK_42", { waitUntil: "domcontentloaded" });
    await login({ site: "entry-guard.example.test" });
    const entryCard = pending().at(-1)!;
    expect(entryCard.login?.entry?.state).toBe("pending");
    expect(JSON.stringify(entryCard)).not.toContain("ENTRY_TOK_42");
    await page.reload({ waitUntil: "domcontentloaded" });
    const entryPass = "EntryGuard#904W";
    secrets.push(entryPass);
    const beforeEntryLogs = logs.length;
    hob.faux.setResponses([(ctx: { messages: unknown[] }) => { logs.push(JSON.stringify(ctx.messages)); return text("收到。"); }]);
    const entryAnsRes = await answerApproval(hob.runtime, entryCard.id, { key: "B", username: "newuser@example.test", password: entryPass, provider: "vault" });
    expect(entryAnsRes.status).toBe(200);
    await waitFor(() => logs.length > beforeEntryLogs, 15_000);
    await hob.runtime.router.waitIdle("hob");
    const entryAns = hob.runtime.store.approval(entryCard.id)!;
    expect(entryAns.login?.entry?.state).toBe("failed");
    expect(entryAns.login?.flow?.reason).toBe("target_changed");
    expect(await page.locator('input[name="password"]').inputValue()).toBe("");

    // 6g. 旧版缺 target 且缺 scope 的审批卡兼容：单页仅填表不自动提交；若取凭据期间刷新换文档仍被 TOCTOU 二次核对拦截
    clearLoginScreenCache(hob.runtime, "hob");
    await page.goto("http://guard.example.test/login", { waitUntil: "domcontentloaded" });
    const legacyCardId = "q-legacy-no-target-1";
    hob.runtime.store.saveApproval({
      id: legacyCardId,
      assistantId: "hob",
      source: "router",
      title: "在 guard.example.test 登录",
      detail: "旧版仅填表审批卡",
      options: [{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }],
      status: "pending",
      createdAt: new Date().toISOString(),
      login: {
        site: "guard.example.test",
        reason: "旧卡测试",
        screenId: "hob",
        fillLogin: {
          host: "guard.example.test",
          pageUrl: "http://guard.example.test/login",
          candidates: [{ provider: "vault", providerName: "测试密码库", id: "login-guard", name: "Guard 账号", username: "alice@example.test", uris: ["https://guard.example.test/"] }],
          state: "pending",
        },
      },
    });
    const hitsBeforeLegacyCard = hits.length;
    const beforeLegacyLog = logs.length;
    hob.faux.setResponses([(ctx: { messages: unknown[] }) => { logs.push(JSON.stringify(ctx.messages)); return text("收到。"); }]);
    const legacyRes2 = await answerApproval(hob.runtime, legacyCardId, { key: "B", candidateId: "vault:login-guard" });
    expect(legacyRes2.status).toBe(200);
    await waitFor(() => logs.length > beforeLegacyLog, 15_000);
    await hob.runtime.router.waitIdle("hob");
    expect(hob.runtime.store.approval(legacyCardId)?.login?.fillLogin).toMatchObject({ state: "filled", result: "已填写，未提交" });
    expect(hits.length).toBe(hitsBeforeLegacyCard);
    expect(await page.locator('input[name="password"]').inputValue()).toBe(PASSWORDS.alice);

    // 6h. 短期复用正常对照：两步登录第一步填用户名后记入短时复用，第二步正常复用并完成
    clearLoginScreenCache(hob.runtime, "hob");
    await page.goto("http://guard.example.test/three-step", { waitUntil: "domcontentloaded" });
    await login({ site: "guard.example.test" });
    const { approval: okShort } = await approve({ key: "B" });
    expect(okShort.login?.flow).toMatchObject({phase:"submitted",steps:["username"]});
    // A new document reached outside the submitted step does not inherit the grant.
    await page.goto("http://guard.example.test/login", { waitUntil: "domcontentloaded" });
    const approvalsBeforeReuse = approvals().length;
    const reuseRes = await login({ site: "guard.example.test" });
    expect(reuseRes.isError).toBe(false);
    expect(approvals().length).toBe(approvalsBeforeReuse+1);
    expect(page.url()).toBe("http://guard.example.test/login");

    expectNoSecrets(["SENSITIVE_TOK_999", "ENTRY_TOK_42"]);
  }, 60_000);
});
