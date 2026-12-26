// 渠道的通用检查：给一份平台能力，把各种卡片都发一遍，查有没有丢内容、超限制，再像用户一样把每张表单填完交上去。
// 新平台（内置的、插件的）都拿自己的 capabilities 过一遍这里。
import { applyCardAction, applyCardValues, cardNeedsRecord, describeCardActions, parseReply, type Card, type CardState } from "simple-intelligent-ui";
import { cardFields, expandCard, type CardFieldNode, type CardNode } from "simple-intelligent-ui/render";
import { expect } from "vitest";
import * as charts from "../../web/src/mock-cards-charts.ts";
import * as showcase from "../../web/src/mock-card-showcase.ts";
import { answerAsk, cardPlan, cardView, choicesOf, matchReply, pressCard, viewActions, type CardFocus, type CardPort, type ChatCard } from "../src/channels/card-chat.ts";
import { countBlocks } from "../src/channels/blocks.ts";
import { cardDrafts, type ChannelDraft, type ContentContext } from "../src/channels/content.ts";
import type { ChannelBlock, ChannelCapabilities } from "../src/channels/types.ts";

const strings = (value: unknown, seen = new Set<unknown>()): string[] => {
  if (typeof value === "string") return value.includes("<card") ? [value] : [];
  if (!value || typeof value !== "object" || seen.has(value)) return [];
  seen.add(value);
  return Object.values(value).flatMap((item) => strings(item, seen));
};

/** 演示数据里没有的几种：图集、轮播、单张图、纯文字、下拉菜单、整块可点的区域、快捷选择、有按钮说明和确认的。 */
const more: Card[] = [
  { header: { title: "展厅照片", badge: { tag: "badge", text: "新", tone: "good" } }, body: { elements: [
    { tag: "div", text: "一层三张，二层一张" },
    { tag: "collage", images: [{ tag: "img", src: "https://img.example/1.png", alt: "入口" }, { tag: "img", src: "https://img.example/2.png", alt: "长廊" }] },
    { tag: "img", src: "https://img.example/3.png", alt: "天窗" },
    { tag: "interactive_container", behaviors: [{ type: "open_url", default_url: "https://example.com/hall" }], elements: [{ tag: "div", text: "看平面图" }] },
  ] } },
  { body: { elements: [{ tag: "carousel", title: "三款台灯", slides: [
    { cover: "https://img.example/a.png", title: "竹节灯", value: "¥188", rating: 4.5, button: { tag: "button", text: "查看", behaviors: [{ type: "open_url", default_url: "https://example.com/a" }] } },
    { cover: "https://img.example/b.png", title: "纸罩灯", value: "¥126", button: { tag: "button", text: "查看", behaviors: [{ type: "open_url", default_url: "https://example.com/b" }] } },
  ] }] } },
  { header: { title: "周末去哪" }, body: { elements: [{ tag: "select_static", name: "place", label: "请选择", allow_custom: true, options: [{ text: "山里", value: "hill" }, { text: "海边", value: "sea" }] }] } },
  { header: { title: "退掉这张票？" }, body: { elements: [
    { tag: "button", text: "退票", type: "danger", hint: "手续费 20 元", confirm: { title: "真的退？", text: "退了就没有座位了" }, behaviors: [{ type: "callback", value: { action: "refund" } }] },
    { tag: "button", text: "留着", behaviors: [{ type: "callback", value: { action: "keep" } }] },
  ] } },
  { header: { title: "水位周报" }, body: { elements: [
    { tag: "trend", title: "三天水位", series: [{ points: [{ label: "周一", value: 2.1 }, { label: "周二", value: 2.4 }, { label: "周三", value: 2.2 }] }] },
    { tag: "callout", title: "周四放水", content: "细节看[公告](https://example.com/notice)", button: { tag: "button", text: "订阅", behaviors: [{ type: "open_url", default_url: "https://example.com/subscribe" }] } },
    { tag: "collapsible_panel", header: { title: "怎么测的" }, elements: [{ tag: "markdown", content: "```sh\nread-gauge --all\n```\n见[说明](https://example.com/how)" }] },
    { tag: "table", columns: ["站点", "水位", "流量", "水温", "风", "雨", "备注"].map((title, index) => ({ name: `c${index}`, display_name: title })), rows: [{ c0: "上游", c1: "2.1", c2: "30", c3: "9", c4: "北", c5: "0", c6: "正常" }] },
  ] } },
  { header: { title: "设置" }, body: { elements: [{ tag: "overflow", name: "sort", label: "排序", options: [{ text: "按时间", value: "time" }, { text: "按大小", value: "size" }] }, { tag: "checker", name: "night", label: "夜间静音", checked: true }] } },
] as Card[];

