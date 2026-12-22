// Jev 配置独立存 HOB_HOME/system/jev.json（不含密钥），API Key 只写 HOB_HOME/system/secrets.json 的 jev.apiKey / jev.textApiKey。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  defaultJevSettings,
  normalizeJevSettings,
  type JevSettings,
  type JevSettingsSaved,
  type JevSettingsView,
} from "../../../shared/jev.ts";
import { systemDir } from "../config.ts";
import { readSecrets, writeSecret } from "../secrets.ts";

const FILE = "jev.json";
export const JEV_KEY_SECRET = "jev.apiKey";
export const JEV_TEXT_KEY_SECRET = "jev.textApiKey";

interface JevFile {
  revision: number;
  settings: JevSettings;
}

export class JevConfigError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

function filePath(home: string): string {
  return join(systemDir(home), FILE);
}

function readFile(home: string): JevFile {
  const path = filePath(home);
  if (!existsSync(path)) return { revision: 1, settings: defaultJevSettings() };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<JevFile>;
    const revision = Number.isFinite(raw.revision) ? Math.max(1, Math.trunc(Number(raw.revision))) : 1;
    return { revision, settings: normalizeJevSettings(raw.settings) };
  } catch {
    return { revision: 1, settings: defaultJevSettings() };
  }
}

function writeFile(home: string, file: JevFile): void {
  const dir = systemDir(home);
  mkdirSync(dir, { recursive: true });
  const path = filePath(home);
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(file, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temp, path);
}

function secret(home: string, key: string): string {
  try {
    return readSecrets(home)[key]?.trim() ?? "";
  } catch {
    return "";
  }
}

export function jevKey(home: string): string {
  return secret(home, JEV_KEY_SECRET);
}

export function jevTextKey(home: string): string {
  return secret(home, JEV_TEXT_KEY_SECRET);
}

export function jevSettings(home: string): JevSettings {
  return readFile(home).settings;
}

export function jevEnabled(home: string): boolean {
  return jevSettings(home).enabled === true;
}

export function jevView(home: string): JevSettingsView {
  const file = readFile(home);
  return {
    revision: file.revision,
    settings: file.settings,
    keyConfigured: Boolean(jevKey(home)),
    textKeyConfigured: Boolean(jevTextKey(home)),
  };
}

export function saveJevSettings(
  home: string,
  revision: number,
  input: unknown,
  apiKey?: unknown,
  textApiKey?: unknown,
): JevSettingsSaved {
  const current = readFile(home);
  if (revision !== current.revision) throw new JevConfigError("Jev 设置已在别处修改，请刷新后再保存。", 409);
  let settings: JevSettings;
  try {
    settings = normalizeJevSettings(input, current.settings);
  } catch (error) {
    throw new JevConfigError(error instanceof Error ? error.message : String(error), 400);
  }
  if (apiKey !== undefined && typeof apiKey !== "string") throw new JevConfigError("API Key 格式无效。");
  if (textApiKey !== undefined && typeof textApiKey !== "string") throw new JevConfigError("文本模型 API Key 格式无效。");
  if (typeof apiKey === "string" && apiKey.trim()) writeSecret(home, JEV_KEY_SECRET, apiKey.trim());
  if (typeof textApiKey === "string" && textApiKey.trim()) writeSecret(home, JEV_TEXT_KEY_SECRET, textApiKey.trim());
  const next = { revision: current.revision + 1, settings };
  writeFile(home, next);
  return {
    revision: next.revision,
    settings: next.settings,
    keyConfigured: Boolean(jevKey(home)),
    textKeyConfigured: Boolean(jevTextKey(home)),
  };
}
