// Kioku 原生记忆客户端：配置安全（部署 env 优先 / 0600 原子写）、测连与权限探测、
// 浏览器设备授权代理、稳态 Boot 与 Episodes 分离、每轮召回、按会话保序 turn.end 上报、
// 无状态 MCP JSON-RPC/SSE 调用，以及本地 pi-memory（仅 MEMORY.md）幂等迁入。
//
// 零外部依赖；所有外呼禁止跟随 3xx 重定向，绝不在返回值或日志中泄露 API Key 或上游原始错误体。
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, join } from "node:path";
import { KIOKU_IMPORT_MAX_CHARS, localMemoryIssueText, type LocalMemoryIssue } from "../../../../shared/local-memory.ts";
import type { Locale } from "../../../../shared/i18n.ts";
import type {
  KiokuConnectionInfo,
  KiokuDevicePollResult,
  KiokuDeviceStartResult,
  KiokuImportItem,
  KiokuImportView,
  KiokuTestResult,
  LocalMemoryMigrateResult,
  LocalMemorySummary,
  MemoryConfig,
} from "../../../../shared/types.ts";
import { kiokuDir } from "../../config.ts";
import { isDirectoryPath, isFileEntry } from "../../fs-scan.ts";
import { inContainers } from "../../sandbox/workspace.ts";
import {
  clip,
  clipWithEllipsis,
  errorCodeOf,
  inlineText,
  isRecord,
  isRedirect,
  isSymlinkPath,
  jsonOrNull,
  nonEmpty,
  normalizeBase,
  probeSecureWrite,
  stripControl,
  validateRemoteBaseUrl,
  writeSecureJsonAtomic,
  type RemoteBaseUrlCheck,
} from "../http-utils.ts";
import {
  LOCAL_MEMORY_STREAM_MAX_BYTES,
  parseLocalMemoryEntries,
  readLegacyConvertedMapping,
  readLocalMemoryEntriesForMigration,
  type ParsedLocalMemoryEntry,
} from "./local.ts";

export { clip, parseLocalMemoryEntries, type ParsedLocalMemoryEntry };

// 只存隔离用途的单向摘要。双方能确定账号时，以账号为准（同账号轮换凭据仍可复用历史）。
interface MigrationScope {
  credentialScope: string;
  accountScope?: string;
}

function migrationScope(config: ResolvedKiokuConfig): MigrationScope {
  return {
    credentialScope: sha256(`kioku-import:v1\0${config.baseUrl}\0${config.keyHash}`),
    accountScope: config.profile?.accountScope,
  };
}

function sameScope(record: MigratedRecord, scope?: MigrationScope): boolean {
  // v1 旧账没有账号标识，保留原先的地址匹配规则。
  if (!record.scope || !scope) return true;
  if (record.scope.accountScope && scope.accountScope) return record.scope.accountScope === scope.accountScope;
  return record.scope.credentialScope === scope.credentialScope;
}

function validScope(value: unknown): value is MigrationScope {
  const digest = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
  return isRecord(value) && digest(value.credentialScope) && (value.accountScope === undefined || digest(value.accountScope));
}

export interface MigratedRecord {
  scope?: MigrationScope;
  hash: string;
  migratedAt: string;
  baseUrl?: string;
  entryKey?: string;
}

export interface MigratedFile {
  version: 1;
  items: MigratedRecord[];
}

const LOCAL_IMPORT_MAX_BYTES = 256 * 1024;
const KIOKU_PROFILE_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

/** 本机原有的 Kioku 配置目录（启动时记下的原值，没设过就用 $XDG_CONFIG_HOME/kioku 或 ~/.config/kioku）。 */
export function localKiokuConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const saved = typeof env.HOB_LOCAL_KIOKU_CONFIG_DIR === "string" ? env.HOB_LOCAL_KIOKU_CONFIG_DIR.trim() : "";
  if (saved) return saved;
  const xdg = typeof env.XDG_CONFIG_HOME === "string" ? env.XDG_CONFIG_HOME.trim() : "";
  return join(xdg || join(homedir(), ".config"), "kioku");
}

function readLocalImportJson(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const raw = readFileSync(path, "utf8");
    if (Buffer.byteLength(raw, "utf8") > LOCAL_IMPORT_MAX_BYTES) return undefined;
    const parsed = jsonOrNull(raw);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** 读本机 ~/.config/kioku 下的 *.json 配置（只读、跳过符号链接与 *-tools.json 缓存，永不回显明文 Key）。 */
export function readLocalKiokuConnections(configDir: string): {
  view: KiokuImportView;
  entries: Map<string, { baseUrl: string; apiKey?: string }>;
} {
  const entries = new Map<string, { baseUrl: string; apiKey?: string }>();
  const items: KiokuImportItem[] = [];
  if (!existsSync(configDir)) {
    return { view: { source: configDir, found: false, items: [] }, entries };
  }
  try {
    if (!isDirectoryPath(configDir, { followSymlinks: false })) {
      return { view: { source: configDir, found: false, items: [] }, entries };
    }
    const dirEntries = readdirSync(configDir, { withFileTypes: true });
    for (const dirent of dirEntries) {
      if (!dirent.name.endsWith(".json") || dirent.name.endsWith("-tools.json")) continue;
      const profile = dirent.name.slice(0, -5);
      if (!KIOKU_PROFILE_NAME.test(profile)) continue;
      if (!isFileEntry(configDir, dirent, { followSymlinks: false })) continue;
      const file = join(configDir, dirent.name);
      const document = readLocalImportJson(file);
      if (!document) continue;
      const rawUrl =
        (typeof document.serverUrl === "string" ? document.serverUrl.trim() : "") ||
        (typeof document.base_url === "string" ? document.base_url.trim() : "");
      const baseUrl = rawUrl.replace(/\/+$/, "");
      if (!baseUrl) continue;
      const apiKey =
        (typeof document.apiKey === "string" ? document.apiKey.trim() : "") ||
        (typeof document.api_key === "string" ? document.api_key.trim() : "");
      items.push({ profile, baseUrl, keyPresent: apiKey !== "" });
      entries.set(profile, { baseUrl, ...(apiKey ? { apiKey } : {}) });
    }
  } catch {
    return { view: { source: configDir, found: false, items: [] }, entries };
  }
  items.sort((a, b) => {
    if (a.profile === "hob" && b.profile !== "hob") return -1;
    if (b.profile === "hob" && a.profile !== "hob") return 1;
    return a.profile.localeCompare(b.profile);
  });
  return {
    view: {
      source: configDir,
      found: items.length > 0,
      items,
    },
    entries,
  };
}

/** 本机 Kioku 配置的页面视图（不带明文 API Key）。 */
export function readLocalKioku(configDir: string): KiokuImportView {
  return readLocalKiokuConnections(configDir).view;
}

export function readMigratedLocalFile(home: string): MigratedFile {
  const dir = kiokuDir(home);
  const path = join(dir, "migrated-local.json");
  if (isSymlinkPath(dir) || isSymlinkPath(path)) return { version: 1, items: [] };
  try {
    const parsed = jsonOrNull(readFileSync(path, "utf8"));
    if (!isRecord(parsed) || !Array.isArray(parsed.items)) return { version: 1, items: [] };
    const items: MigratedRecord[] = [];
    for (const item of parsed.items) {
      if (!isRecord(item) || typeof item.hash !== "string" || !item.hash) continue;
      if (item.scope !== undefined && !validScope(item.scope)) continue;
      items.push({
        ...(item.scope ? { scope: item.scope } : {}),
        hash: item.hash,
        migratedAt: typeof item.migratedAt === "string" ? item.migratedAt : "",
        ...(typeof item.baseUrl === "string" && item.baseUrl ? { baseUrl: item.baseUrl } : {}),
        ...(typeof item.entryKey === "string" && item.entryKey ? { entryKey: item.entryKey } : {}),
      });
    }
    return { version: 1, items };
  } catch {
    return { version: 1, items: [] };
  }
}

/**
 * 严格解析迁移标记文档：只接受本模块写出的 MigratedFile（version=1 且 items 是记录数组），
 * 数组里任意一条不合规都视为损坏。readMigratedLocalFile 面向只读统计会跳过坏记录，迁入预检不能沿用
 * 这种宽松规则：合法 JSON 的 {}、{"version":1} 或 {"items":{}} 都会被当成「零条已迁」，
 * 接着调用远端 kioku_create 重复创建已有记忆。
 */
function parseMigratedLocalFileStrict(raw: string): MigratedFile | undefined {
  const parsed = jsonOrNull(raw);
  if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.items)) return undefined;
  const items: MigratedRecord[] = [];
  for (const item of parsed.items) {
    if (!isRecord(item) || typeof item.hash !== "string" || !item.hash) return undefined;
    if (item.migratedAt !== undefined && typeof item.migratedAt !== "string") return undefined;
    if (item.baseUrl !== undefined && (typeof item.baseUrl !== "string" || !item.baseUrl)) return undefined;
    if (item.entryKey !== undefined && (typeof item.entryKey !== "string" || !item.entryKey)) return undefined;
    if (item.scope !== undefined && !validScope(item.scope)) return undefined;
    items.push({
      ...(item.scope ? { scope: item.scope } : {}),
      hash: item.hash,
      migratedAt: typeof item.migratedAt === "string" ? item.migratedAt : "",
      ...(typeof item.baseUrl === "string" && item.baseUrl ? { baseUrl: item.baseUrl } : {}),
      ...(typeof item.entryKey === "string" && item.entryKey ? { entryKey: item.entryKey } : {}),
    });
  }
  return { version: 1, items };
}

function matchesBaseUrl(item: MigratedRecord, baseUrl: string | null): boolean {
  return !baseUrl || !item.baseUrl || item.baseUrl === baseUrl;
}

export function isLocalEntryMigrated(
  records: readonly MigratedRecord[],
  hash: string,
  baseUrl: string | null,
  entryKey?: string,
  scope?: MigrationScope,
): boolean {
  return records.some((item) => item.entryKey === entryKey && item.hash === hash && matchesBaseUrl(item, baseUrl) && sameScope(item, scope));
}

function isLegacyBackupCandidate(entry: ParsedLocalMemoryEntry): boolean {
  if (entry.source !== undefined) {
    return entry.source === "legacy:pi-memory" || entry.source === "pi-memory-legacy";
  }
  if (entry.basis !== undefined) {
    return entry.basis === "imported";
  }
  return true;
}

interface PlannedLocalMemoryItem {
  entry: ParsedLocalMemoryEntry;
  entryKey?: string;
  legacySourceHash?: string;
  matched?: {
    record: MigratedRecord;
    needsBackfill: boolean;
  };
}

interface LocalMemoryMigrationPlan {
  items: PlannedLocalMemoryItem[];
  incomplete: boolean;
  incompleteCode?: LocalMemoryIssue;
}

/**
 * 构建按目标（baseUrl）与来源记录（entryKey / legacySourceHash）精确隔离的本地迁移计划：
 * - 以有界分块流式完整读取 MEMORY.md 与旧版备份（不因 2 MB 阈值静默丢弃映射或截断尾部新记录）；
 * - 相同内容片段属于不同笔记时，各自保留独立 entryKey（优先 `id:<m:id>`，无 ID 时按出现序号区分），
 *   并在匹配旧版备份时按 `(section, hash)` 有序队列 1-to-1 绑定到各自来源旧记录；
 * - 任一输入读取不完整时明确标出 `incomplete: true`，阻止静默展示「已全部导入」或错误迁移。
 */
