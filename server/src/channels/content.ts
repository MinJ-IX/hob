// 对话里的一条内容 → 平台上的几条消息。模型照常写回复和卡片，这里按平台说的能力决定怎么放：
// 只看的卡片整张画成一张图；要操作的卡片用平台的按钮和输入项；回复的正文用平台的基本排版，平台不会画的表格也出图。
// 哪一步都不丢东西：图里点不了的链接、要复制的代码另写出来，放不进去的操作换成网页链接，或者写清楚怎么回复。
import { cardNeedsRecord, cardTitle, parseReply, type Card, type CardElement, type ReplySegment } from "simple-intelligent-ui";
import { cardFields, resolveCard, type CardActionNode, type CardFieldNode, type CardNode } from "simple-intelligent-ui/render";
import { t } from "../../../shared/i18n.ts";
import { timed } from "../bounds.ts";
import { append, blocksText, bullet, line, markdownBlocks, plain, splitBlocks, topLevel, type RawBlock } from "./blocks.ts";
import { cardButtons, cardPlan, cardView, choicesOf, fieldText, fieldToken, replyChoices, short, viewActions, type CardFocus, type CardPlan, type ChatCard } from "./card-chat.ts";
import type { ChannelBlock, ChannelButton, ChannelCapabilities, ChannelFile, ChannelMessage, ChannelSpan } from "./types.ts";

/** 一条消息里由内容决定的部分；发给谁、谁说的由调用方补上。 */
export type ChannelDraft = Pick<ChannelMessage, "text" | "blocks" | "file" | "buttons"> & {
  /** 这条消息里能操作的卡 */
  card?: string;
};

export interface ContentContext {
  caps: ChannelCapabilities;
  /** 这条对话在 Hob 里的网址（要登录）；外面打不开 Hob 时没有 */
  hobUrl?: string;
  /** 一张卡自己的网页，不用登录；打不开时没有 */
  pageUrl?(card: ChatCard): string | undefined;
  /** 取卡片和回复里的网络图片 */
  image?(url: string): Promise<ChannelFile | undefined>;
  /** 把卡片画成图片；画不出来就用文字版 */
  picture?(card: Card, values?: Record<string, unknown>): Promise<ChannelFile | undefined>;
  /** 太长的卡片拆成几张画：高不超过宽的 ratio 倍 */
  split?(card: Card, ratio: number): Promise<Card[]>;
  /** 按钮菜单停在哪 */
  focus?(cardId: string): CardFocus | undefined;
  /** 读这条内容里的 Markdown 还能用多少毫秒 */
  patience?: number;
  /** 还在写：没写完的、要等落定才能操作的卡片先写一句，表格先用文字，网上的图先写链接 */
  writing?: boolean;
}

/** 读 Markdown。一条内容加起来只给一秒：几个人共用一个进程，写得太绕的照原样当文字发，不让所有人等它。 */
function read(source: string, context: ContentContext): RawBlock[] {
  const from = performance.now(), left = context.patience ?? 1000;
  try {
    return timed(Math.max(1, Math.ceil(left)), () => markdownBlocks(source));
  } catch {
    return [line(source)];
  } finally {
    context.patience = left - (performance.now() - from);
  }
}

/** 卡片库遇到不合规矩的卡片不报错，只留一个「…」 */
export const readable = (card: Card): boolean => {
  const { elements: [only, more] } = resolveCard(card).body;
  return Boolean(more) || !(only?.tag === "div" && only.text === "…");
};

/** 整条还没写完，这张卡就能先画出来：写完了、没写坏（坏的会重写），也不用等记录建好才能操作 */
const drawnEarly = (segment: Extract<ReplySegment, { type: "card" }>): boolean => !segment.streaming && !segment.degraded && !cardNeedsRecord(segment.card);

/** 平台显示不了写到一半的：写完的凑够这么多字就先发一条 */
const ENOUGH = 200;

