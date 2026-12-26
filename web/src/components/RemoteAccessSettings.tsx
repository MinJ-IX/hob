// 设置 → 远程访问：通过本机 Tailscale serve / funnel 在其他网络中打开 Hob。
import { useEffect, useState } from "react";
import { t, tIn } from "../../../shared/i18n.ts";
import type { RemoteAccessMode, RemoteAccessView } from "../../../shared/types.ts";
import { Icon } from "../icons.tsx";
import { loadRemoteAccess, setRemoteAccess } from "../store.ts";
import { errText } from "./ChannelBinding.tsx";
import { DialogShell } from "./DialogShell.tsx";
import { ErrorState } from "./ErrorState.tsx";
import { Command, copyCommand, Group, PageHead, Seg } from "./SettingsParts.tsx";
import { DelayedSkeleton } from "./Skeleton.tsx";

function modeDescription(mode: RemoteAccessMode): string {
  switch (mode) {
    case "serve": return t("登录同一个 Tailscale 网络的设备可以打开。");
    case "funnel": return t("任何人都可以打开登录页面，请使用安全的登录密码。");
    default: return t("只能通过现有地址打开 Hob。");
  }
}

function sameOriginUrl(url: string | undefined): boolean {
  if (!url || typeof location === "undefined") return false;
  try {
    return new URL(url).origin.toLowerCase() === location.origin.toLowerCase();
  } catch {
    return false;
  }
}

export interface RemoteAccessContentProps {
  view: RemoteAccessView | null;
  error: string | null;
  busyMode: RemoteAccessMode | null;
  checking: boolean;
  onRefresh: () => void;
  onSelect: (mode: RemoteAccessMode) => void;
  onRetryProblem: () => void;
}

