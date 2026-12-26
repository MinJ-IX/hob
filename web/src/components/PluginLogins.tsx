import { useEffect, useRef, useState } from "react";
import type { PluginLoginView } from "../../../shared/types.ts";
import { t } from "../../../shared/i18n.ts";
import { copyText } from "../clipboard.ts";
import { Icon } from "../icons.tsx";
import { deletePluginLogin, loadPluginLoginSecret, savePluginLogin } from "../store.ts";
import { hostOf } from "../../../shared/passwords.ts";
import { copySecretWithAutoClear, parseCsv } from "./password-utils.ts";
import { useMenu } from "./use-menu.ts";

export interface LoginData { service: string; logins: PluginLoginView[]; folders: string[] }
/** others：这条登录除第一个以外的网址，表单里不改，保存时原样带回去（保存是整份替换，不带就删掉了） */
export interface LoginEdit { id: string; name: string; folder: string; uri: string; others?: string[]; username: string; password: string; totp: string; notes: string }
interface ImportRow { name: string; uri: string; username: string; password: string; folder?: string; totp?: string; notes?: string }

export function buildEditSavePayload(service: string, edit: LoginEdit) {
  return {
    id: edit.id,
    service,
    name: edit.name,
    uris: [...(edit.uri ? [edit.uri] : []), ...(edit.others ?? [])],
    username: edit.username,
    password: edit.password,
    folder: edit.folder,
    totp: edit.totp,
    notes: edit.notes,
  };
}

export function buildImportSavePayload(service: string, row: ImportRow) {
  return {
    service,
    name: row.name,
    uris: row.uri ? [row.uri] : [],
    username: row.username,
    password: row.password,
    ...(row.folder ? { folder: row.folder } : {}),
    ...(row.totp ? { totp: row.totp } : {}),
    ...(row.notes ? { notes: row.notes } : {}),
  };
}

export function LoginEditForm({ edit, canSave = true, onChange, onSave, onCancel }: { edit: LoginEdit; canSave?: boolean; onChange: (next: LoginEdit) => void; onSave: () => void; onCancel: () => void }) {
  return <div className="plugin-login-edit">
    <label className="lbl">{t("名称")}<input className="field" value={edit.name} onChange={event => onChange({ ...edit, name: event.target.value })} /></label>
    <label className="lbl">{t("文件夹")}<input className="field" value={edit.folder} onChange={event => onChange({ ...edit, folder: event.target.value })} /></label>
    <label className="lbl">{t("网址")}<input className="field" value={edit.uri} onChange={event => onChange({ ...edit, uri: event.target.value })} /></label>
    <label className="lbl">{t("用户名")}<input className="field" value={edit.username} onChange={event => onChange({ ...edit, username: event.target.value })} /></label>
    <label className="lbl">{t("密码")}<input className="field" type="password" value={edit.password} onChange={event => onChange({ ...edit, password: event.target.value })} /></label>
    <label className="lbl">{t("两步验证密钥")}<input className="field" type="password" value={edit.totp} onChange={event => onChange({ ...edit, totp: event.target.value })} /></label>
    <label className="lbl">{t("备注")}<textarea className="field" rows={2} value={edit.notes} onChange={event => onChange({ ...edit, notes: event.target.value })} /></label>
    <div className="plugin-actions"><button className="hob-btn hob-btn-primary" type="button" disabled={!canSave} onClick={onSave}>{t("保存")}</button><button className="hob-btn" type="button" onClick={onCancel}>{t("取消")}</button></div>
  </div>;
}

