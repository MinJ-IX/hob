import { expect, it, vi } from "vitest";
import { UserDb } from "../src/db.ts";
import { startRuntime } from "../src/lifecycle.ts";
import { makeHob } from "./helpers.ts";
import { fileOf, writeFileSync } from "./stored-files.ts";

// 搬过来的老用户，一段对话上百 MB。加载、首页推荐、主动看一眼、动态都只看近况，不能把整段读出来：一读就占住主线程，别人全卡着。
it("加载和看近况时不把整段对话读出来", async () => {
  const hob = makeHob({ port: 31504 }, { followUpSuggestions: true });
  try {
    const now = Date.now(), days = 60, big = "潮汐表与浮标读数 ".repeat(2000);
    const lines: object[] = [{ type: "session", version: 3, id: "light-load", timestamp: new Date(now).toISOString(), cwd: hob.home }];
    let parentId: string | null = null;
    const push = (entry: Record<string, unknown>, at: number) => { const id = `e${lines.length}`; lines.push({ type: entry.type, id, parentId, timestamp: new Date(at).toISOString(), ...entry }); parentId = id; };
    for (let i = 0; i < days * 10; i += 1) {
      const at = now - (days * 10 - i) * 0.1 * 86400_000;
      push({ type: "custom", customType: "hob.user", data: { text: `第 ${i} 次问潮位` } }, at);
      push({ type: "message", message: { role: "user", content: `第 ${i} 次问潮位` } }, at + 1);
      push({ type: "message", message: { role: "toolResult", toolCallId: `t${i}`, toolName: "read", content: [{ type: "text", text: big }], isError: false } }, at + 2);
      push({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `第 ${i} 次答潮位` }] } }, at + 3);
    }
    writeFileSync(fileOf(hob.runtime.store.routerLog("hob")), lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
    const total = lines.reduce((size, line) => size + JSON.stringify(line).length, 0);
    const whole = vi.spyOn(UserDb.prototype, "rawLines");
    let read = 0, longest = 0;
    const chunk = UserDb.prototype.chunk;
    vi.spyOn(UserDb.prototype, "chunk").mockImplementation(function (this: UserDb, ...args) {
      const result = chunk.apply(this, args), size = result.lines.reduce((sum, line) => sum + line.data.length, 0);
      if ("before" in args[1]) read += size; else longest = Math.max(longest, size);
      return result;
    });
    const all = vi.spyOn(hob.runtime.router, "allItems"), jobs = vi.spyOn(hob.runtime.store, "jobs");

    await startRuntime(hob.runtime);
    // 任务一个一个读，不在加载时一口气读完
    expect(jobs).not.toHaveBeenCalled();
    // 屏幕状态常常推，只看待处理的审批，用内存里那份
    const approvals = vi.spyOn(hob.runtime.store, "approvals");
    hob.runtime.desktopEvents.emit();
    expect(approvals).not.toHaveBeenCalled();
    const since = now - 7 * 86400_000;
    hob.runtime.router.bootstrap();
    // 一段一段读：读一处的中间，别的请求也能插进来
    const tail = vi.spyOn(UserDb.prototype, "chunk");
    tail.mockClear();
    let most = 0, reading = true;
    const others = () => { most = Math.max(most, tail.mock.calls.length); tail.mockClear(); if (reading) setImmediate(others); };
    setImmediate(others);
    await hob.runtime.router.warmRecent(since);
    reading = false;
    expect(most).toBeLessThan(10);
    expect(hob.runtime.proactive.collectFacts(new Date(now), { includeAssistantSteps: true })).toEqual([]);
    expect(hob.runtime.proactive.isBusy(new Date(now))).toBe(false);
    const recent = hob.runtime.router.recentItems("hob", undefined, since);
    // 序号照整段数的来，和打开对话看到的是同一条
    expect(recent.at(-1)).toMatchObject({ kind: "assistant", id: `a-${days * 10}` });
    expect(recent.length).toBeGreaterThanOrEqual(140);
    expect(recent.length).toBeLessThan(170);

    expect(all).not.toHaveBeenCalled();
    expect(whole.mock.calls.filter(([path]) => path.endsWith("router.jsonl"))).toEqual([]);
    // 往回读的合起来也只有一小半；从头数条数的每次只读一小段，段和段之间让开
    expect(read).toBeLessThan(total / 2);
    expect(longest).toBeLessThan(total / 5);
  } finally { vi.restoreAllMocks(); hob.close(); }
}, 30_000);
