import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { fauxProvider } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OWNER_ID } from "../src/auth/accounts.ts";
import { installMarketApp } from "../src/app-market.ts";
import { installPluginZip } from "../src/avatar-series-plugin.ts";
import { issueCookie } from "../src/auth/cookie.ts";
import { createApp } from "../src/http.ts";
import { PiHost } from "../src/pi.ts";
import { OFFICIAL_MARKET_KEYS, OFFICIAL_SOURCE, OFFICIAL_SOURCE_URL, OfficialMarketCache, PluginSources } from "../src/plugin-sources.ts";
import { PluginStore } from "../src/plugin-store.ts";
import { findPluginUpdates } from "../src/plugin-updates.ts";
import * as quota from "../src/quota.ts";
import { searchPluginsTool } from "../src/search-plugins.ts";
import { UserPool } from "../src/user-pool.ts";
import { buildZip } from "../src/zip.ts";
import { makeHob } from "./helpers.ts";

const buildMarketScript = fileURLToPath(new URL("../../scripts/build-market.mjs", import.meta.url));
const dirs: string[] = [];
const servers: Server[] = [];

function tempDir(prefix = "hob-market-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
}

function makeGitRepo(pluginVersion = "1.0.0"): string {
  const dir = tempDir("hob-market-git-");
  cpSync(new URL("./fixtures/hob-plugins/", import.meta.url), dir, { recursive: true });
  const manifestPath = join(dir, "github/plugin.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.version = pluginVersion;
  writeFileSync(manifestPath, JSON.stringify(manifest));
  git(dir, "init", "-q");
  git(dir, "add", ".");
  git(dir, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "init");
  return dir;
}

function makeMarketRepo(): string {
  const repo = tempDir("hob-market-src-");
  mkdirSync(join(repo, "alpha/skills/guide"), { recursive: true });
  writeFileSync(
    join(repo, "alpha/plugin.json"),
    JSON.stringify({
      name: "alpha",
      displayName: "Alpha Tool",
      version: "1.0.0",
      description: "Alpha plugin for testing",
      extensions: { "com.hob.plugins": { icon: "icon.svg", categories: ["development"] } },
    }),
  );
  writeFileSync(join(repo, "alpha/mcp.json"), JSON.stringify({ mcpServers: { alpha: { command: "node", args: ["${hob.plugin_root}/server.mjs"], enabled: false } } }));
  writeFileSync(join(repo, "alpha/server.mjs"), "console.log('alpha v1');\n");
  writeFileSync(join(repo, "alpha/icon.svg"), "<svg><circle r='5'/></svg>");
  writeFileSync(join(repo, "alpha/skills/guide/SKILL.md"), "# Alpha Guide\n");

  mkdirSync(join(repo, "beta"), { recursive: true });
  writeFileSync(
    join(repo, "beta/plugin.json"),
    JSON.stringify({
      name: "beta",
      displayName: "Beta Tool",
      version: "1.0.0",
      description: "Beta plugin",
      extensions: { "com.hob.plugins": { icon: "icon.svg" } },
    }),
  );
  writeFileSync(join(repo, "beta/mcp.json"), JSON.stringify({ mcpServers: { beta: { command: "node", args: ["server.mjs"], enabled: false } } }));
  writeFileSync(join(repo, "beta/server.mjs"), "console.log('beta');\n");
  writeFileSync(join(repo, "beta/icon.svg"), "<svg><rect width='4' height='4'/></svg>");

  mkdirSync(join(repo, "apps/notes"), { recursive: true });
  writeFileSync(
    join(repo, "apps/notes/app.json"),
    JSON.stringify({
      id: "notes",
      version: "1.0.0",
      name: "Notes App",
      description: "Static notes app",
      icon: "icon.svg",
      web: true,
      autostart: false,
      license: "MIT",
    }),
  );
  writeFileSync(join(repo, "apps/notes/icon.svg"), "<svg><rect width='8' height='8'/></svg>");
  writeFileSync(join(repo, "apps/notes/index.html"), "<h1>Notes v1</h1>");

  writeFileSync(
    join(repo, "index.json"),
    JSON.stringify({
      name: "Hob 官方",
      plugins: [
        { id: "alpha", path: "alpha" },
        { id: "beta", path: "beta" },
      ],
      apps: [{ id: "notes", path: "apps/notes" }],
    }),
  );
  return repo;
}

interface StaticServer {
  baseUrl: string;
  requests: { method: string; url: string; ifNoneMatch?: string; ifModifiedSince?: string }[];
  setHandler: (fn?: (req: IncomingMessage) => { status?: number; headers?: Record<string, string>; body?: Buffer | string } | undefined) => void;
  close: () => Promise<void>;
}

async function startStaticServer(rootDir: string): Promise<StaticServer> {
  const requests: StaticServer["requests"] = [];
  let customHandler: ((req: IncomingMessage) => { status?: number; headers?: Record<string, string>; body?: Buffer | string } | undefined) | undefined;

  const server = createServer((req, res) => {
    const reqUrl = req.url ?? "/";
    requests.push({
      method: req.method ?? "GET",
      url: reqUrl,
      ifNoneMatch: typeof req.headers["if-none-match"] === "string" ? req.headers["if-none-match"] : undefined,
      ifModifiedSince: typeof req.headers["if-modified-since"] === "string" ? req.headers["if-modified-since"] : undefined,
    });
    const custom = customHandler?.(req);
    if (custom) {
      res.writeHead(custom.status ?? 200, custom.headers);
      res.end(custom.body ?? "");
      return;
    }
    const rel = decodeURIComponent(reqUrl.split("?")[0]).replace(/^\/+/, "");
    const target = resolve(rootDir, rel);
    if (!target.startsWith(resolve(rootDir) + sep) || !existsSync(target)) {
      res.writeHead(404);
      res.end();
      return;
    }
    const body = readFileSync(target);
    const etag = `"${createHash("sha256").update(body).digest("hex").slice(0, 16)}"`;
    const lastModified = new Date(Math.floor(statSync(target).mtimeMs / 1000) * 1000).toUTCString();
    const ifNoneMatch = req.headers["if-none-match"];
    const ifModifiedSince = req.headers["if-modified-since"];
    if (ifNoneMatch ? ifNoneMatch === etag : ifModifiedSince === lastModified) {
      res.writeHead(304, { ETag: etag, "Last-Modified": lastModified });
      res.end();
      return;
    }
    res.writeHead(200, { ETag: etag, "Last-Modified": lastModified });
    res.end(body);
  });

  servers.push(server);
  await new Promise<void>((resolveReady) => server.listen(0, "127.0.0.1", resolveReady));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    setHandler: (fn) => { customHandler = fn; },
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

function buildMarketDir(repoDir: string, outDir: string, privateKeyPem?: string): void {
  const args = [buildMarketScript, repoDir, outDir];
  if (privateKeyPem) {
    const keyPath = join(tempDir("hob-market-key-"), "private.pem");
    writeFileSync(keyPath, privateKeyPem);
    args.push("--key", keyPath);
  }
  execFileSync(process.execPath, args, { encoding: "utf8" });
}

function makeTestWebDir(): string {
  const dir = tempDir("hob-market-web-");
  writeFileSync(join(dir, "index.html"), "<!doctype html><html><body>ok</body></html>");
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((done) => s.close(() => done()))));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("format 1 plugin market", () => {
  it("builds with build-market.mjs, refreshes only index/icons/apps, caches unchanged icons & 304, and installs/updates plugins & apps", async () => {
    const repo = makeMarketRepo();
    const out = tempDir("hob-market-out-");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    buildMarketDir(repo, out, privPem);

    const staticSrv = await startStaticServer(out);
    const hob = makeHob({}, { fetchImpl: globalThis.fetch });
    try {
      const store = new PluginStore(hob.home, undefined, `${staticSrv.baseUrl}/index.json`, {
        officialKeys: [pubPem],
        fallbackUrl: "file:///missing-fallback",
      });
      await store.sources.open();

      // Refresh downloaded index, signature, icons, and app package, NOT plugin packages
      const fetchedUrls = staticSrv.requests.map((r) => r.url);
      expect(fetchedUrls).toContain("/index.json");
      expect(fetchedUrls).toContain("/index.json.sig");
      expect(fetchedUrls.some((u) => u.startsWith("/icons/"))).toBe(true);
      expect(fetchedUrls.some((u) => u.startsWith("/packages/apps/notes/"))).toBe(true);
      expect(fetchedUrls.some((u) => u.startsWith("/packages/alpha/"))).toBe(false);
      expect(fetchedUrls.some((u) => u.startsWith("/packages/beta/"))).toBe(false);

      // Icons and catalog work before downloading plugin packages
      expect(store.icon("alpha", OFFICIAL_SOURCE)?.type).toBe("image/svg+xml");
      expect(store.catalog().map((p) => p.id)).toEqual(["vault", "alpha", "beta"]);
      expect(store.sources.appCatalog().map((a) => a.id)).toEqual(["notes"]);

      // Conditional refresh (304) does not rewrite index.json or re-fetch icons
      const indexPath = join(hob.home, "cache/plugin-sources/official/index.json");
      const mtimeBefore = statSync(indexPath).mtimeMs;
      staticSrv.requests.length = 0;
      await store.sources.refresh(OFFICIAL_SOURCE);
      expect(staticSrv.requests.map((r) => r.url)).toEqual(["/index.json"]);
      expect(staticSrv.requests[0]!.ifNoneMatch).toBeTruthy();
      expect(staticSrv.requests[0]!.ifModifiedSince).toBeTruthy();
      expect(statSync(indexPath).mtimeMs).toBe(mtimeBefore);

      // Installing alpha downloads and verifies its zip package on demand
      staticSrv.requests.length = 0;
      const staged = await store.prepareProviderDirectory("alpha", false, OFFICIAL_SOURCE);
      try {
        const installed = store.install("alpha", false, false, OFFICIAL_SOURCE, staged);
        expect(installed.version).toBe("1.0.0");
      } finally {
        rmSync(staged, { recursive: true, force: true });
      }
      expect(staticSrv.requests.some((r) => r.url.startsWith("/packages/alpha/1.0.0-"))).toBe(true);
      expect(readFileSync(join(hob.home, "plugins/alpha/server.mjs"), "utf8")).toContain("alpha v1");
      expect(store.skills("alpha")).toEqual(["guide"]);
    } finally {
      hob.close();
    }

    // End-to-end via HTTP routes + installMarketApp + update
    const customRuntimeHob = makeHob({}, { fetchImpl: globalThis.fetch });
    try {
      (customRuntimeHob.runtime.plugins.store.sources as unknown as { officialUrl: string }).officialUrl = `${staticSrv.baseUrl}/index.json`;
      const app = createApp(customRuntimeHob.runtime, { webDir: makeTestWebDir(), home: customRuntimeHob.home });
      const cookie = `hob=${issueCookie(customRuntimeHob.runtime.config)}`;

      const catRes = await app.request("/api/plugins/catalog", { headers: { cookie } });
      expect(catRes.status).toBe(200);
      const catBody = await catRes.json() as { plugins: { id: string }[]; apps: { id: string }[] };
      expect(catBody.plugins.map((p) => p.id)).toContain("alpha");
      expect(catBody.apps.map((a) => a.id)).toContain("notes");

      const installRes = await app.request("/api/plugins/alpha/install", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ source: OFFICIAL_SOURCE }),
      });
      expect(installRes.status).toBe(200);
      expect(readFileSync(join(customRuntimeHob.home, "plugins/alpha/server.mjs"), "utf8")).toContain("alpha v1");

      const appInstall = await installMarketApp(customRuntimeHob.runtime, {
        appId: "notes",
        source: OFFICIAL_SOURCE,
        assistantId: "hob",
        start: false,
      });
      expect(appInstall.app.id).toBe("notes");

      // Update alpha to 1.1.0 with unchanged icon -> unchanged icon is NOT re-fetched
      const alphaManifest = JSON.parse(readFileSync(join(repo, "alpha/plugin.json"), "utf8"));
      alphaManifest.version = "1.1.0";
      writeFileSync(join(repo, "alpha/plugin.json"), JSON.stringify(alphaManifest));
      writeFileSync(join(repo, "alpha/server.mjs"), "console.log('alpha v1.1');\n");
      buildMarketDir(repo, out, privPem);

      staticSrv.requests.length = 0;
      await customRuntimeHob.runtime.plugins.store.sources.refresh(OFFICIAL_SOURCE);
      expect(staticSrv.requests.some((r) => r.url.startsWith("/icons/"))).toBe(false);
      expect(findPluginUpdates(customRuntimeHob.runtime.plugins.store)).toEqual([
        { id: "alpha", source: OFFICIAL_SOURCE, current: "1.0.0", latest: "1.1.0" },
      ]);

      const updateRes = await app.request("/api/plugins/alpha/update", { method: "POST", headers: { cookie } });
      expect(updateRes.status).toBe(200);
      expect(readFileSync(join(customRuntimeHob.home, "plugins/alpha/server.mjs"), "utf8")).toContain("alpha v1.1");
    } finally {
      customRuntimeHob.close();
    }
  });

  it("verifies Ed25519 signatures (including rotated keys), rejects invalid signatures while keeping prior snapshot, and skips sig when HOB_PLUGIN_OFFICIAL_URL is overridden", async () => {
    const repo = makeMarketRepo();
    const out = tempDir("hob-market-sig-");
    const kp1 = generateKeyPairSync("ed25519");
    const kp2 = generateKeyPairSync("ed25519");
    const priv1 = kp1.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const pub1 = kp1.publicKey.export({ type: "spki", format: "pem" }).toString();
    const priv2 = kp2.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const pub2 = kp2.publicKey.export({ type: "spki", format: "pem" }).toString();

    buildMarketDir(repo, out, priv1);
    const staticSrv = await startStaticServer(out);
    const home = tempDir("hob-sig-home-");

    // 1. Valid signature with key 1
    const sources = new PluginSources(home, undefined, `${staticSrv.baseUrl}/index.json`, {
      officialKeys: [pub1, pub2],
      fallbackUrl: "file:///missing-fallback",
    });
    await sources.open();
    expect(sources.catalog().map((p) => p.id)).toEqual(["alpha", "beta"]);

    // 2. Key rotation: signed with key 2 still succeeds
    const m = JSON.parse(readFileSync(join(repo, "alpha/plugin.json"), "utf8"));
    m.version = "1.1.0";
    writeFileSync(join(repo, "alpha/plugin.json"), JSON.stringify(m));
    buildMarketDir(repo, out, priv2);
    await sources.refresh(OFFICIAL_SOURCE);
    expect(sources.catalog().find((p) => p.id === "alpha")?.version).toBe("1.1.0");

    // 3. Invalid signature (wrong sig bytes on updated index) -> rejects, keeps 1.1.0 snapshot, records error
    const m2 = JSON.parse(readFileSync(join(repo, "alpha/plugin.json"), "utf8"));
    m2.version = "1.2.0";
    writeFileSync(join(repo, "alpha/plugin.json"), JSON.stringify(m2));
    buildMarketDir(repo, out, priv2);
    writeFileSync(join(out, "index.json.sig"), `${Buffer.from("bad-signature").toString("base64")}\n`);
    await expect(sources.refresh(OFFICIAL_SOURCE)).rejects.toThrow("签名");
    expect(sources.list()[0]!.error).toContain("签名");
    expect(sources.catalog().find((p) => p.id === "alpha")?.version).toBe("1.1.0");

    // 4. Default OFFICIAL_SOURCE_URL enforces OFFICIAL_MARKET_KEYS (cannot accept unsigned/wrong-key response)
    expect(OFFICIAL_MARKET_KEYS.length).toBeGreaterThan(0);
    const fakeOfficialFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === OFFICIAL_SOURCE_URL) {
        return new Response(readFileSync(join(out, "index.json")), { status: 200 });
      }
      if (url === `${OFFICIAL_SOURCE_URL}.sig`) {
        return new Response(sign(null, readFileSync(join(out, "index.json")), kp1.privateKey).toString("base64"), { status: 200 });
      }
      return new Response(null, { status: 404 });
    };
    const defaultSources = new PluginSources(tempDir("hob-default-sig-"), undefined, OFFICIAL_SOURCE_URL, {
      fallbackUrl: "file:///missing-fallback",
      fetchImpl: fakeOfficialFetch,
    });
    await expect(defaultSources.refresh(OFFICIAL_SOURCE)).rejects.toThrow("签名校验失败");

    // 5. Overriding officialUrl (HOB_PLUGIN_OFFICIAL_URL) without officialKeys does not require .sig
    rmSync(join(out, "index.json.sig"), { force: true });
    const overrideSources = new PluginSources(tempDir("hob-override-url-"), undefined, `${staticSrv.baseUrl}/index.json`, {
      fallbackUrl: "file:///missing-fallback",
    });
    await overrideSources.open();
    expect(overrideSources.catalog().map((p) => p.id)).toEqual(["alpha", "beta"]);
  });

  it("rejects mismatched package hash, size, plugin.json, zip traversal, and unknown format > 1", async () => {
    const repo = makeMarketRepo();
    const out = tempDir("hob-market-badpkg-");
    buildMarketDir(repo, out);
    const staticSrv = await startStaticServer(out);

    // Prepare runtime with unsigned overridden URL
    const hob = makeHob({}, { fetchImpl: globalThis.fetch });
    try {
      const store = hob.runtime.plugins.store;
      (store.sources as unknown as { officialUrl: string }).officialUrl = `${staticSrv.baseUrl}/index.json`;
      await store.sources.open();

      // Install alpha 1.0.0 first
      const stagedOk = await store.prepareProviderDirectory("alpha", false, OFFICIAL_SOURCE);
      store.install("alpha", false, false, OFFICIAL_SOURCE, stagedOk);
      rmSync(stagedOk, { recursive: true, force: true });

      // Publish 1.1.0, then tamper with zip bytes in place so sha256/size fails
      const m = JSON.parse(readFileSync(join(repo, "alpha/plugin.json"), "utf8"));
      m.version = "1.1.0";
      writeFileSync(join(repo, "alpha/plugin.json"), JSON.stringify(m));
      buildMarketDir(repo, out);
      const index11 = JSON.parse(readFileSync(join(out, "index.json"), "utf8"));
      const pkgRel = index11.plugins.find((p: { id: string }) => p.id === "alpha").package as string;
      const validZip = readFileSync(join(out, pkgRel));

      // A. Size mismatch
      await store.sources.refresh(OFFICIAL_SOURCE);
      writeFileSync(join(out, pkgRel), Buffer.concat([validZip, Buffer.from("x")]));
      await expect(store.prepareProviderDirectory("alpha", true)).rejects.toThrow("大小与索引不一致");

      // B. Hash mismatch (same size, flipped byte)
      const flipped = Buffer.from(validZip);
      flipped[flipped.length - 1] ^= 0xff;
      writeFileSync(join(out, pkgRel), flipped);
      await expect(store.prepareProviderDirectory("alpha", true)).rejects.toThrow("哈希校验失败");

      // C. Zip manifest differs from index manifest (even when hash/size match index)
      const tamperedZip = buildZip([
        { name: "plugin.json", data: Buffer.from(JSON.stringify({ name: "alpha", version: "9.9.9" })) },
        { name: "mcp.json", data: Buffer.from(JSON.stringify({ mcpServers: { alpha: { command: "node", args: ["server.mjs"], enabled: false } } })) },
      ]);
      const tamperedHash = createHash("sha256").update(tamperedZip).digest("hex");
      const tamperedPkg = `packages/alpha/1.1.0-${tamperedHash.slice(0, 12)}.zip`;
      writeFileSync(join(out, tamperedPkg), tamperedZip);
      const idxTampered = JSON.parse(readFileSync(join(out, "index.json"), "utf8"));
      idxTampered.plugins[0].package = tamperedPkg;
      idxTampered.plugins[0].sha256 = tamperedHash;
      idxTampered.plugins[0].size = tamperedZip.length;
      writeFileSync(join(out, "index.json"), JSON.stringify(idxTampered));
      await store.sources.refresh(OFFICIAL_SOURCE);
      await expect(store.prepareProviderDirectory("alpha", true)).rejects.toThrow("plugin.json 与索引不一致");

      // D. Zip path traversal rejected by readZip
      const dummyZip = buildZip([{ name: "x1/a.txt", data: Buffer.from("bad") }]);
      const traversalZip = Buffer.from(dummyZip.toString("latin1").replaceAll("x1/a.txt", "../a.txt"), "latin1");
      // Note: CRC won't be affected because name isn't CRC'd, so readZip will reach safeZipPath check!
      const travHash = createHash("sha256").update(traversalZip).digest("hex");
      const travPkg = `packages/alpha/1.2.0-${travHash.slice(0, 12)}.zip`;
      writeFileSync(join(out, travPkg), traversalZip);
      idxTampered.plugins[0].package = travPkg;
      idxTampered.plugins[0].sha256 = travHash;
      idxTampered.plugins[0].size = traversalZip.length;
      writeFileSync(join(out, "index.json"), JSON.stringify(idxTampered));
      await store.sources.refresh(OFFICIAL_SOURCE);
      await expect(store.prepareProviderDirectory("alpha", true)).rejects.toThrow("不安全的路径");

      // E. format > 1 reports "需要更新 Hob" and preserves previous snapshot
      writeFileSync(join(out, "index.json"), JSON.stringify({ format: 2, plugins: [] }));
      await expect(store.sources.refresh(OFFICIAL_SOURCE)).rejects.toThrow("需要更新 Hob");
      expect(store.sources.list()[0]!.error).toContain("需要更新 Hob");
      expect(store.catalog().find((p) => p.id === "alpha")?.version).toBe("1.1.0");
    } finally {
      hob.close();
    }
  });

  it("falls back to git repo only when no local cache exists, and keeps previous cache when offline", async () => {
    const gitRepo = makeGitRepo("1.5.0");
    const home = tempDir("hob-fallback-home-");
    const sources = new PluginSources(home, undefined, "http://127.0.0.1:1/dead-market/index.json", {
      fallbackUrl: pathToFileURL(gitRepo).href,
      fetchImpl: globalThis.fetch,
    });

    // 1. No local cache + unreachable market -> falls back to git repo
    await sources.open();
    expect(sources.catalog().find((p) => p.id === "github")?.version).toBe("1.5.0");

    // Update git repo to 1.6.0, verify subsequent market failure preserves 1.5.0 instead of re-cloning git
    const manifestPath = join(gitRepo, "github/plugin.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.version = "1.6.0";
    writeFileSync(manifestPath, JSON.stringify(manifest));
    git(gitRepo, "add", "-A");
    git(gitRepo, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "bump");

    await expect(sources.refresh(OFFICIAL_SOURCE)).rejects.toThrow();
    expect(sources.list()[0]!.error).toBeTruthy();
    expect(sources.catalog().find((p) => p.id === "github")?.version).toBe("1.5.0");
  });

  it("shares official index, icons, and packages across two users in UserPool (fetched once)", async () => {
    const repo = makeMarketRepo();
    const out = tempDir("hob-market-multi-");
    buildMarketDir(repo, out);
    const staticSrv = await startStaticServer(out);

    const hostHome = tempDir("hob-pool-home-");
    const webDir = makeTestWebDir();
    const sharedOfficial = new OfficialMarketCache(hostHome, undefined, `${staticSrv.baseUrl}/index.json`, {
      fallbackUrl: "file:///missing-fallback",
      fetchImpl: globalThis.fetch,
    });

    const stopping = new AbortController();
    const pool = new UserPool({
      home: hostHome,
      config: {
        passwordHash: "hash",
        cookieSecret: "secret",
        host: "127.0.0.1",
        port: 0,
        apps: { sameOrigin: false },
        multiUser: { url: "http://127.0.0.1", ownerEmail: "owner@example.com" },
      },
      webDir,
      port: 0,
      shutdownSignal: stopping.signal,
      active: async () => true,
      setWake: async () => {},
      dueWakes: async () => [],
      createPi: (userHome) => new PiHost({
        home: userHome,
        engineDir: join(userHome, "system/engine"),
        nativeProviders: [fauxProvider({ provider: "hob-faux", models: [{ id: "f1" }] }).provider],
      }),
      runtimeOptions: { fetchImpl: globalThis.fetch, officialMarket: sharedOfficial },
    });

    try {
      const ownerLease = await pool.acquire(OWNER_ID);
      const guestLease = await pool.acquire("alice");
      try {
        // Both users fetch /api/plugins/catalog concurrently -> market index & icons fetched only ONCE
        const [res1, res2] = await Promise.all([
          ownerLease.user.app.request("/api/plugins/catalog", { headers: { cookie: `hob=${ownerLease.user.cookie}` } }),
          guestLease.user.app.request("/api/plugins/catalog", { headers: { cookie: `hob=${guestLease.user.cookie}` } }),
        ]);
        expect(res1.status).toBe(200);
        expect(res2.status).toBe(200);
        expect(staticSrv.requests.filter((r) => r.url === "/index.json")).toHaveLength(1);
        const iconRequests = staticSrv.requests.filter((r) => r.url.startsWith("/icons/"));
        expect(new Set(iconRequests.map((r) => r.url)).size).toBe(iconRequests.length);

        // Both users install alpha -> package zip downloaded only ONCE
        staticSrv.requests.length = 0;
        const [inst1, inst2] = await Promise.all([
          ownerLease.user.app.request("/api/plugins/alpha/install", {
            method: "POST",
            headers: { cookie: `hob=${ownerLease.user.cookie}`, "content-type": "application/json" },
            body: JSON.stringify({ source: OFFICIAL_SOURCE }),
          }),
          guestLease.user.app.request("/api/plugins/alpha/install", {
            method: "POST",
            headers: { cookie: `hob=${guestLease.user.cookie}`, "content-type": "application/json" },
            body: JSON.stringify({ source: OFFICIAL_SOURCE }),
          }),
        ]);
        expect(inst1.status).toBe(200);
        expect(inst2.status).toBe(200);
        expect(staticSrv.requests.filter((r) => r.url.startsWith("/packages/alpha/"))).toHaveLength(1);
        expect(existsSync(join(hostHome, "plugins/alpha/server.mjs"))).toBe(true);
        expect(existsSync(join(hostHome, "users/alice/plugins/alpha/server.mjs"))).toBe(true);
        // Guest user home does not duplicate the official cache
        expect(existsSync(join(hostHome, "users/alice/cache/plugin-sources/official"))).toBe(false);
      } finally {
        ownerLease.release();
        guestLease.release();
      }
    } finally {
      await pool.close();
      stopping.abort();
    }
  });

  it("hides and rejects plugins when offersPlugin returns false, while keeping installed ones working and updatable", async () => {
    const repo = makeMarketRepo();
    const out = tempDir("hob-market-offers-");
    buildMarketDir(repo, out);
    const staticSrv = await startStaticServer(out);

    const hob = makeHob({}, { fetchImpl: globalThis.fetch });
    try {
      (hob.runtime.plugins.store.sources as unknown as { officialUrl: string }).officialUrl = `${staticSrv.baseUrl}/index.json`;
      const app = createApp(hob.runtime, { webDir: makeTestWebDir(), home: hob.home });
      const cookie = `hob=${issueCookie(hob.runtime.config)}`;
      await hob.runtime.plugins.store.sources.open();

      // Install alpha BEFORE offersPlugin blocks it
      const preInstall = await app.request("/api/plugins/alpha/install", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ source: OFFICIAL_SOURCE }),
      });
      expect(preInstall.status).toBe(200);

      // Now block "beta" and "alpha" (and any custom/zip named "blocked") via offersPlugin
      vi.spyOn(quota, "offersPlugin").mockImplementation((_home, manifest) => {
        const name = typeof manifest.name === "string" ? manifest.name : "";
        return name !== "beta" && name !== "alpha" && name !== "blocked";
      });

      // 1. Market catalog hides alpha and beta
      const catRes = await app.request("/api/plugins/catalog", { headers: { cookie } });
      expect(catRes.status).toBe(200);
      const catBody = await catRes.json() as { plugins: { id: string }[] };
      expect(catBody.plugins.map((p) => p.id)).not.toContain("beta");
      expect(catBody.plugins.map((p) => p.id)).not.toContain("alpha");

      // 2. search_plugins hides beta (and alpha)
      const searchText = (await searchPluginsTool(hob.runtime.plugins, "hob").execute("s1", {})).content[0].text;
      expect(searchText).not.toContain("Beta Tool");
      expect(searchText).not.toContain("Alpha Tool");

      // 3. Source install of beta is rejected
      const badInstall = await app.request("/api/plugins/beta/install", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ source: OFFICIAL_SOURCE }),
      });
      expect(badInstall.status).toBe(400);
      expect((await badInstall.json() as { error: string }).error).toContain("这台服务器不提供这个插件");

      // 4. Zip upload/install of blocked is rejected
      const zipBytes = buildZip([
        { name: "plugin.json", data: Buffer.from(JSON.stringify({ name: "blocked", version: "1.0.0" })) },
        { name: "mcp.json", data: Buffer.from(JSON.stringify({ mcpServers: {} })) },
      ]);
      expect(() => installPluginZip(hob.runtime.plugins.store, zipBytes)).toThrow("这台服务器不提供这个插件");
      const form = new FormData();
      form.append("file", new File([new Uint8Array(zipBytes)], "blocked.zip", { type: "application/zip" }));
      const uploadRes = await app.request("/api/plugins/upload", { method: "POST", headers: { cookie }, body: form });
      expect(uploadRes.status).toBe(400);
      expect((await uploadRes.json() as { error: string }).error).toContain("这台服务器不提供这个插件");

      // 5. Custom MCP add of blocked is rejected
      const customRes = await app.request("/api/plugins/custom", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ id: "blocked", server: { command: "node", args: ["x.js"] } }),
      });
      expect(customRes.status).toBe(400);
      expect((await customRes.json() as { error: string }).error).toContain("这台服务器不提供这个插件");

      // 6. Already-installed alpha still appears in /api/plugins and CAN update to 1.1.0!
      const listRes = await app.request("/api/plugins", { headers: { cookie } });
      expect(listRes.status).toBe(200);
      expect((await listRes.json() as { plugins: { plugin: { id: string } }[] }).plugins.map((p) => p.plugin.id)).toContain("alpha");

      const alphaManifest = JSON.parse(readFileSync(join(repo, "alpha/plugin.json"), "utf8"));
      alphaManifest.version = "1.1.0";
      writeFileSync(join(repo, "alpha/plugin.json"), JSON.stringify(alphaManifest));
      writeFileSync(join(repo, "alpha/server.mjs"), "console.log('alpha v1.1');\n");
      buildMarketDir(repo, out);
      await hob.runtime.plugins.store.sources.refresh(OFFICIAL_SOURCE);
      expect(findPluginUpdates(hob.runtime.plugins.store)).toEqual([
        { id: "alpha", source: OFFICIAL_SOURCE, current: "1.0.0", latest: "1.1.0" },
      ]);

      const updateRes = await app.request("/api/plugins/alpha/update", { method: "POST", headers: { cookie } });
      expect(updateRes.status).toBe(200);
      expect(hob.runtime.plugins.store.get("alpha").version).toBe("1.1.0");
    } finally {
      hob.close();
    }
  });
});
