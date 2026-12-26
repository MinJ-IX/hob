// 关注清单的纯函数：目标格式、RSS / Atom 解析、指纹和正文变化。
// 巡查和存储的调度在 feed.ts，这里不读文件、不碰网络。
import { createHash } from "node:crypto";
import { timed } from "./bounds.ts";
import type { FeedWatchItem, FeedWatchKind } from "../../shared/types.ts";

/** 一个助手最多盯这么多项；再多就查不过来，也说明清单没有取舍。 */
export const WATCH_MAX_ITEMS = 12;
/** 每项最多记这么多指纹：更早的不再参与去重。 */
export const WATCH_MAX_SEEN = 200;
/** 新东西超过这么多天还没判断就丢掉。 */
export const CANDIDATE_DAYS = 3;
/** 保留最新说明和其它标题，避免整份 changelog 挤占判断上下文。 */
export const CANDIDATE_SUMMARY_CHARS = 4_000;
export const WATCH_POST_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
export const GITHUB_DAILY_POSTS = 2;

export const WATCH_KINDS: FeedWatchKind[] = ["github", "rss", "page", "search"];

/** 巡查用的完整状态：设置页不显示指纹、正文快照和骨架记录。 */
export interface WatchItemState extends FeedWatchItem {
  /** 见过的指纹，新的在后，最多 WATCH_MAX_SEEN 个 */
  seen: string[];
  /** page 上次的正文（规范化后），下一次变了用它算变化的那一段 */
  snapshot?: string;
  /** page 上一次巡查里「只有数字变了」的行的骨架，最多 WATCH_MAX_SEEN 条 */
  volatileSkeletons?: string[];
  /** 上次查失败的时间：失败了也等到下一个间隔再查，一直打不开的地址不会每一拍都去撞 */
  failedAt?: string;
  /** 旧版存在关注项上的恢复基线；读取时迁到按来源保存的 watch.resumed。 */
  resumedLessIds?: string[];
}

/** 一条待判断的新东西；存在 HOB_HOME/feed/candidates.jsonl。 */
export interface FeedCandidate {
  id: string;
  assistantId: string;
  itemId: string;
  kind: FeedWatchKind;
  target: string;
  why: string;
  title: string;
  url?: string;
  /** 这条内容自己的日期（RSS / Atom 里的） */
  date?: string;
  summary?: string;
  foundAt: string;
  count?: number;
  firstTitle?: string;
  lastTitle?: string;
  /** 聚合前的最新摘要与完整标题，重建摘要时不使用已拼接的 summary。 */
  rawSummary?: string;
  otherTitles?: string[];
  /** 聚合覆盖的最早和最新时间；foundAt 仍保留最初入队时间。 */
  firstAt?: number;
  lastAt?: number;
}

