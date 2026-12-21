// 消耗：不另外记账，直接从会话文件里 assistant 消息的 usage 统计（见 docs/architecture.md“消耗”）。
// 读会话文件时直接按 30 分钟 UTC 槽位累加进汇总桶并持久化到 HOB_HOME/cache/usage-rollup.json，原始记录读完即丢。
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { configuredBackgroundModels } from "../../shared/background.ts";
import type {
  Settings,
  TokenPrice,
  UsageAssistant,
  UsageGranularity,
  UsageHeatmapDay,
  UsageModelPrice,
  UsagePrices,
  UsageRange,
  UsageRow,
  UsageSource,
  UsageView,
} from "../../shared/types.ts";
import { backgroundUsageFile } from "./background-usage.ts";
import { cacheDir } from "./config.ts";
import { isFilePath, listFiles, listSubdirs } from "./fs-scan.ts";
import type { SettingsStore } from "./settings.ts";
import type { Store } from "./store.ts";
import type { UsagePrices as PriceTable } from "./usage-prices.ts";

/**
 * 按 30 分钟 UTC 槽位分桶（Math.floor(at / 1_800_000)）：
 * - 覆盖整数小时和半小时偏移时区（如 Asia/Kolkata UTC+5:30），改时区只需从桶重算日期，无需重扫文件；
 * - 极少数 15 分钟偏移时区（如 Asia/Kathmandu UTC+5:45）按最近 30 分钟边界归天。
 */
const SLOT_MS = 30 * 60_000;
const CACHE_FILE = "usage-rollup.json";
const CACHE_VERSION = 1;
/** 会话文件桶步长：[slot, srcIdx, provIdx, modIdx, requests, input, output, cacheRead, cacheWrite] */
const FILE_STRIDE = 9;
/** 后台用量桶步长：[slot, asstIdx, srcIdx, provIdx, modIdx, requests, input, output, cacheRead, cacheWrite] */
const BG_STRIDE = 10;

const VALID_SOURCES = new Set<string>([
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
]);
const BG_SOURCES = new Set<string>(["follow-up", "home", "topic-name", "look", "avatar-cast", "vision"]);

/** 一条 assistant 消息的用量（流式读行临时对象，累加进桶后即丢弃）。 */
interface UsageRecord {
  at: number;
  source: UsageSource;
  assistantId?: string;
  provider: string;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

interface DeltaBucket {
  slot: number;
  assistantId?: string;
  source: UsageSource;
  provider: string;
  model: string;
  requests: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** 一个会话文件的缓存：大小和修改时间没变就不重读，变长时只读追加的那一段；桶按 FILE_STRIDE 扁平存放。 */
interface CachedFile {
  size: number;
  mtimeMs: number;
  offset: number; // 已读到的字节位置（只到最后一个完整换行，半行留着下次读）
  assistantId: string;
  assistantName: string;
  source: UsageSource;
  since?: number;
  /** 读到文件末尾时，这一轮算谁的：主对话里主动联系的算 proactive，定时唤醒的算 routine，别的一律 chat */
  mode: FileMode;
  /** 读到文件末尾时会话使用的模型（compaction 条目没有自带 provider/model 时用它） */
  model?: SessionModel;
  buckets: number[];
}

interface CachedBackground {
  size: number;
  mtimeMs: number;
  offset: number;
  buckets: number[];
}

type FileMode = "chat" | "proactive" | "routine";

interface SessionModel {
  provider: string;
  model: string;
}

interface Target {
  file: string;
  assistantId: string;
  assistantName: string;
  source: UsageSource;
  /** 沉淀会话开头抄的是任务会话：只算这个时间以后的 */
  since?: number;
}

interface SerializedCacheFile {
  size: number;
  mtimeMs: number;
  offset: number;
  assistantId: string;
  assistantName: string;
  source: UsageSource;
  since?: number;
  mode: FileMode;
  model?: SessionModel;
  buckets: number[];
}

interface RollupCachePayload {
  version: number;
  sources: UsageSource[];
  providers: string[];
  models: string[];
  files: Record<string, SerializedCacheFile>;
  background?: {
    size: number;
    mtimeMs: number;
    offset: number;
    assistants: string[];
    buckets: number[];
  };
}

class StringTable<T extends string = string> {
  readonly list: T[] = [];
  private index = new Map<T, number>();

  constructor(initial: readonly T[] = []) {
    for (const item of initial) {
      if (!this.index.has(item)) {
        this.index.set(item, this.list.length);
        this.list.push(item);
      }
    }
  }

  id(value: T): number {
    let idx = this.index.get(value);
    if (idx === undefined) {
      idx = this.list.length;
      this.list.push(value);
      this.index.set(value, idx);
    }
    return idx;
  }

