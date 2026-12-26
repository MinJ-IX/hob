// 发布应用到市场：启动发布任务、收集与校验文件、密钥/个人信息扫描、发确认卡、核对哈希并导出（票 366）。
import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { newerPluginVersion } from "../../shared/plugin-version.ts";
import { t } from "../../shared/i18n.ts";
import type {
  AppReleaseApproval,
  AppReleaseExcludeGroup,
  Approval,
  ApprovalOption,
  Job,
} from "../../shared/types.ts";
import { collectAppSecretsForPublish } from "./app-env.ts";
import { assertCodeHere, type AppRecord } from "./apps.ts";
import { deliverApprovalAnswer } from "./approval-answer.ts";
import { parseAppManifest, type AppManifest } from "./app-manifest.ts";
import { assistantAppDataDir, assistantAppReleasesDir } from "./config.ts";
import { newId } from "./ids.ts";
import { placeFields, placeOf } from "./place.ts";
import { isGitSourceUrl, OFFICIAL_FALLBACK_GIT_URL, OFFICIAL_SOURCE } from "./plugin-sources.ts";
import type { HobRuntime } from "./runtime.ts";
import { scanPersonalInfoInFiles, scanSecretsInFiles, type SecretHit } from "./secret-scan.ts";
import { sandboxFor } from "./sandbox/index.ts";

export const MAX_RELEASE_FILE_BYTES = 5 * 1024 * 1024;
const IGNORED_DIRS = new Set([".git", "node_modules", ".venv", "__pycache__"]);
const DATA_EXT_RE = /\.(?:log|sqlite|db)$/i;

export interface CollectedReleaseFile {
  relPath: string;
  absPath: string;
  size: number;
  sha256: string;
}

export interface CollectReleaseResult {
  files: CollectedReleaseFile[];
  totalBytes: number;
  excluded: AppReleaseExcludeGroup[];
}

interface ReleaseSnapshot {
  appDir: string;
  dataDir: string;
  appId: string;
  assistantId: string;
  version: string;
  sourceId: string;
  sourceName: string;
  sourceUrl: string;
  official: boolean;
  notes?: string;
  files: { path: string; size: number; sha256: string }[];
}

