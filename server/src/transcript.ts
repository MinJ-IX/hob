// 任务过程（transcript）：从任务的会话推导步骤列表，实时事件和存下来的会话共用一套拼装。
import { DESKTOP, HOB_SIDE, parseComputerPlace } from "../../shared/computers.ts";
import { isAbsolute, posix } from "node:path";
import type { SessionLog } from "./session-log.ts";
import { t } from "../../shared/i18n.ts";
import { memoryRegistry, type MemoryRegistry } from "./memory/registry.ts";
import { commandSummary } from "../../shared/command.ts";
import { redactDeep, redactWebhookSecrets } from "../../shared/redact.ts";
import { stripNoReply } from "../../shared/no-reply.ts";
import type { JobStep, TurnTranscript } from "../../shared/types.ts";
import { showPath } from "./text.ts";
import { desktopActionLabel, desktopScreenshotLabel, desktopWindowLabel } from "./desktop-windows.ts";

/** 沉淀技能那一轮发给任务的话的开头：任务详情里这句显示成「沉淀技能」。 */
export const SEDIMENT_PROMPT_HEAD = "回顾刚才的过程，看看有没有能复用的做法。这类事以后还会再做的，把做法写成技能";

/** 旧版用过的开头：已经存下来的任务记录里还是这些，任务详情照样显示成「沉淀技能」。 */
const LEGACY_SEDIMENT_HEADS = [
  "这件事以后还会再做。回顾刚才的过程，把能复用的做法写成技能",
  "这件事以后还会再做。回顾刚才的过程，把能复用的做法沉淀成技能",
];

function isSedimentPrompt(text: string): boolean {
  return text.startsWith(SEDIMENT_PROMPT_HEAD) || LEGACY_SEDIMENT_HEADS.some((head) => text.startsWith(head));
}

/** transcript 里单步输出最多这么多字，超出的整段落盘，页面按路径去拉。 */
export const STEP_OUTPUT_LIMIT = 20 * 1024;
/** 实时事件里的单步输出最多这么多字（全文落盘，给路径）。 */
export const STEP_EVENT_LIMIT = 4 * 1024;
/** diff 只给看得清的一段，超长的改动不整段塞进接口。 */
const EDIT_TEXT_LIMIT = 4_000;

export const JOB_REMINDER_LEAD = "已经运行 ";

/** 送进任务会话的超时提醒：过程里记成 Hob 的提醒，不算用户或助手说的话。args 里的分钟数给界面写自己的那句。 */
export function reminderStep(id: string, at: string, text: string): JobStep {
  const safe = redactWebhookSecrets(text);
  const match = /^已经运行 (\d+) 分钟，超过.*?预计的 (\d+) 分钟/.exec(safe);
  return { id, kind: "text", at, from: "hob", text: safe, ...(match ? { args: { minutes: Number(match[1]), expect: Number(match[2]) } } : {}) };
}
const AUTO_FOLLOW_UP = "这一轮结束了，还没有交结果。";

