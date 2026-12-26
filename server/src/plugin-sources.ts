import { execFile } from "node:child_process";
import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { getMimeType } from "hono/utils/mime";
import { userDb } from "./db.ts";
import { APP_ID_RE, parseAppManifest, resolveSafeAppPath, type AppManifest } from "./app-manifest.ts";
import { avatarSeriesDeclarations, pluginConfig, providerDeclarations } from "./plugin-config.ts";
import { failureReason } from "./failure-reason.ts";
import { proxyEnvironment, type ProxyEnvironmentSettings } from "./network-proxy.ts";
import { runInSandbox } from "./sandbox/index.ts";
import { inContainers } from "./sandbox/workspace.ts";
import { scrubSubprocessEnv } from "./subprocess-env.ts";
import { readZip } from "./zip.ts";

export const OFFICIAL_SOURCE = "official";
export const OFFICIAL_SOURCE_URL = "https://hob-bot.com/market/index.json";
export const OFFICIAL_FALLBACK_GIT_URL = "https://github.com/FFatTiger/hob-plugins";
/** 官方市场索引的验签公钥（Ed25519，SPKI）。两把都认：第二把备用，哪天第一把要换，已经装出去的版本照样能读。 */
export const OFFICIAL_MARKET_KEYS: readonly string[] = [
  "MCowBQYDK2VwAyEAjKQDJhAjGdK/9cyzk/qk1I+At4Dj1moggjHrGsewXlI=",
  "MCowBQYDK2VwAyEA+XsCo/+L32mttuT/jTswQjqb8dlHrHcjlfVJ8new6dY=",
].map((key) => `-----BEGIN PUBLIC KEY-----\n${key}\n-----END PUBLIC KEY-----`);

const SOURCES = "system/plugin-sources.json";
const META_FILE = ".meta.json";
const FILE_LIMIT = 1024 * 1024;
const SOURCE_LIMIT = 20 * 1024 * 1024;
const SIG_LIMIT = 64 * 1024;
const SUPPORTED_FORMAT = 1;
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const exec = promisify(execFile);
type Obj = Record<string, unknown>;
const object = (value: unknown): value is Obj => value !== null && typeof value === "object" && !Array.isArray(value);
const json = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));
const sha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

export interface PluginSource { id: string; url: string; name: string; subtitle?: string; updatedAt?: string; error?: string }
export interface SourceEntry { id: string; version: string; manifest: Obj; source: string; sourceName: string; sourceSubtitle?: string; path: string; hasProviders?: boolean; error?: string }
export interface SourceAppEntry { id: string; version: string; manifest: AppManifest; source: string; sourceName: string; sourceSubtitle?: string; path: string; error?: string }

interface SourceCacheMeta {
  format?: number;
  url?: string;
  etag?: string;
  lastModified?: string;
  subtitle?: string;
  updatedAt?: string;
  error?: string;
  appHashes?: Record<string, string>;
  appErrors?: Record<string, string>;
}

export interface PluginSourcesOptions {
  /** 多人服务器共用同一份官方市场缓存 */
  officialMarket?: OfficialMarketCache;
  /** 仅测试：覆盖官方源验签公钥列表 */
  officialKeys?: readonly string[];
  /** 仅测试：覆盖官方源拉取失败且本地无缓存时退回的 git 地址 */
  fallbackUrl?: string;
  /** 仅测试：自定义 fetch */
  fetchImpl?: typeof fetch;
}

function safePath(value: unknown): string {
  if (typeof value !== "string" || !value || value.includes("\\") || isAbsolute(value) || value.split("/").some(part => !part || part === "." || part === "..") || /[?#\x00-\x1f]/.test(value)) throw new Error("插件源包含不安全的文件路径");
  return value;
}

function stableJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableJson);
  if (object(value)) {
    const out: Obj = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = stableJson(value[key]);
    }
    return out;
  }
  return value;
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(stableJson(a)) === JSON.stringify(stableJson(b));
}

export function sourceName(url: string): string {
  const trimmed = url.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      if (parsed.pathname.toLowerCase().endsWith(".json")) return parsed.hostname;
      const parts = parsed.pathname.replace(/\/$/, "").replace(/\.git$/, "").split("/").filter(Boolean);
      return parts.length >= 2 ? parts.slice(-2).join("/") : parsed.hostname;
    }
    return parsed.pathname.split("/").filter(Boolean).at(-1)?.replace(/\.git$/, "") || trimmed;
  } catch {
    const ssh = /^[^@\s]+@[^:\s]+:(.+)$/.exec(trimmed);
    if (ssh) {
      const parts = ssh[1].replace(/\/$/, "").replace(/\.git$/, "").split("/").filter(Boolean);
      if (parts.length >= 2) return parts.slice(-2).join("/");
    }
    return trimmed.split("/").filter(Boolean).at(-1)?.replace(/\.git$/, "") || trimmed;
  }
}

export function isJsonUrl(url: string): boolean {
  try { const parsed = new URL(url); return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.pathname.toLowerCase().endsWith(".json"); } catch { return false; }
}

export function isGitSourceUrl(url: string): boolean {
  return !isJsonUrl(url);
}

function checkTree(root: string): void {
  let total = 0;
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) throw new Error("插件源不能包含符号链接");
      if (stat.isDirectory()) walk(path);
      else if (stat.isFile()) {
        if (stat.size > FILE_LIMIT) throw new Error(`插件源文件超过 1 MB：${name}`);
        total += stat.size;
        if (total > SOURCE_LIMIT) throw new Error("插件源超过 20 MB");
      } else throw new Error("插件源包含不支持的文件");
    }
  };
  walk(root);
}

function readMeta(dir: string): SourceCacheMeta | undefined {
  const path = join(dir, META_FILE);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = json(path);
    return object(parsed) ? (parsed as SourceCacheMeta) : undefined;
  } catch {
    return undefined;
  }
}

function writeMeta(dir: string, meta: SourceCacheMeta): void {
  mkdirSync(dir, { recursive: true });
  const target = join(dir, META_FILE);
  const tmp = `${target}.${randomUUID()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(meta, null, 2)}\n`);
  renameSync(tmp, target);
}

function signatureUrl(address: string): string {
  const url = new URL(address);
  url.pathname = `${url.pathname}.sig`;
  return url.toString();
}

function validateFormat(index: Obj): number | undefined {
  if (index.format === undefined) return undefined;
  if (typeof index.format !== "number" || !Number.isInteger(index.format) || index.format < 1) {
    throw new Error("插件源索引无效");
  }
  if (index.format > SUPPORTED_FORMAT) {
    throw new Error("插件市场索引版本过新，需要更新 Hob");
  }
  return index.format;
}

