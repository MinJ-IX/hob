#!/usr/bin/env node
// 从插件仓库目录（index.json + 插件/应用子目录）生成静态插件市场目录：
//   index.json（format: 1）、index.json.sig（可选 Ed25519 base64 签名）、icons/<sha256>.<ext>、packages/.../*.zip
// 同一份输入每次生成的包字节与文件名完全一致（固定时间戳、固定文件排序），不联网。
// 用法：node scripts/build-market.mjs <插件仓库目录> <输出目录> [--key <Ed25519 私钥 PEM>]
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, sign } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { deflateRawSync } from "node:zlib";

const FILE_LIMIT = 1024 * 1024;
const SOURCE_LIMIT = 20 * 1024 * 1024;
const VALID_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const ICON_EXT_RE = /\.(svg|png|jpg|jpeg|webp)$/i;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function safeRelPath(value, label = "路径") {
  if (
    typeof value !== "string" ||
    !value ||
    value.includes("\\") ||
    isAbsolute(value) ||
    value.split("/").some((part) => !part || part === "." || part === "..") ||
    /[?#\x00-\x1f]/.test(value)
  ) {
    throw new Error(`不安全的${label}：${String(value)}`);
  }
  return value;
}

function safeVersionSegment(version, id) {
  if (
    typeof version !== "string" ||
    !version ||
    version.includes("/") ||
    version.includes("\\") ||
    version.includes("..") ||
    /[\x00-\x1f]/.test(version)
  ) {
    throw new Error(`版本号无效（${id}）：${String(version)}`);
  }
  return version;
}

const crcTable = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** 确定性打包 zip：文件按字典序排列，DOS 时间戳固定为 0，不含外层目录。 */
function buildDeterministicZip(entries) {
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of sorted) {
    const name = Buffer.from(entry.name, "utf8");
    const compressed = deflateRawSync(entry.data);
    const crc = crc32(entry.data);
    const mode = entry.executable ? 0o100755 : 0o100644;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 文件名
    local.writeUInt16LE(8, 8); // Deflate
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // Unix 属性
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);

    locals.push(local, name, compressed);
    centrals.push(central, name);
    offset += local.length + name.length + compressed.length;
  }
  const centralDir = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralDir, eocd]);
}

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function walkFiles(baseDir, currentDir = baseDir) {
  const files = [];
  for (const name of readdirSync(currentDir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (name === ".git") continue;
    const abs = join(currentDir, name);
    const stat = lstatSync(abs);
    if (stat.isSymbolicLink()) throw new Error(`不允许符号链接：${abs}`);
    if (stat.isDirectory()) {
      files.push(...walkFiles(baseDir, abs));
    } else if (stat.isFile()) {
      files.push(relative(baseDir, abs).split(sep).join("/"));
    } else {
      throw new Error(`不支持的文件类型：${abs}`);
    }
  }
  return files;
}

function collectPackageEntries(entryDir, declaredFiles) {
  const rootStat = lstatSync(entryDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`无效目录或包含符号链接：${entryDir}`);
  }
  const relFiles = declaredFiles === undefined
    ? walkFiles(entryDir)
    : [...new Set(declaredFiles.map((file) => safeRelPath(file, "文件")))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  let total = 0;
  const entries = [];
  for (const rel of relFiles) {
    const abs = resolve(entryDir, rel);
    if (!abs.startsWith(resolve(entryDir) + sep)) throw new Error(`文件越界：${rel}`);
    // 沿途目录也不能是符号链接
    const parts = rel.split("/");
    let cur = resolve(entryDir);
    for (const part of parts) {
      cur = join(cur, part);
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) throw new Error(`不允许符号链接：${abs}`);
    }
    const stat = lstatSync(abs);
    if (!stat.isFile()) throw new Error(`不是普通文件：${abs}`);
    if (stat.size > FILE_LIMIT) throw new Error(`文件超过 1 MB：${rel}`);
    total += stat.size;
    if (total > SOURCE_LIMIT) throw new Error(`包总大小超过 20 MB：${entryDir}`);
    const data = readFileSync(abs);
    entries.push({
      name: rel,
      data,
      executable: (stat.mode & 0o100) !== 0,
    });
  }
  return entries;
}

function writeAtomic(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, filePath);
}

function resolveUpdatedAt(repoDir, sourceIndex, explicit) {
  if (explicit) return explicit;
  if (typeof sourceIndex.updatedAt === "string" && sourceIndex.updatedAt.trim()) {
    return sourceIndex.updatedAt.trim();
  }
  if (existsSync(join(repoDir, ".git"))) {
    try {
      const out = execFileSync("git", ["-C", repoDir, "log", "-1", "--format=%cI"], {
        encoding: "utf8",
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
      }).trim();
      if (out) return out;
    } catch { /* 非 git 提交状态回退固定时间 */ }
  }
  return "1970-01-01T00:00:00Z";
}

