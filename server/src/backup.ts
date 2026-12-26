import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Cron } from "croner";
import {
  BACKUP_CATEGORIES,
  DEFAULT_BACKUP_SETTINGS,
  isRecentFailureActive,
  missingBackupFields,
  normalizeBackupSettings,
  type BackupMissingField,
} from "../../shared/backup.ts";
import { t } from "../../shared/i18n.ts";
import type {
  BackupArchiveInfo,
  BackupCategory,
  BackupInspectResult,
  BackupLastRestore,
  BackupPendingRestore,
  BackupRestoreBody,
  BackupSaveBody,
  BackupSettings,
  BackupStatus,
  BackupTestResult,
  BackupView,
} from "../../shared/types.ts";
import { calculateAssistantWorkBytes, createBackupStream } from "./backup-archive.ts";
import {
  cancelPendingRestore,
  inspectStreamForRestore,
  stageRestoreFromArchive,
} from "./backup-restore.ts";
import { planBackupRetention, planPreRestoreRetention } from "./backup-retention.ts";
import {
  createBackupTargetFromSettings,
  validateLocalBackupPath,
  type BackupTarget,
} from "./backup-targets.ts";
import { systemDir } from "./config.ts";
import { userDb } from "./db.ts";
import type { HobRuntime } from "./runtime.ts";
import { readSecrets, writeSecret } from "./secrets.ts";
import { readCurrentVersion } from "./update-check.ts";
import { userToolsHomeExcludeDir } from "./user-tools.ts";

export const BACKUP_PASSWORD_SECRET = "backup:password";
export const BACKUP_SSH_PASSWORD_SECRET = "backup:sshPassword";
export const BACKUP_SSH_KEY_SECRET = "backup:sshKey";
export const BACKUP_S3_ACCESS_KEY_SECRET = "backup:s3AccessKey";
export const BACKUP_S3_SECRET_KEY_SECRET = "backup:s3SecretKey";
export const BACKUP_WEBDAV_PASSWORD_SECRET = "backup:webdavPassword";

const STATE_FILE = "system/backup-state.json";

interface PersistedBackupState {
  lastSuccessAt?: string;
  lastSuccessSize?: number;
  lastSuccessName?: string;
  lastErrorAt?: string;
  lastError?: string;
  lastConfigChangedAt?: string;
  lastEnabledAt?: string;
  archiveCount?: number;
  lastNotifiedFailure?: { reason: string; date: string; at: string };
  hadNotifiedFailure?: boolean;
}

export interface BackupRunResult {
  ok: boolean;
  busy?: boolean;
  archiveName?: string;
  size?: number;
  deleted?: string[];
  error?: string;
}

