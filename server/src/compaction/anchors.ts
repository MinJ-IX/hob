import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { redactSensitiveText } from "../text.ts";
import { clipOneLine, extractContentText } from "./fallback.ts";
import { isAlreadyPrunedText, summarizeToolResultOneLine } from "./prune-summary.ts";
import {
  collectBranchToolCallArgs,
  READ_TOOL_OUTPUT_TOOL_NAME,
  resolveOriginalToolResult,
  type ListedToolCall,
  type OriginalToolOutput,
} from "./tool-output.ts";

export const ANCHOR_INDEX_HEADING = "## 锚点索引";
export const RECOVERABLE_TOOLS_HEADING = "## 可取回的工具调用";
export const RECOVERY_NOTE_HEADING = "## 恢复说明";

/** 锚点索引总字符上限与各类上限（A33）。 */
export const ANCHOR_INDEX_MAX_CHARS = 4_000;
export const ANCHOR_CATEGORY_LIMITS = {
  files: 20,
  urls: 10,
  git: 10,
  errors: 10,
  codes: 20,
  commands: 10,
} as const;

/** 可取回工具调用清单默认上限（条数与总字符）。 */
export const RECOVERABLE_TOOLS_MAX_ITEMS = 30;
export const RECOVERABLE_TOOLS_MAX_CHARS = 2_800;

export interface CompactionRecoveryTools {
  searchHistory?: boolean;
  readToolOutput?: boolean;
}

export interface AnchorIndexData {
  files: string[];
  urls: string[];
  git: string[];
  errors: string[];
  codes: string[];
  commands: string[];
}

export interface RecoverableToolList {
  items: ListedToolCall[];
  omittedCount: number;
}

const THINK_TAG_RE = /<think>[\s\S]*?(?:<\/think>|$)/gi;