function isSameOrInside(parentReal: string, targetReal: string): boolean {
  return targetReal === parentReal || targetReal.startsWith(`${parentReal}${sep}`);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** 票 366 第 2 节的任务说明原文。 */
export function publishJobInstruction(params: {
  appName: string;
  appId: string;
  sourceName: string;
  sourceUrl: string;
  note?: string;
}): string {
  const noteText = params.note?.trim() ? `，这次的改动：${params.note.trim()}` : "";
  return [
    `用户要把应用「${params.appName}」（${params.appId}）发布到 ${params.sourceName}（${params.sourceUrl}）${noteText}。发布出去的代码会被别人装到他们自己的 Hob 上运行，所以要整理成一个别人拿到就能用、不带走这位用户任何东西的版本。`,
    "先把应用整理好：数据写到环境变量 HOB_APP_DATA 指向的目录，已有的数据挪过去，代码目录里只留代码；写死的本机路径、地址、账号和密钥，改成 app.json 里 config 声明的配置项，由安装的人自己填（本地测试时添加的自定义环境变量不会随发布带出，如果安装的人也需要配置，应声明到 app.json 的 config 中）；在代码目录根上写好 app.json，版本号要比来源里已有的高（第一次发布从 1.0.0 开始）。改完用 start_app 重启这个应用，确认用户这边照常能用、数据还在。",
    "再从空数据试一遍：把代码复制到一个临时目录，HOB_APP_DATA 指向另一个空的临时目录，照 app.json 跑一遍 setup 和启动命令，打开看看能不能正常用，试完关掉、删掉临时目录。",
    "都没问题了，用 submit_app_release 交给用户确认。用户确认以后，工具会告诉你导出的目录和怎么推送。",
  ].join("\n\n");
}

/** 启动发布应用任务（只允许助手自己做的应用，或本地改过的市场应用）。 */
export async function startAppPublishJob(
  runtime: HobRuntime,
  appId: string,
  options: { sourceId: string; note?: string },
): Promise<Job> {
  const rec = runtime.apps.get(appId);
  if (!rec) throw new Error("应用不存在");
  if (rec.source && !rec.source.modified) {
    throw new Error("原样从市场安装的应用不能直接发布，改过代码或参数后才可以发布。");
  }
  assertCodeHere(rec);
  const source = runtime.plugins.store.sources.list().find((item) => item.id === options.sourceId);
  if (!source) throw new Error("目标市场来源不存在");
  const gitUrl = source.id === OFFICIAL_SOURCE && !isGitSourceUrl(source.url) ? OFFICIAL_FALLBACK_GIT_URL : source.url;
  if (!isGitSourceUrl(gitUrl)) throw new Error("只能发布到 Git 仓库类型的市场来源");
  const sourceName = source.id === OFFICIAL_SOURCE ? "Hob 官方" : source.name;
  const cleanNote = typeof options.note === "string" && options.note.trim() ? options.note.trim() : undefined;
  const instruction = publishJobInstruction({
    appName: rec.name,
    appId: rec.id,
    sourceName,
    sourceUrl: gitUrl,
    ...(cleanNote ? { note: cleanNote } : {}),
  });
  return runtime.jobs.start(rec.assistantId, {
    title: `发布应用「${rec.name}」`,
    instruction,
    ...placeFields(rec.place),
    appPublish: {
      appId: rec.id,
      sourceId: source.id,
      sourceName,
      sourceUrl: gitUrl,
      ...(cleanNote ? { notes: cleanNote } : {}),
    },
  });
}

/** 第 1 步前先核对 GitHub 插件已安装、对当前助手启用且已连接/登录。 */
export async function checkGitHubPluginReady(
  runtime: HobRuntime,
  assistantId: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const plugin = runtime.plugins.store.list().find((item) => item.id === "github");
  if (!plugin) {
    return {
      ok: false,
      message: "没有安装 GitHub 插件，无法获取推送凭据。请先让用户在「插件」市场安装并连接 GitHub 插件，再重新提交。",
    };
  }
  if (!plugin.enabled) {
    return {
      ok: false,
      message: "GitHub 插件当前处于停用状态，无法获取推送凭据。请先让用户在「插件」里启用并连接 GitHub 插件，再重新提交。",
    };
  }
  if (plugin.assistants && !plugin.assistants.includes(assistantId)) {
    return {
      ok: false,
      message: "当前助手没有启用 GitHub 插件权限。请先让用户在「插件」的 GitHub 插件设置里为这个助手开启权限，再重新提交。",
    };
  }

  const services = runtime.plugins.states("github");
  if (!services.length) {
    return {
      ok: false,
      message: "GitHub 插件尚未连接。请先让用户在「插件」里配置或登录 GitHub 后再重新提交。",
    };
  }
  const broken = services.find((s) => s.status === "pending_config" || s.status === "error");
  if (broken) {
    return {
      ok: false,
      message: `GitHub 插件尚未连上（${broken.error ?? "需要配置或登录"}）。请先让用户在「插件」里连上 GitHub 后再重新提交。`,
    };
  }

  const hasLoginTool = Boolean(runtime.plugins.loginView("github")) ||
    services.some((s) => s.tools.some((tool) => tool.name === "hob_login_status"));
  if (hasLoginTool) {
    try {
      const status = await runtime.plugins.loginStatus("github");
      if (!status.signedIn && !status.optional) {
        return {
          ok: false,
          message: "GitHub 插件尚未登录。请先让用户在「插件」里登录或配置 GitHub（hob-bot、GitHub App 或个人访问令牌）后再重新提交。",
        };
      }
      return { ok: true };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        message: `检查 GitHub 插件登录状态失败（${reason}）。请先让用户在「插件」里连上 GitHub 后再重新提交。`,
      };
    }
  }

  const unauthed = services.find((s) => s.oauth?.declared && !s.oauth.loggedIn);
  if (unauthed) {
    return {
      ok: false,
      message: "GitHub 插件尚未登录。请先让用户在「插件」里完成 GitHub 授权后再重新提交。",
    };
  }
  return { ok: true };
}

