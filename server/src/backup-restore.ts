import {
  chmodSync,
  cpSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Readable } from "node:stream";
import type { OAuthCredential } from "@earendil-works/pi-ai";
import * as builtinProviderCatalog from "@earendil-works/pi-ai/providers/all";
import { BACKUP_CATEGORIES } from "../../shared/backup.ts";
import type {
  BackupAppManifestEntry,
  BackupCategory,
  BackupDeliverableEntry,
  BackupLastRestore,
  BackupManifest,
  BackupPendingRestore,
  ProviderSettings,
} from "../../shared/types.ts";
import { lastRestoreRecordPath, pendingRestorePlanPath } from "./backup.ts";
import {
  extractBackupStream,
  extractBackupStreamWithMeta,
  inspectBackupArchive,
  inspectBackupStream,
  isDerivedEngineModelsPath,
  isTransientBackupTempPath,
  isUnencryptedExcludedCredentialPath,
} from "./backup-archive.ts";
import { isEncryptedBackupHeader } from "./backup-crypto.ts";
import {
  categoryForHomePath,
  discoverApps,
  isExcludedHomePath,
  isInside,
  isJobWorkSubpath,
  tryRealpath,
} from "./backup-scope.ts";
import { existingDb, loadSqlite } from "./db.ts";
import { MAX_PASSWORDS_BYTES, parsePasswordsDocument } from "./passwords.ts";
import { exportJsonFiles } from "./storage-files.ts";
import { dataFilesOnDisk } from "./storage-map.ts";
import { systemDir } from "./config.ts";
import { forgetHome } from "./relocate.ts";
import { hasRequiredOAuthRefreshFields, isValidOAuthCredential, normalizeOAuthCredentialForStorage } from "./imports.ts";
import {
  BLOCKED_SUBSCRIPTION_OAUTH_PROVIDERS,
  MAX_ENGINE_AUTH_BYTES,
  MAX_SECRETS_BYTES,
  MAX_SETTINGS_BYTES,
  OAUTH_ONLY_BUILTIN_PROVIDERS,
  assertNotSymlink,
  assertRegularFileOrMissing,
  checkOAuthAdmission,
  isCommandConfigString,
  isDisguisedSubscriptionOAuthToken,
  isReservedProviderId,
  isUnsupportedPosixPermError,
  readRegularFileBounded,
  writeRegularFileAtomic,
} from "./oauth-policy.ts";
import {
  LEGACY_BINDINGS_MIGRATED_KEY,
  type ProviderCredentialBinding,
  bindingMatchesProvider,
  checkProvider,
  parseCredentialBinding,
} from "./providers.ts";
import { isNewerVersion, readCurrentVersion } from "./update-check.ts";
import { tryUserToolsHomeExcludeDir } from "./user-tools.ts";

const SENSITIVE_RESTORE_FILES = new Set([
  "system/engine/auth.json",
  "system/engine/models.json",
  "system/secrets.json",
  "system/passwords.json",
  "system/settings.json",
]);
const SENSITIVE_RESTORE_DIRS = new Set(["system", "system/engine"]);
const RESTORE_BUILTIN_PROVIDERS = builtinProviderCatalog.builtinProviders();
const RESTORE_BUILTIN_IDS: ReadonlySet<string> = new Set([
  ...RESTORE_BUILTIN_PROVIDERS.map((p) => p.id.toLowerCase()),
  "google-ai-ultra",
]);
const RESTORE_BUILTIN_OAUTH_IDS: ReadonlySet<string> = new Set(
  RESTORE_BUILTIN_PROVIDERS
    .filter((p) => Boolean(p.auth?.oauth))
    .map((p) => p.id.toLowerCase()),
);

function writePrivateFileAtomic(
  targetPath: string,
  content: string,
  options: { label: string; maxBytes?: number; mode?: number; dirMode?: number; trustedBaseDir?: string } = { label: "恢复文件" },
): void {
  writeRegularFileAtomic(targetPath, content, {
    label: options.label,
    maxBytes: options.maxBytes,
    mode: options.mode ?? 0o600,
    dirMode: options.dirMode,
    tmpPrefix: ".restore",
    trustedBaseDir: options.trustedBaseDir,
  });
}

function scanStagedPathsForRestore(
  srcHome: string,
  options: { credentialsExcluded: boolean; settingsSelected: boolean },
): void {
  if (!existsSync(srcHome)) return;
  const walk = (dir: string, relDir: string): void => {
    for (const dirent of readdirSync(dir, { withFileTypes: true })) {
      const relPosix = relDir ? `${relDir}/${dirent.name}` : dirent.name;
      const fullPath = join(dir, dirent.name);
      if (isTransientBackupTempPath(relPosix)) {
        throw new Error(`恢复包在敏感目录下包含非法临时残留路径 ${relPosix}，已拒绝恢复。`);
      }
      if (options.settingsSelected && options.credentialsExcluded && isUnencryptedExcludedCredentialPath(relPosix)) {
        throw new Error(`恢复包标记或实际为未加密排除凭据包，但包含敏感凭据条目 ${relPosix}，已拒绝恢复。`);
      }
      if (SENSITIVE_RESTORE_DIRS.has(relPosix) || SENSITIVE_RESTORE_FILES.has(relPosix)) {
        if (dirent.isSymbolicLink()) {
          throw new Error(`恢复包中敏感路径 ${relPosix} 是符号链接，已拒绝恢复。`);
        }
        if (SENSITIVE_RESTORE_DIRS.has(relPosix) && !dirent.isDirectory()) {
          throw new Error(`恢复包中敏感目录 ${relPosix} 不是目录，已拒绝恢复。`);
        }
        if (SENSITIVE_RESTORE_FILES.has(relPosix)) {
          const st = lstatSync(fullPath);
          if (st.isSymbolicLink() || !st.isFile()) {
            throw new Error(`恢复包中敏感文件 ${relPosix} 不是普通文件，已拒绝恢复。`);
          }
        }
      }
      if (dirent.isDirectory()) {
        walk(fullPath, relPosix);
      }
    }
  };
  walk(srcHome, "");
}

interface PreparedSettingsRestore {
  settingsContent?: string;
  authContent?: string;
  secretsContent?: string;
  passwordsContent?: string;
  tightenEngineDir: boolean;
  tightenAuthMode: boolean;
  tightenSecretsMode: boolean;
  tightenPasswordsMode: boolean;
}

/**
 * 原子替换前完整校验暂存区与本机目标：
 * - 校验目标与暂存区敏感路径无符号链接、无非普通文件
 * - 强制执行 credentialsExcluded 排除规则（覆盖暂存、prune 与 apply，未加密旧包缺标志按保守策略处理）
 * - 统一校验 auth.json 256 KiB 读写与格式化写入上限、secrets/settings JSON schema、ID 分区、凭据类别、绑定与准入
 * - 任何校验失败在改动本机任意文件前直接中止，确保原文件字节不变
 */
