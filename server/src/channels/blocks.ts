// 消息内容的基本块：Markdown 拆成块，块写成文字，太长的拆成几条。
import { badgeToneName, parseAttrs } from "simple-intelligent-ui";
import { Marked, type Token, type Tokens } from "marked";
import markedCjkFriendly from "marked-cjk-friendly";
import { t } from "../../../shared/i18n.ts";
import { fieldText } from "./card-chat.ts";
import type { ChannelBlock, ChannelSpan } from "./types.ts";

const BADGE = /^<badge\b((?:"[^"]*"|'[^']*'|[^"'>])*?)(?:\/>|>([\s\S]*?)<\/badge>)/;
const marked = new Marked(markedCjkFriendly(), {
  extensions: [{
    name: "badge", level: "inline",
    start: (src) => src.search(/<badge(?=[\s/>])/),
    tokenizer(src) {
      const match = BADGE.exec(src);
      if (!match) return;
      const attrs = parseAttrs(match[1]!);
      return { type: "badge", raw: match[0], text: match[2] ?? (attrs.text === true ? "" : attrs.text ?? ""), tone: badgeToneName(attrs.tone === true ? undefined : attrs.tone) };
    },
  }],
});

/** 聊天软件里打得开的链接；本机文件、站内地址只留文字。 */
const openable = (href: string | undefined): href is string => /^(https?:\/\/|mailto:|tel:)/i.test(href ?? "");

/** 模型写的 Markdown → 块。图片先留网址（src），由调用方取来换成 image 块。 */
export type RawBlock = ChannelBlock | { type: "remote-image"; src: string; alt: string };

export function markdownBlocks(source: string): RawBlock[] {
  return blocksOf(marked.lexer(source));
}

/** 最外面一层的块，raw 拼起来就是原文 */
export const topLevel = (source: string): Token[] => marked.lexer(source);

/** 引用、列表最多套这么多层，再里面的照原样当文字：后面每一步都一层层往里走，正常的内容用不到这么深 */
const DEEPEST = 12;

function blocksOf(tokens: Token[], depth = 0): RawBlock[] {
  if (depth > DEEPEST) return [line(tokens.map((token) => token.raw).join(""))];
  return tokens.flatMap((token): RawBlock[] => {
    switch (token.type) {
      case "heading":
        return [{ type: "text", role: "heading", spans: spansOf(token.tokens ?? []) }];
      case "paragraph":
      case "text":
        return paragraph(token.tokens ?? [token]);
      case "code":
        return [{ type: "code", text: token.text, ...(token.lang?.trim() ? { language: token.lang.trim().split(/\s+/)[0]! } : {}) }];
      case "blockquote":
        return [{ type: "quote", blocks: blocksOf(token.tokens ?? [], depth + 1) as ChannelBlock[] }];
      case "list": {
        const list = token as Tokens.List;
        return [{
          type: "list",
          ...(list.ordered ? { start: Number(list.start) || 1 } : {}),
          items: list.items.map((item) => ({ blocks: withCheck(item, blocksOf(item.tokens, depth + 1) as ChannelBlock[]) })),
        }];
      }
      case "table": {
        const table = token as Tokens.Table;
        return [{
          type: "table",
          columns: table.header.map((cell) => ({ title: plain(spansOf(cell.tokens)), ...(cell.align === "right" ? { align: "right" as const } : {}) })),
          rows: table.rows.map((row) => row.map((cell) => spansOf(cell.tokens))),
        }];
      }
      case "hr":
        return [{ type: "divider" }];
      case "html":
        return token.text.trim() ? [{ type: "text", spans: [{ text: token.text.trim() }] }] : [];
      default:
        return [];
    }
  });
}

/** 段落里的图片单独成块，前后的文字各成一段。 */
function paragraph(tokens: Token[]): RawBlock[] {
  const out: RawBlock[] = [];
  let run: Token[] = [];
  const flush = () => {
    const spans = spansOf(run);
    if (plain(spans).trim()) out.push({ type: "text", spans });
    run = [];
  };
  for (const token of tokens) {
    if (token.type === "image" && /^https:\/\/\S+$/i.test(token.href)) {
      flush();
      out.push({ type: "remote-image", src: token.href, alt: token.text });
    } else run.push(token);
  }
  flush();
  return out;
}

function withCheck(item: Tokens.ListItem, blocks: ChannelBlock[]): ChannelBlock[] {
  if (!item.task) return blocks;
  const mark: ChannelSpan = { text: item.checked ? "☑ " : "☐ " };
  const [first, ...rest] = blocks;
  return first?.type === "text" ? [{ ...first, spans: [mark, ...first.spans] }, ...rest] : [{ type: "text", spans: [mark] }, ...blocks];
}

function spansOf(tokens: Token[], style: Omit<ChannelSpan, "text"> = {}): ChannelSpan[] {
  return tokens.flatMap((token): ChannelSpan[] => {
    const inner = (extra: Omit<ChannelSpan, "text">) => spansOf(token.type !== "badge" && "tokens" in token && token.tokens ? token.tokens : [], { ...style, ...extra });
    switch (token.type) {
      case "strong": return inner({ bold: true });
      case "em": return inner({ italic: true });
      case "del": return inner({ strike: true });
      case "link": return inner(openable(token.href) ? { href: token.href } : {});
      case "image": return [{ ...style, text: token.text || token.href, ...(openable(token.href) ? { href: token.href } : {}) }];
      case "codespan": return [{ ...style, text: token.text, code: true }];
      case "br": return [{ ...style, text: "\n" }];
      case "checkbox": return [];
      case "badge": return [{ ...style, text: token.text, tone: token.tone }];
      case "html": return [{ ...style, text: /^<br\s*\/?>$/i.test(token.raw.trim()) ? "\n" : token.raw }];
      default:
        return "tokens" in token && token.tokens?.length ? inner({}) : [{ ...style, text: ("text" in token ? token.text : token.raw) as string }];
    }
  });
}

/** 接在后面；挨着的两个列表并成一个。 */
export function append(out: ChannelBlock[], blocks: readonly ChannelBlock[]): void {
  for (const block of blocks) {
    const last = out.at(-1);
    if (block.type === "list" && last?.type === "list" && last.start === undefined && block.start === undefined) out[out.length - 1] = { ...last, items: [...last.items, ...block.items] };
    else out.push(block);
  }
}

export const plain = (spans: readonly ChannelSpan[]): string => spans.map((span) => span.text).join("");
/** 列表项前面的点；已经有勾选框的不再加 */
export const bullet = ({ blocks: [first] }: { blocks: readonly ChannelBlock[] }): string => (first?.type === "text" && /^[☐☑]/.test(plain(first.spans)) ? "" : "• ");
export const line = (text: string, role?: "heading" | "note"): ChannelBlock => ({ type: "text", ...(role ? { role } : {}), spans: [{ text }] });

/** 给带颜色的字（标签、不显眼的说明）加上平台自己的写法 */
export type Tint = (text: string, tone: NonNullable<ChannelSpan["tone"]> | "note") => string;

/** 块写成一段文字：纯文字，或者 Markdown；给了 tint 就是能写颜色的 Markdown。 */
export function blocksText(blocks: readonly ChannelBlock[], markdown: boolean | Tint = false): string {
  return blocks.map((block) => blockText(block, markdown)).filter(Boolean).join("\n\n");
}

const escape = (text: string) => text.replace(/[\\*_`~[\]|<]/g, "\\$&");
/** 正文恰好以「1. 」「- 」「# 」开头时，不让它变成列表或标题 */
const escapeStart = (text: string) => text.replace(/^(\s*)([#>+-]|\d+[.)])(?=\s)/gm, (_, space: string, mark: string) => `${space}${mark.slice(0, -1)}\\${mark.slice(-1)}`);

function spansText(spans: readonly ChannelSpan[], markdown: boolean | Tint): string {
  return spans.map((span) => {
    if (!markdown) return span.href && span.href !== span.text && span.href !== `mailto:${span.text}` ? `${span.text} ${span.href} ` : span.text;
    if (!span.text.trim()) return span.text;
    // 标记要贴着字写，空白留在外面
    const body = span.text.trim(), [before, after] = [span.text.slice(0, span.text.indexOf(body)), span.text.slice(span.text.indexOf(body) + body.length)];
    let text = span.code ? `\`${body}\`` : escape(body);
    if (span.strike) text = `~~${text}~~`;
    if (span.italic) text = `*${text}*`;
    if (span.bold) text = `**${text}**`;
    if (span.href) text = `[${text}](${span.href})`;
    if (span.tone && typeof markdown === "function") text = markdown(text, span.tone);
    return `${before}${text}${after}`;
  }).join("").trim();
}

