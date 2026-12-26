// 让一条线路和某个对话聊：设置页和对话右栏共用。下面的话题已经单独接了线路时，先问一句再接管。
import { useState } from "react";
import { t } from "../../../shared/i18n.ts";
import type { ChannelTakeoverTopic, OwnerNodeRef } from "../../../shared/types.ts";
import { ApiError } from "../api.ts";
import { ChannelIcon } from "../channel-icons.tsx";
import { lineName, nodeName } from "../channels-view.ts";
import { bindChannel, useApp } from "../store.ts";
import { DialogShell } from "./DialogShell.tsx";

export const errText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function useChannelBinding() {
  const s = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ask, setAsk] = useState<{ lineId: string; node: OwnerNodeRef; topics: ChannelTakeoverTopic[] } | null>(null);

  const bind = async (lineId: string, node: OwnerNodeRef | null, takeover = false): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      await bindChannel(lineId, node, takeover);
      setAsk(null);
      return true;
    } catch (caught) {
      const topics = caught instanceof ApiError ? caught.body?.takeover : undefined;
      if (node && !takeover && Array.isArray(topics) && topics.length) setAsk({ lineId, node, topics: topics as ChannelTakeoverTopic[] });
      else setError(errText(caught));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const dialog = ask ? (
    <DialogShell
      label={t("话题改为跟随")}
      title={t("话题改为跟随")}
      className="topic-mode-dialog ch-takeover-dialog"
      onClose={() => { if (!busy) setAsk(null); }}
      onSubmit={(event) => { event.preventDefault(); void bind(ask.lineId, ask.node, true); }}
      actions={<>
        <button type="button" className="hob-btn" disabled={busy} onClick={() => setAsk(null)}>{t("取消")}</button>
        <button type="submit" className="hob-btn hob-btn-primary" disabled={busy}>{t("确定")}</button>
      </>}
    >
      <div className="topic-mode-body">{t("以下话题已单独连接其他线路，确定后将改为跟随「{name}」：", { name: nodeName(ask.node, s) })}</div>
      <ul className="ch-takeover-list">
        {ask.topics.map((topic) => (
          <li key={topic.topicId} className="ch-takeover-item">
            <span className="ch-takeover-topic">{topic.name}</span>
            <span className="ch-takeover-line"><ChannelIcon platform={topic.platform} size={13} plain /><span>{lineName(s.channels?.lines.find((line) => line.id === topic.lineId) ?? { platform: topic.platform, botName: topic.botName }, s.channels?.platforms)}</span></span>
          </li>
        ))}
      </ul>
      {error ? <div className="badline">{error}</div> : null}
    </DialogShell>
  ) : null;

  return { busy, error, bind, dialog };
}
