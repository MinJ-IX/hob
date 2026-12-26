// 首页动态：助手列一份关注清单，代码每 15 分钟照着查，查到新东西才叫模型判断发不发。
// 存储：动态和用户反应 HOB_HOME/feed/posts.jsonl，关注清单 feed/watch.json，待判断的新东西 feed/candidates.jsonl；
// 每日一轮和判断会话的记录都在 assistants/<id>/feed/。
// 巡查自己走 15 分钟节拍；安静时段只推迟判断，不推迟巡查。
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Cron } from "croner";
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Assistant, FeedLink, FeedPost, FeedSettings, FeedWatchGroup, FeedWatchItem, FeedWatchKind, FeedWatchView } from "../../shared/types.ts";
import { feedSettings } from "../../shared/feed.ts";
import { assistantDir } from "./config.ts";
import { SessionLog } from "./session-log.ts";
import { userDb, type UserDb } from "./db.ts";
import { assistantForPlace, backgroundModelPick, compactionSummaryOptions } from "./models.ts";
import type { HobRuntime } from "./runtime.ts";
import { WebSearch, givenSearch, searchTools, webFetchTool } from "./search.ts";
import { agoText, nowText } from "./time.ts";
import { newId } from "./ids.ts";
import { imageFetcher } from "./channels/picture.ts";
import { webThumbnail, type Thumb } from "./thumbs.ts";
import { readText, timed } from "./bounds.ts";
import { fetchPage } from "./page-text.ts";
import { failureReason } from "./failure-reason.ts";
import { limitsOf } from "./quota.ts";
import {
  CANDIDATE_DAYS,
  CANDIDATE_SUMMARY_CHARS,
  WATCH_POST_INTERVAL_MS,
  GITHUB_DAILY_POSTS,
  githubTarget,
  mergeCandidates,
  roundRobinCandidates,
  WATCH_MAX_ITEMS,
  WATCH_MAX_SEEN,
  diffPage,
  isWatchKind,
  normalizeSearchUrl,
  pageFingerprint,
  parseFeed,
  releaseFeedUrl,
  sameWatchTarget,
  watchIntervalMs,
  watchTargetError,
  type FeedCandidate,
  type WatchItemState,
} from "./feed-watch.ts";

/** 动态这一轮的系统提示词（票 342 设计 8，原文照抄）。 */
export const FEED_PROMPT = [
  "这一轮不是在对话，用户不在。你要做的是替用户留意外面的新东西，挑值得给他看的发成动态。",
  "动态是用户闲下来时自己来翻的一列内容，像一份只为他编的简报：不推送，不打断他，他想看的时候来看。所以动态比提醒宽松，但要配得上他花的那点时间。",
  "值得发的，是用户看到会觉得「这跟我有关，我还不知道，现在知道正好」的东西。先从他身上找线索：他最近跟你聊的事、他在意的问题、还没办完的打算、他说过的偏好。再去外面找这些线索有什么新进展，或者有什么他用得上的。和他关系越具体越好：他提过的那件事本身有了变化，比同一类的泛泛消息有用得多。动态讲的是外面的新东西；你和用户之间正在办的事（任务、待办、要他确认的），已经在对话里了，不放进动态。",
  "每条只说一件事。开头说是什么，再用一句话说为什么跟他有关、他可能怎么用。事实要能核对：附上你读过的那一页，只写你在页面上读到的，日期、数字、名字照原文；没读到原文的不发，拿不准真假或者已经过时的也不发。",
  "用户对以前的动态有反应。标了不感兴趣的，那一类以后少发；收藏了或者拿去聊过的，说明方向找对了。没反应不代表不喜欢，可能只是还没顾上看。和以前发过的重复、只是换个说法的，不发。",
  "这一轮可以一条都不发。找不到够好的，不发比凑数好：动态里凑数的多了，用户就不来翻了。",
].join("\n\n");

/** 每日一轮里维护关注清单与探索来源。 */
export const WATCH_PROMPT = [
  "除了发动态，你还要维护一份关注清单。代码会照着清单每隔一阵去查，查到新东西才叫你来看，所以清单决定了用户在意的事有了变化时，你能多快知道。清单里放用户在意、而且以后还会有新消息的具体东西，写清楚为什么盯它，引用他说过的话。已经办完、他不再提的，或者一直在报错、一直查不到东西的，换掉或者拿掉。",
  "用户的兴趣不只在代码里。新闻、博客、论坛讨论、活动、本地生活、工具和产品的评测、他提过的爱好，都可能有和他有关的变化。清单的来源要能代表这些实际兴趣：找对应的 RSS、会更新的网页或搜索词。仓库适合用户自己在用、版本变化会影响他的项目。不同来源能补上彼此看不到的东西，让一天的动态有不同的内容；如果他当前只关心几个项目，就围绕这些项目找有用的变化，不必为了种类齐全添无关的东西。",
  "清单适合持续跟进已经知道的来源，也容易让视野停在原地。每日这一轮用搜索预算，从用户的兴趣出发找清单没有覆盖的新来源、新话题，看看有没有他还不知道、现在知道正好的东西。有合适的发现时，一天留一两条给这种探索；没有就空着，不把份额当任务。找到持续提供有用内容的好来源，可以加进清单。",
].join("\n\n");

/** 判断会话的系统提示词（票 361，原文照抄）。 */
export const JUDGE_PROMPT = [
  "这一轮不是在对话，用户不在。你替用户盯着几件他在意的事，代码刚查到一些新冒出来的东西，你来判断哪些值得发成动态。",
  "动态是用户闲下来时自己来翻的一列内容，不推送，不打断他。值得发的，是他看到会觉得「这跟我有关，我还不知道，现在知道正好」的东西。每条新东西旁边写着当初为什么盯这件事，照着它判断：是他在意的那件事本身有了变化，还是只沾了个关键词、换了个日期、换了个说法。",
  "版本发布值得发，是因为其中有用户会用到的新功能、会影响现有用法的破坏性变化，或者需要他处理的安全问题。判断的是这些变化和他的关系，不是版本号新不新。只是修小问题的版本，即使合并了很多个，也不会因此变得值得发。一天的动态应该让用户看到不同的东西；结合今天已经发过的内容，挑对他有新的用处的变化。",
  "今天别的助手发过的动态、最近主动联系对他说过的话也列在下面。同一件事已经有人告诉过他了，就不再发。",
  "每条只说一件事。开头说是什么，再用一句话说为什么跟他有关、他可能怎么用。只写你读到的：摘要不够判断时读一下原文，日期、数字、名字照原文。",
  "这一批可以一条都不发。查到的新东西大多是噪音，不发比凑数好：动态里凑数的多了，用户就不来翻了。",
].join("\n\n");

/** 一条动态的存储记录：只放动态本身和用户反应，starred 从收藏里现算。 */
interface FeedRecord {
  id: string;
  assistantId: string;
  at: string;
  text: string;
  link?: FeedLink;
  image?: string;
  kind?: "done";
  jobId?: string;
  reaction?: FeedPost["reaction"];
  seen?: boolean;
  /** 用户点过「聊聊」几次 */
  chats?: number;
  /** 外部内容的来源；主动做的动态不设置这一项。 */
  source?: { kind: FeedWatchKind; target: string };
}

interface FeedState {
  /** 每个助手最近一轮的时间（ISO）；一天最多一轮，错开排 */
  rounds: Record<string, string>;
  /** 巡查今天搜了几次（按设置时区的日历日）；换了一天从 0 算 */
  searches?: { date: string; count: number };
}

/** 用户在界面上取消关注的目标（按助手、带时间），防止助手下一轮自己加回来。 */
interface DismissedWatch {
  kind: FeedWatchKind;
  target: string;
  at: string;
}

/** 关注清单：按助手分；巡查状态也跟着这一份走。 */
interface WatchState {
  assistants: Record<string, WatchItemState[]>;
  dismissed?: Record<string, DismissedWatch[]>;
  /** 恢复时已有的负反馈，按助手、来源类型和目标保留，独立于关注项 id。 */
  resumed?: Record<string, { kind: FeedWatchKind; target: string; lessIds: string[] }[]>;
}

/** 最近 7 天和用户说过话的助手才安排；最近 14 天的话带进这一轮。 */
const ACTIVE_DAYS = 7;
const RECENT_DAYS = 14;
/** 用户原话太长就截掉最早的，留这么多字。 */
const RECENT_CHARS = 12_000;
/** 上一批动态看最近 30 条；判断会话只看这个助手最近 10 条。 */
const PREVIOUS_POSTS = 30;
const JUDGE_PREVIOUS_POSTS = 10;
/** 同一个网址 30 天内只发一次；所有助手合计两条动态至少隔 30 分钟。 */
const URL_DAYS = 30;
const POST_INTERVAL_MS = 30 * 60 * 1000;
/** 每日一轮一次最多发两条，给判断留出额度。 */
const DAILY_ROUND_POSTS = 2;
/** 一次判断最多带 5 条新东西，最多发 2 条（同一批里发两条不算扎堆，再多就是刷屏）。 */
const JUDGE_BATCH = 5;
const JUDGE_POSTS = 2;
/** 巡查节拍：每 15 分钟一次，避开整点和半点。 */
const WATCH_CRON = "7,22,37,52 * * * *";
const WATCH_BEAT_MS = 15 * 60 * 1000;
/** 同一个搜索词两次之间至少隔这么久：预算多、搜索词少时也不对着同一个词连着搜。 */
const SEARCH_MIN_MS = 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 15_000;
const FETCH_MAX_BYTES = 500_000;
const RSS_MAX_BYTES = 2_000_000;
const CANDIDATE_EXPIRE_MS = CANDIDATE_DAYS * 24 * 60 * 60 * 1000;

/** 一个助手的动态目录：每一轮的会话记录。 */
export function assistantFeedDir(home: string, assistantId: string): string {
  return join(assistantDir(home, assistantId), "feed");
}

