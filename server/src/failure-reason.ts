import { t } from "../../shared/i18n.ts";

function causeReason(cause: unknown, seen = new Set<unknown>()): string | undefined {
  if (!cause || typeof cause !== "object" || seen.has(cause)) return undefined;
  seen.add(cause);
  const obj = cause as { name?: unknown; code?: unknown; message?: unknown; errors?: unknown; cause?: unknown };
  if (obj.name === "TimeoutError" || obj.name === "AbortError") return t("请求超时");
  const code = typeof obj.code === "string" && obj.code ? obj.code : undefined;
  const message = typeof obj.message === "string" ? obj.message.trim() : "";
  if (!message && Array.isArray(obj.errors) && obj.errors.length) {
    const nested = causeReason(obj.errors[0], seen);
    if (nested) return nested;
  }
  // Hob 自己拦下的（sandbox/public-address.ts）已经是一句完整的话
  if (code && message) return message.includes(code) || code === "EHOBPRIVATE" ? message : `${code}: ${message}`;
  if (message) return message;
  if (code) return code;
  return causeReason(obj.cause, seen);
}

/** 把网络请求异常压成具体可读的原因：超时写「请求超时」，fetch failed 取 cause 的错误码和说明。 */
export function failureReason(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return t("请求超时");
    if (error.message === "fetch failed") {
      const detail = causeReason(error.cause);
      if (detail) return detail;
    }
    return error.message || error.name;
  }
  return String(error);
}
