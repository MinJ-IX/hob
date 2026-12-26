// 服务器部署：用户的文件（上传的、生成的、工作目录、技能、插件……）除了在本机，还在 S3 兼容的存储里留一份。
// 程序和命令照旧读写本机的文件；这里每分钟扫一遍，变了的交上去，换一台机器加载这个用户时先拉下来。
//
// 对象按内容取名、只增不改，清单记在用户自己的数据库里（跟着 PostgreSQL 走），所以两边不会对不上：
// 清单里有的内容一定先传好了。内容用主密钥加密，光拿到存储桶看不到用户的东西。
//
// 有些目录用户的程序也能写，而且随时能把其中一层换成链接。所以读都从核对过的目录和文件读；
// 沙箱开着的时候，往这些目录里写都交给沙箱里的程序。
import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, createReadStream, createWriteStream, lstatSync, mkdirSync, readlinkSync, renameSync, rmSync, symlinkSync, utimesSync, type Stats } from "node:fs";
import { dirname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isExcludedHomePath, walkTree } from "./backup-scope.ts";
import { createS3BackupTarget } from "./backup-targets.ts";
import { userDb } from "./db.ts";
import { endUserSandbox, runInSandbox, sandboxFor } from "./sandbox/index.ts";
import { WRITABLE_DIRS } from "./sandbox/wire.ts";
import { openChecked } from "./sandbox/workspace.ts";
import { isDataFile } from "./storage-map.ts";
import { envMasterKey } from "./storage-seal.ts";
import { defaultUserContext, hostEnv, runInUserContext } from "./user-context.ts";

/** 这两份只和存储桶对账用，不进备份和导出，所以不在 storage-map 里登记。 */
const INDEX = "system/file-index.json";
const TRASH = "system/file-trash.json";
/** 不再用到的内容留这么久再删：正在别处加载的可能还要用。 */
const KEEP_MS = 7 * 86_400_000;
const EVERY_MS = 60_000;
const PARALLEL = 6;
/** 拉下来的先放这里，核对过再放到位；cache/ 不备份也不进存储桶 */
const STAGE = "cache/mirror";
/** 数据从别处拉下来了、文件还没拉齐时，本机有这个文件。拉齐之前本机缺的不能当成被删掉的。 */
export const FILES_PENDING = "system/files-pending";

interface IndexedFile {
  /** 相对数据目录的路径 */
  id: string;
  mtimeMs: number;
  mode: number;
  size?: number;
  /** 内容的名字，也是存储桶里的对象名 */
  hash?: string;
  /** 符号链接指到哪里 */
  link?: string;
}

/** 存储桶里的读和写；名字由调用方给。 */
export interface BlobStore {
  put(name: string, content: Readable): Promise<void>;
  /** 没有这个对象就报错 */
  get(name: string): Promise<Readable>;
  remove(name: string): Promise<void>;
}

/** 前面 12 字节随机数、后面 16 字节校验，中间是密文。 */
function encrypt(key: Buffer): Transform {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  let started = false;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      if (!started) this.push(nonce);
      started = true;
      done(null, cipher.update(chunk));
    },
    flush(done) {
      if (!started) this.push(nonce);
      cipher.final();
      done(null, cipher.getAuthTag());
    },
  });
}

function decrypt(key: Buffer): Transform {
  let held = Buffer.alloc(0);
  let decipher: ReturnType<typeof createDecipheriv> & { setAuthTag(tag: Buffer): unknown } | undefined;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      held = Buffer.concat([held, chunk]);
      if (!decipher && held.length >= 12) {
        decipher = createDecipheriv("aes-256-gcm", key, held.subarray(0, 12));
        held = held.subarray(12);
      }
      // 最后 16 字节可能是校验，先留着
      const ready = decipher ? held.length - 16 : 0;
      if (ready <= 0) return done();
      const out = decipher!.update(held.subarray(0, ready));
      held = held.subarray(ready);
      done(null, out);
    },
    flush(done) {
      try {
        if (!decipher || held.length !== 16) throw new Error("内容不完整");
        decipher.setAuthTag(held);
        done(null, decipher.final());
      } catch (error) {
        done(error as Error);
      }
    },
  });
}

