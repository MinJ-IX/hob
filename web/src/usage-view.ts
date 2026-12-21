// 消耗页和设置 → 后台功能共用：一行用量值多少钱、来源叫什么、显示顺序、日期窗口与模拟数据切片。
import type {
  TokenPrice,
  UsageAssistant,
  UsageHeatmapDay,
  UsageModelPrice,
  UsagePrices,
  UsageRange,
  UsageRow,
  UsageSource,
  UsageView,
} from "../../shared/types.ts";
import { t } from "../../shared/i18n.ts";

export const USAGE_RANGE_KEYS: readonly UsageRange[] = ["today", "week", "month", "all"];

/** 一行用掉多少钱（美元）：四项 token 各乘自己的单价，再除以一百万。 */
export function usageRowCost(row: UsageRow, price: TokenPrice): number {
  return (row.input * price.input + row.output * price.output + row.cacheRead * price.cacheRead + row.cacheWrite * price.cacheWrite) / 1e6;
}

/** 按来源分组时的顺序：对话和任务在前，紧接着任务沉淀、定时、压缩和各后台功能。 */
export const USAGE_SOURCES: UsageSource[] = [
  "chat",
  "job",
  "sediment",
  "routine",
  "compaction",
  "feed",
  "proactive",
  "follow-up",
  "home",
  "topic-name",
  "look",
  "avatar-cast",
  "vision",
];

export function usageSourceLabel(source: UsageSource): string {
  switch (source) {
    case "chat": return t("对话");
    case "job": return t("任务");
    case "sediment": return t("沉淀技能");
    case "routine": return t("定时任务");
    case "compaction": return t("会话压缩");
    case "feed": return t("动态");
    case "proactive": return t("主动联系");
    case "follow-up": return t("推荐提问");
    case "home": return t("首页推荐");
    case "topic-name": return t("话题自动起名");
    case "look": return t("头像标志物");
    case "avatar-cast": return t("头像构思");
    case "vision": return t("视图模型");
  }
}

/** 设置时区下的今天（YYYY-MM-DD）。 */
export function usageToday(timezone: string): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

/** 从今天往前数 count 天（含今天）的日期；按日历走，与时区偏移无关。 */
export function usageDays(today: string, count: number): string[] {
  const base = Date.parse(`${today}T00:00:00Z`);
  return Array.from({ length: count }, (_, index) => new Date(base - (count - 1 - index) * 86_400_000).toISOString().slice(0, 10));
}

/** 把按天汇总的明细切成指定时间范围（用于 mock 模式，与后端 GET /api/usage 契约一致）。 */
export function sliceUsageView(params: {
  timezone: string;
  range: UsageRange;
  rows: UsageRow[];
  assistants: UsageAssistant[];
  prices: UsagePrices;
  configuredModels?: string[];
}): UsageView {
  const { timezone, range, rows, assistants, prices, configuredModels = [] } = params;
  const today = usageToday(timezone);
  const rangeDays = range === "today" ? 1 : range === "week" ? 7 : range === "month" ? 30 : 0;
  const granularity = range === "all" ? "month" : "day";
  const startDay = rangeDays ? usageDays(today, rangeDays)[0]! : "";
  const prevStartDay = rangeDays ? usageDays(today, rangeDays * 2)[0]! : "";
  const heatStartDay = usageDays(today, 365)[0]!;

  const heatmapMap = new Map<string, UsageHeatmapDay>();
  const sliced = new Map<string, UsageRow>();
  let previousRequests = 0;
  let firstDay: string | undefined;

  for (const row of rows) {
    if (!firstDay || row.day < firstDay) firstDay = row.day;
    if (row.day >= heatStartDay && row.day <= today) {
      let h = heatmapMap.get(row.day);
      if (!h) {
        h = { day: row.day, requests: 0, tokens: 0, cost: 0 };
        heatmapMap.set(row.day, h);
      }
      h.requests += row.requests;
      h.tokens += row.input + row.cacheRead + row.cacheWrite + row.output;
      const price = prices.models[row.model]?.price;
      if (price) h.cost += usageRowCost(row, price);
    }

    if (rangeDays > 0) {
      if (row.day >= prevStartDay && row.day < startDay) {
        previousRequests += row.requests;
        continue;
      }
      if (row.day < startDay) continue;
    }

    const bucketDay = granularity === "month" ? row.day.slice(0, 7) : row.day;
    const key = `${bucketDay}\u0000${row.assistantId}\u0000${row.source}\u0000${row.provider}\u0000${row.model}`;
    let acc = sliced.get(key);
    if (!acc) {
      acc = { ...row, day: bucketDay };
      sliced.set(key, acc);
    } else {
      acc.requests += row.requests;
      acc.input += row.input;
      acc.output += row.output;
      acc.cacheRead += row.cacheRead;
      acc.cacheWrite += row.cacheWrite;
    }
  }

  const outRows = [...sliced.values()].sort(
    (a, b) => a.day.localeCompare(b.day) || a.assistantId.localeCompare(b.assistantId) || a.source.localeCompare(b.source) || a.model.localeCompare(b.model),
  );
  const needed = new Set<string>(configuredModels);
  for (const row of outRows) needed.add(row.model);
  const filteredModels: Record<string, UsageModelPrice> = {};
  for (const id of needed) {
    const mp = prices.models[id];
    if (mp) filteredModels[id] = mp;
  }

  return {
    timezone,
    range,
    granularity,
    rows: outRows,
    assistants,
    prices: { updatedAt: prices.updatedAt, error: prices.error, models: filteredModels },
    heatmap: [...heatmapMap.values()].sort((a, b) => a.day.localeCompare(b.day)),
    ...(rangeDays > 0 ? { previousRequests } : {}),
    ...(range === "all" && firstDay ? { firstDay } : {}),
  };
}
