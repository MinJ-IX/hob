// 应用的访问数据：按天分桶，攒在内存里每分钟写一次（见 docs/architecture.md「应用」）。
// 只记次数和访客 id 的哈希，不记 IP 和 User-Agent。
import { createHash, randomBytes } from "node:crypto";
import type { AppDayStats, AppStats, AppStatsRange } from "../../shared/types.ts";
import { userDb } from "./db.ts";

/**
 * 访客 cookie：一个浏览器一个，随机值，一年有效。
 * 名字以 hob-app- 开头，所以和 hob-app-<应用 id> 一样在转发时两个方向剥掉（apps-serve 的 isHobCookie），应用看不到。
 */
export const VISITOR_COOKIE = "hob-app-vid";
export const VISITOR_TTL_SECONDS = 365 * 24 * 3600;
/** 留 30 天（含今天），更早的桶丢掉。 */
export const KEEP_DAYS = 30;
/** 每天最多记这么多个访客 id；满了只加访问次数，不加人数。 */
export const VISITOR_CAP = 5000;
/** 攒一分钟存一次。 */
const FLUSH_MS = 60_000;
/** 访客 id 的哈希留多少位：一天最多 5000 个，64 位足够不撞。 */
const HASH_CHARS = 16;

interface Bucket {
  visits: number;
  requests: number;
  errors: number;
  restarts: number;
  visitors: Set<string>;
  lastVisitAt?: string;
}

interface Entry {
  assistantId: string;
  days: Map<string, Bucket>;
  dirty: boolean;
}

/** 统计按应用 id 和它属于哪个助手找；AppRecord 直接能用。 */
export interface AppStatsTarget {
  id: string;
  assistantId: string;
}

