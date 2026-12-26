// 市场应用的安装、更新、回滚与更新检查（票 365）。
import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { newerPluginVersion } from "../../shared/plugin-version.ts";
import type { AppInstallSnapshot, AppSourceRef, AppSummary, AppUpdate, Place } from "../../shared/types.ts";
import {
  AppMissingConfigError,
  applySecretChanges,
  buildAppProcessEnv,
  computeAppConfigUpdate,
  redactSecrets,
  type SecretChange,
} from "./app-env.ts";
import { currentHobVersion, parseAppManifest, type AppManifest } from "./app-manifest.ts";
import type { AppHost, AppRecord } from "./apps.ts";
import { assistantAppCodeDir, assistantAppDataDir } from "./config.ts";
import { listSubdirs } from "./fs-scan.ts";
import type { PluginConfig, PluginConfigValue } from "./plugin-config.ts";
import type { PluginSource, PluginSources, SourceAppEntry } from "./plugin-sources.ts";
import type { HobRuntime } from "./runtime.ts";
import { writeSecret } from "./secrets.ts";
import { pipeLines, sandboxFor, type SandboxChild } from "./sandbox/index.ts";
import { ensureWorkDir, readInside } from "./sandbox/workspace.ts";
import { killProcessGroup, resolvePosixShell } from "./shell.ts";

const SETUP_TIMEOUT_MS = 5 * 60_000;

async function copyCodeDir(home: string, src: string, dest: string): Promise<void> {
  const sandbox = sandboxFor(home);
  ensureWorkDir(home, dirname(dest));
  if (sandbox.kind === "container") { await sandbox.copyIn(src, dest); return; }
  const parent = join(dest, "..");
  mkdirSync(parent, { recursive: true });
  const temp = `${dest}.${randomUUID()}.tmp`;
  const backup = `${dest}.${randomUUID()}.bak`;
  let moved = false;
  try {
    cpSync(src, temp, {
      recursive: true,
      errorOnExist: true,
      filter: (item) => !lstatSync(item).isSymbolicLink(),
    });
    if (existsSync(dest)) {
      renameSync(dest, backup);
      moved = true;
    }
    try {
      renameSync(temp, dest);
    } catch (error) {
      if (moved) renameSync(backup, dest);
      throw error;
    }
    rmSync(backup, { recursive: true, force: true });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** 应用的代码目录在助手能写的地方，删也要照沙箱的规矩 */
async function removeCodeDir(home: string, dir: string): Promise<void> {
  const sandbox = sandboxFor(home);
  if (sandbox.kind === "container") await sandbox.remove(dir);
  else rmSync(dir, { recursive: true, force: true });
}

function runSetupCommand(
  runtime: HobRuntime,
  rec: AppRecord,
  codeDir: string,
  command: string,
  envOpts: {
    dataDir: string;
    schema?: PluginConfig;
    configOverride?: Record<string, PluginConfigValue>;
    secretChanges?: readonly Pick<SecretChange, "key" | "after">[];
  },
  timeoutMs = SETUP_TIMEOUT_MS,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const { env, secrets } = buildAppProcessEnv(runtime, rec, {
    mode: "setup",
    dataDir: envOpts.dataDir,
    schema: envOpts.schema,
    configOverride: envOpts.configOverride,
    secretChanges: envOpts.secretChanges,
  });
  const redact = (text: string) => redactSecrets(text, secrets);
  runtime.apps.pushLog(rec, redact(`$ ${command}`), false);
  return new Promise((resolve) => {
    let settled = false;
    const tail: string[] = [];
    const child = sandboxFor(runtime.home).spawn(resolvePosixShell({ env }), ["-c", command], {
      cwd: codeDir,
      env,
      detached: true,
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killProcessGroup(child, "SIGKILL");
      const msg = "setup 命令超时";
      runtime.apps.pushLog(rec, msg, true);
      resolve({ ok: false, error: msg });
    }, timeoutMs);
    timer.unref();
    const record = (text: string, err: boolean) => {
      const clean = redact(text);
      tail.push(clean);
      if (tail.length > 20) tail.shift();
      runtime.apps.pushLog(rec, clean, err);
    };
    pipeLines(child.stdout, (line) => record(line, false));
    pipeLines(child.stderr, (line) => record(line, true));
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const msg = redact(error.message);
      runtime.apps.pushLog(rec, msg, true);
      resolve({ ok: false, error: msg });
    });
    child.on("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve({ ok: true });
      } else {
        const reason = code !== null ? `退出码 ${code}` : `信号 ${signal ?? "未知"}`;
        const summary = tail.length ? `${reason}：${tail.slice(-3).join(" | ")}` : reason;
        resolve({ ok: false, error: redact(`setup 执行失败（${summary}）`) });
      }
    });
  });
}

