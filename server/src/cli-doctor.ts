// hob doctor：Linux 自托管环境与数据目录体检（只读检查，不改动用户数据）。
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createCliClient, readLocalConfigSnapshot, resolveLocalAuthCookie, type CliClient } from "./cli-client.ts";
import { createStyler, supportsColor } from "./cli-sprite.ts";
import { LAYOUT_VERSION, layoutFile, systemDir } from "./config.ts";
import { dbFile, existingDb } from "./db.ts";
import { listSubdirs } from "./fs-scan.ts";

export type CheckLevel = "ok" | "warn" | "fail";

export interface DoctorCheck {
  id: string;
  label: string;
  level: CheckLevel;
  message: string;
  hint?: string;
}

export interface DoctorReport {
  ok: boolean;
  home: string;
  url: string;
  checks: DoctorCheck[];
  summary: { ok: number; warn: number; fail: number };
}

export interface RunDoctorOptions {
  home: string;
  url?: string;
  json: boolean;
  color?: boolean;
  env?: NodeJS.ProcessEnv;
  isTTY?: boolean;
  platform?: NodeJS.Platform;
  nodeVersion?: string;
  stdout: (text: string) => void;
  fetchImpl?: typeof fetch;
  clientFactory?: (opts: { url: string; cookie?: string; fetchImpl?: typeof fetch }) => CliClient;
  hasCommand?: (name: string) => boolean;
}

function defaultHasCommand(name: string): boolean {
  const probe = process.platform === "win32" ? "where" : "which";
  const result = spawnSync(probe, [name], { stdio: "ignore", timeout: 2_000 });
  return result.status === 0;
}

function checkNodeVersion(versionText: string): DoctorCheck {
  const match = /^v?(\d+)\./.exec(versionText);
  const major = match ? Number(match[1]) : 0;
  if (major >= 22) {
    return { id: "node", label: "Node.js 版本", level: "ok", message: `${versionText}（要求 >= 22）` };
  }
  return {
    id: "node",
    label: "Node.js 版本",
    level: "fail",
    message: `当前为 ${versionText}，低于最低要求 Node.js 22`,
    hint: "请升级到 Node.js 22 或更高版本。",
  };
}

