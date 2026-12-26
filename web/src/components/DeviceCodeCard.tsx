import { useEffect, useRef, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import { copyText } from "../clipboard.ts";
import { Icon } from "../icons.tsx";

/** 仅放行 http: / https: 协议的链接，拦截 javascript: / data: 等协议注入。 */
export function safeHttpUrl(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function remainingMinutes(expiresAt?: string): number | null {
  if (!expiresAt) return null;
  const diff = new Date(expiresAt).getTime() - Date.now();
  if (!Number.isFinite(diff)) return null;
  return Math.max(0, Math.ceil(diff / 60_000));
}

export function DeviceCodeLoginCard({
  userCode,
  url,
  expiresAt,
  status,
  error,
  actionError,
  busy = false,
  verbatimError = false,
  title,
  description,
  onRestart,
  onCancel,
}: {
  userCode?: string;
  url?: string;
  expiresAt?: string;
  status: "pending" | "waiting" | "failed" | "expired";
  error?: string;
  actionError?: string;
  busy?: boolean;
  verbatimError?: boolean;
  title?: string;
  description?: string;
  onRestart?: () => void;
  onCancel: () => void;
}) {
  const [copiedField, setCopiedField] = useState<"code" | "url" | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const copyTimer = useRef<number | null>(null);

  useEffect(() => {
    setCopyError(null);
    setCopiedField(null);
  }, [userCode, url]);

  useEffect(() => () => {
    if (copyTimer.current) window.clearTimeout(copyTimer.current);
  }, []);

  const copyField = (field: "code" | "url", text: string) => {
    setCopyError(null);
    void copyText(text).then((ok) => {
      if (!ok) {
        setCopiedField(null);
        setCopyError(t("复制失败：浏览器不允许写入剪贴板"));
        return;
      }
      setCopiedField(field);
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopiedField((cur) => (cur === field ? null : cur)), 1800);
    });
  };

  const safeUrl = safeHttpUrl(url);
  const isTerminal = status === "expired" || status === "failed";
  const minsLeft = remainingMinutes(expiresAt);
  return (
    <div className="plugin-login-card">
      <div className="plugin-login-title">{title ?? t("通过设备码登录")}</div>
      <div className="plugin-login-desc">
        {description ?? t("在浏览器中打开下方网址并输入设备码完成授权。成功后会自动变成已登录状态，远程部署的 Hob 也可直接使用。")}
      </div>
      <div className="plugin-code-group">
        {userCode ? (
          <div className="plugin-code-row">
            <div className="plugin-code-main">
              <div className="plugin-code-k">{t("设备码")}</div>
              <div className="plugin-code-val">{userCode}</div>
            </div>
            <button
              type="button"
              className="hob-icon-btn"
              title={copiedField === "code" ? t("已复制") : t("复制设备码")}
              aria-label={t("复制设备码")}
              onClick={() => copyField("code", userCode)}
            >
              <Icon name={copiedField === "code" ? "check" : "copy"} size={15} />
            </button>
          </div>
        ) : null}
        {safeUrl ? (
          <div className="plugin-code-row">
            <div className="plugin-code-main">
              <div className="plugin-code-k">{t("验证网址")}</div>
              <div className="plugin-url-val">{safeUrl}</div>
            </div>
            <button
              type="button"
              className="hob-icon-btn"
              title={copiedField === "url" ? t("已复制") : t("复制网址")}
              aria-label={t("复制网址")}
              onClick={() => copyField("url", safeUrl)}
            >
              <Icon name={copiedField === "url" ? "check" : "copy"} size={15} />
            </button>
          </div>
        ) : null}
      </div>
      {copyError ? <div className="badline" role="alert">{copyError}</div> : null}
      {actionError ? <div className="badline" role="alert">{actionError}</div> : null}
      <div className="plugin-actions">
        {safeUrl && !isTerminal ? (
          <a className="hob-btn hob-btn-primary" href={safeUrl} target="_blank" rel="noreferrer">
            {t("打开网页")}
            <Icon name="out" size={14} />
          </a>
        ) : null}
        {isTerminal && onRestart ? (
          <button type="button" className="hob-btn hob-btn-primary" disabled={busy} onClick={onRestart}>
            {t("重新发起")}
          </button>
        ) : null}
        <button type="button" className="hob-btn plugin-btn-white" disabled={busy} onClick={onCancel}>
          {t("取消")}
        </button>
      </div>
      {status === "expired" ? (
        <div className="plugin-wait bad" role="alert">
          <Icon name="alert" size={15} />
          <span>{error || t("登录已过期，请重新发起登录。")}</span>
        </div>
      ) : status === "failed" ? (
        <div className="plugin-wait bad" role="alert">
          <Icon name="alert" size={15} />
          <span>{verbatimError ? (error || t("未知错误")) : t("登录失败：{reason}", { reason: error || t("未知错误") })}</span>
        </div>
      ) : (
        <div className="plugin-wait">
          <Icon name="spin" size={15} className="spin" />
          <span>
            {minsLeft !== null && minsLeft > 0
              ? t("{text} · 约 {mins} 分钟后过期", { text: t("等待在网页中确认…"), mins: minsLeft })
              : t("等待在网页中确认…")}
          </span>
        </div>
      )}
    </div>
  );
}
