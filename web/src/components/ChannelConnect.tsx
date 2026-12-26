// 接一条渠道线路的那几步：填凭据、扫码登录、配对。设置页和对话里的接入卡共用；给了 card 就是在卡片里。
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { t } from "../../../shared/i18n.ts";
import type { ChannelConfigFieldView, ChannelLineView, ChannelLoginResult, ChannelPlatformView, ChannelTestResult } from "../../../shared/types.ts";
import { ApiError } from "../api.ts";
import { Icon } from "../icons.tsx";
import { cancelChannelLogin, pairChannelAgain, pollChannelLogin, setNotice, startChannelLogin, submitChannelLogin, testChannel, type ChannelLoginStart } from "../store.ts";
import { errText } from "./ChannelBinding.tsx";
import { Markdown } from "./Markdown.tsx";
import { copyCommand, SaveRow } from "./SettingsParts.tsx";

export interface CardActions { onCancel(): void; busy: boolean }

/** 卡片里的那一排按钮：左边永远是退路，右边是主要动作。 */
export function CardButtons({ card, label, onClick, children }: { card: CardActions; label?: string; onClick?: () => void; children?: ReactNode }) {
  return <div className="hc-actions"><button type="button" className="hob-btn" disabled={card.busy} onClick={onClick ?? card.onCancel}>{label ?? t("取消")}</button>{children}</div>;
}

/** 服务端画好的二维码，自带白底，深色模式也扫得出来。 */
function Qr({ svg, label }: { svg: string; label: string }) {
  return <div className="ch-qr-frame" role="img" aria-label={label} dangerouslySetInnerHTML={{ __html: svg }} />;
}

/** 平台要填的几项：凭据只写不读，留空沿用。 */
function Fields({ fields, values, secrets, disabled, onChange }: {
  fields: readonly ChannelConfigFieldView[]; values: Record<string, string>; secrets?: Record<string, boolean>; disabled: boolean; onChange: (values: Record<string, string>) => void;
}) {
  return (
    <div className="ch-fields">
      {fields.map((field) => (
        <label className="lbl ch-field-row" key={field.key}>
          <span className="ch-field-title">{field.title}{field.required ? " *" : ""}</span>
          <input
            className="field"
            type={field.sensitive ? "password" : "text"}
            autoComplete="off"
            disabled={disabled}
            placeholder={field.sensitive && secrets?.[field.key] ? t("已填写，留空则保持不变") : undefined}
            value={values[field.key] ?? ""}
            onChange={(event) => onChange({ ...values, [field.key]: event.target.value })}
          />
          {field.description ? <span className="note ch-field-desc">{field.description}</span> : null}
        </label>
      ))}
    </div>
  );
}

