// 设置 → 多用户：主人管其他用户，定开不开放注册、给大家用什么。
import { useEffect, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import { SHARED_WAYS, type MemberView, type MultiUserPatch, type MultiUserView, type SharedWay } from "../../../shared/accounts.ts";
import { BrandIcon, brandForRef } from "../brand-icons.tsx";
import { copyText } from "../clipboard.ts";
import { Icon, type IconName } from "../icons.tsx";
import type { SettingsSection } from "../route.ts";
import { closeSub, multiUserApi as api, openSub, setSection, useApp } from "../store.ts";
import { fmtWhen } from "../util.ts";
import { errText } from "./ChannelBinding.tsx";
import { DialogShell } from "./DialogShell.tsx";
import { ErrorState } from "./ErrorState.tsx";
import { SaveMessage, useSaveMessage } from "./SaveMessage.tsx";
import { Group, PageHead, SubBack } from "./SettingsParts.tsx";
import { DelayedSkeleton } from "./Skeleton.tsx";

/** 做一件事，做完用回来的那一份换掉页面上的；没做成就在右上角说原因。 */
type Run = (work: () => Promise<MultiUserView>) => Promise<boolean>;

export function MultiUserSection() {
  const { sub } = useApp();
  const [view, setView] = useState<MultiUserView | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [message, setMessage] = useSaveMessage();
  const load = () => { setFailed(null); void api.multiUser(search).then(setView, (error) => setFailed(errText(error))); };
  useEffect(() => { const timer = setTimeout(load, search ? 250 : 0); return () => clearTimeout(timer); }, [search]);
  const run: Run = async (work) => {
    try { const next = await work(); setView(search ? await api.multiUser(search) : next); setMessage(t("已保存")); return true; }
    catch (error) { setMessage(errText(error)); return false; }
  };
  const user = sub?.kind === "member" ? view?.users.find(({ id }) => id === sub.id) : undefined;
  useEffect(() => { if (view && sub?.kind === "member" && !user) closeSub(); }, [view, sub, user]);

  if (view && user) return <><SaveMessage message={message} toast /><Member key={user.id} user={user} view={view} run={run} /></>;
  return (
    <>
      <PageHead title={t("多用户")} desc={t("其他用户使用的模型和服务由当前账号提供，费用计入当前账号的服务商。")} />
      <SaveMessage message={message} toast />
      {!view ? failed ? <ErrorState title={t("用户列表加载失败")} error={failed} onRetry={load} /> : <DelayedSkeleton kind="detail" /> : <>
        <Users view={view} run={run} search={search} setSearch={setSearch} />
        <Shared view={view} run={run} />
      </>}
    </>
  );
}

const statusOf = ({ disabled }: MemberView): string | undefined => (disabled ? t("已停用") : undefined);

function Users({ view, run, search, setSearch }: { view: MultiUserView; run: Run; search: string; setSearch: (text: string) => void }) {
  const { users, total } = view, open = view.signUp === "open";
  return (
    <>
    <Group>
      <div className="lbl">{t("注册")}</div>
      <div className="hob-group">
        <div className="hob-row dev"><span className="n">{t("开放注册")}</span><span className="sp" /><Toggle on={open} label={t("开放注册")} disabled={view.signUpFixed} onChange={(on) => void run(() => api.patchMultiUser({ signUp: on ? "open" : "closed" }))} /></div>
      </div>
      <div className="note">{open ? t("任何能访问此地址的人都可以注册，并使用共用的模型和服务。") : t("无法自行注册新账号。")}</div>
      {view.signUpFixed ? <div className="note">{t("由环境变量 {name} 设置，无法在此修改。", { name: "HOB_SIGN_UP" })}</div> : null}
      {view.allowed ? <div className="note">{t("以下邮箱和域名始终可以注册：{list}（由环境变量 {name} 设置）", { list: view.allowed.join(t("、")), name: "HOB_ALLOWED_EMAILS" })}</div> : null}
    </Group>
    <Group>
      <div className="lbl">{t("其他用户")}</div>
      {total > 10 || search ? <div className="field"><input type="search" value={search} placeholder={t("搜索名字或邮箱")} aria-label={t("搜索名字或邮箱")} onChange={(e) => setSearch(e.target.value)} /></div> : null}
      {users.length ? (
        <div className="hob-group mu-list">
          {users.map((user) => {
            const status = statusOf(user);
            return (
              <button type="button" className="hob-row cp-row" key={user.id} onClick={() => openSub({ kind: "member", id: user.id, title: user.name })}>
                <span className="cp-text">
                  <strong>{user.name}{status ? <span className="mrole mu-tag">{status}</span> : null}</strong>
                  <small>{[user.email, user.lastSeenAt ? t("最近使用 {time}", { time: fmtWhen(user.lastSeenAt) }) : t("从未使用")].filter(Boolean).join(" · ")}</small>
                </span>
                <Icon name="chev" size={14} />
              </button>
            );
          })}
        </div>
      ) : <div className="note">{search ? t("没有匹配的用户。") : t("暂无其他用户。")}</div>}
      {total > users.length ? <div className="note">{t("仅显示前 {n} 位，共 {total} 位。可搜索名字或邮箱查找。", { n: users.length, total })}</div> : null}
      <div className="note">{t("如需手动添加用户，可以接入支持 OIDC 的登录系统（如 Casdoor、Keycloak、Logto）统一管理。")} <a href="https://github.com/FFatTiger/hob/blob/main/deploy/server/README.md" target="_blank" rel="noreferrer">{t("查看说明")}</a></div>
    </Group>
    </>
  );
}

/** 只给一次的链接：能整条选中，能复制 */
function OnceLink({ url, note }: { url: string; note: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <>
      <div className="ctl">
        <div className="field mu-link"><input readOnly value={url} aria-label={t("链接")} onFocus={(e) => e.currentTarget.select()} /></div>
        <button type="button" className="hob-btn" onClick={() => void copyText(url).then(setCopied)}>{copied ? t("已复制") : t("复制")}</button>
      </div>
      <div className="note" role="status">{note}</div>
    </>
  );
}

const WAYS: Record<SharedWay, { icon: IconName; section: SettingsSection; label: () => string; desc: () => string }> = {
  search: { icon: "globe", section: "search", label: () => t("联网搜索"), desc: () => t("使用「设置 → 联网搜索」中的配置") },
  image: { icon: "image", section: "image", label: () => t("图像生成"), desc: () => t("使用「设置 → 图像生成」中的配置") },
  embedding: { icon: "archive", section: "knowledge", label: () => t("知识库的语义检索"), desc: () => t("使用「设置 → 知识库」中的配置") },
};

function Toggle({ on, label, disabled, onChange }: { on: boolean; label: string; disabled?: boolean; onChange: (on: boolean) => void }) {
  return <button type="button" className={`tog${on ? "" : " off"}`} role="switch" aria-checked={on} aria-label={label} disabled={disabled} onClick={() => onChange(!on)} />;
}

function Shared({ view, run }: { view: MultiUserView; run: Run }) {
  const { providers } = useApp().settings.settings;
  const patch = (body: MultiUserPatch) => void run(() => api.patchMultiUser(body));
  const shared = view.models.filter((model) => model.shared);
  const share = (ref: string, on: boolean) => patch({ models: view.models.filter((model) => (model.ref === ref ? on : model.shared)).map((model) => model.ref) });
  return (
    <Group>
      <div className="lbl">{t("共用的模型")}</div>
      <div className="hob-group mu-list">
        {view.models.map((model) => (
          <div className="hob-row cp-row" key={model.ref}>
            <BrandIcon size={24} brand={brandForRef(model.ref, [], providers)} />
            <span className="cp-text">
              <strong>{model.name}</strong>
              <small>{[model.provider, model.gone ? t("该模型的服务商已删除或未配置 Key") : model.personal ? t("仅限当前账号使用") : null].filter(Boolean).join(" · ")}</small>
            </span>
            <Toggle on={model.shared} label={t("共用 {name}", { name: model.name })} disabled={model.personal && !model.shared} onChange={(on) => share(model.ref, on)} />
          </div>
        ))}
        {view.models.length ? null : <div className="hob-row"><span className="note">{t("尚无可用模型，请先在「设置 → 模型」中添加。")}</span></div>}
      </div>
      <div className="note">
        {shared.length ? t("新用户默认使用当前账号的对话模型和任务模型；未共用时，使用列表中第一个共用的模型。") : t("尚未共用任何模型，没有自己的 API Key 的用户无法对话。")}
        {view.models.some((model) => model.personal) ? t("通过订阅登录的模型和 Amazon Bedrock 的模型仅限当前账号使用，无法共用。") : null}
      </div>
      <div className="lbl">{t("共用的服务")}</div>
      <div className="hob-group mu-list">
        {SHARED_WAYS.map((what) => {
          const { icon, section, label, desc } = WAYS[what], { on, ready } = view.ways[what];
          return (
            <div className="hob-row cp-row" key={what}>
              <span className="hob-row-ic"><Icon name={icon} size={16} /></span>
              <span className="cp-text"><strong>{label()}</strong><small>{ready ? desc() : t("尚未配置")}</small></span>
              {ready ? <Toggle on={on} label={t("共用 {name}", { name: label() })} onChange={(next) => patch({ [what]: next })} /> : <button type="button" className="hob-btn hob-btn-sm" onClick={() => setSection(section)}>{t("前往配置")}</button>}
            </div>
          );
        })}
        {view.desktopProblem ? <div className="hob-row cp-row"><span className="hob-row-ic"><Icon name="monitor" size={16} /></span><span className="cp-text"><strong>{t("云桌面")}</strong><small>{t("未开启：{reason}", { reason: view.desktopProblem })}</small></span></div> : null}
      </div>
      <div className="note">{t("服务商、服务地址和 API Key 不会向其他用户显示。")}</div>
    </Group>
  );
}

function Member({ user, view, run }: { user: MemberView; view: MultiUserView; run: Run }) {
  const [reset, setReset] = useState<{ url: string } | { sent: true } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  const facts: [string, string][] = [
    [t("状态"), statusOf(user) ?? t("正常")],
    [t("最近使用"), user.lastSeenAt ? fmtWhen(user.lastSeenAt) : t("从未使用")],
    [t("注册时间"), fmtWhen(user.createdAt)],
  ];
  return (
    <>
      <SubBack label={t("多用户")} />
      <PageHead title={user.name} desc={user.email || undefined} />
      <Group>
        <div className="kvcard">{facts.map(([key, value]) => <div className="kvrow" key={key}><span className="k">{key}</span><span className="v">{value}</span></div>)}</div>
      </Group>
      {view.password === false ? null : <Group>
        <div className="lbl">{t("登录密码")}</div>
        <div className="ctl"><button type="button" className="hob-btn" onClick={() => { setError(null); void api.resetMember(user.id).then(setReset, (e) => setError(errText(e))); }}>{t("重设密码")}</button></div>
        {reset ? "url" in reset ? <OnceLink url={reset.url} note={t("链接 1 小时内有效，打开后可设置新密码。请仅发送给该用户本人。")} /> : <div className="note okline" role="status">{t("已将重设密码的邮件发送至 {email}。", { email: user.email })}</div> : null}
        {error ? <div className="err" role="alert">{error}</div> : null}
      </Group>}
      <Group>
        <div className="lbl">{t("停用和删除")}</div>
        <div className="ctl mu-line"><span className="note">{user.disabled ? t("停用期间无法登录，助手和数据保留。") : t("停用后立即退出登录，助手停止工作，数据保留。")}</span><span className="sp" /><button type="button" className="hob-btn" onClick={() => void run(() => api.patchMember(user.id, { disabled: !user.disabled }))}>{user.disabled ? t("启用") : t("停用")}</button></div>
        <div className="ctl mu-line"><span className="note">{t("删除后，该用户的助手、对话、文件和设置将永久删除，无法恢复。")}</span><span className="sp" /><button type="button" className="hob-btn hob-btn-danger" onClick={() => setLeaving(true)}>{t("删除账号")}</button></div>
      </Group>
      {leaving ? (
        <DialogShell label={t("删除账号")} title={t("删除 {name} 的账号？", { name: user.name })} onClose={() => setLeaving(false)}
          onSubmit={(e) => { e.preventDefault(); setLeaving(false); void run(() => api.deleteMember(user.id)); }}
          actions={<><button type="button" className="hob-btn" onClick={() => setLeaving(false)}>{t("取消")}</button><button type="submit" className="hob-btn hob-btn-danger">{t("永久删除")}</button></>}>
          <p className="note">{t("该用户的助手、对话、文件和设置将从服务器永久删除，无法恢复。")}</p>
        </DialogShell>
      ) : null}
    </>
  );
}
