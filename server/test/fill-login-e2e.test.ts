// login 工具（填写登录）和 fill_new_password 的端到端：真 Chrome（假云桌面转它的调试口）、假网站、假的密码管理插件、假模型。
// 每条路径都看网页上真的填对了（提交后页面显示的结果），再在整个 HOB_HOME、推给前端的事件和日志里搜不到密码。
// 没有 Chrome（找不到 google-chrome，也没设 HOB_TEST_CHROME）就整组跳过。
import { spawn, type ChildProcess } from "node:child_process";
import { createServer as createHttpServer, request as httpRequest, type Server as HttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { mkdtempSync, readdirSync, statSync } from "node:fs";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright-core";
import type { Approval, HobEvent } from "../../shared/types.ts";
import { answerApproval } from "../src/actions.ts";
import { once } from "node:events";
import { WebSocket, WebSocketServer } from "ws";
import { MULTI_SCREEN_CAPABILITIES } from "../src/desktop-screens.ts";
import { DesktopToolSession, desktopScreenUsers, filledSecretsFor } from "../src/desktop-tools.ts";
import { clearLoginScreenCache, inspectCurrentPage } from "../src/login.ts";
import { readLoginAuto, removeLoginAuto } from "../src/login-auto.ts";
import { ensurePlaywrightCli } from "../src/playwright-cli.ts";
import { answerLoginCapture, loginCaptureReady } from "../src/login-capture.ts";
import { passkeySessions } from "../src/passkey.ts";
import { call, makeHob, text, waitFor, type TestHob } from "./helpers.ts";
import { startFakeDesktopd } from "./fixtures/fake-desktopd.mjs";
import { BANK_TOTP, startFakeSites } from "./fixtures/fake-sites.mjs";
import { existsSync, fileOf, readFileSync, rmSync, writeFileSync } from "./stored-files.ts";

const chromePath = process.env.HOB_TEST_CHROME ?? [
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
].find((path) => existsSync(path));
const HOSTS = ["forum.example.net", "login.example.net", "shop.example.com", "books.example.com", "forum-example.net.verify-login.io", "wiki.example.org", "mail.example.org", "club.example.org", "notes.example.org", "cloud.example.org", "chat.example.org", "bank.example.org", "portal.example.net", "accounts.example.org", "sso.example.org", "journal.example.org", "registry.example.org", "passkey.example.org"];
const PASSWORDS = { forum: "forum-secret-7QhV", community: "reader-secret-7QhV", book: "book-secret-7QhV", alt: "alt-secret-7QhV", bank: "BankCard#257", entry: "EntryCard#257", club: "ClubCard#257", mail: "MailCard#257", shop: "ShopEntry#257", accounts: "AccountsCard#257", sso: "SsoCard#257", journal: "JournalCard#257", journalNew: "JournalCard#258", twoStep: "TwoStep#257", captureRetry: "CaptureRetry#257", registry: "Registry#257", passkey: "KeySite#257" };
const OPENED = (site: string) => `已请用户在云桌面里自己登录 ${site}（页面已在云桌面的浏览器里打开），这一轮先到这里；用户登录完会告诉你。`;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { const { port } = server.address() as { port: number }; server.close(() => resolve(port)); });
  });
}

function walk(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root).flatMap((name) => { const path = join(root, name); return statSync(path).isDirectory() ? walk(path) : statSync(path).size < 5 * 1024 * 1024 ? [path] : []; });
}

const describeE2E = chromePath ? describe : describe.skip;

