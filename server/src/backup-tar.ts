import { createReadStream, mkdirSync, symlinkSync, utimesSync, chmodSync, createWriteStream } from "node:fs";
import { dirname, join, normalize, posix } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { openChecked } from "./sandbox/workspace.ts";

export const TAR_BLOCK_SIZE = 512;

export interface TarEntryInput {
  archivePath: string;
  kind: "file" | "dir" | "symlink";
  mode: number;
  mtime: Date;
  size?: number;
  sourcePath?: string;
  /** 不来自文件的内容；不是整块给的要带 size */
  content?: Buffer | (() => Iterable<Buffer>);
  linkname?: string;
}

export interface TarHeaderMeta {
  path: string;
  kind: "file" | "dir" | "symlink" | "other";
  mode: number;
  size: number;
  mtime: Date;
  linkname?: string;
}

function cleanArchivePath(raw: string): string {
  const normalized = raw.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
  if (!normalized || normalized === ".") throw new Error(`非法的 tar 路径：${raw}`);
  return normalized;
}

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
  const digits = length - 1;
  const maxVal = 8 ** digits - 1;
  const clamped = Math.max(0, Math.min(Math.floor(value), maxVal));
  const str = clamped.toString(8).padStart(digits, "0");
  buf.write(str, offset, digits, "ascii");
  buf[offset + digits] = 0;
}

function computeChecksum(header: Buffer): number {
  let sum = 0;
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    sum += i >= 148 && i < 156 ? 0x20 : header[i]!;
  }
  return sum;
}

