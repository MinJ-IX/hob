// 对话右栏的「渠道」行（助手、群、话题共用）：这个对话接了哪条线路。上级接了线路的话题跟着上级走，只能看。
import { useEffect } from "react";
import { t } from "../../../shared/i18n.ts";
import type { OwnerNodeRef } from "../../../shared/types.ts";
import { ChannelIcon } from "../channel-icons.tsx";
import { lineName, lineOfNode, lineStatus, nodeName, platformName } from "../channels-view.ts";
import { Icon } from "../icons.tsx";
import { setNotice, useApp } from "../store.ts";
import { useChannelBinding } from "./ChannelBinding.tsx";
import { Select } from "./Select.tsx";

export function ChannelRow({ node }: { node: OwnerNodeRef }) {
  const s = useApp();
  const { busy, error, bind, dialog } = useChannelBinding();
  useEffect(() => { if (error) setNotice(t("保存失败：{error}", { error })); }, [error]);
  if (!s.channels?.lines.length) return null;

  const { platforms, lines } = s.channels, { line, follows } = lineOfNode(node, lines, s);
  if (line && follows) {
    const text = t("跟随「{name}」", { name: nodeName(follows, s) });
    return (
      <div className="sidebar-channel-row locked" role="group" aria-label={t("渠道")} aria-disabled="true" title={`${text} · ${lineName(line, platforms)}`}>
        <Icon name="chat" size={15} />
        <span className="sidebar-channel-label">{t("渠道")}</span>
        <span className="sidebar-channel-value following"><ChannelIcon platform={line.platform} size={14} plain /><span className="sidebar-channel-text">{text}</span></span>
        <Icon name="lock" size={13} className="sidebar-channel-lock" />
      </div>
    );
  }

  const choose = async (id: string) => {
    if (id === (line?.id ?? "")) return;
    if (line && !(await bind(line.id, null))) return;
    // 换线路时新的没接上，把原来的接回去
    if (id && !(await bind(id, node)) && line) await bind(line.id, node);
  };
  const options = lines.filter((item) => item === line || !item.node).map((item) => ({
    value: item.id,
    label: lineName(item, platforms),
    icon: <ChannelIcon platform={item.platform} size={18} />,
    meta: [item.botName && platformName(item.platform, platforms), !item.owner && t("待配对"), ["error", "disabled"].includes(item.status.state) && lineStatus(item.status.state)].filter(Boolean).join(" · "),
  }));
  const text = line ? lineName(line, platforms) : t("未连接线路");
  return (
    <>
      <label className={`sidebar-channel-row${busy ? " busy" : ""}`}>
        <Icon name="chat" size={15} />
        <span className="sidebar-channel-label">{t("渠道")}</span>
        <span className={`sidebar-channel-value${line ? "" : " following"}`}>
          {line ? <ChannelIcon platform={line.platform} size={14} plain /> : null}
          <span className="sidebar-channel-text">{text}</span>
        </span>
        <Icon name="updown" size={14} className="sidebar-channel-caret" />
        <Select aria-label={t("渠道")} value={line?.id ?? ""} disabled={busy} align="right" minPopupWidth={210} onChange={(id) => void choose(id)} options={[{ value: "", label: t("未连接线路") }, ...options]} />
      </label>
      {dialog}
    </>
  );
}