/** 按实际发布时间合成更新；日期缺失或无效时按发现时间，相同时间保持输入顺序。 */
export function mergeCandidates(entries: FeedCandidate[], weekly = false): FeedCandidate {
  const time = (entry: FeedCandidate): number => {
    const published = Date.parse(entry.date ?? "");
    return entry.lastAt ?? (Number.isFinite(published) ? published : Date.parse(entry.foundAt));
  };
  const sorted = [...entries].sort((a, b) => time(b) - time(a));
  const latest = sorted[0]!;
  const oldest = sorted.reduce((oldest, entry) => (entry.firstAt ?? time(entry)) < (oldest.firstAt ?? time(oldest)) ? entry : oldest, sorted.at(-1)!);
  const count = entries.reduce((n, entry) => n + (entry.count ?? 1), 0);
  const firstTitle = oldest.firstTitle ?? oldest.title;
  const lastTitle = latest.lastTitle ?? latest.title;
  const title = count === 1 ? lastTitle
    : `${weekly ? "这周" : ""}新增 ${count} 个${latest.kind === "github" ? "版本" : "更新"}：最早 ${firstTitle}，最新 ${lastTitle}`;
  const marker = "\n其余更新：\n";
  // 兼容旧版聚合记录：它们尚未单独保存原始摘要和标题。
  const legacyParts = (entry: FeedCandidate): string[] => (entry.count ?? 1) > 1 ? (entry.summary ?? "").split(marker) : [entry.summary ?? ""];
  const rawSummary = (latest.rawSummary ?? legacyParts(latest)[0]!).slice(0, CANDIDATE_SUMMARY_CHARS);
  const titles = sorted.flatMap((entry, index) => [
    ...(index ? [entry.lastTitle ?? entry.title] : []),
    ...(entry.otherTitles ?? legacyParts(entry).slice(1).flatMap((part) => part.split("\n"))),
  ]);
  const otherTitles: string[] = [];
  let titleChars = 0;
  for (const title of titles) {
    const length = title.length + (otherTitles.length ? 1 : 0);
    if (titleChars + length > 1_500) break;
    otherTitles.push(title);
    titleChars += length;
  }
  const suffix = otherTitles.length ? `${marker}${otherTitles.join("\n")}` : "";
  const summary = `${rawSummary.slice(0, CANDIDATE_SUMMARY_CHARS - suffix.length)}${suffix}`;
  return { ...latest, title, summary, rawSummary, otherTitles, count, firstTitle, lastTitle, firstAt: oldest.firstAt ?? time(oldest), lastAt: time(latest), foundAt: entries.reduce((at, entry) => entry.foundAt < at ? entry.foundAt : at, latest.foundAt) };
}

/** 每个关注项先取一条，再取第二条；保持项内与首次出现的先后顺序。 */
export function roundRobinCandidates(entries: FeedCandidate[], limit: number): FeedCandidate[] {
  const groups = new Map<string, FeedCandidate[]>();
  for (const entry of entries) {
    const key = `${entry.assistantId}\0${entry.itemId}`;
    const group = groups.get(key) ?? [];
    group.push(entry);
    groups.set(key, group);
  }
  const result: FeedCandidate[] = [];
  for (let round = 0; result.length < limit; round++) {
    const next = [...groups.values()].flatMap((group) => group[round] ? [group[round]!] : []);
    if (!next.length) break;
    result.push(...next.slice(0, limit - result.length));
  }
  return result;
}

/** 从链接识别 GitHub 项目，也用于旧动态和每日探索的来源上限。 */
export function githubTarget(raw?: string): string | undefined {
  try {
    const url = new URL(raw ?? "");
    if (url.hostname.toLowerCase() !== "github.com") return undefined;
    const parts = url.pathname.split("/").filter(Boolean);
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}`.toLowerCase() : undefined;
  } catch { return undefined; }
}

export function isWatchKind(value: string): value is FeedWatchKind {
  return (WATCH_KINDS as string[]).includes(value);
}

/**
 * 不花服务商额度的几类隔多久查一次：GitHub、RSS 和网页都是直接请求对方的网站。
 * 搜索词另算：按每天的搜索预算摊开轮流查（见 FeedService.searchAllowance）。
 */
export function watchIntervalMs(kind: Exclude<FeedWatchKind, "search">): number {
  return kind === "page" ? 2 * 60 * 60 * 1000 : 30 * 60 * 1000;
}

/** GitHub 的 releases.atom 地址；仓库名已经校验过是 owner/repo。 */
export function releaseFeedUrl(target: string): string {
  return `https://github.com/${target.replace(/^\/+|\/+$/g, "")}/releases.atom`;
}

/** 目标格式不对时返回给模型看的原因；对就返回 undefined。 */
export function watchTargetError(kind: FeedWatchKind, target: string): string | undefined {
  const value = target.trim();
  if (!value) return "这项目标是空的。";
  if (kind === "github") {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)) return `「${value}」不是 owner/repo 的形式。`;
    return undefined;
  }
  if (kind === "rss" || kind === "page") {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return `「${value}」不是完整的 http 或 https 地址。`;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return "地址要是 http 或 https。";
    if (!url.hostname) return `「${value}」缺少域名。`;
    return undefined;
  }
  if (kind === "search") {
    if (value.length > 200) return "搜索词太长了，压到 200 个字以内。";
    return undefined;
  }
  return `kind 只能是 github、rss、page、search，不是「${kind}」。`;
}

