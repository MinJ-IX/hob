// 设置 → 存储与备份（票 376）：占用、备份、自动清理三块分明，按状态展示摘要与表单。
import { useEffect, useRef, useState } from "react";
import {
  BACKUP_CATEGORIES,
  DEFAULT_BACKUP_SETTINGS,
  formatBackupBytes,
  isRecentFailureActive,
  missingBackupFields,
  type BackupMissingField,
} from "../../../shared/backup.ts";
import {
  CLEANUP_DISK_FREE_MAX,
  CLEANUP_DISK_FREE_MIN,
  CLEANUP_JOB_DAYS_MAX,
  CLEANUP_JOB_DAYS_MIN,
  CLEANUP_JOB_MAX_GB_MAX,
  cleanupSettings,
} from "../../../shared/cleanup.ts";
import { currentLocale, t } from "../../../shared/i18n.ts";
import type {
  BackupArchiveInfo,
  BackupCategory,
  BackupInspectResult,
  BackupSettings,
  BackupTargetType,
  BackupTestResult,
  BackupView,
  CleanupRunResult,
  CleanupSettings,
  StorageCategory,
  StorageCategoryKey,
  StorageStats,
} from "../../../shared/types.ts";
import { canHost } from "../account.ts";
import { Icon } from "../icons.tsx";
import {
  cancelBackupRestore,
  clearSettingsAnchor,
  downloadBackupRecoveryKit,
  getState,
  inspectBackupArchive,
  loadBackup,
  loadBackupArchives,
  loadStorage,
  refreshStorage,
  runBackup,
  runStorageCleanup,
  saveBackup,
  saveSettings,
  setNotice,
  stageBackupRestore,
  testBackup,
  useApp,
} from "../store.ts";
import { fmtBytes, fmtWhen } from "../util.ts";
import { DialogShell } from "./DialogShell.tsx";
import { SaveMessage, useSaveMessage } from "./SaveMessage.tsx";
import { Group, PageHead, SaveRow, Seg } from "./SettingsParts.tsx";

const BACKUP_SCOPE_ITEMS: readonly StorageCategoryKey[] = [
  ...BACKUP_CATEGORIES,
  "assistantWork",
  "jobWork",
];

const BACKUP_CATEGORY_SET = new Set<string>(BACKUP_CATEGORIES);

function isBackupCategory(key: StorageCategoryKey): key is BackupCategory {
  return BACKUP_CATEGORY_SET.has(key);
}

function categoryLabel(key: StorageCategoryKey): string {
  switch (key) {
    case "conversations": return t("对话和任务记录");
    case "knowledge": return t("知识库");
    case "avatars": return t("头像和形象");
    case "skills": return t("技能");
    case "apps": return t("应用");
    case "settings": return t("设置和密钥");
    case "assistantWork": return t("助手工作目录");
    case "jobWork": return t("任务工作目录");
    case "desktop": return t("云桌面");
    case "cache": return t("缓存");
    case "backups": return t("迁移留下的旧备份");
    case "other": return t("其他");
  }
}

/** 占用清单按大小从大到小排序，不到总量 1% 的小类合进最后一行「其他」。 */
export function usageCategoryRows(categories: StorageCategory[]): Array<{ key: StorageCategoryKey; bytes: number }> {
  const total = categories.reduce((sum, c) => sum + c.bytes, 0);
  const other = categories.find((c) => c.key === "other");
  const rest = categories.filter((c) => c.key !== "other");

  const major: StorageCategory[] = [];
  let minorBytes = 0;
  let minorCount = 0;

  for (const item of rest) {
    if (total > 0 && item.bytes > 0 && item.bytes >= total * 0.01) {
      major.push(item);
    } else {
      minorBytes += item.bytes;
      minorCount += 1;
    }
  }

  major.sort((a, b) => b.bytes - a.bytes);
  const rows = major.map((item) => ({ key: item.key, bytes: item.bytes }));
  const otherBytes = (other?.bytes ?? 0) + minorBytes;
  if (minorCount > 0 || otherBytes > 0) {
    rows.push({ key: "other", bytes: otherBytes });
  }
  return rows;
}

export function hasBackupTarget(
  settings: BackupSettings,
  secrets: BackupView["secretsConfigured"],
): boolean {
  if (settings.targetType === "local") return Boolean(settings.local.path.trim());
  if (settings.targetType === "sftp") {
    return Boolean(
      settings.sftp.host.trim()
      && settings.sftp.user.trim()
      && settings.sftp.remoteDir.trim()
      && (settings.sftp.auth === "key" ? secrets.sshKey : secrets.sshPassword),
    );
  }
  if (settings.targetType === "s3") {
    return Boolean(
      settings.s3.endpoint.trim()
      && settings.s3.bucket.trim()
      && secrets.s3AccessKey
      && secrets.s3SecretKey,
    );
  }
  return Boolean(settings.webdav.url.trim());
}

export function shouldShowBackupError(view: BackupView | null): boolean {
  if (!view) return false;
  return isRecentFailureActive({
    enabled: view.settings.enabled,
    lastError: view.status.lastError,
    lastErrorAt: view.status.lastErrorAt,
    lastSuccessAt: view.status.lastSuccessAt,
    lastConfigChangedAt: view.status.lastConfigChangedAt,
    lastEnabledAt: view.status.lastEnabledAt,
  });
}

export function shouldShowCleanupError(stats: StorageStats | null, cleanup: CleanupSettings): boolean {
  if (!stats) return false;
  return isRecentFailureActive({
    enabled: cleanup.enabled,
    lastError: stats.lastError,
    lastErrorAt: stats.lastErrorAt,
    lastSuccessAt: stats.lastCleanup?.at,
    lastConfigChangedAt: stats.lastConfigChangedAt,
    lastEnabledAt: stats.lastEnabledAt,
  });
}

function missingFieldError(field: BackupMissingField): string {
  switch (field) {
    case "localPath": return t("请填写本地目录路径");
    case "sftpHost": return t("请填写主机地址");
    case "sftpUser": return t("请填写用户名");
    case "sftpRemoteDir": return t("请填写远端目录");
    case "sftpKey": return t("请填写 SSH 私钥");
    case "sftpPassword": return t("请填写 SSH 密码");
    case "s3Endpoint": return t("请填写 Endpoint");
    case "s3Bucket": return t("请填写 Bucket");
    case "s3AccessKey": return t("请填写 Access Key");
    case "s3SecretKey": return t("请填写 Secret Key");
    case "webdavUrl": return t("请填写 WebDAV 地址");
    case "password": return t("请填写备份口令");
  }
}

function fmtAgo(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return fmtWhen(iso);
  const mins = Math.max(0, Math.floor((Date.now() - ms) / 60_000));
  if (mins < 1) return t("刚刚");
  if (mins < 60) return t("{n} 分钟前", { n: mins });
  const hours = Math.floor(mins / 60);
  if (hours < 24) return t("{n} 小时前", { n: hours });
  return fmtWhen(iso);
}

function backupTargetSummary(settings: BackupSettings): string {
  if (settings.targetType === "local") {
    return t("本地目录（{target}）", { target: settings.local.path });
  }
  if (settings.targetType === "webdav") {
    let host = settings.webdav.url;
    try {
      host = new URL(settings.webdav.url).host || settings.webdav.url;
    } catch {
      // 非完整 URL 时保留原文
    }
    return t("WebDAV（{target}）", { target: host });
  }
  if (settings.targetType === "sftp") {
    return t("SFTP（{target}）", { target: settings.sftp.host });
  }
  return t("S3（{target}）", { target: settings.s3.bucket });
}

function backupSummaryText(view: BackupView): string {
  if (!view.settings.enabled) {
    return t("已暂停，手动备份仍可用");
  }
  const parts = [
    t("每天 {time} 备份到 {target}", {
      time: view.settings.time,
      target: backupTargetSummary(view.settings),
    }),
  ];
  if (view.status.lastSuccessAt) {
    parts.push(t("上次成功 {when}", { when: fmtAgo(view.status.lastSuccessAt) }));
  } else {
    parts.push(t("暂无备份记录"));
  }
  if (view.status.nextRunAt) {
    parts.push(t("下次 {when}", { when: fmtWhen(view.status.nextRunAt) }));
  }
  return parts.join(" · ");
}