const URL_RE = /https?:\/\/[^\s<>"'`）)。，,;\]\)]+/g;
// 文件路径：绝对路径或至少带一层目录且末尾含扩展名/常见无扩展文件名；排除 URL 与日期/分数
const FILE_PATH_RE =
  /(?:^|[\s`"'([（【:,;])((?:\/[A-Za-z0-9._@-]+(?:\/[A-Za-z0-9._@-]+)+|[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+(?:\.[A-Za-z0-9]{1,10}|\/(?:Makefile|Dockerfile|README|LICENSE|AGENTS\.md))))(?=$|[\s`"'）)\],;：:，。！？!?])/g;
// Git commit SHA（7–40 位同时含数字和 a–f）或常见分支/引用名
const GIT_SHA_RE = /\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*[0-9])[0-9a-f]{7,40}\b/g;
const GIT_BRANCH_RE =
  /\b(?:refs\/heads\/[A-Za-z0-9._/-]+|(?:wt|feat|fix|chore|docs|refactor|release|hotfix|origin)\/[A-Za-z0-9._/-]{2,60})\b/g;
// 报错名、POSIX/Node 错误码、HTTP 4xx/5xx、SQLite/数据库错误码
const ERROR_NAME_RE =
  /\b(?:[A-Z][a-zA-Z0-9]{1,30}(?:Error|Exception)|E[A-Z]{2,15}|ERR_[A-Z0-9_]{2,30}|SQLITE_[A-Z0-9_]{2,30}|HTTP\s*[45]\d{2})\b/g;
// 编号/型号/版本/摘要值：#1234、v1.2.3、sha256:xxxx、YS-H18 / AIR-SEAL-5518 / WTR-RO-04B、F01 / C03 等
const CODE_ID_RE =
  /(?:#\d{2,7}\b|\bsha(?:256|512|1):[0-9a-fA-F]{6,64}\b|\bv\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?\b|\b[A-Z]{1,6}[-_][A-Z0-9]{1,10}(?:[-_][A-Z0-9]{1,10})*\b|\b[A-Z]{1,4}\d{2,6}\b)/g;
// 文本里反引号包裹的常见命令行
const BACKTICK_CMD_RE =
  /`((?:node|npm|npx|pnpm|yarn|git|python3?|pytest|bash|sh|curl|rg|grep|find|ls|cat|make|cargo|go|docker|sqlite3|tsx)\s+[^`\n]{2,100})`/g;

const CODE_NOISE = new Set([
  "REDACTED",
  "UTF-8",
  "UTF-16",
  "ISO-8601",
  "JSON-RPC",
  "SSE",
  "HTTP",
  "HTTPS",
  "HTML5",
  "ES2022",
  "ES2023",
  "ES2024",
]);

const ERROR_NOISE = new Set([
  "ERROR",
  "END",
  "ENV",
  "EOF",
  "ESM",
  "EXIT",
  "EXEC",
  "ENUM",
  "ELSE",
  "ECHO",
  "EDIT",
]);

interface AnchorHit {
  value: string;
  count: number;
  lastOrder: number;
}

class AnchorBucket {
  private readonly map = new Map<string, AnchorHit>();

  add(raw: string, order: number): void {
    const value = raw.trim();
    if (!value) return;
    const prev = this.map.get(value);
    if (prev) {
      prev.count += 1;
      prev.lastOrder = order;
    } else {
      this.map.set(value, { value, count: 1, lastOrder: order });
    }
  }

  top(limit: number): string[] {
    return [...this.map.values()]
      .sort((a, b) => b.count - a.count || b.lastOrder - a.lastOrder)
      .slice(0, limit)
      .map((item) => item.value);
  }
}

function cleanUrl(raw: string): string {
  return raw.replace(/[.,;:!?)'"\]》」』）】]+$/, "");
}

function isLikelyFilePath(candidate: string): boolean {
  if (!candidate || candidate.length < 4 || candidate.length > 160) return false;
  if (candidate.startsWith("//") || candidate.includes("://")) return false;
  // 排除纯数字分数或日期（如 2026/12/17、12/30）
  if (/^\d+(?:\/\d+)+$/.test(candidate)) return false;
  // 排除常见 MIME type（如 application/json、image/png、text/plain）
  if (/^(?:application|text|image|audio|video|font|multipart)\/[A-Za-z0-9.+-]+$/i.test(candidate)) {
    return false;
  }
  // 排除简单两段短词（无扩展名且非绝对路径）如 a/b、yes/no、on/off、m/s、W/m2
  if (!candidate.startsWith("/") && !/\.[A-Za-z0-9]{1,10}$/.test(candidate)) {
    return false;
  }
  return true;
}

function normalizeCommand(raw: string, knownSecrets?: readonly string[]): string {
  const firstLine = raw.split(/\r?\n/, 1)[0] ?? "";
  return clipOneLine(firstLine, 80, knownSecrets, true);
}

function scanTextForAnchors(
  text: string,
  order: number,
  buckets: {
    files: AnchorBucket;
    urls: AnchorBucket;
    git: AnchorBucket;
    errors: AnchorBucket;
    codes: AnchorBucket;
    commands: AnchorBucket;
  },
  knownSecrets?: readonly string[],
): void {
  if (!text) return;
  const redacted = redactSensitiveText(text, knownSecrets, true);
  if (!redacted) return;

  // 先提 URL 并从副本里抹掉，避免 URL 路径段被误抽成文件路径或 SHA
  const withoutUrls = redacted.replace(URL_RE, (match) => {
    const cleaned = cleanUrl(match);
    if (cleaned.length >= 10 && cleaned.length <= 160) {
      buckets.urls.add(cleaned, order);
    }
    return " ";
  });

  // 命令行（反引号）
  for (const match of withoutUrls.matchAll(BACKTICK_CMD_RE)) {
    const cmd = normalizeCommand(match[1] ?? "", knownSecrets);
    if (cmd.length >= 6) buckets.commands.add(cmd, order);
  }

  // 分支名（先于文件路径，避免 wt/483 被当成路径）
  const branchValues = new Set<string>();
  for (const match of withoutUrls.matchAll(GIT_BRANCH_RE)) {
    const val = match[0] ?? "";
    if (val && !val.includes(".")) {
      buckets.git.add(val, order);
      branchValues.add(val);
    }
  }

  // 文件路径
  for (const match of withoutUrls.matchAll(FILE_PATH_RE)) {
    const candidate = (match[1] ?? "").replace(/[.,;:!?)'"\]》」』）】]+$/, "");
    if (!branchValues.has(candidate) && isLikelyFilePath(candidate)) {
      buckets.files.add(candidate, order);
    }
  }

  // Commit SHA
  for (const match of withoutUrls.matchAll(GIT_SHA_RE)) {
    const sha = match[0] ?? "";
    if (sha.length >= 7 && sha.length <= 40) {
      buckets.git.add(sha, order);
    }
  }

  // 报错名
  for (const match of withoutUrls.matchAll(ERROR_NAME_RE)) {
    const err = (match[0] ?? "").replace(/\s+/g, " ");
    if (!ERROR_NOISE.has(err) && !CODE_NOISE.has(err)) {
      buckets.errors.add(err, order);
    }
  }

  // 编号 / 型号 / 版本 / 摘要值
  for (const match of withoutUrls.matchAll(CODE_ID_RE)) {
    const code = match[0] ?? "";
    if (!code || CODE_NOISE.has(code) || ERROR_NOISE.has(code)) continue;
    // 排除纯错误码重复
    if (/^(?:ERR_|SQLITE_|E[A-Z]{2,})/.test(code)) continue;
    if (code.length >= 3 && code.length <= 64) {
      buckets.codes.add(code, order);
    }
  }
}

/**
 * 从被压区域用正则抽取精确标识符（文件路径、URL、commit/分支、报错名、数字编号、命令），
 * 按出现频率优先、同频按新近优先排序，每类有上限（A33）。
 * 优先读取换回原文的工具结果；跳过思考块；所有文本先脱敏。
 */
export function extractAnchorIndex(
  messages: readonly AgentMessage[],
  options?: {
    knownSecrets?: readonly string[];
    originalToolOutputs?: ReadonlyMap<string, OriginalToolOutput>;
  },
): AnchorIndexData {
  const knownSecrets = options?.knownSecrets;
  const originalToolOutputs = options?.originalToolOutputs;
  const buckets = {
    files: new AnchorBucket(),
    urls: new AnchorBucket(),
    git: new AnchorBucket(),
    errors: new AnchorBucket(),
    codes: new AnchorBucket(),
    commands: new AnchorBucket(),
  };

  let order = 0;
  for (const msg of messages) {
    order += 1;
    if (msg.role === "user") {
      const text = extractContentText(msg.content);
      scanTextForAnchors(text, order, buckets, knownSecrets);
    } else if (msg.role === "assistant") {
      const content = Array.isArray(msg.content) ? msg.content : [];
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "thinking") continue;
        if (block.type === "text" && typeof block.text === "string") {
          scanTextForAnchors(block.text.replace(THINK_TAG_RE, ""), order, buckets, knownSecrets);
        } else if (block.type === "toolCall") {
          const args = block.arguments as Record<string, unknown> | undefined;
          if (args && typeof args === "object") {
            const toolName = typeof block.name === "string" ? block.name : "";
            if ((toolName === "bash" || toolName === "browser" || toolName === "desktop_exec") && typeof args.command === "string") {
              const cmd = normalizeCommand(args.command, knownSecrets);
              if (cmd.length >= 3) buckets.commands.add(cmd, order);
            }
            for (const key of ["path", "file_path", "filePath", "file", "url", "command", "query", "pattern"]) {
              const val = args[key];
              if (typeof val === "string" && val.trim()) {
                scanTextForAnchors(val, order, buckets, knownSecrets);
              }
            }
          }
        }
      }
    } else if (msg.role === "toolResult") {
      const callId = typeof msg.toolCallId === "string" ? msg.toolCallId.trim() : "";
      const original = callId ? originalToolOutputs?.get(callId) : undefined;
      const text = original ? original.text : extractContentText(msg.content);
      if (text && !isAlreadyPrunedText(text)) {
        scanTextForAnchors(text, order, buckets, knownSecrets);
      }
    } else if (msg.role === "bashExecution") {
      const cmd = normalizeCommand(String(msg.command ?? ""), knownSecrets);
      if (cmd.length >= 3) buckets.commands.add(cmd, order);
      scanTextForAnchors(String(msg.command ?? ""), order, buckets, knownSecrets);
      scanTextForAnchors(String(msg.output ?? ""), order, buckets, knownSecrets);
    } else if (msg.role === "custom") {
      scanTextForAnchors(extractContentText(msg.content), order, buckets, knownSecrets);
    }
  }

  return {
    files: buckets.files.top(ANCHOR_CATEGORY_LIMITS.files),
    urls: buckets.urls.top(ANCHOR_CATEGORY_LIMITS.urls),
    git: buckets.git.top(ANCHOR_CATEGORY_LIMITS.git),
    errors: buckets.errors.top(ANCHOR_CATEGORY_LIMITS.errors),
    codes: buckets.codes.top(ANCHOR_CATEGORY_LIMITS.codes),
    commands: buckets.commands.top(ANCHOR_CATEGORY_LIMITS.commands),
  };
}

const ANCHOR_LABELS: Array<{ key: keyof AnchorIndexData; label: string }> = [
  { key: "codes", label: "编号/标识" },
  { key: "files", label: "路径" },
  { key: "commands", label: "命令" },
  { key: "errors", label: "报错" },
  { key: "git", label: "提交/分支" },
  { key: "urls", label: "链接" },
];

/** 把抽取出的锚点索引格式化为确定性段落，受总长与剩余预算约束。 */
export function formatAnchorIndexSection(
  data: AnchorIndexData,
  options?: {
    maxSectionChars?: number;
    recoveryTools?: CompactionRecoveryTools;
  },
): string | undefined {
  const maxChars = Math.min(
    ANCHOR_INDEX_MAX_CHARS,
    options?.maxSectionChars ?? Number.POSITIVE_INFINITY,
  );
  const footer = options?.recoveryTools?.searchHistory
    ? "（以上为被压缩内容里的精确标识符；需要找回原话或细节时，用这些原样的词调 search_history 去搜。）"
    : "（以上为被压缩内容里的精确标识符，供核对原样名称、路径与编号。）";

  const fixedOverhead = ANCHOR_INDEX_HEADING.length + footer.length + 2;
  if (maxChars <= fixedOverhead + 12) return undefined;

  const lines: string[] = [];
  let used = fixedOverhead;

  for (const { key, label } of ANCHOR_LABELS) {
    const values = data[key];
    if (values.length === 0) continue;
    const prefix = `- ${label}：`;
    if (used + prefix.length + 6 > maxChars) break;

    const kept: string[] = [];
    let lineLen = prefix.length;
    for (const val of values) {
      const token = `\`${val}\``;
      const addLen = kept.length === 0 ? token.length : 2 + token.length;
      if (used + lineLen + addLen + 1 > maxChars) break;
      kept.push(token);
      lineLen += addLen;
    }
    if (kept.length > 0) {
      const line = `${prefix}${kept.join("、")}`;
      lines.push(line);
      used += line.length + 1;
    }
  }

  if (lines.length === 0) return undefined;
  return [ANCHOR_INDEX_HEADING, ...lines, footer].join("\n");
}

