// 一份按行追加的对话记录：助手、话题、群成员、任务、动态的会话（pi 的格式），以及群的时间线。内容在数据库里。
//
// pi 自己只会读写文件。它有「内存会话」：条目从外面给，写的那两个方法什么都不做。这里把那两个方法接到数据库上，
// 压缩、分支、改上下文都照旧由 pi 做，每加一条就写一行。
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { CURRENT_SESSION_VERSION, SessionManager } from "@earendil-works/pi-coding-agent";
import { userDb } from "./db.ts";

/** 整份读的时候一段读这么多字符。 */
const SCAN_CHUNK = 1024 * 1024;
/** 比这短的行整个留在内存里，省不出多少。 */
const LARGE_LINE = 4 * 1024;

export class SessionLog {
  /** path 是相对数据目录的路径，如 assistants/hob/router.jsonl。 */
  constructor(readonly home: string, readonly path: string) {}

  /** 和这份记录放在一起的文件（太长的工具输出）所在的目录。 */
  get dir(): string {
    return join(this.home, dirname(this.path));
  }

  /** size 是行数，mtimeMs 是最后一次写的时间：和上次记下的一样就是没变过。没有这份记录就没有。 */
  stat(): { size: number; mtimeMs: number } | undefined {
    const stat = userDb(this.home).logStat(this.path);
    return stat && { size: stat.seq, mtimeMs: stat.at };
  }

  append(line: unknown): void {
    userDb(this.home).append(this.path, line);
  }

  lines<T>(): T[] {
    return userDb(this.home).lines<T>(this.path);
  }

  /** 末尾这么多字符里的行（JSON 原文），从旧到新。 */
  tail(size: number): string[] {
    return userDb(this.home).chunk(this.path, { before: Number.MAX_SAFE_INTEGER }, size).lines.map((line) => line.data);
  }

  /** 从末尾一段一段往回读，每段里从旧到新；atStart 是说已经读到开头。 */
  *backward(size: number): Generator<{ lines: string[]; atStart: boolean }> {
    let before = Number.MAX_SAFE_INTEGER;
    for (;;) {
      const { lines, done } = userDb(this.home).chunk(this.path, { before }, size);
      if (lines.length) yield { lines: lines.map((line) => line.data), atStart: done };
      if (done || !lines.length) return;
      before = lines[0]!.seq;
    }
  }

  /** 同上；onChunk 返回 false 就不再往回读。 */
  chunksBackward(size: number, onChunk: (lines: string[], atStart: boolean) => boolean | void): void {
    for (const { lines, atStart } of this.backward(size)) if (onChunk(lines, atStart) === false) return;
  }

  /** 从头（或 after 后面）一段一段读完，每段是几行 JSON 原文。 */
  *chunks(after = 0): Generator<string[]> {
    for (;;) {
      const { lines, done } = userDb(this.home).chunk(this.path, { after }, SCAN_CHUNK);
      if (lines.length) yield lines.map((line) => line.data);
      if (done) return;
      after = lines.at(-1)!.seq;
    }
  }

  /** 同上，段和段之间让别的请求先跑，带上行号。 */
  async *scan(after = 0): AsyncGenerator<{ seq: number; data: string }[]> {
    for (;;) {
      const { lines, done } = userDb(this.home).chunk(this.path, { after }, SCAN_CHUNK);
      if (lines.length) yield lines;
      if (done) return;
      after = lines.at(-1)!.seq;
      await nextTurn();
    }
  }

  /**
   * 每一行一个对象，省内存的读法。一段对话能有上百 MB，绝大部分是最近一次压缩以前的工具输出、图片和系统提示词，
   * 模型早就不看了：这些不装进来，谁读到那个字段再去库里取那一行。用起来和 lines 一样。
   */
  entries<T>(): T[] {
    return [...this.partsBackward<T>()].flat().reverse();
  }

