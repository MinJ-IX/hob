// 设置 → 渠道：接上聊天软件里的机器人。要填什么、怎么登录都由平台自己报上来，这里不认识任何一个具体平台。
import { useEffect, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import type { ChannelLineView, ChannelsView } from "../../../shared/types.ts";
import { ChannelIcon } from "../channel-icons.tsx";
import { channelTargets, lineName, lineStatus, nodeKey, nodeName, platformName } from "../channels-view.ts";
import { Icon } from "../icons.tsx";
import { closeSub, createChannel, deleteChannel, loadChannels, openPlugins, openSub, pairChannelAgain, patchChannel, setChannelPublicUrl, setNotice, useApp } from "../store.ts";
import { errText, useChannelBinding } from "./ChannelBinding.tsx";
import { ConfigForm, Login, Pairing } from "./ChannelConnect.tsx";
import { DialogShell } from "./DialogShell.tsx";
import { EmptyState } from "./EmptyState.tsx";
import { ErrorState } from "./ErrorState.tsx";
import { Select } from "./Select.tsx";
import { copyCommand, Group, PageHead, SaveRow, SubBack } from "./SettingsParts.tsx";
import { DelayedSkeleton } from "./Skeleton.tsx";

function Status({ state }: { state: ChannelLineView["status"]["state"] }) {
  return <span className={`ch-status ${state}`}><span className={`ch-dot ${state}`} aria-hidden="true" />{lineStatus(state)}</span>;
}

function LinesPage({ view }: { view: ChannelsView }) {
  const s = useApp();
  const [url, setUrl] = useState(view.publicUrl ?? "");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setBusy(true);
    setSaved(false);
    setError(null);
    try {
      await setChannelPublicUrl(url.trim());
      setSaved(true);
    } catch (caught) {
      setError(errText(caught));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <PageHead title={t("渠道")} desc={t("连接聊天软件中的机器人后，可在聊天软件中与助手、群和话题对话。")} />
      <Group>
        <div className="group-card ch-list">
          {view.lines.map((line) => {
            const title = lineName(line, view.platforms), { state, detail, notes = [] } = line.status;
            const about = [line.botName && platformName(line.platform, view.platforms), line.node ? nodeName(line.node, s, true) : t("未选择对话对象"), !line.owner && t("待配对"), line.waiting && t("{n} 条未发送", { n: line.waiting })];
            const problem = state === "error" ? detail : line.waitingFor ?? notes[0];
            return (
              <button type="button" className="hob-row ch-row" key={line.id} onClick={() => openSub({ kind: "channelLine", id: line.id, title })}>
                <ChannelIcon platform={line.platform} />
                <span className="hob-row-main">
                  <strong className="hob-row-title">{title}</strong>
                  <span className="hob-row-sub">{about.filter(Boolean).join(" · ")}</span>
                  {problem ? <span className={`ch-row-problem ${state}`}>{problem}</span> : null}
                </span>
                <Status state={state} />
                <Icon name="chev" size={15} className="hob-row-chevron" />
              </button>
            );
          })}
          <button type="button" className="hob-row ch-row" onClick={() => openSub({ kind: "addChannel", title: t("添加线路") })}>
            <Icon name="plus" size={16} />
            <span>{t("添加线路")}</span>
          </button>
        </div>
      </Group>
      {view.fixedUrl ? null : <Group>
        <div className="lbl">{t("Hob 的网址")}</div>
        <div className="group-card ch-section-card">
          <input className="field" type="url" aria-label={t("Hob 的网址")} value={url} disabled={busy} placeholder={view.baseUrl ?? "https://hob.example.com"} onChange={(event) => { setUrl(event.target.value); setSaved(false); }} />
          <div className="note">{t("外部可访问的 Hob 网址，用于聊天中的「在 Hob 中打开」链接，部分平台也通过它推送消息。留空时使用上次打开 Hob 的地址。")}</div>
          <SaveRow saved={saved} error={error}><button type="button" className="hob-btn hob-btn-primary" disabled={busy} onClick={() => void save()}>{busy ? t("正在保存…") : t("保存")}</button></SaveRow>
        </div>
      </Group>}
    </>
  );
}

/** 线路在 Hob 里显示的名称；留空就是机器人名。 */
function LineName({ line, fallback }: { line: ChannelLineView; fallback: string }) {
  const [name, setName] = useState(line.name ?? "");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setBusy(true);
    setSaved(false);
    setError(null);
    try {
      await patchChannel(line.id, { name: name.trim() });
      setSaved(true);
    } catch (caught) {
      setError(errText(caught));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Group>
      <div className="lbl">{t("名称")}</div>
      <div className="group-card ch-section-card">
        <input className="field" aria-label={t("名称")} maxLength={40} value={name} disabled={busy} placeholder={fallback} onChange={(event) => { setName(event.target.value); setSaved(false); }} />
        <SaveRow saved={saved} error={error}><button type="button" className="hob-btn hob-btn-primary" disabled={busy} onClick={() => void save()}>{busy ? t("正在保存…") : t("保存")}</button></SaveRow>
      </div>
    </Group>
  );
}

function LinePage({ view, line }: { view: ChannelsView; line: ChannelLineView }) {
  const s = useApp();
  const { busy: binding, error: bindError, bind, dialog } = useChannelBinding();
  const [busy, setBusy] = useState(false);
  const [login, setLogin] = useState(false);
  const [confirm, setConfirm] = useState<"owner" | "delete" | null>(null);
  const platform = view.platforms.find((item) => item.id === line.platform), name = platformName(line.platform, view.platforms);
  const title = lineName(line, view.platforms), { state, detail, notes } = line.status, targets = channelTargets(line.id, view, s);

  const act = async (run: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await run();
      setConfirm(null);
    } catch (caught) {
      setNotice(errText(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <SubBack label={t("渠道")} />
      <div className="ch-detail-head">
        <ChannelIcon platform={line.platform} size={40} />
        <div className="ch-detail-title"><strong>{title}</strong><span>{name} · <Status state={state} /></span></div>
        <button type="button" className="hob-btn hob-btn-sm" disabled={busy} onClick={() => void act(() => patchChannel(line.id, { disabled: !line.disabled }))}>{line.disabled ? t("启用") : t("停用")}</button>
      </div>
      {state === "error" && detail ? <div className="ch-callout error" role="alert"><Icon name="alert" size={15} /><div>{detail}</div></div> : null}
      {notes?.map((note) => <div className="ch-callout" key={note}><Icon name="info" size={15} /><div>{note}</div></div>)}
      {line.waiting ? <div className="ch-callout"><Icon name="info" size={15} /><div>{line.waitingFor ? t("{n} 条消息未发送：{reason}", { n: line.waiting, reason: line.waitingFor }) : t("{n} 条消息待发送，恢复连接后将继续发送。", { n: line.waiting })}</div></div> : null}

      <Group>
        <div className="lbl">{line.owner ? t("已配对的账号") : t("配对账号")}</div>
        <div className="group-card ch-section-card">
          {login ? (
            <Login start={{ lineId: line.id }} onDone={() => { setLogin(false); setNotice(t("已登录")); }} onCancel={() => setLogin(false)} />
          ) : line.owner ? (
            <div className="ch-owner-row">
              <div className="ch-owner-info"><strong>{line.owner.name || line.owner.userId}</strong><span>{t("仅响应该账号的消息")}</span></div>
              {platform?.hasLogin ? <button type="button" className="hob-btn hob-btn-sm" onClick={() => setLogin(true)}>{t("重新登录")}</button> : <button type="button" className="hob-btn hob-btn-sm" disabled={busy} onClick={() => setConfirm("owner")}>{t("更换账号")}</button>}
            </div>
          ) : platform?.hasLogin && !line.pairing ? <button type="button" className="hob-btn hob-btn-primary" onClick={() => setLogin(true)}>{t("登录")}</button> : <Pairing line={line} platform={name} />}
        </div>
      </Group>

      <LineName line={line} fallback={line.botName || name} />

      <Group>
        <div className="lbl">{t("对话对象")}</div>
        <div className="group-card ch-section-card">
          <Select
            className="ch-select"
            aria-label={t("对话对象")}
            value={line.node ? nodeKey(line.node) : ""}
            disabled={binding}
            displayLabel={line.node ? nodeName(line.node, s, true) : undefined}
            onChange={(value) => void bind(line.id, targets.find((target) => target.value === value)?.node ?? null)}
            options={targets}
          />
          <div className="note">{t("选择群或已启用话题的助手时，其下的话题也使用该线路。")}</div>
          {bindError ? <div className="badline">{bindError}</div> : null}
        </div>
      </Group>

      {line.webhook !== undefined ? (
        <Group>
          <div className="lbl">{t("消息接收网址")}</div>
          <div className="group-card ch-section-card">
            {line.webhook ? (
              <button type="button" className="ch-code ch-webhook" title={t("复制")} onClick={() => copyCommand(line.webhook!)}><code>{line.webhook}</code><Icon name="copy" size={14} /></button>
            ) : <div className="badline">{t("尚未设置外部可访问的网址，该平台无法推送消息。请在「渠道」页面填写「Hob 的网址」。")}</div>}
            <div className="note">{t("请填写到「{platform}」后台的事件或回调地址。", { platform: name })}</div>
          </div>
        </Group>
      ) : null}

      {platform?.config.length && !(platform.hasLogin && !Object.keys(line.config).length) ? (
        <Group>
          <div className="lbl">{t("凭据和配置")}</div>
          <ConfigForm key={line.id} platform={platform} line={line} saveLabel={t("保存")} save={async (values) => { await patchChannel(line.id, { values }); }} />
        </Group>
      ) : null}

      <Group>
        <div className="group-card ch-section-card ch-owner-row">
          <div className="ch-owner-info"><strong>{t("删除该线路")}</strong><span>{t("将清除已保存的凭据，Hob 中的对话会保留。")}</span></div>
          <button type="button" className="hob-btn hob-btn-danger hob-btn-sm" disabled={busy} onClick={() => setConfirm("delete")}>{t("删除")}</button>
        </div>
      </Group>

      {dialog}
      {confirm ? (
        <DialogShell
          label={confirm === "owner" ? t("更换账号") : t("删除线路")}
          title={confirm === "owner" ? t("更换账号") : t("删除线路")}
          className="topic-mode-dialog"
          onClose={() => { if (!busy) setConfirm(null); }}
          onSubmit={(event) => { event.preventDefault(); void act(confirm === "owner" ? () => pairChannelAgain(line.id, true) : async () => { await deleteChannel(line.id); closeSub(); }); }}
          actions={<>
            <button type="button" className="hob-btn" disabled={busy} onClick={() => setConfirm(null)}>{t("取消")}</button>
            <button type="submit" className={`hob-btn ${confirm === "delete" ? "hob-btn-danger" : "hob-btn-primary"}`} disabled={busy}>{confirm === "owner" ? t("重新配对") : t("删除")}</button>
          </>}
        >
          <div className="topic-mode-body">{confirm === "owner" ? t("当前账号将无法继续使用该线路，需要使用新的配对码重新配对。") : t("删除「{name}」？再次使用时需要重新填写凭据并配对。", { name: title })}</div>
        </DialogShell>
      ) : null}
    </>
  );
}

/** 加线路：选平台，填凭据或者登录；加好就到它的页面去配对、选和谁聊。 */
function AddPage({ view, platformId }: { view: ChannelsView; platformId?: string }) {
  const [picked, setPicked] = useState(platformId ?? "");
  const [values, setValues] = useState<Record<string, string> | null>(null);
  /** 能登录也能自己填的平台：改成自己填 */
  const [manual, setManual] = useState(false);
  const platform = view.platforms.find((item) => item.id === picked);
  const done = (line: ChannelLineView) => openSub({ kind: "channelLine", id: line.id, title: lineName(line, view.platforms) });
  return (
    <>
      <SubBack label={t("渠道")} />
      <PageHead title={platform?.name ?? t("添加线路")} />
      {!view.platforms.length ? <EmptyState icon="chat" title={t("暂无可用的聊天平台，请先安装提供聊天平台的插件")} action={{ label: t("查看插件"), onClick: () => openPlugins(null, "market") }} />
        : !platform ? (
          <div className="group-card ch-list">
            {view.platforms.map((item) => (
              <button type="button" className="hob-row ch-row" key={item.id} onClick={() => setPicked(item.id)}>
                <ChannelIcon platform={item.id} />
                <span className="hob-row-main">
                  <strong className="hob-row-title">{item.name}</strong>
                  <span className="hob-row-sub">{[item.hasLogin ? t("使用手机扫码登录") : t("需要先创建机器人，下一步提供说明"), item.threads && t("支持话题")].filter(Boolean).join(" · ")}</span>
                </span>
                <Icon name="chev" size={15} className="hob-row-chevron" />
              </button>
            ))}
          </div>
        ) : platform.hasLogin && !manual && (values || !platform.config.some((field) => field.required)) ? (
          <div className="group-card ch-section-card"><Login start={{ platform: platform.id, values: values ?? {} }} onDone={done} onCancel={() => { if (values) { setValues(null); setManual(true); } else setPicked(""); }} onManual={!values && platform.config.length ? () => setManual(true) : undefined} /></div>
        ) : <ConfigForm platform={platform} saveLabel={platform.hasLogin ? t("下一步") : t("保存并继续")} save={async (given, botName) => { if (platform.hasLogin) { setValues(given); setManual(false); } else done((await createChannel(platform.id, given, botName)).line); }} />}
    </>
  );
}

export function ChannelsSection() {
  const { channels, channelsError, sub } = useApp();
  useEffect(() => { void loadChannels(); }, []);
  if (!channels) return <><PageHead title={t("渠道")} />{channelsError ? <ErrorState title={t("渠道信息加载失败")} error={channelsError} onRetry={() => void loadChannels()} /> : <DelayedSkeleton kind="list" />}</>;
  if (sub?.kind === "addChannel") return <AddPage view={channels} platformId={sub.platformId} />;
  if (sub?.kind === "channelLine") {
    const line = channels.lines.find((item) => item.id === sub.id);
    return line ? <LinePage key={line.id} view={channels} line={line} /> : <><SubBack label={t("渠道")} /><EmptyState icon="chat" title={t("该线路已删除")} /></>;
  }
  return <LinesPage view={channels} />;
}
