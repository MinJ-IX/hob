// 添加和编辑密码共用的表单：支持多网址、生成密码、显示切换、选填两步验证密钥与文件夹、离开未保存确认。
import { useEffect, useMemo, useState } from "react";
import type { PasswordInput } from "../../../shared/types.ts";
import { t } from "../../../shared/i18n.ts";
import { Icon } from "../icons.tsx";
import { generatedPassword } from "./password-utils.ts";
import { Group, PageHead, SaveRow } from "./SettingsParts.tsx";

export interface PasswordFormValues {
  name: string;
  uris: string[];
  username: string;
  password: string;
  totp: string;
  folder: string;
  notes: string;
}

export function buildPasswordPayload(values: PasswordFormValues, id?: string): PasswordInput {
  return {
    ...(id ? { id } : {}),
    name: values.name.trim(),
    uris: values.uris.map((uri) => uri.trim()).filter(Boolean),
    username: values.username.trim(),
    password: values.password,
    folder: values.folder.trim(),
    totp: values.totp.trim(),
    notes: values.notes.trim(),
  };
}

function normalizeForDirty(values: PasswordFormValues): string {
  return JSON.stringify({
    name: values.name.trim(),
    uris: values.uris.map((u) => u.trim()),
    username: values.username.trim(),
    password: values.password,
    totp: values.totp.trim(),
    folder: values.folder.trim(),
    notes: values.notes.trim(),
  });
}

