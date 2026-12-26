// 设置 → 账号：自己的名字、密码、已登录的设备、注销。只在多用户时有；管理别人在「多用户」那一页。
import { useEffect, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import type { DeviceView } from "../../../shared/accounts.ts";
import { accountApi, deviceLabel } from "../account.ts";
import { ApiError } from "../api.ts";
import { AccountExtra } from "../hosted.tsx";
import { Icon } from "../icons.tsx";
import { signOut, updateMe, useApp } from "../store.ts";
import { fmtWhen } from "../util.ts";
import { DialogShell } from "./DialogShell.tsx";
import { LoginLinks } from "./LoginLinks.tsx";
import { PasswordSection } from "./Settings.tsx";
import { Group, PageHead } from "./SettingsParts.tsx";

const messageOf = (error: unknown): string => (error instanceof ApiError ? error.message : String(error));

/** 点了要再确认一下的动作：原地换成「确认 / 取消」。 */
export function Confirm({ label, ask, confirm, onConfirm }: { label: string; ask: string; confirm: string; onConfirm: () => Promise<void> }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!asking) return <button type="button" className="del" onClick={() => setAsking(true)}>{label}</button>;
  return (
    <span className="dev-actions">
      <span className="note">{ask}</span>
      <button type="button" className="hob-btn hob-btn-sm" disabled={busy} onClick={() => setAsking(false)}>{t("取消")}</button>
      <button type="button" className="hob-btn hob-btn-sm hob-btn-danger" disabled={busy} onClick={() => { setBusy(true); void onConfirm().finally(() => { setBusy(false); setAsking(false); }); }}>{confirm}</button>
    </span>
  );
}

export function AccountSection() {
  const { me } = useApp();
  const [name, setName] = useState(me?.name ?? "");
  const [devices, setDevices] = useState<DeviceView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [password, setPassword] = useState("");
  const run = async (work: () => Promise<void>) => { setError(null); try { await work(); } catch (e) { setError(messageOf(e)); } };
  useEffect(() => { void run(async () => { setDevices(await accountApi.devices()); }); }, []);
  const saveName = () => {
    const next = name.trim();
    if (!next || next === me?.name) { setName(me?.name ?? ""); return; }
    void run(async () => { await accountApi.rename(next); updateMe({ name: next }); });
  };

  return (
    <>
      <PageHead title={t("账号")} desc={me?.email || undefined} actions={<button type="button" className="hob-btn" onClick={() => void run(signOut)}>{t("退出登录")}</button>} />
      {error ? <div className="err" role="alert">{error}</div> : null}
      <Group>
        <label className="lbl" htmlFor="account-name">{t("名字")}</label>
        <div className="field"><input id="account-name" maxLength={60} autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} onBlur={saveName} onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur(); }} /></div>
        <div className="note">{t("仅用于标识账号。助手使用的称呼请在通用设置中填写。")}</div>
      </Group>
      {/* 只用第三方登录的人没有密码可改 */}
      {me?.hasPassword === false ? null : <Group>
        <div className="formcard">
          <PasswordSection onDone={setNotice} />
          {notice ? <div className="note okline" role="status">{notice}</div> : null}
        </div>
        <div className="note">{t("修改密码后，其他设备需重新登录。")}</div>
      </Group>}
      <LoginLinks />
      <Group>
        <div className="lbl">{t("已登录的设备")}</div>
        <div className="hob-group devices">
          {(devices ?? []).map((device) => (
            <div className="hob-row dev" key={device.id}>
              <span className="hob-row-ic"><Icon name={device.kind === "ios" ? "phone" : "monitor"} size={16} /></span>
              <span className="n">{deviceLabel(device)}</span>
              <span className="tm">{device.current ? t("当前设备") : fmtWhen(device.lastSeenAt)}</span>
              <span className="sp" />
              {device.current ? null : <Confirm label={t("退出")} ask={t("退出该设备的登录？")} confirm={t("退出")} onConfirm={() => run(async () => { await accountApi.endDevice(device.id); setDevices(await accountApi.devices()); })} />}
            </div>
          ))}
        </div>
      </Group>
      <AccountExtra />
      {me?.role === "owner" ? null : (
        <Group>
          <div className="lbl">{t("注销账号")}</div>
          <div className="ctl"><span className="note">{t("助手、对话、文件和设置将从服务器永久删除，无法恢复。")}</span><span className="sp" /><button type="button" className="hob-btn hob-btn-danger" onClick={() => setLeaving(true)}>{t("注销账号")}</button></div>
        </Group>
      )}
      {leaving ? (
        <DialogShell
          label={t("注销账号")} title={t("注销账号")} onClose={() => setLeaving(false)}
          onSubmit={(e) => { e.preventDefault(); void run(async () => { await accountApi.deleteAccount(password); location.reload(); }); }}
          actions={<><button type="button" className="hob-btn" onClick={() => setLeaving(false)}>{t("取消")}</button><button type="submit" className="hob-btn hob-btn-danger">{t("永久删除")}</button></>}
        >
          <p className="note">{t("助手、对话、文件和设置将从服务器永久删除，无法恢复。")}</p>
          {me?.hasPassword === false ? null : <>
            <label className="lbl" htmlFor="account-leave-password">{t("输入登录密码以确认")}</label>
            <div className="field"><input id="account-leave-password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} /></div>
          </>}
          {error ? <div className="err" role="alert">{error}</div> : null}
        </DialogShell>
      ) : null}
    </>
  );
}
