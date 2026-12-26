import { t } from "../../../shared/i18n.ts";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { copyText } from "../clipboard.ts";
import { iconSvg } from "../icons.tsx";
import { MermaidCard } from "./MermaidCard.tsx";
import { hasCode, hasMath, isHighlightLoaded, loadHighlight, loadMath, renderInlineMarkdown, renderMarkdown } from "../markdown.ts";
import { getKnowledgeEntry, openEmbeddedImage, openFilePreview, setNotice } from "../store.ts";
import { ApiError } from "../api.ts";
import { parseKnowledgeLink } from "../../../shared/knowledge.ts";
import { knowledgeFind } from "../knowledge-highlight.ts";

export async function openKnowledgeCitation(entryId: string, chunk?: number) {
  try {
    const view = await getKnowledgeEntry(entryId, chunk);
    openFilePreview(view.entry.path, view.entry.name, { find: view.chunk ? knowledgeFind(view.chunk.text) : undefined, page: view.chunk?.page });
  } catch (e) {
    setNotice(e instanceof ApiError && e.status === 404 ? t("这份资料已经删除") : t("无法打开资料：{error}", { error: e instanceof Error ? e.message : String(e) }));
  }
}

export const Markdown = memo(function Markdown({ text, className, inline, streaming, mentions, onMathRendered, onCodeHighlighted }: { text: string; className?: string; inline?: boolean; streaming?: boolean; mentions?: string[]; onMathRendered?: () => void; onCodeHighlighted?: () => void }) {
  const [mathVersion, refresh] = useState(0);
  const [codeVersion, refreshCode] = useState(0);
  useEffect(() => {
    let active = true;
    if (hasMath(text)) void loadMath().then(() => { if (active) refresh((n) => n + 1); }).catch(() => {});
    if (!inline && !isHighlightLoaded() && hasCode(text)) {
      void loadHighlight().then(() => { if (active) refreshCode((n) => n + 1); }).catch(() => {});
    }
    return () => { active = false; };
  }, [text, inline]);
  useEffect(() => { if (mathVersion) onMathRendered?.(); }, [mathVersion, onMathRendered]);
  useEffect(() => { if (codeVersion) onCodeHighlighted?.(); }, [codeVersion, onCodeHighlighted]);
  // 整个界面跟着一份状态重画（回首页、任务进度推送），正文没变就不再解析一遍，长任务、长对话才不卡
  const mentionKey = mentions?.join("\n");
  const html = useMemo(() => (inline ? renderInlineMarkdown(text) : renderMarkdown(text, mentions)), [text, inline, mentionKey, mathVersion, codeVersion]);
  // 图示画在正文里它自己的位置；还在输出时每个字都会重写正文，写完再画
  const root = useRef<HTMLDivElement>(null);
  const [diagrams, setDiagrams] = useState<HTMLElement[]>([]);
  useLayoutEffect(() => {
    const found = streaming || !html.includes('class="md-diagram"') ? [] : [...root.current!.querySelectorAll<HTMLElement>(".md-diagram")];
    for (const place of found) place.replaceChildren();
    setDiagrams((old) => (old.length || found.length ? found : old));
  }, [html, streaming]);
  return <><div ref={root} className={className} data-markdown={html.includes("<img ") ? "" : undefined} onClick={(event) => {
    if (event.target instanceof HTMLImageElement) {
      event.preventDefault(); event.stopPropagation();
      openEmbeddedImage(event.target);
      return;
    }
    const link = (event.target as Element).closest<HTMLAnchorElement>("a.knowledge-citation");
    const citation = link && parseKnowledgeLink(link.getAttribute("href") ?? "");
    if (citation) {
      event.preventDefault(); event.stopPropagation();
      void openKnowledgeCitation(citation.entryId, citation.chunk);
      return;
    }
    const file = (event.target as Element).closest<HTMLAnchorElement>("a.file-link");
    if (file) {
      event.preventDefault(); event.stopPropagation();
      const href = file.getAttribute("href") ?? "";
      let path = href;
      try { path = decodeURIComponent(href); } catch { /* 地址里有落单的 %：照原样当路径 */ }
      openFilePreview(path, path.split("/").pop() || path);
      return;
    }
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>(".code-copy");
    if (!button) return;
    event.stopPropagation();
    const code = button.closest(".code-block")?.querySelector("code")?.textContent ?? "";
    void copyText(code.endsWith("\n") ? code.slice(0, -1) : code).then((ok) => {
      if (!ok) { setNotice(t("复制失败：浏览器不允许写入剪贴板")); return; }
      button.classList.add("copied");
      button.innerHTML = iconSvg("check", 15);
      button.setAttribute("aria-label", t("已复制"));
      window.setTimeout(() => { button.classList.remove("copied"); button.innerHTML = iconSvg("copy", 15); button.setAttribute("aria-label", t("复制代码")); }, 1500);
    });
  }} dangerouslySetInnerHTML={{ __html: html + (streaming ? '<span class="cur"></span>' : "") }} />
    {diagrams.map((place, i) => createPortal(<MermaidCard source={place.dataset.source ?? ""} className="md-diagram-card" />, place, String(i)))}
  </>;
});
