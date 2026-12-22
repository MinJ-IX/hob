import { isAbsolute, relative } from "node:path";
import { t } from "../../shared/i18n.ts";
import { redactWebhookSecrets } from "../../shared/redact.ts";
import type { ProviderOAuthErrorCode } from "../../shared/types.ts";

/** 左栏头像下的小字：去掉多余空白，超过 max 个字符按 Unicode 码点截断（不劈开代理对，不补省略号）。 */
export function clampDuty(value: string, max = 8): string {
  const chars = [...value.replace(/\s+/g, " ").trim()];
  return chars.length > max ? chars.slice(0, max).join("").trimEnd() : chars.join("");
}

/** 活动流里的路径：在工作目录下的就显示相对路径。 */
export function showPath(path: string, cwd: string): string {
  if (!path || !cwd || !isAbsolute(path)) return path;
  const rel = relative(cwd, path);
  return rel && !rel.startsWith("..") ? rel : path;
}

const OAUTH_REFRESH_ERROR_RE =
  /OAuth refresh failed|OAuth refresh returned a token that expires too soon|OAuth auth derivation failed|Credential refresh failed|token refresh (?:failed|error|request failed|returned invalid JSON)|refresh_token_reused|invalid_grant|OAuth 登录凭据|登录凭据已过期|登录凭据已失效|OAuth 刷新|OAuth 凭据/i;

const OAUTH_REVOKED_RE =
  /refresh_token_reused|invalid_grant|revoked|session is dead|token has been expired or revoked|re-?authenticate|invalid_token|已失效或被撤销|被撤销/i;

const OAUTH_MISSING_FIELDS_RE =
  /does not contain an issued client ID|missing.*refresh|missing required|缺少必要字段|缺少刷新/i;

const OAUTH_NETWORK_RE =
  /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|fetch failed|network|timed out|timeout|socket hang up|网络故障|\b(502|503|504)\b/i;

const OAUTH_CUSTOM_NO_REFRESH_RE =
  /custom provider has no refresh endpoint|不支持自动刷新|无法在 Hob.*自动刷新|到期前 5 分钟|距到期 5 分钟/i;

export type OAuthFailureKind =
  | "revoked"
  | "missing_fields"
  | "network"
  | "expired_no_refresh"
  | "expired";

/** 串联 Error.message 与多级 cause 文本，仅用于内部错误分类（绝不直接输出给用户）。 */
export function collectErrorChainText(error: unknown, maxDepth = 5): string {
  const parts: string[] = [];
  let cur: unknown = error;
  for (let depth = 0; depth < maxDepth && cur !== undefined && cur !== null; depth += 1) {
    if (cur instanceof Error) {
      if (cur.message) parts.push(cur.message);
      cur = (cur as Error & { cause?: unknown }).cause;
    } else if (typeof cur === "string") {
      parts.push(cur);
      break;
    } else {
      parts.push(String(cur));
      break;
    }
  }
  return parts.join(" | ");
}

/** 区分 OAuth 错误原因：撤销/并发轮换、缺失必要字段、网络故障、纯自定义不可刷新、真实到期/刷新失败。 */
export function classifyOAuthFailure(raw: string | undefined): OAuthFailureKind | undefined {
  if (!raw || !OAUTH_REFRESH_ERROR_RE.test(raw)) return undefined;
  if (OAUTH_CUSTOM_NO_REFRESH_RE.test(raw)) return "expired_no_refresh";
  if (OAUTH_MISSING_FIELDS_RE.test(raw)) return "missing_fields";
  if (OAUTH_REVOKED_RE.test(raw)) return "revoked";
  if (OAUTH_NETWORK_RE.test(raw)) return "network";
  return "expired";
}

export function oauthFailureErrorCode(kind: OAuthFailureKind): ProviderOAuthErrorCode {
  switch (kind) {
    case "revoked":
      return "refresh_revoked";
    case "missing_fields":
      return "refresh_missing_fields";
    case "network":
      return "refresh_network";
    case "expired_no_refresh":
      return "expired_no_refresh";
    case "expired":
      return "refresh_failed";
  }
}

