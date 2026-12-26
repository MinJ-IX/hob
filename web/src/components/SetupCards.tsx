// 对话里的接入卡：用户自己动手的那一步在卡上做，接好了卡自己变成完成。设置页里做同一件事的是 ComputersSettings.tsx。
import { useEffect, useState } from "react";
import type { ComputerSetup as Setup } from "../../../shared/computers.ts";
import { t } from "../../../shared/i18n.ts";
import type { CardRecord, ChannelSetup, ChannelLineView } from "../../../shared/types.ts";
import { hasAccount } from "../account.ts";
import { Icon } from "../icons.tsx";
import { answerCard, createChannel, loadChannels, openSettingsSection, openSub, useApp } from "../store.ts";
import { submitFailureText, wrapCard, type AppActionCardProps } from "./AppActionCards.tsx";
import { CardButtons, ConfigForm, Login, Pairing } from "./ChannelConnect.tsx";
import { HobAddressHint, hobAddressLabel } from "./ComputersSettings.tsx";
import { Select } from "./Select.tsx";
import { copyCommand, Seg } from "./SettingsParts.tsx";

function ComputerDone({ setup }: { setup: Setup }) {
  const joined = setup.outcome === "joined";
  return (
    <div className="aac-compact">
      <span className={`aac-compact-main ${joined ? "ok" : "muted"}`}>
        {joined ? <Icon name="check" size={15} /> : null}
        <span>{joined ? t("已接入「{name}」。", { name: setup.name }) : setup.outcome === "replaced" ? t("「{name}」的命令已由新的卡片取代", { name: setup.name }) : t("已取消接入「{name}」", { name: setup.name })}</span>
      </span>
      {joined ? <button type="button" className="aac-link" onClick={() => openSettingsSection("computers")}>{t("电脑设置")}</button> : null}
    </div>
  );
}

function ChannelDone({ setup }: { setup: ChannelSetup }) {
  const joined = setup.outcome === "joined", platform = setup.platformName;
  const settings = () => {
    openSettingsSection("channels");
    if (setup.line) openSub({ kind: "channelLine", id: setup.line, title: setup.botName ?? platform });
  };
  return (
    <div className="aac-compact">
      <span className={`aac-compact-main ${joined ? "ok" : "muted"}`}>
        {joined ? <Icon name="check" size={15} /> : null}
        <span>{joined ? setup.nodeName ? t("已接入渠道「{platform}」，对话对象为「{name}」。", { platform, name: setup.nodeName }) : t("已接入渠道「{platform}」，尚未选择对话对象。", { platform })
          : setup.outcome === "replaced" ? t("接入渠道「{platform}」的卡片已由新的取代", { platform })
          : setup.outcome === "removed" ? t("线路已删除，渠道「{platform}」未接入", { platform })
          : t("已取消接入渠道「{platform}」", { platform })}</span>
      </span>
      {joined ? <button type="button" className="aac-link" onClick={settings}>{t("渠道设置")}</button> : null}
    </div>
  );
}

export function SetupCard({ record, fresh, itemId, bare = false, readOnly = false, className = "" }: AppActionCardProps) {
  const open = record.status === "open", setup = record.setup!;
  return wrapCard(
    <div className={["b q hob-card hc app-action-card", open ? "" : "aac-done", bare && fresh ? "enter" : "", className].filter(Boolean).join(" ")} data-app-card={setup.kind} data-card-status={record.status}>
      {setup.kind === "channel"
        ? open ? <ChannelSetupCard record={record} setup={setup} readOnly={readOnly} /> : <ChannelDone setup={setup} />
        : open ? <ComputerSetup record={record} setup={setup} readOnly={readOnly} /> : <ComputerDone setup={setup} />}
    </div>, { bare, fresh, itemId });
}