function localDateKey(timezone: string, date: Date): string {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

export function backupCronExpression(time: string): string {
  const [hourStr = "04", minStr = "00"] = time.split(":");
  const hour = Number.parseInt(hourStr, 10);
  const minute = Number.parseInt(minStr, 10);
  return `${Number.isFinite(minute) ? minute : 0} ${Number.isFinite(hour) ? hour : 4} * * *`;
}

export function pendingRestorePlanPath(home: string): string {
  return join(home, ".restore-pending", "plan.json");
}

export function lastRestoreRecordPath(home: string): string {
  return join(systemDir(home), "last-restore.json");
}

export function readPendingRestore(home: string): BackupPendingRestore | undefined {
  const file = pendingRestorePlanPath(home);
  if (!existsSync(file)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<BackupPendingRestore>;
    if (typeof raw.archiveName === "string" && Array.isArray(raw.categories)) {
      return raw as BackupPendingRestore;
    }
  } catch {
    // 损坏时忽略，由启动或恢复逻辑处理
  }
  return undefined;
}

export function readLastRestore(home: string): BackupLastRestore | undefined {
  const file = lastRestoreRecordPath(home);
  if (!existsSync(file)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<BackupLastRestore>;
    if (typeof raw.archiveName === "string" && Array.isArray(raw.categories)) {
      return raw as BackupLastRestore;
    }
  } catch {
    // 忽略损坏记录
  }
  return undefined;
}

function missingFieldLabel(field: BackupMissingField): string {
  switch (field) {
    case "password": return "备份口令";
    case "localPath": return "本地目录";
    case "sftpHost": return "SSH 主机";
    case "sftpUser": return "SSH 用户名";
    case "sftpRemoteDir": return "远端目录";
    case "sftpKey": return "SSH 私钥";
    case "sftpPassword": return "SSH 密码";
    case "s3Endpoint": return "S3 Endpoint";
    case "s3Bucket": return "S3 Bucket";
    case "s3AccessKey": return "S3 Access Key";
    case "s3SecretKey": return "S3 Secret Key";
    case "webdavUrl": return "WebDAV 地址";
  }
}

export class BackupService {
  private cron?: Cron;
  running = false;

  constructor(
    private readonly runtime: HobRuntime,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private get home(): string {
    return this.runtime.home;
  }

  private get timezone(): string {
    return this.runtime.settings.settings.general.timezone;
  }

  private loadState(): PersistedBackupState {
    const raw = userDb(this.home).read<PersistedBackupState | null>(STATE_FILE, null);
    return raw && typeof raw === "object" ? raw : {};
  }

  private saveState(state: PersistedBackupState): void {
    userDb(this.home).write(STATE_FILE, state);
  }

  envOverrides(): { target: boolean; path: boolean; password: boolean } {
    const dirOverride = Boolean(this.env.HOB_BACKUP_DIR?.trim());
    const passwordOverride = Boolean(this.env.HOB_BACKUP_PASSWORD);
    return {
      target: dirOverride,
      path: dirOverride,
      password: passwordOverride,
    };
  }

  effectiveSettings(): BackupSettings {
    const saved = normalizeBackupSettings(
      this.runtime.settings.settings.backup,
      DEFAULT_BACKUP_SETTINGS,
    );
    const dirOverride = this.env.HOB_BACKUP_DIR?.trim();
    if (dirOverride) {
      return {
        ...saved,
        targetType: "local",
        local: { path: dirOverride },
      };
    }
    return saved;
  }

  encryptionPassword(): string {
    if (this.env.HOB_BACKUP_PASSWORD) return this.env.HOB_BACKUP_PASSWORD;
    return readSecrets(this.home)[BACKUP_PASSWORD_SECRET] ?? "";
  }

  private targetSecrets() {
    const all = readSecrets(this.home);
    return {
      sshPassword: all[BACKUP_SSH_PASSWORD_SECRET] ?? "",
      sshKey: all[BACKUP_SSH_KEY_SECRET] ?? "",
      s3AccessKey: all[BACKUP_S3_ACCESS_KEY_SECRET] ?? "",
      s3SecretKey: all[BACKUP_S3_SECRET_KEY_SECRET] ?? "",
      webdavPassword: all[BACKUP_WEBDAV_PASSWORD_SECRET] ?? "",
    };
  }

  buildTarget(settings: BackupSettings = this.effectiveSettings()): BackupTarget {
    return createBackupTargetFromSettings({
      home: this.home,
      settings,
      secrets: this.targetSecrets(),
      env: this.env,
    });
  }

  nextRunAt(): string | undefined {
    return this.cron?.nextRun()?.toISOString();
  }

  status(): BackupStatus {
    const state = this.loadState();
    const settings = this.effectiveSettings();
    const nextRunAt = this.nextRunAt();
    const showError = isRecentFailureActive({
      enabled: settings.enabled,
      lastError: state.lastError,
      lastErrorAt: state.lastErrorAt,
      lastSuccessAt: state.lastSuccessAt,
      lastConfigChangedAt: state.lastConfigChangedAt,
      lastEnabledAt: state.lastEnabledAt,
    });
    return {
      running: this.running,
      ...(state.lastSuccessAt ? { lastSuccessAt: state.lastSuccessAt } : {}),
      ...(typeof state.lastSuccessSize === "number" ? { lastSuccessSize: state.lastSuccessSize } : {}),
      ...(state.lastSuccessName ? { lastSuccessName: state.lastSuccessName } : {}),
      ...(showError && state.lastErrorAt ? { lastErrorAt: state.lastErrorAt } : {}),
      ...(showError && state.lastError ? { lastError: state.lastError } : {}),
      ...(state.lastConfigChangedAt ? { lastConfigChangedAt: state.lastConfigChangedAt } : {}),
      ...(state.lastEnabledAt ? { lastEnabledAt: state.lastEnabledAt } : {}),
      ...(nextRunAt ? { nextRunAt } : {}),
      ...(typeof state.archiveCount === "number" ? { archiveCount: state.archiveCount } : {}),
    };
  }

  view(): BackupView {
    const settingsFile = this.runtime.settings.get();
    const effective = this.effectiveSettings();
    const overrides = this.envOverrides();
    const allSecrets = readSecrets(this.home);
    const pendingRestore = readPendingRestore(this.home);
    const lastRestore = readLastRestore(this.home);
    return {
      revision: settingsFile.revision,
      settings: effective,
      envOverrides: overrides,
      secretsConfigured: {
        password: Boolean(overrides.password || allSecrets[BACKUP_PASSWORD_SECRET]),
        sshPassword: Boolean(allSecrets[BACKUP_SSH_PASSWORD_SECRET]),
        sshKey: Boolean(allSecrets[BACKUP_SSH_KEY_SECRET]),
        s3AccessKey: Boolean(allSecrets[BACKUP_S3_ACCESS_KEY_SECRET]),
        s3SecretKey: Boolean(allSecrets[BACKUP_S3_SECRET_KEY_SECRET]),
        webdavPassword: Boolean(allSecrets[BACKUP_WEBDAV_PASSWORD_SECRET]),
      },
      status: this.status(),
      workDirBytes: calculateAssistantWorkBytes(this.home),
      ...(pendingRestore ? { pendingRestore } : {}),
      ...(lastRestore ? { lastRestore } : {}),
    };
  }

  start(): void {
    this.reload();
  }

  stop(): void {
    this.cron?.stop();
    this.cron = undefined;
  }

  reload(): void {
    this.cron?.stop();
    this.cron = undefined;
    const settings = this.effectiveSettings();
    if (!settings.enabled) return;
    this.cron = new Cron(
      backupCronExpression(settings.time),
      { timezone: this.timezone },
      () => void this.runNow().catch((error) => console.error("定期备份失败：", error)),
    );
  }

  saveConfig(body: BackupSaveBody): BackupView | undefined {
    if (body.revision !== this.runtime.settings.get().revision) return undefined;
    const overrides = this.envOverrides();
    const stored = normalizeBackupSettings(this.runtime.settings.settings.backup, DEFAULT_BACKUP_SETTINGS);
    const nextInput: BackupSettings = {
      ...body.backup,
      ...(overrides.target
        ? {
            targetType: stored.targetType,
            local: stored.local,
          }
        : {}),
    };
    if (!overrides.target && nextInput.targetType === "local" && nextInput.local.path.trim()) {
      nextInput.local = {
        path: validateLocalBackupPath(nextInput.local.path, this.home),
      };
    }

    const normalized = normalizeBackupSettings(nextInput, stored);
    if (normalized.enabled) {
      const allSecrets = readSecrets(this.home);
      const effectiveSetting = overrides.target
        ? {
            ...normalized,
            targetType: "local" as const,
            local: { path: this.env.HOB_BACKUP_DIR?.trim() ?? "" },
          }
        : normalized;
      const resolveSecret = (key: string, nextVal: string | undefined, cleared: boolean | undefined) => {
        if (cleared) return "";
        if (nextVal) return nextVal;
        return allSecrets[key] ?? "";
      };
      const sshPassword = resolveSecret(BACKUP_SSH_PASSWORD_SECRET, body.secrets?.sshPassword, body.clearSecrets?.sshPassword);
      const sshKey = resolveSecret(BACKUP_SSH_KEY_SECRET, body.secrets?.sshKey, body.clearSecrets?.sshKey);
      const s3AccessKey = resolveSecret(BACKUP_S3_ACCESS_KEY_SECRET, body.secrets?.s3AccessKey, body.clearSecrets?.s3AccessKey);
      const s3SecretKey = resolveSecret(BACKUP_S3_SECRET_KEY_SECRET, body.secrets?.s3SecretKey, body.clearSecrets?.s3SecretKey);
      const webdavPassword = resolveSecret(BACKUP_WEBDAV_PASSWORD_SECRET, body.secrets?.webdavPassword, body.clearSecrets?.webdavPassword);
      const password = overrides.password
        ? (this.env.HOB_BACKUP_PASSWORD ?? "")
        : resolveSecret(BACKUP_PASSWORD_SECRET, body.secrets?.password, body.clearSecrets?.password);

      const missing = missingBackupFields(effectiveSetting, {
        password: Boolean(password),
        sshPassword: Boolean(sshPassword),
        sshKey: Boolean(sshKey),
        s3AccessKey: Boolean(s3AccessKey),
        s3SecretKey: Boolean(s3SecretKey),
      });
      if (missing.length > 0) {
        throw new Error(`无法开启定时备份，请先填写：${missing.map(missingFieldLabel).join("、")}`);
      }
      createBackupTargetFromSettings({
        home: this.home,
        settings: effectiveSetting,
        secrets: { sshPassword, sshKey, s3AccessKey, s3SecretKey, webdavPassword },
        env: this.env,
      });
    }

    const updated = this.runtime.settings.setBackup(body.revision, nextInput);
    if (!updated) return undefined;

    if (!overrides.password) {
      if (body.clearSecrets?.password) writeSecret(this.home, BACKUP_PASSWORD_SECRET, "");
      else if (body.secrets?.password) writeSecret(this.home, BACKUP_PASSWORD_SECRET, body.secrets.password);
    }
    if (body.clearSecrets?.sshPassword) writeSecret(this.home, BACKUP_SSH_PASSWORD_SECRET, "");
    else if (body.secrets?.sshPassword) writeSecret(this.home, BACKUP_SSH_PASSWORD_SECRET, body.secrets.sshPassword);

    if (body.clearSecrets?.sshKey) writeSecret(this.home, BACKUP_SSH_KEY_SECRET, "");
    else if (body.secrets?.sshKey) writeSecret(this.home, BACKUP_SSH_KEY_SECRET, body.secrets.sshKey);

    if (body.clearSecrets?.s3AccessKey) writeSecret(this.home, BACKUP_S3_ACCESS_KEY_SECRET, "");
    else if (body.secrets?.s3AccessKey) writeSecret(this.home, BACKUP_S3_ACCESS_KEY_SECRET, body.secrets.s3AccessKey);

    if (body.clearSecrets?.s3SecretKey) writeSecret(this.home, BACKUP_S3_SECRET_KEY_SECRET, "");
    else if (body.secrets?.s3SecretKey) writeSecret(this.home, BACKUP_S3_SECRET_KEY_SECRET, body.secrets.s3SecretKey);

    if (body.clearSecrets?.webdavPassword) writeSecret(this.home, BACKUP_WEBDAV_PASSWORD_SECRET, "");
    else if (body.secrets?.webdavPassword) writeSecret(this.home, BACKUP_WEBDAV_PASSWORD_SECRET, body.secrets.webdavPassword);

    const prevState = this.loadState();
    const nowIso = this.now().toISOString();
    const becameEnabled = !stored.enabled && normalized.enabled;
    this.saveState({
      ...prevState,
      lastConfigChangedAt: nowIso,
      ...(becameEnabled ? { lastEnabledAt: nowIso } : {}),
    });

    this.reload();
    this.runtime.bus.emit({ type: "backup" });
    return this.view();
  }

  async testConnection(draft?: {
    backup?: BackupSettings;
    secrets?: BackupSaveBody["secrets"];
  }): Promise<BackupTestResult> {
    try {
      const overrides = this.envOverrides();
      const base = this.effectiveSettings();
      const settings: BackupSettings = draft?.backup
        ? {
            ...normalizeBackupSettings(draft.backup, base),
            ...(overrides.target ? { targetType: base.targetType, local: base.local } : {}),
          }
        : base;
      const savedSecrets = this.targetSecrets();
      const target = createBackupTargetFromSettings({
        home: this.home,
        settings,
        secrets: {
          sshPassword: draft?.secrets?.sshPassword || savedSecrets.sshPassword,
          sshKey: draft?.secrets?.sshKey || savedSecrets.sshKey,
          s3AccessKey: draft?.secrets?.s3AccessKey || savedSecrets.s3AccessKey,
          s3SecretKey: draft?.secrets?.s3SecretKey || savedSecrets.s3SecretKey,
          webdavPassword: draft?.secrets?.webdavPassword || savedSecrets.webdavPassword,
        },
        env: this.env,
      });
      const result = await target.test();
      if (result.ok && typeof result.archiveCount === "number" && !draft?.backup) {
        const state = this.loadState();
        this.saveState({ ...state, archiveCount: result.archiveCount });
      }
      return result;
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async inspectArchive(archiveName: string, password?: string): Promise<BackupInspectResult> {
    const target = this.buildTarget();
    const stream = await target.getStream(archiveName);
    const pw = password || this.encryptionPassword() || undefined;
    return await inspectStreamForRestore(stream, undefined, pw);
  }

  async stageRestore(body: BackupRestoreBody): Promise<{
    pending: BackupPendingRestore;
    preRestoreArchiveName?: string;
    view: BackupView;
  }> {
    if (this.running) {
      throw new Error("正在备份，请稍后再执行恢复。");
    }
    const categories = body.categories.filter((c): c is BackupCategory => Boolean(c));
    if (!categories.length) {
      throw new Error("请至少选择一项要恢复的数据类别。");
    }

    // 1. 先打一份「恢复前」备份放到目标上（保留最近 3 份）
    const pre = await this.runNow({ preRestore: true });
    if (!pre.ok) {
      throw new Error(`创建恢复前备份失败，已取消恢复：${pre.error ?? "未知原因"}`);
    }

    // 2. 流式从目标拉取选中的备份并直接解包暂存到 .restore-pending
    const target = this.buildTarget();
    const stream = await target.getStream(body.archiveName);
    const pw = body.password || this.encryptionPassword() || undefined;
    const pending = await stageRestoreFromArchive({
      home: this.home,
      archiveStream: stream,
      archiveName: body.archiveName,
      password: pw,
      categories,
      confirmNewerVersion: body.confirmNewerVersion,
    });
    this.emitBackupEvent();
    return {
      pending,
      preRestoreArchiveName: pre.archiveName,
      view: this.view(),
    };
  }

  cancelRestore(): BackupView {
    cancelPendingRestore(this.home);
    this.emitBackupEvent();
    return this.view();
  }

  async listArchives(): Promise<BackupArchiveInfo[]> {
    const target = this.buildTarget();
    const list = await target.list();
    const state = this.loadState();
    this.saveState({ ...state, archiveCount: list.length });
    return list;
  }

  private emitBackupEvent(): void {
    this.runtime.bus.emit({ type: "backup" });
  }

  private async notifyFailure(reason: string, at: Date): Promise<void> {
    const state = this.loadState();
    const today = localDateKey(this.timezone, at);
    const prev = state.lastNotifiedFailure;
    if (prev && prev.reason === reason && prev.date === today) return;

    this.saveState({
      ...state,
      lastNotifiedFailure: { reason, date: today, at: at.toISOString() },
      hadNotifiedFailure: true,
    });

    const title = t("定期备份失败");
    void this.runtime.push
      .send({ title, body: reason, url: "/#/settings/backup", tag: "backup" })
      .catch(() => undefined);

    const primary = this.runtime.store.assistants().find((a) => a.primary);
    if (primary) {
      await this.runtime.router
        .appendNoteAndRelease(primary.id, t("定期备份失败：{reason}", { reason }))
        .catch(() => undefined);
    }
  }

  private async notifyRecovery(archiveName: string): Promise<void> {
    const state = this.loadState();
    if (!state.hadNotifiedFailure) return;

    const nextState: PersistedBackupState = { ...state, hadNotifiedFailure: false };
    delete nextState.lastNotifiedFailure;
    this.saveState(nextState);

    const body = t("备份已恢复正常（{name}）", { name: archiveName });
    void this.runtime.push
      .send({ title: t("定期备份已恢复"), body, url: "/#/settings/backup", tag: "backup" })
      .catch(() => undefined);

    const primary = this.runtime.store.assistants().find((a) => a.primary);
    if (primary) {
      await this.runtime.router
        .appendNoteAndRelease(primary.id, body)
        .catch(() => undefined);
    }
  }

  /**
   * 立即执行一次备份（或恢复前备份 preRestore=true）。同一时间只允许跑一个备份。
   */
  async runNow(options: { preRestore?: boolean } = {}): Promise<BackupRunResult> {
    if (this.running) {
      return { ok: false, busy: true, error: "正在备份" };
    }
    this.running = true;
    this.emitBackupEvent();

    const settings = this.effectiveSettings();
    const startedAt = this.now();

    try {
      const password = this.encryptionPassword();
      if (settings.encrypt && !password) {
        throw new Error("未设置备份口令，无法开始加密备份。请先在「设置 → 存储与备份」设置口令。");
      }

      const target = this.buildTarget(settings);
      const excludeDirs = settings.targetType === "local" && settings.local.path.trim()
        ? [validateLocalBackupPath(settings.local.path, this.home)]
        : [];
      const customUserToolsDir = userToolsHomeExcludeDir(this.home, this.env);
      if (customUserToolsDir) excludeDirs.push(customUserToolsDir);

      const { archiveName, stream } = createBackupStream({
        home: this.home,
        encrypt: settings.encrypt,
        password,
        categories: options.preRestore ? [...BACKUP_CATEGORIES] : settings.categories,
        includeAssistantWork: settings.includeAssistantWork,
        includeJobWork: options.preRestore ? false : settings.includeJobWork,
        excludeDirs,
        env: this.env,
        createdAt: startedAt,
        preRestore: Boolean(options.preRestore),
      });

      const { size } = await target.putStream(archiveName, stream);

      const listed = await target.list();
      const plan = options.preRestore
        ? planPreRestoreRetention(listed.map((item) => item.name))
        : planBackupRetention(
            listed.map((item) => item.name),
            settings.retention,
            this.timezone,
          );
      for (const oldName of plan.remove) {
        await target.delete(oldName);
      }
      const deleted = plan.remove;

      if (!options.preRestore) {
        const archiveCount = listed.length - deleted.length;
        const prev = this.loadState();
        this.saveState({
          ...prev,
          lastSuccessAt: startedAt.toISOString(),
          lastSuccessSize: size,
          lastSuccessName: archiveName,
          archiveCount,
        });
        await this.notifyRecovery(archiveName);
      }

      return {
        ok: true,
        archiveName,
        size,
        deleted,
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (!options.preRestore) {
        const prev = this.loadState();
        this.saveState({
          ...prev,
          lastErrorAt: startedAt.toISOString(),
          lastError: reason,
        });
        await this.notifyFailure(reason, startedAt);
      }
      return { ok: false, error: reason };
    } finally {
      this.running = false;
      this.emitBackupEvent();
    }
  }

  /** 生成「恢复说明」纯文本（Emergency Recovery Kit）。 */
  recoveryKitText(): string {
    const settings = this.effectiveSettings();
    const password = this.encryptionPassword();
    const version = readCurrentVersion();
    const lines: string[] = [
      "============================================================",
      "Hob 备份恢复说明（Emergency Recovery Kit）",
      "============================================================",
      `生成时间：${this.now().toISOString()}`,
      `Hob 版本：${version}`,
      `数据目录（HOB_HOME）：${this.home}`,
      "",
      "1. 加密口令",
      `   是否开启加密：${settings.encrypt ? "是" : "否"}`,
      `   备份口令：${settings.encrypt ? (password || "（尚未设置）") : "（未开启加密）"}`,
      "   重要提示：丢了口令，加密备份就无法恢复，请将本文件妥善保存在安全位置。",
      "",
      "2. 备份目标",
      `   目标类型：${settings.targetType}`,
    ];
    if (settings.targetType === "local") {
      lines.push(`   本地目录：${settings.local.path || "（未配置）"}`);
    } else if (settings.targetType === "sftp") {
      lines.push(`   SSH 主机：${settings.sftp.user}@${settings.sftp.host}:${settings.sftp.port}`);
      lines.push(`   远端目录：${settings.sftp.remoteDir}`);
      lines.push(`   认证方式：${settings.sftp.auth === "key" ? "私钥" : "密码"}`);
      if (settings.sftp.hostFingerprint) {
        lines.push(`   主机指纹：${settings.sftp.hostFingerprint}`);
      }
    } else if (settings.targetType === "webdav") {
      lines.push(`   WebDAV 地址：${settings.webdav.url || "（未配置）"}`);
      lines.push(`   用户名：${settings.webdav.user || "（未配置）"}`);
      if (settings.webdav.certFingerprint) {
        lines.push(`   证书指纹：${settings.webdav.certFingerprint}`);
      }
    } else {
      lines.push(`   S3 Endpoint：${settings.s3.endpoint}`);
      lines.push(`   Bucket / 前缀：${settings.s3.bucket} / ${settings.s3.prefix || "（根目录）"}`);
      lines.push(`   Region：${settings.s3.region}`);
    }
    lines.push(
      "",
      "3. 恢复方式",
      "   方式 A（界面恢复，适合服务正常运行中）：",
      "     打开 Hob「设置 → 存储与备份 → 恢复」，选择备份并输入口令，勾选要恢复的类别，确认后重启 Hob 生效。",
      "",
      "   方式 B（命令行恢复，适合新机器或 Hob 无法启动时）：",
      "     先停止正在运行的 Hob，然后执行：",
      "       hob restore <备份文件路径或下载地址>",
      "     或通过环境变量传入口令：",
      "       HOB_BACKUP_PASSWORD='<你的口令>' HOB_HOME='<数据目录>' hob restore <备份文件路径>",
      "     只恢复部分类别（可选 conversations,knowledge,avatars,skills,apps,settings）：",
      "       hob restore <备份文件路径> --only conversations,settings",
      "",
    );
    return lines.join("\n");
  }
}