function isAscii(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

function encodePaxRecord(key: string, value: string): Buffer {
  const payload = ` ${key}=${value}\n`;
  const payloadBytes = Buffer.byteLength(payload, "utf8");
  let totalLen = payloadBytes + String(payloadBytes).length;
  while (true) {
    const next = payloadBytes + String(totalLen).length;
    if (next === totalLen) break;
    totalLen = next;
  }
  return Buffer.from(`${totalLen}${payload}`, "utf8");
}

function buildUstarHeader(opts: {
  name: string;
  mode: number;
  size: number;
  mtimeSec: number;
  typeflag: string;
  linkname?: string;
}): Buffer {
  const header = Buffer.alloc(TAR_BLOCK_SIZE, 0);
  const nameBuf = Buffer.from(opts.name, "utf8");
  nameBuf.subarray(0, 100).copy(header, 0);

  writeOctal(header, 100, 8, opts.mode & 0o7777);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, opts.size > 0o77777777777 ? 0 : opts.size);
  writeOctal(header, 136, 12, opts.mtimeSec);
  header.fill(0x20, 148, 156);
  header.write(opts.typeflag, 156, 1, "ascii");

  if (opts.linkname) {
    const linkBuf = Buffer.from(opts.linkname, "utf8");
    linkBuf.subarray(0, 100).copy(header, 157);
  }

  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  header.write("hob", 265, 3, "ascii");
  header.write("hob", 297, 3, "ascii");
  writeOctal(header, 329, 8, 0);
  writeOctal(header, 337, 8, 0);

  const checksum = computeChecksum(header);
  const chkStr = checksum.toString(8).padStart(6, "0");
  header.write(chkStr, 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function padToBlock(byteLength: number): Buffer | undefined {
  const rem = byteLength % TAR_BLOCK_SIZE;
  if (rem === 0) return undefined;
  return Buffer.alloc(TAR_BLOCK_SIZE - rem, 0);
}

async function* generateTarBlocks(entries: Iterable<TarEntryInput> | AsyncIterable<TarEntryInput>): AsyncGenerator<Buffer> {
  for await (const entry of entries) {
    const rawPath = cleanArchivePath(entry.archivePath);
    const archivePath = entry.kind === "dir" ? `${rawPath}/` : rawPath;
    const size = entry.kind === "file" ? (Buffer.isBuffer(entry.content) ? entry.content.length : (entry.size ?? 0)) : 0;
    const mtimeSec = Math.max(0, Math.floor(entry.mtime.getTime() / 1000));
    const typeflag = entry.kind === "dir" ? "5" : entry.kind === "symlink" ? "2" : "0";
    const linkname = entry.kind === "symlink" ? (entry.linkname ?? "") : undefined;

    const paxRecords: Buffer[] = [];
    if (Buffer.byteLength(archivePath, "utf8") > 100 || !isAscii(archivePath)) {
      paxRecords.push(encodePaxRecord("path", archivePath));
    }
    if (linkname && (Buffer.byteLength(linkname, "utf8") > 100 || !isAscii(linkname))) {
      paxRecords.push(encodePaxRecord("linkpath", linkname));
    }
    if (size > 0o77777777777) {
      paxRecords.push(encodePaxRecord("size", String(size)));
    }

    if (paxRecords.length > 0) {
      const paxPayload = Buffer.concat(paxRecords);
      const paxName = `PaxHeader/${rawPath}`.slice(0, 99);
      yield buildUstarHeader({
        name: paxName,
        mode: 0o644,
        size: paxPayload.length,
        mtimeSec,
        typeflag: "x",
      });
      yield paxPayload;
      const paxPad = padToBlock(paxPayload.length);
      if (paxPad) yield paxPad;
    }

    yield buildUstarHeader({
      name: archivePath,
      mode: entry.mode || (entry.kind === "dir" ? 0o755 : 0o644),
      size,
      mtimeSec,
      typeflag,
      linkname,
    });

    if (entry.kind === "file") {
      if (entry.content) {
        let written = 0;
        for (const part of Buffer.isBuffer(entry.content) ? [entry.content] : entry.content()) {
          written += part.length;
          yield part;
        }
        if (written !== size) throw new Error(`打包 ${archivePath} 时内容和大小对不上（${written} / ${size}）`);
        const pad = padToBlock(size);
        if (pad) yield pad;
      } else if (entry.sourcePath && size > 0) {
        let written = 0;
        // 从列出文件到这里可能过了很久，服务器版的用户能趁机把它换成指到别人那里的链接，所以打开后再核对
        const rs = createReadStream(entry.sourcePath, { fd: openChecked(entry.sourcePath), start: 0, end: size - 1 });
        for await (const chunk of rs) {
          const buf = chunk as Buffer;
          const remaining = size - written;
          if (remaining <= 0) break;
          const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
          written += slice.length;
          yield slice;
        }
        // 若活跃写入导致实际可读字节少于头里声明的大小，补零保持 tar 流对齐
        if (written < size) {
          let deficit = size - written;
          while (deficit > 0) {
            const fill = Math.min(deficit, 64 * 1024);
            yield Buffer.alloc(fill, 0);
            deficit -= fill;
          }
        }
        const pad = padToBlock(size);
        if (pad) yield pad;
      }
    }
  }

  // POSIX tar 结尾：两个 512 字节全零块
  yield Buffer.alloc(TAR_BLOCK_SIZE * 2, 0);
}

/** 流式生成兼容 USTAR + PAX 的 tar 字节流，不在磁盘写中间 tar 文件。 */
export function createTarStream(entries: Iterable<TarEntryInput> | AsyncIterable<TarEntryInput>): Readable {
  return Readable.from(generateTarBlocks(entries));
}

/* ---------------- 流式 TAR 解析与解包 ---------------- */

function readCString(buf: Buffer, offset: number, length: number): string {
  const slice = buf.subarray(offset, offset + length);
  const zero = slice.indexOf(0);
  const end = zero === -1 ? slice.length : zero;
  return slice.subarray(0, end).toString("utf8");
}

function parseOctal(buf: Buffer, offset: number, length: number): number {
  const raw = readCString(buf, offset, length).trim();
  if (!raw) return 0;
  const val = Number.parseInt(raw, 8);
  return Number.isFinite(val) ? val : 0;
}

function isZeroBlock(block: Buffer): boolean {
  for (let i = 0; i < block.length; i += 1) {
    if (block[i] !== 0) return false;
  }
  return true;
}

function parsePaxRecords(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  const text = data.toString("utf8");
  let pos = 0;
  while (pos < text.length) {
    const space = text.indexOf(" ", pos);
    if (space <= pos) break;
    const len = Number.parseInt(text.slice(pos, space), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const recordBuf = Buffer.from(text, "utf8");
    // 按字节长度切片，处理 UTF-8 多字节字符
    let byteCursor = 0;
    const records: Array<[string, string]> = [];
    while (byteCursor < recordBuf.length) {
      const sp = recordBuf.indexOf(0x20, byteCursor);
      if (sp <= byteCursor) break;
      const recLen = Number.parseInt(recordBuf.subarray(byteCursor, sp).toString("ascii"), 10);
      if (!Number.isFinite(recLen) || recLen <= 0 || byteCursor + recLen > recordBuf.length) break;
      const line = recordBuf.subarray(sp + 1, byteCursor + recLen).toString("utf8").replace(/\n$/, "");
      const eq = line.indexOf("=");
      if (eq > 0) records.push([line.slice(0, eq), line.slice(eq + 1)]);
      byteCursor += recLen;
    }
    for (const [k, v] of records) out[k] = v;
    break;
  }
  return out;
}

class ChunkReader {
  private buffer: Buffer = Buffer.alloc(0);
  private ended = false;
  private iter: AsyncIterator<Buffer>;

  constructor(stream: Readable) {
    this.iter = stream[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  }

  async readExact(n: number): Promise<Buffer | null> {
    while (this.buffer.length < n && !this.ended) {
      const next = await this.iter.next();
      if (next.done) {
        this.ended = true;
        break;
      }
      const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    }
    if (this.buffer.length < n) {
      if (this.buffer.length === 0) return null;
      throw new Error("tar 数据流意外截断。");
    }
    const out = this.buffer.subarray(0, n);
    this.buffer = this.buffer.subarray(n);
    return out;
  }

  async pipeExact(n: number, dest?: NodeJS.WritableStream): Promise<void> {
    let remaining = n;
    while (remaining > 0) {
      if (this.buffer.length === 0 && !this.ended) {
        const next = await this.iter.next();
        if (next.done) {
          this.ended = true;
          break;
        }
        const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
        this.buffer = chunk;
      }
      if (this.buffer.length === 0) {
        throw new Error("tar 数据流在读取文件内容时意外截断。");
      }
      const take = Math.min(remaining, this.buffer.length);
      const part = this.buffer.subarray(0, take);
      this.buffer = this.buffer.subarray(take);
      remaining -= take;
      if (dest) {
        const ok = dest.write(part);
        if (!ok) await new Promise<void>((resolve) => dest.once("drain", resolve));
      }
    }
  }

  async skipPadding(size: number): Promise<void> {
    const rem = size % TAR_BLOCK_SIZE;
    if (rem === 0) return;
    await this.pipeExact(TAR_BLOCK_SIZE - rem);
  }
}

export function sanitizeArchiveEntryPath(raw: string): string | null {
  const normalized = posix.normalize(raw.replace(/\\/g, "/")).replace(/^\/+/, "").replace(/\/+$/, "");
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    return null;
  }
  return normalized;
}

export async function readTarEntries(
  tarStream: Readable,
  visitor: (
    meta: TarHeaderMeta,
    readContent: (dest?: NodeJS.WritableStream) => Promise<Buffer | void>,
  ) => Promise<boolean | void>,
): Promise<void> {
  const reader = new ChunkReader(tarStream);
  let nextPax: Record<string, string> = {};
  let nextGnuPath: string | undefined;
  let nextGnuLink: string | undefined;

  while (true) {
    const header = await reader.readExact(TAR_BLOCK_SIZE);
    if (!header || isZeroBlock(header)) break;

    const declaredSum = parseOctal(header, 148, 8);
    if (declaredSum !== computeChecksum(header)) {
      throw new Error("tar 文件头校验失败，备份可能已损坏。");
    }

    const typeflag = String.fromCharCode(header[156] || 0x30);
    const rawName = readCString(header, 0, 100);
    const rawPrefix = readCString(header, 345, 155);
    let path = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
    let linkname = readCString(header, 157, 100);
    let size = parseOctal(header, 124, 12);
    const mode = parseOctal(header, 100, 8);
    const mtimeSec = parseOctal(header, 136, 12);

    if (typeflag === "x") {
      const paxData = (await reader.readExact(size)) ?? Buffer.alloc(0);
      await reader.skipPadding(size);
      nextPax = { ...nextPax, ...parsePaxRecords(paxData) };
      continue;
    }
    if (typeflag === "g") {
      await reader.pipeExact(size);
      await reader.skipPadding(size);
      continue;
    }
    if (typeflag === "L") {
      const buf = (await reader.readExact(size)) ?? Buffer.alloc(0);
      await reader.skipPadding(size);
      nextGnuPath = buf.toString("utf8").replace(/\0+$/, "");
      continue;
    }
    if (typeflag === "K") {
      const buf = (await reader.readExact(size)) ?? Buffer.alloc(0);
      await reader.skipPadding(size);
      nextGnuLink = buf.toString("utf8").replace(/\0+$/, "");
      continue;
    }

    if (nextPax.path) path = nextPax.path;
    else if (nextGnuPath) path = nextGnuPath;
    if (nextPax.linkpath) linkname = nextPax.linkpath;
    else if (nextGnuLink) linkname = nextGnuLink;
    if (nextPax.size) {
      const paxSize = Number(nextPax.size);
      if (Number.isFinite(paxSize) && paxSize >= 0) size = paxSize;
    }
    nextPax = {};
    nextGnuPath = undefined;
    nextGnuLink = undefined;

    const cleanPath = sanitizeArchiveEntryPath(path);
    if (!cleanPath) {
      await reader.pipeExact(size);
      await reader.skipPadding(size);
      continue;
    }

    const kind: TarHeaderMeta["kind"] =
      typeflag === "5" || path.endsWith("/")
        ? "dir"
        : typeflag === "2"
          ? "symlink"
          : typeflag === "0" || typeflag === "\0"
            ? "file"
            : "other";

    let consumed = false;
    const readContent = async (dest?: NodeJS.WritableStream): Promise<Buffer | void> => {
      if (consumed) return dest ? undefined : Buffer.alloc(0);
      consumed = true;
      if (dest) {
        await reader.pipeExact(size, dest);
        await reader.skipPadding(size);
        return undefined;
      }
      const collector = new PassThrough();
      const chunks: Buffer[] = [];
      collector.on("data", (c: Buffer) => chunks.push(c));
      await reader.pipeExact(size, collector);
      collector.end();
      await reader.skipPadding(size);
      return Buffer.concat(chunks);
    };

    const shouldContinue = await visitor(
      {
        path: cleanPath,
        kind,
        mode,
        size,
        mtime: new Date(mtimeSec * 1000),
        ...(kind === "symlink" ? { linkname } : {}),
      },
      readContent,
    );
    if (!consumed) {
      await reader.pipeExact(size);
      await reader.skipPadding(size);
    }
    if (shouldContinue === false) break;
  }
}

export async function extractTarToDirectory(
  tarStream: Readable,
  destDir: string,
  filter: (archivePath: string) => boolean = () => true,
): Promise<void> {
  mkdirSync(destDir, { recursive: true });
  const deferredDirTimes: Array<{ path: string; mtime: Date }> = [];

  await readTarEntries(tarStream, async (meta, readContent) => {
    if (!filter(meta.path)) return;
    const targetPath = join(destDir, meta.path);
    const normalizedRoot = normalize(destDir);
    if (!normalize(targetPath).startsWith(normalizedRoot)) {
      throw new Error(`tar 中包含越界路径：${meta.path}`);
    }

    if (meta.kind === "dir") {
      mkdirSync(targetPath, { recursive: true });
      deferredDirTimes.push({ path: targetPath, mtime: meta.mtime });
      return;
    }

    if (meta.kind === "symlink") {
      mkdirSync(dirname(targetPath), { recursive: true });
      symlinkSync(meta.linkname ?? "", targetPath);
      return;
    }

    if (meta.kind === "file") {
      mkdirSync(dirname(targetPath), { recursive: true });
      const ws = createWriteStream(targetPath, { mode: meta.mode ? meta.mode & 0o777 : 0o644 });
      await readContent(ws);
      await new Promise<void>((resolve, reject) => {
        ws.on("error", reject);
        ws.end(() => resolve());
      });
      if (meta.mode) chmodSync(targetPath, meta.mode & 0o777);
      utimesSync(targetPath, meta.mtime, meta.mtime);
    }
  });

  for (let i = deferredDirTimes.length - 1; i >= 0; i -= 1) {
    const dir = deferredDirTimes[i]!;
    try {
      utimesSync(dir.path, dir.mtime, dir.mtime);
    } catch {
      // ignore
    }
  }
}
