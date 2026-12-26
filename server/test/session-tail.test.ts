import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import type { GroupItem, Item } from "../../shared/types.ts";
import {
  countAssistantMessages,
  EVENT_TYPE,
  ITEM_TYPE,
  ITEM_UPDATE_TYPE,
  readGroupHeadFromTail,
  readGroupWindowFromLog,
  readLead,
  readRecentGroupItems,
  readRecentItems,
  RECENT_TALK,
  readSessionHeadFromTail,
  readSessionTailSliceFromEntries,
  readSessionTailSliceFromLog,
  readSessionWindowFromEntries,
  readSessionWindowFromLog,
  USER_TYPE,
  walkSessionEntries,
} from "../src/session-tail.ts";
import { logAt, rmSync, writeFileSync } from "./stored-files.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hob-session-tail-"));
  tempDirs.push(dir);
  return dir;
}

function buildRichEntries(): SessionEntry[] {
  const entries: SessionEntry[] = [];
  let seq = 0;
  const ts = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();
  const nextId = () => `e-${++seq}`;
  let parentId: string | null = null;
  const push = (entry: Record<string, unknown>) => {
    const id = (entry.id as string | undefined) ?? nextId();
    const full = { ...entry, id, parentId } as unknown as SessionEntry;
    parentId = id;
    entries.push(full);
    return id;
  };

  // 长中文载荷，确保文件超过 250 KB、跨越多块 64 KB 边界并切到多字节字符上
  const pad = "观测站夜空记录与赤道仪校准参数：".repeat(35);

  for (let round = 0; round < 120; round += 1) {
    // 1. 普通用户消息 + 工具调用 + 助手回复
    push({ type: "custom", customType: USER_TYPE, timestamp: ts(round * 10 + 1), data: { text: `用户问题 ${round} ${pad.slice(0, 120)}` } });
    push({ type: "message", timestamp: ts(round * 10 + 2), message: { role: "user", content: `用户问题 ${round}`, timestamp: Date.parse(ts(round * 10 + 2)) } });
    push({
      type: "message",
      timestamp: ts(round * 10 + 3),
      message: {
        role: "assistant",
        api: "openai-completions",
        provider: "hob-faux",
        model: "faux-1",
        stopReason: "toolUse",
        timestamp: Date.parse(ts(round * 10 + 3)),
        usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        content: [{ type: "toolCall", id: `tc-${round}`, name: "read", arguments: { path: `log-${round}.txt` } }],
      },
    });
    push({
      type: "message",
      timestamp: ts(round * 10 + 4),
      message: {
        role: "toolResult",
        toolCallId: `tc-${round}`,
        toolName: "read",
        content: [{ type: "text", text: `工具返回 ${round} ${pad}` }],
        isError: false,
        timestamp: Date.parse(ts(round * 10 + 4)),
      },
    });
    // 偶发用户轮里带尾随 NO_REPLY（非事件轮，strip 后保留正文）
    const replyText = round === 15 ? `保留正文 ${pad.slice(0, 40)} NO_REPLY` : `助手回复 ${round} ${pad.slice(0, 180)}`;
    push({
      type: "message",
      timestamp: ts(round * 10 + 5),
      message: {
        role: "assistant",
        api: "openai-completions",
        provider: "hob-faux",
        model: "faux-1",
        stopReason: "stop",
        timestamp: Date.parse(ts(round * 10 + 5)),
        usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        content: [{ type: "text", text: replyText }],
      },
    });

    // 2. 定时事件 + NO_REPLY 静默轮
    if (round % 4 === 0) {
      push({
        type: "custom_message",
        customType: EVENT_TYPE,
        timestamp: ts(round * 10 + 6),
        content: "[hob-event] 定时检查",
        display: false,
        details: { routine: { id: "rt-1", name: "每小时巡检" } },
      });
      push({
        type: "message",
        timestamp: ts(round * 10 + 7),
        message: {
          role: "assistant",
          api: "openai-completions",
          provider: "hob-faux",
          model: "faux-1",
          stopReason: "stop",
          timestamp: Date.parse(ts(round * 10 + 7)),
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          content: [{ type: "text", text: "NO_REPLY" }],
        },
      });
    }

    // 3. 事件 + 图片 + 延后更新 + 转述卡（relay: true 应被跳过）+ cont 事件
    if (round % 6 === 1) {
      push({
        type: "custom_message",
        customType: EVENT_TYPE,
        timestamp: ts(round * 10 + 6),
        content: "[hob-event] 收到结果",
        display: false,
        details: { routine: { id: "rt-2", name: "成图推送" } },
      });
      const imgId = push({
        type: "custom",
        customType: ITEM_TYPE,
        timestamp: ts(round * 10 + 7),
        data: { kind: "image", prompt: `星野图 ${round}`, startedAt: ts(round * 10 + 7), status: "pending" },
      });
      push({
        type: "custom",
        customType: ITEM_TYPE,
        timestamp: ts(round * 10 + 8),
        data: { kind: "note", icon: "info", text: "转述跳过", relay: true },
      });
      // 模拟一段间隔后（甚至下一轮之后）更新图片状态
      if (round === 7) {
        // 这条会在后面几轮再更新
        push({
          type: "custom_message",
          customType: EVENT_TYPE,
          timestamp: ts(round * 10 + 8),
          content: "[hob-event] 继续",
          display: false,
          details: { cont: true },
        });
      }
      push({
        type: "custom",
        customType: ITEM_UPDATE_TYPE,
        timestamp: ts(round * 10 + 9),
        data: { id: imgId, status: "done", path: `/tmp/img-${round}.png` },
      });
    }

    // 4. 压缩条目与报错回声（errorEcho 应被隐藏）
    if (round === 40 || round === 90) {
      push({
        type: "compaction",
        timestamp: ts(round * 10 + 9),
        summary: `前 ${round} 轮摘要 ${pad.slice(0, 80)}`,
        firstKeptEntryId: entries[Math.max(0, entries.length - 5)]!.id,
        tokensBefore: 160000,
      });
      push({
        type: "message",
        timestamp: ts(round * 10 + 9),
        message: {
          role: "assistant",
          api: "openai-completions",
          provider: "hob-faux",
          model: "faux-1",
          stopReason: "error",
          errorMessage: "API Error: timeout",
          timestamp: Date.parse(ts(round * 10 + 9)),
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          content: [{ type: "text", text: "API Error: timeout" }],
        },
      });
    }
  }

  // 把最早的一张图在文件末尾补一次更新（跨多个 64 KB 块更新前面条目）
  const firstImg = entries.find((e) => e.type === "custom" && e.customType === ITEM_TYPE && (e.data as { kind?: string }).kind === "image");
  if (firstImg) {
    push({
      type: "custom",
      customType: ITEM_UPDATE_TYPE,
      timestamp: ts(9999),
      data: { id: firstImg.id, status: "failed", error: "跨块延后失败" },
    });
  }

  return entries;
}

