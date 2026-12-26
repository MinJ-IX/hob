// 登录页：GET /api/me 401 时显示。
import { useEffect, useRef, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import { Avatar } from "../sprites.tsx";
import { login, setLocale, useApp } from "../store.ts";
import { AccountLogin } from "./AccountLogin.tsx";

export function Login() {
  const { auth } = useApp();
  return auth?.mode === "multi" ? <AccountLogin auth={auth} /> : <PasswordLogin />;
}

function PasswordLogin() {
  const s = useApp();
  const [pw, setPw] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const [shake, setShake] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const errorText = localError ?? s.error;

  // 密码不对：输入框抖一下（240ms，三下）
  useEffect(() => {
    if (!s.error) return;
    setShake(true);
    const timer = window.setTimeout(() => setShake(false), 260);
    return () => window.clearTimeout(timer);
  }, [s.error]);

  const go = () => {
    if (s.loggingIn) return;
    if (!pw) {
      setLocalError(t("请输入密码"));
      setShake(false);
      requestAnimationFrame(() => setShake(true));
      window.setTimeout(() => setShake(false), 260);
      inputRef.current?.focus();
      return;
    }
    setLocalError(null);
    void login(pw);
  };
  return (
    <div className="login">
      <div className="card">
        <Avatar sprite="hob" size={88} free motion="home" />
        <div className="nm">Hob</div>
        <div className="ds">{t("请输入密码")}</div>
        <form
          className="login-form"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            go();
          }}
        >
          <label className={`field${shake ? " shake" : ""}${errorText ? " field-invalid" : ""}`}>
            <input
              ref={inputRef}
              id="login-password"
              type="password"
              autoFocus
              autoComplete="current-password"
              required
              aria-required="true"
              aria-invalid={errorText ? true : undefined}
              aria-describedby={errorText ? "login-password-error" : undefined}
              value={pw}
              placeholder={t("密码")}
              onChange={(e) => {
                setPw(e.target.value);
                if (localError) setLocalError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  go();
                }
              }}
            />
          </label>
          {errorText ? (
            <div id="login-password-error" className="err" role="alert" style={{ width: "100%" }}>
              {errorText}
            </div>
          ) : null}
          <button type="submit" className="hob-btn hob-btn-lg hob-btn-primary" disabled={s.loggingIn || !pw}>
            {s.loggingIn ? t("正在登录…") : t("登录")}
          </button>
        </form>
        <button className="lang" type="button" onClick={() => setLocale(s.locale === "en" ? "zh-CN" : "en", false)}>
          {s.locale === "en" ? "中文" : "English"}
        </button>
      </div>
    </div>
  );
}