/** 判断模型报错是不是 OAuth 凭据过期、撤销或尝试刷新失败。 */
export function isOAuthRefreshError(raw: string | undefined): boolean {
  return classifyOAuthFailure(raw) !== undefined;
}

/** OAuth 凭据失效或刷新失败时的受控提示（区分撤销、缺字段、网络故障、不可刷新与到期，绝不含令牌明文或上游原文）。 */
export function oauthReloginHint(providerId?: string, kind: OAuthFailureKind = "expired"): string {
  const id = providerId?.trim();
  if (kind === "network") {
    return id
      ? t("{provider} 的 OAuth 凭据尝试刷新时遇到网络故障，请检查网络或代理后重试；若持续失败请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。", { provider: id })
      : t("OAuth 凭据尝试刷新时遇到网络故障，请检查网络或代理后重试；若持续失败请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。");
  }
  if (kind === "missing_fields") {
    return id
      ? t("{provider} 的 OAuth 凭据缺少刷新所需字段，请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。", { provider: id })
      : t("OAuth 凭据缺少刷新所需字段，请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。");
  }
  if (kind === "revoked") {
    return id
      ? t("{provider} 的 OAuth 登录凭据已失效或被撤销（可能因并发刷新引起），请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。", { provider: id })
      : t("OAuth 登录凭据已失效或被撤销（可能因并发刷新引起），请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。");
  }
  if (kind === "expired_no_refresh") {
    return id
      ? t("{provider} 的自定义 OAuth 凭据无法在 Hob 自动刷新，距到期 5 分钟起不可用。请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。", { provider: id })
      : t("自定义 OAuth 凭据无法在 Hob 自动刷新，距到期 5 分钟起不可用。请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。");
  }
  return id
    ? t("{provider} 的 OAuth 登录凭据已过期且尝试刷新失败，请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。", { provider: id })
    : t("OAuth 登录凭据已过期且尝试刷新失败，请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。");
}

const HEADER_SECRET_RE =
  /["']?\b(authorization|proxy-authorization|x-api-key|x-goog-api-key|api-key|x-auth-token|cookie|set-cookie)\b["']?\s*[:=]\s*["']?(?:bearer\s+|basic\s+)?[^\s"',;}\]]+["']?/gi;
const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const KV_SECRET_RE =
  /["']?\b((?:[A-Za-z0-9_-]+_)?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|auth[_-]?token|private[_-]?key|secret|password|passwd|token|signature|x-amz-signature|sessionid))\b["']?\s*[:=]\s*["']?[^\s"',;}\]]+["']?/gi;
const KNOWN_TOKEN_RE =
  /\b(?:sk-[A-Za-z0-9._-]{6,}|ya29\.[A-Za-z0-9._-]+|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*)?|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{16}|rt-[A-Za-z0-9._-]{8,})\b/g;
const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const URL_WITH_SENSITIVE_PARTS_RE = /https?:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+/gi;
const LOCAL_PATH_RE =
  /(?:(?:\/(?:home|Users|root|tmp|var|private|etc|opt|mnt|Volumes)\/[^\s"'<>)\]}]+)|(?:[A-Za-z]:\\[^\s"'<>)\]}]+)|(?:~\/\.[^\s"'<>)\]}]+))/g;

const SENSITIVE_TEST_PATTERNS = [
  HEADER_SECRET_RE,
  BEARER_TOKEN_RE,
  KV_SECRET_RE,
  KNOWN_TOKEN_RE,
  PEM_PRIVATE_KEY_RE,
  LOCAL_PATH_RE,
].map((re) => new RegExp(re.source, re.flags.replace("g", "")));

/** 检查文本是否包含显式已知秘密值、敏感头、常见令牌格式或本机绝对路径。 */
export function containsSensitiveFragment(text: string, knownSecrets?: Iterable<string>): boolean {
  if (!text) return false;
  if (knownSecrets) {
    for (const secret of knownSecrets) {
      const s = secret.trim();
      if (s.length >= 6 && text.includes(s)) return true;
    }
  }
  return SENSITIVE_TEST_PATTERNS.some((re) => re.test(text));
}

