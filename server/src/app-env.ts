// 应用环境变量单一权威模块：键名/危险变量门禁、app.json 配置缓存读取、视图构建、原子更新、运行期/setup 装配与日志脱敏。
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  ENV_KEY_RE,
  MAX_ENV_VALUE_BYTES,
  isAllowedAppEnvKey,
  isForbiddenAppEnvKey,
  isValidAppEnvKey,
} from "../../shared/app-env.ts";
import { parseComputerPlace } from "../../shared/computers.ts";
import { t } from "../../shared/i18n.ts";
import type {
  AppConfigFieldState,
  AppConfigFieldView,
  AppConfigUpdateRequest,
  AppConfigView,
  AppCustomEnvItem,
} from "../../shared/types.ts";
import { assistantDir, engineDir } from "./config.ts";
import { proxyEnvironment } from "./network-proxy.ts";
import {
  parseConfigSchema,
  validatePluginValues,
  type PluginConfig,
  type PluginConfigField,
  type PluginConfigValue,
} from "./plugin-config.ts";
import type { HobRuntime } from "./runtime.ts";
import { prependPath } from "./script-tools.ts";
import { readSecrets, writeSecret, type Secrets } from "./secrets.ts";
import { scrubSubprocessEnv } from "./subprocess-env.ts";

export { ENV_KEY_RE, MAX_ENV_VALUE_BYTES, isAllowedAppEnvKey, isForbiddenAppEnvKey, isValidAppEnvKey };

export interface AppEnvRecord {
  id: string;
  assistantId: string;
  dir: string;
  config?: Record<string, PluginConfigValue>;
  env?: Record<string, string>;
}

export interface SecretChange {
  key: string;
  before?: string;
  after: string;
}

export const appConfigSecretKey = (appId: string, key: string): string => `app:${appId}:config:${key}`;
export const appCustomEnvSecretKey = (appId: string, key: string): string => `app:${appId}:env:${key}`;
export const appSecretPrefix = (appId: string): string => `app:${appId}:`;

/** 校验键名格式与禁用表，不通过则抛清晰错误（输入处统一调这个函数给出可读提示）。 */
export function assertAllowedAppEnvKey(key: string): void {
  if (isAllowedAppEnvKey(key)) return;
  if (!isValidAppEnvKey(key)) {
    throw new Error(`环境变量名「${key}」格式无效：只能包含字母、数字和下划线，且以字母或下划线开头，最多 128 个字符。`);
  }
  throw new Error(`环境变量 ${key} 属于系统保留或受保护变量，禁止设置。`);
}

/** 校验一组声明配置键（app.json.config）既合法又无忽略大小写重名。 */
export function assertAllowedAppConfigKeys(schema: PluginConfig): void {
  const seen = new Map<string, string>();
  for (const key of Object.keys(schema)) {
    assertAllowedAppEnvKey(key);
    const upper = key.toUpperCase();
    const prev = seen.get(upper);
    if (prev) {
      throw new Error(`app.json 的 config 中存在忽略大小写重复的键：${key} 与 ${prev}`);
    }
    seen.set(upper, key);
  }
}

function assertValidStringValue(key: string, value: string): void {
  if (value.includes("\0")) {
    throw new Error(`环境变量 ${key} 的值不能包含 NUL 字符。`);
  }
  if (Buffer.byteLength(value, "utf8") > MAX_ENV_VALUE_BYTES) {
    throw new Error(`环境变量 ${key} 的值超过 64 KB 上限。`);
  }
}

function assertValidConfigValueBytes(key: string, value: unknown): void {
  if (typeof value === "string") {
    assertValidStringValue(key, value);
  } else if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string") assertValidStringValue(key, item);
    }
  }
}

export function isEmptyConfigValue(value: unknown): boolean {
  return value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
}