/** 按写死在代码里的排除规则收集要发布的代码文件，并按类别统计排除数量。 */
export function collectAppReleaseFiles(appDir: string, dataDir: string): CollectReleaseResult {
  if (!existsSync(appDir) || !statSync(appDir).isDirectory()) {
    throw new Error(`应用代码目录不存在：${appDir}`);
  }
  const realAppDir = realpathSync(appDir);
  const realDataDir = existsSync(dataDir) ? realpathSync(dataDir) : resolve(dataDir);
  const excludedCounts = new Map<string, number>();
  const bump = (category: string) => excludedCounts.set(category, (excludedCounts.get(category) ?? 0) + 1);

  const files: CollectedReleaseFile[] = [];

  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const fullPath = join(dir, name);
      const stat = lstatSync(fullPath);

      if (stat.isSymbolicLink()) {
        let realTarget: string;
        try {
          realTarget = realpathSync(fullPath);
        } catch {
          bump("指向目录外的符号链接");
          continue;
        }
        if (isSameOrInside(realDataDir, realTarget)) {
          bump("HOB_APP_DATA 目录");
          continue;
        }
        if (!isSameOrInside(realAppDir, realTarget)) {
          bump("指向目录外的符号链接");
          continue;
        }
        const targetStat = statSync(realTarget);
        if (!targetStat.isFile()) {
          bump("指向目录外的符号链接");
          continue;
        }
        if (name === ".env" || name.startsWith(".env.")) {
          bump("环境变量文件（.env*）");
          continue;
        }
        if (DATA_EXT_RE.test(name)) {
          bump("日志与数据库文件");
          continue;
        }
        if (targetStat.size > MAX_RELEASE_FILE_BYTES) {
          bump("超过 5 MB 的文件");
          continue;
        }
        const buf = readFileSync(realTarget);
        const sha256 = createHash("sha256").update(buf).digest("hex");
        files.push({
          relPath: relative(appDir, fullPath).split(sep).join("/"),
          absPath: realTarget,
          size: targetStat.size,
          sha256,
        });
        continue;
      }

      if (stat.isDirectory()) {
        const realSub = realpathSync(fullPath);
        if (isSameOrInside(realDataDir, realSub)) {
          bump("HOB_APP_DATA 目录");
          continue;
        }
        if (IGNORED_DIRS.has(name)) {
          bump("依赖与缓存目录");
          continue;
        }
        walk(fullPath);
        continue;
      }

      if (!stat.isFile()) continue;

      const realFile = realpathSync(fullPath);
      if (isSameOrInside(realDataDir, realFile)) {
        bump("HOB_APP_DATA 目录");
        continue;
      }
      if (name === ".env" || name.startsWith(".env.")) {
        bump("环境变量文件（.env*）");
        continue;
      }
      if (DATA_EXT_RE.test(name)) {
        bump("日志与数据库文件");
        continue;
      }
      if (stat.size > MAX_RELEASE_FILE_BYTES) {
        bump("超过 5 MB 的文件");
        continue;
      }
      const buf = readFileSync(fullPath);
      const sha256 = createHash("sha256").update(buf).digest("hex");
      files.push({
        relPath: relative(appDir, fullPath).split(sep).join("/"),
        absPath: fullPath,
        size: stat.size,
        sha256,
      });
    }
  };

  walk(appDir);
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  const excluded: AppReleaseExcludeGroup[] = [...excludedCounts.entries()].map(([category, count]) => ({
    category,
    count,
  }));
  return { files, totalBytes, excluded };
}