/** 对字符串脱敏：清除显式已知秘密值、Webhook 密钥、鉴权头、常见令牌格式、私钥、URL 凭据/查询参数；默认也脱敏本机路径。 */
export function redactSensitiveText(
  raw: string,
  knownSecrets?: Iterable<string>,
  preserveLocalPaths = false,
): string {
  let out = raw;
  if (knownSecrets) {
    const sorted = [...knownSecrets]
      .map((s) => s.trim())
      .filter((s) => s.length >= 4)
      .sort((a, b) => b.length - a.length);
    for (const secret of sorted) {
      if (out.includes(secret)) out = out.replaceAll(secret, "[REDACTED]");
    }
  }
  out = redactWebhookSecrets(out);
  out = out.replace(PEM_PRIVATE_KEY_RE, "[REDACTED]");
  out = out.replace(URL_WITH_SENSITIVE_PARTS_RE, (match) => {
    const trailing = match.match(/[.,;!?]+$/)?.[0] ?? "";
    const candidate = trailing ? match.slice(0, -trailing.length) : match;
    try {
      const u = new URL(candidate);
      return `${u.origin}${trailing}`;
    } catch {
      return "[REDACTED_URL]";
    }
  });
  out = out.replace(HEADER_SECRET_RE, "$1: [REDACTED]");
  out = out.replace(BEARER_TOKEN_RE, "Bearer [REDACTED]");
  out = out.replace(KV_SECRET_RE, "$1=[REDACTED]");
  out = out.replace(KNOWN_TOKEN_RE, "[REDACTED]");
  if (!preserveLocalPaths) {
    out = out.replace(LOCAL_PATH_RE, "[REDACTED_PATH]");
  }
  return out;
}

/** 提取 HTTP 状态码（优先 `(401)` / `status 401` / 开头 `401 `）。 */
function extractHttpStatus(raw: string): string | undefined {
  return (
    raw.match(/\((\d{3})\)/)?.[1] ??
    raw.match(/\bstatus(?:\s*code)?\s*[:=]?\s*(\d{3})\b/i)?.[1] ??
    raw.match(/^\s*(\d{3})\b/)?.[1] ??
    raw.match(/\b(401|403|404|408|413|429|500|502|503|504|520|524|525)\b/)?.[1]
  );
}

const NON_RETRYABLE_LIMIT_RE =
  /GoUsageLimitError|FreeUsageLimitError|Monthly usage limit reached|available balance|insufficient_quota|out of budget|quota exceeded|billing/i;

/** 无状态码时用于通用摘要判定的显式额度/计费耗尽模式（避免普通包含 billing 一词的业务提示误伤）。 */
const EXPLICIT_QUOTA_EXHAUSTED_RE =
  /GoUsageLimitError|FreeUsageLimitError|Monthly usage limit reached|available balance|insufficient_quota|out of budget|quota exceeded|billing\s+(?:hard\s+)?(?:limit|exceeded|disabled|exhausted|balance)/i;

/**
 * 5xx 场景允许保留的受控标准 HTTP 原因短语白名单（小写键 -> 规范常量值）。
 * 仅在全文不含任何敏感片段且提取结果精确命中白名单时返回静态常量，绝不透传任意上游自由文本。
 */
const STANDARD_HTTP_REASON_PHRASES: ReadonlyMap<string, string> = new Map([
  ["bad request", "Bad Request"],
  ["internal server error", "Internal Server Error"],
  ["not implemented", "Not Implemented"],
  ["bad gateway", "Bad Gateway"],
  ["service unavailable", "Service Unavailable"],
  ["gateway timeout", "Gateway Timeout"],
  ["gateway time-out", "Gateway Timeout"],
  ["overloaded", "Overloaded"],
  ["service overloaded", "Service Overloaded"],
  ["origin error", "Origin Error"],
  ["web server is down", "Web Server Is Down"],
  ["connection timed out", "Connection Timed Out"],
  ["a timeout occurred", "A Timeout Occurred"],
  ["ssl handshake failed", "SSL Handshake Failed"],
  ["invalid ssl certificate", "Invalid SSL Certificate"],
]);

