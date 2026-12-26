// 设置 → 电脑：接入自己的电脑，和每台允许哪些助手使用。电脑那一头运行 `hob connect`。
import { useEffect, useRef, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import { shownPath, SYSTEMS, type ComputerPairing, type ComputerView, type HobAddress } from "../../../shared/computers.ts";
import { hasAccount } from "../account.ts";
import { Icon } from "../icons.tsx";
import { adoptFolders, deleteComputer, loadComputers, openSettingsSection, pairComputer, patchComputer, useApp, useAppSelect } from "../store.ts";
import { fmtWhen } from "../util.ts";
import { Confirm } from "./AccountSettings.tsx";
import { Avatar } from "../sprites.tsx";
import { errText } from "./ChannelBinding.tsx";
import { DialogShell } from "./DialogShell.tsx";
import { EmptyState } from "./EmptyState.tsx";
import { ErrorState } from "./ErrorState.tsx";
import { Select } from "./Select.tsx";
import { Command, PageHead, Seg } from "./SettingsParts.tsx";
import { DelayedSkeleton } from "./Skeleton.tsx";

/** 地址下拉项与纯文本展示：public 不写类型，其余标出网络范围 */
export function hobAddressLabel(item: HobAddress): string {
  switch (item.kind) {
    case "lan": return t("{url}（局域网）", { url: item.url });
    case "tailscale": return t("{url}（Tailscale）", { url: item.url });
    case "local": return t("{url}（仅本机）", { url: item.url });
    default: return item.url;
  }
}

/** 选定地址的网络范围说明；仅本机且单用户时给出前往远程访问的按钮 */
export function HobAddressHint({
  address,
  multiUser,
  onOpenRemoteAccess,
}: {
  address: HobAddress | undefined;
  multiUser: boolean;
  onOpenRemoteAccess: () => void;
}) {
  if (!address || address.kind === "public") return null;
  if (address.kind === "lan") return <p className="note cp-addr-hint">{t("该电脑需要与 Hob 在同一局域网。")}</p>;
  if (address.kind === "tailscale") return <p className="note cp-addr-hint">{t("该电脑需要登录同一个 Tailscale 网络。")}</p>;
  return (
    <p className="note cp-addr-hint">
      {t("该地址只能在运行 Hob 的电脑上使用。接入其他电脑前，请先开启远程访问。")}
      {!multiUser ? (
        <>
          {" "}
          <button type="button" className="link" onClick={onOpenRemoteAccess}>{t("远程访问")}</button>
        </>
      ) : null}
    </p>
  );
}

function Pair({ onClose }: { onClose: () => void }) {
  const computers = useAppSelect((s) => s.computers) ?? [];
  const me = useAppSelect((s) => s.me);
  const before = useRef(new Set(computers.map((item) => item.id)));
  const [pairing, setPairing] = useState<ComputerPairing | null>(null);
  const [addresses, setAddresses] = useState<HobAddress[]>([]);
  const [selectedAddress, setSelectedAddress] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const [expired, setExpired] = useState(false);
  const [system, setSystem] = useState<"unix" | "windows">(/win/i.test(navigator.platform) ? "windows" : "unix");
  useEffect(() => {
    let left = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setPairing(null); setError(null); setExpired(false);
    pairComputer(selectedAddress).then((next) => {
      if (left) return;
      setPairing(next);
      setAddresses(next.addresses);
      timer = setTimeout(() => setExpired(true), Math.max(0, Date.parse(next.expiresAt) - Date.now()));
    }, (caught) => { if (!left) setError(errText(caught)); });
    return () => { left = true; clearTimeout(timer); };
  }, [round, selectedAddress]);
  const joined = computers.find((item) => !before.current.has(item.id));
  const activeUrl = pairing?.address ?? selectedAddress ?? addresses[0]?.url;
  const activeAddress = addresses.find((item) => item.url === activeUrl) ?? addresses[0];

  return (
    <DialogShell label={t("接入电脑")} title={t("接入电脑")} onClose={onClose} onSubmit={(event) => { event.preventDefault(); onClose(); }}
      actions={joined ? <button type="submit" className="hob-btn hob-btn-primary">{t("完成")}</button> : <button type="button" className="hob-btn" onClick={onClose}>{t("取消")}</button>}>
      {joined ? (
        <>
          <p className="cp-joined" role="status"><Icon name="check" size={16} />{t("已接入「{name}」。", { name: joined.name })}</p>
          <p className="note">{joined.platform === "linux" ? t("关闭终端后连接会断开。需要开机自动连接时，请在该电脑上运行以下命令：") : t("关闭终端后连接会断开。需要登录系统后自动连接时，请在该电脑上运行以下命令：")}</p>
          {pairing ? <Command value={pairing[joined.platform === "win32" ? "windows" : "unix"].install} /> : null}
        </>
      ) : (
        <>
          <Seg ariaLabel={t("要接入的电脑")} items={[{ key: "unix", label: "macOS / Linux" }, { key: "windows", label: "Windows" }]} value={system} onChange={setSystem} />
          {addresses.length > 0 ? (
            <div className="gcreate-field cp-addr">
              <span>{t("Hob 的地址")}</span>
              {addresses.length === 1 ? (
                <div className="cp-addr-single">{hobAddressLabel(addresses[0]!)}</div>
              ) : (
                <Select
                  value={activeAddress?.url ?? ""}
                  aria-label={t("Hob 的地址")}
                  disabled={!pairing && !error}
                  onChange={(next) => setSelectedAddress(next)}
                  options={addresses.map((item) => ({ value: item.url, label: hobAddressLabel(item) }))}
                />
              )}
              <HobAddressHint
                address={activeAddress}
                multiUser={hasAccount(me)}
                onOpenRemoteAccess={() => {
                  onClose();
                  openSettingsSection("remote-access");
                }}
              />
            </div>
          ) : null}
          <p className="note">{system === "windows" ? t("在要接入的电脑上打开 PowerShell，运行以下命令：") : t("在要接入的电脑上打开终端，运行以下命令：")}</p>
          {pairing ? <Command value={pairing[system].connect} disabled={expired} /> : error ? null : <DelayedSkeleton count={1} compact />}
          {error || expired ? (
            <div className="err" role="alert">{error ?? t("配对码已过期。")} <button type="button" className="link" onClick={() => setRound(round + 1)}>{t("重新获取")}</button></div>
          ) : <p className="note" role="status">{t("正在等待电脑连接。命令 10 分钟内有效，仅可使用一次。")}</p>}
          <ul className="cp-notes">
            <li>{t("电脑上需要安装 Node.js 22 或更高版本。")}</li>
            <li>{t("接入后，助手能以当前系统用户的身份在这台电脑上执行命令、读写文件。")}</li>
            <li>{t("由该电脑主动连接 Hob，该电脑无需公网地址或开放端口。")}</li>
          </ul>
        </>
      )}
    </DialogShell>
  );
}

function Edit({ computer, onClose }: { computer: ComputerView; onClose: () => void }) {
  const assistants = useAppSelect((s) => s.assistants);
  const [name, setName] = useState(computer.name);
  const [some, setSome] = useState(Boolean(computer.assistants));
  const [picked, setPicked] = useState<string[]>(computer.assistants ?? []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true); setError(null);
    try { await work(); onClose(); } catch (caught) { setError(errText(caught)); setBusy(false); }
  };
  return (
    <DialogShell label={t("电脑设置")} title={computer.name} onClose={onClose}
      onSubmit={(event) => { event.preventDefault(); void run(() => patchComputer(computer.id, { name: name.trim(), assistants: some ? picked : null })); }}
      actions={<><button type="button" className="hob-btn" onClick={onClose}>{t("取消")}</button><button type="submit" className="hob-btn hob-btn-primary" disabled={busy || !name.trim()}>{t("保存")}</button></>}>
      <label className="gcreate-field"><span>{t("名称")}</span><input maxLength={40} value={name} onChange={(event) => setName(event.target.value)} /></label>
      <div className="gcreate-field">
        <span>{t("允许使用的助手")}</span>
        <Select value={some ? "some" : "all"} aria-label={t("允许使用的助手")} onChange={(value) => setSome(value === "some")} options={[{ value: "all", label: t("全部助手") }, { value: "some", label: t("指定助手") }]} />
      </div>
      {some ? (
        <div className="gcreate-members cp-members" role="group" aria-label={t("允许使用的助手")}>
          {assistants.map((assistant) => {
            const on = picked.includes(assistant.id);
            return (
              <div key={assistant.id} className={`gc-row${on ? " on" : ""}`}>
                <button type="button" className="gc-pick" aria-pressed={on} onClick={() => setPicked(on ? picked.filter((id) => id !== assistant.id) : [...picked, assistant.id])}>
                  <span className="gc-check">{on ? <Icon name="check" size={13} w={2.4} /> : null}</span>
                  <Avatar assistantId={assistant.id} sprite={assistant.sprite} size={30} />
                  <span className="gc-text"><strong>{assistant.name}</strong><small>{t(assistant.duty)}</small></span>
                </button>
              </div>
            );
          })}
        </div>
      ) : null}
      {computer.folders?.length ? <p className="note">{t("这台电脑将文件读写限定在：{folders}", { folders: computer.folders.map(shownPath).join(t("、")) })}</p> : null}
      <Folders computer={computer} />
      <div className="cp-remove dev"><span className="note">{t("移除后，助手无法再使用这台电脑，电脑上的文件不受影响。")}</span><Confirm label={t("移除")} ask={t("确定移除这台电脑？")} confirm={t("移除")} onConfirm={() => run(() => deleteComputer(computer.id))} /></div>
      {error ? <div className="err" role="alert">{error}</div> : null}
    </DialogShell>
  );
}

