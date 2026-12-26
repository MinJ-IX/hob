import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";

export const PRUNED_TOOL_PREFIX = "[已缩略工具输出";
export const DEDUPED_TOOL_PREFIX = "[重复工具输出";
export const UNREAD_EXCERPT_PREFIX = "[未读工具输出因上下文压力截取头尾";
export const RETIRED_IMAGE_PREFIX = "[已省略旧图片：";

/** 未读工具轮因压力降级时头尾各保留的字符数（A13）。 */
export const UNREAD_STUB_EXCERPT_CHARS = 600;

/** Hob 工具结果落盘前在会话中保留的前缀字符数，写入与解析共用此常量。 */
export const SPILL_PREVIEW_CHARS = 4000;
const SPILL_PREVIEW_LABEL = SPILL_PREVIEW_CHARS.toLocaleString("en-US");
const SPILL_TRAILER_PREFIX = "（共 ";
const SPILL_TRAILER_MID = ` 字，这里是前 ${SPILL_PREVIEW_LABEL} 字；全文：`;
const SPILL_TRAILER_SUFFIX = "）";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 严格锚定在文本末尾的落盘 trailer 正则，与 formatSpillTrailer 共用同一格式常量。 */
const SPILL_TRAILER_RE = new RegExp(
  `\\n\\n${escapeRegExp(SPILL_TRAILER_PREFIX)}(\\d+)${escapeRegExp(SPILL_TRAILER_MID)}([^）\\r\\n]+)${escapeRegExp(SPILL_TRAILER_SUFFIX)}$`,
);
const EXIT_CODE_RE = /(?:command exited with code|exit(?:ed)?(?:\s+with)?\s+code|退出码[：:]?)\s*(\d+)/i;
const DENIED_EXEC_RE =
  /(?:did not run|not executed|permission denied|blocked by|execution refused|"executed"\s*:\s*false|被拒绝|未执行|已拦截)/i;

export interface SpillInfo {
  path: string;
  totalChars: number;
  exists: boolean;
  previewChars: number;
}

export interface ToolCallMeta {
  callId: string;
  toolName: string;
  args: Record<string, unknown>;
}

export interface PruneStubInput {
  callId: string;
  toolName: string;
  args?: Record<string, unknown>;
  text: string;
  isError: boolean;
  /** 当前会话的落盘目录；提供时才校验并识别落盘全文。 */
  spillDir?: string;
}

/** 按会话 spillDir 和 toolCallId 推导标准落盘文件路径（pi.ts 写入与解析共用）。 */
export function spillFilePath(spillDir: string, toolCallId: string): string {
  const dir = resolve(spillDir);
  const safeId = toolCallId.replace(/[^a-zA-Z0-9_-]/g, "") || "tool";
  return join(dir, `${safeId}.txt`);
}

/** 生成落盘截断尾部说明（pi.ts 写入与解析共用）。 */
export function formatSpillTrailer(totalChars: number, filePath: string): string {
  return `\n\n${SPILL_TRAILER_PREFIX}${totalChars}${SPILL_TRAILER_MID}${filePath}${SPILL_TRAILER_SUFFIX}`;
}