function oneLine(value: string, max = 120): string {
  const line = value.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function tick(text: string): string {
  return `\`${oneLine(text, 90)}\``;
}

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function clipEdit(edits: unknown): { oldText: string; newText: string }[] {
  if (!Array.isArray(edits)) return [];
  return edits.map((edit) => ({
    oldText: clip(String((edit as { oldText?: unknown })?.oldText ?? ""), EDIT_TEXT_LIMIT),
    newText: clip(String((edit as { newText?: unknown })?.newText ?? ""), EDIT_TEXT_LIMIT),
  }));
}

/** 只留详情页要看的那几个参数（write 的正文不整段传，只给长度）。 */
export function toolArgs(name: string, raw: Record<string, unknown>, cwd = "", resolvePath?: (path: string) => string): Record<string, unknown> {
  const given = String(raw.path ?? "");
  // 迁移前写进会话的绝对路径先按 moves.json 换成新位置再和 cwd 比：老步骤照样显示成短文件名
  const path = showPath(isAbsolute(given) && resolvePath ? resolvePath(given) : given, cwd);
  switch (name) {
    case "bash":
      return { command: String(raw.command ?? "") };
    case "browser":
      return raw.code ? { code: String(raw.code) } : { command: String(raw.command ?? "") };
    case "desktop_exec":
      return {
        command: String(raw.command ?? ""),
        ...(raw.cwd !== undefined ? { cwd: String(raw.cwd) } : {}),
        ...(raw.timeout !== undefined ? { timeout: raw.timeout } : {}),
      };
    case "desktop_app": {
      const envObj = raw.env && typeof raw.env === "object" && !Array.isArray(raw.env)
        ? Object.keys(raw.env as Record<string, unknown>)
        : undefined;
      return {
        ...(raw.action !== undefined ? { action: String(raw.action) } : {}),
        ...(raw.id !== undefined ? { id: String(raw.id) } : {}),
        ...(raw.name !== undefined ? { name: String(raw.name) } : {}),
        ...(raw.command !== undefined ? { command: String(raw.command) } : {}),
        ...(raw.cwd !== undefined ? { cwd: String(raw.cwd) } : {}),
        ...(raw.screen_id !== undefined ? { screen_id: String(raw.screen_id) } : {}),
        ...(raw.autostart !== undefined ? { autostart: raw.autostart } : {}),
        ...(raw.restart !== undefined ? { restart: raw.restart } : {}),
        ...(raw.lines !== undefined ? { lines: raw.lines } : {}),
        ...(envObj && envObj.length ? { envKeys: envObj } : {}),
      };
    }
    case "read":
      return {
        path,
        ...(raw.offset !== undefined ? { offset: raw.offset } : {}),
        ...(raw.limit !== undefined ? { limit: raw.limit } : {}),
      };
    case "edit":
      return { path, edits: clipEdit(raw.edits) };
    case "write":
      return { path, contentLength: String(raw.content ?? "").length };
    case "grep":
      return {
        pattern: String(raw.pattern ?? ""),
        ...(path ? { path } : {}),
        ...(raw.glob ? { glob: String(raw.glob) } : {}),
      };
    case "find":
      return { pattern: String(raw.pattern ?? ""), ...(path ? { path } : {}) };
    case "ls":
      return { path: path || "." };
    default:
      return raw;
  }
}

export function shellWords(command: string): string[] {
  const words: string[] = [];
  let word = "";
  let quote = "";
  let escaped = false;
  for (const char of command) {
    if (escaped) { word += char; escaped = false; continue; }
    if (char === "\\" && quote !== "'") { escaped = true; continue; }
    if (quote) {
      if (char === quote) quote = "";
      else word += char;
      continue;
    }
    if (char === "'" || char === '"') { quote = char; continue; }
    if (/\s/.test(char)) {
      if (word) { words.push(word); word = ""; }
    } else word += char;
  }
  if (word) words.push(word);
  return words;
}

/**
 * 按 bash 的引号规则把命令拆成一条条、一个个词：引号外的换行、;、&& 分条，引号里可以换行。
 * 这里不是 shell：引号外的管道、重定向、命令替换记在 shell 里（也当分隔），由调用的人决定怎么办。
 */
export function splitCommands(command: string): { commands: string[][]; shell?: string } {
  const commands: string[][] = [];
  let words: string[] = [], word = "", quote = "", started = false, shell: string | undefined;
  const endWord = () => { if (started) words.push(word); word = ""; started = false; };
  const endCommand = () => { endWord(); if (words.length) commands.push(words); words = []; };
  for (let at = 0; at < command.length; at++) {
    const char = command[at]!, next = command[at + 1];
    if (char === "\\" && quote !== "'") {
      // 双引号里只有这几个前面的 \ 是转义，别的原样留着（正则里常见）
      if (next === "\n") at++;
      else if (next !== undefined && (!quote || '"\\$`'.includes(next))) { word += next; started = true; at++; }
      else { word += char; started = true; }
    } else if (quote) {
      if (char === quote) quote = "";
      else word += char;
    } else if (char === "'" || char === '"') { quote = char; started = true; }
    else if (char === "\n" || char === ";") endCommand();
    else if (char === "&" && next === "&") { endCommand(); at++; }
    else if ("|<>`".includes(char) || (char === "$" && next === "(")) {
      shell ??= char === "$" ? "$(" : char;
      endCommand();
      if (char === "$") at++;
    } else if (/\s/.test(char)) endWord();
    else { word += char; started = true; }
  }
  if (quote) shell ??= `没有配对的 ${quote}`;
  endCommand();
  return { commands, ...(shell ? { shell } : {}) };
}

/** browser 工具收到的命令，习惯写上的 playwright-cli、npx playwright-cli 去掉。 */
export function browserCommands(command: string): { commands: string[][]; shell?: string } {
  const split = splitCommands(command);
  const commands = split.commands.map((words) => {
    const start = words[0] === "npx" ? 1 : 0;
    return /(?:^|\/)playwright-cli$/.test(words[start] ?? "") ? words.slice(start + 1) : words;
  }).filter((words) => words.length);
  return { ...split, commands };
}

/** browser 工具一步的名字：几条命令时挑打开网页的那条，没有就第一条。 */
export function browserToolLabel(args: Record<string, unknown>): string {
  if (typeof args.code === "string" && args.code.trim()) return t("浏览器 · 运行脚本");
  const { commands } = browserCommands(typeof args.command === "string" ? args.command : "");
  const main = commands.find((words) => words.includes("open") || words.includes("goto")) ?? commands[0];
  return (main && commandLabel(["playwright-cli", ...main])) || t("浏览器");
}

/** Recognize the CLI command without guessing at unrelated shell commands. */
export function browserCommandLabel(command: string): string | undefined {
  return commandLabel(shellWords(commandSummary(command)));
}

function commandLabel(words: string[]): string | undefined {
  if (!words.length || !/(?:^|\/)playwright-cli$/.test(words[0])) return undefined;
  let index = 1;
  while (index < words.length) {
    const word = words[index];
    if (word === "-s" || word === "--session") { index += 2; continue; }
    if (/^-s=/.test(word) || /^--session=/.test(word) || word === "--raw" || word === "--json") { index += 1; continue; }
    break;
  }
  const action = words[index];
  if (!action || action.startsWith("-")) return undefined;
  if (action === "open" || action === "goto") {
    const target = words.slice(index + 1).find((word) => !word.startsWith("-")) ?? "";
    let host = target;
    try { host = new URL(target).hostname || target; } catch { /* 保留命令里的地址 */ }
    return t("浏览器 · 打开 {target}", { target: host });
  }
  const fixed: Record<string, string> = {
    snapshot: "浏览器 · 读取页面",
    click: "浏览器 · 点击",
    type: "浏览器 · 输入",
    fill: "浏览器 · 输入",
    press: "浏览器 · 按键",
    "go-back": "浏览器 · 返回",
    screenshot: "浏览器 · 截图",
    "run-code": "浏览器 · 运行脚本",
  };
  const label = fixed[action];
  return label ? t(label) : t("浏览器 · {action}", { action });
}

/** MCP 工具（mcp__<服务>__<工具）显示成「服务名 · 工具名」，不露原始名。 */
export function mcpToolDisplay(name: string, mcpServers: Record<string, string> | undefined): string | undefined {
  if (!name.startsWith("mcp__")) {
    if (mcpServers?.[name]) return mcpServers[name];
    const prefix = Object.keys(mcpServers ?? {}).filter(key => key.startsWith("plugin:") && name.startsWith(key.slice(7))).sort((a, b) => b.length - a.length)[0];
    return prefix ? `${mcpServers![prefix]} · ${name.slice(prefix.length - 7)}` : undefined;
  }
  const rest = name.slice("mcp__".length);
  const split = rest.indexOf("__");
  if (split <= 0) return undefined;
  const server = mcpServers?.[rest.slice(0, split)] ?? rest.slice(0, split);
  const tool = rest.slice(split + 2) || "?";
  return `${server} · ${tool}`;
}

function desktopFileTargetName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim().replace(/[/\\]+$/, "");
  if (!trimmed) return "";
  const leaf = trimmed.split(/[/\\]/).filter(Boolean).pop() ?? "";
  return oneLine(leaf, 60);
}