/** 比较目标时忽略首尾空白、网址末尾的 /、# 后面和 GitHub 仓库名的大小写。 */
export function sameWatchTarget(kind: FeedWatchKind, a: string, b: string): boolean {
  const normalize = (value: string): string => {
    const trimmed = value.trim();
    if (kind === "github") return trimmed.replace(/^\/+|\/+$/g, "").toLowerCase();
    if (kind === "rss" || kind === "page") {
      try {
        const url = new URL(trimmed);
        url.hash = "";
        return url.toString().replace(/\/$/, "");
      } catch {
        return trimmed.replace(/\/$/, "");
      }
    }
    return trimmed;
  };
  return normalize(a) === normalize(b);
}

export function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

const DIGIT_PLACEHOLDER = "\0";

/** 一行的骨架：只把连续数字换成同一个占位符，不认任何格式。 */
export function lineSkeleton(line: string): string {
  return line.replace(/\d+/g, DIGIT_PLACEHOLDER);
}

interface PageLine {
  raw: string;
  skeleton: string;
}

function parsePageLines(text: string): PageLine[] {
  const lines: PageLine[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const raw = rawLine.replace(/[ \t]+/g, " ").trim();
    if (!raw) continue;
    lines.push({ raw, skeleton: lineSkeleton(raw) });
  }
  return lines;
}

/** 网页正文指纹：连续两拍只变数字的行用骨架代替原文，其余行保留原文并忽略空白。 */
export function pageFingerprint(text: string, jitterSkeletons?: ReadonlySet<string>): string {
  const normalized = parsePageLines(text)
    .map((line) => (jitterSkeletons?.has(line.skeleton) ? line.skeleton : line.raw))
    .join("")
    .replace(/\s+/g, "");
  return `page:${hashText(normalized)}`;
}

/** 搜索结果的网址规范化：小写主机名、去掉 # 和末尾 /。 */
export function normalizeSearchUrl(raw: string): string {
  try {
    const url = new URL(raw.trim());
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return raw.trim().replace(/\/$/, "");
  }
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

function cleanXmlText(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let value = raw.trim();
  const cdata = /^<!\[CDATA\[([\s\S]*)\]\]>$/.exec(value);
  if (cdata) value = cdata[1]!;
  value = value.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  value = decodeEntities(value).replace(/\s+/g, " ").trim();
  return value || undefined;
}

function blocks(xml: string, name: string): string[] {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, "gi");
  return [...xml.matchAll(pattern)].map((match) => match[1] ?? "");
}

/** 标签里的内容：先认 CDATA，也认带命名空间的标签（content:encoded）。 */
function tagText(xml: string, name: string): string | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, "i");
  return cleanXmlText(pattern.exec(xml)?.[1]);
}

function atomLink(entry: string): string | undefined {
  const links = [...entry.matchAll(/<link\b([^>]*)\/?>/gi)];
  if (!links.length) return undefined;
  const parsed = links.map((match) => {
    const attrs = match[1] ?? "";
    const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1];
    const rel = /\brel\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1];
    return { href, rel };
  });
  return (parsed.find((link) => link.href && (!link.rel || link.rel === "alternate")) ?? parsed.find((link) => link.href))?.href;
}

function absoluteLink(link: string | undefined, base?: string): string | undefined {
  if (!link) return undefined;
  try {
    return new URL(link, base).toString();
  } catch {
    return link;
  }
}

export interface FeedEntry {
  title: string;
  link?: string;
  date?: string;
  summary?: string;
  /** guid、id 或链接；都没有时退回标题 */
  fingerprint: string;
}