/** 填凭据，先试再存。加线路和改线路共用。onBack：卡片里从扫码改成手动填的那一页，左边是「返回」。initial：上一次填的，没登上回来改。 */
export function ConfigForm({ platform, line, save, saveLabel, card, onBack, initial }: { platform: ChannelPlatformView; line?: ChannelLineView; initial?: Record<string, string>; save: (values: Record<string, string>, botName?: string) => Promise<void>; saveLabel: string; card?: CardActions; onBack?: () => void }) {
  const [values, setValues] = useState<Record<string, string>>(initial ?? line?.config ?? {});
  const [busy, setBusy] = useState<"test" | "save" | null>(null);
  const [saved, setSaved] = useState(false);
  const [result, setResult] = useState<ChannelTestResult | null>(null);
  const botName = result?.ok ? result.botName : undefined;
  const missing = platform.config.find((field) => field.required && !values[field.key]?.trim() && !line?.secrets[field.key]);

  const run = async (what: "test" | "save") => {
    setSaved(false);
    // 已存的凭据不会发回浏览器，要试就得重新填
    const need = missing ?? (what === "test" ? platform.config.find((field) => field.sensitive && field.required && !values[field.key]?.trim()) : undefined);
    if (need) return setResult({ ok: false, error: what === "test" && !missing ? t("测试连接需要重新填写「{field}」。", { field: need.title }) : t("请填写「{field}」。", { field: need.title }) });
    setBusy(what);
    setResult(null);
    try {
      if (what === "test") setResult(await testChannel(platform.id, values));
      else {
        // 新加的先试：不对就不往下走；要提醒的（会把别处顶掉）先给他看一眼，再点一次才接
        if (!line && !platform.hasLogin && !result?.ok) {
          const tested = await testChannel(platform.id, values);
          if (!tested.ok || tested.notes?.length) return setResult(tested);
          return await save(values, tested.botName);
        }
        await save(values, botName);
        setSaved(true);
      }
    } catch (caught) {
      setResult({ ok: false, error: errText(caught) });
    } finally {
      setBusy(null);
    }
  };

  const error = result && !result.ok ? result.error : null;
  const submit = <button type="button" className="hob-btn hob-btn-primary" disabled={busy !== null || card?.busy} onClick={() => void run("save")}>{busy === "save" ? t("正在保存…") : saveLabel}</button>;
  return (
    <div className={card ? "ch-card-form" : "group-card ch-section-card"}>
      {!line && platform.setup ? <Markdown className="md ch-setup" text={platform.setup} /> : null}
      <Fields fields={platform.config} values={values} secrets={line?.secrets} disabled={busy !== null || Boolean(card?.busy)} onChange={(next) => { setValues(next); setSaved(false); setResult(null); }} />
      {result?.ok ? (
        <div className="ch-test-ok">
          {t("连接成功：{name}", { name: result.botName })}
          {result.notes?.map((note) => <div className="ch-test-note" key={note}>{note}</div>)}
          {result.notes?.length && !line ? <div className="ch-test-note">{t("如需继续连接，请点击「{button}」。", { button: saveLabel })}</div> : null}
        </div>
      ) : null}
      {card ? (
        <>
          {error ? <div className="badline" role="alert">{error}</div> : null}
          <CardButtons card={card} {...(onBack ? { label: t("返回"), onClick: onBack } : {})}>{submit}</CardButtons>
        </>
      ) : (
        <SaveRow
          saved={saved}
          error={error}
          lead={platform.hasLogin ? undefined : <button type="button" className="hob-btn" disabled={busy !== null} onClick={() => void run("test")}>{busy === "test" ? t("正在测试…") : t("测试连接")}</button>}
        >
          {submit}
        </SaveRow>
      )}
    </div>
  );
}

/** 扫码、填验证码登录：每一步长什么样由平台说了算，这里照着画。onBack：卡片里填的凭据没登上，回去改。 */
export function Login({ start, onDone, onCancel, onManual, onBack, card }: { onBack?: () => void; start: ChannelLoginStart; onDone: (line: ChannelLineView) => void; onCancel: () => void; onManual?: () => void; card?: CardActions }) {
  const [now, setNow] = useState<ChannelLoginResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  /** 第几次开；again = 用户点了「重新开始」 */
  const [round, setRound] = useState({ n: 0, again: false });
  const restart = () => setRound({ n: round.n + 1, again: true });
  const step = now?.step, failed = error ?? (step?.kind === "error" ? step.message || t("登录失败。") : null);
  const given = useRef(start);

  // 每一轮新开一次登录；离开或重来时告诉平台不用等了。
  // 卡片里离开不取消：换个对话再回来、手机和电脑同时开着，都是同一个二维码（服务端按卡片复用，闲置久了自己停）
  useEffect(() => {
    let left = false, id = "";
    const cancel = () => { if (id && !card) void cancelChannelLogin(id).catch(() => undefined); };
    setNow(null);
    setError(null);
    startChannelLogin(!card || !round.n ? given.current : round.again ? { ...given.current, again: true } : { ...given.current, values: {}, again: false }).then((result) => { id = result.sessionId; if (left) cancel(); else setNow(result); }, (caught) => { if (!left) setError(errText(caught)); });
    return () => { left = true; cancel(); };
  }, [round]);

  const advance = async (request: Promise<ChannelLoginResult>) => {
    try {
      const next = await request;
      setNow((current) => (current?.sessionId === next.sessionId ? next : current));
    } catch (caught) {
      // 另一台设备在同一张卡上重新开始了：接上它那个二维码，不再要新的
      if (card && caught instanceof ApiError && caught.status === 404) setRound((last) => ({ n: last.n + 1, again: false }));
      else setError(errText(caught));
    }
  };
  useEffect(() => {
    if (now?.line) return onDone(now.line);
    if (now?.step.kind !== "qr") return;
    const timer = setTimeout(() => void advance(pollChannelLogin(now.sessionId)), 2000);
    return () => clearTimeout(timer);
  }, [now]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!now || !step?.needsInput || !input.trim()) return;
    setBusy(true);
    await advance(submitChannelLogin(now.sessionId, { [step.needsInput.key]: input.trim() }));
    setInput("");
    setBusy(false);
  };

  return (
    <form className="ch-login-box" onSubmit={(event) => void submit(event)}>
      {failed ? <div className="badline" role="alert">{failed}</div>
        : step?.kind === "code" && step.needsInput ? (
          <>
            <span>{step.message || t("请填写{label}", { label: step.needsInput.label })}</span>
            <input className="field ch-login-input" autoFocus autoComplete="one-time-code" aria-label={step.needsInput.label} placeholder={step.needsInput.label} disabled={busy} value={input} onChange={(event) => setInput(event.target.value)} />
          </>
        ) : (
          <>
            {step?.qrSvg ? <Qr svg={step.qrSvg} label={t("登录二维码")} /> : <div className="ch-qr-frame loading" aria-busy="true" />}
            <span>{step ? step.message || t("使用手机扫描二维码") : t("正在获取二维码…")}</span>
          </>
        )}
      {card ? (
        <CardButtons card={card} {...(failed && onBack ? { label: t("返回"), onClick: onBack } : {})}>
          {failed ? <button type="button" className="hob-btn hob-btn-primary" disabled={card.busy} onClick={restart}>{t("重新开始")}</button>
            : step?.kind === "code" ? <button type="submit" className="hob-btn hob-btn-primary" disabled={card.busy || busy || !input.trim()}>{t("提交")}</button>
            : onManual ? <button type="button" className="hob-btn" disabled={card.busy} onClick={onManual}>{t("手动填写")}</button> : null}
        </CardButtons>
      ) : (
        <div className="ch-login-actions">
          {!failed && step?.kind === "code" ? <button type="submit" className="hob-btn hob-btn-primary hob-btn-sm" disabled={busy || !input.trim()}>{t("提交")}</button> : null}
          <button type="button" className="hob-btn hob-btn-sm" onClick={restart}>{t("重新开始")}</button>
          {onManual ? <button type="button" className="hob-btn hob-btn-sm" onClick={onManual}>{t("手动填写")}</button> : null}
          <button type="button" className="hob-btn hob-btn-sm" onClick={onCancel}>{t("取消")}</button>
        </div>
      )}
    </form>
  );
}