/** 识别 desktop_files 工具的活动标签（供任务过程与对话正在做共用）。 */
export function desktopFilesLabel(args: Record<string, unknown>): string {
  const action = typeof args.action === "string" ? args.action.trim() : "";
  switch (action) {
    case "list":
      return t("桌面 · 列出文件");
    case "push": {
      const name = desktopFileTargetName(args.local_path) || desktopFileTargetName(args.remote_path);
      return name ? t("桌面 · 上传 {name}", { name }) : t("桌面 · 上传文件");
    }
    case "pull": {
      const name = desktopFileTargetName(args.remote_path) || desktopFileTargetName(args.local_path);
      return name ? t("桌面 · 拉取 {name}", { name }) : t("桌面 · 拉取文件");
    }
    case "delete":
      return t("桌面 · 删除文件");
    default:
      return t("桌面 · 文件操作");
  }
}

/** 识别 desktop_screen 工具的活动标签（供任务过程与对话正在做共用）。 */
export function desktopScreenLabel(args: Record<string, unknown>): string {
  const action = typeof args.action === "string" ? args.action.trim() : "";
  switch (action) {
    case "list":
      return t("桌面 · 查看屏幕");
    case "create": {
      const name = typeof args.name === "string" ? oneLine(args.name, 40) : "";
      if (name) return t("桌面 · 创建屏幕 {name}", { name });
      return args.kind === "named" ? t("桌面 · 创建长期屏幕") : t("桌面 · 创建临时屏幕");
    }
    case "use":
      return args.screen_id === "primary" ? t("桌面 · 切回主屏") : t("桌面 · 切换屏幕");
    case "update":
      return t("桌面 · 更新屏幕");
    case "promote":
      return t("桌面 · 转为长期屏幕");
    case "close":
      return t("桌面 · 关闭屏幕");
    default:
      return t("桌面 · 屏幕管理");
  }
}