/** RSS 2.0 和 Atom 够用的解析：标题、链接、日期、摘要，指纹优先 guid / id / 链接。 */
export const parseFeed = (xml: string, baseUrl?: string): FeedEntry[] => timed(1000, () => readFeed(xml, baseUrl));

function readFeed(xml: string, baseUrl?: string): FeedEntry[] {
  const entries: FeedEntry[] = [];
  for (const item of blocks(xml, "item")) {
    const title = tagText(item, "title");
    const link = absoluteLink(tagText(item, "link"), baseUrl);
    const summary = tagText(item, "description") ?? tagText(item, "summary") ?? tagText(item, "content:encoded");
    const date = tagText(item, "pubDate") ?? tagText(item, "published") ?? tagText(item, "updated") ?? tagText(item, "dc:date");
    const guid = tagText(item, "guid") ?? tagText(item, "id");
    const fingerprint = guid ?? link ?? title ?? date;
    if (!fingerprint) continue;
    entries.push({ title: title ?? fingerprint, ...(link ? { link } : {}), ...(date ? { date } : {}), ...(summary ? { summary } : {}), fingerprint });
  }
  if (entries.length) return entries;
  for (const item of blocks(xml, "entry")) {
    const title = tagText(item, "title");
    const link = absoluteLink(atomLink(item), baseUrl);
    const summary = tagText(item, "summary") ?? tagText(item, "content");
    const date = tagText(item, "published") ?? tagText(item, "updated");
    const id = tagText(item, "id");
    const fingerprint = id ?? link ?? title ?? date;
    if (!fingerprint) continue;
    entries.push({ title: title ?? fingerprint, ...(link ? { link } : {}), ...(date ? { date } : {}), ...(summary ? { summary } : {}), fingerprint });
  }
  if (entries.length) return entries;
  if (/<(rss|feed|rdf:RDF)\b/i.test(xml)) return [];
  throw new Error("这一页不是 RSS 或 Atom。");
}

/**
 * 短正文阈值：新正文不超过这个字数且变化分散（多处有改动）时，直接交出整段新正文并标出新增行，
 * 让判断模型看到完整上下文；超过这个长度的页面只交出变化行及少量上下文。
 */
const SHORT_PAGE_CHARS = 2_500;
/** 网页变化摘要的默认字数上限：足够容纳短正文全文或长页面的关键新增内容，避免把整页噪音塞给模型。 */
const DEFAULT_EXCERPT_MAX = 4_000;
/** 新增行前后各带这么多行不变内容作为上下文。 */
const EXCERPT_CONTEXT_LINES = 1;
/** LCS 动态规划矩阵上限：超出后退回按行频次集合比对，避免极端大页阻塞主线程。 */
const DIFF_MATRIX_LIMIT = 400_000;

type DiffOp = { kind: "equal" | "add" | "delete"; line: string };