/** 校验并按需归一化单个声明配置项的值（app-env 校验与卡片表单共用同一套规则）。 */
export function normalizeAndValidateFieldValue(
  key: string,
  field: AppConfigFieldView | PluginConfigField,
  raw: unknown,
  opts: { allowMissing?: boolean; coerceString?: boolean; useDefault?: boolean } = {},
): { ok: true; value?: PluginConfigValue } | { ok: false; error: string } {
  const defaultFallback = (): { ok: true; value?: PluginConfigValue } | { ok: false; error: string } => {
    if (opts.useDefault && !field.sensitive && field.default !== undefined && !isEmptyConfigValue(field.default)) {
      return { ok: true, value: field.default };
    }
    if (field.required && !opts.allowMissing) {
      return { ok: false, error: t("此项为必填") };
    }
    return { ok: true, value: undefined };
  };

  if (isEmptyConfigValue(raw)) return defaultFallback();

  let normalized: unknown = raw;
  if (opts.coerceString) {
    if (field.type === "number" && !field.multiple && typeof raw === "string") {
      const trimmed = raw.trim();
      if (!trimmed) return defaultFallback();
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed)) return { ok: false, error: t("请填写有效数字") };
      normalized = parsed;
    } else if (field.multiple && typeof raw === "string") {
      const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
      if (!parts.length) return defaultFallback();
      if (field.type === "number") {
        const nums = parts.map(Number);
        if (nums.some((n) => !Number.isFinite(n))) return { ok: false, error: t("请填写有效数字") };
        normalized = nums;
      } else if (field.type === "boolean") {
        normalized = parts.map((p) => p === "true");
      } else {
        normalized = parts;
      }
    }
  }

  const items = field.multiple ? normalized : [normalized];
  if (!Array.isArray(items) || (!field.multiple && Array.isArray(normalized))) {
    return { ok: false, error: t("配置项 {key} 的值格式或范围无效", { key }) };
  }
  const expectedType = field.type === "number" ? "number" : field.type === "boolean" ? "boolean" : "string";
  for (const item of items) {
    if (typeof item !== expectedType) {
      return { ok: false, error: t("配置项 {key} 的值格式或范围无效", { key }) };
    }
    if (typeof item === "number") {
      if (!Number.isFinite(item)) return { ok: false, error: t("请填写有效数字") };
      if (field.min !== undefined && item < field.min) return { ok: false, error: t("不能小于 {min}", { min: field.min }) };
      if (field.max !== undefined && item > field.max) return { ok: false, error: t("不能大于 {max}", { max: field.max }) };
    }
    if (typeof item === "string") {
      if (item.includes("\0")) return { ok: false, error: t("不能包含空字符") };
      if (Buffer.byteLength(item, "utf8") > MAX_ENV_VALUE_BYTES) return { ok: false, error: t("不能超过 64 KB") };
    }
    if (field.options && !field.options.includes(item as string | number | boolean)) {
      return { ok: false, error: t("配置项 {key} 的值格式或范围无效", { key }) };
    }
  }
  return { ok: true, value: normalized as PluginConfigValue };
}

/** 校验单个声明配置项的值是否满足字段定义（type / min / max / options / multiple / NUL / 64KB）。 */
export function isValidFieldValue(field: PluginConfigField, value: unknown): boolean {
  return normalizeAndValidateFieldValue("", field, value).ok;
}

export function formatConfigEnvValue(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  return Array.isArray(value) ? value.map(String).join(",") : String(value);
}