function checkDataDirectory(home: string): DoctorCheck {
  if (!existsSync(home)) {
    return {
      id: "home",
      label: "数据目录",
      level: "warn",
      message: `${home} 尚未初始化`,
      hint: "首次启动请执行 HOB_PASSWORD='你的密码' hob。",
    };
  }
  const file = layoutFile(home);
  if (!existsSync(file)) {
    return {
      id: "home",
      label: "数据目录",
      level: "warn",
      message: `${home} 缺少 layout.json（可能是旧版布局或尚未首次启动）`,
      hint: "可运行 hob layout --dry-run 查看迁移计划。",
    };
  }
  try {
    const doc = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown };
    const backups = listSubdirs(home, { followSymlinks: false }).filter((name) => name.startsWith("backup-v1-"));
    if (doc.version === LAYOUT_VERSION) {
      return {
        id: "home",
        label: "数据目录",
        level: "ok",
        message: `${home}（布局 v${LAYOUT_VERSION}）`,
        ...(backups.length ? { hint: `检测到旧版迁移备份：${backups.join("、")}，确认无误后可自行清理。` } : {}),
      };
    }
    return {
      id: "home",
      label: "数据目录",
      level: "warn",
      message: `${home} 布局版本为 ${String(doc.version ?? "未知")}，当前期望 v${LAYOUT_VERSION}`,
      hint: "请备份数据后重启 Hob 或运行 hob layout --dry-run。",
    };
  } catch (error) {
    return {
      id: "home",
      label: "数据目录",
      level: "fail",
      message: `无法读取 ${file}：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function checkPermissions(home: string, platform: NodeJS.Platform): DoctorCheck {
  if (platform === "win32") {
    return {
      id: "permissions",
      label: "文件权限",
      level: "ok",
      message: "当前为 Windows 环境，已跳过 POSIX 权限位检查",
    };
  }
  if (!existsSync(home)) {
    return {
      id: "permissions",
      label: "文件权限",
      level: "ok",
      message: "数据目录尚未创建，无需检查",
    };
  }

  const sysDir = systemDir(home);
  const targets: Array<{ path: string; expected: number; name: string }> = [
    { path: home, expected: 0o700, name: "HOB_HOME" },
    { path: join(sysDir, "config.json"), expected: 0o600, name: "system/config.json" },
    { path: dbFile(home), expected: 0o600, name: "system/hob.db" },
    { path: join(sysDir, "master-key"), expected: 0o600, name: "system/master-key" },
    { path: join(sysDir, "passwords.json"), expected: 0o600, name: "system/passwords.json" },
    { path: join(home, "plugin-data", "vault", "vault.key"), expected: 0o600, name: "旧版 vault.key" },
  ];
  for (const name of listSubdirs(sysDir, { followSymlinks: false }).filter((entry) => entry.startsWith("backup-vault-"))) {
    const dir = join(sysDir, name);
    targets.push(
      { path: dir, expected: 0o700, name: `system/${name}` },
      { path: join(dir, "vault.key"), expected: 0o600, name: `system/${name}/vault.key` },
      { path: join(dir, "vault.json"), expected: 0o600, name: `system/${name}/vault.json` },
    );
  }

  const tooOpen: string[] = [];
  const chmodHints: string[] = [];
  let checked = 0;
  for (const target of targets) {
    if (!existsSync(target.path)) continue;
    checked += 1;
    const mode = statSync(target.path).mode & 0o777;
    // 组或其他用户有任何权限位即视为过宽
    if ((mode & 0o077) !== 0) {
      tooOpen.push(`${target.name} (${mode.toString(8).padStart(4, "0")})`);
      chmodHints.push(`chmod ${target.expected.toString(8)} "${target.path}"`);
    }
  }

  if (tooOpen.length) {
    return {
      id: "permissions",
      label: "敏感文件权限",
      level: "warn",
      message: `以下路径权限过宽：${tooOpen.join("、")}`,
      hint: `建议收紧权限：${chmodHints.join(" && ")}`,
    };
  }
  return {
    id: "permissions",
    label: "敏感文件权限",
    level: "ok",
    message: checked > 0 ? `已检查 ${checked} 项敏感路径，均仅限当前用户访问` : "尚未生成密钥文件",
  };
}

function checkModelConfig(home: string): DoctorCheck {
  const db = existingDb(home);
  if (!db?.has("system/settings.json")) {
    return {
      id: "models",
      label: "服务商与模型",
      level: "warn",
      message: "还没有保存过设置",
      hint: "启动 Hob 后在「设置 → 服务商」中添加至少一个模型服务商。",
    };
  }
  try {
    const parsed = db.read("system/settings.json", {}) as {
      settings?: {
        providers?: unknown;
        models?: {
          conversation?: { ref?: unknown; provider?: unknown; model?: unknown };
          work?: { ref?: unknown; provider?: unknown; model?: unknown };
        };
      };
      providers?: unknown;
      models?: {
        conversation?: { ref?: unknown; provider?: unknown; model?: unknown };
        work?: { ref?: unknown; provider?: unknown; model?: unknown };
      };
    };
    const doc = parsed.settings && typeof parsed.settings === "object" ? parsed.settings : parsed;
    const providers = Array.isArray(doc.providers) ? doc.providers : [];
    const hasPick = (pick?: { ref?: unknown; provider?: unknown; model?: unknown }) => Boolean(
      (typeof pick?.ref === "string" && pick.ref.trim().length > 0)
      || (typeof pick?.provider === "string" && pick.provider.trim().length > 0 && typeof pick?.model === "string" && pick.model.trim().length > 0),
    );
    const hasChat = hasPick(doc.models?.conversation);
    const hasWork = hasPick(doc.models?.work);
    if (providers.length === 0 && !hasChat && !hasWork) {
      return {
        id: "models",
        label: "服务商与模型",
        level: "warn",
        message: "尚未配置任何模型服务商",
        hint: "在网页端「设置 → 服务商」填入 API Key 或连接供应商插件。",
      };
    }
    if (!hasChat || !hasWork) {
      const missingLabel = !hasChat && !hasWork ? "对话与任务模型" : !hasChat ? "对话模型" : "任务模型";
      const prefix = providers.length > 0 ? `已配置 ${providers.length} 个服务商，但` : "";
      return {
        id: "models",
        label: "服务商与模型",
        level: "warn",
        message: `${prefix}默认${missingLabel}尚未选定`,
        hint: "请在「设置 → 模型」中选择默认对话与任务模型。",
      };
    }
    return {
      id: "models",
      label: "服务商与模型",
      level: "ok",
      message: providers.length > 0
        ? `已配置 ${providers.length} 个服务商，默认对话与任务模型已就绪`
        : "默认对话与任务模型已就绪",
    };
  } catch (error) {
    return {
      id: "models",
      label: "服务商与模型",
      level: "fail",
      message: `读取设置失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function checkLocalTools(platform: NodeJS.Platform, hasCommand: (name: string) => boolean): DoctorCheck {
  const candidates = platform === "linux" ? ["git", "rg", "fd", "notify-send"] : ["git", "rg", "fd"];
  const available = candidates.filter((cmd) => hasCommand(cmd));
  const missing = candidates.filter((cmd) => !available.includes(cmd));
  if (missing.length === 0) {
    return {
      id: "tools",
      label: "本机常用工具",
      level: "ok",
      message: `已检测到 ${available.join("、")}`,
    };
  }
  return {
    id: "tools",
    label: "本机常用工具",
    level: "ok",
    message: available.length ? `已检测到 ${available.join("、")}；未安装 ${missing.join("、")}` : `未检测到 ${missing.join("、")}`,
    ...(platform === "linux" && missing.includes("notify-send")
      ? { hint: "如需使用 hob status --watch --notify 桌面弹窗，请安装 libnotify（提供 notify-send）。" }
      : {}),
  };
}

export async function collectDoctorReport(options: Omit<RunDoctorOptions, "json" | "stdout" | "color">): Promise<DoctorReport> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const hasCommand = options.hasCommand ?? defaultHasCommand;
  const localConfig = readLocalConfigSnapshot(options.home, env);
  const targetUrl = (options.url ?? localConfig.url).replace(/\/+$/, "");

  const checks: DoctorCheck[] = [
    checkNodeVersion(options.nodeVersion ?? process.version),
    checkDataDirectory(options.home),
    checkPermissions(options.home, platform),
  ];

  if (localConfig.exists && !localConfig.valid) {
    checks.push({
      id: "config",
      label: "启动配置",
      level: "fail",
      message: `无法解析 ${localConfig.configPath}：${localConfig.error ?? "格式无效"}`,
    });
  } else if (localConfig.exists && !localConfig.hasPasswordHash) {
    checks.push({
      id: "config",
      label: "启动配置",
      level: "warn",
      message: `${localConfig.configPath} 尚未写入登录密码哈希`,
      hint: "启动时通过 HOB_PASSWORD 环境变量初始化登录密码。",
    });
  }

  const cookie = resolveLocalAuthCookie(targetUrl, localConfig);
  const client = (options.clientFactory ?? createCliClient)({
    url: targetUrl,
    cookie,
    fetchImpl: options.fetchImpl,
  });

  const ping = await client.ping();
  if (ping.ok) {
    checks.push({
      id: "service",
      label: "Hob 服务",
      level: "ok",
      message: `在线（${targetUrl}）`,
    });
  } else if (ping.status === 401) {
    checks.push({
      id: "service",
      label: "Hob 服务",
      level: "warn",
      message: `服务已响应（${targetUrl}），但当前本机配置无法自动通过认证`,
      hint: "请确认 --home 指向正在运行的 Hob 数据目录。",
    });
  } else {
    checks.push({
      id: "service",
      label: "Hob 服务",
      level: "warn",
      message: `无法连接 ${targetUrl}（${ping.error}）`,
      hint: "确认 Hob 服务是否已启动，或用 --url 指定实际地址。",
    });
  }

  checks.push(checkModelConfig(options.home));
  checks.push(checkLocalTools(platform, hasCommand));

  const summary = {
    ok: checks.filter((c) => c.level === "ok").length,
    warn: checks.filter((c) => c.level === "warn").length,
    fail: checks.filter((c) => c.level === "fail").length,
  };
  return {
    ok: summary.fail === 0,
    home: options.home,
    url: targetUrl,
    checks,
    summary,
  };
}

export function formatDoctorReport(report: DoctorReport, color: boolean): string {
  const s = createStyler(color);
  const lines: string[] = [s.bold("Hob 环境检查"), ""];

  for (const item of report.checks) {
    const tag = item.level === "ok"
      ? s.ok("[通过]")
      : item.level === "warn"
        ? s.accent("[提示]")
        : s.danger("[错误]");
    lines.push(`  ${tag} ${item.label}：${item.message}`);
    if (item.hint) lines.push(`         ${s.dim(item.hint)}`);
  }

  lines.push(
    "",
    `检查完成：${report.summary.ok} 项通过，${report.summary.warn} 项提示，${report.summary.fail} 项错误。`,
  );
  return `${lines.join("\n")}\n`;
}

export async function runDoctor(options: RunDoctorOptions): Promise<number> {
  const env = options.env ?? process.env;
  const isTTY = options.isTTY ?? Boolean(process.stdout.isTTY);
  const color = options.color ?? supportsColor(env, isTTY);
  const report = await collectDoctorReport(options);
  if (options.json) {
    options.stdout(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    options.stdout(formatDoctorReport(report, color));
  }
  return report.ok ? 0 : 1;
}