function lcsMatchIndices<T>(
  prev: readonly T[],
  next: readonly T[],
  eq: (a: T, b: T) => boolean,
): [number, number][] {
  const m = prev.length;
  const n = next.length;
  if (m === 0 || n === 0) return [];
  const cols = n + 1;
  const dp = new Int32Array((m + 1) * cols);
  for (let i = m - 1; i >= 0; i -= 1) {
    const a = prev[i]!;
    for (let j = n - 1; j >= 0; j -= 1) {
      if (eq(a, next[j]!)) dp[i * cols + j] = dp[(i + 1) * cols + j + 1]! + 1;
      else dp[i * cols + j] = Math.max(dp[(i + 1) * cols + j]!, dp[i * cols + j + 1]!);
    }
  }
  const matches: [number, number][] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (eq(prev[i]!, next[j]!)) {
      matches.push([i, j]);
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return matches;
}

function diffLines(
  prev: PageLine[],
  next: PageLine[],
  previousVolatile: ReadonlySet<string>,
): { ops: DiffOp[]; volatileSkeletons: string[]; jitterSkeletons: Set<string> } {
  let prefix = 0;
  while (prefix < prev.length && prefix < next.length && prev[prefix]!.raw === next[prefix]!.raw) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < prev.length - prefix &&
    suffix < next.length - prefix &&
    prev[prev.length - 1 - suffix]!.raw === next[next.length - 1 - suffix]!.raw
  ) {
    suffix += 1;
  }

  const ops: DiffOp[] = [];
  const volatileSet = new Set<string>();
  const jitterSet = new Set<string>();
  for (let i = 0; i < prefix; i += 1) ops.push({ kind: "equal", line: next[i]!.raw });

  const emitSkeletonPair = (p: PageLine, n: PageLine): void => {
    if (p.raw === n.raw) {
      ops.push({ kind: "equal", line: n.raw });
      return;
    }
    volatileSet.add(n.skeleton);
    if (previousVolatile.has(n.skeleton)) {
      jitterSet.add(n.skeleton);
      ops.push({ kind: "equal", line: n.raw });
    } else {
      ops.push({ kind: "delete", line: p.raw });
      ops.push({ kind: "add", line: n.raw });
    }
  };

  const prevMid = prev.slice(prefix, prev.length - suffix);
  const nextMid = next.slice(prefix, next.length - suffix);
  if (prevMid.length === 0) {
    for (const entry of nextMid) ops.push({ kind: "add", line: entry.raw });
  } else if (nextMid.length === 0) {
    for (const entry of prevMid) ops.push({ kind: "delete", line: entry.raw });
  } else if (prevMid.length * nextMid.length <= DIFF_MATRIX_LIMIT) {
    // 第一轮按原文完全匹配，第二轮在未对齐片段内按行骨架对齐，避免相同骨架的邻近行错配
    const rawMatches = lcsMatchIndices(prevMid, nextMid, (a, b) => a.raw === b.raw);
    const anchors: [number, number][] = [...rawMatches, [prevMid.length, nextMid.length]];
    let prevCursor = 0;
    let nextCursor = 0;
    for (const [prevIdx, nextIdx] of anchors) {
      const prevGap = prevMid.slice(prevCursor, prevIdx);
      const nextGap = nextMid.slice(nextCursor, nextIdx);
      if (prevGap.length === 0) {
        for (const entry of nextGap) ops.push({ kind: "add", line: entry.raw });
      } else if (nextGap.length === 0) {
        for (const entry of prevGap) ops.push({ kind: "delete", line: entry.raw });
      } else {
        const skelMatches = lcsMatchIndices(prevGap, nextGap, (a, b) => a.skeleton === b.skeleton);
        let pCursor = 0;
        let nCursor = 0;
        for (const [pi, nj] of skelMatches) {
          for (let k = pCursor; k < pi; k += 1) ops.push({ kind: "delete", line: prevGap[k]!.raw });
          for (let k = nCursor; k < nj; k += 1) ops.push({ kind: "add", line: nextGap[k]!.raw });
          emitSkeletonPair(prevGap[pi]!, nextGap[nj]!);
          pCursor = pi + 1;
          nCursor = nj + 1;
        }
        for (let k = pCursor; k < prevGap.length; k += 1) ops.push({ kind: "delete", line: prevGap[k]!.raw });
        for (let k = nCursor; k < nextGap.length; k += 1) ops.push({ kind: "add", line: nextGap[k]!.raw });
      }
      if (prevIdx < prevMid.length) {
        ops.push({ kind: "equal", line: nextMid[nextIdx]!.raw });
      }
      prevCursor = prevIdx + 1;
      nextCursor = nextIdx + 1;
    }
  } else {
    // 极端大页退回频次比对：先对齐原文相同的行，再对剩余行按骨架配对
    const nextRawCounts = new Map<string, number>();
    for (const entry of nextMid) nextRawCounts.set(entry.raw, (nextRawCounts.get(entry.raw) ?? 0) + 1);
    const prevRawMatched = new Array<boolean>(prevMid.length).fill(false);
    const prevRestCounts = new Map<string, number>();
    for (let i = 0; i < prevMid.length; i += 1) {
      const entry = prevMid[i]!;
      const rem = nextRawCounts.get(entry.raw) ?? 0;
      if (rem > 0) {
        nextRawCounts.set(entry.raw, rem - 1);
        prevRawMatched[i] = true;
      } else {
        prevRestCounts.set(entry.skeleton, (prevRestCounts.get(entry.skeleton) ?? 0) + 1);
      }
    }

    const prevRawCounts = new Map<string, number>();
    for (const entry of prevMid) prevRawCounts.set(entry.raw, (prevRawCounts.get(entry.raw) ?? 0) + 1);
    const nextRawMatched = new Array<boolean>(nextMid.length).fill(false);
    const nextRestCounts = new Map<string, number>();
    for (let j = 0; j < nextMid.length; j += 1) {
      const entry = nextMid[j]!;
      const rem = prevRawCounts.get(entry.raw) ?? 0;
      if (rem > 0) {
        prevRawCounts.set(entry.raw, rem - 1);
        nextRawMatched[j] = true;
      } else {
        nextRestCounts.set(entry.skeleton, (nextRestCounts.get(entry.skeleton) ?? 0) + 1);
      }
    }

    for (let i = 0; i < prevMid.length; i += 1) {
      if (prevRawMatched[i]) continue;
      const entry = prevMid[i]!;
      const paired = nextRestCounts.get(entry.skeleton) ?? 0;
      if (paired > 0) {
        nextRestCounts.set(entry.skeleton, paired - 1);
        volatileSet.add(entry.skeleton);
        if (previousVolatile.has(entry.skeleton)) {
          jitterSet.add(entry.skeleton);
          continue;
        }
      }
      ops.push({ kind: "delete", line: entry.raw });
    }
    for (let j = 0; j < nextMid.length; j += 1) {
      const entry = nextMid[j]!;
      if (nextRawMatched[j]) {
        ops.push({ kind: "equal", line: entry.raw });
        continue;
      }
      const paired = prevRestCounts.get(entry.skeleton) ?? 0;
      if (paired > 0) {
        prevRestCounts.set(entry.skeleton, paired - 1);
        volatileSet.add(entry.skeleton);
        if (previousVolatile.has(entry.skeleton)) {
          jitterSet.add(entry.skeleton);
          ops.push({ kind: "equal", line: entry.raw });
          continue;
        }
      }
      ops.push({ kind: "add", line: entry.raw });
    }
  }

  for (let i = next.length - suffix; i < next.length; i += 1) {
    ops.push({ kind: "equal", line: next[i]!.raw });
  }
  return {
    ops,
    volatileSkeletons: [...volatileSet].slice(0, WATCH_MAX_SEEN),
    jitterSkeletons: jitterSet,
  };
}