export const SAMPLE_CARDS: Card[] = [
  ...[...new Set(strings([charts, showcase]))].flatMap((text) => parseReply(text).segments.flatMap((segment) => (segment.type === "card" && !segment.interactionBroken ? [segment.card] : []))),
  ...more,
];

const PIXEL = { name: "card.png", mime: "image/png", data: Buffer.from("iVBORw0KGgo=", "base64") };
const HOB_URL = "https://hob.example/#/chat/one";
const PAGE_URL = "https://hob.example/card.html?t=ticket";

export function sampleCard(card: Card, index: number): ChatCard {
  return { id: `c-${index}`, card, ...(cardNeedsRecord(card) ? { record: { status: "open", actions: describeCardActions(card) } } : {}) };
}

export const checkContext = (caps: ChannelCapabilities, page: boolean, focus?: CardFocus): ContentContext => ({
  caps, hobUrl: HOB_URL,
  ...(page ? { pageUrl: () => PAGE_URL } : {}),
  image: async () => PIXEL, picture: async () => PIXEL,
  focus: () => focus,
});

const flat = (text: string) => text.replace(/\\([\\*_`~[\]|<#>+.)-])/g, "$1").replace(/[\s*`~┃•]+|^> |\|/gm, "");
const walkNodes = (nodes: readonly CardNode[]): CardNode[] => nodes.flatMap((node) => [node, ...(node.type === "component" ? walkNodes(node.fallback) : node.type === "quote" || node.type === "details" ? walkNodes(node.nodes) : node.type === "list" ? node.items.flatMap((item) => walkNodes(item.nodes)) : [])]);
const walkBlocks = (blocks: readonly ChannelBlock[]): ChannelBlock[] => blocks.flatMap((block) => [block, ...("blocks" in block ? walkBlocks(block.blocks) : block.type === "list" ? block.items.flatMap((item) => walkBlocks(item.blocks)) : [])]);
const blockWords = (block: ChannelBlock): string => block.type === "text" ? block.spans.map((span) => span.text).join("") : block.type === "table" ? [...block.columns.map((column) => column.title), ...block.rows.flat(2).map((span) => span.text)].join("") : block.type === "code" ? block.text : block.type === "details" ? block.title : block.type === "field" ? block.field.label : "";

/** 每一条都在平台的限制以内，只用平台说了会的东西。 */
export function checkLimits(drafts: readonly ChannelDraft[], caps: ChannelCapabilities): void {
  for (const draft of drafts) {
    expect(draft.text.length).toBeLessThanOrEqual(caps.maxText);
    if (!draft.file) expect(draft.text.trim()).not.toBe("");
    if (draft.file) expect(caps.images || caps.files).toBe(true);
    if (caps.maxBlocks) expect(countBlocks(draft.blocks)).toBeLessThanOrEqual(caps.maxBlocks);
    const allowed = new Set(["text", ...(caps.blocks ?? []), ...(caps.mixed ? ["image"] : []), ...(caps.fields && !caps.fields.dialog ? ["field"] : [])]);
    for (const block of walkBlocks(draft.blocks)) expect([...allowed]).toContain(block.type);
    if (draft.file && caps.caption) expect(draft.text.length).toBeLessThanOrEqual(caps.caption);
    const buttons = draft.buttons?.flat() ?? [];
    expect(buttons.length).toBeLessThanOrEqual(caps.buttons?.max ?? 0);
    for (const row of draft.buttons ?? []) expect(row.length).toBeLessThanOrEqual(caps.buttons!.perRow);
    for (const button of buttons) {
      expect(button.label.trim()).not.toBe("");
      expect(Boolean(button.token) !== Boolean(button.url)).toBe(true);
      expect(Buffer.byteLength(button.token ?? "")).toBeLessThanOrEqual(64);
    }
  }
}

/** 卡片里的文字、链接、输入项、动作都能在发出去的消息里找到；画进图里的文字不重复查。 */
export function checkNothingLost(source: ChatCard, drafts: readonly ChannelDraft[], caps: ChannelCapabilities, page: boolean): void {
  const view = cardView(source), nodes = walkNodes(view.nodes), plan = cardPlan(source, view, caps, page);
  const buttons = drafts.flatMap((draft) => draft.buttons?.flat() ?? []);
  const said = flat(drafts.map((draft) => draft.text).join("\n")), shown = flat(drafts.flatMap((draft) => walkBlocks(draft.blocks).map(blockWords)).join("\n"));
  const all = JSON.stringify(drafts.map(({ file, ...draft }) => draft)), drawn = drafts.some((draft) => draft.file?.name === "card.png" || walkBlocks(draft.blocks).some((block) => block.type === "image"));
  // 只看的卡在能发图的平台上就是一张图
  if (caps.images && !cardNeedsRecord(source.card)) expect([drawn, drafts.length <= 2]).toEqual([true, true]);
  const has = (text: string) => { expect(said).toContain(flat(text)); expect(shown).toContain(flat(text)); };
  if (!drawn) {
    for (const text of [view.title, view.subtitle, view.badge?.text]) if (text) has(text);
    for (const node of nodes) {
      if (node.type === "text") for (const span of node.spans) if (span.text.trim()) has(span.text);
      if (node.type === "table") for (const spans of node.rows.flat()) for (const span of spans) if (span.text.trim()) has(span.text);
    }
  }
  for (const node of nodes) {
    // 链接和代码画进图里也点不开、抄不了，得另写出来
    if (node.type === "markdown") {
      for (const [, url] of node.text.matchAll(/\]\((https?:[^)]+)\)/g)) expect(all).toContain(url);
      for (const [, code] of node.text.matchAll(/```\w*\n([\s\S]*?)\n```/g)) expect(said).toContain(flat(code!));
    }
    if (node.type === "text") for (const span of node.spans) if (span.href) expect(all).toContain(span.href);
    if (node.type === "actions") for (const action of node.actions) if (action.url) expect(all).toContain(action.url);
  }
  for (const field of cardFields(view.nodes)) expect(all).toContain(JSON.stringify(field.label).slice(1, -1));
  if (plan === "page") expect(all).toContain(PAGE_URL);
  else for (const action of viewActions(view)) {
    if (!action.id || action.choice?.value === "__custom__") continue;
    if (plan === "buttons" || plan === "native") expect(buttons.map((button) => button.label)).toContain(action.label);
    else if (plan === "reply" && (viewActions(view).filter((item) => item.id).length > 1 || !cardFields(view.nodes).length)) expect(said).toContain(flat(action.label));
  }
}

