// 多用户的登录页：登录、注册、忘记和重设密码、把登录交给 App。单机还是一个密码框（Login.tsx）。
import { useEffect, useId, useState, type FormEvent, type ReactNode } from "react";
import { t } from "../../../shared/i18n.ts";
import { staff } from "../../../shared/service.ts";
import type { AuthInfo } from "../../../shared/accounts.ts";
import { accountApi, authEntry, clearAuthEntry } from "../account.ts";
import { ApiError } from "../api.ts";
import { holdPage, useSignUpMore } from "../hosted.tsx";
import { enterAfterLogin, setLocale, useApp, whoAmI } from "../store.ts";
import { HomeScene } from "./HomeScene.tsx";
import { ProviderIcon, providerName } from "./ProviderIcon.tsx";

type View = "signIn" | "signUp" | "forgot" | "reset" | "app" | "held";

export function Field({ label, error, ...input }: { label: string; error?: boolean } & Omit<React.InputHTMLAttributes<HTMLInputElement>, "id">) {
  const id = useId();
  return (
    <div className="login-row">
      <label className="lbl" htmlFor={id}>{label}</label>
      <div className={`field${error ? " field-invalid" : ""}`}><input id={id} aria-invalid={error || undefined} required {...input} /></div>
    </div>
  );
}

/** 第三方登录跳回来时带的原因。 */
function failure(code: string): string {
  switch (code) {
    case "SIGN_UP_CLOSED": return t("此账号尚未注册，且未开放注册。请联系{admin}。", { admin: staff() });
    case "ACCOUNT_DISABLED": return t("账号已停用，请联系{admin}。", { admin: staff() });
    case "account_not_linked": return t("该邮箱已注册，请使用原登录方式登录。");
    case "access_denied": return t("登录已取消。");
    default: return t("登录未完成，请重试。");
  }
}

/** 登录页的外壳：宽屏左边是小景，右边是卡片；手机上收成一张卡，小景在卡片顶上。别的整页也用 */
export function LoginFrame({ children }: { children: ReactNode }) {
  const { locale } = useApp();
  const scene = <HomeScene assistant={{ id: "hob", sprite: "hob" }} hour={new Date().getHours()} />;
  return (
    <div className="login login-account">
      <div className="login-side">{scene}<p lang="en">Leave it to Hob</p></div>
      <div className="card">
        {scene}
        {children}
      </div>
      <button className="lang" type="button" onClick={() => setLocale(locale === "en" ? "zh-CN" : "en", false)}>{locale === "en" ? "中文" : "English"}</button>
    </div>
  );
}

