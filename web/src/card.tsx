// 只显示一张卡的网页：聊天软件里的链接（带票 ?t=，多用户的服务器上再带 ?u= 写明是谁的）和手机应用（登录后 ?id=，或 ?assistant=&item=&index=）打开它。
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { Card, CardRecord } from "../../shared/cards.ts";
import { localeFromBrowser, setLocale, t } from "../../shared/i18n.ts";
import { ApiError, realApi, req } from "./api.ts";
import { appUrl } from "./base-url.ts";
import { CardView } from "./components/CardView.tsx";
import { ImageViewerHost } from "./components/FilePreview.tsx";
import { applyEvent, useAppSelect } from "./store.ts";
import "github-markdown-css/github-markdown.css";
import "./styles.css";
import "simple-intelligent-ui/styles.css";

const params = new URLSearchParams(location.search);
const ticket = params.get("t");
const user = params.get("u");
const path = ticket ? `${user ? `u/${encodeURIComponent(user)}/` : ""}api/card-view/${encodeURIComponent(ticket)}` : `api/cards?${params}`;
const locale = localeFromBrowser([params.get("lang") ?? navigator.language]);
setLocale(locale);
document.documentElement.lang = locale;

const send = (method: string, body: unknown, keepalive = false) =>
  req<{ card?: CardRecord }>(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body), keepalive });
if (ticket) Object.assign(realApi, {
  answerCard: (_id, action) => send("POST", action),
  saveCardValues: (_id, values, options) => send("PATCH", { values, clientId: options?.clientId }, options?.keepalive),
} satisfies Partial<typeof realApi>);

type Host = Window & { webkit?: { messageHandlers?: { hobCard?: { postMessage(message: unknown): void } } } };
/** 告诉打开它的应用：内容多高、卡交了没有。 */
function tell(message: { type: "size"; height: number } | { type: "done"; state: "submitted" | "expired" }): void {
  (window as Host).webkit?.messageHandlers?.hobCard?.postMessage(message);
  if (window.parent !== window) window.parent.postMessage({ source: "hob-card", ...message }, "*");
}

function CardPage() {
  const [page, setPage] = useState<{ id?: string; card?: Card; error?: string; answering?: boolean }>({});
  const record = useAppSelect((s) => (page.id ? s.cards[page.id] : undefined));
  const state = record?.status !== "done" ? undefined : record.result ? "submitted" : "expired";

  useEffect(() => {
    const load = () => req<{ record?: CardRecord; card?: Card }>(path).then(({ record, card }) => {
      if (record) applyEvent({ type: "card", card: record });
      setPage((old) => ({ id: record?.id, card, answering: old.answering ?? record?.status === "open" }));
    }, (error) => setPage((old) => (old.id || old.card ? old : {
      error: { 401: t("请先登录 Hob 再打开此卡片。"), 404: t("卡片不存在"), 410: t("链接已过期，请返回聊天重新打开。") }[error instanceof ApiError ? error.status : 0] ?? String(error?.message ?? error),
    })));
    void load();
    // 从别处切回来时，这张卡可能已经在别的地方答过了
    const back = () => { if (document.visibilityState === "visible") void load(); };
    document.addEventListener("visibilitychange", back);
    const watch = new ResizeObserver(() => tell({ type: "size", height: document.documentElement.offsetHeight }));
    watch.observe(document.documentElement);
    return () => { document.removeEventListener("visibilitychange", back); watch.disconnect(); };
  }, []);
  useEffect(() => { if (state) tell({ type: "done", state }); }, [state]);

  if (page.error) return <p className="card-page-note">{page.error} {!ticket && <a href={appUrl("./")}>{t("打开 Hob")}</a>}</p>;
  const shown = record ?? (page.card && { id: "inline", card: page.card, status: "open", owner: { type: "assistant", assistantId: "" } } as CardRecord);
  if (!shown) return <p className="card-page-note">{t("正在加载…")}</p>;
  return <>
    <CardView record={shown} fresh={false} bare readOnly={!record} />
    {ticket && page.answering && state === "submitted" && <p className="card-page-note">{t("已提交，可返回聊天继续。")}</p>}
  </>;
}

createRoot(document.getElementById("root")!).render(<main className="card-page"><CardPage /><ImageViewerHost /></main>);