export async function verifyStarted(runtime: HobRuntime, rec: AppRecord, child: SandboxChild | undefined): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!child) return { ok: true };
  if (rec.web) {
    const up = await runtime.apps.waitReady(rec.id, child);
    if (up) return { ok: true };
    const tail = runtime.apps.logs(rec.id).slice(-5).map((l) => l.text).join(" | ");
    return { ok: false, error: `应用启动后未就绪${tail ? `：${tail}` : ""}` };
  }
  // 后台应用：短等 300ms 确认没有立刻崩溃退出
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve({ ok: true });
    }, 300);
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      if (code === 0) resolve({ ok: true });
      else resolve({ ok: false, error: `应用启动后立刻退出（${code !== null ? `退出码 ${code}` : `信号 ${signal ?? "未知"}`}）` });
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.off("exit", onExit);
    };
    if (child.exitCode !== null || child.signalCode !== null) {
      onExit(child.exitCode, child.signalCode);
      return;
    }
    child.once("exit", onExit);
  });
}

export function checkMinHobVersion(manifest: AppManifest): void {
  if (manifest.minHobVersion && newerPluginVersion(manifest.minHobVersion, currentHobVersion())) {
    throw new Error(`这个应用需要 Hob ${manifest.minHobVersion} 或更高版本（当前是 ${currentHobVersion()}）`);
  }
}

export function resolveCatalogEntry(sources: PluginSources, appId: string, sourceId?: string): { entry: SourceAppEntry; manifest: AppManifest } {
  const matches = sources.appCatalog().filter((item) => item.id === appId && (!sourceId || item.source === sourceId));
  if (!matches.length) throw new Error(`市场里没有找到应用：${appId}`);
  if (!sourceId && matches.length > 1) {
    const candidates = matches.map((m) => `「${m.sourceName}」（${m.source}）`).join("、");
    throw new Error(`多个市场来源都包含应用「${appId}」：${candidates}，请指定 source。`);
  }
  const entry = matches[0]!;
  if (entry.error) throw new Error(`应用「${appId}」清单有问题：${entry.error}`);
  const raw = JSON.parse(readFileSync(join(entry.path, "app.json"), "utf8")) as unknown;
  const manifest = parseAppManifest(raw, entry.path);
  return { entry, manifest };
}

const SNAPSHOT_MAX_FILE_BYTES = 1024 * 1024;
const SNAPSHOT_MAX_TOTAL_BYTES = 20 * 1024 * 1024;

function stableJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableJsonValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = stableJsonValue(v);
    }
    return out;
  }
  return value;
}

/** 计算市场应用源码目录与清单的不可变防 TOCTOU 快照。遇符号链接或超限直接拒绝。 */
export function computeAppDirSnapshot(
  entry: Pick<SourceAppEntry, "path" | "source">,
  sourceUrl: string,
  manifest: AppManifest,
): AppInstallSnapshot {
  const rootStat = lstatSync(entry.path);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("市场应用源码目录无效或包含符号链接");
  }
  const files: Array<{ relPath: string; size: number; sha256: string }> = [];
  let totalBytes = 0;

  const walk = (absDir: string, relDir: string): void => {
    const entries = readdirSync(absDir).sort();
    for (const name of entries) {
      const abs = join(absDir, name);
      const rel = relDir ? posix.join(relDir, name) : name;
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) {
        throw new Error(`市场应用目录包含不允许的符号链接：${rel}`);
      }
      if (st.isDirectory()) {
        walk(abs, rel);
      } else if (st.isFile()) {
        if (st.size > SNAPSHOT_MAX_FILE_BYTES) {
          throw new Error(`市场应用文件超过 1 MB：${rel}`);
        }
        totalBytes += st.size;
        if (totalBytes > SNAPSHOT_MAX_TOTAL_BYTES) {
          throw new Error("市场应用目录总大小超过 20 MB");
        }
        const buf = readFileSync(abs);
        const fileSha = createHash("sha256").update(buf).digest("hex");
        files.push({ relPath: rel, size: buf.length, sha256: fileSha });
      }
    }
  };

  walk(entry.path, "");
  files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));

  const treeHash = createHash("sha256");
  for (const file of files) {
    treeHash.update(`${file.relPath}\0${file.size}\0${file.sha256}\n`);
  }
  const configDigest = createHash("sha256")
    .update(JSON.stringify(stableJsonValue(manifest.config ?? {})))
    .digest("hex");

  return {
    sourceId: entry.source,
    sourceUrl,
    appId: manifest.id,
    version: manifest.version,
    ...(manifest.run !== undefined ? { run: manifest.run } : {}),
    ...(manifest.setup !== undefined ? { setup: manifest.setup } : {}),
    web: manifest.web,
    autostart: manifest.autostart,
    configDigest,
    treeSha256: treeHash.digest("hex"),
  };
}