export function AccountLogin({ auth }: { auth: AuthInfo }) {
  const s = useApp();
  const more = useSignUpMore(auth);
  const [view, setView] = useState<View>(authEntry.reset ? "reset" : s.me && authEntry.app ? "app" : s.me && holdPage(s.me) ? "held" : auth.password && more?.start ? "signUp" : "signIn");
  const [email, setEmail] = useState(s.me?.email ?? "");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(authEntry.failed ? failure(authEntry.failed) : null);
  const [notice, setNotice] = useState<string | null>(null);

  const go = (next: View) => { setView(next); setError(null); setNotice(null); setPassword(""); };
  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try { await work(); }
    catch (e) { setError(e instanceof ApiError ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  /** 登录好了：从 App 来的先点一下再交给 App，其他的直接进去。 */
  const signedIn = async () => {
    clearAuthEntry();
    if (authEntry.app) { setEmail((await whoAmI()).email ?? email); go("app"); }
    else await enterAfterLogin();
  };
  const social = (provider: string) => run(async () => {
    if (view === "signUp") await more?.before();
    const { url } = await accountApi.social(provider);
    location.assign(url);
  });
  // App 上点的就是某一家：不用在这一页再点一次
  useEffect(() => { if (view === "signIn" && authEntry.provider && !authEntry.failed) void social(authEntry.provider); }, []);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      if (view === "signIn") { await accountApi.signIn(email.trim(), password); await signedIn(); }
      else if (view === "signUp") {
        await more?.before();
        const { verify } = await accountApi.signUp(email.trim(), password, name.trim());
        if (!verify) return signedIn();
        go("signIn");
        setNotice(t("验证邮件已发送至 {email}，点击邮件中的链接即可登录。", { email: email.trim() }));
      } else if (view === "forgot") {
        await accountApi.forgot(email.trim());
        go("signIn");
        setNotice(t("如 {email} 已注册，重设密码邮件已发送，链接一小时内有效。", { email: email.trim() }));
      } else if (view === "reset") {
        await accountApi.reset(authEntry.reset!, password);
        clearAuthEntry();
        go("signIn");
        setNotice(t("密码已修改，请使用新密码登录。"));
      } else location.assign((await accountApi.approveApp()).redirect);
    });
  };

  if (view === "held") return holdPage(s.me!)!();

  const title = { signIn: t("登录 Hob"), signUp: t("注册 Hob"), forgot: t("重设密码"), reset: t("设置新密码"), app: t("登录 Hob App") }[view];
  const action = { signIn: t("登录"), signUp: t("注册"), forgot: t("发送邮件"), reset: t("保存"), app: t("继续") }[view];
  const passwordField = (label: string, isNew: boolean) => (
    <Field label={label} type="password" autoComplete={isNew ? "new-password" : "current-password"} minLength={isNew ? 8 : undefined} placeholder={isNew ? t("至少 8 位") : undefined} value={password} onChange={(e) => setPassword(e.target.value)} />
  );
  const extra = view === "signUp" ? more?.field : null;
  const link = (label: ReactNode, onClick: () => void) => <button type="button" className="login-link" onClick={onClick}>{label}</button>;

  return (
    <LoginFrame>
      <h1 className="nm">{title}</h1>
      {view === "app" ? <p className="ds">{t("Hob App 将以 {email} 登录。如非本人在手机上发起，请关闭此页面。", { email })}</p> : null}
      {view === "forgot" && !auth.canResetPassword ? <p className="ds">{t("此服务器未配置邮件发送，请联系{admin}获取重设密码链接。", { admin: staff() })}</p> : null}
      {view === "signUp" && more?.note ? <p className="ds">{more.note}</p> : null}
      {notice ? <p className="login-notice" role="status">{notice}</p> : null}
      <form className="login-form" onSubmit={submit}>
        {more?.first ? extra : null}
        {view === "signUp" ? <Field label={t("称呼")} autoComplete="name" maxLength={60} autoFocus={!more?.first} value={name} onChange={(e) => setName(e.target.value)} /> : null}
        {auth.password && (view === "signIn" || view === "signUp" || (view === "forgot" && auth.canResetPassword))
          ? <Field label={t("邮箱")} type="email" autoComplete={view === "signUp" ? "email" : "username"} placeholder="name@example.com" autoFocus={view !== "signUp"} value={email} onChange={(e) => setEmail(e.target.value)} /> : null}
        {!auth.password ? null : view === "signIn" ? passwordField(t("密码"), false) : view === "signUp" ? passwordField(t("密码"), true) : view === "reset" ? passwordField(t("新密码"), true) : null}
        {more?.first ? null : extra}
        {error ? <div className="err" role="alert">{error}</div> : null}
        {(view === "forgot" && !auth.canResetPassword) || (!auth.password && view !== "app") ? null : <button type="submit" className="hob-btn hob-btn-lg hob-btn-primary" disabled={busy}>{busy ? t("请稍候…") : action}</button>}
      </form>
      {(view === "signIn" || view === "signUp") && auth.providers.length ? (
        <>
          {auth.password ? <div className="login-or"><span>{t("或")}</span></div> : null}
          <div className="login-providers">
            {auth.providers.map((provider) => (
              <button key={provider.id} type="button" className="hob-btn hob-btn-lg" disabled={busy} title={t("使用 {name} 登录", { name: providerName(provider) })} onClick={() => void social(provider.id)}>
                <ProviderIcon kind={provider.kind} />{providerName(provider)}
              </button>
            ))}
          </div>
        </>
      ) : null}
      <div className="login-links">
        {view === "signIn" && auth.password ? <>{link(t("忘记密码"), () => go("forgot"))}{auth.signUp === "open" || auth.listed || more?.shown ? link(more?.link ?? t("注册"), () => go("signUp")) : null}</> : null}
        {view === "signUp" || view === "forgot" || view === "reset" ? link(t("返回登录"), () => { clearAuthEntry(); go("signIn"); }) : null}
        {view === "app" ? link(t("更换账号"), () => void run(async () => { await accountApi.logout(); setEmail(""); go("signIn"); })) : null}
      </div>
    </LoginFrame>
  );
}