/** 一起做几件事，最多 PARALLEL 件同时。 */
async function each<T>(items: T[], run: (item: T) => Promise<void>): Promise<void> {
  const queue = items.values();
  await Promise.all(Array.from({ length: PARALLEL }, async () => { for (const item of queue) await run(item); }));
}

/** 一个路径的各级上级目录，从外到里 */
const parentsOf = (id: string): string[] => id.split("/").slice(0, -1).map((_, at, parts) => parts.slice(0, at + 1).join("/"));
/** 用户的程序也能写的地方 */
const isUserWritable = (id: string): boolean => WRITABLE_DIRS.some((dir) => id.startsWith(`${dir}/`));
const statOf = (file: string): Stats | undefined => lstatSync(file, { throwIfNoEntry: false });

export class FileMirror {
  private readonly key: Buffer;
  private timer?: NodeJS.Timeout;
  private pushing?: Promise<void>;
  private failed = false;
  /** 这一遍里已经发现存储桶连不上 */
  private offline = false;
  /** 正在停：沙箱已经关了，不为了补文件再打开；没补上的下次加载接着补 */
  private closing = false;
  /** 存储桶里拿不到的：本机没有也不能从清单里去掉 */
  private readonly missing = new Set<string>();

  constructor(private readonly home: string, private readonly blobs: BlobStore, key: Buffer) {
    // 和数据库里的密钥用同一把主密钥，分出一把专门给文件
    this.key = createHmac("sha256", key).update("hob files").digest();
  }

  private index(): Map<string, IndexedFile> {
    return new Map(userDb(this.home).read<IndexedFile[]>(INDEX, []).map((file) => [file.id, file]));
  }

  private async hashOf(file: string): Promise<string> {
    const hash = createHmac("sha256", this.key);
    for await (const chunk of createReadStream(file, { fd: openChecked(file) })) hash.update(chunk as Buffer);
    return hash.digest("hex");
  }

  /**
   * 照着清单把本机缺的、不一样的拉下来，返回是不是都齐了；没拿到的以后每一遍扫的时候再试。
   * 清单里没有的本机文件不动。only 是用着的时候补这几个，本机已经有的不动。
   */
  async pull(only?: Set<string>): Promise<boolean> {
    const index = this.index();
    // 同一个地方既是链接、又是别的文件的上级目录：那些文件不要，不然会顺着链接写到别处
    const files = [...index.values()].filter((file) => !file.id.split("/").includes("..") && !parentsOf(file.id).some((dir) => index.has(dir))
      && (!only || (only.has(file.id) && !statOf(join(this.home, file.id)))));
    this.missing.clear();
    let failure: unknown;
    const inSandbox = (id: string) => only !== undefined && sandboxFor(this.home).kind === "container" && isUserWritable(id);
    // 加载之前沙箱不该开着；上次没有正常退出的，等它停了再动
    if (!only && files.length) await endUserSandbox(this.home);
    // 上级目录在本机是文件或链接的，先让开，免得顺着链接写到别处
    for (const dir of new Set(files.filter((file) => !inSandbox(file.id)).flatMap((file) => parentsOf(file.id)))) {
      const stat = statOf(join(this.home, dir));
      if (stat && !stat.isDirectory()) rmSync(join(this.home, dir));
    }
    const stage = join(this.home, STAGE);
    if (!only) rmSync(stage, { recursive: true, force: true });
    await each(files, async (file) => {
      const target = join(this.home, file.id);
      const stat = statOf(target);
      if (file.link !== undefined) {
        if (stat?.isSymbolicLink() && readlinkSync(target) === file.link) return;
        rmSync(target, { recursive: true, force: true });
        mkdirSync(dirname(target), { recursive: true });
        symlinkSync(file.link, target);
        return;
      }
      if (stat?.isFile() && stat.size === file.size && (Math.round(stat.mtimeMs) === file.mtimeMs || (await this.hashOf(target)) === file.hash)) return;
      const part = join(stage, randomUUID());
      try {
        mkdirSync(stage, { recursive: true });
        await pipeline(await this.blobs.get(file.hash!), decrypt(this.key), createWriteStream(part, { mode: 0o600 }));
        if ((await this.hashOf(part)) !== file.hash) throw new Error("内容和清单对不上");
        if (inSandbox(file.id)) return await this.placeInSandbox(part, target, file);
        chmodSync(part, file.mode);
        utimesSync(part, file.mtimeMs / 1000, file.mtimeMs / 1000);
        if (stat?.isDirectory()) rmSync(target, { recursive: true });
        mkdirSync(dirname(target), { recursive: true });
        renameSync(part, target);
      } catch (error) {
        this.missing.add(file.id);
        failure ??= error;
      } finally {
        rmSync(part, { force: true });
      }
    });
    if (failure && !only) console.error(`${this.home} 有 ${this.missing.size} 个文件没能从文件存储拉下来，会一直重试：`, failure);
    return !this.missing.size;
  }

