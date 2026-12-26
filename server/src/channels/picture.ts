// 卡片画成图片（不用浏览器），以及取卡片和回复里的网络图片。取不到、画不出都返回 undefined，由文字版顶上。
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { isCardField, type Card, type CardElement, type CardText } from "simple-intelligent-ui";
import { resolveCard } from "simple-intelligent-ui/render";
import type { FontLoader } from "takumi-js";
import { currentLocale } from "../../../shared/i18n.ts";
import { currentUserContext, runInUserContext, type UserContext } from "../user-context.ts";
import { readable } from "./content.ts";
import type { ChannelFile } from "./types.ts";

/** 一条回复里的网络图片最多取这么多，多出来的写成链接：几个人共用一个进程，图片又要整张放进内存 */
const MAX_IMAGES = 12, MAX_IMAGE_BYTES = 10 * 1024 * 1024, MAX_TOTAL_BYTES = 30 * 1024 * 1024, AT_ONCE = 3;
const require = createRequire(import.meta.url);
let fonts: FontLoader[] | undefined;
/** 一个人最多排这么多张等着画，再多的发文字 */
const MAX_WAITING = 20;
/** 一张图最多画这么久，再久的当没画出来：后面还有别人在等 */
const MAX_DRAW_MS = 20_000;
/** 等着画的，各人排各人的 */
const waiting = new Map<UserContext, (() => Promise<void>)[]>();
let drawing = false;

/** 聊天软件会给图片套气泡，卡片自己的边框和底色去掉，不然框里又有框 */
const FRAMELESS = { "--siu-panel": "#ffffff", "--siu-border": "0 solid transparent", "--siu-card-shadow": "none" } as const;

/** 一次只画一张：解一张大照片要几百 MB，同时画就叠上去了（再大的画图库自己不收）。几个人轮着来，一个人要画很多张也只占自己的位置。 */
export function inTurn<T>(work: () => Promise<T>, limit = MAX_DRAW_MS): Promise<T | undefined> {
  const who = currentUserContext(), mine = waiting.get(who) ?? [];
  if (mine.length >= MAX_WAITING) return Promise.resolve(undefined);
  return new Promise((resolve, reject) => {
    const late = async () => { await sleep(limit, undefined, { ref: false }); throw new Error(`${limit / 1000} 秒没有画完`); };
    waiting.set(who, [...mine, () => Promise.race([(async () => runInUserContext(who, work))(), late()]).then(resolve, reject)]);
    void next();
  });
}

async function next(): Promise<void> {
  if (drawing) return;
  drawing = true;
  try {
    for (let turn; (turn = waiting.entries().next().value);) {
      const [who, [work, ...rest]] = turn;
      // 画完这张，他剩下的排到别人后面
      waiting.delete(who);
      if (rest.length) waiting.set(who, rest);
      await work!();
    }
  } finally { drawing = false; }
}

/** 卡片里图片的网址 */
function imageUrls(card: Card): string[] {
  const urls = new Set<string>();
  JSON.stringify(card, (key, value) => {
    const url = key === "src" || key === "thumb" || key === "cover" ? value?.content ?? value : undefined;
    if (typeof url === "string" && url.startsWith("https://")) urls.add(url);
    return value;
  });
  return [...urls];
}

const words = (value: CardText | undefined): string => (typeof value === "string" ? value : value?.content ?? "");
/** 图里不画的：输入项、按钮、算式 */
const unseen = (element: CardElement): boolean => isCardField(element) || /^(button|checklist|calc)$/.test(element.tag) || (element.tag === "form" && element.elements.every(unseen));
/** 分隔线两边都要有画出来的内容，输入项不画了，旁边那条线也不要 */
const parting = (element: CardElement, index: number, all: CardElement[]): boolean =>
  element.tag !== "hr" || (all.slice(0, index).some((other) => other.tag !== "hr" && !unseen(other)) && (all.slice(index + 1).find((other) => !unseen(other))?.tag ?? "hr") !== "hr");

/** 换成适合画成图的样子。轮播画进图里只剩小缩略图：封面单独放大，文字写在下面 */
const forPicture = (card: Card): Card => ({ ...card, body: { ...card.body, elements: card.body.elements.filter(parting).flatMap((element): CardElement[] => (element.tag !== "carousel" ? [element] : [
  ...(words(element.title) ? [{ tag: "markdown" as const, content: `### ${words(element.title)}` }] : []),
  ...element.slides.flatMap(({ cover, alt, title, subtitle, points = [], value, rating, badge }): CardElement[] => [
    { tag: "img", src: cover, alt: alt ?? title },
    // 条目右边只放得下一样
    { tag: "item", title, description: [value && rating ? `★ ${rating}` : "", subtitle, ...points].map(words).filter(Boolean).join(" · "), ...(value ? { value } : rating ? { rating } : badge ? { badge } : {}) },
  ]),
])) } });