function isInsideDir(baseDir: string, targetPath: string): boolean {
  const rel = relative(baseDir, targetPath);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** 校验落盘路径必须 resolve 在当前会话 spillDir 之内（匹配 callId 文件名，且不经符号链接越界）。 */
function resolveSafeSpillPath(
  rawPath: string,
  spillDir: string | undefined,
  callId?: string,
): { path: string; exists: boolean } | undefined {
  if (!spillDir) return undefined;
  const trimmed = rawPath.trim();
  if (!trimmed || !isAbsolute(trimmed)) return undefined;
  const baseDir = resolve(spillDir);
  const candidate = resolve(trimmed);
  if (!isInsideDir(baseDir, candidate)) return undefined;
  if (callId !== undefined && candidate !== spillFilePath(baseDir, callId)) return undefined;
  if (!existsSync(candidate)) {
    return { path: candidate, exists: false };
  }
  try {
    const realBase = realpathSync(baseDir);
    const realCandidate = realpathSync(candidate);
    if (!isInsideDir(realBase, realCandidate)) return undefined;
    return { path: candidate, exists: true };
  } catch {
    return { path: candidate, exists: false };
  }
}

/** 判断文本是否已经是瘦身/去重/摘录桩，避免二次缩略。 */
export function isAlreadyPrunedText(text: string): boolean {
  const trimmed = text.trimStart();
  return (
    trimmed.startsWith(PRUNED_TOOL_PREFIX) ||
    trimmed.startsWith(DEDUPED_TOOL_PREFIX) ||
    trimmed.startsWith(UNREAD_EXCERPT_PREFIX)
  );
}

/**
 * 从工具结果文本末尾提取并校验 Hob spillDir 落盘信息（如有）。
 * 仅接受文本末尾的合法 trailer，且路径必须在当前会话的 spillDir 内并匹配对应 callId。
 */
export function extractSpillInfo(
  text: string,
  options?: { spillDir?: string; callId?: string },
): SpillInfo | undefined {
  const match = SPILL_TRAILER_RE.exec(text);
  if (!match) return undefined;
  const previewChars = match.index;
  const totalChars = Number(match[1]);
  if (!Number.isFinite(totalChars) || totalChars <= SPILL_PREVIEW_CHARS) return undefined;
  if (previewChars !== SPILL_PREVIEW_CHARS) return undefined;
  const safe = resolveSafeSpillPath(match[2] ?? "", options?.spillDir, options?.callId);
  if (!safe) return undefined;
  return {
    path: safe.path,
    totalChars,
    exists: safe.exists,
    previewChars,
  };
}

function oneLine(value: string, max = 80): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (collapsed.length <= max) return collapsed;
  return `${collapsed.slice(0, Math.max(1, max - 1))}…`;
}

function stripSpillBody(text: string, spill: SpillInfo | undefined): string {
  return spill ? text.slice(0, spill.previewChars).trimEnd() : text;
}