function writeHashedIcon(outDir, entryDir, iconRel) {
  if (typeof iconRel !== "string" || !ICON_EXT_RE.test(iconRel)) return undefined;
  const safeIcon = safeRelPath(iconRel, "图标");
  const abs = resolve(entryDir, safeIcon);
  if (!abs.startsWith(resolve(entryDir) + sep) || !existsSync(abs)) return undefined;
  const stat = lstatSync(abs);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`图标不能是符号链接：${abs}`);
  if (stat.size > FILE_LIMIT) throw new Error(`图标超过 1 MB：${safeIcon}`);
  const bytes = readFileSync(abs);
  const hash = sha256Hex(bytes);
  const ext = extname(safeIcon).toLowerCase();
  const relOut = `icons/${hash}${ext}`;
  const outPath = join(outDir, relOut);
  if (!existsSync(outPath)) writeAtomic(outPath, bytes);
  return relOut;
}

export function buildMarket(repoDir, outDir, options = {}) {
  const absRepo = resolve(repoDir);
  const absOut = resolve(outDir);
  const indexPath = join(absRepo, "index.json");
  if (!existsSync(indexPath)) throw new Error(`找不到仓库索引：${indexPath}`);
  const sourceIndex = JSON.parse(readFileSync(indexPath, "utf8"));
  if (!isObject(sourceIndex) || !Array.isArray(sourceIndex.plugins) || (sourceIndex.apps !== undefined && !Array.isArray(sourceIndex.apps))) {
    throw new Error("插件仓库 index.json 格式无效");
  }

  let privateKey;
  if (options.key) {
    const pem = options.key.includes("-----BEGIN") ? options.key : readFileSync(resolve(options.key), "utf8");
    privateKey = createPrivateKey(pem);
    if (privateKey.asymmetricKeyType !== "ed25519") {
      throw new Error(`签名密钥必须是 Ed25519 私钥，当前是：${privateKey.asymmetricKeyType}`);
    }
  }

  mkdirSync(absOut, { recursive: true });
  const plugins = [];
  const seenPlugins = new Set();

  for (const item of sourceIndex.plugins) {
    if (!isObject(item) || typeof item.id !== "string" || !VALID_ID.test(item.id)) {
      throw new Error(`插件条目 id 无效：${String(item?.id)}`);
    }
    if (seenPlugins.has(item.id)) throw new Error(`重复的插件 id：${item.id}`);
    seenPlugins.add(item.id);
    const relPath = safeRelPath(item.path ?? item.id, "插件路径");
    const entryDir = resolve(absRepo, relPath);
    if (!entryDir.startsWith(absRepo + sep)) throw new Error(`插件路径越界：${relPath}`);

    const manifestPath = join(entryDir, "plugin.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (!isObject(manifest) || typeof manifest.version !== "string" || !manifest.version) {
      throw new Error(`插件 ${item.id} 缺少有效的 plugin.json version`);
    }
    const hobExt = isObject(manifest.extensions) && isObject(manifest.extensions["com.hob.plugins"])
      ? manifest.extensions["com.hob.plugins"]
      : undefined;
    const providers = Array.isArray(hobExt?.providers) ? hobExt.providers : [];
    const avatarSeries = Array.isArray(hobExt?.avatarSeries) ? hobExt.avatarSeries : [];

    const mcpPath = join(entryDir, "mcp.json");
    let mcp;
    if (existsSync(mcpPath)) {
      const mcpStat = lstatSync(mcpPath);
      if (mcpStat.isSymbolicLink() || !mcpStat.isFile()) throw new Error(`mcp.json 不能是符号链接：${item.id}`);
      mcp = JSON.parse(readFileSync(mcpPath, "utf8"));
      if (!isObject(mcp) || !isObject(mcp.mcpServers)) {
        throw new Error(`插件 ${item.id} 的 mcp.json 无效`);
      }
    } else if (providers.length === 0 && avatarSeries.length === 0) {
      throw new Error(`插件 ${item.id} 缺少 mcp.json`);
    }

    const declaredFiles = item.files === undefined ? undefined : Array.isArray(item.files) ? item.files : (() => { throw new Error(`插件 ${item.id} files 字段无效`); })();
    const entries = collectPackageEntries(entryDir, declaredFiles);
    if (!entries.some((e) => e.name === "plugin.json")) {
      throw new Error(`插件 ${item.id} 的文件清单缺少 plugin.json`);
    }
    const zip = buildDeterministicZip(entries);
    const sha256 = sha256Hex(zip);
    const versionSeg = safeVersionSegment(manifest.version, item.id);
    const pkgRel = `packages/${item.id}/${versionSeg}-${sha256.slice(0, 12)}.zip`;
    const pkgPath = join(absOut, pkgRel);
    if (!existsSync(pkgPath)) writeAtomic(pkgPath, zip);

    const icon = writeHashedIcon(absOut, entryDir, hobExt?.icon);
    plugins.push({
      id: item.id,
      manifest,
      ...(mcp !== undefined ? { mcp } : {}),
      ...(icon ? { icon } : {}),
      package: pkgRel,
      sha256,
      size: zip.length,
    });
  }

  const apps = [];
  const seenApps = new Set();
  for (const item of sourceIndex.apps ?? []) {
    if (!isObject(item) || typeof item.id !== "string" || !VALID_ID.test(item.id)) {
      throw new Error(`应用条目 id 无效：${String(item?.id)}`);
    }
    if (seenApps.has(item.id)) throw new Error(`重复的应用 id：${item.id}`);
    seenApps.add(item.id);
    const relPath = safeRelPath(item.path ?? `apps/${item.id}`, "应用路径");
    const entryDir = resolve(absRepo, relPath);
    if (!entryDir.startsWith(absRepo + sep)) throw new Error(`应用路径越界：${relPath}`);

    const manifest = JSON.parse(readFileSync(join(entryDir, "app.json"), "utf8"));
    if (!isObject(manifest) || manifest.id !== item.id || typeof manifest.version !== "string" || !manifest.version) {
      throw new Error(`应用 ${item.id} 缺少有效的 app.json`);
    }

    const declaredFiles = item.files === undefined ? undefined : Array.isArray(item.files) ? item.files : (() => { throw new Error(`应用 ${item.id} files 字段无效`); })();
    const entries = collectPackageEntries(entryDir, declaredFiles);
    if (!entries.some((e) => e.name === "app.json")) {
      throw new Error(`应用 ${item.id} 的文件清单缺少 app.json`);
    }
    const zip = buildDeterministicZip(entries);
    const sha256 = sha256Hex(zip);
    const versionSeg = safeVersionSegment(manifest.version, item.id);
    const pkgRel = `packages/apps/${item.id}/${versionSeg}-${sha256.slice(0, 12)}.zip`;
    const pkgPath = join(absOut, pkgRel);
    if (!existsSync(pkgPath)) writeAtomic(pkgPath, zip);

    const icon = writeHashedIcon(absOut, entryDir, manifest.icon);
    apps.push({
      id: item.id,
      manifest,
      ...(icon ? { icon } : {}),
      package: pkgRel,
      sha256,
      size: zip.length,
    });
  }

  const indexObj = {
    format: 1,
    name: typeof sourceIndex.name === "string" && sourceIndex.name.trim() ? sourceIndex.name.trim() : "Hob 官方",
    updatedAt: resolveUpdatedAt(absRepo, sourceIndex, options.updatedAt),
    plugins,
    apps,
  };
  const indexBytes = Buffer.from(`${JSON.stringify(indexObj)}\n`, "utf8");
  writeAtomic(join(absOut, "index.json"), indexBytes);

  if (privateKey) {
    const signature = sign(null, indexBytes, privateKey).toString("base64");
    writeAtomic(join(absOut, "index.json.sig"), `${signature}\n`);
  }

  return indexObj;
}

function parseCli(argv) {
  const positionals = [];
  let key;
  let updatedAt;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--key" && argv[i + 1]) {
      key = argv[++i];
    } else if (arg.startsWith("--key=")) {
      key = arg.slice("--key=".length);
    } else if (arg === "--updated-at" && argv[i + 1]) {
      updatedAt = argv[++i];
    } else if (arg.startsWith("--updated-at=")) {
      updatedAt = arg.slice("--updated-at=".length);
    } else if (arg.startsWith("-")) {
      throw new Error(`未知参数：${arg}`);
    } else {
      positionals.push(arg);
    }
  }
  if (positionals.length < 2) {
    throw new Error("用法：node scripts/build-market.mjs <插件仓库目录> <输出目录> [--key <Ed25519 私钥 PEM>]");
  }
  return { repoDir: positionals[0], outDir: positionals[1], key, updatedAt };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);
if (isMain) {
  try {
    const { repoDir, outDir, key, updatedAt } = parseCli(process.argv.slice(2));
    const result = buildMarket(repoDir, outDir, { key, updatedAt });
    console.log(`已生成市场目录：${result.plugins.length} 个插件、${result.apps.length} 个应用 → ${resolve(outDir)}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
