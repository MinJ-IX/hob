import { spawn } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import { isIP, type Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { PassThrough, Readable, type Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
import { connect as tlsConnect, type PeerCertificate } from "node:tls";
import type {
  BackupArchiveInfo,
  BackupS3Target,
  BackupSettings,
  BackupSftpTarget,
  BackupTestResult,
  BackupWebdavTarget,
} from "../../shared/types.ts";
import { parseBackupFilename } from "./backup-retention.ts";
import { killProcessGroup } from "./shell.ts";

export interface BackupTarget {
  put(archiveName: string, localFilePath: string): Promise<void>;
  putStream(archiveName: string, stream: Readable): Promise<{ size: number }>;
  list(): Promise<BackupArchiveInfo[]>;
  get(archiveName: string, localDestPath: string): Promise<void>;
  getStream(archiveName: string): Promise<Readable>;
  delete(archiveName: string): Promise<void>;
  test(): Promise<BackupTestResult>;
}

const SAFE_ARCHIVE_NAME_RE = /^[A-Za-z0-9._-]+$/;

function assertSafeArchiveName(name: string): string {
  const clean = name.trim();
  if (!clean || clean === "." || clean === ".." || !SAFE_ARCHIVE_NAME_RE.test(clean)) {
    throw new Error(`非法的备份文件名：${name}`);
  }
  return clean;
}

function expandHome(raw: string): string {
  if (raw === "~") return homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return join(homedir(), raw.slice(2));
  return raw;
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return !rel || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function resolveWithExistingAncestor(targetPath: string): string {
  const abs = resolve(targetPath);
  const parts: string[] = [];
  let cursor = abs;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    parts.unshift(cursor.slice(parent.length).replace(/^[/\\]+/, ""));
    cursor = parent;
  }
  let base = cursor;
  try {
    base = realpathSync(cursor);
  } catch {
    base = resolve(cursor);
  }
  return parts.length ? join(base, ...parts) : base;
}

function countStreamBytes(stream: Readable, onBytes: (n: number) => void): Readable {
  const counter = new PassThrough();
  stream.on("data", (chunk: Buffer) => onBytes(chunk.length));
  stream.on("error", (err) => counter.destroy(err));
  stream.pipe(counter);
  return counter;
}

/**
 * 校验本地备份目录：必须是绝对路径（可含 ~/），且不能是 HOB_HOME 本身、其内部目录或它的上级目录。
 */
export function validateLocalBackupPath(rawPath: string, home: string): string {
  const expanded = expandHome(rawPath.trim());
  if (!expanded || !isAbsolute(expanded)) {
    throw new Error("备份目录必须填写绝对路径（如 /var/backups/hob）。");
  }
  const candidate = resolve(expanded);
  if (existsSync(candidate)) {
    let isDir = false;
    try { isDir = statSync(candidate).isDirectory(); } catch { isDir = false; }
    if (!isDir) throw new Error(`备份路径不是文件夹：${candidate}`);
  }
  const realTarget = resolveWithExistingAncestor(candidate);
  const realHome = resolveWithExistingAncestor(home);
  if (isInside(realHome, realTarget)) {
    throw new Error("不能把备份目录设在 Hob 数据目录内，否则数据损坏时会一起丢失。");
  }
  if (isInside(realTarget, realHome)) {
    throw new Error("备份目录范围过大（包含 Hob 数据目录），请指定数据目录以外的专用目录。");
  }
  return candidate;
}

export function createLocalBackupTarget(rawPath: string, home: string): BackupTarget {
  const dir = validateLocalBackupPath(rawPath, home);
  return {
    async putStream(archiveName, stream) {
      const name = assertSafeArchiveName(archiveName);
      mkdirSync(dir, { recursive: true });
      const part = join(dir, `${name}.part.${process.pid}.${Date.now()}`);
      const dest = join(dir, name);
      let size = 0;
      try {
        await pipeline(
          countStreamBytes(stream, (n) => { size += n; }),
          createWriteStream(part, { mode: 0o600 }),
        );
        renameSync(part, dest);
        return { size };
      } catch (error) {
        rmSync(part, { force: true });
        throw error;
      }
    },
    async put(archiveName, localFilePath) {
      await this.putStream(archiveName, createReadStream(localFilePath));
    },
    async list() {
      if (!existsSync(dir)) return [];
      const out: BackupArchiveInfo[] = [];
      for (const name of readdirSync(dir)) {
        const parsed = parseBackupFilename(name);
        if (!parsed) continue;
        try {
          const st = statSync(join(dir, name));
          if (!st.isFile()) continue;
          out.push({
            name,
            size: st.size,
            createdAt: parsed.date.toISOString(),
            encrypted: parsed.encrypted,
            preRestore: parsed.preRestore,
          });
        } catch {
          // 并发删除时跳过
        }
      }
      return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.name.localeCompare(a.name));
    },
    async getStream(archiveName) {
      const name = assertSafeArchiveName(archiveName);
      const src = join(dir, name);
      if (!existsSync(src)) throw new Error(`找不到备份文件：${name}`);
      return createReadStream(src);
    },
    async get(archiveName, localDestPath) {
      const name = assertSafeArchiveName(archiveName);
      const src = join(dir, name);
      if (!existsSync(src)) throw new Error(`找不到备份文件：${name}`);
      mkdirSync(dirname(localDestPath), { recursive: true });
      const tmp = `${localDestPath}.${process.pid}.${Date.now()}.tmp`;
      try {
        copyFileSync(src, tmp);
        renameSync(tmp, localDestPath);
      } catch (error) {
        rmSync(tmp, { force: true });
        throw error;
      }
    },
    async delete(archiveName) {
      const name = assertSafeArchiveName(archiveName);
      if (!parseBackupFilename(name)) throw new Error(`只能删除 Hob 备份文件：${name}`);
      rmSync(join(dir, name), { force: true });
    },
    async test() {
      try {
        mkdirSync(dir, { recursive: true });
        const probe = join(dir, `.hob-backup-test-${process.pid}-${Date.now()}.tmp`);
        writeFileSync(probe, "hob-backup-test\n", { mode: 0o600 });
        const listed = readdirSync(dir);
        if (!listed.includes(probe.split(sep).pop()!)) {
          throw new Error("写入测试文件后未能从目录中列出。");
        }
        rmSync(probe, { force: true });
        const archives = await this.list();
        return { ok: true, archiveCount: archives.length };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

/* ---------------- SFTP / SSH 目标 ---------------- */

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function validateSftpConfig(cfg: BackupSftpTarget): { host: string; port: number; user: string; remoteDir: string } {
  const host = cfg.host.trim();
  const user = cfg.user.trim();
  const remoteDir = cfg.remoteDir.trim();
  const port = cfg.port || 22;
  if (!host || /[\s\0]/.test(host)) throw new Error("SSH 主机地址无效。");
  if (!user || /[\s\0]/.test(user)) throw new Error("SSH 用户名无效。");
  if (!remoteDir || /[\r\n\0]/.test(remoteDir)) throw new Error("远端备份目录无效。");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("SSH 端口无效。");
  return { host, port, user, remoteDir };
}

export function sshFingerprintFromKey(keyTypeAndBase64: string): string {
  const parts = keyTypeAndBase64.trim().split(/\s+/);
  const b64 = parts.length >= 2 ? parts[1]! : parts[0]!;
  const digest = createHash("sha256").update(Buffer.from(b64, "base64")).digest("base64").replace(/=+$/, "");
  return `SHA256:${digest}`;
}

export async function probeSshHostKey(
  host: string,
  port = 22,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ fingerprint: string; hostKey: string }> {
  const cleanHost = host.trim();
  if (!cleanHost || /[\s\0]/.test(cleanHost)) throw new Error("SSH 主机地址无效。");
  const args = ["-p", String(port), "-T", "5", cleanHost];
  const output = await new Promise<string>((resolve, reject) => {
    const child = spawn("ssh-keyscan", args, { env, stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => stdout.push(c));
    child.stderr.on("data", (c: Buffer) => stderr.push(c));
    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      const text = Buffer.concat(stdout).toString("utf8");
      if (code === 0 && text.trim()) resolve(text);
      else reject(new Error(Buffer.concat(stderr).toString("utf8").trim() || `ssh-keyscan 退出码 ${code}`));
    });
  });
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 3) continue;
    const hostKey = `${parts[1]} ${parts[2]}`;
    return { fingerprint: sshFingerprintFromKey(hostKey), hostKey };
  }
  throw new Error(`未能获取 ${cleanHost}:${port} 的 SSH 主机公钥。`);
}

export interface SftpTargetOptions {
  config: BackupSftpTarget;
  password?: string;
  privateKey?: string;
  env?: NodeJS.ProcessEnv;
}

export function createSftpBackupTarget(options: SftpTargetOptions): BackupTarget {
  const { config, password, privateKey } = options;
  const envBase = options.env ?? process.env;
  const { host, port, user, remoteDir } = validateSftpConfig(config);

  const buildSshContext = () => {
    if (!config.hostFingerprint) {
      throw new Error("尚未确认 SSH 主机指纹，请先在设置中测试连接并确认指纹。");
    }
    const auth = config.auth;
    if (auth === "key" && !privateKey) throw new Error("未配置 SSH 私钥。");
    if (auth === "password" && !password) throw new Error("未配置 SSH 密码。");

    const stage = mkdtempSync(join(tmpdir(), "hob-ssh-"));
    const args: string[] = [
      "-p",
      String(port),
      "-o",
      "ConnectTimeout=15",
      "-o",
      "ServerAliveInterval=15",
    ];
    if (config.hostKey) {
      const knownHosts = join(stage, "known_hosts");
      const hostEntries = port === 22
        ? `${host} ${config.hostKey}\n`
        : `[${host}]:${port} ${config.hostKey}\n${host} ${config.hostKey}\n`;
      writeFileSync(knownHosts, hostEntries, { mode: 0o600 });
      chmodSync(knownHosts, 0o600);
      args.push("-o", "StrictHostKeyChecking=yes", "-o", `UserKnownHostsFile=${knownHosts}`);
    } else {
      args.push("-o", "StrictHostKeyChecking=yes");
    }

    const childEnv: NodeJS.ProcessEnv = { ...envBase };
    if (auth === "key" && privateKey) {
      const keyPath = join(stage, "id_key");
      const normalizedKey = privateKey.endsWith("\n") ? privateKey : `${privateKey}\n`;
      writeFileSync(keyPath, normalizedKey, { mode: 0o600 });
      chmodSync(keyPath, 0o600);
      args.push("-i", keyPath, "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes");
    } else if (auth === "password" && password) {
      const askpass = join(stage, "askpass.sh");
      writeFileSync(askpass, "#!/bin/sh\nprintf '%s\\n' \"$HOB_SSH_ASKPASS_SECRET\"\n", { mode: 0o700 });
      chmodSync(askpass, 0o700);
      args.push("-o", "PubkeyAuthentication=no");
      childEnv.HOB_SSH_ASKPASS_SECRET = password;
      childEnv.SSH_ASKPASS = askpass;
      childEnv.SSH_ASKPASS_REQUIRE = "force";
      childEnv.DISPLAY = childEnv.DISPLAY || ":0";
    }

    args.push(`${user}@${host}`);
    return {
      stage,
      args,
      childEnv,
      // 密码模式在 POSIX 上脱离控制终端（setsid），兼容不支持 SSH_ASKPASS_REQUIRE=force 的旧版 OpenSSH，避免尝试读取 /dev/tty 阻塞。
      detachFromTty: auth === "password" && process.platform !== "win32",
    };
  };

  const runSsh = async (
    remoteCommand: string,
    io?: { stdinStream?: Readable; stdoutFile?: string },
  ): Promise<string> => {
    const ctx = buildSshContext();
    try {
      return await new Promise<string>((resolvePromise, reject) => {
        let settled = false;
        const doneResolve = (value: string) => {
          if (settled) return;
          settled = true;
          resolvePromise(value);
        };
        const doneReject = (error: Error) => {
          if (settled) return;
          settled = true;
          reject(error);
        };

        const child = spawn("ssh", [...ctx.args, remoteCommand], {
          env: ctx.childEnv,
          detached: ctx.detachFromTty,
          stdio: [io?.stdinStream ? "pipe" : "ignore", "pipe", "pipe"],
        });
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let outStream: ReturnType<typeof createWriteStream> | undefined;
        let outPromise: Promise<void> | undefined;

        if (io?.stdoutFile && child.stdout) {
          outStream = createWriteStream(io.stdoutFile, { mode: 0o600 });
          outPromise = pipeline(child.stdout, outStream);
        } else {
          child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
        }
        child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
        child.on("error", (err) => doneReject(new Error(`执行 ssh 失败：${err.message}`)));

        if (io?.stdinStream && child.stdin) {
          io.stdinStream.on("error", (err) => {
            killProcessGroup(child, "SIGTERM");
            doneReject(err);
          });
          child.stdin.on("error", () => {
            // ssh 提前退出时忽略 EPIPE，交给 close 处理 stderr
          });
          io.stdinStream.pipe(child.stdin);
        }

        child.on("close", (code) => {
          const finish = async () => {
            if (outPromise) await outPromise.catch(() => undefined);
            if (code === 0) {
              doneResolve(Buffer.concat(stdoutChunks).toString("utf8"));
            } else {
              const errText = Buffer.concat(stderrChunks).toString("utf8").trim();
              doneReject(new Error(errText || `SSH 命令失败（退出码 ${code}）。`));
            }
          };
          void finish();
        });
      });
    } finally {
      rmSync(ctx.stage, { recursive: true, force: true });
    }
  };

  const remotePath = (name: string) => {
    const base = remoteDir === "/" ? "" : remoteDir.replace(/\/+$/, "");
    return `${base}/${name}`;
  };

  return {
    async putStream(archiveName, stream) {
      const name = assertSafeArchiveName(archiveName);
      const part = remotePath(`${name}.part.${process.pid}`);
      const dest = remotePath(name);
      let size = 0;
      const counted = countStreamBytes(stream, (n) => { size += n; });
      await runSsh(`mkdir -p ${shQuote(remoteDir)} && cat > ${shQuote(part)} && mv ${shQuote(part)} ${shQuote(dest)}`, {
        stdinStream: counted,
      });
      return { size };
    },
    async put(archiveName, localFilePath) {
      await this.putStream(archiveName, createReadStream(localFilePath));
    },
    async list() {
      const output = await runSsh(`mkdir -p ${shQuote(remoteDir)} && ls -la ${shQuote(remoteDir)}`);
      const out: BackupArchiveInfo[] = [];
      for (const line of output.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("total ")) continue;
        const parts = trimmed.split(/\s+/);
        if (parts.length < 9) continue;
        const name = parts.slice(8).join(" ");
        const parsed = parseBackupFilename(name);
        if (!parsed) continue;
        const size = Number(parts[4]);
        out.push({
          name,
          size: Number.isFinite(size) ? size : 0,
          createdAt: parsed.date.toISOString(),
          encrypted: parsed.encrypted,
          preRestore: parsed.preRestore,
        });
      }
      return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.name.localeCompare(a.name));
    },
    async getStream(archiveName) {
      const name = assertSafeArchiveName(archiveName);
      const ctx = buildSshContext();
      const child = spawn("ssh", [...ctx.args, `cat ${shQuote(remotePath(name))}`], {
        env: ctx.childEnv,
        detached: ctx.detachFromTty,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const out = new PassThrough();
      const stderrChunks: Buffer[] = [];
      let childExited = false;
      let cleaned = false;
      const cleanupStage = () => {
        if (cleaned) return;
        cleaned = true;
        try {
          rmSync(ctx.stage, { recursive: true, force: true });
        } catch {
          // 忽略临时目录清理异常
        }
      };

      child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
      child.stdout?.on("data", (chunk: Buffer) => {
        if (out.destroyed) return;
        if (!out.write(chunk)) {
          child.stdout?.pause();
          out.once("drain", () => {
            if (!out.destroyed) child.stdout?.resume();
          });
        }
      });
      child.once("error", (err) => {
        childExited = true;
        cleanupStage();
        if (!out.destroyed) out.destroy(err);
      });
      child.once("close", (code) => {
        childExited = true;
        cleanupStage();
        if (out.destroyed) return;
        if (code === 0) out.end();
        else out.destroy(new Error(Buffer.concat(stderrChunks).toString("utf8").trim() || `SSH 下载失败（退出码 ${code}）。`));
      });
      out.once("close", () => {
        if (!childExited && child.exitCode === null && child.signalCode === null) {
          killProcessGroup(child, "SIGTERM");
        }
        cleanupStage();
      });
      return out;
    },
    async get(archiveName, localDestPath) {
      const name = assertSafeArchiveName(archiveName);
      mkdirSync(dirname(localDestPath), { recursive: true });
      const tmp = `${localDestPath}.${process.pid}.${Date.now()}.tmp`;
      try {
        await runSsh(`cat ${shQuote(remotePath(name))}`, { stdoutFile: tmp });
        renameSync(tmp, localDestPath);
      } catch (error) {
        rmSync(tmp, { force: true });
        throw error;
      }
    },
    async delete(archiveName) {
      const name = assertSafeArchiveName(archiveName);
      if (!parseBackupFilename(name)) throw new Error(`只能删除 Hob 备份文件：${name}`);
      await runSsh(`rm -f ${shQuote(remotePath(name))}`);
    },
    async test() {
      try {
        if (!config.hostFingerprint) {
          const probed = await probeSshHostKey(host, port, envBase);
          return {
            ok: false,
            error: `需要确认 SSH 主机指纹：${probed.fingerprint}`,
            needsHostTrust: probed,
          };
        }
        try {
          const probed = await probeSshHostKey(host, port, envBase);
          if (probed.fingerprint !== config.hostFingerprint) {
            return {
              ok: false,
              error: `SSH 主机指纹不匹配（期望 ${config.hostFingerprint}，实际 ${probed.fingerprint}），已拒绝连接。`,
            };
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          if (msg.includes("指纹不匹配")) throw error;
        }

        const probeName = `.hob-backup-test-${process.pid}-${Date.now()}.tmp`;
        const probeRemote = remotePath(probeName);
        try {
          await runSsh(`mkdir -p ${shQuote(remoteDir)} && cat > ${shQuote(probeRemote)}`, {
            stdinStream: Readable.from([Buffer.from("hob-backup-test\n")]),
          });
          const listing = await runSsh(`ls -la ${shQuote(remoteDir)}`);
          if (!listing.includes(probeName)) {
            throw new Error("写入测试文件后未能在远端目录列出。");
          }
        } finally {
          await runSsh(`rm -f ${shQuote(probeRemote)}`).catch(() => undefined);
        }
        const archives = await this.list();
        return { ok: true, archiveCount: archives.length };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

/* ---------------- S3 兼容存储目标（fetch + SigV4 + 流式分片上传） ---------------- */

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeS3Path(key: string): string {
  return key.split("/").map((seg) => encodeRfc3986(seg)).join("/");
}

function formatAmzDates(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString();
  const dateStamp = iso.slice(0, 10).replace(/-/g, "");
  const amzDate = `${dateStamp}T${iso.slice(11, 19).replace(/:/g, "")}Z`;
  return { amzDate, dateStamp };
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'");
}

function xmlTag(block: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(block);
  return match ? decodeXmlEntities(match[1]!.trim()) : undefined;
}

export interface S3TargetOptions {
  config: BackupS3Target;
  accessKey: string;
  secretKey: string;
  fetchImpl?: typeof fetch;
  multipartThresholdBytes?: number;
  multipartPartBytes?: number;
}

const DEFAULT_MULTIPART_THRESHOLD = 16 * 1024 * 1024;
const DEFAULT_MULTIPART_PART = 8 * 1024 * 1024;

/** objects、removeObject 不管是不是备份文件，给文件存储用；备份那边的 list、delete 只认备份文件名。 */
export function createS3BackupTarget(options: S3TargetOptions): BackupTarget & { objects(): AsyncGenerator<{ name: string; size: number }>; removeObject(name: string): Promise<void> } {
  const { config, accessKey, secretKey } = options;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const multipartThreshold = options.multipartThresholdBytes ?? DEFAULT_MULTIPART_THRESHOLD;
  const partSize = options.multipartPartBytes ?? DEFAULT_MULTIPART_PART;

  const rawEndpoint = config.endpoint.trim().replace(/\/+$/, "");
  if (!rawEndpoint) throw new Error("请填写 S3 Endpoint。");
  let parsedEndpoint: URL;
  try {
    parsedEndpoint = new URL(rawEndpoint);
  } catch {
    throw new Error(`S3 Endpoint 格式无效：${rawEndpoint}`);
  }
  if (parsedEndpoint.protocol !== "http:" && parsedEndpoint.protocol !== "https:") {
    throw new Error("S3 Endpoint 必须以 http:// 或 https:// 开头。");
  }

  const bucket = config.bucket.trim();
  if (!bucket || bucket.includes("/")) throw new Error("请填写有效的 S3 Bucket 名称。");
  const region = config.region.trim() || "us-east-1";
  const cleanPrefix = config.prefix.trim().replace(/^\/+/, "");
  const prefix = cleanPrefix && !cleanPrefix.endsWith("/") ? `${cleanPrefix}/` : cleanPrefix;

  if (!accessKey.trim() || !secretKey.trim()) {
    throw new Error("未配置 S3 Access Key 或 Secret Key。");
  }

  const baseEndpointPath = parsedEndpoint.pathname.replace(/\/+$/, "");

  const signedFetch = async (
    method: string,
    objectKey: string,
    queryParams: Array<[string, string]> = [],
    body?: Buffer,
    extraHeaders: Record<string, string> = {},
  ): Promise<Response> => {
    const keyPart = objectKey ? `/${encodeS3Path(objectKey)}` : "";
    const pathname = `${baseEndpointPath}/${encodeRfc3986(bucket)}${keyPart}`;
    const sortedQuery = [...queryParams].sort(([ak, av], [bk, bv]) => {
      const k1 = encodeRfc3986(ak);
      const k2 = encodeRfc3986(bk);
      return k1 === k2 ? encodeRfc3986(av).localeCompare(encodeRfc3986(bv)) : k1.localeCompare(k2);
    });
    const canonicalQuery = sortedQuery.map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`).join("&");
    const targetUrl = `${parsedEndpoint.origin}${pathname}${canonicalQuery ? `?${canonicalQuery}` : ""}`;

    const now = new Date();
    const { amzDate, dateStamp } = formatAmzDates(now);
    const payloadHash = sha256Hex(body ?? Buffer.alloc(0));

    const headerMap: Record<string, string> = {
      host: parsedEndpoint.host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
    };
    for (const [k, v] of Object.entries(extraHeaders)) {
      headerMap[k.toLowerCase()] = v.trim();
    }
    const sortedHeaderNames = Object.keys(headerMap).sort();
    const canonicalHeaders = sortedHeaderNames.map((k) => `${k}:${headerMap[k]}\n`).join("");
    const signedHeaders = sortedHeaderNames.join(";");

    const canonicalRequest = [
      method.toUpperCase(),
      pathname,
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");

    const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join("\n");

    const kDate = hmacSha256(`AWS4${secretKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, region);
    const kService = hmacSha256(kRegion, "s3");
    const kSigning = hmacSha256(kService, "aws4_request");
    const signature = hmacSha256(kSigning, stringToSign).toString("hex");

    const headers: Record<string, string> = {
      "x-amz-date": amzDate,
      "x-amz-content-sha256": payloadHash,
      Authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
      ...extraHeaders,
    };

    // 只限等回应的时间：大文件的内容可以下很久，中途断流由 undici 自己的超时管
    const waiting = new AbortController();
    const timer = setTimeout(() => waiting.abort(new Error("S3 两分钟没有回应。")), 120_000);
    const response = await fetchImpl(targetUrl, {
      method,
      headers,
      body: body ? new Uint8Array(body) : undefined,
      signal: waiting.signal,
    }).finally(() => clearTimeout(timer));
    if (!response.ok) {
      const errBody = await response.text().catch(() => "");
      const code = xmlTag(errBody, "Code");
      const msg = xmlTag(errBody, "Message");
      const detail = [code, msg].filter(Boolean).join(": ") || errBody.slice(0, 200);
      throw new Error(`S3 请求失败（HTTP ${response.status}）${detail ? `：${detail}` : ""}`);
    }
    return response;
  };

  const putSingleObject = async (key: string, data: Buffer) => {
    await signedFetch("PUT", key, [], data, { "content-type": "application/octet-stream" });
  };

  return {
    async putStream(archiveName, stream) {
      const name = assertSafeArchiveName(archiveName);
      const key = `${prefix}${name}`;

      let pendingChunks: Buffer[] = [];
      let pendingLen = 0;
      let totalSize = 0;
      let uploadId: string | undefined;
      const parts: Array<{ partNumber: number; etag: string }> = [];
      let nextPartNumber = 1;

      const flushPendingAsPart = async (buf: Buffer) => {
        if (!uploadId) {
          const createRes = await signedFetch("POST", key, [["uploads", ""]]);
          const createXml = await createRes.text();
          uploadId = xmlTag(createXml, "UploadId");
          if (!uploadId) throw new Error("S3 分片上传初始化失败：响应缺少 UploadId。");
        }
        const partNumber = nextPartNumber++;
        const partRes = await signedFetch(
          "PUT",
          key,
          [["partNumber", String(partNumber)], ["uploadId", uploadId]],
          buf,
        );
        const etag = partRes.headers.get("etag") ?? `"part-${partNumber}"`;
        parts.push({ partNumber, etag });
      };

      const takeExact = (size: number): Buffer => {
        const merged = pendingChunks.length === 1 ? pendingChunks[0]! : Buffer.concat(pendingChunks);
        const head = merged.subarray(0, size);
        const rest = merged.subarray(size);
        pendingChunks = rest.length ? [rest] : [];
        pendingLen = rest.length;
        return head;
      };

      try {
        for await (const raw of stream) {
          const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
          if (!chunk.length) continue;
          totalSize += chunk.length;
          pendingChunks.push(chunk);
          pendingLen += chunk.length;

          const currentLimit = () => (uploadId ? partSize : Math.max(partSize, multipartThreshold + 1));
          while (pendingLen >= currentLimit()) {
            const partBuf = takeExact(partSize);
            await flushPendingAsPart(partBuf);
          }
        }

        const remaining = pendingLen > 0
          ? (pendingChunks.length === 1 ? pendingChunks[0]! : Buffer.concat(pendingChunks))
          : Buffer.alloc(0);

        if (!uploadId) {
          await putSingleObject(key, remaining);
        } else {
          if (remaining.length > 0) {
            await flushPendingAsPart(remaining);
          }
          const completeXml = [
            "<CompleteMultipartUpload>",
            ...parts.map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${p.etag}</ETag></Part>`),
            "</CompleteMultipartUpload>",
          ].join("");
          await signedFetch("POST", key, [["uploadId", uploadId]], Buffer.from(completeXml, "utf8"), {
            "content-type": "application/xml",
          });
        }
        return { size: totalSize };
      } catch (error) {
        if (uploadId) {
          await signedFetch("DELETE", key, [["uploadId", uploadId]]).catch(() => undefined);
        }
        throw error;
      }
    },
    async put(archiveName, localFilePath) {
      await this.putStream(archiveName, createReadStream(localFilePath));
    },
    async *objects() {
      let continuationToken: string | undefined;
      do {
        const query: Array<[string, string]> = [["list-type", "2"]];
        if (prefix) query.push(["prefix", prefix]);
        if (continuationToken) query.push(["continuation-token", continuationToken]);
        const res = await signedFetch("GET", "", query);
        const xml = await res.text();
        const contentsRe = /<Contents>([\s\S]*?)<\/Contents>/g;
        let match: RegExpExecArray | null;
        while ((match = contentsRe.exec(xml)) !== null) {
          const block = match[1]!;
          const fullKey = xmlTag(block, "Key");
          if (!fullKey) continue;
          const name = prefix && fullKey.startsWith(prefix) ? fullKey.slice(prefix.length) : fullKey;
          if (!name || name.includes("/")) continue;
          const size = Number(xmlTag(block, "Size") ?? "0");
          yield { name, size: Number.isFinite(size) ? size : 0 };
        }
        const truncated = xmlTag(xml, "IsTruncated") === "true";
        continuationToken = truncated ? xmlTag(xml, "NextContinuationToken") : undefined;
      } while (continuationToken);
    },
    async list() {
      const out: BackupArchiveInfo[] = [];
      for await (const { name, size } of this.objects()) {
        const parsed = parseBackupFilename(name);
        if (parsed) out.push({ name, size, createdAt: parsed.date.toISOString(), encrypted: parsed.encrypted, preRestore: parsed.preRestore });
      }
      return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.name.localeCompare(a.name));
    },
    async getStream(archiveName) {
      const name = assertSafeArchiveName(archiveName);
      const res = await signedFetch("GET", `${prefix}${name}`);
      if (!res.body) {
        const buf = Buffer.from(await res.arrayBuffer());
        return Readable.from([buf]);
      }
      return Readable.fromWeb(res.body as import("node:stream/web").ReadableStream);
    },
    async get(archiveName, localDestPath) {
      const stream = await this.getStream(archiveName);
      mkdirSync(dirname(localDestPath), { recursive: true });
      const tmp = `${localDestPath}.${process.pid}.${Date.now()}.tmp`;
      try {
        await pipeline(stream, createWriteStream(tmp, { mode: 0o600 }));
        renameSync(tmp, localDestPath);
      } catch (error) {
        rmSync(tmp, { force: true });
        throw error;
      }
    },
    async delete(archiveName) {
      const name = assertSafeArchiveName(archiveName);
      if (!parseBackupFilename(name)) throw new Error(`只能删除 Hob 备份文件：${name}`);
      await signedFetch("DELETE", `${prefix}${name}`);
    },
    async removeObject(name) {
      await signedFetch("DELETE", `${prefix}${assertSafeArchiveName(name)}`);
    },
    async test() {
      try {
        const probeName = `.hob-backup-test-${process.pid}-${Date.now()}.tmp`;
        const probeKey = `${prefix}${probeName}`;
        await putSingleObject(probeKey, Buffer.from("hob-backup-test\n"));
        try {
          const query: Array<[string, string]> = [["list-type", "2"]];
          if (prefix) query.push(["prefix", prefix]);
          const listRes = await signedFetch("GET", "", query);
          const xml = await listRes.text();
          if (!xml.includes(probeKey)) {
            throw new Error("写入测试对象后未能在 S3 列表中找到。");
          }
        } finally {
          await signedFetch("DELETE", probeKey).catch(() => undefined);
        }
        const archives = await this.list();
        return { ok: true, archiveCount: archives.length };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

/* ---------------- WebDAV 目标（node:http / node:https，RFC 4918） ---------------- */

const WEBDAV_MAX_REDIRECTS = 5;
const WEBDAV_DEFAULT_TIMEOUT_MS = 120_000;
const WEBDAV_PROPFIND_BODY = Buffer.from(
  [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<D:propfind xmlns:D="DAV:">',
    "  <D:prop>",
    "    <D:getcontentlength/>",
    "    <D:getlastmodified/>",
    "    <D:resourcetype/>",
    "  </D:prop>",
    "</D:propfind>",
  ].join("\n"),
  "utf8",
);

const TLS_CERT_ERROR_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "CERT_UNTRUSTED",
  "CERT_REJECTED",
]);

export function normalizeCertFingerprint(raw: string): string {
  return raw.trim().replace(/^sha256:/i, "").replace(/[^a-fA-F0-9]/g, "").toLowerCase();
}

export function formatCertFingerprint(raw: string): string {
  const hex = normalizeCertFingerprint(raw);
  if (hex.length !== 64) return raw.trim();
  return hex.toUpperCase().match(/.{2}/g)!.join(":");
}

function unbracketIpv6(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function certFingerprintFromPeer(cert: PeerCertificate): string {
  if (cert.fingerprint256) return formatCertFingerprint(cert.fingerprint256);
  if (cert.raw) {
    return formatCertFingerprint(createHash("sha256").update(cert.raw).digest("hex"));
  }
  return "";
}

function isUntrustedCertError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" && TLS_CERT_ERROR_CODES.has(code);
}

export async function probeTlsCertFingerprint(targetUrl: URL, timeoutMs = 15_000): Promise<string> {
  const port = targetUrl.port ? Number(targetUrl.port) : 443;
  const host = unbracketIpv6(targetUrl.hostname);
  return await new Promise<string>((resolve, reject) => {
    const sock = tlsConnect({
      host,
      port,
      ...(isIP(host) === 0 ? { servername: host } : {}),
      rejectUnauthorized: false,
    });
    const timer = setTimeout(() => {
      sock.destroy(new Error("获取服务器证书超时。"));
    }, timeoutMs);
    const cleanup = () => clearTimeout(timer);
    sock.once("error", (err) => {
      cleanup();
      reject(err);
    });
    sock.once("secureConnect", () => {
      cleanup();
      try {
        const cert = sock.getPeerCertificate(false);
        const fp = certFingerprintFromPeer(cert);
        sock.end();
        if (!fp) reject(new Error("未能读取服务器证书指纹。"));
        else resolve(fp);
      } catch (err) {
        sock.destroy();
        reject(err);
      }
    });
  });
}

class PinnedCertAgent extends https.Agent {
  constructor(private readonly expectedNormalizedHex: string) {
    super({ keepAlive: false });
  }

  override createConnection(
    options: http.ClientRequestArgs,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    const host = unbracketIpv6(String(options.host ?? options.hostname ?? ""));
    const port = Number(options.port) || 443;
    const sock = tlsConnect({
      host,
      port,
      ...(isIP(host) === 0 ? { servername: host } : {}),
      rejectUnauthorized: false,
    });
    const onErr = (err: Error) => {
      sock.off("secureConnect", onSecure);
      callback?.(err, sock);
    };
    const onSecure = () => {
      sock.off("error", onErr);
      try {
        const cert = sock.getPeerCertificate(false);
        const actualFp = certFingerprintFromPeer(cert);
        const actualHex = normalizeCertFingerprint(actualFp);
        if (!actualHex || actualHex !== this.expectedNormalizedHex) {
          const expectedDisplay = formatCertFingerprint(this.expectedNormalizedHex);
          const err = new Error(
            `WebDAV 服务器证书指纹不匹配（期望 ${expectedDisplay}，实际 ${actualFp || "未知"}），已拒绝连接。`,
          );
          sock.on("error", () => {});
          sock.destroy();
          callback?.(err, sock);
          return;
        }
        callback?.(null, sock);
      } catch (err) {
        sock.on("error", () => {});
        sock.destroy();
        callback?.(err instanceof Error ? err : new Error(String(err)), sock);
      }
    };
    sock.once("error", onErr);
    sock.once("secureConnect", onSecure);
    return undefined;
  }
}

export interface WebdavPropfindEntry {
  name: string;
  hrefPath: string;
  isCollection: boolean;
  size: number;
  lastModified?: string;
}

function davXmlTag(block: string, localName: string): string | undefined {
  const re = new RegExp(
    `<(?:[A-Za-z0-9_-]+:)?${localName}(?:\\s[^>]*(?<!/))?>([\\s\\S]*?)</(?:[A-Za-z0-9_-]+:)?${localName}>`,
    "i",
  );
  const match = re.exec(block);
  return match ? decodeXmlEntities(match[1]!.trim()) : undefined;
}

function safeDecodeUriPath(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function extractHrefPathname(hrefRaw: string): string {
  const trimmed = hrefRaw.trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      return safeDecodeUriPath(new URL(trimmed).pathname);
    } catch {
      // 回退到按路径字符串解析
    }
  }
  const withoutQuery = trimmed.split("?")[0]!.split("#")[0]!;
  return safeDecodeUriPath(withoutQuery);
}

export function parseWebdavPropfind(xml: string, baseDirPathname: string): WebdavPropfindEntry[] {
  const decodedBase = safeDecodeUriPath(baseDirPathname).replace(/\/+$/, "") || "/";
  const basePrefix = decodedBase === "/" ? "/" : `${decodedBase}/`;
  const out: WebdavPropfindEntry[] = [];
  const respRe = /<(?:[A-Za-z0-9_-]+:)?response(?:\s[^>]*(?<!\/))?>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?response>/gi;
  let match: RegExpExecArray | null;
  while ((match = respRe.exec(xml)) !== null) {
    const block = match[1]!;
    const hrefRaw = davXmlTag(block, "href");
    if (!hrefRaw) continue;
    const hrefPath = extractHrefPathname(hrefRaw);
    const trimmedPath = hrefPath.replace(/\/+$/, "") || "/";
    if (trimmedPath === decodedBase) continue;

    const resourceType = davXmlTag(block, "resourcetype") ?? "";
    const isCollection =
      hrefPath.endsWith("/") ||
      /<(?:[A-Za-z0-9_-]+:)?collection\b/i.test(resourceType);

    const name = trimmedPath.startsWith(basePrefix)
      ? trimmedPath.slice(basePrefix.length)
      : (trimmedPath.split("/").pop() ?? "");
    if (!name || name.includes("/")) continue;

    const rawLen = davXmlTag(block, "getcontentlength");
    const size = rawLen !== undefined && rawLen !== "" ? Number(rawLen) : 0;
    const lastModified = davXmlTag(block, "getlastmodified");

    out.push({
      name,
      hrefPath,
      isCollection,
      size: Number.isFinite(size) ? size : 0,
      ...(lastModified ? { lastModified } : {}),
    });
  }
  return out;
}

function webdavStatusError(step: string, status: number, statusMessage?: string): Error {
  if (status === 401) return new Error(`${step}失败：用户名或密码不对（HTTP 401）。`);
  if (status === 403) return new Error(`${step}失败：没有写入权限（HTTP 403）。`);
  if (status === 507) return new Error(`${step}失败：远端空间不够（HTTP 507）。`);
  if (status === 404) return new Error(`${step}失败：远端路径不存在（HTTP 404）。`);
  const detail = statusMessage ? ` ${statusMessage}` : "";
  return new Error(`${step}失败（HTTP ${status}${detail}）。`);
}

type WebdavBody =
  | { kind: "buffer"; data: Buffer }
  | { kind: "file"; path: string; size: number }
  | { kind: "chunked"; stream: Readable };

interface WebdavRequestOptions {
  step: string;
  method: string;
  url: URL;
  headers?: Record<string, string>;
  body?: WebdavBody;
  authHeader?: string;
  certFingerprint?: string;
  timeoutMs?: number;
  responseMode?: "buffer" | "stream";
}

type WebdavResponseResult =
  | { mode: "buffer"; status: number; statusMessage?: string; headers: http.IncomingHttpHeaders; body: Buffer }
  | { mode: "stream"; status: number; statusMessage?: string; headers: http.IncomingHttpHeaders; stream: Readable };

async function sendWebdavOnce(opts: {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body?: WebdavBody;
  certFingerprint?: string;
  timeoutMs: number;
  responseMode: "buffer" | "stream";
}): Promise<WebdavResponseResult> {
  const isHttps = opts.url.protocol === "https:";
  const expectedHex = opts.certFingerprint ? normalizeCertFingerprint(opts.certFingerprint) : "";
  if (opts.certFingerprint && expectedHex.length !== 64) {
    throw new Error("WebDAV 证书指纹格式无效，应为 SHA-256 十六进制字符串。");
  }
  const agent = isHttps
    ? (expectedHex ? new PinnedCertAgent(expectedHex) : false)
    : false;

  const reqHeaders: Record<string, string> = { ...opts.headers };
  if (opts.body?.kind === "buffer") {
    reqHeaders["Content-Length"] = String(opts.body.data.length);
  } else if (opts.body?.kind === "file") {
    reqHeaders["Content-Length"] = String(opts.body.size);
  } else if (opts.body?.kind === "chunked") {
    reqHeaders["Transfer-Encoding"] = "chunked";
  }

  return await new Promise<WebdavResponseResult>((resolve, reject) => {
    let settled = false;
    let sourceStream: Readable | undefined;
    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      sourceStream?.destroy();
      reject(err);
    };

    const reqOpts: https.RequestOptions = {
      method: opts.method,
      hostname: unbracketIpv6(opts.url.hostname),
      port: opts.url.port ? Number(opts.url.port) : (isHttps ? 443 : 80),
      path: `${opts.url.pathname}${opts.url.search}`,
      headers: reqHeaders,
      agent,
    };

    const transport = isHttps ? https : http;
    const req = transport.request(reqOpts, (res) => {
      const status = res.statusCode ?? 0;
      const statusMessage = res.statusMessage;
      const isRedirect = status === 301 || status === 302 || status === 307 || status === 308;

      if (opts.body?.kind === "chunked" && status >= 300) {
        // 服务器提前返回错误（如 411/501/401）时停止继续推流
        sourceStream?.unpipe(req);
        sourceStream?.destroy();
      }

      if (opts.responseMode === "stream" && !isRedirect && status >= 200 && status < 300) {
        req.setTimeout(0);
        res.setTimeout(opts.timeoutMs, () => {
          res.destroy(new Error("WebDAV 读取响应超时。"));
        });
        settled = true;
        resolve({ mode: "stream", status, statusMessage, headers: res.headers, stream: res });
        return;
      }

      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => {
        if (!isRedirect) chunks.push(chunk);
      });
      res.on("error", (err) => finishErr(err));
      res.on("end", () => {
        req.setTimeout(0);
        if (settled) return;
        settled = true;
        resolve({
          mode: "buffer",
          status,
          statusMessage,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });

    req.setTimeout(opts.timeoutMs, () => {
      req.destroy(new Error("WebDAV 请求超时。"));
    });

    req.on("error", (err) => {
      finishErr(err);
    });

    if (opts.body?.kind === "buffer") {
      req.end(opts.body.data);
    } else if (opts.body?.kind === "file") {
      sourceStream = createReadStream(opts.body.path);
      sourceStream.on("error", (err) => {
        req.destroy(err);
        finishErr(err);
      });
      sourceStream.pipe(req);
    } else if (opts.body?.kind === "chunked") {
      sourceStream = opts.body.stream;
      sourceStream.on("error", (err) => {
        req.destroy(err);
        finishErr(err);
      });
      sourceStream.pipe(req);
    } else {
      req.end();
    }
  });
}

async function requestWebdav(opts: WebdavRequestOptions): Promise<WebdavResponseResult> {
  const timeoutMs = opts.timeoutMs ?? WEBDAV_DEFAULT_TIMEOUT_MS;
  const responseMode = opts.responseMode ?? "buffer";
  let currentUrl = new URL(opts.url.toString());

  for (let redirects = 0; ; redirects += 1) {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.authHeader) {
      headers.Authorization = opts.authHeader;
    }

    const res = await sendWebdavOnce({
      method: opts.method,
      url: currentUrl,
      headers,
      body: opts.body,
      certFingerprint: opts.certFingerprint,
      timeoutMs,
      responseMode,
    });

    const isRedirect =
      res.status === 301 || res.status === 302 || res.status === 307 || res.status === 308;
    if (!isRedirect) return res;

    const location = res.headers.location;
    if (!location || typeof location !== "string") {
      throw new Error(`${opts.step}失败：服务器返回重定向（HTTP ${res.status}），但缺少 Location 头。`);
    }
    const nextUrl = new URL(location, currentUrl);
    if (nextUrl.host.toLowerCase() !== currentUrl.host.toLowerCase()) {
      throw new Error(
        `${opts.step}失败：WebDAV 拒绝跨主机重定向（${currentUrl.host} -> ${nextUrl.host}），避免泄露认证信息。`,
      );
    }
    if (currentUrl.protocol === "https:" && nextUrl.protocol === "http:") {
      throw new Error(`${opts.step}失败：WebDAV 拒绝从 HTTPS 降级重定向到 HTTP（${nextUrl.toString()}）。`);
    }
    if (redirects >= WEBDAV_MAX_REDIRECTS) {
      throw new Error(`${opts.step}失败：WebDAV 重定向次数过多（超过 ${WEBDAV_MAX_REDIRECTS} 次）。`);
    }
    if (opts.body?.kind === "chunked") {
      throw new Error(`${opts.step}失败：流式上传遇到重定向（HTTP ${res.status}），请填写最终的 WebDAV 目录地址。`);
    }
    currentUrl = nextUrl;
  }
}

export async function fetchWebdavStream(options: {
  url: string;
  username?: string;
  password?: string;
  certFingerprint?: string;
  timeoutMs?: number;
}): Promise<Readable> {
  const parsed = new URL(options.url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("下载地址必须以 http:// 或 https:// 开头。");
  }
  const cleanUrl = new URL(parsed.toString());
  const user = options.username ?? (parsed.username ? decodeURIComponent(parsed.username) : "");
  const pass = options.password ?? (parsed.password ? decodeURIComponent(parsed.password) : "");
  cleanUrl.username = "";
  cleanUrl.password = "";

  const authHeader =
    user !== "" || pass !== ""
      ? `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`
      : undefined;

  const res = await requestWebdav({
    step: "下载备份",
    method: "GET",
    url: cleanUrl,
    authHeader,
    certFingerprint: options.certFingerprint,
    timeoutMs: options.timeoutMs,
    responseMode: "stream",
  });
  if (res.mode !== "stream") {
    throw webdavStatusError("下载备份", res.status, res.statusMessage);
  }
  return res.stream;
}

export interface WebdavTargetOptions {
  config: BackupWebdavTarget;
  password?: string;
  tempDir?: string;
  timeoutMs?: number;
}

export function createWebdavBackupTarget(options: WebdavTargetOptions): BackupTarget {
  const { config } = options;
  const rawUrl = config.url.trim();
  if (!rawUrl) throw new Error("请填写 WebDAV 地址。");

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new Error(`WebDAV 地址格式无效：${rawUrl}`);
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error("WebDAV 地址必须以 http:// 或 https:// 开头。");
  }
  const user = config.user.trim();
  if (/[\r\n\0]/.test(user)) throw new Error("WebDAV 用户名格式无效。");

  const password = options.password ?? "";
  const certFingerprint = config.certFingerprint?.trim() || undefined;
  if (certFingerprint && normalizeCertFingerprint(certFingerprint).length !== 64) {
    throw new Error("WebDAV 证书指纹格式无效，请清除后重新测试连接并确认。");
  }

  const baseUrl = new URL(parsedUrl.toString());
  baseUrl.username = "";
  baseUrl.password = "";
  baseUrl.search = "";
  baseUrl.hash = "";
  baseUrl.pathname = baseUrl.pathname.endsWith("/") ? baseUrl.pathname : `${baseUrl.pathname}/`;

  const authHeader =
    user !== "" || password !== ""
      ? `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}`
      : undefined;
  const tempDir = options.tempDir ?? tmpdir();
  const timeoutMs = options.timeoutMs ?? WEBDAV_DEFAULT_TIMEOUT_MS;

  const dirUrlForPath = (pathname: string): URL => {
    const u = new URL(baseUrl.toString());
    u.pathname = pathname.endsWith("/") ? pathname : `${pathname}/`;
    return u;
  };

  const itemUrl = (name: string): URL => {
    const u = new URL(baseUrl.toString());
    u.pathname = `${baseUrl.pathname}${encodeURIComponent(name)}`;
    return u;
  };

  const sendBuf = async (
    step: string,
    method: string,
    url: URL,
    headers?: Record<string, string>,
    body?: WebdavBody,
  ) => {
    const res = await requestWebdav({
      step,
      method,
      url,
      headers,
      body,
      authHeader,
      certFingerprint,
      timeoutMs,
      responseMode: "buffer",
    });
    if (res.mode !== "buffer") {
      throw new Error(`${step}失败：意外的流式响应。`);
    }
    return res;
  };

  const ensureRemoteDir = async (): Promise<void> => {
    const rootRes = await sendBuf("检查远端目录", "PROPFIND", baseUrl, {
      Depth: "0",
      "Content-Type": "application/xml; charset=utf-8",
    }, { kind: "buffer", data: WEBDAV_PROPFIND_BODY });

    if (rootRes.status === 200 || rootRes.status === 207) return;
    if (rootRes.status !== 404) {
      throw webdavStatusError("检查远端目录", rootRes.status, rootRes.statusMessage);
    }

    const segments = baseUrl.pathname.split("/").filter(Boolean);
    let existingIndex = 0;
    for (let i = segments.length - 1; i >= 1; i -= 1) {
      const ancestor = dirUrlForPath(`/${segments.slice(0, i).join("/")}/`);
      const res = await sendBuf("检查远端目录", "PROPFIND", ancestor, {
        Depth: "0",
        "Content-Type": "application/xml; charset=utf-8",
      }, { kind: "buffer", data: WEBDAV_PROPFIND_BODY });
      if (res.status === 200 || res.status === 207) {
        existingIndex = i;
        break;
      }
      if (res.status === 401 || res.status === 507) {
        throw webdavStatusError("检查远端目录", res.status, res.statusMessage);
      }
      if (res.status === 403 || res.status === 405) {
        existingIndex = i;
        break;
      }
    }

    for (let j = existingIndex + 1; j <= segments.length; j += 1) {
      const colUrl = dirUrlForPath(`/${segments.slice(0, j).join("/")}/`);
      const mkRes = await sendBuf("创建远端目录", "MKCOL", colUrl);
      if (mkRes.status === 200 || mkRes.status === 201 || mkRes.status === 204 || mkRes.status === 405) {
        continue;
      }
      throw webdavStatusError("创建远端目录", mkRes.status, mkRes.statusMessage);
    }
  };

  const propfindItemSize = async (name: string): Promise<number | null> => {
    const res = await sendBuf("核对上传文件大小", "PROPFIND", itemUrl(name), {
      Depth: "0",
      "Content-Type": "application/xml; charset=utf-8",
    }, { kind: "buffer", data: WEBDAV_PROPFIND_BODY });
    if (res.status === 200 || res.status === 207) {
      const entries = parseWebdavPropfind(res.body.toString("utf8"), baseUrl.pathname);
      const found = entries.find((e) => e.name === name);
      if (found) return found.size;
    }
    const dirRes = await sendBuf("核对上传文件大小", "PROPFIND", baseUrl, {
      Depth: "1",
      "Content-Type": "application/xml; charset=utf-8",
    }, { kind: "buffer", data: WEBDAV_PROPFIND_BODY });
    if (dirRes.status === 200 || dirRes.status === 207) {
      const entries = parseWebdavPropfind(dirRes.body.toString("utf8"), baseUrl.pathname);
      const found = entries.find((e) => e.name === name);
      if (found) return found.size;
    }
    return null;
  };

  const moveRemote = async (fromName: string, toName: string): Promise<void> => {
    const res = await sendBuf("重命名远端文件", "MOVE", itemUrl(fromName), {
      Destination: itemUrl(toName).toString(),
      Overwrite: "T",
    });
    if (res.status < 200 || res.status >= 300) {
      throw webdavStatusError("重命名远端文件", res.status, res.statusMessage);
    }
  };

  const deleteRemote = async (name: string, step = "删除备份"): Promise<void> => {
    const res = await sendBuf(step, "DELETE", itemUrl(name));
    if (res.status === 404) return;
    if (res.status < 200 || res.status >= 300) {
      throw webdavStatusError(step, res.status, res.statusMessage);
    }
  };

  const deleteRemoteQuietly = async (name: string): Promise<void> => {
    await deleteRemote(name).catch(() => undefined);
  };

  const probeChunkedUpload = async (): Promise<boolean> => {
    const probeName = `.hob-webdav-probe-${process.pid}-${Date.now()}.tmp`;
    const probeData = Buffer.from("hob-webdav-probe\n", "utf8");
    try {
      const putRes = await sendBuf(
        "探测流式上传",
        "PUT",
        itemUrl(probeName),
        { "Content-Type": "application/octet-stream" },
        { kind: "chunked", stream: Readable.from([probeData]) },
      );
      if (putRes.status === 411 || putRes.status === 501) {
        return false;
      }
      if (putRes.status < 200 || putRes.status >= 300) {
        throw webdavStatusError("探测流式上传", putRes.status, putRes.statusMessage);
      }
      const remoteSize = await propfindItemSize(probeName);
      return remoteSize === probeData.length;
    } finally {
      await deleteRemoteQuietly(probeName);
    }
  };

  return {
    async putStream(archiveName, stream) {
      const name = assertSafeArchiveName(archiveName);
      const partName = `${name}.part`;
      let tmpFile: string | undefined;
      try {
        await ensureRemoteDir();
        const chunkedOk = await probeChunkedUpload();
        if (chunkedOk) {
          let size = 0;
          const counted = countStreamBytes(stream, (n) => { size += n; });
          const res = await sendBuf(
            "上传备份",
            "PUT",
            itemUrl(partName),
            { "Content-Type": "application/octet-stream" },
            { kind: "chunked", stream: counted },
          );
          if (res.status < 200 || res.status >= 300) {
            throw webdavStatusError("上传备份", res.status, res.statusMessage);
          }
          await moveRemote(partName, name);
          return { size };
        }

        mkdirSync(tempDir, { recursive: true });
        tmpFile = join(tempDir, `.hob-webdav-upload-${process.pid}-${Date.now()}.tmp`);
        let size = 0;
        await pipeline(
          countStreamBytes(stream, (n) => { size += n; }),
          createWriteStream(tmpFile, { mode: 0o600 }),
        );
        const fileSize = statSync(tmpFile).size;
        const res = await sendBuf(
          "上传备份",
          "PUT",
          itemUrl(partName),
          { "Content-Type": "application/octet-stream" },
          { kind: "file", path: tmpFile, size: fileSize },
        );
        if (res.status < 200 || res.status >= 300) {
          throw webdavStatusError("上传备份", res.status, res.statusMessage);
        }
        await moveRemote(partName, name);
        return { size };
      } catch (error) {
        stream.destroy();
        await deleteRemoteQuietly(partName);
        throw error;
      } finally {
        if (tmpFile) rmSync(tmpFile, { force: true });
      }
    },

    async put(archiveName, localFilePath) {
      const name = assertSafeArchiveName(archiveName);
      const partName = `${name}.part`;
      const fileSize = statSync(localFilePath).size;
      try {
        await ensureRemoteDir();
        const res = await sendBuf(
          "上传备份",
          "PUT",
          itemUrl(partName),
          { "Content-Type": "application/octet-stream" },
          { kind: "file", path: localFilePath, size: fileSize },
        );
        if (res.status < 200 || res.status >= 300) {
          throw webdavStatusError("上传备份", res.status, res.statusMessage);
        }
        await moveRemote(partName, name);
      } catch (error) {
        await deleteRemoteQuietly(partName);
        throw error;
      }
    },

    async list() {
      const res = await sendBuf("列出备份", "PROPFIND", baseUrl, {
        Depth: "1",
        "Content-Type": "application/xml; charset=utf-8",
      }, { kind: "buffer", data: WEBDAV_PROPFIND_BODY });
      if (res.status === 404) return [];
      if (res.status < 200 || res.status >= 300) {
        throw webdavStatusError("列出备份", res.status, res.statusMessage);
      }
      const entries = parseWebdavPropfind(res.body.toString("utf8"), baseUrl.pathname);
      const out: BackupArchiveInfo[] = [];
      for (const entry of entries) {
        if (entry.isCollection) continue;
        const parsed = parseBackupFilename(entry.name);
        if (!parsed) continue;
        out.push({
          name: entry.name,
          size: entry.size,
          createdAt: parsed.date.toISOString(),
          encrypted: parsed.encrypted,
          preRestore: parsed.preRestore,
        });
      }
      return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.name.localeCompare(a.name));
    },

    async getStream(archiveName) {
      const name = assertSafeArchiveName(archiveName);
      const res = await requestWebdav({
        step: "下载备份",
        method: "GET",
        url: itemUrl(name),
        authHeader,
        certFingerprint,
        timeoutMs,
        responseMode: "stream",
      });
      if (res.mode !== "stream") {
        throw webdavStatusError("下载备份", res.status, res.statusMessage);
      }
      return res.stream;
    },

    async get(archiveName, localDestPath) {
      const stream = await this.getStream(archiveName);
      mkdirSync(dirname(localDestPath), { recursive: true });
      const tmp = `${localDestPath}.${process.pid}.${Date.now()}.tmp`;
      try {
        await pipeline(stream, createWriteStream(tmp, { mode: 0o600 }));
        renameSync(tmp, localDestPath);
      } catch (error) {
        rmSync(tmp, { force: true });
        throw error;
      }
    },

    async delete(archiveName) {
      const name = assertSafeArchiveName(archiveName);
      if (!parseBackupFilename(name)) throw new Error(`只能删除 Hob 备份文件：${name}`);
      await deleteRemote(name, "删除备份");
    },

    async test() {
      const probeName = `.hob-backup-test-${process.pid}-${Date.now()}.tmp`;
      const partName = `${probeName}.part`;
      const payload = Buffer.from("hob-backup-test\n", "utf8");
      try {
        await ensureRemoteDir();

        let supportsChunked = false;
        const chunkedRes = await sendBuf(
          "写入测试文件",
          "PUT",
          itemUrl(partName),
          { "Content-Type": "application/octet-stream" },
          { kind: "chunked", stream: Readable.from([payload]) },
        );
        if (chunkedRes.status === 411 || chunkedRes.status === 501) {
          supportsChunked = false;
        } else if (chunkedRes.status < 200 || chunkedRes.status >= 300) {
          throw webdavStatusError("写入测试文件", chunkedRes.status, chunkedRes.statusMessage);
        } else {
          const remoteSize = await propfindItemSize(partName);
          supportsChunked = remoteSize === payload.length;
        }

        if (!supportsChunked) {
          const bufRes = await sendBuf(
            "写入测试文件",
            "PUT",
            itemUrl(partName),
            { "Content-Type": "application/octet-stream" },
            { kind: "buffer", data: payload },
          );
          if (bufRes.status < 200 || bufRes.status >= 300) {
            throw webdavStatusError("写入测试文件", bufRes.status, bufRes.statusMessage);
          }
        }

        try {
          await moveRemote(partName, probeName);
          const listRes = await sendBuf("列出测试文件", "PROPFIND", baseUrl, {
            Depth: "1",
            "Content-Type": "application/xml; charset=utf-8",
          }, { kind: "buffer", data: WEBDAV_PROPFIND_BODY });
          if (listRes.status < 200 || listRes.status >= 300) {
            throw webdavStatusError("列出测试文件", listRes.status, listRes.statusMessage);
          }
          const entries = parseWebdavPropfind(listRes.body.toString("utf8"), baseUrl.pathname);
          if (!entries.some((e) => e.name === probeName)) {
            throw new Error("列出测试文件失败：写入测试文件后未能在 WebDAV 目录列表中找到。");
          }
          const delRes = await sendBuf("删除测试文件", "DELETE", itemUrl(probeName));
          if (delRes.status !== 404 && (delRes.status < 200 || delRes.status >= 300)) {
            throw webdavStatusError("删除测试文件", delRes.status, delRes.statusMessage);
          }
        } finally {
          await deleteRemoteQuietly(partName);
          await deleteRemoteQuietly(probeName);
        }

        const archives = await this.list();
        return {
          ok: true,
          archiveCount: archives.length,
          uploadMode: supportsChunked ? "chunked" : "buffered",
          message: supportsChunked
            ? "支持流式上传"
            : "需要先写临时文件，备份时会临时占用一份包大小的磁盘",
        };
      } catch (error) {
        await deleteRemoteQuietly(partName);
        await deleteRemoteQuietly(probeName);
        if (!certFingerprint && baseUrl.protocol === "https:" && isUntrustedCertError(error)) {
          try {
            const fingerprint = await probeTlsCertFingerprint(baseUrl, Math.min(timeoutMs, 15_000));
            return {
              ok: false,
              error: `需要确认服务器证书指纹：${fingerprint}`,
              needsCertTrust: { fingerprint },
            };
          } catch {
            // 探测指纹失败时返回原始 TLS 错误
          }
        }
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

export function createBackupTargetFromSettings(options: {
  home: string;
  settings: BackupSettings;
  secrets: {
    sshPassword?: string;
    sshKey?: string;
    s3AccessKey?: string;
    s3SecretKey?: string;
    webdavPassword?: string;
  };
  env?: NodeJS.ProcessEnv;
}): BackupTarget {
  const { home, settings, secrets, env } = options;
  if (settings.targetType === "local") {
    return createLocalBackupTarget(settings.local.path, home);
  }
  if (settings.targetType === "sftp") {
    return createSftpBackupTarget({
      config: settings.sftp,
      password: secrets.sshPassword,
      privateKey: secrets.sshKey,
      env,
    });
  }
  if (settings.targetType === "webdav") {
    return createWebdavBackupTarget({
      config: settings.webdav,
      password: secrets.webdavPassword ?? "",
      tempDir: join(home, "cache"),
    });
  }
  return createS3BackupTarget({
    config: settings.s3,
    accessKey: secrets.s3AccessKey ?? "",
    secretKey: secrets.s3SecretKey ?? "",
  });
}