/** 卡上的按钮：点了交给服务端，没成把原因写在卡上。 */
function useCardAction(recordId: string) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const act = async (kind: "renew" | "cancel", text: string, extra?: { address?: string }) => {
    setBusy(true); setError(null);
    const result = await answerCard(recordId, { action: { kind, text, ...extra }, button_text: text });
    if (!result.ok) setError(submitFailureText(result.error));
    setBusy(false);
  };
  return { busy, act, problem: error ? <div className="hc-error" role="alert"><Icon name="alert" size={14} /><span>{error}</span></div> : null };
}

const Wait = ({ children }: { children: string }) => <p className="setup-wait" role="status"><Icon name="spin" size={14} className="spin" />{children}</p>;

/** 渠道接入卡：扫码或填凭据 → 配对 → 等线路在线。做到哪一步看卡上的 line 和线路现在的样子，换台设备打开也接得上。 */
function ChannelSetupCard({ record, setup, readOnly }: { record: CardRecord; setup: ChannelSetup; readOnly: boolean }) {
  const { channels, channelsError } = useApp();
  const platform = channels?.platforms.find((item) => item.id === setup.platform);
  const line = channels?.lines.find((item) => item.id === setup.line);
  const { busy, act, problem } = useCardAction(record.id);
  const [values, setValues] = useState<Record<string, string> | null>(null);
  const needsConfig = platform?.config.some((field) => field.required);
  /** 能扫码也能自己填的平台：改成自己填；填了没登上，回来改也是它 */
  const [manual, setManual] = useState(false);
  useEffect(() => { if (!channels || (setup.line && !line)) void loadChannels(); }, [setup.line]);
  const card = { onCancel: () => void act("cancel", t("取消")), busy: busy || readOnly };

  return (
    <>
      <div className="hc-head"><div className="qt">{t("接入渠道：{name}", { name: setup.platformName })}</div></div>
      <div className="hc-elements">
        <p className="setup-wait">{t("对话对象：{name}", { name: setup.nodeName })}</p>
        {!channels ? (
          channelsError ? (
            <>
              <div className="badline" role="alert">{t("渠道信息加载失败")}{t("：")}{channelsError}</div>
              <CardButtons card={card}><button type="button" className="hob-btn hob-btn-primary" onClick={() => void loadChannels()}>{t("重试")}</button></CardButtons>
            </>
          ) : <><Wait>{t("正在加载…")}</Wait><CardButtons card={card} /></>
        ) : !platform ? (
          <><p className="setup-step">{t("该平台已不可用，提供它的插件可能已卸载或停用。")}</p><CardButtons card={card} /></>
        ) : setup.line ? <ChannelLineStep line={line} platform={platform.name} card={card} />
          : platform.hasLogin && !manual && (values || !needsConfig) ? (
            readOnly ? <CardButtons card={card} /> : (
              <Login card={card} start={{ platform: platform.id, values: values ?? {}, card: record.id, ...(values ? { again: true } : {}) }} onDone={() => undefined} onCancel={card.onCancel}
                onManual={platform.config.length ? () => setManual(true) : undefined} onBack={values ? () => setManual(true) : undefined} />
            )
          ) : (
            <ConfigForm card={card} platform={platform} saveLabel={platform.hasLogin ? t("下一步") : t("保存并继续")} initial={values ?? undefined}
              onBack={manual && !needsConfig ? () => { setValues(null); setManual(false); } : undefined}
              save={async (given, botName) => { if (platform.hasLogin) { setValues(given); setManual(false); } else await createChannel(platform.id, given, botName, record.id); }} />
          )}
        {problem}
      </div>
    </>
  );
}

/** 线路建好以后：没认主人就配对，认了就等它在线。 */
function ChannelLineStep({ line, platform, card }: { line: ChannelLineView | undefined; platform: string; card: { onCancel(): void; busy: boolean } }) {
  const failed = line?.status.state === "error" ? line.status.detail : undefined;
  const reason = failed ? <div className="badline" role="alert">{failed}</div> : null;
  if (line && !line.owner) return <>{reason}<Pairing line={line} platform={platform} card={card} /></>;
  return <>{reason ?? <Wait>{t("正在连接…")}</Wait>}<CardButtons card={card} /></>;
}