  /** 已经核对过的一份，由沙箱里的程序放到位。权限和时间也要对上，不然下一遍会当成用户改过。 */
  private async placeInSandbox(part: string, target: string, file: IndexedFile): Promise<void> {
    const sandbox = sandboxFor(this.home);
    if (sandbox.kind !== "container") throw new Error("沙箱不在了");
    await sandbox.writeFile(target, createReadStream(part));
    await runInSandbox(this.home, "sh", ["-c", 'chmod "$1" "$3" && touch -d "@$2" "$3"', "sh", file.mode.toString(8), String(file.mtimeMs / 1000), target], { cwd: "/", env: {}, timeoutMs: 30_000 });
  }

  /** 扫一遍，把变了的交上去。同时只跑一次。 */
  push(): Promise<void> {
    return (this.pushing ??= this.scan().finally(() => { this.pushing = undefined; }));
  }

  /** 加密后传上去；传的内容和名字对不上（文件正在被改）就撤掉，返回 false。 */
  private async send(file: string, hash: string): Promise<boolean> {
    const sent = createHmac("sha256", this.key);
    const tap = new Transform({ transform(chunk: Buffer, _encoding, done) { sent.update(chunk); done(null, chunk); } });
    const body = encrypt(this.key);
    const source = createReadStream(file, { fd: openChecked(file) });
    // 本机的文件读不了时 pipeline 会让 body 带着原因断开，那不算存储桶的错
    const put = this.blobs.put(hash, body).catch((error: Error) => { if (!body.errored) this.offline = true; body.destroy(error); throw error; });
    await Promise.all([pipeline(source, tap, body), put]);
    if (sent.digest("hex") === hash) return true;
    await this.blobs.remove(hash);
    return false;
  }

  private async scan(): Promise<void> {
    if (this.missing.size && !this.closing && (await this.pull(new Set(this.missing)))) rmSync(join(this.home, FILES_PENDING), { force: true });
    const db = userDb(this.home);
    let failure: unknown;
    this.offline = false;
    const old = this.index();
    const trash = new Map(db.read<{ id: string; at: number }[]>(TRASH, []).map((item) => [item.id, item.at]));
    const stored = new Set([...trash.keys(), ...[...old.values()].flatMap((file) => file.hash ?? [])]);
    const sending = new Map<string, Promise<boolean>>();
    const next = new Map<string, IndexedFile>();
    const { nodes } = walkTree(this.home, (path) => isExcludedHomePath(path, { includeAssistantWork: true, includeJobWork: true }) || path === FILES_PENDING || isDataFile(path), (dir, error) => {
      // 看不到里面有什么，不能当成都删掉了
      failure ??= error;
      for (const [id, file] of old) if (!dir || id.startsWith(`${dir}/`)) next.set(id, file);
    });
    await each(nodes, async (node) => {
      if (node.kind === "dir") return;
      const before = old.get(node.relPosix);
      const same = { id: node.relPosix, mtimeMs: Math.round(node.mtime.getTime()), mode: node.mode };
      try {
        if (node.kind === "symlink") return void next.set(node.relPosix, { ...same, link: node.linkname });
        const file = { ...same, size: node.size };
        if (before?.hash && before.size === file.size && before.mtimeMs === file.mtimeMs) return void next.set(node.relPosix, { ...file, hash: before.hash });
        // 存储桶连不上了：这一遍不再传，传好的先记下。某个文件自己读不了不影响别的
        if (this.offline) return void (before && next.set(node.relPosix, before));
        const hash = await this.hashOf(node.fullPath);
        if (!stored.has(hash)) {
          // 内容一样的几个文件只传一次
          if (!sending.has(hash)) sending.set(hash, this.send(node.fullPath, hash));
          if (!(await sending.get(hash))) {
            // 传的时候又被改了：这份内容不算数，下一遍再传
            if (before) next.set(node.relPosix, before);
            return;
          }
        }
        next.set(node.relPosix, { ...file, hash });
      } catch (error) {
        // 扫到以后就被删掉的，不算出错
        if (!statOf(node.fullPath)) return;
        if (before) next.set(node.relPosix, before);
        failure ??= error;
      }
    });
    for (const id of this.missing) if (!next.has(id) && old.has(id)) next.set(id, old.get(id)!);

    const used = new Set([...next.values()].map((file) => file.hash));
    const now = Date.now();
    for (const { hash } of old.values()) if (hash && !used.has(hash) && !trash.has(hash)) trash.set(hash, now);
    for (const hash of trash.keys()) if (used.has(hash)) trash.delete(hash);
    const expired = [...trash].filter(([, at]) => at < now - KEEP_MS).map(([hash]) => hash);
    if (!this.offline) await each(expired, async (hash) => { await this.blobs.remove(hash); trash.delete(hash); });
    db.transaction(() => {
      if (JSON.stringify([...old.values()].sort(byId)) !== JSON.stringify([...next.values()].sort(byId))) db.write(INDEX, [...next.values()].sort(byId));
      const left = [...trash].map(([id, at]) => ({ id, at }));
      if (JSON.stringify(left) !== JSON.stringify(db.read(TRASH, []))) db.write(TRASH, left);
    });
    if (failure) throw failure;
  }