function matchStandardHttpReason(candidate: string | undefined): string | undefined {
  if (!candidate) return undefined;
  const normalized = candidate
    .replace(/\s+/g, " ")
    .replace(/^[\s:：\-–—.。]+|[\s:：\-–—.。]+$/g, "")
    .toLowerCase();
  if (!normalized) return undefined;
  return STANDARD_HTTP_REASON_PHRASES.get(normalized);
}

function extractStandardHttpReason(text: string): string | undefined {
  const firstBrace = text.indexOf("{");
  const lastBrace = text.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(text.slice(firstBrace, lastBrace + 1)) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        const directMsg = typeof obj.message === "string" ? obj.message : undefined;
        const errObj =
          obj.error && typeof obj.error === "object" && !Array.isArray(obj.error)
            ? (obj.error as Record<string, unknown>)
            : undefined;
        const nestedMsg =
          typeof obj.error === "string"
            ? obj.error
            : typeof errObj?.message === "string"
              ? errObj.message
              : undefined;
        return matchStandardHttpReason(directMsg) ?? matchStandardHttpReason(nestedMsg);
      }
    } catch {
      // JSON 解析失败时仅回退到纯文本标准前缀匹配
    }
    return undefined;
  }
  const suffix =
    text.match(/\(\d{3}\)\s*[:：-]\s*(.+)$/)?.[1] ??
    text.match(/^\s*模型服务返回\s+\d{3}\s*[:：]\s*(.+)$/)?.[1] ??
    text.match(/^\s*(?:HTTP\s+)?\d{3}\s*[:：-]?\s*(.+)$/i)?.[1];
  return matchStandardHttpReason(suffix);
}

/**
 * 统一的模型/传输层错误脱敏与受控摘要：
 * - 401/403 一律丢弃上游响应体，防止上游回显请求头或 API Key；
 * - OAuth 错误按原因分类生成受控提示；
 * - 429 保留 SDK 可识别的状态码/限流/不可重试配额分类，绝不透传原始上游正文；
 * - 5xx 仅在全文不含敏感片段且精确命中标准 HTTP 原因短语白名单时返回规范短语，其余一律收敛为受控摘要；
 * - 任何含已知秘密、鉴权头、带引号 JSON 密钥字段、令牌或本机路径的原始文本均转为受控错误码与安全摘要。
 */
export function sanitizeModelErrorMessage(
  raw: string | undefined,
  options: { providerId?: string; knownSecrets?: Iterable<string> } = {},
): string {
  if (!raw?.trim()) return "模型服务出错";
  const text = raw.trim();
  const oauthKind = classifyOAuthFailure(text);
  if (oauthKind) {
    return oauthReloginHint(options.providerId, oauthKind);
  }

  const status = extractHttpStatus(text);
  if (status === "401" || status === "403") {
    return `模型服务返回 ${status}：认证失败，请检查 API Key 或凭据状态。`;
  }
  if (status === "429") {
    if (NON_RETRYABLE_LIMIT_RE.test(text)) {
      return "模型服务返回 429：账户额度或账单已用尽（quota exceeded），请检查服务商配额。";
    }
    return "模型服务返回 429：请求过于频繁，请稍后重试。";
  }
  if (status && /^(?:500|502|503|504|520|524|525)$/.test(status)) {
    if (!containsSensitiveFragment(text, options.knownSecrets)) {
      const standardReason = extractStandardHttpReason(text);
      if (standardReason) {
        return `模型服务返回 ${status}：${standardReason}`;
      }
    }
    return `模型服务返回 ${status}：上游服务暂时不可用，请稍后重试。`;
  }

  // 若原始消息包含任何已知秘密、鉴权头、带引号 JSON 凭据字段、令牌或本机路径，立即转为受控摘要，绝不拼接原始正文
  if (containsSensitiveFragment(text, options.knownSecrets)) {
    if (status) return `模型服务返回 ${status}：上游服务返回错误。`;
    if (/timeout|timed out|abort/i.test(text)) return "模型服务请求超时。";
    if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|fetch failed|network|socket hang up/i.test(text)) {
      return "无法连接到模型服务，请检查网络或代理设置。";
    }
    return "模型服务调用失败，请检查服务商配置与凭据状态。";
  }

  // 非敏感短消息：仍做 URL/路径脱敏并规范化
  const redacted = redactSensitiveText(text, options.knownSecrets);
  if (redacted.includes("[REDACTED")) {
    if (status) return `模型服务返回 ${status}：上游服务返回错误。`;
    return "模型服务调用失败，请检查服务商配置与凭据状态。";
  }
  return redacted;
}