  get(idx: number): T | undefined {
    return this.list[idx];
  }
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function isFileMode(value: unknown): value is FileMode {
  return value === "chat" || value === "proactive" || value === "routine";
}

/**
 * 一行会话记录 → 用量，同时算出「下一段 assistant 消息算谁的」以及当前模型。
 * 事件的 details.proactive 标出主动联系，details.routineTrigger / details.routine 标出定时唤醒；
 * 后面跟着的模型调用按对应来源记，直到用户又说话（hob.user / user 消息）或来了别的事件。
 * 会话里的 compaction 条目自带 usage，按压缩记账。
 */
function readLine(
  line: string,
  defaultSource: UsageSource,
  mode: FileMode,
  currentModel?: SessionModel,
): { record?: UsageRecord; mode: FileMode; model?: SessionModel } {
  let entry: {
    type?: unknown;
    customType?: unknown;
    timestamp?: unknown;
    provider?: unknown;
    modelId?: unknown;
    model?: unknown;
    usage?: any;
    details?: {
      proactive?: unknown;
      routineTrigger?: unknown;
      routine?: unknown;
      hobCompaction?: { summaryModel?: unknown };
    };
    message?: any;
  };
  try {
    entry = JSON.parse(line) as typeof entry;
  } catch {
    return { mode, ...(currentModel ? { model: currentModel } : {}) }; // 半行（进程被杀）跳过
  }
  if (entry.type === "model_change") {
    const provider = typeof entry.provider === "string" ? entry.provider : "";
    const model = typeof entry.modelId === "string" ? entry.modelId : "";
    return {
      mode,
      ...(provider && model ? { model: { provider, model } } : currentModel ? { model: currentModel } : {}),
    };
  }
  if (entry.type === "custom_message" && entry.customType === "hob.event") {
    const nextMode: FileMode = entry.details?.proactive === true
      ? "proactive"
      : entry.details?.routineTrigger || entry.details?.routine
        ? "routine"
        : "chat";
    return { mode: nextMode, ...(currentModel ? { model: currentModel } : {}) };
  }
  if (entry.type === "custom" && entry.customType === "hob.user") {
    return { mode: "chat", ...(currentModel ? { model: currentModel } : {}) };
  }
  if (entry.type === "compaction") {
    const usage = entry.usage;
    const summaryModelRef =
      typeof entry.details?.hobCompaction?.summaryModel === "string"
        ? entry.details.hobCompaction.summaryModel
        : "";
    const slash = summaryModelRef.indexOf("/");
    const summaryProvider = slash > 0 ? summaryModelRef.slice(0, slash) : "";
    const summaryModel = slash > 0 ? summaryModelRef.slice(slash + 1) : "";
    const provider =
      (typeof entry.provider === "string" && entry.provider) ||
      summaryProvider ||
      currentModel?.provider ||
      "";
    const model =
      (typeof entry.model === "string" && entry.model) ||
      summaryModel ||
      currentModel?.model ||
      "";
    const at = typeof entry.timestamp === "number" ? entry.timestamp : Date.parse(String(entry.timestamp ?? ""));
    const input = num(usage?.input);
    const output = num(usage?.output);
    const cacheRead = num(usage?.cacheRead);
    const cacheWrite = num(usage?.cacheWrite);
    const hasTokens = input > 0 || output > 0 || cacheRead > 0 || cacheWrite > 0;
    return {
      mode: "chat",
      ...(currentModel ? { model: currentModel } : {}),
      ...(usage && typeof usage === "object" && hasTokens && provider && model && Number.isFinite(at)
        ? {
            record: {
              at,
              source: "compaction",
              provider,
              model,
              input,
              output,
              cacheRead,
              cacheWrite,
            },
          }
        : {}),
    };
  }
  if (entry.type !== "message") return { mode, ...(currentModel ? { model: currentModel } : {}) };
  const message = entry.message;
  if (message?.role === "user") return { mode: "chat", ...(currentModel ? { model: currentModel } : {}) };
  if (message?.role !== "assistant") return { mode, ...(currentModel ? { model: currentModel } : {}) };
  const provider = typeof message.provider === "string" ? message.provider : "";
  const model = typeof message.model === "string" ? message.model : "";
  if (!provider || !model) return { mode, ...(currentModel ? { model: currentModel } : {}) };
  const nextModel: SessionModel = { provider, model };
  const at = typeof message.timestamp === "number" ? message.timestamp : Date.parse(String(message.timestamp ?? entry.timestamp ?? ""));
  if (!Number.isFinite(at)) return { mode, model: nextModel };
  const usage = message.usage ?? {};
  return {
    mode,
    model: nextModel,
    record: {
      at,
      source: defaultSource === "chat" ? mode : defaultSource,
      provider,
      model,
      input: num(usage.input),
      output: num(usage.output),
      cacheRead: num(usage.cacheRead),
      cacheWrite: num(usage.cacheWrite),
    },
  };
}

/** 从 start 字节起流式读完整的行并直接按 30 分钟 UTC 槽位累加，原始记录读完即丢。 */
async function readUsageBuckets(
  file: string,
  start: number,
  defaultSource: UsageSource,
  startMode: FileMode,
  startModel?: SessionModel,
  since?: number,
): Promise<{ offset: number; deltas: DeltaBucket[]; mode: FileMode; model?: SessionModel }> {
  const deltas = new Map<string, DeltaBucket>();
  let mode = startMode;
  let model = startModel;
  let pending: Buffer = Buffer.alloc(0);
  let read = start;
  for await (const chunk of createReadStream(file, { start })) {
    const buffer = chunk as Buffer;
    read += buffer.length;
    pending = pending.length ? Buffer.concat([pending, buffer]) : buffer;
    let from = 0;
    for (let at = pending.indexOf(0x0a); at !== -1; at = pending.indexOf(0x0a, from)) {
      const line = pending.toString("utf8", from, at);
      from = at + 1;
      const parsed = readLine(line, defaultSource, mode, model);
      mode = parsed.mode;
      model = parsed.model;
      const record = parsed.record;
      if (!record || (since !== undefined && record.at < since)) continue;
      const slot = Math.floor(record.at / SLOT_MS);
      const key = `${slot}\u0000${record.source}\u0000${record.provider}\u0000${record.model}`;
      let bucket = deltas.get(key);
      if (!bucket) {
        bucket = {
          slot,
          source: record.source,
          provider: record.provider,
          model: record.model,
          requests: 0,
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
        };
        deltas.set(key, bucket);
      }
      bucket.requests += 1;
      bucket.input += record.input;
      bucket.output += record.output;
      bucket.cacheRead += record.cacheRead;
      bucket.cacheWrite += record.cacheWrite;
    }
    pending = pending.subarray(from);
  }
  return { offset: read - pending.length, deltas: [...deltas.values()], mode, ...(model ? { model } : {}) };
}

function readBackgroundLine(line: string): UsageRecord | undefined {
  if (!line.trim()) return undefined;
  try {
    const raw = JSON.parse(line) as Record<string, unknown>;
    const source = raw.source;
    const at = typeof raw.at === "string" ? Date.parse(raw.at) : NaN;
    if (!BG_SOURCES.has(String(source)) || typeof raw.assistantId !== "string" || typeof raw.provider !== "string" || typeof raw.model !== "string" || !Number.isFinite(at)) {
      return undefined;
    }
    return {
      at,
      source: source as UsageSource,
      assistantId: raw.assistantId,
      provider: raw.provider,
      model: raw.model,
      input: num(raw.input),
      output: num(raw.output),
      cacheRead: num(raw.cacheRead),
      cacheWrite: num(raw.cacheWrite),
    };
  } catch {
    return undefined;
  }
}

async function readBackgroundBuckets(file: string, start: number): Promise<{ offset: number; deltas: DeltaBucket[] }> {
  const deltas = new Map<string, DeltaBucket>();
  let pending: Buffer = Buffer.alloc(0);
  let read = start;
  for await (const chunk of createReadStream(file, { start })) {
    const buffer = chunk as Buffer;
    read += buffer.length;
    pending = pending.length ? Buffer.concat([pending, buffer]) : buffer;
    let from = 0;
    for (let at = pending.indexOf(0x0a); at !== -1; at = pending.indexOf(0x0a, from)) {
      const line = pending.toString("utf8", from, at);
      from = at + 1;
      const record = readBackgroundLine(line);
      if (!record?.assistantId) continue;
      const slot = Math.floor(record.at / SLOT_MS);
      const key = `${slot}\u0000${record.assistantId}\u0000${record.source}\u0000${record.provider}\u0000${record.model}`;
      let bucket = deltas.get(key);
      if (!bucket) {
        bucket = {
          slot,
          assistantId: record.assistantId,
          source: record.source,
          provider: record.provider,
          model: record.model,
          requests: 0,
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
        };
        deltas.set(key, bucket);
      }
      bucket.requests += 1;
      bucket.input += record.input;
      bucket.output += record.output;
      bucket.cacheRead += record.cacheRead;
      bucket.cacheWrite += record.cacheWrite;
    }
    pending = pending.subarray(from);
  }
  return { offset: read - pending.length, deltas: [...deltas.values()] };
}

function mergeFileBuckets(
  existing: number[],
  deltas: DeltaBucket[],
  sources: StringTable<UsageSource>,
  providers: StringTable,
  models: StringTable,
): number[] {
  if (!deltas.length) return existing;
  const out = existing.slice();
  const index = new Map<string, number>();
  for (let i = 0; i < out.length; i += FILE_STRIDE) {
    index.set(`${out[i]}\u0000${out[i + 1]}\u0000${out[i + 2]}\u0000${out[i + 3]}`, i);
  }
  for (const d of deltas) {
    const src = sources.id(d.source);
    const prov = providers.id(d.provider);
    const mod = models.id(d.model);
    const key = `${d.slot}\u0000${src}\u0000${prov}\u0000${mod}`;
    const at = index.get(key);
    if (at !== undefined) {
      out[at + 4]! += d.requests;
      out[at + 5]! += d.input;
      out[at + 6]! += d.output;
      out[at + 7]! += d.cacheRead;
      out[at + 8]! += d.cacheWrite;
    } else {
      index.set(key, out.length);
      out.push(d.slot, src, prov, mod, d.requests, d.input, d.output, d.cacheRead, d.cacheWrite);
    }
  }
  return out;
}

function mergeBgBuckets(
  existing: number[],
  deltas: DeltaBucket[],
  assistants: StringTable,
  sources: StringTable<UsageSource>,
  providers: StringTable,
  models: StringTable,
): number[] {
  if (!deltas.length) return existing;
  const out = existing.slice();
  const index = new Map<string, number>();
  for (let i = 0; i < out.length; i += BG_STRIDE) {
    index.set(`${out[i]}\u0000${out[i + 1]}\u0000${out[i + 2]}\u0000${out[i + 3]}\u0000${out[i + 4]}`, i);
  }
  for (const d of deltas) {
    if (!d.assistantId) continue;
    const asst = assistants.id(d.assistantId);
    const src = sources.id(d.source);
    const prov = providers.id(d.provider);
    const mod = models.id(d.model);
    const key = `${d.slot}\u0000${asst}\u0000${src}\u0000${prov}\u0000${mod}`;
    const at = index.get(key);
    if (at !== undefined) {
      out[at + 5]! += d.requests;
      out[at + 6]! += d.input;
      out[at + 7]! += d.output;
      out[at + 8]! += d.cacheRead;
      out[at + 9]! += d.cacheWrite;
    } else {
      index.set(key, out.length);
      out.push(d.slot, asst, src, prov, mod, d.requests, d.input, d.output, d.cacheRead, d.cacheWrite);
    }
  }
  return out;
}

function formatDay(ms: number, timezone: string): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
}

function shiftDay(day: string, deltaDays: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + deltaDays * 86_400_000).toISOString().slice(0, 10);
}

/** 30 分钟 UTC 槽位 → 设置时区下的日期（同一 30 分钟槽内本地日期恒定，缓存省掉重复的时区换算）。 */
function slotToDayKeyer(timezone: string): (slot: number) => string {
  const format = new Intl.DateTimeFormat("sv-SE", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" });
  const memo = new Map<number, string>();
  return (slot) => {
    const hit = memo.get(slot);
    if (hit) return hit;
    const day = format.format(new Date(slot * SLOT_MS));
    memo.set(slot, day);
    return day;
  };
}

/** 所有任务的会话目录：在的助手和归档的助手都算。 */
function jobSessionDirs(home: string): string[] {
  const out: string[] = [];
  const roots = [
    ...listSubdirs(join(home, "assistants")).map((id) => join(home, "assistants", id, "jobs")),
    ...listSubdirs(join(home, "archive", "assistants")).map((folder) => join(home, "archive", "assistants", folder, "jobs")),
  ];
  for (const root of roots) for (const id of listSubdirs(root)) out.push(join(root, id));
  return out;
}

function readJson(path: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function modelIdFromRef(ref: string | undefined): string | undefined {
  if (!ref) return undefined;
  const trimmed = ref.trim();
  if (!trimmed) return undefined;
  const slash = trimmed.indexOf("/");
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

function configuredModelIds(settings: Settings): string[] {
  const out: string[] = [];
  const push = (ref: string | undefined) => {
    const id = modelIdFromRef(ref);
    if (id) out.push(id);
  };
  for (const entry of settings.models.roster) push(entry.ref);
  push(settings.models.conversation.ref);
  push(settings.models.work.ref);
  for (const pick of Object.values(configuredBackgroundModels(settings.models))) push(pick.ref);
  return out;
}

function modelPrice(id: string, table: Record<string, TokenPrice>, overrides: Record<string, TokenPrice>): UsageModelPrice | null {
  const custom = Object.hasOwn(overrides, id) ? overrides[id] : undefined;
  const base = Object.hasOwn(table, id) ? table[id] : undefined;
  if (custom && base) return { price: custom, custom: true, default: base };
  if (custom) return { price: custom, custom: true };
  return base ? { price: base, custom: false } : null;
}

function isValidNumberArray(raw: unknown, stride: number): raw is number[] {
  if (!Array.isArray(raw) || raw.length % stride !== 0) return false;
  for (let i = 0; i < raw.length; i += 1) {
    if (typeof raw[i] !== "number" || !Number.isFinite(raw[i])) return false;
  }
  return true;
}

/**
 * 消耗统计：扫出全部会话文件（助手对话、助手话题、归档助手的对话、群会话、任务的会话），
 * 读到就按 30 分钟 UTC 槽位累加进桶，并把汇总结果与文件读取位置原子存盘到 HOB_HOME/cache/usage-rollup.json。
 */
export class UsageService {
  private files = new Map<string, CachedFile>();
  private assistants = new Map<string, UsageAssistant>();
  private sources = new StringTable<UsageSource>();
  private providers = new StringTable();
  private models = new StringTable();
  private bgAssistants = new StringTable();
  private background: CachedBackground = { size: 0, mtimeMs: 0, offset: 0, buckets: [] };
  private cacheLoaded = false;
  private cachePersisted = false;
  private scanning?: Promise<void>;
  /** 读过几次会话文件（文件没变时不该再读，测试用它看这条） */
  reads = 0;

  constructor(
    private readonly options: {
      home: string;
      store: Store;
      settings: SettingsStore;
      prices: PriceTable;
      /** models.dev 数据拉到或更新以后（供应商插件模型要按新的上限重新注册） */
      onPricesLoaded?: () => Promise<void>;
    },
  ) {}

  private get cachePath(): string {
    return join(cacheDir(this.options.home), CACHE_FILE);
  }

  /**
   * 启动后先扫一遍会话文件；服务不等它。
   * models.dev 数据启动时拉一次，之后每 6 小时看一眼（一天内拉过就不拉）。
   */
  warmup(): void {
    void this.scan().catch(() => {});
    const loadPrices = () => void this.options.prices.ensure().then(() => this.options.onPricesLoaded?.()).catch(() => {});
    loadPrices();
    setInterval(loadPrices, 6 * 3600_000).unref();
  }

  async view(options?: { range?: UsageRange; now?: number }): Promise<UsageView> {
    await this.scan();
    await this.options.prices.ensure();
    const timezone = this.options.settings.settings.general.timezone;
    const range = options?.range;
    const granularity: UsageGranularity = range === "all" ? "month" : "day";
    const nowMs = options?.now ?? Date.now();
    const today = formatDay(nowMs, timezone);
    const rangeDays = range === "today" ? 1 : range === "week" ? 7 : range === "month" ? 30 : 0;
    const startDay = rangeDays ? shiftDay(today, -(rangeDays - 1)) : "";
    const prevStartDay = rangeDays ? shiftDay(today, -(rangeDays * 2 - 1)) : "";
    const heatStartDay = shiftDay(today, -364);
    // range 为 today / week / month 时不需要 firstDay，可直接跳过早于 365 天热力图的历史桶
    const minSlot = rangeDays
      ? Math.floor((Date.parse(`${heatStartDay}T00:00:00Z`) - 15 * 3_600_000) / SLOT_MS)
      : Number.NEGATIVE_INFINITY;

    const dayOf = slotToDayKeyer(timezone);
    const { fetchedAt, error, prices: priceTable } = this.options.prices.table();
    const overrides = this.options.settings.settings.usage?.prices ?? {};
    const resolvedPriceCache = new Map<string, TokenPrice | null>();
    const getPrice = (modelId: string): TokenPrice | null => {
      if (resolvedPriceCache.has(modelId)) return resolvedPriceCache.get(modelId)!;
      const mp = modelPrice(modelId, priceTable, overrides);
      const price = mp ? mp.price : null;
      resolvedPriceCache.set(modelId, price);
      return price;
    };

    const rows = new Map<string, UsageRow>();
    const heatmapMap = new Map<string, UsageHeatmapDay>();
    let previousRequests = 0;
    let firstDay: string | undefined;

    const accumulate = (
      slot: number,
      assistantId: string,
      source: UsageSource,
      provider: string,
      model: string,
      requests: number,
      input: number,
      output: number,
      cacheRead: number,
      cacheWrite: number,
    ) => {
      if (slot < minSlot) return;
      const day = dayOf(slot);
      if (!firstDay || day < firstDay) firstDay = day;

      if (range !== undefined && day >= heatStartDay && day <= today) {
        let heat = heatmapMap.get(day);
        if (!heat) {
          heat = { day, requests: 0, tokens: 0, cost: 0 };
          heatmapMap.set(day, heat);
        }
        heat.requests += requests;
        heat.tokens += input + cacheRead + cacheWrite + output;
        const price = getPrice(model);
        if (price) {
          heat.cost += (input * price.input + output * price.output + cacheRead * price.cacheRead + cacheWrite * price.cacheWrite) / 1e6;
        }
      }

      if (rangeDays > 0) {
        if (day >= prevStartDay && day < startDay) {
          previousRequests += requests;
          return;
        }
        if (day < startDay) return;
      }

      const bucketDay = granularity === "month" ? day.slice(0, 7) : day;
      const key = `${bucketDay}\u0000${assistantId}\u0000${source}\u0000${provider}\u0000${model}`;
      let row = rows.get(key);
      if (!row) {
        row = { day: bucketDay, assistantId, source, provider, model, requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
        rows.set(key, row);
      }
      row.requests += requests;
      row.input += input;
      row.output += output;
      row.cacheRead += cacheRead;
      row.cacheWrite += cacheWrite;
    };

    for (const file of this.files.values()) {
      const b = file.buckets;
      for (let i = 0; i < b.length; i += FILE_STRIDE) {
        const source = this.sources.get(b[i + 1]!);
        const provider = this.providers.get(b[i + 2]!);
        const model = this.models.get(b[i + 3]!);
        if (!source || provider === undefined || model === undefined) continue;
        accumulate(b[i]!, file.assistantId, source, provider, model, b[i + 4]!, b[i + 5]!, b[i + 6]!, b[i + 7]!, b[i + 8]!);
      }
    }

    const bg = this.background.buckets;
    for (let i = 0; i < bg.length; i += BG_STRIDE) {
      const assistantId = this.bgAssistants.get(bg[i + 1]!);
      const source = this.sources.get(bg[i + 2]!);
      const provider = this.providers.get(bg[i + 3]!);
      const model = this.models.get(bg[i + 4]!);
      if (!assistantId || !source || provider === undefined || model === undefined) continue;
      accumulate(bg[i]!, assistantId, source, provider, model, bg[i + 5]!, bg[i + 6]!, bg[i + 7]!, bg[i + 8]!, bg[i + 9]!);
    }

    const sortedRows = [...rows.values()].sort(
      (a, b) => a.day.localeCompare(b.day) || a.assistantId.localeCompare(b.assistantId) || a.source.localeCompare(b.source) || a.model.localeCompare(b.model),
    );

    const neededModels = new Set<string>();
    for (const row of sortedRows) neededModels.add(row.model);
    for (const id of configuredModelIds(this.options.settings.settings)) neededModels.add(id);
    for (const id of Object.keys(overrides)) neededModels.add(id);

    const models: Record<string, UsageModelPrice> = {};
    for (const id of neededModels) {
      const price = modelPrice(id, priceTable, overrides);
      if (price) models[id] = price;
    }

    const prices: UsagePrices = { updatedAt: fetchedAt, error, models };

    return {
      timezone,
      ...(range !== undefined ? { range } : {}),
      granularity,
      rows: sortedRows,
      assistants: [...this.assistants.values()],
      prices,
      ...(range !== undefined ? { heatmap: [...heatmapMap.values()].sort((a, b) => a.day.localeCompare(b.day)) } : {}),
      ...(rangeDays > 0 ? { previousRequests } : {}),
      ...(range === "all" && firstDay ? { firstDay } : {}),
    };
  }

  /** 一个模型现在的单价（`PUT /api/usage/price` 的返回用）。 */
  async priceOf(model: string): Promise<UsageModelPrice | null> {
    await this.options.prices.ensure();
    return modelPrice(model, this.options.prices.table().prices, this.options.settings.settings.usage?.prices ?? {});
  }

  private async scan(): Promise<void> {
    this.scanning ??= this.doScan().finally(() => {
      this.scanning = undefined;
    });
    await this.scanning;
  }

  private loadCache(): void {
    this.cacheLoaded = true;
    const path = this.cachePath;
    if (!existsSync(path)) return;
    let raw: Partial<RollupCachePayload>;
    try {
      raw = JSON.parse(readFileSync(path, "utf8")) as Partial<RollupCachePayload>;
    } catch {
      return;
    }
    if (
      raw.version !== CACHE_VERSION
      || !Array.isArray(raw.sources)
      || !Array.isArray(raw.providers)
      || !Array.isArray(raw.models)
      || !raw.files
      || typeof raw.files !== "object"
      || Array.isArray(raw.files)
    ) {
      return;
    }
    if (!raw.sources.every((s) => typeof s === "string" && VALID_SOURCES.has(s))) return;
    if (!raw.providers.every((p) => typeof p === "string")) return;
    if (!raw.models.every((m) => typeof m === "string")) return;

    const sources = new StringTable<UsageSource>(raw.sources);
    const providers = new StringTable(raw.providers);
    const models = new StringTable(raw.models);
    const files = new Map<string, CachedFile>();

    for (const [rel, entry] of Object.entries(raw.files)) {
      if (!entry || typeof entry !== "object") return;
      if (
        typeof entry.size !== "number"
        || typeof entry.mtimeMs !== "number"
        || typeof entry.offset !== "number"
        || typeof entry.assistantId !== "string"
        || typeof entry.assistantName !== "string"
        || !VALID_SOURCES.has(String(entry.source))
        || !isFileMode(entry.mode)
        || !isValidNumberArray(entry.buckets, FILE_STRIDE)
      ) {
        return;
      }
      for (let i = 0; i < entry.buckets.length; i += FILE_STRIDE) {
        if (
          entry.buckets[i + 1]! < 0 || entry.buckets[i + 1]! >= sources.list.length
          || entry.buckets[i + 2]! < 0 || entry.buckets[i + 2]! >= providers.list.length
          || entry.buckets[i + 3]! < 0 || entry.buckets[i + 3]! >= models.list.length
        ) {
          return;
        }
      }
      const model = entry.model && typeof entry.model.provider === "string" && typeof entry.model.model === "string"
        ? { provider: entry.model.provider, model: entry.model.model }
        : undefined;
      files.set(join(this.options.home, rel), {
        size: entry.size,
        mtimeMs: entry.mtimeMs,
        offset: entry.offset,
        assistantId: entry.assistantId,
        assistantName: entry.assistantName,
        source: entry.source,
        ...(typeof entry.since === "number" && Number.isFinite(entry.since) ? { since: entry.since } : {}),
        mode: entry.mode,
        ...(model ? { model } : {}),
        buckets: entry.buckets,
      });
    }

    let bgAssistants = new StringTable();
    let background: CachedBackground = { size: 0, mtimeMs: 0, offset: 0, buckets: [] };
    if (raw.background) {
      const b = raw.background;
      if (
        typeof b.size !== "number"
        || typeof b.mtimeMs !== "number"
        || typeof b.offset !== "number"
        || !Array.isArray(b.assistants)
        || !b.assistants.every((a) => typeof a === "string")
        || !isValidNumberArray(b.buckets, BG_STRIDE)
      ) {
        return;
      }
      for (let i = 0; i < b.buckets.length; i += BG_STRIDE) {
        if (
          b.buckets[i + 1]! < 0 || b.buckets[i + 1]! >= b.assistants.length
          || b.buckets[i + 2]! < 0 || b.buckets[i + 2]! >= sources.list.length
          || b.buckets[i + 3]! < 0 || b.buckets[i + 3]! >= providers.list.length
          || b.buckets[i + 4]! < 0 || b.buckets[i + 4]! >= models.list.length
        ) {
          return;
        }
      }
      bgAssistants = new StringTable(b.assistants);
      background = { size: b.size, mtimeMs: b.mtimeMs, offset: b.offset, buckets: b.buckets };
    }

    this.sources = sources;
    this.providers = providers;
    this.models = models;
    this.files = files;
    this.bgAssistants = bgAssistants;
    this.background = background;
    this.cachePersisted = true;
  }

  private saveCache(): void {
    const files: Record<string, SerializedCacheFile> = {};
    for (const [absPath, entry] of this.files.entries()) {
      files[relative(this.options.home, absPath)] = {
        size: entry.size,
        mtimeMs: entry.mtimeMs,
        offset: entry.offset,
        assistantId: entry.assistantId,
        assistantName: entry.assistantName,
        source: entry.source,
        ...(entry.since !== undefined ? { since: entry.since } : {}),
        mode: entry.mode,
        ...(entry.model ? { model: entry.model } : {}),
        buckets: entry.buckets,
      };
    }
    const payload: RollupCachePayload = {
      version: CACHE_VERSION,
      sources: this.sources.list,
      providers: this.providers.list,
      models: this.models.list,
      files,
      ...(this.background.size > 0 || this.background.buckets.length > 0
        ? {
            background: {
              size: this.background.size,
              mtimeMs: this.background.mtimeMs,
              offset: this.background.offset,
              assistants: this.bgAssistants.list,
              buckets: this.background.buckets,
            },
          }
        : {}),
    };
    const path = this.cachePath;
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(payload));
    renameSync(tmp, path);
    this.cachePersisted = true;
  }

  private async doScan(): Promise<void> {
    if (!this.cacheLoaded) {
      this.loadCache();
    } else if (this.cachePersisted && !existsSync(this.cachePath)) {
      // 运行期间缓存被删掉：清空内存桶并从源会话文件重建
      this.files.clear();
      this.background = { size: 0, mtimeMs: 0, offset: 0, buckets: [] };
      this.sources = new StringTable<UsageSource>();
      this.providers = new StringTable();
      this.models = new StringTable();
      this.bgAssistants = new StringTable();
      this.cachePersisted = false;
    }

    const home = this.options.home;
    const seen = new Set<string>();
    const assistants = new Map<string, UsageAssistant>();
    let dirty = false;

    for (const id of listSubdirs(join(home, "assistants"))) {
      const file = join(home, "assistants", id, "router.jsonl");
      const hasRouter = isFilePath(file);
      const topics = listSubdirs(join(home, "assistants", id, "topics"))
        .map((tid) => join(home, "assistants", id, "topics", tid, "router.jsonl"))
        .filter((path) => isFilePath(path));
      const feeds = listFiles(join(home, "assistants", id, "feed")).filter((entry) => entry.endsWith(".jsonl"));
      if (!hasRouter && !topics.length && !feeds.length) continue;
      const name = this.options.store.assistant(id)?.name ?? id;
      assistants.set(id, { id, name, archived: false });
      if (hasRouter && await this.sync({ file, assistantId: id, assistantName: name, source: "chat" }, seen)) dirty = true;
      for (const topicFile of topics) {
        if (await this.sync({ file: topicFile, assistantId: id, assistantName: name, source: "chat" }, seen)) dirty = true;
      }
      // 动态每一轮的会话单独一份：用量算动态，不算对话
      for (const feed of feeds) {
        if (await this.sync({ file: join(home, "assistants", id, "feed", feed), assistantId: id, assistantName: name, source: "feed" }, seen)) dirty = true;
      }
    }

    const archiveRoot = join(home, "archive", "assistants");
    for (const folder of listSubdirs(archiveRoot)) {
      const file = join(archiveRoot, folder, "router.jsonl");
      const hasRouter = isFilePath(file);
      const topics = listSubdirs(join(archiveRoot, folder, "topics"))
        .map((tid) => join(archiveRoot, folder, "topics", tid, "router.jsonl"))
        .filter((path) => isFilePath(path));
      const feeds = listFiles(join(archiveRoot, folder, "feed")).filter((entry) => entry.endsWith(".jsonl"));
      if (!hasRouter && !topics.length && !feeds.length) continue;
      // 归档目录名是 <助手 id>-<归档时间>，id 从归档里的档案读
      const profile = readJson(join(archiveRoot, folder, "profile.json"));
      const id = typeof profile?.id === "string" && profile.id ? profile.id : folder;
      const name = typeof profile?.name === "string" && profile.name ? profile.name : id;
      if (!assistants.has(id)) assistants.set(id, { id, name, archived: true });
      if (hasRouter && await this.sync({ file, assistantId: id, assistantName: name, source: "chat" }, seen)) dirty = true;
      for (const topicFile of topics) {
        if (await this.sync({ file: topicFile, assistantId: id, assistantName: name, source: "chat" }, seen)) dirty = true;
      }
      for (const feed of feeds) {
        if (await this.sync({ file: join(archiveRoot, folder, "feed", feed), assistantId: id, assistantName: name, source: "feed" }, seen)) dirty = true;
      }
    }

    // 群会话（groups/<gid>/members/<aid>.jsonl，归档群也算）：记在成员助手名下，算对话
    const groupRoots = [
      ...listSubdirs(join(home, "groups")).map((gid) => ({ root: join(home, "groups", gid), archived: false })),
      ...listSubdirs(join(home, "archive", "groups")).map((folder) => ({ root: join(home, "archive", "groups", folder), archived: true })),
    ];
    for (const { root: dir } of groupRoots) {
      for (const file of listFiles(join(dir, "members"))) {
        if (!file.endsWith(".jsonl")) continue;
        const path = join(dir, "members", file);
        const assistantId = file.slice(0, -".jsonl".length);
        const live = this.options.store.assistant(assistantId);
        const name = assistants.get(assistantId)?.name ?? live?.name ?? assistantId;
        if (!assistants.has(assistantId)) assistants.set(assistantId, { id: assistantId, name, archived: !live });
        if (await this.sync({ file: path, assistantId, assistantName: name, source: "chat" }, seen)) dirty = true;
      }
    }

    for (const jobDir of jobSessionDirs(home)) {
      const file = join(jobDir, "worker.jsonl");
      if (!isFilePath(file)) continue;
      const cached = this.files.get(file);
      const job = cached ? undefined : this.options.store.job(basename(jobDir));
      const assistantId = cached?.assistantId ?? job?.assistantId;
      if (!assistantId) continue;
      const live = this.options.store.assistant(assistantId);
      const name = live?.name ?? cached?.assistantName ?? job?.assistantName ?? assistantId;
      if (!assistants.has(assistantId)) assistants.set(assistantId, { id: assistantId, name, archived: !live });
      if (await this.sync({ file, assistantId, assistantName: name, source: "job" }, seen)) dirty = true;
      for (const sediment of listFiles(join(jobDir, "sediment"))) {
        if (sediment.endsWith(".jsonl")) {
          const since = Number(sediment.slice(0, -".jsonl".length));
          if (await this.sync({ file: join(jobDir, "sediment", sediment), assistantId, assistantName: name, source: "sediment", since }, seen)) {
            dirty = true;
          }
        }
      }
    }

    for (const file of [...this.files.keys()]) {
      if (!seen.has(file)) {
        this.files.delete(file);
        dirty = true;
      }
    }

    if (await this.syncBackground(assistants)) dirty = true;
    this.assistants = assistants;

    if (dirty || (!this.cachePersisted && (this.files.size > 0 || this.background.buckets.length > 0))) {
      try {
        this.saveCache();
      } catch (error) {
        console.error("写入消耗缓存失败：", error instanceof Error ? error.message : String(error));
      }
    }
  }

  /** 后台功能单独调模型的用量（推荐提问、首页推荐、话题起名、头像标志物、头像构思）：增量读入并按槽位累加。 */
  private async syncBackground(assistants: Map<string, UsageAssistant>): Promise<boolean> {
    const file = backgroundUsageFile(this.options.home);
    let stat;
    try {
      stat = statSync(file);
    } catch {
      if (this.background.size === 0 && this.background.buckets.length === 0) return false;
      this.background = { size: 0, mtimeMs: 0, offset: 0, buckets: [] };
      return true;
    }
    if (stat.size === this.background.size && stat.mtimeMs === this.background.mtimeMs) {
      this.collectBackgroundAssistants(assistants);
      return false;
    }
    const appendFrom = stat.size > this.background.size ? this.background.offset : 0;
    let parsed;
    try {
      parsed = await readBackgroundBuckets(file, appendFrom);
    } catch {
      this.collectBackgroundAssistants(assistants);
      return false;
    }
    const baseBuckets = appendFrom ? this.background.buckets : [];
    const buckets = mergeBgBuckets(baseBuckets, parsed.deltas, this.bgAssistants, this.sources, this.providers, this.models);
    this.background = {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      offset: parsed.offset,
      buckets,
    };
    this.collectBackgroundAssistants(assistants);
    return true;
  }

  private collectBackgroundAssistants(assistants: Map<string, UsageAssistant>): void {
    const seenIds = new Set<number>();
    for (let i = 0; i < this.background.buckets.length; i += BG_STRIDE) {
      seenIds.add(this.background.buckets[i + 1]!);
    }
    for (const idx of seenIds) {
      const id = this.bgAssistants.get(idx);
      if (!id || assistants.has(id)) continue;
      const live = this.options.store.assistant(id);
      assistants.set(id, { id, name: live?.name ?? id, archived: !live });
    }
  }

  private async sync(target: Target, seen: Set<string>): Promise<boolean> {
    seen.add(target.file);
    let stat;
    try {
      stat = statSync(target.file);
    } catch {
      return this.files.delete(target.file);
    }
    if (!stat.isFile()) return this.files.delete(target.file);
    const cached = this.files.get(target.file);
    const usable = cached
      && cached.assistantId === target.assistantId
      && cached.source === target.source
      && cached.since === target.since;
    if (usable && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
      if (cached.assistantName !== target.assistantName) {
        cached.assistantName = target.assistantName;
        return true;
      }
      return false;
    }
    // 会话文件只往后写：变长时接着上次的位置读，否则整份重读；主动联系/定时唤醒状态和当前模型也跟着接着上次的状态
    const appendFrom = usable && stat.size > cached.size ? cached.offset : 0;
    let parsed;
    try {
      parsed = await readUsageBuckets(
        target.file,
        appendFrom,
        target.source,
        appendFrom && cached ? cached.mode : "chat",
        appendFrom && cached ? cached.model : undefined,
        target.since,
      );
    } catch {
      return false; // 读不了就留着上次的记录，不当成 0
    }
    this.reads += 1;
    const baseBuckets = appendFrom && cached ? cached.buckets : [];
    const buckets = mergeFileBuckets(baseBuckets, parsed.deltas, this.sources, this.providers, this.models);
    this.files.set(target.file, {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      offset: parsed.offset,
      assistantId: target.assistantId,
      assistantName: target.assistantName,
      source: target.source,
      ...(target.since !== undefined ? { since: target.since } : {}),
      mode: parsed.mode,
      ...(parsed.model ? { model: parsed.model } : {}),
      buckets,
    });
    return true;
  }
}
