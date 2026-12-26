import { describe, expect, it } from "vitest";
import type { JobStep } from "../../shared/types.ts";
import { barHeight, barsOf, currentRow, fmtClock, fmtStepDur, procRows, rowMs, stepLabel, stepSplit, usedDesktop } from "../src/run-steps.ts";

const START = "2026-12-01T01:00:00.000Z";
const at = (sec: number) => new Date(Date.parse(START) + sec * 1000).toISOString();
const tool = (id: string, sec: number, extra: Partial<JobStep> = {}): JobStep => ({ id, kind: "tool", at: at(sec), name: "read", title: "读取 a.ts", ...extra });

describe("时钟和用时的格式", () => {
  it.each([
    [0, "00:00"],
    [59_999, "00:59"],
    [65_000, "01:05"],
    [3_599_000, "59:59"],
    [3_600_000, "1:00:00"],
    [7_227_000, "2:00:27"],
    [-5, "00:00"],
  ])("fmtClock(%i) = %s", (ms, text) => {
    expect(fmtClock(ms)).toBe(text);
  });

  it("列表里的用时：秒、分秒，没有时长给空", () => {
    expect(fmtStepDur(undefined)).toBe("");
    expect(fmtStepDur(800)).toBe("1s");
    expect(fmtStepDur(12_000)).toBe("12s");
    expect(fmtStepDur(118_000)).toBe("1m58s");
    expect(fmtStepDur(65_000)).toBe("1m05s");
  });
});

describe("柱子", () => {
  it("高度按用时对数缩放：最高的那根到顶，没有用时的是最矮的", () => {
    expect(barHeight(60_000, 60_000)).toBe(40);
    expect(barHeight(0, 0)).toBe(5);
    expect(barHeight(1, 60_000)).toBe(5);
    expect(barHeight(1_000, 60_000)).toBeGreaterThan(5);
  });

  it("按整秒算：列表里都写 0s 的几步一样高", () => {
    expect(barHeight(120, 3_000)).toBe(barHeight(480, 3_000));
    expect(barHeight(480, 3_000)).toBe(5);
  });

  it("参照至少 30 秒：整个任务都很快时，几秒的一步不顶满", () => {
    expect(barHeight(3_000, 3_000)).toBeLessThan(20);
    expect(barHeight(30_000, 30_000)).toBe(40);
    expect(barHeight(120_000, 120_000)).toBe(40);
  });
});

describe("步骤的动作和对象", () => {
  it.each([
    [{ name: "bash", args: { command: "npm test" } }, { verb: "运行", kind: "run", obj: "npm test", mono: true }],
    [{ name: "read", args: { path: "src/a.ts" } }, { verb: "读取", kind: "read", obj: "src/a.ts", mono: true }],
    [{ name: "edit", args: { path: "src/b.ts" } }, { verb: "修改", kind: "edit", obj: "src/b.ts", mono: true }],
    [{ name: "write", args: { path: "out/r.md" } }, { verb: "写入", kind: "write", obj: "out/r.md", mono: true }],
    [{ name: "grep", args: { pattern: "TODO" } }, { verb: "搜索", kind: "search", obj: "TODO", mono: false }],
    [{ name: "web_search", args: { query: "封路公告" } }, { verb: "搜索", kind: "search", obj: "封路公告", mono: false }],
    [{ name: "web_fetch", args: { url: "https://example.org" } }, { verb: "打开网页", kind: "web", obj: "https://example.org", mono: true }],
    [{ name: "ls", args: { path: "data" } }, { verb: "查看目录", kind: "list", obj: "data", mono: true }],
    [{ name: "report", args: {} }, { verb: "提交结果", kind: "done", obj: "", mono: false }],
  ])("%j 的动作", (fields, expected) => {
    const label = stepLabel(tool("x", 0, { ...fields, title: "标题" }));
    expect(label).toMatchObject(expected);
  });

  it("认不出的工具：动作写调用，对象取服务端的标题", () => {
    expect(stepLabel(tool("x", 0, { name: "some_mcp_tool", title: "调用 weather · 查询" }))).toMatchObject({ verb: "调用", obj: "weather · 查询", kind: "other" });
  });

  it("没有参数的工具用标题做对象", () => {
    expect(stepLabel(tool("x", 0, { name: "edit", args: {}, title: "修改 c.ts" })).obj).toBe("修改 c.ts");
  });

  it("思考和说话取第一行", () => {
    expect(stepLabel({ id: "k", kind: "thinking", at: at(0), text: "先看表头\n再决定主键" })).toMatchObject({ verb: "思考", obj: "先看表头", kind: "think" });
    expect(stepLabel({ id: "s", kind: "text", at: at(0), from: "assistant", text: "好了" })).toMatchObject({ verb: "说", obj: "好了", kind: "say" });
  });
});

