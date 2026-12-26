import { once } from "node:events";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { buildWebRelease } from "../../scripts/build-web-release.mjs";
import { createApp } from "../src/http.ts";
import { attachWebSockets } from "../src/main.ts";
import { readWebVersion, watchWebRelease } from "../src/web-release.ts";
import { makeHob } from "./helpers.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "hob-web-release-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFakeBuild(outDir: string, version: string, extraChunks: Record<string, string> = {}): void {
  mkdirSync(join(outDir, "assets"), { recursive: true });
  mkdirSync(join(outDir, "icons"), { recursive: true });
  writeFileSync(join(outDir, "index.html"), `<!doctype html><html><script type="module" src="/assets/index-${version}.js"></script></html>`);
  writeFileSync(join(outDir, "assets", `index-${version}.js`), `console.log(${JSON.stringify(version)});`);
  writeFileSync(join(outDir, "icons", "apple-touch-icon-180.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  for (const [name, content] of Object.entries(extraChunks)) {
    writeFileSync(join(outDir, "assets", name), content);
  }
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("网页原子切换与旧 chunk 保留", () => {
  it("首次从真实目录平滑切换到软链接，失败时不动 dist/web，最多保留最近 3 个版本", () => {
    const distDir = makeTempDir();
    const webPath = join(distDir, "web");
    const releasesDir = join(distDir, "web-releases");

    // 初始是普通目录（模拟 npm run build 后的首次上线）
    writeFakeBuild(webPath, "v0", { "lazy-v0.js": "export const v = 0;" });
    expect(lstatSync(webPath).isSymbolicLink()).toBe(false);

    const r1 = buildWebRelease({
      distDir,
      buildId: "20261209-000001-000",
      runBuild: (outDir) => writeFakeBuild(outDir, "v1", { "lazy-v1.js": "export const v = 1;" }),
    });
    expect(lstatSync(webPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(webPath)).toBe(`web-releases/${r1.buildId}`);

    // 构建失败时，dist/web 指向不变，也没有残留临时目录
    expect(() =>
      buildWebRelease({
        distDir,
        buildId: "20261209-000002-000",
        runBuild: (outDir) => {
          mkdirSync(outDir, { recursive: true });
          writeFileSync(join(outDir, "partial.txt"), "broken");
          throw new Error("vite failed");
        },
      }),
    ).toThrow("vite failed");
    expect(readlinkSync(webPath)).toBe(`web-releases/${r1.buildId}`);
    expect(readdirSync(releasesDir).some((name) => name.startsWith(".tmp-"))).toBe(false);

    // 再发 3 个版本：含初始保留 + r1 + r2 + r3 + r4，最终只保留最近 3 个目录
    const r2 = buildWebRelease({
      distDir,
      buildId: "20261209-000003-000",
      runBuild: (outDir) => writeFakeBuild(outDir, "v2"),
    });
    const r3 = buildWebRelease({
      distDir,
      buildId: "20261209-000004-000",
      runBuild: (outDir) => writeFakeBuild(outDir, "v3"),
    });
    const r4 = buildWebRelease({
      distDir,
      buildId: "20261209-000005-000",
      runBuild: (outDir) => writeFakeBuild(outDir, "v4"),
    });

    expect(readlinkSync(webPath)).toBe(`web-releases/${r4.buildId}`);
    const kept = readdirSync(releasesDir).sort();
    expect(kept).toEqual([r2.buildId, r3.buildId, r4.buildId].sort());
    expect(existsSync(join(releasesDir, r1.buildId))).toBe(false);
  });

  it("切换期间并发请求 index.html 与旧版本按需 chunk 均不 404，并通过实时通道通知前端", async () => {
    const distDir = makeTempDir();
    const webDir = join(distDir, "web");
    buildWebRelease({
      distDir,
      buildId: "20261209-010001-000",
      runBuild: (outDir) => writeFakeBuild(outDir, "v1", { "lazy-v1.js": "export const chunk = 'v1';" }),
    });

    const hob = makeHob();
    const app = createApp(hob.runtime, { home: hob.home, webDir });
    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    const detachWs = attachWebSockets(server, hob.runtime);
    const stopWatch = watchWebRelease(webDir, {
      pollMs: 50,
      debounceMs: 10,
      onChange: (version) => hob.runtime.bus.emit({ type: "web-update", version }),
    });
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    const wsBase = `ws://127.0.0.1:${port}`;

    try {
      const login = await fetch(`${base}/api/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "test" }),
      });
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;

      const boot1 = (await (await fetch(`${base}/api/bootstrap`, { headers: { cookie } })).json()) as { webVersion?: string };
      expect(boot1.webVersion).toBe(readWebVersion(webDir));

      const ws = new WebSocket(`${wsBase}/api/events/ws?clientId=tab-1`, { headers: { cookie, origin: base } });
      await once(ws, "open");
      const receivedUpdates: string[] = [];
      ws.on("message", (data) => {
        const event = JSON.parse(String(data)) as { type?: string; version?: string };
        if (event.type === "web-update" && event.version) receivedUpdates.push(event.version);
      });

      // 切换期间持续并发请求首页和旧 chunk
      let running = true;
      const errors: string[] = [];
      const pollLoop = (async () => {
        while (running) {
          const [resHtml, resAsset] = await Promise.all([
            fetch(`${base}/`),
            fetch(`${base}/assets/lazy-v1.js`),
          ]);
          if (resHtml.status !== 200) errors.push(`html:${resHtml.status}`);
          if (resAsset.status !== 200) errors.push(`asset:${resAsset.status}`);
        }
      })();

      buildWebRelease({
        distDir,
        buildId: "20261209-010002-000",
        runBuild: (outDir) => writeFakeBuild(outDir, "v2", { "lazy-v2.js": "export const chunk = 'v2';" }),
      });
      await new Promise((resolve) => setTimeout(resolve, 120));
      running = false;
      await pollLoop;

      expect(errors).toEqual([]);
      // 切到 v2 后，旧页面按需加载 v1 的 chunk 仍然能取到
      const oldChunk = await fetch(`${base}/assets/lazy-v1.js`);
      expect(oldChunk.status).toBe(200);
      expect(await oldChunk.text()).toContain("v1");
      const newHtml = await fetch(`${base}/`);
      expect(await newHtml.text()).toContain("index-v2.js");
      // 文件名带哈希的长期留在浏览器里，网页入口每次都问有没有新版
      expect(oldChunk.headers.get("cache-control")).toContain("immutable");
      expect((await fetch(`${base}/assets/lazy-v2.js`)).headers.get("cache-control")).toContain("immutable");
      expect(newHtml.headers.get("cache-control")).toBe("no-cache");

      // bootstrap 与 WebSocket 都拿到新版本指纹
      const boot2 = (await (await fetch(`${base}/api/bootstrap`, { headers: { cookie } })).json()) as { webVersion?: string };
      expect(boot2.webVersion).not.toBe(boot1.webVersion);
      expect(receivedUpdates).toContain(boot2.webVersion);

      ws.close();
    } finally {
      stopWatch();
      detachWs();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      hob.close();
    }
  });
});