/** 一张会存值、会提交的卡：和 Hob 里存卡片用的是卡片库同一套规则。 */
export function livePort(source: ChatCard): CardPort & { card: ChatCard } {
  const port = {
    card: source,
    find: (id: string) => (id === port.card.id ? port.card : undefined),
    save: async (_id: string, values: Record<string, unknown>) => {
      const result = applyCardValues(port.card.record as CardState, source.card, { values });
      if ("conflict" in result) return "conflict";
      port.card = { ...source, record: result.record };
      return undefined;
    },
    answer: async (_id: string, actionId: string, values: Record<string, unknown>) => {
      const result = applyCardAction(port.card.record as CardState, source.card, { action: {}, action_id: actionId, form_value: values });
      if (!("record" in result)) return "error" in result ? result.error : "conflict";
      port.card = { ...source, record: result.record };
      return undefined;
    },
  };
  return port;
}

const typed = (field: CardFieldNode): string => ({ number: String(field.min ?? 3), date: "2026-03-05", time: "9:30", datetime: "3月5日 14点", text: "写一句" } as Record<string, string>)[field.kind] ?? "写一句";

/** 像用户一样只靠消息里的按钮（或弹窗、输入框）把必填的填上，再按第一个提交。返回最后的卡。 */
export async function fillCard(source: ChatCard, caps: ChannelCapabilities, page: boolean): Promise<ChatCard> {
  const port = livePort(source), plan = cardPlan(source, cardView(source), caps, page);
  let focus: CardFocus | undefined, last: ChannelDraft | undefined;
  const look = async () => {
    const drafts = await cardDrafts(port.card, checkContext(caps, page, focus));
    checkLimits(drafts, caps);
    last = drafts.at(-1);
    return last?.buttons?.flat() ?? [];
  };
  const press = async (find: (label: string) => boolean, values?: Record<string, unknown>) => {
    const buttons = await look(), button = buttons.find((item) => item.token && find(item.label));
    expect(button, `按钮不在：${buttons.map((item) => item.label).join(" / ")}`).toBeDefined();
    const outcome = await pressCard(button!.token!, values, port, caps);
    focus = outcome.focus;
    return outcome;
  };
  const fields = () => cardFields(cardView(port.card).nodes);
  const given: Record<string, unknown> = {};
  for (const [index, field] of fields().entries()) {
    const choices = choicesOf(field)?.filter((choice) => choice.value !== "__custom__");
    if (plan === "native") {
      given[field.name] = field.kind === "toggle" ? "true" : field.kind === "choices" ? [String(choices![0]!.value)] : choices ? String(choices[0]!.value) : field.kind === "datetime" ? "2026-03-05 14:00" : typed(field);
      continue;
    }
    if (field.kind === "toggle") {
      expect(await press((label) => label.includes(field.label))).toEqual({ changed: true });
      expect(fields()[index]!.value).toBe(!field.value);
      continue;
    }
    if (!choices) {
      const { ask } = await press((label) => label.includes(`✎ ${field.label}`));
      expect(ask).toMatchObject({ id: source.id, field: index });
      expect((await answerAsk(ask!, typed(field), port)).notice).toBeUndefined();
      continue;
    }
    const direct = (await look()).some((button) => button.label.replace("✓ ", "") === choices[0]!.label);
    if (!direct) expect((await press((label) => label === field.label || label.startsWith(`${field.label}：`))).focus).toEqual({ field: index });
    expect((await press((label) => label.replace("✓ ", "") === choices.at(-1)!.label)).notice).toBeUndefined();
    if (focus) await press((label) => label === "返回");
    expect(fields()[index]!.value).toBeDefined();
  }
  const action = viewActions(cardView(port.card)).find((item) => item.id && item.choice?.value !== "__custom__");
  if (!action) return port.card;
  let outcome = await press((label) => label === action.label, plan === "native" ? given : undefined);
  if (outcome.focus) outcome = await press((label) => label.startsWith("确认"));
  expect(outcome).toEqual({ changed: true });
  checkLimits(await cardDrafts(port.card, checkContext(caps, page)), caps);
  return port.card;
}

