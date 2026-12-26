// 持久化用户工具目录（Docker 版默认 /data/local + /data/cache/tools）：
// 通过显式环境变量 HOB_USER_TOOLS_DIR 触发；未设置、空值或 off/false/0 时完全关闭，对宿主机零侵入。
// 工具本体落在 <dir>/{bin,lib,uv/tools,uv/python,go,cargo}（排除备份、不受定期清理误删），
// 包管理器下载缓存落在 HOB_HOME/cache/tools/{npm,pip,uv}（排除备份，享受现有 cache 定期清理）。
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { cacheDir } from "./config.ts";
import { inContainers } from "./sandbox/workspace.ts";

export const DEFAULT_USER_TOOLS_DIRNAME = "local";

const DISABLED_VALUES = new Set(["off", "false", "0"]);

/** 位于 HOB_HOME 内部时严禁被 HOB_USER_TOOLS_DIR 指向的核心目录。 */
const FORBIDDEN_HOME_SUBDIRS = new Set([
  "system",
  "assistants",
  "groups",
  "knowledge",
  "skills",
  "avatars",
  "archive",
  "feed",
  "plugins",
  "plugin-data",
  "cache",
  ".restore-pending",
]);

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return !rel || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** 尽可能解析已存在祖先的真实路径，用于符号链接别名与尚未创建目录的统一比较。 */
function canonicalPath(target: string): string {
  const abs = resolve(target);
  const tail: string[] = [];
  let current = abs;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return abs;
    tail.unshift(basename(current));
    current = parent;
  }
  try {
    const real = realpathSync(current);
    return tail.length ? join(real, ...tail) : real;
  } catch {
    return abs;
  }
}

function normalizePathEntry(entry: string): string {
  return isAbsolute(entry) ? resolve(entry) : entry;
}

/** 工具下载缓存根目录：HOB_HOME/cache/tools。 */
export function userToolsCacheDir(home: string): string {
  return join(cacheDir(home), "tools");
}

/**
 * 解析并校验 HOB_USER_TOOLS_DIR：
 * - 未设置、空值或 off/false/0 → 返回 undefined（完全关闭）；
 * - 必须为绝对路径；
 * - 不允许指向 HOB_HOME 自身、其上级目录或其核心子目录。
 */
export function resolveUserToolsDir(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  // 服务器版每个用户各有一份，就在自己的 local/ 下，沙箱里也是这个位置
  if (inContainers()) return join(resolve(home), "local");
  const raw = env.HOB_USER_TOOLS_DIR?.trim();
  if (!raw || DISABLED_VALUES.has(raw.toLowerCase())) return undefined;
  if (raw.includes("\0") || !isAbsolute(raw)) {
    throw new Error(`HOB_USER_TOOLS_DIR 必须是绝对路径，现在是：${raw}`);
  }
  const target = resolve(raw);
  const resolvedHome = resolve(home);
  const pairs: readonly [string, string][] = [
    [resolvedHome, target],
    [canonicalPath(resolvedHome), canonicalPath(target)],
  ];
  for (const [homeRoot, candidate] of pairs) {
    if (candidate === homeRoot) {
      throw new Error(`HOB_USER_TOOLS_DIR 不能直接指向 HOB_HOME（${homeRoot}）`);
    }
    if (isInside(candidate, homeRoot)) {
      throw new Error(`HOB_USER_TOOLS_DIR 不能指向 HOB_HOME 的上级目录（${candidate}）`);
    }
    if (isInside(homeRoot, candidate)) {
      const rel = relative(homeRoot, candidate);
      const top = rel.split(sep)[0] ?? "";
      if (FORBIDDEN_HOME_SUBDIRS.has(top)) {
        throw new Error(`HOB_USER_TOOLS_DIR 不能指向 HOB_HOME 的核心目录 ${top}（${candidate}）`);
      }
    }
  }
  return target;
}

/** 返回持久化用户工具需要加入 PATH 的可执行目录（顺序固定：<dir>/bin、<dir>/cargo/bin）。 */
export function userToolsBinDirs(toolsDir: string): string[] {
  return [join(toolsDir, "bin"), join(toolsDir, "cargo", "bin")];
}

/**
 * 若用户配置了位于 HOB_HOME 内部且非默认 local 的自定义工具目录，返回其绝对路径（用于备份排除与恢复保护）；
 * 未启用、位于 HOB_HOME 之外或位于默认 local 下时返回 undefined。
 */