async function fetchBytes(
  fetchFn: typeof fetch,
  url: string,
  options: { signal: AbortSignal; limit: number; headers?: Record<string, string>; label?: string; allowNotModified?: boolean },
): Promise<{ status: 304; etag?: string; lastModified?: string } | { status: 200; bytes: Buffer; etag?: string; lastModified?: string }> {
  const response = await fetchFn(url, {
    signal: AbortSignal.any([options.signal, AbortSignal.timeout(30_000)]),
    redirect: "error",
    ...(options.headers ? { headers: options.headers } : {}),
  });
  const etag = response.headers.get("etag") ?? undefined;
  const lastModified = response.headers.get("last-modified") ?? undefined;
  if (options.allowNotModified && response.status === 304) {
    await response.body?.cancel().catch(() => {});
    return { status: 304, ...(etag ? { etag } : {}), ...(lastModified ? { lastModified } : {}) };
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}：${url}`);
  const reader = response.body?.getReader();
  if (!reader) throw new Error("响应没有内容");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > options.limit) throw new Error(options.label ?? "插件源文件超过上限");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return { status: 200, bytes: Buffer.concat(chunks), ...(etag ? { etag } : {}), ...(lastModified ? { lastModified } : {}) };
}

function verifyMarketSignature(indexBytes: Buffer, sigText: string, keys: readonly string[]): void {
  const sigBytes = Buffer.from(sigText.trim(), "base64");
  if (!sigBytes.length) throw new Error("官方插件市场签名无效");
  const ok = keys.some((pem) => {
    try {
      return verify(null, indexBytes, createPublicKey(pem), sigBytes);
    } catch {
      return false;
    }
  });
  if (!ok) throw new Error("官方插件市场签名校验失败");
}

function writeCleanJson(path: string, value: unknown): void {
  mkdirSync(resolve(path, ".."), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function unpackEntries(entries: ReturnType<typeof readZip>, destDir: string): void {
  mkdirSync(destDir, { recursive: true });
  for (const entry of entries) {
    const target = resolve(destDir, entry.name);
    if (!target.startsWith(destDir + sep)) throw new Error(`插件源包含不安全的文件路径：${entry.name}`);
    mkdirSync(resolve(target, ".."), { recursive: true });
    writeFileSync(target, entry.data);
  }
}

function validateMarketPackageSpec(item: Obj): { packagePath: string; sha256: string; size: number } {
  const packagePath = safePath(item.package);
  const sha256 = typeof item.sha256 === "string" ? item.sha256.trim().toLowerCase() : "";
  if (!SHA256_RE.test(sha256)) throw new Error("插件包 sha256 无效");
  if (typeof item.size !== "number" || !Number.isSafeInteger(item.size) || item.size < 0 || item.size > SOURCE_LIMIT) {
    throw new Error(typeof item.size === "number" && item.size > SOURCE_LIMIT ? "插件包超过 20 MB" : "插件包大小无效");
  }
  return { packagePath, sha256, size: item.size };
}

interface PullContext {
  id: string;
  url: string;
  dir: string;
  root: string;
  home: string;
  signal: AbortSignal;
  proxy: () => ProxyEnvironmentSettings;
  fetchFn: typeof fetch;
  sigKeys?: readonly string[];
  fallbackUrl?: string;
  sandboxGit: boolean;
}

async function cloneGit(ctx: PullContext, gitUrl: string, temp: string): Promise<void> {
  const hash = gitUrl.indexOf("#");
  const url = hash < 0 ? gitUrl : gitUrl.slice(0, hash);
  const branch = hash < 0 ? "" : gitUrl.slice(hash + 1);
  if (!url || url.startsWith("-") || (hash >= 0 && (!branch || branch.startsWith("-")))) throw new Error("仓库地址或分支无效");
  const env = { ...proxyEnvironment(scrubSubprocessEnv(process.env, undefined, { home: ctx.home, userTools: false }), ctx.proxy()), GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const clone = ["-c", "core.hooksPath=/dev/null", "-c", "protocol.ext.allow=never", "clone", "--depth", "1", ...(branch ? ["--branch", branch] : []), "--", url];
  try {
    // 自定义 git 源由用户在容器内拉取，防止访问宿主机目录或内网；官方退回仓库地址固定，不在用户沙箱内拉
    if (ctx.sandboxGit && inContainers()) {
      const pack = 'set -e; dir=$(mktemp -d); trap \'rm -rf "$dir"\' EXIT; git "$@" "$dir/s" >&2; rm -rf "$dir/s/.git"; tar -C "$dir/s" -cf - .';
      const { stdout } = await runInSandbox(ctx.home, "sh", ["-c", pack, "sh", ...clone], { cwd: "/tmp", env, timeoutMs: 60_000, maxBytes: 2 * SOURCE_LIMIT, signal: ctx.signal });
      mkdirSync(temp, { recursive: true });
      await new Promise<void>((done, fail) => { const tar = execFile("tar", ["-C", temp, "--no-same-owner", "--no-same-permissions", "-xf", "-"], (error) => error ? fail(error) : done()); tar.stdin!.on("error", () => {}); tar.stdin!.end(stdout); });
    } else {
      await exec("git", [...clone, temp], { timeout: 30_000, maxBuffer: 1024 * 1024, env, signal: ctx.signal });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("这台机器没有装 git，可以改填索引 JSON 的地址");
    throw new Error(`git 拉取失败：${failureReason(error)}`);
  }
  rmSync(join(temp, ".git"), { recursive: true, force: true });
  checkTree(temp);
  const index = json(join(temp, "index.json"));
  if (!object(index) || !Array.isArray(index.plugins) || (index.apps !== undefined && !Array.isArray(index.apps))) throw new Error("插件源索引无效");
  for (const item of [...index.plugins, ...(Array.isArray(index.apps) ? index.apps : [])]) if (object(item) && item.path !== undefined) safePath(item.path);
}

async function downloadFormat1(
  ctx: PullContext,
  address: string,
  temp: string,
  indexBytes: Buffer,
  index: Obj,
  existingMeta: SourceCacheMeta | undefined,
  etag?: string,
  lastModified?: string,
): Promise<SourceCacheMeta> {
  mkdirSync(temp, { recursive: true });
  writeFileSync(join(temp, "index.json"), indexBytes);

  const iconCache = new Map<string, Buffer>();
  const obtainIcon = async (iconRef: unknown): Promise<Buffer | undefined> => {
    if (typeof iconRef !== "string" || !iconRef) return undefined;
    const rel = safePath(iconRef);
    const cached = iconCache.get(rel);
    if (cached) return cached;
    const existingFile = resolve(ctx.dir, rel);
    // 图标按内容哈希命名，命中本地已有缓存就不再重拉
    if (existingFile.startsWith(ctx.dir + sep) && existsSync(existingFile) && !lstatSync(existingFile).isSymbolicLink()) {
      const bytes = readFileSync(existingFile);
      iconCache.set(rel, bytes);
      const dest = resolve(temp, rel);
      if (dest.startsWith(temp + sep)) {
        mkdirSync(resolve(dest, ".."), { recursive: true });
        writeFileSync(dest, bytes);
      }
      return bytes;
    }
    const iconUrl = new URL(rel.split("/").map(encodeURIComponent).join("/"), address).toString();
    const res = await fetchBytes(ctx.fetchFn, iconUrl, { signal: ctx.signal, limit: FILE_LIMIT, label: "插件源文件超过 1 MB" });
    if (res.status !== 200) return undefined;
    iconCache.set(rel, res.bytes);
    const dest = resolve(temp, rel);
    if (dest.startsWith(temp + sep)) {
      mkdirSync(resolve(dest, ".."), { recursive: true });
      writeFileSync(dest, res.bytes);
    }
    return res.bytes;
  };

  // 图标各是一个小文件，一起取：两百个一个个取，第一次打开市场要等上半分钟。取不到的留给下面按条处理
  const icons = [...index.plugins as unknown[], ...(Array.isArray(index.apps) ? index.apps : [])].map((item) => object(item) ? item.icon : undefined);
  const queue = [...new Set(icons)];
  await Promise.all(Array.from({ length: 8 }, async () => { while (queue.length) await obtainIcon(queue.pop()).catch(() => {}); }));

  // 从索引写好每个插件的 plugin.json / mcp.json 和图标，刷新阶段不下载插件包
  const livePackageHashes = new Set<string>();
  for (const item of index.plugins as unknown[]) {
    if (!object(item) || typeof item.id !== "string" || !ID.test(item.id)) continue;
    if (typeof item.sha256 === "string" && SHA256_RE.test(item.sha256)) livePackageHashes.add(item.sha256.toLowerCase());
    if (!object(item.manifest)) continue;
    const entryDir = join(temp, "plugins", item.id);
    writeCleanJson(join(entryDir, "plugin.json"), item.manifest);
    if (object(item.mcp)) writeCleanJson(join(entryDir, "mcp.json"), item.mcp);
    let iconBytes: Buffer | undefined;
    try {
      iconBytes = await obtainIcon(item.icon);
    } catch (error) {
      if (/超过|不安全/.test(failureReason(error))) throw error;
    }
    const extensions = item.manifest.extensions;
    const hob = object(extensions) ? extensions["com.hob.plugins"] : undefined;
    const manifestIcon = object(hob) && typeof hob.icon === "string" ? hob.icon : undefined;
    if (iconBytes && manifestIcon) {
      try {
        const relIcon = safePath(manifestIcon);
        if (relIcon !== "plugin.json" && relIcon !== "mcp.json") {
          const target = resolve(entryDir, relIcon);
          if (target.startsWith(entryDir + sep)) {
            mkdirSync(resolve(target, ".."), { recursive: true });
            writeFileSync(target, iconBytes);
          }
        }
      } catch (error) {
        if (/不安全/.test(failureReason(error))) throw error;
      }
    }
  }

  // 应用个数很少且列表要对整个目录算快照，刷新时直接把应用包取好并解开校验
  const appHashes: Record<string, string> = {};
  const appErrors: Record<string, string> = {};
  if (Array.isArray(index.apps)) {
    for (const item of index.apps as unknown[]) {
      if (!object(item) || typeof item.id !== "string" || !APP_ID_RE.test(item.id)) continue;
      const appDir = join(temp, "apps", item.id);
      try {
        const { packagePath, sha256, size } = validateMarketPackageSpec(item);
        const prevAppDir = join(ctx.dir, "apps", item.id);
        if (existingMeta?.appHashes?.[item.id] === sha256 && existsSync(join(prevAppDir, "app.json"))) {
          cpSync(prevAppDir, appDir, { recursive: true });
        } else {
          const pkgUrl = new URL(packagePath.split("/").map(encodeURIComponent).join("/"), address).toString();
          const res = await fetchBytes(ctx.fetchFn, pkgUrl, { signal: ctx.signal, limit: SOURCE_LIMIT, label: "应用包超过 20 MB" });
          if (res.status !== 200) throw new Error("应用包响应异常");
          if (res.bytes.length !== size) throw new Error("应用包大小与索引不一致");
          if (sha256Hex(res.bytes) !== sha256) throw new Error("应用包哈希校验失败");
          const entries = readZip(res.bytes, { maxFileBytes: FILE_LIMIT, maxTotalBytes: SOURCE_LIMIT });
          const appManifestEntry = entries.find((e) => e.name === "app.json");
          if (!appManifestEntry) throw new Error("应用包缺少 app.json");
          let zipManifest: unknown;
          try { zipManifest = JSON.parse(appManifestEntry.data.toString("utf8")); }
          catch { throw new Error("应用包里的 app.json 不是有效的 JSON"); }
          if (object(item.manifest) && !sameJson(zipManifest, item.manifest)) {
            throw new Error("应用包里的 app.json 与索引不一致");
          }
          unpackEntries(entries, appDir);
        }
        appHashes[item.id] = sha256;
        try { await obtainIcon(item.icon); } catch { /* 应用包内自带图标，索引图标失败不影响应用可用 */ }
      } catch (error) {
        if (/不安全/.test(failureReason(error)) && !/ZIP/.test(failureReason(error))) throw error;
        rmSync(appDir, { recursive: true, force: true });
        appErrors[item.id] = failureReason(error);
      }
    }
  }

  // 保留仍然在用的已解压插件包，避免反复下载
  const existingUnpacked = join(ctx.dir, "unpacked");
  if (existsSync(existingUnpacked)) {
    for (const hash of livePackageHashes) {
      const prevPkg = join(existingUnpacked, hash);
      if (existsSync(prevPkg)) {
        cpSync(prevPkg, join(temp, "unpacked", hash), { recursive: true });
      }
    }
  }

  const subtitle = typeof index.name === "string" && index.name.trim() ? index.name.trim() : undefined;
  return {
    format: SUPPORTED_FORMAT,
    url: address,
    ...(etag ? { etag } : {}),
    ...(lastModified ? { lastModified } : {}),
    ...(subtitle ? { subtitle } : {}),
    ...(Object.keys(appHashes).length ? { appHashes } : {}),
    ...(Object.keys(appErrors).length ? { appErrors } : {}),
  };
}

async function downloadLegacyJson(ctx: PullContext, address: string, temp: string, indexBytes: Buffer, index: Obj, etag?: string, lastModified?: string): Promise<SourceCacheMeta> {
  let total = indexBytes.length;
  if (total > SOURCE_LIMIT) throw new Error("插件源超过 20 MB");
  const download = async (url: string) => {
    const res = await fetchBytes(ctx.fetchFn, url, { signal: ctx.signal, limit: FILE_LIMIT, label: "插件源文件超过 1 MB" });
    if (res.status !== 200) throw new Error("响应异常");
    total += res.bytes.length;
    if (total > SOURCE_LIMIT) throw new Error("插件源超过 20 MB");
    return res.bytes;
  };
  mkdirSync(temp, { recursive: true });
  writeFileSync(join(temp, "index.json"), indexBytes);
  const downloadEntries = async (
    entries: unknown[],
    defaultFiles: string[],
    requiredFiles: string[],
    manifestFile: string,
    discover: (manifest: unknown) => string[],
  ) => {
    for (const item of entries) {
      if (!object(item) || typeof item.path !== "string") continue;
      const path = safePath(item.path);
      const files = item.files === undefined ? [...defaultFiles] : Array.isArray(item.files) ? item.files.map(safePath) : [];
      for (const reqFile of requiredFiles) {
        if (!files.includes(reqFile)) files.unshift(reqFile);
      }
      for (let i = 0; i < files.length; i++) {
        const file = safePath(files[i]);
        const url = new URL(`${path.split("/").map(encodeURIComponent).join("/")}/${file.split("/").map(encodeURIComponent).join("/")}`, address).toString();
        try {
          const bytes = await download(url);
          const target = join(temp, path, file);
          mkdirSync(resolve(target, ".."), { recursive: true });
          writeFileSync(target, bytes);
          if (item.files === undefined && file === manifestFile) {
            for (const extra of discover(JSON.parse(bytes.toString("utf8")))) {
              const safeExtra = safePath(extra);
              if (!files.includes(safeExtra)) files.push(safeExtra);
            }
          }
        } catch (error) {
          if (/超过|不安全/.test(failureReason(error))) throw error;
          // 缺失或损坏的单个条目由 catalog() / appCatalog() 隔离报错
        }
      }
    }
  };
  await downloadEntries(Array.isArray(index.plugins) ? index.plugins : [], ["plugin.json", "mcp.json"], ["mcp.json", "plugin.json"], "plugin.json", (manifest) => {
    const extensions = object(manifest) ? manifest.extensions : undefined;
    const hob = object(extensions) ? extensions["com.hob.plugins"] : undefined;
    return object(hob) && typeof hob.icon === "string" ? [hob.icon] : [];
  });
  if (Array.isArray(index.apps)) {
    await downloadEntries(index.apps, ["app.json"], ["app.json"], "app.json", (manifest) => {
      if (!object(manifest)) return [];
      const extra: string[] = [];
      if (typeof manifest.icon === "string") extra.push(manifest.icon);
      if (manifest.web === true && !manifest.run) extra.push("index.html");
      return extra;
    });
  }
  const subtitle = typeof index.name === "string" && index.name.trim() ? index.name.trim() : undefined;
  return {
    url: address,
    ...(etag ? { etag } : {}),
    ...(lastModified ? { lastModified } : {}),
    ...(subtitle ? { subtitle } : {}),
  };
}

async function pullSource(ctx: PullContext): Promise<{ subtitle?: string; updatedAt: string; notModified?: boolean }> {
  mkdirSync(ctx.root, { recursive: true });
  const temp = join(ctx.root, `${ctx.id}-${randomUUID()}.tmp`);
  const backup = join(ctx.root, `${ctx.id}-${randomUUID()}.bak`);
  try {
    let meta: SourceCacheMeta | undefined;
    if (isJsonUrl(ctx.url)) {
      const existingMeta = readMeta(ctx.dir);
      const hasExisting = existsSync(join(ctx.dir, "index.json"));
      const headers: Record<string, string> = {};
      if (hasExisting && existingMeta?.url === ctx.url) {
        if (existingMeta.etag) headers["If-None-Match"] = existingMeta.etag;
        if (existingMeta.lastModified) headers["If-Modified-Since"] = existingMeta.lastModified;
      }
      try {
        const res = await fetchBytes(ctx.fetchFn, ctx.url, {
          signal: ctx.signal,
          // 索引里带着每个插件的清单，插件多了会超过 1 MB
          limit: SOURCE_LIMIT,
          label: "插件源超过 20 MB",
          headers,
          allowNotModified: hasExisting && existingMeta?.url === ctx.url,
        });
        if (res.status === 304) {
          const updatedAt = new Date().toISOString();
          writeMeta(ctx.dir, {
            ...existingMeta,
            ...(res.etag ? { etag: res.etag } : {}),
            ...(res.lastModified ? { lastModified: res.lastModified } : {}),
            updatedAt,
            error: undefined,
          });
          return { ...(existingMeta?.subtitle ? { subtitle: existingMeta.subtitle } : {}), updatedAt, notModified: true };
        }
        if (ctx.sigKeys !== undefined) {
          let sigText: string;
          try {
            const sigRes = await fetchBytes(ctx.fetchFn, signatureUrl(ctx.url), {
              signal: ctx.signal,
              limit: SIG_LIMIT,
              label: "官方插件市场签名过大",
            });
            if (sigRes.status !== 200) throw new Error("无法读取官方插件市场签名");
            sigText = sigRes.bytes.toString("utf8");
          } catch (error) {
            throw new Error(`官方插件市场签名验证失败：${failureReason(error)}`);
          }
          verifyMarketSignature(res.bytes, sigText, ctx.sigKeys);
        }
        const index: unknown = JSON.parse(res.bytes.toString("utf8"));
        if (!object(index)) throw new Error("插件源索引无效");
        const format = validateFormat(index);
        if (!Array.isArray(index.plugins) || (index.apps !== undefined && !Array.isArray(index.apps))) {
          throw new Error("插件源索引无效");
        }
        meta = format === 1
          ? await downloadFormat1(ctx, ctx.url, temp, res.bytes, index, existingMeta, res.etag, res.lastModified)
          : await downloadLegacyJson(ctx, ctx.url, temp, res.bytes, index, res.etag, res.lastModified);
      } catch (marketError) {
        if (ctx.id === OFFICIAL_SOURCE && ctx.fallbackUrl && !hasExisting) {
          rmSync(temp, { recursive: true, force: true });
          try {
            await cloneGit(ctx, ctx.fallbackUrl, temp);
            const fallbackIndex = json(join(temp, "index.json"));
            const subtitle = object(fallbackIndex) && typeof fallbackIndex.name === "string" && fallbackIndex.name.trim() ? fallbackIndex.name.trim() : undefined;
            meta = { url: ctx.fallbackUrl, ...(subtitle ? { subtitle } : {}) };
          } catch (gitError) {
            throw new Error(`${failureReason(marketError)}；退回仓库也失败：${failureReason(gitError)}`);
          }
        } else {
          throw marketError;
        }
      }
    } else {
      await cloneGit(ctx, ctx.url, temp);
      const index = json(join(temp, "index.json"));
      const subtitle = object(index) && typeof index.name === "string" && index.name.trim() ? index.name.trim() : undefined;
      meta = { url: ctx.url, ...(subtitle ? { subtitle } : {}) };
    }

    ctx.signal.throwIfAborted();
    const updatedAt = new Date().toISOString();
    writeMeta(temp, { ...meta, updatedAt, error: undefined });

    let moved = false;
    if (existsSync(ctx.dir)) { renameSync(ctx.dir, backup); moved = true; }
    try { renameSync(temp, ctx.dir); } catch (error) { if (moved) renameSync(backup, ctx.dir); throw error; }
    rmSync(backup, { recursive: true, force: true });
    return { ...(meta?.subtitle ? { subtitle: meta.subtitle } : {}), updatedAt };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/**
 * 官方插件市场共享缓存（多人服务器上整台机器共用一份索引、图标和插件包，不按用户各拉一份也不进沙箱）。
 */
export class OfficialMarketCache {
  private pending?: Promise<void>;
  private packagePending = new Map<string, Promise<string>>();
  private attempted = 0;
  private refreshSeq = 0;
  private readonly stopped = new AbortController();
  readonly listeners = new Set<() => void>();
  private readonly officialKeys?: readonly string[];
  private readonly fallbackUrl: string;
  private readonly customFetch?: typeof fetch;

  constructor(
    readonly home: string,
    private readonly proxy: () => ProxyEnvironmentSettings = () => ({ proxy: "", noProxy: "" }),
    public officialUrl = OFFICIAL_SOURCE_URL,
    options: Pick<PluginSourcesOptions, "officialKeys" | "fallbackUrl" | "fetchImpl"> = {},
  ) {
    this.officialKeys = options.officialKeys;
    this.fallbackUrl = options.fallbackUrl ?? OFFICIAL_FALLBACK_GIT_URL;
    this.customFetch = options.fetchImpl;
  }

  private get fetchFn(): typeof fetch { return this.customFetch ?? globalThis.fetch; }

  get root(): string { return join(this.home, "cache", "plugin-sources"); }
  get dir(): string { return join(this.root, OFFICIAL_SOURCE); }
  get seq(): number { return this.refreshSeq; }
  isRefreshing(): boolean { return Boolean(this.pending); }

  meta(): SourceCacheMeta | undefined {
    const fileMeta = readMeta(this.dir);
    if (fileMeta) return fileMeta;
    try {
      const saved = userDb(this.home).read<unknown>(SOURCES, []);
      if (Array.isArray(saved)) {
        const official = saved.find((s) => object(s) && s.id === OFFICIAL_SOURCE);
        if (object(official)) {
          return {
            ...(typeof official.updatedAt === "string" ? { updatedAt: official.updatedAt } : {}),
            ...(typeof official.error === "string" ? { error: official.error } : {}),
          };
        }
      }
    } catch { /* 读库失败按无缓存处理 */ }
    return undefined;
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  async open(
    meta?: { updatedAt?: string; error?: string },
    onSyncUserDb?: (patch: { updatedAt?: string; error?: string }) => void,
  ): Promise<void> {
    const current = meta ?? this.meta();
    const hasCache = existsSync(join(this.dir, "index.json"));
    const retryDue = !current?.error || Date.now() - this.attempted > 60_000;
    if (!hasCache && this.pending) await this.pending.catch(() => {});
    else if (!hasCache && retryDue) await this.refresh(onSyncUserDb).catch(() => {});
    else if (hasCache && retryDue && (!current?.updatedAt || Date.now() - Date.parse(current.updatedAt) > 3600_000)) {
      void this.refresh(onSyncUserDb).catch(() => {});
    }
  }

  refresh(onSyncUserDb?: (patch: { updatedAt?: string; error?: string }) => void): Promise<void> {
    if (this.pending) return this.pending;
    this.attempted = Date.now();
    const promise = this.pull(onSyncUserDb).finally(() => { this.pending = undefined; });
    this.pending = promise;
    return promise;
  }

  private async pull(onSyncUserDb?: (patch: { updatedAt?: string; error?: string }) => void): Promise<void> {
    const { signal } = this.stopped;
    signal.throwIfAborted();
    const sigKeys = this.officialKeys ?? (this.officialUrl === OFFICIAL_SOURCE_URL ? OFFICIAL_MARKET_KEYS : undefined);
    try {
      const result = await pullSource({
        id: OFFICIAL_SOURCE,
        url: this.officialUrl,
        dir: this.dir,
        root: this.root,
        home: this.home,
        signal,
        proxy: this.proxy,
        fetchFn: this.fetchFn,
        sigKeys,
        fallbackUrl: this.fallbackUrl,
        sandboxGit: false,
      });
      onSyncUserDb?.({ updatedAt: result.updatedAt, error: undefined });
      this.refreshSeq += 1;
      this.emit();
    } catch (error) {
      if (!signal.aborted) {
        const message = failureReason(error);
        const existing = readMeta(this.dir);
        writeMeta(this.dir, { ...(existing ?? {}), url: this.officialUrl, error: message });
        onSyncUserDb?.({ error: message });
      }
      throw error;
    }
  }

  async ensurePackage(id: string): Promise<string> {
    const indexPath = join(this.dir, "index.json");
    if (!existsSync(indexPath)) throw new Error(`插件源没有插件 ${id}`);
    const index = json(indexPath);
    if (!object(index)) throw new Error("插件源索引无效");
    if (index.format !== SUPPORTED_FORMAT) return "";
    return ensureFormat1PluginPackage({
      id,
      index,
      root: this.dir,
      baseUrl: this.officialUrl,
      fetchFn: this.fetchFn,
      signal: this.stopped.signal,
      pendingMap: this.packagePending,
    });
  }

  async close(): Promise<void> {
    this.stopped.abort(new Error("Hob 正在停止"));
    await Promise.allSettled([
      ...(this.pending ? [this.pending] : []),
      ...this.packagePending.values(),
    ]);
  }
}

async function ensureFormat1PluginPackage(options: {
  id: string;
  index: Obj;
  root: string;
  baseUrl: string;
  fetchFn: typeof fetch;
  signal: AbortSignal;
  pendingMap: Map<string, Promise<string>>;
}): Promise<string> {
  const { id, index, root, baseUrl, fetchFn, signal, pendingMap } = options;
  const plugins = Array.isArray(index.plugins) ? index.plugins : [];
  const item = plugins.find((entry) => object(entry) && entry.id === id);
  if (!object(item)) throw new Error(`插件源没有插件 ${id}`);
  if (!object(item.manifest)) throw new Error(`插件 ${id} 索引缺少清单`);
  const { packagePath, sha256, size } = validateMarketPackageSpec(item);
  const unpackedDir = join(root, "unpacked", sha256);

  if (existsSync(join(unpackedDir, "plugin.json"))) {
    try {
      const cachedManifest = json(join(unpackedDir, "plugin.json"));
      if (sameJson(cachedManifest, item.manifest)) return unpackedDir;
    } catch { /* 重新校验并解包 */ }
  }

  const key = `${id}\0${sha256}`;
  const existing = pendingMap.get(key);
  if (existing) return existing;

  const task = (async () => {
    const pkgUrl = new URL(packagePath.split("/").map(encodeURIComponent).join("/"), baseUrl).toString();
    let res;
    try {
      res = await fetchBytes(fetchFn, pkgUrl, { signal, limit: SOURCE_LIMIT, label: "插件包超过 20 MB" });
    } catch (error) {
      throw new Error(`下载插件包失败：${failureReason(error)}`);
    }
    if (res.status !== 200) throw new Error("下载插件包失败：响应异常");
    if (res.bytes.length !== size) throw new Error(`插件包大小与索引不一致（期望 ${size} 字节，实际 ${res.bytes.length} 字节）`);
    const actualSha = sha256Hex(res.bytes);
    if (actualSha !== sha256) throw new Error("插件包哈希校验失败");

    const entries = readZip(res.bytes, { maxFileBytes: FILE_LIMIT, maxTotalBytes: SOURCE_LIMIT });
    const manifestEntry = entries.find((entry) => entry.name === "plugin.json");
    if (!manifestEntry) throw new Error("插件包缺少 plugin.json");
    let zipManifest: unknown;
    try {
      zipManifest = JSON.parse(manifestEntry.data.toString("utf8"));
    } catch {
      throw new Error("插件包里的 plugin.json 不是有效的 JSON");
    }
    if (!sameJson(zipManifest, item.manifest)) {
      throw new Error("插件包里的 plugin.json 与索引不一致");
    }
    if (object(item.mcp)) {
      const mcpEntry = entries.find((entry) => entry.name === "mcp.json");
      if (!mcpEntry) throw new Error("插件包缺少 mcp.json");
      let zipMcp: unknown;
      try {
        zipMcp = JSON.parse(mcpEntry.data.toString("utf8"));
      } catch {
        throw new Error("插件包里的 mcp.json 不是有效的 JSON");
      }
      if (!sameJson(zipMcp, item.mcp)) {
        throw new Error("插件包里的 mcp.json 与索引不一致");
      }
    }

    mkdirSync(join(root, "unpacked"), { recursive: true });
    const tempDir = join(root, "unpacked", `.tmp-${randomUUID()}`);
    try {
      unpackEntries(entries, tempDir);
      if (existsSync(unpackedDir)) {
        try {
          if (sameJson(json(join(unpackedDir, "plugin.json")), item.manifest)) {
            return unpackedDir;
          }
        } catch { /* 替换损坏缓存 */ }
        rmSync(unpackedDir, { recursive: true, force: true });
      }
      renameSync(tempDir, unpackedDir);
      return unpackedDir;
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  })().finally(() => pendingMap.delete(key));

  pendingMap.set(key, task);
  return task;
}

/** Cached source snapshots are replaced only after the entire download passes safety checks. */
export class PluginSources {
  private pending = new Map<string, Promise<void>>();
  private packagePending = new Map<string, Promise<string>>();
  private attempted = new Map<string, number>();
  private refreshSeq = new Map<string, number>();
  private readonly stopped = new AbortController();
  private readonly official: OfficialMarketCache;
  private readonly ownsOfficial: boolean;
  private readonly customFetch?: typeof fetch;
  private readonly onOfficialChanged = () => { this.onChanged?.(); };
  onChanged?: () => void;

  private get officialUrl(): string { return this.official.officialUrl; }
  private set officialUrl(url: string) { this.official.officialUrl = url; }
  private get fetchFn(): typeof fetch { return this.customFetch ?? globalThis.fetch; }

  constructor(
    readonly home: string,
    private readonly proxy: () => ProxyEnvironmentSettings = () => ({ proxy: "", noProxy: "" }),
    officialUrl = OFFICIAL_SOURCE_URL,
    options: PluginSourcesOptions = {},
  ) {
    this.customFetch = options.fetchImpl;
    if (options.officialMarket) {
      this.official = options.officialMarket;
      this.ownsOfficial = false;
    } else {
      this.official = new OfficialMarketCache(home, proxy, officialUrl, options);
      this.ownsOfficial = true;
    }
    this.official.listeners.add(this.onOfficialChanged);
  }

  isRefreshing(id: string): boolean {
    return id === OFFICIAL_SOURCE ? this.official.isRefreshing() : this.pending.has(id);
  }

  sourceRefreshKey(id: string, source?: PluginSource): string {
    const meta = source ?? this.list().find((s) => s.id === id);
    const seq = id === OFFICIAL_SOURCE ? this.official.seq : (this.refreshSeq.get(id) ?? 0);
    return `${meta?.updatedAt ?? ""}\0${meta?.url ?? ""}\0${seq}`;
  }

  private get root() { return join(this.home, "cache", "plugin-sources"); }

  private dir(id: string): string {
    if (!ID.test(id)) throw new Error("插件源 id 无效");
    return id === OFFICIAL_SOURCE ? this.official.dir : join(this.root, id);
  }

  list(): PluginSource[] {
    const saved = userDb(this.home).read<unknown>(SOURCES, []);
    if (!Array.isArray(saved) || saved.some(s => !object(s) || typeof s.id !== "string" || !ID.test(s.id) || typeof s.url !== "string" || typeof s.name !== "string")) throw new Error("插件源配置无效");
    const sources = saved as PluginSource[];
    const savedOfficial = this.ownsOfficial ? sources.find(s => s.id === OFFICIAL_SOURCE) : undefined;
    const officialMeta = this.ownsOfficial ? undefined : this.official.meta();
    const { subtitle: _officialSub, ...officialRest }: Partial<PluginSource> = savedOfficial ?? (officialMeta ? {
      ...(officialMeta.updatedAt ? { updatedAt: officialMeta.updatedAt } : {}),
      ...(officialMeta.error ? { error: officialMeta.error } : {}),
    } : {});
    return [
      { ...officialRest, id: OFFICIAL_SOURCE, name: "Hob 官方", url: this.officialUrl },
      ...sources
        .filter(s => s.id !== OFFICIAL_SOURCE)
        .map(s => ({ ...s, name: sourceName(s.url) })),
    ];
  }

  private save(sources: PluginSource[]): void {
    userDb(this.home).write(SOURCES, sources);
  }

  private syncOfficialToUserDb = (patch: { updatedAt?: string; error?: string }): void => {
    if (!this.ownsOfficial) return;
    const list = this.list();
    this.save(list.map((s) => {
      if (s.id !== OFFICIAL_SOURCE) return s;
      const next: PluginSource = { ...s };
      if ("updatedAt" in patch && patch.updatedAt !== undefined) next.updatedAt = patch.updatedAt;
      if ("error" in patch) {
        if (patch.error === undefined) delete next.error;
        else next.error = patch.error;
      }
      return next;
    }));
  };

  async add(address: string): Promise<PluginSource> {
    const url = address.trim();
    if (!url || url.startsWith("-") || /[\x00-\x1f]/.test(url)) throw new Error("插件源地址无效");
    if (this.list().some(s => s.url.replace(/\/$/, "") === url.replace(/\/$/, ""))) throw new Error("这个源已经添加过了");
    const source: PluginSource = { id: randomUUID(), url, name: sourceName(url) };
    this.save([...this.list(), source]);
    try { await this.refresh(source.id); return this.list().find(s => s.id === source.id)!; }
    catch (error) { this.save(this.list().filter(s => s.id !== source.id)); rmSync(this.dir(source.id), { recursive: true, force: true }); throw error; }
  }

  remove(id: string): void {
    if (id === OFFICIAL_SOURCE) throw new Error("不能移除官方源");
    if (!this.list().some(s => s.id === id)) throw new Error("插件源不存在");
    if (this.pending.has(id)) throw new Error("插件源正在更新，请稍后再试");
    this.save(this.list().filter(s => s.id !== id));
    rmSync(this.dir(id), { recursive: true, force: true });
    this.refreshSeq.set(id, (this.refreshSeq.get(id) ?? 0) + 1);
    this.onChanged?.();
  }

  async open(): Promise<void> {
    await Promise.all(this.list().map(async source => {
      if (source.id === OFFICIAL_SOURCE) {
        await this.official.open({ updatedAt: source.updatedAt, error: source.error }, this.syncOfficialToUserDb);
        return;
      }
      const hasCache = existsSync(join(this.dir(source.id), "index.json"));
      const retryDue = !source.error || Date.now() - (this.attempted.get(source.id) ?? 0) > 60_000;
      if (!hasCache && this.pending.has(source.id)) await this.pending.get(source.id)!.catch(() => {});
      else if (!hasCache && retryDue) await this.refresh(source.id).catch(() => {});
      else if (hasCache && retryDue && (!source.updatedAt || Date.now() - Date.parse(source.updatedAt) > 3600_000)) void this.refresh(source.id).catch(() => {});
    }));
  }

  refresh(id: string): Promise<void> {
    if (id === OFFICIAL_SOURCE) {
      return this.official.refresh(this.syncOfficialToUserDb);
    }
    const existing = this.pending.get(id);
    if (existing) return existing;
    this.attempted.set(id, Date.now());
    const promise = this.pull(id).finally(() => this.pending.delete(id));
    this.pending.set(id, promise);
    return promise;
  }

  /** 停掉这个用户时调：只停他自己的源并解绑共享官方源监听；多人服务器上不会替大家把共享拉取停掉。 */
  async close(): Promise<void> {
    this.official.listeners.delete(this.onOfficialChanged);
    this.stopped.abort(new Error("Hob 正在停止"));
    if (this.ownsOfficial) await this.official.close();
    await Promise.allSettled([...this.pending.values(), ...this.packagePending.values()]);
  }

  private async pull(id: string): Promise<void> {
    const { signal } = this.stopped;
    signal.throwIfAborted();
    const source = this.list().find(s => s.id === id);
    if (!source) throw new Error("插件源不存在");
    try {
      const result = await pullSource({
        id,
        url: source.url,
        dir: this.dir(id),
        root: this.root,
        home: this.home,
        signal,
        proxy: this.proxy,
        fetchFn: this.fetchFn,
        sandboxGit: true,
      });
      this.save(this.list().map(s => {
        if (s.id !== id) return s;
        const { subtitle: _oldSub, ...base } = s;
        const subtitle = result.subtitle ?? (result.notModified ? s.subtitle : undefined);
        return {
          ...base,
          name: sourceName(s.url),
          ...(subtitle ? { subtitle } : {}),
          updatedAt: result.updatedAt,
          error: undefined,
        };
      }));
      this.refreshSeq.set(id, (this.refreshSeq.get(id) ?? 0) + 1);
      this.onChanged?.();
    } catch (error) {
      if (!signal.aborted) this.save(this.list().map(s => s.id === id ? { ...s, error: failureReason(error) } : s));
      throw error;
    }
  }

  /** 安装/更新前准备好插件包目录（format: 1 按需下载校验并解开；旧格式与 git 源直接用缓存目录）。 */
  async ensurePluginPackage(id: string, sourceId: string): Promise<string> {
    const entry = this.catalog().find((item) => item.id === id && item.source === sourceId);
    if (!entry) throw new Error(`插件源没有插件 ${id}`);
    if (entry.error) throw new Error(entry.error);
    const root = this.dir(sourceId);
    const indexPath = join(root, "index.json");
    if (!existsSync(indexPath)) return entry.path;
    const index = json(indexPath);
    if (!object(index) || index.format !== SUPPORTED_FORMAT) return entry.path;

    if (sourceId === OFFICIAL_SOURCE) {
      return (await this.official.ensurePackage(id)) || entry.path;
    }
    const source = this.list().find((s) => s.id === sourceId);
    if (!source) throw new Error("插件源不存在");
    return ensureFormat1PluginPackage({
      id,
      index,
      root,
      baseUrl: source.url,
      fetchFn: this.fetchFn,
      signal: this.stopped.signal,
      pendingMap: this.packagePending,
    });
  }

  /** 同步检查某个源插件当前是否已备好可安装目录（未下载 format: 1 包时抛错）。 */
  preparedPluginDir(id: string, sourceId: string): string {
    const entry = this.catalog().find((item) => item.id === id && item.source === sourceId);
    if (!entry) throw new Error(`插件源没有插件 ${id}`);
    if (entry.error) throw new Error(entry.error);
    const root = this.dir(sourceId);
    const indexPath = join(root, "index.json");
    if (!existsSync(indexPath)) return entry.path;
    const index = json(indexPath);
    if (!object(index) || index.format !== SUPPORTED_FORMAT) return entry.path;
    const plugins = Array.isArray(index.plugins) ? index.plugins : [];
    const item = plugins.find((p) => object(p) && p.id === id);
    if (!object(item) || !object(item.manifest)) throw new Error(`插件源没有插件 ${id}`);
    const { sha256 } = validateMarketPackageSpec(item);
    const unpackedDir = join(root, "unpacked", sha256);
    if (!existsSync(join(unpackedDir, "plugin.json")) || !sameJson(json(join(unpackedDir, "plugin.json")), item.manifest)) {
      throw new Error("插件包尚未下载，请先准备安装包");
    }
    return unpackedDir;
  }

  catalog(): SourceEntry[] {
    const entries: SourceEntry[] = [];
    for (const source of this.list()) {
      const root = this.dir(source.id);
      if (!existsSync(join(root, "index.json"))) continue;
      const index = json(join(root, "index.json"));
      if (!object(index) || !Array.isArray(index.plugins)) throw new Error(`插件源「${source.name}」索引无效`);
      const format1 = index.format === SUPPORTED_FORMAT;
      for (const item of index.plugins) {
        const id = object(item) && typeof item.id === "string" ? item.id : "";
        try {
          if (!ID.test(id)) throw new Error("插件 id 无效");
          if (format1) {
            if (!object(item)) throw new Error("插件条目无效");
            validateMarketPackageSpec(item);
          }
          const path = format1 ? join("plugins", id) : safePath(object(item) ? item.path : undefined);
          const dir = resolve(root, path);
          if (!dir.startsWith(root + sep)) throw new Error("插件路径无效");
          const manifest = json(join(dir, "plugin.json"));
          const mcpPath = join(dir, "mcp.json");
          const providers = providerDeclarations(manifest);
          const avatarSeries = avatarSeriesDeclarations(manifest);
          const mcp = existsSync(mcpPath)
            ? json(mcpPath)
            : providers.length > 0 || avatarSeries.length > 0
              ? { mcpServers: {} }
              : (() => { throw new Error("缺少 mcp.json"); })();
          if (!object(manifest) || typeof manifest.version !== "string" || !manifest.version) throw new Error("插件清单缺少版本");
          pluginConfig(manifest, mcp);
          entries.push({ id, version: manifest.version, manifest, source: source.id, sourceName: source.name, ...(source.subtitle ? { sourceSubtitle: source.subtitle } : {}), path: dir, ...(providers.length > 0 ? { hasProviders: true } : {}) });
        } catch (error) { entries.push({ id, version: "", manifest: {}, source: source.id, sourceName: source.name, ...(source.subtitle ? { sourceSubtitle: source.subtitle } : {}), path: "", error: failureReason(error) }); }
      }
    }
    return entries;
  }

  appCatalog(): SourceAppEntry[] {
    const entries: SourceAppEntry[] = [];
    for (const source of this.list()) {
      const root = this.dir(source.id);
      if (!existsSync(join(root, "index.json"))) continue;
      const index = json(join(root, "index.json"));
      if (!object(index) || (index.apps !== undefined && !Array.isArray(index.apps))) throw new Error(`插件源「${source.name}」索引无效`);
      if (!Array.isArray(index.apps)) continue;
      const format1 = index.format === SUPPORTED_FORMAT;
      const meta = format1 ? readMeta(root) : undefined;
      for (const item of index.apps) {
        const id = object(item) && typeof item.id === "string" ? item.id : "";
        try {
          if (!APP_ID_RE.test(id)) throw new Error("应用 id 无效");
          if (format1 && meta?.appErrors?.[id]) throw new Error(meta.appErrors[id]);
          const path = format1 ? join("apps", id) : safePath(object(item) ? item.path : undefined);
          const dir = resolve(root, path);
          if (!dir.startsWith(root + sep)) throw new Error("应用路径无效");
          const raw = json(join(dir, "app.json"));
          const manifest = parseAppManifest(raw, dir);
          if (manifest.id !== id) throw new Error(`应用清单的 id（${manifest.id}）与索引 id（${id}）不一致`);
          entries.push({ id, version: manifest.version, manifest, source: source.id, sourceName: source.name, ...(source.subtitle ? { sourceSubtitle: source.subtitle } : {}), path: dir });
        } catch (error) {
          entries.push({ id, version: "", manifest: {} as AppManifest, source: source.id, sourceName: source.name, ...(source.subtitle ? { sourceSubtitle: source.subtitle } : {}), path: "", error: failureReason(error) });
        }
      }
    }
    return entries;
  }

  appIcon(id: string, sourceId?: string): { content: Buffer; type: string } | undefined {
    const entry = this.appCatalog().find((item) => item.id === id && (!sourceId || item.source === sourceId));
    if (!entry || entry.error || !entry.manifest.icon) return undefined;
    try {
      const file = resolveSafeAppPath(entry.path, entry.manifest.icon, "icon");
      return { content: readFileSync(file), type: getMimeType(file) ?? "application/octet-stream" };
    } catch {
      return undefined;
    }
  }
}
