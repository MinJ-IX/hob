import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useMenu } from "./use-menu.ts";
import { t } from "../../../shared/i18n.ts";
import type { StarredMessage } from "../../../shared/types.ts";
import { copyText } from "../clipboard.ts";
import { SetNavHead } from "./SettingsParts.tsx";
import { Icon } from "../icons.tsx";
import { Avatar } from "../sprites.tsx";
import { goHome, jumpToHistory, loadStars, setNotice, toggleStar, useApp } from "../store.ts";
import { fmtWhen } from "../util.ts";
import { Disclosure } from "./Disclosure.tsx";
import { EmptyState, FilterEmpty } from "./EmptyState.tsx";
import { ErrorState } from "./ErrorState.tsx";
import { Markdown } from "./Markdown.tsx";
import { Masonry } from "./Masonry.tsx";
import { DelayedSkeleton } from "./Skeleton.tsx";

function StarRow({ star }: { star: StarredMessage }) {
  const s = useApp();
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  const menu = useMenu();
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => { const el = body.current; if (el) setLong(el.scrollHeight > 144); }, [star.text]);
  const group = star.conversation.kind === "group" ? s.groups.find((g) => g.id === star.conversation.id) : undefined;
  const topic = star.conversation.kind === "topic" ? s.assistantTopics.find((item) => item.id === star.conversation.id) : undefined;
  const topicOwner = topic ? s.assistants.find((a) => a.id === topic.assistantId) : undefined;
  const assistant = s.assistants.find((a) => a.id === (star.speaker === "user" ? group?.ownerId ?? topic?.assistantId ?? star.conversation.id : star.speaker));
  const name = group?.name
    ?? (topic ? (topicOwner ? `${topicOwner.name} · ${topic.name}` : topic.name) : undefined)
    ?? (star.conversation.kind === "feed" ? `${assistant?.name ?? star.conversation.id}${t("的动态")}` : undefined)
    ?? s.assistants.find((a) => a.id === star.conversation.id)?.name
    ?? star.conversation.id;
  return <div className="star-row">
    <div className="star-meta">{assistant ? <Avatar assistantId={assistant.id} sprite={assistant.sprite} size={28} /> : <Icon name="user" size={22} />}<strong>{name}</strong><span>{fmtWhen(star.at)}</span></div>
    <div className={`star-body md${open ? " open" : ""}`} ref={body}><Markdown text={star.text} /></div>
    {long ? <Disclosure label={t("展开")} open={open} onToggle={() => setOpen(!open)} /> : null}
    <div className="star-actions">
      <button className="hob-icon-btn" title={t("复制")} aria-label={t("复制")} onClick={() => void copyText(star.text).then((ok) => { if (!ok) setNotice(t("复制失败：浏览器不允许写入剪贴板")); })}><Icon name="copy" /></button>
      <button className="hob-icon-btn" title={star.conversation.kind === "feed" ? t("回到首页") : t("跳到原文")} aria-label={star.conversation.kind === "feed" ? t("回到首页") : t("跳到原文")} onClick={() => star.conversation.kind === "feed" ? goHome() : void jumpToHistory(star.conversation, star.itemId)}><Icon name="out" /></button>
      <button className="hob-icon-btn" title={t("更多")} aria-label={t("更多")} onClick={(event) => menu.toggle("star", event.currentTarget)}><Icon name="more" /></button>
      {menu.menu ? createPortal(<div className="amenu" ref={menu.box}><button onClick={() => { menu.close(); void toggleStar(star.conversation, star.itemId); }}>{t("取消收藏")}</button></div>, document.body) : null}
    </div>
  </div>;
}