export function userToolsHomeExcludeDir(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const dir = resolveUserToolsDir(home, env);
  if (!dir) return undefined;
  const canonicalHome = canonicalPath(home);
  const canonicalDir = canonicalPath(dir);
  if (!isInside(canonicalHome, canonicalDir)) return undefined;
  const top = relative(canonicalHome, canonicalDir).split(sep)[0] ?? "";
  if (!top || top === DEFAULT_USER_TOOLS_DIRNAME) return undefined;
  return dir;
}

/**
 * 安全版：返回位于 HOB_HOME 内的自定义工具目录顶层目录名（用于布局与防误删场景，不因无关无效配置抛错）。
 */
export function tryUserToolsHomeTopDir(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  try {
    const dir = userToolsHomeExcludeDir(home, env);
    if (!dir) return undefined;
    const rel = relative(canonicalPath(home), canonicalPath(dir));
    return rel.split(sep)[0] || undefined;
  } catch {
    return undefined;
  }
}

/**
 * 安全版：返回位于 HOB_HOME 内的自定义工具目录路径（用于恢复保护与 /api/files 拒绝，不因无效配置抛错）。
 */
export function tryUserToolsHomeExcludeDir(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  try {
    return userToolsHomeExcludeDir(home, env);
  } catch {
    return undefined;
  }
}

/** 幂等创建工具本体目录与工具缓存目录；未启用时不创建任何目录。 */
export function ensureUserToolsDirs(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const dir = resolveUserToolsDir(home, env);
  if (!dir) return undefined;
  const cacheRoot = userToolsCacheDir(home);
  for (const sub of [
    join(dir, "bin"),
    join(dir, "lib"),
    join(dir, "uv", "tools"),
    join(dir, "uv", "python"),
    join(dir, "go"),
    join(dir, "cargo"),
    join(cacheRoot, "npm"),
    join(cacheRoot, "pip"),
    join(cacheRoot, "uv"),
  ]) {
    mkdirSync(sub, { recursive: true });
  }
  return dir;
}

/**
 * 为子进程注入持久化用户工具环境变量并将 <dir>/bin、<dir>/cargo/bin 去重前置到 PATH；
 * 未启用时原样返回 env，绝不修改 HOME、PATH 或设置 PIP_USER。
 */
export function userToolsEnvironment(
  env: NodeJS.ProcessEnv,
  home: string,
): NodeJS.ProcessEnv {
  const dir = resolveUserToolsDir(home, env);
  if (!dir) return env;
  const cacheRoot = userToolsCacheDir(home);
  const binDir = join(dir, "bin");
  const cargoDir = join(dir, "cargo");
  const prefix = userToolsBinDirs(dir);
  const prefixNorm = new Set(prefix.map(normalizePathEntry));
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const existing = (env[pathKey] ?? "").split(delimiter).filter(Boolean);
  const mergedPath = [...prefix, ...existing.filter((entry) => !prefixNorm.has(normalizePathEntry(entry)))].join(delimiter);

  return {
    ...env,
    [pathKey]: mergedPath,
    NPM_CONFIG_PREFIX: dir,
    NPM_CONFIG_CACHE: join(cacheRoot, "npm"),
    PYTHONUSERBASE: dir,
    PIP_CACHE_DIR: join(cacheRoot, "pip"),
    UV_TOOL_BIN_DIR: binDir,
    UV_TOOL_DIR: join(dir, "uv", "tools"),
    UV_PYTHON_INSTALL_DIR: join(dir, "uv", "python"),
    UV_CACHE_DIR: join(cacheRoot, "uv"),
    XDG_BIN_HOME: binDir,
    GOBIN: binDir,
    GOPATH: join(dir, "go"),
    CARGO_HOME: cargoDir,
  };
}

/**
 * 在显式禁用用户工具目录（如 plugin-sources git clone、execSecret）时，
 * 若当前环境启用了 HOB_USER_TOOLS_DIR 且 PATH 中已预先包含 <dir>/bin 或 <dir>/cargo/bin（如容器 ENV PATH），将其剥离。
 */
export function stripUserToolsPath(
  env: NodeJS.ProcessEnv,
  home: string,
): NodeJS.ProcessEnv {
  let dir: string | undefined;
  try {
    dir = resolveUserToolsDir(home, env);
  } catch {
    return env;
  }
  if (!dir) return env;
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path");
  if (!pathKey || !env[pathKey]) return env;
  const stripNorm = new Set(userToolsBinDirs(dir).map(normalizePathEntry));
  const existing = env[pathKey]!.split(delimiter).filter(Boolean);
  const filtered = existing.filter((entry) => !stripNorm.has(normalizePathEntry(entry)));
  if (filtered.length === existing.length) return env;
  return { ...env, [pathKey]: filtered.join(delimiter) };
}