function parseStoredConfigSecret(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export function publicFieldView(field: PluginConfigField): AppConfigFieldView {
  if (!field.sensitive) return { ...field };
  const { default: _omit, ...rest } = field;
  return rest;
}

/** 缺失 app.json 必填配置项时抛出的结构化错误，供 HTTP / start_app / resume / rollback 统一捕获。 */
export class AppMissingConfigError extends Error {
  readonly missing: string[];
  readonly labels: string[];

  constructor(missing: string[], labels: string[] = missing) {
    super(`缺少必填配置项：${missing.join("、")}，请在「环境变量」中补齐后启动。`);
    this.name = "AppMissingConfigError";
    this.missing = [...missing];
    this.labels = [...labels];
  }
}

interface SchemaCacheEntry {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ino: number;
  schema: PluginConfig;
  schemaError?: string;
}

const MAX_SCHEMA_CACHE = 512;
const schemaCache = new Map<string, SchemaCacheEntry>();

export function clearAppSchemaCache(): void {
  schemaCache.clear();
}

/** 从哪个目录读 app.json：代码在用户电脑上的，读启动时抄过来的那一份（见 AppHost.copyManifest） */
export function manifestDir(home: string, rec: Pick<AppEnvRecord, "id" | "assistantId" | "dir">): string {
  return parseComputerPlace(rec.dir) ? join(assistantDir(home, rec.assistantId), "app-manifests", rec.id) : rec.dir;
}

/** 读取并缓存应用目录的 app.json.config 定义；无 app.json 返回空 schema，损坏时返回 schemaError 而不抛错。 */
export function loadAppConfigSchema(dir: string): { schema: PluginConfig; schemaError?: string } {
  const manifestPath = join(dir, "app.json");
  if (!existsSync(manifestPath)) {
    schemaCache.delete(manifestPath);
    return { schema: {} };
  }
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(manifestPath);
  } catch {
    schemaCache.delete(manifestPath);
    return { schema: {} };
  }
  const cached = schemaCache.get(manifestPath);
  if (
    cached &&
    cached.mtimeMs === st.mtimeMs &&
    cached.ctimeMs === st.ctimeMs &&
    cached.size === st.size &&
    cached.ino === st.ino
  ) {
    return cached.schemaError ? { schema: cached.schema, schemaError: cached.schemaError } : { schema: cached.schema };
  }

  let schema: PluginConfig = {};
  let schemaError: string | undefined;
  try {
    const raw = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      schemaError = "app.json 必须是 JSON 对象";
    } else if ((raw as Record<string, unknown>).config !== undefined) {
      const parsed = parseConfigSchema((raw as Record<string, unknown>).config, "config");
      assertAllowedAppConfigKeys(parsed);
      validatePluginValues(parsed, {});
      schema = parsed;
    }
  } catch (error) {
    schema = {};
    schemaError = error instanceof Error ? error.message : String(error);
  }

  if (schemaCache.size >= MAX_SCHEMA_CACHE) {
    const oldest = schemaCache.keys().next().value;
    if (oldest !== undefined) schemaCache.delete(oldest);
  }
  schemaCache.set(manifestPath, {
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs,
    size: st.size,
    ino: st.ino,
    schema,
    ...(schemaError ? { schemaError } : {}),
  });
  return schemaError ? { schema, schemaError } : { schema };
}

function readDeclaredValues(
  rec: Pick<AppEnvRecord, "id" | "config">,
  schema: PluginConfig,
  secrets: Secrets,
): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(schema)) {
    if (field.sensitive) {
      const sKey = appConfigSecretKey(rec.id, key);
      if (secrets[sKey] !== undefined) {
        values[key] = parseStoredConfigSecret(secrets[sKey]);
      }
    } else if (rec.config && Object.hasOwn(rec.config, key)) {
      values[key] = rec.config[key];
    }
  }
  return values;
}

/** 计算当前应用缺失（或已失效）的 app.json 必填配置项。 */
export function missingAppConfig(
  home: string,
  rec: Pick<AppEnvRecord, "id" | "assistantId" | "dir" | "config">,
  opts?: { schema?: PluginConfig; secrets?: Secrets },
): { missing: string[]; labels: string[]; schema: PluginConfig; schemaError?: string } {
  const loaded = opts?.schema ? { schema: opts.schema } : loadAppConfigSchema(manifestDir(home, rec));
  const keys = Object.keys(loaded.schema);
  if (!keys.length) {
    return { missing: [], labels: [], schema: loaded.schema, ...(loaded.schemaError ? { schemaError: loaded.schemaError } : {}) };
  }
  const secrets = opts?.secrets ?? readSecrets(home);
  const stored = readDeclaredValues(rec, loaded.schema, secrets);
  const missing: string[] = [];
  const labels: string[] = [];
  for (const [key, field] of Object.entries(loaded.schema)) {
    if (!field.required) continue;
    const effective = Object.hasOwn(stored, key) ? stored[key] : field.default;
    if (isEmptyConfigValue(effective) || !isValidFieldValue(field, effective)) {
      missing.push(key);
      labels.push(field.title ?? key);
    }
  }
  return { missing, labels, schema: loaded.schema, ...(loaded.schemaError ? { schemaError: loaded.schemaError } : {}) };
}