function collectToolCallArgsFromMessages(messages: readonly AgentMessage[]): Map<string, Record<string, unknown>> {
  const argsByCallId = new Map<string, Record<string, unknown>>();
  for (const msg of messages) {
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (!block || typeof block !== "object" || block.type !== "toolCall") continue;
      if (typeof block.id !== "string") continue;
      if (block.arguments && typeof block.arguments === "object" && !Array.isArray(block.arguments)) {
        argsByCallId.set(block.id, block.arguments as Record<string, unknown>);
      }
    }
  }
  return argsByCallId;
}

function messagesTextForMentionCheck(messages: readonly AgentMessage[] | undefined): string {
  if (!messages || messages.length === 0) return "";
  const parts: string[] = [];
  for (const msg of messages) {
    if (msg.role === "toolResult") {
      if (typeof msg.toolCallId === "string") parts.push(msg.toolCallId);
      parts.push(extractContentText(msg.content));
    } else if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
        else if (block.type === "toolCall" && typeof block.id === "string") parts.push(block.id);
      }
    } else if (msg.role === "user" || msg.role === "custom") {
      parts.push(extractContentText(msg.content));
    }
  }
  return parts.join("\n");
}

/**
 * 收集被压掉或已缩略、且摘要正文和保留尾部均未提到 callId 的工具调用清单（最近的在前）。
 * 优先扫描分支上早于 firstKeptEntryId 的原始条目（迭代多次压缩后早期工具调用仍可定位）。
 */
