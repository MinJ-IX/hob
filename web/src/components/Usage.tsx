// 设置 → 消耗：从会话文件统计的请求、token 和估算花费（数据来源见 docs/architecture.md“消耗”）。
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { TokenPrice, UsageModelPrice, UsagePrices, UsageRange, UsageRow, UsageSource, UsageView } from "../../../shared/types.ts";
import { canUseOwnKeys, hasAccount } from "../account.ts";
import { EmptyState } from "./EmptyState.tsx";
import { ErrorState } from "./ErrorState.tsx";
import { Group, PageHead, Seg } from "./SettingsParts.tsx";
import { DelayedSkeleton } from "./Skeleton.tsx";
import { loadModels, loadUsage, saveUsagePrice, useApp } from "../store.ts";
import { usageDays, usageRowCost, usageSourceLabel, usageToday, USAGE_RANGE_KEYS, USAGE_SOURCES } from "../usage-view.ts";
import { fmtWhen } from "../util.ts";
import { t, currentLocale } from "../../../shared/i18n.ts";
import { provided } from "../../../shared/service.ts";
import { UsageExtra } from "../hosted.tsx";

/** 管理员给大家用的模型：单价由他定 */
const SHARED = "hob-shared";

type UsageMetric = "requests" | "tokens" | "cost";
type PriceFields = Record<keyof TokenPrice, string>;

function usageRanges() {
  return [
    { key: "today" as const, label: t("今天"), days: 1 },
    { key: "week" as const, label: t("近 7 天"), days: 7 },
    { key: "month" as const, label: t("近 30 天"), days: 30 },
    { key: "all" as const, label: t("全部"), days: 0 },
  ];
}

function usageMetrics(): { key: UsageMetric; label: string }[] {
  return [
    { key: "requests", label: t("请求") },
    { key: "tokens", label: "Token" },
    { key: "cost", label: t("花费") },
  ];
}
function metricText(metric: UsageMetric): string {
  if (metric === "requests") return t("按请求次数着色");
  if (metric === "tokens") return t("按 Token 数着色");
  return t("按花费着色");
}
function priceFields(): { key: keyof TokenPrice; label: string }[] {
  return [
    { key: "input", label: t("输入") },
    { key: "output", label: t("输出") },
    { key: "cacheRead", label: t("缓存读") },
    { key: "cacheWrite", label: t("缓存写") },
  ];
}

