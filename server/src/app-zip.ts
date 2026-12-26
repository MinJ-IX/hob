// 应用导出成 zip、从 zip 本地安装（票 490）。导出复用发布的文件收集与密钥扫描；
// 安装先把 zip 暂存（只解压和校验，不运行任何东西），用户确认后走市场安装的同一条路径。
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join, relative, resolve, sep } from "node:path";
import { t } from "../../shared/i18n.ts";
import type { AppManifestView, AppSourceRef, AppSummary, AppUploadPreview } from "../../shared/types.ts";
import { publicFieldView } from "./app-env.ts";
import { parseAppManifest, type AppManifest } from "./app-manifest.ts";
import {
  AppSnapshotMismatchError,
  appSnapshotDigest,
  computeAppDirSnapshot,
  installAppFromDir,
} from "./app-market.ts";
import { collectAppReleaseFiles, scanAppReleaseSecrets, type CollectReleaseResult } from "./app-publish.ts";
import { assistantAppDataDir, assistantAppIconsDir } from "./config.ts";
import type { AppRecord } from "./apps.ts";
import type { HobRuntime } from "./runtime.ts";
import { buildZip, readZip, type ZipEntry } from "./zip.ts";

/** 和插件本地安装、市场应用快照同一个上限：每文件 1 MB、整个包 20 MB。 */
export const APP_UPLOAD_ZIP_LIMITS = { maxFileBytes: 1024 * 1024, maxTotalBytes: 20 * 1024 * 1024 };

/** 上传暂存的存活时间：过了就当放弃，下一次上传或安装时清掉。 */
const STAGING_TTL_MS = 60 * 60 * 1000;

function isSameOrInside(parent: string, target: string): boolean {
  return target === parent || target.startsWith(`${parent}${sep}`);
}

function stagingRoot(runtime: HobRuntime): string {
  return join(runtime.home, "cache", "app-uploads");
}

/* ================================ 导出 ================================ */

/**
 * 把启动命令里指向代码目录的绝对路径改成相对路径；指向代码目录外面的（或已经不存在的）
 * 没法随 zip 带走，报错写清是哪段路径。带引号的参数、`--flag=/path` 里的路径都认。
 */
export function relativizeCommand(command: string, appDir: string): string {
  const realAppDir = resolve(appDir);
  let realAppDirReal = realAppDir;
  try { realAppDirReal = realpathSync(realAppDir); } catch { /* 目录不存在时用字面路径比 */ }
  return command.split(/\s+/).map((token) => {
    if (!token) return token;
    let candidate = token;
    if (/^".*"$/.test(candidate) || /^'.*'$/.test(candidate)) candidate = candidate.slice(1, -1);
    const eq = candidate.indexOf("=");
    if (eq >= 0) candidate = candidate.slice(eq + 1);
    if (!candidate.startsWith("/") && !candidate.startsWith("~/")) return token;
    const resolved = candidate.startsWith("~/") ? join(homedir(), candidate.slice(2)) : resolve(candidate);
    let real: string | undefined;
    try { real = realpathSync(resolved); } catch { real = undefined; }
    const inside = isSameOrInside(realAppDir, resolved) || (real !== undefined && isSameOrInside(realAppDirReal, real));
    if (!inside) {
      throw new Error(t("启动命令中的路径 {path} 位于应用目录之外（或不存在），无法随 zip 导出。请在导出前改为应用目录内的相对路径或配置项。", { path: candidate }));
    }
    const rel = relative(realAppDir, resolved).split(sep).join("/") || ".";
    return token.split(candidate).join(rel);
  }).join(" ");
}

function publicManifestView(manifest: AppManifest): AppManifestView {
  const config = manifest.config
    ? Object.fromEntries(Object.entries(manifest.config).map(([key, field]) => [key, publicFieldView(field)]))
    : undefined;
  return {
    id: manifest.id,
    version: manifest.version,
    name: manifest.name,
    description: manifest.description,
    ...(manifest.icon ? { icon: manifest.icon } : {}),
    ...(manifest.run ? { run: manifest.run } : {}),
    ...(manifest.setup ? { setup: manifest.setup } : {}),
    web: manifest.web,
    autostart: manifest.autostart,
    ...(config && Object.keys(config).length ? { config } : {}),
    ...(manifest.minHobVersion ? { minHobVersion: manifest.minHobVersion } : {}),
    license: manifest.license,
    ...(manifest.homepage ? { homepage: manifest.homepage } : {}),
  };
}