/**
 * 回复还在写，前面有多少字可以先当正式的消息发出去。只在写完的段落、卡片后面断开。
 * drafts：平台能显示写到一半的，一条放得下就不急着断；ended：全写完了，只差后面坏了的卡片在重写。
 */
export function readyLength(text: string, caps: ChannelCapabilities, { drafts = false, ended = false }: { drafts?: boolean; ended?: boolean }): number {
  const { segments } = parseReply(text, { streaming: !ended }), stops: number[] = [];
  let at = 0, drawn = 0, heading = false;
  for (const [index, segment] of segments.entries()) {
    if (segment.type === "card") {
      if (!drawnEarly(segment)) break;
      stops.push(at = segment.range[1]);
      drawn = at;
      continue;
    }
    const next = segments[index + 1], tokens = topLevel(text.slice(at, next?.type === "card" ? next.range[0] : text.length));
    // 后面还没有别的：最后一段可能还在写
    const written = next || ended ? tokens : tokens.slice(0, Math.max(0, tokens.findLastIndex((token) => token.type !== "space")));
    for (const token of written) {
      at += token.raw.length;
      // 标题不和它下面的内容分开
      if (token.type !== "space") heading = token.type === "heading";
      if (!heading) stops.push(at);
    }
  }
  const last = stops.at(-1) ?? 0;
  if (ended) return last;
  // 图和文字放不进一条的平台，图画好了反正要单独发
  const pictures = !caps.images || (caps.mixed && drafts) ? 0 : drawn;
  if (drafts) return text.length > caps.maxText ? Math.max(pictures, stops.findLast((stop) => stop <= caps.maxText) ?? stops[0] ?? 0) : pictures;
  return last >= ENOUGH ? last : pictures;
}

/** 回复正文 → 消息。cardAt：正文里第几张卡对应的那张（能操作的带记录）。 */
export async function replyDrafts(text: string, cardAt: (index: number, card: Card, digest: string) => ChatCard, context: ContentContext): Promise<ChannelDraft[]> {
  const out: ChannelDraft[] = [];
  let run: ChannelBlock[] = [], index = 0;
  const flush = () => { out.push(...pack(run, [], context.caps, true)); run = []; };
  for (const segment of parseReply(text, { streaming: context.writing }).segments) {
    if (segment.type === "text") { run.push(...await load(read(segment.text, context), context, true)); continue; }
    const title = cardTitle(segment.card);
    if (context.writing && !drawnEarly(segment)) {
      run.push(line(title ? t("正在生成卡片「{title}」…", { title }) : t("正在生成卡片…"), "note"));
      index += 1;
      continue;
    }
    if (!readable(segment.card)) {
      run.push(line(title ? t("卡片「{title}」内容有误，无法显示。可要求助手重新生成。", { title }) : t("卡片内容有误，无法显示。可要求助手重新生成。"), "note"));
      index += 1;
      continue;
    }
    const card = cardAt(index, segment.card, segment.digest ?? "");
    index += 1;
    const { blocks, buttons } = await cardContent(card, context);
    // 只展示的卡和前后文字放在一起；底下有按钮的单独一条，能操作的以后改它也不动别的
    if (!card.record && !buttons.flat().length) { run.push(...blocks); continue; }
    flush();
    out.push(...cardPack(card, blocks, buttons, context));
  }
  flush();
  return out;
}

export async function cardDrafts(card: ChatCard, context: ContentContext): Promise<ChannelDraft[]> {
  const { blocks, buttons } = await cardContent(card, context);
  return cardPack(card, blocks, buttons, context);
}

const cardPack = (card: ChatCard, blocks: ChannelBlock[], buttons: ChannelButton[][], { caps }: ContentContext): ChannelDraft[] =>
  pack(blocks, buttons, caps, !cardNeedsRecord(card.card)).map((draft) => ({ ...draft, ...(card.record ? { card: card.id } : {}) }));