  /** 从末尾往回一段一段给，每段里也是从新到旧：先遇到最近一次压缩，才知道更早的哪些模型还看得到。 */
  private *partsBackward<T>(): Generator<T[]> {
    // 最近一次压缩留下来的第一条；读过了它，再往前的模型就看不到了。没压缩过就是全部看得到
    let first: string | undefined, past = false;
    for (let before = Number.MAX_SAFE_INTEGER; ;) {
      const { lines, done } = userDb(this.home).chunk(this.path, { before }, SCAN_CHUNK);
      if (lines.length) yield lines.reverse().map(({ seq, data }) => {
        const entry = JSON.parse(data) as T & { type?: string; id?: string; firstKeptEntryId?: string; message?: { role?: string } };
        if (past && data.length > LARGE_LINE && entry.type === "message" && entry.message?.role !== "assistant") this.hollow(seq, entry.message as Record<string, unknown>);
        if (first === undefined && entry.type === "compaction") first = entry.firstKeptEntryId ?? "";
        if (first && entry.id === first) past = true;
        return entry;
      });
      if (done || !lines.length) return;
      before = lines.at(-1)!.seq;
    }
  }

  /** 大的字段换成读的时候才去取。 */
  private hollow(seq: number, message: Record<string, unknown>): void {
    for (const key of ["content", "details"]) {
      if (message[key] === undefined) continue;
      Object.defineProperty(message, key, {
        enumerable: true,
        configurable: true,
        get: () => {
          const data = userDb(this.home).rawLine(this.path, seq);
          return data === undefined ? [] : (JSON.parse(data) as { message: Record<string, unknown> }).message[key];
        },
      });
    }
  }

  /** 打开成 pi 的会话，没有就新建。加进去的每一条马上写进数据库。 */
  open(cwd: string, entries = this.entries<{ type?: string; version?: number }>()): SessionManager {
    const version = entries.find((entry) => entry.type === "session")?.version;
    const manager = SessionManager.inMemory(cwd, undefined, entries as never);
    const inner = manager as unknown as { sessionFile?: string; sessionDir: string; fileEntries: unknown[]; _persist: (entry: unknown) => void; _rewriteFile: () => void };
    // 没有这个文件；压缩诊断和扩展按这个路径找它旁边的位置
    inner.sessionFile = join(this.home, this.path);
    inner.sessionDir = this.dir;
    inner._persist = (entry) => this.append(entry);
    inner._rewriteFile = () => userDb(this.home).replaceLines(this.path, inner.fileEntries);
    // 新会话先写下头；老版本格式的会话，pi 打开时已经换成新格式，也写回去
    if (manager.getHeader()?.version !== version) inner._rewriteFile();
    return manager;
  }

  /** 会话没开着时在末尾加一条自定义条目：接在最后一行后面就行，不用为了一行提示把整段对话打开。 */
  appendCustom(cwd: string, customType: string, data: unknown): { id: string; at: string } {
    const first = userDb(this.home).chunk(this.path, { after: 0 }, 1).lines[0], header = first && JSON.parse(first.data) as { type?: string; version?: number };
    if (header?.type !== "session" || header.version !== CURRENT_SESSION_VERSION) {
      const manager = this.open(cwd), id = manager.appendCustomEntry(customType, data);
      return { id, at: manager.getEntry(id)!.timestamp };
    }
    const last = JSON.parse(this.tail(1)[0]!) as { type: string; id: string };
    const id = randomUUID(), at = new Date().toISOString();
    this.append({ type: "custom", customType, data, id, parentId: last.type === "session" ? null : last.id, timestamp: at });
    return { id, at };
  }

  /** 有这份记录才打开。 */
  openExisting(cwd: string): SessionManager | undefined {
    return this.stat() && this.open(cwd);
  }

  /** 同上，段和段之间让别的请求先跑：上百 MB 的对话一口气读完要大半秒。读到一半 stopped 了就不读了，也不给。 */
  async openExistingGently(cwd: string, stopped: () => boolean): Promise<SessionManager | undefined> {
    const stat = this.stat(), parts: { type?: string; version?: number }[][] = [];
    for (const part of this.partsBackward<{ type?: string; version?: number }>()) {
      parts.push(part);
      await nextTurn();
      if (stopped()) return undefined;
    }
    const now = this.stat();
    // 读的途中有人写过：重新读一遍，不拿缺了几行的
    if (now?.size !== stat?.size || now?.mtimeMs !== stat?.mtimeMs) return this.openExisting(cwd);
    return now && this.open(cwd, parts.flat().reverse());
  }
}