/** 校验升级到新 schema 前需要补填或重填的配置项定义（仅返回公开 schema，敏感项省略 default）。 */
export function missingConfigForSchema(
  home: string,
  rec: Pick<AppEnvRecord, "id" | "config">,
  nextSchema: PluginConfig | undefined,
  secrets?: Secrets,
): Record<string, AppConfigFieldView> | undefined {
  if (!nextSchema || !Object.keys(nextSchema).length) return undefined;
  const allSecrets = secrets ?? readSecrets(home);
  const out: Record<string, AppConfigFieldView> = {};
  for (const [key, field] of Object.entries(nextSchema)) {
    let existing: unknown;
    if (field.sensitive) {
      const sKey = appConfigSecretKey(rec.id, key);
      if (allSecrets[sKey] !== undefined) {
        existing = parseStoredConfigSecret(allSecrets[sKey]);
      } else if (rec.config && Object.hasOwn(rec.config, key)) {
        // 旧版非敏感、新版改敏感时沿用原值迁移，校验通过则无需重复输入
        existing = rec.config[key];
      }
    } else if (rec.config && Object.hasOwn(rec.config, key)) {
      existing = rec.config[key];
    }
    const effective = existing !== undefined ? existing : field.default;
    const empty = isEmptyConfigValue(effective);
    if ((field.required && empty) || (!empty && !isValidFieldValue(field, effective))) {
      out[key] = publicFieldView(field);
    }
  }
  return Object.keys(out).length ? out : undefined;
}

/** 收集用于日志脱敏的敏感片段（长度 >= 4，多行密钥拆出每行 trim 后 >= 8，去重并按长度降序）。 */
export function collectSecretFragments(values: Iterable<string>): string[] {
  const set = new Set<string>();
  for (const raw of values) {
    if (!raw) continue;
    if (raw.length >= 4) set.add(raw);
    if (raw.includes("\n") || raw.includes("\r")) {
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.length >= 8) set.add(trimmed);
      }
    }
  }
  return [...set].sort((a, b) => b.length - a.length);
}

/** 按最长优先把文本里的敏感片段替换成 [已隐藏]。 */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  if (!text || !secrets.length) return text;
  const ordered = [...secrets].filter(Boolean).sort((a, b) => b.length - a.length);
  let out = text;
  for (const secret of ordered) {
    out = out.replaceAll(secret, "[已隐藏]");
  }
  return out;
}

/** 供发布前密钥字面量扫描用：收集当前应用所有已存敏感值（声明 + 自定义，长度 >= 8 及多行密钥行 >= 8）。 */
export function collectAppSecretsForPublish(home: string, rec: Pick<AppEnvRecord, "id" | "assistantId" | "dir" | "config" | "env">): string[] {
  const rawSecrets: string[] = [];
  const secrets = readSecrets(home);
  const configPrefix = `app:${rec.id}:config:`;
  const customPrefix = `app:${rec.id}:env:`;
  for (const [sKey, raw] of Object.entries(secrets)) {
    if (sKey.startsWith(configPrefix)) {
      const formatted = formatConfigEnvValue(parseStoredConfigSecret(raw));
      if (formatted) rawSecrets.push(formatted);
    } else if (sKey.startsWith(customPrefix)) {
      if (raw) rawSecrets.push(raw);
    }
  }
  const { schema } = loadAppConfigSchema(manifestDir(home, rec));
  for (const field of Object.values(schema)) {
    if (field.sensitive && field.default !== undefined) {
      const formatted = formatConfigEnvValue(field.default);
      if (formatted) rawSecrets.push(formatted);
    }
  }
  return collectSecretFragments(rawSecrets).filter((s) => s.length >= 8);
}