const POSTS = "feed/posts.jsonl";
const STATE = "feed/state.json";
const WATCH = "feed/watch.json";
const CANDIDATES = "feed/candidates.jsonl";

function localDate(timezone: string, at: Date): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

function localClock(timezone: string, at: Date): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: timezone, hour: "2-digit", minute: "2-digit", hour12: false }).format(at);
}

/** 对话记录只读末尾这么多：要的是最近 24 小时，主对话的记录能有几十 MB，整份读太慢。 */
const ROUTER_TAIL_BYTES = 4 * 1024 * 1024;

/** 会话记录里一条 assistant 消息的文字：只看 text 部分。 */
function assistantMessageText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is { type: "text"; text: string } => Boolean(part) && typeof part === "object" && (part as { type?: string }).type === "text" && typeof (part as { text?: unknown }).text === "string")
    .map((part) => part.text)
    .join("\n");
}

function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_all, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_all, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&quot;/g, "\"")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function clean(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const text = decodeEntities(value).replace(/\s+/g, " ").trim();
  return text || undefined;
}

/** 网页里某个 meta 的 content：property 和 name 两种写法、属性顺序都认。 */
function metaContent(html: string, key: string): string | undefined {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)\\s*=\\s*["']${escaped}["'][^>]*content\\s*=\\s*["']([^"']*)["']`, "i"),
    new RegExp(`<meta[^>]+content\\s*=\\s*["']([^"']*)["'][^>]*(?:property|name)\\s*=\\s*["']${escaped}["']`, "i"),
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(html);
    if (match) return clean(match[1]);
  }
  return undefined;
}