  start(): void {
    this.timer = setInterval(() => {
      void this.push().then(
        () => { if (this.failed) console.log("文件存储恢复连接。"); this.failed = false; },
        (error: unknown) => { if (!this.failed) console.error("有文件没能存进文件存储，会一直重试：", error); this.failed = true; },
      );
    }, EVERY_MS);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** 停掉这个用户时调，在关他的库之前：把最后的改动交完。 */
  async close(): Promise<void> {
    this.stop();
    this.closing = true;
    await this.pushing?.catch(() => undefined);
    await this.push();
  }
}

const byId = (a: IndexedFile, b: IndexedFile): number => (a.id < b.id ? -1 : 1);

/** 这个用户在存储桶里的那一块；没配 HOB_S3_BUCKET 就没有。 */
function bucketOf(user: string, env: NodeJS.ProcessEnv) {
  const bucket = env.HOB_S3_BUCKET?.trim();
  return bucket ? createS3BackupTarget({
    config: { endpoint: env.HOB_S3_ENDPOINT?.trim() ?? "", bucket, region: env.HOB_S3_REGION?.trim() ?? "", prefix: `${env.HOB_S3_PREFIX?.trim().replace(/\/+$/, "") || "hob"}/${user}` },
    accessKey: env.HOB_S3_ACCESS_KEY ?? "",
    secretKey: env.HOB_S3_SECRET_KEY ?? "",
    // 存储是服务器自己的，常在内网：不按正在替谁做事来限制
    fetchImpl: (input, init) => runInUserContext(defaultUserContext, () => fetch(input, init)),
  }) : undefined;
}

/** 没配 HOB_S3_BUCKET 就没有，文件只放本机。 */
export function openMirror(home: string, user: string, env: NodeJS.ProcessEnv = hostEnv): FileMirror | undefined {
  const s3 = bucketOf(user, env);
  if (!s3) return undefined;
  const key = envMasterKey(env);
  if (!key) throw new Error("使用 S3 存储文件需要先设置 HOB_MASTER_KEY：文件加密后存储，缺少此密钥时无法在其他机器上读取。");
  if (!env.HOB_DATABASE_URL?.trim()) throw new Error("使用 S3 存储文件需要同时配置 HOB_DATABASE_URL：文件清单保存在数据库中，仅存于本机时，本机损坏后将无法对应文件。");
  return new FileMirror(home, {
    put: async (name, content) => { await s3.putStream(name, content); },
    get: (name) => s3.getStream(name),
    remove: (name) => s3.removeObject(name),
  }, key);
}

/** 删号时用：他在存储桶里的东西全部删掉。 */
export async function clearBucket(user: string, env: NodeJS.ProcessEnv = hostEnv): Promise<void> {
  const s3 = bucketOf(user, env);
  if (!s3) return;
  const names: string[] = [];
  for await (const { name } of s3.objects()) names.push(name);
  await each(names, (name) => s3.removeObject(name));
}