/** 绑定的文件夹不在 Hob 所在的电脑上：多半是 Hob 搬到了服务器，项目还在原来那台 */
function Folders({ computer }: { computer: ComputerView }) {
  const missing = useAppSelect((s) => s.missingFolders);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  if (!missing && !result) return null;
  const ask = missing > 0 && !result?.ok;
  const run = async () => {
    setBusy(true); setResult(null);
    try {
      const { moved, left } = await adoptFolders(computer.id);
      setResult({ ok: true, text: [t("已将 {n} 个工作目录改为绑定到这台电脑。", { n: moved }), left ? t("另有 {n} 个在这台电脑上未找到。", { n: left }) : ""].join("") });
    } catch (caught) { setResult({ ok: false, text: errText(caught) }); }
    setBusy(false);
  };
  return (
    <div className="gcreate-field">
      <span>{t("工作目录")}</span>
      {ask ? <p className="note">{t("有 {n} 个工作目录在 Hob 所在的电脑上不存在。如果它们在这台电脑上，可以改为绑定到这台电脑，文件夹路径不变。", { n: missing })}</p> : null}
      {ask ? <div><button type="button" className="hob-btn" disabled={busy || !computer.online} onClick={() => void run()}>{busy ? t("正在查找…") : computer.online ? t("查找并绑定") : t("电脑离线")}</button></div> : null}
      {result ? <p className={result.ok ? "note okline" : "err"} role={result.ok ? "status" : "alert"}>{result.text}</p> : null}
    </div>
  );
}

