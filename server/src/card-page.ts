// 单张卡的网页（/card.html）用到的两件事：按地址找到那张卡，给聊天软件里的链接签票。
// 登录了的能打开自己的任何一张；带票的只能看和填票上写的这一张，24 小时过期。
import { createHmac, timingSafeEqual } from "node:crypto";
import { parseReply, type Card } from "simple-intelligent-ui";
import type { CardRecord } from "../../shared/cards.ts";
import { publicCardRecord } from "./cards.ts";
import type { HobRuntime } from "./runtime.ts";

/** 带票的接口都在这个前缀下，不看登录。 */
export const CARD_TICKET_PATH = "/api/card-view/";
const TICKET_LIFE_MS = 24 * 3600_000;

/** 卡片在哪：能操作的有记录 id；只展示的没有记录，按哪个对话、哪条消息、第几张找。 */
export type CardRef = { id: string } | { assistant?: string; topic?: string; group?: string; item: string; index?: string };

export interface CardPageData {
  record?: CardRecord;
  /** 只展示、没有记录的卡 */
  card?: Card;
}

const sign = (secret: string, body: string): Buffer => createHmac("sha256", secret).update(`card-page:${body}`).digest();

/** 有密码、密钥，会装东西或接电脑的卡：不发票，只有登录后才能打开。 */
const needsLogin = ({ record, card = record?.card }: CardPageData): boolean =>
  Boolean(record?.secret || record?.appInstall || record?.appEnv || record?.setup || /"input_type":"password"|"secret":true/.test(JSON.stringify(card)));

/** 给一张卡签票；找不到的、不能在外面打开的返回 undefined。签名用登录 Cookie 的密钥，改密码以后旧票一起失效。 */
export function issueCardTicket(runtime: HobRuntime, ref: CardRef, now = Date.now()): string | undefined {
  const params = new URLSearchParams(Object.entries(ref).map(([key, value]) => [key, String(value)]));
  const page = readCardPage(runtime, params);
  if (!page || needsLogin(page)) return undefined;
  const body = Buffer.from(JSON.stringify([now + TICKET_LIFE_MS, params.toString()])).toString("base64url");
  return `${body}.${sign(runtime.config.cookieSecret, body).toString("base64url")}`;
}

/** 票上写的那张卡；伪造的、过期的、后来变成要登录才能看的，都不认。 */
export function openCardTicket(runtime: HobRuntime, ticket: string, now = Date.now()): CardPageData | undefined {
  const [body = "", signature = ""] = ticket.split(".");
  const expected = sign(runtime.config.cookieSecret, body), given = Buffer.from(signature, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
  const [expiresAt, ref] = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as [number, string];
  const page = expiresAt > now ? readCardPage(runtime, new URLSearchParams(ref)) : undefined;
  return page && !needsLogin(page) ? page : undefined;
}

export function readCardPage(runtime: HobRuntime, ref: URLSearchParams): CardPageData | undefined {
  const { store, router, groups } = runtime;
  const id = ref.get("id"), itemId = ref.get("item");
  if (id) {
    const record = store.card(id);
    return record && { record: publicCardRecord(record) };
  }
  if (!itemId) return undefined;
  const [assistant, group, topic] = [ref.get("assistant"), ref.get("group"), ref.get("topic")];
  const page = { around: itemId, limit: 5 };
  const items = group && store.group(group) ? groups.items(group, page).items
    : assistant && store.assistant(assistant) ? router.items(assistant, page, topic ? { topicId: topic } : undefined).items
    : [];
  const item = items.find((entry) => entry.id === itemId);
  if (item?.kind !== "assistant") return undefined;
  const cards = parseReply(item.text).segments.filter((segment) => segment.type === "card");
  const card = cards[Number(ref.get("index") ?? 0)]?.card;
  return card && { card };
}
