// 自带密码库的全部存取、旧文件迁移、验证码计算、批量导入与 CSV 导出。
// 数据存在数据库的 system/passwords.json（storage-map.ts 登记为密文，由主密钥 AES-256-GCM 加密）。
import { createDecipheriv, randomBytes, randomInt } from "node:crypto";
import { chmodSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, readSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type {
  CredentialUri,
  Iso,
  PasskeyCredential,
  PasswordCode,
  PasswordImportResult,
  PasswordInput,
  PasswordSecret,
  PasswordView,
  PasswordsView,
  PluginLoginView,
  UriMatchMode,
} from "../../shared/types.ts";
import { loginKeys } from "../../shared/passwords.ts";
import { userDb, type UserDb } from "./db.ts";
import { sandboxFor } from "./sandbox/index.ts";
import { openChecked, realInside } from "./sandbox/workspace.ts";
import { parseTotpSecret, totpAt } from "./totp.ts";
import { credentialUriText, matchUriEntry, normalizeCredentialUris, parseUrl } from "./uri-match.ts";

export const PASSWORDS_PATH = "system/passwords.json";
export const VAULT_BACKUP_PREFIX = "backup-vault-";
export const MAX_PASSWORDS_BYTES = 16 * 1024 * 1024;
export const MAX_IMPORT_ROWS = 5_000;

const MIGRATING_PATH = "system/passwords-migrating.json";
const BACKUP_MARKER = ".hob-backup.json";
const MAX_HISTORY = 10;
const DELETED_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LEGACY_KEY_BYTES = 32;

export interface PasswordFolder {
  id: string;
  name: string;
}

export interface PasswordHistoryEntry {
  password: string;
  replacedAt: Iso;
}

export interface StoredUri {
  uri: string;
  match?: UriMatchMode | null;
}

export interface StoredLogin {
  username: string;
  password: string;
  uris: (StoredUri | string)[];
  totp?: string;
  notes?: string;
  fido2Credentials?: PasskeyCredential[];
}

export interface PasswordItem {
  id: string;
  type: 1;
  name: string;
  folderId?: string;
  createdAt?: Iso;
  updatedAt?: Iso;
  deletedAt?: Iso;
  history?: PasswordHistoryEntry[];
  login: StoredLogin;
}

export interface PasswordStoreData {
  folders: PasswordFolder[];
  items: PasswordItem[];
}

export interface SaveCredentialInput {
  id?: string;
  name: string;
  uris: (string | CredentialUri)[];
  username: string;
  password: string;
  folder?: string;
  totp?: string;
  notes?: string;
  passkeys?: PasskeyCredential[];
}

export interface CredentialSecretResult {
  username: string;
  password: string;
  totp?: string;
  notes?: string;
  passkeys?: PasskeyCredential[];
}

interface MigratingState {
  at: Iso;
  backupDir?: string;
}

/** 正在进行的旧数据迁移：按数据目录去重，防止并发启动重复搬。 */
const migrationsInFlight = new Map<string, Promise<void>>();

const initialVault = (): PasswordStoreData => ({ folders: [], items: [] });

export function rootUri(value: string): string {
  const text = String(value || "").trim();
  if (!text) return "";
  const parsed = parseUrl(text);
  if (parsed && (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname) return parsed.origin;
  return text;
}

function isLoginItem(item: unknown): item is PasswordItem {
  return Boolean(item && typeof item === "object" && (item as PasswordItem).login && typeof (item as PasswordItem).login === "object");
}

function itemUris(item: PasswordItem): string[] {
  return Array.isArray(item.login?.uris)
    ? item.login.uris.map((entry) => (typeof entry === "string" ? entry : entry?.uri)).filter((uri): uri is string => typeof uri === "string" && uri.length > 0)
    : [];
}

function passkeysOf(item: { login?: { fido2Credentials?: unknown } }): PasskeyCredential[] {
  if (!Array.isArray(item.login?.fido2Credentials)) return [];
  return item.login.fido2Credentials.filter(
    (entry): entry is PasskeyCredential =>
      Boolean(entry && typeof entry === "object" && typeof (entry as PasskeyCredential).credentialId === "string" && (entry as PasskeyCredential).credentialId),
  );
}

function historyOf(item: PasswordItem): PasswordHistoryEntry[] {
  if (!Array.isArray(item.history)) return [];
  return item.history.filter(
    (entry): entry is PasswordHistoryEntry =>
      Boolean(entry && typeof entry === "object" && typeof entry.password === "string" && typeof entry.replacedAt === "string"),
  );
}

function folderName(item: PasswordItem, vault: PasswordStoreData): string | undefined {
  if (!item.folderId) return undefined;
  return vault.folders.find((folder) => folder.id === item.folderId)?.name;
}

function ensureFolder(vault: PasswordStoreData, name: string): PasswordFolder | undefined {
  const trimmed = name.trim();
  if (!trimmed) return undefined;
  let found = vault.folders.find((folder) => folder.name === trimmed);
  if (!found) {
    found = { id: randomBytes(12).toString("hex"), name: trimmed };
    vault.folders.push(found);
  }
  return found;
}

function toPluginLoginView(item: PasswordItem, vault: PasswordStoreData): PluginLoginView {
  const uris = itemUris(item);
  const folder = folderName(item, vault);
  const passkeys = passkeysOf(item);
  return {
    id: String(item.id),
    name: String(item.name || ""),
    username: String(item.login?.username || ""),
    uris,
    ...(folder ? { folder } : {}),
    hasPassword: typeof item.login?.password === "string" && item.login.password.length > 0,
    hasTotp: typeof item.login?.totp === "string" && item.login.totp.length > 0,
    hasPasskey: passkeys.length > 0,
    ...(passkeys.length ? { rpIds: [...new Set(passkeys.map((entry) => String(entry.rpId || "")))].sort() } : {}),
  };
}

function toPasswordView(item: PasswordItem, vault: PasswordStoreData): PasswordView {
  return {
    ...toPluginLoginView(item, vault),
    ...(item.createdAt ? { createdAt: item.createdAt } : {}),
    ...(item.updatedAt ? { updatedAt: item.updatedAt } : {}),
    ...(item.deletedAt ? { deletedAt: item.deletedAt } : {}),
  };
}

function validateStoreShape(raw: unknown): PasswordStoreData {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("内容无效");
  const obj = raw as { folders?: unknown; items?: unknown };
  if (!Array.isArray(obj.folders) || !Array.isArray(obj.items)) throw new Error("内容无效");
  return {
    folders: obj.folders.filter((folder): folder is PasswordFolder => Boolean(folder && typeof folder === "object" && typeof (folder as PasswordFolder).id === "string" && typeof (folder as PasswordFolder).name === "string")),
    items: obj.items.filter(isLoginItem),
  };
}

/** 校验并解开备份恢复或旧数据里的 passwords.json 结构（不泄露明文）。 */
export function parsePasswordsDocument(text: string): PasswordStoreData {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("格式已损坏");
  }
  return validateStoreShape(parsed);
}

/** 清理超过 30 天的最近删除条目，返回是否有改动。 */
function purgeExpiredDeleted(vault: PasswordStoreData, nowMs: number): boolean {
  const before = vault.items.length;
  vault.items = vault.items.filter((item) => {
    if (!item.deletedAt) return true;
    const deletedMs = Date.parse(item.deletedAt);
    if (!Number.isFinite(deletedMs)) return true;
    return nowMs - deletedMs < DELETED_TTL_MS;
  });
  return vault.items.length !== before;
}

function readRawVault(db: UserDb): PasswordStoreData {
  if (!db.has(PASSWORDS_PATH)) return initialVault();
  const stored = db.read<unknown>(PASSWORDS_PATH, undefined);
  return validateStoreShape(stored);
}

function readAndPurge(db: UserDb, nowMs: number): PasswordStoreData {
  const vault = readRawVault(db);
  if (purgeExpiredDeleted(vault, nowMs)) {
    db.write(PASSWORDS_PATH, vault);
  }
  return vault;
}

/* ---------------- 旧数据迁移（plugin-data/vault/ → system/passwords.json） ---------------- */

/** 安全检查用户可写目录中的旧文件：拒绝符号链接、非普通文件和超限大文件。 */
function assertNotSymlinkSegment(path: string, label: string): void {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return;
  if (st.isSymbolicLink()) throw new Error(`旧密码库路径 ${label} 是符号链接，已拒绝读取。`);
}

function readLegacyFileBounded(home: string, filePath: string, label: string, maxBytes: number, exactBytes?: number): Buffer {
  assertNotSymlinkSegment(filePath, label);
  const st = lstatSync(filePath, { throwIfNoEntry: false });
  if (!st) throw new Error(`找不到旧密码库文件 ${label}`);
  if (!st.isFile()) throw new Error(`旧密码库文件 ${label} 不是普通文件`);

  const real = realInside(home, filePath);
  const fd = openChecked(real);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`旧密码库文件 ${label} 不是普通文件`);
    if (exactBytes !== undefined && stat.size !== exactBytes) {
      throw new Error(`旧密码库密钥文件 ${label} 大小不对（应为 ${exactBytes} 字节）`);
    }
    if (stat.size > maxBytes) {
      throw new Error(`旧密码库文件 ${label} 太大（超过 ${Math.ceil(maxBytes / 1024 / 1024)} MB 上限）`);
    }
    const buf = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const read = readSync(fd, buf, offset, stat.size - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    if (exactBytes !== undefined && offset !== exactBytes) {
      throw new Error(`旧密码库密钥文件 ${label} 读取不完整`);
    }
    return buf.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

function decryptLegacyVault(vaultBytes: Buffer, keyBytes: Buffer): PasswordStoreData {
  let envelope: unknown;
  try {
    envelope = JSON.parse(vaultBytes.toString("utf8"));
  } catch {
    throw new Error("格式已损坏");
  }
  if (
    !envelope
    || typeof envelope !== "object"
    || (envelope as Record<string, unknown>).version !== 1
    || typeof (envelope as Record<string, unknown>).iv !== "string"
    || typeof (envelope as Record<string, unknown>).tag !== "string"
    || typeof (envelope as Record<string, unknown>).data !== "string"
  ) {
    throw new Error("格式无效");
  }
  const env = envelope as { iv: string; tag: string; data: string };
  let plaintext: string;
  try {
    const decipher = createDecipheriv("aes-256-gcm", keyBytes, Buffer.from(env.iv, "base64"));
    decipher.setAuthTag(Buffer.from(env.tag, "base64"));
    plaintext = Buffer.concat([decipher.update(Buffer.from(env.data, "base64")), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("密钥不匹配或文件内容已损坏");
  }
  return parsePasswordsDocument(plaintext);
}

function writeLegacyBackup(home: string, vaultBytes: Buffer, keyBytes: Buffer, nowIso: Iso): string {
  const stamp = nowIso.replace(/[:.]/g, "-");
  const dir = join(home, "system", `${VAULT_BACKUP_PREFIX}${stamp}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  writeFileSync(join(dir, "vault.json"), vaultBytes, { mode: 0o600 });
  chmodSync(join(dir, "vault.json"), 0o600);
  writeFileSync(join(dir, "vault.key"), keyBytes, { mode: 0o600 });
  chmodSync(join(dir, "vault.key"), 0o600);
  writeFileSync(
    join(dir, BACKUP_MARKER),
    `${JSON.stringify({ version: 1, createdAt: nowIso, files: 2 })}\n`,
    { mode: 0o600 },
  );
  return dir;
}

async function removeLegacyVaultFiles(home: string, legacyDir: string, legacyVault: string, legacyKey: string): Promise<void> {
  const sandbox = sandboxFor(home);
  if (sandbox.kind === "container") {
    // 容器模式：plugin-data 是用户程序可写目录，删除交由沙箱内进程执行，避免宿主机跟随恶意软链
    if (lstatSync(legacyVault, { throwIfNoEntry: false })) await sandbox.remove(legacyVault);
    if (lstatSync(legacyKey, { throwIfNoEntry: false })) await sandbox.remove(legacyKey);
    return;
  }
  rmSync(legacyVault, { force: true });
  rmSync(legacyKey, { force: true });
  try {
    rmdirSync(legacyDir);
  } catch {
    // 目录非空或不存在时忽略
  }
}

function verifyItemsMatch(expected: PasswordStoreData, actual: PasswordStoreData): boolean {
  if (actual.items.length !== expected.items.length) return false;
  const expectedIds = expected.items.map((item) => String(item.id)).sort();
  const actualIds = actual.items.map((item) => String(item.id)).sort();
  return expectedIds.every((id, i) => id === actualIds[i]);
}

async function runLegacyMigration(home: string): Promise<void> {
  const db = userDb(home);
  const migrating = db.read<MigratingState | undefined>(MIGRATING_PATH, undefined);

  // 已迁移完成且无中断标记，直接跳过磁盘访问
  if (db.has(PASSWORDS_PATH) && !migrating) return;

  const pluginDataDir = join(home, "plugin-data");
  const legacyDir = join(pluginDataDir, "vault");
  const legacyVault = join(legacyDir, "vault.json");
  const legacyKey = join(legacyDir, "vault.key");

  // 逐级检查 plugin-data 与 plugin-data/vault 是否被换成符号链接
  assertNotSymlinkSegment(pluginDataDir, "plugin-data");
  assertNotSymlinkSegment(legacyDir, "plugin-data/vault");

  const hasLegacyVault = Boolean(lstatSync(legacyVault, { throwIfNoEntry: false }));
  if (!hasLegacyVault) {
    // 上次迁移已挪走旧文件，只差清掉标记
    if (migrating) db.remove(MIGRATING_PATH);
    return;
  }

  let vaultBytes: Buffer;
  let keyBytes: Buffer;
  let migrated: PasswordStoreData;
  try {
    vaultBytes = readLegacyFileBounded(home, legacyVault, "vault.json", MAX_PASSWORDS_BYTES);
    keyBytes = readLegacyFileBounded(home, legacyKey, "vault.key", LEGACY_KEY_BYTES, LEGACY_KEY_BYTES);
    migrated = decryptLegacyVault(vaultBytes, keyBytes);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`无法迁移旧密码库（原文件未改动）：${reason}`);
  }

  const nowIso = new Date().toISOString();
  const state: MigratingState = migrating ?? { at: nowIso };
  if (!migrating) db.write(MIGRATING_PATH, state);

  // 写入数据库并读回核对条数和每条 id；上次已写完并核对一致时不再重复写
  const alreadyWritten = db.has(PASSWORDS_PATH) && verifyItemsMatch(migrated, readRawVault(db));
  if (!alreadyWritten) {
    db.transaction(() => {
      db.write(PASSWORDS_PATH, migrated);
      const verify = readRawVault(db);
      if (!verifyItemsMatch(migrated, verify)) {
        throw new Error("写入数据库后核对条目不一致，已撤销迁移，旧文件未改动。");
      }
    });
    db.sync();
  }

  // 把旧文件留一份在 system/ 下（沙箱不可见），再移除 plugin-data/vault/ 中的旧文件
  if (!state.backupDir || !existsSync(join(state.backupDir, "vault.json"))) {
    const backupDir = writeLegacyBackup(home, vaultBytes, keyBytes, nowIso);
    db.write(MIGRATING_PATH, { ...state, backupDir });
    db.sync();
  }

  await removeLegacyVaultFiles(home, legacyDir, legacyVault, legacyKey);
  db.remove(MIGRATING_PATH);
  db.sync();
}

/**
 * 首次访问密码库前自动将 plugin-data/vault/ 的旧文件搬进数据库。
 * 同一数据目录并发调用共用一次迁移；解不开时抛出明确原因，绝不当成空库继续用。
 */
export async function ensurePasswordsMigrated(home: string): Promise<void> {
  const key = resolve(home);
  const existing = migrationsInFlight.get(key);
  if (existing) return existing;
  const task = runLegacyMigration(home).finally(() => {
    if (migrationsInFlight.get(key) === task) migrationsInFlight.delete(key);
  });
  migrationsInFlight.set(key, task);
  return task;
}

/* ---------------- 查询、保存、删除、恢复、历史、验证码 ---------------- */

function findMatchingLogin(vault: PasswordStoreData, uris: readonly string[], username: string): PasswordItem | undefined {
  const cleanUser = String(username || "").trim().toLowerCase();
  if (!cleanUser || !uris.length) return undefined;
  return vault.items.find((candidate) => {
    if (!isLoginItem(candidate) || candidate.deletedAt) return false;
    if (String(candidate.login?.username || "").trim().toLowerCase() !== cleanUser) return false;
    const existingUris = Array.isArray(candidate.login?.uris) ? candidate.login.uris : [];
    return uris.some((target) =>
      existingUris.some((entry) => matchUriEntry(entry as CredentialUri, target) !== null),
    );
  });
}

function findActiveItem(vault: PasswordStoreData, id: string): PasswordItem {
  const item = vault.items.find((candidate) => String(candidate.id) === String(id) && isLoginItem(candidate) && !candidate.deletedAt);
  if (!item) throw new Error("密码库里没有这个登录");
  return item;
}

/** 只给网址文字时（界面编辑），没改过的那条沿用原来的匹配方式。 */
function normalizeStoredUris(uris: readonly (string | CredentialUri)[], before: readonly (StoredUri | string)[] = []): StoredUri[] {
  const out: StoredUri[] = [];
  for (const entry of uris) {
    if (typeof entry === "string") {
      const trimmed = entry.trim();
      if (!trimmed) continue;
      const same = before.find((old): old is StoredUri => typeof old === "object" && old?.uri === trimmed);
      out.push(same ?? { uri: trimmed });
      continue;
    }
    if (entry && typeof entry === "object" && typeof entry.uri === "string") {
      const trimmed = entry.uri.trim();
      if (!trimmed) continue;
      out.push(entry.match !== undefined && entry.match !== null ? { uri: trimmed, match: entry.match } : { uri: trimmed });
    }
  }
  return out;
}

function updateItemFields(
  vault: PasswordStoreData,
  existing: PasswordItem | undefined,
  input: SaveCredentialInput,
  savedUris: (StoredUri | string)[],
  nowIso: Iso,
): { item: PasswordItem; folder?: string } {
  const selected = input.folder === undefined ? undefined : ensureFolder(vault, input.folder);
  const folderId = input.folder === undefined ? existing?.folderId : selected?.id;

  const login: StoredLogin = {
    ...(existing?.login ?? {}),
    username: input.username || "",
    password: input.password,
    uris: savedUris,
  };

  if (input.notes !== undefined) {
    const value = String(input.notes);
    if (value) login.notes = value;
    else delete login.notes;
  }

  if (input.totp !== undefined) {
    const value = String(input.totp);
    if (value) login.totp = value;
    else delete login.totp;
  }

  if (input.passkeys !== undefined) {
    const merged = passkeysOf({ login });
    for (const entry of input.passkeys) {
      const { credentialId, ...fields } = entry;
      const rest = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
      const index = merged.findIndex((candidate) => candidate.credentialId === credentialId);
      if (index >= 0) merged[index] = { ...merged[index], ...rest, credentialId } as PasskeyCredential;
      else merged.push({ ...rest, credentialId } as PasskeyCredential);
    }
    if (merged.length) login.fido2Credentials = merged;
    else delete login.fido2Credentials;
  }

  // 密码变了就记一条旧密码（新的在前，最多留 10 个）；密码没变或原本为空不记
  const history = existing ? [...historyOf(existing)] : [];
  if (existing && typeof existing.login?.password === "string" && existing.login.password && existing.login.password !== input.password) {
    history.unshift({ password: existing.login.password, replacedAt: nowIso });
    if (history.length > MAX_HISTORY) history.length = MAX_HISTORY;
  }

  const item: PasswordItem = existing ?? {
    id: randomBytes(12).toString("hex"),
    type: 1,
    name: "",
    createdAt: nowIso,
    login,
  };
  item.name = input.name || existing?.name || "";
  item.login = login;
  item.updatedAt = nowIso;
  if (!item.createdAt) item.createdAt = nowIso;
  if (history.length) item.history = history;
  else delete item.history;
  if (folderId) item.folderId = folderId;
  else delete item.folderId;

  if (!existing) vault.items.push(item);
  const savedFolder = folderId ? vault.folders.find((candidate) => candidate.id === folderId)?.name : undefined;
  return { item, ...(savedFolder ? { folder: savedFolder } : {}) };
}

/**
 * 凭据协议保存（供自带 MCP 的 credentials_save、save_login_submit 和旧版 /api/plugins/vault/logins 使用）：
 * 不带 id 时查找同站同用户名并复用已有条目、新建网址归整到根站；行为与旧版 server.mjs 一致。
 */
export async function saveCredential(
  home: string,
  input: SaveCredentialInput,
  nowMs: number = Date.now(),
): Promise<{ id: string; folder?: string }> {
  await ensurePasswordsMigrated(home);
  const db = userDb(home);
  return db.transaction(() => {
    const vault = readRawVault(db);
    purgeExpiredDeleted(vault, nowMs);
    const rawUris = (Array.isArray(input.uris) ? input.uris : [])
      .map((uri) => (typeof uri === "string" ? uri.trim() : credentialUriText(uri).trim()))
      .filter(Boolean);
    const normalizedUris = rawUris.map(rootUri);
    const existing = input.id ? findActiveItem(vault, input.id) : findMatchingLogin(vault, rawUris, input.username);
    const savedUris = input.id
      ? normalizeStoredUris(rawUris, existing?.login?.uris)
      : (existing?.login?.uris?.length ? existing.login.uris : normalizedUris.map((uri) => ({ uri })));
    const { item, folder } = updateItemFields(vault, existing, input, savedUris, new Date(nowMs).toISOString());
    db.write(PASSWORDS_PATH, vault);
    return { id: String(item.id), ...(folder ? { folder } : {}) };
  });
}

/**
 * 网页「密码」页保存（POST /api/passwords）：
 * 有 id 是改，没有是新加；uris 原样保留整份网址；totp、notes、folder 不给就保留原来的，给空字符串清掉。
 */
export async function savePassword(
  home: string,
  input: PasswordInput,
  nowMs: number = Date.now(),
): Promise<{ id: string; folder?: string }> {
  await ensurePasswordsMigrated(home);
  const db = userDb(home);
  return db.transaction(() => {
    const vault = readRawVault(db);
    purgeExpiredDeleted(vault, nowMs);
    const existing = input.id ? findActiveItem(vault, input.id) : undefined;
    // 新填的两步验证密钥当场验一次，不等到要用验证码时才发现写错；原来就存着的不拦
    if (input.totp?.trim() && input.totp !== existing?.login?.totp && parseTotpSecret(input.totp).kind === "code") {
      throw new Error("请填写两步验证密钥，不是当前的验证码");
    }
    const savedUris = normalizeStoredUris(input.uris, existing?.login?.uris);
    const { item, folder } = updateItemFields(vault, existing, input, savedUris, new Date(nowMs).toISOString());
    db.write(PASSWORDS_PATH, vault);
    return { id: String(item.id), ...(folder ? { folder } : {}) };
  });
}

/** 列出有效登录概况（供 MCP list_logins / credentials_list 用，不含密码、备注与私钥）。 */
export async function listLogins(
  home: string,
  filter: { search?: string; folder?: string } = {},
  nowMs: number = Date.now(),
): Promise<PluginLoginView[]> {
  await ensurePasswordsMigrated(home);
  const db = userDb(home);
  const vault = readAndPurge(db, nowMs);
  const needle = String(filter.search || "").toLowerCase();
  return vault.items
    .filter((item) => isLoginItem(item) && !item.deletedAt)
    .filter((item) => {
      if (filter.folder && folderName(item, vault) !== filter.folder) return false;
      if (!needle) return true;
      return [item.name, item.login?.username, ...itemUris(item), folderName(item, vault)].some((value) =>
        String(value || "").toLowerCase().includes(needle),
      );
    })
    .map((item) => toPluginLoginView(item, vault));
}

/** 列出全部文件夹名（供 save_login 卡片下拉框使用）。 */
export async function listFolders(home: string, nowMs: number = Date.now()): Promise<string[]> {
  await ensurePasswordsMigrated(home);
  const db = userDb(home);
  const vault = readAndPurge(db, nowMs);
  return [...new Set(vault.folders.map((folder) => folder.name).filter(Boolean))].sort((a, b) => a.localeCompare(b, "zh-CN"));
}

/** 网页「密码」页总览（GET /api/passwords）：按名称排，含最近删除与文件夹列表。 */
export async function listPasswords(home: string, nowMs: number = Date.now()): Promise<PasswordsView> {
  await ensurePasswordsMigrated(home);
  const db = userDb(home);
  const vault = readAndPurge(db, nowMs);
  const logins: PasswordView[] = [];
  const deleted: PasswordView[] = [];
  const folderSet = new Set<string>();
  for (const folder of vault.folders) {
    if (folder.name) folderSet.add(folder.name);
  }
  for (const item of vault.items) {
    if (!isLoginItem(item)) continue;
    const view = toPasswordView(item, vault);
    if (item.deletedAt) deleted.push(view);
    else {
      logins.push(view);
      if (view.folder) folderSet.add(view.folder);
    }
  }
  logins.sort((a, b) => a.name.localeCompare(b.name, "zh-CN") || a.username.localeCompare(b.username, "zh-CN"));
  deleted.sort((a, b) => (b.deletedAt ?? "").localeCompare(a.deletedAt ?? "") || a.name.localeCompare(b.name, "zh-CN"));
  const folders = [...folderSet].sort((a, b) => a.localeCompare(b, "zh-CN"));
  return { logins, deleted, folders };
}

/** 凭据协议读密（供 MCP credentials_secret 用：含 passkeys 私钥，只在 Hob 填写/认证时经过内存）。 */
export async function getCredentialSecret(
  home: string,
  id: string,
  nowMs: number = Date.now(),
): Promise<CredentialSecretResult> {
  await ensurePasswordsMigrated(home);
  const db = userDb(home);
  const vault = readAndPurge(db, nowMs);
  const item = findActiveItem(vault, id);
  const passkeys = passkeysOf(item);
  return {
    username: String(item.login?.username || ""),
    password: String(item.login?.password || ""),
    ...(item.login?.totp ? { totp: String(item.login.totp) } : {}),
    ...(item.login?.notes ? { notes: String(item.login.notes) } : {}),
    ...(passkeys.length ? { passkeys } : {}),
  };
}

/** 网页「密码」页读密（POST /api/passwords/:id/secret）：含旧密码历史，不含通行密钥私钥。 */
export async function getPasswordSecret(
  home: string,
  id: string,
  nowMs: number = Date.now(),
): Promise<PasswordSecret> {
  await ensurePasswordsMigrated(home);
  const db = userDb(home);
  const vault = readAndPurge(db, nowMs);
  const item = findActiveItem(vault, id);
  return {
    username: String(item.login?.username || ""),
    password: String(item.login?.password || ""),
    ...(item.login?.totp ? { totp: String(item.login.totp) } : {}),
    ...(item.login?.notes ? { notes: String(item.login.notes) } : {}),
    history: historyOf(item),
  };
}

/** 计算一条登录当前的两步验证码（POST /api/passwords/:id/code）。 */
export async function getPasswordCode(
  home: string,
  id: string,
  nowMs: number = Date.now(),
): Promise<PasswordCode> {
  await ensurePasswordsMigrated(home);
  const db = userDb(home);
  const vault = readAndPurge(db, nowMs);
  const item = findActiveItem(vault, id);
  const totp = item.login?.totp;
  if (!totp) throw new Error("这条登录没有保存两步验证密钥");
  const secret = parseTotpSecret(totp);
  const code = totpAt(secret, nowMs);
  const period = secret.kind === "key" ? secret.period : 30;
  const periodMs = period * 1000;
  const expiresMs = secret.kind === "key"
    ? (Math.floor(nowMs / periodMs) + 1) * periodMs
    : nowMs + periodMs;
  return { code, period, expiresAt: new Date(expiresMs).toISOString() };
}

/** 删除一条登录：默认放进最近删除；已在最近删除里或 forever=true 时彻底删掉。 */
export async function deletePassword(
  home: string,
  id: string,
  options: { forever?: boolean; nowMs?: number } = {},
): Promise<{ forever: boolean }> {
  await ensurePasswordsMigrated(home);
  const nowMs = options.nowMs ?? Date.now();
  const db = userDb(home);
  return db.transaction(() => {
    const vault = readRawVault(db);
    purgeExpiredDeleted(vault, nowMs);
    const index = vault.items.findIndex((item) => String(item.id) === String(id) && isLoginItem(item));
    if (index < 0) throw new Error("密码库里没有这个登录");
    const item = vault.items[index]!;
    if (options.forever || item.deletedAt) {
      vault.items.splice(index, 1);
      db.write(PASSWORDS_PATH, vault);
      return { forever: true };
    }
    const nowIso = new Date(nowMs).toISOString();
    item.deletedAt = nowIso;
    item.updatedAt = nowIso;
    db.write(PASSWORDS_PATH, vault);
    return { forever: false };
  });
}

/** 从最近删除里恢复一条登录。 */
export async function restorePassword(
  home: string,
  id: string,
  nowMs: number = Date.now(),
): Promise<void> {
  await ensurePasswordsMigrated(home);
  const db = userDb(home);
  db.transaction(() => {
    const vault = readRawVault(db);
    purgeExpiredDeleted(vault, nowMs);
    const item = vault.items.find((candidate) => String(candidate.id) === String(id) && isLoginItem(candidate) && Boolean(candidate.deletedAt));
    if (!item) throw new Error("最近删除里没有这个登录");
    delete item.deletedAt;
    item.updatedAt = new Date(nowMs).toISOString();
    db.write(PASSWORDS_PATH, vault);
  });
}

export function generatePassword(options: {
  length: number;
  lowercase: boolean;
  uppercase: boolean;
  numbers: boolean;
  symbols: boolean;
}): { password: string } {
  const { length, lowercase, uppercase, numbers, symbols } = options;
  if (!Number.isInteger(length) || length < 4 || length > 128) throw new Error("密码长度须在 4 到 128 之间");
  const sets = [
    lowercase ? "abcdefghijklmnopqrstuvwxyz" : "",
    uppercase ? "ABCDEFGHIJKLMNOPQRSTUVWXYZ" : "",
    numbers ? "0123456789" : "",
    symbols ? "!@#$%^&*()-_=+[]{}:,.?" : "",
  ].filter(Boolean);
  if (!sets.length) throw new Error("至少选择一种密码字符");
  const chars = sets.join("");
  return { password: Array.from({ length }, () => chars[randomInt(chars.length)]).join("") };
}

/* ---------------- 批量导入与 Bitwarden CSV 导出 ---------------- */

export interface ImportRowWithPasskeys extends Omit<PasswordInput, "id" | "uris"> {
  uris: (string | CredentialUri)[];
  passkeys?: PasskeyCredential[];
}

const savedLoginKeys = (vault: PasswordStoreData): Set<string> => new Set(vault.items
  .filter((item) => isLoginItem(item) && !item.deletedAt)
  .flatMap((item) => loginKeys({ name: item.name || "", username: item.login?.username || "", uris: itemUris(item) })));

/** 批量导入登录（单事务一次写完）：已经有的跳过，怎么算已经有见 loginKeys。 */
export async function importPasswords(
  home: string,
  rows: readonly ImportRowWithPasskeys[],
  nowMs: number = Date.now(),
): Promise<PasswordImportResult> {
  await ensurePasswordsMigrated(home);
  const db = userDb(home);
  return db.transaction(() => {
    const vault = readRawVault(db);
    purgeExpiredDeleted(vault, nowMs);
    const seen = savedLoginKeys(vault);
    const nowIso = new Date(nowMs).toISOString();
    let added = 0;
    let skipped = 0;
    for (const row of rows) {
      const name = String(row.name || "");
      const username = String(row.username || "");
      const savedUris = normalizeStoredUris(row.uris);
      const keys = loginKeys({ name, username, uris: savedUris.map(({ uri }) => uri) });
      if (keys.some((key) => seen.has(key))) {
        skipped += 1;
        continue;
      }
      for (const key of keys) seen.add(key);
      updateItemFields(vault, undefined, { ...row, name, username }, savedUris, nowIso);
      added += 1;
    }
    if (added > 0) db.write(PASSWORDS_PATH, vault);
    return { added, skipped };
  });
}

export interface ExternalCredentialProvider {
  service: string;
  tool: string;
}

export interface ExternalCredentialPluginReader<TProvider extends ExternalCredentialProvider = ExternalCredentialProvider> {
  credentialProvidersForPlugin(pluginId: string, role?: "list" | "secret"): TProvider[];
  callCredential(provider: TProvider, args: Record<string, unknown>): Promise<Record<string, unknown>>;
}

function parseExternalPasskeys(raw: unknown): PasskeyCredential[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: PasskeyCredential[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.credentialId === "string" && rec.credentialId
      && typeof rec.rpId === "string" && rec.rpId
      && typeof rec.userHandle === "string"
      && typeof rec.keyValue === "string" && rec.keyValue
      && typeof rec.counter === "number" && Number.isInteger(rec.counter) && rec.counter >= 0
      && typeof rec.discoverable === "boolean"
    ) {
      out.push({
        credentialId: rec.credentialId,
        rpId: rec.rpId,
        userHandle: rec.userHandle,
        keyValue: rec.keyValue,
        counter: rec.counter,
        discoverable: rec.discoverable,
        ...(typeof rec.userName === "string" ? { userName: rec.userName } : {}),
      });
    }
  }
  return out.length ? out : undefined;
}

/**
 * 从另一个凭据插件整库搬进自带密码库（含网址、备注、两步验证密钥、通行密钥）。
 * 密码只在服务端内存经过，不经过浏览器，也不删除源插件里的记录。
 */
export async function importPasswordsFromPlugin<TProvider extends ExternalCredentialProvider>(
  home: string,
  plugins: ExternalCredentialPluginReader<TProvider>,
  pluginId: string,
  nowMs: number = Date.now(),
): Promise<PasswordImportResult> {
  if (!pluginId || pluginId === "vault") {
    throw new Error("不能从自带密码库导入到自己");
  }
  const listProvider = plugins.credentialProvidersForPlugin(pluginId, "list")[0];
  const secretProvider = plugins.credentialProvidersForPlugin(pluginId, "secret")[0];
  if (!listProvider || !secretProvider) {
    throw new Error("这个插件没有可用的密码列表或读取工具");
  }
  const listed = await plugins.callCredential(listProvider, {});
  const rawLogins = Array.isArray(listed.logins) ? listed.logins : [];

  // 已经有的不再去取密码
  await ensurePasswordsMigrated(home);
  const seen = savedLoginKeys(readAndPurge(userDb(home), nowMs));
  const pending: ImportRowWithPasskeys[] = [];
  let preSkipped = 0;

  for (const raw of rawLogins) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const id = typeof item.id === "string" ? item.id : "";
    if (!id) continue;
    const name = typeof item.name === "string" ? item.name : "";
    const listUsername = typeof item.username === "string" ? item.username : "";
    const uris = normalizeCredentialUris(item.uris);
    const folder = typeof item.folder === "string" && item.folder.trim() ? item.folder.trim() : undefined;

    const keys = loginKeys({ name, username: listUsername, uris: uris.map(credentialUriText) });
    if (keys.some((key) => seen.has(key))) {
      preSkipped += 1;
      continue;
    }
    for (const key of keys) seen.add(key);

    const secret = await plugins.callCredential(secretProvider, { id });
    const username = typeof secret.username === "string" ? secret.username : listUsername;
    const password = typeof secret.password === "string" ? secret.password : "";
    const totp = typeof secret.totp === "string" && secret.totp ? secret.totp : undefined;
    const notes = typeof secret.notes === "string" && secret.notes ? secret.notes : undefined;
    const passkeys = parseExternalPasskeys(secret.passkeys);

    pending.push({
      name,
      uris,
      username,
      password,
      ...(folder ? { folder } : {}),
      ...(totp ? { totp } : {}),
      ...(notes ? { notes } : {}),
      ...(passkeys ? { passkeys } : {}),
    });
  }

  const imported = pending.length
    ? await importPasswords(home, pending, nowMs)
    : { added: 0, skipped: 0 };
  return { added: imported.added, skipped: preSkipped + imported.skipped };
}

const EXPORT_HEADER = "folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp";

function csvCell(value: string): string {
  if (/[",\r\n]/.test(value)) return `"${value.replaceAll('"', '""')}"`;
  return value;
}

/** 导出全部有效登录为 Bitwarden 格式 CSV；多个网址用逗号连在 login_uri 里。 */
export async function exportPasswordsCsv(home: string, nowMs: number = Date.now()): Promise<string> {
  await ensurePasswordsMigrated(home);
  const db = userDb(home);
  const vault = readAndPurge(db, nowMs);
  const active = vault.items
    .filter((item) => isLoginItem(item) && !item.deletedAt)
    .sort((a, b) => (a.name || "").localeCompare(b.name || "", "zh-CN") || (a.login?.username || "").localeCompare(b.login?.username || "", "zh-CN"));
  const lines = [EXPORT_HEADER];
  for (const item of active) {
    const folder = folderName(item, vault) ?? "";
    const uris = itemUris(item).join(",");
    lines.push([
      folder,
      "",
      "login",
      item.name || "",
      item.login?.notes ?? "",
      "",
      "",
      uris,
      item.login?.username ?? "",
      item.login?.password ?? "",
      item.login?.totp ?? "",
    ].map(csvCell).join(","));
  }
  return `${lines.join("\n")}\n`;
}