function exportManifestJson(manifest: AppManifest, appDir: string): Buffer {
  const view = publicManifestView(manifest);
  const output = {
    ...view,
    ...(view.run ? { run: relativizeCommand(view.run, appDir) } : {}),
  };
  return Buffer.from(`${JSON.stringify(output, null, 2)}\n`);
}

/** 代码目录里有 app.json 就用它；没有的（助手自己做的应用）由 AppRecord 现生成一份，不写回代码目录。 */
function buildExportManifest(home: string, rec: AppRecord, collected: CollectReleaseResult): { manifest: AppManifest; generated: Buffer; extraIcon?: { name: string; data: Buffer } } {
  const manifestPath = join(rec.dir, "app.json");
  if (existsSync(manifestPath) && statSync(manifestPath).isFile()) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(manifestPath, "utf8"));
    } catch (error) {
      throw new Error(t("应用目录里的 app.json 不是合法的 JSON：{error}", { error: error instanceof Error ? error.message : String(error) }));
    }
    const manifest = parseAppManifest(raw, rec.dir);
    if (manifest.icon && !collected.files.some((f) => f.relPath === manifest.icon)) {
      throw new Error(t("app.json 声明的图标 {icon} 未包含在导出文件里（可能超过大小上限或为符号链接）。", { icon: manifest.icon }));
    }
    return { manifest, generated: exportManifestJson(manifest, rec.dir) };
  }

  // 由记录现生成清单
  const id = rec.id;
  const name = rec.name.trim();
  const description = (rec.summary || rec.name).trim();
  const version = rec.source?.version ?? "0.1.0";
  const web = rec.web;
  const run = rec.command ? relativizeCommand(rec.command, rec.dir) : undefined;
  if (web && !run && !collected.files.some((f) => f.relPath === "index.html")) {
    throw new Error(t("这是静态网页应用，但代码目录中没有 index.html，安装到其他机器后无法打开。请补充后再导出。"));
  }
  const generated: Record<string, unknown> = {
    id,
    version,
    name,
    description,
    web,
    autostart: rec.autostart,
    license: "UNLICENSED",
    ...(run !== undefined ? { run } : {}),
  };
  let extraIcon: { name: string; data: Buffer } | undefined;
  const iconChoice = rec.icon;
  if (iconChoice?.kind === "image") {
    const iconPath = iconChoice.upload
      ? join(assistantAppIconsDir(home, rec.assistantId), iconChoice.path)
      : join(rec.dir, iconChoice.path);
    const iconRel = iconChoice.path;
    if (existsSync(iconPath) && statSync(iconPath).isFile()) {
      if (iconChoice.upload) {
        // 用户上传或助手交来的图存在应用数据里，不在代码目录：复制一份进 zip，清单指向它
        const ext = extname(iconRel).replace(".", "").toLowerCase() || "png";
        const entryName = `icon.${ext}`;
        const data = readFileSync(iconPath);
        if (!collected.files.some((f) => f.relPath === entryName) && data.length <= APP_UPLOAD_ZIP_LIMITS.maxFileBytes) {
          generated.icon = entryName;
          extraIcon = { name: entryName, data };
        }
      } else if (collected.files.some((f) => f.relPath === iconRel)) {
        // 代码目录里本来就有的那张图：已经在收集清单里，直接指它
        generated.icon = iconRel;
      }
    }
  }
  const manifest = parseAppManifest(generated);
  return { manifest, generated: Buffer.from(`${JSON.stringify(generated, null, 2)}\n`), ...(extraIcon ? { extraIcon } : {}) };
}