function buildLocalMemoryMigrationPlan(
  home: string,
  records: readonly MigratedRecord[],
  baseUrl: string | null,
  maxBytes = LOCAL_MEMORY_STREAM_MAX_BYTES,
  scope?: MigrationScope,
): LocalMemoryMigrationPlan {
  const readResult = readLocalMemoryEntriesForMigration(home, maxBytes);
  if (readResult.incomplete) {
    return {
      items: [],
      incomplete: true,
      incompleteCode: readResult.incompleteCode,
    };
  }
  const entries = readResult.entries;
  if (!entries.length) {
    return { items: [], incomplete: false };
  }

  const legacyMapping = readLegacyConvertedMapping(home, maxBytes);
  if (legacyMapping.incompleteCode) {
    return {
      items: [],
      incomplete: true,
      incompleteCode: legacyMapping.incompleteCode,
    };
  }

  // 1. 为每条源记录分配稳定的 entryKey（区分分属不同笔记的相同片段）与有序 legacySourceHash
  const seenIds = new Map<string, number>();
  const seenUnidentifiedHashes = new Map<string, number>();
  const sectionQueueCursors = new Map<string, number>();

  const items: PlannedLocalMemoryItem[] = entries.map((entry) => {
    let entryKey: string | undefined;
    if (entry.entryId) {
      const count = seenIds.get(entry.entryId) ?? 0;
      seenIds.set(entry.entryId, count + 1);
      entryKey = count === 0 ? `id:${entry.entryId}` : `id:${entry.entryId}#${count}`;
    } else {
      const count = seenUnidentifiedHashes.get(entry.hash) ?? 0;
      seenUnidentifiedHashes.set(entry.hash, count + 1);
      entryKey = count === 0 ? undefined : `occ:${count}:${entry.hash}`;
    }

    let legacySourceHash: string | undefined;
    if (legacyMapping.bySectionAndHash.size > 0 && isLegacyBackupCandidate(entry)) {
      const key = `${entry.section ?? ""}\0${entry.hash}`;
      const queue = legacyMapping.bySectionAndHash.get(key);
      if (queue) {
        const cursor = sectionQueueCursors.get(key) ?? 0;
        if (cursor < queue.length) {
          legacySourceHash = queue[cursor]!;
          sectionQueueCursors.set(key, cursor + 1);
        }
      }
    }

    return {
      entry,
      ...(entryKey !== undefined ? { entryKey } : {}),
      ...(legacySourceHash !== undefined ? { legacySourceHash } : {}),
    };
  });

  // 2. 按目标地址过滤已迁记录并索引
  const versionsByEntryKey = new Map<string, Map<string, MigratedRecord>>();
  const unkeyedByHash = new Map<string, MigratedRecord[]>();
  const legacySourceRecords = new Map<string, MigratedRecord>();

  for (const rec of records) {
    if (!matchesBaseUrl(rec, baseUrl) || !sameScope(rec, scope)) continue;
    if (rec.entryKey !== undefined) {
      let versions = versionsByEntryKey.get(rec.entryKey);
      if (!versions) {
        versions = new Map();
        versionsByEntryKey.set(rec.entryKey, versions);
      }
      versions.set(rec.hash, rec);
      if (!rec.entryKey.startsWith("id:") && !legacySourceRecords.has(rec.hash)) {
        legacySourceRecords.set(rec.hash, rec);
      }
    } else {
      let bucket = unkeyedByHash.get(rec.hash);
      if (!bucket) {
        bucket = [];
        unkeyedByHash.set(rec.hash, bucket);
      }
      bucket.push(rec);
      if (!legacySourceRecords.has(rec.hash)) {
        legacySourceRecords.set(rec.hash, rec);
      }
    }
  }

  const unkeyedConsumed = new Map<string, number>();
  const consumeUnkeyed = (hash: string): MigratedRecord | undefined => {
    const bucket = unkeyedByHash.get(hash);
    if (!bucket) return undefined;
    const idx = unkeyedConsumed.get(hash) ?? 0;
    if (idx >= bucket.length) return undefined;
    unkeyedConsumed.set(hash, idx + 1);
    return bucket[idx];
  };

  // Pass A：已知来源只匹配该目标下导入过的正文版本。改过正文不能借用别条旧记忆的哈希。
  const withoutKeyHistory: PlannedLocalMemoryItem[] = [];
  for (const item of items) {
    const versions = item.entryKey === undefined ? undefined : versionsByEntryKey.get(item.entryKey);
    if (!versions) {
      withoutKeyHistory.push(item);
      continue;
    }
    const rec = versions.get(item.entry.hash);
    if (rec) item.matched = { record: rec, needsBackfill: false };
  }

  // Pass B：按有序旧版备份映射匹配转换前已导入的来源旧记录
  for (const item of withoutKeyHistory) {
    if (!item.legacySourceHash) continue;
    const rec = legacySourceRecords.get(item.legacySourceHash);
    if (!rec) continue;
    item.matched = { record: rec, needsBackfill: true };
    if (item.legacySourceHash === item.entry.hash && rec.entryKey === undefined) {
      consumeUnkeyed(item.entry.hash);
    }
  }

  // Pass C：按未加键哈希 1-to-1 匹配（兼容转换前旧文件以及备份被删除后的单行旧记录）
  for (const item of withoutKeyHistory) {
    if (item.matched) continue;
    if (item.entryKey === undefined) {
      const rec = consumeUnkeyed(item.entry.hash);
      if (rec) item.matched = { record: rec, needsBackfill: false };
      continue;
    }
    if (item.entryKey.startsWith("id:") && !item.legacySourceHash && isLegacyBackupCandidate(item.entry)) {
      const rec = consumeUnkeyed(item.entry.hash);
      if (rec) item.matched = { record: rec, needsBackfill: true };
    }
  }

  // 旧目标可能已按整段导入。缺少备份时无法从拆分片段反推原哈希，不能贸然重发。
  if (
    legacyMapping.missingLegacyBackup &&
    legacySourceRecords.size > 0 &&
    withoutKeyHistory.some(({ matched, entry }) => !matched && isLegacyBackupCandidate(entry))
  ) {
    return { items, incomplete: true, incompleteCode: "backup_missing" };
  }

  // 先完成历史匹配，再整批预检。不能只提交正文前缀，却按全文哈希记账。
  if (items.some(({ matched, entry }) => !matched && entry.content.length > KIOKU_IMPORT_MAX_CHARS)) {
    return { items, incomplete: true, incompleteCode: "entry_too_large" };
  }
  return { items, incomplete: false };
}

/**
 * 迁入开始前的记账前置检查：远端 kioku_create 一旦成功，本地必须能立即把哈希记进 migrated-local.json，
 * 否则下次迁入会把同一条记忆再创建一遍，文档承诺的幂等迁入就失效。所以符号链接 / 不可写的标记存储
 * 必须在调用远端之前就拒绝；标记内容也必须严格符合 MigratedFile 结构，坏记录不能被当成「零条已迁」
 * 静默忽略。通过后直接返回解析出的迁移记录，避免重复读盘。
 */
export function prepareMigratedLocalStore(home: string): MigratedFile {
  const dir = kiokuDir(home);
  const fail = (detail: string): never => {
    throw new Error(`本地迁移标记无法记账（${detail}），已取消导入且没有调用远端。`);
  };
  if (isSymlinkPath(dir)) fail("system/kioku 是符号链接");
  try {
    probeSecureWrite(dir, "migrated-local.json", "migrated-local.json");
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  const path = join(dir, "migrated-local.json");
  if (!existsSync(path)) return { version: 1, items: [] };
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return fail("读不出 migrated-local.json");
  }
  const migrated = parseMigratedLocalFileStrict(raw);
  if (!migrated) {
    return fail(
      "migrated-local.json 内容已损坏（不是 version=1 且 items 为迁移记录数组），无法确定哪些条目已迁入，请先修复或删除该文件",
    );
  }
  return migrated;
}

/** 仅检查 HOB_HOME/system/memory/MEMORY.md，并结合 system/kioku/migrated-local.json 统计迁移进度。 */
export function inspectLocalMemory(
  home: string,
  baseUrl: string | null = null,
  options: { maxBytes?: number } = {},
): LocalMemorySummary {
  const current = resolveKiokuConfig(home);
  const scope = current.configured && current.baseUrl === baseUrl ? migrationScope(current) : undefined;
  return localMemorySummary(home, baseUrl, scope, options.maxBytes);
}

function localMemorySummary(home: string, baseUrl: string | null, scope?: MigrationScope, maxBytes?: number): LocalMemorySummary {
  const migrated = readMigratedLocalFile(home);
  const plan = buildLocalMemoryMigrationPlan(home, migrated.items, baseUrl, maxBytes, scope);
  let migratedCount = 0;
  for (const item of plan.items) {
    if (item.matched) migratedCount += 1;
  }
  const remainingCount = Math.max(0, plan.items.length - migratedCount);
  return {
    hasEntries: plan.incomplete || plan.items.length > 0,
    entryCount: plan.items.length,
    migratedCount,
    remainingCount,
    ...(plan.incomplete ? {
      incomplete: true,
      incompleteCode: plan.incompleteCode,
      incompleteReason: localMemoryIssueText(plan.incompleteCode),
    } : {}),
  };
}

const KIOKU_CONFIG_MAX_BYTES = 64 * 1024;
const KIOKU_API_GENERATION = 3;

export const KIOKU_HEALTH_TIMEOUT_MS = 10_000;
export const KIOKU_BOOT_TIMEOUT_MS = 8_000;
export const KIOKU_RECALL_TIMEOUT_MS = 5_000;
export const KIOKU_REPORT_TIMEOUT_MS = 5_000;
export const KIOKU_MCP_TOOLS_TIMEOUT_MS = 8_000;
export const KIOKU_MCP_TOOLS_COLD_TIMEOUT_MS = 3_000;
export const KIOKU_MCP_CALL_TIMEOUT_MS = 30_000;
export const KIOKU_DEVICE_TIMEOUT_MS = 10_000;
export const KIOKU_DEVICE_SETTLED_TTL_MS = 60_000;
export const KIOKU_BACKOFF_MS = 60_000;
export const KIOKU_TOOLS_CACHE_TTL_MS = 60 * 60 * 1000;
const PROJECT_CACHE_TTL_MS = 30_000;
const PROJECT_CACHE_MAX = 64;

export const KIOKU_RECALL_MAX_CHARS = 2_000;
export const KIOKU_MAX_PROMPT = 20_000;
export const KIOKU_MAX_REPLY = 20_000;
export const KIOKU_MAX_SESSION_ID = 200;
const KIOKU_MAX_NAME = 128;
const KIOKU_BOOT_CATALOG_BUDGET = 3_000;
const KIOKU_BOOT_MAX_OMITTED = 24;
const KIOKU_BOOT_LINKED_TITLES_MAX_ITEMS = 12;
const KIOKU_BOOT_LINKED_TITLES_MAX_CHARS = 500;
const KIOKU_BOOT_LINKED_TITLE_MAX_CHARS = 60;
const KIOKU_EPISODE_CONTENT_MAX = 220;
const KIOKU_MAX_DEVICE_FLOWS = 20;

const KEY_PATTERN = /^[\x21-\x7e]+$/;
const VERIFICATION_PATH = /^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/;
const KIOKU_LINKED_SHORT_ID_RE = /^[mM]-[a-zA-Z0-9-]{1,32}$/;
const DATABASE_UNAVAILABLE_CODE = "database_unavailable";
const KIOKU_DATABASE_FAILED_MESSAGE = "Kioku 数据库检查未通过，请检查数据库配置、扩展或主密钥。";
const MAX_DEVICE_EXPIRES = 1800;
const MIN_DEVICE_INTERVAL = 1;
const MAX_DEVICE_INTERVAL = 60;

export const KIOKU_WRITE_TOOL_NAMES = new Set(["kioku_create", "kioku_update", "kioku_delete"]);
export const KIOKU_CREDENTIAL_TOOL_NAMES = new Set(["kioku_list_credentials"]);
export const KIOKU_READ_ONLY_TOOL_NAMES = [
  "kioku_boot",
  "kioku_search",
  "kioku_get",
  "kioku_history",
  "kioku_browse",
  "kioku_list_credentials",
] as const;

const TRIVIAL_MAX_CHARS = 48;
const HAS_MEANINGFUL_CHAR_RE = /[^\s\p{P}\p{S}\p{Cf}\ufe0e\ufe0f]/u;
const TRIVIAL_OUTER_PUNCT_RE =
  /^[\p{P}\p{S}\p{Cf}\ufe0e\ufe0f\s]+|[\p{P}\p{S}\p{Cf}\ufe0e\ufe0f\s]+$/gu;
const TRIVIAL_UNIT =
  "(?:thank\\s+you|got\\s+it|go\\s+ahead|carry\\s+on|no\\s+problem|sounds\\s+good|all\\s+good|looks\\s+good|makes\\s+sense|好的|好呀|好吧|好嘞|好哒|好|行吧|行|嗯+|哦+|噢+|啊+|收到|明白了|明白|了解|瞭解|知道了|可以|没问题|沒問題|谢谢你|谢谢|謝謝你|謝謝|多谢|多謝|感谢|感謝|辛苦了|辛苦|不客气|不客氣|拜拜|再见|再見|没关系|沒關係|没事|沒事|對|请继续|請繼續|继续吧|继续|繼續吧|繼續|开始吧|开始|開始吧|開始|来吧|來吧|你好|您好|嗨|哈喽|哈囉|在吗|在嗎|okay|ok|yes|yep|yeah|yup|no|nope|sure|thanks|thx|ty|continue|proceed|hi|hello|hey|bye|lgtm|cool|nice|great|done)";