describe("过程的行", () => {
  it("偏移按任务开始时间算；一步的用时 = 模型想的时间 + 执行时间，思考不单独计时", () => {
    const rows = procRows(
      [
        { id: "k", kind: "thinking", at: at(0), text: "想一想" },
        tool("r", 0, { modelMs: 40_000, durationMs: 2 }),
        tool("r2", 0, { durationMs: 3000 }),
        { id: "s", kind: "text", from: "assistant", at: at(50), text: "做完了", modelMs: 6000 },
        { id: "k2", kind: "thinking", at: at(60), text: "最后一段" },
      ],
      START,
      false,
    );
    expect(rows.map((row) => [row.type, row.offsetMs, row.durMs])).toEqual([
      ["think", 0, undefined],
      ["tool", 0, 40_002],
      ["tool", 0, 3000],
      ["say", 50_000, 6000],
      ["think", 60_000, undefined],
    ]);
    expect(rows[4]!.running).toBe(false);
    expect(stepSplit(tool("x", 0, { modelMs: 62_000, durationMs: 2000 }))).toBe("模型想了 1m02s · 执行 2s");
    expect(stepSplit(tool("x", 0, { durationMs: 2000 }))).toBeUndefined();
  });

  it("还在跑的那步按开始时间实时算，不用记下来的模型时间", () => {
    const rows = procRows([tool("r", 0, { modelMs: 30_000, running: true })], START, true);
    expect(rows[0]!.durMs).toBeUndefined();
    expect(rowMs(rows[0]!, 45_000)).toBe(45_000);
  });

  it("任务还在跑时，末尾没有下文的思考标为正在进行", () => {
    const rows = procRows([{ id: "k", kind: "thinking", at: at(3), text: "还在想" }], START, true);
    expect(rows[0]).toMatchObject({ type: "think", running: true });
  });

  it("空的思考不出行；补充要求是事件行，Hob 的提醒按分钟数重写", () => {
    const rows = procRows(
      [
        { id: "e", kind: "thinking", at: at(0), text: "   " },
        { id: "u", kind: "text", at: at(5), from: "user", text: "换个方向", queued: true },
        { id: "h", kind: "text", at: at(600), from: "hob", text: "原文", args: { minutes: 12, expect: 10 } },
      ],
      START,
      false,
    );
    expect(rows.map((row) => row.type)).toEqual(["event", "event"]);
    expect(rows[0]).toMatchObject({ label: "补充要求已交给任务，读到后接着做", text: "换个方向" });
    expect(rows[1]!.text).toContain("12");
  });

  it("在运行中给末尾空档加正在思考的柱子，并让它接上上一步", () => {
    const endedTool = procRows([tool("a", 0, { durationMs: 5_000 })], START, true);
    expect(barsOf(endedTool, 10_000, true)).toEqual([
      expect.objectContaining({ id: "a", ms: 5_000, running: false }),
      expect.objectContaining({ kind: "think", ms: 5_000, running: true }),
    ]);

    const thinking = procRows([tool("a", 0, { durationMs: 5_000 }), { id: "k", kind: "thinking", at: at(5), text: "继续判断" }], START, true);
    const thoughtBars = barsOf(thinking, 10_000, true);
    expect(thoughtBars).toHaveLength(2);
    expect(thoughtBars[1]).toMatchObject({ id: "k", kind: "think", ms: 5_000, running: true });
  });

  it("正在想变成正在跑的工具时保留柱子位置和 key", () => {
    const thinking = procRows([tool("a", 0, { durationMs: 5_000 }), { id: "k", kind: "thinking", at: at(5), text: "继续判断" }], START, true);
    const runningTool = procRows([tool("a", 0, { durationMs: 5_000 }), tool("b", 5, { name: "bash", title: "运行检查", args: { command: "check" }, running: true })], START, true);
    const thoughtBars = barsOf(thinking, 10_000, true);
    const toolBars = barsOf(runningTool, 10_000, true);
    expect(toolBars).toHaveLength(2);
    expect(toolBars[1]).toMatchObject({ id: "b", kind: "run", ms: 5_000, running: true });
    expect(toolBars[1]!.key).toBe(thoughtBars[1]!.key);
    expect(toolBars[1]!.id).not.toBe(thoughtBars[1]!.id);
  });

  it("末尾正在跑的工具不再另加思考柱，结束后也不加", () => {
    const runningTool = procRows([tool("a", 5, { running: true })], START, true);
    expect(barsOf(runningTool, 10_000, true)).toHaveLength(1);

    const ended = procRows([tool("a", 0, { durationMs: 5_000 }), { id: "k", kind: "thinking", at: at(5), text: "已经结束" }], START, false);
    expect(barsOf(ended, 10_000, false)).toEqual([expect.objectContaining({ id: "a", ms: 5_000 })]);
  });

  it("没有工具时从回复开始计时，并在记录时刻偏晚时不往回缩", () => {
    expect(barsOf([], 7_000, true)).toEqual([expect.objectContaining({ kind: "think", ms: 7_000, running: true })]);
    const rows = procRows([tool("a", 8, { running: true })], START, true);
    expect(barsOf(rows, 10_000, true)[0]).toMatchObject({ ms: 10_000, running: true });
  });


  it("正在做的那一步：在跑的工具优先，其次末尾的思考", () => {
    const toolRunning = procRows([tool("a", 0, { running: true })], START, true);
    expect(currentRow(toolRunning)?.id).toBe("a");
    const thinking = procRows([tool("a", 0, { durationMs: 1000 }), { id: "k", kind: "thinking", at: at(3), text: "想" }], START, true);
    expect(currentRow(thinking)?.id).toBe("k");
    expect(currentRow(procRows([tool("a", 0, { durationMs: 1000 })], START, false))).toBeUndefined();
  });
});

describe("用过云桌面的步骤", () => {
  const bash = (command: string, extra: Partial<JobStep> = {}) => tool("a", 0, { name: "bash", args: { command }, ...extra });
  it.each([
    ["网页工具", tool("a", 0, { name: "browser", args: { command: "open https://example.com" } }), true],
    ["在云桌面里执行", bash("ls", { computer: { id: "desktop", name: "云桌面" } }), true],
    ["以前的工具", tool("a", 0, { name: "desktop_exec" }), true],
    ["以前的写法", bash("cd /tmp && playwright-cli open https://example.com"), true],
    ["电脑上自己的浏览器", bash("playwright-cli open https://example.com", { computer: { id: "office", name: "office" } }), false],
    ["只是提到", bash("ls node_modules/playwright-cli-notes"), false],
    ["普通步骤", tool("a", 0), false],
  ])("%s", (_name, step, used) => expect(usedDesktop(step)).toBe(used));
});