export const indent = (text: string, first: string) => text.split("\n").map((row, index) => (row ? (index ? " ".repeat(first.length) : first) + row : row)).join("\n");

function blockText(block: ChannelBlock, markdown: boolean | Tint): string {
  switch (block.type) {
    case "text": {
      const text = spansText(block.spans, markdown);
      if (!markdown || !text) return text;
      return block.role === "heading" ? `### ${text}` : block.role === "note" && typeof markdown === "function" ? markdown(escapeStart(text), "note") : escapeStart(text);
    }
    case "list":
      return block.items.map((item, index) => {
        const mark = block.start === undefined ? (markdown ? "- " : bullet(item)) : `${block.start + index}. `;
        return indent(item.blocks.map((child) => blockText(child, markdown)).filter(Boolean).join("\n"), mark);
      }).join("\n");
    case "table": {
      const cell = (spans: ChannelSpan[] | undefined) => spansText(spans ?? [], markdown).replace(/\n+/g, " ") || "—";
      if (markdown) {
        const row = (cells: string[]) => `| ${cells.join(" | ")} |`;
        return [row(block.columns.map((column) => escape(column.title))), row(block.columns.map((column) => (column.align ? "---:" : "---"))), ...block.rows.map((cells) => row(block.columns.map((_, index) => cell(cells[index]))))].join("\n");
      }
      const titles = block.columns.map((column) => column.title);
      if (titles.length <= 3) {
        const separator = titles.length === 2 ? "：" : " | ";
        return [...(titles.some(Boolean) ? [titles.filter(Boolean).join(separator)] : []), ...block.rows.map((cells) => `• ${titles.map((_, index) => cell(cells[index])).join(separator)}`)].join("\n");
      }
      return block.rows.map((cells) => [`• ${titles[0] ? `${titles[0]}：` : ""}${cell(cells[0])}`, ...titles.slice(1).map((title, index) => `  ${title ? `${title}：` : ""}${cell(cells[index + 1])}`)].join("\n")).join("\n");
    }
    case "code": {
      if (!markdown) return block.text;
      const fence = "`".repeat(Math.max(3, ...[...block.text.matchAll(/`+/g)].map((run) => run[0].length + 1)));
      return `${fence}${block.language ?? ""}\n${block.text}\n${fence}`;
    }
    case "quote":
      return markdown ? blocksText(block.blocks, markdown).replace(/^/gm, "> ") : block.blocks.map((child) => blockText(child, false)).filter(Boolean).join("\n").replace(/^/gm, "┃ ");
    case "details":
      return [markdown ? `**${escape(block.title)}**` : `▸ ${block.title}`, blocksText(block.blocks, markdown)].filter(Boolean).join("\n");
    case "divider":
      return markdown ? "---" : "———";
    case "image":
      return t("[图片：{name}]", { name: block.alt || block.file.name });
    case "field":
      return block.field.kind === "toggle" ? `${block.field.value ? "☑" : "☐"} ${block.field.label}` : `${block.field.label}：${fieldText(block.field)}`;
  }
}

/** 一共几块：里面套的、列表的每一项、表格的每一行都算。 */
export function countBlocks(blocks: readonly ChannelBlock[]): number {
  return blocks.reduce((sum, block) => sum + 1
    + ("blocks" in block ? countBlocks(block.blocks) : block.type === "list" ? block.items.reduce((all, item) => all + 1 + countBlocks(item.blocks), 0) : block.type === "table" ? block.rows.length + 1 : 0), 0);
}

/** 分成几条，每条的文字版都不超过 max、不多于 most 块；放不下的一块再从里面拆开。 */
export function splitBlocks(blocks: readonly ChannelBlock[], max: number, markdown = false, most = Infinity): ChannelBlock[][] {
  // 块数折算成字数，两种限制用一把尺子量
  const size = (group: ChannelBlock[]) => Math.max(blocksText(group, markdown).length, Math.ceil(countBlocks(group) * max / most));
  return group(blocks.flatMap((block) => (size([block]) > max ? splitBlock(block, max, size) : [block])), (items) => size(items) <= max);
}

/** 从 from 起最多几个能放在一起，至少一个。先翻倍再折半地试：量一次要把整组写一遍，一个个试太慢。 */
function count<T>(items: readonly T[], from: number, fits: (group: T[]) => boolean): number {
  const more = (total: number) => from + total <= items.length && fits(items.slice(from, from + total));
  let total = 1, step = 1;
  for (; more(total + step); step *= 2) total += step;
  for (; step >= 1; step /= 2) if (more(total + step)) total += step;
  return total;
}

/** 从前往后尽量往一组里放。 */
function group<T>(items: readonly T[], fits: (group: T[]) => boolean): T[][] {
  const out: T[][] = [];
  for (let from = 0; from < items.length; from += out.at(-1)!.length) out.push(items.slice(from, from + count(items, from, fits)));
  return out;
}

function splitBlock(block: ChannelBlock, max: number, size: (group: ChannelBlock[]) => number): ChannelBlock[] {
  // 先把单个就放不下的拆小（inside），再从前往后装
  const parts = <T>(items: readonly T[], wrap: (items: T[]) => ChannelBlock, inside?: (item: T, max: number) => T[]): ChannelBlock[] => {
    // 拆是按原文的字数拆的，写成 Markdown 要转义、会变长：还放不下就再拆小
    const smaller = (item: T, room: number): T[] => (size([wrap([item])]) <= max || room < 16 ? [item] : inside!(item, room).flatMap((part) => smaller(part, room >> 1)));
    const units = inside ? items.flatMap((item) => smaller(item, max - size([wrap([])]) - 8)) : items;
    return group(units, (group) => size([wrap(group)]) <= max).map(wrap);
  };
  switch (block.type) {
    case "text":
      return parts(block.spans, (spans) => ({ ...block, spans }), (span, room) => cut(span.text, span.href ? room - span.href.length - 1 : room).map((text) => ({ ...span, text })));
    case "code":
      return parts(block.text.split("\n"), (lines) => ({ ...block, text: lines.join("\n") }), cut);
    case "table":
      return parts(block.rows, (rows) => ({ ...block, rows }));
    case "list": {
      const wrap = (from: number, items: typeof block.items): ChannelBlock => ({ ...block, items, ...(block.start === undefined ? {} : { start: block.start + from }) });
      const out: ChannelBlock[] = [], fits = (from: number) => (items: typeof block.items) => size([wrap(from, items)]) <= max;
      for (let from = 0, total = 1; from < block.items.length; from += total) {
        total = count(block.items, from, fits(from));
        const items = block.items.slice(from, from + total), [item] = items;
        if (total > 1 || fits(from)(items)) { out.push(wrap(from, items)); continue; }
        // 一项自己就放不下：编号只写在第一段前面，后面的接着写
        const room = max - 8;
        const [first = [], ...rest] = group(item!.blocks.flatMap((child) => (size([child]) > room ? splitBlock(child, room, size) : [child])), (blocks) => size(blocks) <= room);
        out.push(wrap(from, [{ ...item!, blocks: first }]), ...rest.flat());
      }
      return out;
    }
    case "quote":
    case "details":
      return parts(block.blocks, (blocks) => ({ ...block, blocks }), (child, room) => splitBlock(child, room, size));
    default:
      return [block];
  }
}

/** 一段文字切成不超过 room 的几段，优先断在换行、句末、逗号和空格后面，不切开表情。 */
function cut(text: string, room: number): string[] {
  const limit = Math.max(16, room), out: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const head = rest.slice(0, limit);
    const at = [/^[\s\S]*\n/, /^[\s\S]*[。！？!?；;]/, /^[\s\S]*[，,、\s]/].map((pattern) => pattern.exec(head)?.[0].length ?? 0).find((length) => length > limit / 3)
      ?? (/[\ud800-\udbff]$/.test(head) ? limit - 1 : limit);
    out.push(rest.slice(0, at));
    rest = rest.slice(at);
  }
  return rest ? [...out, rest] : out;
}