/** 计算市场应用快照对象的确定性摘要，供网页安装/更新接口钉住版本与目录内容。 */
export function appSnapshotDigest(snapshot: AppInstallSnapshot): string {
  return createHash("sha256")
    .update(JSON.stringify(stableJsonValue(snapshot)))
    .digest("hex");
}

export function computeAppSnapshotDigest(
  sources: PluginSources,
  entry: Pick<SourceAppEntry, "path" | "source">,
  manifest: AppManifest,
  source?: PluginSource,
): string {
  const sourceUrl = (source ?? sources.list().find((s) => s.id === entry.source))?.url ?? "";
  return appSnapshotDigest(computeAppDirSnapshot(entry, sourceUrl, manifest));
}

interface SnapshotDigestCacheEntry {
  key: string;
  digest?: string;
  error?: string;
}

const catalogSnapshotCache = new WeakMap<PluginSources, Map<string, SnapshotDigestCacheEntry>>();

/** 按应用目录与源的刷新时间缓存目录快照摘要，供市场列表与更新检查读取；安装与更新时仍调用 computeAppSnapshotDigest 现算比对。 */
export function cachedAppSnapshotDigest(
  sources: PluginSources,
  entry: Pick<SourceAppEntry, "path" | "source">,
  manifest: AppManifest,
  opts?: {
    source?: PluginSource;
    compute?: (
      sources: PluginSources,
      entry: Pick<SourceAppEntry, "path" | "source">,
      manifest: AppManifest,
      source?: PluginSource,
    ) => string;
  },
): string {
  let byDir = catalogSnapshotCache.get(sources);
  if (!byDir) {
    byDir = new Map();
    catalogSnapshotCache.set(sources, byDir);
  }
  const source = opts?.source ?? sources.list().find((s) => s.id === entry.source);
  const mapKey = `${entry.source}\0${entry.path}`;
  const cacheKey = sources.sourceRefreshKey(entry.source, source);
  const hit = byDir.get(mapKey);
  if (hit && hit.key === cacheKey) {
    if (hit.error !== undefined) throw new Error(hit.error);
    return hit.digest!;
  }
  const compute = opts?.compute ?? computeAppSnapshotDigest;
  try {
    const digest = compute(sources, entry, manifest, source);
    byDir.set(mapKey, { key: cacheKey, digest });
    return digest;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    byDir.set(mapKey, { key: cacheKey, error: msg });
    throw error;
  }
}

export class AppSnapshotMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AppSnapshotMismatchError";
  }
}

export interface InstallMarketAppOptions {
  appId: string;
  source?: string;
  assistantId: string;
  values?: Record<string, unknown>;
  start?: boolean;
  place?: Place;
  expectedVersion?: string;
  expectedSnapshot?: string;
}

export interface InstallAppFromDirOptions {
  /** 校验过的代码目录（市场缓存目录或本地上传的暂存目录），根上有 app.json */
  dir: string;
  manifest: AppManifest;
  assistantId: string;
  values?: Record<string, unknown>;
  start?: boolean;
  place?: Place;
  /** 记进 apps.json 的来源：市场安装带市场源信息，本地 zip 安装记 local */
  source: AppSourceRef;
}