/** 面向 HTTP / 工具 / 日志的通用异常安全摘要：绝不输出凭据、原始上游响应体或敏感磁盘路径。 */
export function sanitizeErrorSummary(
  error: unknown,
  options: { fallback?: string; knownSecrets?: Iterable<string> } = {},
): string {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const fallback = options.fallback ?? "操作失败，请稍后重试。";
  if (!raw.trim()) return fallback;
  const status = extractHttpStatus(raw);
  if (status === "429") {
    if (NON_RETRYABLE_LIMIT_RE.test(raw)) {
      return "账户额度或账单已用尽（429 quota exceeded），请检查服务商配额。";
    }
    return "请求过于频繁（429），请稍后重试。";
  }
  if (EXPLICIT_QUOTA_EXHAUSTED_RE.test(raw)) {
    return "账户额度或账单已用尽（quota exceeded），请检查服务商配额。";
  }
  if (containsSensitiveFragment(raw, options.knownSecrets)) {
    if (status === "401" || status === "403") {
      return `认证失败（${status}），请检查 API Key 或凭据状态。`;
    }
    if (status) return `上游服务返回错误（${status}）。`;
    return fallback;
  }
  const redacted = redactSensitiveText(raw, options.knownSecrets).replace(/\s+/g, " ").trim();
  if (!redacted || redacted.includes("[REDACTED")) return fallback;
  return redacted.length > 480 ? `${redacted.slice(0, 479)}…` : redacted;
}

/** 模型服务的报错压成一句：「my-proxy API error (429): {"message":"…"}」→「模型服务返回 429：…」。 */
export function briefModelError(raw: string | undefined, knownSecrets?: Iterable<string>): string {
  if (!raw) return "模型服务出错";
  const status = extractHttpStatus(raw);
  if (status === "401" || status === "403") {
    return `模型服务返回 ${status}：认证失败，请检查 API Key 或凭据状态。`;
  }
  if (containsSensitiveFragment(raw, knownSecrets)) {
    if (status === "429") return "模型服务返回 429：请求过于频繁，请稍后重试。";
    if (status) return `模型服务返回 ${status}：上游服务返回错误。`;
    return "模型服务出错";
  }
  const code = raw.match(/\((\d{3})\)/)?.[1];
  const rawDetail = raw.match(/"message"\s*:\s*"([^"]+)"/)?.[1] ?? raw.replace(/\s+/g, " ");
  const detail = redactSensitiveText(rawDetail, knownSecrets);
  if (detail.includes("[REDACTED")) {
    return code ? `模型服务返回 ${code}：上游服务返回错误。` : "模型服务出错";
  }
  const short = detail.length > 120 ? `${detail.slice(0, 119)}…` : detail;
  return code ? `模型服务返回 ${code}：${short}` : short;
}