function countChangeHunks(ops: DiffOp[]): number {
  let hunks = 0;
  let equalRun = Infinity;
  for (const op of ops) {
    if (op.kind === "equal") {
      equalRun += 1;
    } else {
      if (equalRun > EXCERPT_CONTEXT_LINES * 2) hunks += 1;
      equalRun = 0;
    }
  }
  return hunks;
}

interface AddHunk {
  start: number;
  end: number;
  ctxBefore: number;
  ctxAfter: number;
}

function buildAddHunks(nextOps: { kind: "equal" | "add"; line: string }[]): AddHunk[] {
  const raw: { start: number; end: number }[] = [];
  let i = 0;
  while (i < nextOps.length) {
    if (nextOps[i]!.kind !== "add") {
      i += 1;
      continue;
    }
    const start = i;
    while (i < nextOps.length && nextOps[i]!.kind === "add") i += 1;
    raw.push({ start, end: i - 1 });
  }
  const merged: AddHunk[] = [];
  for (const h of raw) {
    const prev = merged[merged.length - 1];
    if (prev && h.start - EXCERPT_CONTEXT_LINES <= prev.end + EXCERPT_CONTEXT_LINES + 1) {
      prev.end = h.end;
    } else {
      merged.push({ start: h.start, end: h.end, ctxBefore: 0, ctxAfter: 0 });
    }
  }
  return merged;
}