async function cardContent(source: ChatCard, context: ContentContext): Promise<{ blocks: ChannelBlock[]; buttons: ChannelButton[][] }> {
  const { caps, hobUrl } = context, view = cardView(source);
  const page = source.record && !source.login && view.state === "open" ? context.pageUrl?.(source) : undefined;
  const plan = cardPlan(source, view, caps, Boolean(page));
  const room = caps.buttons?.max ?? 0;
  const badge: ChannelSpan[] = view.badge ? [{ text: " · " }, { text: view.badge.text, ...(view.badge.tone ? { tone: view.badge.tone } : {}) }] : [];
  const head: ChannelBlock[] = [
    ...(view.title || badge.length ? [{ type: "text" as const, role: "heading" as const, spans: [...(view.title ? [{ text: view.title }] : []), ...badge.slice(view.title ? 0 : 1)] }] : []),
    ...(view.subtitle ? [line(view.subtitle, "note")] : []),
  ];
  const links: ChannelButton[] = [];
  const tail: ChannelBlock[] = [];
  /** 打开网页：有按钮用按钮，没有就写成链接 */
  const open = (label: string, url: string | undefined, isPage?: true) => {
    if (!url) return;
    if (links.length < room) links.push({ label, url, ...(isPage ? { page: isPage } : {}) });
    else tail.push({ type: "text", spans: [{ text: label, href: url }] });
  };
  if (plan === "login") {
    if (view.state === "open" && source.record) {
      tail.push(line(hobUrl ? t("请打开 Hob 操作该卡片。") : t("请在 Hob 中操作该卡片。"), "note"));
      open(t("打开 Hob"), hobUrl);
    }
    return { blocks: [...head, ...tail], buttons: links.length ? [links] : [] };
  }

  const values = source.record?.values;
  const fields = cardFields(view.nodes), actions = viewActions(view);
  const buttons = cardButtons(source, view, plan, caps, context.focus?.(source.id));
  const free = room - buttons.flat().length - (plan === "page" ? 1 : 0);
  const urls = actions.filter((action) => action.url);
  const urlButtons = urls.length <= free;
  const replies = plan === "reply" && !fields.length ? replyChoices(view) : [];

  const field = (item: CardFieldNode): ChannelBlock => {
    if (plan === "native" && !caps.fields?.dialog) return { type: "field", field: item, token: fieldToken(source.id, fields.indexOf(item)) };
    const value = item.kind === "toggle" ? "" : fieldText(item, values);
    const choices = plan === "reply" ? choicesOf(item)?.filter((choice) => choice.value !== "__custom__").map((choice) => choice.label).join("、") : undefined;
    const notes = [item.hint, choices && t("可选：{options}", { options: choices })].filter((note): note is string => Boolean(note));
    return {
      type: "list",
      items: [{
        blocks: [
          { type: "text", spans: item.kind === "toggle" ? [{ text: `${item.value ? "☑" : "☐"} ${item.label}` }] : [{ text: item.label, bold: true }, { text: `${/[？?：:]$/.test(item.label) ? " " : "："}${value || (item.required ? t("未填写（必填）") : t("未填写"))}` }] },
          ...notes.map((note) => line(note, "note")),
        ],
      }],
    };
  };
  const actionBlocks = (items: CardActionNode[], near: string): ChannelBlock[] => {
    const out: ChannelBlock[] = [];
    for (const action of items) {
      if (action.url) {
        // 收到最下面的几个链接要是重名，带上它旁边那句，才知道点的是哪个
        const label = urls.filter((item) => item.label === action.label).length > 1 && near ? `${action.label} · ${short(near, 16)}` : action.label;
        if (urlButtons) links.push({ label, url: action.url });
        else out.push({ type: "text", spans: [{ text: action.label, href: action.url }] });
      }
      if (action.hint) out.push({ type: "text", role: "note", spans: [{ text: `${action.label}：${action.hint}` }] });
    }
    const numbered = items.filter((action) => replies.includes(action));
    if (numbered.length) out.push({ type: "list", start: replies.indexOf(numbered[0]!) + 1, items: numbered.map((action) => ({ blocks: [line(action.label)] })) });
    return out;
  };

  const drawable = (node: CardNode): boolean => (node.type === "component" && Boolean(node.visual)) || (node.type === "table" && wide(node, caps));
  const thumbs = (node: CardNode): boolean => node.type === "list" && !caps.blocks?.includes("thumb") && node.items.some((item) => item.thumb);
  const anywhere = (nodes: readonly CardNode[], test: (node: CardNode) => boolean): boolean => nodes.some((node) =>
    test(node)
    || (node.type === "component" && anywhere(node.fallback, test))
    || ((node.type === "details" || node.type === "quote") && anywhere(node.nodes, test))
    || (node.type === "list" && node.items.some((item) => anywhere(item.nodes, test))));
  const draw = async (card: Card, nodes: CardNode[], given?: Record<string, unknown>): Promise<ChannelBlock | undefined> => {
    if (!caps.images) return undefined;
    const file = await context.picture?.(card, given);
    return file && { type: "image", file, alt: caption(card, nodes), drawn: true };
  };

  // 只看的卡整张画成一张图，太长、平台会缩得看不清的拆成几张。要操作的写成文字；图片只能单独发的平台，卡里又有要看图的，也画整张，再把链接、代码、输入项另写成文字
  const shown = !cardNeedsRecord(source.card);
  const asImage = shown || (!caps.mixed && anywhere(view.nodes, (node) => drawable(node) || thumbs(node)));
  const parts = asImage && shown && caps.images && caps.imageRatio && context.split ? await context.split(source.card, caps.imageRatio) : [source.card];
  const drawn: ChannelBlock[] = [];
  for (const part of asImage ? parts : []) drawn.push(...[await draw(part, view.nodes, values)].filter((block) => block !== undefined));
  // 有一张没画出来就都写成文字，不让人看半张
  const whole = drawn.length === parts.length ? drawn : undefined;

  const convert = async (nodes: readonly CardNode[]): Promise<ChannelBlock[]> => {
    const out: ChannelBlock[] = [];
    let near = "";
    const seen = (text: string) => { if (text.trim()) near = text.trim(); };
    for (const node of nodes) {
      switch (node.type) {
        case "text":
          seen(plain(node.spans));
          append(out, whole ? linksOf([node]) : [node]);
          break;
        case "markdown": {
          const blocks = await load(read(node.text, context), context, !whole);
          append(out, whole ? linksOf(blocks) : blocks);
          break;
        }
        case "list": {
          for (const item of node.items) {
            const inner = await convert(item.nodes);
            const first = item.nodes[0];
            if (first?.type === "text") seen(plain(first.spans.slice(0, 1)));
            if (!inner.length) continue;
            if (whole) { append(out, inner); continue; }
            const thumb = item.thumb && caps.images ? await context.image?.(item.thumb) : undefined;
            if (thumb && !caps.blocks?.includes("thumb")) out.push({ type: "image", file: thumb, alt: near });
            const entry = { ...(thumb && caps.blocks?.includes("thumb") ? { thumb } : {}), blocks: inner };
            append(out, [{ type: "list", ...(node.ordered ? { start: node.items.indexOf(item) + 1 } : {}), items: [entry] }]);
          }
          break;
        }
        case "table": {
          if (whole) { out.push(...linksOf([node])); break; }
          const drawn = drawable(node) ? await draw(tableCard(node), [node]) : undefined;
          out.push(...(drawn ? [drawn, ...linksOf([node])] : [node]));
          break;
        }
        case "image": {
          if (whole) break;
          out.push(...await load([{ type: "remote-image", src: node.src, alt: node.alt }], context, true));
          break;
        }
        case "quote": {
          const blocks = await convert(node.nodes);
          if (blocks.length) out.push(...(whole ? blocks : [{ type: "quote" as const, ...(node.tone ? { tone: node.tone } : {}), blocks }]));
          break;
        }
        case "details": {
          const blocks = await convert(node.nodes);
          out.push(...(whole ? blocks : [{ type: "details" as const, title: node.title, ...(node.open ? { open: true } : {}), blocks }]));
          break;
        }
        case "divider":
          if (!whole) out.push(node);
          break;
        case "field":
          append(out, [field(node.field)]);
          break;
        case "actions":
          out.push(...actionBlocks(node.actions, near));
          break;
        case "component": {
          const drawn = !whole && drawable(node) ? await draw({ body: { elements: [node.element] } }, node.fallback) : undefined;
          // 画成图以后，里面的链接还要能点
          if (drawn) { out.push(drawn, ...linksOf((await convert(node.fallback)))); break; }
          out.push(...await convert(node.fallback));
          break;
        }
      }
    }
    return out;
  };

  const body = await convert(view.nodes);
  if (view.state === "expired") tail.push(line(source.record?.feedback?.unavailable || t("该卡片已过期。"), "note"));
  if (plan === "page") {
    tail.push(line(t("请在网页中填写，提交后结果会显示在此处。"), "note"));
    open(t("打开填写"), page, true);
  }
  if (plan === "reply") {
    const submits = replyChoices(view).map((action) => action.label);
    if (fields.length && submits.length > 1) tail.push(line(t("填写后可选择：{options}", { options: submits.join("、") }), "note"));
    tail.push(line(!fields.length ? t("回复编号即可，也可直接回复文字说明。") : submits.length ? t("请在一条消息中回复以上各项。") : t("如需修改，请直接回复。"), "note"));
    if (fields.length) open(t("在 Hob 中打开"), hobUrl);
  }
  return {
    blocks: [...(whole ? [...whole, ...(!shown && (body.length || buttons.flat().length || links.length) ? head.slice(0, 1) : [])] : head), ...body, ...tail],
    buttons: [...buttons, links],
  };
}

