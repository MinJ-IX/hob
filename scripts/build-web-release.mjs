// 网页原子发布构建：先编进 dist/web-releases/<构建号>/，成功后用软链接 + rename 原子切换 dist/web，保留最近 3 个版本。
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
} from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_KEEP = 3;

function pad(value, width = 2) {
  return String(value).padStart(width, "0");
}

export function createBuildId(releasesDir, now = new Date()) {
  const base =
    `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-` +
    `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}-${pad(now.getUTCMilliseconds(), 3)}`;
  if (!existsSync(join(releasesDir, base))) return base;
  let seq = 1;
  while (existsSync(join(releasesDir, `${base}-${pad(seq)}`))) seq += 1;
  return `${base}-${pad(seq)}`;
}

function defaultViteBuild(stagingDir, rootDir) {
  const viteBin = join(rootDir, "node_modules", "vite", "bin", "vite.js");
  execFileSync(process.execPath, [viteBin, "build", "--outDir", stagingDir, "--emptyOutDir"], {
    cwd: rootDir,
    stdio: "inherit",
  });
  execFileSync(process.execPath, [join(rootDir, "scripts", "build-connect.mjs"), stagingDir], { cwd: rootDir, stdio: "inherit" });
}

function activeReleaseName(webPath) {
  try {
    if (!lstatSync(webPath).isSymbolicLink()) return undefined;
    return basename(readlinkSync(webPath));
  } catch {
    return undefined;
  }
}

export function pruneWebReleases(releasesDir, keep = DEFAULT_KEEP, activeName) {
  if (!existsSync(releasesDir)) return [];
  const entries = [];
  for (const name of readdirSync(releasesDir)) {
    if (name.startsWith(".tmp-")) continue;
    const full = join(releasesDir, name);
    try {
      const stat = lstatSync(full);
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      entries.push({ name, full, mtimeMs: stat.mtimeMs });
    } catch {
      // 并发删除时跳过
    }
  }
  entries.sort((a, b) => {
    if (a.name === activeName && b.name !== activeName) return -1;
    if (b.name === activeName && a.name !== activeName) return 1;
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return b.name.localeCompare(a.name);
  });
  const removed = [];
  for (const entry of entries.slice(Math.max(1, keep))) {
    rmSync(entry.full, { recursive: true, force: true });
    removed.push(entry.name);
  }
  return removed;
}

export function buildWebRelease(options = {}) {
  const rootDir = options.rootDir ?? fileURLToPath(new URL("..", import.meta.url));
  const distDir = options.distDir ?? join(rootDir, "dist");
  const webPath = join(distDir, "web");
  const releasesDir = join(distDir, "web-releases");
  const keep = options.keep ?? DEFAULT_KEEP;
  mkdirSync(releasesDir, { recursive: true });

  const buildId = options.buildId ?? createBuildId(releasesDir);
  const stagingDir = join(releasesDir, `.tmp-${buildId}-${process.pid}-${Date.now()}`);
  const targetDir = join(releasesDir, buildId);
  const runBuild = options.runBuild ?? ((outDir) => defaultViteBuild(outDir, rootDir));

  try {
    runBuild(stagingDir);
    if (!existsSync(join(stagingDir, "index.html"))) {
      throw new Error(`构建产物缺少 index.html：${stagingDir}`);
    }
    if (existsSync(targetDir)) {
      throw new Error(`构建目录已存在：${targetDir}`);
    }
    renameSync(stagingDir, targetDir);
  } catch (error) {
    rmSync(stagingDir, { recursive: true, force: true });
    throw error;
  }

  // 第一次从真实目录变成软链接时，先把当前网页文件留一份进 web-releases，免得打开中的旧页面懒加载 chunk 404
  let currentStat;
  try {
    currentStat = lstatSync(webPath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }

  const tempLink = join(distDir, `.web.next-${process.pid}-${Date.now()}`);
  symlinkSync(`web-releases/${buildId}`, tempLink);

  if (currentStat && currentStat.isDirectory() && !currentStat.isSymbolicLink()) {
    if (existsSync(join(webPath, "index.html"))) {
      const legacyId = `00000000-000000-000-legacy-${Date.now()}`;
      const legacyDir = join(releasesDir, legacyId);
      cpSync(webPath, legacyDir, { recursive: true });
      const past = new Date(statSync(targetDir).mtimeMs - 1000);
      try { utimesSync(legacyDir, past, past); } catch { /* ignore */ }
    }
    const oldDir = join(distDir, `.web.old-${process.pid}-${Date.now()}`);
    renameSync(webPath, oldDir);
    renameSync(tempLink, webPath);
    rmSync(oldDir, { recursive: true, force: true });
  } else {
    try {
      renameSync(tempLink, webPath);
    } catch (error) {
      rmSync(tempLink, { force: true });
      throw error;
    }
  }

  const removed = pruneWebReleases(releasesDir, keep, activeReleaseName(webPath) ?? buildId);
  return { buildId, targetDir, webPath, removed };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const result = buildWebRelease();
  console.log(`网页发布已切换：dist/web -> web-releases/${result.buildId}`);
  if (result.removed.length) {
    console.log(`已清理旧版本：${result.removed.join(", ")}`);
  }
}