export async function fetchEditSecret(
  loadSecret: () => Promise<{ password: string; totp?: string; notes?: string }>,
): Promise<{ ok: true; value: { password: string; totp: string; notes: string } } | { ok: false; error: string }> {
  try {
    const value = await loadSecret();
    return { ok: true, value: { password: value.password, totp: value.totp ?? "", notes: value.notes ?? "" } };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function parseLoginCsv(text: string): ImportRow[] {
  const rows = parseCsv(text);
  const header = rows.shift()?.map(value => value.trim().replace(/^\uFEFF/, "").toLowerCase()) ?? [];
  const index = (...names: string[]) => names.map(name => header.indexOf(name)).find(value => value >= 0) ?? -1;
  const name = index("name", "title");
  const uri = index("login_uri", "url");
  const username = index("login_username", "username");
  const password = index("login_password", "password");
  const folder = index("folder");
  const totp = index("login_totp", "totp", "otpauth");
  const notes = index("notes", "note");
  if (name < 0 || uri < 0 || username < 0 || password < 0) return [];
  return rows.flatMap(row => {
    const value = (at: number) => at >= 0 ? String(row[at] ?? "").trim() : "";
    const result = { name: value(name), uri: value(uri), username: value(username), password: value(password), ...(folder >= 0 && value(folder) ? { folder: value(folder) } : {}), ...(totp >= 0 && value(totp) ? { totp: value(totp) } : {}), ...(notes >= 0 && value(notes) ? { notes: value(notes) } : {}) };
    return result.name && result.password ? [result] : [];
  });
}

function duplicate(row: ImportRow, logins: PluginLoginView[]): boolean {
  return logins.some(login => login.name === row.name && login.username === row.username && login.uris.includes(row.uri));
}

/** browse：登录存在 Hob 自己这里（自带密码库），这页就是管理它们的地方，直接列出；存在外部密码管理器里的，用户在那边管理，这里只按搜索显示。 */
export function PluginLogins({ id, data, canSave, canDelete, browse, reload }: { id: string; data: LoginData; canSave: boolean; canDelete: boolean; browse: boolean; reload: () => Promise<void> }) {
  const [query, setQuery] = useState("");
  const [edit, setEdit] = useState<LoginEdit | null>(null);
  const [editSecretReady, setEditSecretReady] = useState(false);
  const activeEditId = useRef<string | null>(null);
  const [secretId, setSecretId] = useState<string | null>(null);
  const [passwords, setPasswords] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState("");
  const [imported, setImported] = useState<ImportRow[] | null>(null);
  const [limit, setLimit] = useState(20);
  const [importing, setImporting] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const menu = useMenu();
  const timers = useRef<number[]>([]);

  useEffect(() => () => timers.current.forEach(timer => window.clearTimeout(timer)), []);
  const showNotice = (value: string) => {
    setNotice(value);
    const timer = window.setTimeout(() => setNotice(""), 4000);
    timers.current.push(timer);
  };
  const secret = async (login: PluginLoginView, copy = false) => {
    setSecretId(login.id);
    try {
      const value = await loadPluginLoginSecret(id, login.id, data.service);
      setPasswords(current => ({ ...current, [login.id]: value.password }));
      const displayTimer = window.setTimeout(() => setPasswords(current => { const next = { ...current }; delete next[login.id]; return next; }), 10_000);
      timers.current.push(displayTimer);
      if (copy) await copySecretWithAutoClear(value.password, showNotice);
    } catch (error) { showNotice(error instanceof Error ? error.message : String(error)); }
    finally { setSecretId(null); }
  };
  const beginEdit = async (login: PluginLoginView) => {
    menu.close();
    activeEditId.current = login.id;
    setEditSecretReady(false);
    setEdit({ id: login.id, name: login.name, folder: login.folder ?? "", uri: login.uris[0] ?? "", others: login.uris.slice(1), username: login.username, password: "", totp: "", notes: "" });
    const result = await fetchEditSecret(() => loadPluginLoginSecret(id, login.id, data.service));
    if (activeEditId.current !== login.id) return;
    if (result.ok) {
      setEdit(current => current?.id === login.id ? { ...current, ...result.value } : current);
      setEditSecretReady(true);
    } else {
      setEditSecretReady(false);
      showNotice(result.error);
    }
  };
  const cancelEdit = () => {
    activeEditId.current = null;
    setEditSecretReady(false);
    setEdit(null);
  };
  const saveEdit = async () => {
    if (!edit || !editSecretReady) return;
    try {
      await savePluginLogin(id, buildEditSavePayload(data.service, edit));
      cancelEdit(); await reload(); showNotice(t("已保存"));
    } catch (error) { showNotice(error instanceof Error ? error.message : String(error)); }
  };
  const remove = async (login: PluginLoginView) => {
    menu.close();
    if (!window.confirm(t("删除登录「{name}」？", { name: login.name }))) return;
    try { await deletePluginLogin(id, login.id, data.service); await reload(); showNotice(t("已删除")); }
    catch (error) { showNotice(error instanceof Error ? error.message : String(error)); }
  };
  const readFile = async (selected: File) => {
    const rows = parseLoginCsv(await selected.text());
    const existing = rows.filter(row => duplicate(row, data.logins)).length;
    setImported(rows);
    showNotice(t("认出 {n} 条，{m} 条已存在会跳过", { n: rows.length, m: existing }));
  };
  const doImport = async () => {
    if (!imported?.length) return;
    setImporting(true);
    try {
      let saved = 0;
      for (const row of imported) {
        if (duplicate(row, data.logins)) continue;
        await savePluginLogin(id, buildImportSavePayload(data.service, row));
        saved++;
      }
      setImported(null); await reload(); showNotice(t("导入了 {n} 条", { n: saved }));
    } catch (error) { showNotice(error instanceof Error ? error.message : String(error)); }
    finally { setImporting(false); }
  };
  const filtered = data.logins.filter(login => [login.name, login.username, ...login.uris].some(value => value.toLowerCase().includes(query.trim().toLowerCase())));
  const nameCounts = new Map<string, number>();
  for (const login of filtered) nameCounts.set(login.name, (nameCounts.get(login.name) ?? 0) + 1);
  const row = (login: PluginLoginView) => {
    const shownPassword = passwords[login.id];
    const detail = login.uris[0] ? hostOf(login.uris[0]) : login.username || t("无用户名");
    const moreLabel = (nameCounts.get(login.name) ?? 0) > 1
      ? t("更多：{name}（{detail}）", { name: login.name, detail })
      : t("更多：{name}", { name: login.name });
    return <div className="plugin-login-wrap" key={login.id}>
      <div className="plugin-login-row">
        <span className="plugin-login-avatar">{login.name.slice(0, 1).toUpperCase() || "?"}</span>
        <div className="plugin-login-info"><div className="plugin-login-name">{login.name}</div><div className={`plugin-login-meta${shownPassword ? " secret" : ""}`}>{shownPassword ?? `${login.username || t("无用户名")} · ${login.uris[0] ? hostOf(login.uris[0]) : t("无网址")}`}</div></div>
        {login.folder ? <span className="plugin-login-folder">{login.folder}</span> : null}
        {login.hasPasskey ? <span className="plugin-login-folder">{t("通行密钥")}</span> : null}
        <button className="hob-icon-btn" type="button" title={moreLabel} aria-label={moreLabel} onClick={event => menu.toggle(login.id, event.currentTarget)}><Icon name="more" size={16} /></button>
      </div>
      {edit?.id === login.id ? <LoginEditForm edit={edit} canSave={editSecretReady} onChange={setEdit} onSave={() => void saveEdit()} onCancel={cancelEdit} /> : null}
    </div>;
  };
  const menuLogin = menu.menu ? data.logins.find(login => login.id === menu.menu?.id) : undefined;
  return <section className="plugin-section plugin-logins">
    <div className="plugin-login-status"><span className="plugin-login-status-text"><span className="plugin-login-status-dot" />{t("已开启")} <span className="plugin-login-count">· {t("{n} 个登录", { n: data.logins.length })}</span></span>{canSave ? <><input ref={file} className="plugin-file-input" type="file" accept=".csv,text/csv" onChange={event => { const selected = event.target.files?.[0]; event.target.value = ""; if (selected) void readFile(selected); }} /><button className="hob-btn plugin-login-import" type="button" onClick={() => file.current?.click()}>{t("从别处导入")}</button></> : null}</div>
    <div className="plugin-login-heading"><h2>{t("已保存的登录 {n} 个", { n: filtered.length })}</h2><label className="plugin-login-search"><Icon name="search" size={15} /><input aria-label={t("搜索名称、用户名或网址")} value={query} onChange={event => { setQuery(event.target.value); setLimit(20); }} placeholder={t("搜索名称、用户名或网址")} /></label></div>
    {imported ? <div className="plugin-import-preview"><div>{t("认出 {n} 条，{m} 条已存在会跳过", { n: imported.length, m: imported.filter(row => duplicate(row, data.logins)).length })}</div><div className="plugin-actions"><button className="hob-btn hob-btn-primary" type="button" disabled={importing} onClick={() => void doImport()}>{t("确认导入")}</button><button className="hob-btn" type="button" disabled={importing} onClick={() => setImported(null)}>{t("取消")}</button></div></div> : null}
    {!browse && !query.trim() ? (data.logins.length ? <div className="plugin-empty-login">{t("输入名称、用户名或网址，查找要看的登录。")}</div> : <div className="plugin-empty-login">{t("暂无已保存的登录")}</div>)
      : filtered.length ? <><div className="plugin-login-list">{filtered.slice(0, limit).map(row)}</div>{filtered.length > limit ? <button className="hob-btn plugin-login-more" type="button" onClick={() => setLimit(value => value + 20)}>{t("再显示 {n} 个", { n: Math.min(20, filtered.length - limit) })}</button> : null}</> : <div className="plugin-empty-login">{query ? t("没有匹配的登录") : t("暂无已保存的登录")}</div>}
    {notice ? <div className="plugin-login-notice" role="status">{notice}</div> : null}
    {menuLogin && <div className="plugin-login-menu plugin-menu" ref={menu.box}><button type="button" onClick={() => { menu.close(); void secret(menuLogin); }}>{t("显示密码")}</button><button type="button" onClick={() => { menu.close(); void secret(menuLogin, true); }}>{t("复制密码")}</button><button type="button" onClick={() => { menu.close(); void copyText(menuLogin.username).then(ok => showNotice(ok ? t("已复制用户名") : t("复制失败，请检查浏览器的剪贴板权限。"))); }}>{t("复制用户名")}</button>{canSave ? <button type="button" onClick={() => void beginEdit(menuLogin)}>{t("编辑")}</button> : null}{canDelete ? <button type="button" className="danger" onClick={() => void remove(menuLogin)}>{t("删除")}</button> : null}</div>}
    {secretId ? <span className="plugin-login-loading" aria-live="polite">{t("正在读取密码…")}</span> : null}
  </section>;
}