/** 平台自己画不了的表格：不会画表格，或者列太多 */
const wide = ({ columns }: { columns: readonly unknown[] }, caps: ChannelCapabilities): boolean => columns.length > (caps.blocks?.includes("table") ? caps.tableColumns ?? 6 : 0);

/** 画成图的卡片换成一句话（不显示图片的地方用）：标题加文字版里能概括全图的那几句，不含数据表。都没有就取文字版的开头。 */
function caption(card: Card, nodes: readonly CardNode[]): string {
  const title = typeof card.header?.title === "string" ? card.header.title : card.header?.title?.content;
  const words = (list: readonly CardNode[]): string[] => list.flatMap((node) =>
    node.type === "text" ? [plain(node.spans)] : node.type === "component" && node.visual ? words(node.fallback) : []);
  const said = [title, ...words(nodes)].filter(Boolean).join("\n");
  return said ? short(said, 300) : short(blocksText(nodes.flatMap((node) => (node.type === "component" ? node.fallback : [node])).filter((node): node is Extract<CardNode, { type: "table" }> => node.type === "table")), 100);
}

const tableCard = (table: Extract<CardNode, { type: "table" }>): Card => ({
  body: {
    elements: [{
      tag: "table",
      columns: table.columns.map((column, index) => ({ name: `c${index}`, display_name: column.title, ...(column.align ? { align: column.align } : {}) })),
      rows: table.rows.map((row) => Object.fromEntries(row.map((spans, index) => [`c${index}`, spans.length > 1 ? { tag: "text_with_badges", parts: spans.map(badgeOf) } : badgeOf(spans[0] ?? { text: "" })]))),
    } as CardElement],
  },
});
const badgeOf = (span: ChannelSpan) => (span.tone ? { tag: "badge", text: span.text, tone: span.tone } : span.text);