function renderAddHunks(
  nextOps: { kind: "equal" | "add"; line: string }[],
  hunks: AddHunk[],
  withContext: boolean,
): string {
  const hasContext = withContext && hunks.some((h) => h.ctxBefore > 0 || h.ctxAfter > 0);
  const header = hasContext ? "新增内容（含上下文）：\n" : "新增内容：\n";
  const blocks = hunks.map((h) => {
    const lines: string[] = [];
    const from = withContext ? Math.max(0, h.start - h.ctxBefore) : h.start;
    const to = withContext ? Math.min(nextOps.length - 1, h.end + h.ctxAfter) : h.end;
    for (let idx = from; idx <= to; idx += 1) {
      const op = nextOps[idx]!;
      lines.push(op.kind === "add" ? `+ ${op.line}` : `  ${op.line}`);
    }
    return lines.join("\n");
  });
  return header + blocks.join("\n...\n");
}

function trimToMax(text: string, max: number): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  const cut = text.lastIndexOf("\n", max);
  if (cut >= Math.floor(max * 0.7)) return text.slice(0, cut);
  return text.slice(0, max);
}

function appendDeletedWithinBudget(base: string, deletedLines: string[], max: number): string {
  if (!deletedLines.length) return base;
  const prefix = base ? `${base}\n\n删除的行：` : "删除的行：";
  if (prefix.length >= max) return base || trimToMax(prefix, max);
  const kept: string[] = [prefix];
  let len = prefix.length;
  for (const line of deletedLines) {
    const item = `\n- ${line}`;
    if (len + item.length > max) {
      if (kept.length === 1) {
        // 至少保留第一条被删行的前缀，避免只留下空标题
        const room = max - len - 3;
        if (room > 0) return `${prefix}\n- ${line.slice(0, room)}`;
        return base;
      }
      break;
    }
    kept.push(item);
    len += item.length;
  }
  return kept.join("");
}

export interface PageDiffResult {
  /** 变化摘要；没有实质变化时为空字符串 */
  excerpt: string;
  /** 本次巡查中「只有数字变了」的行的骨架（去重，最多 WATCH_MAX_SEEN 条） */
  volatileSkeletons: string[];
  /** 其中上一次也在变的骨架（连着两次在跳，本次不算变化） */
  jitterSkeletons: Set<string>;
}

