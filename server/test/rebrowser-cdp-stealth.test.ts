import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright-core";
import { WebSocket, WebSocketServer } from "ws";
import { describe, expect, it } from "vitest";
import { closePlaywrightSessions, ensurePlaywrightCli } from "../src/playwright-cli.ts";

const execFileAsync = promisify(execFile);
const executablePath = process.env.HOB_TEST_CHROME ?? [
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
].find(existsSync);

async function startTempChrome(url: string, profileDir: string): Promise<{ child: ChildProcess; wsUrl: string }> {
  const child = spawn(executablePath!, [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--window-size=800,600",
    "--remote-debugging-port=0",
    `--user-data-dir=${profileDir}`,
    "--disable-blink-features=AutomationControlled",
    url,
  ], { stdio: ["ignore", "ignore", "pipe"], detached: true });

  const wsUrl = await new Promise<string>((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error(`Chrome did not expose DevTools URL: ${buf}`)), 15_000);
    child.stderr?.on("data", (chunk) => {
      buf += String(chunk);
      const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(buf);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]!);
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${code}): ${buf}`));
    });
  });

  return { child, wsUrl };
}

async function stopTempChrome(child: ChildProcess, dir: string): Promise<void> {
  if (child.exitCode === null && child.pid) {
    try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill("SIGTERM"); }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try { process.kill(-child.pid!, "SIGKILL"); } catch { child.kill("SIGKILL"); }
        resolve();
      }, 3_000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === 9 || !["ENOTEMPTY", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        return;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

describe.skipIf(!executablePath)("rebrowser-playwright-core CDP stealth and CLI regression", () => {
  it("avoids Runtime.enable detection during connectOverCDP while preserving evaluate, fill, click, and ariaSnapshot", async () => {
    const html = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>CDP Probe</title></head>
<body>
  <h1 id="title">Probe Ready</h1>
  <input id="name" type="text" placeholder="Your name">
  <button id="submit" type="button">Submit</button>
  <p id="out"></p>
  <script>
    window.__probe = function() {
      let getterDetected = false;
      const err = new Error();
      Object.defineProperty(err, "stack", {
        get() { getterDetected = true; return ""; },
      });
      console.debug(err);
      let pstDetected = false;
      const orig = Error.prepareStackTrace;
      Error.prepareStackTrace = function() {
        pstDetected = true;
        return "";
      };
      console.debug(new Error("pst"));
      Error.prepareStackTrace = orig;
      return { getterDetected, pstDetected, any: getterDetected || pstDetected };
    };
    window.__probeBeforeAttach = window.__probe();
    document.getElementById("submit").addEventListener("click", () => {
      document.getElementById("out").textContent = "Hello " + document.getElementById("name").value;
    });
  </script>
</body>
</html>`;

    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
    });
    server.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const temp = mkdtempSync(join(tmpdir(), "hob-rebrowser-stealth-"));
    const { child, wsUrl } = await startTempChrome(url, join(temp, "profile"));
    let browser;
    try {
      await new Promise((r) => setTimeout(r, 600));
      browser = await chromium.connectOverCDP(wsUrl);
      const ctx = browser.contexts()[0]!;
      const page = ctx.pages().find((p) => p.url().startsWith(url)) ?? ctx.pages()[0]!;
      await page.waitForLoadState("domcontentloaded");

      const initial = await page.evaluate(() => ({
        beforeAttach: (window as any).__probeBeforeAttach,
        afterAttach: (window as any).__probe(),
        title: document.getElementById("title")?.textContent,
      }));
      expect(initial.beforeAttach).toEqual({ getterDetected: false, pstDetected: false, any: false });
      expect(initial.afterAttach).toEqual({ getterDetected: false, pstDetected: false, any: false });
      expect(initial.title).toBe("Probe Ready");

      await page.locator("#name").fill("Alice");
      await page.locator("#submit").click();
      expect(await page.evaluate(() => document.getElementById("out")?.textContent)).toBe("Hello Alice");
      const aria = await page.locator("body").ariaSnapshot();
      expect(aria).toContain("Probe Ready");
      expect(aria).toContain("Hello Alice");

      const afterInteract = await page.evaluate(() => (window as any).__probe());
      expect(afterInteract).toEqual({ getterDetected: false, pstDetected: false, any: false });
    } finally {
      await browser?.close().catch(() => {});
      await stopTempChrome(child, temp);
      server.close();
    }
  }, 60_000);

  it("keeps playwright-cli daemon reuse, filtered snapshots, getByRef run-code, and 3s timeout fast-fail intact", async () => {
    const html = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>CLI Probe</title></head>
<body style="margin:0">
  <main style="height:2400px">
    <h1 id="heading">Visible Heading</h1>
    <button id="hello-btn" type="button" style="position:absolute;top:20px;left:20px">Say Hello</button>
    <p id="out" style="position:absolute;top:60px;left:20px">initial</p>
    <button id="below-btn" type="button" style="position:absolute;top:1800px;left:20px">Below Fold</button>
  </main>
  <script>
    window.__probe = function() {
      let pstDetected = false;
      const orig = Error.prepareStackTrace;
      Error.prepareStackTrace = function() { pstDetected = true; return ""; };
      console.debug(new Error("pst"));
      Error.prepareStackTrace = orig;
      return { pstDetected };
    };
    document.getElementById("hello-btn").addEventListener("click", () => {
      document.getElementById("out").textContent = "Clicked via getByRef";
    });
  </script>
</body>
</html>`;

    const pageServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
    });
    pageServer.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => pageServer.once("listening", resolve));
    const url = `http://127.0.0.1:${(pageServer.address() as AddressInfo).port}/`;

    const temp = mkdtempSync(join(tmpdir(), "hob-cli-496-"));
    const engineDir = join(temp, "engine");
    const cacheDir = join(temp, "cache");
    ensurePlaywrightCli(engineDir);
    const cli = join(engineDir, "bin", "playwright-cli");
    const { child, wsUrl } = await startTempChrome(url, join(temp, "profile"));

    const wss = new WebSocketServer({ noServer: true });
    const relayServer = createServer((req, res) => {
      if (req.method === "POST") {
        let body = "";
        req.on("data", (c) => { body += String(c); });
        req.on("end", () => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(body);
        });
        return;
      }
      res.writeHead(200).end("ok");
    });
    relayServer.on("upgrade", (req, socket, head) => {
      const upstream = new WebSocket(wsUrl, { perMessageDeflate: false });
      upstream.once("open", () => {
        wss.handleUpgrade(req, socket, head, (client) => {
          client.on("message", (d, b) => { if (upstream.readyState === WebSocket.OPEN) upstream.send(d, { binary: b }); });
          upstream.on("message", (d, b) => { if (client.readyState === WebSocket.OPEN) client.send(d, { binary: b }); });
          const close = () => { client.close(); upstream.close(); };
          client.once("close", close);
          upstream.once("close", close);
        });
      });
      upstream.once("error", () => socket.destroy());
    });
    relayServer.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => relayServer.once("listening", resolve));
    const relayEndpoint = `ws://127.0.0.1:${(relayServer.address() as AddressInfo).port}/cdp/hob/g1`;

    const env = {
      ...process.env,
      PLAYWRIGHT_MCP_CDP_ENDPOINT: relayEndpoint,
      PLAYWRIGHT_MCP_CDP_HEADERS: "Authorization: Bearer local-test",
      PLAYWRIGHT_CLI_SESSION: "stealth-496",
      HOB_PLAYWRIGHT_CACHE_HOME: cacheDir,
    };

    try {
      await new Promise((r) => setTimeout(r, 600));
      const snap1 = await execFileAsync(cli, ["snapshot"], { env, cwd: temp, timeout: 30_000 });
      expect(snap1.stdout).toContain("Visible Heading");
      expect(snap1.stdout).not.toContain("Below Fold");
      expect(snap1.stdout).toContain("视口外还有");
      expect(snap1.stdout).not.toContain("[box=");

      const snapBoxes = await execFileAsync(cli, ["snapshot", "--boxes"], { env, cwd: temp, timeout: 30_000 });
      expect(snapBoxes.stdout).toContain("[box=");

      const snapFull = await execFileAsync(cli, ["snapshot", "--full"], { env, cwd: temp, timeout: 30_000 });
      expect(snapFull.stdout).toContain("Below Fold");

      const refMatch = /button "Say Hello" \[ref=([^\]]+)\]/.exec(snap1.stdout);
      expect(refMatch?.[1]).toBeTruthy();

      const runCode = await execFileAsync(
        cli,
        ["run-code", `async page => { await page.getByRef(${JSON.stringify(refMatch![1])}).click(); return { text: await page.locator("#out").textContent(), probe: await page.evaluate(() => window.__probe()), defaultTimeout: page._timeoutSettings.defaultTimeout() }; }`],
        { env, cwd: temp, timeout: 30_000 },
      );
      expect(runCode.stdout).toContain("Clicked via getByRef");
      expect(runCode.stdout).toContain('"pstDetected":false');
      expect(runCode.stdout).toContain('"defaultTimeout":3000');
      expect(runCode.stderr).not.toContain("浏览器命令会话在上一轮结束时断开了");

      const t0 = Date.now();
      let timeoutText = "";
      try {
        const res = await execFileAsync(cli, ["run-code", 'async page => { await page.locator("#missing-496").click(); }'], { env, cwd: temp, timeout: 15_000 });
        timeoutText = res.stdout + res.stderr;
      } catch (err: any) {
        timeoutText = String(err.stdout ?? "") + String(err.stderr ?? "");
      }
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeGreaterThanOrEqual(2_500);
      expect(elapsed).toBeLessThan(10_000);
      expect(timeoutText).toMatch(/Timeout/i);
      expect(timeoutText).toContain("playwright-cli snapshot");
    } finally {
      await closePlaywrightSessions(cacheDir).catch(() => {});
      wss.close();
      relayServer.close();
      await stopTempChrome(child, temp);
      pageServer.close();
    }
  }, 60_000);
});