function nonEmptyLines(body: string): string[] {
  return body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function countLines(body: string): number {
  if (!body) return 0;
  return body.split(/\r?\n/).length;
}

function pickStringArg(args: Record<string, unknown> | undefined, keys: readonly string[]): string {
  if (!args) return "";
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function formatReadRange(args: Record<string, unknown> | undefined): string {
  if (!args) return "";
  const offset = typeof args.offset === "number" && Number.isFinite(args.offset) ? args.offset : undefined;
  const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : undefined;
  if (offset !== undefined && limit !== undefined) return `（第 ${offset}–${offset + limit - 1} 行）`;
  if (offset !== undefined) return `（从第 ${offset} 行起）`;
  if (limit !== undefined) return `（前 ${limit} 行）`;
  return "";
}

function extractWebTitle(body: string): string {
  const htmlTitle = /<title[^>]*>([^<]{1,120})<\/title>/i.exec(body)?.[1];
  if (htmlTitle?.trim()) return oneLine(htmlTitle, 60);
  const first = nonEmptyLines(body).find((line) => !/^https?:\/\//i.test(line));
  return first ? oneLine(first, 60) : "";
}

function summarizeShellTool(input: PruneStubInput, body: string, totalChars: number): string {
  const cmd = oneLine(pickStringArg(input.args, ["command", "cmd"]), 72);
  const lines = nonEmptyLines(body);
  const lineCount = countLines(body);
  const exitMatch = EXIT_CODE_RE.exec(body);
  let status: string;
  if (DENIED_EXEC_RE.test(body) && (input.isError || /"executed"\s*:\s*false|did not run|未执行/i.test(body))) {
    status = "未执行";
  } else if (exitMatch) {
    status = `退出码 ${exitMatch[1]}`;
  } else {
    status = input.isError ? "执行失败" : "执行成功";
  }
  const tailLines = lines.slice(-2).join(" | ");
  const tailPart = tailLines ? `，末行：${oneLine(tailLines, 110)}` : "";
  const cmdPart = cmd ? ` \`${cmd}\`` : "";
  return `${input.toolName}${cmdPart} — ${status}，${lineCount} 行 / ${totalChars} 字${tailPart}`;
}

function summarizeReadTool(input: PruneStubInput, body: string, totalChars: number): string {
  const path = oneLine(pickStringArg(input.args, ["path", "file", "filePath"]), 90);
  const range = formatReadRange(input.args);
  const lineCount = countLines(body);
  const status = input.isError ? "读取失败" : "读取成功";
  return `read ${path || "文件"}${range} — ${status}，${lineCount} 行 / ${totalChars} 字`;
}

function summarizeWebTool(input: PruneStubInput, body: string, totalChars: number): string {
  const url =
    oneLine(pickStringArg(input.args, ["url", "uri"]), 90) ||
    oneLine(/https?:\/\/[^\s)>"']+/.exec(body)?.[0] ?? "", 90);
  const title = extractWebTitle(body);
  const status = input.isError ? "获取失败" : "获取成功";
  const titlePart = title ? `，标题「${title}」` : "";
  return `${input.toolName}${url ? ` ${url}` : ""} — ${status}${titlePart}，${totalChars} 字`;
}

/** 各工具提炼目标对象所用的参数名表（通用与 edit/write/check_job/检索类合并）。 */
const TOOL_TARGET_ARGS: Record<string, readonly string[]> = {
  ls: ["path", "dir"],
  web_search: ["query", "pattern"],
  search_knowledge: ["query", "pattern"],
  find_knowledge: ["query", "pattern"],
  search_history: ["query", "pattern"],
  check_job: ["jobId", "id"],
  edit: ["path", "file", "filePath"],
  write: ["path", "file", "filePath"],
};
const DEFAULT_TARGET_ARGS = [
  "path",
  "file",
  "url",
  "uri",
  "query",
  "pattern",
  "command",
  "name",
  "id",
  "action",
  "title",
] as const;
const LIST_RESULT_TOOLS = new Set([
  "grep",
  "find",
  "ls",
  "web_search",
  "search_knowledge",
  "find_knowledge",
  "search_history",
]);

function summarizeTableTool(input: PruneStubInput, body: string, totalChars: number): string {
  let target: string;
  if (input.toolName === "grep" || input.toolName === "find") {
    const pattern = oneLine(pickStringArg(input.args, ["pattern", "query"]), 60);
    const path = oneLine(pickStringArg(input.args, ["path", "dir"]), 60);
    target = [pattern ? `「${pattern}」` : "", path ? `@ ${path}` : ""].filter(Boolean).join(" ");
  } else {
    target = oneLine(pickStringArg(input.args, TOOL_TARGET_ARGS[input.toolName] ?? DEFAULT_TARGET_ARGS), 80);
  }
  const lines = nonEmptyLines(body);
  const isList = LIST_RESULT_TOOLS.has(input.toolName);
  const status = input.isError ? "失败" : isList ? `约 ${lines.length} 条` : "成功";
  const sizePart = isList ? `${totalChars} 字` : `${countLines(body)} 行 / ${totalChars} 字`;
  const snippet = lines[0] ? `，${isList ? "首条" : "摘要"}：${oneLine(lines[0], 85)}` : "";
  return `${input.toolName}${target ? ` ${target}` : ""} — ${status}，${sizePart}${snippet}`;
}

/** 按工具类型生成结构化一行要点（A11）。 */
export function summarizeToolResultOneLine(input: PruneStubInput): string {
  const spill = extractSpillInfo(input.text, { spillDir: input.spillDir, callId: input.callId });
  const body = stripSpillBody(input.text, spill);
  const totalChars = spill?.totalChars ?? input.text.length;
  switch (input.toolName) {
    case "bash":
    case "browser":
    case "desktop_exec":
      return summarizeShellTool(input, body, totalChars);
    case "read":
      return summarizeReadTool(input, body, totalChars);
    case "web_fetch":
    case "browser_open":
    case "browser_snapshot":
      return summarizeWebTool(input, body, totalChars);
    default:
      return summarizeTableTool(input, body, totalChars);
  }
}

/** 生成替换旧工具结果的一行桩（A11、A14），写明找回原文的方法；落盘文件已不在时不冒充原文已保留。 */
export function buildPrunedToolStub(input: PruneStubInput): string {
  const spill = extractSpillInfo(input.text, { spillDir: input.spillDir, callId: input.callId });
  const summary = summarizeToolResultOneLine(input);
  const extraHints: string[] = [];
  let recoverPart: string;
  if (spill && !spill.exists) {
    recoverPart = `落盘全文已不在，仅保留前 ${spill.previewChars} 字，可调用 read_tool_output(callId="${input.callId}") 查看`;
  } else {
    recoverPart = `原文已保留，需细节时调用 read_tool_output(callId="${input.callId}")`;
    if (spill?.path) {
      extraHints.push(`落盘全文：${spill.path}`);
    } else if (input.toolName === "read") {
      const path = pickStringArg(input.args, ["path", "file", "filePath"]);
      if (path) extraHints.push(`也可用 read 重读 ${oneLine(path, 80)}`);
    }
  }
  const extra = extraHints.length > 0 ? `；${extraHints.join("；")}` : "";
  return `${PRUNED_TOOL_PREFIX} | ${summary} | ${recoverPart}${extra}]`;
}

/** 生成去重替换句（A10），指向最新的同内容调用（仅写工具名和 callId）。 */
export function buildDedupedToolStub(
  newerCallId: string,
  toolName: string,
  originalChars: number,
): string {
  return `${DEDUPED_TOOL_PREFIX} — 同上，见 ${toolName}（callId="${newerCallId}"）的结果，已省略 ${originalChars} 字]`;
}

/**
 * 未读工具轮在尾部压力下被迫降级时，保留头尾摘录与分页恢复指引（A13、A54），
 * 避免一行桩让模型盲答或重跑有副作用的工具。
 */
export function buildUnreadExcerptStub(
  input: PruneStubInput,
  excerptChars = UNREAD_STUB_EXCERPT_CHARS,
): string {
  const spill = extractSpillInfo(input.text, { spillDir: input.spillDir, callId: input.callId });
  const body = stripSpillBody(input.text, spill);
  const totalChars = spill?.totalChars ?? body.length;
  const summary = summarizeToolResultOneLine(input);
  if (body.length <= excerptChars * 2 + 120) {
    return buildPrunedToolStub(input);
  }
  const head = body.slice(0, excerptChars);
  const tail = body.slice(body.length - excerptChars);
  const omitted = body.length - excerptChars * 2;
  const extra = spill
    ? spill.exists
      ? `（落盘全文：${spill.path}）`
      : `（落盘全文已不在，仅保留前 ${spill.previewChars} 字）`
    : "";
  return [
    `${UNREAD_EXCERPT_PREFIX} | ${summary} | 共 ${totalChars} 字，调用 read_tool_output(callId="${input.callId}", offset=${excerptChars}, limit=8000) 分页查看${extra}]`,
    head,
    `\n--- [以下省略中间 ${omitted} 字；此提示非原始内容，勿复制到参数或回复中] ---\n`,
    tail,
  ].join("\n");
}

function estimateImageKb(image: ImageContent): number {
  const bytes = Math.floor((image.data.length * 3) / 4);
  return Math.max(1, Math.round(bytes / 1024));
}

/** 生成退役图片的文字占位（A12）。 */
export function buildRetiredImagePlaceholder(params: {
  source: "tool" | "user";
  image: ImageContent;
  toolName?: string;
  callId?: string;
  args?: Record<string, unknown>;
  hintText?: string;
}): TextContent {
  const mime = params.image.mimeType || "image/*";
  const kb = estimateImageKb(params.image);
  if (params.source === "tool") {
    const target = oneLine(
      pickStringArg(params.args, ["path", "url", "window", "screen_id", "prompt", "title"]),
      60,
    );
    const what = `${params.toolName || "工具"}${target ? `（${target}）` : ""}`;
    const recover = params.callId
      ? `；如需原图请调用 read_tool_output(callId="${params.callId}", includeImages=true)`
      : "";
    return {
      type: "text",
      text: `${RETIRED_IMAGE_PREFIX}${what}返回的 ${mime}，约 ${kb}KB${recover}]`,
    };
  }
  const hint = params.hintText ? `（相关说明：${oneLine(params.hintText, 50)}）` : "";
  return {
    type: "text",
    text: `${RETIRED_IMAGE_PREFIX}用户发送的 ${mime}，约 ${kb}KB${hint}；较早的用户图片已移出上下文]`,
  };
}