/** 构造 GET /api/apps/:id/config 响应视图（绝不包含任何敏感明文）。 */
export function buildAppConfigView(home: string, rec: AppEnvRecord): AppConfigView {
  const { schema, schemaError } = loadAppConfigSchema(manifestDir(home, rec));
  const secrets = readSecrets(home);
  const schemaKeysUpper = new Set(Object.keys(schema).map((k) => k.toUpperCase()));

  const fields: AppConfigFieldState[] = Object.entries(schema).map(([key, field]) => {
    if (field.sensitive) {
      const configured = secrets[appConfigSecretKey(rec.id, key)] !== undefined;
      return { ...publicFieldView(field), key, configured };
    }
    const hasValue = Boolean(rec.config && Object.hasOwn(rec.config, key));
    return {
      ...field,
      key,
      ...(hasValue ? { value: rec.config![key] } : {}),
    };
  });

  const { missing } = missingAppConfig(home, rec, { schema, secrets });

  const customMap = new Map<string, AppCustomEnvItem>();
  for (const [key, value] of Object.entries(rec.env ?? {})) {
    if (typeof value !== "string") continue;
    const conflictWithConfig = schemaKeysUpper.has(key.toUpperCase());
    customMap.set(key, {
      key,
      sensitive: false,
      value,
      ...(conflictWithConfig ? { conflictWithConfig: true } : {}),
    });
  }
  const customPrefix = `app:${rec.id}:env:`;
  for (const sKey of Object.keys(secrets)) {
    if (!sKey.startsWith(customPrefix)) continue;
    const key = sKey.slice(customPrefix.length);
    if (!key) continue;
    const conflictWithConfig = schemaKeysUpper.has(key.toUpperCase());
    customMap.set(key, {
      key,
      sensitive: true,
      configured: true,
      ...(conflictWithConfig ? { conflictWithConfig: true } : {}),
    });
  }
  const customEnv = [...customMap.values()].sort((a, b) => a.key.localeCompare(b.key));

  return {
    appId: rec.id,
    fields,
    missing,
    customEnv,
    ...(schemaError ? { schemaError } : {}),
  };
}

