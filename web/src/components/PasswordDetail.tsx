// 密码详情页：展示用户名、密码、两步验证码倒计时、通行密钥、网址、备注、以前的密码折叠与编辑/删除。
import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { PasswordCode, PasswordSecret, PasswordView } from "../../../shared/types.ts";
import { t, tIn } from "../../../shared/i18n.ts";
import { copyText } from "../clipboard.ts";
import { Icon } from "../icons.tsx";
import { closeSub, deletePassword, loadPasswordCode, loadPasswordSecret, savePassword } from "../store.ts";
import { Disclosure } from "./Disclosure.tsx";
import { ErrorState } from "./ErrorState.tsx";
import { PasswordForm, buildPasswordPayload, type PasswordFormValues } from "./PasswordForm.tsx";
import { Group, SubBack } from "./SettingsParts.tsx";
import { DelayedSkeleton } from "./Skeleton.tsx";
import { useMenu } from "./use-menu.ts";
import { copySecretWithAutoClear, formatPasswordDate, formatTotpCode, safeExternalHref } from "./password-utils.ts";

function TotpCountdownRing({ remaining, period }: { remaining: number; period: number }) {
  const safePeriod = Math.max(1, period);
  const ratio = Math.max(0, Math.min(1, remaining / safePeriod));
  const r = 8;
  const c = 2 * Math.PI * r;
  const offset = c * (1 - ratio);
  const soon = remaining <= 5;
  return (
    <span className={`pw-totp-ring${soon ? " soon" : ""}`} title={t("剩余 {n} 秒", { n: remaining })}>
      <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="10" cy="10" r={r} fill="none" stroke="currentColor" strokeOpacity="0.2" strokeWidth="2.2" />
        <circle
          cx="10"
          cy="10"
          r={r}
          fill="none"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeDasharray={c}
          strokeDashoffset={offset}
          strokeLinecap="round"
        />
      </svg>
      <span>{remaining}s</span>
    </span>
  );
}