export function PasswordForm({
  mode,
  backLabel,
  initial,
  folders,
  busy = false,
  error = null,
  onSubmit,
  onCancel,
}: {
  mode: "create" | "edit";
  backLabel: string;
  initial: PasswordFormValues;
  folders: string[];
  busy?: boolean;
  error?: string | null;
  onSubmit: (values: PasswordFormValues) => Promise<void>;
  onCancel: () => void;
}) {
  const start: PasswordFormValues = useMemo(
    () => ({ ...initial, uris: initial.uris.length ? [...initial.uris] : [""] }),
    [initial],
  );
  const [values, setValues] = useState<PasswordFormValues>(start);
  const [showPassword, setShowPassword] = useState(false);
  const [showTotp, setShowTotp] = useState(false);

  const initialKey = useMemo(() => normalizeForDirty(start), [start]);
  const dirty = useMemo(() => normalizeForDirty(values) !== initialKey, [values, initialKey]);

  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  const leave = () => {
    if (dirty && !window.confirm(t("修改尚未保存，确定离开？"))) return;
    onCancel();
  };

  const updateUri = (index: number, next: string) => {
    setValues((current) => ({
      ...current,
      uris: current.uris.map((item, idx) => (idx === index ? next : item)),
    }));
  };

  const removeUri = (index: number) => {
    setValues((current) => {
      const next = current.uris.filter((_, idx) => idx !== index);
      return { ...current, uris: next.length ? next : [""] };
    });
  };

  const addUri = () => {
    setValues((current) => ({ ...current, uris: [...current.uris, ""] }));
  };

  const canSave = !busy && values.name.trim().length > 0;

  return (
    <>
      <button type="button" className="subback" onClick={leave}>
        <Icon name="left" size={15} />
        {backLabel}
      </button>
      <PageHead
        title={mode === "create" ? t("添加密码") : t("编辑密码")}
        desc={mode === "create" ? t("保存网站账号和密码，登录时由 Hob 核对网址后代为填写。") : undefined}
      />
      <form
        className="pw-edit-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (canSave) void onSubmit(values);
        }}
      >
        <Group>
          <div className="formcard">
            <label className="pw-field-group">
              <span className="pw-field-label">{t("名称")}</span>
              <input
                className="field"
                required
                placeholder={t("例如：Example 论坛")}
                value={values.name}
                onChange={(event) => setValues((cur) => ({ ...cur, name: event.target.value }))}
              />
            </label>

            <div className="pw-field-group">
              <span className="pw-field-label">{t("网址")}</span>
              <div className="pw-uris">
                {values.uris.map((uri, index) => (
                  <div className="pw-input-row" key={index}>
                    <input
                      className="field"
                      inputMode="url"
                      autoCapitalize="none"
                      spellCheck={false}
                      aria-label={index === 0 ? t("网址") : t("网址 {n}", { n: index + 1 })}
                      placeholder="https://example.com"
                      value={uri}
                      onChange={(event) => updateUri(index, event.target.value)}
                    />
                    {values.uris.length > 1 ? (
                      <button
                        type="button"
                        className="hob-icon-btn pw-icon-act"
                        title={t("移除这个网址")}
                        aria-label={t("移除这个网址")}
                        onClick={() => removeUri(index)}
                      >
                        <Icon name="close" size={14} />
                      </button>
                    ) : null}
                  </div>
                ))}
                <button type="button" className="pw-add-uri" onClick={addUri}>
                  <Icon name="plus" size={14} />
                  {t("添加网址")}
                </button>
              </div>
            </div>

            <label className="pw-field-group">
              <span className="pw-field-label">{t("用户名")}</span>
              <input
                className="field"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder={t("用户名或邮箱")}
                value={values.username}
                onChange={(event) => setValues((cur) => ({ ...cur, username: event.target.value }))}
              />
            </label>

            <div className="pw-field-group">
              <label className="pw-field-label" htmlFor="pw-form-password">{t("密码")}</label>
              <div className="pw-pass-wrap">
                <span className="pw-pass-box">
                  <input
                    id="pw-form-password"
                    className={`field${showPassword ? " mono" : ""}`}
                    type={showPassword ? "text" : "password"}
                    autoComplete="new-password"
                    spellCheck={false}
                    placeholder={t("输入或生成密码")}
                    value={values.password}
                    onChange={(event) => setValues((cur) => ({ ...cur, password: event.target.value }))}
                  />
                  <button
                    type="button"
                    className="hob-icon-btn pw-pass-eye"
                    title={showPassword ? t("隐藏密码") : t("显示密码")}
                    aria-label={showPassword ? t("隐藏密码") : t("显示密码")}
                    onClick={() => setShowPassword((value) => !value)}
                  >
                    <Icon name={showPassword ? "eyeoff" : "eye"} size={15} />
                  </button>
                </span>
                <button
                  type="button"
                  className="hob-btn pw-gen-btn"
                  onClick={() => {
                    setValues((cur) => ({ ...cur, password: generatedPassword() }));
                    setShowPassword(true);
                  }}
                >
                  <Icon name="dice" size={15} />
                  {t("生成")}
                </button>
              </div>
            </div>

            <div className="pw-field-group">
              <label className="pw-field-label" htmlFor="pw-form-totp">{t("两步验证密钥")}</label>
              <span className="pw-pass-box">
                <input
                  id="pw-form-totp"
                  className={`field${showTotp ? " mono" : ""}`}
                  type={showTotp ? "text" : "password"}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder={t("选填，Base32 密钥或 otpauth:// 地址")}
                  value={values.totp}
                  onChange={(event) => setValues((cur) => ({ ...cur, totp: event.target.value }))}
                />
                <button
                  type="button"
                  className="hob-icon-btn pw-pass-eye"
                  title={showTotp ? t("隐藏密钥") : t("显示密钥")}
                  aria-label={showTotp ? t("隐藏密钥") : t("显示密钥")}
                  onClick={() => setShowTotp((value) => !value)}
                >
                  <Icon name={showTotp ? "eyeoff" : "eye"} size={15} />
                </button>
              </span>
            </div>

            <div className="pw-field-group">
              <label className="pw-field-label" htmlFor="pw-form-folder">{t("文件夹")}</label>
              <input
                id="pw-form-folder"
                className="field"
                list="pw-folder-datalist"
                placeholder={t("选填，可选择已有文件夹或输入新名称")}
                value={values.folder}
                onChange={(event) => setValues((cur) => ({ ...cur, folder: event.target.value }))}
              />
              {folders.length > 0 ? (
                <>
                  <datalist id="pw-folder-datalist">
                    {folders.map((folder) => <option key={folder} value={folder} />)}
                  </datalist>
                  <div className="pw-folder-chips" role="group" aria-label={t("已有文件夹")}>
                    {folders.map((folder) => {
                      const active = values.folder.trim() === folder;
                      return (
                        <button
                          type="button"
                          key={folder}
                          className={`hob-chip${active ? " on" : ""}`}
                          aria-pressed={active}
                          onClick={() => setValues((cur) => ({ ...cur, folder: active ? "" : folder }))}
                        >
                          {folder}
                        </button>
                      );
                    })}
                  </div>
                </>
              ) : null}
            </div>

            <label className="pw-field-group">
              <span className="pw-field-label">{t("备注")}</span>
              <textarea
                className="field"
                rows={3}
                placeholder={t("选填，助手无法查看备注内容")}
                value={values.notes}
                onChange={(event) => setValues((cur) => ({ ...cur, notes: event.target.value }))}
              />
            </label>

            <SaveRow saved={false} error={error}>
              <button type="button" className="hob-btn" disabled={busy} onClick={leave}>
                {t("取消")}
              </button>
              <button type="submit" className="hob-btn hob-btn-primary" disabled={!canSave}>
                {busy ? t("正在保存…") : t("保存")}
              </button>
            </SaveRow>
          </div>
        </Group>
      </form>
    </>
  );
}