function formatDiffExcerpt(ops: DiffOp[], nextLength: number, max: number): string {
  if (max <= 0) return "";
  const addedCount = ops.filter((op) => op.kind === "add").length;
  const deletedLines = ops.filter((op) => op.kind === "delete").map((op) => op.line);
  if (addedCount === 0 && deletedLines.length === 0) return "";

  // 短正文且变化分散时：在放得下 max 的前提下直接交出整段新正文并标出新增行
  if (nextLength <= Math.min(SHORT_PAGE_CHARS, max) && countChangeHunks(ops) >= 2 && addedCount > 0) {
    const body = ops
      .filter((op) => op.kind !== "delete")
      .map((op) => (op.kind === "add" ? `[新增] ${op.line}` : op.line))
      .join("\n");
    const parts = [`以下为更新后的页面正文（标 [新增] 的行为本次新增）：\n${body}`];
    if (deletedLines.length) parts.push(`删除的行：\n${deletedLines.map((line) => `- ${line}`).join("\n")}`);
    const full = parts.join("\n\n");
    if (full.length <= max) return full;
  }

  // 仅删除、无新增
  if (addedCount === 0) {
    return appendDeletedWithinBudget("", deletedLines, max);
  }

  // 含新增行：按「新增行 -> 上下文 -> 删除的行」的优先级组装
  const nextOps = ops.filter((op): op is { kind: "equal" | "add"; line: string } => op.kind !== "delete");
  const hunks = buildAddHunks(nextOps);
  const addedOnly = renderAddHunks(nextOps, hunks, false);
  if (addedOnly.length >= max) return trimToMax(addedOnly, max);

  // 先尝试带满上下文与全部删除行
  const fullHunks = hunks.map((h) => ({
    ...h,
    ctxBefore: Math.min(EXCERPT_CONTEXT_LINES, h.start),
    ctxAfter: Math.min(EXCERPT_CONTEXT_LINES, nextOps.length - 1 - h.end),
  }));
  const fullAdded = renderAddHunks(nextOps, fullHunks, true);
  const fullAll = appendDeletedWithinBudget(fullAdded, deletedLines, Number.MAX_SAFE_INTEGER);
  if (fullAll.length <= max) return fullAll;

  // 超出 max：保住全部新增行后，尽量为删除行留出合理余量，再把其余空间分给上下文与删除行
  const rem = max - addedOnly.length;
  const fullDeletedLen = deletedLines.length
    ? `\n\n删除的行：\n${deletedLines.map((line) => `- ${line}`).join("\n")}`.length
    : 0;
  const reservedForDeleted = deletedLines.length ? Math.min(fullDeletedLen, Math.floor(rem / 2)) : 0;
  const contextLimit = max - reservedForDeleted;

  const chosen = hunks.map((h) => ({ ...h }));
  for (let i = 0; i < chosen.length; i += 1) {
    const h = chosen[i]!;
    const prevEnd = i > 0 ? chosen[i - 1]!.end + chosen[i - 1]!.ctxAfter : -1;
    const nextStart = i + 1 < chosen.length ? chosen[i + 1]!.start : nextOps.length;
    if (h.start - 1 > prevEnd) {
      const candidate = chosen.map((item, idx) => (idx === i ? { ...item, ctxBefore: EXCERPT_CONTEXT_LINES } : item));
      if (renderAddHunks(nextOps, candidate, true).length <= contextLimit) h.ctxBefore = EXCERPT_CONTEXT_LINES;
    }
    if (h.end + 1 < nextStart) {
      const candidate = chosen.map((item, idx) => (idx === i ? { ...item, ctxAfter: EXCERPT_CONTEXT_LINES } : item));
      if (renderAddHunks(nextOps, candidate, true).length <= contextLimit) h.ctxAfter = EXCERPT_CONTEXT_LINES;
    }
  }

  const bodyWithContext = renderAddHunks(nextOps, chosen, true);
  return appendDeletedWithinBudget(bodyWithContext, deletedLines, max);
}

/**
 * 按行比对新旧网页正文，同时找出「只有数字变了」的行骨架；
 * 骨架在上一次记录里（连着两次都在跳）的行不算变化，其余变化照常返回。
 */
export function diffPage(
  previous: string,
  next: string,
  options?: { max?: number; previousVolatile?: Iterable<string> },
): PageDiffResult {
  const max = options?.max ?? DEFAULT_EXCERPT_MAX;
  const previousVolatile = new Set(options?.previousVolatile ?? []);
  if (previous === next) {
    return { excerpt: "", volatileSkeletons: [], jitterSkeletons: new Set() };
  }
  const prevLines = parsePageLines(previous);
  const nextLines = parsePageLines(next);
  const { ops, volatileSkeletons, jitterSkeletons } = diffLines(prevLines, nextLines, previousVolatile);
  return {
    excerpt: formatDiffExcerpt(ops, next.length, max),
    volatileSkeletons,
    jitterSkeletons,
  };
}

/**
 * 按行比对新旧网页正文，返回变化摘要；没有实质变化时返回空字符串。
 * 传 previousVolatile 时，连着两次都在跳的数字行不算变化；总长度不超过 max，超出时优先保留新增内容。
 */
export function changedExcerpt(
  previous: string,
  next: string,
  max = DEFAULT_EXCERPT_MAX,
  previousVolatile?: Iterable<string>,
): string {
  return diffPage(previous, next, { max, previousVolatile }).excerpt;
}