/** 拼出模型调用失败的用户提示：带模型名（有的话）和简短原因；forReply 为 true 时用于对话里「未能回复：…」。 */
export function modelCallFailureText(raw: string | undefined, modelName?: string, forReply = false): string {
  const name = modelName?.trim();
  const oauthKind = classifyOAuthFailure(raw);
  if (oauthKind) {
    if (oauthKind === "network") {
      if (forReply) {
        return name
          ? t("未能回复：{model} 的 OAuth 凭据尝试刷新时遇到网络故障。请检查网络或代理后重试；若持续失败请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。", { model: name })
          : t("未能回复：OAuth 凭据尝试刷新时遇到网络故障。请检查网络或代理后重试；若持续失败请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。");
      }
      return name
        ? t("{model} 的 OAuth 凭据尝试刷新时遇到网络故障，请检查网络或代理后重试。", { model: name })
        : t("OAuth 凭据尝试刷新时遇到网络故障，请检查网络或代理后重试。");
    }
    if (oauthKind === "missing_fields") {
      if (forReply) {
        return name
          ? t("未能回复：{model} 的 OAuth 凭据缺少刷新所需字段。请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。", { model: name })
          : t("未能回复：OAuth 凭据缺少刷新所需字段。请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。");
      }
      return name
        ? t("{model} 的 OAuth 凭据缺少刷新所需字段，请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。", { model: name })
        : t("OAuth 凭据缺少刷新所需字段，请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。");
    }
    if (oauthKind === "revoked") {
      if (forReply) {
        return name
          ? t("未能回复：{model} 的登录凭据已失效或被撤销（可能因并发刷新引起）。请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。", { model: name })
          : t("未能回复：登录凭据已失效或被撤销（可能因并发刷新引起）。请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。");
      }
      return name
        ? t("{model} 登录凭据已失效或被撤销（可能因并发刷新引起），请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。", { model: name })
        : t("登录凭据已失效或被撤销（可能因并发刷新引起），请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。");
    }
    if (oauthKind === "expired_no_refresh") {
      if (forReply) {
        return name
          ? t("未能回复：{model} 的自定义 OAuth 凭据无法自动刷新，距到期 5 分钟起不可用。请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。", { model: name })
          : t("未能回复：自定义 OAuth 凭据无法自动刷新，距到期 5 分钟起不可用。请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。");
      }
      return name
        ? t("{model} 自定义 OAuth 凭据无法自动刷新，距到期 5 分钟起不可用，请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。", { model: name })
        : t("自定义 OAuth 凭据无法自动刷新，距到期 5 分钟起不可用，请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。");
    }
    if (forReply) {
      return name
        ? t("未能回复：{model} 的登录凭据已过期且尝试刷新失败。请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。", { model: name })
        : t("未能回复：登录凭据已过期且尝试刷新失败。请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。");
    }
    return name
      ? t("{model} 登录凭据已过期且尝试刷新失败，请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。", { model: name })
      : t("登录凭据已过期且尝试刷新失败，请先在本机 pi 重新登录，再到「设置 → 服务商 → 从本机导入」重新导入。");
  }
  const error = briefModelError(raw);
  const detail = name
    ? t("{model} 调用失败（{error}）", { model: name, error })
    : t("模型调用失败（{error}）", { error });
  return forReply ? t("未能回复：{detail}。可重新发送。", { detail }) : detail;
}

export type OverflowCompactionReason =
  | "timeout"
  | "structural_no_op"
  | "gate_blocked"
  | "anti_growth"
  | "fallback_failed"
  | "other";

function classifyOverflowCompactionReason(
  raw: string | undefined,
  kind?: string,
): OverflowCompactionReason {
  if (
    kind === "timeout" ||
    kind === "structural_no_op" ||
    kind === "gate_blocked" ||
    kind === "anti_growth" ||
    kind === "fallback_failed"
  ) {
    return kind;
  }
  const text = (raw ?? "").trim();
  if (/timed out|total timeout/i.test(text)) return "timeout";
  if (/nothing compressible/i.test(text)) return "structural_no_op";
  if (/auto-compaction paused|circuit_breaker/i.test(text)) return "gate_blocked";
  if (/fallback summary could not shrink/i.test(text)) return "fallback_failed";
  if (/not smaller|shrink context|anti_growth/i.test(text)) return "anti_growth";
  return "other";
}

