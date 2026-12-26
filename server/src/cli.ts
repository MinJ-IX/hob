// hob 命令行子命令入口：仅在执行 CLI 子命令或帮助选项时动态加载，不启动服务和模型引擎。
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { runApps, type AppsAction } from "./cli-apps.ts";
import { runApprove } from "./cli-approve.ts";
import { runAsk } from "./cli-ask.ts";
import { validateServiceUrl, type CliClient } from "./cli-client.ts";
import { COMPLETION_SHELLS, formatCompletionHelp, generateCompletionScript, isCompletionShell } from "./cli-completion.ts";
import { runDoctor, type RunDoctorOptions } from "./cli-doctor.ts";
import { runStatus, type Notifier, type StatusFormat } from "./cli-status.ts";
import { expandHome, resolveHome } from "./config.ts";

export interface CliRuntimeIo {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  env?: NodeJS.ProcessEnv;
  isTTY?: boolean;
  stdinIsTTY?: boolean;
  stdinText?: string;
  readStdin?: () => Promise<string>;
  promptLine?: (question: string) => Promise<string>;
  platform?: NodeJS.Platform;
  nodeVersion?: string;
  fetchImpl?: typeof fetch;
  clientFactory?: (opts: { url: string; cookie?: string; fetchImpl?: typeof fetch }) => CliClient;
  notifier?: Notifier;
  hasCommand?: RunDoctorOptions["hasCommand"];
  signal?: AbortSignal;
}

export function readHobVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export function formatMainHelp(version: string): string {
  return [
    `Hob v${version} · 自托管个人助手`,
    "",
    "用法：",
    "  hob                                 启动 Hob 服务",
    "  hob status [选项]                   查看运行状态与助手看板",
    "  hob ask [选项] [消息...]            在终端与助手对话（支持标准输入管道）",
    "  hob approve [选项] [id] [选项键]    查看或回复待确认审批",
    "  hob apps [list|start|stop|restart|logs]  管理运行中的应用与查看日志",
    "  hob doctor [选项]                   检查本机运行环境与数据目录",
    "  hob layout [--dry-run | --restore]  检查或恢复数据目录布局",
    "  hob restore <备份文件或 URL> [选项]  从备份归档恢复数据（hob restore --help 查看参数）",
    "  hob db <export|import> <目录>       把数据库里的数据导出成 JSON 文件，或者导入回来",
    "  hob connect <地址> <配对码>         让 Hob 的助手使用这台电脑（hob connect --help 查看参数）",
    "  hob completion <bash|zsh|fish>      生成 Shell 自动补全脚本",
    "  hob --version                       显示版本号",
    "  hob --help                          显示帮助信息",
    "",
    "示例：",
    "  hob status --watch --notify",
    "  git diff | hob ask -a dev \"审查这段改动\"",
    "  hob approve",
    "  hob apps logs my-dashboard -n 50",
    "  eval \"$(hob completion bash)\"",
    "",
    "常用环境变量：",
    "  HOB_HOME              数据目录（默认 ~/.hob）",
    "  HOB_PORT              HTTP 监听端口（默认 30148）",
    "  HOB_HOST              监听地址（默认 127.0.0.1）",
    "  HOB_PASSWORD          首次启动登录密码",
    "  HOB_APPS_PORT         应用独立端口（默认 HOB_PORT + 1，填 off 关闭）",
    "  HOB_APPS_URL          应用对外地址（如 https://apps.example.com 或 https://{app}.apps.example.com）",
    "  HOB_APPS_SAME_ORIGIN  设为 1 或 true 时应用挂在 Hob 同源 /apps/<id>/ 下",
    "  HOB_DESKTOP_URL       云桌面地址（配合 HOB_DESKTOP_TOKEN 或 HOB_DESKTOP_TOKEN_FILE）",
    "  HOB_KIOKU_URL         Kioku 记忆服务地址（配合 HOB_KIOKU_API_KEY 或 HOB_KIOKU_API_KEY_FILE）",
    "  HOB_BACKUP_DIR        部署指定的本地备份目录（可配合 HOB_BACKUP_PASSWORD）",
    "",
    "首次启动示例：",
    "  HOB_PASSWORD='你的密码' hob",
    "",
    "运行 hob <子命令> --help 查看对应子命令说明。",
    "",
  ].join("\n");
}