/** 复制文件的一行说明；to 没写在哪边时（默认位置要看会话）照写那个目录。 */
export function copyFilesLabel(args: Record<string, unknown>): string {
  const from = String(args.from ?? ""), to = String(args.to ?? "");
  const name = oneLine(posix.basename(parseComputerPlace(from)?.path ?? from.replaceAll("\\", "/")), 60);
  const id = parseComputerPlace(to)?.computer;
  const place = id === HOB_SIDE ? "Hob" : id === DESKTOP ? t("云桌面") : id ?? to;
  return name && place ? t("复制 {name} 到 {place}", { name: tick(name), place }) : t("复制文件");
}

/** 一行中文：「运行 `npm test`」「修改 server/src/jobs.ts」「读取 README.md」。 */
export function toolTitle(
  name: string,
  args: Record<string, unknown>,
  mcpServers?: Record<string, string>,
  memory: MemoryRegistry = memoryRegistry,
): string {
  const path = String(args.path ?? "");
  switch (name) {
    case "bash": return browserCommandLabel(String(args.command ?? "")) ?? `${t("运行")} ${tick(commandSummary(String(args.command ?? "")))}`;
    case "browser": return browserToolLabel(args);
    case "read": return `${t("读取")} ${path}${readRange(args)}`;
    case "read_tool_output": return t("查看工具完整输出");
    case "edit": return `${t("修改")} ${path}`;
    case "write": return `${t("写入")} ${path}`;
    case "grep": return `${t("搜索")} ${tick(String(args.pattern ?? ""))}`;
    case "find": return `${t("查找")} ${tick(String(args.pattern ?? ""))}`;
    case "ls": return `${t("列出")} ${path}`;
    case "report": return t("提交结果");
    case "save_skill": return `${t("保存技能：{title}", { title: oneLine(String(args.title ?? ""), 60) })}`;
    case "ask_user": return `${t("询问用户：{title}", { title: oneLine(String(args.title ?? ""), 60) })}`;
    case "copy_files": return copyFilesLabel(args);
    case "submit_app_release": return t("提交应用发布确认");
    case "overview": return t("查看最近 {hours} 小时的记录", { hours: Number(args.sinceHours ?? 24) });
    case "generate_image": return t("生成图片：{prompt}", { prompt: oneLine(String(args.prompt ?? ""), 60) });
    case "web_search": return t("联网搜索：{query}", { query: oneLine(String(args.query ?? ""), 60) });
    case "find_knowledge": return args.query ? t("查找资料：{query}", { query: oneLine(String(args.query), 60) }) : t("查找资料");
    case "search_knowledge": return args.query ? t("搜索知识库：{query}", { query: oneLine(String(args.query), 60) }) : t("搜索知识库");
    case "web_fetch": return t("读取网页：{url}", { url: oneLine(String(args.url ?? ""), 60) });
    case "browser_open": {
      let target = oneLine(String(args.url ?? ""), 60);
      try { target = new URL(target).hostname; } catch { /* 无效地址保留原样 */ }
      return t("浏览器 · 打开 {target}", { target });
    }
    case "browser_snapshot": return t("浏览器 · 读取页面");
    case "browser_click": return t("浏览器 · 点击");
    case "browser_type": return t("浏览器 · 输入");
    case "browser_press": return t("浏览器 · 按键");
    case "browser_back": return t("浏览器 · 返回");
    case "browser_screenshot": return t("浏览器 · 截图");
    case "desktop_screenshot": return desktopScreenshotLabel(args);
    case "desktop_exec": return `${t("桌面 · 运行")} ${tick(commandSummary(String(args.command ?? "")))}`;
    case "desktop_action": return desktopActionLabel(args);
    case "desktop_window": return desktopWindowLabel(args);
    case "desktop_app": {
      const action = typeof args.action === "string" ? args.action : "";
      const target = oneLine(String(args.name ?? args.id ?? ""), 60);
      const label = action === "start" ? t("启动桌面应用")
        : action === "stop" ? t("停止桌面应用")
        : action === "restart" ? t("重启桌面应用")
        : action === "remove" ? t("移除桌面应用")
        : action === "logs" ? t("查看桌面应用日志")
        : t("查看桌面应用");
      return target ? t("{label}：{text}", { label, text: target }) : label;
    }
    case "desktop_files": return desktopFilesLabel(args);
    case "desktop_screen": return desktopScreenLabel(args);
    case "tool_search": return t("搜索可用工具：{query}", { query: oneLine(String(args.query ?? ""), 60) });
    case "list_mcp_resources": return t("列出 MCP 资源");
    case "list_mcp_resource_templates": return t("列出 MCP 资源模板");
    case "read_mcp_resource": return t("读取 MCP 资源：{uri}", { uri: oneLine(String(args.uri ?? ""), 90) });
    default: {
      const mcp = mcpToolDisplay(name, mcpServers);
      if (mcp) return `${t("调用")} ${mcp}`;
      const mem = memory.classifyTool(name);
      if (!mem) return name;
      const label = mem.transcriptLabel();
      const target = String(args.uri ?? args.query ?? args.id ?? args.title ?? "");
      return target ? `${label} ${tick(target)}` : label;
    }
  }
}