function prepareValidatedSettingsRestore(
  srcHome: string,
  destHome: string,
  options: { credentialsExcluded: boolean; env?: NodeJS.ProcessEnv },
): PreparedSettingsRestore {
  const env = options.env ?? process.env;

  // 1. 校验目标路径安全性（不写入任何字节）
  const destSysDir = join(destHome, "system");
  const destEngDir = join(destSysDir, "engine");
  const destAuthPath = join(destEngDir, "auth.json");
  const destModelsPath = join(destEngDir, "models.json");
  const destSecretsPath = join(destSysDir, "secrets.json");
  const destPasswordsPath = join(destSysDir, "passwords.json");
  const destSettingsPath = join(destSysDir, "settings.json");

  assertNotSymlink(destSysDir, "system 目录", { trustedBaseDir: destHome });
  if (existsSync(destSysDir) && !lstatSync(destSysDir).isDirectory()) {
    throw new Error("恢复校验失败：system 不是目录。");
  }
  assertNotSymlink(destEngDir, "引擎目录", { trustedBaseDir: destHome });
  if (existsSync(destEngDir) && !lstatSync(destEngDir).isDirectory()) {
    throw new Error("恢复校验失败：system/engine 不是目录。");
  }
  assertRegularFileOrMissing(destAuthPath, "引擎凭据文件（auth.json）", { trustedBaseDir: destHome });
  assertRegularFileOrMissing(destModelsPath, "引擎模型配置文件（models.json）", { trustedBaseDir: destHome });
  assertRegularFileOrMissing(destSecretsPath, "密钥文件（secrets.json）", { trustedBaseDir: destHome });
  assertRegularFileOrMissing(destPasswordsPath, "密码库文件（passwords.json）", { trustedBaseDir: destHome });
  assertRegularFileOrMissing(destSettingsPath, "设置文件（settings.json）", { trustedBaseDir: destHome });

  // 2. 校验暂存区路径与排除标志一致性
  scanStagedPathsForRestore(srcHome, {
    credentialsExcluded: options.credentialsExcluded,
    settingsSelected: true,
  });

  const stagedSettingsPath = join(srcHome, "system", "settings.json");
  const stagedAuthPath = join(srcHome, "system", "engine", "auth.json");
  const stagedSecretsPath = join(srcHome, "system", "secrets.json");
  const stagedPasswordsPath = join(srcHome, "system", "passwords.json");

  // 3. 校验 settings.json（暂存优先，其次本机）
  let effectiveProviders: ProviderSettings[] = [];
  let settingsContent: string | undefined;
  const settingsSourcePath = existsSync(stagedSettingsPath)
    ? stagedSettingsPath
    : (existsSync(destSettingsPath) ? destSettingsPath : undefined);
  const settingsTrustedBase = settingsSourcePath === stagedSettingsPath ? srcHome : destHome;
  if (settingsSourcePath) {
    const settingsRead = readRegularFileBounded(settingsSourcePath, MAX_SETTINGS_BYTES, {
      trustedBaseDir: settingsTrustedBase,
    });
    if (settingsRead.status === "error") {
      throw new Error(`恢复校验失败：${settingsRead.message}`);
    }
    if (settingsRead.status === "ok") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(settingsRead.content.replace(/^\uFEFF/, ""));
      } catch {
        throw new Error("恢复校验失败：system/settings.json 格式已损坏。");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("恢复校验失败：system/settings.json 格式无效。");
      }
      const doc = parsed as Record<string, unknown>;
      if (doc.settings !== undefined && (!doc.settings || typeof doc.settings !== "object" || Array.isArray(doc.settings))) {
        throw new Error("恢复校验失败：system/settings.json 的 settings 结构无效。");
      }
      const settingsObj = doc.settings as Record<string, unknown> | undefined;
      if (settingsObj && settingsObj.providers !== undefined) {
        if (!Array.isArray(settingsObj.providers)) {
          throw new Error("恢复校验失败：system/settings.json 的 providers 必须为数组。");
        }
        const validatedProviders: ProviderSettings[] = [];
        const seenIds = new Set<string>();
        for (const entry of settingsObj.providers) {
          const rawId = typeof (entry as { id?: unknown } | null)?.id === "string"
            ? String((entry as { id: string }).id).trim().toLowerCase()
            : "";
          if (!rawId) {
            throw new Error("恢复校验失败：system/settings.json 包含缺少标识的服务商条目。");
          }
          if (seenIds.has(rawId)) {
            throw new Error(`恢复校验失败：system/settings.json 包含重复服务商「${rawId}」。`);
          }
          seenIds.add(rawId);
          const checked = checkProvider(rawId, entry);
          if (isReservedProviderId(checked.id)) {
            throw new Error(`恢复校验失败：服务商「${checked.id}」与系统或插件保留标识冲突。`);
          }
          if (checked.kind === "builtin" && !RESTORE_BUILTIN_IDS.has(checked.id)) {
            throw new Error(`恢复校验失败：未知的内置服务商「${checked.id}」。`);
          }
          if (
            checked.kind === "custom" &&
            (RESTORE_BUILTIN_IDS.has(checked.id) || BLOCKED_SUBSCRIPTION_OAUTH_PROVIDERS.has(checked.id))
          ) {
            throw new Error(`恢复校验失败：自定义服务商「${checked.id}」与内置或禁用服务商标识冲突。`);
          }
          validatedProviders.push(checked);
        }
        effectiveProviders = validatedProviders;
        settingsObj.providers = validatedProviders;
      }
      if (settingsSourcePath === stagedSettingsPath) {
        // 未变更时保留原始校验通过的文本，避免无谓重排 JSON 格式
        const changed = Array.isArray(settingsObj?.providers) &&
          JSON.stringify(settingsObj.providers) !== JSON.stringify((JSON.parse(settingsRead.content.replace(/^\uFEFF/, "")) as { settings?: { providers?: unknown } })?.settings?.providers);
        const candidateSettings = changed ? `${JSON.stringify(doc, null, 2)}\n` : settingsRead.content;
        if (Buffer.byteLength(candidateSettings, "utf8") > MAX_SETTINGS_BYTES) {
          throw new Error(`恢复校验失败：system/settings.json 超过大小上限（${MAX_SETTINGS_BYTES} 字节）。`);
        }
        settingsContent = candidateSettings;
      }
    }
  }

  const providerById = new Map(effectiveProviders.map((p) => [p.id.toLowerCase(), p]));

  // 4. 校验并清洗 auth.json（与 pi.ts 共用 256 KiB 上限）
  const restoreAuth = !options.credentialsExcluded && existsSync(stagedAuthPath);
  let authContent: string | undefined;
  let tightenAuthMode = false;
  if (restoreAuth) {
    const authRead = readRegularFileBounded(stagedAuthPath, MAX_ENGINE_AUTH_BYTES, { trustedBaseDir: srcHome });
    if (authRead.status === "error") {
      throw new Error(`恢复校验失败：${authRead.message}`);
    }
    if (authRead.status === "ok") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(authRead.content.replace(/^\uFEFF/, ""));
      } catch {
        throw new Error("恢复校验失败：system/engine/auth.json 格式已损坏。");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("恢复校验失败：system/engine/auth.json 格式无效。");
      }
      const clean: Record<string, unknown> = {};
      for (const [providerId, entry] of Object.entries(parsed as Record<string, unknown>)) {
        const id = providerId.trim().toLowerCase();
        if (!id || isReservedProviderId(id) || !entry || typeof entry !== "object" || Array.isArray(entry)) {
          continue;
        }
        const record = entry as Record<string, unknown>;
        if (record.type === "oauth") {
          const configured = providerById.get(id);
          const kind: "builtin" | "custom" =
            configured?.kind ?? (RESTORE_BUILTIN_IDS.has(id) ? "builtin" : "custom");
          const decision = checkOAuthAdmission(id, { kind, env });
          if (!decision.allowed) continue;
          if (!isValidOAuthCredential(record, id)) continue;
          const canRefresh =
            kind === "builtin" &&
            RESTORE_BUILTIN_OAUTH_IDS.has(id) &&
            hasRequiredOAuthRefreshFields(id, record);
          clean[providerId] = normalizeOAuthCredentialForStorage(record as OAuthCredential, {
            kind,
            providerId: id,
            canRefresh,
          });
        } else if (record.type === "api_key") {
          if (
            OAUTH_ONLY_BUILTIN_PROVIDERS.has(id) ||
            typeof record.key !== "string" ||
            !record.key.trim() ||
            isCommandConfigString(record.key) ||
            isDisguisedSubscriptionOAuthToken(record.key)
          ) {
            continue;
          }
          clean[providerId] = entry;
        }
      }
      const serialized = `${JSON.stringify(clean, null, 2)}\n`;
      if (Buffer.byteLength(serialized, "utf8") > MAX_ENGINE_AUTH_BYTES) {
        throw new Error(`恢复校验失败：system/engine/auth.json 超过大小上限（${MAX_ENGINE_AUTH_BYTES} 字节）。`);
      }
      authContent = serialized;
      tightenAuthMode = true;
    }
  } else if (existsSync(destAuthPath)) {
    // 仅恢复设置时保留本机 auth.json，须同时校验未损坏、非符号链接且 JSON 结构合法
    const localAuthRead = readRegularFileBounded(destAuthPath, MAX_ENGINE_AUTH_BYTES, { trustedBaseDir: destHome });
    if (localAuthRead.status === "error") {
      throw new Error(`恢复校验失败：${localAuthRead.message}`);
    }
    if (localAuthRead.status === "ok" && localAuthRead.content.trim()) {
      let localAuthParsed: unknown;
      try {
        localAuthParsed = JSON.parse(localAuthRead.content.replace(/^\uFEFF/, ""));
      } catch {
        throw new Error("恢复校验失败：本机 system/engine/auth.json 格式已损坏。");
      }
      if (!localAuthParsed || typeof localAuthParsed !== "object" || Array.isArray(localAuthParsed)) {
        throw new Error("恢复校验失败：本机 system/engine/auth.json 格式无效。");
      }
    }
    tightenAuthMode = true;
  }

  // 5. 校验并清洗 secrets.json（有合法绑定者保留解码后的前导 ! 字面量；无绑定者按保守策略剥离命令型配置；绝不保留孤儿绑定）
  const restoreSecrets = !options.credentialsExcluded && existsSync(stagedSecretsPath);
  let secretsContent: string | undefined;
  let tightenSecretsMode = false;
  if (restoreSecrets) {
    const secretsRead = readRegularFileBounded(stagedSecretsPath, MAX_SECRETS_BYTES, { trustedBaseDir: srcHome });
    if (secretsRead.status === "error") {
      throw new Error(`恢复校验失败：${secretsRead.message}`);
    }
    if (secretsRead.status === "ok") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(secretsRead.content.replace(/^\uFEFF/, ""));
      } catch {
        throw new Error("恢复校验失败：system/secrets.json 格式已损坏。");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("恢复校验失败：system/secrets.json 格式无效。");
      }
      const rawObj = parsed as Record<string, unknown>;
      // 第一遍：仅收集完整匹配恢复后 providerById 的有效绑定（孤儿或不匹配绑定一律剥离）
      const validBindingsByPid = new Map<string, ProviderCredentialBinding>();
      for (const [k, v] of Object.entries(rawObj)) {
        if (!k.startsWith("provider-binding:") || typeof v !== "string") continue;
        const pid = k.slice("provider-binding:".length).trim().toLowerCase();
        if (isReservedProviderId(pid)) continue;
        const parsedBinding = parseCredentialBinding(v);
        if (!parsedBinding || parsedBinding.providerId !== pid) continue;
        const provider = providerById.get(pid);
        if (!provider || !bindingMatchesProvider(parsedBinding, provider)) continue;
        validBindingsByPid.set(pid, parsedBinding);
      }

      const clean: Record<string, string> = {};
      for (const [k, v] of Object.entries(rawObj)) {
        if (typeof v !== "string") continue;
        if (k.startsWith("provider:")) {
          const pid = k.slice("provider:".length).trim().toLowerCase();
          if (
            isReservedProviderId(pid) ||
            OAUTH_ONLY_BUILTIN_PROVIDERS.has(pid) ||
            isDisguisedSubscriptionOAuthToken(v)
          ) {
            continue;
          }
          // 仅对无有效绑定的历史/未验证条目按命令前缀拦截；已绑定的解码字面量（如 $!literal）完整保留
          if (!validBindingsByPid.has(pid) && isCommandConfigString(v)) {
            continue;
          }
          clean[k] = v;
          continue;
        }
        if (k.startsWith("provider-headers:")) {
          const pid = k.slice("provider-headers:".length).trim().toLowerCase();
          if (isReservedProviderId(pid)) continue;
          const isBound = validBindingsByPid.has(pid);
          try {
            const hdrs = JSON.parse(v) as unknown;
            if (hdrs && typeof hdrs === "object" && !Array.isArray(hdrs)) {
              const safeHdrs: Record<string, string> = {};
              for (const [hk, hv] of Object.entries(hdrs as Record<string, unknown>)) {
                if (
                  typeof hv === "string" &&
                  !isDisguisedSubscriptionOAuthToken(hv) &&
                  (isBound || !isCommandConfigString(hv))
                ) {
                  safeHdrs[hk] = hv;
                }
              }
              if (Object.keys(safeHdrs).length) clean[k] = JSON.stringify(safeHdrs);
            }
          } catch {
            // 丢弃损坏头记录
          }
          continue;
        }
        if (k.startsWith("provider-model-headers:")) {
          const pid = k.slice("provider-model-headers:".length).trim().toLowerCase();
          if (isReservedProviderId(pid)) continue;
          const isBound = validBindingsByPid.has(pid);
          try {
            const byModel = JSON.parse(v) as unknown;
            if (byModel && typeof byModel === "object" && !Array.isArray(byModel)) {
              const safeByModel: Record<string, Record<string, string>> = {};
              for (const [mid, mhdrs] of Object.entries(byModel as Record<string, unknown>)) {
                if (!mhdrs || typeof mhdrs !== "object" || Array.isArray(mhdrs)) continue;
                const safeHdrs: Record<string, string> = {};
                for (const [hk, hv] of Object.entries(mhdrs as Record<string, unknown>)) {
                  if (
                    typeof hv === "string" &&
                    !isDisguisedSubscriptionOAuthToken(hv) &&
                    (isBound || !isCommandConfigString(hv))
                  ) {
                    safeHdrs[hk] = hv;
                  }
                }
                if (Object.keys(safeHdrs).length) safeByModel[mid] = safeHdrs;
              }
              if (Object.keys(safeByModel).length) clean[k] = JSON.stringify(safeByModel);
            }
          } catch {
            // 丢弃损坏模型头记录
          }
          continue;
        }
        if (k.startsWith("provider-binding:")) {
          const pid = k.slice("provider-binding:".length).trim().toLowerCase();
          const valid = validBindingsByPid.get(pid);
          if (valid) clean[k] = JSON.stringify(valid);
          continue;
        }
        clean[k] = v;
      }
      // 标记为已迁移，阻止重启后对恢复进来的无绑定条目做旧版自动补签
      clean[LEGACY_BINDINGS_MIGRATED_KEY] = "1";
      const serialized = `${JSON.stringify(clean, null, 2)}\n`;
      if (Buffer.byteLength(serialized, "utf8") > MAX_SECRETS_BYTES) {
        throw new Error(`恢复校验失败：system/secrets.json 超过大小上限（${MAX_SECRETS_BYTES} 字节）。`);
      }
      secretsContent = serialized;
      tightenSecretsMode = true;
    }
  } else if (existsSync(destSecretsPath)) {
    const localSecretsRead = readRegularFileBounded(destSecretsPath, MAX_SECRETS_BYTES, { trustedBaseDir: destHome });
    if (localSecretsRead.status === "error") {
      throw new Error(`恢复校验失败：${localSecretsRead.message}`);
    }
    // 仅恢复设置时保留本机 secrets.json，但移除所有不在恢复后配置中或与目标/协议不符的旧绑定（含 providerById 为空时）
    if (localSecretsRead.status === "ok" && localSecretsRead.content.trim()) {
      let localParsedRaw: unknown;
      try {
        localParsedRaw = JSON.parse(localSecretsRead.content.replace(/^\uFEFF/, ""));
      } catch {
        throw new Error("恢复校验失败：本机 system/secrets.json 格式已损坏。");
      }
      if (!localParsedRaw || typeof localParsedRaw !== "object" || Array.isArray(localParsedRaw)) {
        throw new Error("恢复校验失败：本机 system/secrets.json 格式无效。");
      }
      const localParsed = localParsedRaw as Record<string, unknown>;
      let changed = false;
      for (const [k, v] of Object.entries(localParsed)) {
        if (!k.startsWith("provider-binding:")) continue;
        const pid = k.slice("provider-binding:".length).trim().toLowerCase();
        const restoredProvider = providerById.get(pid);
        const parsedBinding = typeof v === "string" ? parseCredentialBinding(v) : undefined;
        if (!restoredProvider || !bindingMatchesProvider(parsedBinding, restoredProvider)) {
          delete localParsed[k];
          changed = true;
        }
      }
      if (localParsed[LEGACY_BINDINGS_MIGRATED_KEY] !== "1") {
        localParsed[LEGACY_BINDINGS_MIGRATED_KEY] = "1";
        changed = true;
      }
      if (changed) {
        const serialized = `${JSON.stringify(localParsed, null, 2)}\n`;
        if (Buffer.byteLength(serialized, "utf8") > MAX_SECRETS_BYTES) {
          throw new Error(`恢复校验失败：本机 system/secrets.json 更新后超过大小上限（${MAX_SECRETS_BYTES} 字节）。`);
        }
        secretsContent = serialized;
      }
    }
    tightenSecretsMode = true;
  }

  // 6. 校验密码库文件（system/passwords.json）：未加密排除凭据时不覆盖本机；加密恢复时校验大小与 JSON 结构
  let passwordsContent: string | undefined;
  let tightenPasswordsMode = false;
  const restorePasswords = !options.credentialsExcluded && existsSync(stagedPasswordsPath);
  if (restorePasswords) {
    const passwordsRead = readRegularFileBounded(stagedPasswordsPath, MAX_PASSWORDS_BYTES, {
      trustedBaseDir: srcHome,
    });
    if (passwordsRead.status === "error") {
      throw new Error(`恢复校验失败：${passwordsRead.message}`);
    }
    if (passwordsRead.status === "ok") {
      try {
        parsePasswordsDocument(passwordsRead.content);
      } catch (error) {
        throw new Error(`恢复校验失败：system/passwords.json ${error instanceof Error ? error.message : "格式无效"}。`);
      }
      passwordsContent = passwordsRead.content;
      tightenPasswordsMode = true;
    }
  } else if (existsSync(destPasswordsPath)) {
    tightenPasswordsMode = true;
  }

  return {
    ...(settingsContent !== undefined ? { settingsContent } : {}),
    ...(authContent !== undefined ? { authContent } : {}),
    ...(secretsContent !== undefined ? { secretsContent } : {}),
    ...(passwordsContent !== undefined ? { passwordsContent } : {}),
    tightenEngineDir: restoreAuth || existsSync(destEngDir),
    tightenAuthMode,
    tightenSecretsMode,
    tightenPasswordsMode,
  };
}