const APP_JSON_FORMAT_HINT =
  "app.json 字段要求：必填 id、version（semver）、name、description、web（boolean）、autostart（boolean）、license；" +
  "需要启动命令时填 run（纯静态网页省略 run 并保留 index.html）；" +
  "可选 setup、icon、minHobVersion、homepage、config（每项为对象，必填 type ∈ string|number|boolean|file|directory，可选 title、description、required、default、options、multiple、sensitive、min、max）。";

function validateReleaseManifest(
  runtime: HobRuntime,
  appDir: string,
  expectedAppId: string,
  sourceId: string,
  sourceName: string,
): AppManifest {
  const manifestPath = join(appDir, "app.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`应用目录根上缺少 app.json（${manifestPath}）。请先写好 app.json 并校验通过后再提交。\n${APP_JSON_FORMAT_HINT}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new Error(`app.json 不是合法的 JSON：${error instanceof Error ? error.message : String(error)}`);
  }
  let manifest: AppManifest;
  try {
    manifest = parseAppManifest(raw, appDir);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${message}\n${APP_JSON_FORMAT_HINT}`);
  }
  if (manifest.id !== expectedAppId) {
    throw new Error(`app.json 的 id（${manifest.id}）与当前应用 id（${expectedAppId}）不一致，请改为 ${expectedAppId}。`);
  }
  const existing = runtime.plugins.store.sources.appCatalog().find(
    (entry) => entry.source === sourceId && entry.id === manifest.id && !entry.error && entry.version,
  );
  if (existing && !newerPluginVersion(manifest.version, existing.version)) {
    throw new Error(
      `app.json 的版本号（${manifest.version}）必须高于目标来源「${sourceName}」里已有的版本（${existing.version}），请升级版本号后再提交。`,
    );
  }
  return manifest;
}

function buildConfirmationDetail(input: {
  manifest: AppManifest;
  sourceName: string;
  official: boolean;
  notes?: string;
  files: { path: string; size: number }[];
  totalBytes: number;
  excluded: AppReleaseExcludeGroup[];
  warnings: ReturnType<typeof scanPersonalInfoInFiles>;
}): string {
  const lines: string[] = [
    `应用：**${input.manifest.name}**（\`${input.manifest.id}\`）`,
    `版本：\`${input.manifest.version}\``,
    `目标来源：${input.sourceName}${input.official ? "（官方仓库：将 fork 并开 PR）" : ""}`,
  ];
  if (input.notes) lines.push(`更新说明：${input.notes}`);
  lines.push(`合计：${input.files.length} 个文件，共 ${formatBytes(input.totalBytes)}`);
  if (input.excluded.length) {
    lines.push(`已自动排除：${input.excluded.map((item) => `${item.category} ${item.count} 个`).join("、")}`);
  }
  if (input.warnings.length) {
    lines.push("", "检测到以下本机/个人信息（仅提醒，请确认是否继续）：");
    for (const w of input.warnings.slice(0, 12)) {
      lines.push(`- \`${w.file}:${w.line}\` · ${w.label}`);
    }
    if (input.warnings.length > 12) {
      lines.push(`- 其余 ${input.warnings.length - 12} 处提醒`);
    }
  }
  lines.push("", "文件清单：");
  for (const f of input.files) {
    lines.push(`- \`${f.path}\`（${formatBytes(f.size)}）`);
  }
  return lines.join("\n");
}

function snapshotPath(runtime: HobRuntime, jobId: string): string {
  return join(runtime.store.jobDir(jobId), "release-snapshot.json");
}