export function collectRecoverableToolCalls(options: {
  branchEntries?: readonly SessionEntry[];
  firstKeptEntryId?: string;
  compactedMessages: readonly AgentMessage[];
  keptMessages?: readonly AgentMessage[];
  modelBody: string;
  spillDir?: string;
  knownSecrets?: readonly string[];
  originalToolOutputs?: ReadonlyMap<string, OriginalToolOutput>;
  maxItems?: number;
}): RecoverableToolList {
  const maxItems = Math.max(1, options.maxItems ?? RECOVERABLE_TOOLS_MAX_ITEMS);
  const keptText = messagesTextForMentionCheck(options.keptMessages);
  const isMentioned = (callId: string): boolean =>
    options.modelBody.includes(callId) || keptText.includes(callId);

  const items: ListedToolCall[] = [];
  let totalEligible = 0;
  const seen = new Set<string>();

  if (options.branchEntries && options.branchEntries.length > 0) {
    const entries = options.branchEntries;
    const argsByCallId = collectBranchToolCallArgs(entries);
    const editedIds = new Set<string>();
    for (const entry of entries) {
      if (entry.type === "context_edit") editedIds.add(entry.targetId);
    }
    const keptIdx = options.firstKeptEntryId
      ? entries.findIndex((entry) => entry.id === options.firstKeptEntryId)
      : -1;
    const compactedEnd = keptIdx >= 0 ? keptIdx : entries.length;

    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]!;
      if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
      const inCompacted = i < compactedEnd;
      const wasEdited = editedIds.has(entry.id);
      if (!inCompacted && !wasEdited) continue;

      const msg = entry.message as ToolResultMessage;
      const callId = typeof msg.toolCallId === "string" ? msg.toolCallId.trim() : "";
      if (!callId || msg.toolName === READ_TOOL_OUTPUT_TOOL_NAME || seen.has(callId)) continue;
      seen.add(callId);
      if (isMentioned(callId)) continue;

      totalEligible += 1;
      if (items.length >= maxItems) continue;

      const original =
        options.originalToolOutputs?.get(callId) ?? resolveOriginalToolResult(msg, options.spillDir);
      const summary = clipOneLine(
        summarizeToolResultOneLine({
          callId,
          toolName: msg.toolName,
          args: argsByCallId.get(callId),
          text: original.text,
          isError: Boolean(msg.isError),
          spillDir: options.spillDir,
        }),
        140,
        options.knownSecrets,
        true,
      );
      items.push({ callId, toolName: msg.toolName, summary });
    }
  } else {
    const argsByCallId = collectToolCallArgsFromMessages(options.compactedMessages);
    for (let i = options.compactedMessages.length - 1; i >= 0; i--) {
      const msg = options.compactedMessages[i]!;
      if (msg.role !== "toolResult") continue;
      const callId = typeof msg.toolCallId === "string" ? msg.toolCallId.trim() : "";
      if (!callId || msg.toolName === READ_TOOL_OUTPUT_TOOL_NAME || seen.has(callId)) continue;
      seen.add(callId);
      if (isMentioned(callId)) continue;

      totalEligible += 1;
      if (items.length >= maxItems) continue;

      const original = options.originalToolOutputs?.get(callId);
      const text = original ? original.text : extractContentText(msg.content);
      const summary = clipOneLine(
        summarizeToolResultOneLine({
          callId,
          toolName: msg.toolName,
          args: argsByCallId.get(callId),
          text,
          isError: Boolean(msg.isError),
          spillDir: options.spillDir,
        }),
        140,
        options.knownSecrets,
        true,
      );
      items.push({ callId, toolName: msg.toolName, summary });
    }
  }

  return {
    items,
    omittedCount: Math.max(0, totalEligible - items.length),
  };
}