interface PendingRestorePlan extends BackupPendingRestore {
  includeAssistantWork?: boolean;
  includeJobWork?: boolean;
  /** 实际解密路径是否为加密包（用于保守处理未加密旧包缺 credentialsExcluded 标志的情况） */
  encrypted?: boolean;
  credentialsExcluded?: boolean;
  apps: BackupAppManifestEntry[];
  allApps?: BackupAppManifestEntry[];
  deliverables?: BackupDeliverableEntry[];
}

export class NewerBackupVersionError extends Error {
  readonly code = "NEWER_VERSION";
  constructor(
    readonly backupVersion: string,
    readonly currentVersion: string,
  ) {
    super(`这份备份来自更新的版本（备份版本 ${backupVersion}，当前版本 ${currentVersion}），确认后才能继续恢复。`);
  }
}

interface HobLockPayload {
  pid?: number;
  port?: number;
  startedAt?: string;
  /** 写这份的版本还拿着系统的锁，在不在运行看那把锁；没有这一项的是老版本，只能看进程号 */
  held?: boolean;
}

export interface HobLockHandle {
  updatePort: (port: number) => void;
  release: () => void;
}

export function hobLockPath(home: string): string {
  return join(systemDir(home), "hob.lock");
}

function readHobLock(home: string): HobLockPayload | undefined {
  const path = hobLockPath(home);
  if (!existsSync(path)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return raw && typeof raw === "object" ? (raw as HobLockPayload) : undefined;
  } catch {
    return undefined;
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function formatHobRunningStartupError(home: string, running: { pid?: number; port?: number }): string {
  const pidPart = typeof running.pid === "number" ? `，PID ${running.pid}` : "";
  const portPart = typeof running.port === "number" && running.port > 0 ? `，端口 ${running.port}` : "";
  return `Hob 已在运行（数据目录 ${home}${pidPart}${portPart}）。请先停止现有进程，或通过 HOB_HOME 指定其他数据目录。`;
}

const LOCK_BUSY = 5;
/** 拿着的锁要一直有人引用，被回收就松开了 */
const heldLocks = new Set<DatabaseSync>();

/**
 * 系统替进程拿着的锁（SQLite 的文件锁）：进程一没就松开，断电、被强杀也一样。
 * 只看进程号不行：容器被强杀以后重开，新的 Hob 往往还是同一个号，会以为已经有一个在运行，再也起不来。
 * 别的进程正拿着就返回 undefined。
 */
function takeLock(home: string): DatabaseSync | undefined {
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(`${hobLockPath(home)}.db`);
  try {
    // 查一下有没有在运行也要拿一瞬间，正好撞上就等一等
    db.exec("PRAGMA busy_timeout = 300; BEGIN EXCLUSIVE");
    return db;
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === LOCK_BUSY) return undefined;
    throw error;
  }
}

/** 抢占数据目录：同一份数据只许一个 Hob 在用。hob.lock 写着是谁、在哪个端口，给别的命令看。 */
export function claimHobLock(home: string, port: number): HobLockHandle {
  const path = hobLockPath(home);
  mkdirSync(dirname(path), { recursive: true });
  const db = takeLock(home);
  if (!db || oldVersionRunning(home)) {
    db?.close();
    throw new Error(formatHobRunningStartupError(home, readHobLock(home) ?? {}));
  }
  heldLocks.add(db);
  const startedAt = new Date().toISOString();
  const write = (currentPort: number) =>
    writeFileSync(path, `${JSON.stringify({ pid: process.pid, port: currentPort, startedAt, held: true })}\n`, { mode: 0o600 });
  write(port);

  return {
    updatePort: (actualPort) => { if (heldLocks.has(db)) write(actualPort); },
    release: () => {
      if (!heldLocks.delete(db)) return;
      rmSync(path, { force: true });
      db.close();
    },
  };
}

/** 老版本的 Hob 只写 hob.lock，不拿系统的锁。和自己同一个进程号的，一定是以前留下的。 */
function oldVersionRunning(home: string): boolean {
  const raw = readHobLock(home);
  return !!raw && !raw.held && typeof raw.pid === "number" && raw.pid !== process.pid && isPidAlive(raw.pid);
}

export function checkHobRunning(home: string): { running: boolean; pid?: number; port?: number; reason?: string } {
  if (!oldVersionRunning(home)) {
    if (!existsSync(`${hobLockPath(home)}.db`)) return { running: false };
    const db = takeLock(home);
    db?.close();
    if (db) return { running: false };
  }
  const raw = readHobLock(home);
  const pid = raw?.pid;
  const port = typeof raw?.port === "number" && raw.port > 0 ? raw.port : undefined;
  return {
    running: true,
    ...(pid ? { pid } : {}),
    ...(port ? { port } : {}),
    reason: `Hob 正在运行（数据目录 ${home}${pid ? `，PID ${pid}` : ""}${port ? `，端口 ${port}` : ""}）。请先停止 Hob 再执行恢复。`,
  };
}

function copyTree(src: string, dest: string): void {
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(src, dest, { recursive: true, verbatimSymlinks: true, force: true });
}

function moveOrCopyAside(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  try {
    renameSync(from, to);
  } catch {
    cpSync(from, to, { recursive: true, verbatimSymlinks: true, force: true });
    rmSync(from, { recursive: true, force: true });
  }
}

function makeArchiveFilter(selected: Set<BackupCategory>): (archivePath: string) => boolean {
  return (archivePath: string) => {
    if (archivePath === "manifest.json") return true;
    if (archivePath.startsWith("apps/")) return selected.has("apps");
    if (archivePath.startsWith("home/")) {
      const rel = archivePath.slice("home/".length);
      if (isTransientBackupTempPath(rel)) {
        throw new Error(`恢复包在敏感目录下包含非法临时残留路径 ${rel}，已拒绝恢复。`);
      }
      if (isDerivedEngineModelsPath(rel)) return false;
      const cat = categoryForHomePath(rel);
      return cat !== undefined && selected.has(cat);
    }
    return false;
  };
}

export async function inspectArchiveForRestore(
  archivePath: string,
  password: string | undefined,
  currentVersion = readCurrentVersion(),
): Promise<{ manifest: BackupManifest; currentVersion: string; newerVersion: boolean }> {
  const manifest = await inspectBackupArchive(archivePath, password);
  return {
    manifest,
    currentVersion,
    newerVersion: isNewerVersion(manifest.hobVersion, currentVersion),
  };
}

export async function inspectStreamForRestore(
  stream: Readable,
  encrypted: boolean | undefined,
  password: string | undefined,
  currentVersion = readCurrentVersion(),
): Promise<{ manifest: BackupManifest; currentVersion: string; newerVersion: boolean }> {
  const manifest = await inspectBackupStream(stream, encrypted, password);
  return {
    manifest,
    currentVersion,
    newerVersion: isNewerVersion(manifest.hobVersion, currentVersion),
  };
}

export interface StageRestoreOptions {
  home: string;
  archivePath?: string;
  archiveStream?: Readable;
  encrypted?: boolean;
  archiveName: string;
  password?: string;
  categories: BackupCategory[];
  confirmNewerVersion?: boolean;
  currentVersion?: string;
}

/**
 * 流式把选中的类别直接解包到 HOB_HOME/.restore-pending/data 并写好 plan.json 与说明文件，
 * 不在 os.tmpdir() 落地整份副本。
 */
export async function stageRestoreFromArchive(options: StageRestoreOptions): Promise<BackupPendingRestore> {
  const currentVersion = options.currentVersion ?? readCurrentVersion();
  const validCategories = options.categories.filter((c): c is BackupCategory =>
    BACKUP_CATEGORIES.includes(c),
  );
  if (!validCategories.length) {
    throw new Error("请至少选择一项要恢复的数据类别。");
  }
  const selected = new Set(validCategories);
  const stagePending = join(options.home, `.restore-pending-stage-${process.pid}-${Date.now()}`);
  const dataDir = join(stagePending, "data");

  try {
    mkdirSync(dataDir, { recursive: true });
    const filter = makeArchiveFilter(selected);
    let manifest: BackupManifest;
    let actualEncrypted: boolean;
    if (options.archiveStream) {
      // 严禁按文件名后缀推断加密模式：始终基于流首块魔数（HOBBAK01）探测真实加密头
      const extracted = await extractBackupStreamWithMeta(
        options.archiveStream,
        options.encrypted,
        dataDir,
        options.password,
        filter,
      );
      manifest = extracted.manifest;
      actualEncrypted = extracted.encrypted;
    } else if (options.archivePath) {
      // 文件恢复统一依据真实加密头判断，不以 .enc 后缀作为独立判据
      const headerEncrypted = isEncryptedBackupHeader(options.archivePath);
      if (options.encrypted === true && !headerEncrypted) {
        throw new Error("备份文件格式无效：不是 Hob 加密备份。");
      }
      if (options.encrypted === false && headerEncrypted) {
        throw new Error("该备份已加密，请提供备份口令。");
      }
      actualEncrypted = headerEncrypted;
      manifest = await extractBackupStream(
        createReadStream(options.archivePath),
        actualEncrypted,
        dataDir,
        options.password,
        filter,
      );
    } else {
      throw new Error("未指定备份来源。");
    }

    if (isNewerVersion(manifest.hobVersion, currentVersion) && !options.confirmNewerVersion) {
      throw new NewerBackupVersionError(manifest.hobVersion, currentVersion);
    }

    // 删掉 staging data 里的 manifest.json，使 data/ 里只保留 home/ 与 apps/
    rmSync(join(dataDir, "manifest.json"), { force: true });

    // 依据实际解密路径与 manifest 标志统一判定凭据排除：未加密旧包即便缺标志也按保守策略排除
    const effectiveCredentialsExcluded = Boolean(manifest.credentialsExcluded) || !actualEncrypted;
    scanStagedPathsForRestore(join(dataDir, "home"), {
      credentialsExcluded: effectiveCredentialsExcluded,
      settingsSelected: selected.has("settings"),
    });

    // 备份可能是另一台机器做的：在它数据目录里的应用，恢复到现在的数据目录里
    const apps = (manifest.apps ?? []).map((app) => {
      const own = app.dir.indexOf(`/assistants/${app.assistantId}/`);
      return own < 0 ? app : { ...app, dir: join(options.home, app.dir.slice(own)) };
    });
    const stagedAt = new Date().toISOString();
    const plan: PendingRestorePlan = {
      archiveName: options.archiveName,
      createdAt: manifest.createdAt,
      stagedAt,
      hobVersion: manifest.hobVersion,
      categories: validCategories,
      includeAssistantWork: Boolean(manifest.includeAssistantWork),
      ...(manifest.includeJobWork ? { includeJobWork: true } : {}),
      encrypted: actualEncrypted,
      ...(effectiveCredentialsExcluded ? { credentialsExcluded: true } : {}),
      apps: validCategories.includes("apps") ? apps : [],
      allApps: apps,
      ...(manifest.deliverables ? { deliverables: manifest.deliverables } : {}),
    };
    writeFileSync(join(stagePending, "plan.json"), `${JSON.stringify(plan, null, 2)}\n`);
    writeFileSync(
      join(stagePending, "README.txt"),
      [
        "Hob 待恢复内容说明",
        `来源备份：${plan.archiveName}`,
        `备份时间：${plan.createdAt}`,
        `暂存时间：${plan.stagedAt}`,
        `备份版本：${plan.hobVersion}`,
        `恢复类别：${plan.categories.join(", ")}`,
        "",
        "Hob 下次启动时会自动套用此目录中的内容并在完成后删除 .restore-pending。",
        "如需取消恢复，请在启动前删除此目录，或在界面点击「取消待恢复」。",
        "",
      ].join("\n"),
    );

    const pendingDir = join(options.home, ".restore-pending");
    rmSync(pendingDir, { recursive: true, force: true });
    mkdirSync(options.home, { recursive: true });
    renameSync(stagePending, pendingDir);

    return {
      archiveName: plan.archiveName,
      createdAt: plan.createdAt,
      stagedAt: plan.stagedAt,
      hobVersion: plan.hobVersion,
      categories: plan.categories,
    };
  } catch (error) {
    rmSync(stagePending, { recursive: true, force: true });
    throw error;
  }
}

export function cancelPendingRestore(home: string): boolean {
  const pendingDir = join(home, ".restore-pending");
  if (!existsSync(pendingDir)) return false;
  rmSync(pendingDir, { recursive: true, force: true });
  return true;
}

function syncHomeWithScope(
  srcHome: string,
  destHome: string,
  plan: PendingRestorePlan,
  selected: Set<BackupCategory>,
  credentialsExcluded: boolean,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const includeAssistantWork = Boolean(plan.includeAssistantWork);
  const customUserToolsDir = tryUserToolsHomeExcludeDir(destHome, env);
  const excludeRealDirs = customUserToolsDir ? [tryRealpath(customUserToolsDir)] : undefined;
  const deliverableSet = new Set(
    (plan.deliverables ?? []).map((d) => d.archivePath.replace(/^home\//, "")),
  );

  // registered app directories are always handled exclusively by the "apps" step (never pruned/overwritten in syncHomeWithScope)
  const protectedAppRealDirs: string[] = [];
  {
    const seen = new Set<string>();
    for (const app of [...(plan.allApps ?? []), ...discoverApps(destHome)]) {
      const real = tryRealpath(app.dir);
      if (!seen.has(real)) {
        seen.add(real);
        protectedAppRealDirs.push(real);
      }
    }
  }

  const isProtectedAppPath = (fullPath: string): boolean => {
    if (!protectedAppRealDirs.length) return false;
    const real = tryRealpath(fullPath);
    return protectedAppRealDirs.some((appReal) => isInside(appReal, real));
  };

  const hasDeliverableDescendant = (relDir: string): boolean => {
    const prefix = `${relDir}/`;
    for (const rel of deliverableSet) {
      if (rel.startsWith(prefix)) return true;
    }
    return false;
  };

  const isSelected = (relPosix: string): boolean => {
    const cat = categoryForHomePath(relPosix);
    return cat !== undefined && selected.has(cat);
  };

  const isCoveredForRestore = (relPosix: string, fullPath: string): boolean => {
    if (deliverableSet.has(relPosix)) return true;
    if (isExcludedHomePath(relPosix, {
      includeAssistantWork,
      includeJobWork: Boolean(plan.includeJobWork),
      ...(excludeRealDirs ? { excludeRealDirs, realPath: tryRealpath(fullPath) } : {}),
    })) return false;
    if (isProtectedAppPath(fullPath)) return false;
    return true;
  };

  // Pass 1：清理 destHome 里「属于本备份覆盖范围且属于本次恢复类别，但在 srcHome 中已不存在」的文件
  // 任何被排除的路径（cache、backup-*、任务 work/、未备份的助手 work/、node_modules/.venv/__pycache__、未选中的应用目录）一律不删不动
  const pruneDir = (destDir: string, relDir: string): void => {
    if (!existsSync(destDir)) return;
    for (const dirent of readdirSync(destDir, { withFileTypes: true })) {
      const relPosix = relDir ? `${relDir}/${dirent.name}` : dirent.name;
      const destPath = join(destDir, dirent.name);
      const srcPath = join(srcHome, relPosix);

      if (isJobWorkSubpath(relPosix)) {
        if (dirent.isDirectory() && hasDeliverableDescendant(relPosix)) {
          pruneDir(destPath, relPosix);
        } else if (!dirent.isDirectory() && deliverableSet.has(relPosix) && isSelected(relPosix) && !existsSync(srcPath)) {
          rmSync(destPath, { force: true });
        }
        continue;
      }

      if (!isCoveredForRestore(relPosix, destPath)) continue;

      if (dirent.isDirectory()) {
        pruneDir(destPath, relPosix);
        if (isSelected(relPosix) && !existsSync(srcPath)) {
          try {
            if (readdirSync(destPath).length === 0) {
              rmSync(destPath, { recursive: true, force: true });
            }
          } catch { /* ignore */ }
        }
      } else {
        // 敏感目录下的原子写/恢复临时残留路径不参与 prune 删除判定，避免受恶意或中断残留影响
        if (isTransientBackupTempPath(relPosix)) {
          continue;
        }
        if (credentialsExcluded && isUnencryptedExcludedCredentialPath(relPosix)) {
          continue;
        }
        // 派生引擎 models.json 在恢复 settings 时一律移除，启动前由已验证设置重建
        if (selected.has("settings") && isDerivedEngineModelsPath(relPosix)) {
          rmSync(destPath, { force: true });
          continue;
        }
        if (isSelected(relPosix) && !existsSync(srcPath)) {
          rmSync(destPath, { force: true });
        }
      }
    }
  };

  pruneDir(destHome, "");

  // Pass 2：把 srcHome 里属于选中类别且在覆盖范围内的条目写入 destHome。
  // 任务的工作目录：备份时勾了就都放回去；这台上已有、包里没有的不删（见 Pass 1）
  const applyDir = (srcDir: string, relDir: string): void => {
    if (!existsSync(srcDir)) return;
    for (const dirent of readdirSync(srcDir, { withFileTypes: true })) {
      const relPosix = relDir ? `${relDir}/${dirent.name}` : dirent.name;
      const srcPath = join(srcDir, dirent.name);
      const destPath = join(destHome, relPosix);

      if (isTransientBackupTempPath(relPosix)) {
        throw new Error(`恢复包在敏感目录下包含非法临时残留路径 ${relPosix}，已拒绝恢复。`);
      }

      if (SENSITIVE_RESTORE_DIRS.has(relPosix) || SENSITIVE_RESTORE_FILES.has(relPosix)) {
        if (dirent.isSymbolicLink()) {
          throw new Error(`恢复包中敏感路径 ${relPosix} 是符号链接，已拒绝恢复。`);
        }
        assertNotSymlink(destPath, relPosix);
      }

      if (dirent.isDirectory()) {
        if (isJobWorkSubpath(relPosix)) {
          if (plan.includeJobWork || hasDeliverableDescendant(relPosix)) {
            mkdirSync(destPath, { recursive: true });
            applyDir(srcPath, relPosix);
          }
          continue;
        }
        if (!isCoveredForRestore(relPosix, destPath)) continue;
        // 若这个目录存在选中类别或作为多类别容器（assistants / groups / archive），继续递归
        mkdirSync(destPath, { recursive: true, ...(relPosix === "system/engine" ? { mode: 0o700 } : {}) });
        applyDir(srcPath, relPosix);
      } else {
        if (!isSelected(relPosix)) continue;
        if (!isCoveredForRestore(relPosix, destPath)) continue;
        // 排除标志同样覆盖 apply 阶段：绝不让未加密/排除包覆盖本机凭据
        if (credentialsExcluded && isUnencryptedExcludedCredentialPath(relPosix)) {
          continue;
        }
        // 派生引擎 models.json 绝不从恢复包拷入，防止外部未校验模板/头/Radius 配置进入 SDK
        if (isDerivedEngineModelsPath(relPosix)) {
          continue;
        }
        // settings.json / secrets.json / auth.json 由预校验后的原子写入统一落盘
        if (selected.has("settings") && SENSITIVE_RESTORE_FILES.has(relPosix)) {
          continue;
        }
        mkdirSync(dirname(destPath), { recursive: true });
        rmSync(destPath, { force: true });
        // cpSync 单独复制一个链接时会去看它指到的东西：指到目录或者已经失效的，直接报错
        if (dirent.isSymbolicLink()) symlinkSync(readlinkSync(srcPath), destPath);
        else cpSync(srcPath, destPath, { force: true });
      }
    }
  };

  applyDir(srcHome, "");
}

export interface ApplyPendingRestoreOptions {
  /** 测试用：在应用某个类别之前注入故障，以验证中途失败保留 .restore-pending 且拒绝启动。 */
  beforeCategory?: (category: BackupCategory) => void;
  env?: NodeJS.ProcessEnv;
}

/**
 * Hob 启动最开始时调用：若存在 HOB_HOME/.restore-pending，按类别与备份覆盖范围替换对应文件与目录，
 * 成功后删除 .restore-pending 并写系统日志记录；中途失败保留 .restore-pending 并抛错阻止启动。
 */
export function applyPendingRestore(
  home: string,
  options: ApplyPendingRestoreOptions = {},
): BackupLastRestore | undefined {
  const pendingDir = join(home, ".restore-pending");
  if (!existsSync(pendingDir)) return undefined;

  const planPath = pendingRestorePlanPath(home);
  let plan: PendingRestorePlan;
  try {
    if (!existsSync(planPath)) {
      throw new Error(`找不到待恢复计划文件：${planPath}`);
    }
    const raw = JSON.parse(readFileSync(planPath, "utf8")) as Partial<PendingRestorePlan>;
    if (typeof raw.archiveName !== "string" || !Array.isArray(raw.categories) || raw.categories.length === 0) {
      throw new Error("待恢复计划文件（plan.json）内容无效。");
    }
    plan = raw as PendingRestorePlan;
  } catch (error) {
    const msg = `恢复失败，已中止启动（待恢复目录保留在 ${pendingDir}）：${error instanceof Error ? error.message : String(error)}`;
    console.error(msg);
    throw new Error(msg, { cause: error });
  }

  const dataRoot = join(pendingDir, "data");
  const srcHome = join(dataRoot, "home");
  const selected = new Set<BackupCategory>(plan.categories);
  const displacedAppDirs: Array<{ from: string; to: string }> = [];
  // 恢复按文件做：先把数据库写成原来的文件，换完再清空数据库，启动时那一次导入把换好的文件搬回去。
  // 清空之前数据库一直是全的：中途失败就删掉写出来的这些，等于没动过
  const db = existingDb(home);

  try {
    if (db) exportJsonFiles(db, home);
    for (const cat of plan.categories) {
      if (cat !== "apps") options.beforeCategory?.(cat);
    }

    // 缺失可信加密标记时一律按保守排除处理，不以文件名 .enc 后缀推断加密状态
    const effectiveCredentialsExcluded =
      Boolean(plan.credentialsExcluded) ||
      plan.encrypted !== true;

    // Phase A：所有敏感文件类型、临时残留拒收、排除规则、256 KiB 上限、schema、分区、绑定与准入均在原子替换前完成校验
    const preparedSettings = selected.has("settings")
      ? prepareValidatedSettingsRestore(srcHome, home, {
          credentialsExcluded: effectiveCredentialsExcluded,
          env: options.env,
        })
      : (scanStagedPathsForRestore(srcHome, {
          credentialsExcluded: effectiveCredentialsExcluded,
          settingsSelected: false,
        }),
        undefined);

    // Phase B：预校验全通过后再执行替换与原子写盘
    syncHomeWithScope(srcHome, home, plan, selected, effectiveCredentialsExcluded, options.env);

    if (preparedSettings) {
      const sysDir = join(home, "system");
      const engDir = join(sysDir, "engine");
      if (preparedSettings.settingsContent !== undefined) {
        writePrivateFileAtomic(join(sysDir, "settings.json"), preparedSettings.settingsContent, {
          label: "设置文件（settings.json）",
          maxBytes: MAX_SETTINGS_BYTES,
          mode: 0o600,
          trustedBaseDir: home,
        });
      }
      if (preparedSettings.secretsContent !== undefined) {
        writePrivateFileAtomic(join(sysDir, "secrets.json"), preparedSettings.secretsContent, {
          label: "密钥文件（secrets.json）",
          maxBytes: MAX_SECRETS_BYTES,
          mode: 0o600,
          trustedBaseDir: home,
        });
      } else if (preparedSettings.tightenSecretsMode && existsSync(join(sysDir, "secrets.json"))) {
        try {
          chmodSync(join(sysDir, "secrets.json"), 0o600);
        } catch (err) {
          if (!isUnsupportedPosixPermError(err)) throw err;
        }
      }
      if (preparedSettings.passwordsContent !== undefined) {
        writePrivateFileAtomic(join(sysDir, "passwords.json"), preparedSettings.passwordsContent, {
          label: "密码库文件（passwords.json）",
          maxBytes: MAX_PASSWORDS_BYTES,
          mode: 0o600,
          trustedBaseDir: home,
        });
      } else if (preparedSettings.tightenPasswordsMode && existsSync(join(sysDir, "passwords.json"))) {
        try {
          chmodSync(join(sysDir, "passwords.json"), 0o600);
        } catch (err) {
          if (!isUnsupportedPosixPermError(err)) throw err;
        }
      }
      if (preparedSettings.authContent !== undefined) {
        writePrivateFileAtomic(join(engDir, "auth.json"), preparedSettings.authContent, {
          label: "引擎凭据文件（auth.json）",
          maxBytes: MAX_ENGINE_AUTH_BYTES,
          mode: 0o600,
          dirMode: 0o700,
          trustedBaseDir: home,
        });
      } else if (preparedSettings.tightenAuthMode && existsSync(join(engDir, "auth.json"))) {
        try {
          chmodSync(join(engDir, "auth.json"), 0o600);
        } catch (err) {
          if (!isUnsupportedPosixPermError(err)) throw err;
        }
      }
      if (preparedSettings.tightenEngineDir && existsSync(engDir)) {
        try {
          chmodSync(engDir, 0o700);
        } catch (err) {
          if (!isUnsupportedPosixPermError(err)) throw err;
        }
      }
      // 确保不残留外部带入的派生 system/engine/models.json
      const derivedModels = join(engDir, "models.json");
      if (existsSync(derivedModels)) {
        rmSync(derivedModels, { force: true });
      }
    }

    if (selected.has("apps")) {
      options.beforeCategory?.("apps");
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      for (const app of plan.apps ?? []) {
        const srcApp = join(dataRoot, app.archivePrefix);
        if (!existsSync(srcApp)) continue;
        if (existsSync(app.dir)) {
          const movedTo = `${app.dir}.before-restore-${stamp}`;
          moveOrCopyAside(app.dir, movedTo);
          displacedAppDirs.push({ from: app.dir, to: movedTo });
        }
        copyTree(srcApp, app.dir);
      }
    }

    const record: BackupLastRestore = {
      archiveName: plan.archiveName,
      restoredAt: new Date().toISOString(),
      hobVersion: plan.hobVersion,
      categories: plan.categories,
      ...(displacedAppDirs.length ? { displacedAppDirs } : {}),
    };
    const recordPath = lastRestoreRecordPath(home);
    mkdirSync(dirname(recordPath), { recursive: true });
    writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`);

    forgetHome(home);
    db?.clear();
    rmSync(pendingDir, { recursive: true, force: true });
    console.log(`已从备份 ${record.archiveName} 恢复类别：${record.categories.join(", ")}`);
    return record;
  } catch (error) {
    if (db?.paths().length) for (const path of dataFilesOnDisk(home)) rmSync(join(home, path), { force: true });
    const msg = `恢复过程出错，已中止启动（待恢复目录保留在 ${pendingDir} 供排查）：${error instanceof Error ? error.message : String(error)}`;
    console.error(msg);
    throw new Error(msg, { cause: error });
  }
}

export { createReadStream };