function cleanupSummaryText(result: CleanupRunResult): string {
  if (result.jobsCleaned === 0 && (result.cacheEntriesRemoved > 0 || result.backupsRemoved > 0)) {
    return t("共释放 {bytes}", { bytes: fmtBytes(result.totalBytesFreed) });
  }
  return t("清理了 {jobs} 个任务目录，共释放 {bytes}", {
    jobs: result.jobsCleaned,
    bytes: fmtBytes(result.totalBytesFreed),
  });
}

function formatTestMessage(result: Extract<BackupTestResult, { ok: true }>): string | undefined {
  if (result.uploadMode === "chunked") return t("支持流式上传");
  if (result.uploadMode === "buffered") return t("需要先写临时文件，备份时会临时占用一份包大小的磁盘");
  return result.message;
}

function NumberSettingInput({
  value,
  min,
  max,
  ariaLabel,
  disabled,
  onCommit,
}: {
  value: number;
  min: number;
  max: number;
  ariaLabel: string;
  disabled?: boolean;
  onCommit: (next: number) => Promise<boolean>;
}) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);

  const commit = async () => {
    const parsed = Number(text.trim());
    if (!Number.isFinite(parsed) || parsed === value) {
      if (!Number.isFinite(parsed)) setText(String(value));
      return;
    }
    const ok = await onCommit(parsed);
    if (!ok) setText(String(value));
  };

  return (
    <div className="field storage-num">
      <input
        type="number"
        min={min}
        max={max}
        aria-label={ariaLabel}
        value={text}
        disabled={disabled}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => void commit()}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            e.currentTarget.blur();
          }
        }}
      />
    </div>
  );
}