function writeSessionFile(file: string, entries: readonly SessionEntry[]): void {
  const header = { type: "session", version: 3, id: "sess-tail-test", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/tmp" };
  writeFileSync(file, `${[header, ...entries].map((e) => JSON.stringify(e)).join("\n")}\n`);
}

function sliceOldWay(all: readonly Item[], options: { before?: string; around?: string; limit: number }) {
  const { limit } = options;
  if (options.around) {
    const idx = all.findIndex((item) => item.id === options.around);
    if (idx === -1) {
      const start = Math.max(0, all.length - limit);
      return { items: all.slice(start), hasMore: start > 0, hasMoreAfter: false };
    }
    const halfBefore = Math.floor((limit - 1) / 2);
    let start = Math.max(0, idx - halfBefore);
    const end = Math.min(all.length, start + limit);
    start = Math.max(0, end - limit);
    return { items: all.slice(start, end), hasMore: start > 0, hasMoreAfter: end < all.length };
  }
  const idx = options.before ? all.findIndex((item) => item.id === options.before) : -1;
  const end = idx === -1 ? all.length : idx;
  const start = Math.max(0, end - limit);
  return { items: all.slice(start, end), hasMore: start > 0 };
}

describe("session-tail 反向分页与全量 walk 等价性", () => {
  it("多块大文件：逐页翻页（before=）结果、id、lead、routine、image update 和 hasMore 与全量 walk 完全一致", () => {
    const dir = makeTmpDir();
    const file = join(dir, "router.jsonl");
    const entries = buildRichEntries();
    writeSessionFile(file, entries);

    const expectedAll = walkSessionEntries(entries).items;
    const totalAssistantCount = countAssistantMessages(logAt(file));
    expect(totalAssistantCount).toBe(entries.filter((e) => e.type === "message" && e.message.role === "assistant").length);

    for (const limit of [17, 50]) {
      let before: string | undefined;
      const collectedFromFile: Item[] = [];
      const collectedFromEntries: Item[] = [];
      let safety = 0;

      while (safety < 100) {
        safety += 1;
        const oldPage = sliceOldWay(expectedAll, { before, limit });
        const filePage = readSessionWindowFromLog(logAt(file), { before, limit }, totalAssistantCount);
        const memPage = readSessionWindowFromEntries(entries, { before, limit });

        expect(filePage.items).toEqual(oldPage.items);
        expect(filePage.hasMore).toBe(oldPage.hasMore);
        expect(memPage.items).toEqual(oldPage.items);
        expect(memPage.hasMore).toBe(oldPage.hasMore);

        collectedFromFile.unshift(...filePage.items);
        collectedFromEntries.unshift(...memPage.items);

        if (!filePage.hasMore) break;
        before = filePage.items[0]!.id;
      }

      expect(collectedFromFile).toEqual(expectedAll);
      expect(collectedFromEntries).toEqual(expectedAll);
    }
  });

  it("近况和全量推导的末尾一样，只读到那么久以前；再早的留最后几句话", () => {
    const file = join(makeTmpDir(), "router.jsonl");
    const entries = buildRichEntries();
    writeSessionFile(file, entries);
    const log = logAt(file), full = walkSessionEntries(entries).items, total = countAssistantMessages(log);
    const talk = (items: readonly { kind: string }[]) => items.filter((item) => item.kind === "user" || item.kind === "assistant").length;
    const lineCount = log.lines().length;
    for (const back of [0, 1, 7, 60, 300, 2000]) {
      const since = Date.parse(full[Math.max(0, full.length - 1 - back)]!.at);
      let read = 0;
      const items = readRecentItems(new Proxy(log, { get: (target, key) => key === "backward"
        ? function* (size: number) { for (const part of target.backward(size)) { read += part.lines.length; yield part; } }
        : Reflect.get(target, key) }), since, total);
      expect(items).toEqual(full.slice(-items.length));
      expect(full.slice(0, -items.length).every((item) => Date.parse(item.at) < since)).toBe(true);
      expect(talk(items)).toBeGreaterThanOrEqual(Math.min(RECENT_TALK, talk(full)));
      if (back < 10) expect(read).toBeLessThan(lineCount / 2);
    }
    expect(readRecentItems(log, Infinity, total).length).toBeLessThan(40);
  });

  it("群的近况也一样", () => {
    const file = join(makeTmpDir(), "timeline.jsonl");
    const all: GroupItem[] = Array.from({ length: 400 }, (_, i) => ({ kind: i % 5 ? "assistant" : "user", id: `g-${i + 1}`, at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), speaker: i % 5 ? "hob" : "user", text: `第 ${i} 句` }) as GroupItem);
    writeFileSync(file, all.map((item) => JSON.stringify(item)).join("\n") + "\n");
    expect(readRecentGroupItems(logAt(file), Date.parse(all[150]!.at))[0]!.id <= all[150]!.id).toBe(true);
    const items = readRecentGroupItems(logAt(file), Date.parse(all[390]!.at));
    expect(items).toEqual(all.slice(-items.length));
    expect(items.length).toBeLessThan(100);
  });

  it("助手条数接着上次数到的往后数，和整份数的一样", () => {
    const file = join(makeTmpDir(), "router.jsonl");
    const entries = buildRichEntries();
    writeSessionFile(file, entries.slice(0, -30));
    const log = logAt(file), before = readSessionHeadFromTail(log, true);
    expect(before.assistantCount).toBe(countAssistantMessages(log));
    for (const entry of entries.slice(-30)) log.append(entry);
    expect(readSessionHeadFromTail(log).assistantCount).toBeUndefined();
    expect(readSessionHeadFromTail(log, false, before).assistantCount).toBe(countAssistantMessages(log));
  });

  it("head 摘要与尾部缓存切片与全量推导一致", () => {
    const dir = makeTmpDir();
    const file = join(dir, "router.jsonl");
    const entries = buildRichEntries();
    writeSessionFile(file, entries);

    const full = walkSessionEntries(entries);
    const totalAssistant = countAssistantMessages(logAt(file));

    const headNoCount = readSessionHeadFromTail(logAt(file), false);
    const headWithCount = readSessionHeadFromTail(logAt(file), true);
    const expectedTimes = full.items.filter((item) => item.kind === "assistant").map((item) => item.at).sort().slice(-100);
    const expectedLast = [...full.items].reverse().find((item) => item.kind === "assistant" || item.kind === "user" || item.kind === "note");

    expect(headNoCount.recentAssistantTimes).toEqual(expectedTimes);
    expect(headNoCount.last).toEqual({ text: (expectedLast as { text: string }).text, at: expectedLast!.at });
    expect(headWithCount.assistantCount).toBe(totalAssistant);
    expect(headWithCount.recentAssistantTimes).toEqual(expectedTimes);

    const tailFile = readSessionTailSliceFromLog(logAt(file), 120, totalAssistant);
    const tailMem = readSessionTailSliceFromEntries(entries, 120);
    expect(tailFile.items).toEqual(full.items.slice(-120));
    expect(tailFile.hasMoreBefore).toBe(true);
    expect(tailFile.lead).toBe(full.lead);
    expect(readLead(logAt(file))).toBe(full.lead);
    expect(tailMem.items).toEqual(full.items.slice(-120));
    expect(tailMem.hasMoreBefore).toBe(true);
    expect(tailMem.lead).toBe(full.lead);
  });

  it("around= 定位第一条、中间条（含 a-N 和跨块改过状态的图）、最后一条和不存在的 id", () => {
    const dir = makeTmpDir();
    const file = join(dir, "router.jsonl");
    const entries = buildRichEntries();
    writeSessionFile(file, entries);

    const expectedAll = walkSessionEntries(entries).items;
    const totalAssistant = countAssistantMessages(logAt(file));
    const firstId = expectedAll[0]!.id;
    const lastId = expectedAll.at(-1)!.id;
    const middleAssistant = expectedAll[Math.floor(expectedAll.length / 2)]!.id;
    const updatedImg = expectedAll.find((item) => item.kind === "image" && item.status === "failed")!.id;

    for (const target of [firstId, updatedImg, middleAssistant, lastId, "a-999999", "missing-id"]) {
      for (const limit of [10, 21]) {
        const expected = sliceOldWay(expectedAll, { around: target, limit });
        const fromFile = readSessionWindowFromLog(logAt(file), { around: target, limit }, totalAssistant);
        const fromMem = readSessionWindowFromEntries(entries, { around: target, limit });

        expect(fromFile.items).toEqual(expected.items);
        expect(fromFile.hasMore).toBe(expected.hasMore);
        expect(fromFile.hasMoreAfter).toBe(expected.hasMoreAfter);
        expect(fromMem.items).toEqual(expected.items);
        expect(fromMem.hasMore).toBe(expected.hasMore);
        expect(fromMem.hasMoreAfter).toBe(expected.hasMoreAfter);
      }
    }
  });
});