/** 把压缩内部失败原因翻成用户能看懂的简短中文/英文说明。 */
export function briefCompactionError(raw: string | undefined): string {
  const text = (raw ?? "").trim();
  if (!text) return t("未知原因");
  if (/nothing compressible/i.test(text)) {
    return t("当前内容无法再压缩");
  }
  if (/nothing to compact|session too small|already compacted/i.test(text)) {
    return t("当前没有可压缩的较早对话");
  }
  if (/compaction cancelled|compaction aborted|user aborted|session closed|\bcancelled\b/i.test(text)) {
    return t("压缩已取消");
  }
  if (/auto-compaction paused|circuit_breaker/i.test(text)) {
    return t("自动整理已暂停");
  }
  if (/timed out|total timeout/i.test(text)) {
    return t("整理超时");
  }
  if (/not smaller|shrink context|anti_growth/i.test(text)) {
    return t("整理后未能缩减内容");
  }
  return briefModelError(text);
}

/** 上下文已满且自动整理未能完成时的用户提示：按实际原因说明并给出可行的恢复办法，不误导重发。 */
export function overflowCompactionFailureText(raw: string | undefined, kind?: string): string {
  switch (classifyOverflowCompactionReason(raw, kind)) {
    case "timeout":
      return t("未能回复：对话已达到模型上下文上限，自动整理超时未能完成。请更换上下文更大的模型，或创建新话题继续。");
    case "structural_no_op":
      return t("未能回复：对话已达到模型上下文上限，当前内容已无法继续压缩。请更换上下文更大的模型，或创建新话题继续。");
    case "gate_blocked":
      return t("未能回复：对话已达到模型上下文上限，自动整理已暂时暂停。请更换上下文更大的模型，或创建新话题继续。");
    case "anti_growth":
      return t("未能回复：对话已达到模型上下文上限，整理后未能缩减内容。请更换上下文更大的模型，或创建新话题继续。");
    case "fallback_failed":
      return t("未能回复：对话已达到模型上下文上限，无法生成更短的简版摘要继续。请更换上下文更大的模型，或创建新话题继续。");
    default:
      return t("未能回复：对话已达到模型上下文上限，自动整理未能完成（{error}）。请更换上下文更大的模型，或创建新话题继续。", {
        error: briefCompactionError(raw),
      });
  }
}

/** 上下文已满且自动整理未能完成时写进模型上下文的事实说明（不翻、不带面向用户的操作提示）。 */
export function overflowCompactionModelNote(raw: string | undefined, kind?: string): string {
  switch (classifyOverflowCompactionReason(raw, kind)) {
    case "timeout":
      return "上一轮对话已达到模型上下文上限，自动整理超时未能完成，未向用户发出回复。";
    case "structural_no_op":
      return "上一轮对话已达到模型上下文上限，当前内容已无法继续压缩，未向用户发出回复。";
    case "gate_blocked":
      return "上一轮对话已达到模型上下文上限，自动整理已暂时暂停，未向用户发出回复。";
    case "anti_growth":
      return "上一轮对话已达到模型上下文上限，整理后未能缩减内容，未向用户发出回复。";
    case "fallback_failed":
      return "上一轮对话已达到模型上下文上限，摘要与简版兜底均未能缩减内容，未向用户发出回复。";
    default:
      return "上一轮对话已达到模型上下文上限，自动整理未能完成，未向用户发出回复。";
  }
}

/** 模型因输出长度上限被截断、回复内容为空或极短时的用户提示。 */
export function truncatedReplyText(modelName?: string): string {
  const name = modelName?.trim();
  return name
    ? t("未能回复：{model} 的输出被截断，回复内容为空或过短。可重新发送，或更换上下文更大的模型。", { model: name })
    : t("未能回复：模型输出被截断，回复内容为空或过短。可重新发送，或更换上下文更大的模型。");
}