export function StorageBackupSettingsSection() {
  const s = useApp();
  const { stats, refreshing, cleaning, lastResult, error: storageError } = s.storage;
  const cleanup = cleanupSettings(s.settings.settings);
  const [cleanupSaveMessage, setCleanupSaveMessage] = useSaveMessage();
  const cleanupRequest = useRef(0);
  const [confirmCleanupOpen, setConfirmCleanupOpen] = useState(false);

  const [view, setView] = useState<BackupView | null>(null);
  const [draft, setDraft] = useState<BackupSettings>(DEFAULT_BACKUP_SETTINGS);
  const [password, setPassword] = useState("");
  const [sshPassword, setSshPassword] = useState("");
  const [sshKey, setSshKey] = useState("");
  const [s3AccessKey, setS3AccessKey] = useState("");
  const [s3SecretKey, setS3SecretKey] = useState("");
  const [webdavPassword, setWebdavPassword] = useState("");

  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [running, setRunning] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<BackupTestResult | null>(null);
  const [runFeedback, setRunFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const [backupFormOpen, setBackupFormOpen] = useState(false);
  const [missingFields, setMissingFields] = useState<BackupMissingField[]>([]);

  const usageSectionRef = useRef<HTMLDivElement>(null);
  const backupSectionRef = useRef<HTMLDivElement>(null);

  // 恢复面板状态
  const [restoreOpen, setRestoreOpen] = useState(false);
  const [archives, setArchives] = useState<BackupArchiveInfo[] | null>(null);
  const [archivesError, setArchivesError] = useState<string | null>(null);
  const [archivesBusy, setArchivesBusy] = useState(false);
  const [selectedArchive, setSelectedArchive] = useState<string | null>(null);
  const [restorePassword, setRestorePassword] = useState("");
  const [inspected, setInspected] = useState<BackupInspectResult | null>(null);
  const [inspectBusy, setInspectBusy] = useState(false);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [selectedCats, setSelectedCats] = useState<BackupCategory[]>([...BACKUP_CATEGORIES]);
  const [confirmNewer, setConfirmNewer] = useState(false);
  const [restoreBusy, setRestoreBusy] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);

  const applyView = (next: BackupView, syncDraft: boolean) => {
    setView(next);
    if (syncDraft) {
      setDraft(next.settings);
    } else {
      setDraft((prev) => ({
        ...prev,
        enabled: next.settings.enabled,
        categories: next.settings.categories,
        includeAssistantWork: next.settings.includeAssistantWork,
        includeJobWork: next.settings.includeJobWork,
      }));
    }
    setRunning(next.status.running);
  };

  useEffect(() => {
    void loadStorage();
  }, []);

  // 几个人共用的服务器由管理员统一备份，磁盘也是大家的
  const host = canHost(s.me);
  useEffect(() => {
    if (!host) return;
    let live = true;
    void loadBackup()
      .then((v) => {
        if (!live) return;
        const firstLoad = view === null;
        applyView(v, firstLoad);
        setLoadError(null);
      })
      .catch((error: unknown) => {
        if (live) setLoadError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      live = false;
    };
  }, [s.backupTick, s.settings.revision]);

  useEffect(() => {
    if (!s.settingsAnchor) return;
    if (s.settingsAnchor === "backup" && !view && !loadError) return;
    const target = s.settingsAnchor === "backup" ? backupSectionRef.current : usageSectionRef.current;
    requestAnimationFrame(() => {
      target?.scrollIntoView?.({ behavior: "smooth", block: "start" });
      clearSettingsAnchor?.();
    });
  }, [s.settingsAnchor, view, loadError]);

  const effectiveRevision = view ? Math.max(view.revision, s.settings.revision) : s.settings.revision;
  const envTarget = view?.envOverrides.target ?? false;
  const envPath = view?.envOverrides.path ?? false;
  const envPassword = view?.envOverrides.password ?? false;
  const backupEnabled = Boolean(view?.settings.enabled);
  const isConfigured = view ? missingBackupFields(view.settings, view.secretsConfigured).length === 0 : false;
  const targetReady = view ? hasBackupTarget(view.settings, view.secretsConfigured) : false;

  const secretInputs = () => ({
    ...(password ? { password } : {}),
    ...(sshPassword ? { sshPassword } : {}),
    ...(sshKey ? { sshKey } : {}),
    ...(s3AccessKey ? { s3AccessKey } : {}),
    ...(s3SecretKey ? { s3SecretKey } : {}),
    ...(webdavPassword ? { webdavPassword } : {}),
  });

  const currentMissingFields = (candidate: BackupSettings): BackupMissingField[] => {
    const effective = envTarget
      ? { ...candidate, targetType: view?.settings.targetType ?? candidate.targetType, local: view?.settings.local ?? candidate.local }
      : candidate;
    return missingBackupFields(effective, {
      password: envPassword || Boolean(password || view?.secretsConfigured.password),
      sshPassword: Boolean(sshPassword || view?.secretsConfigured.sshPassword),
      sshKey: Boolean(sshKey || view?.secretsConfigured.sshKey),
      s3AccessKey: Boolean(s3AccessKey || view?.secretsConfigured.s3AccessKey),
      s3SecretKey: Boolean(s3SecretKey || view?.secretsConfigured.s3SecretKey),
    });
  };

  const clearFieldMissing = (field: BackupMissingField) => {
    setMissingFields((prev) => (prev.includes(field) ? prev.filter((f) => f !== field) : prev));
  };

  const isInvalid = (field: BackupMissingField) => missingFields.includes(field);

  const renderFieldError = (field: BackupMissingField) =>
    isInvalid(field) ? (
      <div className="sb-field-err" role="alert">
        {missingFieldError(field)}
      </div>
    ) : null;

  const clearTransientForm = () => {
    setPassword("");
    setSshPassword("");
    setSshKey("");
    setS3AccessKey("");
    setS3SecretKey("");
    setWebdavPassword("");
    setMissingFields([]);
    setSaveError(null);
    setTestResult(null);
  };

  const openBackupForm = () => {
    if (view) setDraft(view.settings);
    clearTransientForm();
    setRestoreOpen(false);
    setBackupFormOpen(true);
  };

  const closeBackupForm = () => {
    if (view) setDraft(view.settings);
    clearTransientForm();
    setBackupFormOpen(false);
  };

  const jumpToBackup = () => {
    openBackupForm();
    requestAnimationFrame(() => {
      backupSectionRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
    });
  };

  const updateCleanup = async (patch: Partial<CleanupSettings>): Promise<boolean> => {
    const request = ++cleanupRequest.current;
    setCleanupSaveMessage("");
    const ok = await saveSettings({ cleanup: patch }, { quiet: true });
    if (!ok || request === cleanupRequest.current) setCleanupSaveMessage(ok ? "" : getState().settingsError ?? getState().notice ?? t("保存失败，请重试。"));
    return ok;
  };

  async function onToggleMaster() {
    if (!view || busy || running) return;
    setBusy(true);
    setSaveError(null);
    try {
      const next = await saveBackup({
        revision: effectiveRevision,
        backup: { ...view.settings, enabled: !view.settings.enabled },
      });
      applyView(next, false);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  async function onSaveForm(overrideDraft?: BackupSettings) {
    if (!view || busy) return;
    const baseDraft = overrideDraft ?? draft;
    const targetDraft: BackupSettings = !isConfigured && !overrideDraft
      ? { ...baseDraft, enabled: true }
      : baseDraft;

    if (targetDraft.enabled) {
      const missing = currentMissingFields(targetDraft);
      if (missing.length > 0) {
        setMissingFields(missing);
        setSaveError(null);
        return;
      }
    }

    setBusy(true);
    setSaveError(null);
    try {
      const next = await saveBackup({
        revision: effectiveRevision,
        backup: targetDraft,
        secrets: secretInputs(),
      });
      applyView(next, true);
      clearTransientForm();
      if (!overrideDraft) setBackupFormOpen(false);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  async function onTest() {
    if (!view || busy) return;
    setBusy(true);
    setTestResult(null);
    try {
      const result = await testBackup({ backup: draft, secrets: secretInputs() });
      setTestResult(result);
    } catch (error) {
      setTestResult({ ok: false, error: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  }

  async function onTrustFingerprint(fingerprint: string, hostKey: string) {
    const nextDraft: BackupSettings = {
      ...draft,
      sftp: { ...draft.sftp, hostFingerprint: fingerprint, hostKey },
    };
    setDraft(nextDraft);
    setTestResult(null);
    await onSaveForm(nextDraft);
  }

  async function onTrustCertFingerprint(fingerprint: string) {
    const nextDraft: BackupSettings = {
      ...draft,
      webdav: { ...draft.webdav, certFingerprint: fingerprint },
    };
    setDraft(nextDraft);
    setTestResult(null);
    await onSaveForm(nextDraft);
  }

  async function onRunNow() {
    if (!view || busy || running) return;
    setRunning(true);
    setRunFeedback(null);
    try {
      const res = await runBackup();
      applyView(res.view, false);
      if (res.ok) {
        setRunFeedback({
          ok: true,
          text: t("备份已完成：{name}（{size}）", {
            name: res.archiveName ?? "",
            size: formatBackupBytes(res.size ?? 0),
          }),
        });
      } else {
        setRunFeedback({ ok: false, text: res.error ?? t("备份失败") });
      }
    } catch (error) {
      setRunFeedback({ ok: false, text: error instanceof Error ? error.message : String(error) });
      setRunning(false);
    }
  }

  async function onDownloadKit() {
    try {
      const text = await downloadBackupRecoveryKit();
      const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "hob-recovery-kit.txt";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    }
  }

  async function refreshArchives() {
    if (!targetReady) return;
    setArchivesBusy(true);
    setArchivesError(null);
    try {
      const res = await loadBackupArchives();
      setArchives(res.archives);
    } catch (error) {
      setArchivesError(error instanceof Error ? error.message : String(error));
    } finally {
      setArchivesBusy(false);
    }
  }

  function onToggleRestore() {
    const nextOpen = !restoreOpen;
    setRestoreOpen(nextOpen);
    if (nextOpen) {
      setBackupFormOpen(false);
      if (targetReady && !archives && !archivesBusy) {
        void refreshArchives();
      }
    }
  }

  function onSelectArchive(name: string) {
    setSelectedArchive(name);
    setInspected(null);
    setInspectError(null);
    setRestoreError(null);
    setConfirmNewer(false);
  }

  async function onInspectArchive() {
    if (!selectedArchive || inspectBusy) return;
    setInspectBusy(true);
    setInspectError(null);
    setRestoreError(null);
    setConfirmNewer(false);
    try {
      const res = await inspectBackupArchive(selectedArchive, restorePassword || undefined);
      setInspected(res);
      setSelectedCats(res.manifest.categories.length ? [...res.manifest.categories] : [...BACKUP_CATEGORIES]);
    } catch (error) {
      setInspectError(error instanceof Error ? error.message : String(error));
    } finally {
      setInspectBusy(false);
    }
  }

  function toggleRestoreCategory(cat: BackupCategory) {
    setSelectedCats((prev) => (prev.includes(cat) ? prev.filter((c) => c !== cat) : [...prev, cat]));
  }

  function toggleScopeCategory(key: StorageCategoryKey) {
    if (isBackupCategory(key)) {
      const has = draft.categories.includes(key);
      const next = has ? draft.categories.filter((c) => c !== key) : [...draft.categories, key];
      setDraft({ ...draft, categories: next });
      return;
    }
    if (key === "assistantWork") {
      setDraft({ ...draft, includeAssistantWork: !draft.includeAssistantWork });
      return;
    }
    if (key === "jobWork") {
      setDraft({ ...draft, includeJobWork: !draft.includeJobWork });
    }
  }

  async function onStageRestore() {
    if (!selectedArchive || !inspected || restoreBusy) return;
    if (!selectedCats.length) {
      setRestoreError(t("请至少选择一项要恢复的数据类别。"));
      return;
    }
    if (inspected.newerVersion && !confirmNewer) {
      setRestoreError(t("请先勾选确认继续恢复来自更新版本的备份。"));
      return;
    }
    setRestoreBusy(true);
    setRestoreError(null);
    try {
      const res = await stageBackupRestore({
        archiveName: selectedArchive,
        password: restorePassword || undefined,
        categories: selectedCats,
        confirmNewerVersion: confirmNewer,
      });
      applyView(res.view, false);
      setRestoreOpen(false);
      setInspected(null);
      setSelectedArchive(null);
      setRestorePassword("");
    } catch (error) {
      setRestoreError(error instanceof Error ? error.message : String(error));
    } finally {
      setRestoreBusy(false);
    }
  }

  async function onCancelPendingRestore() {
    if (busy) return;
    setBusy(true);
    try {
      const res = await cancelBackupRestore();
      applyView(res.view, false);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  const usedRatio = stats && stats.diskTotalBytes > 0
    ? Math.min(100, Math.max(0, Math.round(((stats.diskTotalBytes - stats.diskFreeBytes) / stats.diskTotalBytes) * 100)))
    : 0;
  const bytesByKey = new Map(stats?.categories.map((c) => [c.key, c.bytes]) ?? []);
  const usageRows = stats ? usageCategoryRows(stats.categories) : [];

  const showBackupError = shouldShowBackupError(view);
  const showCleanupError = shouldShowCleanupError(stats, cleanup);
  const showJobWorkWarning =
    cleanup.enabled
    && cleanup.jobWork
    && !(backupEnabled && Boolean(view?.settings.includeJobWork));

  const archiveCountForRestore = archives !== null ? archives.length : view?.status.archiveCount;

  const renderBackupForm = () => (
    <div className="formcard sb-backup-form">
      {/* 1. 目标 */}
      <div className="lbl">{t("备份目标")}</div>
      {envTarget ? (
        <div className="note">{t("备份目标与路径由环境变量设置")}</div>
      ) : null}
      <Seg<BackupTargetType>
        value={draft.targetType}
        disabled={!view || busy || envTarget}
        onChange={(targetType) => {
          setMissingFields([]);
          setTestResult(null);
          setDraft({ ...draft, targetType });
        }}
        items={[
          { key: "local", label: t("本地目录") },
          { key: "sftp", label: t("SFTP / SSH") },
          { key: "s3", label: t("S3 兼容存储") },
          { key: "webdav", label: "WebDAV" },
        ]}
      />

      {draft.targetType === "local" ? (
        <>
          <div className="lbl sub">{t("目录路径")}</div>
          <div className={`field${isInvalid("localPath") ? " field-invalid" : ""}`}>
            <input
              aria-label={t("目录路径")}
              aria-invalid={isInvalid("localPath") || undefined}
              value={draft.local.path}
              disabled={!view || busy || envPath}
              onChange={(e) => {
                setDraft({ ...draft, local: { path: e.target.value } });
                if (e.target.value.trim()) clearFieldMissing("localPath");
              }}
              placeholder={t("例如 /var/backups/hob 或已挂载的 NAS 目录")}
            />
          </div>
          {renderFieldError("localPath")}
          <div className="note">
            {t("不能设在 Hob 数据目录内或其上级目录中；挂载的 SMB / NFS 目录直接填挂载路径即可。")}
          </div>
        </>
      ) : draft.targetType === "sftp" ? (
        <>
          <div className="backup-two-col" style={{ marginTop: "10px" }}>
            <div>
              <div className="lbl sub">{t("主机")}</div>
              <div className={`field${isInvalid("sftpHost") ? " field-invalid" : ""}`}>
                <input
                  aria-label={t("主机")}
                  aria-invalid={isInvalid("sftpHost") || undefined}
                  value={draft.sftp.host}
                  disabled={!view || busy}
                  onChange={(e) => {
                    setDraft({ ...draft, sftp: { ...draft.sftp, host: e.target.value } });
                    if (e.target.value.trim()) clearFieldMissing("sftpHost");
                  }}
                  placeholder="backup.example.com"
                />
              </div>
              {renderFieldError("sftpHost")}
            </div>
            <div>
              <div className="lbl sub">{t("端口")}</div>
              <div className="field">
                <input
                  type="number"
                  aria-label={t("端口")}
                  min={1}
                  max={65535}
                  value={draft.sftp.port}
                  disabled={!view || busy}
                  onChange={(e) => setDraft({ ...draft, sftp: { ...draft.sftp, port: Number(e.target.value) || 22 } })}
                />
              </div>
            </div>
          </div>
          <div className="backup-two-col" style={{ marginTop: "10px" }}>
            <div>
              <div className="lbl sub">{t("用户名")}</div>
              <div className={`field${isInvalid("sftpUser") ? " field-invalid" : ""}`}>
                <input
                  aria-label={t("用户名")}
                  aria-invalid={isInvalid("sftpUser") || undefined}
                  value={draft.sftp.user}
                  disabled={!view || busy}
                  onChange={(e) => {
                    setDraft({ ...draft, sftp: { ...draft.sftp, user: e.target.value } });
                    if (e.target.value.trim()) clearFieldMissing("sftpUser");
                  }}
                  placeholder="hob-backup"
                />
              </div>
              {renderFieldError("sftpUser")}
            </div>
            <div>
              <div className="lbl sub">{t("远端目录")}</div>
              <div className={`field${isInvalid("sftpRemoteDir") ? " field-invalid" : ""}`}>
                <input
                  aria-label={t("远端目录")}
                  aria-invalid={isInvalid("sftpRemoteDir") || undefined}
                  value={draft.sftp.remoteDir}
                  disabled={!view || busy}
                  onChange={(e) => {
                    setDraft({ ...draft, sftp: { ...draft.sftp, remoteDir: e.target.value } });
                    if (e.target.value.trim()) clearFieldMissing("sftpRemoteDir");
                  }}
                  placeholder="/backups/hob"
                />
              </div>
              {renderFieldError("sftpRemoteDir")}
            </div>
          </div>
          <div className="lbl">{t("认证方式")}</div>
          <Seg<"key" | "password">
            value={draft.sftp.auth}
            disabled={!view || busy}
            onChange={(auth) => {
              setMissingFields((prev) => prev.filter((f) => f !== "sftpKey" && f !== "sftpPassword"));
              setDraft({ ...draft, sftp: { ...draft.sftp, auth } });
            }}
            items={[
              { key: "key", label: t("私钥") },
              { key: "password", label: t("密码") },
            ]}
          />
          {draft.sftp.auth === "key" ? (
            <>
              <div className="lbl sub">{t("SSH 私钥")}</div>
              <div className={`field${isInvalid("sftpKey") ? " field-invalid" : ""}`}>
                <textarea
                  rows={3}
                  aria-label={t("SSH 私钥")}
                  aria-invalid={isInvalid("sftpKey") || undefined}
                  value={sshKey}
                  disabled={!view || busy}
                  onChange={(e) => {
                    setSshKey(e.target.value);
                    if (e.target.value) clearFieldMissing("sftpKey");
                  }}
                  placeholder={view?.secretsConfigured.sshKey ? t("已保存，留空不变") : "-----BEGIN OPENSSH PRIVATE KEY-----"}
                />
              </div>
              {renderFieldError("sftpKey")}
            </>
          ) : (
            <>
              <div className="lbl sub">{t("SSH 密码")}</div>
              <div className={`field${isInvalid("sftpPassword") ? " field-invalid" : ""}`}>
                <input
                  type="password"
                  aria-label={t("SSH 密码")}
                  aria-invalid={isInvalid("sftpPassword") || undefined}
                  value={sshPassword}
                  disabled={!view || busy}
                  onChange={(e) => {
                    setSshPassword(e.target.value);
                    if (e.target.value) clearFieldMissing("sftpPassword");
                  }}
                  placeholder={view?.secretsConfigured.sshPassword ? t("已保存，留空不变") : t("输入 SSH 登录密码")}
                />
              </div>
              {renderFieldError("sftpPassword")}
            </>
          )}
          <div className="lbl">{t("主机指纹")}</div>
          {draft.sftp.hostFingerprint ? (
            <div className="ctl">
              <span className="sline mono">{draft.sftp.hostFingerprint}</span>
              <button
                type="button"
                className="hob-btn"
                disabled={busy}
                onClick={() =>
                  setDraft({
                    ...draft,
                    sftp: { ...draft.sftp, hostFingerprint: undefined, hostKey: undefined },
                  })
                }
              >
                {t("清除指纹")}
              </button>
            </div>
          ) : (
            <div className="note">{t("首次连接时点击「测试连接」获取并确认主机指纹；之后指纹变化将拒绝连接。")}</div>
          )}
          {testResult && !testResult.ok && testResult.needsHostTrust ? (
            <div className="app-warn" style={{ marginTop: "10px" }}>
              <div>{t("检测到主机指纹：{fingerprint}", { fingerprint: testResult.needsHostTrust.fingerprint })}</div>
              <div className="ctl" style={{ marginTop: "8px" }}>
                <button
                  type="button"
                  className="hob-btn hob-btn-primary"
                  disabled={busy}
                  onClick={() =>
                    void onTrustFingerprint(
                      testResult.needsHostTrust!.fingerprint,
                      testResult.needsHostTrust!.hostKey,
                    )
                  }
                >
                  {t("确认并信任此指纹")}
                </button>
              </div>
            </div>
          ) : null}
        </>
      ) : draft.targetType === "s3" ? (
        <>
          <div className="lbl sub">Endpoint</div>
          <div className={`field${isInvalid("s3Endpoint") ? " field-invalid" : ""}`}>
            <input
              aria-label="Endpoint"
              aria-invalid={isInvalid("s3Endpoint") || undefined}
              value={draft.s3.endpoint}
              disabled={!view || busy}
              onChange={(e) => {
                setDraft({ ...draft, s3: { ...draft.s3, endpoint: e.target.value } });
                if (e.target.value.trim()) clearFieldMissing("s3Endpoint");
              }}
              placeholder="https://s3.example.com"
            />
          </div>
          {renderFieldError("s3Endpoint")}
          <div className="backup-two-col" style={{ marginTop: "10px" }}>
            <div>
              <div className="lbl sub">Bucket</div>
              <div className={`field${isInvalid("s3Bucket") ? " field-invalid" : ""}`}>
                <input
                  aria-label="Bucket"
                  aria-invalid={isInvalid("s3Bucket") || undefined}
                  value={draft.s3.bucket}
                  disabled={!view || busy}
                  onChange={(e) => {
                    setDraft({ ...draft, s3: { ...draft.s3, bucket: e.target.value } });
                    if (e.target.value.trim()) clearFieldMissing("s3Bucket");
                  }}
                  placeholder="hob-backups"
                />
              </div>
              {renderFieldError("s3Bucket")}
            </div>
            <div>
              <div className="lbl sub">Region</div>
              <div className="field">
                <input
                  aria-label="Region"
                  value={draft.s3.region}
                  disabled={!view || busy}
                  onChange={(e) => setDraft({ ...draft, s3: { ...draft.s3, region: e.target.value } })}
                  placeholder="us-east-1"
                />
              </div>
            </div>
          </div>
          <div className="lbl sub">{t("前缀")}</div>
          <div className="field">
            <input
              aria-label={t("前缀")}
              value={draft.s3.prefix}
              disabled={!view || busy}
              onChange={(e) => setDraft({ ...draft, s3: { ...draft.s3, prefix: e.target.value } })}
              placeholder="hob-backups/"
            />
          </div>
          <div className="backup-two-col" style={{ marginTop: "10px" }}>
            <div>
              <div className="lbl sub">Access Key</div>
              <div className={`field${isInvalid("s3AccessKey") ? " field-invalid" : ""}`}>
                <input
                  aria-label="Access Key"
                  aria-invalid={isInvalid("s3AccessKey") || undefined}
                  value={s3AccessKey}
                  disabled={!view || busy}
                  onChange={(e) => {
                    setS3AccessKey(e.target.value);
                    if (e.target.value.trim()) clearFieldMissing("s3AccessKey");
                  }}
                  placeholder={view?.secretsConfigured.s3AccessKey ? t("已保存，留空不变") : "Access Key"}
                />
              </div>
              {renderFieldError("s3AccessKey")}
            </div>
            <div>
              <div className="lbl sub">Secret Key</div>
              <div className={`field${isInvalid("s3SecretKey") ? " field-invalid" : ""}`}>
                <input
                  type="password"
                  aria-label="Secret Key"
                  aria-invalid={isInvalid("s3SecretKey") || undefined}
                  value={s3SecretKey}
                  disabled={!view || busy}
                  onChange={(e) => {
                    setS3SecretKey(e.target.value);
                    if (e.target.value) clearFieldMissing("s3SecretKey");
                  }}
                  placeholder={view?.secretsConfigured.s3SecretKey ? t("已保存，留空不变") : "Secret Key"}
                />
              </div>
              {renderFieldError("s3SecretKey")}
            </div>
          </div>
        </>
      ) : (
        <>
          <div className="lbl sub">{t("WebDAV 地址")}</div>
          <div className={`field${isInvalid("webdavUrl") ? " field-invalid" : ""}`}>
            <input
              aria-label={t("WebDAV 地址")}
              aria-invalid={isInvalid("webdavUrl") || undefined}
              value={draft.webdav.url}
              disabled={!view || busy}
              onChange={(e) => {
                setDraft({ ...draft, webdav: { ...draft.webdav, url: e.target.value } });
                if (e.target.value.trim()) clearFieldMissing("webdavUrl");
              }}
              placeholder="https://cloud.example.com/remote.php/dav/files/alice/hob-backups/"
            />
          </div>
          {renderFieldError("webdavUrl")}
          {/^http:\/\//i.test(draft.webdav.url.trim()) ? (
            <div className="app-warn" style={{ marginTop: "8px" }}>
              {t("密码和备份包会明文传输，只在可信的内网里用")}
            </div>
          ) : null}
          <div className="backup-two-col" style={{ marginTop: "10px" }}>
            <div>
              <div className="lbl sub">{t("用户名")}</div>
              <div className="field">
                <input
                  aria-label={t("用户名")}
                  value={draft.webdav.user}
                  disabled={!view || busy}
                  onChange={(e) => setDraft({ ...draft, webdav: { ...draft.webdav, user: e.target.value } })}
                  placeholder="alice"
                />
              </div>
            </div>
            <div>
              <div className="lbl sub">{t("密码")}</div>
              <div className="field">
                <input
                  type="password"
                  aria-label={t("密码")}
                  value={webdavPassword}
                  disabled={!view || busy}
                  onChange={(e) => setWebdavPassword(e.target.value)}
                  placeholder={view?.secretsConfigured.webdavPassword ? t("已保存，留空不变") : t("输入 WebDAV 密码")}
                />
              </div>
            </div>
          </div>
          <div className="lbl">{t("证书指纹")}</div>
          {draft.webdav.certFingerprint ? (
            <div className="ctl">
              <span className="sline mono">{draft.webdav.certFingerprint}</span>
              <button
                type="button"
                className="hob-btn"
                disabled={busy}
                onClick={() =>
                  setDraft({
                    ...draft,
                    webdav: { ...draft.webdav, certFingerprint: undefined },
                  })
                }
              >
                {t("清除指纹")}
              </button>
            </div>
          ) : (
            <div className="note">
              {t("使用自签名 HTTPS 证书时，点击「测试连接」获取并确认证书指纹；之后指纹变化将拒绝连接。")}
            </div>
          )}
          {testResult && !testResult.ok && testResult.needsCertTrust ? (
            <div className="app-warn" style={{ marginTop: "10px" }}>
              <div>{t("检测到未受信任的证书指纹：{fingerprint}", { fingerprint: testResult.needsCertTrust.fingerprint })}</div>
              <div className="ctl" style={{ marginTop: "8px" }}>
                <button
                  type="button"
                  className="hob-btn hob-btn-primary"
                  disabled={busy}
                  onClick={() => void onTrustCertFingerprint(testResult.needsCertTrust!.fingerprint)}
                >
                  {t("确认并信任此指纹")}
                </button>
              </div>
            </div>
          ) : null}
        </>
      )}

      <div className="testrow">
        <button type="button" className="hob-btn" disabled={!view || busy} onClick={() => void onTest()}>
          {t("测试连接")}
        </button>
        {testResult ? (
          <span className={testResult.ok ? "okline" : "badline"} role="status">
            {testResult.ok
              ? (() => {
                  const detail = formatTestMessage(testResult);
                  const countText = typeof testResult.archiveCount === "number"
                    ? t("连接成功（{count} 份备份）", { count: testResult.archiveCount })
                    : t("连接成功");
                  return `${countText}${detail ? ` · ${detail}` : ""}`;
                })()
              : testResult.error}
          </span>
        ) : null}
      </div>

      {/* 2. 加密和口令 */}
      <div className="lbl">{t("加密")}</div>
      <label className="backup-check-inline" style={{ marginTop: 0 }}>
        <input
          type="checkbox"
          checked={draft.encrypt}
          disabled={!view || busy}
          onChange={(e) => {
            if (!e.target.checked) clearFieldMissing("password");
            setDraft({ ...draft, encrypt: e.target.checked });
          }}
        />
        <span>{t("加密备份包")}</span>
      </label>
      <div className="note">
        {draft.encrypt ? t("已开启 AES-256-GCM 加密") : t("未加密，备份包将以明文 .tar.gz 保存")}
      </div>
      <div className="note" data-backup-credential-notice="true">
        {t("未加密备份默认排除 system/engine/auth.json 和 system/secrets.json。加密备份包含设置时可能包含凭据。恢复后可能需要重新登录或重新导入。")}
      </div>
      {draft.encrypt ? (
        <>
          <div className="lbl sub">{t("备份口令")}</div>
          <div className={`field${isInvalid("password") ? " field-invalid" : ""}`}>
            <input
              type="password"
              aria-label={t("备份口令")}
              aria-invalid={isInvalid("password") || undefined}
              value={password}
              disabled={!view || busy || envPassword}
              onChange={(e) => {
                setPassword(e.target.value);
                if (e.target.value) clearFieldMissing("password");
              }}
              placeholder={
                envPassword
                  ? t("由环境变量设置")
                  : view?.secretsConfigured.password
                    ? t("已保存，留空不变")
                    : t("输入用于加密备份的口令")
              }
            />
          </div>
          {renderFieldError("password")}
          <div className="note">{t("口令丢了，备份就无法恢复。")}</div>
          {view?.secretsConfigured.password || password.trim() ? (
            <div className="ctl" style={{ marginTop: "8px" }}>
              <button type="button" className="hob-btn" disabled={busy} onClick={() => void onDownloadKit()}>
                {t("下载恢复说明")}
              </button>
            </div>
          ) : null}
        </>
      ) : null}

      {/* 3. 每天几点备份，保留几份 */}
      <div className="lbl">{t("备份时间")}</div>
      <div className="ctl">
        <div className="field backup-time-field">
          <input
            type="time"
            aria-label={t("备份时间")}
            value={draft.time}
            disabled={!view || busy}
            onChange={(e) => setDraft({ ...draft, time: e.target.value })}
          />
        </div>
      </div>

      <div className="lbl">{t("保留策略")}</div>
      <div className="backup-retention-grid">
        <div>
          <div className="lbl sub">{t("每日保留")}</div>
          <div className="field">
            <input
              type="number"
              aria-label={t("每日保留")}
              min={0}
              max={365}
              value={draft.retention.keepDaily}
              disabled={!view || busy}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  retention: { ...draft.retention, keepDaily: Number(e.target.value) || 0 },
                })
              }
            />
          </div>
        </div>
        <div>
          <div className="lbl sub">{t("每周保留")}</div>
          <div className="field">
            <input
              type="number"
              aria-label={t("每周保留")}
              min={0}
              max={365}
              value={draft.retention.keepWeekly}
              disabled={!view || busy}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  retention: { ...draft.retention, keepWeekly: Number(e.target.value) || 0 },
                })
              }
            />
          </div>
        </div>
        <div>
          <div className="lbl sub">{t("每月保留")}</div>
          <div className="field">
            <input
              type="number"
              aria-label={t("每月保留")}
              min={0}
              max={365}
              value={draft.retention.keepMonthly}
              disabled={!view || busy}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  retention: { ...draft.retention, keepMonthly: Number(e.target.value) || 0 },
                })
              }
            />
          </div>
        </div>
      </div>

      {/* 4. 备份哪些 */}
      <div className="lbl">{t("备份内容")}</div>
      <div className="plist sb-scope-list">
        {BACKUP_SCOPE_ITEMS.map((key) => {
          const checked = isBackupCategory(key)
            ? draft.categories.includes(key)
            : key === "assistantWork"
              ? draft.includeAssistantWork
              : draft.includeJobWork;
          const bytes = stats
            ? bytesByKey.get(key)
            : key === "assistantWork" && view
              ? view.workDirBytes
              : undefined;
          return (
            <label key={key} className="sb-scope-item">
              <input
                type="checkbox"
                aria-label={t("{name}备份", { name: categoryLabel(key) })}
                checked={checked}
                disabled={!view || busy}
                onChange={() => toggleScopeCategory(key)}
              />
              <span className="sb-scope-main">
                <span className="sb-scope-name">{categoryLabel(key)}</span>
              </span>
              {typeof bytes === "number" ? (
                <span className="sb-scope-size">{fmtBytes(bytes)}</span>
              ) : null}
            </label>
          );
        })}
      </div>

      {/* 5. 操作按钮 */}
      <SaveRow saved={false} error={saveError}>
        <button type="button" className="hob-btn" disabled={busy} onClick={closeBackupForm}>
          {t("取消")}
        </button>
        <button
          type="button"
          className="hob-btn hob-btn-primary"
          disabled={!view || busy}
          onClick={() => void onSaveForm()}
        >
          {isConfigured ? t("保存") : t("保存并开启")}
        </button>
      </SaveRow>
    </div>
  );

  const renderRestorePanel = () => (
    <div className="formcard sb-restore-card">
      <div className="lblrow">
        <div>
          <span className="lbl" style={{ marginTop: 0 }}>{t("从备份恢复")}</span>
          {targetReady && typeof archiveCountForRestore === "number" ? (
            <div className="note" style={{ marginTop: "2px" }}>
              {t("目标上有 {count} 份备份", { count: archiveCountForRestore })}
            </div>
          ) : null}
        </div>
        {targetReady ? (
          <button type="button" className="hob-btn" disabled={archivesBusy} onClick={() => void refreshArchives()}>
            {archivesBusy ? t("正在读取…") : t("刷新列表")}
          </button>
        ) : null}
      </div>

      {!targetReady ? (
        <>
          <div className="note">
            {t("尚未设置备份目标。")}
          </div>
          <div className="ctl" style={{ marginTop: "10px" }}>
            <button type="button" className="hob-btn" onClick={openBackupForm}>
              {t("设置备份")}
            </button>
          </div>
        </>
      ) : (
        <>
          {archivesError ? <div className="badline" role="status">{archivesError}</div> : null}
          {archivesBusy && !archives ? <div className="note">{t("正在列出目标上的备份…")}</div> : null}
          {archives && archives.length === 0 ? <div className="note">{t("目标上还没有备份文件。")}</div> : null}
          {archives && archives.length > 0 ? (
            <div className="backup-archive-list">
              {archives.map((item) => {
                const isSel = selectedArchive === item.name;
                return (
                  <div key={item.name} className={`backup-archive-row${isSel ? " sel" : ""}`}>
                    <div className="rmain">
                      <div className="rname mono">{item.name}</div>
                      <div className="rprov">
                        {fmtWhen(item.createdAt)} · {formatBackupBytes(item.size)}
                        {item.encrypted ? ` · ${t("已加密")}` : ""}
                        {item.preRestore ? ` · ${t("恢复前快照")}` : ""}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="hob-btn"
                      onClick={() => onSelectArchive(item.name)}
                    >
                      {isSel ? t("已选中") : t("选择")}
                    </button>
                  </div>
                );
              })}
            </div>
          ) : null}

          {selectedArchive ? (
            <div className="backup-restore-detail">
              <div className="lbl">{t("备份口令")}</div>
              <div className="ctl">
                <div className="field" style={{ flex: 1 }}>
                  <input
                    type="password"
                    value={restorePassword}
                    disabled={inspectBusy || restoreBusy}
                    onChange={(e) => setRestorePassword(e.target.value)}
                    placeholder={t("留空使用当前备份口令")}
                  />
                </div>
                <button
                  type="button"
                  className="hob-btn"
                  disabled={inspectBusy || restoreBusy}
                  onClick={() => void onInspectArchive()}
                >
                  {inspectBusy ? t("正在读取…") : t("读取备份内容")}
                </button>
              </div>
              {inspectError ? <div className="badline" role="status">{inspectError}</div> : null}

              {inspected ? (
                <>
                  <div className="note">
                    {t("Hob 版本：{version} · 创建时间：{when} · {count} 个文件（原始 {size}）", {
                      version: inspected.manifest.hobVersion,
                      when: fmtWhen(inspected.manifest.createdAt),
                      count: inspected.manifest.fileCount,
                      size: formatBackupBytes(inspected.manifest.rawBytes),
                    })}
                  </div>
                  {inspected.newerVersion ? (
                    <div className="app-warn">
                      <div>
                        {t("这份备份来自更新的版本（{backupVersion}，当前版本 {currentVersion}），可能包含当前版本不支持的格式。", {
                          backupVersion: inspected.manifest.hobVersion,
                          currentVersion: inspected.currentVersion,
                        })}
                      </div>
                      <label className="backup-check-inline">
                        <input
                          type="checkbox"
                          checked={confirmNewer}
                          onChange={(e) => setConfirmNewer(e.target.checked)}
                        />
                        <span>{t("确认继续恢复来自更新版本的备份")}</span>
                      </label>
                    </div>
                  ) : null}
                  <div className="lbl">{t("选择要恢复的类别")}</div>
                  <div className="plist">
                    {inspected.manifest.categories.map((cat) => (
                      <label key={cat}>
                        <input
                          type="checkbox"
                          checked={selectedCats.includes(cat)}
                          onChange={() => toggleRestoreCategory(cat)}
                        />
                        <span>{categoryLabel(cat)}</span>
                      </label>
                    ))}
                  </div>
                  <div className="note">
                    {t("重启 Hob 后生效。")}
                  </div>
                  {restoreError ? <div className="badline" role="status">{restoreError}</div> : null}
                  <div className="sfoot">
                    <span className="sp" />
                    <button
                      type="button"
                      className="hob-btn hob-btn-primary"
                      disabled={restoreBusy || !selectedCats.length}
                      onClick={() => void onStageRestore()}
                    >
                      {restoreBusy ? t("正在准备恢复…") : t("开始恢复")}
                    </button>
                  </div>
                </>
              ) : null}
            </div>
          ) : null}
        </>
      )}
    </div>
  );

  return (
    <>
      <PageHead title={host ? t("存储与备份") : t("存储")} />

      {storageError ? <div className="badline" role="status">{storageError}</div> : null}
      {loadError ? <div className="badline" role="status">{t("读取备份设置失败：{error}", { error: loadError })}</div> : null}

      {/* 1. 占用 */}
      <Group>
        <div ref={usageSectionRef} className="lbl">{t("占用")}</div>
        <div className="hob-group storage-summary">
          <div className="storage-summary-head">
            <div className="storage-summary-main">
              {!stats ? (
                <div className="note">{t("正在后台统计存储占用…")}</div>
              ) : !host ? (
                <div className="storage-disk-title"><span>{t("共占用 {size}", { size: fmtBytes(usageRows.reduce((sum, row) => sum + row.bytes, 0)) })}</span></div>
              ) : stats.diskError ? (
                <>
                  <div className="badline">{t("无法读取磁盘容量：{error}", { error: stats.diskError })}</div>
                </>
              ) : (
                <>
                  <div className="storage-disk-title">
                    <span>{t("磁盘剩余 {free}", { free: fmtBytes(stats.diskFreeBytes) })}</span>
                    <span className="storage-disk-total">
                      {t("共 {total}", { total: fmtBytes(stats.diskTotalBytes) })}
                    </span>
                  </div>
                  <div className="storage-bar" aria-hidden="true">
                    <span className="storage-bar-fill" style={{ width: `${usedRatio}%` }} />
                  </div>
                </>
              )}
            </div>
            <button
              type="button"
              className="hob-btn"
              disabled={refreshing}
              onClick={() => void refreshStorage()}
            >
              <Icon name="retry" size={14} className={refreshing ? "spin" : undefined} />
              {refreshing ? t("正在统计…") : t("刷新")}
            </button>
          </div>
        </div>

        {usageRows.length > 0 ? (
          <div className="kvcard sb-usage-list">
            {usageRows.map((row) => (
              <div className="kvrow sb-usage-row" key={row.key}>
                <span className="k">{categoryLabel(row.key)}</span>
                <span className="v sb-usage-size">{fmtBytes(row.bytes)}</span>
              </div>
            ))}
          </div>
        ) : null}
      </Group>

      {/* 2. 备份 */}
      {host ? <Group>
        <div ref={backupSectionRef} className="lbl">{t("备份")}</div>

        {view?.pendingRestore ? (
          <div className="formcard backup-pending-card">
            <div className="rname">{t("已暂存待恢复内容，重启 Hob 后生效")}</div>
            <div className="note">
              {t("来源备份：{name} · 版本 {version}", {
                name: view.pendingRestore.archiveName,
                version: view.pendingRestore.hobVersion,
              })}
            </div>
            <div className="note">
              {t("恢复类别：{categories}", {
                categories: view.pendingRestore.categories.map((c) => categoryLabel(c)).join("、"),
              })}
            </div>
            <div className="note">
              {t("请停止并重新启动 Hob 服务，启动时会自动替换对应内容并在完成后清理暂存目录。")}
            </div>
            <div className="sfoot">
              <span className="sp" />
              <button type="button" className="hob-btn" disabled={busy} onClick={() => void onCancelPendingRestore()}>
                {t("取消待恢复")}
              </button>
            </div>
          </div>
        ) : null}

        {view?.lastRestore ? (
          <div className="note">
            {t("上次启动已恢复：{name}（{when}，包含：{categories}）", {
              name: view.lastRestore.archiveName,
              when: fmtWhen(view.lastRestore.restoredAt),
              categories: view.lastRestore.categories.map((c) => categoryLabel(c)).join("、"),
            })}
          </div>
        ) : null}

        {!view ? (
          !loadError ? <div className="note">{t("正在读取…")}</div> : null
        ) : !isConfigured ? (
          <>
            {!backupFormOpen ? (
              <div className="hob-group sb-backup-empty">
                <div className="sb-backup-empty-actions">
                  <button type="button" className="hob-btn hob-btn-primary" onClick={openBackupForm}>
                    {t("设置备份")}
                  </button>
                  <button type="button" className="sb-link-btn" onClick={onToggleRestore}>
                    {restoreOpen ? t("收起恢复") : t("从备份文件恢复")}
                  </button>
                </div>
              </div>
            ) : (
              renderBackupForm()
            )}
            {restoreOpen ? renderRestorePanel() : null}
          </>
        ) : (
          <>
            <div className="hob-group sb-backup-card">
              <div className="hob-row sb-backup-head">
                <div className="rmain">
                  <div className="sb-backup-summary">{backupSummaryText(view)}</div>
                </div>
                <button
                  type="button"
                  role="switch"
                  className={`tog${backupEnabled ? "" : " off"}`}
                  aria-label={t("定时备份")}
                  aria-checked={backupEnabled}
                  disabled={busy || running}
                  onClick={() => void onToggleMaster()}
                />
              </div>
              <div className="sb-backup-actions">
                <button
                  type="button"
                  className="hob-btn hob-btn-primary"
                  disabled={busy || running}
                  onClick={() => void onRunNow()}
                >
                  {running ? <Icon name="retry" size={14} className="spin" /> : null}
                  {running ? t("正在备份…") : t("立即备份")}
                </button>
                <button
                  type="button"
                  className="hob-btn"
                  disabled={busy || running}
                  onClick={onToggleRestore}
                >
                  {restoreOpen ? t("收起恢复") : t("恢复")}
                </button>
                <button
                  type="button"
                  className="hob-btn"
                  disabled={busy || running}
                  onClick={() => (backupFormOpen ? closeBackupForm() : openBackupForm())}
                >
                  {backupFormOpen ? t("收起设置") : t("修改设置")}
                </button>
              </div>
              {showBackupError ? (
                <div className="badline sb-inline-msg" role="status">
                  {t("最近失败：{error}", { error: view.status.lastError! })}
                  {view.status.lastErrorAt ? `（${fmtWhen(view.status.lastErrorAt)}）` : ""}
                </div>
              ) : null}
              {runFeedback ? (
                <div className={runFeedback.ok ? "okline sb-inline-msg" : "badline sb-inline-msg"} role="status">
                  {runFeedback.text}
                </div>
              ) : null}
              {saveError && !backupFormOpen ? (
                <div className="badline sb-inline-msg" role="status">{saveError}</div>
              ) : null}
            </div>
            {backupFormOpen ? renderBackupForm() : null}
            {restoreOpen ? renderRestorePanel() : null}
          </>
        )}
      </Group> : null}

      {/* 3. 自动清理 */}
      <Group>
        <div className="lbl">{t("自动清理")}</div>
        <div className="hob-group">
          <div className="hob-row sb-cleanup-master">
            <div className="rmain">
              <div className="rname">{t("自动清理")}</div>
            </div>
            <button
              type="button"
              role="switch"
              className={`tog${cleanup.enabled ? "" : " off"}`}
              aria-label={t("自动清理")}
              aria-checked={cleanup.enabled}
              onClick={() => void updateCleanup({ enabled: !cleanup.enabled })}
            />
          </div>

          {cleanup.enabled ? (
            <div className="sb-cleanup-list">
              {/* 任务工作目录 */}
              <div className="sb-cleanup-item">
                <label className="sb-cleanup-check">
                  <input
                    type="checkbox"
                    aria-label={t("{name}自动清理", { name: categoryLabel("jobWork") })}
                    checked={cleanup.jobWork}
                    onChange={() => void updateCleanup({ jobWork: !cleanup.jobWork })}
                  />
                  <span className="sb-cleanup-main">
                    <span className="sb-cleanup-title-row">
                      <span className="sb-cleanup-title">{t("任务工作目录")}</span>
                      {stats ? (
                        <span className="sb-cleanup-size">
                          {fmtBytes(bytesByKey.get("jobWork") ?? 0)}
                        </span>
                      ) : null}
                    </span>
                  </span>
                </label>

                {cleanup.jobWork ? (
                  <>
                    <div className="sb-cleanup-params">
                      <div className="sb-param-row">
                        <span className="sb-param-label">{t("保留天数")}</span>
                        <div className="storage-ctl">
                          <NumberSettingInput
                            value={cleanup.jobWorkDays}
                            min={CLEANUP_JOB_DAYS_MIN}
                            max={CLEANUP_JOB_DAYS_MAX}
                            ariaLabel={t("任务工作目录保留天数")}
                            onCommit={(next) => updateCleanup({ jobWorkDays: Math.round(next) })}
                          />
                          <span className="note">{t("天")}</span>
                        </div>
                      </div>
                      <div className="sb-param-row">
                        <span className="sb-param-label">{t("工作目录合计上限")}</span>
                        <div className="storage-ctl">
                          <NumberSettingInput
                            value={cleanup.jobWorkMaxGb}
                            min={1}
                            max={CLEANUP_JOB_MAX_GB_MAX}
                            ariaLabel={t("工作目录合计上限")}
                            onCommit={(next) => updateCleanup({ jobWorkMaxGb: next })}
                          />
                          <span className="note">GB</span>
                        </div>
                      </div>
                      <div className="sb-param-row">
                        <span className="sb-param-label">{t("磁盘剩余下限")}</span>
                        <div className="storage-ctl">
                          <NumberSettingInput
                            value={cleanup.diskFreeMinPercent}
                            min={CLEANUP_DISK_FREE_MIN}
                            max={CLEANUP_DISK_FREE_MAX}
                            ariaLabel={t("磁盘剩余下限")}
                            onCommit={(next) => updateCleanup({ diskFreeMinPercent: Math.round(next) })}
                          />
                          <span className="note">%</span>
                        </div>
                      </div>
                    </div>

                    {showJobWorkWarning ? (
                      <button type="button" className="sb-row-warn" onClick={jumpToBackup}>
                        <Icon name="alert" size={14} />
                        {t("未备份")}
                      </button>
                    ) : null}
                  </>
                ) : null}
              </div>

              {/* 缓存 */}
              <div className="sb-cleanup-item">
                <label className="sb-cleanup-check">
                  <input
                    type="checkbox"
                    aria-label={t("{name}自动清理", { name: categoryLabel("cache") })}
                    checked={cleanup.cache}
                    onChange={() => void updateCleanup({ cache: !cleanup.cache })}
                  />
                  <span className="sb-cleanup-main">
                    <span className="sb-cleanup-title-row">
                      <span className="sb-cleanup-title">{t("缓存")}</span>
                      {stats ? (
                        <span className="sb-cleanup-size">
                          {fmtBytes(bytesByKey.get("cache") ?? 0)}
                        </span>
                      ) : null}
                    </span>
                    <span className="sb-cleanup-rule">{t("30 天没用过的删")}</span>
                  </span>
                </label>
              </div>

              {/* 迁移留下的旧备份 */}
              <div className="sb-cleanup-item">
                <label className="sb-cleanup-check">
                  <input
                    type="checkbox"
                    aria-label={t("{name}自动清理", { name: categoryLabel("backups") })}
                    checked={cleanup.migrationBackups}
                    onChange={() => void updateCleanup({ migrationBackups: !cleanup.migrationBackups })}
                  />
                  <span className="sb-cleanup-main">
                    <span className="sb-cleanup-title-row">
                      <span className="sb-cleanup-title">{t("迁移留下的旧备份")}</span>
                      {stats ? (
                        <span className="sb-cleanup-size">
                          {fmtBytes(bytesByKey.get("backups") ?? 0)}
                        </span>
                      ) : null}
                    </span>
                    <span className="sb-cleanup-rule">{t("迁移完成 30 天后删")}</span>
                  </span>
                </label>
              </div>
            </div>
          ) : null}
          <div className="sb-cleanup-foot">
            <button
              type="button"
              className="hob-btn"
              disabled={cleaning}
              onClick={() => setConfirmCleanupOpen(true)}
            >
              {cleaning ? t("正在清理…") : t("立即清理")}
            </button>
            {lastResult ? (
              <span className="okline">{cleanupSummaryText(lastResult)}</span>
            ) : stats?.lastCleanup ? (
              <span className="note">
                {t("上次清理：{when} · {summary}", {
                  when: fmtWhen(stats.lastCleanup.at),
                  summary: cleanupSummaryText(stats.lastCleanup),
                })}
              </span>
            ) : null}
          </div>
        </div>
        {cleanupSaveMessage ? <SaveMessage message={cleanupSaveMessage} /> : null}
        {showCleanupError ? (
          <div className="badline" role="status">
            {t("最近失败：{error}", { error: stats!.lastError! })}
            {stats!.lastErrorAt ? `（${fmtWhen(stats!.lastErrorAt)}）` : ""}
          </div>
        ) : null}
      </Group>
      {confirmCleanupOpen ? (
        <DialogShell
          label={t("确认立即清理")}
          title={t("确认立即清理")}
          className="sb-cleanup-dialog"
          onClose={() => setConfirmCleanupOpen(false)}
          onSubmit={(event) => {
            event.preventDefault();
            setConfirmCleanupOpen(false);
            void runStorageCleanup();
          }}
          actions={(
            <>
              <button type="button" className="hob-btn" onClick={() => setConfirmCleanupOpen(false)}>
                {t("取消")}
              </button>
              <button type="submit" className="hob-btn hob-btn-danger">
                {t("确认清理")}
              </button>
            </>
          )}
        >
          <div className="sb-cleanup-confirm-body">
            <p>
              {(() => {
                const targets: string[] = [];
                if (cleanup.jobWork) targets.push(t("任务工作目录中的到期或超额中间产物"));
                if (cleanup.cache) targets.push(t("超过 30 天未使用的缓存或超额缓存"));
                if (cleanup.migrationBackups) targets.push(t("迁移完成超过 30 天的旧备份"));
                return targets.length
                  ? t("将按当前规则立即清理：{targets}。", { targets: targets.join(currentLocale() === "en" ? ", " : "、") })
                  : t("当前未勾选任何自动清理类别，本次不会删除文件。");
              })()}
            </p>
            <p className="note">
              {t("将保留：任务记录与报告、已登记的交付文件、设为保留工作目录的任务、进行中的任务、应用目录、助手工作目录、对话记录、知识库，以及近期或无标记的迁移备份。")}
            </p>
            <p className="note">
              {t("删除后无法撤销，实际释放空间以清理完成结果为准。")}
            </p>
          </div>
        </DialogShell>
      ) : null}
    </>
  );
}