/** 一次请求带来的变化：page 是打开页面，visitor 是访客 id（页面请求才有），status 是应用回的（或连不上时 Hob 回的）。 */
export interface AppStatsHit {
  page: boolean;
  visitor?: string;
  status: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** 设置时区下的日期 YYYY-MM-DD；时区名不认识时按本机时区算。 */
export function dayKey(timezone: string, at: Date = new Date()): string {
  let formatter = formatters.get(timezone);
  if (!formatter) {
    const options: Intl.DateTimeFormatOptions = { year: "numeric", month: "2-digit", day: "2-digit" };
    try { formatter = new Intl.DateTimeFormat("sv-SE", { ...options, timeZone: timezone }); }
    catch { formatter = new Intl.DateTimeFormat("sv-SE", options); }
    formatters.set(timezone, formatter);
  }
  return formatter.format(at);
}

/** 从某一天往前数 days 天（按日历走，和时区偏移无关）。 */
export function shiftDay(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** 新的访客 id：32 位十六进制，够随机。 */
export function newVisitorId(): string {
  return randomBytes(16).toString("hex");
}

function hashVisitor(appId: string, visitor: string): string {
  return createHash("sha256").update(`${appId}:${visitor}`).digest("hex").slice(0, HASH_CHARS);
}

const statsPath = (appId: string, assistantId: string): string => `assistants/${assistantId}/app-stats/${appId}.json`;

function emptyBucket(): Bucket {
  return { visits: 0, requests: 0, errors: 0, restarts: 0, visitors: new Set() };
}

/**
 * 每个应用的按天访问数据。存的是 AppDayStats[]，读的时候丢掉 30 天以前的桶；
 * 由 flush 存（每分钟一次，Hob 正常退出时再一次），删除应用时一起删。
 */
export class AppStatsStore {
  private readonly entries = new Map<string, Entry>();
  private readonly timer: NodeJS.Timeout;

  constructor(
    private readonly home: string,
    private readonly timezone: () => string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.timer = setInterval(() => this.flush(), FLUSH_MS);
    this.timer.unref();
  }

  /** 一个转给应用的请求：请求数、出错数（5xx 或连不上），页面请求再加访问次数和访客。 */
  hit(app: AppStatsTarget, hit: AppStatsHit): void {
    const entry = this.entry(app);
    const bucket = this.bucketOf(entry);
    bucket.requests++;
    if (hit.status >= 500) bucket.errors++;
    // 页面真的开出来了才算一次访问：登录跳转、404、503 都不算
    if (hit.page && hit.status >= 200 && hit.status < 300) {
      bucket.visits++;
      bucket.lastVisitAt = this.now().toISOString();
      if (hit.visitor) this.addVisitor(bucket, app.id, hit.visitor);
    }
    entry.dirty = true;
  }

  /** 应用重启了一次（进程退出后 Hob 又拉起来）。 */
  restart(app: AppStatsTarget): void {
    const entry = this.entry(app);
    this.bucketOf(entry).restarts++;
    entry.dirty = true;
  }

  /** 今天打开了几次页面；没有访问过是 0。 */
  visitsToday(app: AppStatsTarget): number {
    return this.entry(app).days.get(this.today())?.visits ?? 0;
  }

  /** 留着的这些天一共重启过几次。 */
  restartsOf(app: AppStatsTarget): number {
    let total = 0;
    for (const bucket of this.entry(app).days.values()) total += bucket.restarts;
    return total;
  }

  /** 接口要的东西：今天、7 天、30 天的合计，最近一次访问，最近 14 天每天的次数，7 天重启次数。 */
  view(app: AppStatsTarget): AppStats {
    const entry = this.entry(app);
    const today = this.today();
    const week = shiftDay(today, -(7 - 1));
    const month = shiftDay(today, -(KEEP_DAYS - 1));
    let lastVisitAt: string | undefined;
    for (const bucket of entry.days.values()) {
      if (bucket.lastVisitAt && (!lastVisitAt || bucket.lastVisitAt > lastVisitAt)) lastVisitAt = bucket.lastVisitAt;
    }
    const days = Array.from({ length: 14 }, (_, index) => {
      const date = shiftDay(today, index - 13);
      return { date, visits: entry.days.get(date)?.visits ?? 0 };
    });
    return {
      today: this.range(entry, today),
      week: this.range(entry, week),
      month: this.range(entry, month),
      ...(lastVisitAt ? { lastVisitAt } : {}),
      days,
      restartsWeek: this.sum(entry, week, (bucket) => bucket.restarts),
    };
  }

  /** 把攒着的存下来。 */
  flush(): void {
    for (const [id, entry] of this.entries) {
      if (!entry.dirty) continue;
      this.prune(entry);
      userDb(this.home).write(statsPath(id, entry.assistantId), this.serialize(entry));
      entry.dirty = false;
    }
  }

  /** Hob 关机：不再定时写，最后写一次。 */
  close(): void {
    clearInterval(this.timer);
    this.flush();
  }

  /** 删除应用：内存里的和存下来的一起删。 */
  remove(app: AppStatsTarget): void {
    this.entries.delete(app.id);
    userDb(this.home).remove(statsPath(app.id, app.assistantId));
  }

  private today(): string {
    return dayKey(this.timezone(), this.now());
  }

  private entry(app: AppStatsTarget): Entry {
    let entry = this.entries.get(app.id);
    if (!entry) {
      entry = { assistantId: app.assistantId, days: this.read(app), dirty: false };
      this.entries.set(app.id, entry);
    }
    return entry;
  }

  private bucketOf(entry: Entry): Bucket {
    const date = this.today();
    let bucket = entry.days.get(date);
    if (!bucket) {
      bucket = emptyBucket();
      entry.days.set(date, bucket);
    }
    return bucket;
  }

  private addVisitor(bucket: Bucket, appId: string, visitor: string): void {
    const hash = hashVisitor(appId, visitor);
    // 满了只加访问次数：再多的访客记不下，人数不再涨
    if (bucket.visitors.size >= VISITOR_CAP && !bucket.visitors.has(hash)) return;
    bucket.visitors.add(hash);
  }

  private range(entry: Entry, from: string): AppStatsRange {
    const visitors = new Set<string>();
    let visits = 0;
    let requests = 0;
    let errors = 0;
    for (const [date, bucket] of entry.days) {
      if (date < from) continue;
      visits += bucket.visits;
      requests += bucket.requests;
      errors += bucket.errors;
      for (const hash of bucket.visitors) visitors.add(hash);
    }
    return { visits, visitors: visitors.size, requests, errors };
  }

  private sum(entry: Entry, from: string, pick: (bucket: Bucket) => number): number {
    let total = 0;
    for (const [date, bucket] of entry.days) if (date >= from) total += pick(bucket);
    return total;
  }

  private prune(entry: Entry): void {
    const oldest = shiftDay(this.today(), -(KEEP_DAYS - 1));
    for (const date of entry.days.keys()) if (date < oldest) entry.days.delete(date);
  }

  private read(app: AppStatsTarget): Map<string, Bucket> {
    const days = new Map<string, Bucket>();
    const stored = userDb(this.home).read<unknown>(statsPath(app.id, app.assistantId), []);
    if (!Array.isArray(stored)) return days;
    for (const raw of stored as Partial<AppDayStats>[]) {
      if (!raw || typeof raw.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw.date)) continue;
      const bucket = emptyBucket();
      bucket.visits = Number(raw.visits) || 0;
      bucket.requests = Number(raw.requests) || 0;
      bucket.errors = Number(raw.errors) || 0;
      bucket.restarts = Number(raw.restarts) || 0;
      for (const hash of Array.isArray(raw.visitors) ? raw.visitors : []) if (typeof hash === "string") bucket.visitors.add(hash);
      if (typeof raw.lastVisitAt === "string") bucket.lastVisitAt = raw.lastVisitAt;
      days.set(raw.date, bucket);
    }
    this.prune({ assistantId: app.assistantId, days, dirty: false });
    return days;
  }

  private serialize(entry: Entry): AppDayStats[] {
    return [...entry.days.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, bucket]) => ({
        date,
        visits: bucket.visits,
        requests: bucket.requests,
        errors: bucket.errors,
        restarts: bucket.restarts,
        visitors: [...bucket.visitors],
        ...(bucket.lastVisitAt ? { lastVisitAt: bucket.lastVisitAt } : {}),
      }));
  }
}