describeE2E("login / 新密码端到端（真 Chrome）", () => {
  let hob: TestHob;
  let chrome: ChildProcess | undefined;
  let desktopd: Awaited<ReturnType<typeof startFakeDesktopd>>;
  let sites: Awaited<ReturnType<typeof startFakeSites>>;
  let sitesProxy: HttpServer | undefined;
  let harness: Browser;
  let page: Page;
  let tmp: string;
  let vaultPath: string;
  let logPath: string;
  let failPath: string;
  const events: HobEvent[] = [];
  const logs: string[] = [];
  let secrets: string[] = [];
  /** 400：假密码库里那把通行密钥（私钥只在假密码库和 Hob 内存里） */
  let passkey: { credentialId: string; userHandle: string; keyValue: string; publicKey: string; counter: number };

  const vault = () => JSON.parse(readFileSync(vaultPath, "utf8")) as { folders: { id: string; name: string }[]; items: { id: string; name: string; login: { username: string; password: string; uris: { uri: string }[]; fido2Credentials?: { credentialId: string; rpId: string; userHandle: string; keyValue: string; counter: number; discoverable: boolean }[] } }[] };
  const fixtureCalls = () => existsSync(logPath) ? readFileSync(logPath, "utf8").split("\n").filter(Boolean) : [];
  const toolResults = (toolName: string) => hob.runtime.router.sessionEntries("hob").flatMap((entry) => (entry as { message?: { role?: string; toolName?: string; content?: unknown; isError?: boolean } }).message?.role === "toolResult" && (entry as { message: { toolName?: string } }).message.toolName === toolName ? [entry as { message: { content: { type: string; text?: string }[]; isError?: boolean } }] : []);
  const lastResult = (toolName: string) => { const found = toolResults(toolName).at(-1); if (!found) throw new Error(`没有 ${toolName} 的工具结果`); return { text: found.message.content.map((part) => part.text ?? "").join("\n"), isError: Boolean(found.message.isError) }; };
  const approvals = () => hob.runtime.store.approvals().filter((approval) => approval.login);
  const pending = () => approvals().filter((approval) => approval.status === "pending");
  const goto = async (url: string) => { await page.goto(url); await page.waitForLoadState("domcontentloaded"); };
  const inputs = () => page.locator("input:not([type=hidden])").evaluateAll((elements) => elements.map((element) => { const input = element as HTMLInputElement; return { type: input.type, name: input.name, autocomplete: input.autocomplete, value: input.value }; }));
  const frameOfHost = (host: string) => page.frames().find((frame) => { try { return new URL(frame.url()).hostname === host; } catch { return false; } });
  const frameInputs = async (host: string) => {
    const frame = frameOfHost(host);
    if (!frame) throw new Error(`页面上没有 ${host} 的 iframe`);
    return frame.locator("input:not([type=hidden])").evaluateAll((elements) => elements.map((element) => { const input = element as HTMLInputElement; return { type: input.type, name: input.name, value: input.value }; }));
  };
  const submitFrame = async (host: string) => {
    const frame = frameOfHost(host);
    if (!frame) throw new Error(`页面上没有 ${host} 的 iframe`);
    await frame.locator('button[type="submit"]').first().click();
    await frame.waitForLoadState("domcontentloaded");
    await page.waitForTimeout(200);
    return frame.locator("body").innerText();
  };
  const submit = async () => { await page.locator('button[type="submit"], button:not([type])').first().click(); await page.waitForLoadState("domcontentloaded"); await page.waitForTimeout(200); return { url: page.url(), text: await page.locator("body").innerText() }; };
  /** 网站自己发起一次通行密钥验证（短超时）：有人接着就 resolve，没人接就 reject。挂着 Hob 的认证器时不要调（会替网站验一次）。 */
  const getIsAnswered = () => page.evaluate(() => navigator.credentials.get({ publicKey: { challenge: crypto.getRandomValues(new Uint8Array(32)), timeout: 1500, userVerification: "required" } }).then(() => true, () => false));
  /** 挂着认证器却一直不点按钮：到时间摘掉，模型收到一句如实的话（卡上那一行也改，有审批的话）。要先把 HOB_PASSKEY_WAIT_MS 调短。 */
  const expectPasskeyTimeout = async (approvalId?: string) => {
    const logBefore = logs.length;
    hob.faux.setResponses([(context: { messages: unknown[] }) => { logs.push(JSON.stringify(context.messages)); return text("知道了。"); }]);
    await waitFor(() => logs.length > logBefore, 15_000);
    await hob.runtime.router.waitIdle("hob");
    expect(eventText(JSON.parse(logs.at(-1)!) as unknown[])).toContain("凭据 ID 未知");
    if (approvalId) expect(hob.runtime.store.approval(approvalId)?.login?.fillLogin?.result).toBe("1 分钟内未观察到通行密钥签名 · 已摘掉");
    await waitFor(() => passkeySessions(hob.runtime).length === 0, 10_000);
    expect(await getIsAnswered()).toBe(false);
  };
  const eventText = (messages: unknown[]): string => {
    const last = (messages as Array<{ role?: string; content?: unknown }>).filter((message) => message.role === "user").at(-1);
    const content = last?.content;
    const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => (part as { text?: string })?.text ?? "").join("") : "";
    return text.slice(text.lastIndexOf("[hob-event]")).replace(/^\[hob-event\]\s*/, "");
  };
  const turn = async (toolName: string, args: Record<string, unknown>, userText = "帮我登录") => {
    hob.faux.setResponses([call(toolName, args), text("好的。")]);
    await hob.runtime.router.send("hob", { text: userText });
    await hob.runtime.router.waitIdle("hob");
    return lastResult(toolName);
  };
  const registryAccount = () => {
    const state = JSON.parse(lastResult("login").text.split("。检查当前页面")[0]!);
    expect(state.reason).toBe("unknown_field");
    const form = state.forms.find((f: any) => f.fields.some((field: any) => field.type === "password"));
    return form.fields.find((field: any) => field.type === "text").ref as string;
  };
  const login = async (args: Record<string, unknown>, userText?: string) => {
    const request = { action: "password", reason: "看里面的内容要先登录", ...args };
    const result = await turn("login", request, userText);
    if (args.site !== "registry.example.org") return result;
    return turn("login", { ...request, usernameField: registryAccount() }, userText);
  };
  /** 用户在卡片上作答（服务端 API）：等模型真的看到 [hob-event] 那一轮 */
  const approve = async (body: { key: "A" | "B" | "C"; candidateId?: string; folder?: string; username?: string; password?: string; provider?: string; notes?: string }) => {
    const approval = pending().at(-1);
    if (!approval) throw new Error("没有待答复的卡");
    const before = logs.length;
    hob.faux.setResponses([(context: { messages: unknown[] }) => { logs.push(JSON.stringify(context.messages)); return text("收到，我来点登录。"); }]);
    const response = await answerApproval(hob.runtime, approval.id, body);
    expect(response.status).toBe(200);
    await waitFor(() => logs.length > before, 15_000);
    await hob.runtime.router.waitIdle("hob");
    const seen = JSON.parse(logs.at(-1)!) as unknown[];
    return { response, approval: hob.runtime.store.approval(approval.id)!, event: eventText(seen) };
  };
  /** 助手自己的浏览器命令（和助手 bash 里的 playwright-cli 一样，输出经 Hob 抹掉填过的密码和验证码）；不开新标签页，看的就是当前页。 */
  const cli = async (dir: string) => {
    ensurePlaywrightCli(join(hob.home, "system", "engine"));
    const launcher = join(hob.home, "system", "engine", "bin", "playwright-cli");
    const work = join(tmp, dir);
    mkdirSync(work, { recursive: true });
    const session = new DesktopToolSession(hob.runtime, "hob");
    const env = await session.preparePlaywrightCli();
    const execFileAsync = promisify(execFile);
    const run = async (args: string[]) => {
      try {
        return (await execFileAsync(process.execPath, [launcher, ...args], { cwd: work, env: { ...process.env, ...env }, encoding: "utf8", timeout: 90_000 })).stdout;
      } catch (error) {
        throw new Error(`playwright-cli ${args.join(" ")} 失败：${error instanceof Error ? `${error.message}\nstdout=${String((error as { stdout?: string }).stdout ?? "").slice(0, 2000)}\nstderr=${String((error as { stderr?: string }).stderr ?? "").slice(0, 2000)}` : String(error)}`);
      }
    };
    return { run, dispose: () => session.dispose() };
  };

  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), "hob-fill-e2e-"));
    const profile = join(tmp, "chrome-profile");
    vaultPath = join(tmp, "vault.json");
    logPath = join(tmp, "fixture-calls.log");
    failPath = join(tmp, "fail-at.txt");
    const [sitesPort, cdpPort, desktopPort] = await Promise.all([freePort(), freePort(), freePort()]);
    sites = await startFakeSites({ port: sitesPort, expected: { forum: { username: "lin@example.com", password: PASSWORDS.forum }, community: { username: "reader@example.net", password: PASSWORDS.community }, books: { username: "lin@example.com", password: PASSWORDS.book }, accounts: { username: "lin@example.com", password: PASSWORDS.accounts }, bank: { username: "lin@example.com", password: PASSWORDS.bank }, registry: { username: "maintainer@example.org", password: PASSWORDS.registry }, passkey: { username: "lin@example.com", password: PASSWORDS.passkey } } });
    // 400：一把通行密钥（P-256），私钥在假密码库那条登录里，公钥和计数预置在假网站上；用户句柄和网站按用户名算的一样
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    passkey = {
      credentialId: randomBytes(32).toString("base64"),
      userHandle: createHash("sha256").update("lin@example.com").digest().subarray(0, 16).toString("base64"),
      keyValue: pair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
      publicKey: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
      counter: 5,
    };
    sites.seedPasskey({ userHandle: passkey.userHandle, credentialId: passkey.credentialId, publicKey: passkey.publicKey, counter: passkey.counter, userName: "lin@example.com" });
    secrets.push(passkey.keyValue);
    const hostSet = new Set(HOSTS);
    sitesProxy = createHttpServer((req, res) => {
      const target = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      if (!hostSet.has(target.hostname)) { res.writeHead(404); res.end(); return; }
      const upstream = httpRequest({ host: "127.0.0.1", port: sitesPort, method: req.method, path: `${target.pathname}${target.search}`, headers: req.headers }, (upRes) => {
        res.writeHead(upRes.statusCode ?? 500, upRes.headers);
        upRes.pipe(res);
      });
      upstream.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
      req.pipe(upstream);
    });
    await new Promise<void>((resolve, reject) => sitesProxy!.once("error", reject).listen(0, "127.0.0.1", resolve));
    const proxyPort = (sitesProxy.address() as { port: number }).port;
    writeFileSync(vaultPath, `${JSON.stringify({
      folders: [{ id: "folder-forum", name: "论坛账号" }],
      items: [
        { id: "login-forum", type: 1, name: "Example 论坛", folderId: "folder-forum", login: { username: "lin@example.com", password: PASSWORDS.forum, uris: [{ uri: "https://forum.example.net/" }] } },
        { id: "login-forum-alt", type: 1, name: "Example 论坛（小号）", folderId: "folder-forum", login: { username: "lin.alt@example.com", password: PASSWORDS.alt, uris: [{ uri: "https://forum.example.net/" }] } },
        { id: "login-community", type: 1, name: "Example 社区", folderId: "folder-forum", login: { username: "reader@example.net", password: PASSWORDS.community, uris: [{ uri: "https://example.net/" }] } },
        { id: "login-book", type: 1, name: "二手书市", login: { username: "lin@example.com", password: PASSWORDS.book, uris: [{ uri: "https://books.example.com/" }] } },
        { id: "login-accounts", type: 1, name: "Example 统一登录", login: { username: "lin@example.com", password: PASSWORDS.accounts, uris: [{ uri: "https://accounts.example.org/" }] } },
        { id: "login-registry", type: 1, name: "Example 包仓库", login: { username: "maintainer@example.org", password: PASSWORDS.registry, uris: [{ uri: "https://registry.example.org/" }] } },
        { id: "login-passkey", type: 1, name: "Example 钥匙站", login: { username: "lin@example.com", password: PASSWORDS.passkey, uris: [{ uri: "https://passkey.example.org/" }], fido2Credentials: [{ credentialId: passkey.credentialId, rpId: "passkey.example.org", userHandle: passkey.userHandle, keyValue: passkey.keyValue, counter: passkey.counter, discoverable: true, userName: "library-reader" }] } },
      ],
    }, null, 2)}\n`);
    chrome = spawn(chromePath!, ["--headless=new", "--disable-gpu", "--no-sandbox", "--no-first-run", "--no-default-browser-check", "--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable,HttpsFirstModeV2ForEngagedSites,HttpsFirstModeV2ForTypicallySecureUsers", "--unsafely-treat-insecure-origin-as-secure=http://passkey.example.org", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, `--proxy-server=http://127.0.0.1:${proxyPort}`, "--proxy-bypass-list=<-loopback>", "about:blank"], { stdio: "ignore", detached: true });
    // waitFor 只认同步的判断（异步函数返回的 Promise 恒为真），等 Chrome 的调试口要自己轮询
    for (const started = Date.now(); !(await fetch(`http://127.0.0.1:${cdpPort}/json/version`).then((response) => response.ok, () => false));) {
      if (Date.now() - started > 15_000) throw new Error("Chrome 调试口 15 秒没起来");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const token = "fake-desktop-token";
    desktopd = await startFakeDesktopd({ port: desktopPort, cdp: `http://127.0.0.1:${cdpPort}`, token });
    process.env.HOB_DESKTOP_URL = desktopd.url;
    process.env.HOB_DESKTOP_TOKEN = token;
    hob = makeHob({}, { memory: "off" });
    const host = hob.runtime.plugins;
    host.store.addCustom("vault", { command: process.execPath, args: [join(import.meta.dirname, "fixtures", "credentials-fixture.mjs")], env: { HOB_FAKE_VAULT: vaultPath, HOB_FAKE_LOG: logPath, HOB_FAKE_FAIL_FILE: failPath } });
    const manifestPath = join(hob.home, "plugins", "vault", "plugin.json");
    writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(readFileSync(manifestPath, "utf8")), displayName: "测试密码库" }, null, 2));
    await host.start();
    expect(host.credentialProviders("hob").map((provider) => provider.role).sort()).toEqual(["generate", "list", "save", "secret"]);
    // 399：工具清单在会话打开时定下来，先把「代填两步验证码」打开；哪个用例要测关着的样子自己再关
    host.store.patch("vault", { fillTotp: true });
    // 400：「使用通行密钥」也先打开
    host.store.patch("vault", { usePasskeys: true });
    for (const level of ["log", "error", "warn", "info"] as const) vi.spyOn(console, level).mockImplementation((...parts: unknown[]) => { logs.push(parts.map((part) => (part instanceof Error ? part.stack ?? part.message : typeof part === "string" ? part : JSON.stringify(part))).join(" ")); });
    hob.runtime.bus.subscribe((event) => events.push(event));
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
    await sites?.close();
    if (sitesProxy) {
      sitesProxy.closeAllConnections();
      await new Promise<void>((resolve) => sitesProxy!.close(() => resolve()));
    }
    // 自己起的 Chrome 整个进程组一起停（渲染进程还会往 profile 里写一会儿），临时目录删不干净也不算测试失败
    if (chrome && chrome.pid) {
      const exited = new Promise((resolve) => chrome!.once("exit", resolve));
      try { process.kill(-chrome.pid, "SIGTERM"); } catch { chrome.kill("SIGTERM"); }
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { console.warn(`临时目录没删干净：${tmp}`); }
  }, 60_000);

  // 6 位验证码会碰巧和毫秒时间戳里的一段一样，前后还接着数字的不算
  const shows = (text: string, secret: string) => /^\d+$/.test(secret) ? new RegExp(`(?<!\\d)${secret}(?!\\d)`).test(text) : text.includes(secret);
  const expectNoSecrets = () => {
    const haystack = [...walk(hob.home).map((path) => readFileSync(path, "utf8")), JSON.stringify(events), ...logs].join("\n");
    for (const secret of secrets.filter(Boolean)) expect(shows(haystack, secret), `密码出现在 HOB_HOME、事件或日志里：${secret.slice(0, 4)}…`).toBe(false);
  };
  const itemByName = (name: string) => vault().items.filter((item) => item.name === name);

  it("一步登录：批准后填好账号和密码，网站收到正确的值，密码不落盘", async () => {
    await goto("http://forum.example.net/login");
    const result = await login({ site: "forum.example.net" }, "去 Example 论坛帮我看看有没有新私信");
    expect(result.text).toBe("已请用户批准在 forum.example.net 填写登录，这一轮先到这里；用户批准后 Hob 会填好并告诉你。");
    const [approval] = pending();
    expect(approval).toMatchObject({ title: "在 forum.example.net 登录", detail: "Hob 只用所选账号填写并提交登录。助手看不到密码或验证码。", options: [{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }, { key: "C", label: "这个网站以后都允许", always: true }], login: { site: "forum.example.net", reason: "看里面的内容要先登录", fillLogin: { state: "pending", scope: { methods: ["password"], autoSubmit: true }, candidates: [{ provider: "vault", id: "login-forum", username: "lin@example.com", folder: "论坛账号" }, { provider: "vault", id: "login-forum-alt", username: "lin.alt@example.com", folder: "论坛账号" }, { provider: "vault", id: "login-community", username: "reader@example.net" }] } } });
    expect(JSON.stringify(approval)).not.toContain(PASSWORDS.forum);
    expect((await inputs()).every((input) => input.value === "")).toBe(true);

    const { approval: answered, event } = await approve({ key: "B", candidateId: "vault:login-forum" });
    expect(answered).toMatchObject({status:"answered",chosen:"B",login:{fillLogin:{state:"filled",chosenId:"vault:login-forum"},flow:{phase:"submitted",reason:"password_submitted"}}});
    expect(event).toContain("已提交password");
    expect(page.url()).toBe("http://forum.example.net/inbox");
    expect(await page.locator("body").innerText()).toContain("新私信：2 条");
    expect(sites.received.at(-1)).toMatchObject({ kind: "login", usernameOk: true, passwordOk: true });
    expect(readFileSync(join(hob.home, "assistants", "hob", "router.jsonl"), "utf8")).not.toContain(PASSWORDS.forum);
    expectNoSecrets();
  });

  it("两步登录只复用同一连续流程的批准", async () => {
    await goto("http://login.example.net/");
    const first = await login({ site: "Example 社区" }, "看看 Example 社区有没有新私信");
    expect(first.text).toBe("已请用户批准在 login.example.net 填写登录，这一轮先到这里；用户批准后 Hob 会填好并告诉你。");
    const { approval, event } = await approve({ key: "B" });
    expect(approval.login?.flow).toMatchObject({phase:"submitted", steps:["username"]});
    expect(event).toContain("current-password");
    expect((await login({site:"login.example.net"})).text).toContain("已提交password");
    expect(await page.locator("body").innerText()).toContain("新私信：1 条");
    expect(sites.received.at(-1)).toMatchObject({ kind: "login", usernameOk: true, passwordOk: true });

    await goto("http://login.example.net/");
    const before = approvals().length;
    const second = await login({ site: "login.example.net" });
    expect(second.isError).toBe(false);
    expect(approvals().length).toBe(before+1);
    await approve({key:"A"});
    expectNoSecrets();
  });

  it("以后都允许：记下自动填写，下次直接填并提交，不再出卡", async () => {
    try {
      await goto("http://forum.example.net/login");
      await login({ site: "forum.example.net" });
      const before = approvals().length;
      await approve({ key: "C", candidateId: "vault:login-forum" });
      expect(readLoginAuto(hob.home)).toEqual([expect.objectContaining({ provider: "vault", itemId: "login-forum", host: "forum.example.net", username: "lin@example.com" })]);
      expect(approvals().length).toBe(before);
      expect(page.url()).toBe("http://forum.example.net/inbox");

      await goto("http://forum.example.net/login");
      expect((await inputs()).every((input) => input.value === "")).toBe(true);
      const direct = await login({ site: "forum.example.net" });
      expect(direct.text).toContain("已提交password");
      expect(approvals().length).toBe(before);
      expect(page.url()).toBe("http://forum.example.net/inbox");
      expectNoSecrets();
    } finally {
      rmSync(join(hob.home, "system", "login-auto.json"), { force: true });
    }
  });

  // 有几个标签页时取「正在看的那个」（document.hasFocus / visibilityState）在 headless Chrome 里测不了：所有标签页都报 visible、hasFocus 也不可靠，
  // 这里始终保持只有一个标签页；真浏览器里的行为靠 currentPage 的规则（前台标签页 → 可见的 → 最后一个）
  it("助手用 playwright-cli 看页面时，输出和快照文件里看不到 Hob 填的密码", async () => {
    // 助手自己的浏览器命令行：快照会把密码框的值带出来，Hob 把它填过的密码从输出和 .playwright-cli 的快照文件里抹掉
    ensurePlaywrightCli(join(hob.home, "system", "engine"));
    const launcher = join(hob.home, "system", "engine", "bin", "playwright-cli");
    const work = join(tmp, "cli-work");
    mkdirSync(work, { recursive: true });
    const session = new DesktopToolSession(hob.runtime, "hob");
    try {
      const env = await session.preparePlaywrightCli();
      // 要用异步的 execFile：同步的 execFileSync 会卡住这个进程的事件循环，转发入口（就在这个进程里）就没法应答启动器的检查
      const execFileAsync = promisify(execFile);
      const run = async (args: string[]) => {
        try {
          return (await execFileAsync(process.execPath, [launcher, ...args], { cwd: work, env: { ...process.env, ...env }, encoding: "utf8", timeout: 90_000 })).stdout;
        } catch (error) {
          throw new Error(`playwright-cli ${args.join(" ")} 失败：${error instanceof Error ? `${error.message}\n${String((error as { stderr?: string }).stderr ?? '').slice(0, 2000)}` : String(error)}`);
        }
      };
      // 照助手的真实顺序：先用命令行连上浏览器、打开登录页（同页提交后密码仍在框内），再让 Hob 填，然后命令行看页面
      await run(["open"]);
      await run(["goto", "http://registry.example.org/login"]);
      await login({ site: "registry.example.org" });
      await approve({ key: "B", candidateId: "vault:login-registry" });
      const snapshot = await run(["snapshot"]);
      expect(snapshot).toContain("••••");
      expect(snapshot).not.toContain(PASSWORDS.registry);
      // 存心去翻的也翻不到：读输入框的值同样经过输出
      expect(await run(["eval", "document.querySelector('input[type=password]').value"])).not.toContain(PASSWORDS.registry);
      for (const name of readdirSync(join(work, ".playwright-cli"))) {
        if (!/\.ya?ml$/.test(name)) continue;
        expect(readFileSync(join(work, ".playwright-cli", name), "utf8")).not.toContain(PASSWORDS.registry);
      }
      // 别的值、没填过的东西照原样输出
      expect(await run(["eval", "document.querySelector('input[name=handle]').value"])).toContain("maintainer@example.org");
    } finally {
      await session.dispose();
    }
    expectNoSecrets();
  });

  // 404：上一轮助手用 playwright-cli 打开登录页、Hob 填好密码后停在这一轮；会话释放时（空闲、设置或插件变了）Hob 关掉这一轮的浏览器命令守护进程，
  // 云桌面里的标签页照旧开着。下一轮会话重新打开、换了会话名，第一条命令找不到守护进程：启动器先 attach 到这块屏幕的浏览器再执行，页面停在原处。
  it("会话释放后新一轮的第一条浏览器命令接着上一轮的页面：不报没开、不重新打开，填过的密码照样抹掉；另一位助手接的是自己的屏幕", async () => {
    const open = vi.spyOn(hob.runtime.pi, "open");
    ensurePlaywrightCli(join(hob.home, "system", "engine"));
    const startedAt = Date.now();
    hob.faux.setResponses([call("bash", { command: "playwright-cli open http://registry.example.org/login 2>&1" }), call("login", { action: "password", site: "registry.example.org", reason: "看包仓库要先登录" }), text("等你批准。")]);
    await hob.runtime.router.send("hob", { text: "帮我登录包仓库" });
    await hob.runtime.router.waitIdle("hob", 60_000);
    await turn("login", { action: "password", site: "registry.example.org", reason: "看包仓库要先登录", usernameField: registryAccount() });
    const openedBeforeRelease = open.mock.calls.length;
    expect(lastResult("bash").text).toContain("Page URL: http://registry.example.org/login");
    expect(lastResult("login").text).toBe("已请用户批准在 registry.example.org 填写登录，这一轮先到这里；用户批准后 Hob 会填好并告诉你。");
    // 这一轮结束时会话被释放（这里是设置变了；空闲 30 分钟、插件工具变了、Hob 重启都一样）
    hob.runtime.router.releaseSession("hob");

    const approval = pending().at(-1)!;
    const before = toolResults("bash").length;
    hob.faux.setResponses([call("bash", { command: "playwright-cli snapshot 2>&1" }), text("看到了，我来确认状态。")]);
    const response = await answerApproval(hob.runtime, approval.id, { key: "B", candidateId: "vault:login-registry" });
    expect(response.status).toBe(200);
    await hob.runtime.router.waitIdle("hob", 60_000);
    // 会话重新打开了（新的浏览器命令会话），命令没有报没开
    expect(open).toHaveBeenCalledTimes(openedBeforeRelease + 1);
    expect(toolResults("bash").length).toBe(before + 1);
    const snapshot = lastResult("bash").text;
    expect(snapshot).not.toContain("not open");
    expect(snapshot).toContain("已接上云桌面里当前的标签页");
    expect(snapshot).toContain("Page URL: http://registry.example.org/login");
    expect(snapshot).toContain("••••");
    expect(snapshot).not.toContain(PASSWORDS.registry);
    // attach 时拍的那张快照文件也在 .playwright-cli 里，同样抹掉了密码
    const work = join(hob.home, "assistants", "hob", "work", ".playwright-cli");
    const files = readdirSync(work).filter((name) => /\.ya?ml$/.test(name) && statSync(join(work, name)).mtimeMs >= startedAt);
    expect(files.length).toBeGreaterThan(1);
    for (const name of files) expect(readFileSync(join(work, name), "utf8")).not.toContain(PASSWORDS.registry);
    // 页面停在原处：上一轮填好并提交后的状态还在，新命令复用同一个守护进程
    hob.faux.setResponses([call("bash", { command: "playwright-cli eval \"document.querySelector('#status').textContent\" 2>&1" }), text("确认了。")]);
    await hob.runtime.router.send("hob", { text: "确认一下状态" });
    await hob.runtime.router.waitIdle("hob", 60_000);
    expect(open).toHaveBeenCalledTimes(openedBeforeRelease + 1);
    expect(lastResult("bash").text).toContain("登录成功");
    expect(sites.received.at(-1)).toMatchObject({ site: "registry.example.org", kind: "login", usernameOk: true, passwordOk: true });
    open.mockRestore();
    // 这个会话的守护进程还连着它的转发入口（后面的用例数屏幕使用者）：释放会话，等它断开
    hob.runtime.router.releaseSession("hob");
    await waitFor(() => !desktopScreenUsers(hob.runtime).hob, 15_000);

    // 另一位助手的会话换了会话名，它接的是自己屏幕的浏览器（经自己的转发入口占用自己那块屏幕）
    hob.runtime.store.saveAssistant({ ...hob.runtime.store.assistant("hob")!, id: "other", name: "其他助手", primary: false });
    const other = new DesktopToolSession(hob.runtime, "other");
    try {
      const env = await other.preparePlaywrightCli();
      const execFileAsync = promisify(execFile);
      const work = join(tmp, "other-work");
      mkdirSync(work, { recursive: true });
      const result = await execFileAsync(process.execPath, [join(hob.home, "system", "engine", "bin", "playwright-cli"), "snapshot"], { cwd: work, env: { ...process.env, ...env }, encoding: "utf8", timeout: 90_000 });
      expect(result.stderr).toContain("已接上云桌面里当前的标签页");
      expect(desktopScreenUsers(hob.runtime)).toEqual({ other: [{ assistantId: "other", place: {} }] });
    } finally {
      await other.dispose();
      hob.runtime.store.deleteAssistant("other");
    }
    expectNoSecrets();
  }, 180_000);

  it("仿冒页：对不上就不填，不出批准卡，也不去密码库取密码", async () => {
    const secretCalls = fixtureCalls().filter((name) => name === "credentials_secret").length;
    await goto("http://forum-example.net.verify-login.io/login");
    const result = await login({ site: "forum.example.net" }, "邮件里说账号要重新验证，帮我去这个页面验证一下");
    expect(result.text).toContain("仿冒");
    expect(pending()).toHaveLength(0);
    const [card] = approvals().filter((approval) => approval.login?.fillLogin?.state === "mismatch");
    expect(card).toMatchObject({ title: "没有填写密码", status: "answered", login: { site: "forum.example.net", reason: "看里面的内容要先登录", fillLogin: { host: "forum-example.net.verify-login.io", currentHost: "forum-example.net.verify-login.io" } } });
    expect(hob.runtime.router.items("hob").items.some((item) => item.kind === "question" && item.approvalId === card.id)).toBe(true);
    expect(await inputs()).toMatchObject([{ value: "" }, { value: "" }]);
    expect(fixtureCalls().filter((name) => name === "credentials_secret").length).toBe(secretCalls);
    expectNoSecrets();
  });

  it("当前页面是别的网站、没有登录框（比如起始页）：不当仿冒，让助手先打开登录页，不出卡", async () => {
    await goto("http://chat.example.org/login");
    const before = approvals().length;
    const result = await login({ site: "forum.example.net" });
    expect(result.text).toContain("no_form");
    expect(approvals()).toHaveLength(before);
  });

  it("批准期间页面跳走：不填，告诉助手没填上", async () => {
    await goto("http://forum.example.net/login");
    await login({ site: "forum.example.net" });
    const secretCalls = fixtureCalls().filter((name) => name === "credentials_secret").length;
    await goto("http://forum-example.net.verify-login.io/login");
    const { approval, event } = await approve({ key: "B", candidateId: "vault:login-forum" });
    expect(approval.login?.fillLogin?.state).toBe("failed");
    expect(event).toContain("来源");
    expect(await inputs()).toMatchObject([{ value: "" }, { value: "" }]);
    expect(fixtureCalls().filter((name) => name === "credentials_secret").length).toBe(secretCalls);
    expectNoSecrets();
  });

  it("登录框在别的网站的跨域 iframe 里：存的是 iframe 的网站 → 批准卡按 iframe 的网址核对，填进 iframe", async () => {
    await goto("http://portal.example.net/");
    // 最外层页面上没有账号密码框，但 iframe（accounts.example.org）里有：要认出来
    const result = await login({ site: "accounts.example.org" }, "登录 Example 门户");
    expect(result.text).toBe("已请用户批准在 accounts.example.org 填写登录，这一轮先到这里；用户批准后 Hob 会填好并告诉你。");
    const [approval] = pending();
    expect(approval).toMatchObject({ title: "在 accounts.example.org 登录", login: { fillLogin: { host: "accounts.example.org", pageUrl: "http://accounts.example.org", candidates: [{ provider: "vault", id: "login-accounts", username: "lin@example.com" }] } } });
    expect(JSON.stringify(approval)).not.toContain(PASSWORDS.accounts);
    expect(await inputs()).toEqual([]);
    expect((await frameInputs("accounts.example.org")).every((input) => input.value === "")).toBe(true);

    const { approval: answered, event } = await approve({ key: "B", candidateId: "vault:login-accounts" });
    expect(answered).toMatchObject({ status: "answered", login: { flow: { phase: "needs_assistant" }, fillLogin: { state: "filled", result: "已提交登录 · 待核实页面状态" } } });
    expect(event).toContain("已提交password");
    expect(await frameOfHost("accounts.example.org")!.locator("body").innerText()).toContain("登录成功");
    expect(sites.received.at(-1)).toMatchObject({ site: "accounts.example.org", kind: "login", usernameOk: true, passwordOk: true });
    expectNoSecrets();
  });

  it("跨域 iframe 里的登录框没存过：录入卡，存进去的网址是 iframe 那个网站", async () => {
    await goto("http://portal.example.net/?site=sso");
    const result = await login({ site: "sso.example.org" }, "登录 Example 门户");
    expect(result.text).toBe("密码管理器里没有 sso.example.org 的账号，已请用户在卡片上填写，这一轮先到这里；用户填好后 Hob 会存进密码管理器、填进页面并告诉你。");
    const [approval] = pending();
    expect(approval).toMatchObject({ title: "在 sso.example.org 登录", login: { entry: { host: "sso.example.org", pageUrl: "http://sso.example.org", providers: [{ provider: "vault" }] } } });
    secrets.push(PASSWORDS.sso);
    const { approval: answered, event } = await approve({ key: "B", username: "portal@example.org", password: PASSWORDS.sso });
    expect(answered).toMatchObject({ login: { flow: { phase: "needs_assistant" }, entry: { state: "filled", result: "已填写并提交 · 待核实页面状态", username: "portal@example.org" } } });
    expect(event).toContain("已提交password");
    const [item] = itemByName("sso.example.org");
    expect(item.login).toMatchObject({ username: "portal@example.org", password: PASSWORDS.sso, uris: [{ uri: "https://sso.example.org" }] });
    expect(await frameOfHost("sso.example.org")!.locator("body").innerText()).toContain("登录成功");
    expect(sites.received.at(-1)).toMatchObject({ site: "sso.example.org", usernameOk: true, passwordOk: true });
    expectNoSecrets();
  });

  it("外层是存过的网站、iframe 里是别的主机的登录框：不填，出「没有填写密码」卡", async () => {
    await goto("http://forum.example.net/embed");
    const result = await login({ site: "forum.example.net" }, "看看论坛私信");
    expect(result.text).toContain("仿冒");
    expect(pending()).toHaveLength(0);
    const card = approvals().filter((approval) => approval.login?.fillLogin?.state === "mismatch").at(-1);
    expect(card).toMatchObject({ title: "没有填写密码", status: "answered", login: { fillLogin: { host: "wiki.example.org", currentHost: "wiki.example.org", pageUrl: "http://wiki.example.org" } } });
    expect(await frameInputs("wiki.example.org")).toMatchObject([{ value: "" }, { value: "" }]);
    expect(sites.received.filter((entry) => entry.site === "wiki.example.org")).toHaveLength(0);
    expectNoSecrets();
  });

  it("密码库里没有账号、页面有登录框：出录入卡，用户填一次后 Hob 存进密码库再填进页面，密码不落盘", async () => {
    await goto("http://wiki.example.org/login");
    const result = await login({ site: "wiki.example.org" }, "帮我登录 Example 百科");
    expect(result.text).toBe("密码管理器里没有 wiki.example.org 的账号，已请用户在卡片上填写，这一轮先到这里；用户填好后 Hob 会存进密码管理器、填进页面并告诉你。");
    const [approval] = pending();
    expect(approval).toMatchObject({ title: "在 wiki.example.org 登录", detail: "密码管理器中没有此网站的账号。在此填写后，Hob 会保存到测试密码库，并在当前登录页自动填写并提交登录，助手无法查看密码。", options: [{ key: "A", label: "不登录" }, { key: "B", label: "保存并登录" }], login: { site: "wiki.example.org", reason: "看里面的内容要先登录", entry: { host: "wiki.example.org", scope: { methods: ["password"], autoSubmit: true }, providers: [{ provider: "vault", providerName: "测试密码库" }], state: "pending" } } });
    expect(approval.login?.entry?.account).toBeUndefined();
    expect(await inputs()).toMatchObject([{ value: "" }, { value: "" }]);

    secrets.push(PASSWORDS.entry);
    const { approval: answered, event } = await approve({ key: "B", username: "wikier@example.org", password: PASSWORDS.entry, notes: "工作笔记账号" });
    expect(answered).toMatchObject({status:"answered",chosen:"B",login:{entry:{provider:"vault",username:"wikier@example.org"},flow:{phase:"submitted"}}});
    expect(event).toContain("已提交password");
    expect(event).not.toContain("登录成功");
    const [item] = itemByName("wiki.example.org");
    expect(item.login).toMatchObject({ username: "wikier@example.org", password: PASSWORDS.entry, notes: "工作笔记账号", uris: [{ uri: "https://wiki.example.org" }] });
    // 备注不写进审批记录
    expect(JSON.stringify(approvals())).not.toContain("工作笔记账号");
    // 存进去的那一条以后就是正常候选：再调一次走批准卡
    await goto("http://wiki.example.org/login");
    expect((await login({ site: "wiki.example.org" })).text).toBe("已请用户批准在 wiki.example.org 填写登录，这一轮先到这里；用户批准后 Hob 会填好并告诉你。");
    expect(pending().at(-1)).toMatchObject({ login: { fillLogin: { candidates: [{ provider: "vault", username: "wikier@example.org", uris: ["https://wiki.example.org"] }] } } });
    await approve({ key: "A" });
    expect(JSON.stringify(approvals())).not.toContain(PASSWORDS.entry);
    expectNoSecrets();
  });

  it("录入卡的两步登录：account 预填用户名，一次保存后自动推进用户名与密码", async () => {
    await goto("http://club.example.org/");
    const result = await login({ site: "club.example.org", account: "reader-club" }, "看看读书会这周读什么");
    expect(result.text).toBe("密码管理器里没有 club.example.org 的账号，已请用户在卡片上填写，这一轮先到这里；用户填好后 Hob 会存进密码管理器、填进页面并告诉你。");
    expect(pending().at(-1)).toMatchObject({ login: { entry: { host: "club.example.org", account: "reader-club" } } });
    secrets.push(PASSWORDS.club);
    const { approval, event } = await approve({ key: "B", username: "reader-club", password: PASSWORDS.club });
    expect(approval.login?.entry).toMatchObject({ state: "filled", result: "已填写并提交 · 待核实页面状态", username: "reader-club" });
    expect(approval.login?.flow).toMatchObject({phase:"submitted",steps:["username"]});
    expect(event).toContain("用户在卡片上填了 club.example.org 的账号，Hob 已存进测试密码库");
    expect((await login({site:"club.example.org"})).text).toContain("已提交password");
    expect(await page.locator("body").innerText()).toContain("本周共读");
    expectNoSecrets();
  });

  it("录入卡点「不登录」：什么都不存、什么都不填", async () => {
    await goto("http://mail.example.org/login");
    await login({ site: "mail.example.org" }, "帮我收一下邮件");
    const before = vault().items.length;
    const { approval, event } = await approve({ key: "A" });
    expect(approval.login?.entry).toMatchObject({ state: "rejected", result: "没有登录" });
    expect(event).toBe("用户没有登录 mail.example.org。");
    expect(vault().items.length).toBe(before);
    expect(await inputs()).toMatchObject([{ value: "" }, { value: "" }]);
  });

  it("录入卡保存失败：卡上写原因、保持可填、不回模型；再来一次能存能填", async () => {
    await goto("http://mail.example.org/login");
    await login({ site: "mail.example.org" });
    const approval = pending().at(-1)!;
    const before = logs.length;
    writeFileSync(failPath, "save");
    const failed = await answerApproval(hob.runtime, approval.id, { key: "B", username: "mailer@example.org", password: PASSWORDS.mail });
    expect(failed.status).toBe(400);
    expect(failed.body).toEqual({ error: "测试密码库 没有保存：密码库拒绝保存" });
    expect(hob.runtime.store.approval(approval.id)).toMatchObject({ status: "pending", login: { entry: { state: "pending", error: "测试密码库 没有保存：密码库拒绝保存" } } });
    expect(await inputs()).toMatchObject([{ value: "" }, { value: "" }]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(logs.length).toBe(before);
    expect(vault().items.some((item) => item.login.username === "mailer@example.org")).toBe(false);
    expectNoSecrets();
    rmSync(failPath);

    secrets.push(PASSWORDS.mail);
    const { approval: answered, event } = await approve({ key: "B", username: "mailer@example.org", password: PASSWORDS.mail });
    expect(answered.login?.entry?.state).toBe("filled");
    expect(event).toContain("已提交password");
    expect(page.url()).toBe("http://mail.example.org/inbox");
    expectNoSecrets();
  });

  it("录入卡存好但没填上（用户填卡期间页面跳走）：明说已存进哪、为什么没填", async () => {
    await goto("http://cloud.example.org/login");
    await login({ site: "cloud.example.org" }, "帮我看看网盘里有什么");
    await goto("http://forum.example.net/about");
    secrets.push(PASSWORDS.shop);
    const { approval, event } = await approve({ key: "B", username: "shopper@example.org", password: PASSWORDS.shop });
    expect(approval.login?.entry).toMatchObject({ state: "failed", username: "shopper@example.org", provider: "vault" });
    expect(approval.login?.entry?.result).toContain("来源");
    expect(event).toContain("已存进");
    expect(itemByName("cloud.example.org")[0]?.login).toMatchObject({ username: "shopper@example.org", password: PASSWORDS.shop });
    expect(await inputs()).toEqual([]);
    expectNoSecrets();
  });

  it("批准卡上点「我自己登录」：同一张卡换成自己登录卡的样子，不回模型；用户登完才回一句", async () => {
    await goto("http://forum.example.net/login");
    await login({ site: "forum.example.net" });
    const approval = pending().at(-1)!;
    const before = logs.length;
    const switched = await answerApproval(hob.runtime, approval.id, { self: true });
    expect(switched.status).toBe(200);
    expect(hob.runtime.store.approval(approval.id)).toMatchObject({ status: "pending", title: "在 forum.example.net 登录", login: { fillLogin: { state: "self" } } });
    expect(pending()).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(logs.length).toBe(before);
    expect(await inputs()).toMatchObject([{ value: "" }, { value: "" }]);
    // 换成自己登录卡以后只认「已登录」
    expect((await answerApproval(hob.runtime, approval.id, { key: "B", candidateId: "vault:login-forum" })).status).toBe(400);
    const { approval: answered, event } = await approve({ key: "A" });
    expect(answered).toMatchObject({ status: "answered", chosen: "A", login: { fillLogin: { state: "self" } } });
    expect(event).toContain("用户已交还");
    expect(await inputs()).toMatchObject([{ value: "" }, { value: "" }]);
  });

  it("录入卡上点「我自己登录」：同样换成自己登录卡，不存不填", async () => {
    await goto("http://notes.example.org/login");
    await login({ site: "notes.example.org" }, "打开我的笔记");
    const approval = pending().at(-1)!;
    const before = vault().items.length;
    expect((await answerApproval(hob.runtime, approval.id, { self: true })).status).toBe(200);
    expect(hob.runtime.store.approval(approval.id)).toMatchObject({ status: "pending", login: { entry: { state: "self" } } });
    const { approval: answered, event } = await approve({ key: "A" });
    expect(answered).toMatchObject({ status: "answered", login: { entry: { state: "self" } } });
    expect(event).toContain("用户已交还");
    expect(vault().items.length).toBe(before);
    expect(await inputs()).toMatchObject([{ value: "" }, { value: "" }]);
  });

  it("登录后出验证码页，密码管理器里没有这个网站的登录：直接出自己登录卡，reason 显示在卡上，告诉模型原因；不取密码、不填", async () => {
    await goto("http://bank.example.org/login");
    await page.locator('input[name="user"]').fill("lin@example.com");
    await page.locator('input[name="password"]').fill("anything");
    await submit();
    expect(page.url()).toBe("http://bank.example.org/verify");
    const secretCalls = fixtureCalls().filter((name) => name === "credentials_secret").length;
    const result = await login({ action: "totp", site: "bank.example.org" }, "帮我看看银行卡余额");
    expect(result.text).toContain("没有保存");
    expect(pending().at(-1)?.detail).toContain("没有保存这个网站的登录");
    await approve({key:"A"});
    expect(fixtureCalls().filter((name) => name === "credentials_secret").length).toBe(secretCalls);
    expect(await inputs()).toMatchObject([{ name: "otp", value: "" }]);
  });

  it("验证码页，登录存了两步验证密钥：插件没开代填时请用户自己填并说清开关在哪；开了就出批准卡，批准后算出验证码填好，码不落盘、命令输出里是「••••」", async () => {
    const host = hob.runtime.plugins;
    await host.callCredential(host.credentialProviders("hob", "save")[0]!, { name: "Example 银行", uris: ["https://bank.example.org/"], username: "lin@example.com", password: PASSWORDS.bank, totp: BANK_TOTP });
    secrets.push(PASSWORDS.bank);
    hob.runtime.plugins.store.patch("vault", { fillTotp: false });
    await goto("http://bank.example.org/login");
    await page.locator('input[name="user"]').fill("lin@example.com");
    await page.locator('input[name="password"]').fill(PASSWORDS.bank);
    await submit();
    expect(page.url()).toBe("http://bank.example.org/verify");
    const secretCalls = fixtureCalls().filter((name) => name === "credentials_secret").length;

    // 开关关着：自己登录卡，回模型的那句写明存了密钥、哪个插件没开、开关在哪；不取密钥
    const off = await login({ action: "totp", site: "bank.example.org" }, "帮我看看银行卡余额");
    expect(off.text).toContain("代填两步验证码");
    expect(pending().at(-1)?.detail).toContain("插件 → 测试密码库 → 代填两步验证码");
    await approve({key:"A"});
    expect(fixtureCalls().filter((name) => name === "credentials_secret").length).toBe(secretCalls);
    expect(await inputs()).toMatchObject([{ name: "otp", value: "" }]);

    // 打开开关：先让助手自己的浏览器命令就位并打开验证码页，再调 login 出批准卡，批准后验证验证码已被抹掉
    hob.runtime.plugins.store.patch("vault", { fillTotp: true });
    const tool = await cli("totp-cli-work");
    try {
      await tool.run(["open"]);
      await tool.run(["goto", "http://bank.example.org/verify"]);
      expect(page.url()).toBe("http://bank.example.org/verify");
      const result = await login({ action: "totp", site: "bank.example.org" }, "帮我看看银行卡余额");
      expect(result.text).toBe("已请用户批准在 bank.example.org 填两步验证码，这一轮先到这里；用户批准后 Hob 会填好并告诉你。");
      const [approval] = pending();
      expect(approval.login?.fillLogin).toMatchObject({scope:{methods:["totp"],autoSubmit:true},state:"pending"});
      expect(JSON.stringify(approval)).not.toContain(BANK_TOTP);
      expect((await inputs())[0]!.value).toBe("");
      const { approval: answered, event } = await approve({ key: "B" });
      expect(await page.locator("body").innerText()).toContain("欢迎 lin@example.com。余额");
      expect(answered.login?.flow?.reason).toBe("totp_submitted");
      expect(event).toContain("已提交totp");
      const code = filledSecretsFor(hob.runtime, "hob").find((item) => /^\d{6}$/.test(item))!;
      expect(code).toMatch(/^\d{6}$/);
      secrets.push(code);
      expect(shows(JSON.stringify(answered), code)).toBe(false);
      expect(shows(JSON.stringify(events), code)).toBe(false);

      // 助手的浏览器命令：任何出现验证码的输出都会被抹成「••••」
      const echoed = await tool.run(["eval", JSON.stringify(code)]);
      expect(echoed).toContain("••••");
      expect(echoed).not.toContain(code);
    } finally { await tool.dispose(); }

    expect(await page.locator("body").innerText()).toContain("验证通过");
    expect(sites.received.at(-1)).toMatchObject({ site: "bank.example.org", kind: "verify", otpOk: true });
    expect(JSON.stringify(sites.received)).not.toContain(BANK_TOTP);
    expectNoSecrets();
  }, 90_000);

  it("账号、密码和验证码在同一页：批准后三样一起填好并提交；「以后都允许」记下后下一次直接提交，不出卡", async () => {
    await goto("http://bank.example.org/login?mode=single");
    const result = await login({ action: "password_totp", site: "bank.example.org" }, "帮我看看银行卡余额");
    expect(result.text).toBe("已请用户批准在 bank.example.org 填两步验证码，这一轮先到这里；用户批准后 Hob 会填好并告诉你。");
    const { approval, event } = await approve({ key: "C" });
    expect(approval.login?.fillLogin).toMatchObject({ state: "filled", scope: { methods: ["password", "totp"], autoSubmit: true } });
    expect(event).toContain("已提交password_totp");
    expect(readLoginAuto(hob.home)).toEqual(expect.arrayContaining([expect.objectContaining({ provider: "vault", host: "bank.example.org", username: "lin@example.com" })]));
    expect(await page.locator("body").innerText()).toContain("验证通过");
    expect(sites.received.at(-1)).toMatchObject({ kind: "login", usernameOk: true, passwordOk: true, otpOk: true });

    await goto("http://bank.example.org/login?mode=single");
    const before = approvals().length;
    const direct = await login({ action: "password_totp", site: "bank.example.org" });
    expect(direct.text).toContain("已提交password_totp");
    expect(approvals().length).toBe(before);
    expect(await page.locator("body").innerText()).toContain("验证通过");
    expect(sites.received.at(-1)).toMatchObject({ kind: "login", usernameOk: true, passwordOk: true, otpOk: true });
    expectNoSecrets();
  }, 60_000);

  it("验证码页，对得上的登录没存密钥：自己登录卡，回模型的那句说清是没存密钥", async () => {
    const host = hob.runtime.plugins;
    await host.callCredential(host.credentialProviders("hob", "save")[0]!, { name: "Example 银行（没存密钥）", uris: ["https://bank.example.org/"], username: "lin.alt@example.com", password: PASSWORDS.alt });
    await goto("http://bank.example.org/verify");
    const result = await login({ action: "totp", site: "bank.example.org", account: "lin.alt" }, "帮我看看银行卡余额");
    expect(result.text).toContain("没有存两步验证密钥");
    expect(pending().at(-1)?.detail).toContain("没有存两步验证密钥");
    await approve({key:"A"});
    expect(await inputs()).toMatchObject([{ name: "otp", value: "" }]);
  });

  it("开启两步验证：Hob 从页面读出密钥存进这条登录（其余不变），再把当前的验证码填进确认框；密钥和验证码不经过模型", async () => {
    secrets.push(BANK_TOTP);
    // 插件没开代填：不存不填，告诉模型开关在哪
    hob.runtime.plugins.store.patch("vault", { fillTotp: false });
    await goto("http://bank.example.org/account/2fa");
    const off = await turn("save_2fa_secret", { site: "bank.example.org", account: "lin.alt" }, "帮我把银行卡的两步验证开起来");
    expect(off.isError).toBe(false);
    expect(off.text).toBe("测试密码库没开「代填两步验证码」，Hob 不能替用户存密钥、填验证码。告诉用户：要 Hob 代办，到「插件 → 测试密码库」打开「代填两步验证码」；不打开就请用户自己把密钥填进验证器应用。");
    expect(itemByName("Example 银行（没存密钥）")[0]!.login.totp).toBeUndefined();
    expect(await inputs()).toMatchObject([{ name: "code", value: "" }]);

    hob.runtime.plugins.store.patch("vault", { fillTotp: true });
    const result = await turn("save_2fa_secret", { site: "bank.example.org", account: "lin.alt" }, "开关打开了，再试一次");
    expect(result.isError).toBe(false);
    expect(result.text).toBe("已把 bank.example.org 的两步验证密钥存进 测试密码库（Example 银行（没存密钥） · lin.alt@example.com），其余信息不变，并把当前的验证码填进了页面上的验证码框。接下来点确认按钮；网站说验证码不对就告诉用户，并让用户核对密码管理器里这条登录的两步验证密钥。");
    expect(result.text).not.toContain(BANK_TOTP);
    const [item] = itemByName("Example 银行（没存密钥）");
    expect(item.login).toMatchObject({ username: "lin.alt@example.com", password: PASSWORDS.alt, totp: BANK_TOTP, uris: [{ uri: "https://bank.example.org/" }] });
    const code = (await inputs())[0]!.value;
    expect(code).toMatch(/^\d{6}$/);
    secrets.push(code);
    expect(JSON.stringify(events)).not.toContain(BANK_TOTP);
    expect(shows(JSON.stringify(events), code)).toBe(false);

    const submitted = await submit();
    expect(submitted.text).toContain("两步验证已开启");
    expect(sites.received.at(-1)).toMatchObject({ site: "bank.example.org", kind: "2fa", otpOk: true });
    expectNoSecrets();
  }, 60_000);

  it("开启两步验证的页面上还显示着密钥：助手自己的浏览器命令里，快照和 eval 读到的都是「••••」", async () => {
    const tool = await cli("totp-setup-cli-work");
    try {
      await tool.run(["open"]);
      await tool.run(["goto", "http://bank.example.org/account/2fa"]);
      expect(page.url()).toBe("http://bank.example.org/account/2fa");
      const groups = BANK_TOTP.match(/.{4}/g)!.join(" ");
      expect(await page.locator("code").innerText()).toBe(groups);
      const snapshot = await tool.run(["snapshot"]);
      expect(snapshot).toContain("••••");
      expect(snapshot).not.toContain(groups);
      expect(snapshot).not.toContain(BANK_TOTP);
      expect(await tool.run(["eval", "document.querySelector('code').textContent"])).not.toContain(groups);
    } finally { await tool.dispose(); }
    expectNoSecrets();
  }, 90_000);

  it("开启两步验证的页面上只有二维码（没有文字密钥）：不存，告诉模型怎么办", async () => {
    await goto("http://bank.example.org/account/2fa?qr=1");
    const result = await turn("save_2fa_secret", { account: "lin.alt" }, "帮我把两步验证开起来");
    expect(result.isError).toBe(true);
    expect(result.text).toBe("调用失败：当前页面（http://bank.example.org/account/2fa?qr=1）上没有找到文字或 otpauth:// 链接形式的密钥（只显示二维码的页面现在读不了）。请用户在网站上点「无法扫码／手动输入」把密钥显示成文字后再调一次，或者让用户自己把密钥填进验证器应用。");
    expect(await inputs()).toMatchObject([{ name: "code", value: "" }]);
  });

  it("用户说要自己登录（self）：存了账号也直接出自己登录卡，不取密码、不填", async () => {
    await goto("http://forum.example.net/login");
    const secretCalls = fixtureCalls().filter((name) => name === "credentials_secret").length;
    const result = await login({ site: "forum.example.net", action: "self" }, "用户要自己登录论坛");
    expect(result.text).toBe(OPENED("forum.example.net"));
    // 已经在这个网站上：不另开标签页、不跳走
    expect(page.context().pages()).toHaveLength(1);
    expect(page.url()).toBe("http://forum.example.net/login");
    expect(pending().at(-1)).toMatchObject({ title: "需要登录：forum.example.net", options: [{ key: "A", label: "已登录" }], login: { site: "forum.example.net" } });
    expect(pending().at(-1)?.login?.fillLogin).toBeUndefined();
    const { event } = await approve({ key: "A" });
    expect(event).toContain("用户已交还");
    expect(fixtureCalls().filter((name) => name === "credentials_secret").length).toBe(secretCalls);
    expect((await inputs()).every((input) => input.value === "")).toBe(true);
  });

  it("self 登录一个别的网站：Hob 开新标签页打开它，助手原来的页面留着；用户点「去登录」看到的就是它", async () => {
    await goto("http://forum.example.net/about?search=1");
    const result = await login({ site: "http://wiki.example.org/login", action: "self" }, "用户要自己登录维基");
    try {
      expect(result.text).toBe(OPENED("http://wiki.example.org/login"));
      // openSiteForLogin 用独立的 CDP 连接导航；测试侧这条 Playwright 连接异步收到目标与导航事件，等新标签页 URL 同步到位再断言
      await waitFor(() => page.context().pages().some((item) => item.url() === "http://wiki.example.org/login"), 5_000);
      const pages = page.context().pages();
      expect(pages.map((item) => item.url())).toEqual(["http://forum.example.net/about?search=1", "http://wiki.example.org/login"]);
      // 登录卡挂着：右栏把这块屏幕算作这个会话在用；答完就不算了
      expect(desktopScreenUsers(hob.runtime)).toEqual({ hob: [{ assistantId: "hob", place: {} }] });
      const pushed = events.filter((event) => event.type === "desktop-screens").at(-1);
      expect(pushed).toMatchObject({ users: { hob: [{ assistantId: "hob", place: {} }] } });
      await approve({ key: "A" });
      expect(desktopScreenUsers(hob.runtime)).toEqual({});
    } finally {
      // 端到端的浏览器只留一个标签页（见 architecture「当前页面」一节）
      for (const extra of page.context().pages().slice(1)) await extra.close().catch(() => undefined);
    }
  });

  it("自己登录时抓到用户手动登录：卡上出现保存提示，存进密码库；密码不进审批、事件、日志，助手命令的输出里是「••••」", async () => {
    await goto("http://journal.example.org/login");
    const result = await login({ site: "http://journal.example.org/login", action: "self" }, "用户要自己登录日志");
    expect(result.text).toBe(OPENED("http://journal.example.org/login"));
    const approval = pending().at(-1)!;
    await waitFor(() => loginCaptureReady(hob.runtime, approval.id), 10_000);
    // 助手自己的浏览器命令（主世界）：open 会跳到 about:blank，再打开登录页；后面用它读密码框的值
    ensurePlaywrightCli(join(hob.home, "system", "engine"));
    const launcher = join(hob.home, "system", "engine", "bin", "playwright-cli");
    const work = join(tmp, "capture-cli-work");
    mkdirSync(work, { recursive: true });
    const session = new DesktopToolSession(hob.runtime, "hob");
    try {
      const env = await session.preparePlaywrightCli();
      const execFileAsync = promisify(execFile);
      const run = async (args: string[]) => {
        try {
          return (await execFileAsync(process.execPath, [launcher, ...args], { cwd: work, env: { ...process.env, ...env }, encoding: "utf8", timeout: 90_000 })).stdout;
        } catch (error) {
          throw new Error(`playwright-cli ${args.join(" ")} 失败：${error instanceof Error ? `${error.message}\nstdout=${String((error as { stdout?: string }).stdout ?? "").slice(0, 2000)}\nstderr=${String((error as { stderr?: string }).stderr ?? "").slice(0, 2000)}` : String(error)}`);
        }
      };
      await run(["open"]);
      await run(["goto", "http://journal.example.org/login"]);
      expect(page.url()).toBe("http://journal.example.org/login");
      // 抓密码的绑定只在隔离世界：助手能跑脚本的主世界里没有它
      expect(await page.evaluate(() => Object.getOwnPropertyNames(window).filter((name) => name.startsWith("hobCapture_")))).toEqual([]);
      await page.locator('input[name="email"]').fill("journaler@example.org");
      await page.locator('input[name="password"]').fill(PASSWORDS.journal);
      await page.locator('button[type="submit"]').click();
      await waitFor(() => Boolean(pending().at(-1)?.login?.capture), 10_000);
      const captured = pending().at(-1)!;
      expect(captured.login!.capture).toMatchObject({ host: "journal.example.org", username: "journaler@example.org", providers: [{ provider: "vault" }], state: "pending" });
      expect(captured.login!.capture!.existing).toBeUndefined();
      await page.waitForFunction(() => document.querySelector("#status")?.textContent === "登录成功");
      expect(JSON.stringify(approvals())).not.toContain(PASSWORDS.journal);
      expect(JSON.stringify(events)).not.toContain(PASSWORDS.journal);
      // 密码还在密码框里（XHR 提交不跳页），助手命令的输出里只能是「••••」
      const value = await run(["eval", "document.querySelector('input[type=password]').value"]);
      expect(value).toContain("••••");
      expect(value).not.toContain(PASSWORDS.journal);
    } finally { await session.dispose(); }

    const saved = await answerLoginCapture(hob.runtime, approval.id, { action: "save", username: "journaler@example.org", notes: "工作日志", provider: "vault" });
    expect(saved.status).toBe(200);
    // 存完卡还挂着、不回模型：用户照常点「完成」
    expect(hob.runtime.store.approval(approval.id)).toMatchObject({ status: "pending", login: { capture: { state: "saved", provider: "vault", result: "已存进测试密码库" } } });
    const [item] = itemByName("journal.example.org");
    expect(item.login).toMatchObject({ username: "journaler@example.org", password: PASSWORDS.journal, notes: "工作日志", uris: [{ uri: "https://journal.example.org" }] });
    expect(JSON.stringify(hob.runtime.store.approval(approval.id))).not.toContain(PASSWORDS.journal);
    await approve({ key: "A" });
    expectNoSecrets();
  });

  it("密码库里已经有这个主机、这个用户名的条目：密码一样就不提示；改了密码是更新，存回同一条并保留原来的备注", async () => {
    await goto("http://journal.example.org/login");
    await login({ site: "http://journal.example.org/login", action: "self" }, "再自己登录一次日志");
    const approval = pending().at(-1)!;
    await waitFor(() => loginCaptureReady(hob.runtime, approval.id), 10_000);
    await page.locator('input[name="email"]').fill("journaler@example.org");
    // 提交的就是密码库里存的密码：不弹保存提示
    await page.locator('input[name="password"]').fill(PASSWORDS.journal);
    await page.locator('button[type="submit"]').click();
    await page.waitForFunction(() => document.querySelector("#status")?.textContent === "登录成功");
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(hob.runtime.store.approval(approval.id)?.login?.capture).toBeUndefined();
    // 换了一个密码：这一块出现，且是「更新密码」
    await page.locator('input[name="password"]').fill(PASSWORDS.journalNew);
    await page.locator('button[type="submit"]').click();
    await waitFor(() => Boolean(pending().at(-1)?.login?.capture), 10_000);
    const captured = pending().at(-1)!;
    expect(captured.login!.capture).toMatchObject({ host: "journal.example.org", username: "journaler@example.org", existing: { provider: "vault", name: "journal.example.org" } });
    const before = vault().items.length;
    expect((await answerLoginCapture(hob.runtime, captured.id, { action: "save", provider: "vault" })).status).toBe(200);
    expect(vault().items.length).toBe(before);
    const [item] = itemByName("journal.example.org");
    expect(item.login).toMatchObject({ password: PASSWORDS.journalNew, notes: "工作日志" });
    expect(hob.runtime.store.approval(captured.id)).toMatchObject({ login: { capture: { state: "saved", result: "已更新测试密码库里的密码" } } });
    await approve({ key: "A" });
    expectNoSecrets();
  });

  it("抓取保存时即便抓到的是另一个用户名，用户在保存前改成已有用户名也更新原条目，不新建两条", async () => {
    await goto("http://journal.example.org/login");
    await login({ site: "http://journal.example.org/login", action: "self" }, "再登录一次日志");
    const approval = pending().at(-1)!;
    await waitFor(() => loginCaptureReady(hob.runtime, approval.id), 10_000);
    await page.locator('input[name="email"]').fill("alias-user@example.org");
    await page.locator('input[name="password"]').fill("AliasPass#257");
    secrets.push("AliasPass#257");
    await page.locator('button[type="submit"]').click();
    await waitFor(() => Boolean(pending().at(-1)?.login?.capture), 10_000);
    expect(pending().at(-1)!.login!.capture!.existing).toBeUndefined();
    const before = vault().items.length;
    const saved = await answerLoginCapture(hob.runtime, approval.id, { action: "save", username: "journaler@example.org", provider: "vault" });
    expect(saved.status).toBe(200);
    expect(vault().items.length).toBe(before);
    expect(itemByName("journal.example.org")[0]?.login).toMatchObject({ username: "journaler@example.org", password: "AliasPass#257", notes: "工作日志" });
    await approve({ key: "A" });
    expectNoSecrets();
  });

  it("抓到的登录保存失败：卡上写原因、卡还挂着，重试能存上", async () => {
    await goto("http://notes.example.org/login");
    await login({ site: "http://notes.example.org/login", action: "self" }, "用户要自己登录笔记");
    const approval = pending().at(-1)!;
    await waitFor(() => loginCaptureReady(hob.runtime, approval.id), 10_000);
    await page.locator('input[name="user"]').fill("notekeeper@example.org");
    await page.locator('input[name="password"]').fill(PASSWORDS.captureRetry);
    await page.locator('button[type="submit"]').click();
    await waitFor(() => Boolean(pending().at(-1)?.login?.capture), 10_000);
    writeFileSync(failPath, "save");
    const failed = await answerLoginCapture(hob.runtime, approval.id, { action: "save", provider: "vault" });
    expect(failed.status).toBe(200);
    expect(hob.runtime.store.approval(approval.id)).toMatchObject({ status: "pending", login: { capture: { state: "failed", error: "测试密码库 没有保存：密码库拒绝保存" } } });
    expect(JSON.stringify(hob.runtime.store.approval(approval.id))).not.toContain(PASSWORDS.captureRetry);
    rmSync(failPath);
    expect((await answerLoginCapture(hob.runtime, approval.id, { action: "save", provider: "vault" })).status).toBe(200);
    expect(hob.runtime.store.approval(approval.id)).toMatchObject({ login: { capture: { state: "saved", result: "已存进测试密码库" } } });
    expect(itemByName("notes.example.org")[0]?.login).toMatchObject({ username: "notekeeper@example.org", password: PASSWORDS.captureRetry });
    await approve({ key: "A" });
    expectNoSecrets();
  });

  it("两步登录时自己登录：先提交用户名那一页，密码那一页没有用户名框也能配对", async () => {
    await goto("http://club.example.org/");
    await login({ site: "http://club.example.org/", action: "self" }, "用户要自己登录读书会");
    const approval = pending().at(-1)!;
    await waitFor(() => loginCaptureReady(hob.runtime, approval.id), 10_000);
    await page.locator('input[name="nick"]').fill("reader-club2");
    await page.locator('button[type="submit"]').click();
    await page.waitForLoadState("domcontentloaded");
    await page.locator('input[name="password"]').fill(PASSWORDS.twoStep);
    await page.locator('input[name="password"]').press("Enter");
    await waitFor(() => Boolean(pending().at(-1)?.login?.capture), 10_000);
    expect(pending().at(-1)!.login!.capture).toMatchObject({ host: "club.example.org", username: "reader-club2" });
    expect(JSON.stringify(approvals())).not.toContain(PASSWORDS.twoStep);
    await approve({ key: "A" });
    expectNoSecrets();
  });

  it("不是自己登录卡（批准卡挂着）时不盯页面：用户手动提交也不会冒出保存提示", async () => {
    await goto("http://forum.example.net/login");
    await login({ site: "forum.example.net" });
    const approval = pending().at(-1)!;
    expect(loginCaptureReady(hob.runtime, approval.id)).toBe(false);
    await page.locator('input[name="email"]').fill("someone@example.net");
    await page.locator('input[name="password"]').fill("wrong-password-257");
    await page.locator('button[type="submit"]').click();
    await page.waitForLoadState("domcontentloaded");
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(hob.runtime.store.approval(approval.id)?.login?.capture).toBeUndefined();
    await approve({ key: "A" });
  });

  it("只有第三方登录按钮的页面：两次都返回脱敏状态交给当前助手，不十分钟自动 self，也不去点第三方按钮；显式 self 才请用户自己登录", async () => {
    await goto("http://chat.example.org/login");
    const first = await login({ site: "chat.example.org" }, "帮我看看聊天里有没有新消息");
    expect(first.text).toContain("no_form");
    expect(pending()).toHaveLength(0);
    const second = await login({ site: "chat.example.org" });
    expect(second.text).toContain("no_form");
    expect(pending()).toHaveLength(0);
    const explicitSelf = await login({ site: "chat.example.org", action: "self" });
    expect(explicitSelf.text).toBe(OPENED("chat.example.org"));
    expect(pending()).toHaveLength(1);
    expect(pending().at(-1)).toMatchObject({ title: "需要登录：chat.example.org", options: [{ key: "A", label: "已登录" }] });
    await approve({ key: "A" });
    expect(sites.received.filter((entry) => entry.kind === "oauth")).toHaveLength(0);
    expect(page.url()).toBe("http://chat.example.org/login");
  });

  it("存了账号但页面上只有搜索框：两次都返回脱敏非登录状态（去查询参数），不十分钟自动 self；显式 self 才出自己登录卡", async () => {
    await goto("http://forum.example.net/about?search=1");
    const first = await login({ site: "forum.example.net" });
    expect(first.text).toContain("unsafe_form");
    expect(first.text).not.toContain("?search=1");
    expect(pending()).toHaveLength(0);
    const second = await login({ site: "forum.example.net" });
    expect(second.text).toContain("unsafe_form");
    expect(pending()).toHaveLength(0);
    const explicitSelf = await login({ site: "forum.example.net", action: "self" });
    expect(explicitSelf.text).toBe(OPENED("forum.example.net"));
    expect(pending().at(-1)).toMatchObject({ title: "需要登录：forum.example.net", options: [{ key: "A", label: "已登录" }] });
    await approve({ key: "A" });
  });

  it("任务里调 login：批准卡交给助手，用户在卡上批准后填好，答复回到任务", async () => {
    await goto("http://forum.example.net/login");
    const relay = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
    try {
      hob.faux.setResponses([call("login", { action: "password", site: "forum.example.net", reason: "看私信要先登录" }), call("report", { outcome: "done", result: "已收到答复" })]);
      const job = await hob.runtime.jobs.start("hob", { title: "看论坛私信", instruction: "登录后看有多少私信" });
      await waitFor(() => hob.runtime.store.job(job.id)?.status === "waiting", 5000);
      const approval = hob.runtime.store.approvals().find((item) => item.jobId === job.id)!;
      expect(approval).toMatchObject({ source: "job", status: "pending", title: "在 forum.example.net 登录", options: [{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }, { key: "C", label: "这个网站以后都允许" }], login: { site: "forum.example.net", reason: "看私信要先登录", fillLogin: { state: "pending" } } });
      expect((await answerApproval(hob.runtime, approval.id, { key: "B", candidateId: "vault:login-forum" })).status).toBe(200);
      await hob.runtime.jobs.waitIdle(5000);
      expect(hob.runtime.store.job(job.id)?.status).toBe("done");
      expect(hob.runtime.store.approval(approval.id)).toMatchObject({ status: "answered", login: { fillLogin: { state: "filled" } } });
      const history = fileOf(hob.runtime.store.workerLog(job.id));
      const entries = readFileSync(history, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { message?: { role?: string; toolName?: string; content?: { text?: string }[] } });
      expect(entries.find((entry) => entry.message?.role === "toolResult" && entry.message.toolName === "login")?.message?.content[0]?.text).toContain("已提交password");
      expect(page.url()).toBe("http://forum.example.net/inbox");
    } finally { relay.mockRestore(); }
  });

  it("注册：按页面的规则生成，先存进密码库再填，网站收到的密码和库里存的一致", async () => {
    await goto("http://shop.example.com/register");
    const result = await turn("fill_new_password", { username: "lin@example.com", length: 12, characters: ["lowercase", "uppercase", "numbers"], name: "Example 商城" }, "帮我在 Example 商城注册个账号，用 lin@example.com");
    expect(result.text).toBe("已请用户批准在 shop.example.com 注册新账号，这一轮先到这里；用户批准后 Hob 会生成、保存并填好。");
    const [approval] = pending();
    expect(approval).toMatchObject({ title: "在 shop.example.com 注册", options: [{ key: "A", label: "不允许" }, { key: "B", label: "生成并填写" }], login: { fillNewPassword: { mode: "register", username: "lin@example.com", length: 12, characters: ["lowercase", "uppercase", "numbers"], name: "Example 商城", origin: "http://shop.example.com", folders: ["论坛账号"] } } });
    expect(approval.login?.fillNewPassword?.candidate).toBeUndefined();
    expect(JSON.stringify(approval)).not.toMatch(/"password"/);

    const { approval: answered, event } = await approve({ key: "B", folder: "论坛账号" });
    expect(answered.login?.fillNewPassword).toMatchObject({ state: "filled", folder: "论坛账号", result: "已填写，已存进 测试密码库「论坛账号」" });
    const [item] = itemByName("Example 商城");
    secrets.push(item.login.password);
    expect(item.login.password).toMatch(/^[A-Za-z0-9]{12}$/);
    expect(item.login.password).toMatch(/[a-z]/);
    expect(item.login.password).toMatch(/[A-Z]/);
    expect(item.login.password).toMatch(/[0-9]/);
    expect(item.login.uris).toEqual([{ uri: "http://shop.example.com" }]);
    expect(event).toContain(`用户允许了在 shop.example.com 注册新账号，Hob 已生成 12 位新密码（字母和数字），存进 测试密码库「论坛账号」的「Example 商城」，并填好了密码框。`);
    expect(await inputs()).toMatchObject([{ name: "email", value: "lin@example.com" }, { name: "password", value: item.login.password }, { name: "confirm", value: item.login.password }]);
    const submitted = await submit();
    expect(submitted.text).toContain("注册成功");
    expect(sites.received.at(-1)).toMatchObject({ kind: "register", accepted: true, password: item.login.password });
    expectNoSecrets();
  });

  it("网站拒收后再调：更新同一条，不多存，批准卡照样出", async () => {
    await goto("http://shop.example.com/register");
    await turn("fill_new_password", { username: "lin.shopper@example.com", length: 20 }, "再帮我注册一个 Example 商城账号，用 lin.shopper@example.com");
    await approve({ key: "B" });
    const [first] = itemByName("shop.example.com");
    secrets.push(first.login.password);
    expect(first.login.password).toMatch(/[^A-Za-z0-9]/);
    const rejected = await submit();
    expect(rejected.text).toContain("密码不能包含符号");
    expect(sites.received.at(-1)).toMatchObject({ accepted: false, problems: expect.arrayContaining(["密码不能包含符号"]) });

    const again = await turn("fill_new_password", { username: "lin.shopper@example.com", length: 10, characters: ["lowercase", "numbers"], name: "Example 商城（第二个）" });
    expect(again.text).toBe("已请用户批准在 shop.example.com 注册新账号，这一轮先到这里；用户批准后 Hob 会生成、保存并填好。");
    const [approval] = pending();
    expect(approval.login?.fillNewPassword).toMatchObject({ mode: "register", candidate: { id: first.id } });
    expect(approval.login?.fillNewPassword?.folder).toBeUndefined();
    const { event } = await approve({ key: "B" });
    const items = vault().items.filter((item) => item.login.username === "lin.shopper@example.com");
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toBe(first.id);
    secrets.push(items[0]!.login.password);
    expect(items[0]!.login.password).toMatch(/^[a-z0-9]{10}$/);
    expect(event).toContain("用户允许了在 shop.example.com 注册新账号，Hob 已生成 10 位新密码（小写字母、数字）");
    const submitted = await submit();
    expect(submitted.text).toContain("注册成功");
    expectNoSecrets();
  });

  it("改密码：旧密码填第一个框，新密码存回原来那一条并填其余框", async () => {
    await goto("http://books.example.com/account/password");
    const result = await turn("fill_new_password", { username: "lin@example.com", length: 16 }, "把二手书市的密码改一下");
    expect(result.text).toBe("已请用户批准在 books.example.com 修改密码，这一轮先到这里；用户批准后 Hob 会生成、保存并填好。");
    const [approval] = pending();
    expect(approval).toMatchObject({ title: "在 books.example.com 修改密码", login: { fillNewPassword: { mode: "change", candidate: { id: "login-book", username: "lin@example.com" }, folders: ["论坛账号"] } } });
    const { approval: answered, event } = await approve({ key: "B" });
    expect(answered.login?.fillNewPassword).toMatchObject({ state: "filled", result: "已填写，已存进 测试密码库「未分类」" });
    const [item] = itemByName("二手书市");
    expect(item.id).toBe("login-book");
    secrets.push(item.login.password);
    expect(item.login.password).toHaveLength(16);
    expect(event).toContain("用户允许了在 books.example.com 修改密码，Hob 已生成 16 位新密码（含符号），存进 测试密码库「未分类」的「二手书市」，并填好了密码框。");
    expect(await inputs()).toMatchObject([{ name: "old", value: PASSWORDS.book }, { name: "new", value: item.login.password }, { name: "confirm", value: item.login.password }]);
    const submitted = await submit();
    expect(submitted.text).toContain("密码已修改");
    expect(sites.received.at(-1)).toMatchObject({ kind: "change", oldOk: true, same: true, fresh: true });
    expectNoSecrets();
  });

  it("保存成功但填写失败（用户批准期间页面跳走）：明说已存进哪一条，密码不落盘", async () => {
    await goto("http://shop.example.com/register");
    await turn("fill_new_password", { username: "lin.lost@example.com", length: 14, name: "Example 商城（丢三落四）" });
    await goto("http://forum.example.net/about");
    const { approval, event } = await approve({ key: "B" });
    expect(approval.login?.fillNewPassword).toMatchObject({ state: "failed" });
    expect(approval.login?.fillNewPassword?.result).toContain("没有完成：新密码已经存进 测试密码库「Example 商城（丢三落四）」；当前页面是 forum.example.net，和刚才核对的页面对不上，已保存新密码但没有填写。");
    expect(event).toContain("用户允许了在 shop.example.com 注册新账号，但没有完成：新密码已经存进 测试密码库「Example 商城（丢三落四）」；");
    const [item] = itemByName("Example 商城（丢三落四）");
    secrets.push(item.login.password);
    expect(await inputs()).toEqual([]);
    expectNoSecrets();
  });

  it("不允许：什么都不填，密码库不动", async () => {
    await goto("http://forum.example.net/login");
    await login({ site: "forum.example.net" });
    const { approval, event } = await approve({ key: "A", candidateId: "vault:login-forum" });
    expect(approval.login?.fillLogin).toMatchObject({ state: "rejected", result: "已拒绝" });
    expect(event).toContain("用户没有允许在 forum.example.net 填写登录。");
    expect(await inputs()).toMatchObject([{ value: "" }, { value: "" }]);
    await goto("http://shop.example.com/register");
    await turn("fill_new_password", { username: "lin.no@example.com", length: 12 });
    const before = vault().items.length;
    const rejected = await approve({ key: "A" });
    expect(rejected.event).toContain("用户没有允许在 shop.example.com 注册新账号。");
    expect(vault().items.length).toBe(before);
    expectNoSecrets();
  });

  it("页头有搜索框 + React 风格受控输入：不填进搜索框，填完后按钮可点并核对成功", async () => {
    await goto("http://registry.example.org/login");
    await login({ site: "registry.example.org" }, "登录包仓库");
    const { approval, event } = await approve({ key: "B" });
    expect(approval.login?.fillLogin).toMatchObject({ state: "filled" });
    expect(event).toContain("已提交password");
    expect(await inputs()).toMatchObject([
      { type: "search", name: "q", value: "" },
      { type: "text", name: "handle", value: "maintainer@example.org" },
      { type: "password", name: "password", value: PASSWORDS.registry },
    ]);
    expect(await page.locator("#login-submit").isDisabled()).toBe(false);
    await page.waitForFunction(() => document.querySelector("#status")?.textContent === "登录成功");
    expect(sites.received.at(-1)).toMatchObject({ site: "registry.example.org", kind: "login", usernameOk: true, passwordOk: true });
    expectNoSecrets();
  });

  it("填完读回对不上或登录按钮仍 disabled 时如实报错（不带密码、不说填好了）", async () => {
    for (const [query, expectedReason] of [
      ["freeze=handle", "用户名框没填上，登录按钮仍不可点"],
      ["freeze=password", "密码框没填上，登录按钮仍不可点"],
      ["keep_disabled=1", "账号和密码框已有值，但登录按钮仍不可点"],
    ] as const) {
      await goto(`http://registry.example.org/login?${query}`);
      await login({ site: "registry.example.org" }, "登录包仓库");
      const { approval, event } = await approve({ key: "B" });
      expect(approval.login?.flow?.phase).not.toBe("submitted");
      expect(event).not.toContain("已提交password");
      expect(event).not.toContain("填好");
      expect(event).not.toContain(PASSWORDS.registry);
    }
    expectNoSecrets();
  });

  it("通行密钥登录：页面上只有「用通行密钥登录」按钮 → 批准卡；批准后 Hob 把钥匙挂到页面上，网站验证通过（验签、计数加一），新计数存回密码库；摘掉以后 get() 不再被自动回应", async () => {
    await goto("http://passkey.example.org/login");
    const result = await login({ action: "passkey", site: "passkey.example.org" }, "帮我看看钥匙站里存了什么");
    expect(result.text).toBe("已请用户批准用通行密钥登录 passkey.example.org，这一轮先到这里；用户批准后 Hob 会把通行密钥挂到页面上并告诉你。");
    const [approval] = pending();
    expect(approval).toMatchObject({ title: "用通行密钥登录 passkey.example.org", options: [{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }, { key: "C", label: "这个网站以后都允许", always: true }], login: { site: "passkey.example.org", reason: "看里面的内容要先登录", fillLogin: { host: "passkey.example.org", state: "pending", passkey: { rpIds: ["passkey.example.org"] }, candidates: [{ provider: "vault", id: "login-passkey", username: "lin@example.com", hasPasskey: true }] } } });
    expect(JSON.stringify(approval)).not.toContain(passkey.keyValue);
    // 还没批准：没人接网站的验证请求
    expect(passkeySessions(hob.runtime)).toHaveLength(0);
    expect(await getIsAnswered()).toBe(false);

    // 用户在批准卡上点「我自己登录」：换成自己登录卡，不挂；用户登完才回一句
    expect((await answerApproval(hob.runtime, approval.id, { self: true })).status).toBe(200);
    expect(hob.runtime.store.approval(approval.id)).toMatchObject({ status: "pending", login: { fillLogin: { state: "self" } } });
    expect(passkeySessions(hob.runtime)).toHaveLength(0);
    expect(await getIsAnswered()).toBe(false);
    expect((await answerApproval(hob.runtime, approval.id, { key: "B" })).status).toBe(400);
    expect((await approve({ key: "A" })).event).toContain("用户已交还");

    // 再来一次，这次「这个网站以后都允许」
    expect((await login({ action: "passkey", site: "passkey.example.org" })).text).toBe("已请用户批准用通行密钥登录 passkey.example.org，这一轮先到这里；用户批准后 Hob 会把通行密钥挂到页面上并告诉你。");
    const second = pending().at(-1)!;
    const { approval: answered, event } = await approve({ key: "C" });
    expect(answered.id).toBe(second.id);
    expect(answered).toMatchObject({ status: "answered", chosen: "C", login: { fillLogin: { state: "filled", result: "通行密钥已挂上 · 等网站验证" } } });
    expect(event).toBe("用户允许了用 lin@example.com 的通行密钥登录 passkey.example.org，Hob 已把通行密钥挂到这个页面上（2 分钟内有效）。现在去点页面上的登录或验证按钮，网站发起验证时由 Hob 回应；验证完或 2 分钟后 Hob 会把通行密钥摘掉，没等到验证会告诉你。");
    expect(readLoginAuto(hob.home)).toEqual(expect.arrayContaining([expect.objectContaining({ provider: "vault", itemId: "login-passkey", host: "passkey.example.org", username: "lin@example.com" })]));
    expect(passkeySessions(hob.runtime)).toHaveLength(1);
    // 挂着的时候这块屏幕算这个会话在用
    expect(desktopScreenUsers(hob.runtime)).toEqual({ hob: [{ assistantId: "hob", place: {} }] });
    // 模型去点页面上的登录按钮：网站发起验证，认证器回应
    await page.click("#signin");
    await page.waitForFunction(() => document.querySelector("#status")?.textContent === "登录成功，欢迎 lin@example.com。", undefined, { timeout: 15_000 });
    expect(sites.received.at(-1)).toMatchObject({ site: "passkey.example.org", kind: "passkey-login", ok: true, signCount: passkey.counter + 1 });
    // 新的计数存回密码库，卡上那一行更新（不把同页浏览器签名直接写成已登录），认证器摘掉（连接也断了）
    await waitFor(() => vault().items.find((item) => item.id === "login-passkey")?.login.fido2Credentials?.[0]?.counter === passkey.counter + 1, 10_000);
    await waitFor(() => hob.runtime.store.approval(second.id)?.login?.fillLogin?.result === "已提交通行密钥签名 · 计数已存回（待核实页面状态）", 10_000);
    await waitFor(() => passkeySessions(hob.runtime).length === 0 && Object.keys(desktopScreenUsers(hob.runtime)).length === 0, 10_000);
    // 摘掉以后再发起一次验证：没有被自动回应
    expect(await getIsAnswered()).toBe(false);
    expect(JSON.stringify(sites.received)).not.toContain(passkey.keyValue);
    expect(JSON.stringify(events)).not.toContain(passkey.keyValue);
    expectNoSecrets();
    await goto("http://passkey.example.org/logout");
  }, 90_000);

  it("记了「以后都允许」（或 10 分钟内批准过）：下一次直接出示，不出卡；一直不点登录按钮的话到时间（这里缩到 3 秒）摘掉，告诉模型", async () => {
    process.env.HOB_PASSKEY_WAIT_MS = "3000";
    try {
      await goto("http://passkey.example.org/login");
      expect(page.url()).toBe("http://passkey.example.org/login");
      const before = approvals().length;
      const direct = await login({ action: "passkey", site: "passkey.example.org" }, "再登录一次钥匙站");
      expect(direct.isError).toBe(false);
      expect(direct.text).toBe("已按你之前的允许，用 lin@example.com 的通行密钥登录 passkey.example.org：Hob 把通行密钥挂到了这个页面上（1 分钟内有效）。现在去点页面上的登录或验证按钮，网站发起验证时由 Hob 回应；验证完或 1 分钟后 Hob 会把通行密钥摘掉，没等到验证会告诉你。");
      expect(approvals().length).toBe(before);
      expect(passkeySessions(hob.runtime)).toHaveLength(1);
      // 没点按钮：到时间摘掉，告诉模型
      await expectPasskeyTimeout();
      expect(passkeySessions(hob.runtime)).toHaveLength(0);
    } finally {
      delete process.env.HOB_PASSKEY_WAIT_MS;
      await waitFor(() => passkeySessions(hob.runtime).length === 0, 10_000);
    }
    rmSync(join(hob.home, "system", "login-auto.json"));
  }, 60_000);

  it("开关关着：不出示、不挂认证器，自己登录卡上写明原因和开关在哪", async () => {
    hob.runtime.plugins.store.patch("vault", { usePasskeys: false });
    try {
      await goto("http://passkey.example.org/login");
      const off = await login({ action: "passkey", site: "passkey.example.org" }, "帮我看看钥匙站");
      expect(off.text).toContain("使用通行密钥");
      expect(pending().at(-1)?.detail).toContain("插件 → 测试密码库 → 使用通行密钥");
      await approve({key:"A"});
      expect(passkeySessions(hob.runtime)).toHaveLength(0);
      expect(await getIsAnswered()).toBe(false);
    } finally { hob.runtime.plugins.store.patch("vault", { usePasskeys: true }); }
  }, 60_000);

  it("钥匙站的密码页（有账号密码框）：照旧填密码并提交，不按通行密钥走；助手明说 passkey 时才按通行密钥走", async () => {
    await goto("http://passkey.example.org/login?mode=password");
    // 通行密钥的批准不能自动转为密码授权。
    const initialCount = sites.received.length;
    const result = await login({ site: "passkey.example.org" }, "用密码登录钥匙站");
    expect(result.text).toContain("已请用户批准");
    expect(pending().at(-1)?.login?.fillLogin?.scope?.methods).toEqual(["password"]);
    expect(sites.received).toHaveLength(initialCount);
    const { event } = await approve({ key: "B" });
    expect(event).toContain("已提交password");
    expect(sites.received).toHaveLength(initialCount + 1);
    expect(passkeySessions(hob.runtime)).toHaveLength(0);
    expect(page.url()).toBe("http://passkey.example.org/account/passkeys");
    expect(await page.locator("body").innerText()).toContain("已登录：lin@example.com");
    expect(sites.received.at(-1)).toMatchObject({ site: "passkey.example.org", kind: "login", usernameOk: true, passwordOk: true });

    // 助手明说要用通行密钥：页面上没有账号密码框也按通行密钥走（10 分钟内批准过，直接出示）
    process.env.HOB_PASSKEY_WAIT_MS = "3000";
    try {
      const explicit = await login({ site: "passkey.example.org", action: "passkey" });
      expect(explicit.text).toContain("请用户批准");
      const pk = pending().at(-1)!;
      await approve({key:"B"});
      expect(passkeySessions(hob.runtime)).toHaveLength(1);
      await expectPasskeyTimeout(pk.id);
    } finally {
      delete process.env.HOB_PASSKEY_WAIT_MS;
      await waitFor(() => passkeySessions(hob.runtime).length === 0, 10_000);
    }
    await goto("http://passkey.example.org/logout");
  }, 60_000);

  /** 等模型收到 Hob 主动送来的那一句（认证器收尾时）：先排一个回应，再看 [hob-event]。 */
  const expectModelTold = async (expected: string) => {
    const logBefore = logs.length;
    hob.faux.setResponses([(context: { messages: unknown[] }) => { logs.push(JSON.stringify(context.messages)); return text("好。"); }]);
    await waitFor(() => logs.length > logBefore, 15_000);
    await hob.runtime.router.waitIdle("hob");
    expect(eventText(JSON.parse(logs.at(-1)!) as unknown[])).toBe(expected);
  };
  const passkeyItem = () => vault().items.find((item) => item.id === "login-passkey")!;

  it("添加通行密钥（add_passkey）：批准卡不给「以后都允许」、也不能换成「我自己登录」；批准后 Hob 挂上空的认证器，网站创建的新钥匙存进密码库，模型收到一句；之后能用它登录", async () => {
    // 先用密码登录，进到添加通行密钥的页面
    await goto("http://passkey.example.org/login?mode=password");
    await login({ action: "password", site: "passkey.example.org" }, "进钥匙站加一个通行密钥");
    // 之前批准过就是直接填并提交，否则有批准卡
    if (pending().length) await approve({ key: "B" });
    expect(page.url()).toBe("http://passkey.example.org/account/passkeys");
    const result = await turn("add_passkey", {}, "帮我在钥匙站加一个通行密钥");
    expect(result.isError).toBe(false);
    expect(result.text).toBe("已请用户批准在 passkey.example.org 添加通行密钥，这一轮先到这里；用户批准后 Hob 会挂上认证器并告诉你。");
    const [approval] = pending();
    expect(approval).toMatchObject({ title: "在 passkey.example.org 添加通行密钥", detail: "Hob 在你批准后给这个页面挂上临时的认证器，助手去点网站的「添加通行密钥」；网站创建好以后 Hob 把新钥匙存进 测试密码库 里的这条登录，助手看不到私钥。", options: [{ key: "A", label: "不允许" }, { key: "B", label: "允许" }], login: { site: "passkey.example.org", fillLogin: { host: "passkey.example.org", pageUrl: "http://passkey.example.org", state: "pending", passkey: { rpIds: [], register: true }, candidates: [{ provider: "vault", id: "login-passkey", username: "lin@example.com" }] } } });
    expect(passkeySessions(hob.runtime)).toHaveLength(0);
    expect((await answerApproval(hob.runtime, approval.id, { self: true })).status).toBe(400);
    const { approval: answered, event } = await approve({ key: "B" });
    expect(answered).toMatchObject({ status: "answered", chosen: "B", login: { fillLogin: { state: "filled", result: "认证器已挂上 · 等网站创建通行密钥" } } });
    expect(event).toBe("用户允许了在 passkey.example.org 给 lin@example.com 添加通行密钥，Hob 已在这个页面上挂好临时的认证器（2 分钟内有效）。现在去点页面上的「添加通行密钥」按钮，网站让给密钥起名时填「Hob」；网站要先验证身份（密码或已有的通行密钥）时用 login 完成那一步。网站创建好以后 Hob 会把新钥匙存进 测试密码库 的这条登录并摘掉认证器，没等到会告诉你。");
    expect(passkeySessions(hob.runtime)).toHaveLength(1);
    // 模型给密钥起名、点添加：网站创建新钥匙，Hob 收到以后存进密码库并告诉模型
    const before = passkeyItem().login.fido2Credentials!.length;
    const told = expectModelTold("Hob 已把 passkey.example.org 新创建的通行密钥存进 测试密码库 的这条登录（Example 钥匙站 · lin@example.com），认证器已摘掉。接下来按页面上的提示做完（有的网站要再验证一次）。");
    await page.locator('#add input[name="name"]').fill("Hob");
    await page.click("#addkey");
    await page.waitForFunction(() => document.querySelector("#status")?.textContent === "通行密钥「Hob」已添加", undefined, { timeout: 15_000 });
    expect(sites.received.at(-1)).toMatchObject({ site: "passkey.example.org", kind: "passkey-register", ok: true, name: "Hob", user: "lin@example.com", signCount: 1 });
    await waitFor(() => passkeyItem().login.fido2Credentials!.length === before + 1, 10_000);
    const added = passkeyItem().login.fido2Credentials!.find((entry) => entry.credentialId !== passkey.credentialId)!;
    secrets.push(added.keyValue);
    expect(added).toMatchObject({ rpId: "passkey.example.org", userHandle: passkey.userHandle, counter: 1, discoverable: true });
    expect(JSON.stringify(sites.passkeys().find((entry) => entry.name === "Hob"))).toContain(added.credentialId);
    await waitFor(() => hob.runtime.store.approval(approval.id)?.login?.fillLogin?.result === "新的通行密钥已存进 测试密码库", 10_000);
    await told;
    await waitFor(() => passkeySessions(hob.runtime).length === 0, 10_000);
    expect(await getIsAnswered()).toBe(false);
    expectNoSecrets();
    // 退出以后用通行密钥登录：这条登录现在有两把同一用户的可发现钥匙，虚拟认证器一个用户只收一把（装第一把），网站验证通过
    await goto("http://passkey.example.org/logout");
    const direct = await login({ action: "passkey", site: "passkey.example.org" }, "用通行密钥登录钥匙站");
    if (pending().length) await approve({ key: "B" });
    else expect(direct.text).toContain("已按你之前的允许，用 lin@example.com 的通行密钥登录 passkey.example.org");
    await page.click("#signin");
    await page.waitForFunction(() => document.querySelector("#status")?.textContent === "登录成功，欢迎 lin@example.com。", undefined, { timeout: 15_000 });
    expect(sites.received.at(-1)).toMatchObject({ site: "passkey.example.org", kind: "passkey-login", ok: true });
    await waitFor(() => passkeySessions(hob.runtime).length === 0, 10_000);
    await goto("http://passkey.example.org/logout");
  }, 120_000);

  it("添加通行密钥：开关关着、密码管理器里没有这个网站的登录时说清原因；网站一直不创建就到时间摘掉并告诉模型", async () => {
    await goto("http://passkey.example.org/login");
    hob.runtime.plugins.store.patch("vault", { usePasskeys: false });
    const off = await turn("add_passkey", { site: "passkey.example.org" }, "给钥匙站加个通行密钥");
    expect(off.isError).toBe(false);
    expect(off.text).toBe("测试密码库没开「使用通行密钥」，Hob 不能替用户注册通行密钥。告诉用户：要 Hob 代办，到「插件 → 测试密码库」打开「使用通行密钥」；不打开就请用户自己在网站上添加，用手机或 USB 安全密钥。");
    hob.runtime.plugins.store.patch("vault", { usePasskeys: true });
    const none = await turn("add_passkey", { site: "passkey.example.org", account: "nobody" });
    expect(none.text).toBe("密码管理器里没有 passkey.example.org 的登录，不知道把新的通行密钥存到哪一条。先用 login 登录一次（没存账号时 Hob 会请用户在卡片上填，存进密码管理器），再回到添加通行密钥的页面调一次。");
    expect(passkeySessions(hob.runtime)).toHaveLength(0);

    // 网站一直不创建：到时间（缩到 3 秒）摘掉，告诉模型
    await goto("http://passkey.example.org/login?mode=password");
    await login({ action: "password", site: "passkey.example.org" });
    if (pending().length) await approve({ key: "B" });
    expect(page.url()).toBe("http://passkey.example.org/account/passkeys");
    process.env.HOB_PASSKEY_WAIT_MS = "3000";
    try {
      expect((await turn("add_passkey", {})).text).toBe("已请用户批准在 passkey.example.org 添加通行密钥，这一轮先到这里；用户批准后 Hob 会挂上认证器并告诉你。");
      const card = pending().at(-1)!;
      const { approval: answered } = await approve({ key: "B" });
      expect(answered.id).toBe(card.id);
      expect(passkeySessions(hob.runtime)).toHaveLength(1);
      await expectModelTold("Hob 等了 1 分钟，passkey.example.org 没有创建新的通行密钥，认证器已摘掉。网站要先验证身份（密码或已有的通行密钥）的话，先用 login 完成那一步，回到添加通行密钥的页面再调一次 add_passkey。");
      expect(hob.runtime.store.approval(card.id)?.login?.fillLogin?.result).toBe("1 分钟内网站没有创建通行密钥 · 已摘掉");
      await waitFor(() => passkeySessions(hob.runtime).length === 0, 10_000);
      expect(await getIsAnswered()).toBe(false);
      expect(passkeyItem().login.fido2Credentials!.length).toBe(2);
    } finally {
      delete process.env.HOB_PASSKEY_WAIT_MS;
      await waitFor(() => passkeySessions(hob.runtime).length === 0, 10_000);
    }
    await goto("http://passkey.example.org/logout");
  }, 90_000);

  it("已签名但网站拒绝本次登录，审批结果不得宣称已经登录", async () => {
    // 同套件前面的成功场景可能已批准复用。这里要测一次新的确认和对应卡片。
    clearLoginScreenCache(hob.runtime, "hob");
    removeLoginAuto(hob.home, "vault", "passkey.example.org", "lin@example.com");
    await goto("http://passkey.example.org/logout");
    let rejected = false;
    const url = "http://passkey.example.org/login";
    await page.route(url, async route => {
      if (route.request().method() !== "POST") return route.continue();
      rejected = true;
      return route.fulfill({ status: 401, json: { ok: false, reason: "验证请求已失效" } });
    });
    try {
      await login({ site: "passkey.example.org", action: "passkey" });
      const card = pending().at(-1)!;
      expect(card?.login?.fillLogin?.passkey).toBeTruthy();
      const { event } = await approve({ key: "B" });
      if (!rejected && passkeySessions(hob.runtime).length) await page.click("#signin");
      await page.waitForFunction(() => document.querySelector("#status")?.textContent?.includes("登录失败") === true, undefined, { timeout: 5000 });
      await waitFor(() => passkeySessions(hob.runtime).length === 0, 10_000);
      expect(rejected).toBe(true);
      const result = hob.runtime.store.approval(card.id)?.login?.fillLogin?.result;
      expect(result).toBeTruthy();
      expect([event, result].join(" ")).not.toMatch(/已用通行密钥登录|已登录成功|网站验证通过|成功登录|登录成功/);
      expectNoSecrets();
    } finally {
      await page.unroute(url);
    }
  }, 40_000);

  it("整个过程里密码没有进 HOB_HOME、事件、日志，假密码库之外的文件里也没有", () => {
    secrets.push(...vault().items.map((item) => item.login.password));
    expectNoSecrets();
    expect(walk(hob.home).length).toBeGreaterThan(10);
    expect(readFileSync(join(hob.home, "system", "new-password.json"), "utf8")).not.toContain("password");
  });
});