describe("群 timeline 反向分页与全量还原等价性", () => {
  function expectedGroupTimeline(lines: GroupItem[]): GroupItem[] {
    const map = new Map<string, GroupItem>();
    for (const item of lines) map.set(item.id, item);
    return [...map.values()].filter((item) => item.kind !== "assistant" || item.text.trim().length > 0);
  }

  it("多块群时间线：流式更新、跨块图片更新、before= 逐页和 around= 边界完全一致", () => {
    const dir = makeTmpDir();
    const file = join(dir, "timeline.jsonl");
    const raw: GroupItem[] = [];
    const pad = "群协作施工记录与验收清单：".repeat(30);
    let seq = 0;
    const nextId = () => `g-${++seq}`;
    const ts = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();

    for (let i = 0; i < 220; i += 1) {
      const uid = nextId();
      raw.push({ kind: "user", speaker: "user", id: uid, at: ts(i * 4 + 1), text: `群提问 ${i} ${pad.slice(0, 150)}` });
      const aid = nextId();
      // 模拟流式先写空、再收尾（其中第 30 条最后变成空 NO_REPLY 被过滤）
      raw.push({ kind: "assistant", speaker: "hob", id: aid, at: ts(i * 4 + 2), text: "", streaming: true });
      raw.push({ kind: "assistant", speaker: "hob", id: aid, at: ts(i * 4 + 3), text: i === 30 ? "" : `群回答 ${i} ${pad.slice(0, 220)}` });
      if (i === 5) {
        const imgId = nextId();
        raw.push({ kind: "image", speaker: "hob", id: imgId, at: ts(i * 4 + 4), prompt: "施工图", startedAt: ts(i * 4 + 4), status: "pending" });
      }
    }
    // 跨块在末尾更新早期图片 g-13（或对应的 image）
    const earlyImg = raw.find((item) => item.kind === "image")!;
    raw.push({ ...earlyImg, status: "done", path: "/tmp/group-plan.png" } as GroupItem);

    writeFileSync(file, `${raw.map((item) => JSON.stringify(item)).join("\n")}\n`);

    const expectedAll = expectedGroupTimeline(raw);
    const head = readGroupHeadFromTail(logAt(file));
    expect(head.maxSeq).toBe(seq);
    expect(head.hasStreaming).toBe(false);
    expect(head.recentAssistantTimes).toEqual(
      expectedAll.filter((i) => i.kind === "assistant").map((i) => i.at).sort().slice(-100),
    );

    // 逐页翻页对照
    let before: string | undefined;
    const collected: GroupItem[] = [];
    for (let step = 0; step < 30; step += 1) {
      const oldPage = sliceOldWay(expectedAll, { before, limit: 25 });
      const tailPage = readGroupWindowFromLog(logAt(file), { before, limit: 25 });
      expect(tailPage.items).toEqual(oldPage.items);
      expect(tailPage.hasMore).toBe(oldPage.hasMore);
      collected.unshift(...tailPage.items);
      if (!tailPage.hasMore) break;
      before = tailPage.items[0]!.id;
    }
    expect(collected).toEqual(expectedAll);

    // around= 对照（含早期被跨块更新的图、首条、中间条、末条、不存在 id）
    for (const target of [expectedAll[0]!.id, earlyImg.id, expectedAll[Math.floor(expectedAll.length / 2)]!.id, expectedAll.at(-1)!.id, "g-999999"]) {
      const oldPage = sliceOldWay(expectedAll, { around: target, limit: 15 });
      const tailPage = readGroupWindowFromLog(logAt(file), { around: target, limit: 15 });
      expect(tailPage.items).toEqual(oldPage.items);
      expect(tailPage.hasMore).toBe(oldPage.hasMore);
      expect(tailPage.hasMoreAfter).toBe(oldPage.hasMoreAfter);
    }
  });
});