/** 收藏页：桌面照知识库，左栏是「全部」和有收藏的对话，底部「返回 Hob」；手机顶上返回 + 标题。 */
export function Stars({ narrow }: { narrow: boolean }) {
  const s = useApp();
  const [query, setQuery] = useState("");
  const [only, setOnly] = useState<string | null>(null);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") goHome(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const conversationKey = (star: StarredMessage) => `${star.conversation.kind}:${star.conversation.id}`;
  const nameOf = (star: StarredMessage) => {
    if (star.conversation.kind === "group") return s.groups.find((g) => g.id === star.conversation.id)?.name ?? star.conversation.id;
    if (star.conversation.kind === "feed") return `${s.assistants.find((a) => a.id === star.speaker)?.name ?? star.conversation.id}${t("的动态")}`;
    if (star.conversation.kind === "topic") {
      const topic = s.assistantTopics.find((item) => item.id === star.conversation.id);
      if (topic) {
        const owner = s.assistants.find((a) => a.id === topic.assistantId);
        return owner ? `${owner.name} · ${topic.name}` : topic.name;
      }
      return star.conversation.id;
    }
    return s.assistants.find((a) => a.id === star.conversation.id)?.name ?? star.conversation.id;
  };
  const conversations = [...new Map(s.stars.map((star) => [conversationKey(star), star])).values()];
  const count = (key: string) => s.stars.filter((star) => conversationKey(star) === key).length;
  const words = query.trim().toLocaleLowerCase();
  const stars = s.stars.filter((star) => (!only || conversationKey(star) === only) && star.text.toLocaleLowerCase().includes(words));
  const filters = (
    <div className="hob-chips page-filters" role="tablist" aria-label={t("来自")}>
      <button role="tab" aria-selected={!only} className={`hob-chip${only ? "" : " on"}`} onClick={() => setOnly(null)}>{t("全部")}</button>
      {conversations.map((star) => (
        <button key={conversationKey(star)} role="tab" aria-selected={only === conversationKey(star)} className={`hob-chip${only === conversationKey(star) ? " on" : ""}`} onClick={() => setOnly(conversationKey(star))}>{nameOf(star)}</button>
      ))}
    </div>
  );
  return <main className={`setpage stars-page${narrow ? " narrow" : ""}`}>
    {narrow ? <><div className="sethead"><button className="hob-icon-btn" title={t("返回")} onClick={() => goHome()}><Icon name="left" size={17} /></button><span className="t">{t("收藏")}</span></div>{conversations.length ? filters : null}</> : (
      <nav className="setnav" aria-label={t("收藏")}>
        <SetNavHead title={t("收藏")} onBack={goHome} />
        <div className="setnav-scroll">
        <button className={`navrow${only ? "" : " sel"}`} onClick={() => setOnly(null)}><span>{t("全部")}</span><span className="knowledge-count">{s.stars.length || ""}</span></button>
        {conversations.length ? <div className="knowledge-label">{t("来自")}</div> : null}
        {conversations.map((star) => <button key={conversationKey(star)} className={`navrow${only === conversationKey(star) ? " sel" : ""}`} onClick={() => setOnly(conversationKey(star))}><span>{nameOf(star)}</span><span className="knowledge-count">{count(conversationKey(star))}</span></button>)}
        </div>
      </nav>
    )}
    <section className="stars-main">
      <label className="knowledge-search"><Icon name="search" size={16} /><input aria-label={t("搜索收藏消息")} placeholder={t("搜索收藏消息")} value={query} onChange={(event) => setQuery(event.target.value)} /></label>
      {s.starsError && !s.stars.length ? (
        <ErrorState title={t("收藏加载失败")} error={s.starsError} onRetry={() => void loadStars()} />
      ) : s.starsLoaded === false ? (
        <DelayedSkeleton kind="cards" count={4} />
      ) : !s.stars.length ? (
        <EmptyState icon="star" title={t("暂无收藏的消息")} action={{ label: t("去对话看看"), onClick: () => goHome() }} />
      ) : !stars.length ? (
        <FilterEmpty onReset={() => { setQuery(""); setOnly(null); }} />
      ) : (
        <Masonry className="stars-list" gap={16}>{stars.map((star) => <StarRow key={`${conversationKey(star)}:${star.itemId}`} star={star} />)}</Masonry>
      )}
    </section>
  </main>;
}