/** 校验并计算应用配置/环境变量的目标落盘数据与 secrets.json 变更（纯计算，不直接写盘；安装、更新与配置页共用）。 */
export function computeAppConfigUpdate(
  home: string,
  rec: Pick<AppEnvRecord, "id" | "assistantId" | "dir" | "config" | "env">,
  req: Omit<AppConfigUpdateRequest, "config"> & { config?: Record<string, unknown> },
  options?: { allowMissingRequired?: boolean; schema?: PluginConfig },
): {
  nextConfig: Record<string, PluginConfigValue>;
  nextEnv: Record<string, string>;
  secretChanges: SecretChange[];
} {
  let schema: PluginConfig;
  let schemaError: string | undefined;
  if (options?.schema !== undefined) {
    schema = options.schema;
    assertAllowedAppConfigKeys(schema);
  } else {
    const loaded = loadAppConfigSchema(manifestDir(home, rec));
    schema = loaded.schema;
    schemaError = loaded.schemaError;
  }
  const secrets = readSecrets(home);
  const secretChanges: SecretChange[] = [];

  if (req.config !== undefined) {
    if (!req.config || typeof req.config !== "object" || Array.isArray(req.config)) {
      throw new Error("config 必须是对象。");
    }
    if (schemaError && Object.keys(req.config).length > 0) {
      throw new Error(`app.json 的 config 声明存在错误，暂时无法保存应用配置：${schemaError}`);
    }
    for (const key of Object.keys(req.config)) {
      if (!Object.hasOwn(schema, key)) {
        throw new Error(`未声明的配置项：${key}`);
      }
      assertAllowedAppEnvKey(key);
    }
  }

  let nextConfig: Record<string, PluginConfigValue>;
  if (schemaError) {
    // app.json 损坏时保留既有 rec.config 与声明密钥，避免临时改坏文件导致数据丢失
    nextConfig = rec.config ? { ...rec.config } : {};
  } else {
    const merged: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(schema)) {
      if (req.config && Object.hasOwn(req.config, key)) {
        const incoming = req.config[key];
        if (!isEmptyConfigValue(incoming)) {
          assertValidConfigValueBytes(key, incoming);
          merged[key] = incoming;
        }
      } else if (field.sensitive) {
        const sKey = appConfigSecretKey(rec.id, key);
        if (secrets[sKey] !== undefined) {
          merged[key] = parseStoredConfigSecret(secrets[sKey]);
        } else if (rec.config && Object.hasOwn(rec.config, key)) {
          // 旧版非敏感、新版改敏感时沿用原值迁移
          merged[key] = rec.config[key];
        }
      } else if (rec.config && Object.hasOwn(rec.config, key)) {
        merged[key] = rec.config[key];
      }
    }

    const missing = validatePluginValues(schema, merged);
    if (!options?.allowMissingRequired && missing.length > 0) {
      const labels = missing.map((key) => schema[key]?.title ?? key);
      throw new AppMissingConfigError(missing, labels);
    }

    nextConfig = {};
    for (const [key, field] of Object.entries(schema)) {
      const sKey = appConfigSecretKey(rec.id, key);
      if (Object.hasOwn(merged, key)) {
        const value = merged[key] as PluginConfigValue;
        if (field.sensitive) {
          const after = JSON.stringify(value);
          if (secrets[sKey] !== after) {
            secretChanges.push({ key: sKey, before: secrets[sKey], after });
          }
        } else {
          nextConfig[key] = value;
          if (secrets[sKey] !== undefined) {
            secretChanges.push({ key: sKey, before: secrets[sKey], after: "" });
          }
        }
      } else if (secrets[sKey] !== undefined) {
        secretChanges.push({ key: sKey, before: secrets[sKey], after: "" });
      }
    }

    // 清理已经不在当前 schema 中的废弃 app:<id>:config:* 密钥
    const configPrefix = `app:${rec.id}:config:`;
    for (const sKey of Object.keys(secrets)) {
      if (!sKey.startsWith(configPrefix)) continue;
      const key = sKey.slice(configPrefix.length);
      if (!Object.hasOwn(schema, key)) {
        secretChanges.push({ key: sKey, before: secrets[sKey], after: "" });
      }
    }
  }

  let nextEnv: Record<string, string>;
  if (req.customEnv === undefined) {
    nextEnv = rec.env ? { ...rec.env } : {};
  } else {
    if (!Array.isArray(req.customEnv)) {
      throw new Error("customEnv 必须是数组。");
    }
    const schemaKeysUpper = new Set(Object.keys(schema).map((k) => k.toUpperCase()));
    const seenUpper = new Map<string, string>();
    nextEnv = {};
    const nextSensitive = new Map<string, string>();

    for (const rawItem of req.customEnv) {
      if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
        throw new Error("customEnv 中的每一项必须是对象。");
      }
      const key = typeof rawItem.key === "string" ? rawItem.key.trim() : "";
      if (!key) throw new Error("自定义环境变量名不能为空。");
      assertAllowedAppEnvKey(key);
      const upper = key.toUpperCase();
      if (schemaKeysUpper.has(upper)) {
        throw new Error(`自定义环境变量 ${key} 与应用声明的配置项同名，请在上方「应用配置」中修改。`);
      }
      const dup = seenUpper.get(upper);
      if (dup) {
        throw new Error(`自定义环境变量存在重复键：${key} 与 ${dup}。`);
      }
      seenUpper.set(upper, key);

      const sensitive = rawItem.sensitive === true;
      const valueProvided = rawItem.value !== undefined;
      if (valueProvided) {
        if (typeof rawItem.value !== "string") {
          throw new Error(`环境变量 ${key} 的值必须是字符串。`);
        }
        assertValidStringValue(key, rawItem.value);
      }

      const sKey = appCustomEnvSecretKey(rec.id, key);
      const hasSecret = secrets[sKey] !== undefined;
      const hasPlain = Boolean(rec.env && Object.hasOwn(rec.env, key));

      if (sensitive) {
        if (valueProvided) {
          if (rawItem.value === "") {
            throw new Error(`敏感环境变量 ${key} 的值不能为空。`);
          }
          nextSensitive.set(key, rawItem.value!);
        } else if (hasSecret) {
          nextSensitive.set(key, secrets[sKey]!);
        } else if (hasPlain) {
          const prevPlain = rec.env![key]!;
          if (prevPlain === "") {
            throw new Error(`敏感环境变量 ${key} 的值不能为空。`);
          }
          nextSensitive.set(key, prevPlain);
        } else {
          throw new Error(`新增敏感环境变量 ${key} 必须填写非空值。`);
        }
      } else {
        if (hasSecret && !valueProvided) {
          throw new Error(`已保存的敏感环境变量 ${key} 不能直接转为明文，请删除后重新添加。`);
        }
        nextEnv[key] = valueProvided ? rawItem.value! : hasPlain ? rec.env![key]! : "";
      }
    }

    for (const [key, after] of nextSensitive) {
      const sKey = appCustomEnvSecretKey(rec.id, key);
      if (secrets[sKey] !== after) {
        secretChanges.push({ key: sKey, before: secrets[sKey], after });
      }
    }
    const customPrefix = `app:${rec.id}:env:`;
    for (const sKey of Object.keys(secrets)) {
      if (!sKey.startsWith(customPrefix)) continue;
      const key = sKey.slice(customPrefix.length);
      if (!nextSensitive.has(key)) {
        secretChanges.push({ key: sKey, before: secrets[sKey], after: "" });
      }
    }
  }

  return { nextConfig, nextEnv, secretChanges };
}