const TRIVIAL_SEP = "[\\s,.!?;:~'\"`()\\[\\]{}，。！？；：、～…·—\\-_/\\\\]+";
const TRIVIAL_TEXT_RE = new RegExp(`^${TRIVIAL_UNIT}(?:${TRIVIAL_SEP}${TRIVIAL_UNIT}){0,3}$`, "i");

export interface KiokuServerProfile {
  accountScope?: string;
  baseUrl: string;
  keyHash: string;
  serverVersion?: string;
  keyName?: string;
  keyPrefix?: string;
  canWrite: boolean;
  canResolveCredentials: boolean;
  allowedRealms: string[] | null;
  focusRealms: string[] | null;
  envs: string[];
  pendingDreamCount?: number;
}

export interface KiokuPermissions {
  canWrite: boolean;
  canResolveCredentials: boolean;
}

export interface KiokuMcpToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface KiokuBootResult {
  stable: string;
  episodes: string;
  fetched: boolean;
}

export interface KiokuBootEntry {
  shortId: string;
  title: string;
  kind?: string;
  bootMode?: string;
  bucket?: string;
  content: string;
  summary?: string | null;
  envs?: string[];
  realms?: string[];
  projects?: string[];
  runtimes?: string[];
  updatedAt?: string;
  lastChangeSummary?: string | null;
  version?: number;
  charCount?: number;
}

export interface KiokuBootOmittedItem {
  shortId: string;
  title: string;
  bootMode?: string;
  reason?: string;
  summary?: string | null;
  disclosure?: string | null;
  envs?: string[];
  realms?: string[];
  projects?: string[];
  runtimes?: string[];
  updatedAt?: string;
  lastChangeSummary?: string | null;
  charCount?: number;
}

export interface KiokuEpisodeItem {
  shortId: string;
  title: string;
  content: string;
  createdAt: string;
}

export interface KiokuBootPayload {
  entries: KiokuBootEntry[];
  episodes: KiokuEpisodeItem[];
  omitted: string[];
  omittedItems?: KiokuBootOmittedItem[];
  linkedTitles?: Record<string, string>;
}

export interface KiokuTurnEndInput {
  sessionId: string;
  user: string;
  reply: string;
  cwd?: string;
  boundExternalCwd?: boolean;
  chatType?: "dm" | "topic" | "group";
}

export interface KiokuPreCompactInput {
  sessionId: string;
  reason: "manual" | "threshold" | "overflow";
  tokensBefore: number;
  transcript: string;
  cwd?: string;
  boundExternalCwd?: boolean;
  chatType?: "dm" | "topic" | "group";
  signal?: AbortSignal;
}

export interface KiokuRecallInput {
  sessionId: string;
  prompt: string;
  cwd?: string;
  boundExternalCwd?: boolean;
  chatType?: "dm" | "topic" | "group";
}

export interface KiokuBootInput {
  cwd?: string;
  boundExternalCwd?: boolean;
  budget?: number;
  episodeLimit?: number;
  bypassCache?: boolean;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function acceptLanguage(locale: Locale = "zh-CN"): string {
  return locale === "en" ? "en" : "zh-CN";
}

export function isValidKiokuApiKey(key: string): boolean {
  return key.length > 0 && KEY_PATTERN.test(key);
}

export type KiokuUrlCheck = RemoteBaseUrlCheck;

export function checkKiokuBaseUrl(raw: string): KiokuUrlCheck {
  return validateRemoteBaseUrl(raw, { label: "Kioku", strict: true });
}

/** 轻量判断无检索信号输入：空白、纯符号、<=48 字斜杠命令或寒暄/确认句。 */
export function isTrivialPrompt(prompt: string): boolean {
  const trimmed = prompt.trim();
  if (!trimmed || !HAS_MEANINGFUL_CHAR_RE.test(trimmed)) return true;
  if (trimmed.length > TRIVIAL_MAX_CHARS) return false;
  if (trimmed.startsWith("/")) return true;
  const cleaned = trimmed.replace(TRIVIAL_OUTER_PUNCT_RE, "");
  if (!cleaned) return true;
  return TRIVIAL_TEXT_RE.test(cleaned);
}

/** 部署级 env 模式的非敏感 profile 内存缓存（避免触碰只读文件系统）。 */
const envProfileCache = new Map<string, KiokuServerProfile>();

export function clearKiokuEnvProfileCache(): void {
  envProfileCache.clear();
}

function kiokuConfigPath(home: string): string {
  return join(kiokuDir(home), "config.json");
}

function parseStoredProfile(raw: unknown, baseUrl: string, keyHash: string): KiokuServerProfile | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.base_url !== baseUrl || raw.key_hash !== keyHash) return undefined;
  if (typeof raw.can_write !== "boolean" || typeof raw.can_resolve_credentials !== "boolean") return undefined;
  const pending = raw.pending_dream_count;
  return {
    baseUrl,
    keyHash,
    ...(typeof raw.account_scope === "string" && /^[a-f0-9]{64}$/.test(raw.account_scope) ? { accountScope: raw.account_scope } : {}),
    ...(typeof raw.server_version === "string" && raw.server_version ? { serverVersion: raw.server_version } : {}),
    ...(typeof raw.key_name === "string" && raw.key_name ? { keyName: raw.key_name } : {}),
    ...(typeof raw.key_prefix === "string" && raw.key_prefix ? { keyPrefix: raw.key_prefix } : {}),
    canWrite: raw.can_write,
    canResolveCredentials: raw.can_resolve_credentials,
    allowedRealms: raw.allowed_realms === null ? null : Array.isArray(raw.allowed_realms) ? stringArray(raw.allowed_realms) : null,
    focusRealms: raw.focus_realms === null ? null : Array.isArray(raw.focus_realms) ? stringArray(raw.focus_realms) : null,
    envs: stringArray(raw.envs),
    ...(typeof pending === "number" && Number.isInteger(pending) && pending >= 0 ? { pendingDreamCount: pending } : {}),
  };
}

function serializeProfile(profile: KiokuServerProfile): Record<string, unknown> {
  return {
    base_url: profile.baseUrl,
    key_hash: profile.keyHash,
    ...(profile.accountScope ? { account_scope: profile.accountScope } : {}),
    ...(profile.serverVersion ? { server_version: profile.serverVersion } : {}),
    ...(profile.keyName ? { key_name: profile.keyName } : {}),
    ...(profile.keyPrefix ? { key_prefix: profile.keyPrefix } : {}),
    can_write: profile.canWrite,
    can_resolve_credentials: profile.canResolveCredentials,
    allowed_realms: profile.allowedRealms,
    focus_realms: profile.focusRealms,
    envs: profile.envs,
    ...(profile.pendingDreamCount !== undefined ? { pending_dream_count: profile.pendingDreamCount } : {}),
  };
}

interface StoredKiokuConfig {
  baseUrl?: string;
  apiKey?: string;
  profile?: KiokuServerProfile;
  raw: Record<string, unknown>;
}