/** 内容已经在图里了，文字里只留要点、要复制的：链接、代码、输入项。 */
function linksOf(blocks: readonly ChannelBlock[]): ChannelBlock[] {
  return blocks.flatMap((block): ChannelBlock[] => {
    switch (block.type) {
      case "text": {
        const spans = block.spans.filter((span) => span.href);
        return spans.map((span) => ({ type: "text", spans: [span] }));
      }
      case "code":
      case "field":
        return [block];
      case "table":
        return linksOf(block.rows.flat().map((spans) => ({ type: "text", spans })));
      case "list":
        return block.items.flatMap((item) => linksOf(item.blocks));
      case "quote":
      case "details":
        return linksOf(block.blocks);
      default:
        return [];
    }
  });
}

/** 取回网络图片。能放图的地方（top）换成图片块，取不到或放不了的写成链接。 */
async function load(blocks: readonly RawBlock[], context: ContentContext, top: boolean): Promise<ChannelBlock[]> {
  const { caps } = context;
  return (await Promise.all(blocks.map(async (block): Promise<ChannelBlock[]> => {
    if (block.type === "remote-image") {
      const file = top && caps.images && !context.writing ? await context.image?.(block.src) : undefined;
      if (file) return [...(block.alt && !caps.mixed && !caps.caption ? [line(block.alt)] : []), { type: "image", file, alt: block.alt }];
      return [{ type: "text", spans: [{ text: t("[图片：{name}]", { name: block.alt || block.src.split("/").pop()! }), href: block.src }] }];
    }
    if (block.type === "quote" || block.type === "details") return [{ ...block, blocks: await load(block.blocks, context, Boolean(caps.mixed)) }];
    if (block.type === "list") return [{ ...block, items: await Promise.all(block.items.map(async (item) => ({ ...item, blocks: await load(item.blocks, context, Boolean(caps.mixed)) }))) }];
    if (block.type === "table" && caps.images && !context.writing && wide(block, caps)) {
      const file = await context.picture?.(tableCard(block));
      if (file) return [{ type: "image", file, alt: short(block.columns.map((column) => column.title).filter(Boolean).join(" · "), 300), drawn: true }, ...linksOf([block])];
    }
    if (block.type === "code" && block.language === "mermaid" && context.hobUrl) {
      return [{ type: "text", spans: [{ text: t("[流程图，在 Hob 中查看]"), href: context.hobUrl }] }];
    }
    return [block];
  }))).flat();
}