/** 周几：0 = 周一（热力图从周一开始铺）。 */
function usageWeekday(day: string): number {
  return (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7;
}

/** 「11月6日 周五」 */
function usageDayText(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  const locale = currentLocale() === "en" ? "en-US" : "zh-CN";
  const month = new Intl.DateTimeFormat(locale, { timeZone: "UTC", month: "long", day: "numeric" }).format(date);
  const weekday = new Intl.DateTimeFormat(locale, { timeZone: "UTC", weekday: "short" }).format(date);
  return `${month} ${weekday}`;
}

/** token 数：1.2K / 38.2M。 */
function usageCount(value: number): string {
  if (value >= 1e9) return `${(value / 1e9).toFixed(1)}B`;
  if (value >= 1e6) return `${(value / 1e6).toFixed(1)}M`;
  if (value >= 1e4) return `${Math.round(value / 1e3)}K`;
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)}K`;
  return String(Math.round(value));
}

function usageMoney(value: number): string {
  // 有花费但不到一分钱：写 $0.00 会看成没花钱
  if (value > 0 && value < 0.01) return "<$0.01";
  return `$${value.toFixed(2)}`;
}

function usagePercent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

/** 输入侧 token（含缓存读和缓存写）。 */
function usageInput(row: UsageRow): number {
  return row.input + row.cacheRead + row.cacheWrite;
}

interface UsageTotals {
  requests: number;
  input: number; // 含缓存读写
  output: number;
  cacheRead: number;
  cost: number;
  unpriced: number; // 没价格的模型个数
}

function usageTotals(rows: UsageRow[], prices: UsagePrices): UsageTotals {
  const totals: UsageTotals = { requests: 0, input: 0, output: 0, cacheRead: 0, cost: 0, unpriced: 0 };
  const unpriced = new Set<string>();
  for (const row of rows) {
    totals.requests += row.requests;
    totals.input += usageInput(row);
    totals.output += row.output;
    totals.cacheRead += row.cacheRead;
    const price = prices.models[row.model]?.price;
    if (price) totals.cost += usageRowCost(row, price);
    else unpriced.add(row.model);
  }
  totals.unpriced = unpriced.size;
  return totals;
}

/** 有模型没算进花费，或者单价是旧的，说一声；都有单价就不提单价表，拉没拉到和他没关系。 */
function priceNote(prices: UsagePrices, unpriced: number, listed: boolean): string | null {
  if (unpriced) {
    return prices.error || !prices.updatedAt
      ? t("有 {n} 个模型缺少单价，其费用未计入。单价表（来自 models.dev）暂时无法下载，稍后将自动重试，也可在下方手动填写。", { n: unpriced })
      : t("有 {n} 个模型没有价格，这些模型的花费没有计入。", { n: unpriced });
  }
  return prices.error && prices.updatedAt && listed ? t("单价表更新失败，当前按 {when} 的版本计算。", { when: fmtWhen(prices.updatedAt) }) : null;
}

export function UsageSection() {
  const s = useApp();
  const [range, setRange] = useState<UsageRange>("month");
  const [view, setView] = useState<UsageView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reqId = useRef(0);

  const fetchRange = (target: UsageRange) => {
    const id = ++reqId.current;
    setError(null);
    void loadUsage(target).then((result) => {
      if (id !== reqId.current) return;
      if (result.ok) { setView(result.view); setError(null); }
      else setError(result.error);
    });
  };

  useEffect(() => {
    const id = ++reqId.current;
    void loadUsage(range).then((result) => {
      if (id !== reqId.current) return;
      if (result.ok) { setView(result.view); setError(null); }
      else setError(result.error);
    });
    return () => {
      reqId.current += 1;
    };
  }, [range, s.settingsTick]);

  const head = <PageHead title={t("消耗")} desc={canUseOwnKeys(s.me) ? t("对话、任务和后台功能消耗的 token 与花费，按服务商返回的用量统计；花费按模型价格估算，以服务商账单为准。") : t("对话、任务和后台功能消耗的 token 与花费，计入额度。")} />;
  if (error) {
    return (
      <>
        {head}
        <ErrorState title={t("消耗统计加载失败")} error={error} onRetry={() => fetchRange(range)} />
      </>
    );
  }
  if (!view) {
    return (
      <>
        {head}
        <DelayedSkeleton kind="detail" />
      </>
    );
  }
  return <UsagePage view={view} range={range} onRangeChange={setRange} onReload={() => fetchRange(range)} />;
}

function UsagePage({
  view,
  range,
  onRangeChange,
  onReload,
}: {
  view: UsageView;
  range: UsageRange;
  onRangeChange: (next: UsageRange) => void;
  onReload: () => void;
}) {
  const s = useApp();
  const [prices, setPrices] = useState<UsagePrices>(view.prices);
  const ranges = usageRanges();
  const fieldsList = priceFields();
  const metrics = usageMetrics();
  const [metric, setMetric] = useState<UsageMetric>("requests");
  const [hover, setHover] = useState<string | null>(null);
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const heatScroll = useRef<HTMLDivElement | null>(null);
  const heatGrid = useRef<HTMLDivElement | null>(null);
  const heatIds = useId();
  const readoutId = `${heatIds}-readout`;
  const [names, setNames] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!hasAccount(s.me)) return;
    void loadModels().then((models) => setNames(Object.fromEntries((models?.models ?? []).map(({ ref, name }) => [ref, name]))));
  }, [s.me, view]);
  const [editing, setEditing] = useState<string | null>(null);
  const [fields, setFields] = useState<PriceFields>({ input: "", output: "", cacheRead: "", cacheWrite: "" });
  const [busy, setBusy] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  useEffect(() => {
    setPrices(view.prices);
  }, [view.prices]);

  const today = usageToday(view.timezone);
  const year = useMemo(() => usageDays(today, 365), [today]);
  const activeDay = selectedDay && year.includes(selectedDay) ? selectedDay : year[year.length - 1] ?? today;
  const selectAndReveal = (day: string) => {
    setSelectedDay(day);
    setHover(null);
    requestAnimationFrame(() => {
      const cell = heatGrid.current?.querySelector<HTMLElement>(`[data-day="${day}"]`);
      cell?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    });
  };
  const onHeatKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const index = year.indexOf(activeDay);
    if (index < 0) return;
    let nextIndex: number | null = null;
    if (event.key === "ArrowLeft") nextIndex = Math.max(0, index - 1);
    else if (event.key === "ArrowRight") nextIndex = Math.min(year.length - 1, index + 1);
    else if (event.key === "ArrowUp") nextIndex = Math.max(0, index - 7);
    else if (event.key === "ArrowDown") nextIndex = Math.min(year.length - 1, index + 7);
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = year.length - 1;
    else if (event.key === "Escape") {
      event.preventDefault();
      setSelectedDay(null);
      setHover(null);
      return;
    }
    if (nextIndex !== null) {
      event.preventDefault();
      const target = year[nextIndex];
      if (target) selectAndReveal(target);
    }
  };
  const rangeItem = ranges.find((item) => item.key === range) ?? ranges[2]!;
  const rangeDays = rangeItem.days;
  const rangeLabel = rangeItem.label;

  /** 每一天的合计：热力图着色用（优先用服务端给的近一年每日合计，兼容未带 heatmap 的旧响应）。 */
  const perDay = useMemo(() => {
    const map = new Map<string, { requests: number; tokens: number; cost: number }>();
    if (view.heatmap) {
      for (const entry of view.heatmap) {
        map.set(entry.day, { requests: entry.requests, tokens: entry.tokens, cost: entry.cost });
      }
      return map;
    }
    for (const row of view.rows) {
      const entry = map.get(row.day) ?? { requests: 0, tokens: 0, cost: 0 };
      entry.requests += row.requests;
      entry.tokens += usageInput(row) + row.output;
      const price = prices.models[row.model]?.price;
      if (price) entry.cost += usageRowCost(row, price);
      map.set(row.day, entry);
    }
    return map;
  }, [view.heatmap, view.rows, prices]);

  const current = useMemo(() => {
    if (view.granularity === "month") return view.rows;
    const start = rangeDays ? usageDays(today, rangeDays)[0] : "";
    return view.rows.filter((row) => !start || row.day >= start);
  }, [view.granularity, view.rows, rangeDays, today]);
  const totals = useMemo(() => usageTotals(current, prices), [current, prices]);
  const previousRequests = useMemo(() => {
    if (!rangeDays) return null;
    if (view.previousRequests !== undefined && (!view.range || view.range === range)) return view.previousRequests;
    if (view.granularity === "month") return null;
    const start = usageDays(today, rangeDays)[0];
    const before = usageDays(today, rangeDays * 2)[0];
    return usageTotals(view.rows.filter((row) => row.day >= before && row.day < start), prices).requests;
  }, [view.previousRequests, view.range, view.granularity, view.rows, prices, range, rangeDays, today]);

  /** 日均按这个范围的天数算；「全部」按头一条记录那天到今天。 */
  const spanDays = useMemo(() => {
    if (rangeDays) return rangeDays;
    const first = view.firstDay ?? view.rows.reduce<string | null>((earliest, row) => (!earliest || row.day < earliest ? row.day : earliest), null);
    if (!first) return 1;
    return Math.max(1, Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${first}T00:00:00Z`)) / 86_400_000) + 1);
  }, [view.firstDay, view.rows, rangeDays, today]);

  const modelRows = useMemo(() => {
    const byModel = new Map<string, { requests: number; input: number; output: number; cacheRead: number; providers: Map<string, number>; priced: boolean; cost: number }>();
    for (const row of current) {
      const entry = byModel.get(row.model) ?? { requests: 0, input: 0, output: 0, cacheRead: 0, providers: new Map<string, number>(), priced: false, cost: 0 };
      entry.requests += row.requests;
      entry.input += usageInput(row);
      entry.output += row.output;
      entry.cacheRead += row.cacheRead;
      const tokens = usageInput(row) + row.output;
      entry.providers.set(row.provider, (entry.providers.get(row.provider) ?? 0) + tokens);
      const price = prices.models[row.model]?.price;
      if (price) {
        entry.priced = true;
        entry.cost += usageRowCost(row, price);
      }
      byModel.set(row.model, entry);
    }
    return [...byModel]
      .map(([model, entry]) => ({
        model,
        provider: [...entry.providers].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "",
        requests: entry.requests,
        input: entry.input,
        output: entry.output,
        cacheRead: entry.cacheRead,
        cost: entry.priced ? entry.cost : null,
        price: prices.models[model],
      }))
      .sort((a, b) => (b.cost ?? -1) - (a.cost ?? -1) || b.requests - a.requests);
  }, [current, prices]);
  /** 管理员提供的模型不显示单价，用户看花费就够了；一个自己的模型都没有时整列不要 */
  const pricing = modelRows.some((row) => row.provider !== SHARED);

  const whoRows = useMemo(() => {
    const byAssistant = new Map<string, { chat: number; job: number; background: number; requests: number }>();
    for (const row of current) {
      const entry = byAssistant.get(row.assistantId) ?? { chat: 0, job: 0, background: 0, requests: 0 };
      const price = prices.models[row.model]?.price;
      if (price) entry[row.source === "chat" ? "chat" : row.source === "job" ? "job" : "background"] += usageRowCost(row, price);
      entry.requests += row.requests;
      byAssistant.set(row.assistantId, entry);
    }
    return view.assistants
      .map((assistant) => {
        const entry = byAssistant.get(assistant.id) ?? { chat: 0, job: 0, background: 0, requests: 0 };
        return { ...assistant, ...entry, cost: entry.chat + entry.job + entry.background };
      })
      .filter((row) => row.requests > 0)
      .sort((a, b) => b.cost - a.cost);
  }, [current, prices, view.assistants]);

  /** 按来源：对话、任务和每一种后台功能分开。 */
  const sourceRows = useMemo(() => {
    const bySource = new Map<UsageSource, { requests: number; tokens: number; cost: number }>();
    for (const row of current) {
      const entry = bySource.get(row.source) ?? { requests: 0, tokens: 0, cost: 0 };
      entry.requests += row.requests;
      entry.tokens += usageInput(row) + row.output;
      const price = prices.models[row.model]?.price;
      if (price) entry.cost += usageRowCost(row, price);
      bySource.set(row.source, entry);
    }
    return USAGE_SOURCES.filter((source) => bySource.has(source)).map((source) => ({ source, ...bySource.get(source)! }));
  }, [current, prices]);

  /** 热力图：最近一年，一周一列，周一开始。 */
  const heat = useMemo(() => {
    const cells: (string | null)[] = [...Array.from({ length: usageWeekday(year[0]) }, () => null), ...year];
    while (cells.length % 7) cells.push(null);
    const weeks: (string | null)[][] = [];
    for (let index = 0; index < cells.length; index += 7) weeks.push(cells.slice(index, index + 7));
    const value = (day: string) => {
      const entry = perDay.get(day);
      return entry ? entry[metric] : 0;
    };
    const max = Math.max(0, ...year.map(value));
    const level = (day: string) => {
      const amount = value(day);
      if (amount <= 0) return 0;
      if (amount < max * 0.2) return 1;
      if (amount < max * 0.45) return 2;
      if (amount < max * 0.7) return 3;
      return 4;
    };
    const months: string[] = [];
    let lastMonth = 0;
    let lastAt = -9;
    weeks.forEach((week, index) => {
      const last = [...week].reverse().find((day): day is string => Boolean(day));
      const month = last ? Number(last.slice(5, 7)) : lastMonth;
      const label = month !== lastMonth && index - lastAt > 2;
      months.push(label ? new Intl.DateTimeFormat(currentLocale() === "en" ? "en-US" : "zh-CN", { month: "short", timeZone: "UTC" }).format(new Date(Date.UTC(2020, month - 1, 1))) : "");
      if (label) lastAt = index;
      lastMonth = month;
    });
    return { weeks, level, months };
  }, [year, perDay, metric]);

  /** 手机上一年放不下一屏，停在最右边（今天）；桌面放得下，不动。宽度变了（转屏）也跟着回到今天。 */
  useLayoutEffect(() => {
    const el = heatScroll.current;
    if (!el) return;
    const pinRight = () => {
      el.scrollLeft = el.scrollWidth - el.clientWidth;
    };
    pinRight();
    const observer = new ResizeObserver(pinRight);
    observer.observe(el);
    return () => observer.disconnect();
  }, [heat.weeks.length]);

  const priceOf = (model: string) => prices.models[model];
  const providerLabel = (id: string) => {
    if (id === SHARED) return provided();
    const provider = s.settings.settings.providers.find((item) => item.id === id);
    return provider?.kind === "custom" ? provider.name : id;
  };
  const note = priceNote(prices, totals.unpriced, current.some((row) => row.provider !== SHARED && prices.models[row.model]?.custom === false));
  const maxModelCost = Math.max(0, ...modelRows.map((row) => row.cost ?? 0));
  const maxWhoCost = Math.max(0, ...whoRows.map((row) => row.cost));
  const maxSourceCost = Math.max(0, ...sourceRows.map((row) => row.cost));
  const yearSums = year.reduce((sum, day) => {
    const entry = perDay.get(day);
    return { requests: sum.requests + (entry?.requests ?? 0) };
  }, { requests: 0 });
  const displayDay = hover ?? activeDay;
  const displayEntry = perDay.get(displayDay);
  const displayText = t("{day}：{requests} 次请求 · {tokens} token · {cost}", {
    n: displayEntry?.requests ?? 0,
    day: usageDayText(displayDay),
    requests: displayEntry?.requests ?? 0,
    tokens: usageCount(displayEntry?.tokens ?? 0),
    cost: usageMoney(displayEntry?.cost ?? 0),
  });

  const openEditor = (model: string) => {
    const price = priceOf(model)?.price;
    setEditing(editing === model ? null : model);
    setEditError(null);
    setFields({
      input: price ? String(price.input) : "",
      output: price ? String(price.output) : "",
      cacheRead: price ? String(price.cacheRead) : "",
      cacheWrite: price ? String(price.cacheWrite) : "",
    });
  };

  const apply = (model: string, price: UsageModelPrice | null) => {
    setPrices((current) => {
      const models = { ...current.models };
      if (price) models[model] = price;
      else delete models[model];
      return { ...current, models };
    });
    setEditing(null);
    setEditError(null);
  };

  const save = async (model: string) => {
    if (busy) return;
    const price: TokenPrice = { input: Number(fields.input), output: Number(fields.output), cacheRead: Number(fields.cacheRead), cacheWrite: Number(fields.cacheWrite) };
    if (fieldsList.some((field) => !Number.isFinite(price[field.key]) || price[field.key] < 0)) {
      setEditError(t("四项单价均须填写不小于 0 的数字（美元 / 百万 token）。"));
      return;
    }
    setBusy(true);
    const result = await saveUsagePrice(model, price);
    setBusy(false);
    if (!result.ok) {
      setEditError(result.error);
      return;
    }
    apply(model, result.price);
    onReload();
  };

  const restore = async (model: string) => {
    if (busy) return;
    setBusy(true);
    const result = await saveUsagePrice(model, null);
    setBusy(false);
    if (!result.ok) {
      setEditError(result.error);
      return;
    }
    apply(model, result.price);
    onReload();
  };

  return (
    <>
      <PageHead title={t("消耗")} desc={canUseOwnKeys(s.me) ? t("对话、任务和后台功能消耗的 token 与花费，按服务商返回的用量统计；花费按模型价格估算，以服务商账单为准。") : t("对话、任务和后台功能消耗的 token 与花费，计入额度。")} />

      <UsageExtra />

      <Group>
        <div className="u-seg">
          <Seg items={ranges.map(({ key, label }) => ({ key, label }))} value={range} ariaLabel={t("时间范围")} onChange={onRangeChange} />
        </div>
        <div className="group-card settings-card u-stats">
          <div className="u-stat">
            <span className="k">{t("请求")}</span>
            <span className="v">{totals.requests.toLocaleString("en-US")}</span>
            {previousRequests !== null ? (
              previousRequests ? (
                <span className="s">
                  {range === "today" ? t("比昨天") : t("比上个 {n} 天", { n: rangeDays })} <b>{comparison(totals.requests, previousRequests)}</b>
                </span>
              ) : (
                <span className="s">{range === "today" ? t("昨天") : t("上个时段")}{t("没有请求")}</span>
              )
            ) : null}
          </div>
          <div className="u-stat">
            <span className="k">{t("输入 token")}</span>
            <span className="v">{usageCount(totals.input)}</span>
            {totals.input ? <span className="s">{t("其中缓存命中 {percent}", { percent: usagePercent(totals.cacheRead / totals.input) })}</span> : null}
          </div>
          <div className="u-stat">
            <span className="k">{t("输出 token")}</span>
            <span className="v">{usageCount(totals.output)}</span>
            <span className="s">{t("日均 {value}", { value: usageCount(totals.output / spanDays) })}</span>
          </div>
          <div className="u-stat">
            <span className="k">{t("花费")}</span>
            <span className="v">{usageMoney(totals.cost)}</span>
            <span className="s">{t("日均 {value}", { value: usageMoney(totals.cost / spanDays) })}</span>
          </div>
        </div>
        {note ? <div className="note">{note}</div> : null}
      </Group>

      <Group>
        <div className="lbl">{t("最近一年 · 共 {n} 次请求", { n: usageCount(yearSums.requests) })}</div>
        <div className="u-seg">
          <Seg items={metrics} value={metric} ariaLabel={t("着色指标")} onChange={setMetric} />
        </div>
        <div className="u-heatwrap">
          <div className="group-card settings-card u-heat" onMouseLeave={() => setHover(null)} style={{ "--weeks": heat.weeks.length } as CSSProperties}>
            <div className="u-scroll" ref={heatScroll}>
              <div className="u-months" aria-hidden="true">
                {heat.months.map((label, index) => <span key={index}>{label}</span>)}
              </div>
              <div className="u-grid">
                <div className="u-wd" aria-hidden="true"><span>{t("一")}</span><span /><span>{t("三")}</span><span /><span>{t("五")}</span><span /><span /></div>
                <div
                  className="u-cells"
                  ref={heatGrid}
                  tabIndex={0}
                  role="group"
                  aria-label={t("最近一年每日用量，共 {n} 次请求。使用方向键切换日期。", { n: usageCount(yearSums.requests) })}
                  aria-describedby={readoutId}
                  onKeyDown={onHeatKeyDown}
                >
                  {heat.weeks.map((week, index) => (
                    <div className="hw" key={index}>
                      {week.map((day, at) => day ? (
                        <i
                          key={day}
                          data-day={day}
                          className={`l${heat.level(day)}${day === today ? " today" : ""}${day === activeDay ? " selected" : ""}`}
                          onMouseEnter={() => setHover(day)}
                          onClick={() => {
                            selectAndReveal(day);
                            heatGrid.current?.focus({ preventScroll: true });
                          }}
                          title={t("{day}：{requests} 次请求 · {tokens} token · {cost}", { n: perDay.get(day)?.requests ?? 0, day: usageDayText(day), requests: perDay.get(day)?.requests ?? 0, tokens: usageCount((perDay.get(day)?.tokens ?? 0)), cost: usageMoney(perDay.get(day)?.cost ?? 0) })}
                          aria-hidden="true"
                        />
                      ) : <i key={`empty-${at}`} aria-hidden="true" />)}
                    </div>
                  ))}
                </div>
              </div>
            </div>
            <div className="u-readout">
              <span className="u-readout-val" id={readoutId} aria-live="polite" aria-atomic="true">{displayText}</span>
              <span className="u-readout-hint">{t("点按或用方向键切换日期")}</span>
            </div>
            <div className="u-foot">
              <span>{t("每格一天，{metric}", { metric: metricText(metric) })}</span>
              <span className="u-legend">{t("少")} <i className="l0" /><i className="l1" /><i className="l2" /><i className="l3" /><i className="l4" /> {t("多")}</span>
            </div>
          </div>
        </div>
      </Group>

      <Group>
        <div className="lbl">{t("按模型 · {range}", { range: rangeLabel })}</div>
        {modelRows.length ? (
          <div className={`u-mhead${pricing ? "" : " no-price"}`}>
            <span>{t("模型")}</span>
            <span>{t("花费占比")}</span>
            <span>{t("请求")}</span>
            <span>{t("输入")}</span>
            <span>{t("输出")}</span>
            <span>{t("缓存")}</span>
            <span>{t("花费")}</span>
            {pricing ? <span>{t("单价")}</span> : null}
          </div>
        ) : null}
        <div className="group-card settings-card u-cards">
          {modelRows.length ? modelRows.map((row) => {
            const price = row.price;
            const share = maxModelCost > 0 && row.cost ? (row.cost / maxModelCost) * 100 : 0;
            return (
              <div key={row.model}>
                <div className={`u-mrow${pricing ? "" : " no-price"}`}>
                  <div className="u-mname">
                    <b title={row.model}>{row.provider === SHARED ? names[`${SHARED}/${row.model}`] ?? row.model.split("/").at(-1) : row.model}</b>
                    <span>{providerLabel(row.provider)}{price?.custom ? <em>{t("自定")}</em> : null}</span>
                  </div>
                  <div className="u-bar"><i style={{ width: `${share}%` }} /></div>
                  <div className="u-num u-req"><span className="u-k">{t("请求")}</span>{row.requests.toLocaleString("en-US")}</div>
                  <div className="u-num u-in"><span className="u-k">{t("输入")}</span>{usageCount(row.input)}</div>
                  <div className="u-num u-out"><span className="u-k">{t("输出")}</span>{usageCount(row.output)}</div>
                  <div className="u-num u-cache"><span className="u-k">{t("缓存命中")}</span>{row.input ? usagePercent(row.cacheRead / row.input) : "—"}</div>
                  <div className="u-num strong u-cost">{row.cost === null ? "—" : usageMoney(row.cost)}</div>
                  {!pricing ? null : row.provider === SHARED ? <span className="u-price fixed">—</span> : <button className={`u-price${price ? "" : " missing"}`} onClick={() => openEditor(row.model)} title={t("点击修改单价")}>
                    {price ? unitText(price.price) : t("未定价")}
                  </button>}
                </div>
                {editing === row.model ? (
                  <div className="u-edit">
                    <div className="u-edit-fields">
                      {fieldsList.map((field) => (
                        <label key={field.key}>
                          <span>{field.label}</span>
                          <input
                            value={fields[field.key]}
                            inputMode="decimal"
                            disabled={busy}
                            onChange={(event) => setFields((current) => ({ ...current, [field.key]: event.target.value }))}
                          />
                        </label>
                      ))}
                    </div>
                    <div className="u-edit-actions">
                      <button className="hob-btn" onClick={() => void save(row.model)} disabled={busy}>{t("保存")}</button>
                      <button className="hob-btn" onClick={() => setEditing(null)} disabled={busy}>{t("取消")}</button>
                      {price?.custom ? <button className="hob-btn" onClick={() => void restore(row.model)} disabled={busy}>{t("恢复默认")}</button> : null}
                      {editError ? <span className="badline">{editError}</span> : null}
                    </div>
                    <div className="note">{t("美元 / 百万 token。缓存读是命中缓存的输入，缓存写是写入缓存的输入；花费按此处计算，以服务商账单为准。")}</div>
                  </div>
                ) : null}
              </div>
            );
          }) : <EmptyState size="compact" icon="chart" title={t("此时段无用量")} />}
        </div>
        {pricing ? <div className="note">{t("点击单价可改为自定义价格；修改过的标记为「自定」，可恢复默认。")}</div> : null}
      </Group>

      <Group>
        <div className="lbl">{t("按来源 · {range}", { range: rangeLabel })}</div>
        <div className="group-card settings-card u-cards">
          {sourceRows.length ? sourceRows.map((row) => {
            const share = maxSourceCost > 0 ? (row.cost / maxSourceCost) * 100 : 0;
            return (
              <div className="u-wrow" key={row.source}>
                <b>{usageSourceLabel(row.source)}</b>
                <span>{t("{n} 次请求 · {tokens} token", { n: row.requests, tokens: usageCount(row.tokens) })}</span>
                <div className="u-bar"><i style={{ width: `${share}%` }} /></div>
                <div className="u-num strong">{usageMoney(row.cost)}</div>
              </div>
            );
          }) : <EmptyState size="compact" icon="chart" title={t("此时段无用量")} />}
        </div>
        <div className="note">{t("对话、任务、沉淀技能、定时任务、会话压缩和动态从会话文件统计；主动联系按轮次标记统计；推荐提问、首页推荐、话题起名、头像标志物和头像构思各自记下自己调模型用的量。")}</div>
      </Group>

      <Group>
        <div className="lbl">{t("按助手 · {range}", { range: rangeLabel })}</div>
        <div className="group-card settings-card u-cards">
          {whoRows.length ? whoRows.map((row) => {
            const total = row.chat + row.job + row.background;
            const share = maxWhoCost > 0 ? (row.cost / maxWhoCost) * 100 : 0;
            return (
              <div className="u-wrow" key={row.id}>
                <b title={row.name}>{row.name}{row.archived ? `（${t("已归档")}）` : ""}</b>
                <span>
                  {total
                    ? row.background > 0
                      ? t("对话 {chat} · 任务 {job} · 后台 {background}", { chat: usagePercent(row.chat / total), job: usagePercent(row.job / total), background: usagePercent(row.background / total) })
                      : t("对话 {chat} · 任务 {job}", { chat: usagePercent(row.chat / total), job: usagePercent(row.job / total) })
                    : t("对话 — · 任务 —")}
                </span>
                <div className="u-bar"><i style={{ width: `${share}%` }} /></div>
                <div className="u-num strong">{usageMoney(row.cost)}</div>
              </div>
            );
          }) : <EmptyState size="compact" icon="chart" title={t("此时段无用量")} />}
        </div>
      </Group>
    </>
  );
}

/** 多或少百分之几：正数带 +，负数带 −，一样多写「持平」。 */
function comparison(current: number, previous: number): string {
  const diff = (current - previous) / previous;
  if (Math.round(diff * 100) === 0) return t("持平");
  return `${diff > 0 ? "+" : "−"}${Math.abs(Math.round(diff * 100))}%`;
}

/** 单价：输入 / 输出（美元 / 百万 token）。 */
function unitText(price: TokenPrice): string {
  return `${trimPrice(price.input)} / ${trimPrice(price.output)}`;
}

function trimPrice(value: number): string {
  return `$${Number(value.toFixed(2))}`;
}