/** 从一个校验过的代码目录安装应用（市场安装和本地 zip 安装共用这条路径）：
 * 复制代码到 app-code/<id>/<版本>/、建数据目录、写密钥、登记 apps.json、跑 setup、按 autostart 启动，落盘失败回退。 */
export async function installAppFromDir(
  runtime: HobRuntime,
  options: InstallAppFromDirOptions,
): Promise<{ app: AppSummary; error?: string }> {
  const { manifest, source } = options;
  const assistant = runtime.store.assistant(options.assistantId);
  if (!assistant) throw new Error(`助手不存在：${options.assistantId}`);
  checkMinHobVersion(manifest);

  const duplicate = runtime.apps
    .list(assistant.id)
    .some((rec) => rec.id === manifest.id || rec.source?.appId === manifest.id);
  if (duplicate) {
    throw new Error(`助手「${assistant.name}」下已经装过应用「${manifest.name}」（${manifest.id}）`);
  }

  const recId = runtime.apps.uniqueId(manifest.id);
  const { nextConfig: config, secretChanges } = computeAppConfigUpdate(
    runtime.home,
    { id: recId, assistantId: assistant.id, dir: options.dir },
    { config: options.values ?? {} },
    { schema: manifest.config ?? {} },
  );

  const codeRoot = assistantAppCodeDir(runtime.home, assistant.id, recId);
  const codeDir = join(codeRoot, manifest.version);
  const dataDir = assistantAppDataDir(runtime.home, assistant.id, recId);

  const now = new Date().toISOString();
  const rec: AppRecord = {
    id: recId,
    name: manifest.name,
    summary: manifest.description,
    assistantId: assistant.id,
    ...(options.place?.groupId || options.place?.topicId ? { place: options.place } : {}),
    dir: codeDir,
    ...(manifest.run ? { command: manifest.run } : {}),
    web: manifest.web,
    access: "private",
    running: false,
    status: "stopped",
    since: now,
    autostart: manifest.autostart,
    source,
    ...(Object.keys(config).length ? { config } : {}),
    createdAt: now,
  };

  await copyCodeDir(runtime.home, options.dir, codeDir);
  try {
    ensureWorkDir(runtime.home, dataDir);
    applySecretChanges(runtime.home, secretChanges);
    runtime.apps.save(rec);
  } catch (error) {
    for (const change of secretChanges) {
      try { writeSecret(runtime.home, change.key, change.before ?? ""); } catch { /* 清理失败不覆盖原错误 */ }
    }
    await removeCodeDir(runtime.home, codeDir);
    throw error;
  }

  if (manifest.setup) {
    const setupResult = await runSetupCommand(
      runtime,
      rec,
      codeDir,
      manifest.setup,
      { dataDir },
    );
    if (!setupResult.ok) {
      rec.running = false;
      rec.status = "failed";
      rec.since = new Date().toISOString();
      rec.source = { ...rec.source!, updateError: setupResult.error };
      runtime.apps.save(rec);
      runtime.appUpdates.refresh();
      return { app: runtime.apps.summary(rec), error: setupResult.error };
    }
  }

  const shouldStart = options.start ?? manifest.autostart;
  if (shouldStart) {
    try {
      const child = await runtime.apps.run(rec);
      const started = await verifyStarted(runtime, rec, child);
      if (!started.ok) {
        runtime.apps.stop(rec);
        rec.status = "failed";
        rec.since = new Date().toISOString();
        runtime.apps.save(rec);
        runtime.appUpdates.refresh();
        return { app: runtime.apps.summary(rec), error: started.error };
      }
      rec.since = new Date().toISOString();
      runtime.apps.save(rec);
    } catch (error) {
      const reason = runtime.apps.redact(rec, error instanceof Error ? error.message : String(error));
      rec.running = false;
      rec.status = "failed";
      rec.since = new Date().toISOString();
      runtime.apps.pushLog(rec, reason, true);
      runtime.apps.save(rec);
      runtime.appUpdates.refresh();
      return { app: runtime.apps.summary(rec), error: reason };
    }
  }

  runtime.appUpdates.refresh();
  return { app: runtime.apps.summary(rec) };
}

