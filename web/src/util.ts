// 时间与 cron 的显示/解析。界面文字用中文，时间格式照设计稿（今天 10:05 / 昨天 17:05 / 10月30日 09:00）。
import { cronText as cronIn, timePointText as timePointIn } from "../../shared/cron-text.ts";
import { fmtDuration } from "../../shared/activity-text.ts";
import { currentLocale, t } from "../../shared/i18n.ts";
import type { Locale } from "../../shared/i18n.ts";
import type { RoutineRun } from "../../shared/types.ts";

export { fmtDuration };

/**
 * 名字嵌进中文句子：中文名直接连着写，英文名和前后的汉字之间留一个空格（「给 Hob 发消息」「给服务器发消息」）。
 * tail=false：后面紧跟标点或句子结束，不留后空格。
 */
export function sendName(name: string, tail = true): string {
  // 中英文之间补空格是中文排版的规矩，英文句子里的空格由译文自己带
  if (currentLocale() === "en") return name;
  const latin = (c: string | undefined) => Boolean(c && /[A-Za-z0-9]/.test(c));
  return `${latin(name[0]) ? " " : ""}${name}${tail && latin(name.at(-1)) ? " " : ""}`;
}
const WEEK = ["日", "一", "二", "三", "四", "五", "六"];

export function clock(d: Date): string {
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function monthDay(d: Date, locale?: Locale, year = false): string {
  const active = locale ?? currentLocale();
  if (active === "en") {
    return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", ...(year ? { year: "numeric" } : {}) }).format(d);
  }
  return `${year ? `${d.getFullYear()}年` : ""}${d.getMonth() + 1}月${d.getDate()}日`;
}

function dayDiff(iso: string, now: Date): number {
  const d = new Date(iso);
  const a = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const b = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  return Math.round((a - b) / 86400000);
}

function dayLabel(d: Date, diff: number, time: string, locale?: Locale): string {
  const active = locale ?? currentLocale();
  if (active === "en") {
    if (diff === 0) return t("今天 {time}", { time }, locale);
    if (diff === 1) return t("昨天 {time}", { time }, locale);
    if (diff === -1) return t("明天 {time}", { time }, locale);
  } else {
    if (diff === 0) return `今天 ${time}`;
    if (diff === 1) return `昨天 ${time}`;
    if (diff === -1) return `明天 ${time}`;
  }
  return `${monthDay(d, locale)} ${time}`;
}

/** 2027-01-23 → 2027年1月23日，就是这一天，不按时区换算 */
export const fmtDay = (day: string): string => monthDay(new Date(`${day}T00:00`), undefined, true);

/** 对话里用的完整时间：今天 10:05 / 昨天 17:05 / 10月30日 09:00 */
export function fmtWhen(iso: string, now = new Date(), locale?: Locale): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return dayLabel(d, dayDiff(iso, now), clock(d), locale);
}

/** 左栏列表用的短时间：09:00 / 昨天 / 10月30日 */
export function fmtList(iso: string | undefined, now = new Date(), locale?: Locale): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const diff = dayDiff(iso, now);
  if (diff === 0) return clock(d);
  if (diff === 1) return (locale ?? currentLocale()) === "en" ? t("昨天", {}, locale) : "昨天";
  return monthDay(d, locale);
}

/** "6 分钟" 这类相对时长。 */
export function fmtElapsed(fromIso: string, now = Date.now(), locale?: Locale): string {
  const mins = Math.max(0, Math.round((now - new Date(fromIso).getTime()) / 60000));
  if (mins < 1) return t("刚刚", {}, locale);
  if (mins < 60) return t("{n} 分钟", { n: mins }, locale);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? t("{hours} 小时 {minutes} 分钟", { hours: h, minutes: m }, locale) : t("{n} 小时", { n: h }, locale);
}

/** token 数：1.2k / 32k。 */
export function fmtTokens(count: number): string {
  if (count < 1000) return String(count);
  const k = count / 1000;
  return `${k < 10 ? k.toFixed(1) : Math.round(k)}k`;
}

/** 定时执行的用量：用时 · 操作次数 · token，旧记录没有就是空串。 */
export function routineRunUsage(run: RoutineRun, locale?: Locale): string {
  return [run.durationMs !== undefined ? fmtDuration(run.durationMs, locale) : undefined, run.tools !== undefined ? t("{n} 次操作", { n: run.tools }, locale) : undefined, run.tokens !== undefined ? t("{n} token", { n: fmtTokens(run.tokens) }, locale) : undefined].filter(Boolean).join(" · ");
}

/** 文件大小：3.2 KB / 1.4 MB。 */
export function fmtBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${size < 10240 ? (size / 1024).toFixed(1) : Math.round(size / 1024)} KB`;
  if (size < 1024 * 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)} MB`;
  return `${(size / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

/** 是不是今天。 */
export function isToday(iso: string, now = new Date()): boolean {
  return dayDiff(iso, now) === 0;
}

/** 相邻两条间隔是否该插时间分隔（> 5 分钟）。 */
export function needDivider(prev: string | undefined, cur: string): boolean {
  if (!prev) return false;
  return new Date(cur).getTime() - new Date(prev).getTime() > 5 * 60 * 1000;
}

export interface Schedule {
  kind: "daily" | "weekly" | "monthly" | "raw";
  hour: number;
  minute: number;
  weekday: number; // 0=周日
  day: number; // 每月几号
  raw: string;
}

export function parseCron(cron: string): Schedule {
  const raw: Schedule = { kind: "raw", hour: 9, minute: 0, weekday: 5, day: 1, raw: cron };
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return raw;
  const [mi, ho, dom, mon, dow] = parts;
  if (!/^\d+$/.test(mi) || !/^\d+$/.test(ho) || mon !== "*") return raw;
  const minute = Number(mi);
  const hour = Number(ho);
  if (minute > 59 || hour > 23) return raw;
  if (dom === "*" && dow === "*") return { ...raw, kind: "daily", hour, minute };
  if (dom === "*" && /^\d$/.test(dow)) return { ...raw, kind: "weekly", hour, minute, weekday: Number(dow) };
  if (/^\d{1,2}$/.test(dom) && dow === "*")
    return { ...raw, kind: "monthly", hour, minute, day: Number(dom) };
  return raw;
}

export function scheduleCron(s: Schedule): string {
  const mi = String(s.minute).padStart(2, "0");
  const ho = String(s.hour).padStart(2, "0");
  if (s.kind === "daily") return `${s.minute} ${s.hour} * * *`;
  if (s.kind === "weekly") return `${s.minute} ${s.hour} * * ${s.weekday}`;
  if (s.kind === "monthly") return `${s.minute} ${s.hour} ${s.day} * *`;
  return s.raw.trim() || `${mi} ${ho} * * *`;
}

/** 具体时间点（2026-11-08T09:00，可带秒）→「11月8日 09:00」，跨年的带年份；不是时间点就是 undefined。 */
export const timePointText = (cron: string, now = new Date(), locale: Locale = currentLocale()): string | undefined => timePointIn(cron, now, locale);

/** cron → 界面语言的说法。 */
export const cronText = (cron: string, locale: Locale = currentLocale()): string => cronIn(cron, locale);

export { WEEK };