/** 块 → 平台上的几条消息：图片单独成条，长的拆开，按钮放在最后一条。still：以后不会改的，图后面的话可以写进图的说明里。 */
function pack(blocks: readonly ChannelBlock[], rows: ChannelButton[][], caps: ChannelCapabilities, still = false): ChannelDraft[] {
  const markdown = caps.format === "markdown", out: ChannelDraft[] = [];
  let run: ChannelBlock[] = [];
  const flush = () => {
    if (!run.length) return;
    const last = out.at(-1), from = out.length;
    // Markdown 平台的文字也只能用它会的写法；纯文字平台从原样的块写成文字，分行缩进更好看
    for (const group of splitBlocks(markdown ? degrade(run, caps) : run, caps.maxText, markdown, caps.maxBlocks)) {
      const text = blocksText(group, markdown);
      if (text || group.length) out.push({ text, blocks: markdown ? group : degrade(group, caps) });
    }
    run = [];
    const next = out[from];
    if (!still || !last?.file || !next || out.length > from + 1) return;
    const text = [last.text, next.text].filter(Boolean).join("\n\n");
    if (text.length > (caps.caption ?? 0)) return;
    Object.assign(last, { text, blocks: [...last.blocks, ...next.blocks] });
    out.pop();
  };
  for (const block of blocks) {
    if (block.type !== "image" || caps.mixed) { run.push(block); continue; }
    flush();
    // Hob 画的图里已经有这些字；带不了说明的，别的图在前面写过了
    const said = caps.caption && !block.drawn ? short(block.alt, caps.caption) : "";
    out.push({ text: said, blocks: said ? [line(said)] : [], file: block.file });
  }
  flush();
  const buttons = layout(rows, caps.buttons?.perRow ?? 1);
  if (!buttons.length) return out;
  const last = out.at(-1);
  if (last && (!last.file || still)) last.buttons = buttons;
  else out.push({ text: t("请选择："), blocks: [line(t("请选择："))], buttons });
  return out;
}

