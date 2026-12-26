// 统一的 POSIX shell 解析与进程组终止工具：兼容标准 Linux、NixOS、Alpine/musl 等发行版。
import type { ChildProcess } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { posix, win32 } from "node:path";

const FALLBACK_BASH_PATHS = [
  "/usr/bin/bash",
  "/usr/local/bin/bash",
  "/run/current-system/sw/bin/bash",
];

const FALLBACK_SH_PATHS = [
  "/bin/sh",
  "/usr/bin/sh",
];

function isWindowsWslLauncher(filePath: string): boolean {
  const normalized = win32.normalize(filePath).toLowerCase();
  return /\\(?:system32|sysnative|windowsapps)\\bash\.exe$/.test(normalized);
}

function defaultIsExecutable(filePath: string): boolean {
  try {
    if (!statSync(filePath).isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findInPath(
  names: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  pathDelimiter: string,
  isExecutable: (filePath: string) => boolean,
): string | undefined {
  const pathValue = env.PATH ?? env.Path ?? "";
  if (!pathValue) return undefined;
  const pathApi = platform === "win32" ? win32 : posix;
  for (const dir of pathValue.split(pathDelimiter)) {
    const trimmed = dir.trim();
    if (!trimmed || !pathApi.isAbsolute(trimmed)) continue;
    for (const name of names) {
      const candidate = pathApi.join(trimmed, name);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return undefined;
}

export interface ResolvePosixShellOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  pathDelimiter?: string;
  isExecutable?: (filePath: string) => boolean;
}

/**
 * 解析可用于 `-c` 执行脚本的 POSIX shell 路径：
 * 优先查找 bash（兼容 `/bin/bash`、PATH 与 NixOS 等路径），不存在时回退到 sh（如最小化 Alpine 镜像）。
 */
export function resolvePosixShell(options: ResolvePosixShellOptions = {}): string {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const pathDelimiter = options.pathDelimiter ?? (platform === "win32" ? ";" : ":");
  const isExecutable = options.isExecutable ?? defaultIsExecutable;

  if (platform !== "win32" && isExecutable("/bin/bash")) {
    return "/bin/bash";
  }

  const bashNames = platform === "win32" ? ["bash.exe", "bash"] : ["bash"];
  const bashMatcher = platform === "win32"
    ? (filePath: string) => !isWindowsWslLauncher(filePath) && isExecutable(filePath)
    : isExecutable;
  const bashFromPath = findInPath(bashNames, env, platform, pathDelimiter, bashMatcher);
  if (bashFromPath) return bashFromPath;

  if (platform === "win32") {
    const gitExe = findInPath(["git.exe"], env, platform, pathDelimiter, isExecutable);
    if (gitExe) {
      const gitBash = win32.resolve(win32.dirname(gitExe), "..", "bin", "bash.exe");
      if (isExecutable(gitBash)) return gitBash;
    }
  } else {
    for (const candidate of FALLBACK_BASH_PATHS) {
      if (isExecutable(candidate)) return candidate;
    }
    for (const candidate of FALLBACK_SH_PATHS) {
      if (isExecutable(candidate)) return candidate;
    }
  }

  const shNames = platform === "win32" ? ["sh.exe", "sh"] : ["sh"];
  const shFromPath = findInPath(shNames, env, platform, pathDelimiter, isExecutable);
  if (shFromPath) return shFromPath;

  return "/bin/sh";
}

/** 优先按负 PID 终止整个子进程组（POSIX detached 场景），避免孙进程残留为孤儿进程。 */
export function killProcessGroup(child: Pick<ChildProcess, "pid" | "kill">, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (typeof pid === "number" && Number.isInteger(pid) && pid > 0 && process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // 进程组已不存在或子进程未独立建组，回退到直接向子进程发信号
    }
  }
  try {
    child.kill(signal);
  } catch {
    // 已经退出
  }
}
