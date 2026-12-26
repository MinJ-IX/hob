import { t } from "../../shared/i18n.ts";
import { commandSummary } from "../../shared/command.ts";
import { redactWebhookSecrets } from "../../shared/redact.ts";
import { basename } from "node:path";
import { memoryRegistry, type MemoryRegistry } from "./memory/registry.ts";
import { browserCommandLabel, browserToolLabel, copyFilesLabel, desktopFilesLabel, desktopScreenLabel, mcpToolDisplay, shellWords } from "./transcript.ts";
import { desktopActionLabel, desktopScreenshotLabel, desktopWindowLabel } from "./desktop-windows.ts";

/** 识别常见命令的用途；认不出来时返回 undefined，交回原命令展示。 */
function bashCommandLabel(command: string, withValue: (label: string, text: string) => string): string | undefined {
  const firstLine = commandSummary(command).replace(/\\\r?\n/g, " ").split(/\r?\n/, 1)[0]?.trim();
  if (!firstLine) return undefined;
  const raw = shellWords(firstLine);
  const end = raw.findIndex((w) => w === "&&" || w === "||" || w === "|" || w === ";");
  const segment = end >= 0 ? raw.slice(0, end) : raw;
  const start = segment.findIndex((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
  if (start < 0) return undefined;
  const words = segment.slice(start);
  const [cmd, a, b, c] = words;
  const bin = basename(cmd);

  if (bin === "git") {
    let i = 1;
    while (i < words.length && words[i].startsWith("-")) i += words[i] === "-C" || words[i] === "-c" ? 2 : 1;
    const sub = words[i]?.replace(/;+$/, "");
    return sub && /^[a-z][a-z0-9-]*$/i.test(sub) ? `Git · ${sub}` : undefined;
  }
  if (
    bin === "pytest" || bin === "vitest"
    || ((bin === "npm" || bin === "pnpm") && (a === "test" || (a === "run" && !!b?.startsWith("test"))))
    || ((bin === "pnpm" || bin === "npx") && a === "vitest")
    || ((bin === "python" || bin === "python3") && a === "-m" && b === "pytest")
    || ((bin === "go" || bin === "cargo") && a === "test")
  ) return t("跑测试");
  if (
    (bin === "npm" && (a === "install" || a === "i" || a === "ci"))
    || (bin === "pnpm" && (a === "install" || a === "i"))
    || ((bin === "pip" || bin === "pip3") && a === "install")
    || ((bin === "python" || bin === "python3") && a === "-m" && b === "pip" && c === "install")
  ) return t("安装依赖");
  if (bin === "python" || bin === "python3" || bin === "node" || bin === "bash" || bin === "sh") {
    const file = words.slice(1).find((w) => !w.startsWith("-") && /\.(?:py|[cm]?js|ts|sh)$/i.test(w));
    if (file) return withValue(t("运行脚本"), basename(file));
  }
  if (bin === "curl" || bin === "wget") {
    const url = words.slice(1).find((w) => /^https?:\/\//i.test(w));
    if (!url) return undefined;
    try {
      const host = new URL(url).hostname;
      return host ? withValue(t("请求网址"), host) : undefined;
    } catch { return undefined; }
  }
  return undefined;
}

/** 把 Router 工具和流式参数压成界面上的一句话。 */
export function activityLabel(
  name: string,
  args: Record<string, unknown> = {},
  assistantName?: (id: string) => string | undefined,
  memory: MemoryRegistry = memoryRegistry,
  mcpServers?: Record<string, string>,
): string {
  const value = (key: string) => typeof args[key] === "string" ? (args[key] as string).trim() : "";
  const withValue = (label: string, text: string) => text ? t("{label}：{text}", { label, text }) : label;
  let labelText: string;
  switch (name) {
    case "read": labelText = withValue(t("正在读取"), basename(value("path"))); break;
    case "bash": {
      const command = value("command");
      labelText = browserCommandLabel(command) ?? bashCommandLabel(command, withValue) ?? withValue(t("正在运行"), command);
      break;
    }
    case "browser": labelText = browserToolLabel(args); break;
    case "desktop_exec": labelText = withValue(t("云桌面运行"), commandSummary(value("command")).split(/\r?\n/, 1)[0]?.trim() ?? ""); break;
    case "edit": labelText = withValue(t("正在修改"), basename(value("path"))); break;
    case "write": labelText = withValue(t("正在写入"), basename(value("path"))); break;
    case "grep": labelText = withValue(t("正在查找"), value("pattern")); break;
    case "find": labelText = withValue(t("正在找文件"), value("pattern")); break;
    case "ls": { const dir = basename(value("path")); labelText = withValue(t("正在翻看"), dir === "." ? "" : dir); break; }
    case "start_job": labelText = withValue(t("分派任务"), value("title")); break;
    case "check_job": labelText = t("查看任务"); break;
    case "save_skill": labelText = t("改技能"); break;
    case "reply_job": labelText = t("补充任务要求"); break;
    case "stop_job": labelText = t("停止任务"); break;
    case "ask_user": labelText = t("准备提问"); break;
    case "submit_app_release": labelText = t("提交应用发布确认"); break;
    case "login": labelText = withValue(t("登录"), value("site")); break;
    case "set_rule": case "remove_rule": labelText = t("编辑规则"); break;
    case "create_routine": case "update_routine": case "delete_routine": labelText = withValue(t("设置定时任务"), value("name")); break;
    case "show_webhook": labelText = t("查看 Webhook"); break;
    case "create_webhook": case "update_webhook": case "delete_webhook": labelText = withValue(t("设置 Webhook"), value("name")); break;
    case "send_file": labelText = withValue(t("发送文件"), basename(value("path"))); break;
    case "set_avatar": labelText = t("更换头像"); break;
    case "create_assistant": labelText = t("新建助手"); break;
    case "message_assistant": { const id = value("assistantId"); labelText = id ? t("交给「{name}」", { name: assistantName?.(id) ?? id }) : t("交给助手"); break; }
    case "hand_back": labelText = t("交回"); break;
    case "report_back": labelText = t("汇报"); break;
    case "find_knowledge": labelText = withValue(t("正在查找资料"), value("query")); break;
    case "search_knowledge": labelText = withValue(t("正在搜索知识库"), value("query")); break;
    case "web_search": labelText = withValue(t("搜索"), value("query")); break;
    case "web_fetch": labelText = t("读取网页"); break;
    case "browser_open": { let target = value("url"); try { target = new URL(target).hostname; } catch { /* 保留原地址 */ } labelText = t("浏览器 · 打开 {target}", { target }); break; }
    case "browser_snapshot": labelText = t("浏览器 · 读取页面"); break;
    case "browser_click": labelText = t("浏览器 · 点击"); break;
    case "browser_type": labelText = t("浏览器 · 输入"); break;
    case "browser_press": labelText = t("浏览器 · 按键"); break;
    case "browser_back": labelText = t("浏览器 · 返回"); break;
    case "browser_screenshot": labelText = t("浏览器 · 截图"); break;
    case "desktop_window": labelText = desktopWindowLabel(args); break;
    case "desktop_screenshot": labelText = desktopScreenshotLabel(args); break;
    case "desktop_action": labelText = desktopActionLabel(args); break;
    case "desktop_app": {
      const action = value("action");
      const target = value("name") || value("id");
      if (action === "start") labelText = withValue(t("启动桌面应用"), target);
      else if (action === "stop") labelText = withValue(t("停止桌面应用"), target);
      else if (action === "restart") labelText = withValue(t("重启桌面应用"), target);
      else if (action === "remove") labelText = withValue(t("移除桌面应用"), target);
      else if (action === "logs") labelText = withValue(t("查看桌面应用日志"), target);
      else labelText = t("查看桌面应用");
      break;
    }
    case "copy_files": labelText = copyFilesLabel(args); break;
    case "desktop_files": labelText = desktopFilesLabel(args); break;
    case "desktop_screen": labelText = desktopScreenLabel(args); break;
    case "generate_image": labelText = t("生成图片"); break;
    case "overview": labelText = t("查看工作概况"); break;
    case "show_settings": labelText = t("查看设置"); break;
    case "update_settings": labelText = t("修改设置"); break;
    case "request_secret": labelText = t("请求填写密钥"); break;
    case "connect_computer": labelText = t("准备接入电脑"); break;
    case "connect_channel": labelText = t("准备接入聊天渠道"); break;
    case "search_market_apps": labelText = withValue(t("搜索市场应用"), value("query")); break;
    case "install_market_app": labelText = withValue(t("准备安装应用"), value("appId")); break;
    case "show_app_env": labelText = t("查看应用环境变量"); break;
    case "update_app_env": labelText = t("修改应用环境变量"); break;
    case "request_app_secrets": labelText = t("请求填写应用密钥"); break;
    case "read_skill": labelText = withValue(t("查看技能"), value("name")); break;
    case "review_job": labelText = t("沉淀技能"); break;
    default: {
      const mcp = mcpToolDisplay(name, mcpServers);
      if (mcp) { labelText = mcp; break; }
      const mem = memory.classifyTool(name);
      labelText = mem ? mem.activityLabel() : t("调用工具");
      break;
    }
  }
  const safeLabel = redactWebhookSecrets(labelText);
  return [...safeLabel].length > 24 ? `${[...safeLabel].slice(0, 23).join("")}…` : safeLabel;
}