function readRange(args: Record<string, unknown>): string {
  const offset = typeof args.offset === "number" ? args.offset : undefined;
  const limit = typeof args.limit === "number" ? args.limit : undefined;
  if (offset !== undefined && limit !== undefined) return ` · ${t("{from}–{to} 行", { from: offset, to: offset + limit - 1 })}`;
  if (offset !== undefined) return ` · ${t("第 {offset} 行起", { offset })}`;
  if (limit !== undefined) return ` · ${t("前 {limit} 行", { limit })}`;
  return "";
}

export function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type: "text"; text: string } => Boolean(block) && block.type === "text")
    .map((block) => block.text)
    .join("");
}

export interface ToolStepInput {
  id: string;
  name: string;
  args: Record<string, unknown>;
  at?: string;
  cwd?: string;
  running?: boolean;
  /** MCP 工具的显示名映射（转义后的服务名 → 配置里的原名） */
  mcpServers?: Record<string, string>;
  /** 会话里的老绝对路径换到新位置（迁移后显示老步骤用） */
  resolvePath?: (path: string) => string;
  /** 运行时记忆注册表（缺省回退全局 memoryRegistry） */
  memory?: MemoryRegistry;
}

/** 一次工具调用 → 一个步骤（还没有结果）。实时事件和落盘推导都用它，页面按 id 合并。 */
export function toolStep(input: ToolStepInput): JobStep {
  // 在用户电脑上的目录写成「电脑 id:/路径」，和工具里的路径比要去掉前面那截
  const args = redactDeep(toolArgs(input.name, input.args, parseComputerPlace(input.cwd ?? "")?.path ?? input.cwd ?? "", input.resolvePath));
  // 还没有结果时先按参数里点名的标（路径前缀优先，和执行时一样）；结果回来以 details 里的为准
  const named = parseComputerPlace(String(input.args.path ?? ""))?.computer ?? input.args.computer;
  const computer = typeof named === "string" && named && named !== HOB_SIDE ? { id: named, name: named } : undefined;
  const mcp = mcpToolDisplay(input.name, input.mcpServers);
  const memory = input.memory ?? memoryRegistry;
  const isMemory = !mcp && Boolean(memory.classifyTool(input.name));
  return {
    id: input.id,
    kind: "tool",
    at: input.at ?? new Date().toISOString(),
    name: mcp ?? input.name,
    ...(isMemory ? { toolCategory: "memory" as const } : {}),
    title: redactWebhookSecrets(toolTitle(input.name, args, input.mcpServers, memory)),
    args,
    ...(computer ? { computer } : {}),
    ...(input.running ? { running: true } : {}),
  };
}

/**
 * 把工具结果的全文装进步骤：超过 limit 就截断并落盘，给出「完整输出在 …」的路径。
 * 没有 save 就只截断。
 */
export function withOutput(
  step: JobStep,
  rawFull: string,
  options: { limit: number; isError?: boolean; durationMs?: number; details?: unknown; save?: (stepId: string, text: string) => string },
): JobStep {
  const full = redactWebhookSecrets(rawFull);
  const next: JobStep = { ...step, ...(options.isError ? { isError: true } : {}), ...(options.durationMs ? { durationMs: options.durationMs } : {}) };
  delete next.running;
  const { id, name } = (options.details as { computer?: Partial<NonNullable<JobStep["computer"]>> } | undefined)?.computer ?? {};
  if (typeof id === "string" && typeof name === "string") next.computer = { id, name: id === DESKTOP ? t("云桌面") : name };
  if (!full) return next;
  if (full.length <= options.limit) return { ...next, output: full };
  const path = options.save?.(step.id, full);
  const note = `\n\n[${t("输出共 {total} 字，此处截取至 {limit} 字。{full}", { total: full.length, limit: options.limit, full: path ? t("完整输出在 {path}", { path }) : "" })}]`;
  return { ...next, output: full.slice(0, options.limit) + note, ...(path ? { outputPath: path } : {}) };
}

/** 一次回复从开始写到写完的毫秒数；拿不到或不合理（落盘早于开始）就不给。 */
export function replyMs(startedAt: unknown, writtenAt: unknown): number | undefined {
  const start = typeof startedAt === "number" ? startedAt : Date.parse(String(startedAt ?? ""));
  const end = typeof writtenAt === "number" ? writtenAt : Date.parse(String(writtenAt ?? ""));
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;
  return end - start;
}