/** 把一个应用打成可以发给别人、对方导入就能用的 zip。 */
export function exportAppZip(runtime: HobRuntime, rec: AppRecord): { filename: string; zip: Buffer } {
  const dataDir = assistantAppDataDir(runtime.home, rec.assistantId, rec.id);
  const collected = collectAppReleaseFiles(rec.dir, dataDir);

  const { manifest, generated, extraIcon } = buildExportManifest(runtime.home, rec, collected);
  const releaseFiles = collected.files.filter((file) => file.relPath !== "app.json");

  // 密钥扫描（含已配置敏感值的硬编码检查）：命中就不导出，写清哪个文件哪一类
  const scannable = releaseFiles.map((f) => ({ relPath: f.relPath, absPath: f.absPath }));
  const secretHits = scanAppReleaseSecrets(runtime, rec, scannable);
  if (secretHits.length > 0) {
    const detail = secretHits.map((hit) =>
      hit.forbiddenFile
        ? `- ${hit.file} · ${t("凭据/密钥文件")}`
        : `- ${hit.file}:${hit.line} · ${hit.kind}`,
    ).join("\n");
    throw new Error(t("无法导出「{name}」：扫描发现疑似密钥或凭据。请先处理（改为 app.json 中 config 声明的配置项，或删除凭据文件）再导出：\n{detail}", { name: rec.name, detail }));
  }

  const entries: ZipEntry[] = releaseFiles.map((f) => ({ name: f.relPath, data: readFileSync(f.absPath) }));
  entries.push({ name: "app.json", data: generated });
  if (extraIcon !== undefined && !entries.some((e) => e.name === extraIcon.name)) entries.push(extraIcon);
  return { filename: `${manifest.id}-${manifest.version}.zip`, zip: buildZip(entries) };
}
/* ============================ 上传与本地安装 ============================ */

/** zip 根上或唯一一级目录里有 app.json 的按应用装，有 plugin.json 的按插件装。 */
export function detectUploadZipKind(entries: ZipEntry[]): { kind: "app" | "plugin"; root: string } | { kind: "neither" } {
  const names = entries.map((e) => e.name);
  const appRoot = manifestRoot(names, "app.json");
  const pluginRoot = manifestRoot(names, "plugin.json");
  if (appRoot !== undefined && pluginRoot !== undefined) {
    throw new Error(t("压缩包里同时有 plugin.json 和 app.json：不知道该按插件还是按应用装。"));
  }
  if (appRoot !== undefined) return { kind: "app", root: appRoot };
  if (pluginRoot !== undefined) return { kind: "plugin", root: pluginRoot };
  return { kind: "neither" };
}

function manifestRoot(names: string[], manifest: string): string | undefined {
  const all = new Set(names);
  if (all.has(manifest)) return "";
  const tops = [...new Set(names.map((name) => name.split("/")[0]!))];
  if (tops.length === 1 && all.has(`${tops[0]}/${manifest}`)) return `${tops[0]}/`;
  return undefined;
}

interface StagingMeta {
  createdAt: number;
  filename: string;
  icon?: string;
}

/** 清掉超过存活时间的暂存（只在暂存根目录里面动手）。 */
export function sweepStagedAppUploads(runtime: HobRuntime): void {
  const root = stagingRoot(runtime);
  if (!existsSync(root)) return;
  const now = Date.now();
  for (const name of readdirSync(root)) {
    const dir = join(root, name);
    try {
      const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as StagingMeta;
      if (typeof meta.createdAt === "number" && now - meta.createdAt < STAGING_TTL_MS) continue;
    } catch { /* 读不出来就清掉 */ }
    rmSync(dir, { recursive: true, force: true });
  }
}

function stagedCodeDir(runtime: HobRuntime, id: string): string | null {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const dir = join(stagingRoot(runtime), id, "code");
  if (!existsSync(join(dir, "app.json"))) return null;
  return dir;
}

/**
 * 暂存一个应用 zip：只解压和校验（路径、符号链接、大小、清单），不运行任何东西。
 * 返回预览要展示的全部内容和确认时核对的快照摘要。
 */