/** 从市场安装一个应用到指定助手下。 */
export async function installMarketApp(
  runtime: HobRuntime,
  options: InstallMarketAppOptions,
): Promise<{ app: AppSummary; error?: string }> {
  const { entry, manifest } = resolveCatalogEntry(runtime.plugins.store.sources, options.appId, options.source);
  if (options.expectedVersion !== undefined || options.expectedSnapshot !== undefined) {
    const currentDigest = computeAppSnapshotDigest(runtime.plugins.store.sources, entry, manifest);
    if (manifest.version !== options.expectedVersion || currentDigest !== options.expectedSnapshot) {
      throw new AppSnapshotMismatchError("市场应用版本或文件已变动，请刷新页面重新查看后再安装。");
    }
  }

  const source: AppSourceRef = {
    sourceId: entry.source,
    sourceName: entry.sourceName,
    appId: manifest.id,
    version: manifest.version,
    ...(manifest.run ? { run: manifest.run } : {}),
    ...(manifest.setup ? { setup: manifest.setup } : {}),
  };
  return installAppFromDir(runtime, {
    dir: entry.path,
    manifest,
    assistantId: options.assistantId,
    ...(options.values ? { values: options.values } : {}),
    ...(options.start !== undefined ? { start: options.start } : {}),
    ...(options.place ? { place: options.place } : {}),
    source,
  });
}

async function pruneOldVersions(home: string, codeRoot: string, keepVersions: Set<string>): Promise<void> {
  for (const name of listSubdirs(codeRoot, { followSymlinks: false })) {
    if (keepVersions.has(name)) continue;
    await removeCodeDir(home, join(codeRoot, name));
  }
}

export interface UpdateMarketAppOptions {
  confirmOverwrite?: boolean;
  values?: Record<string, unknown>;
  expectedVersion?: string;
  expectedSnapshot?: string;
}