function stamp(value: unknown, fallback: unknown): string {
  const ms = typeof value === "number" ? value : Date.parse(String(value ?? ""));
  const at = Number.isFinite(ms) ? ms : Date.parse(String(fallback ?? ""));
  return new Date(Number.isFinite(at) ? at : Date.now()).toISOString();
}

export interface DeriveOptions {
  /** 只要这个时间（写进会话的时间）以后的条目 */
  since?: string;
  cwd?: string;
  limit?: number;
  /** 输出过长时落盘，返回路径 */
  save?: (stepId: string, text: string) => string;
  /** MCP 工具的显示名映射（转义后的服务名 → 配置里的原名） */
  mcpServers?: Record<string, string>;
  /** 会话里的老绝对路径换到新位置（迁移后显示老步骤用） */
  resolvePath?: (path: string) => string;
  /** 运行时记忆注册表（缺省回退全局 memoryRegistry） */
  memory?: MemoryRegistry;
}

export interface TurnDeriveOptions extends DeriveOptions {
  assistantId: string;
  groupId?: string;
  topicId?: string;
  /** 这一轮助手消息的 item id（如 "a-12"），或 "current" 表示正在跑/最近一轮 */
  itemId: string;
  /** 群聊场景下对外返回的条目 id（如 "g-12"）；缺省时返回会话内的 "a-N" */
  displayItemId?: string;
  /** 旧群消息没有 sessionItemId 时的兜底定位条件（正文与时间） */
  match?: { text?: string; at?: string };
  running?: boolean;
  runningStartedAt?: string;
  runningLastStepAt?: string;
  runningThinking?: string;
  /** 这段会话当前用掉的上下文窗口比例（0–100 整数）；拿不到时不常 */
  contextPercent?: number;
  /** 会话现在的模型（"provider/id"）：正在跑的一轮还没有助手消息时用它 */
  runningModel?: string;
  /** itemId 为 "current" 时：面板正在看的那一轮的开始时间。给这个时间以后开始的第一轮（答完了也停在它上面），不跟到再后来的一轮 */
  since?: string;
}

/** 从一组会话条目推导过程步骤：说明文字、思考摘要、工具调用（含结果）。 */
export function deriveStepsFromEntries(entries: readonly any[], options: DeriveOptions = {}): JobStep[] {
  const limit = options.limit ?? STEP_OUTPUT_LIMIT;
  const steps: JobStep[] = [];
  const toolIndex = new Map<string, number>();
  let seenUser = false;

  for (const entry of entries) {
    if (entry?.type !== "message" || !entry.message) continue;
    // 抄过来的那段（沉淀会话开头是任务会话）不算，只记下任务说明已经出现过
    if (options.since && String(entry.timestamp ?? "") < options.since) {
      if (entry.message.role === "user") seenUser = true;
      continue;
    }
    const message = entry.message;
    const at = stamp(message.timestamp, entry.timestamp);

    if (message.role === "assistant") {
      const blocks: any[] = Array.isArray(message.content) ? message.content : [];
      // 回复中途出错或被停下时，引擎不执行里面的工具调用，也不会有结果：照实标成没执行，不留成一直在跑
      const dropped = message.stopReason === "error" || message.stopReason === "aborted";
      // 模型写这次回复用的时间：消息时间是开始写的时候，条目落盘是写完的时候。记在这次回复的第一个工具调用上，没有就记在第一段话上
      const modelMs = replyMs(message.timestamp, entry.timestamp);
      const carrier = blocks.findIndex((block) => block?.type === "toolCall") >= 0 ? "toolCall" : "text";
      let carried = false;
      const carry = (step: JobStep, type: string): JobStep => {
        if (carried || type !== carrier || modelMs === undefined) return step;
        carried = true;
        return { ...step, modelMs };
      };
      blocks.forEach((block, index) => {
        if (block?.type === "thinking") {
          const text = redactWebhookSecrets(String(block.thinking ?? "").trim());
          if (!text || block.redacted) return;
          steps.push({ id: `k${message.timestamp}-${index}`, kind: "thinking", at, text });
          return;
        }
        if (block?.type === "text") {
          const text = redactWebhookSecrets(String(block.text ?? "").trim());
          if (!text) return;
          steps.push(carry({ id: `t${message.timestamp}-${index}`, kind: "text", at, from: "assistant", text }, "text"));
          return;
        }
        if (block?.type === "toolCall") {
          const step = toolStep({
            id: String(block.id ?? `x${message.timestamp}-${index}`),
            name: String(block.name ?? ""),
            args: block.arguments ?? {},
            at,
            cwd: options.cwd ?? "",
            mcpServers: options.mcpServers,
            resolvePath: options.resolvePath,
            ...(options.memory ? { memory: options.memory } : {}),
            running: !dropped,
          });
          toolIndex.set(step.id, steps.length);
          steps.push(carry(dropped ? { ...step, isError: true, output: t("没有执行：模型这次回复中途出错或被停下了") } : step, "toolCall"));
        }
      });
      continue;
    }

    if (message.role === "toolResult") {
      const index = toolIndex.get(String(message.toolCallId ?? ""));
      if (index === undefined) continue;
      steps[index] = withOutput(steps[index], textOfContent(message.content), {
        limit,
        isError: Boolean(message.isError),
        details: message.details,
        durationMs: typeof message.durationMs === "number" ? message.durationMs : undefined,
        ...(options.save ? { save: options.save } : {}),
      });
      continue;
    }

    if (message.role === "user") {
      const text = textOfContent(message.content).trim();
      if (!text || text.startsWith(AUTO_FOLLOW_UP) || text.startsWith("你还没有调用 report")) continue;
      if (text.startsWith(JOB_REMINDER_LEAD)) {
        steps.push(reminderStep(`r${message.timestamp ?? at}`, at, text));
        continue;
      }
      if (!seenUser) {
        seenUser = true; // 第一句是任务说明，详情头部已经有
        continue;
      }
      steps.push({ id: `u${message.timestamp ?? at}`, kind: "text", at, from: "user", text: isSedimentPrompt(text) ? "沉淀技能" : redactWebhookSecrets(text) });
    }
  }
  return steps;
}