/** 全套：每张示例卡，有没有网页各来一遍。 */
export async function checkContent(caps: ChannelCapabilities): Promise<Record<string, number>> {
  const plans: Record<string, number> = {};
  for (const page of [false, true]) {
    for (const [index, card] of SAMPLE_CARDS.entries()) {
      const source = sampleCard(card, index), plan = cardPlan(source, cardView(source), caps, page);
      plans[plan] = (plans[plan] ?? 0) + 1;
      try {
        const drafts = await cardDrafts(source, checkContext(caps, page));
        checkLimits(drafts, caps);
        checkNothingLost(source, drafts, caps, page);
        if (plan === "buttons" || plan === "native") {
          const done = await fillCard(source, caps, page);
          if (viewActions(cardView(source)).some((action) => action.id)) expect(expandCard(done.card, { record: done.record! }).state).toBe("submitted");
        }
        if (plan === "reply" && !cardFields(cardView(source).nodes).length) {
          const token = matchReply(source, "2");
          expect(token).toBeDefined();
          const port = livePort(source);
          const outcome = await pressCard(token!, undefined, port, caps);
          expect(Boolean(outcome.changed || outcome.focus)).toBe(true);
        }
      } catch (error) {
        throw new Error(`第 ${index} 张卡（${typeof card.header?.title === "string" ? card.header.title : "没有标题"}，${plan}${page ? "，有网页" : ""}）：${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    }
  }
  return plans;
}