/** 更新从市场安装的应用：保留数据目录，setup 或启动失败时自动切回旧版本并重新拉起。 */
export async function updateMarketApp(
  runtime: HobRuntime,
  id: string,
  options: UpdateMarketAppOptions = {},
): Promise<{ app: AppSummary }> {
  const rec = runtime.apps.get(id);
  if (!rec) throw new Error(`没有这个应用：${id}`);
  if (!rec.source) throw new Error(`应用「${rec.name}」不是从市场安装的`);
  if (rec.source.modified && !options.confirmOverwrite) {
    throw new Error("本地改动会被新版本覆盖，请确认后再更新。");
  }

  const { entry, manifest } = resolveCatalogEntry(runtime.plugins.store.sources, rec.source.appId, rec.source.sourceId);
  checkMinHobVersion(manifest);
  if (options.expectedVersion !== undefined || options.expectedSnapshot !== undefined) {
    const currentDigest = computeAppSnapshotDigest(runtime.plugins.store.sources, entry, manifest);
    if (manifest.version !== options.expectedVersion || currentDigest !== options.expectedSnapshot) {
      runtime.appUpdates.refresh();
      throw new AppSnapshotMismatchError("市场应用的新版本内容已变动，请刷新页面重新查看后再更新。");
    }
  }
  if (!newerPluginVersion(manifest.version, rec.source.version)) {
    throw new Error(`应用「${rec.name}」已经是最新版本（${rec.source.version}）`);
  }

  const { nextConfig, secretChanges } = computeAppConfigUpdate(
    runtime.home,
    rec,
    { config: options.values ?? {} },
    { schema: manifest.config ?? {} },
  );

  const codeRoot = assistantAppCodeDir(runtime.home, rec.assistantId, rec.id);
  const newCodeDir = join(codeRoot, manifest.version);
  const dataDir = assistantAppDataDir(runtime.home, rec.assistantId, rec.id);
  ensureWorkDir(runtime.home, dataDir);
  await copyCodeDir(runtime.home, entry.path, newCodeDir);

  if (manifest.setup) {
    const setupResult = await runSetupCommand(
      runtime,
      rec,
      newCodeDir,
      manifest.setup,
      {
        dataDir,
        schema: manifest.config ?? {},
        configOverride: nextConfig,
        secretChanges,
      },
    );
    if (!setupResult.ok) {
      await removeCodeDir(runtime.home, newCodeDir);
      rec.source = { ...rec.source, updateError: setupResult.error };
      runtime.apps.save(rec);
      throw new Error(setupResult.error);
    }
  }

  const snapshot = {
    name: rec.name,
    summary: rec.summary,
    dir: rec.dir,
    command: rec.command,
    web: rec.web,
    running: rec.running,
    status: rec.status,
    source: { ...rec.source },
    config: rec.config ? { ...rec.config } : undefined,
  };

  if (snapshot.running) runtime.apps.stop(rec);

  applySecretChanges(runtime.home, secretChanges);
  rec.name = manifest.name;
  rec.summary = manifest.description;
  rec.dir = newCodeDir;
  if (manifest.run) rec.command = manifest.run;
  else delete rec.command;
  rec.web = manifest.web;
  if (Object.keys(nextConfig).length) rec.config = nextConfig;
  else delete rec.config;
  rec.source = {
    sourceId: entry.source,
    sourceName: entry.sourceName,
    appId: manifest.id,
    version: manifest.version,
    previousVersion: snapshot.source.version,
    ...(manifest.run ? { run: manifest.run } : {}),
    ...(manifest.setup ? { setup: manifest.setup } : {}),
  };
  runtime.apps.save(rec);

  if (snapshot.running) {
    let startError: string | undefined;
    try {
      const child = await runtime.apps.run(rec);
      const started = await verifyStarted(runtime, rec, child);
      if (!started.ok) startError = started.error;
    } catch (error) {
      startError = runtime.apps.redact(rec, error instanceof Error ? error.message : String(error));
    }
    if (startError) {
      runtime.apps.stop(rec);
      for (const change of secretChanges) writeSecret(runtime.home, change.key, change.before ?? "");
      rec.name = snapshot.name;
      rec.summary = snapshot.summary;
      rec.dir = snapshot.dir;
      if (snapshot.command !== undefined) rec.command = snapshot.command;
      else delete rec.command;
      rec.web = snapshot.web;
      if (snapshot.config !== undefined) rec.config = snapshot.config;
      else delete rec.config;
      rec.source = { ...snapshot.source, updateError: startError };
      runtime.apps.save(rec);
      await removeCodeDir(runtime.home, newCodeDir);
      try {
        const oldChild = await runtime.apps.run(rec);
        await verifyStarted(runtime, rec, oldChild);
      } catch { /* 尝试拉回旧版 */ }
      throw new Error(`新版本启动失败，已切回 ${snapshot.source.version}：${startError}`);
    }
    rec.since = new Date().toISOString();
    runtime.apps.save(rec);
  }

  await pruneOldVersions(runtime.home, codeRoot, new Set([manifest.version, snapshot.source.version]));
  runtime.appUpdates.refresh();
  return { app: runtime.apps.summary(rec) };
}

/** 回滚到上一个保存的旧版本，保留数据目录不变。 */
export async function rollbackMarketApp(runtime: HobRuntime, id: string): Promise<{ app: AppSummary }> {
  const rec = runtime.apps.get(id);
  if (!rec) throw new Error(`没有这个应用：${id}`);
  const prevVersion = rec.source?.previousVersion;
  if (!rec.source || !prevVersion) throw new Error(`应用「${rec.name}」没有可回退的上一个版本`);

  const codeRoot = assistantAppCodeDir(runtime.home, rec.assistantId, rec.id);
  const prevDir = join(codeRoot, prevVersion);
  if (!existsSync(join(prevDir, "app.json"))) {
    throw new Error(`上一个版本（${prevVersion}）的代码目录已不存在`);
  }
  const manifest = parseAppManifest(JSON.parse(readInside(runtime.home, join(prevDir, "app.json")).toString()), prevDir);
  const wasRunning = rec.running;
  const abandonedVersion = rec.source.version;

  if (wasRunning) runtime.apps.stop(rec);

  rec.name = manifest.name;
  rec.summary = manifest.description;
  rec.dir = prevDir;
  if (manifest.run) rec.command = manifest.run;
  else delete rec.command;
  rec.web = manifest.web;
  rec.source = {
    sourceId: rec.source.sourceId,
    ...(rec.source.sourceName ? { sourceName: rec.source.sourceName } : {}),
    appId: rec.source.appId,
    version: manifest.version,
    ...(manifest.run ? { run: manifest.run } : {}),
    ...(manifest.setup ? { setup: manifest.setup } : {}),
  };
  runtime.apps.save(rec);

  if (abandonedVersion !== manifest.version) {
    await removeCodeDir(runtime.home, join(codeRoot, abandonedVersion));
  }
  if (wasRunning) {
    try {
      const child = await runtime.apps.run(rec);
      await verifyStarted(runtime, rec, child);
      rec.since = new Date().toISOString();
      runtime.apps.save(rec);
    } catch (error) {
      if (error instanceof AppMissingConfigError) {
        rec.running = false;
        rec.status = "stopped";
        rec.since = new Date().toISOString();
        runtime.apps.pushLog(rec, `已回退到 ${manifest.version}，但缺少该版本必填配置项（${error.missing.join("、")}），请在「环境变量」中补齐后启动。`, true);
        runtime.apps.save(rec);
      } else {
        throw error;
      }
    }
  }
  runtime.appUpdates.refresh();
  return { app: runtime.apps.summary(rec) };
}