/** 原子应用 secrets.json 变更，任一步失败自动按逆序回滚到 before。 */
export function applySecretChanges(home: string, changes: readonly SecretChange[]): void {
  const applied: SecretChange[] = [];
  try {
    for (const change of changes) {
      writeSecret(home, change.key, change.after);
      applied.push(change);
    }
  } catch (error) {
    for (let i = applied.length - 1; i >= 0; i--) {
      const item = applied[i]!;
      try {
        writeSecret(home, item.key, item.before ?? "");
      } catch { /* best-effort rollback */ }
    }
    throw error;
  }
}

export interface ResolveAppRuntimeEnvOptions {
  /** 覆盖 app.json.config 定义（如 updateMarketApp 的 setup 阶段传入新版本 schema）。 */
  schema?: PluginConfig;
  /** 覆盖未落盘的非敏感配置值（如 updateMarketApp 的 setup 阶段）。 */
  configOverride?: Record<string, PluginConfigValue>;
  /** 叠加未落盘的密钥变更（不修改磁盘）。 */
  secretChanges?: readonly Pick<SecretChange, "key" | "after">[];
}

/** 解析运行期用户层环境变量与待脱敏敏感片段：按优先级合并后，在装配出口统一用 isAllowedAppEnvKey 过滤一次为准。 */
export function resolveAppRuntimeEnv(
  home: string,
  rec: Pick<AppEnvRecord, "id" | "assistantId" | "dir" | "config" | "env">,
  opts?: ResolveAppRuntimeEnvOptions,
): { env: Record<string, string>; secrets: string[] } {
  const schema = opts?.schema ?? loadAppConfigSchema(manifestDir(home, rec)).schema;
  const activeConfig = opts?.configOverride ?? rec.config ?? {};
  const secrets: Secrets = { ...readSecrets(home) };
  if (opts?.secretChanges) {
    for (const change of opts.secretChanges) {
      if (change.after) secrets[change.key] = change.after;
      else delete secrets[change.key];
    }
  }

  const entries = new Map<string, { key: string; value: string; sensitive: boolean }>();
  const put = (key: string, value: string, sensitive: boolean) => {
    entries.set(key.toUpperCase(), { key, value, sensitive });
  };
  const schemaKeysUpper = new Set<string>();

  // 1. 声明配置默认值
  for (const [key, field] of Object.entries(schema)) {
    schemaKeysUpper.add(key.toUpperCase());
    if (field.default === undefined) continue;
    const formatted = formatConfigEnvValue(field.default);
    if (formatted === undefined || formatted.includes("\0")) continue;
    put(key, formatted, Boolean(field.sensitive));
  }

  // 2. 声明配置已存值（仅限当前 schema 声明的键，自动屏蔽废弃键）
  for (const [key, field] of Object.entries(schema)) {
    if (field.sensitive) {
      const sKey = appConfigSecretKey(rec.id, key);
      if (secrets[sKey] !== undefined) {
        const formatted = formatConfigEnvValue(parseStoredConfigSecret(secrets[sKey]));
        if (formatted !== undefined && !formatted.includes("\0")) {
          put(key, formatted, true);
        }
      }
    } else if (Object.hasOwn(activeConfig, key)) {
      const formatted = formatConfigEnvValue(activeConfig[key]);
      if (formatted !== undefined && !formatted.includes("\0")) {
        put(key, formatted, false);
      }
    }
  }

  // 3. 自定义环境变量（跳过和当前 schema 同名的历史冲突键）
  for (const [key, value] of Object.entries(rec.env ?? {})) {
    if (schemaKeysUpper.has(key.toUpperCase())) continue;
    if (typeof value !== "string" || value.includes("\0")) continue;
    put(key, value, false);
  }

  const customPrefix = `app:${rec.id}:env:`;
  for (const [sKey, rawValue] of Object.entries(secrets)) {
    if (!sKey.startsWith(customPrefix)) continue;
    const key = sKey.slice(customPrefix.length);
    if (schemaKeysUpper.has(key.toUpperCase())) continue;
    if (typeof rawValue !== "string" || rawValue.includes("\0")) continue;
    // 自定义敏感变量按原始字符串原样注入，不做 JSON.parse
    put(key, rawValue, true);
  }

  // 运行期装配出口统一过滤一次为准
  const env: Record<string, string> = {};
  const rawSecrets: string[] = [];
  for (const { key, value, sensitive } of entries.values()) {
    if (!isAllowedAppEnvKey(key)) continue;
    env[key] = value;
    if (sensitive) rawSecrets.push(value);
  }

  return { env, secrets: collectSecretFragments(rawSecrets) };
}

