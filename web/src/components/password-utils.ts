import type { PasswordInput } from "../../../shared/types.ts";
import { currentLocale, t } from "../../../shared/i18n.ts";
import { hostOf } from "../../../shared/passwords.ts";
import { copyText } from "../clipboard.ts";

export type CsvSource = "bitwarden" | "chrome" | "safari" | "firefox" | "1password" | "unknown";

export interface ParsedPasswordCsv {
  source: CsvSource;
  rows: PasswordInput[];
}

/** 与插件卡片密码框一致的随机密码生成（20 位，避开易混淆字符 I/O/l/0/1）。 */
export function generatedPassword(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*";
  const bytes = new Uint8Array(20);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
}

export function safeExternalHref(uri: string): string | null {
  const trimmed = uri.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return null;
  return `https://${trimmed}`;
}

export function formatTotpCode(code: string): string {
  const clean = code.replace(/\s+/g, "");
  if (clean.length <= 4) return clean;
  const half = Math.ceil(clean.length / 2);
  return `${clean.slice(0, half)} ${clean.slice(half)}`;
}

export function daysLeftBeforePurge(deletedAt?: string, now = Date.now()): number {
  if (!deletedAt) return 30;
  const ts = Date.parse(deletedAt);
  if (!Number.isFinite(ts)) return 30;
  const expireAt = ts + 30 * 86_400_000;
  return Math.max(1, Math.ceil((expireAt - now) / 86_400_000));
}

export function formatPasswordDate(iso?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(currentLocale() === "en" ? "en-US" : "zh-CN", {
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(date);
}

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (char === '"') {
        quoted = false;
      } else {
        cell += char;
      }
    } else if (char === '"' && cell === "") {
      quoted = true;
    } else if (char === ",") {
      row.push(cell);
      cell = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      cell = "";
      if (row.some((value) => value.trim())) rows.push(row);
      row = [];
    } else {
      cell += char;
    }
  }
  if (cell || row.length) {
    row.push(cell);
    if (row.some((value) => value.trim())) rows.push(row);
  }
  return rows;
}

function detectCsvSource(header: string[]): CsvSource {
  const has = (col: string) => header.includes(col);
  if (has("login_uri") || has("login_username") || has("login_password")) return "bitwarden";
  if (has("httprealm") || has("formactionorigin") || (has("url") && has("username") && has("password") && !has("name") && !has("title"))) return "firefox";
  if (has("title") && has("otpauth") && has("url")) return "safari";
  if (has("website") || (has("title") && (has("url") || has("type") || has("tags")))) return "1password";
  if (has("name") && has("url") && has("username") && has("password")) return "chrome";
  return "unknown";
}

export function csvSourceLabel(source: CsvSource): string {
  switch (source) {
    case "bitwarden": return "Bitwarden";
    case "chrome": return "Chrome";
    case "safari": return "Safari";
    case "firefox": return "Firefox";
    case "1password": return "1Password";
    default: return t("通用 CSV");
  }
}

/**
 * 在浏览器内存里解析密码 CSV：支持 Bitwarden、Chrome、Safari、Firefox 和 1Password。
 * Firefox 没有名称列，用首个网址的主机名当名称；Bitwarden 同一格里逗号隔开的多个网址会拆开。
 */
export function parsePasswordCsv(text: string): ParsedPasswordCsv {
  const rows = parseCsv(text);
  const header = rows.shift()?.map((value) => value.trim().replace(/^\uFEFF/, "").toLowerCase()) ?? [];
  const source = detectCsvSource(header);
  const index = (...names: string[]) => names.map((name) => header.indexOf(name)).find((value) => value >= 0) ?? -1;

  const typeCol = index("type");
  const nameCol = index("name", "title");
  const uriCol = index("login_uri", "url", "website");
  const usernameCol = index("login_username", "username");
  const passwordCol = index("login_password", "password");
  const folderCol = index("folder");
  const totpCol = index("login_totp", "totp", "otpauth");
  const notesCol = index("notes", "note");

  if (uriCol < 0 || usernameCol < 0 || passwordCol < 0) return { source, rows: [] };

  const parsed: PasswordInput[] = [];
  for (const row of rows) {
    const value = (at: number) => (at >= 0 ? String(row[at] ?? "").trim() : "");
    // Bitwarden 导出含 note/card/identity 等类型，导入只收登录条目
    if (source === "bitwarden" && typeCol >= 0) {
      const kind = value(typeCol).toLowerCase();
      if (kind && kind !== "login") continue;
    }
    const rawUri = value(uriCol);
    const uris = (source === "bitwarden" ? rawUri.split(",") : [rawUri])
      .map((item) => item.trim())
      .filter(Boolean);
    // 密码首尾的空格也是密码的一部分
    const password = String(row[passwordCol] ?? "");
    if (!password) continue;
    const rawName = value(nameCol);
    const name = rawName || (uris[0] ? hostOf(uris[0]) : "");
    if (!name) continue;
    const folder = folderCol >= 0 ? value(folderCol) : "";
    const totp = totpCol >= 0 ? value(totpCol) : "";
    const notes = notesCol >= 0 ? value(notesCol) : "";
    parsed.push({
      name,
      uris,
      username: value(usernameCol),
      password,
      ...(folder ? { folder } : {}),
      ...(totp ? { totp } : {}),
      ...(notes ? { notes } : {}),
    });
  }
  return { source, rows: parsed };
}

/** 复制敏感值（密码、验证码）：成功后 30 秒尝试清空剪贴板，非安全上下文不盲目覆盖。 */
export async function copySecretWithAutoClear(
  value: string,
  onNotice: (text: string) => void,
): Promise<void> {
  if (!(await copyText(value))) {
    onNotice(t("复制失败，请检查浏览器的剪贴板权限。"));
    return;
  }
  if (!navigator.clipboard?.readText || !navigator.clipboard.writeText) {
    onNotice(t("已复制，请在用完后手动清空剪贴板。"));
    return;
  }
  onNotice(t("已复制，30 秒后尝试清空"));
  window.setTimeout(async () => {
    try {
      if (navigator.clipboard?.readText && (await navigator.clipboard.readText()) === value) {
        await navigator.clipboard.writeText("");
      }
    } catch {
      /* 浏览器不允许读取剪贴板时，不覆盖用户后来复制的内容 */
    }
  }, 30_000);
}