function sameAppUpdates(a: AppUpdate[], b: AppUpdate[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((item, index) => {
    const other = b[index]!;
    return (
      item.id === other.id &&
      item.appId === other.appId &&
      item.source === other.source &&
      item.current === other.current &&
      item.latest === other.latest &&
      item.run === other.run &&
      item.setup === other.setup &&
      item.runChanged === other.runChanged &&
      item.setupChanged === other.setupChanged &&
      item.snapshot === other.snapshot &&
      JSON.stringify(item.missingConfig ?? null) === JSON.stringify(other.missingConfig ?? null)
    );
  });
}

/** 计算所有从市场安装且来源有更高版本的应用。 */
export function findAppUpdates(apps: AppHost, sources: PluginSources): AppUpdate[] {
  let entries: SourceAppEntry[];
  try {
    entries = sources.appCatalog();
  } catch {
    return [];
  }
  const updates: AppUpdate[] = [];
  for (const rec of apps.list()) {
    if (!rec.source) continue;
    const match = entries.find(
      (entry) => entry.id === rec.source!.appId && entry.source === rec.source!.sourceId && !entry.error && entry.version,
    );
    if (!match || !newerPluginVersion(match.version, rec.source.version)) continue;
    const runChanged = (match.manifest.run ?? undefined) !== (rec.source.run ?? undefined);
    const setupChanged = (match.manifest.setup ?? undefined) !== (rec.source.setup ?? undefined);
    const missingConfig = apps.missingForUpdate(rec, match.manifest.config);
    let snapshot: string | undefined;
    try {
      snapshot = cachedAppSnapshotDigest(sources, match, match.manifest);
    } catch {
      snapshot = undefined;
    }
    updates.push({
      id: rec.id,
      appId: rec.source.appId,
      source: rec.source.sourceId,
      current: rec.source.version,
      latest: match.version,
      ...(match.manifest.run ? { run: match.manifest.run } : {}),
      ...(match.manifest.setup ? { setup: match.manifest.setup } : {}),
      ...(runChanged ? { runChanged: true } : {}),
      ...(setupChanged ? { setupChanged: true } : {}),
      ...(snapshot ? { snapshot } : {}),
      ...(missingConfig ? { missingConfig } : {}),
    });
  }
  updates.sort((a, b) => a.id.localeCompare(b.id));
  return updates;
}

export interface AppUpdateCheckerOptions {
  apps: AppHost;
  sources: PluginSources;
  onChange?: (updates: AppUpdate[]) => void;
}

/** 跟踪已安装市场应用的更新状态，并在变化时推事件。 */
export class AppUpdateChecker {
  private result: AppUpdate[];

  constructor(private readonly options: AppUpdateCheckerOptions) {
    this.result = findAppUpdates(options.apps, options.sources);
  }

  status(): AppUpdate[] {
    return this.result;
  }

  sync(): AppUpdate[] {
    this.result = findAppUpdates(this.options.apps, this.options.sources);
    return this.result;
  }

  refresh(): AppUpdate[] {
    const next = findAppUpdates(this.options.apps, this.options.sources);
    const changed = !sameAppUpdates(this.result, next);
    this.result = next;
    if (changed) this.options.onChange?.(next);
    return next;
  }
}