export async function drawCard(source: Card, values?: Record<string, unknown>, image = imageFetcher()): Promise<ChannelFile | undefined> {
  try {
    const card = [forPicture(source), source].find(readable);
    if (!card) throw new Error("卡片不合规矩");
    // 画图的库和字体不小，用到渠道、又真有卡片要画时才读进来
    const [{ cardImage, fontsource }, { ZH_CARD_MESSAGES }] = await Promise.all([import("simple-intelligent-ui/image"), import("simple-intelligent-ui/react")]);
    fonts ??= ["noto-sans-sc", "noto-emoji"].flatMap((name) => fontsource(require.resolve(`@fontsource-variable/${name}/index.css`)));
    const images = Object.fromEntries((await Promise.all(imageUrls(card).map(async (url) => [url, (await image(url))?.data] as const))).filter((entry): entry is [string, Uint8Array] => Boolean(entry[1])));
    const options = { fonts, images, tokens: FRAMELESS, ...(values ? { values } : {}), ...(currentLocale() === "en" ? {} : { messages: ZH_CARD_MESSAGES }) };
    const data = await inTurn(() => cardImage(card, options));
    return data && { name: "card.png", mime: "image/png", data };
  } catch (error) {
    console.error("卡片画成图片失败，改发文字：", error);
    return undefined;
  }
}

/** 卡片四周的边距占宽的多少：几项放进一张图里，只算一份 */
const EDGE = 0.12;

/** 太长的卡片拆成最少的几张，每张的高不超过宽的 ratio 倍，长短差不多。只从内容之间拆：一项内容自己就很长的，照旧一张。 */
export async function splitCard(source: Card, ratio: number, image = imageFetcher()): Promise<Card[]> {
  const tall = async (card: Card) => {
    const file = await drawCard(card, undefined, image), png = file && Buffer.from(file.data);
    return png ? png.readUInt32BE(20) / png.readUInt32BE(16) : 0;
  };
  if (await tall(source) <= ratio) return [source];
  // 先把公式算完，拆开以后各张就互不相干了
  const { header, ...card } = resolveCard(forPicture(source), undefined, { badge: ({ tone, text }) => `<badge${tone ? ` tone="${tone}"` : ""}>${text}</badge>` });
  const units: CardElement[][] = [], prose = /^(markdown|div)$/;
  let before = "";
  for (const element of card.body.elements) {
    const { tag } = element;
    // 小标题、分隔线跟着下面的内容，封面跟着它的文字，挨着的几个数字本来就排在一起
    if (before === "hr" || (tag === "item" && before === "img") || (before === "stat" && tag === "stat") || (prose.test(before) && !prose.test(tag) && tag !== "hr")) units.at(-1)!.push(element);
    // 并排的几栏在图里是上下排的，可以分开
    else units.push(...(tag === "column_set" ? element.columns.map((column) => [{ ...element, columns: [column] }]) : [[element]]));
    before = tag;
  }
  const part = (elements: CardElement[], first: boolean): Card => ({ ...card, ...(first && header ? { header } : {}), body: { ...card.body, elements } });
  const heights: number[] = [];
  for (const [index, unit] of units.entries()) heights.push(await tall(part(unit, !index)) - EDGE);
  const pack = (most: number): CardElement[][] => {
    const parts: CardElement[][] = [];
    let used = Infinity;
    for (const [index, unit] of units.entries()) {
      if (used + heights[index]! > most) { parts.push([]); used = EDGE; }
      const last = parts.at(-1)!;
      last.push(...unit);
      used += heights[index]!;
    }
    return parts;
  };
  const fewest = pack(ratio).length;
  let most = ratio;
  while (most > 0 && pack(most - 0.05).length === fewest) most -= 0.05;
  const parts = pack(most).map((elements, index) => part(elements, !index));
  return parts.every(readable) ? parts : [source];
}

/** 取一条回复里的图片：同一个网址只取一次，数量和总大小有上限，几张几张地取。 */
export function imageFetcher(): (url: string) => Promise<ChannelFile | undefined> {
  const got = new Map<string, Promise<ChannelFile | undefined>>(), room = { left: MAX_TOTAL_BYTES };
  const lanes: Promise<unknown>[] = Array.from({ length: AT_ONCE }, () => Promise.resolve());
  return (url) => {
    const known = got.get(url);
    if (known) return known;
    if (got.size >= MAX_IMAGES) return Promise.resolve(undefined);
    const lane = got.size % AT_ONCE, next = lanes[lane]!.then(() => fetchImage(url, room));
    lanes[lane] = next;
    got.set(url, next);
    return next;
  };
}

async function fetchImage(url: string, room: { left: number }): Promise<ChannelFile | undefined> {
  let size = 0;
  try {
    if (room.left <= 0) return undefined;
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    const mime = response.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
    if (!response.ok || !/^image\/(png|jpeg|gif|webp)$/.test(mime) || !response.body) { await response.body?.cancel(); return undefined; }
    const chunks: Uint8Array[] = [];
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      room.left -= chunk.length;
      if (size > MAX_IMAGE_BYTES || room.left < 0) { room.left += size; return undefined; }
      chunks.push(chunk);
    }
    const name = decodeURIComponent(new URL(url).pathname.split("/").pop() || "").replace(/[^\p{L}\p{N}._-]/gu, "");
    return { name: /\.\w+$/.test(name) ? name : `${name || "image"}.${mime.slice(6)}`, mime, data: Buffer.concat(chunks) };
  } catch {
    return undefined;
  }
}