export function ComputersSection() {
  const { computers, missingFolders } = useApp();
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const load = () => { setError(null); loadComputers().catch((caught) => setError(errText(caught))); };
  useEffect(load, []);
  const current = computers?.find((item) => item.id === editing);
  return (
    <>
      <PageHead title={t("电脑")} desc={t("接入自己的电脑后，助手可以使用其中的项目、程序和文件。")} actions={<button type="button" className="hob-btn hob-btn-primary" onClick={() => setAdding(true)}>{t("接入电脑")}</button>} />
      {error ? <ErrorState title={t("电脑列表加载失败")} error={error} onRetry={load} /> : !computers ? <DelayedSkeleton count={3} /> : computers.length ? (
        <div className="hob-group cp-list">
          {computers.map((item) => (
            <button type="button" className="hob-row cp-row" key={item.id} onClick={() => setEditing(item.id)}>
              <span className="hob-row-ic"><Icon name="term" size={16} /></span>
              <span className="cp-text">
                <strong>{item.name}</strong>
                <small>{[SYSTEMS[item.platform], item.user && t("系统用户 {name}", { name: item.user }), item.assistants ? t("{n} 位助手可用", { n: item.assistants.length }) : t("全部助手可用")].filter(Boolean).join(" · ")}</small>
              </span>
              <span className={`cp-state${item.online ? " on" : ""}`}>{item.online ? t("在线") : item.lastSeenAt ? t("离线，最后在线 {time}", { time: fmtWhen(item.lastSeenAt) }) : t("离线")}</span>
              <Icon name="chev" size={14} />
            </button>
          ))}
        </div>
      ) : <EmptyState icon="term" title={t("暂无电脑")} />}
      {computers?.length ? <p className="note">{t("新建助手、群或话题时，可以将工作目录绑定到电脑上的文件夹。未绑定时，也可以在对话中指定电脑。")}</p> : null}
      {computers?.length && missingFolders ? <p className="note">{t("有 {n} 个工作目录在 Hob 所在的电脑上不存在。打开对应的电脑，可以改为绑定到该电脑。", { n: missingFolders })}</p> : null}
      {adding ? <Pair onClose={() => setAdding(false)} /> : null}
      {current ? <Edit computer={current} onClose={() => setEditing(null)} /> : null}
    </>
  );
}

const PICKED = /^([a-z0-9][a-z0-9-]{1,30}):(.*)$/s;

/** 工作目录：先选在哪台，再填路径，合起来写成「电脑 id:/路径」。没接电脑时就是原来那个输入框。 */
export function CwdInput({ value, onChange, host, className, label = t("工作目录") }: { value: string; onChange: (value: string) => void; host: boolean; className?: string; label?: string }) {
  const computers = useAppSelect((s) => s.computers);
  useEffect(() => { if (!computers) void loadComputers().catch(() => undefined); }, []);
  const [, at = "", path = value] = PICKED.exec(value) ?? [];
  const input = <input className={className} value={path} aria-label={label} placeholder={at ? t("该电脑上的文件夹，如 {path}", { path: `${shownPath(computers?.find((item) => item.id === at)?.home ?? "/home/me")}/project` }) : t("如 /workspace/app，创建后不可修改")} onChange={(event) => onChange(at ? `${at}:${event.target.value}` : event.target.value)} />;
  if (!computers?.length) return host ? input : null;
  return (
    <div className="cwd-place">
      <Select value={at} aria-label={t("在哪台电脑")} onChange={(next) => onChange(next ? `${next}:${at ? path : ""}` : host && !at ? path : "")}
        options={[{ value: "", label: host ? t("Hob 所在的电脑") : t("不绑定") }, ...computers.map((item) => ({ value: item.id, label: item.online ? item.name : t("{name}（离线）", { name: item.name }) }))]} />
      {at || host ? input : null}
    </div>
  );
}
