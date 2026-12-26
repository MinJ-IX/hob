// 设置 → 账号里的「第三方登录」：绑了哪几家，绑定和解除。
import { useEffect, useState } from "react";
import type { LoginLink } from "../../../shared/accounts.ts";
import { t } from "../../../shared/i18n.ts";
import { accountApi, authEntry, clearAuthEntry } from "../account.ts";
import { ApiError } from "../api.ts";
import { useApp } from "../store.ts";
import { DialogShell } from "./DialogShell.tsx";
import { ProviderIcon, providerName } from "./ProviderIcon.tsx";
import { Group } from "./SettingsParts.tsx";

/** 从那一家跳回来时带的原因。 */
function failure(code: string, name: string): string {
  switch (code) {
    case "account_already_linked_to_different_user": return t("该 {name} 账号已用于另一个 Hob 账号，无法绑定。请先登录那个账号，解除绑定或注销。", { name });
    case "unable_to_link_account": return t("绑定未完成。请确认 {name} 账号的邮箱已验证，然后重试。", { name });
    case "access_denied": case "user_cancelled_authorize": return t("绑定已取消。");
    default: return t("绑定未完成，请重试。");
  }
}

/** 这一块在账号页中间，手机上要滚下去才看得到 */
const reveal = (element: HTMLElement | null) => element?.scrollIntoView({ block: "center" });

export function LoginLinks() {
  const { me } = useApp();
  const [links, setLinks] = useState<LoginLink[]>([]);
  const [asking, setAsking] = useState<LoginLink | null>(null);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** 刚从哪一家绑定回来，结果只说一次 */
  const [back, setBack] = useState({ id: authEntry.linked, failed: authEntry.failed });
  const run = async (work: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await work(); } catch (e) { setError(e instanceof ApiError ? e.message : String(e)); } finally { setBusy(false); }
  };
  const load = async () => setLinks(await accountApi.links());
  useEffect(() => {
    if (authEntry.linked) { clearAuthEntry(); delete authEntry.linked; authEntry.failed = false; }
    void run(load);
  }, []);

  const ask = (link: LoginLink | null) => { setAsking(link); setPassword(""); setError(null); };
  const go = (link: LoginLink) => run(async () => {
    if (!link.since) { location.assign((await accountApi.link(link.id, password)).url); return; }
    await accountApi.unlink(link.id, password);
    setBack({ id: undefined, failed: false });
    setAsking(null);
    await load();
  });

  if (!links.length) return error ? <Group><div className="err" role="alert">{error}</div></Group> : null;
  const from = links.find(({ id }) => id === back.id), name = asking ? providerName(asking) : "";
  return (
    <Group>
      <div className="lbl">{t("第三方登录")}</div>
      {from && back.failed ? <div className="err" role="alert" ref={reveal}>{failure(back.failed, providerName(from))}</div> : null}
      {from?.since && !back.failed ? <div className="note okline" role="status" ref={reveal}>{t("已绑定 {name}。", { name: providerName(from) })}</div> : null}
      {error && !asking ? <div className="err" role="alert">{error}</div> : null}
      <div className="hob-group login-linked">
        {links.map((link) => (
          <div className="hob-row dev" key={link.id}>
            <span className="hob-row-ic"><ProviderIcon kind={link.kind} /></span>
            <span className="n">{providerName(link)}</span>
            <span className="tm">{link.since ? link.email ?? t("已绑定") : t("未绑定")}</span>
            <span className="sp" />
            {link.only ? <span className="tm">{t("唯一的登录方式")}</span>
              : link.since ? <button type="button" className="del" disabled={busy} onClick={() => ask(link)}>{t("解除绑定")}</button>
              : <button type="button" className="hob-btn hob-btn-sm" disabled={busy} onClick={() => (me?.hasPassword === false ? void go(link) : ask(link))}>{t("绑定")}</button>}
          </div>
        ))}
      </div>
      <div className="note">{t("绑定后，也可使用以上账号登录。")}</div>
      {asking ? (
        <DialogShell
          label={asking.since ? t("解除绑定 {name}", { name }) : t("绑定 {name}", { name })} title={asking.since ? t("解除绑定 {name}", { name }) : t("绑定 {name}", { name })} onClose={() => ask(null)}
          onSubmit={(e) => { e.preventDefault(); void go(asking); }}
          actions={<><button type="button" className="hob-btn" onClick={() => ask(null)}>{t("取消")}</button><button type="submit" className={`hob-btn ${asking.since ? "hob-btn-danger" : "hob-btn-primary"}`} disabled={busy}>{asking.since ? t("解除绑定") : t("继续")}</button></>}
        >
          <p className="note">{asking.since ? t("解除后，无法再使用该 {name} 账号登录。", { name }) : t("确认后将前往 {name} 登录，完成后自动返回。", { name })}</p>
          {me?.hasPassword === false ? null : <>
            <label className="lbl" htmlFor="login-link-password">{t("输入登录密码以确认")}</label>
            <div className="field"><input id="login-link-password" type="password" autoComplete="current-password" autoFocus required value={password} onChange={(e) => setPassword(e.target.value)} /></div>
          </>}
          {error ? <div className="err" role="alert">{error}</div> : null}
        </DialogShell>
      ) : null}
    </Group>
  );
}
