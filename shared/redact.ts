// 密钥脱敏：统一拦截对话时间线、实时流式输出、活动标签、任务过程、历史搜索和投递记录里的 Webhook 密钥。
// 规则：
//   1. 识别所有形如 whsec_<body...> 的密钥（保留末 4 位，替换为 whsec_••••<last4>，幂等）。
//   2. 识别内存里登记的当前活跃密钥集合（即便是非标准前缀也一律遮蔽）。
//   3. 提供流式增量脱敏器，防止密钥跨多个 text_delta 分片被原样推送出去。
import { userState } from "./user-state.ts";
import { WEBHOOK_SECRET_PREFIX, maskSecret } from "./webhooks.ts";

/** 至少 12 位载荷的 whsec_ 密钥（系统生成为 48 位 hex；不匹配已脱敏的 whsec_••••1234，且不要求前导词边界）。 */
const WEBHOOK_SECRET_PATTERN = /whsec_(?!••••)[A-Za-z0-9_-]{12,}/gi;

/** 流式末尾可能尚未吐完的 whsec_ 片段：遇到时暂存直到分界字符或流结束。 */
const TRAILING_WHSEC_PARTIAL = /(?:whsec_[A-Za-z0-9_-]*|whsec|whse|whs|wh|w)$/i;

/** 注册当前活跃密钥集合提供器（WebhookManager 在构造时注册），返回注销函数。 */
export function registerWebhookSecretProvider(provider: () => Iterable<string>): () => void {
  const { secretProviders } = userState();
  secretProviders.add(provider);
  return () => { secretProviders.delete(provider); };
}

function collectActiveSecrets(): string[] {
  const { secretProviders } = userState();
  if (!secretProviders.size) return [];
  const unique = new Set<string>();
  for (const provider of secretProviders) {
    try {
      for (const secret of provider()) {
        if (typeof secret === "string" && secret.length >= 8) unique.add(secret);
      }
    } catch {
      // 提供器异常不影响脱敏主路径
    }
  }
  // 长的先替换，防止短子串先破坏长密钥匹配
  return [...unique].sort((a, b) => b.length - a.length);
}

function maskValue(secret: string): string {
  return secret.startsWith(WEBHOOK_SECRET_PREFIX)
    ? maskSecret(secret.slice(-4))
    : "••••••";
}

/** 对单段文本执行 Webhook 密钥脱敏（幂等）。 */
export function redactWebhookSecrets(text: string): string {
  if (!text) return text;
  let out = text;
  for (const secret of collectActiveSecrets()) {
    if (out.includes(secret)) {
      out = out.replaceAll(secret, maskValue(secret));
    }
  }
  out = out.replace(WEBHOOK_SECRET_PATTERN, (match) => maskSecret(match.slice(-4)));
  return out;
}

/** 深度脱敏普通对象/数组中的字符串（不修改原对象）。 */
export function redactDeep<T>(value: T, depth = 0): T {
  if (typeof value === "string") return redactWebhookSecrets(value) as T;
  if (depth > 16 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    let changed = false;
    const mapped = value.map((item) => {
      const next = redactDeep(item, depth + 1);
      if (next !== item) changed = true;
      return next;
    });
    return (changed ? mapped : value) as T;
  }
  const record = value as Record<string, unknown>;
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) {
    const next = redactDeep(item, depth + 1);
    if (next !== item) changed = true;
    out[key] = next;
  }
  return (changed ? out : value) as T;
}

/** 计算流式缓冲区末尾需要暂存的长度（避免跨分片吐出未闭合密钥，覆盖单字节前缀与任意前导字符）。 */
function holdbackLength(pending: string, secrets: readonly string[]): number {
  let hold = 0;
  const whMatch = TRAILING_WHSEC_PARTIAL.exec(pending);
  if (whMatch) hold = Math.max(hold, whMatch[0].length);
  for (const secret of secrets) {
    const maxCheck = Math.min(secret.length - 1, pending.length);
    for (let len = maxCheck; len >= 1; len -= 1) {
      if (pending.endsWith(secret.slice(0, len))) {
        hold = Math.max(hold, len);
        break;
      }
    }
  }
  return hold;
}

/**
 * 计算可安全独立脱敏并吐出的前缀切点：
 * - 先扣留末尾任何可能继续延伸为密钥的未闭合后缀；
 * - 若有已闭合的完整密钥（活跃密钥或 whsec_ 模式）横跨该切点，把切点回退到其起点，
 *   避免把完整密钥拦腰截断后明文泄漏前半段。
 */
function safeCutIndex(pending: string, secrets: readonly string[]): number {
  const hold = holdbackLength(pending, secrets);
  let cut = pending.length - hold;
  if (cut <= 0) return 0;
  let changed = true;
  while (changed && cut > 0) {
    changed = false;
    for (const secret of secrets) {
      let from = Math.max(0, cut - secret.length + 1);
      while (from < cut) {
        const idx = pending.indexOf(secret, from);
        if (idx === -1 || idx >= cut) break;
        if (idx + secret.length > cut) {
          cut = idx;
          changed = true;
          break;
        }
        from = idx + 1;
      }
      if (cut === 0) return 0;
    }
    WEBHOOK_SECRET_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = WEBHOOK_SECRET_PATTERN.exec(pending)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      if (start >= cut) break;
      if (end > cut) {
        cut = start;
        changed = true;
        break;
      }
    }
  }
  return cut;
}

/** 有界未提交缓冲阈值：仅在极端周期自重叠密钥连续出现时按起点安全归约，避免内存线性增长。 */
const MAX_STREAM_PENDING_CHARS = 4096;

/**
 * 流式脱敏器：维护有界未提交缓冲，一边接 text_delta 一边输出安全的脱敏增量。
 * 只有末尾恰好出现 whsec_ 或已知密钥前缀时才短暂扣留，常规文本零延迟且内存有界。
 */
export function createStreamRedactor(): { push: (delta: string) => string; flush: () => string } {
  let pending = "";

  return {
    push(delta: string): string {
      if (!delta) return "";
      pending += delta;
      const secrets = collectActiveSecrets();
      let emitted = "";

      while (pending.length > 0) {
        const cut = safeCutIndex(pending, secrets);
        if (cut > 0) {
          emitted += redactWebhookSecrets(pending.slice(0, cut));
          pending = pending.slice(cut);
          continue;
        }
        // cut === 0：仅当存在超长周期性自重叠活跃密钥链且起点并非未闭合 whsec_ 令牌时，
        // 归约起点处最长的完整活跃密钥，确保零明文泄漏且缓冲有界。
        const maxSecretLen = secrets[0]?.length ?? 0;
        const limit = Math.max(MAX_STREAM_PENDING_CHARS, maxSecretLen * 4);
        if (pending.length <= limit) break;
        const whMatch = TRAILING_WHSEC_PARTIAL.exec(pending);
        if (whMatch && whMatch.index === 0) break;
        const headSecret = secrets.find((secret) => pending.startsWith(secret));
        if (!headSecret) break;
        emitted += maskValue(headSecret);
        pending = pending.slice(headSecret.length);
      }

      return emitted;
    },
    flush(): string {
      if (!pending) return "";
      const rest = pending;
      pending = "";
      return redactWebhookSecrets(rest);
    },
  };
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
