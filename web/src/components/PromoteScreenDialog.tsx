import { useState, type FormEvent } from "react";
import type { DesktopScreenMeta } from "../../../shared/types.ts";
import { t } from "../../../shared/i18n.ts";
import { promoteDesktopScreen } from "../desktop-screens.ts";
import { DialogShell } from "./DialogShell.tsx";

export function PromoteScreenDialog({
  screen,
  onClose,
  onPromoted,
}: {
  screen: DesktopScreenMeta;
  onClose: () => void;
  onPromoted: (updated: DesktopScreenMeta) => void;
}) {
  const [name, setName] = useState(screen.name ?? "");
  const [purpose, setPurpose] = useState(screen.purpose ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const trimmedName = name.trim();
    if (!trimmedName || [...trimmedName].length > 40) {
      setError(t("长期屏幕名称须为 1–40 字。"));
      return;
    }
    const trimmedPurpose = purpose.trim();
    if ([...trimmedPurpose].length > 120) {
      setError(t("屏幕用途说明不能超过 120 字。"));
      return;
    }
    setBusy(true);
    setError("");
    try {
      const payload = trimmedPurpose
        ? { name: trimmedName, purpose: trimmedPurpose }
        : screen.purpose
          ? { name: trimmedName, purpose: null }
          : { name: trimmedName };
      const result = await promoteDesktopScreen(screen.id, payload);
      onPromoted(result.screen);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <DialogShell
      className="desktop-promote-dialog"
      label={t("转为长期屏幕")}
      title={t("转为长期屏幕")}
      noValidate
      onClose={() => { if (!busy) onClose(); }}
      onSubmit={(event) => void submit(event)}
      actions={
        <>
          <button type="button" className="hob-btn" disabled={busy} onClick={onClose}>
            {t("取消")}
          </button>
          <button type="submit" className="hob-btn hob-btn-primary" disabled={busy}>
            {busy ? t("正在处理…") : t("转为长期")}
          </button>
        </>
      }
    >
      <div className="gcreate-note">
        {t("保留当前浏览器登录态、标签页与文件，不再随任务或会话结束自动清理。")}
      </div>
      <label className="gcreate-field">
        <span>{t("名称")}</span>
        <input
          value={name}
          maxLength={40}
          disabled={busy}
          autoFocus
          placeholder={t("1–40 字，如「常用登录工作台」")}
          onChange={(event) => {
            setName(event.target.value);
            if (error) setError("");
          }}
        />
      </label>
      <label className="gcreate-field">
        <span>{t("用途")}</span>
        <input
          value={purpose}
          maxLength={120}
          disabled={busy}
          placeholder={t("如「日常浏览、保存登录态」（选填）")}
          onChange={(event) => {
            setPurpose(event.target.value);
            if (error) setError("");
          }}
        />
      </label>
      {error ? <div className="gcreate-error" role="alert">{error}</div> : null}
    </DialogShell>
  );
}