/** 还没认主人的线路：把配对码发给机器人，或者点开、扫一下。 */
export function Pairing({ line, platform, card }: { line: ChannelLineView; platform: string; card?: CardActions }) {
  const [busy, setBusy] = useState(false);
  const { code, url, qrSvg, expiresAt } = line.pairing ?? {};
  const again = async () => {
    setBusy(true);
    await pairChannelAgain(line.id).catch((caught) => setNotice(errText(caught)));
    setBusy(false);
  };
  const open = url ? <a className="hob-btn hob-btn-primary" href={url} target="_blank" rel="noreferrer">{t("在 {platform} 中打开", { platform })}{card ? null : <Icon name="out" size={14} />}</a> : null;
  return (
    <div className="ch-pairing-block">
      {qrSvg ? <Qr svg={qrSvg} label={t("配对二维码")} /> : null}
      {card ? null : open}
      <div className="ch-pairing-text">{url ? t("请扫码或点击链接，在 {platform} 中点击「开始」或发送消息完成配对。无法打开时，请将配对码发送给 {bot}：", { platform, bot: line.botName || t("机器人") }) : line.botName ? t("请在 {platform} 中将配对码发送给 {bot}：", { platform, bot: line.botName }) : t("请在 {platform} 中通过私聊将配对码发送给机器人：", { platform })}</div>
      {code ? <button type="button" className="ch-code" title={t("复制配对码")} aria-label={t("复制配对码")} onClick={() => copyCommand(code)}><code>{code}</code><Icon name="copy" size={14} /></button> : null}
      <div className="note">
        {expiresAt ? (Date.parse(expiresAt) < Date.now() ? t("配对码已过期。") : t("配对码有效期至 {time}。", { time: new Date(expiresAt).toLocaleString([], { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) })) : null}
        {" "}<button type="button" className="hob-state-link" disabled={busy || card?.busy} onClick={() => void again()}>{t("重新生成配对码")}</button>
      </div>
      {card ? (
        <CardButtons card={card}>
          {open && !card.busy ? open
            : url ? <button type="button" className="hob-btn hob-btn-primary" disabled>{t("在 {platform} 中打开", { platform })}</button>
            : code ? <button type="button" className="hob-btn hob-btn-primary" disabled={card.busy} onClick={() => copyCommand(code)}>{t("复制配对码")}</button> : null}
        </CardButtons>
      ) : null}
    </div>
  );
}