/** 格式化「可取回的工具调用」段落；未注册 read_tool_output 或无条目时返回 undefined。 */
export function formatRecoverableToolsSection(
  list: RecoverableToolList,
  options?: {
    maxSectionChars?: number;
    recoveryTools?: CompactionRecoveryTools;
  },
): string | undefined {
  if (!options?.recoveryTools?.readToolOutput) return undefined;
  if (list.items.length === 0) return undefined;

  const maxChars = Math.min(
    RECOVERABLE_TOOLS_MAX_CHARS,
    options.maxSectionChars ?? Number.POSITIVE_INFINITY,
  );
  const intro = "以下已压掉或缩略的工具调用未在摘要和保留尾部中列出 callId；需要原文时用 `read_tool_output` 按 callId 取回：";
  const fixedOverhead = RECOVERABLE_TOOLS_HEADING.length + intro.length + 2;
  if (maxChars <= fixedOverhead + 20) return undefined;

  const lines: string[] = [];
  let used = fixedOverhead;
  let shown = 0;
  const total = list.items.length + list.omittedCount;

  for (const item of list.items) {
    const line = `- \`${item.callId}\` · ${item.toolName}：${item.summary}`;
    const reserveMore = shown + 1 < total ? 48 : 0;
    if (used + line.length + 1 + reserveMore > maxChars) break;
    lines.push(line);
    used += line.length + 1;
    shown += 1;
  }

  if (lines.length === 0) return undefined;
  const remainingCount = total - shown;
  if (remainingCount > 0) {
    const moreLine = `（另有 ${remainingCount} 条更早调用未列出，可无参调用 \`read_tool_output\` 查看清单。）`;
    if (used + moreLine.length + 1 <= maxChars) {
      lines.push(moreLine);
    }
  }

  return [RECOVERABLE_TOOLS_HEADING, intro, ...lines].join("\n");
}