function ComputerSetup({ record, setup, readOnly }: { record: CardRecord; setup: Setup; readOnly: boolean }) {
  const { me } = useApp();
  const [system, setSystem] = useState(setup.system);
  const [expired, setExpired] = useState(() => Date.parse(setup.expiresAt) <= Date.now());
  const { busy, act, problem } = useCardAction(record.id);
  useEffect(() => {
    const left = Date.parse(setup.expiresAt) - Date.now();
    setExpired(left <= 0);
    if (left <= 0) return;
    const timer = setTimeout(() => setExpired(true), left);
    return () => clearTimeout(timer);
  }, [setup.expiresAt]);
  const off = busy || readOnly;
  const addresses = setup.addresses ?? [];
  const activeAddress = addresses.find((item) => item.url === setup.address) ?? addresses[0];
  // 配好了却没连上：多半是那台没有能开机启动的地方，先开着终端连
  const command = setup.computer ? setup[system].install.replace(/ --install$/, "") : setup[system].both;

  return (
    <>
      <div className="hc-head"><div className="qt">{t("接入电脑：{name}", { name: setup.name })}</div></div>
      <div className="hc-elements">
        {setup.computer ? (
          <>
            <p className="setup-wait" role="status"><Icon name="spin" size={14} className="spin" />{t("已配对，正在等待电脑连接…")}</p>
            <p className="aac-risk">{t("如果终端提示无法设为自动连接，请在该电脑上运行以下命令。关闭终端后连接会断开。")}</p>
            <pre className="setup-command">{command}</pre>
          </>
        ) : (
          <>
            <Seg ariaLabel={t("要接入的电脑")} items={[{ key: "unix", label: "macOS / Linux" }, { key: "windows", label: "Windows" }]} value={system} onChange={setSystem} />
            {addresses.length > 0 ? (
              <div className="setup-addr">
                {addresses.length > 1 ? (
                  <Select
                    value={activeAddress?.url ?? ""}
                    aria-label={t("Hob 的地址")}
                    disabled={off}
                    onChange={(next) => void act("renew", t("切换地址"), { address: next })}
                    options={addresses.map((item) => ({ value: item.url, label: hobAddressLabel(item) }))}
                  />
                ) : null}
                <HobAddressHint
                  address={activeAddress}
                  multiUser={hasAccount(me)}
                  onOpenRemoteAccess={() => openSettingsSection("remote-access")}
                />
              </div>
            ) : null}
            <p className="setup-step">{system === "windows" ? t("在要接入的电脑上打开 PowerShell，运行以下命令：") : t("在要接入的电脑上打开终端，运行以下命令：")}</p>
            <pre className={`setup-command${expired ? " off" : ""}`}>{command}</pre>
            {expired ? <p className="setup-wait">{t("命令已过期，请重新获取。")}</p>
              : <p className="setup-wait" role="status"><Icon name="spin" size={14} className="spin" />{t("正在等待电脑连接。命令 10 分钟内有效，仅可使用一次。")}</p>}
            <p className="aac-risk">{t("电脑上需要安装 Node.js 22 或更高版本。接入后，助手能以当前系统用户的身份在这台电脑上执行命令、读写文件，并在开机或登录后自动连接。")}</p>
          </>
        )}
        {problem}
        <div className="hc-actions"><button type="button" className="hob-btn" disabled={off} onClick={() => void act("cancel", t("取消"))}>{t("取消")}</button>
          {expired && !setup.computer ? <button type="button" className="hob-btn hob-btn-primary" disabled={off} onClick={() => void act("renew", t("重新获取"), setup.address ? { address: setup.address } : undefined)}>{t("重新获取")}</button>
            : <button type="button" className="hob-btn hob-btn-primary" onClick={() => copyCommand(command)}>{t("复制命令")}</button>}
        </div>
      </div>
    </>
  );
}
