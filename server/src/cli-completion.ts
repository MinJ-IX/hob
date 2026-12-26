// hob completion：为 Bash、Zsh、Fish 生成原生命令行自动补全脚本，零外部依赖。
import { BACKUP_CATEGORIES } from "../../shared/backup.ts";

export const COMPLETION_SHELLS = ["bash", "zsh", "fish"] as const;
export type CompletionShell = (typeof COMPLETION_SHELLS)[number];

interface FlagSpec {
  long: string;
  short?: string;
  desc: string;
  kind?: "none" | "string" | "dir" | "file" | "enum" | "csv-enum";
  values?: readonly string[];
}

interface CommandSpec {
  name: string;
  desc: string;
  positionals?: readonly { name: string; desc: string }[];
  positionalFiles?: boolean;
  flags: readonly FlagSpec[];
}

const COMMON_CLIENT_FLAGS: readonly FlagSpec[] = [
  { long: "home", desc: "指定 Hob 数据目录", kind: "dir" },
  { long: "url", desc: "指定 Hob 服务地址", kind: "string" },
  { long: "no-color", desc: "禁用终端颜色", kind: "none" },
  { long: "help", short: "h", desc: "显示帮助信息", kind: "none" },
];

export const CLI_COMMANDS: readonly CommandSpec[] = [
  {
    name: "status",
    desc: "查看运行状态与助手看板",
    flags: [
      { long: "assistant", short: "a", desc: "显示指定助手的像素火苗", kind: "string" },
      { long: "watch", short: "w", desc: "连接实时事件流持续刷新", kind: "none" },
      { long: "notify", short: "n", desc: "通过 notify-send 发送桌面通知", kind: "none" },
      { long: "json", desc: "输出结构化 JSON", kind: "none" },
      { long: "format", desc: "输出格式", kind: "enum", values: ["text", "json", "waybar"] },
      ...COMMON_CLIENT_FLAGS,
    ],
  },
  {
    name: "ask",
    desc: "在终端与助手对话（支持标准输入管道）",
    flags: [
      { long: "assistant", short: "a", desc: "指定对话助手", kind: "string" },
      { long: "raw", desc: "仅输出回复正文", kind: "none" },
      { long: "no-wait", desc: "发送后立即返回", kind: "none" },
      { long: "timeout", desc: "等待回复超时秒数", kind: "string" },
      { long: "json", desc: "输出结构化 JSON", kind: "none" },
      ...COMMON_CLIENT_FLAGS,
    ],
  },
  {
    name: "approve",
    desc: "查看或回复待确认审批",
    flags: [
      { long: "text", short: "t", desc: "填写自定义文字答复", kind: "string" },
      { long: "json", desc: "输出结构化 JSON", kind: "none" },
      ...COMMON_CLIENT_FLAGS,
    ],
  },
  {
    name: "apps",
    desc: "管理运行中的应用与查看日志",
    positionals: [
      { name: "list", desc: "列出全部应用" },
      { name: "start", desc: "启动指定应用" },
      { name: "stop", desc: "停止指定应用" },
      { name: "restart", desc: "重启指定应用" },
      { name: "logs", desc: "查看应用最近日志" },
    ],
    flags: [
      { long: "lines", short: "n", desc: "查看日志的最近行数", kind: "string" },
      { long: "json", desc: "输出结构化 JSON", kind: "none" },
      ...COMMON_CLIENT_FLAGS,
    ],
  },
  {
    name: "doctor",
    desc: "检查本机运行环境与数据目录",
    flags: [
      { long: "json", desc: "输出 JSON 检查报告", kind: "none" },
      ...COMMON_CLIENT_FLAGS,
    ],
  },
  {
    name: "layout",
    desc: "检查或恢复数据目录布局",
    flags: [
      { long: "dry-run", desc: "仅预览迁移计划", kind: "none" },
      { long: "restore", desc: "从旧版备份恢复布局", kind: "none" },
      { long: "help", short: "h", desc: "显示帮助信息", kind: "none" },
    ],
  },
  {
    name: "restore",
    desc: "从备份归档恢复数据",
    positionalFiles: true,
    flags: [
      { long: "only", desc: "仅恢复指定类别（逗号分隔）", kind: "csv-enum", values: BACKUP_CATEGORIES },
      { long: "cert-fingerprint", desc: "信任的 HTTPS 自签名证书指纹", kind: "string" },
      { long: "yes", short: "y", desc: "跳过二次确认直接继续", kind: "none" },
      { long: "help", short: "h", desc: "显示帮助信息", kind: "none" },
    ],
  },
  {
    name: "db",
    desc: "把数据库里的数据导出成 JSON 文件，或者导入回来",
    positionals: [
      { name: "export", desc: "导出到一个目录" },
      { name: "import", desc: "从一个目录导入" },
    ],
    flags: [
      { long: "help", short: "h", desc: "显示帮助信息", kind: "none" },
    ],
  },
  {
    name: "connect",
    desc: "让 Hob 的助手使用这台电脑",
    flags: [
      { long: "folder", desc: "限定可以使用的文件夹，可以写多次", kind: "string" },
      { long: "install", desc: "开机后自动连接", kind: "none" },
      { long: "uninstall", desc: "取消开机自动连接", kind: "none" },
      { long: "status", desc: "查看配对信息和运行状态", kind: "none" },
      { long: "help", short: "h", desc: "显示帮助信息", kind: "none" },
    ],
  },
  {
    name: "completion",
    desc: "生成 Bash、Zsh 或 Fish 自动补全脚本",
    positionals: [
      { name: "bash", desc: "生成 Bash 自动补全脚本" },
      { name: "zsh", desc: "生成 Zsh 自动补全脚本" },
      { name: "fish", desc: "生成 Fish 自动补全脚本" },
    ],
    flags: [
      { long: "help", short: "h", desc: "显示帮助信息", kind: "none" },
    ],
  },
  {
    name: "help",
    desc: "显示帮助信息",
    flags: [],
  },
  {
    name: "version",
    desc: "显示版本号",
    flags: [],
  },
];

