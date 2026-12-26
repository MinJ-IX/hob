// 设置 → 密码：列表、详情、添加与编辑、导入导出、最近删除，以及登录填写设置和其他密码管理器。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { PasswordInput, PasswordsView, PasswordView, PluginView } from "../../../shared/types.ts";
import { t, tIn } from "../../../shared/i18n.ts";
import { hostOf, loginKeys } from "../../../shared/passwords.ts";
import { Icon } from "../icons.tsx";
import { Avatar } from "../sprites.tsx";
import {
  closeSub,
  deletePassword,
  exportPasswords,
  importPasswords,
  importPasswordsFromPlugin,
  loadPasswords,
  loadPluginLogins,
  loadPlugins,
  openPlugins,
  openSub,
  patchPlugin,
  removePluginLoginAuto,
  restorePassword,
  savePassword,
  saveSettings,
  useApp,
} from "../store.ts";
import { DialogShell } from "./DialogShell.tsx";
import { EmptyState, FilterEmpty } from "./EmptyState.tsx";
import { ErrorState } from "./ErrorState.tsx";
import { PasswordDetailView } from "./PasswordDetail.tsx";
import { PasswordForm, buildPasswordPayload, type PasswordFormValues } from "./PasswordForm.tsx";
import { PluginBadge, PluginIcon } from "./Plugins.tsx";
import { pluginName, pluginOverallStatus } from "./plugin-meta.ts";
import { Select } from "./Select.tsx";
import { Group, PageHead, SubBack } from "./SettingsParts.tsx";
import { DelayedSkeleton } from "./Skeleton.tsx";
import { useMenu } from "./use-menu.ts";
import {
  csvSourceLabel,
  daysLeftBeforePurge,
  parsePasswordCsv,
  type ParsedPasswordCsv,
} from "./password-utils.ts";
import "./passwords.css";

function chosenAssistantsSummary(names: string[], total: number): string {
  if (total > 0 && names.length === total) return t("全部助手");
  if (names.length === 0) return t("未选择");
  return names.length <= 3 ? names.join(t("、")) : t("{n} 位助手", { n: names.length });
}