function readKiokuConfigFile(home: string): StoredKiokuConfig {
  const dir = kiokuDir(home);
  const path = kiokuConfigPath(home);
  if (isSymlinkPath(dir) || isSymlinkPath(path)) return { raw: {} };
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return { raw: {} };
  }
  if (Buffer.byteLength(text, "utf8") > KIOKU_CONFIG_MAX_BYTES) return { raw: {} };
  const parsed = jsonOrNull(text);
  if (!isRecord(parsed)) return { raw: {} };
  const rawBase = nonEmpty(parsed.base_url);
  const baseUrl = rawBase ? normalizeBase(rawBase) : undefined;
  const apiKey = nonEmpty(parsed.api_key);
  const profile = baseUrl && apiKey ? parseStoredProfile(parsed.server_profile, baseUrl, sha256(apiKey)) : undefined;
  return {
    ...(baseUrl ? { baseUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(profile ? { profile } : {}),
    raw: parsed,
  };
}

export function readDeploymentKiokuEnv(
  env: NodeJS.ProcessEnv = process.env,
): { baseUrl?: string; apiKey?: string; deployed: boolean } {
  const rawUrl = nonEmpty(env.HOB_KIOKU_URL);
  if (!rawUrl) return { deployed: false };
  let apiKey = nonEmpty(env.HOB_KIOKU_API_KEY);
  if (!apiKey) {
    const file = nonEmpty(env.HOB_KIOKU_API_KEY_FILE);
    // 与 desktop.ts 一致：只读运维密钥路径允许符号链接（如 Kubernetes Secret 卷挂载的 ..data 软链）
    if (file) {
      try {
        apiKey = nonEmpty(readFileSync(file, "utf8"));
      } catch {
        apiKey = undefined;
      }
    }
  }
  if (!apiKey) return { deployed: false };
  return { baseUrl: normalizeBase(rawUrl), apiKey, deployed: true };
}

interface ResolvedKiokuConfig {
  deployed: boolean;
  source: "env" | "config" | "none";
  baseUrl?: string;
  apiKey?: string;
  keyHash?: string;
  configured: boolean;
  profile?: KiokuServerProfile;
}

function resolveKiokuConfig(home: string, env: NodeJS.ProcessEnv = process.env): ResolvedKiokuConfig {
  const dep = readDeploymentKiokuEnv(env);
  if (dep.deployed && dep.baseUrl && dep.apiKey) {
    const urlCheck = checkKiokuBaseUrl(dep.baseUrl);
    const keyValid = isValidKiokuApiKey(dep.apiKey);
    const keyHash = sha256(dep.apiKey);
    const profile = envProfileCache.get(`${dep.baseUrl}\0${keyHash}`);
    return {
      deployed: true,
      source: "env",
      baseUrl: dep.baseUrl,
      apiKey: dep.apiKey,
      keyHash,
      configured: urlCheck.ok && keyValid,
      ...(profile ? { profile } : {}),
    };
  }
  const file = readKiokuConfigFile(home);
  const urlCheck = file.baseUrl ? checkKiokuBaseUrl(file.baseUrl) : undefined;
  const keyValid = file.apiKey ? isValidKiokuApiKey(file.apiKey) : false;
  return {
    deployed: false,
    source: file.baseUrl ? "config" : "none",
    ...(file.baseUrl ? { baseUrl: file.baseUrl } : {}),
    ...(file.apiKey ? { apiKey: file.apiKey, keyHash: sha256(file.apiKey) } : {}),
    configured: Boolean(urlCheck?.ok && keyValid),
    ...(file.profile ? { profile: file.profile } : {}),
  };
}

/** 生效的 Kioku 连接信息（绝不带明文 API Key）。 */
export function kiokuConnection(home: string, env: NodeJS.ProcessEnv = process.env): KiokuConnectionInfo {
  return connectionInfo(resolveKiokuConfig(home, env));
}

/** 同一快照生成设置页的连接和进度，避免跨账号拼接。 */
export function kiokuMemoryConfig(home: string, env: NodeJS.ProcessEnv) {
  const resolved = resolveKiokuConfig(home, env);
  const kioku = connectionInfo(resolved);
  const localMemory = localMemorySummary(home, kioku.baseUrl, resolved.configured ? migrationScope(resolved) : undefined);
  return { kioku, localMemory };
}

function connectionInfo(resolved: ResolvedKiokuConfig): KiokuConnectionInfo {
  const profile = resolved.profile;
  return {
    configured: resolved.configured,
    baseUrl: resolved.baseUrl ?? null,
    source: resolved.source,
    deployed: resolved.deployed,
    keyConfigured: resolved.apiKey !== undefined,
    ...(profile
      ? {
          ...(profile.keyName ? { keyName: profile.keyName } : {}),
          ...(profile.keyPrefix ? { keyPrefix: profile.keyPrefix } : {}),
          canWrite: profile.canWrite,
          canResolveCredentials: profile.canResolveCredentials,
          allowedRealms: profile.allowedRealms,
          focusRealms: profile.focusRealms,
          envs: profile.envs,
          ...(profile.serverVersion ? { serverVersion: profile.serverVersion } : {}),
          ...(profile.pendingDreamCount !== undefined ? { pendingDreamCount: profile.pendingDreamCount } : {}),
        }
      : {}),
  };
}

/**
 * 写 HOB_HOME/system/kioku/config.json（目录 0700、文件 0600 原子写、禁符号链接、保留未知键）。
 * 同地址不传 apiKey 保留旧 Key；换地址不传 apiKey 清掉旧 Key 与 server_profile。
 */
export function saveKiokuConnection(
  home: string,
  input: { baseUrl?: unknown; apiKey?: unknown },
  env: NodeJS.ProcessEnv = process.env,
): KiokuConnectionInfo {
  if (readDeploymentKiokuEnv(env).deployed) {
    throw new Error("Kioku 由部署配置，不能在此修改。");
  }
  const rawBase = typeof input.baseUrl === "string" ? input.baseUrl : "";
  const urlCheck = checkKiokuBaseUrl(rawBase);
  if (!urlCheck.ok) throw new Error(urlCheck.message);
  const baseUrl = urlCheck.baseUrl;

  const existing = readKiokuConfigFile(home);
  const previousBase = existing.baseUrl ? normalizeBase(existing.baseUrl) : undefined;
  let apiKey: string | undefined;
  const providedKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  if (providedKey !== "") {
    if (!isValidKiokuApiKey(providedKey)) {
      throw new Error("Kioku API Key 格式无效：只能包含可见 ASCII 字符。");
    }
    apiKey = providedKey;
  } else if (previousBase === baseUrl) {
    apiKey = existing.apiKey;
  }

  const document: Record<string, unknown> = { ...existing.raw, base_url: baseUrl };
  if (apiKey === undefined) {
    delete document.api_key;
    delete document.server_profile;
  } else {
    document.api_key = apiKey;
    if (previousBase !== baseUrl || existing.apiKey !== apiKey) {
      delete document.server_profile;
    }
  }
  writeSecureJsonAtomic(kiokuDir(home), "config.json", document, "Kioku");
  return kiokuConnection(home, env);
}

function persistServerProfile(home: string, profile: KiokuServerProfile, env: NodeJS.ProcessEnv = process.env): void {
  const resolved = resolveKiokuConfig(home, env);
  if (!resolved.baseUrl || !resolved.keyHash) return;
  if (resolved.baseUrl !== profile.baseUrl || resolved.keyHash !== profile.keyHash) return;
  if (resolved.deployed) {
    envProfileCache.set(`${profile.baseUrl}\0${profile.keyHash}`, profile);
    return;
  }
  const existing = readKiokuConfigFile(home);
  if (existing.baseUrl !== profile.baseUrl || !existing.apiKey || sha256(existing.apiKey) !== profile.keyHash) return;
  try {
    const document: Record<string, unknown> = {
      ...existing.raw,
      server_profile: serializeProfile(profile),
    };
    writeSecureJsonAtomic(kiokuDir(home), "config.json", document, "Kioku");
  } catch {
    // 缓存元数据写盘失败不阻断连接测试
  }
}

type FetchLike = typeof fetch;

type KiokuHealthDbFailure = "database_failed" | "database_unavailable";

/** 解析 Kioku 503 响应中的数据库故障类型：区分启动检查失败（failed）与暂不可用（unavailable）。
 *  带 database 字段的分支只认 Kioku 健康响应（status=unavailable 且 api=3），避免把反代或其他服务的 503 误判成 Kioku 数据库故障；
 *  setup app 的错误响应没有 database/status/api，只能靠 code=database_unavailable 识别。 */
function classifyHealth503(status: number, data: unknown): KiokuHealthDbFailure | undefined {
  if (status !== 503 || !isRecord(data)) return undefined;
  const database = data.database;
  if (database === "failed" || database === "unavailable") {
    if (data.status !== "unavailable" || data.api !== KIOKU_API_GENERATION) return undefined;
    return database === "failed" ? "database_failed" : "database_unavailable";
  }
  if (errorCodeOf(data) === DATABASE_UNAVAILABLE_CODE) return "database_unavailable";
  return undefined;
}

function normalizeLinkedShortId(raw: string): string | undefined {
  const trimmed = raw.trim();
  return KIOKU_LINKED_SHORT_ID_RE.test(trimmed) ? trimmed.toLowerCase() : undefined;
}

function parseLinkedTitles(raw: unknown): Record<string, string> | undefined {
  if (!isRecord(raw)) return undefined;
  const pairs: Array<[string, string]> = [];
  for (const [rawId, rawTitle] of Object.entries(raw)) {
    if (typeof rawTitle !== "string") continue;
    const shortId = normalizeLinkedShortId(rawId);
    const title = inlineText(rawTitle.replace(/[<>]/g, ""));
    if (!shortId || !title) continue;
    pairs.push([shortId, title]);
  }
  if (!pairs.length) return undefined;
  pairs.sort((a, b) => (a[0] !== b[0] ? (a[0] < b[0] ? -1 : 1) : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const result = Object.create(null) as Record<string, string>;
  for (const [shortId, title] of pairs) {
    if (!(shortId in result)) result[shortId] = title;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/** 探测 Kioku：GET /v1/health（验 api === 3 与 503 database_unavailable / database_failed）+ GET /v1/whoami（缓存非敏感元数据）。 */
export async function probeKioku(
  home: string,
  input: { baseUrl?: unknown; apiKey?: unknown } = {},
  options: { fetchImpl?: FetchLike; env?: NodeJS.ProcessEnv; locale?: Locale; persistProfile?: boolean } = {},
): Promise<KiokuTestResult> {
  const env = options.env ?? process.env;
  const resolved = resolveKiokuConfig(home, env);
  const inputBase = nonEmpty(input.baseUrl);
  const rawBase = inputBase ? normalizeBase(inputBase) : (resolved.baseUrl ?? "");
  const urlCheck = checkKiokuBaseUrl(rawBase);
  if (!urlCheck.ok) return { ok: false, reason: urlCheck.reason };

  const explicitKey = nonEmpty(input.apiKey);
  // 已保存的 Key 只发给当前生效的同地址；测别的地址必须自带 Key
  const apiKey =
    inputBase !== undefined && urlCheck.baseUrl !== resolved.baseUrl
      ? explicitKey
      : (explicitKey ?? resolved.apiKey);
  if (!apiKey) return { ok: false, reason: "missing_key" };
  if (!isValidKiokuApiKey(apiKey)) return { ok: false, reason: "invalid_key" };

  const doFetch = options.fetchImpl ?? fetch;
  const lang = acceptLanguage(options.locale);

  let healthRes: Response;
  try {
    healthRes = await doFetch(`${urlCheck.baseUrl}/v1/health`, {
      method: "GET",
      headers: { "accept-language": lang },
      redirect: "manual",
      signal: AbortSignal.timeout(KIOKU_HEALTH_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, reason: "unreachable" };
  }
  if (isRedirect(healthRes.status)) return { ok: false, reason: "redirect" };
  const healthText = await healthRes.text().catch(() => "");
  const healthData = jsonOrNull(healthText);
  const healthDbFailure = classifyHealth503(healthRes.status, healthData);
  if (healthDbFailure) {
    return { ok: false, reason: healthDbFailure };
  }
  if (!healthRes.ok || !isRecord(healthData) || healthData.status !== "ok") {
    return { ok: false, reason: "unreachable" };
  }
  if (healthData.api !== KIOKU_API_GENERATION) {
    return { ok: false, reason: "incompatible_api" };
  }
  const serverVersion = typeof healthData.version === "string" && healthData.version ? healthData.version : undefined;

  let whoRes: Response;
  try {
    whoRes = await doFetch(`${urlCheck.baseUrl}/v1/whoami`, {
      method: "GET",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "accept-language": lang,
      },
      redirect: "manual",
      signal: AbortSignal.timeout(KIOKU_HEALTH_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, reason: "unreachable" };
  }
  if (isRedirect(whoRes.status)) return { ok: false, reason: "redirect" };
  const whoText = await whoRes.text().catch(() => "");
  const whoData = jsonOrNull(whoText);
  if (whoRes.status === 401 || whoRes.status === 403) return { ok: false, reason: "unauthorized" };
  const whoDbFailure = classifyHealth503(whoRes.status, whoData);
  if (whoDbFailure) {
    return { ok: false, reason: whoDbFailure };
  }
  if (!whoRes.ok || !isRecord(whoData) || !isRecord(whoData.key)) {
    return { ok: false, reason: "unreachable" };
  }

  const keyInfo = whoData.key;
  const keyName = typeof keyInfo.name === "string" && keyInfo.name ? keyInfo.name : undefined;
  const keyPrefix = typeof keyInfo.prefix === "string" && keyInfo.prefix ? keyInfo.prefix : undefined;
  const canWrite = keyInfo.canWrite !== false;
  const canResolveCredentials = keyInfo.canResolveCredentials === true;
  const allowedRealms = keyInfo.allowedRealms === null ? null : Array.isArray(keyInfo.allowedRealms) ? stringArray(keyInfo.allowedRealms) : null;
  const focusRealms = keyInfo.focusRealms === null ? null : Array.isArray(keyInfo.focusRealms) ? stringArray(keyInfo.focusRealms) : null;
  const envs = stringArray(keyInfo.envs);
  const rawDream = whoData.pendingDreamCount;
  const pendingDreamCount =
    typeof rawDream === "number" && Number.isInteger(rawDream) && rawDream >= 0 ? rawDream : undefined;

  // 仅信任明确的账号 ID，显示名、密钥名和前缀都不能用来归并不同凭据的迁移历史。
  const accountId = nonEmpty(whoData.accountId) ?? (isRecord(whoData.account) ? nonEmpty(whoData.account.id) : undefined);
  const profile: KiokuServerProfile = {
    ...(accountId ? { accountScope: sha256(`kioku-account:v1\0${urlCheck.baseUrl}\0${accountId}`) } : {}),
    baseUrl: urlCheck.baseUrl,
    keyHash: sha256(apiKey),
    ...(serverVersion ? { serverVersion } : {}),
    ...(keyName ? { keyName } : {}),
    ...(keyPrefix ? { keyPrefix } : {}),
    canWrite,
    canResolveCredentials,
    allowedRealms,
    focusRealms,
    envs,
    ...(pendingDreamCount !== undefined ? { pendingDreamCount } : {}),
  };
  if (options.persistProfile !== false) {
    persistServerProfile(home, profile, env);
  }
  return {
    ok: true,
    baseUrl: urlCheck.baseUrl,
    ...(serverVersion ? { serverVersion } : {}),
    ...(keyName ? { keyName } : {}),
    ...(keyPrefix ? { keyPrefix } : {}),
    canWrite,
    canResolveCredentials,
    allowedRealms,
    focusRealms,
    envs,
    ...(pendingDreamCount !== undefined ? { pendingDreamCount } : {}),
  };
}

// ---- 项目与设备标识 ----

export function deviceKeyOf(env: NodeJS.ProcessEnv = process.env): string | undefined {
  let raw = typeof env.KIOKU_DEVICE_KEY === "string" ? env.KIOKU_DEVICE_KEY : "";
  if (!stripControl(raw).trim()) {
    try {
      raw = hostname();
    } catch {
      raw = "";
    }
  }
  const clean = clip(stripControl(raw).trim(), KIOKU_MAX_NAME).trim();
  return clean || undefined;
}

interface ProjectCacheEntry {
  value: { dirName?: string; repoName?: string };
  expiresAt: number;
}

const projectCache = new Map<string, ProjectCacheEntry>();
const projectInflight = new Map<string, Promise<{ dirName?: string; repoName?: string }>>();

export function clearProjectCache(): void {
  projectCache.clear();
  projectInflight.clear();
}

export function projectOfAsync(cwd: string): Promise<{ dirName?: string; repoName?: string }> {
  const normalized = cwd.replace(/[\\/]+$/, "") || cwd;
  const now = Date.now();
  const cached = projectCache.get(normalized);
  if (cached && cached.expiresAt > now) {
    return Promise.resolve({ ...cached.value });
  }
  const inflight = projectInflight.get(normalized);
  if (inflight) return inflight.then((value) => ({ ...value }));

  const project: { dirName?: string; repoName?: string } = {};
  const dirName = basename(normalized);
  if (dirName) project.dirName = clip(stripControl(dirName), KIOKU_MAX_NAME);
  // 服务器版里仓库的配置是用户的程序写的，不在 Hob 这边打开它
  if (inContainers()) return Promise.resolve(project);
  const task = new Promise<{ dirName?: string; repoName?: string }>((resolve) => {
    execFile(
      "git",
      ["-C", normalized, "remote", "get-url", "origin"],
      { encoding: "utf8", timeout: 1500 },
      (err, stdout) => {
        const repoName = err ? undefined : /([^/:]+?)(?:\.git)?$/.exec(stdout.trim().replace(/\/+$/, ""))?.[1];
        if (repoName) project.repoName = clip(stripControl(repoName), KIOKU_MAX_NAME);
        if (projectCache.size >= PROJECT_CACHE_MAX) {
          const oldest = projectCache.keys().next().value;
          if (oldest) projectCache.delete(oldest);
        }
        projectCache.set(normalized, { value: { ...project }, expiresAt: Date.now() + PROJECT_CACHE_TTL_MS });
        resolve({ ...project });
      },
    );
  }).finally(() => {
    if (projectInflight.get(normalized) === task) projectInflight.delete(normalized);
  });
  projectInflight.set(normalized, task);
  return task;
}

// ---- 稳态 Boot 引导与格式化（零动态时间戳、不含 episodes、不含 kioku run） ----

function stripDuplicateLeadingHeading(title: string, content: string): string {
  const trimmed = content.trim();
  const firstNewline = trimmed.indexOf("\n");
  const firstLine = (firstNewline === -1 ? trimmed : trimmed.slice(0, firstNewline)).trim();
  const match = /^#{1,3}\s+(.+)$/.exec(firstLine);
  if (match && match[1]!.trim().toLowerCase() === title.trim().toLowerCase()) {
    return (firstNewline === -1 ? "" : trimmed.slice(firstNewline + 1)).trim();
  }
  return trimmed;
}

function formatScopeHint(item: {
  projects?: readonly string[];
  envs?: readonly string[];
  realms?: readonly string[];
  runtimes?: readonly string[];
}): string {
  const tags = [
    ...(item.projects ?? []),
    ...(item.envs ?? []),
    ...(item.realms ?? []),
    ...(item.runtimes ?? []),
  ];
  return tags.length ? ` [${tags.join(", ")}]` : "";
}

function bootHeading(shortId: string, title: string): string {
  const clean = inlineText(title).replace(/[()]/g, "");
  return clean && clean !== shortId ? `${clean} (${shortId})` : shortId;
}

function bootDateOnly(iso: string | undefined): string {
  if (!iso || typeof iso !== "string") return "";
  const date = iso.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : "";
}

/** Hob 按 Key 权限裁剪后的稳态 Kioku 引导（绝不出现 kioku run）。 */
export function formatKiokuGuidance(perms: KiokuPermissions): string {
  const lines = [
    '以下是来自 Kioku 的常驻长期记忆（`<kioku-boot>`）。需要查更多历史或展开目录词条时，用 `kioku_search`（排查具体字面、路径或短 ID 时可用 `mode="exact"`）、`kioku_get`、`kioku_browse` 或 `kioku_history`；涉及具体事实时请先核实当前状态。',
  ];
  if (perms.canWrite) {
    lines.push(
      '沉淀新的长期偏好、决定或约定时用 `kioku_create`；发现旧记忆过时或与核实结果不符时，用 `kioku_update` 修正（局部修改优先用 `patch` 或多块原子 `patches`，`replace` 传 `new_text=""` 可删行；正文只维护现行状态，变更原因写 `change_summary`）或 `kioku_delete` 删除。',
      "记忆间引用默认写裸 `[[m-xxxxxx]]`（无需复制标题到 `|...`）；严禁在正文写入明文密码、令牌或密钥。",
    );
  } else {
    lines.push("当前 Kioku 连接为只读权限，仅查询记忆，不执行写入、修改或删除。");
  }
  if (perms.canResolveCredentials) {
    lines.push("如需查看 Kioku 中已登记的凭据元数据，可调用 `kioku_list_credentials`。");
  }
  return lines.join("\n");
}

/** 格式化稳态 Boot（仅 entries、omittedItems 与 linkedTitles，日期仅 YYYY-MM-DD，严禁包含 episodes 或动态时间戳）。 */
export function formatKiokuBootStable(boot: KiokuBootPayload, perms: KiokuPermissions): string {
  const guidance = formatKiokuGuidance(perms);
  const entries = Array.isArray(boot.entries) ? boot.entries : [];
  const omitted = Array.isArray(boot.omitted) ? boot.omitted : [];
  const omittedItems = Array.isArray(boot.omittedItems) ? boot.omittedItems : [];

  if (!entries.length && !omitted.length && !omittedItems.length) {
    return guidance;
  }

  const sections: string[] = [];
  let renderedEntries = 0;
  for (const entry of entries) {
    if (!entry || typeof entry.shortId !== "string" || typeof entry.content !== "string") continue;
    const title = typeof entry.title === "string" ? entry.title : entry.shortId;
    const scopeHint = formatScopeHint(entry);
    const date = bootDateOnly(entry.updatedAt);
    const metaParts: string[] = [];
    if (date) metaParts.push(`更新 ${date}`);
    if (typeof entry.lastChangeSummary === "string" && entry.lastChangeSummary.trim()) {
      const summary = clipWithEllipsis(inlineText(entry.lastChangeSummary), 80);
      metaParts.push(entry.version ? `v${entry.version}: ${summary}` : summary);
    }
    const meta = metaParts.length ? ` (${metaParts.join("; ")})` : "";
    const body = stripDuplicateLeadingHeading(title, entry.content);
    sections.push(`## ${bootHeading(entry.shortId, title)}${scopeHint}${meta}\n\n${body}`);
    renderedEntries += 1;
  }

  const catalogIds = omitted.length ? omitted : omittedItems.map((item) => item.shortId);
  if (catalogIds.length) {
    const itemById = new Map(omittedItems.map((item) => [item.shortId, item]));
    const catalogLines: string[] = [];
    let usedChars = 0;
    for (const shortId of catalogIds.slice(0, KIOKU_BOOT_MAX_OMITTED)) {
      const info = itemById.get(shortId);
      let line: string;
      if (info) {
        const titlePart = info.title && info.title !== info.shortId ? `「${inlineText(info.title)}」` : "";
        const scopeHint = formatScopeHint(info);
        const date = bootDateOnly(info.updatedAt);
        const datePart = date ? ` (${date})` : "";
        const descRaw = info.summary?.trim() || info.disclosure?.trim() || "";
        const desc = descRaw ? ` — ${clipWithEllipsis(inlineText(descRaw), 100)}` : "";
        const scale =
          info.charCount && info.charCount > 0
            ? info.charCount >= 1000
              ? ` (${(info.charCount / 1000).toFixed(1)}k)`
              : ` (${info.charCount})`
            : "";
        line = `- ${info.shortId}${titlePart}${scopeHint}${datePart}${desc}${scale}`;
      } else {
        line = `- ${shortId}`;
      }
      if (usedChars + line.length + 1 > KIOKU_BOOT_CATALOG_BUDGET && catalogLines.length > 0) break;
      usedChars += line.length + 1;
      catalogLines.push(line);
    }
    const more = catalogIds.length - catalogLines.length;
    if (more > 0) catalogLines.push(`- （其余 ${more} 条可用 kioku_browse 或 kioku_search 查看）`);
    sections.push(`### 更多常驻记忆目录（按需用 kioku_get 展开）\n\n${catalogLines.join("\n")}`);
  }

  if (renderedEntries > 0 && isRecord(boot.linkedTitles)) {
    const presentIds = new Set<string>();
    for (const entry of entries) {
      if (entry && typeof entry.shortId === "string" && typeof entry.content === "string") {
        presentIds.add(inlineText(entry.shortId).toLowerCase());
      }
    }
    for (const id of catalogIds) {
      if (typeof id === "string") presentIds.add(inlineText(id).toLowerCase());
    }
    for (const item of omittedItems) {
      if (item && typeof item.shortId === "string") {
        presentIds.add(inlineText(item.shortId).toLowerCase());
      }
    }

    const candidates: Array<[string, string]> = [];
    for (const [rawId, rawTitle] of Object.entries(boot.linkedTitles)) {
      if (typeof rawTitle !== "string") continue;
      const shortId = normalizeLinkedShortId(rawId);
      const cleanTitle = clipWithEllipsis(
        inlineText(rawTitle.replace(/[<>]/g, "")),
        KIOKU_BOOT_LINKED_TITLE_MAX_CHARS,
      );
      if (!shortId || !cleanTitle) continue;
      if (presentIds.has(shortId)) continue;
      candidates.push([shortId, cleanTitle]);
    }
    candidates.sort((a, b) =>
      a[0] !== b[0] ? (a[0] < b[0] ? -1 : 1) : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0,
    );

    const seenIds = new Set<string>();
    const heading = "### 正文引用的关联记忆";
    const linkedLines: string[] = [];
    let usedChars = heading.length + 1;
    for (const [shortId, cleanTitle] of candidates) {
      if (linkedLines.length >= KIOKU_BOOT_LINKED_TITLES_MAX_ITEMS) break;
      if (seenIds.has(shortId)) continue;
      const line = `- ${shortId} · ${cleanTitle}`;
      if (usedChars + 1 + line.length > KIOKU_BOOT_LINKED_TITLES_MAX_CHARS) break;
      seenIds.add(shortId);
      linkedLines.push(line);
      usedChars += 1 + line.length;
    }
    if (linkedLines.length) {
      sections.push(`${heading}\n\n${linkedLines.join("\n")}`);
    }
  }

  if (!sections.length) return guidance;
  return `${guidance}\n\n<kioku-boot>\n${sections.join("\n\n")}\n</kioku-boot>`;
}

/** 格式化近期 episodes（仅随会话首轮 / 压缩后首轮用户消息注入一次，严禁进 systemPrompt）。 */
export function formatKiokuEpisodes(episodes: readonly KiokuEpisodeItem[]): string {
  if (!episodes.length) return "";
  const lines: string[] = [];
  for (const ep of episodes) {
    if (!ep || typeof ep.shortId !== "string" || typeof ep.content !== "string") continue;
    const date = bootDateOnly(ep.createdAt);
    const title = inlineText(ep.title || ep.shortId);
    const summary = clipWithEllipsis(inlineText(ep.content), KIOKU_EPISODE_CONTENT_MAX);
    lines.push(`- ${ep.shortId}${date ? ` (${date})` : ""} ${title}：${summary}`);
  }
  if (!lines.length) return "";
  return [
    "<kioku-episodes>",
    "近期会话摘要（仅作线索参考，动手前请核实当前状态）：",
    ...lines,
    "</kioku-episodes>",
  ].join("\n");
}

function extractHostOutputContext(hostOutput: unknown): string | undefined {
  if (!isRecord(hostOutput)) return undefined;
  const mode = hostOutput.mode;
  const value = hostOutput.value;
  if (mode === "return_value" && isRecord(value)) {
    const candidate = value.systemContext ?? value.promptContext ?? value.context;
    return typeof candidate === "string" ? candidate : undefined;
  }
  if (mode === "stdout_text") {
    return typeof value === "string" ? value : undefined;
  }
  if (mode === "stdout_json" && isRecord(value)) {
    const hookOut = isRecord(value.hookSpecificOutput) ? value.hookSpecificOutput : undefined;
    if (typeof hookOut?.additionalContext === "string") return hookOut.additionalContext;
    const steps = Array.isArray(value.injectSteps) ? value.injectSteps : undefined;
    const first = steps && isRecord(steps[0]) ? steps[0] : undefined;
    const sysMsg = first && isRecord(first.systemMessage) ? first.systemMessage : undefined;
    if (typeof sysMsg?.systemMessage === "string") return sysMsg.systemMessage;
  }
  return undefined;
}

// ---- MCP JSON / SSE 载荷解析 ----

function redactApiKey(text: string, apiKey: string | undefined): string {
  return apiKey ? text.replaceAll(apiKey, "[已隐藏]") : text;
}

function isMatchingRpcResponse(value: unknown, expectedId: number): value is Record<string, unknown> {
  return isRecord(value) && value.id === expectedId && ("result" in value || "error" in value);
}

function parseMcpPayload(text: string, contentType: string, expectedId: number): unknown {
  if (contentType.toLowerCase().includes("text/event-stream")) {
    const events: string[] = [];
    let current: string[] = [];
    for (const rawLine of text.split(/\r?\n/)) {
      if (rawLine === "") {
        if (current.length) {
          events.push(current.join("\n"));
          current = [];
        }
        continue;
      }
      if (rawLine.startsWith("data:")) current.push(rawLine.slice(5).trimStart());
    }
    if (current.length) events.push(current.join("\n"));
    for (let i = events.length - 1; i >= 0; i--) {
      const chunk = events[i]!.trim();
      if (!chunk || chunk === "[DONE]") continue;
      const parsed = jsonOrNull(chunk);
      if (isMatchingRpcResponse(parsed, expectedId)) return parsed;
    }
    return null;
  }
  const parsed = jsonOrNull(text);
  if (Array.isArray(parsed)) {
    for (let i = parsed.length - 1; i >= 0; i--) {
      if (isMatchingRpcResponse(parsed[i], expectedId)) return parsed[i];
    }
    return null;
  }
  return isMatchingRpcResponse(parsed, expectedId) ? parsed : null;
}

// ---- 设备授权流程内存态 ----

interface DeviceAuthFlow {
  id: string;
  baseUrl: string;
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  expiresAtMs: number;
  intervalSec: number;
  cancelled: boolean;
  settled?: KiokuDevicePollResult;
  settledAtMs?: number;
  inflightPoll?: Promise<KiokuDevicePollResult>;
}

interface BootCacheEntry {
  stable: string;
  episodes: string;
  fetchedAt: number;
}

interface ToolsCacheEntry {
  cacheKey: string;
  tools: KiokuMcpToolSpec[];
  fetchedAt: number;
}

export interface KiokuServiceOptions {
  home: string;
  getLocale?: () => Locale;
  fetchImpl?: FetchLike;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

/** Hob 进程内 Kioku 生命周期、MCP、设备授权与迁移服务。 */
export class KiokuService {
  readonly home: string;
  private readonly getLocale: () => Locale;
  private readonly fetchImpl: FetchLike;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;

  private readQuietUntil = 0;
  private reportQuietUntil = 0;
  private bootCache = new Map<string, BootCacheEntry>();
  private bootPromises = new Map<string, Promise<KiokuBootResult>>();
  private bootGeneration = 0;
  private mcpToolsCache?: ToolsCacheEntry;
  private mcpToolsPromise?: Promise<KiokuMcpToolSpec[]>;
  private toolsGeneration = 0;
  private migratePromise?: Promise<LocalMemoryMigrateResult>;
  private reportChains = new Map<string, Promise<void>>();
  private deviceFlows = new Map<string, DeviceAuthFlow>();
  private rpcId = 1;

  constructor(options: KiokuServiceOptions) {
    this.home = options.home;
    this.getLocale = options.getLocale ?? (() => "zh-CN");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.env = options.env ?? process.env;
    this.now = options.now ?? Date.now;
  }

  connection(): KiokuConnectionInfo {
    return kiokuConnection(this.home, this.env);
  }

  /** 当前连接权限（未探测前保守按可写、不可解凭据处理，与一期安全策略一致）。 */
  permissions(): KiokuPermissions {
    const resolved = resolveKiokuConfig(this.home, this.env);
    return {
      canWrite: resolved.profile?.canWrite ?? true,
      canResolveCredentials: resolved.profile?.canResolveCredentials ?? false,
    };
  }

  /** 配置变更/热更时立刻清空缓存与读写退避。 */
  resetState(): void {
    this.readQuietUntil = 0;
    this.reportQuietUntil = 0;
    this.bootGeneration += 1;
    this.bootCache.clear();
    this.bootPromises.clear();
    this.toolsGeneration += 1;
    this.mcpToolsCache = undefined;
    this.mcpToolsPromise = undefined;
  }

  /** 主动写记忆成功或会话压缩时失效稳态 Boot 缓存。 */
  invalidateBootCache(): void {
    this.bootGeneration += 1;
    this.bootCache.clear();
    this.bootPromises.clear();
  }

  /** 当前是否处于读/写退避窗口（供测试与诊断）。 */
  backoffState(): { readQuietUntil: number; reportQuietUntil: number } {
    return { readQuietUntil: this.readQuietUntil, reportQuietUntil: this.reportQuietUntil };
  }

  async probe(input: { baseUrl?: unknown; apiKey?: unknown } = {}): Promise<KiokuTestResult> {
    return probeKioku(this.home, input, {
      fetchImpl: this.fetchImpl,
      env: this.env,
      locale: this.getLocale(),
    });
  }

  // ---- 设备授权代理（deviceCode 和签发的 apiKey 永不发给浏览器） ----

  private settleDeviceFlow(flow: DeviceAuthFlow, result: KiokuDevicePollResult): KiokuDevicePollResult {
    flow.deviceCode = "";
    flow.settled = result;
    flow.settledAtMs = this.now();
    return result;
  }

  private pruneDeviceFlows(): void {
    const current = this.now();
    for (const [id, flow] of this.deviceFlows) {
      if (flow.settledAtMs !== undefined) {
        if (flow.settledAtMs + KIOKU_DEVICE_SETTLED_TTL_MS <= current) {
          this.deviceFlows.delete(id);
        }
      } else if (flow.expiresAtMs + 60_000 < current) {
        this.deviceFlows.delete(id);
      }
    }
    // 超过上限时优先淘汰已终结的流程，再淘汰最旧的活跃流程
    while (this.deviceFlows.size >= KIOKU_MAX_DEVICE_FLOWS) {
      let victim: string | undefined;
      for (const [id, flow] of this.deviceFlows) {
        if (flow.settledAtMs !== undefined) {
          victim = id;
          break;
        }
      }
      victim ??= this.deviceFlows.keys().next().value;
      if (!victim) break;
      this.deviceFlows.delete(victim);
    }
  }

  async startDeviceAuth(input: { baseUrl?: unknown; clientName?: unknown }): Promise<KiokuDeviceStartResult> {
    if (readDeploymentKiokuEnv(this.env).deployed) {
      throw new Error("Kioku 由部署配置，不能在此修改。");
    }
    const rawBase = typeof input.baseUrl === "string" ? input.baseUrl : "";
    const urlCheck = checkKiokuBaseUrl(rawBase);
    if (!urlCheck.ok) throw new Error(urlCheck.message);
    const baseUrl = urlCheck.baseUrl;
    const lang = acceptLanguage(this.getLocale());

    // 先检查 Kioku 健康与 API 代际
    let healthRes: Response;
    try {
      healthRes = await this.fetchImpl(`${baseUrl}/v1/health`, {
        method: "GET",
        headers: { "accept-language": lang },
        redirect: "manual",
        signal: AbortSignal.timeout(KIOKU_DEVICE_TIMEOUT_MS),
      });
    } catch {
      throw new Error("无法连接 Kioku 服务。");
    }
    if (isRedirect(healthRes.status)) throw new Error("Kioku 服务返回了重定向，请填写最终地址。");
    const healthData = jsonOrNull(await healthRes.text().catch(() => ""));
    const healthDbFailure = classifyHealth503(healthRes.status, healthData);
    if (healthDbFailure === "database_failed") {
      throw new Error(KIOKU_DATABASE_FAILED_MESSAGE);
    }
    if (healthDbFailure === "database_unavailable") {
      throw new Error("Kioku 数据库暂不可用。");
    }
    if (!healthRes.ok || !isRecord(healthData) || healthData.status !== "ok") {
      throw new Error("无法连接 Kioku 服务。");
    }
    if (healthData.api !== KIOKU_API_GENERATION) {
      throw new Error("Kioku 服务版本不兼容。");
    }

    const rawName = typeof input.clientName === "string" ? stripControl(input.clientName).trim() : "";
    const host = deviceKeyOf(this.env);
    const clientName = clip(rawName || (host ? `Hob (${host})` : "Hob"), 64);

    const requestAuthorize = async (runtimeFamily: "hob" | "generic") => {
      let res: Response;
      try {
        res = await this.fetchImpl(`${baseUrl}/v1/device/authorize`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "accept-language": lang,
          },
          body: JSON.stringify({ runtimeFamily, clientName }),
          redirect: "manual",
          signal: AbortSignal.timeout(KIOKU_DEVICE_TIMEOUT_MS),
        });
      } catch {
        throw new Error("无法发起 Kioku 设备授权。");
      }
      if (isRedirect(res.status)) throw new Error("Kioku 服务返回了重定向，请填写最终地址。");
      const data = jsonOrNull(await res.text().catch(() => ""));
      return { status: res.status, data };
    };

    let attempt = await requestAuthorize("hob");
    // 旧版 Kioku 尚未注册 runtimeFamily="hob" 时回 400，自动降级重试 "generic"
    if (attempt.status === 400) {
      attempt = await requestAuthorize("generic");
    }
    const authDbFailure = classifyHealth503(attempt.status, attempt.data);
    if (authDbFailure === "database_failed") {
      throw new Error(KIOKU_DATABASE_FAILED_MESSAGE);
    }
    if (authDbFailure === "database_unavailable") {
      throw new Error("Kioku 数据库暂不可用。");
    }
    if (attempt.status === 429) throw new Error("Kioku 授权请求过多，请稍后再试。");
    if (attempt.status === 404) throw new Error("当前 Kioku 服务不支持浏览器设备授权。");
    if (attempt.status !== 201 && attempt.status !== 200) {
      throw new Error("无法发起 Kioku 设备授权。");
    }
    const data = attempt.data;
    if (
      !isRecord(data) ||
      typeof data.deviceCode !== "string" ||
      !data.deviceCode ||
      typeof data.userCode !== "string" ||
      !data.userCode ||
      typeof data.verificationPath !== "string" ||
      !VERIFICATION_PATH.test(data.verificationPath)
    ) {
      throw new Error("Kioku 返回的授权响应无效。");
    }

    const rawExpires = typeof data.expiresIn === "number" && Number.isFinite(data.expiresIn) && data.expiresIn > 0 ? data.expiresIn : 600;
    const rawInterval = typeof data.interval === "number" && Number.isFinite(data.interval) && data.interval > 0 ? data.interval : 3;
    const expiresIn = Math.min(MAX_DEVICE_EXPIRES, Math.max(1, Math.round(rawExpires)));
    const interval = Math.min(MAX_DEVICE_INTERVAL, Math.max(MIN_DEVICE_INTERVAL, Math.round(rawInterval)));
    const expiresAtMs = this.now() + expiresIn * 1000;
    const verificationUrl = `${baseUrl}${data.verificationPath}`;

    this.pruneDeviceFlows();
    const id = `kd-${randomBytes(12).toString("hex")}`;
    this.deviceFlows.set(id, {
      id,
      baseUrl,
      deviceCode: data.deviceCode,
      userCode: data.userCode,
      verificationUrl,
      expiresAtMs,
      intervalSec: interval,
      cancelled: false,
    });
    return {
      id,
      baseUrl,
      userCode: data.userCode,
      verificationUrl,
      expiresAt: new Date(expiresAtMs).toISOString(),
      interval,
    };
  }

  hasDeviceFlow(id: string): boolean {
    return this.deviceFlows.has(id);
  }

  cancelDeviceAuth(id: string): boolean {
    const flow = this.deviceFlows.get(id);
    if (!flow) return false;
    flow.cancelled = true;
    flow.deviceCode = "";
    if (!flow.settled) {
      this.settleDeviceFlow(flow, { status: "cancelled" });
    }
    return true;
  }

  async pollDeviceAuth(
    id: string,
    getMemoryConfig: () => MemoryConfig,
    onApproved?: () => void,
  ): Promise<KiokuDevicePollResult | undefined> {
    const flow = this.deviceFlows.get(id);
    if (!flow) return undefined;
    if (flow.settledAtMs !== undefined && this.now() >= flow.settledAtMs + KIOKU_DEVICE_SETTLED_TTL_MS) {
      this.deviceFlows.delete(id);
      return undefined;
    }
    if (flow.settled) return flow.settled;
    if (flow.cancelled) return this.settleDeviceFlow(flow, { status: "cancelled" });
    if (this.now() >= flow.expiresAtMs) {
      return this.settleDeviceFlow(flow, { status: "expired" });
    }
    if (flow.inflightPoll) return flow.inflightPoll;

    const task = this.doPollDeviceAuth(flow, getMemoryConfig, onApproved).finally(() => {
      if (flow.inflightPoll === task) flow.inflightPoll = undefined;
    });
    flow.inflightPoll = task;
    return task;
  }

  private async doPollDeviceAuth(
    flow: DeviceAuthFlow,
    getMemoryConfig: () => MemoryConfig,
    onApproved?: () => void,
  ): Promise<KiokuDevicePollResult> {
    if (readDeploymentKiokuEnv(this.env).deployed) {
      return this.settleDeviceFlow(flow, { status: "failed", error: "Kioku 由部署配置，不能在此修改。" });
    }
    if (flow.cancelled || !flow.deviceCode) {
      return this.settleDeviceFlow(flow, { status: "cancelled" });
    }
    const lang = acceptLanguage(this.getLocale());
    let res: Response;
    try {
      res = await this.fetchImpl(`${flow.baseUrl}/v1/device/token`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "accept-language": lang,
        },
        body: JSON.stringify({ deviceCode: flow.deviceCode }),
        redirect: "manual",
        signal: AbortSignal.timeout(KIOKU_DEVICE_TIMEOUT_MS),
      });
    } catch {
      return flow.cancelled ? this.settleDeviceFlow(flow, { status: "cancelled" }) : { status: "pending" };
    }
    if (flow.cancelled) return this.settleDeviceFlow(flow, { status: "cancelled" });
    if (isRedirect(res.status)) {
      return this.settleDeviceFlow(flow, { status: "failed", error: "Kioku 服务返回了重定向，请填写最终地址。" });
    }
    if (res.status === 429) return { status: "pending" };
    if (res.status === 404 || res.status === 410) {
      return this.settleDeviceFlow(flow, { status: "expired" });
    }
    const data = jsonOrNull(await res.text().catch(() => ""));
    if (flow.cancelled) return this.settleDeviceFlow(flow, { status: "cancelled" });
    if (!res.ok || !isRecord(data) || typeof data.status !== "string") {
      return { status: "pending" };
    }
    if (data.status === "pending") return { status: "pending" };
    if (data.status === "denied") {
      return this.settleDeviceFlow(flow, { status: "denied" });
    }
    if (data.status === "expired") {
      return this.settleDeviceFlow(flow, { status: "expired" });
    }
    if (data.status === "approved") {
      let issuedKey = typeof data.key === "string" ? data.key.trim() : "";
      if (!issuedKey && Array.isArray(data.keys)) {
        const issued = data.keys.find(
          (entry): entry is Record<string, unknown> =>
            isRecord(entry) && entry.status === "issued" && typeof entry.key === "string" && entry.key.trim() !== "",
        );
        if (issued) issuedKey = String(issued.key).trim();
      }
      if (!isValidKiokuApiKey(issuedKey)) {
        return this.settleDeviceFlow(flow, { status: "failed", error: "Kioku 签发的访问密钥格式无效。" });
      }
      // 落盘前二次检查取消态，防止读取响应期间用户取消仍写入配置
      if (flow.cancelled) {
        return this.settleDeviceFlow(flow, { status: "cancelled" });
      }
      // 明文 Key 仅由服务端 0600 落盘并刷新 whoami，绝不回传浏览器
      try {
        saveKiokuConnection(this.home, { baseUrl: flow.baseUrl, apiKey: issuedKey }, this.env);
      } catch (error) {
        return this.settleDeviceFlow(flow, {
          status: "failed",
          error: error instanceof Error ? error.message : "保存 Kioku 配置失败。",
        });
      }
      this.resetState();
      await this.probe({}).catch(() => undefined);
      onApproved?.();
      return this.settleDeviceFlow(flow, { status: "approved", memory: getMemoryConfig() });
    }
    return { status: "pending" };
  }

  // ---- 稳态 Boot（进程级缓存 + 单飞去重 + episodes 分离） ----

  async fetchBoot(input: KiokuBootInput = {}): Promise<KiokuBootResult> {
    const resolved = resolveKiokuConfig(this.home, this.env);
    if (!resolved.configured || !resolved.baseUrl || !resolved.apiKey || !resolved.keyHash) {
      return { stable: "", episodes: "", fetched: false };
    }
    let projectSlug = "";
    if (input.boundExternalCwd && input.cwd) {
      const proj = await projectOfAsync(input.cwd);
      projectSlug = (proj.repoName || proj.dirName || "").trim();
    }
    const locale = this.getLocale();
    const budget =
      typeof input.budget === "number" && Number.isInteger(input.budget) && input.budget >= 1000 && input.budget <= 20000
        ? input.budget
        : undefined;
    const episodeLimit =
      typeof input.episodeLimit === "number" &&
      Number.isInteger(input.episodeLimit) &&
      input.episodeLimit >= 0 &&
      input.episodeLimit <= 10
        ? input.episodeLimit
        : undefined;
    const cacheKey = `${resolved.baseUrl}\0${resolved.keyHash}\0${projectSlug}\0${locale}\0${budget ?? ""}\0${episodeLimit ?? ""}`;
    if (!input.bypassCache) {
      const cached = this.bootCache.get(cacheKey);
      if (cached) {
        return { stable: cached.stable, episodes: cached.episodes, fetched: true };
      }
      const inflight = this.bootPromises.get(cacheKey);
      if (inflight) return inflight;
    }
    if (this.now() < this.readQuietUntil) {
      return { stable: "", episodes: "", fetched: false };
    }

    const gen = this.bootGeneration;
    const task = (async (): Promise<KiokuBootResult> => {
      // 首次尚未有 profile（如部署 env 模式启动），先探测 whoami 拿到准确权限再裁剪引导
      if (!resolved.profile) {
        await this.probe({}).catch(() => undefined);
      }

      const url = new URL(`${resolved.baseUrl}/v1/boot`);
      url.searchParams.set("runtime", "hob");
      const devKey = deviceKeyOf(this.env);
      if (devKey) url.searchParams.set("deviceKey", devKey);
      if (projectSlug) url.searchParams.set("project", projectSlug);
      if (budget !== undefined) url.searchParams.set("budget", String(budget));
      if (episodeLimit !== undefined) url.searchParams.set("episodeLimit", String(episodeLimit));

      let res: Response;
      try {
        res = await this.fetchImpl(url.toString(), {
          method: "GET",
          headers: {
            authorization: `Bearer ${resolved.apiKey}`,
            "accept-language": acceptLanguage(locale),
          },
          redirect: "manual",
          signal: AbortSignal.timeout(KIOKU_BOOT_TIMEOUT_MS),
        });
      } catch {
        this.readQuietUntil = this.now() + KIOKU_BACKOFF_MS;
        return { stable: "", episodes: "", fetched: false };
      }
      if (isRedirect(res.status) || !res.ok) {
        this.readQuietUntil = this.now() + KIOKU_BACKOFF_MS;
        return { stable: "", episodes: "", fetched: false };
      }
      const data = jsonOrNull(await res.text().catch(() => ""));
      if (!isRecord(data) || !Array.isArray(data.entries)) {
        this.readQuietUntil = this.now() + KIOKU_BACKOFF_MS;
        return { stable: "", episodes: "", fetched: false };
      }

      const linkedTitles = parseLinkedTitles(data.linkedTitles);
      const payload: KiokuBootPayload = {
        entries: data.entries as KiokuBootEntry[],
        episodes: Array.isArray(data.episodes) ? (data.episodes as KiokuEpisodeItem[]) : [],
        omitted: Array.isArray(data.omitted) ? stringArray(data.omitted) : [],
        ...(Array.isArray(data.omittedItems) ? { omittedItems: data.omittedItems as KiokuBootOmittedItem[] } : {}),
        ...(linkedTitles ? { linkedTitles } : {}),
      };
      const perms = this.permissions();
      const stable = formatKiokuBootStable(payload, perms);
      const episodes = formatKiokuEpisodes(payload.episodes);
      if (this.bootGeneration === gen) {
        this.bootCache.set(cacheKey, { stable, episodes, fetchedAt: this.now() });
      }
      return { stable, episodes, fetched: true };
    })().finally(() => {
      if (this.bootPromises.get(cacheKey) === task) this.bootPromises.delete(cacheKey);
    });
    if (!input.bypassCache) this.bootPromises.set(cacheKey, task);
    return task;
  }

  // ---- 每轮召回（prompt.submit，5s 超时，失败静默降级） ----

  async recallTurn(input: KiokuRecallInput): Promise<string> {
    if (isTrivialPrompt(input.prompt)) return "";
    const resolved = resolveKiokuConfig(this.home, this.env);
    if (!resolved.configured || !resolved.baseUrl || !resolved.apiKey) return "";
    if (this.now() < this.readQuietUntil) return "";

    const project = input.boundExternalCwd && input.cwd ? await projectOfAsync(input.cwd) : undefined;
    const hasProject = Boolean(project?.dirName || project?.repoName);
    const devKey = deviceKeyOf(this.env);
    const body = {
      event: "prompt.submit" as const,
      sessionId: clip(input.sessionId, KIOKU_MAX_SESSION_ID),
      ...(devKey ? { deviceKey: devKey } : {}),
      ...(hasProject ? { project } : {}),
      runtime: "hob",
      ...(input.chatType ? { context: { chatType: input.chatType } } : {}),
      prompt: clip(input.prompt.trim(), KIOKU_MAX_PROMPT),
    };

    let res: Response;
    try {
      res = await this.fetchImpl(`${resolved.baseUrl}/v1/lifecycle/event`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${resolved.apiKey}`,
          "accept-language": acceptLanguage(this.getLocale()),
        },
        body: JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(KIOKU_RECALL_TIMEOUT_MS),
      });
    } catch {
      this.readQuietUntil = this.now() + KIOKU_BACKOFF_MS;
      return "";
    }
    if (isRedirect(res.status) || !res.ok) {
      this.readQuietUntil = this.now() + KIOKU_BACKOFF_MS;
      return "";
    }
    const data = jsonOrNull(await res.text().catch(() => ""));
    if (!isRecord(data)) return "";
    const text = extractHostOutputContext(data.hostOutput)?.trim() ?? "";
    return text ? clip(text, KIOKU_RECALL_MAX_CHARS) : "";
  }

  // ---- 回合上报（turn.end，按 sessionId 严格串行 Promise 链 + 独立写退避） ----

  reportTurnEnd(input: KiokuTurnEndInput): Promise<void> {
    const sessionId = clip(input.sessionId.trim(), KIOKU_MAX_SESSION_ID);
    const user = input.user.trim();
    if (!sessionId || !user) return Promise.resolve();

    const prev = this.reportChains.get(sessionId) ?? Promise.resolve();
    const task = prev
      .catch(() => undefined)
      .then(() => this.sendTurnEndNow({ ...input, sessionId, user }))
      .catch(() => undefined);
    const tracked = task.finally(() => {
      if (this.reportChains.get(sessionId) === tracked) {
        this.reportChains.delete(sessionId);
      }
    });
    this.reportChains.set(sessionId, tracked);
    return tracked;
  }

  private async sendTurnEndNow(input: KiokuTurnEndInput): Promise<void> {
    const resolved = resolveKiokuConfig(this.home, this.env);
    if (!resolved.configured || !resolved.baseUrl || !resolved.apiKey) return;
    if (resolved.profile && !resolved.profile.canWrite) return;
    if (this.now() < this.reportQuietUntil) return;

    const project = input.boundExternalCwd && input.cwd ? await projectOfAsync(input.cwd) : undefined;
    const hasProject = Boolean(project?.dirName || project?.repoName);
    const devKey = deviceKeyOf(this.env);
    const body = {
      event: "turn.end" as const,
      sessionId: input.sessionId,
      ...(devKey ? { deviceKey: devKey } : {}),
      ...(hasProject ? { project } : {}),
      ...(input.chatType ? { context: { chatType: input.chatType } } : {}),
      user: clip(input.user, KIOKU_MAX_PROMPT),
      reply: clip(input.reply.trim(), KIOKU_MAX_REPLY),
    };

    let res: Response;
    try {
      res = await this.fetchImpl(`${resolved.baseUrl}/v1/lifecycle/event`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${resolved.apiKey}`,
          "accept-language": acceptLanguage(this.getLocale()),
        },
        body: JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(KIOKU_REPORT_TIMEOUT_MS),
      });
    } catch {
      this.reportQuietUntil = this.now() + KIOKU_BACKOFF_MS;
      return;
    }
    if (isRedirect(res.status) || !res.ok) {
      this.reportQuietUntil = this.now() + KIOKU_BACKOFF_MS;
    }
  }

  /**
   * 压缩前通知 Kioku：先短暂等待本会话在途 turn.end 落盘，再发送 session.pre_compact 生命周期事件。
   * 服务端尚未支持该事件（如 400/404/405/501）或网络异常时静默跳过，不触发写退避、不阻塞压缩。
   */
  async reportPreCompact(input: KiokuPreCompactInput): Promise<void> {
    const sessionId = clip(input.sessionId.trim(), KIOKU_MAX_SESSION_ID);
    const transcript = input.transcript.trim();
    if (!sessionId || !transcript || input.signal?.aborted) return;

    const resolved = resolveKiokuConfig(this.home, this.env);
    if (!resolved.configured || !resolved.baseUrl || !resolved.apiKey) return;
    if (resolved.profile && !resolved.profile.canWrite) return;

    // 先等待同会话正在发往 Kioku 的 turn.end（受 signal 约束）
    const inflight = this.reportChains.get(sessionId);
    if (inflight) {
      await Promise.race([
        inflight.catch(() => undefined),
        new Promise<void>((resolve) => {
          if (input.signal?.aborted) {
            resolve();
            return;
          }
          const timer = setTimeout(resolve, 500);
          timer.unref?.();
          input.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        }),
      ]);
      if (input.signal?.aborted) return;
    }

    const project = input.boundExternalCwd && input.cwd ? await projectOfAsync(input.cwd) : undefined;
    const hasProject = Boolean(project?.dirName || project?.repoName);
    const devKey = deviceKeyOf(this.env);
    const body = {
      event: "session.pre_compact" as const,
      sessionId,
      ...(devKey ? { deviceKey: devKey } : {}),
      ...(hasProject ? { project } : {}),
      ...(input.chatType ? { context: { chatType: input.chatType } } : {}),
      reason: input.reason,
      tokensBefore: input.tokensBefore,
      transcript: clip(transcript, 12_000),
    };

    const timeoutSignal = AbortSignal.timeout(Math.min(KIOKU_REPORT_TIMEOUT_MS, 1_500));
    const signal = input.signal ? AbortSignal.any([timeoutSignal, input.signal]) : timeoutSignal;
    try {
      await this.fetchImpl(`${resolved.baseUrl}/v1/lifecycle/event`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${resolved.apiKey}`,
          "accept-language": acceptLanguage(this.getLocale()),
        },
        body: JSON.stringify(body),
        redirect: "manual",
        signal,
      });
    } catch {
      // 压缩前通知属于尽力而为，失败或不支持时静默跳过，不污染正常 turn.end 退避
    }
  }

  /** 有界排空所有在途 turn.end 上报（用于 runtime.close()）。 */
  async flush(timeoutMs = 5_000): Promise<void> {
    if (!this.reportChains.size) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...this.reportChains.values()]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** 关机清理：排空在途上报并释放内存流程与缓存。 */
  async close(timeoutMs = 5_000): Promise<void> {
    await this.flush(timeoutMs);
    this.deviceFlows.clear();
    this.resetState();
  }

  // ---- 无状态 MCP 客户端（POST /v1/mcp，JSON & SSE 兼容，1h 工具缓存，30s 调用超时） ----

  cachedMcpTools(): KiokuMcpToolSpec[] | undefined {
    const resolved = resolveKiokuConfig(this.home, this.env);
    if (!resolved.configured || !resolved.baseUrl || !resolved.keyHash) return undefined;
    const cacheKey = `${resolved.baseUrl}\0${resolved.keyHash}`;
    if (
      this.mcpToolsCache &&
      this.mcpToolsCache.cacheKey === cacheKey &&
      this.now() - this.mcpToolsCache.fetchedAt < KIOKU_TOOLS_CACHE_TTL_MS
    ) {
      return this.mcpToolsCache.tools;
    }
    return undefined;
  }

  private async mcpCall(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
    resolved = resolveKiokuConfig(this.home, this.env),
  ): Promise<unknown> {
    if (!resolved.configured || !resolved.baseUrl || !resolved.apiKey) {
      throw new Error("Kioku 尚未配置完成。");
    }
    const combined = signal
      ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal])
      : AbortSignal.timeout(timeoutMs);
    const reqId = this.rpcId++;

    let res: Response;
    let text: string;
    try {
      res = await this.fetchImpl(`${resolved.baseUrl}/v1/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${resolved.apiKey}`,
          "accept-language": acceptLanguage(this.getLocale()),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: reqId, method, params }),
        redirect: "manual",
        signal: combined,
      });
      text = await res.text();
    } catch (error) {
      if (signal?.aborted) throw new Error("Kioku 请求已取消。");
      const name = error instanceof Error ? error.name : "";
      if (name === "TimeoutError" || name === "AbortError") {
        throw new Error(`Kioku 请求超时（${Math.round(timeoutMs / 1000)} 秒）。`);
      }
      throw new Error("无法连接 Kioku 服务。");
    }

    if (isRedirect(res.status)) throw new Error("Kioku 服务返回了重定向。");
    if (res.status === 401 || res.status === 403) throw new Error("Kioku API Key 无效或权限不足。");
    const mcpDbFailure = classifyHealth503(res.status, jsonOrNull(text));
    if (mcpDbFailure === "database_failed") {
      throw new Error(KIOKU_DATABASE_FAILED_MESSAGE);
    }
    if (mcpDbFailure === "database_unavailable") {
      throw new Error("Kioku 数据库暂不可用。");
    }
    if (!res.ok) throw new Error(`Kioku 服务返回错误（HTTP ${res.status}）。`);

    const data = parseMcpPayload(text, res.headers.get("content-type") ?? "", reqId);
    if (!isRecord(data)) throw new Error("Kioku MCP 返回了无法解析的响应。");
    if (isRecord(data.error)) {
      const rawReason = typeof data.error.message === "string" ? redactApiKey(data.error.message, resolved.apiKey) : "";
      const reason = rawReason ? clipWithEllipsis(inlineText(rawReason), 200) : "";
      throw new Error(reason ? `Kioku 拒绝了请求：${reason}` : "Kioku 拒绝了请求。");
    }
    return data.result;
  }

  async listMcpTools(options: { force?: boolean; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<KiokuMcpToolSpec[]> {
    const resolved = resolveKiokuConfig(this.home, this.env);
    if (!resolved.configured || !resolved.baseUrl || !resolved.keyHash) return [];
    const cacheKey = `${resolved.baseUrl}\0${resolved.keyHash}`;
    if (!options.force) {
      const cached = this.cachedMcpTools();
      if (cached) return cached;
      if (this.mcpToolsPromise) return this.mcpToolsPromise;
    }

    const gen = this.toolsGeneration;
    const timeoutMs = options.timeoutMs ?? KIOKU_MCP_TOOLS_TIMEOUT_MS;
    const promise = (async () => {
      const result = await this.mcpCall("tools/list", {}, timeoutMs, options.signal);
      const rawTools = isRecord(result) && Array.isArray(result.tools) ? result.tools : [];
      const tools: KiokuMcpToolSpec[] = [];
      for (const tool of rawTools) {
        if (
          isRecord(tool) &&
          typeof tool.name === "string" &&
          tool.name &&
          typeof tool.description === "string" &&
          isRecord(tool.inputSchema)
        ) {
          tools.push({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          });
        }
      }
      if (this.toolsGeneration === gen) {
        this.mcpToolsCache = { cacheKey, tools, fetchedAt: this.now() };
      }
      return tools;
    })().finally(() => {
      if (this.mcpToolsPromise === promise) this.mcpToolsPromise = undefined;
    });
    this.mcpToolsPromise = promise;
    return promise;
  }

  async callMcpTool(
    name: string,
    args: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<{ text: string; isError: boolean }> {
    return this.callResolvedTool(resolveKiokuConfig(this.home, this.env), name, args, signal);
  }

  private async callResolvedTool(
    resolved: ResolvedKiokuConfig,
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ text: string; isError: boolean }> {
    const result = await this.mcpCall(
      "tools/call",
      { name, arguments: args },
      KIOKU_MCP_CALL_TIMEOUT_MS,
      signal,
      resolved,
    );
    const blocks = isRecord(result) && Array.isArray(result.content) ? result.content : [];
    const text = blocks
      .filter((block): block is { type: "text"; text: string } => isRecord(block) && block.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("\n");
    const isError = isRecord(result) && result.isError === true;
    if (!isError && KIOKU_WRITE_TOOL_NAMES.has(name)) {
      this.invalidateBootCache();
    }
    return { text, isError };
  }

  // ---- 本地 pi-memory MEMORY.md 幂等迁入 Kioku（单飞锁 + 永久保留本地文件） ----

  async importLocalMemoryToKioku(): Promise<LocalMemoryMigrateResult> {
    if (this.migratePromise) return this.migratePromise;
    const task = this.doImportLocalMemoryToKioku().finally(() => {
      if (this.migratePromise === task) this.migratePromise = undefined;
    });
    this.migratePromise = task;
    return task;
  }

  private async doImportLocalMemoryToKioku(): Promise<LocalMemoryMigrateResult> {
    const resolved = resolveKiokuConfig(this.home, this.env);
    if (!resolved.configured || !resolved.baseUrl) {
      throw new Error("Kioku 尚未配置完成：请先通过浏览器授权登录，或填写服务地址与 API Key。");
    }
    if (resolved.profile && !resolved.profile.canWrite) {
      throw new Error("当前 Kioku API Key 没有写入权限，无法导入本地记忆。");
    }

    // 只用批次开始时的连接发送和记账。重新读取的配置只用于决定能否继续。
    const scope = migrationScope(resolved);
    const configurationChanged = () => {
      const current = resolveKiokuConfig(this.home, this.env);
      return !current.configured || current.source !== resolved.source || current.baseUrl !== resolved.baseUrl ||
        current.apiKey !== resolved.apiKey || current.profile?.canWrite === false ||
        current.profile?.accountScope !== resolved.profile?.accountScope;
    };
    const migrated = prepareMigratedLocalStore(this.home);
    const plan = buildLocalMemoryMigrationPlan(this.home, migrated.items, resolved.baseUrl, undefined, scope);
    if (plan.incomplete) {
      throw new Error(localMemoryIssueText(plan.incompleteCode));
    }

    let imported = 0;
    const skipped = plan.items.filter((item) => item.matched).length;
    let stopped = false;
    let failed = 0;
    const errors: string[] = [];

    // 先把当前 Kioku 目标已导入过的来源记录映射为精确的 entryKey 并持久化，
    // 保证每个 Kioku 目标在格式升级后保持幂等（不重复调用 kioku_create），且不误伤同文本的新笔记或其它旧笔记。
    let backfilledCount = 0;
    for (const item of plan.items) {
      if (item.matched?.needsBackfill) {
        migrated.items.push({
          hash: item.entry.hash,
          ...(item.entryKey !== undefined ? { entryKey: item.entryKey } : {}),
          migratedAt: item.matched.record.migratedAt || new Date(this.now()).toISOString(),
          baseUrl: resolved.baseUrl,
          scope,
        });
        backfilledCount += 1;
      }
    }
    if (backfilledCount > 0) {
      try {
        writeSecureJsonAtomic(kiokuDir(this.home), "migrated-local.json", migrated, "Kioku");
      } catch (error) {
        migrated.items.splice(migrated.items.length - backfilledCount, backfilledCount);
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`本地迁移标记无法记账（${detail}），已取消导入且没有调用远端。`);
      }
    }

    for (const item of plan.items) {
      if (item.matched) continue;
      if (configurationChanged()) {
        stopped = true;
        break;
      }
      const { entry } = item;
      try {
        const res = await this.callResolvedTool(resolved, "kioku_create", {
          title: clip(entry.title, 80),
          content: entry.content,
          change_summary: entry.stamp ? `从 Hob 本地记忆导入 (${entry.stamp})` : "从 Hob 本地记忆导入",
        });
        if (res.isError) {
          failed += 1;
          const safeText = redactApiKey(res.text, resolved.apiKey);
          errors.push(clipWithEllipsis(inlineText(safeText) || `导入「${entry.title}」失败`, 160));
          continue;
        }
        migrated.items.push({
          hash: entry.hash,
          ...(item.entryKey !== undefined ? { entryKey: item.entryKey } : {}),
          migratedAt: new Date(this.now()).toISOString(),
          baseUrl: resolved.baseUrl,
          scope,
        });
        try {
          writeSecureJsonAtomic(kiokuDir(this.home), "migrated-local.json", migrated, "Kioku");
        } catch (error) {
          // 远端已创建但记不上账：立刻停手，继续调用只会造出更多无法记账的重复条目
          migrated.items.pop();
          failed += 1;
          const detail = error instanceof Error ? error.message : String(error);
          errors.push(`「${clip(entry.title, 80)}」已在远端创建，但本地迁移记录写不进去（${detail}），本次导入已停止`);
          break;
        }
        imported += 1;
      } catch (error) {
        failed += 1;
        const message = error instanceof Error ? redactApiKey(error.message, resolved.apiKey) : `导入「${entry.title}」失败`;
        errors.push(message);
      }
    }

    // 最后一条在途时也可能换了连接。已确认的响应仍记给原目标，不把原目标进度应用到新连接。
    const localMemory = localMemorySummary(this.home, resolved.baseUrl, scope);
    stopped ||= configurationChanged();
    return {
      total: plan.items.length,
      ...(stopped ? {
        stopReason: "configuration_changed" as const,
        unattempted: plan.items.length - imported - failed - skipped,
      } : {}),
      imported,
      skipped,
      failed,
      errors,
      localMemory,
    };
  }
}

/** 独立便捷函数：仅读取 MEMORY.md 并经 kioku_create 幂等迁入 Kioku（永久保留本地目录）。 */
export async function importLocalMemoryToKioku(
  home: string,
  service?: KiokuService,
): Promise<LocalMemoryMigrateResult> {
  const client = service ?? new KiokuService({ home });
  return client.importLocalMemoryToKioku();
}