function formatStatusHelp(): string {
  return [
    "用法：hob status [选项]",
    "",
    "查看运行中的 Hob 助手、任务、待确认审批和应用状态；服务未运行时展示本地概况。",
    "",
    "选项：",
    "  -a, --assistant <id>         显示指定助手的像素火苗（可填 id 或名称）",
    "  -w, --watch                  订阅 /api/events/ws 实时刷新（搭配 --format waybar 输出流式 JSON）",
    "  -n, --notify                 有新审批或任务结束时调用 notify-send 弹出桌面通知（自动开启监听）",
    "      --json                   输出结构化 JSON（等同 --format json）",
    "      --format <类型>          输出格式：text | json | waybar（默认 text）",
    "      --home <目录>            指定 Hob 数据目录",
    "      --url <地址>             指定 Hob 服务地址",
    "      --no-color               禁用终端 ANSI 颜色",
    "  -h, --help                   显示本帮助",
    "",
  ].join("\n");
}

function formatAskHelp(): string {
  return [
    "用法：hob ask [选项] [消息...]",
    "",
    "在终端向指定助手发送消息并流式接收回复，支持通过标准输入管道附带代码或日志上下文。",
    "",
    "选项：",
    "  -a, --assistant <id>         指定助手（默认主助手 hob，可填 id 或名称）",
    "      --raw                    仅输出回复正文，不打印标题与状态行（适合继续管道处理）",
    "      --no-wait                发送后立即返回，不等待回复完成",
    "      --timeout <秒>           等待回复超时时间（默认 180 秒）",
    "      --json                   以 JSON 格式输出结果",
    "      --home <目录>            指定 Hob 数据目录",
    "      --url <地址>             指定 Hob 服务地址",
    "      --no-color               禁用终端 ANSI 颜色",
    "  -h, --help                   显示本帮助",
    "",
    "示例：",
    "  hob ask \"汇总今天的任务记录\"",
    "  git diff | hob ask -a dev \"帮我审查这段改动\"",
    "",
  ].join("\n");
}

function formatApproveHelp(): string {
  return [
    "用法：hob approve [选项] [审批 id] [选项键]",
    "",
    "无参数时列出全部待确认审批；在交互终端里可直接按提示选择答复，也可传入审批 id 与选项键一键确认。",
    "",
    "选项：",
    "  -t, --text <内容>            填写自定义文字答复（需指定审批 id）",
    "      --json                   输出结构化 JSON",
    "      --home <目录>            指定 Hob 数据目录",
    "      --url <地址>             指定 Hob 服务地址",
    "      --no-color               禁用终端 ANSI 颜色",
    "  -h, --help                   显示本帮助",
    "",
    "示例：",
    "  hob approve",
    "  hob approve apr-1 A",
    "  hob approve apr-1 --text \"改到明天上午执行\"",
    "",
  ].join("\n");
}

function formatAppsHelp(): string {
  return [
    "用法：hob apps [子操作] [应用 id] [选项]",
    "",
    "子操作：",
    "  list                         列出全部应用（默认）",
    "  start <id>                   启动指定应用",
    "  stop <id>                    停止指定应用",
    "  restart <id>                 重启指定应用",
    "  logs <id>                    查看应用最近输出日志",
    "",
    "选项：",
    "  -n, --lines <条数>           logs 显示的最近行数（默认 50）",
    "      --json                   输出结构化 JSON",
    "      --home <目录>            指定 Hob 数据目录",
    "      --url <地址>             指定 Hob 服务地址",
    "      --no-color               禁用终端 ANSI 颜色",
    "  -h, --help                   显示本帮助",
    "",
  ].join("\n");
}

function formatDoctorHelp(): string {
  return [
    "用法：hob doctor [选项]",
    "",
    "只读检查 Node.js 版本、HOB_HOME 数据目录与权限、服务连通性、模型配置与本机工具。",
    "",
    "选项：",
    "      --json                   以 JSON 格式输出检查报告",
    "      --home <目录>            指定 Hob 数据目录",
    "      --url <地址>             指定 Hob 服务地址",
    "      --no-color               禁用终端 ANSI 颜色",
    "  -h, --help                   显示本帮助",
    "",
  ].join("\n");
}