/**
 * 格式化「恢复说明」确定性段落：
 * - 告知被压缩消息仍完整保存在会话记录里；
 * - 仅提及当前会话实际注册了的找回工具（未注册时不写指向它们的话）。
 */
export function formatRecoveryNoteSection(
  compactedMessageCount: number,
  options?: {
    maxSectionChars?: number;
    recoveryTools?: CompactionRecoveryTools;
  },
): string | undefined {
  const hasSearch = Boolean(options?.recoveryTools?.searchHistory);
  const hasReadTool = Boolean(options?.recoveryTools?.readToolOutput);
  const countPrefix =
    compactedMessageCount > 0
      ? `本次压缩的 ${compactedMessageCount} 条历史消息仍完整保留在会话记录中`
      : "被压缩的历史消息仍完整保留在会话记录中";

  let body: string;
  if (hasSearch && hasReadTool) {
    body = `${countPrefix}；需要核对聊天原话、决定或早期细节时，用 \`search_history\` 按词搜索（可直接使用上方锚点索引里的原样词）；需要查看工具输出的完整原文时，用 \`read_tool_output\` 按 callId 取回。`;
  } else if (hasReadTool) {
    body = `${countPrefix}；需要查看被缩略或压缩的工具输出原文时，用 \`read_tool_output\` 按 callId 取回。`;
  } else if (hasSearch) {
    body = `${countPrefix}；需要核对聊天原话、决定或早期细节时，用 \`search_history\` 按词搜索（可直接使用上方锚点索引里的原样词）。`;
  } else {
    body = `${countPrefix}；摘要未覆盖到的细节请优先查看相关文件或向用户核对。`;
  }

  const section = `${RECOVERY_NOTE_HEADING}\n${body}`;
  const maxChars = options?.maxSectionChars ?? Number.POSITIVE_INFINITY;
  return section.length <= maxChars ? section : undefined;
}
