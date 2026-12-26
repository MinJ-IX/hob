import { memo, useMemo } from "react";
import { DEFAULT_CARD_MESSAGES, InlineCardMessage, ZH_CARD_MESSAGES } from "simple-intelligent-ui/react";
import { currentLocale } from "../../../shared/i18n.ts";

function fencedMermaid(source: string, closed: boolean): string {
  let maxRun = 2;
  for (const match of source.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  const fence = "`".repeat(maxRun + 1);
  return closed ? `${fence}mermaid\n${source}\n${fence}` : `${fence}mermaid\n${source}`;
}

/** ```mermaid 代码块：复用 SIU 的 InlineCardMessage 渲染成无标题图示卡片（懒加载 Mermaid 运行时）。 */
export const MermaidCard = memo(function MermaidCard({
  source,
  closed = true,
  streaming = false,
  className = "b q inline-card",
}: {
  source: string;
  closed?: boolean;
  streaming?: boolean;
  className?: string;
}) {
  const text = useMemo(() => fencedMermaid(source, closed || !streaming), [source, closed, streaming]);
  return (
    <InlineCardMessage
      text={text}
      streaming={streaming && !closed}
      cardClassName={className}
      cardClassNames={{ root: "hob-card" }}
      messages={currentLocale() === "en" ? DEFAULT_CARD_MESSAGES : ZH_CARD_MESSAGES}
    />
  );
});