function resolveTargetHome(homeFlag: string | undefined, env: NodeJS.ProcessEnv): string {
  return homeFlag?.trim() ? expandHome(homeFlag.trim()) : resolveHome(env);
}

function parseColorFlag(noColor: boolean | undefined): boolean | undefined {
  return noColor ? false : undefined;
}

export async function runCli(argv: readonly string[], io: CliRuntimeIo = {}): Promise<number> {
  const stdout = io.stdout ?? ((text: string) => { process.stdout.write(text); });
  const stderr = io.stderr ?? ((text: string) => { process.stderr.write(text); });
  const env = io.env ?? process.env;
  const version = readHobVersion();
  const [command, ...rest] = argv;

  if (!command || command === "help" || command === "--help" || command === "-h") {
    stdout(formatMainHelp(version));
    return 0;
  }

  if (command === "version" || command === "--version" || command === "-v") {
    stdout(`hob ${version}\n`);
    return 0;
  }

  if (command === "status") {
    let parsed: ReturnType<typeof parseArgs>;
    try {
      parsed = parseArgs({
        args: [...rest],
        strict: true,
        allowPositionals: false,
        options: {
          assistant: { type: "string", short: "a" },
          watch: { type: "boolean", short: "w", default: false },
          notify: { type: "boolean", short: "n", default: false },
          json: { type: "boolean", default: false },
          format: { type: "string" },
          home: { type: "string" },
          url: { type: "string" },
          "no-color": { type: "boolean", default: false },
          help: { type: "boolean", short: "h", default: false },
        },
      });
    } catch (error) {
      stderr(`参数无效：${error instanceof Error ? error.message : String(error)}\n运行 hob status --help 查看用法。\n`);
      return 1;
    }

    const values = parsed.values as {
      assistant?: string;
      watch?: boolean;
      notify?: boolean;
      json?: boolean;
      format?: string;
      home?: string;
      url?: string;
      "no-color"?: boolean;
      help?: boolean;
    };

    if (values.help) {
      stdout(formatStatusHelp());
      return 0;
    }

    let format: StatusFormat = "text";
    if (values.format !== undefined) {
      if (values.format !== "text" && values.format !== "json" && values.format !== "waybar") {
        stderr(`不支持的输出格式：${values.format}。可选值为 text、json 或 waybar。\n`);
        return 1;
      }
      format = values.format;
    } else if (values.json) {
      format = "json";
    }

    if (values.url !== undefined) {
      const urlError = validateServiceUrl(values.url);
      if (urlError) {
        stderr(`参数无效：${urlError}\n`);
        return 1;
      }
    }

    const notify = Boolean(values.notify);
    const watch = Boolean(values.watch) || notify;
    return await runStatus({
      home: resolveTargetHome(values.home, env),
      version,
      url: values.url,
      assistantId: values.assistant,
      format,
      watch,
      notify,
      color: parseColorFlag(values["no-color"]),
      env,
      isTTY: io.isTTY,
      stdout,
      stderr,
      fetchImpl: io.fetchImpl,
      clientFactory: io.clientFactory,
      notifier: io.notifier,
      signal: io.signal,
    });
  }

  if (command === "ask") {
    let parsed: ReturnType<typeof parseArgs>;
    try {
      parsed = parseArgs({
        args: [...rest],
        strict: true,
        allowPositionals: true,
        options: {
          assistant: { type: "string", short: "a" },
          raw: { type: "boolean", default: false },
          "no-wait": { type: "boolean", default: false },
          timeout: { type: "string" },
          json: { type: "boolean", default: false },
          home: { type: "string" },
          url: { type: "string" },
          "no-color": { type: "boolean", default: false },
          help: { type: "boolean", short: "h", default: false },
        },
      });
    } catch (error) {
      stderr(`参数无效：${error instanceof Error ? error.message : String(error)}\n运行 hob ask --help 查看用法。\n`);
      return 1;
    }

    const values = parsed.values as {
      assistant?: string;
      raw?: boolean;
      "no-wait"?: boolean;
      timeout?: string;
      json?: boolean;
      home?: string;
      url?: string;
      "no-color"?: boolean;
      help?: boolean;
    };

    if (values.help) {
      stdout(formatAskHelp());
      return 0;
    }

    let timeoutSec = 180;
    if (values.timeout !== undefined) {
      const rawTimeout = values.timeout.trim();
      const n = /^\d+$/.test(rawTimeout) ? Number(rawTimeout) : Number.NaN;
      if (!Number.isSafeInteger(n) || n < 5 || n > 86_400) {
        stderr(`无效的超时秒数：${values.timeout}。请输入 5 到 86400 之间的整数。\n`);
        return 1;
      }
      timeoutSec = n;
    }

    if (values.url !== undefined) {
      const urlError = validateServiceUrl(values.url);
      if (urlError) {
        stderr(`参数无效：${urlError}\n`);
        return 1;
      }
    }

    return await runAsk({
      home: resolveTargetHome(values.home, env),
      url: values.url,
      assistant: values.assistant,
      message: parsed.positionals.join(" "),
      stdinText: io.stdinText,
      readStdin: io.readStdin,
      raw: Boolean(values.raw),
      json: Boolean(values.json),
      noWait: Boolean(values["no-wait"]),
      timeoutSec,
      color: parseColorFlag(values["no-color"]),
      env,
      isTTY: io.isTTY,
      stdinIsTTY: io.stdinIsTTY,
      stdout,
      stderr,
      fetchImpl: io.fetchImpl,
      clientFactory: io.clientFactory,
      signal: io.signal,
    });
  }

  if (command === "approve") {
    let parsed: ReturnType<typeof parseArgs>;
    try {
      parsed = parseArgs({
        args: [...rest],
        strict: true,
        allowPositionals: true,
        options: {
          text: { type: "string", short: "t" },
          json: { type: "boolean", default: false },
          home: { type: "string" },
          url: { type: "string" },
          "no-color": { type: "boolean", default: false },
          help: { type: "boolean", short: "h", default: false },
        },
      });
    } catch (error) {
      stderr(`参数无效：${error instanceof Error ? error.message : String(error)}\n运行 hob approve --help 查看用法。\n`);
      return 1;
    }

    const values = parsed.values as {
      text?: string;
      json?: boolean;
      home?: string;
      url?: string;
      "no-color"?: boolean;
      help?: boolean;
    };

    if (values.help) {
      stdout(formatApproveHelp());
      return 0;
    }

    if (parsed.positionals.length > 2) {
      stderr("参数过多。用法：hob approve [审批 id] [选项键]\n");
      return 1;
    }

    if (values.url !== undefined) {
      const urlError = validateServiceUrl(values.url);
      if (urlError) {
        stderr(`参数无效：${urlError}\n`);
        return 1;
      }
    }

    return await runApprove({
      home: resolveTargetHome(values.home, env),
      url: values.url,
      approvalId: parsed.positionals[0],
      choiceKey: parsed.positionals[1],
      text: values.text,
      json: Boolean(values.json),
      color: parseColorFlag(values["no-color"]),
      env,
      isTTY: io.isTTY,
      stdinIsTTY: io.stdinIsTTY,
      stdout,
      stderr,
      promptLine: io.promptLine,
      fetchImpl: io.fetchImpl,
      clientFactory: io.clientFactory,
    });
  }

  if (command === "apps") {
    let parsed: ReturnType<typeof parseArgs>;
    try {
      parsed = parseArgs({
        args: [...rest],
        strict: true,
        allowPositionals: true,
        options: {
          lines: { type: "string", short: "n" },
          json: { type: "boolean", default: false },
          home: { type: "string" },
          url: { type: "string" },
          "no-color": { type: "boolean", default: false },
          help: { type: "boolean", short: "h", default: false },
        },
      });
    } catch (error) {
      stderr(`参数无效：${error instanceof Error ? error.message : String(error)}\n运行 hob apps --help 查看用法。\n`);
      return 1;
    }

    const values = parsed.values as {
      lines?: string;
      json?: boolean;
      home?: string;
      url?: string;
      "no-color"?: boolean;
      help?: boolean;
    };

    if (values.help) {
      stdout(formatAppsHelp());
      return 0;
    }

    const rawAction = parsed.positionals[0] ?? "list";
    const allowed: AppsAction[] = ["list", "start", "stop", "restart", "logs"];
    if (!allowed.includes(rawAction as AppsAction)) {
      stderr(`未知的 apps 子操作：${rawAction}。可选值为 list、start、stop、restart 或 logs。\n`);
      return 1;
    }

    let tail = 50;
    if (values.lines !== undefined) {
      const rawLines = values.lines.trim();
      const n = /^\d+$/.test(rawLines) ? Number(rawLines) : Number.NaN;
      if (!Number.isSafeInteger(n) || n < 1 || n > 10_000) {
        stderr(`无效的行数参数：${values.lines}。请输入 1 到 10000 之间的整数。\n`);
        return 1;
      }
      tail = n;
    }

    if (values.url !== undefined) {
      const urlError = validateServiceUrl(values.url);
      if (urlError) {
        stderr(`参数无效：${urlError}\n`);
        return 1;
      }
    }

    return await runApps({
      home: resolveTargetHome(values.home, env),
      url: values.url,
      action: rawAction as AppsAction,
      appId: parsed.positionals[1],
      tail,
      json: Boolean(values.json),
      color: parseColorFlag(values["no-color"]),
      env,
      isTTY: io.isTTY,
      stdout,
      stderr,
      fetchImpl: io.fetchImpl,
      clientFactory: io.clientFactory,
    });
  }

  if (command === "doctor") {
    let parsed: ReturnType<typeof parseArgs>;
    try {
      parsed = parseArgs({
        args: [...rest],
        strict: true,
        allowPositionals: false,
        options: {
          json: { type: "boolean", default: false },
          home: { type: "string" },
          url: { type: "string" },
          "no-color": { type: "boolean", default: false },
          help: { type: "boolean", short: "h", default: false },
        },
      });
    } catch (error) {
      stderr(`参数无效：${error instanceof Error ? error.message : String(error)}\n运行 hob doctor --help 查看用法。\n`);
      return 1;
    }

    const values = parsed.values as {
      json?: boolean;
      home?: string;
      url?: string;
      "no-color"?: boolean;
      help?: boolean;
    };

    if (values.help) {
      stdout(formatDoctorHelp());
      return 0;
    }

    if (values.url !== undefined) {
      const urlError = validateServiceUrl(values.url);
      if (urlError) {
        stderr(`参数无效：${urlError}\n`);
        return 1;
      }
    }

    return await runDoctor({
      home: resolveTargetHome(values.home, env),
      url: values.url,
      json: Boolean(values.json),
      color: parseColorFlag(values["no-color"]),
      env,
      isTTY: io.isTTY,
      platform: io.platform,
      nodeVersion: io.nodeVersion,
      stdout,
      fetchImpl: io.fetchImpl,
      clientFactory: io.clientFactory,
      hasCommand: io.hasCommand,
    });
  }

  if (command === "completion") {
    let parsed: ReturnType<typeof parseArgs>;
    try {
      parsed = parseArgs({
        args: [...rest],
        strict: true,
        allowPositionals: true,
        options: {
          help: { type: "boolean", short: "h", default: false },
        },
      });
    } catch (error) {
      stderr(`参数无效：${error instanceof Error ? error.message : String(error)}\n运行 hob completion --help 查看用法。\n`);
      return 1;
    }

    const values = parsed.values as { help?: boolean };
    if (values.help || parsed.positionals.length === 0) {
      stdout(formatCompletionHelp());
      return 0;
    }
    if (parsed.positionals.length > 1) {
      stderr("参数过多。用法：hob completion <bash | zsh | fish>\n");
      return 1;
    }

    const shell = parsed.positionals[0]!.trim().toLowerCase();
    if (!isCompletionShell(shell)) {
      stderr(`不支持的 Shell：${parsed.positionals[0]}。可选值为 ${COMPLETION_SHELLS.join("、")}。\n`);
      return 1;
    }
    stdout(generateCompletionScript(shell));
    return 0;
  }

  stderr(`未知命令：${command}\n运行 hob --help 查看可用命令。\n`);
  return 1;
}

const isMain = process.argv[1]?.endsWith("cli.ts") || process.argv[1]?.endsWith("cli.js");
if (isMain) {
  runCli(process.argv.slice(2))
    .then((code) => {
      if (code !== 0) process.exitCode = code;
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    });
}