export function isCompletionShell(value: string): value is CompletionShell {
  return (COMPLETION_SHELLS as readonly string[]).includes(value);
}

function escapeSingleQuoted(text: string): string {
  return text.replace(/'/g, "'\\''");
}

function escapeZshDesc(text: string): string {
  return text.replace(/[':\\[\]]/g, (ch) => (ch === "'" ? "'\\''" : `\\${ch}`));
}

function flagWords(flags: readonly FlagSpec[]): string {
  const words: string[] = [];
  for (const flag of flags) {
    words.push(`--${flag.long}`);
    if (flag.short) words.push(`-${flag.short}`);
  }
  return words.join(" ");
}

export function generateBashCompletion(): string {
  const topCommands = CLI_COMMANDS.map((c) => c.name).join(" ");
  const commandCases = CLI_COMMANDS.map((cmd) => {
    const prevBranches: string[] = [];
    for (const flag of cmd.flags) {
      const matcher = flag.short ? `--${flag.long}|-${flag.short}` : `--${flag.long}`;
      if (flag.kind === "enum" && flag.values?.length) {
        prevBranches.push(
          `        ${matcher}) COMPREPLY=( $(compgen -W "${flag.values.join(" ")}" -- "$cur") ); return ;;`,
        );
      } else if (flag.kind === "csv-enum" && flag.values?.length) {
        prevBranches.push(
          `        ${matcher}) _hob_complete_csv "${flag.values.join(" ")}" "$cur"; return ;;`,
        );
      } else if (flag.kind === "dir") {
        prevBranches.push(
          `        ${matcher}) COMPREPLY=( $(compgen -d -- "$cur") ); return ;;`,
        );
      } else if (flag.kind === "file") {
        prevBranches.push(
          `        ${matcher}) COMPREPLY=( $(compgen -f -- "$cur") ); return ;;`,
        );
      } else if (flag.kind === "string") {
        prevBranches.push(`        ${matcher}) return ;;`);
      }
    }

    const posNames = cmd.positionals?.map((p) => p.name).join(" ") ?? "";
    const flagsStr = flagWords(cmd.flags);
    const lines: string[] = [`    ${cmd.name})`];
    if (prevBranches.length) {
      lines.push(`      case "$prev" in`, ...prevBranches, `      esac`);
    }
    if (cmd.positionalFiles) {
      lines.push(
        `      if [[ "$cur" == -* ]]; then`,
        `        COMPREPLY=( $(compgen -W "${flagsStr}" -- "$cur") )`,
        `      else`,
        `        COMPREPLY=( $(compgen -f -- "$cur") )`,
        `      fi`,
      );
    } else if (posNames) {
      lines.push(
        `      if [[ "$cur" == -* ]]; then`,
        `        COMPREPLY=( $(compgen -W "${flagsStr}" -- "$cur") )`,
        `      elif [[ $COMP_CWORD -eq 2 ]]; then`,
        `        COMPREPLY=( $(compgen -W "${posNames}" -- "$cur") )`,
        `      else`,
        `        COMPREPLY=( $(compgen -W "${flagsStr}" -- "$cur") )`,
        `      fi`,
      );
    } else {
      lines.push(`      COMPREPLY=( $(compgen -W "${flagsStr}" -- "$cur") )`);
    }
    lines.push(`      return ;;`);
    return lines.join("\n");
  }).join("\n");

  return [
    "# Hob Bash 自动补全脚本",
    "# 临时启用：eval \"$(hob completion bash)\"",
    "# 永久启用：hob completion bash > ~/.local/share/bash-completion/completions/hob",
    "",
    "_hob_complete_csv() {",
    "  local values=\"$1\"",
    "  local cur=\"$2\"",
    "  local prefix=\"\"",
    "  local token=\"$cur\"",
    "  if [[ \"$cur\" == *,* ]]; then",
    "    prefix=\"${cur%,*},\"",
    "    token=\"${cur##*,}\"",
    "  fi",
    "  local item",
    "  COMPREPLY=()",
    "  for item in $values; do",
    "    if [[ \",$prefix\" != *\",$item,\"* && \"$item\" == \"$token\"* ]]; then",
    "      COMPREPLY+=( \"${prefix}${item}\" )",
    "    fi",
    "  done",
    "}",
    "",
    "_hob_completions() {",
    "  local cur=\"${COMP_WORDS[COMP_CWORD]}\"",
    "  local prev=\"\"",
    "  if [[ $COMP_CWORD -gt 0 ]]; then",
    "    prev=\"${COMP_WORDS[COMP_CWORD-1]}\"",
    "  fi",
    "  local cmd=\"${COMP_WORDS[1]:-}\"",
    "",
    "  if [[ $COMP_CWORD -eq 1 ]]; then",
    `    COMPREPLY=( $(compgen -W "${topCommands} --help -h --version -v" -- "$cur") )`,
    "    return",
    "  fi",
    "",
    "  case \"$cmd\" in",
    commandCases,
    "  esac",
    "}",
    "",
    "complete -F _hob_completions hob",
    "",
  ].join("\n");
}

function zshFlagSpec(flag: FlagSpec): string {
  const desc = escapeZshDesc(flag.desc);
  let suffix = "";
  if (flag.kind === "dir") suffix = `:目录:_files -/`;
  else if (flag.kind === "file") suffix = `:文件:_files`;
  else if (flag.kind === "enum" && flag.values?.length) suffix = `:${flag.long}:(${flag.values.join(" ")})`;
  else if (flag.kind === "csv-enum" && flag.values?.length) suffix = `:${flag.long}:_values -s , ${flag.long} ${flag.values.join(" ")}`;
  else if (flag.kind === "string") suffix = `:${flag.long}: `;

  if (flag.short) {
    return `'(-${flag.short} --${flag.long})'{-${flag.short},--${flag.long}}'[${desc}]${suffix}'`;
  }
  return `'--${flag.long}[${desc}]${suffix}'`;
}

export function generateZshCompletion(): string {
  const topDescs = CLI_COMMANDS.map((cmd) => `    '${cmd.name}:${escapeZshDesc(cmd.desc)}'`).join("\n");
  const subCases = CLI_COMMANDS.map((cmd) => {
    const args: string[] = cmd.flags.map((flag) => `        ${zshFlagSpec(flag)}`);
    if (cmd.positionals?.length) {
      const items = cmd.positionals.map((p) => `${p.name}\\:${escapeZshDesc(p.desc)}`).join(" ");
      args.push(`        '1:子操作:((${items}))'`);
    } else if (cmd.positionalFiles) {
      args.push(`        '1:备份文件或地址:_files'`);
    }
    if (args.length === 0) return `    ${cmd.name})\n      ;;`;
    return [
      `    ${cmd.name})`,
      `      _arguments -s \\`,
      args.join(" \\\n"),
      `      ;;`,
    ].join("\n");
  }).join("\n");

  return [
    "#compdef hob",
    "# Hob Zsh 自动补全脚本",
    "# 临时启用：source <(hob completion zsh)",
    "# 永久启用：将输出保存为 fpath 中的 _hob 文件后执行 compinit",
    "",
    "_hob() {",
    "  local -a commands",
    "  commands=(",
    topDescs,
    "  )",
    "",
    "  local context state line",
    "  _arguments -C \\",
    "    '(-h --help)'{-h,--help}'[显示帮助信息]' \\",
    "    '(-v --version)'{-v,--version}'[显示版本号]' \\",
    "    '1:子命令:->command' \\",
    "    '*::参数:->args'",
    "",
    "  case \"$state\" in",
    "    command)",
    "      _describe -t commands 'hob command' commands",
    "      ;;",
    "    args)",
    "      case \"$words[1]\" in",
    subCases,
    "      esac",
    "      ;;",
    "  esac",
    "}",
    "",
    "if [[ \"$funcstack[1]\" == \"_hob\" ]]; then",
    "  _hob \"$@\"",
    "else",
    "  compdef _hob hob",
    "fi",
    "",
  ].join("\n");
}

export function generateFishCompletion(): string {
  const lines: string[] = [
    "# Hob Fish 自动补全脚本",
    "# 临时启用：hob completion fish | source",
    "# 永久启用：hob completion fish > ~/.config/fish/completions/hob.fish",
    "",
    "complete -c hob -e",
    "complete -c hob -n '__fish_use_subcommand' -s h -l help -d '显示帮助信息'",
    "complete -c hob -n '__fish_use_subcommand' -s v -l version -d '显示版本号'",
    "",
  ];

  for (const cmd of CLI_COMMANDS) {
    lines.push(
      `complete -c hob -f -n '__fish_use_subcommand' -a '${cmd.name}' -d '${escapeSingleQuoted(cmd.desc)}'`,
    );
  }
  lines.push("");

  for (const cmd of CLI_COMMANDS) {
    if (cmd.positionals?.length) {
      const subNames = cmd.positionals.map((p) => p.name).join(" ");
      for (const pos of cmd.positionals) {
        lines.push(
          `complete -c hob -f -n '__fish_seen_subcommand_from ${cmd.name}; and not __fish_seen_subcommand_from ${subNames}' -a '${pos.name}' -d '${escapeSingleQuoted(pos.desc)}'`,
        );
      }
    }
    for (const flag of cmd.flags) {
      const parts = ["complete", "-c", "hob", "-n", `'__fish_seen_subcommand_from ${cmd.name}'`];
      if (flag.short) parts.push("-s", flag.short);
      parts.push("-l", flag.long);
      if (flag.kind === "enum" && flag.values?.length) {
        parts.push("-x", "-a", `'${flag.values.join(" ")}'`);
      } else if (flag.kind === "csv-enum" && flag.values?.length) {
        parts.push("-r", "-a", `'${flag.values.join(" ")}'`);
      } else if (flag.kind === "dir") {
        parts.push("-r", "-a", "'(__fish_complete_directories)'");
      } else if (flag.kind === "file") {
        parts.push("-r", "-F");
      } else if (flag.kind === "string") {
        parts.push("-r");
      }
      parts.push("-d", `'${escapeSingleQuoted(flag.desc)}'`);
      lines.push(parts.join(" "));
    }
  }
  lines.push("");
  return lines.join("\n");
}

export function generateCompletionScript(shell: CompletionShell): string {
  if (shell === "bash") return generateBashCompletion();
  if (shell === "zsh") return generateZshCompletion();
  return generateFishCompletion();
}

export function formatCompletionHelp(): string {
  return [
    "用法：hob completion <bash | zsh | fish>",
    "",
    "生成对应 Shell 的自动补全脚本，按 Tab 可补全全部子命令、选项与参数值。",
    "",
    "常用启用方式：",
    "  Bash：eval \"$(hob completion bash)\"",
    "  Zsh ：source <(hob completion zsh)",
    "  Fish：hob completion fish | source",
    "",
    "持久化安装示例：",
    "  Bash：hob completion bash > ~/.local/share/bash-completion/completions/hob",
    "  Zsh ：hob completion zsh > \"${fpath[1]}/_hob\"",
    "  Fish：hob completion fish > ~/.config/fish/completions/hob.fish",
    "",
  ].join("\n");
}