function downloadCsvFile(filename: string, content: string): void {
  const blob = new Blob([content], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 列表里一行密码：首字头像、名称、用户名 · 网站、验证码/通行密钥小图标与右箭头。 */
export function PasswordListRow({
  item,
  onOpen,
}: {
  item: PasswordView;
  onOpen: (item: PasswordView) => void;
}) {
  const site = item.uris[0] ? hostOf(item.uris[0]) : "";
  const subParts = [item.username || t("无用户名"), site].filter(Boolean);
  return (
    <button type="button" className="hob-row pw-row" onClick={() => onOpen(item)}>
      <span className="pw-avatar" aria-hidden="true">
        {item.name.slice(0, 1).toUpperCase() || "?"}
      </span>
      <span className="pw-row-main">
        <span className="pw-row-name">{item.name}</span>
        <span className="pw-row-sub">{subParts.join(" · ")}</span>
      </span>
      {item.hasTotp || item.hasPasskey ? (
        <span className="pw-badges">
          {item.hasTotp ? (
            <span className="pw-badge-ic" title={t("已保存两步验证码")}>
              <Icon name="clock" size={13} />
              <span className="pw-sr-only">{t("已保存两步验证码")}</span>
            </span>
          ) : null}
          {item.hasPasskey ? (
            <span className="pw-badge-ic" title={t("已保存通行密钥")}>
              <Icon name="key" size={13} />
              <span className="pw-sr-only">{t("已保存通行密钥")}</span>
            </span>
          ) : null}
        </span>
      ) : null}
      <Icon name="chev" size={15} className="hob-row-chevron" />
    </button>
  );
}

function PasswordImportDialog({
  existingLogins,
  onClose,
  onImported,
}: {
  existingLogins: PasswordView[];
  onClose: () => void;
  onImported: (result: { added: number; skipped: number }) => Promise<void>;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [fileName, setFileName] = useState("");
  const [parsed, setParsed] = useState<ParsedPasswordCsv | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const existing = useMemo(() => new Set(existingLogins.flatMap(loginKeys)), [existingLogins]);
  const isDuplicate = (row: PasswordInput) => loginKeys(row).some((key) => existing.has(key));
  const duplicateCount = parsed ? parsed.rows.filter(isDuplicate).length : 0;
  const freshCount = parsed ? parsed.rows.length - duplicateCount : 0;

  const readFile = async (selected: File) => {
    setError(null);
    setFileName(selected.name);
    try {
      const text = await selected.text();
      const result = parsePasswordCsv(text);
      if (result.rows.length === 0) {
        setParsed(null);
        setError(t("未能从这个文件识别出可导入的密码记录，请确认是 Bitwarden、Chrome、Safari、Firefox 或 1Password 导出的 CSV 文件。"));
        return;
      }
      setParsed(result);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  const runImport = async () => {
    if (!parsed || !parsed.rows.length || busy) return;
    setBusy(true);
    setError(null);
    try {
      const toSend: PasswordInput[] = parsed.rows.filter((row) => !isDuplicate(row));
      if (toSend.length === 0) {
        await onImported({ added: 0, skipped: parsed.rows.length });
        return;
      }
      // 服务端单次上限 5000 条，分批提交避免超限
      let added = 0;
      let skipped = duplicateCount;
      for (let i = 0; i < toSend.length; i += 5000) {
        const res = await importPasswords(toSend.slice(i, i + 5000));
        added += res.added;
        skipped += res.skipped;
      }
      await onImported({ added, skipped });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      setBusy(false);
    }
  };

  return (
    <DialogShell
      label={t("导入密码")}
      title={t("导入密码")}
      onClose={onClose}
      onSubmit={(event) => {
        event.preventDefault();
        void runImport();
      }}
      actions={
        <>
          <button type="button" className="hob-btn" disabled={busy} onClick={onClose}>
            {t("取消")}
          </button>
          <button
            type="submit"
            className="hob-btn hob-btn-primary"
            disabled={busy || !parsed || parsed.rows.length === 0}
          >
            {busy ? t("正在导入…") : t("导入")}
          </button>
        </>
      }
    >
      <input
        ref={fileRef}
        type="file"
        accept=".csv,text/csv"
        hidden
        onChange={(event) => {
          const selected = event.target.files?.[0];
          event.target.value = "";
          if (selected) void readFile(selected);
        }}
      />
      {!parsed ? (
        <div className="pw-import-drop">
          <Icon name="upload" size={22} />
          <div className="sline">{t("选择从 Bitwarden、Chrome、Safari、Firefox 或 1Password 导出的 CSV 文件。")}</div>
          <button type="button" className="hob-btn" onClick={() => fileRef.current?.click()}>
            {t("选择 CSV 文件")}
          </button>
        </div>
      ) : (
        <div className="pw-import-summary">
          <div className="lblrow">
            <span className="sline">{fileName}</span>
            <button type="button" className="link" disabled={busy} onClick={() => fileRef.current?.click()}>
              {t("重新选择")}
            </button>
          </div>
          <div className="pw-import-stats">
            <div className="pw-import-stat">
              <strong>{csvSourceLabel(parsed.source)}</strong>
              <span>{t("来源格式")}</span>
            </div>
            <div className="pw-import-stat">
              <strong>{parsed.rows.length}</strong>
              <span>{t("识别到条目")}</span>
            </div>
            <div className="pw-import-stat">
              <strong>{freshCount}</strong>
              <span>{t("将新增")}</span>
            </div>
            <div className="pw-import-stat">
              <strong>{duplicateCount}</strong>
              <span>{t("已存在并跳过")}</span>
            </div>
          </div>
          <div className="pw-import-preview-list">
            {parsed.rows.slice(0, 5).map((row, index) => {
              const dup = isDuplicate(row);
              return (
                <div className={`pw-import-preview-row${dup ? " dup" : ""}`} key={`${row.name}:${row.username}:${index}`}>
                  <span className="name">{row.name}</span>
                  <span className="sub">
                    {dup ? t("已存在") : [row.username, row.uris[0] ? hostOf(row.uris[0]) : ""].filter(Boolean).join(" · ")}
                  </span>
                </div>
              );
            })}
            {parsed.rows.length > 5 ? (
              <div className="note">{t("另有 {n} 条记录", { n: parsed.rows.length - 5 })}</div>
            ) : null}
          </div>
        </div>
      )}
      {error ? <div className="err" role="alert">{error}</div> : null}
    </DialogShell>
  );
}

function PasswordExportDialog({
  count,
  onClose,
  onDone,
}: {
  count: number;
  onClose: () => void;
  onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const runExport = async () => {
    setBusy(true);
    setError(null);
    try {
      const csv = await exportPasswords();
      downloadCsvFile("hob-passwords.csv", csv);
      onDone();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      setBusy(false);
    }
  };

  return (
    <DialogShell
      label={t("导出密码")}
      title={t("导出密码")}
      onClose={onClose}
      onSubmit={(event) => {
        event.preventDefault();
        void runExport();
      }}
      actions={
        <>
          <button type="button" className="hob-btn" disabled={busy} onClick={onClose}>
            {t("取消")}
          </button>
          <button type="submit" className="hob-btn hob-btn-primary" disabled={busy}>
            {busy ? t("正在导出…") : t("导出 CSV")}
          </button>
        </>
      }
    >
      <p className="sline">
        {t("将导出全部 {n} 条密码记录为 CSV 文件。导出文件没有加密，拿到文件的人可以查看全部密码和两步验证密钥，请妥善保管并在使用后及时删除。通行密钥无法写入 CSV，不包含在内。", { n: count })}
      </p>
      {error ? <div className="err" role="alert">{error}</div> : null}
    </DialogShell>
  );
}

function PasswordsDeletedView({
  deleted,
  onReload,
  onNotify,
}: {
  deleted: PasswordView[];
  onReload: () => Promise<void>;
  onNotify: (text: string) => void;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);

  const handleRestore = async (item: PasswordView) => {
    setBusyId(item.id);
    try {
      await restorePassword(item.id);
      await onReload();
      onNotify(t("已恢复「{name}」", { name: item.name }));
    } catch (caught) {
      onNotify(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusyId(null);
    }
  };

  const handlePurge = async (item: PasswordView) => {
    if (!window.confirm(t("彻底删除「{name}」？删除后无法恢复。", { name: item.name }))) return;
    setBusyId(item.id);
    try {
      await deletePassword(item.id, true);
      await onReload();
      onNotify(t("已彻底删除"));
    } catch (caught) {
      onNotify(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <>
      <SubBack label={tIn("设置", "密码")} />
      <PageHead
        title={t("最近删除")}
        desc={t("删除的密码保留 30 天，到期后自动彻底删除。")}
      />
      {deleted.length === 0 ? (
        <EmptyState icon="trash" title={t("最近删除为空")} />
      ) : (
        <Group>
          <div className="group-card pw-list">
            {deleted.map((item) => {
              const days = daysLeftBeforePurge(item.deletedAt);
              const site = item.uris[0] ? hostOf(item.uris[0]) : "";
              const meta = [t("还剩 {n} 天", { n: days }), item.username || t("无用户名"), site].filter(Boolean).join(" · ");
              const busy = busyId === item.id;
              return (
                <div className="pw-del-row" key={item.id}>
                  <span className="pw-avatar" aria-hidden="true">
                    {item.name.slice(0, 1).toUpperCase() || "?"}
                  </span>
                  <div className="pw-row-main">
                    <div className="pw-row-name">{item.name}</div>
                    <div className="pw-row-sub">{meta}</div>
                  </div>
                  <div className="pw-del-acts">
                    <button
                      type="button"
                      className="hob-btn"
                      disabled={busy}
                      onClick={() => void handleRestore(item)}
                    >
                      {t("恢复")}
                    </button>
                    <button
                      type="button"
                      className="hob-btn hob-btn-danger-quiet"
                      disabled={busy}
                      onClick={() => void handlePurge(item)}
                    >
                      {t("彻底删除")}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </Group>
      )}
    </>
  );
}

export function PasswordsSection() {
  const s = useApp();
  const sub = s.sub;
  const [data, setData] = useState<PasswordsView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [plugins, setPlugins] = useState<PluginView[] | null>(null);
  const [externalCounts, setExternalCounts] = useState<Record<string, number>>({});
  const [query, setQuery] = useState("");
  const [folderFilter, setFolderFilter] = useState<string>("all");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const toastTimer = useRef<number | null>(null);
  const menu = useMenu("right");

  const notify = useCallback((message: string) => {
    setToast(message);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 4000);
  }, []);

  useEffect(() => () => {
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
  }, []);

  const reload = useCallback(async () => {
    setLoadError(null);
    try {
      const next = await loadPasswords();
      setData(next);
    } catch (caught) {
      setLoadError(caught instanceof Error ? caught.message : String(caught));
    }
  }, []);

  const reloadPlugins = useCallback(async () => {
    try {
      const view = await loadPlugins();
      setPlugins(view.plugins);
    } catch {
      /* 插件列表失败不阻塞密码库本身显示 */
    }
  }, []);

  useEffect(() => {
    void reload();
    void reloadPlugins();
  }, [reload, reloadPlugins]);

  const vaultPlugin = useMemo(
    () => plugins?.find((item) => item.plugin.id === "vault") ?? null,
    [plugins],
  );
  const externalManagers = useMemo(
    () => (plugins ?? []).filter((item) => item.plugin.id !== "vault" && Boolean(item.credentialRoles?.length)),
    [plugins],
  );
  const savableExternalManagers = useMemo(
    () => externalManagers.filter((item) => item.credentialRoles?.includes("save")),
    [externalManagers],
  );

  // 为已安装的其他密码管理器拉取条目计数
  useEffect(() => {
    let active = true;
    for (const manager of externalManagers) {
      if (!manager.credentialRoles?.includes("list")) continue;
      void loadPluginLogins(manager.plugin.id)
        .then((res) => {
          if (active) setExternalCounts((cur) => ({ ...cur, [manager.plugin.id]: res.logins.length }));
        })
        .catch(() => undefined);
    }
    return () => { active = false; };
  }, [externalManagers]);

  const filteredLogins = useMemo(() => {
    const logins = data?.logins ?? [];
    const needle = query.trim().toLowerCase();
    return logins.filter((item) => {
      if (folderFilter !== "all" && item.folder !== folderFilter) return false;
      if (!needle) return true;
      return [item.name, item.username, item.folder ?? "", ...item.uris]
        .some((value) => value.toLowerCase().includes(needle));
    });
  }, [data, query, folderFilter]);

  useEffect(() => {
    if (folderFilter !== "all" && data && !data.folders.includes(folderFilter)) {
      setFolderFilter("all");
    }
  }, [data, folderFilter]);

  const patchVault = async (patch: Parameters<typeof patchPlugin>[1], key: string) => {
    setBusyAction(key);
    try {
      const updated = await patchPlugin("vault", patch);
      setPlugins((current) => current ? current.map((item) => (item.plugin.id === "vault" ? updated : item)) : current);
    } catch (caught) {
      notify(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusyAction(null);
    }
  };

  const removeAutoLogin = async (host: string, username: string) => {
    setBusyAction(`auto:${host}:${username}`);
    try {
      const updated = await removePluginLoginAuto("vault", host, username);
      setPlugins((current) => current ? current.map((item) => (item.plugin.id === "vault" ? updated : item)) : current);
    } catch (caught) {
      notify(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusyAction(null);
    }
  };

  const migrateFromPlugin = async (manager: PluginView) => {
    const name = pluginName(manager.manifest, manager.plugin.id);
    if (!window.confirm(t("将「{name}」中的登录复制到这里？原密码管理器中的数据不会被删除。", { name }))) return;
    setBusyAction(`migrate:${manager.plugin.id}`);
    try {
      const result = await importPasswordsFromPlugin(manager.plugin.id);
      await reload();
      notify(
        result.skipped > 0
          ? t("已复制 {added} 条，{skipped} 条已存在并跳过", { added: result.added, skipped: result.skipped })
          : t("已复制 {added} 条登录", { added: result.added }),
      );
    } catch (caught) {
      notify(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusyAction(null);
    }
  };

  const handleCreate = async (values: PasswordFormValues) => {
    setCreating(true);
    setCreateError(null);
    try {
      const res = await savePassword(buildPasswordPayload(values));
      await reload();
      notify(t("已添加密码"));
      openSub({ kind: "passwordDetail", id: res.id, title: values.name.trim() });
    } catch (caught) {
      setCreateError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setCreating(false);
    }
  };

  const toastEl = toast ? <div className="pw-toast" role="status">{toast}</div> : null;

  // 子页：添加新密码
  if (sub?.kind === "passwordNew") {
    return (
      <>
        <PasswordForm
          mode="create"
          backLabel={tIn("设置", "密码")}
          folders={data?.folders ?? []}
          busy={creating}
          error={createError}
          initial={{ name: "", uris: [""], username: "", password: "", totp: "", folder: "", notes: "" }}
          onSubmit={handleCreate}
          onCancel={closeSub}
        />
        {toastEl}
      </>
    );
  }

  // 子页：最近删除
  if (sub?.kind === "passwordsDeleted") {
    return (
      <>
        <PasswordsDeletedView
          deleted={data?.deleted ?? []}
          onReload={reload}
          onNotify={notify}
        />
        {toastEl}
      </>
    );
  }

  // 子页：单条详情
  if (sub?.kind === "passwordDetail") {
    const item = data?.logins.find((entry) => entry.id === sub.id);
    if (!data && !loadError) {
      return (
        <>
          <SubBack label={tIn("设置", "密码")} />
          <DelayedSkeleton count={3} />
        </>
      );
    }
    if (loadError && !data) {
      return (
        <>
          <SubBack label={tIn("设置", "密码")} />
          <ErrorState title={t("密码列表加载失败")} error={loadError} onRetry={() => void reload()} />
        </>
      );
    }
    if (!item) {
      return (
        <>
          <SubBack label={tIn("设置", "密码")} />
          <EmptyState
            icon="lock"
            title={t("未找到这条密码")}
            action={{ label: t("返回密码列表"), onClick: closeSub }}
          />
        </>
      );
    }
    return (
      <>
        <PasswordDetailView
          item={item}
          folders={data?.folders ?? []}
          onReload={reload}
          onNotify={notify}
        />
        {toastEl}
      </>
    );
  }

  const logins = data?.logins ?? [];
  const deletedCount = data?.deleted.length ?? 0;
  const folders = data?.folders ?? [];
  const vaultEnabled = vaultPlugin ? vaultPlugin.plugin.enabled : true;
  const allAssistants = s.assistants ?? [];
  const selectedAssistants = vaultPlugin?.plugin.assistants ?? allAssistants.map((a) => a.id);
  const saveTo = s.settings.settings.general.passwordsSaveTo ?? "";

  return (
    <>
      <PageHead
        title={tIn("设置", "密码")}
        desc={t("助手登录网站时，经确认后由 Hob 填写。助手可以看到已保存的账号，无法查看密码。")}
        actions={
          <div className="pw-head-actions">
            <button
              type="button"
              className="hob-btn hob-btn-primary"
              onClick={() => openSub({ kind: "passwordNew", title: t("添加密码") })}
            >
              {t("添加")}
            </button>
            <button
              type="button"
              className="hob-icon-btn pw-more-btn"
              title={t("更多")}
              aria-label={t("更多")}
              aria-haspopup="menu"
              aria-expanded={Boolean(menu.menu)}
              onClick={(event) => menu.toggle("list", event.currentTarget)}
            >
              <Icon name="more" size={17} />
            </button>
          </div>
        }
      />

      {loadError && !data ? (
        <ErrorState title={t("密码列表加载失败")} error={loadError} onRetry={() => void reload()} />
      ) : !data ? (
        <DelayedSkeleton count={4} />
      ) : logins.length === 0 ? (
        <Group>
          <EmptyState
            icon="lock"
            title={t("暂无密码")}
            action={{
              label: t("添加"),
              onClick: () => openSub({ kind: "passwordNew", title: t("添加密码") }),
            }}
            secondaryAction={{
              label: t("导入"),
              onClick: () => setImportOpen(true),
            }}
          />
        </Group>
      ) : (
        <Group>
          <label className="pw-search">
            <Icon name="search" size={15} />
            <input
              value={query}
              placeholder={t("搜索名称、用户名或网址")}
              aria-label={t("搜索名称、用户名或网址")}
              onChange={(event) => setQuery(event.target.value)}
            />
            {query ? (
              <button
                type="button"
                className="pw-search-clear"
                title={t("清除搜索")}
                aria-label={t("清除搜索")}
                onClick={() => setQuery("")}
              >
                <Icon name="close" size={12} />
              </button>
            ) : null}
          </label>

          {folders.length >= 2 ? (
            <div className="hob-chips pw-folders" role="group" aria-label={t("按文件夹筛选")}>
              <button
                type="button"
                className={`hob-chip${folderFilter === "all" ? " on" : ""}`}
                aria-pressed={folderFilter === "all"}
                onClick={() => setFolderFilter("all")}
              >
                {t("全部")}
              </button>
              {folders.map((folder) => (
                <button
                  type="button"
                  key={folder}
                  className={`hob-chip${folderFilter === folder ? " on" : ""}`}
                  aria-pressed={folderFilter === folder}
                  onClick={() => setFolderFilter(folder)}
                >
                  {folder}
                </button>
              ))}
            </div>
          ) : null}

          {filteredLogins.length > 0 ? (
            <div className="group-card pw-list">
              {filteredLogins.map((item) => (
                <PasswordListRow
                  key={item.id}
                  item={item}
                  onOpen={(entry) => openSub({ kind: "passwordDetail", id: entry.id, title: entry.name })}
                />
              ))}
            </div>
          ) : (
            <FilterEmpty
              onReset={() => {
                setQuery("");
                setFolderFilter("all");
              }}
            />
          )}
        </Group>
      )}

      {vaultPlugin ? (
        <Group>
          <div className="lbl">{t("登录网站时")}</div>
          <div className="group-card settings-card">
            <div className="pw-switch-row">
              <div className="pw-switch-copy">
                <div className="pw-switch-title">{t("让助手使用这里的登录")}</div>
                <div className="pw-switch-desc">{t("开启后，助手可以列出已保存的账号，并在确认后由 Hob 代为填写。")}</div>
              </div>
              <button
                type="button"
                role="switch"
                className={`tog${vaultEnabled ? "" : " off"}`}
                aria-label={t("让助手使用这里的登录")}
                aria-checked={vaultEnabled}
                disabled={busyAction !== null}
                onClick={() => void patchVault({ enabled: !vaultEnabled }, "enabled")}
              />
            </div>

            {vaultEnabled ? (
              <>
                <div className="pw-switch-row">
                  <div className="pw-switch-copy">
                    <div className="pw-switch-title">{t("代填两步验证码")}</div>
                    <div className="pw-switch-desc">{t("开启后，网站需要两步验证码时，Hob 使用这里保存的密钥计算并填写，开启两步验证时也会保存密钥。密码和验证码均由 Hob 保管，默认关闭。")}</div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    className={`tog${vaultPlugin.plugin.fillTotp ? "" : " off"}`}
                    aria-label={t("代填两步验证码")}
                    aria-checked={vaultPlugin.plugin.fillTotp === true}
                    disabled={busyAction !== null}
                    onClick={() => void patchVault({ fillTotp: !vaultPlugin.plugin.fillTotp }, "fillTotp")}
                  />
                </div>

                {vaultPlugin.supportsPasskeys ? (
                  <div className="pw-switch-row">
                    <div className="pw-switch-copy">
                      <div className="pw-switch-title">{t("使用通行密钥")}</div>
                      <div className="pw-switch-desc">{t("开启后，经确认可使用已保存的通行密钥代为登录，并将新添加的通行密钥保存到这里。默认关闭。")}</div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      className={`tog${vaultPlugin.plugin.usePasskeys ? "" : " off"}`}
                      aria-label={t("使用通行密钥")}
                      aria-checked={vaultPlugin.plugin.usePasskeys === true}
                      disabled={busyAction !== null}
                      onClick={() => void patchVault({ usePasskeys: !vaultPlugin.plugin.usePasskeys }, "usePasskeys")}
                    />
                  </div>
                ) : null}

                {allAssistants.length > 0 ? (
                  <div className="pw-sub-block">
                    <div className="pw-sub-head">
                      <span className="pw-switch-title">{t("可用的助手")}</span>
                      <span className="pw-sub-meta">
                        {chosenAssistantsSummary(
                          allAssistants.filter((a) => selectedAssistants.includes(a.id)).map((a) => a.name),
                          allAssistants.length,
                        )}
                      </span>
                    </div>
                    <div className="pw-assistants">
                      {allAssistants.map((assistant) => {
                        const on = selectedAssistants.includes(assistant.id);
                        return (
                          <button
                            type="button"
                            role="switch"
                            key={assistant.id}
                            aria-label={assistant.name}
                            aria-checked={on}
                            title={assistant.name}
                            disabled={busyAction !== null}
                            className={`pw-assistant${on ? " selected" : ""}`}
                            onClick={() => {
                              const next = on
                                ? selectedAssistants.filter((id) => id !== assistant.id)
                                : [...selectedAssistants, assistant.id];
                              void patchVault({ assistants: next }, `assistant:${assistant.id}`);
                            }}
                          >
                            <Avatar assistantId={assistant.id} sprite={assistant.sprite ?? "hob"} size={40} />
                            {on ? (
                              <span className="avatar-check">
                                <Icon name="check" size={11} />
                              </span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                {vaultPlugin.autoLogins?.length ? (
                  <div className="pw-sub-block">
                    <div className="pw-sub-head">
                      <span className="pw-switch-title">{t("不用每次批准的网站")}</span>
                      <span className="pw-sub-meta">{t("{n} 个", { n: vaultPlugin.autoLogins.length })}</span>
                    </div>
                    <div className="pw-auto-list">
                      {vaultPlugin.autoLogins.map((entry) => (
                        <div className="pw-auto-row" key={`${entry.host}:${entry.username}`}>
                          <div className="pw-auto-info">
                            <div className="pw-auto-host">{entry.host}</div>
                            <div className="pw-auto-user">{entry.username}</div>
                          </div>
                          <button
                            type="button"
                            className="pw-link-btn"
                            disabled={busyAction !== null}
                            onClick={() => void removeAutoLogin(entry.host, entry.username)}
                          >
                            {t("改为每次确认")}
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}
              </>
            ) : null}
          </div>
        </Group>
      ) : null}

      <Group>
        <div className="lbl">{t("其他密码管理器")}</div>
        <div className="group-card settings-card">
          {externalManagers.length > 0 ? (
            <>
              {externalManagers.map((manager) => {
                const name = pluginName(manager.manifest, manager.plugin.id);
                const badge = pluginOverallStatus(manager);
                const count = externalCounts[manager.plugin.id];
                const migrating = busyAction === `migrate:${manager.plugin.id}`;
                return (
                  <div className="pw-ext-row" key={manager.plugin.id}>
                    <button
                      type="button"
                      className="pw-ext-open"
                      onClick={() => openPlugins(manager.plugin.id)}
                    >
                      <PluginIcon name={name} id={manager.plugin.id} manifest={manager.manifest} />
                      <div className="pw-ext-info">
                        <div className="pw-ext-name">{name}</div>
                        <div className="pw-ext-meta">
                          {badge ? <PluginBadge badge={badge} /> : null}
                          {badge && count !== undefined ? <span aria-hidden="true">·</span> : null}
                          {count !== undefined ? <span>{t("{n} 个登录", { n: count })}</span> : null}
                        </div>
                      </div>
                    </button>
                    <button
                      type="button"
                      className="hob-btn"
                      disabled={busyAction !== null}
                      onClick={() => void migrateFromPlugin(manager)}
                    >
                      {migrating ? t("正在复制…") : t("复制到这里")}
                    </button>
                  </div>
                );
              })}

              {savableExternalManagers.length > 0 ? (
                <div className="pw-save-to">
                  <span className="pw-save-to-label">{t("新登录存到")}</span>
                  <Select
                    aria-label={t("新登录存到")}
                    align="right"
                    value={savableExternalManagers.some((m) => m.plugin.id === saveTo) ? saveTo : ""}
                    onChange={(next) => {
                      void saveSettings({ general: { passwordsSaveTo: next } }).then((ok) => {
                        if (ok) notify(t("已保存"));
                      });
                    }}
                    options={[
                      { value: "", label: t("自带密码") },
                      ...savableExternalManagers.map((manager) => ({
                        value: manager.plugin.id,
                        label: pluginName(manager.manifest, manager.plugin.id),
                      })),
                    ]}
                  />
                </div>
              ) : null}
            </>
          ) : (
            <div className="pw-ext-row">
              <div className="pw-ext-open" style={{ cursor: "default" }}>
                <div className="plugin-icon">
                  <Icon name="lock" size={20} />
                </div>
                <div className="pw-ext-info">
                  <div className="pw-ext-name">Bitwarden</div>
                  <div className="pw-ext-meta">{t("连接外部密码管理器，与自带密码同时使用。")}</div>
                </div>
              </div>
              <button
                type="button"
                className="hob-btn"
                onClick={() => openPlugins(null, "market")}
              >
                {t("从市场安装")}
              </button>
            </div>
          )}
        </div>
      </Group>

      {menu.menu
        ? createPortal(
            <div className="amenu" role="menu" ref={menu.box}>
              <button
                type="button"
                role="menuitem"
                className="pw-menu-item"
                onClick={() => {
                  menu.close();
                  setImportOpen(true);
                }}
              >
                <span>{t("导入")}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="pw-menu-item"
                disabled={logins.length === 0}
                onClick={() => {
                  menu.close();
                  setExportOpen(true);
                }}
              >
                <span>{t("导出")}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="pw-menu-item"
                onClick={() => {
                  menu.close();
                  openSub({ kind: "passwordsDeleted", title: t("最近删除") });
                }}
              >
                <span>{t("最近删除")}</span>
                {deletedCount > 0 ? <span className="pw-menu-count">{deletedCount}</span> : null}
              </button>
            </div>,
            document.body,
          )
        : null}

      {importOpen ? (
        <PasswordImportDialog
          existingLogins={logins}
          onClose={() => setImportOpen(false)}
          onImported={async (result) => {
            setImportOpen(false);
            await reload();
            notify(
              result.skipped > 0
                ? t("已导入 {added} 条，{skipped} 条已存在并跳过", { added: result.added, skipped: result.skipped })
                : t("已导入 {added} 条登录", { added: result.added }),
            );
          }}
        />
      ) : null}

      {exportOpen ? (
        <PasswordExportDialog
          count={logins.length}
          onClose={() => setExportOpen(false)}
          onDone={() => {
            setExportOpen(false);
            notify(t("已导出密码文件"));
          }}
        />
      ) : null}

      {toastEl}
    </>
  );
}