export function PasswordDetailView({
  item,
  folders,
  initialSecret,
  initialCode,
  onReload,
  onNotify,
}: {
  item: PasswordView;
  folders: string[];
  initialSecret?: PasswordSecret | null;
  initialCode?: PasswordCode | null;
  onReload: () => Promise<void>;
  onNotify: (text: string) => void;
}) {
  const [secret, setSecret] = useState<PasswordSecret | null>(initialSecret ?? null);
  const [secretError, setSecretError] = useState<string | null>(null);
  const [loadingSecret, setLoadingSecret] = useState(!initialSecret);
  const [showPassword, setShowPassword] = useState(false);

  const [code, setCode] = useState<PasswordCode | null>(initialCode ?? null);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const [historyOpen, setHistoryOpen] = useState(false);
  const [shownHistory, setShownHistory] = useState<Record<number, boolean>>({});

  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const menu = useMenu("right");

  // 换一条看时收起已显示的密码
  useEffect(() => {
    setShowPassword(false);
    setShownHistory({});
    setHistoryOpen(false);
    setEditing(false);
    setSaveError(null);
  }, [item.id]);

  const fetchSecret = useCallback(async () => {
    setLoadingSecret(true);
    setSecretError(null);
    try {
      const value = await loadPasswordSecret(item.id);
      setSecret(value);
    } catch (caught) {
      setSecretError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoadingSecret(false);
    }
  }, [item.id]);

  const fetchCode = useCallback(async () => {
    if (!item.hasTotp) {
      setCode(null);
      setCodeError(null);
      return;
    }
    setCodeError(null);
    try {
      const value = await loadPasswordCode(item.id);
      setCode(value);
      setNow(Date.now());
    } catch (caught) {
      setCodeError(caught instanceof Error ? caught.message : String(caught));
    }
  }, [item.id, item.hasTotp]);

  useEffect(() => {
    if (!initialSecret) void fetchSecret();
  }, [fetchSecret, initialSecret]);

  useEffect(() => {
    if (!initialCode && item.hasTotp) void fetchCode();
  }, [fetchCode, initialCode, item.hasTotp]);

  // 验证码倒计时：每秒更新，到点自动拉取新一轮验证码
  useEffect(() => {
    if (!item.hasTotp || !code) return;
    const expireAt = Date.parse(code.expiresAt);
    if (!Number.isFinite(expireAt)) return;
    const tick = window.setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= expireAt) {
        window.clearInterval(tick);
        void fetchCode();
      }
    }, 500);
    return () => window.clearInterval(tick);
  }, [item.hasTotp, code, fetchCode]);

  const copyUsername = async () => {
    const value = secret?.username ?? item.username;
    if (!value) return;
    const ok = await copyText(value);
    onNotify(ok ? t("已复制用户名") : t("复制失败，请检查浏览器的剪贴板权限。"));
  };

  const handleDelete = async () => {
    menu.close();
    try {
      await deletePassword(item.id);
      await onReload();
      onNotify(t("已移至最近删除"));
      closeSub();
    } catch (caught) {
      onNotify(caught instanceof Error ? caught.message : String(caught));
    }
  };

  const handleSaveEdit = async (values: PasswordFormValues) => {
    setSaving(true);
    setSaveError(null);
    try {
      await savePassword(buildPasswordPayload(values, item.id));
      await onReload();
      await fetchSecret();
      if (values.totp.trim()) await fetchCode();
      else setCode(null);
      setEditing(false);
      onNotify(t("已保存"));
    } catch (caught) {
      setSaveError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  };

  if (editing) {
    return (
      <PasswordForm
        mode="edit"
        backLabel={item.name}
        folders={folders}
        busy={saving}
        error={saveError}
        initial={{
          name: item.name,
          uris: item.uris.length ? item.uris : [""],
          username: secret?.username ?? item.username,
          password: secret?.password ?? "",
          totp: secret?.totp ?? "",
          folder: item.folder ?? "",
          notes: secret?.notes ?? "",
        }}
        onSubmit={handleSaveEdit}
        onCancel={() => {
          setEditing(false);
          setSaveError(null);
        }}
      />
    );
  }

  const username = secret?.username ?? item.username;
  const hasPassword = Boolean(secret ? secret.password : item.hasPassword);
  const remaining = code ? Math.max(0, Math.ceil((Date.parse(code.expiresAt) - now) / 1000)) : 0;
  const rpIds = item.rpIds ?? [];
  const hasPasskey = Boolean(item.hasPasskey || rpIds.length > 0);
  const hasCredCard = Boolean(username || hasPassword || item.hasTotp || hasPasskey);
  const history = secret?.history ?? [];
  const updatedText = formatPasswordDate(item.updatedAt ?? item.createdAt);

  return (
    <>
      <SubBack label={tIn("设置", "密码")} />
      <div className="pw-detail-head">
        <span className="pw-detail-avatar" aria-hidden="true">
          {item.name.slice(0, 1).toUpperCase() || "?"}
        </span>
        <div className="pw-detail-info">
          <div className="pw-detail-name">{item.name}</div>
          {item.folder ? (
            <div className="pw-detail-folder">
              <Icon name="folder" size={13} />
              <span>{item.folder}</span>
            </div>
          ) : null}
        </div>
        <div className="pw-detail-acts">
          <button
            type="button"
            className="hob-btn"
            disabled={loadingSecret || Boolean(secretError)}
            onClick={() => setEditing(true)}
          >
            {t("编辑")}
          </button>
          <button
            type="button"
            className="hob-icon-btn pw-more-btn"
            title={t("更多")}
            aria-label={t("更多")}
            aria-haspopup="menu"
            aria-expanded={Boolean(menu.menu)}
            onClick={(event) => menu.toggle("detail", event.currentTarget)}
          >
            <Icon name="more" size={17} />
          </button>
        </div>
      </div>

      {secretError ? (
        <ErrorState title={t("无法读取密码详情")} error={secretError} onRetry={() => void fetchSecret()} />
      ) : loadingSecret && !secret ? (
        <DelayedSkeleton count={3} />
      ) : (
        <>
          {hasCredCard ? (
            <Group>
              <div className="group-card pw-kv-card">
                {username ? (
                  <div className="pw-kv-row">
                    <div className="pw-kv-body">
                      <span className="pw-kv-label">{t("用户名")}</span>
                      <span className="pw-kv-value">{username}</span>
                    </div>
                    <div className="pw-kv-acts">
                      <button
                        type="button"
                        className="hob-icon-btn pw-icon-act"
                        title={t("复制用户名")}
                        aria-label={t("复制用户名")}
                        onClick={() => void copyUsername()}
                      >
                        <Icon name="copy" size={15} />
                      </button>
                    </div>
                  </div>
                ) : null}

                {hasPassword ? (
                  <div className="pw-kv-row">
                    <div className="pw-kv-body">
                      <span className="pw-kv-label">{t("密码")}</span>
                      <span className={`pw-kv-value${showPassword ? " mono" : " dots"}`}>
                        {showPassword ? (secret?.password ?? "") : "••••••••••••"}
                      </span>
                    </div>
                    <div className="pw-kv-acts">
                      <button
                        type="button"
                        className="hob-icon-btn pw-icon-act"
                        title={showPassword ? t("隐藏密码") : t("显示密码")}
                        aria-label={showPassword ? t("隐藏密码") : t("显示密码")}
                        onClick={() => setShowPassword((value) => !value)}
                      >
                        <Icon name={showPassword ? "eyeoff" : "eye"} size={15} />
                      </button>
                      <button
                        type="button"
                        className="hob-icon-btn pw-icon-act"
                        title={t("复制密码")}
                        aria-label={t("复制密码")}
                        onClick={() => {
                          if (secret?.password) void copySecretWithAutoClear(secret.password, onNotify);
                        }}
                      >
                        <Icon name="copy" size={15} />
                      </button>
                    </div>
                  </div>
                ) : null}

                {item.hasTotp ? (
                  <div className="pw-kv-row">
                    <div className="pw-kv-body">
                      <span className="pw-kv-label">{t("两步验证码")}</span>
                      {codeError ? (
                        <span className="badline">
                          {codeError}{" "}
                          <button type="button" className="link" onClick={() => void fetchCode()}>
                            {t("重试")}
                          </button>
                        </span>
                      ) : code ? (
                        <span className="pw-totp-line">
                          <span className="pw-totp-code">{formatTotpCode(code.code)}</span>
                          <TotpCountdownRing remaining={remaining} period={code.period} />
                        </span>
                      ) : (
                        <span className="pw-kv-value note">{t("正在生成验证码…")}</span>
                      )}
                    </div>
                    {code ? (
                      <div className="pw-kv-acts">
                        <button
                          type="button"
                          className="hob-icon-btn pw-icon-act"
                          title={t("复制验证码")}
                          aria-label={t("复制验证码")}
                          onClick={() => void copySecretWithAutoClear(code.code, onNotify)}
                        >
                          <Icon name="copy" size={15} />
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {hasPasskey ? (
                  <div className="pw-kv-row">
                    <div className="pw-kv-body">
                      <span className="pw-kv-label">{t("通行密钥")}</span>
                      <span className="pw-kv-value">
                        {rpIds.length ? rpIds.join(t("、")) : t("已保存")}
                      </span>
                    </div>
                  </div>
                ) : null}
              </div>
            </Group>
          ) : null}

          {item.uris.length > 0 ? (
            <Group>
              <div className="lbl">{t("网址")}</div>
              <div className="group-card pw-kv-card">
                {item.uris.map((uri, index) => {
                  const href = safeExternalHref(uri);
                  return href ? (
                    <a
                      key={`${uri}:${index}`}
                      className="pw-uri-link"
                      href={href}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <span className="pw-uri-text">{uri}</span>
                      <Icon name="out" size={14} className="pw-uri-ic" />
                    </a>
                  ) : (
                    <div key={`${uri}:${index}`} className="pw-uri-link">
                      <span className="pw-uri-text">{uri}</span>
                    </div>
                  );
                })}
              </div>
            </Group>
          ) : null}

          {secret?.notes ? (
            <Group>
              <div className="lbl">{t("备注")}</div>
              <div className="group-card pw-notes">{secret.notes}</div>
            </Group>
          ) : null}

          {history.length > 0 ? (
            <Group>
              <div className="group-card pw-history-card">
                <Disclosure
                  className="pw-history-disclosure"
                  label={t("以前的密码")}
                  count={history.length}
                  open={historyOpen}
                  onToggle={() => setHistoryOpen((open) => !open)}
                >
                  <div className="pw-history-list">
                    {history.map((entry, index) => {
                      const shown = Boolean(shownHistory[index]);
                      return (
                        <div className="pw-history-row" key={`${entry.replacedAt}:${index}`}>
                          <div className="pw-history-info">
                            <span className={`pw-kv-value${shown ? " mono" : " dots"}`}>
                              {shown ? entry.password : "••••••••••••"}
                            </span>
                            <span className="pw-history-date">
                              {t("更换于 {date}", { date: formatPasswordDate(entry.replacedAt) })}
                            </span>
                          </div>
                          <div className="pw-kv-acts">
                            <button
                              type="button"
                              className="hob-icon-btn pw-icon-act"
                              title={shown ? t("隐藏以前的密码") : t("显示以前的密码")}
                              aria-label={shown ? t("隐藏以前的密码") : t("显示以前的密码")}
                              onClick={() => setShownHistory((cur) => ({ ...cur, [index]: !cur[index] }))}
                            >
                              <Icon name={shown ? "eyeoff" : "eye"} size={15} />
                            </button>
                            <button
                              type="button"
                              className="hob-icon-btn pw-icon-act"
                              title={t("复制以前的密码")}
                              aria-label={t("复制以前的密码")}
                              onClick={() => void copySecretWithAutoClear(entry.password, onNotify)}
                            >
                              <Icon name="copy" size={15} />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </Disclosure>
              </div>
            </Group>
          ) : null}

          {updatedText ? (
            <div className="pw-updated">{t("修改于 {date}", { date: updatedText })}</div>
          ) : null}
        </>
      )}

      {menu.menu
        ? createPortal(
            <div className="amenu" role="menu" ref={menu.box}>
              <button
                type="button"
                role="menuitem"
                className="pw-menu-item pw-menu-danger"
                onClick={() => void handleDelete()}
              >
                <span>{t("删除")}</span>
              </button>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