export function RemoteAccessContent({
  view,
  error,
  busyMode,
  checking,
  onRefresh,
  onSelect,
  onRetryProblem,
}: RemoteAccessContentProps) {
  const busy = busyMode !== null;

  return (
    <>
      <PageHead
        title={t("远程访问")}
        desc={t("通过 Tailscale 在其他网络中打开 Hob，无需域名或开放端口。")}
      />
      {error ? (
        <ErrorState title={t("远程访问状态加载失败")} error={error} onRetry={onRefresh} />
      ) : !view ? (
        <DelayedSkeleton count={2} />
      ) : view.state === "ready" ? (
        <Group>
          <div className="group-card ra-card">
            <div className="ra-mode-row">
              <Seg
                ariaLabel={t("远程访问方式")}
                items={[
                  { key: "off", label: tIn("远程访问的状态", "关闭") },
                  { key: "serve", label: t("仅 Tailscale 网络") },
                  { key: "funnel", label: t("公网") },
                ]}
                value={view.mode}
                disabled={busy}
                onChange={onSelect}
              />
              {busy ? (
                <span className="ra-busy" role="status">
                  <Icon name="spin" size={14} className="spin" />
                  <span>{busyMode === "off" ? t("正在关闭…") : t("正在开启…")}</span>
                </span>
              ) : null}
            </div>
            <p className="note ra-note">{modeDescription(view.mode)}</p>
            {view.mode !== "off" && view.url ? (
              <div className="ra-url-row">
                <a className="ra-url" href={view.url} target="_blank" rel="noreferrer">
                  <span>{view.url}</span>
                  <Icon name="out" size={13} />
                </a>
                <button type="button" className="hob-btn hob-btn-sm" onClick={() => copyCommand(view.url!)}>
                  {t("复制")}
                </button>
              </div>
            ) : null}
            {view.problem ? (
              <div className="err ra-problem" role="alert">
                <p className="ra-problem-text">{view.problem.text}</p>
                {view.problem.command ? <Command value={view.problem.command} /> : null}
                <div className="ra-actions">
                  {view.problem.link ? (
                    <a className="hob-btn hob-btn-primary hob-btn-sm" href={view.problem.link} target="_blank" rel="noreferrer">
                      {t("前往启用")}
                      <Icon name="out" size={13} />
                    </a>
                  ) : null}
                  <button type="button" className="hob-btn hob-btn-sm" disabled={busy} onClick={onRetryProblem}>
                    {t("重试")}
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        </Group>
      ) : view.state === "missing" ? (
        <Group>
          <div className="group-card ra-card">
            <p className="ra-desc">{t("未找到 Tailscale。请在运行 Hob 的电脑上安装并登录 Tailscale。")}</p>
            <div className="ra-actions">
              <a className="hob-btn hob-btn-primary" href="https://tailscale.com/download" target="_blank" rel="noreferrer">
                {t("下载 Tailscale")}
                <Icon name="out" size={13} />
              </a>
              <button type="button" className="hob-btn" disabled={checking} onClick={onRefresh}>
                {checking ? t("正在检查…") : t("重新检查")}
              </button>
            </div>
          </div>
        </Group>
      ) : view.state === "offline" ? (
        <Group>
          <div className="group-card ra-card">
            <p className="ra-desc">{t("Tailscale 未连接。请在运行 Hob 的电脑上登录并连接 Tailscale。")}</p>
            <div className="ra-actions">
              <button type="button" className="hob-btn hob-btn-primary" disabled={checking} onClick={onRefresh}>
                {checking ? t("正在检查…") : t("重新检查")}
              </button>
            </div>
          </div>
        </Group>
      ) : (
        <Group>
          <div className="group-card ra-card">
            <p className="ra-desc">{t("Hob 运行在容器中。请在主机上安装 Tailscale，并运行以下命令：")}</p>
            {view.hostCommands?.[0] ? <Command value={view.hostCommands[0]} /> : null}
            {view.hostCommands?.[1] ? (
              <>
                <p className="note ra-note">{t("应用使用以下命令：")}</p>
                <Command value={view.hostCommands[1]} />
              </>
            ) : null}
            <p className="note ra-note">{t("运行后，通过 Tailscale 地址打开 Hob。")}</p>
          </div>
        </Group>
      )}
    </>
  );
}

export function RemoteAccessSection() {
  const [view, setView] = useState<RemoteAccessView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [busyMode, setBusyMode] = useState<RemoteAccessMode | null>(null);
  const [lastAttempt, setLastAttempt] = useState<RemoteAccessMode | null>(null);
  const [confirmMode, setConfirmMode] = useState<"funnel" | "off" | null>(null);

  const refresh = async () => {
    setChecking(true);
    setError(null);
    try {
      setView(await loadRemoteAccess());
    } catch (caught) {
      setError(errText(caught));
    } finally {
      setChecking(false);
    }
  };

  useEffect(() => {
    void refresh();
  }, []);

  const apply = async (next: RemoteAccessMode) => {
    setLastAttempt(next);
    setBusyMode(next);
    setError(null);
    try {
      setView(await setRemoteAccess(next));
    } catch (caught) {
      setError(errText(caught));
    } finally {
      setBusyMode(null);
    }
  };

  const handleSelect = (next: RemoteAccessMode) => {
    if (!view || busyMode !== null || next === view.mode) return;
    if (next === "funnel" && view.mode !== "funnel") {
      setConfirmMode("funnel");
      return;
    }
    if (next === "off" && sameOriginUrl(view.url)) {
      setConfirmMode("off");
      return;
    }
    void apply(next);
  };

  const retryTarget: RemoteAccessMode = lastAttempt ?? (view?.mode === "off" ? "serve" : (view?.mode ?? "serve"));

  return (
    <>
      <RemoteAccessContent
        view={view}
        error={error}
        busyMode={busyMode}
        checking={checking}
        onRefresh={() => void refresh()}
        onSelect={handleSelect}
        onRetryProblem={() => void apply(retryTarget)}
      />
      {confirmMode === "funnel" ? (
        <DialogShell
          label={t("开启公网访问")}
          title={t("开启公网访问")}
          onClose={() => setConfirmMode(null)}
          onSubmit={(event) => {
            event.preventDefault();
            setConfirmMode(null);
            void apply("funnel");
          }}
          actions={(
            <>
              <button type="button" className="hob-btn" onClick={() => setConfirmMode(null)}>{t("取消")}</button>
              <button type="submit" className="hob-btn hob-btn-primary">{t("开启公网访问")}</button>
            </>
          )}
        >
          <p className="note">{t("开启后，公网上任何人都能打开 Hob 的登录页面，请确认登录密码足够安全。")}</p>
        </DialogShell>
      ) : confirmMode === "off" ? (
        <DialogShell
          label={t("关闭远程访问")}
          title={t("关闭远程访问")}
          onClose={() => setConfirmMode(null)}
          onSubmit={(event) => {
            event.preventDefault();
            setConfirmMode(null);
            void apply("off");
          }}
          actions={(
            <>
              <button type="button" className="hob-btn" onClick={() => setConfirmMode(null)}>{t("取消")}</button>
              <button type="submit" className="hob-btn hob-btn-danger">{tIn("关掉远程访问", "关闭")}</button>
            </>
          )}
        >
          <p className="note">{t("关闭后，通过该地址打开的 Hob 会断开。")}</p>
        </DialogShell>
      ) : null}
    </>
  );
}