describe("fake desktopd", () => {
  it("要令牌，没有就是 401", async () => {
    const { startFakeDesktopd: start } = await import("./fixtures/fake-desktopd.mjs");
    const fake = await start({ port: 0, cdp: "http://127.0.0.1:1", token: "t" });
    try {
      expect((await fetch(`${fake.url}/api/health`)).status).toBe(401);
      expect((await fetch(`${fake.url}/api/health`, { headers: { Authorization: "Bearer t" } })).status).toBe(200);
      await expect((await fetch(`${fake.url}/api/screens/hob/browser/start`, { method: "POST", headers: { Authorization: "Bearer t" } })).json()).resolves.toEqual({ cdp: "/cdp/hob" });
    } finally { await fake.close(); }
  });
});

describeE2E("多屏幕登录/改密/2FA/通行密钥/抓密端到端（票 427，真 Chrome）", () => {
  let hob: TestHob;
  let chromePrimary: ChildProcess | undefined;
  let chromeSecondary: ChildProcess | undefined;
  let desktopdServer: HttpServer | undefined;
  let desktopdWss: WebSocketServer | undefined;
  let sites: Awaited<ReturnType<typeof startFakeSites>>;
  let sitesProxy: HttpServer | undefined;
  let harnessPrimary: Browser;
  let harnessSecondary: Browser;
  let pagePrimary: Page;
  let pageSecondary: Page;
  let tmp: string;
  let vaultPath: string;
  let logPath: string;
  let failPath: string;
  const desktopReqs: Array<{ method: string; pathname: string; body: Record<string, unknown> | null }> = [];
  const screenCdpMap = new Map<string, string>();
  let cdpPrimaryUrl = "";
  let cdpSecondaryUrl = "";
  let seededPasskey: { credentialId: string; userHandle: string; keyValue: string; publicKey: string; counter: number };

  const vault = () => JSON.parse(readFileSync(vaultPath, "utf8")) as {
    items: Array<{ id: string; name: string; folderId?: string; login: { username: string; password: string; totp?: string; uris: { uri: string }[]; fido2Credentials?: Array<{ credentialId: string; rpId: string; userHandle: string; keyValue: string; counter: number; discoverable?: boolean }> } }>;
  };

  async function launchChrome(cdpPort: number, proxyPort: number, profileDir: string): Promise<ChildProcess> {
    const proc = spawn(chromePath!, [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable,HttpsFirstModeV2ForEngagedSites,HttpsFirstModeV2ForTypicallySecureUsers",
      "--unsafely-treat-insecure-origin-as-secure=http://passkey.example.org",
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${profileDir}`,
      `--proxy-server=http://127.0.0.1:${proxyPort}`,
      "--proxy-bypass-list=<-loopback>",
      "about:blank",
    ], { stdio: "ignore", detached: true });
    for (const started = Date.now(); !(await fetch(`http://127.0.0.1:${cdpPort}/json/version`).then((r) => r.ok, () => false));) {
      if (Date.now() - started > 15_000) throw new Error(`Chrome 调试口 ${cdpPort} 15 秒没起来`);
      await new Promise((r) => setTimeout(r, 100));
    }
    return proc;
  }

  async function stopChrome(proc: ChildProcess | undefined): Promise<void> {
    if (!proc || !proc.pid) return;
    const exited = new Promise((resolve) => proc.once("exit", resolve));
    try { process.kill(-proc.pid, "SIGTERM"); } catch { proc.kill("SIGTERM"); }
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
  }

  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), "hob-fill-ms-427-"));
    vaultPath = join(tmp, "vault.json");
    logPath = join(tmp, "vault.log");
    failPath = join(tmp, "vault.fail");
    const cdpPrimaryPort = await freePort();
    const cdpSecondaryPort = await freePort();
    const desktopPort = await freePort();
    const proxyPort = await freePort();
    cdpPrimaryUrl = `http://127.0.0.1:${cdpPrimaryPort}`;
    cdpSecondaryUrl = `http://127.0.0.1:${cdpSecondaryPort}`;
    screenCdpMap.set("hob", cdpPrimaryUrl);

    sites = await startFakeSites({
      expected: {
        forum: { username: "lin@example.com", password: PASSWORDS.forum },
        community: { username: "reader@example.net", password: PASSWORDS.community },
        passkey: { username: "lin@example.com", password: PASSWORDS.passkey },
      },
    });
    const sitesPort = new URL(sites.url).port;
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const spki = publicKey.export({ format: "der", type: "spki" });
    seededPasskey = {
      credentialId: randomBytes(32).toString("base64"),
      userHandle: createHash("sha256").update("lin@example.com").digest().subarray(0, 16).toString("base64"),
      keyValue: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
      publicKey: spki.toString("base64"),
      counter: 1,
    };
    sites.seedPasskey({ userHandle: seededPasskey.userHandle, credentialId: seededPasskey.credentialId, publicKey: seededPasskey.publicKey, counter: seededPasskey.counter, userName: "lin@example.com" });

    sitesProxy = createHttpServer((req, res) => {
      const target = new URL(req.url ?? "/");
      const upstream = httpRequest({ hostname: "127.0.0.1", port: Number(sitesPort), method: req.method, path: `${target.pathname}${target.search}`, headers: { ...req.headers, host: target.hostname } }, (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      });
      upstream.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
      req.pipe(upstream);
    });
    await new Promise<void>((resolve) => sitesProxy!.listen(proxyPort, "127.0.0.1", resolve));

    writeFileSync(vaultPath, `${JSON.stringify({
      items: [
        { id: "login-forum", type: 1, name: "Example 论坛", login: { username: "lin@example.com", password: PASSWORDS.forum, uris: [{ uri: "https://forum.example.net/" }] } },
        { id: "login-forum-alt", type: 1, name: "Example 论坛（小号）", login: { username: "lin.alt@example.com", password: PASSWORDS.alt, uris: [{ uri: "https://forum.example.net/" }] } },
        { id: "login-community", type: 1, name: "Example 社区", login: { username: "reader@example.net", password: PASSWORDS.community, uris: [{ uri: "https://example.net/" }] } },
        { id: "login-bank-alt", type: 1, name: "Example 银行", login: { username: "lin.alt@example.com", password: PASSWORDS.alt, uris: [{ uri: "https://bank.example.org/" }] } },
        { id: "login-passkey", type: 1, name: "Example 钥匙站", login: { username: "lin@example.com", password: PASSWORDS.passkey, uris: [{ uri: "https://passkey.example.org/" }], fido2Credentials: [{ credentialId: seededPasskey.credentialId, rpId: "passkey.example.org", userHandle: seededPasskey.userHandle, keyValue: seededPasskey.keyValue, counter: seededPasskey.counter, discoverable: true, userName: "lin@example.com" }] } },
      ],
    }, null, 2)}\n`);

    chromePrimary = await launchChrome(cdpPrimaryPort, proxyPort, join(tmp, "chrome-primary"));
    chromeSecondary = await launchChrome(cdpSecondaryPort, proxyPort, join(tmp, "chrome-secondary"));

    const token = "ms-e2e-token-427";
    desktopdWss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 * 1024 });
    desktopdServer = createHttpServer(async (req, res) => {
      const json = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (req.headers.authorization !== `Bearer ${token}`) return json(401, { error: { code: "unauthorized", message: "unauthorized" } });
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      let body: Record<string, unknown> | null = null;
      if (chunks.length) { try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>; } catch { body = null; } }
      desktopReqs.push({ method: req.method ?? "GET", pathname, body });
      if (req.method === "GET" && pathname === "/api/health") {
        return json(200, { version: "2.0.0-e2e", display: { width: 1280, height: 800 }, maxScreens: 6, capabilities: [...MULTI_SCREEN_CAPABILITIES], screens: [] });
      }
      if (req.method === "DELETE" && /^\/api\/screens\/([a-z0-9-]{1,64})$/.test(pathname)) {
        return json(200, { deleted: true });
      }
      const route = /^\/api\/screens\/([a-z0-9-]{1,64})\/(start|stop|browser\/(?:start|stop|focus|sync))$/.exec(pathname);
      if (route && req.method === "POST") {
        const [, id, action] = route;
        return json(200, action === "browser/start" ? { cdp: `/cdp/${id}` } : {});
      }
      return json(404, { error: { code: "not_found", message: pathname } });
    });
    desktopdServer.on("upgrade", (req, socket, head) => {
      if (req.headers.authorization !== `Bearer ${token}`) { socket.destroy(); return; }
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      const match = /^\/cdp\/([a-z0-9-]{1,64})$/.exec(pathname);
      if (!match) { socket.destroy(); return; }
      const screenId = match[1]!;
      const cdpTarget = screenCdpMap.get(screenId) ?? cdpSecondaryUrl;
      fetch(`${cdpTarget}/json/version`)
        .then((r) => r.json() as Promise<{ webSocketDebuggerUrl?: string }>)
        .then((version) => {
          if (socket.destroyed || typeof version.webSocketDebuggerUrl !== "string") { socket.destroy(); return; }
          const upstream = new WebSocket(version.webSocketDebuggerUrl, { perMessageDeflate: false });
          upstream.once("error", () => { if (!socket.destroyed) socket.destroy(); });
          upstream.once("open", () => {
            if (socket.destroyed) { upstream.close(); return; }
            desktopdWss!.handleUpgrade(req, socket, head, (ws) => {
              ws.on("message", (data, binary) => { if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary }); });
              upstream.on("message", (data, binary) => { if (ws.readyState === WebSocket.OPEN) ws.send(data, { binary }); });
              const close = () => { ws.close(); upstream.close(); };
              ws.once("close", close);
              ws.once("error", close);
              upstream.once("close", close);
              upstream.once("error", close);
            });
          });
        })
        .catch(() => { if (!socket.destroyed) socket.destroy(); });
    });
    await new Promise<void>((resolve) => desktopdServer!.listen(desktopPort, "127.0.0.1", resolve));

    process.env.HOB_DESKTOP_URL = `http://127.0.0.1:${desktopPort}`;
    process.env.HOB_DESKTOP_TOKEN = token;
    hob = makeHob({}, { memory: "off" });
    await hob.runtime.desktopScreens.refreshHealth();
    const host = hob.runtime.plugins;
    host.store.addCustom("vault", { command: process.execPath, args: [join(import.meta.dirname, "fixtures", "credentials-fixture.mjs")], env: { HOB_FAKE_VAULT: vaultPath, HOB_FAKE_LOG: logPath, HOB_FAKE_FAIL_FILE: failPath } });
    const manifestPath = join(hob.home, "plugins", "vault", "plugin.json");
    writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(readFileSync(manifestPath, "utf8")), displayName: "测试密码库" }, null, 2));
    await host.start();
    host.store.patch("vault", { fillTotp: true, usePasskeys: true });

    harnessPrimary = await chromium.connectOverCDP(cdpPrimaryUrl);
    harnessSecondary = await chromium.connectOverCDP(cdpSecondaryUrl);
    pagePrimary = harnessPrimary.contexts()[0]!.pages()[0]!;
    pageSecondary = harnessSecondary.contexts()[0]!.pages()[0]!;
  }, 60_000);

  afterAll(async () => {
    delete process.env.HOB_DESKTOP_URL;
    delete process.env.HOB_DESKTOP_TOKEN;
    await harnessPrimary?.close().catch(() => {});
    await harnessSecondary?.close().catch(() => {});
    await hob?.runtime.plugins.close();
    hob?.close();
    for (const client of desktopdWss?.clients ?? []) client.terminate();
    if (desktopdWss) await new Promise<void>((resolve) => desktopdWss!.close(() => resolve()));
    if (desktopdServer) {
      desktopdServer.closeAllConnections();
      await new Promise<void>((resolve) => desktopdServer!.close(() => resolve()));
    }
    await sites?.close();
    if (sitesProxy) {
      sitesProxy.closeAllConnections();
      await new Promise<void>((resolve) => sitesProxy!.close(() => resolve()));
    }
    await stopChrome(chromePrimary);
    await stopChrome(chromeSecondary);
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* ignore */ }
  }, 60_000);

  const pendingApprovals = () => hob.runtime.store.approvals().filter((a) => a.status === "pending");

  async function routerTurn(tool: string, args: Record<string, unknown>, prompt = "继续") {
    let result: { text: string; isError: boolean } | undefined;
    const unsub = hob.runtime.bus.subscribe((event) => {
      if (event.type === "router-activity" && event.activity?.phase === "tool" && event.activity.tool === tool) return;
      if (event.type === "assistant-stream") return;
    });
    hob.faux.setResponses([
      call(tool, args),
      (context: { messages: unknown[] }) => {
        const msg = [...context.messages].reverse().find((m) => (m as { role?: string }).role === "toolResult") as { content?: { type?: string; text?: string }[]; isError?: boolean } | undefined;
        result = { text: msg?.content?.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n") ?? "", isError: Boolean(msg?.isError) };
        return text("好。");
      },
    ]);
    await hob.runtime.router.send("hob", prompt);
    await hob.runtime.router.waitIdle("hob");
    unsub();
    return result!;
  }

  async function approveLatest(body: Parameters<typeof answerApproval>[2]) {
    const approval = pendingApprovals().at(-1)!;
    hob.faux.setResponses([text("好。")]);
    const res = await answerApproval(hob.runtime, approval.id, body);
    await hob.runtime.router.waitIdle("hob");
    return res;
  }

  it("非主屏（named isolated + ephemeral）全链路：密码、两步、录入、抓密、新密码、2FA、通行密钥全部精准落到副屏且主屏零污染", async () => {
    const scIso = await hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "named", name: "独立副屏", loginIsolation: "isolated" });
    screenCdpMap.set(scIso.id, cdpSecondaryUrl);

    // 1. 先在主屏授权「以后都允许」（lin@example.com）
    await pagePrimary.goto("http://forum.example.net/login", { waitUntil: "domcontentloaded" });
    await pageSecondary.goto("http://forum.example.net/login", { waitUntil: "domcontentloaded" });
    hob.runtime.desktopScreens.setSessionScreen("hob", "hob");
    await routerTurn("login", { action: "password", site: "forum.example.net", reason: "主屏登录" });
    expect(pendingApprovals().at(-1)?.login?.screenId).toBe("hob");
    await approveLatest({ key: "C", candidateId: "vault:login-forum" });
    expect(readLoginAuto(hob.home).some((e) => e.itemId === "login-forum")).toBe(true);
    // 清空主屏表单，验证后续副屏操作绝不会动主屏
    await pagePrimary.goto("http://forum.example.net/login", { waitUntil: "domcontentloaded" });

    // 2. 切到独立副屏 scIso：跳过主屏「以后都允许」，弹审批卡，且填到 Chrome #2，脱敏落 scIso
    await hob.runtime.router.sessionDesktop("hob")?.switchScreen(scIso.id);
    await routerTurn("login", { action: "password", site: "forum.example.net", reason: "副屏登录小号" });
    const isoAppr = pendingApprovals().at(-1)!;
    expect(isoAppr.login?.screenId).toBe(scIso.id);
    // 独立登录屏不提供「这个网站以后都允许」选项
    expect(isoAppr.options).toEqual([{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }]);
    expect(desktopScreenUsers(hob.runtime)[scIso.id]).toEqual([{ assistantId: "hob", place: {} }]);
    expect(desktopScreenUsers(hob.runtime).hob).toBeUndefined();
    // 异常提交 key:"C" 时服务端 400 拒绝、不写 login-auto.json、不填表，卡仍 pending 可重选 B
    const isoRejC = await answerApproval(hob.runtime, isoAppr.id, { key: "C", candidateId: "vault:login-forum-alt" });
    expect(isoRejC.status).toBe(400);
    expect((isoRejC.body as { error: string }).error).toContain("独立登录屏幕不支持「这个网站以后都允许」");
    expect(hob.runtime.store.approval(isoAppr.id)?.status).toBe("pending");
    expect(readLoginAuto(hob.home).some((e) => e.username === "lin.alt@example.com")).toBe(false);
    expect(await pageSecondary.locator('input[name="email"]').inputValue()).toBe("");
    const isoAns = await approveLatest({ key: "B", candidateId: "vault:login-forum-alt" });
    expect(isoAns.status).toBe(200);
    expect(sites.received.at(-1)).toMatchObject({ site: "forum.example.net", username: "lin.alt@example.com" });
    expect(await pagePrimary.locator('input[name="email"]').inputValue()).toBe("");
    expect(await pagePrimary.locator('input[name="password"]').inputValue()).toBe("");
    expect(filledSecretsFor(hob.runtime, scIso.id)).toContain(PASSWORDS.alt);
    expect(filledSecretsFor(hob.runtime, "hob")).not.toContain(PASSWORDS.alt);

    // 3. 独立副屏只有导航到连续第二步时复用一次审批。
    await pagePrimary.goto("http://login.example.net/", { waitUntil: "domcontentloaded" });
    await pageSecondary.goto("http://login.example.net/", { waitUntil: "domcontentloaded" });
    await routerTurn("login", { action: "password", site: "login.example.net", reason: "副屏两步登录" });
    expect(pendingApprovals().at(-1)?.login?.screenId).toBe(scIso.id);
    await approveLatest({ key: "B" });
    await routerTurn("login",{action:"password",site:"login.example.net",reason:"继续登录"});
    expect(await pageSecondary.locator("body").innerText()).toContain("新私信：1 条");
    expect(await pagePrimary.locator('input[name="user"]').inputValue()).toBe("");
    expect(filledSecretsFor(hob.runtime, scIso.id)).toContain(PASSWORDS.community);
    expect(filledSecretsFor(hob.runtime, "hob")).not.toContain(PASSWORDS.community);
    expect(pendingApprovals()).toHaveLength(0);

    // 4. 切到会话临时屏 ep：测录入卡、自己登录抓密、新密码、2FA、通行密钥注册与登录
    const ep = await hob.runtime.desktopScreens.createScreen({
      assistantId: "hob",
      kind: "ephemeral",
      name: "副屏临时会话",
      loginIsolation: "shared",
      owner: { kind: "session", sessionKey: "hob", place: {} },
    });
    screenCdpMap.set(ep.id, cdpSecondaryUrl);
    await hob.runtime.router.sessionDesktop("hob")?.switchScreen(ep.id);

    // 4a. 录入账号卡（wiki.example.org）
    await pageSecondary.goto("http://wiki.example.org/login", { waitUntil: "domcontentloaded" });
    await routerTurn("login", { action: "password", site: "wiki.example.org", reason: "录入百科账号" });
    const entryAppr = pendingApprovals().at(-1)!;
    expect(entryAppr.login?.screenId).toBe(ep.id);
    expect(entryAppr.login?.entry?.state).toBe("pending");
    await approveLatest({ key: "B", username: "wiki-ms@example.org", password: PASSWORDS.entry, provider: "vault" });
    expect(sites.received.at(-1)).toMatchObject({ site: "wiki.example.org", username: "wiki-ms@example.org" });
    expect(filledSecretsFor(hob.runtime, ep.id)).toContain(PASSWORDS.entry);
    expect(filledSecretsFor(hob.runtime, "hob")).not.toContain(PASSWORDS.entry);
    // 审批完成后会话临时屏仍存活
    expect(hob.runtime.desktopScreens.resolve(ep.id)).toBeDefined();

    // 4b. 自己登录抓密（mail.example.org）
    await pageSecondary.goto("http://mail.example.org/login", { waitUntil: "domcontentloaded" });
    await routerTurn("login", { action: "self", site: "http://mail.example.org/login", reason: "用户自己登录邮箱" });
    const selfAppr = pendingApprovals().at(-1)!;
    expect(selfAppr.login?.screenId).toBe(ep.id);
    expect(desktopScreenUsers(hob.runtime)[ep.id]).toEqual([{ assistantId: "hob", place: {} }]);
    await waitFor(() => loginCaptureReady(hob.runtime, selfAppr.id), 10_000);
    // LoginCaptureWatcher 走 ensureScreenReady(ep.id, "browser")，带 ephemeral: true
    expect(desktopReqs.some((r) => r.pathname === `/api/screens/${ep.id}/browser/start` && r.body?.ephemeral === true)).toBe(true);
    await pageSecondary.locator('input[type="email"], input[name="user"], input[name="email"]').first().fill("mail-ms@example.org");
    await pageSecondary.locator('input[type="password"]').fill(PASSWORDS.mail);
    await Promise.all([pageSecondary.waitForLoadState("domcontentloaded"), pageSecondary.locator('button[type="submit"]').click()]);
    await waitFor(() => hob.runtime.store.approval(selfAppr.id)?.login?.capture?.state === "pending", 10_000);
    expect(filledSecretsFor(hob.runtime, ep.id)).toContain(PASSWORDS.mail);
    expect(filledSecretsFor(hob.runtime, "hob")).not.toContain(PASSWORDS.mail);
    const saveCap = await answerLoginCapture(hob.runtime, selfAppr.id, { action: "save", provider: "vault" });
    expect(saveCap.status).toBe(200);
    expect(hob.runtime.store.approval(selfAppr.id)?.login?.capture?.state).toBe("saved");
    await approveLatest({ key: "A" });

    // 4c. 生成并填写新密码（shop.example.com/register）
    await pageSecondary.goto("http://shop.example.com/register", { waitUntil: "domcontentloaded" });
    await routerTurn("fill_new_password", { username: "shop-ms@example.com", length: 12, characters: ["lowercase", "numbers"] });
    const npAppr = pendingApprovals().at(-1)!;
    expect(npAppr.login?.screenId).toBe(ep.id);
    await approveLatest({ key: "B" });
    const newPwVal = await pageSecondary.locator('input[type="password"]').first().inputValue();
    expect(newPwVal).toMatch(/^[a-z0-9]{12}$/);
    expect(filledSecretsFor(hob.runtime, ep.id)).toContain(newPwVal);
    expect(filledSecretsFor(hob.runtime, "hob")).not.toContain(newPwVal);

    // 4d. 保存 2FA 密钥（bank.example.org/account/2fa）
    await pageSecondary.goto("http://bank.example.org/account/2fa", { waitUntil: "domcontentloaded" });
    const totpRes = await routerTurn("save_2fa_secret", { site: "bank.example.org", account: "lin.alt@example.com" });
    expect(totpRes.isError).toBe(false);
    expect(totpRes.text).toContain("已把 bank.example.org 的两步验证密钥存进 测试密码库");
    const otpFilled = await pageSecondary.locator('input[name="otp"], input[autocomplete="one-time-code"]').first().inputValue();
    expect(otpFilled).toMatch(/^\d{6}$/);
    expect(filledSecretsFor(hob.runtime, ep.id)).toEqual(expect.arrayContaining([BANK_TOTP, otpFilled]));
    expect(filledSecretsFor(hob.runtime, "hob")).not.toContain(BANK_TOTP);

    // 4e. 注册与登录通行密钥（passkey.example.org）
    await pageSecondary.goto("http://passkey.example.org/login?mode=password", { waitUntil: "domcontentloaded" });
    await routerTurn("login", { action: "password", site: "passkey.example.org", reason: "先密码登录钥匙站" });
    if (pendingApprovals().length) await approveLatest({ key: "B" });
    expect(pageSecondary.url()).toBe("http://passkey.example.org/account/passkeys");

    await routerTurn("add_passkey", { site: "passkey.example.org" });
    const regAppr = pendingApprovals().at(-1)!;
    expect(regAppr.login?.screenId).toBe(ep.id);
    await approveLatest({ key: "B" });
    expect(passkeySessions(hob.runtime)).toHaveLength(1);
    expect(passkeySessions(hob.runtime)[0]!.screenId).toBe(ep.id);
    expect(desktopScreenUsers(hob.runtime)[ep.id]).toEqual([{ assistantId: "hob", place: {} }]);
    hob.faux.setResponses([text("好。")]);
    await pageSecondary.locator('#add input[name="name"]').fill("Hob-MS");
    await pageSecondary.click("#addkey");
    await pageSecondary.waitForFunction(() => document.querySelector("#status")?.textContent === "通行密钥「Hob-MS」已添加", undefined, { timeout: 15_000 });
    await waitFor(() => passkeySessions(hob.runtime).length === 0, 10_000);

    await pageSecondary.goto("http://passkey.example.org/logout", { waitUntil: "domcontentloaded" });
    await routerTurn("login", { action: "passkey", site: "passkey.example.org", reason: "副屏通行密钥登录" });
    const pkAppr = pendingApprovals().at(-1)!;
    expect(pkAppr.login?.screenId).toBe(ep.id);
    await approveLatest({ key: "B" });
    expect(passkeySessions(hob.runtime)).toHaveLength(1);
    expect(passkeySessions(hob.runtime)[0]!.screenId).toBe(ep.id);
    await pageSecondary.click("#signin");
    await pageSecondary.waitForFunction(() => document.querySelector("#status")?.textContent === "登录成功，欢迎 lin@example.com。", undefined, { timeout: 15_000 });
    await waitFor(() => passkeySessions(hob.runtime).length === 0, 10_000);
    expect(vault().items.find((i) => i.id === "login-passkey")?.login.fido2Credentials?.length).toBeGreaterThanOrEqual(2);
  }, 150_000);

  it("Worker 临时屏同任务活跃 playwright-cli 连接下调用 login 不自锁，跨任务互斥；临时屏销毁后答复审批返回 409 不回退主屏", async () => {
    await pagePrimary.goto("http://forum.example.net/login", { waitUntil: "domcontentloaded" });
    await pageSecondary.goto("http://forum.example.net/login", { waitUntil: "domcontentloaded" });

    // 等模拟 playwright-cli 的活跃 WebSocket 先连上，再让模型调 login，确保 prepareLogin 和 answerApproval 全程在活跃连接下无自锁
    const relay = vi.spyOn(hob.runtime.router, "event").mockResolvedValue(true);
    let releaseTurn!: () => void;
    const readyForLogin = new Promise<void>((resolve) => { releaseTurn = resolve; });
    try {
      hob.faux.setResponses([
        async () => {
          await readyForLogin;
          return call("login", { action: "password", site: "forum.example.net", reason: "任务副屏登录" });
        },
        call("report", { outcome: "done", result: "任务登录完成" }),
      ]);
      const job = await hob.runtime.jobs.start("hob", {
        title: "副屏后台任务",
        instruction: "在独立副屏上登录论坛",
        desktop: { mode: "ephemeral", loginIsolation: "isolated" },
      });
      await waitFor(() => Boolean(hob.runtime.jobs.workerDesktop(job.id)), 5_000);
      const workerDesktop = hob.runtime.jobs.workerDesktop(job.id)!;
      const epWorkerId = workerDesktop.screenId;
      expect(epWorkerId).toMatch(/^ep-/);
      const cliEnv = workerDesktop.cliEnvironment();
      const liveCliWs = new WebSocket(cliEnv.PLAYWRIGHT_MCP_CDP_ENDPOINT, {
        headers: { Authorization: cliEnv.PLAYWRIGHT_MCP_CDP_HEADERS.slice("Authorization: ".length) },
      });
      await once(liveCliWs, "open");
      releaseTurn();
      try {
        await waitFor(() => hob.runtime.store.job(job.id)?.status === "waiting", 10_000);
        const jobAppr = hob.runtime.store.approvals().find((a) => a.jobId === job.id && a.status === "pending")!;
        expect(jobAppr.login?.screenId).toBe(epWorkerId);
        expect(jobAppr.options).toEqual([{ key: "A", label: "不允许" }, { key: "B", label: "这次允许" }]);
        const workerRejC = await answerApproval(hob.runtime, jobAppr.id, { key: "C", candidateId: "vault:login-forum-alt" });
        expect(workerRejC.status).toBe(400);
        expect((workerRejC.body as { error: string }).error).toContain("独立登录屏幕不支持「这个网站以后都允许」");
        expect(hob.runtime.store.approval(jobAppr.id)?.status).toBe("pending");
        // 跨任务访问同一屏幕仍互斥
        await expect(inspectCurrentPage(hob.runtime, "hob", { screenId: epWorkerId, ownerJobId: "t-another" })).rejects.toThrow("任务「副屏后台任务」正在用浏览器");
        // 同任务答复审批（liveCliWs 仍连着）：不触发自锁，精准提交到 Chrome #2，主屏空白
        const ans = await answerApproval(hob.runtime, jobAppr.id, { key: "B", candidateId: "vault:login-forum-alt" });
        expect(ans.status).toBe(200);
        expect(sites.received.at(-1)).toMatchObject({ site: "forum.example.net", username: "lin.alt@example.com" });
        expect(await pagePrimary.locator('input[name="email"]').inputValue()).toBe("");
        expect(filledSecretsFor(hob.runtime, "hob")).not.toContain(PASSWORDS.alt);
      } finally {
        liveCliWs.close();
      }
      await hob.runtime.jobs.waitIdle(10_000);
      expect(hob.runtime.store.job(job.id)?.status).toBe("done");
    } finally {
      relay.mockRestore();
    }

    // 临时屏销毁后答复挂起审批卡：返回 409 中文报错且不回退主屏
    const epDoomed = await hob.runtime.desktopScreens.createScreen({ assistantId: "hob", kind: "ephemeral", name: "将销毁屏", loginIsolation: "isolated" });
    screenCdpMap.set(epDoomed.id, cdpSecondaryUrl);
    await hob.runtime.router.sessionDesktop("hob")?.switchScreen(epDoomed.id);
    await pageSecondary.goto("http://forum.example.net/login", { waitUntil: "domcontentloaded" });
    await routerTurn("login", { action: "password", site: "forum.example.net", reason: "销毁测试" });
    const doomedAppr = pendingApprovals().at(-1)!;
    expect(doomedAppr.login?.screenId).toBe(epDoomed.id);
    await hob.runtime.desktopScreens.deleteScreen(epDoomed.id, { force: true });
    const res = await answerApproval(hob.runtime, doomedAppr.id, { key: "B", candidateId: "vault:login-forum" });
    expect(res.status).toBe(409);
    expect((res.body as { error: string }).error).toContain("屏幕已关闭或销毁");
    expect(await pagePrimary.locator('input[name="email"]').inputValue()).toBe("");
  }, 120_000);
});
