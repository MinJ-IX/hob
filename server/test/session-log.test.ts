import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findOriginalToolResult } from "../src/compaction/tool-output.ts";
import { closeDb, UserDb, userDb } from "../src/db.ts";
import { SessionLog } from "../src/session-log.ts";
import { deriveTurnTranscript } from "../src/transcript.ts";

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "hob-session-log-")); });
afterEach(() => { closeDb(home); rmSync(home, { recursive: true, force: true }); });

const PATH = "assistants/hob/router.jsonl";
const user = (text: string) => ({ role: "user" as const, content: text, timestamp: 1 });
const reply = (text: string) => ({
  role: "assistant" as const, api: "openai-completions" as const, provider: "p", model: "m", stopReason: "stop" as const, timestamp: 2,
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  content: [{ type: "text" as const, text }],
});

describe("SessionLog", () => {
  it("每种条目加进去就在库里：压缩、分支、改上下文之后重开，看到的上下文和没关过一样", () => {
    const log = new SessionLog(home, PATH);
    const live = log.open("/work");
    // 新会话一打开就有头：第一条回复之前被打断，用户的话也在
    expect(log.lines<{ type: string; cwd: string }>()).toMatchObject([{ type: "session", cwd: "/work" }]);
    const first = live.appendMessage(user("第一句"));
    live.appendMessage(reply("第一答"));
    live.appendCustomEntry("hob.item", { kind: "note", text: "说明" });
    live.appendCustomMessageEntry("hob.event", "事件", false, { proactive: true });
    live.appendModelChange("p", "m2");
    live.appendThinkingLevelChange("high");
    const kept = live.appendMessage(user("第二句"));
    const edited = live.appendMessage(reply("很长的第二答"));
    live.appendContextEdit(edited, { content: "短答" });
    live.appendCompaction("前面聊了第一句", kept, 1000);
    live.appendMessage(user("第三句"));
    const same = (a: SessionManager, b: SessionManager) => {
      expect(a.getEntries()).toEqual(b.getEntries());
      expect(a.getLeafId()).toBe(b.getLeafId());
      expect(a.buildSessionContext()).toEqual(b.buildSessionContext());
      expect(a.getTree()).toEqual(b.getTree());
    };
    same(log.open("/work"), live);
    // 回到前面另起一支
    live.branchWithSummary(first, "换个方向");
    live.appendMessage(user("另一个第二句"));
    same(log.open("/work"), live);
    expect(live.getEntries().length + 1).toBe(log.stat()!.size);
  });

  it("压缩点以前的大块内容不装进内存，读到时从库里取：看到的和整份读的一样", () => {
    const log = new SessionLog(home, PATH), big = "风速与洋流 ".repeat(2000);
    const live = log.open("/work");
    const result = (id: string, text: string) => ({ role: "toolResult" as const, toolCallId: id, toolName: "read", isError: false, timestamp: 3, details: { text }, content: [{ type: "text" as const, text }, { type: "image" as const, data: big, mimeType: "image/png" }] });
    live.appendMessage({ ...user(""), content: [{ type: "image", data: big, mimeType: "image/png" }, { type: "text", text: "看看这张海图" }] });
    live.appendMessage(reply("看了"));
    const old = live.appendMessage(result("t1", `早先的 ${big}`));
    live.appendMessage(reply(`很长的回复 ${big}`));
    live.appendMessage(result("t2", "短的"));
    const kept = live.appendMessage(user("接着看"));
    const fresh = live.appendMessage(result("t3", `压缩后还留着的 ${big}`));
    live.appendCompaction("看过海图", kept, 1000);
    const newest = live.appendMessage(result("t4", `最新的 ${big}`));

    const reads = vi.spyOn(UserDb.prototype, "rawLine");
    const opened = log.open("/work");
    // 发给模型的、按轮切步骤，都不用去取旧的
    expect(opened.buildSessionContext()).toEqual(live.buildSessionContext());
    expect(deriveTurnTranscript(opened.getEntries(), { assistantId: "hob", itemId: "current" })).toEqual(deriveTurnTranscript(live.getEntries(), { assistantId: "hob", itemId: "current" }));
    expect(reads).not.toHaveBeenCalled();
    const inMemory = (id: string) => !Object.getOwnPropertyDescriptor((opened.getEntry(id) as { message: object }).message, "content")!.get;
    expect([old, fresh, newest].map(inMemory)).toEqual([false, true, true]);
    expect(findOriginalToolResult(opened.getBranch(), "t1")).toEqual(findOriginalToolResult(live.getBranch(), "t1"));
    expect(reads).toHaveBeenCalled();
    expect(opened.getEntries()).toEqual(live.getEntries());
    // 整份写回去也不丢内容
    const before = log.lines();
    (opened as unknown as { _rewriteFile: () => void })._rewriteFile();
    expect(log.lines()).toEqual(before);
    reads.mockRestore();
  });

  it("没开着的会话直接在末尾加一条：接在最后一条后面，再打开看得到", () => {
    const log = new SessionLog(home, PATH);
    // 还没有这份记录：先有头
    const first = log.appendCustom("/work", "hob.item", { kind: "note", text: "一" });
    const live = log.open("/work"), said = live.appendMessage(user("说一句"));
    const whole = vi.spyOn(SessionLog.prototype, "entries");
    const second = log.appendCustom("/work", "hob.item", { kind: "note", text: "二" });
    expect(whole).not.toHaveBeenCalled();
    whole.mockRestore();
    const opened = log.open("/work");
    expect(opened.getEntry(second.id)).toMatchObject({ parentId: said, timestamp: second.at, data: { text: "二" } });
    expect(opened.getBranch().map((entry) => entry.id)).toEqual([first.id, said, second.id]);
  });

  it("一段一段地打开：和一口气打开的一样，中间让别的先跑；途中有人写过就重新读，关了就停", async () => {
    const log = new SessionLog(home, PATH), big = "潮位 ".repeat(150_000);
    const live = log.open("/work");
    for (let i = 0; i < 6; i += 1) live.appendMessage({ ...user(`${i} ${big}`), timestamp: i });
    let turns = 0, reading = true;
    const others = () => { turns += 1; if (reading) setImmediate(others); };
    setImmediate(others);
    const same = await log.openExistingGently("/work", () => false);
    reading = false;
    expect(turns).toBeGreaterThan(2);
    expect(same!.getEntries()).toEqual(live.getEntries());
    expect(same!.getLeafId()).toBe(live.getLeafId());

    const opening = log.openExistingGently("/work", () => false);
    const added = live.appendMessage(user("读的途中又说了一句"));
    expect((await opening)!.getLeafId()).toBe(added);

    const chunks = vi.spyOn(UserDb.prototype, "chunk");
    expect(await log.openExistingGently("/work", () => true)).toBeUndefined();
    expect(chunks).toHaveBeenCalledTimes(1);
    chunks.mockRestore();
    expect(await new SessionLog(home, "assistants/hob/none.jsonl").openExistingGently("/work", () => false)).toBeUndefined();
  });

  it("老版本格式的会话：打开时换成新格式并写回去，之后接着写", () => {
    const log = new SessionLog(home, PATH);
    userDb(home).replaceLines(PATH, [
      { type: "session", id: "old", timestamp: "2025-01-01T00:00:00.000Z", cwd: "/old" },
      { type: "message", timestamp: "2025-01-01T00:00:01.000Z", message: user("老的一句") },
    ]);
    const before = log.stat()!;
    const manager = log.open("/work");
    expect(manager.getEntries()).toMatchObject([{ type: "message", parentId: null, id: expect.any(String) }]);
    expect(log.lines()).toEqual([manager.getHeader(), ...manager.getEntries()]);
    expect(userDb(home).logStat(PATH)!.rev).toBeGreaterThan(0);
    expect(log.stat()!.size).toBe(before.size);
    manager.appendMessage(user("新的一句"));
    expect(log.open("/work").getEntries()).toEqual(manager.getEntries());
  });

  it("写不进去：报错，内存里也不留这一条，后面的条目不会挂在不存在的上一条下面", () => {
    const log = new SessionLog(home, PATH);
    const manager = log.open("/work");
    const kept = manager.appendMessage(user("写进去了"));
    const db = userDb(home);
    const append = db.append.bind(db);
    db.append = () => { throw new Error("磁盘满了"); };
    expect(() => manager.appendMessage(user("没写进去"))).toThrow("磁盘满了");
    db.append = append;
    const next = manager.appendMessage(user("好了以后"));
    expect(manager.getEntry(next)!.parentId).toBe(kept);
    expect(log.open("/work").getEntries()).toEqual(manager.getEntries());
  });

  it("往回一段一段读：顺序、内容和整份读一样，读到开头时说一声；没有这份就一段都不给", () => {
    const log = new SessionLog(home, PATH);
    log.chunksBackward(100, () => { throw new Error("不该来"); });
    expect(log.stat()).toBeUndefined();
    expect(log.openExisting("/work")).toBeUndefined();
    const lines = Array.from({ length: 50 }, (_, index) => ({ index, text: "字".repeat(index % 7 === 0 ? 300 : 5) }));
    for (const line of lines) log.append(line);
    for (const size of [1, 100, 1_000, 1_000_000]) {
      const seen: unknown[][] = [];
      const starts: boolean[] = [];
      log.chunksBackward(size, (chunk, atStart) => { seen.unshift(chunk.map((line) => JSON.parse(line) as unknown)); starts.push(atStart); });
      expect(seen.flat()).toEqual(lines);
      expect(starts.lastIndexOf(true)).toBe(starts.length - 1);
      expect(starts.filter(Boolean)).toHaveLength(1);
    }
    let calls = 0;
    log.chunksBackward(1, () => { calls += 1; return calls < 3; });
    expect(calls).toBe(3);
    expect(log.tail(1)).toEqual([JSON.stringify(lines.at(-1))]);
  });

  it("从头扫的时候别处还在写：已经有的一行不少，新加的可以有可以没有", async () => {
    const log = new SessionLog(home, PATH);
    for (let index = 0; index < 30; index += 1) log.append({ index, pad: "x".repeat(100_000) });
    const seen: number[] = [];
    for await (const batch of log.scan()) {
      seen.push(...batch.map((line) => (JSON.parse(line.data) as { index: number }).index));
      log.append({ index: 1000 });
    }
    expect(seen.filter((index) => index < 1000)).toEqual(Array.from({ length: 30 }, (_, index) => index));
  });
});