function absoluteImage(url: string | undefined, page: URL): string | undefined {
  if (!url) return undefined;
  try {
    const resolved = new URL(url, page);
    return resolved.protocol === "http:" || resolved.protocol === "https:" ? resolved.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** 去取这一页：网站名、标题和分享图照页面自己写的取，取不到就不发。 */
export async function fetchFeedLink(rawUrl: string, fetchImpl: typeof fetch = fetch): Promise<FeedLink> {
  let page: URL;
  try {
    page = new URL(rawUrl.trim());
  } catch {
    throw new Error("网址格式不对，要完整的 http 或 https 地址。");
  }
  if (page.protocol !== "http:" && page.protocol !== "https:") throw new Error("网址要是 http 或 https。");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetchImpl(page, {
      signal: controller.signal,
      redirect: "follow",
      headers: { "user-agent": "Mozilla/5.0 (compatible; HobFeed/1.0)", accept: "text/html,application/xhtml+xml" },
    });
    if (!response.ok) throw new Error(`网页返回 ${response.status}${response.statusText ? ` ${response.statusText}` : ""}。`);
    const type = response.headers.get("content-type") ?? "";
    if (type && !type.includes("text/html") && !type.includes("application/xhtml")) throw new Error(`这个地址不是网页（${type}）。`);
    const html = await readText(response, FETCH_MAX_BYTES);
    return timed(1000, () => {
      const title = metaContent(html, "og:title") ?? clean(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]);
      if (!title) throw new Error("这一页没有标题，没法做成链接块。");
      const site = metaContent(html, "og:site_name") ?? page.hostname.replace(/^www\./, "");
      const image = absoluteImage(metaContent(html, "og:image") ?? metaContent(html, "twitter:image"), page);
      return { site, title, url: page.toString(), ...(image ? { image } : {}) };
    });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw new Error(`网页 ${FETCH_TIMEOUT_MS / 1000} 秒内没有响应。`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** 比较网址时忽略 # 后面和末尾的 /。 */
function sameUrl(a: string, b: string): boolean {
  const normalize = (value: string) => {
    try {
      const url = new URL(value);
      url.hash = "";
      return url.toString().replace(/\/$/, "");
    } catch {
      return value.trim().replace(/\/$/, "");
    }
  };
  return normalize(a) === normalize(b);
}

/**
 * 动态服务：存储、用户反应、调度和动态这一轮。
 * 定时器全部由这里自己停（stop），设置变了调 reload。
 */
export class FeedService {
  private cron?: Cron;
  /** 一次节拍还没跑完时不让下一拍叠上来（判断会话可能比 15 分钟长）。 */
  running = false;
  /** 最近取消关注的完整条目，供撤销时放回原位且保留巡查状态。 */
  private removedWatch = new Map<string, { assistantId: string; index: number; item: WatchItemState }>();

  constructor(private readonly runtime: HobRuntime) {}

  private get db(): UserDb {
    return userDb(this.runtime.home);
  }

  private get timezone(): string {
    return this.runtime.settings.settings.general.timezone;
  }

  settings(): FeedSettings {
    return feedSettings(this.runtime.settings.settings.general);
  }

  private records(): FeedRecord[] {
    return this.db.lines<FeedRecord>(POSTS).filter((record) =>
      typeof record?.id === "string" && typeof record.assistantId === "string" && typeof record.text === "string" && typeof record.at === "string");
  }

  private save(records: FeedRecord[]): void {
    this.db.replaceLines(POSTS, records);
    // 动态页入口和右栏「关注 N」都显示这份清单：助手改了清单或巡查结果变了，打开着的页面跟着重拉
    this.runtime.bus.emit({ type: "feed-watch" });
  }

  /** 未读动态条数（启动和推送红点用，不构造完整列表）。 */
  unreadCount(): number {
    return this.records().filter((record) => !record.seen).length;
  }

  /** 首页要的那些：新的在前，带上收藏和未读。 */
  posts(): FeedPost[] {
    const starred = new Set(
      this.runtime.store.stars()
        .filter((star) => star.conversation.kind === "feed")
        .map((star) => star.itemId),
    );
    return this.records()
      .sort((a, b) => b.at.localeCompare(a.at))
      .map((record) => ({
        id: record.id,
        assistantId: record.assistantId,
        at: record.at,
        text: record.text,
        ...(record.link ? { link: { ...record.link, ...(record.link.image ? { image: `api/feed/${encodeURIComponent(record.id)}/cover` } : {}) } } : {}),
        ...(record.image ? { image: record.image } : {}),
        ...(record.kind ? { kind: record.kind, jobId: record.jobId } : {}),
        ...(record.reaction ? { reaction: record.reaction } : {}),
        ...(starred.has(record.id) ? { starred: true } : {}),
        ...(record.seen ? {} : { unread: true }),
      }));
  }

  record(id: string): FeedRecord | undefined {
    return this.records().find((record) => record.id === id);
  }

  /** 链接的封面由 Hob 取：用户的手机可能连不上原站，不少站的图过几天地址就失效。 */
  async cover(id: string): Promise<Thumb | null> {
    const url = this.record(id)?.link?.image;
    return url ? webThumbnail(this.runtime.home, url, imageFetcher()) : null;
  }

  /** 主动做的交付走独立入口，不占外部资讯的条数，也不参与网址去重。 */
  addActionResult(job: import("../../shared/types.ts").Job): void {
    const id = `done-${job.id}-${job.rounds?.length ?? 0}`;
    if (this.record(id)) return;
    const record: FeedRecord = {
      id, kind: "done", jobId: job.id, assistantId: job.assistantId,
      at: job.endedAt ?? new Date().toISOString(),
      text: `${job.title}\n${job.summary ?? job.statusReason ?? "任务没有交代结果"}`,
    };
    this.db.append(POSTS, record);
    this.runtime.bus.emit({ type: "feed", unreadCount: this.unreadCount() });
  }

  actionFeedback(): string {
    const records = this.records().filter((record) => record.kind === "done" && record.reaction).slice(-30);
    return records.length ? `用户对主动做的反馈：\n${records.map((record) => `[${record.id}] ${record.text}（${this.reactionText(record, new Set())}）`).join("\n")}` : "";
  }

  /** 一条动态在收藏里的样子（POST /api/stars 用）。 */
  starOf(id: string): { assistantId: string; at: string; text: string } | undefined {
    const record = this.record(id);
    return record ? { assistantId: record.assistantId, at: record.at, text: record.text } : undefined;
  }

  private update(id: string, change: (record: FeedRecord) => FeedRecord): FeedPost | undefined {
    const records = this.records();
    const index = records.findIndex((record) => record.id === id);
    if (index < 0) return undefined;
    records[index] = change(records[index]!);
    this.save(records);
    return this.posts().find((post) => post.id === id);
  }

  /** 标「不感兴趣」或撤销（null）。 */
  setReaction(id: string, reaction: NonNullable<FeedPost["reaction"]> | null): FeedPost | undefined {
    const post = this.update(id, (record) => {
      const { reaction: _old, ...rest } = record;
      return reaction ? { ...rest, reaction } : rest;
    });
    if (post) {
      const record = this.record(id)!;
      const source = this.recordSource(record);
      if (source) {
        const state = this.watch();
        for (const item of state.assistants[record.assistantId] ?? []) {
          if (item.kind !== source.kind || !sameWatchTarget(item.kind, item.target, source.target)) continue;
          this.replaceWatchItem(record.assistantId, { ...item, ...this.watchFeedback(record.assistantId, item, state) });
        }
      }
      this.runtime.bus.emit({ type: "feed", unreadCount: this.unreadCount() });
    }
    return post;
  }

  private recordSource(record: FeedRecord): FeedRecord["source"] {
    if ("kind" in record && record.kind === "done") return undefined;
    if (record.source) return record.source;
    const target = githubTarget(record.link?.url);
    return target ? { kind: "github", target } : undefined;
  }

  private lessIds(assistantId: string, item: Pick<FeedWatchItem, "kind" | "target">): string[] {
    return this.records().filter((record) => {
      const source = this.recordSource(record);
      return record.assistantId === assistantId && record.reaction === "less" && source?.kind === item.kind && sameWatchTarget(item.kind, source.target, item.target);
    }).map((record) => record.id);
  }

  private watchFeedback(assistantId: string, item: Pick<FeedWatchItem, "kind" | "target">, state: WatchState): { lessCount: number; paused: boolean } {
    const ids = this.lessIds(assistantId, item);
    const resumed = state.resumed?.[assistantId]?.find((entry) => entry.kind === item.kind && sameWatchTarget(item.kind, entry.target, item.target));
    const ignored = new Set(resumed?.lessIds ?? []);
    return { lessCount: ids.length, paused: ids.filter((id) => !ignored.has(id)).length >= 2 };
  }

  resumeWatchItem(assistantId: string, itemId: string): FeedWatchView | undefined {
    const state = this.watch();
    const items = state.assistants[assistantId] ?? [];
    const item = items.find((entry) => entry.id === itemId);
    if (!item) return undefined;
    const lessIds = this.lessIds(assistantId, item);
    const resumed = (state.resumed?.[assistantId] ?? []).filter((entry) => entry.kind !== item.kind || !sameWatchTarget(item.kind, entry.target, item.target));
    this.saveWatch({
      ...state,
      assistants: { ...state.assistants, [assistantId]: items.map((entry) => entry.id === item.id ? { ...entry, paused: false, lessCount: lessIds.length } : entry) },
      resumed: { ...state.resumed, [assistantId]: [...resumed, { kind: item.kind, target: item.target, lessIds }] },
    });
    return this.watchView();
  }

  /** 看过：去掉未读点；点过「聊聊」的，下一轮知道这条被拿去聊过。 */
  markSeen(id: string, chat = false): FeedPost | undefined {
    const post = this.update(id, (record) => ({ ...record, seen: true, ...(chat ? { chats: (record.chats ?? 0) + 1 } : {}) }));
    if (post) this.runtime.bus.emit({ type: "feed", unreadCount: this.unreadCount() });
    return post;
  }

  /** 今天已经发了几条（按设置时区的日历日，所有助手一起算）。 */
  postedToday(now: Date = new Date()): number {
    const today = localDate(this.timezone, now);
    return this.records().filter((record) => record.kind !== "done" && localDate(this.timezone, new Date(record.at)) === today).length;
  }

  /**
   * 现在还能发几条：一天的上限按醒着的时段摊开，到现在为止最多发到对应的比例（向上取整，醒来的第一拍就能发一条）。
   * 不摊开的话，安静时段一结束各助手的每日一轮就会把一天的配额用光，白天巡查到的新东西一条也发不出去。
   */
  remainingToday(now: Date = new Date()): number {
    const limit = this.settings().dailyLimit;
    const posted = this.postedToday(now);
    const due = Math.ceil(limit * this.awakeShare(now));
    return Math.max(0, Math.min(limit, due) - posted);
  }

  /** 今天醒着的 15 分钟格子里，到现在已经过去的比例；全天都是安静时段时为 0。 */
  private awakeShare(now: Date): number {
    const [hour, minute] = localClock(this.timezone, now).split(":").map(Number);
    const midnight = now.getTime() - ((hour ?? 0) * 60 + (minute ?? 0)) * 60_000 - now.getUTCSeconds() * 1000 - now.getUTCMilliseconds();
    let total = 0;
    let elapsed = 0;
    for (let slot = 0; slot < 96; slot += 1) {
      const at = new Date(midnight + slot * WATCH_BEAT_MS);
      if (this.runtime.proactive.isQuiet(at)) continue;
      total += 1;
      if (at.getTime() <= now.getTime()) elapsed += 1;
    }
    return total ? elapsed / total : 0;
  }

  private state(): FeedState {
    try {
      const raw = this.db.read<Partial<FeedState>>(STATE, {});
      const searches = raw.searches && typeof raw.searches.date === "string" && Number.isFinite(raw.searches.count) ? raw.searches : undefined;
      return { rounds: raw.rounds && typeof raw.rounds === "object" && !Array.isArray(raw.rounds) ? raw.rounds as Record<string, string> : {}, ...(searches ? { searches } : {}) };
    } catch (error) {
      console.error("读取动态状态失败：", error);
      return { rounds: {} };
    }
  }

  private saveState(state: FeedState): void {
    this.db.write(STATE, state);
  }

  private markRound(assistantId: string, now: Date): void {
    const state = this.state();
    this.saveState({ ...state, rounds: { ...state.rounds, [assistantId]: now.toISOString() } });
  }

  /** 关注清单的原始状态；格式不对就当空，不挡住别的功能。 */
  private watch(): WatchState {
    try {
      const raw = this.db.read<Partial<WatchState>>(WATCH, {});
      const source = raw.assistants && typeof raw.assistants === "object" && !Array.isArray(raw.assistants) ? raw.assistants : {};
      const assistants: Record<string, WatchItemState[]> = {};
      for (const [assistantId, items] of Object.entries(source)) {
        if (!Array.isArray(items)) continue;
        assistants[assistantId] = items.filter((item): item is WatchItemState => Boolean(item)
          && typeof item === "object"
          && typeof (item as WatchItemState).id === "string"
          && typeof (item as WatchItemState).target === "string"
          && typeof (item as WatchItemState).why === "string"
          && isWatchKind(String((item as WatchItemState).kind))
          && Array.isArray((item as WatchItemState).seen));
      }
      const dismissedSource = raw.dismissed && typeof raw.dismissed === "object" && !Array.isArray(raw.dismissed) ? raw.dismissed : {};
      const dismissed: Record<string, DismissedWatch[]> = {};
      for (const [assistantId, entries] of Object.entries(dismissedSource)) {
        if (!Array.isArray(entries)) continue;
        const valid = entries.filter((entry): entry is DismissedWatch => Boolean(entry)
          && typeof entry === "object"
          && isWatchKind(String((entry as DismissedWatch).kind))
          && typeof (entry as DismissedWatch).target === "string"
          && typeof (entry as DismissedWatch).at === "string");
        if (valid.length) dismissed[assistantId] = valid;
      }
      const resumed: NonNullable<WatchState["resumed"]> = {};
      for (const [assistantId, entries] of Object.entries(raw.resumed ?? {})) {
        if (!Array.isArray(entries)) continue;
        const valid = entries.filter((entry) => entry && isWatchKind(entry.kind) && typeof entry.target === "string"
          && Array.isArray(entry.lessIds) && entry.lessIds.every((id) => typeof id === "string"));
        if (valid.length) resumed[assistantId] = valid;
      }
      for (const [assistantId, items] of Object.entries(assistants)) {
        for (const item of items) {
          if (!Array.isArray(item.resumedLessIds)) continue;
          const entries = resumed[assistantId] ??= [];
          if (!entries.some((entry) => entry.kind === item.kind && sameWatchTarget(item.kind, entry.target, item.target))) {
            entries.push({ kind: item.kind, target: item.target, lessIds: item.resumedLessIds.filter((id) => typeof id === "string") });
          }
          delete item.resumedLessIds;
        }
      }
      return { assistants, ...(Object.keys(dismissed).length ? { dismissed } : {}), ...(Object.keys(resumed).length ? { resumed } : {}) };
    } catch (error) {
      console.error("读取关注清单失败：", error);
      return { assistants: {} };
    }
  }

  private saveWatch(state: WatchState): void {
    const cleanedDismissed: Record<string, DismissedWatch[]> = {};
    for (const [assistantId, entries] of Object.entries(state.dismissed ?? {})) {
      if (entries.length) cleanedDismissed[assistantId] = entries;
    }
    const payload: WatchState = {
      assistants: state.assistants,
      ...(Object.keys(cleanedDismissed).length ? { dismissed: cleanedDismissed } : {}),
      ...(state.resumed ? { resumed: state.resumed } : {}),
    };
    this.db.write(WATCH, payload);
    this.runtime.bus.emit({ type: "feed-watch" });
  }

  /** 一个助手现在的清单（含巡查状态）；没有就是空数组。 */
  watchItems(assistantId: string): WatchItemState[] {
    return this.watch().assistants[assistantId] ?? [];
  }

  /** 用户在这个助手下取消关注过的目标。 */
  dismissedWatchTargets(assistantId: string): DismissedWatch[] {
    return this.watch().dismissed?.[assistantId] ?? [];
  }

  /** 用户在界面上取消关注某一项：删掉该项并记入已取消列表，同时暂存完整状态以备撤销。 */
  removeWatchItem(assistantId: string, itemId: string, now: Date = new Date()): { removed: WatchItemState; index: number; view: FeedWatchView } | undefined {
    const state = this.watch();
    const items = state.assistants[assistantId] ?? [];
    const index = items.findIndex((entry) => entry.id === itemId);
    if (index < 0) return undefined;
    const removed = items[index]!;
    const nextItems = items.filter((entry) => entry.id !== itemId);
    const prevDismissed = state.dismissed?.[assistantId] ?? [];
    const nextDismissed: DismissedWatch[] = [
      ...prevDismissed.filter((entry) => !(entry.kind === removed.kind && sameWatchTarget(removed.kind, entry.target, removed.target))),
      { kind: removed.kind, target: removed.target, at: now.toISOString() },
    ];
    this.saveWatch({
      ...state,
      assistants: { ...state.assistants, [assistantId]: nextItems },
      dismissed: { ...(state.dismissed ?? {}), [assistantId]: nextDismissed },
    });
    const stashKey = `${assistantId}\0${itemId}`;
    if (this.removedWatch.size >= 50) {
      const oldest = this.removedWatch.keys().next().value;
      if (oldest !== undefined) this.removedWatch.delete(oldest);
    }
    this.removedWatch.set(stashKey, { assistantId, index, item: removed });
    return { removed, index, view: this.watchView() };
  }

  /** 撤销刚才取消关注的那一项：放回原位置，保留巡查状态并从已取消列表移除。 */
  restoreWatchItem(assistantId: string, itemId: string): { item: FeedWatchItem; view: FeedWatchView } | undefined {
    const stashKey = `${assistantId}\0${itemId}`;
    const stashed = this.removedWatch.get(stashKey);
    if (!stashed) return undefined;
    const state = this.watch();
    const current = [...(state.assistants[assistantId] ?? [])];
    const alreadyPresent = current.some((entry) =>
      entry.id === stashed.item.id || (entry.kind === stashed.item.kind && sameWatchTarget(stashed.item.kind, entry.target, stashed.item.target)));
    if (!alreadyPresent) {
      const insertAt = Math.min(stashed.index, current.length);
      current.splice(insertAt, 0, stashed.item);
    }
    const nextDismissed = (state.dismissed?.[assistantId] ?? []).filter(
      (entry) => !(entry.kind === stashed.item.kind && sameWatchTarget(stashed.item.kind, entry.target, stashed.item.target)),
    );
    this.saveWatch({
      ...state,
      assistants: { ...state.assistants, [assistantId]: current },
      dismissed: { ...(state.dismissed ?? {}), [assistantId]: nextDismissed },
    });
    this.removedWatch.delete(stashKey);
    return { item: this.watchItemView(stashed.item), view: this.watchView() };
  }

  /** 设置页的只读清单：只给界面要的字段，按助手分组，空的助手不列。 */
  watchView(): FeedWatchView {
    const state = this.watch();
    const groups: FeedWatchGroup[] = [];
    for (const assistant of this.runtime.store.assistants()) {
      const items = state.assistants[assistant.id] ?? [];
      if (!items.length) continue;
      groups.push({
        assistantId: assistant.id,
        assistantName: assistant.name,
        items: items.map((item) => this.watchItemView(item)),
      });
    }
    return { groups };
  }

  private watchItemView(item: WatchItemState): FeedWatchItem {
    return {
      id: item.id,
      kind: item.kind,
      target: item.target,
      why: item.why,
      createdAt: item.createdAt,
      ...(item.checkedAt ? { checkedAt: item.checkedAt } : {}),
      ...(item.foundAt ? { foundAt: item.foundAt } : {}),
      ...(item.error ? { error: item.error } : {}),
      ...(item.failedAt ? { failedAt: item.failedAt } : {}),
      ...(item.paused ? { paused: true } : {}),
      ...(item.lessCount ? { lessCount: item.lessCount } : {}),
    };
  }

  /** 整份替换一个助手的清单；同一目标保留原来的巡查状态。用户取消过的目标默认拒绝，除非 restore 里明确列出。 */
  setWatch(assistantId: string, raw: unknown, now: Date = new Date(), options: { restore?: unknown } = {}): { ok: true; items: FeedWatchItem[] } | { ok: false; reason: string } {
    if (!Array.isArray(raw)) return { ok: false, reason: "items 要是数组，每项写 { kind, target, why }。" };
    if (options.restore !== undefined && (!Array.isArray(options.restore) || !options.restore.every((entry) => typeof entry === "string"))) {
      return { ok: false, reason: "restore 要是字符串数组，列出这次要加回的目标。" };
    }
    if (raw.length > WATCH_MAX_ITEMS) return { ok: false, reason: `一个助手最多盯 ${WATCH_MAX_ITEMS} 项，现在给了 ${raw.length} 项。挑最在意的几项，其余的合并或者拿掉。` };
    const state = this.watch();
    const previous = state.assistants[assistantId] ?? [];
    const dismissed = state.dismissed?.[assistantId] ?? [];
    const restoreTargets = ((options.restore as string[] | undefined) ?? []).map((entry) => entry.trim()).filter(Boolean);
    const restored = new Set<DismissedWatch>();
    const items: WatchItemState[] = [];
    for (const [index, entry] of raw.entries()) {
      const at = `第 ${index + 1} 项`;
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return { ok: false, reason: `${at}不是对象，要写成 { kind, target, why }。` };
      const item = entry as { kind?: unknown; target?: unknown; why?: unknown };
      const kind = typeof item.kind === "string" ? item.kind.trim() : "";
      const target = typeof item.target === "string" ? item.target.trim() : "";
      const why = typeof item.why === "string" ? item.why.trim() : "";
      if (!isWatchKind(kind)) return { ok: false, reason: `${at}的 kind 是「${kind || "空"}」，只能是 github、rss、page、search。` };
      if (!why) return { ok: false, reason: `${at}的 why 是空的。写清楚为什么盯它，引用用户说过的话。` };
      const targetError = watchTargetError(kind, target);
      if (targetError) return { ok: false, reason: `${at}：${targetError}` };
      if (items.some((existing) => sameWatchTarget(kind, existing.target, target))) return { ok: false, reason: `${at}和前面一项盯的是同一个目标，同一个助手里每个目标只留一项。` };
      const dismissedEntry = dismissed.find((old) => old.kind === kind && sameWatchTarget(kind, old.target, target));
      if (dismissedEntry) {
        if (!restoreTargets.some((allowed) => sameWatchTarget(kind, allowed, target))) {
          const date = localDate(this.timezone, new Date(dismissedEntry.at));
          return {
            ok: false,
            reason: `${at}的目标「${target}」用户在正在关注页取消过它（${date}），不要擅自加回。如果用户没有在对话里明确说要重新关注它，请从清单里去掉；只有当用户这次在对话里明确要求重新关注时，才在 restore 参数里列出该目标。`,
          };
        }
        restored.add(dismissedEntry);
      }
      const kept = previous.find((old) => old.kind === kind && sameWatchTarget(kind, old.target, target));
      const feedback = this.watchFeedback(assistantId, { kind, target }, state);
      items.push(kept
        ? { ...kept, why, ...feedback }
        : { id: newId("w-", 6), kind, target, why, createdAt: now.toISOString(), seen: [], ...feedback });
    }
    const nextDismissed = dismissed.filter((entry) => !restored.has(entry));
    this.saveWatch({
      ...state,
      assistants: { ...state.assistants, [assistantId]: items },
      dismissed: { ...(state.dismissed ?? {}), [assistantId]: nextDismissed },
    });
    return { ok: true, items: items.map((item) => this.watchItemView(item)) };
  }

  /** 清单带给每日一轮的事实：每项一行，附上次查到新东西、报错、一直没东西；同时列出用户取消过的目标。 */
  private watchFactsText(assistantId: string, now: Date): string[] {
    const items = this.watchItems(assistantId);
    const lines = !items.length
      ? ["你现在的关注清单：（空）", "关注清单可以先用 set_watch 立起来。"]
      : [`你现在的关注清单（${items.length} 项）：`];
    for (const item of items) {
      const status = item.paused ? `已暂停：累计 ${item.lessCount ?? 0} 次不感兴趣，用户可在关注清单恢复`
        : item.error
        ? `上次巡查失败：${item.error}`
        : item.foundAt
          ? `上次查到新东西：${agoText(this.timezone, new Date(item.foundAt), now)}`
          : "尚未查到新内容";
      lines.push(`- [${item.kind}] ${item.target}（id: ${item.id}）：${item.why}（${status}）`);
    }
    const dismissed = this.dismissedWatchTargets(assistantId);
    if (dismissed.length) {
      lines.push("以下目标用户在正在关注页取消过关注，不要再加回清单（除非用户在最近对话里明确要求重新关注）：");
      for (const entry of dismissed) {
        lines.push(`- [${entry.kind}] ${entry.target}（取消于 ${localDate(this.timezone, new Date(entry.at))}）`);
      }
    }
    return lines;
  }

  /** 候选：只认结构完整的；超过 3 天没判断的丢掉。 */
  private candidates(now: Date = new Date(), exclude?: Set<string>): FeedCandidate[] {
    const kept: FeedCandidate[] = [];
    let dropped = false;
    for (const candidate of this.db.lines<FeedCandidate>(CANDIDATES)) {
      if (exclude?.has(candidate.id)) {
        dropped = true;
        continue;
      }
      const foundAt = Date.parse(candidate.foundAt);
      if (!Number.isFinite(foundAt) || !candidate.id || !candidate.assistantId || !candidate.target || !isWatchKind(candidate.kind)) {
        dropped = true;
        continue;
      }
      const lastPost = this.watchPostedAt(candidate);
      const expiresAt = Math.max(foundAt + CANDIDATE_EXPIRE_MS, lastPost ? lastPost + WATCH_POST_INTERVAL_MS + CANDIDATE_EXPIRE_MS : 0);
      if (expiresAt < now.getTime()) {
        dropped = true;
        continue;
      }
      kept.push(candidate);
    }
    const weekly = new Map<string, FeedCandidate[]>();
    const ready: FeedCandidate[] = [];
    for (const candidate of kept) {
      candidate.summary = candidate.summary?.slice(0, CANDIDATE_SUMMARY_CHARS);
      const lastPost = this.watchPostedAt(candidate);
      if (!lastPost) { ready.push(candidate); continue; }
      const key = `${candidate.assistantId}\0${candidate.itemId}`;
      const group = weekly.get(key) ?? [];
      group.push(candidate);
      weekly.set(key, group);
    }
    for (const group of weekly.values()) ready.push(mergeCandidates(group, true));
    if (dropped || weekly.size) this.saveCandidates(ready);
    return ready.sort((a, b) => a.foundAt.localeCompare(b.foundAt));
  }

  private saveCandidates(candidates: FeedCandidate[]): void {
    this.db.replaceLines(CANDIDATES, candidates);
  }

  private appendCandidates(candidates: FeedCandidate[]): void {
    this.db.transaction(() => candidates.forEach((candidate) => this.db.append(CANDIDATES, candidate)));
  }

  private removeCandidates(ids: Set<string>, now: Date = new Date()): void {
    if (!ids.size) return;
    this.saveCandidates(this.candidates(now, ids));
  }

  /** 还没判断的新东西；超过 3 天的读的时候就丢掉。 */
  pendingCandidates(now: Date = new Date()): FeedCandidate[] {
    return this.candidates(now);
  }

  start(): void {
    this.reload();
  }

  stop(): void {
    this.cron?.stop();
    this.cron = undefined;
  }

  /** 开关变了：按现在开没开重新排巡查；巡查不再借主动联系的间隔。 */
  reload(): void {
    this.cron?.stop();
    this.cron = undefined;
    if (!this.settings().enabled) return;
    this.cron = new Cron(WATCH_CRON, { timezone: this.timezone }, () => void this.look().catch((error) => console.error("动态巡查失败：", error)));
  }

  nextRunAt(): Date | undefined {
    return this.cron?.nextRun() ?? undefined;
  }

  /** 最近 7 天和用户说过话的助手（只看直接对话：主对话和助手话题）。 */
  private spokeRecently(assistantId: string, now: Date): boolean {
    const since = now.getTime() - ACTIVE_DAYS * 24 * 60 * 60 * 1000;
    const places = [undefined, ...this.runtime.store.assistantTopics(assistantId).filter((topic) => !topic.closedAt).map((topic) => ({ topicId: topic.id }))];
    for (const place of places) {
      for (const item of this.runtime.router.recentItems(assistantId, place, since)) {
        if (item.kind !== "user" || item.from || item.forwardedFrom) continue;
        const at = Date.parse(item.at);
        if (Number.isFinite(at) && at >= since) return true;
      }
    }
    return false;
  }

  /** 今天还没轮过、最近聊过：先排最久没轮的，一次只让一个助手做一轮，自然错开。 */
  dueAssistants(now: Date = new Date()): Assistant[] {
    const settings = this.settings();
    if (!settings.enabled) return [];
    const today = localDate(this.timezone, now);
    const rounds = this.state().rounds;
    return this.runtime.store.assistants()
      .filter((assistant) => !rounds[assistant.id] || localDate(this.timezone, new Date(rounds[assistant.id]!)) !== today)
      .filter((assistant) => this.spokeRecently(assistant.id, now))
      .sort((a, b) => (rounds[a.id] ?? "").localeCompare(rounds[b.id] ?? ""));
  }

  /** 每一拍：先巡查（代码，不调模型），再判断新东西，最后最多起一个每日一轮。 */
  async look(now: Date = new Date()): Promise<void> {
    if (!this.settings().enabled || this.running) return;
    this.running = true;
    try {
      await this.patrol(now);
      await this.judge(now);
      await this.runtime.router.warmRecent(now.getTime() - ACTIVE_DAYS * 24 * 60 * 60 * 1000);
      await this.dailyRound(now);
    } finally {
      this.running = false;
    }
  }

  /** 巡查：按每项自己的间隔到期才查；只有第一次查记基线，不算新东西。 */
  async patrol(now: Date = new Date()): Promise<void> {
    if (!this.settings().enabled) return;
    const state = this.watch();
    const searches: { assistantId: string; item: WatchItemState; last: number }[] = [];
    for (const [assistantId, items] of Object.entries(state.assistants)) {
      for (const item of items) {
        if (item.paused) continue;
        // 成功和失败都算查过：失败的也等到下一次，一直打不开的地址不会每一拍都去撞
        const last = Math.max(item.checkedAt ? Date.parse(item.checkedAt) : 0, item.failedAt ? Date.parse(item.failedAt) : 0);
        if (item.kind === "search") {
          if (!last || now.getTime() - last >= SEARCH_MIN_MS) searches.push({ assistantId, item, last });
          continue;
        }
        if (last > 0 && now.getTime() - last < watchIntervalMs(item.kind)) continue;
        await this.checkWatchItem(assistantId, item, now);
      }
    }
    // 搜索词花服务商的额度：按每天的预算摊到醒着的时段里，最久没查的先查，轮流来
    const allowance = this.searchAllowance(now);
    for (const { assistantId, item } of searches.sort((a, b) => a.last - b.last).slice(0, allowance)) {
      this.countSearch(now);
      await this.checkWatchItem(assistantId, item, now);
    }
  }

  /**
   * 这一拍还能搜几次：一天的预算按醒着的 15 分钟格子平均摊开，到现在为止该用掉的减去已经用掉的。
   * 安静时段不搜（夜里查到的也要等到早上才判断），预算全留给白天。
   */
  searchAllowance(now: Date = new Date()): number {
    if (this.runtime.proactive.isQuiet(now)) return 0;
    const due = Math.floor(this.searchBudget() * this.awakeShare(now));
    return Math.max(0, due - this.searchesToday(now));
  }

  /** 今天最多搜几次。用管理员提供的搜索时最多占他每天次数的一半，留一半给他自己问的时候用。 */
  private searchBudget(): number {
    const { searchBudget } = this.settings(), { searches } = limitsOf(this.runtime.home);
    const own = this.runtime.settings.settings.search.some((provider) => provider.enabled);
    return own || searches === undefined ? searchBudget : Math.min(searchBudget, Math.floor(searches / 2));
  }

  /** 巡查今天已经搜了几次。 */
  searchesToday(now: Date = new Date()): number {
    const searches = this.state().searches;
    return searches?.date === localDate(this.timezone, now) ? searches.count : 0;
  }

  private countSearch(now: Date): void {
    const state = this.state();
    const today = localDate(this.timezone, now);
    const count = state.searches?.date === today ? state.searches.count + 1 : 1;
    this.saveState({ ...state, searches: { date: today, count } });
  }

  /** 查一项：成功的指纹记进 seen，有新的就追加候选；失败记 error，下次照常再查。 */
  private async checkWatchItem(assistantId: string, item: WatchItemState, now: Date): Promise<void> {
    try {
      const result = await this.inspectWatchItem(item);
      const current = this.watchItems(assistantId).find((entry) => entry.id === item.id);
      if (!current || current.paused) return;
      item = current;
      const first = !item.checkedAt;
      const seen = new Set(item.seen);
      const fresh = first || result.unchanged ? [] : result.entries.filter((entry) => !seen.has(entry.fingerprint));
      const merged = [...item.seen];
      for (const entry of result.entries) if (!merged.includes(entry.fingerprint)) merged.push(entry.fingerprint);
      const next: WatchItemState = {
        ...item,
        checkedAt: now.toISOString(),
        seen: merged.slice(-WATCH_MAX_SEEN),
        ...(result.snapshot !== undefined ? { snapshot: result.snapshot } : {}),
        ...(fresh.length ? { foundAt: now.toISOString() } : {}),
      };
      if (result.volatileSkeletons?.length) next.volatileSkeletons = result.volatileSkeletons;
      else delete next.volatileSkeletons;
      delete next.error;
      delete next.failedAt;
      this.replaceWatchItem(assistantId, next);
      if (fresh.length) {
        this.appendCandidates([mergeCandidates(fresh.map((entry) => ({
          id: newId("c-", 6),
          assistantId,
          itemId: item.id,
          kind: item.kind,
          target: item.target,
          why: item.why,
          title: entry.title,
          ...(entry.link ? { url: entry.link } : {}),
          ...(entry.date ? { date: entry.date } : {}),
          ...(entry.summary ? { summary: entry.summary } : {}),
          foundAt: now.toISOString(),
        })))]);
      }
    } catch (error) {
      const current = this.watchItems(assistantId).find((entry) => entry.id === item.id);
      if (!current) return;
      // 出错不动 checkedAt（第一次成功时仍按基线记），记下失败时间，等下一个间隔再试
      this.replaceWatchItem(assistantId, { ...current, error: failureReason(error), failedAt: now.toISOString() });
    }
  }

  /** 按 id 替换一项：巡查在网络上等的时候清单可能被每日一轮改过，不能把整份旧状态写回去。 */
  private replaceWatchItem(assistantId: string, next: WatchItemState): void {
    const state = this.watch();
    const items = state.assistants[assistantId] ?? [];
    if (!items.some((item) => item.id === next.id)) return;
    this.saveWatch({ ...state, assistants: { ...state.assistants, [assistantId]: items.map((item) => item.id === next.id ? next : item) } });
  }

  /** 按 kind 去查：GitHub 走 releases.atom；RSS 解析；网页取正文算哈希；搜索只看结果网址。 */
  private async inspectWatchItem(item: WatchItemState): Promise<{ entries: { title: string; link?: string; date?: string; summary?: string; fingerprint: string }[]; snapshot?: string; volatileSkeletons?: string[]; unchanged?: boolean }> {
    if (item.kind === "github") return { entries: await this.fetchFeedEntries(releaseFeedUrl(item.target)) };
    if (item.kind === "rss") return { entries: await this.fetchFeedEntries(item.target) };
    if (item.kind === "page") {
      // 直接请求这个网页，不走 Exa、Tavily 这类抓取服务：巡查一天要查很多次，走服务商会一直花它们的额度
      const page = await fetchPage(item.target, false, AbortSignal.timeout(FETCH_TIMEOUT_MS));
      // 指纹和快照共用同一个截断上限，确保算出的变化与指纹判断保持一致
      const snapshot = page.text.trim().slice(0, 40_000);
      if (item.snapshot === undefined) {
        const fingerprint = pageFingerprint(snapshot);
        return {
          snapshot,
          volatileSkeletons: [],
          entries: [{ title: page.title?.trim() || item.target, link: item.target, fingerprint }],
        };
      }
      const previousVolatile = Array.isArray(item.volatileSkeletons)
        ? item.volatileSkeletons.filter((s): s is string => typeof s === "string")
        : [];
      const diff = diffPage(item.snapshot, snapshot, { previousVolatile });
      const prevFingerprint = pageFingerprint(item.snapshot, diff.jitterSkeletons);
      const fingerprint = pageFingerprint(snapshot, diff.jitterSkeletons);
      return {
        snapshot,
        volatileSkeletons: diff.volatileSkeletons,
        unchanged: prevFingerprint === fingerprint,
        entries: [{ title: page.title?.trim() || item.target, link: item.target, summary: diff.excerpt || undefined, fingerprint }],
      };
    }
    const providers = this.runtime.settings.settings.search.filter((provider) => provider.enabled);
    const chosen = providers.find((provider) => provider.name === "searxng") ?? providers[0];
    if (!chosen && !givenSearch(this.runtime.home)) throw new Error("没有启用联网搜索，这一项搜不了。");
    const search = new WebSearch(this.runtime.home, () => (chosen ? [chosen] : []), undefined, {}, () => this.runtime.settings.settings.providers, () => this.runtime.settings.settings.general);
    const result = await search.search(item.target, "fast", 8);
    return {
      entries: result.results.map((entry) => ({
        title: entry.title || entry.url,
        link: entry.url,
        summary: entry.snippet || undefined,
        fingerprint: normalizeSearchUrl(entry.url),
      })),
    };
  }

  /** 抓一份 RSS / Atom：不走搜索服务商，直接取 XML。 */
  private async fetchFeedEntries(url: string): Promise<{ title: string; link?: string; date?: string; summary?: string; fingerprint: string }[]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        signal: controller.signal,
        redirect: "follow",
        headers: { "user-agent": "Mozilla/5.0 (compatible; HobFeed/1.0)", accept: "application/atom+xml,application/rss+xml,application/xml,text/xml,*/*" },
      });
      if (!response.ok) throw new Error(`订阅返回 ${response.status}${response.statusText ? ` ${response.statusText}` : ""}。`);
      return parseFeed(await readText(response, RSS_MAX_BYTES), url);
    } finally {
      clearTimeout(timer);
    }
  }

  /** 判断：安静时段不跑，当天发满不跑；有新东西的助手各起一个短会话，一次最多带 5 条。 */
  async judge(now: Date = new Date()): Promise<void> {
    if (!this.settings().enabled) return;
    if (this.runtime.proactive.isQuiet(now)) return;
    if (this.remainingToday(now) <= 0) return;
    const candidates = this.candidates(now);
    const byAssistant = new Map<string, FeedCandidate[]>();
    for (const candidate of candidates) {
      const list = byAssistant.get(candidate.assistantId) ?? [];
      list.push(candidate);
      byAssistant.set(candidate.assistantId, list);
    }
    for (const assistant of this.runtime.store.assistants()) {
      if (this.remainingToday(now) <= 0 || this.tooSoon(now)) break;
      const batch = roundRobinCandidates((byAssistant.get(assistant.id) ?? []).filter((candidate) => {
        const item = this.watchItems(assistant.id).find((entry) => entry.id === candidate.itemId);
        return !item?.paused && !this.sourceBlocked(candidate, now);
      }), JUDGE_BATCH);
      if (!batch.length) continue;
      await this.runJudge(assistant, batch, now);
    }
  }

  /** 判断会话：短上下文，用后台轻量模型、低思考档；这一批判断完就从候选里删掉。 */
  async runJudge(assistant: Assistant, batch: FeedCandidate[], now: Date): Promise<void> {
    // 进程刚起来、还没人打开过模型设置时注册表是空的：先把现在可用的模型拉一遍
    try {
      await this.runtime.models.get();
    } catch (error) {
      console.error(`动态判断读不到模型列表（${assistant.id}）：`, error);
      return;
    }
    const picked = this.judgeModel(assistant);
    if (!picked) return;
    let blockedByInterval = false;
    const postedCandidates = new Set<string>();
    const fetchService = new WebSearch(this.runtime.home, () => this.runtime.settings.settings.search, undefined, {}, () => this.runtime.settings.settings.providers, () => this.runtime.settings.settings.general);
    const tools: ToolDefinition<any, any>[] = [
      this.postFeedTool(assistant.id, {
        candidates: batch,
        onPosted: (id) => {
          postedCandidates.add(id);
          this.removeCandidates(new Set([id]), now);
        },
        maxPosts: JUDGE_POSTS,
        onBlocked: (blocked) => { if (blocked !== "round") blockedByInterval = true; },
      }),
      webFetchTool(fetchService),
    ];
    const dir = assistantFeedDir(this.runtime.home, assistant.id);
    mkdirSync(dir, { recursive: true });
    const stamp = now.toISOString().replace(/[:.]/g, "-");
    try {
      const memory = await this.loadMemoryText();
      const opened = await this.runtime.pi.open({
        log: new SessionLog(this.runtime.home, `assistants/${assistant.id}/feed/${stamp}-judge.jsonl`),
        cwd: dir,
        model: picked.ref,
        thinking: picked.thinking,
        memory: "off",
        prune: { enabled: false },
        ...compactionSummaryOptions(this.runtime),
        systemPrompt: () => this.judgeSystemPrompt(assistant, memory),
        tools: tools.map((tool) => tool.name),
        customTools: tools,
      });
      try {
        await opened.session.prompt(this.judgeFactsText(assistant, batch, now));
      } finally {
        opened.session.dispose();
      }
      this.removeCandidates(blockedByInterval ? postedCandidates : new Set(batch.map((candidate) => candidate.id)), now);
    } catch (error) {
      // 判断没跑完：已发出的移除，其余留着，下一次巡查后再判断。
      this.removeCandidates(postedCandidates, now);
      console.error(`动态判断失败（${assistant.id}）：`, error);
    }
  }

  /** 判断用的模型：单独选了「动态」模型就用它，否则跟随该助手的任务执行模型；思考档收至低档。 */
  private judgeModel(assistant: Assistant): { ref: string; thinking: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" } | undefined {
    const settings = this.runtime.settings.settings.models;
    const effective = assistantForPlace(this.runtime.store, assistant, undefined, this.runtime.models, settings);
    return backgroundModelPick("feed", settings, this.runtime.models, { assistant: effective, maxThinking: "low" });
  }

  /** 每日一轮：跟着巡查节拍走，一次最多一个；安静结束后的第一拍只巡查和判断。 */
  private async dailyRound(now: Date): Promise<void> {
    if (this.runtime.proactive.isQuiet(now)) return;
    if (this.runtime.proactive.isQuiet(new Date(now.getTime() - WATCH_BEAT_MS))) return;
    if (this.remainingToday(now) <= 0) return;
    // 刚发过一条：这一轮发不出去，等下一拍，不记成今天轮过
    if (this.tooSoon(now)) return;
    const assistant = this.dueAssistants(now)[0];
    if (!assistant) return;
    try {
      await this.runRound(assistant, now);
    } finally {
      // 这一轮做过就记上：失败也不在同一天里反复重试
      this.markRound(assistant.id, now);
    }
  }

  /** 每日一轮的系统提示词：动态这一轮，加上关注清单那一段和这个助手的身份、职责、用户信息、规则、记忆。 */
  systemPrompt(assistant: Assistant, memory?: string): string {
    return [FEED_PROMPT, "", WATCH_PROMPT, "", ...this.profilePrompt(assistant, memory)].join("\n");
  }

  /** 判断会话的系统提示词：票里的判断说明，后面接和每日一轮一样的身份、职责、用户信息、规则、记忆。 */
  judgeSystemPrompt(assistant: Assistant, memory?: string): string {
    return [JUDGE_PROMPT, "", ...this.profilePrompt(assistant, memory)].join("\n");
  }

  /** 两个会话共用的一段：身份、职责、用户信息、规则、记忆。 */
  private profilePrompt(assistant: Assistant, preloadedMemory?: string): string[] {
    const general = this.runtime.settings.settings.general;
    const lines = [`你是「${assistant.name}」，职责：${assistant.duty}。`];
    if (assistant.dutyLong?.trim()) lines.push(`详细职责：${assistant.dutyLong.trim()}`);
    const about = [
      general.aboutYou.name && `称呼：${general.aboutYou.name}`,
      general.aboutYou.language && `语言：${general.aboutYou.language}`,
      general.aboutYou.notes && `其他：${general.aboutYou.notes}`,
    ].filter(Boolean);
    if (about.length) lines.push("", "用户：", ...about.map((line) => `- ${line}`));
    const rules = [...this.runtime.store.globalRules(), ...this.runtime.store.rules(assistant.id)];
    if (rules.length) lines.push("", "用户定的规则：", ...rules.map((rule) => `- ${rule.text}`));
    const memory = preloadedMemory?.trim() || undefined;
    if (memory) lines.push("", "记忆里记着的（用户以前的偏好、决定和约定）：", memory);
    return lines;
  }

  private async loadMemoryText(): Promise<string> {
    // readPromptMemory() 返回 undefined 表示被安全策略拒绝、清洗后为空或当前提供者无记忆；
    // 绝不回退到原始文件读取，避免绕过目录边界检查与元数据/superseded 清洗。
    return (await this.runtime.memory.readPromptMemory()) ?? "";
  }

  /** 带给模型的事实：用户最近 14 天的原话、这个助手以前发过的动态和用户的反应、现在几点、今天还能发几条。 */
  factsText(assistant: Assistant, now: Date = new Date()): string {
    const since = now.getTime() - RECENT_DAYS * 24 * 60 * 60 * 1000;
    const spoken: { at: string; text: string }[] = [];
    const places = [undefined, ...this.runtime.store.assistantTopics(assistant.id).filter((topic) => !topic.closedAt).map((topic) => ({ topicId: topic.id }))];
    for (const place of places) {
      for (const item of this.runtime.router.recentItems(assistant.id, place, since)) {
        if (item.kind !== "user" || item.from || item.forwardedFrom) continue;
        const at = Date.parse(item.at);
        if (!Number.isFinite(at) || at < since) continue;
        const text = item.text.trim();
        if (text) spoken.push({ at: item.at, text });
      }
    }
    spoken.sort((a, b) => a.at.localeCompare(b.at));
    // 太长就截掉最早的：留下的是最近说过的话
    let total = 0;
    const kept: typeof spoken = [];
    for (let index = spoken.length - 1; index >= 0; index -= 1) {
      const entry = spoken[index]!;
      if (total + entry.text.length > RECENT_CHARS && kept.length) break;
      kept.unshift(entry);
      total += entry.text.length;
    }
    const previous = this.records()
      .filter((record) => record.assistantId === assistant.id)
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, PREVIOUS_POSTS);
    const starred = new Set(this.runtime.store.stars().filter((star) => star.conversation.kind === "feed").map((star) => star.itemId));
    const lines = [
      `【现在】${nowText(this.timezone, now)}`,
      `今天还能发 ${this.remainingToday(now)} 条；搜索预算还剩 ${Math.max(0, this.searchBudget() - this.searchesToday(now))} 次。`,
      "",
      "用户最近 14 天对你说的话（原话，按时间排）：",
      ...(kept.length ? kept.map((entry) => `- ${entry.text}`) : ["（没有）"]),
      "",
      `你以前发过的动态（最近 ${PREVIOUS_POSTS} 条，带用户的反应）：`,
      ...(previous.length ? previous.map((record) => `- [${record.at}] ${record.text.replace(/\s+/g, " ")}（${this.reactionText(record, starred)}）`) : ["（还没有发过）"]),
      "",
      ...this.watchFactsText(assistant.id, now),
      "",
      "今天所有助手已经发过的动态：",
      ...this.todayPostsLines(assistant.id, now),
      "",
      "最近 24 小时主动联系发给用户的话：",
      ...this.proactiveLines(now),
    ];
    return lines.join("\n");
  }

  /** 判断会话的事实：这一批新东西、对应的关注项、这个助手最近的动态、今天所有助手的动态、最近主动联系说过的话。 */
  judgeFactsText(assistant: Assistant, batch: FeedCandidate[], now: Date = new Date()): string {
    const starred = new Set(this.runtime.store.stars().filter((star) => star.conversation.kind === "feed").map((star) => star.itemId));
    const previous = this.records()
      .filter((record) => record.assistantId === assistant.id)
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, JUDGE_PREVIOUS_POSTS);
    const lines = [
      `【现在】${nowText(this.timezone, now)}`,
      `今天还能发 ${this.remainingToday(now)} 条。`,
      "",
      `这一批新东西（${batch.length} 条）：`,
    ];
    for (const candidate of batch) {
      lines.push(`- [${candidate.id}] ${candidate.title}（关注项 ${candidate.itemId}）`);
      lines.push(`  链接：${candidate.url ?? "（没有）"}`);
      lines.push(`  日期：${candidate.date ?? "（原文没有写）"}`);
      const summary = candidate.summary?.trim().slice(0, CANDIDATE_SUMMARY_CHARS);
      if (!summary) {
        lines.push("  摘要：（原文没有摘要，需要时读链接那一页）");
      } else if (summary.includes("\n")) {
        lines.push("  摘要：");
        for (const line of summary.split("\n")) lines.push(`    ${line}`);
      } else {
        lines.push(`  摘要：${summary.replace(/\s+/g, " ")}`);
      }
      lines.push(`  为什么盯它：[${candidate.kind}] ${candidate.target}——${candidate.why}`);
    }
    lines.push("", `你这个助手最近 ${JUDGE_PREVIOUS_POSTS} 条动态和用户的反应：`);
    lines.push(...(previous.length ? previous.map((record) => `- [${record.at}] ${record.text.replace(/\s+/g, " ")}（${this.reactionText(record, starred)}）`) : ["（还没有发过）"]));
    lines.push("", "今天所有助手已经发过的动态：", ...this.todayPostsLines(assistant.id, now));
    lines.push("", "最近 24 小时主动联系发给用户的话：", ...this.proactiveLines(now));
    return lines.join("\n");
  }

  private reactionText(record: FeedRecord, starred: Set<string>): string {
    if (record.reaction === "useful") return "有用";
    if (record.reaction === "stop") return "不再执行此类事项";
    if (record.reaction === "less") return "不感兴趣";
    if (starred.has(record.id)) return "收藏了";
    if ((record.chats ?? 0) > 0) return "拿去聊过";
    return record.seen ? "看过没反应" : "还没看";
  }

  /** 今天别的助手发过的动态；自己发过的那一条在最近动态里已经列了，这里不重复。 */
  private todayPostsLines(assistantId: string, now: Date): string[] {
    const today = localDate(this.timezone, now);
    const posts = this.records()
      .filter((record) => record.assistantId !== assistantId && localDate(this.timezone, new Date(record.at)) === today)
      .sort((a, b) => a.at.localeCompare(b.at));
    return posts.length
      ? posts.map((record) => `- [${localClock(this.timezone, new Date(record.at))}] ${this.runtime.store.assistant(record.assistantId)?.name ?? record.assistantId}：${record.text.replace(/\s+/g, " ")}`)
      : ["（今天还没有别的助手发过）"];
  }

  /** 最近 24 小时主动联系在主对话里真正说给用户的话；NO_REPLY 和用户的消息不算。 */
  private proactiveLines(now: Date): string[] {
    const since = now.getTime() - 24 * 60 * 60 * 1000;
    const lines: string[] = [];
    for (const assistant of this.runtime.store.assistants()) {
      let proactive = false;
      for (const line of this.runtime.store.routerLog(assistant.id).tail(ROUTER_TAIL_BYTES)) {
        let entry: { type?: string; customType?: string; details?: { proactive?: boolean }; timestamp?: string; message?: { role?: string; content?: unknown; stopReason?: string } };
        try {
          entry = JSON.parse(line) as typeof entry;
        } catch {
          continue;
        }
        if (entry.type === "custom_message" && entry.customType === "hob.event") {
          proactive = entry.details?.proactive === true;
          continue;
        }
        if (entry.type !== "message") continue;
        const message = entry.message;
        if (message?.role === "user") {
          proactive = false;
          continue;
        }
        if (!proactive || message?.role !== "assistant" || message.stopReason === "error") continue;
        const at = Date.parse(String(entry.timestamp ?? ""));
        if (!Number.isFinite(at) || at < since) continue;
        const text = assistantMessageText(message.content).replace(/\s+/g, " ").trim();
        if (!text || text === "NO_REPLY") continue;
        lines.push(`- [${nowText(this.timezone, new Date(at))}] ${assistant.name}：${text}`);
      }
    }
    return lines.length ? lines : ["（最近 24 小时没有主动联系说过话）"];
  }

  private watchPostedAt(source: { kind: FeedWatchKind; target: string }): number {
    return this.records().reduce((last, record) => {
      const previous = this.recordSource(record);
      return previous?.kind === source.kind && sameWatchTarget(source.kind, previous.target, source.target)
        ? Math.max(last, Date.parse(record.at) || 0) : last;
    }, 0);
  }

  private sourceBlocked(source: { kind: FeedWatchKind; target: string; url?: string }, now: Date): string | undefined {
    const last = this.watchPostedAt(source);
    if (last && now.getTime() - last < WATCH_POST_INTERVAL_MS) return "同一关注项 7 天内已发过，候选会保留并合并，到期再判断。";
    const today = localDate(this.timezone, now);
    if ((source.kind === "github" || githubTarget(source.url)) && this.records().filter((record) => !("kind" in record && record.kind === "done") && (this.recordSource(record)?.kind === "github" || githubTarget(record.link?.url)) && localDate(this.timezone, new Date(record.at)) === today).length >= GITHUB_DAILY_POSTS) {
      return `所有助手今天合计已发 ${GITHUB_DAILY_POSTS} 条 GitHub 动态，候选留到后续判断。`;
    }
    return undefined;
  }

  /** 发一条：先挡发满、间隔、重复网址、网址打不开，再存下来。 */
  async addPost(assistantId: string, text: string, url?: string, now: Date = new Date(), options: { sameSession?: boolean; source?: FeedRecord["source"] } = {}): Promise<{ ok: true; post: FeedPost; remaining: number } | { ok: false; reason: string; blocked?: "interval" | "daily" | "source" }> {
    const body = text.trim();
    if (!body) return { ok: false, reason: "正文是空的。写两三句到五六句，说清是什么、为什么跟用户有关。" };
    const settings = this.settings();
    if (!settings.enabled) return { ok: false, reason: "用户关掉了动态，这一轮不要发。" };
    if (this.postedToday(now) >= settings.dailyLimit) return { ok: false, reason: `今天已经发满 ${settings.dailyLimit} 条，这一轮不要再发了。`, blocked: "daily" };
    // 上限按醒着的时段摊开：这个时段的份额用完了，留到后面再发，这一批不算判断过
    if (this.remainingToday(now) <= 0) return { ok: false, reason: "今天的条数按时段摊开，这个时段的份额已经用完。这一批留到下次判断，这一轮不要再发了。", blocked: "interval" };
    // 所有助手合计，两条动态之间至少隔 30 分钟；同一轮里接着发的第二条不算（一轮的条数另有上限）
    const latest = this.latestPostAt();
    if (!options.sameSession && latest && now.getTime() - latest < POST_INTERVAL_MS) {
      const next = new Date(latest + POST_INTERVAL_MS);
      return {
        ok: false,
        reason: `两条动态之间至少隔 30 分钟。上一条刚发过，${localClock(this.timezone, next)} 之后才能再发；这一批留到下次判断。`,
        blocked: "interval",
      };
    }
    const wanted = url?.trim();
    const repo = githubTarget(wanted);
    const pending = wanted ? this.candidates(now).find((candidate) => candidate.assistantId === assistantId && candidate.url && sameUrl(candidate.url, wanted)) : undefined;
    const matched = pending ?? this.watchItems(assistantId).find((item) => item.kind === "github" ? repo && sameWatchTarget(item.kind, item.target, repo) : wanted && sameUrl(item.target, wanted));
    const source = options.source ?? (matched ? { kind: matched.kind, target: matched.target } : repo ? { kind: "github" as const, target: repo } : undefined);
    if (source) {
      const paused = this.watchItems(assistantId).some((item) => item.paused && item.kind === source.kind && sameWatchTarget(item.kind, item.target, source.target));
      if (paused) return { ok: false, reason: "这个关注项已因用户反馈暂停，可在关注清单恢复。", blocked: "source" };
      const blocked = this.sourceBlocked({ ...source, url: wanted }, now);
      if (blocked) return { ok: false, reason: blocked, blocked: "source" };
    }
    if (wanted) {
      const since = now.getTime() - URL_DAYS * 24 * 60 * 60 * 1000;
      const used = this.records().find((record) => !("kind" in record && record.kind === "done") && record.link && sameUrl(record.link.url, wanted) && Date.parse(record.at) >= since);
      if (used) return { ok: false, reason: `这个网址 ${URL_DAYS} 天内发过（${used.at}），换一条新的，或者不发。` };
    }
    let link: FeedLink | undefined;
    if (wanted) {
      try {
        link = await fetchFeedLink(wanted);
      } catch (error) {
        return { ok: false, reason: `网址打不开：${error instanceof Error ? error.message : String(error)}。换一个能打开的页面，或者不发。` };
      }
    }
    // 抓链接期间别的工具调用可能已发布，落盘前重新检查来源上限。
    if (source) {
      const blocked = this.sourceBlocked({ ...source, url: wanted }, now);
      if (blocked) return { ok: false, reason: blocked, blocked: "source" };
    }
    const record: FeedRecord = {
      id: newId("f-", 6),
      assistantId,
      at: now.toISOString(),
      text: body,
      ...(link ? { link } : {}),
      ...(source ? { source } : {}),
    };
    this.db.append(POSTS, record);
    const post = this.posts().find((item) => item.id === record.id)!;
    void this.cover(record.id).catch(() => undefined);
    this.runtime.bus.emit({ type: "feed", unreadCount: this.unreadCount() });
    return { ok: true, post, remaining: this.remainingToday(now) };
  }

  /** 最近一条动态的时间（毫秒）；还没有发过是 0。 */
  private latestPostAt(): number {
    return this.records().reduce((last, record) => {
      if ("kind" in record && record.kind === "done") return last;
      const at = Date.parse(record.at);
      return Number.isFinite(at) && at > last ? at : last;
    }, 0);
  }

  /** 离上一条动态还不到 30 分钟：这一拍不开会话（开了也发不出去，白花 token），等下一拍。 */
  private tooSoon(now: Date): boolean {
    const latest = this.latestPostAt();
    return latest > 0 && now.getTime() - latest < POST_INTERVAL_MS;
  }

  /** post_feed 工具：链接块由代码取，模型只给正文和依据的那一页。 */
  postFeedTool(assistantId: string, options: { candidates?: FeedCandidate[]; onPosted?: (id: string) => void; maxPosts?: number; onBlocked?: (blocked: "interval" | "daily" | "round" | "source") => void } = {}): ToolDefinition<any, any> {
    let posted = 0;
    return {
      name: "post_feed",
      label: "发动态",
      description: "发一条动态。text 是正文，两三句到五六句，超过三四句按内容分成两三小段；url 是这条依据的网页，链接块的网站名、标题和图片由 Hob 从这个网页取。",
      parameters: Type.Object({
        text: Type.String({ description: "正文，两三句到五六句，超过三四句按内容分成两三小段" }),
        url: Type.Optional(Type.String({ description: "这条依据的网页地址" })),
        ...(options.candidates ? { candidateId: Type.String({ description: "这一批中依据的候选 id" }) } : { watchId: Type.Optional(Type.String({ description: "来自关注清单时填关注项 id；探索到的新来源不填" })) }),
      }),
      execute: async (_id: string, params: any) => {
        if (options.maxPosts !== undefined && posted >= options.maxPosts) {
          options.onBlocked?.("round");
          return { content: [{ type: "text" as const, text: `这一轮最多发 ${options.maxPosts} 条，这一条不发。` }], details: undefined, isError: true };
        }
        const candidate = options.candidates?.find((entry) => entry.id === params.candidateId);
        const watch = params.watchId ? this.watchItems(assistantId).find((entry) => entry.id === params.watchId) : undefined;
        if ((options.candidates && !candidate) || (params.watchId && !watch)) return { content: [{ type: "text" as const, text: "来源 id 不在当前清单中，请使用事实里列出的 id。" }], details: undefined, isError: true };
        const source = candidate ?? watch;
        const result = await this.addPost(assistantId, String(params.text ?? ""), typeof params.url === "string" ? params.url : candidate?.url, new Date(), { sameSession: posted > 0, ...(source ? { source: { kind: source.kind, target: source.target } } : {}) });
        if (!result.ok) {
          if (result.blocked) options.onBlocked?.(result.blocked);
          return { content: [{ type: "text" as const, text: result.reason }], details: undefined, isError: true };
        }
        posted += 1;
        if (candidate) options.onPosted?.(candidate.id);
        return { content: [{ type: "text" as const, text: `已发出，今天还能发 ${result.remaining} 条。` }], details: { id: result.post.id } };
      },
    };
  }

  /** set_watch 工具：整份替换关注清单；格式不对说清哪一项、怎么改。 */
  setWatchTool(assistantId: string): ToolDefinition<any, any> {
    return {
      name: "set_watch",
      label: "更新关注清单",
      description: "整份替换这个助手关注不同兴趣的长期来源清单。items 每项写 { kind, target, why }：kind 是 rss、page、search 或 github；rss 和 page 的 target 是 http(s) 地址，search 是搜索词，github 是用户在用的项目的 owner/repo；why 写为什么盯它，引用用户说过的话。一个助手最多 12 项，同一个目标只留一项。",
      parameters: Type.Object({
        items: Type.Array(Type.Object({
          kind: Type.Union([Type.Literal("rss"), Type.Literal("page"), Type.Literal("search"), Type.Literal("github")]),
          target: Type.String(),
          why: Type.String(),
        })),
        restore: Type.Optional(Type.Array(Type.String(), {
          description: "用户以前在正在关注页取消过关注的目标（填 target），默认不允许加回；只有当用户这次在对话里明确要求重新关注它时，才在这里列出这次要加回的目标。",
        })),
      }),
      execute: async (_id: string, params: any) => {
        const result = this.setWatch(assistantId, params.items, new Date(), { restore: params.restore });
        if (!result.ok) return { content: [{ type: "text" as const, text: result.reason }], details: undefined, isError: true };
        const lines = [`已保存 ${result.items.length} 项：`];
        if (!result.items.length) lines.push("（清单现在是空的）");
        for (const item of result.items) lines.push(`- [${item.kind}] ${item.target}：${item.why}`);
        return { content: [{ type: "text" as const, text: lines.join("\n") }], details: { items: result.items } };
      },
    };
  }

  /** 一个助手的动态这一轮：独立后台会话，用它的任务模型；不进对话、不进任务列表。关掉时根本不跑这一轮。 */
  async runRound(assistant: Assistant, now: Date = new Date()): Promise<void> {
    if (!this.settings().enabled) return;
    if (this.remainingToday(now) <= 0) return;
    const tools = searchTools(this.runtime.home, () => this.runtime.settings.settings.search, () => this.runtime.settings.settings.providers, () => this.runtime.settings.settings.general).map((tool) => {
      if (tool.name !== "web_search") return tool;
      return { ...tool, execute: async (...args: Parameters<typeof tool.execute>) => {
        const at = new Date();
        if (this.searchesToday(at) >= this.searchBudget()) return { content: [{ type: "text" as const, text: "今天的搜索预算已用完，已有网页仍可读取。" }], details: undefined, isError: true };
        this.countSearch(at);
        return tool.execute(...args);
      } };
    });
    // 没有联网搜索就没法去外面找新东西：这一轮不跑，也不占今天的次数
    if (!tools.length) {
      console.error(`动态这一轮跳过：「${assistant.name}」没有可用的联网搜索。`);
      return;
    }
    // 进程刚起来、还没人打开过模型设置时注册表是空的：先把现在可用的模型拉一遍
    try {
      await this.runtime.models.get();
    } catch (error) {
      console.error(`动态这一轮读不到模型列表（${assistant.id}）：`, error);
      return;
    }
    const settings = this.runtime.settings.settings.models;
    const effective = assistantForPlace(this.runtime.store, assistant, undefined, this.runtime.models, settings);
    const picked = backgroundModelPick("feed", settings, this.runtime.models, { assistant: effective });
    if (!picked) {
      console.error(`动态这一轮没有可用模型（${assistant.id}）。`);
      return;
    }
    const dir = assistantFeedDir(this.runtime.home, assistant.id);
    mkdirSync(dir, { recursive: true });
    const stamp = now.toISOString().replace(/[:.]/g, "-");
    try {
      const memory = await this.loadMemoryText();
      const opened = await this.runtime.pi.open({
        log: new SessionLog(this.runtime.home, `assistants/${assistant.id}/feed/${stamp}.jsonl`),
        cwd: dir,
        model: picked.ref,
        thinking: picked.thinking,
        memory: "off",
        prune: { enabled: false },
        ...compactionSummaryOptions(this.runtime),
        systemPrompt: () => this.systemPrompt(assistant, memory),
        tools: [...tools.map((tool) => tool.name), "post_feed", "set_watch"],
        customTools: [...tools, this.postFeedTool(assistant.id, { maxPosts: DAILY_ROUND_POSTS }), this.setWatchTool(assistant.id)],
      });
      try {
        await opened.session.prompt(this.factsText(assistant, now));
      } finally {
        opened.session.dispose();
      }
    } catch (error) {
      console.error(`动态这一轮失败（${assistant.id}）：`, error);
    }
  }
}