export function stageAppUpload(runtime: HobRuntime, entries: ZipEntry[], filename: string): AppUploadPreview {
  sweepStagedAppUploads(runtime);
  const root = manifestRoot(entries.map((e) => e.name), "app.json");
  if (root === undefined) throw new Error(t("压缩包里找不到 app.json：要是应用目录打成的 zip。"));
  const id = randomUUID();
  const codeDir = join(stagingRoot(runtime), id, "code");
  mkdirSync(codeDir, { recursive: true });
  let totalBytes = 0;
  try {
    for (const entry of entries) {
      if (!entry.name.startsWith(root)) continue;
      const rel = entry.name.slice(root.length);
      if (!rel) continue;
      const target = join(codeDir, ...rel.split("/"));
      mkdirSync(join(target, ".."), { recursive: true });
      writeFileSync(target, entry.data, { mode: 0o644 });
      totalBytes += entry.data.length;
    }
    const manifest = parseAppManifest(
      JSON.parse(readFileSync(join(codeDir, "app.json"), "utf8")),
      codeDir,
    );
    const snapshot = appSnapshotDigest(computeAppDirSnapshot({ path: codeDir, source: "local" }, "", manifest));
    const meta: StagingMeta = {
      createdAt: Date.now(),
      filename: filename || `${manifest.id}.zip`,
      ...(manifest.icon ? { icon: manifest.icon } : {}),
    };
    writeFileSync(join(stagingRoot(runtime), id, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
    const view = publicManifestView(manifest);
    return {
      id,
      filename: meta.filename,
      snapshot,
      files: entries.filter((e) => e.name.startsWith(root) && e.name.slice(root.length)).length,
      totalBytes,
      manifest: view,
    };
  } catch (error) {
    rmSync(join(stagingRoot(runtime), id), { recursive: true, force: true });
    throw error;
  }
}

/** 暂存目录里清单声明的图标文件（预览页用；icon 是暂存时校验过的相对路径）。 */
export function stagedAppIconFile(runtime: HobRuntime, id: string): string | null {
  const codeDir = stagedCodeDir(runtime, id);
  if (!codeDir) return null;
  let meta: StagingMeta;
  try {
    meta = JSON.parse(readFileSync(join(stagingRoot(runtime), id, "meta.json"), "utf8")) as StagingMeta;
  } catch { return null; }
  if (!meta.icon) return null;
  const file = join(codeDir, ...meta.icon.split("/"));
  try {
    if (!statSync(file).isFile()) return null;
  } catch { return null; }
  return file;
}

/** 取消上传：清掉暂存。 */
export function removeStagedAppUpload(runtime: HobRuntime, id: string): void {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return;
  rmSync(join(stagingRoot(runtime), id), { recursive: true, force: true });
}

export interface InstallLocalAppOptions {
  id: string;
  assistantId: string;
  values?: Record<string, unknown>;
  start?: boolean;
  expectedSnapshot?: string;
}

/** 确认后安装本地上传的应用：核对快照，走市场安装的同一条路径，来源记成 local（不从来源更新）。 */
export async function installLocalApp(
  runtime: HobRuntime,
  options: InstallLocalAppOptions,
): Promise<{ app: AppSummary; error?: string }> {
  sweepStagedAppUploads(runtime);
  const codeDir = stagedCodeDir(runtime, options.id);
  if (!codeDir) throw new Error(t("上传的内容已过期、已取消或已安装过，请重新上传。"));
  const manifest = parseAppManifest(JSON.parse(readFileSync(join(codeDir, "app.json"), "utf8")), codeDir);
  if (options.expectedSnapshot !== undefined) {
    const current = appSnapshotDigest(computeAppDirSnapshot({ path: codeDir, source: "local" }, "", manifest));
    if (current !== options.expectedSnapshot) {
      throw new AppSnapshotMismatchError(t("上传的应用内容已变动，请重新上传。"));
    }
  }
  const source: AppSourceRef = {
    sourceId: "local",
    appId: manifest.id,
    version: manifest.version,
    ...(manifest.run ? { run: manifest.run } : {}),
    ...(manifest.setup ? { setup: manifest.setup } : {}),
  };
  const result = await installAppFromDir(runtime, {
    dir: codeDir,
    manifest,
    assistantId: options.assistantId,
    ...(options.values ? { values: options.values } : {}),
    ...(options.start !== undefined ? { start: options.start } : {}),
    source,
  });
  // 安装已经发生（代码复制、记录登记）：暂存没用了，清掉
  removeStagedAppUpload(runtime, options.id);
  return result;
}