/** 从任务会话推导整个过程：说明文字、思考摘要、工具调用（含结果）。 */
export function deriveSteps(log: SessionLog, options: DeriveOptions = {}): JobStep[] {
  return deriveStepsFromEntries(log.lines<any>(), options);
}

/** 会话的上下文用量归一成 0–100 整数；拿不到（会话没开、模型没报窗口、刚压缩完用量未知）返回 undefined。 */
export function contextPercentOf(usage: { percent?: number | null } | undefined | null): number | undefined {
  const percent = usage?.percent;
  if (typeof percent !== "number" || !Number.isFinite(percent)) return undefined;
  return Math.max(0, Math.min(100, Math.round(percent)));
}

/**
 * 从主会话（或话题、群成员会话）的条目里按「一轮」切出步骤，复用 deriveStepsFromEntries。
 * 一轮 = 从触发消息（用户消息或 hob.event）开始，到下一条触发消息之前结束。
 */
export function deriveTurnTranscript(entries: readonly any[], options: TurnDeriveOptions): TurnTranscript | null {
  type TurnSlice = { triggerAt?: string; entries: any[]; assistantIds: string[]; assistantTexts: string[]; lastEntryAt?: string };
  const turns: TurnSlice[] = [];
  let current: TurnSlice | null = null;
  let assistantIndex = 0;

  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const isUserTrigger = entry.type === "message" && entry.message?.role === "user";
    const isEventTrigger = entry.type === "custom_message" && entry.customType === "hob.event";
    if (isUserTrigger || isEventTrigger) {
      const at = stamp(entry.message?.timestamp, entry.timestamp);
      current = { triggerAt: at, entries: [entry], assistantIds: [], assistantTexts: [], lastEntryAt: at };
      turns.push(current);
      continue;
    }
    if (entry.type === "message" && entry.message?.role === "assistant") {
      assistantIndex += 1;
      const at = stamp(entry.message.timestamp, entry.timestamp);
      if (!current) {
        current = { triggerAt: at, entries: [], assistantIds: [], assistantTexts: [], lastEntryAt: at };
        turns.push(current);
      }
      current.entries.push(entry);
      current.assistantIds.push(`a-${assistantIndex}`);
      const visible = stripNoReply(redactWebhookSecrets(textOfContent(entry.message.content).trim())).trim();
      if (visible) current.assistantTexts.push(visible);
      current.lastEntryAt = at;
      continue;
    }
    if (entry.type === "message" && entry.message?.role === "toolResult") {
      if (current) {
        current.entries.push(entry);
        current.lastEntryAt = stamp(entry.message.timestamp, entry.timestamp);
      }
    }
  }

  let target: TurnSlice | undefined;
  const isCurrentQuery = options.itemId === "current";
  // 正在跑时开始时间可能早于触发消息（见下面 startedAt），所以按「这以后开始的第一轮」找
  const since = options.since;
  const watched = isCurrentQuery && since ? turns.find((turn) => turn.triggerAt && turn.triggerAt >= since) : undefined;
  if (watched) {
    target = watched;
  } else if (isCurrentQuery) {
    const last = turns.at(-1);
    const runningStartMs = options.runningStartedAt ? Date.parse(options.runningStartedAt) : NaN;
    const lastEntryMs = last?.lastEntryAt ? Date.parse(last.lastEntryAt) : NaN;
    const waitingForNewTurn =
      Boolean(options.running) &&
      (!last || (last.assistantIds.length > 0 && Number.isFinite(runningStartMs) && Number.isFinite(lastEntryMs) && runningStartMs - lastEntryMs > 2000));
    if (waitingForNewTurn) {
      const startedAt = options.runningStartedAt ?? new Date().toISOString();
      target = { triggerAt: startedAt, entries: [], assistantIds: [], assistantTexts: [], lastEntryAt: startedAt };
    } else {
      target = last;
    }
  } else {
    target = turns.find((turn) => turn.assistantIds.includes(options.itemId));
    if (!target && options.match) {
      const needle = options.match.text?.trim();
      const targetMs = options.match.at ? Date.parse(options.match.at) : NaN;
      const closest = (list: TurnSlice[], maxDiffMs = Number.POSITIVE_INFINITY): TurnSlice | undefined => {
        if (!list.length) return undefined;
        if (!Number.isFinite(targetMs)) return list.at(-1);
        let best: TurnSlice | undefined;
        let bestDiff = Number.POSITIVE_INFINITY;
        for (const turn of list) {
          const ms = turn.lastEntryAt ? Date.parse(turn.lastEntryAt) : NaN;
          if (!Number.isFinite(ms)) continue;
          const diff = Math.abs(ms - targetMs);
          if (diff <= maxDiffMs && diff < bestDiff) {
            best = turn;
            bestDiff = diff;
          }
        }
        return best;
      };
      if (needle) {
        const byText = turns.filter((turn) => turn.assistantTexts.includes(needle));
        target = closest(byText);
      }
      if (!target && Number.isFinite(targetMs)) {
        target = closest(turns.filter((turn) => turn.assistantIds.length > 0), 60_000);
      }
    }
  }

  if (!target) return null;

  // 正在跑的是最后一轮；「还没写下条目」的占位那一轮不在 turns 里，也算正在跑
  const isRunning = Boolean(options.running) && (target === turns.at(-1) || !turns.includes(target));
  const steps = deriveStepsFromEntries(target.entries, options);

  if (!isRunning) {
    for (let i = 0; i < steps.length; i += 1) {
      if (steps[i]!.running) {
        const { running: _drop, ...rest } = steps[i]!;
        steps[i] = rest;
      }
    }
  } else if (options.runningThinking?.trim()) {
    const safeThinking = redactWebhookSecrets(options.runningThinking.trim());
    const lastStep = steps.at(-1);
    if (!(lastStep?.kind === "thinking" && lastStep.text === safeThinking)) {
      steps.push({
        id: "live-thinking",
        kind: "thinking",
        at: options.runningLastStepAt ?? new Date().toISOString(),
        text: safeThinking,
      });
    }
  }

  const toolCount = steps.filter((step) => step.kind === "tool").length;
  // 这一轮用的模型：最后一条助手消息记着它是哪个模型回的；正在跑、还没回出消息时用会话现在的模型
  const lastReply = target.entries.findLast((entry) => entry.type === "message" && entry.message?.role === "assistant")?.message;
  const model = lastReply?.provider && lastReply?.model ? `${lastReply.provider}/${lastReply.model}` : isRunning ? options.runningModel : undefined;
  // 正在跑的这一轮从 Hob 收到消息、开始准备（查记忆、知识库）时算起，比写下触发消息早一点；和状态行用同一个开始时间
  const triggerAt = target.triggerAt ?? steps[0]?.at;
  const runningFrom = isRunning ? options.runningStartedAt : undefined;
  const startedAt = (runningFrom && (!triggerAt || runningFrom < triggerAt) ? runningFrom : triggerAt) ?? new Date().toISOString();
  const endedAt = isRunning ? undefined : (target.lastEntryAt ?? steps.at(-1)?.at ?? startedAt);
  const durationMs = !isRunning && endedAt ? Math.max(0, Date.parse(endedAt) - Date.parse(startedAt)) : undefined;
  const stepLastAt = steps.at(-1)?.at;
  const lastStepAt = isRunning
    ? [stepLastAt, options.runningLastStepAt, startedAt]
      .filter((v): v is string => Boolean(v))
      .sort()
      .at(-1)
    : (stepLastAt ?? endedAt ?? startedAt);
  const resolvedItemId = isRunning
    ? undefined
    : (options.displayItemId ?? target.assistantIds.at(-1) ?? (isCurrentQuery ? undefined : options.itemId));

  return {
    assistantId: options.assistantId,
    ...(options.groupId ? { groupId: options.groupId } : {}),
    ...(options.topicId ? { topicId: options.topicId } : {}),
    ...(resolvedItemId ? { itemId: resolvedItemId } : {}),
    running: isRunning,
    startedAt,
    ...(endedAt ? { endedAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    toolCount,
    ...(lastStepAt ? { lastStepAt } : {}),
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.contextPercent !== undefined ? { contextPercent: options.contextPercent } : {}),
    ...(model ? { model } : {}),
    steps,
  };
}