function writeExportDir(snapshot: ReleaseSnapshot, collected: CollectReleaseResult, exportDir: string): void {
  const parent = dirname(exportDir);
  mkdirSync(parent, { recursive: true });
  const temp = `${exportDir}.${randomUUID()}.tmp`;
  const backup = `${exportDir}.${randomUUID()}.bak`;
  let moved = false;
  try {
    mkdirSync(temp, { recursive: true });
    for (const file of collected.files) {
      const dest = join(temp, file.relPath);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(file.absPath, dest);
    }
    if (existsSync(exportDir)) {
      renameSync(exportDir, backup);
      moved = true;
    }
    try {
      renameSync(temp, exportDir);
    } catch (error) {
      if (moved) renameSync(backup, exportDir);
      throw error;
    }
    rmSync(backup, { recursive: true, force: true });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function buildPushInstructions(snapshot: ReleaseSnapshot, exportDir: string): string {
  if (snapshot.official) {
    return [
      "用户已确认发布。",
      `导出目录：${exportDir}`,
      `目标来源：Hob 官方仓库（${snapshot.sourceUrl}）`,
      `应用 id：${snapshot.appId}，版本：${snapshot.version}`,
      ...(snapshot.notes ? [`更新说明：${snapshot.notes}`] : []),
      "",
      "请按以下步骤向官方仓库发起 Pull Request：",
      "1. 用 GitHub 插件工具把官方仓库 fork 到用户的 GitHub 账号下（如果已有 fork，先同步默认分支）。",
      "2. 在任务自己的临时工作目录里克隆用户的 fork 仓库，并新建一个分支（不要在应用目录或导出目录里直接操作）。",
      `3. 把导出目录 ${exportDir} 里的全部文件放到仓库的 apps/${snapshot.appId}/ 目录下（如果已有旧文件，先清掉旧内容，确保只留这份导出）。`,
      "4. 在仓库根目录运行 node scripts/build-index.mjs 更新 index.json，并运行仓库里的校验脚本（如 node scripts/validate-apps.mjs）确认通过。",
      "5. 提交改动并推送到 fork 的新分支。",
      "6. 向官方仓库默认分支发起 Pull Request，PR 说明写清楚这个应用做什么、版本号以及更新说明。",
      "7. PR 创建完成后调用 report（outcome 填 done），并把 PR 链接填进 url（同时写进结果里）。",
    ].join("\n");
  }
  return [
    "用户已确认发布。",
    `导出目录：${exportDir}`,
    `目标来源：${snapshot.sourceName}（${snapshot.sourceUrl}）`,
    `应用 id：${snapshot.appId}，版本：${snapshot.version}`,
    ...(snapshot.notes ? [`更新说明：${snapshot.notes}`] : []),
    "",
    "请按以下步骤推送到这个来源仓库：",
    "1. 在任务自己的临时工作目录里克隆目标来源仓库（不要在应用目录或导出目录里直接操作）。",
    `2. 把导出目录 ${exportDir} 里的全部文件放到仓库的 apps/${snapshot.appId}/ 目录下（覆盖旧版本，确保只留这份导出）。`,
    "3. 在仓库根目录运行 node scripts/build-index.mjs 更新 index.json（如果仓库有校验脚本也一并运行确认通过）。",
    "4. 提交改动并推送到来源仓库的默认分支。",
    "5. 推送完成后调用 report（outcome 填 done），并把提交链接或仓库地址填进 url（同时写进结果里）。",
  ].join("\n");
}

/** 密钥扫描：通用规则（secret-scan.ts）加上当前应用已配置的敏感值硬编码检查，命中不回显明文。发布和导出 zip 共用。 */
export function scanAppReleaseSecrets(
  runtime: HobRuntime,
  rec: Pick<AppRecord, "id" | "assistantId" | "dir" | "config" | "env">,
  scannable: { relPath: string; absPath: string }[],
): SecretHit[] {
  const secretHits = scanSecretsInFiles(scannable);
  const appSecrets = collectAppSecretsForPublish(runtime.home, rec);
  if (appSecrets.length > 0) {
    for (const file of scannable) {
      const buf = readFileSync(file.absPath);
      if (buf.includes(0)) continue;
      const lines = buf.toString("utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (appSecrets.some((secret) => line.includes(secret))) {
          secretHits.push({ file: file.relPath, line: i + 1, kind: "已配置的应用敏感值" });
          break;
        }
      }
    }
  }
  return secretHits;
}

/** `submit_app_release` 工具执行体。 */
export async function submitAppRelease(
  runtime: HobRuntime,
  jobId: string,
  notes?: string,
  signal?: AbortSignal,
): Promise<{ ok: true; text: string } | { ok: false; text: string }> {
  const job = runtime.store.job(jobId);
  const appPublish = job?.appPublish;
  if (!job || !appPublish) {
    return { ok: false, text: "submit_app_release 只能在发布应用的任务里使用。" };
  }
  const rec = runtime.apps.get(appPublish.appId);
  if (!rec) {
    return { ok: false, text: `应用不存在：${appPublish.appId}` };
  }
  const source = runtime.plugins.store.sources.list().find((item) => item.id === appPublish.sourceId);
  if (!source) {
    return { ok: false, text: `目标来源已不存在：${appPublish.sourceName}` };
  }

  const github = await checkGitHubPluginReady(runtime, job.assistantId);
  if (!github.ok) {
    return { ok: false, text: github.message };
  }

  // 服务器版：先由容器把代码整份送出来，检查的、用户确认的、最后导出的都是这一份
  const sandbox = sandboxFor(runtime.home);
  let appDir = rec.dir;
  if (sandbox.kind === "container") {
    appDir = join(runtime.store.jobDir(jobId), "release-code");
    rmSync(appDir, { recursive: true, force: true });
    try { await sandbox.copyOut(rec.dir, appDir, [...IGNORED_DIRS]); }
    catch (error) { return { ok: false, text: error instanceof Error ? error.message : String(error) }; }
  }

  let manifest: AppManifest;
  try {
    manifest = validateReleaseManifest(runtime, appDir, rec.id, source.id, appPublish.sourceName);
  } catch (error) {
    return { ok: false, text: error instanceof Error ? error.message : String(error) };
  }

  const dataDir = assistantAppDataDir(runtime.home, rec.assistantId, rec.id);
  let collected: CollectReleaseResult;
  try {
    collected = collectAppReleaseFiles(appDir, dataDir);
  } catch (error) {
    return { ok: false, text: error instanceof Error ? error.message : String(error) };
  }

  if (!collected.files.some((f) => f.relPath === "app.json")) {
    return { ok: false, text: "app.json 未包含在可发布文件里（不能超过 5 MB 或为目录外符号链接）。" };
  }
  if (manifest.icon && !collected.files.some((f) => f.relPath === manifest.icon)) {
    return { ok: false, text: `app.json 声明的图标 ${manifest.icon} 未包含在可发布文件里（可能超过 5 MB 或为符号链接）。` };
  }

  const scannable = collected.files.map((f) => ({ relPath: f.relPath, absPath: f.absPath }));
  const secretHits = scanAppReleaseSecrets(runtime, rec, scannable);
  if (secretHits.length > 0) {
    const lines = secretHits.map((hit) =>
      hit.forbiddenFile
        ? `- ${hit.file}: 禁止发布的凭据/密钥文件`
        : `- ${hit.file}:${hit.line}: 命中 ${hit.kind}`,
    );
    return {
      ok: false,
      text: `扫描发现以下疑似密钥或凭据文件，已阻止发送确认卡。请把密钥改为 app.json 里 config 声明的配置项（运行时从环境变量读取）或删除凭据文件后，再重新调用 submit_app_release：\n${lines.join("\n")}`,
    };
  }

  const warnings = scanPersonalInfoInFiles(scannable, {
    hobHome: runtime.home,
    userHome: runtime.userHome,
  });

  const effectiveNotes = notes?.trim() || appPublish.notes;
  const official = source.id === OFFICIAL_SOURCE;

  const sourceUrl = source.id === OFFICIAL_SOURCE && !isGitSourceUrl(source.url) ? OFFICIAL_FALLBACK_GIT_URL : source.url;
  const snapshot: ReleaseSnapshot = {
    appDir,
    dataDir,
    appId: manifest.id,
    assistantId: job.assistantId,
    version: manifest.version,
    sourceId: source.id,
    sourceName: appPublish.sourceName,
    sourceUrl,
    official,
    ...(effectiveNotes ? { notes: effectiveNotes } : {}),
    files: collected.files.map((f) => ({ path: f.relPath, size: f.size, sha256: f.sha256 })),
  };
  const snapFile = snapshotPath(runtime, jobId);
  mkdirSync(dirname(snapFile), { recursive: true });
  writeFileSync(snapFile, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");

  const appRelease: AppReleaseApproval = {
    jobId,
    appId: manifest.id,
    appName: manifest.name,
    version: manifest.version,
    sourceId: source.id,
    sourceName: appPublish.sourceName,
    ...(official ? { official: true } : {}),
    ...(effectiveNotes ? { notes: effectiveNotes } : {}),
    files: collected.files.map((f) => ({ path: f.relPath, size: f.size })),
    totalBytes: collected.totalBytes,
    excluded: collected.excluded,
    warnings,
  };

  const detail = buildConfirmationDetail({
    manifest,
    sourceName: appPublish.sourceName,
    official,
    notes: effectiveNotes,
    files: appRelease.files,
    totalBytes: collected.totalBytes,
    excluded: collected.excluded,
    warnings,
  });

  const answer = await runtime.jobs.askAppRelease(
    jobId,
    {
      title: `确认发布「${manifest.name}」v${manifest.version}？`,
      detail,
      options: [
        { key: "A", label: "发布" },
        { key: "B", label: "取消" },
      ],
      recommended: "A",
      appRelease,
    },
    signal,
  );
  return { ok: true, text: answer };
}

/** 处理用户在发布确认卡上点击「发布」或「取消」。 */
export async function answerAppReleaseApproval(
  runtime: HobRuntime,
  approval: Approval,
  key: ApprovalOption["key"] | undefined,
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (key !== "A" && key !== "B") {
    return { status: 400, body: { error: "没有这个选项" } };
  }
  const now = new Date().toISOString();
  const label = approval.options.find((option) => option.key === key)?.label ?? "";
  const head = `用户选择了 ${key}：${label}（确认卡「${approval.title}」）`;
  const republish = "要发布的话，在应用页再点一次「发布到市场」，Hob 会重新开一个发布任务。";
  if (key === "B") {
    const answered: Approval = { ...approval, status: "answered", chosen: "B", answeredAt: now };
    runtime.store.saveApproval(answered);
    if (answered.groupId) runtime.groups.publish(answered.groupId);
    runtime.bus.emit({ type: "approval", approval: answered });
    const reply = [
      head,
      `Hob 没有导出、也没有推送，${approval.appRelease ? `应用「${approval.appRelease.appName}」（${approval.appRelease.appId}）` : "这个应用"}的发布记录没有变。`,
    ].join("\n");
    await deliverApprovalAnswer(runtime, approval, answered, reply, { jobReply: "用户取消了发布" });
    return { status: 200, body: { approval: answered } };
  }

  const jobId = approval.appRelease?.jobId ?? approval.jobId;
  if (!jobId) return { status: 400, body: { error: "缺少关联任务" } };
  const snapFile = snapshotPath(runtime, jobId);
  if (!existsSync(snapFile)) {
    const expired: Approval = {
      ...approval,
      status: "expired",
      appRelease: approval.appRelease ? { ...approval.appRelease, invalidReason: t("发布快照已不存在，请重新提交。") } : undefined,
    };
    runtime.store.saveApproval(expired);
    if (expired.groupId) runtime.groups.publish(expired.groupId);
    runtime.bus.emit({ type: "approval", approval: expired });
    const reply = [head, "Hob 没有导出：这次发布确认的快照已经不在了，本次确认已作废。", republish].join("\n");
    await deliverApprovalAnswer(runtime, approval, expired, reply, { jobReply: "发布确认的快照已不存在，请重新调用 submit_app_release。" });
    return { status: 200, body: { approval: expired, message: t("发布快照已不存在，请等待助手重新提交。") } };
  }

  const snapshot = JSON.parse(readFileSync(snapFile, "utf8")) as ReleaseSnapshot;
  let current: CollectReleaseResult;
  try {
    current = collectAppReleaseFiles(snapshot.appDir, snapshot.dataDir);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const expired: Approval = {
      ...approval,
      status: "expired",
      appRelease: approval.appRelease ? { ...approval.appRelease, invalidReason: reason } : undefined,
    };
    runtime.store.saveApproval(expired);
    if (expired.groupId) runtime.groups.publish(expired.groupId);
    runtime.bus.emit({ type: "approval", approval: expired });
    const reply = [head, `Hob 没有导出：应用目录读取失败（${reason}），本次确认已作废。`, republish].join("\n");
    await deliverApprovalAnswer(runtime, approval, expired, reply, {
      jobReply: `应用目录读取失败（${reason}），本次发布确认已作废，请重新调用 submit_app_release。`,
    });
    return { status: 200, body: { approval: expired, message: t("应用目录读取失败，本次确认已作废。") } };
  }

  const sameFiles =
    current.files.length === snapshot.files.length &&
    current.files.every((file, index) => {
      const expected = snapshot.files[index]!;
      return file.relPath === expected.path && file.sha256 === expected.sha256;
    });

  if (!sameFiles) {
    const expired: Approval = {
      ...approval,
      status: "expired",
      appRelease: approval.appRelease
        ? { ...approval.appRelease, invalidReason: t("发卡后应用目录里的文件已变动，本次确认已作废") }
        : undefined,
    };
    runtime.store.saveApproval(expired);
    if (expired.groupId) runtime.groups.publish(expired.groupId);
    runtime.bus.emit({ type: "approval", approval: expired });
    const reply = [
      head,
      "Hob 没有导出：发卡后应用目录里的文件有变动（新增、修改或删除），与确认时的清单对不上，本次确认已作废。",
      republish,
    ].join("\n");
    await deliverApprovalAnswer(runtime, approval, expired, reply, {
      jobReply: "发卡后应用目录里的文件有变动（新增、修改或删除），与用户确认时的清单不一致，本次确认已作废。请核对后重新调用 submit_app_release 提交确认。",
    });
    return {
      status: 200,
      body: {
        approval: expired,
        message: t("发卡后应用目录里的文件已变动，本次确认已作废，请等待助手重新提交。"),
      },
    };
  }

  const exportDir = join(
    assistantAppReleasesDir(runtime.home, snapshot.assistantId, snapshot.appId),
    snapshot.version,
  );
  writeExportDir(snapshot, current, exportDir);

  const job = runtime.store.job(jobId);
  if (job?.appPublish) {
    const nextJob: Job = {
      ...job,
      appPublish: {
        ...job.appPublish,
        exportedVersion: snapshot.version,
        exportDir,
        ...(snapshot.notes ? { notes: snapshot.notes } : {}),
      },
    };
    runtime.store.saveJob(nextJob);
    runtime.bus.emit({ type: "job", job: nextJob });
  }

  const answered: Approval = {
    ...approval,
    status: "answered",
    chosen: "A",
    answeredAt: now,
    ...(approval.appRelease ? { appRelease: { ...approval.appRelease, exportDir } } : {}),
  };
  runtime.store.saveApproval(answered);
  if (answered.groupId) runtime.groups.publish(answered.groupId);
  runtime.bus.emit({ type: "approval", approval: answered });
  const reply = [
    head,
    `Hob 已核对文件，把「${approval.appRelease?.appName ?? snapshot.appId}」（${snapshot.appId}）v${snapshot.version} 导出到 ${exportDir}。`,
    `推送并更新来源 ${snapshot.sourceName} 这一步由发布任务做；要重新发布，在应用页点「发布到市场」会开一个新的发布任务。`,
  ].join("\n");
  await deliverApprovalAnswer(runtime, approval, answered, reply, { jobReply: buildPushInstructions(snapshot, exportDir) });
  return { status: 200, body: { approval: answered } };
}