/** 平台不会画的块换成文字块。 */
function degrade(blocks: readonly ChannelBlock[], caps: ChannelCapabilities): ChannelBlock[] {
  const can = (type: NonNullable<ChannelCapabilities["blocks"]>[number]) => caps.blocks?.includes(type);
  return blocks.flatMap((block): ChannelBlock[] => {
    switch (block.type) {
      case "list": {
        if (can("list")) return [{ ...block, items: block.items.map((item) => ({ ...item, blocks: degrade(item.blocks, caps) })) }];
        return block.items.flatMap((item, index) => {
          const mark: ChannelSpan = { text: block.start === undefined ? bullet(item) : `${block.start + index}. ` };
          const [first, ...rest] = degrade(item.blocks, caps);
          return first?.type === "text" ? [{ ...first, spans: [mark, ...first.spans] }, ...rest] : [...(first ? [first] : []), ...rest];
        });
      }
      case "table": {
        if (can("table")) return [block];
        const titles = block.columns.map((column) => column.title), short = titles.length <= 3;
        const cells = (row: ChannelSpan[][]) => row.map((cell) => (plain(cell) ? cell : [{ text: "—" }]));
        return [
          ...(short && titles.some(Boolean) ? [line(titles.filter(Boolean).join(" | "), "note")] : []),
          ...degrade([{
            type: "list",
            items: block.rows.map(cells).map((row) => ({
              blocks: short
                ? [{ type: "text", spans: row.flatMap((cell, index) => (index ? [{ text: " | " }, ...cell] : cell.map((span) => ({ ...span, bold: true as const })))) }]
                : [{ type: "text", spans: row[0]!.map((span) => ({ ...span, bold: true as const })) }, ...row.slice(1).map((cell, index): ChannelBlock => ({ type: "text", spans: [{ text: titles[index + 1] ? `${titles[index + 1]}：` : "" }, ...cell] }))],
            })),
          }], caps),
        ];
      }
      case "code":
        return can("code") ? [block] : [{ type: "text", spans: [{ text: block.text, code: true }] }];
      case "quote":
        return can("quote") ? [{ ...block, blocks: degrade(block.blocks, caps) }] : degrade(block.blocks, caps);
      case "details":
        return can("details") ? [{ ...block, blocks: degrade(block.blocks, caps) }] : [{ type: "text", spans: [{ text: block.title, bold: true }] }, ...degrade(block.blocks, caps)];
      case "divider":
        return can("divider") ? [block] : [line("———")];
      default:
        return [block];
    }
  });
}

const width = (label: string) => [...label].reduce((sum, char) => sum + (char.codePointAt(0)! > 0xff ? 2 : 1), 4);

/** 一组按钮从左往右放，字多了就换行，手机上不会挤成省略号。 */
function layout(groups: ChannelButton[][], perRow: number): ChannelButton[][] {
  return groups.flatMap((group) => {
    const rows: ChannelButton[][] = [];
    for (const button of group) {
      const last = rows.at(-1);
      if (last && last.length < perRow && (last.length + 1) * Math.max(...[...last, button].map((item) => width(item.label))) <= 40) last.push(button);
      else rows.push([button]);
    }
    return rows;
  });
}