export interface BuildAppProcessEnvOptions extends ResolveAppRuntimeEnvOptions {
  mode: "run" | "setup";
  dataDir: string;
  port?: number;
  toolsToken?: string;
}

/** 统一生成应用进程（run）与准备命令（setup）的子进程环境变量与日志脱敏表。 */
export function buildAppProcessEnv(
  runtime: HobRuntime,
  rec: AppEnvRecord,
  opts: BuildAppProcessEnvOptions,
): { env: NodeJS.ProcessEnv; secrets: string[] } {
  // 1. 宿主机清洗基座
  const scrubbedBase = scrubSubprocessEnv(process.env, runtime.memory, { home: runtime.home });
  const baseNodeOptions = scrubbedBase.NODE_OPTIONS;

  // 2. 网络代理层
  const withProxy = proxyEnvironment(scrubbedBase, runtime.settings.settings.general);

  // 3. 用户配置层（已过滤所有禁止变量）
  const { env: userEnv, secrets } = resolveAppRuntimeEnv(runtime.home, rec, {
    schema: opts.schema,
    configOverride: opts.configOverride,
    secretChanges: opts.secretChanges,
  });

  const merged: NodeJS.ProcessEnv = { ...withProxy, ...userEnv };

  // 纵深防线：NODE_OPTIONS 永远只继承宿主机基座，绝不受用户层影响
  if (baseNodeOptions === undefined) delete merged.NODE_OPTIONS;
  else merged.NODE_OPTIONS = baseNodeOptions;

  // 4. Hob 不可覆盖运行期变量（强制最后写入）
  merged.HOB_APP_DATA = opts.dataDir;
  const binDirs = [join(engineDir(runtime.home), "bin"), ...runtime.plugins.binDirsForAssistant(rec.assistantId)];

  if (opts.mode === "run") {
    if (opts.port !== undefined) merged.PORT = String(opts.port);
    const env = runtime.scriptTools.environment(merged, opts.toolsToken ?? "", binDirs);
    return { env, secrets };
  }

  // mode === "setup"：不注入 PORT、HOB_TOOLS_URL、HOB_TOOLS_TOKEN
  delete merged.PORT;
  delete merged.HOB_TOOLS_URL;
  delete merged.HOB_TOOLS_TOKEN;
  const env = prependPath(merged, binDirs);
  return { env, secrets };
}
