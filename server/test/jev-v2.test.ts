import { describe, expect, it } from "vitest";
import {
  actionMarks,
  chooseJevAction,
  JEV_NEXT_ACTION,
  type JevDecision,
} from "../src/jev/model.ts";
import {
  formatJevResult,
  isInternalUrl,
  runJevLoop,
  type JevLoopOptions,
} from "../src/jev/loop.ts";
import {
  fingerprintSnapshot,
  JevActionError,
  JevPageDriver,
  truncateActions,
  type JevAction,
  type JevDriver,
  type JevSnapshot,
} from "../src/jev/snapshot.ts";

function snap(overrides: Partial<JevSnapshot> = {}): JevSnapshot {
  return {
    url: "https://example.com/",
    title: "Example",
    w: 1120,
    h: 780,
    text: "Page text",
    scroll: { x: 0, y: 0, height: 780 },
    actions: [{ id: "e1", kind: "click", label: "搜索", node: 1, in_viewport: true }],
    marker: "m1",
    page_key: "k1",
    guards: {},
    omitted_actions: 0,
    fingerprint: "fp1",
    ...overrides,
  };
}

class V2Driver implements JevDriver {
  acts: Array<{ action: JevAction; text?: string }> = [];
  observes = 0;
  freshCalls = 0;
  closed = false;
  freshResult = true;
  actError: Error | undefined;
  constructor(
    public pages: JevSnapshot[],
    public onAct?: (index: number, action: JevAction) => JevSnapshot | undefined,
  ) {}
  private index = 0;
  async observe(): Promise<JevSnapshot> {
    this.observes += 1;
    return this.pages[Math.min(this.index, this.pages.length - 1)];
  }
  async fresh(): Promise<boolean> {
    this.freshCalls += 1;
    return this.freshResult;
  }
  async act(action: JevAction, _snapshot: JevSnapshot, text?: string): Promise<void> {
    if (this.actError) throw this.actError;
    this.acts.push({ action, text });
    this.index += 1;
    const next = this.onAct?.(this.index, action);
    if (next) this.pages.push(next);
  }
  async close(): Promise<void> {
    this.closed = true;
  }
}

function decision(choice: string, extra: Partial<JevDecision> = {}): JevDecision {
  return {
    choice,
    operation: extra.operation ?? (choice.startsWith("e") ? "CLICK" : choice),
    target: extra.target ?? (choice.startsWith("e") ? choice.slice(1) : null),
    confidence: extra.confidence ?? 0.9,
    probabilities: extra.probabilities ?? { [choice]: 0.9 },
    operation_probabilities: extra.operation_probabilities ?? { CLICK: 0.9 },
    target_probabilities: extra.target_probabilities ?? {},
    target_confidence: extra.target_confidence ?? null,
    raw_answers: {},
    model: "gemini-decision-1",
    usage: {},
    latency_ms: extra.latency_ms ?? 12,
    request: {},
    check: extra.check,
  };
}

const runtime = {} as any;
const baseDecision = { endpointUrl: "https://gw/v1/systemone", apiKey: "k", model: "m" };

describe("Jev v2 快照与排序", () => {
  it("指纹不含滚动/几何：滚动后视口外标记和 rect 变化不算页面变化，url 变化才算", () => {
    const a = snap({
      actions: [
        { id: "e1", kind: "click", label: "Search", node: 1, in_viewport: true, rect: { x: 0, y: 0, w: 10, h: 10 } },
        { id: "e2", kind: "click", label: "More", node: 2, in_viewport: false, rect: { x: 0, y: 900, w: 10, h: 10 } },
      ],
    });
    const b = snap({
      scroll: { x: 0, y: 500, height: 2000 },
      actions: [
        { id: "e1", kind: "click", label: "Search", node: 1, in_viewport: false, rect: { x: 0, y: -500, w: 10, h: 10 } },
        { id: "e2", kind: "click", label: "More", node: 2, in_viewport: true, rect: { x: 0, y: 400, w: 10, h: 10 } },
      ],
    });
    expect(fingerprintSnapshot(a)).toBe(fingerprintSnapshot(b));
    expect(fingerprintSnapshot(snap({ url: "https://example.com/next" }))).not.toBe(fingerprintSnapshot(a));
  });

  it("排序截断：可操作优先、视口位置最后，保留视口外候选并按文档顺序输出", () => {
    const actions: JevAction[] = [];
    for (let i = 0; i < 200; i += 1) {
      actions.push({
        id: `e${i + 1}`,
        kind: "click",
        label: `Footer link ${i}`,
        node: i + 1,
        role: "link",
        in_viewport: true,
      });
    }
    actions.push({ id: "e201", kind: "click", label: "Submit", node: 500, role: "button", in_viewport: false });
    const { actions: kept, omitted } = truncateActions(actions, 150);
    expect(kept).toHaveLength(150);
    expect(omitted).toBe(51);
    expect(kept.some((a) => a.label === "Submit")).toBe(true);
    // 文档顺序：Submit 原本在最后，保留后仍在最后
    expect(kept[kept.length - 1].label).toBe("Submit");
  });

  it("标记：» 视口外、⊘ 遮挡、⊗ disabled", () => {
    expect(actionMarks({ in_viewport: false })).toContain("»");
    expect(actionMarks({ covered: true })).toContain("⊘");
    expect(actionMarks({ disabled: true })).toContain("⊗");
    expect(JEV_NEXT_ACTION).toContain("»");
    expect(JEV_NEXT_ACTION).toContain("⊘");
    expect(JEV_NEXT_ACTION).toContain("⊗");
  });

  it("观察脚本返回全页动作（不截断），TS 侧截断并带统计与标记", async () => {
    const info = {
      url: "https://example.com/",
      title: "Example",
      w: 1120,
      h: 780,
      text: "Page text",
      scroll: { x: 0, y: 0, height: 3000 },
      marker: ["m"],
      page_key: ["k"],
      guards: {},
      omitted_actions: 0,
      actions: [
        { kind: "click", label: "Below fold", node: 1, role: "button", in_viewport: false, covered: false, disabled: false },
        { kind: "click", label: "Covered", node: 2, role: "button", in_viewport: true, covered: true, disabled: false },
        { kind: "click", label: "Disabled", node: 3, role: "button", in_viewport: true, covered: false, disabled: true },
      ],
    };
    const cdp = {
      send: async (method: string) => {
        if (method === "Runtime.evaluate") return { result: { value: info } };
        return {};
      },
      detach: async () => {},
    };
    const driver = new JevPageDriver({} as any, cdp as any);
    const got = await driver.observe();
    expect(got.actions.filter((a) => a.node !== undefined)).toHaveLength(3);
    expect(got.stats).toEqual({ total: 3, offscreen: 1, covered: 1, disabled: 1 });
    expect(got.actions.find((a) => a.label === "Below fold")).toMatchObject({ in_viewport: false, id: "e1" });
    expect(got.actions.some((a) => a.id === "scroll_down")).toBe(true);
    expect(got.actions.some((a) => a.id === "wait")).toBe(true);
  });

  it("模型请求带表头统计、标记和 check 解析", async () => {
    const calls: any[] = [];
    const fetchImpl = (async (_url: any, init: any) => {
      calls.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({
        answers: {
          operation: { choice: "CLICK", confidence: 0.8, probabilities: { CLICK: 0.8, DONE: 0.1, BLOCKED: 0.1 } },
          click_target: { choice: "1", confidence: 1, probabilities: { "1": 1 } },
          check: { type: "text_contains", value: "Done" },
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const state = snap({
      scroll: { x: 0, y: 120, height: 2400 },
      omitted_actions: 7,
      stats: { total: 10, offscreen: 2, covered: 1, disabled: 1 },
      actions: [
        { id: "e1", kind: "click", label: "Search", node: 1, role: "button", in_viewport: false, covered: true, disabled: true },
      ],
    });
    const result = await chooseJevAction(
      { endpointUrl: "https://gw/v1/systemone", apiKey: "k", model: "m", fetchImpl },
      state,
      "goal",
      [{ action: "INVALID_TARGET", kind: "check", note: "pick another", page_changed: false }],
    );
    const body = calls[0];
    expect(body.state.page.header).toContain("URL: https://example.com/");
    expect(body.state.page.header).toContain("offscreen=2");
    expect(body.state.page.header).toContain("omitted=7");
    expect(body.state.page.header).toContain("y=120");
    expect(body.questions.click_target.criteria["1"].element).toContain("[e1]");
    expect(body.questions.click_target.criteria["1"].element).toContain("»");
    expect(body.questions.click_target.criteria["1"].element).toContain("⊘");
    expect(body.questions.click_target.criteria["1"].element).toContain("⊗");
    expect(body.state.recent_actions[0].note).toBe("pick another");
    expect(result.check).toEqual({ type: "text_contains", value: "Done" });
  });
});

describe("Jev v2 驱动执行", () => {
  it("视口外/被遮挡目标先 scrollIntoView 再点；遮挡仍存在返回 Target covered by ...", async () => {
    let mode: "ok" | "covered" = "ok";
    const expressions: string[] = [];
    const mouse: any[] = [];
    const cdp = {
      send: async (method: string, params: any) => {
        if (method === "Runtime.evaluate") {
          expressions.push(String(params.expression));
          if (String(params.expression).includes("window.__jevProbe")) return { result: { value: true } };
          if (String(params.expression).includes("window.__jevFast; return c")) {
            return { result: { value: [snap().page_key, snap().guards["1"]] } };
          }
          if (String(params.expression).includes("async (action)")) {
            return {
              result: {
                value: mode === "ok"
                  ? { ok: true, x: 321, y: 456 }
                  : { error: "covered", message: 'Target covered by div "ad banner"' },
              },
            };
          }
          return { result: { value: null } };
        }
        if (method === "Input.dispatchMouseEvent") mouse.push(params);
        return {};
      },
      detach: async () => {},
    };
    const driver = new JevPageDriver({} as any, cdp as any);
    const snapshot = snap({
      page_key: snap().page_key,
      guards: { "1": null },
      actions: [{ id: "e1", kind: "click", label: "Search", node: 1, in_viewport: false }],
    });
    await driver.act(snapshot.actions[0], snapshot);
    expect(mouse.filter((m) => m.type === "mousePressed" || m.type === "mouseReleased")).toHaveLength(2);
    expect(mouse[0]).toMatchObject({ x: 321, y: 456 });
    expect(expressions.some((e) => e.includes("scrollIntoView({block:'center'"))).toBe(true);

    mode = "covered";
    await expect(driver.act(snapshot.actions[0], snapshot)).rejects.toThrow('Target covered by div "ad banner"');
    await expect(driver.act(snapshot.actions[0], snapshot)).rejects.toBeInstanceOf(JevActionError);
  });

  it("scroll 动作不计入连续无变化", async () => {
    const scrollAction: JevAction = { id: "scroll_down", kind: "scroll", label: "Scroll down", delta: 600 };
    const driver = new V2Driver([snap({ actions: [scrollAction] })]);
    let calls = 0;
    const result = await runJevLoop({
      runtime,
      assistantId: "assistant",
      driver,
      decision: baseDecision,
      goal: "往下看",
      maxNoProgress: 2,
      choose: async () => (++calls <= 4 ? decision("scroll_down") : decision("DONE")),
    });
    expect(result.status).toBe("done");
    expect(result.steps).toHaveLength(4);
    expect(result.steps.every((s) => s.outcome === "scroll")).toBe(true);
    expect(result.scrolls).toBe(4);
    expect(result.code).toBe("done");
  });

  it("disabled/covered 目标被拒绝且不执行，把原因回给模型重选一次", async () => {
    const driver = new V2Driver([snap({
      actions: [
        { id: "e1", kind: "click", label: "Submit", node: 1, covered: true, disabled: false },
        { id: "e2", kind: "click", label: "Next", node: 2, covered: false, disabled: false },
      ],
    })], () => snap({
      url: "https://example.com/2",
      fingerprint: "fp2",
      actions: [{ id: "e1", kind: "click", label: "Next", node: 2, in_viewport: true }],
    }));
    const seenNotes: Array<string | undefined> = [];
    let calls = 0;
    const result = await runJevLoop({
      runtime,
      assistantId: "assistant",
      driver,
      decision: baseDecision,
      goal: "继续",
      choose: async (_c, _s, _g, history) => {
        calls += 1;
        seenNotes.push(history.find((h) => h.action === "INVALID_TARGET")?.note);
        if (calls === 1) return decision("e1");
        if (calls === 2) return decision("e2");
        return decision("DONE");
      },
    });
    expect(result.status).toBe("done");
    expect(driver.acts.map((a) => a.action.id)).toEqual(["e2"]);
    expect(seenNotes[1]).toContain("covered (⊘)");
  });
});

describe("Jev v2 循环预算、内部页与 DONE 核对", () => {
  it("预算拆分：步数 / 决策次数 / 总时长 / 连续无变化各自给出 reason code", async () => {
    const stepsDriver = new V2Driver([snap()], (i) => snap({ url: `https://example.com/${i}`, fingerprint: `fp${i}` }));
    const stepsResult = await runJevLoop({
      runtime,
      assistantId: "assistant",
      driver: stepsDriver,
      decision: baseDecision,
      goal: "点",
      maxSteps: 2,
      choose: async () => decision("e1"),
    });
    expect(stepsResult.status).toBe("max_steps");
    expect(stepsResult.code).toBe("budget_steps");
    expect(stepsResult.steps).toHaveLength(2);

    const decisionDriver = new V2Driver([snap()]);
    const decisionResult = await runJevLoop({
      runtime,
      assistantId: "assistant",
      driver: decisionDriver,
      decision: baseDecision,
      goal: "核对",
      maxDecisions: 3,
      choose: async () => decision("DONE", { check: { type: "text_contains", value: "never" } }),
    });
    expect(decisionResult.code).toBe("budget_decisions");
    expect(decisionResult.steps).toHaveLength(0);
    expect(decisionResult.decisions).toBe(3);

    let clock = 0;
    const timeDriver = new V2Driver([snap()]);
    const timeResult = await runJevLoop({
      runtime,
      assistantId: "assistant",
      driver: timeDriver,
      decision: baseDecision,
      goal: "慢活",
      timeoutSec: 0.05,
      now: () => { clock += 30; return clock; },
      choose: async () => decision("DONE", { check: { type: "text_contains", value: "never" } }),
    });
    expect(timeResult.code).toBe("budget_time");

    const noProgressDriver = new V2Driver([snap()]);
    const noProgressResult = await runJevLoop({
      runtime,
      assistantId: "assistant",
      driver: noProgressDriver,
      decision: baseDecision,
      goal: "点",
      maxNoProgress: 2,
      choose: async () => decision("e1"),
    });
    expect(noProgressResult.code).toBe("no_progress");
    expect(noProgressResult.steps).toHaveLength(2);
  });

  it("内部页直接返回 internal_page，不调用决策", async () => {
    expect(isInternalUrl("chrome://settings")).toBe(true);
    expect(isInternalUrl("edge://flags")).toBe(true);
    expect(isInternalUrl("about:blank")).toBe(true);
    expect(isInternalUrl("devtools://devtools")).toBe(true);
    expect(isInternalUrl("view-source:https://a.com")).toBe(true);
    expect(isInternalUrl("https://a.com")).toBe(false);
    const driver = new V2Driver([snap({ url: "chrome://settings" })]);
    let called = 0;
    const result = await runJevLoop({
      runtime,
      assistantId: "assistant",
      driver,
      decision: baseDecision,
      goal: "打开设置",
      choose: async () => { called += 1; return decision("DONE"); },
    });
    expect(result.status).toBe("blocked");
    expect(result.code).toBe("internal_page");
    expect(called).toBe(0);
    expect(formatJevResult(result)).toContain("open 到");
    expect(formatJevResult(result)).toContain("真实网页");
  });

  it("BLOCKED 时若还有视口外/被遮挡候选，自动向下扫描最多 3 屏再问一次", async () => {
    const offscreen: JevAction = { id: "e1", kind: "click", label: "More", node: 1, in_viewport: false };
    const pages = [
      snap({ actions: [offscreen], scroll: { x: 0, y: 0, height: 4000 } }),
      snap({ actions: [{ ...offscreen, in_viewport: true }], scroll: { x: 0, y: 700, height: 4000 }, fingerprint: "fp1" }),
      snap({ actions: [{ ...offscreen, in_viewport: true }], scroll: { x: 0, y: 1400, height: 4000 }, fingerprint: "fp2" }),
      snap({ actions: [{ ...offscreen, in_viewport: true }], scroll: { x: 0, y: 2100, height: 4000 }, fingerprint: "fp3" }),
    ];
    const driver = new V2Driver(pages);
    let calls = 0;
    const result = await runJevLoop({
      runtime,
      assistantId: "assistant",
      driver,
      decision: baseDecision,
      goal: "找下面按钮",
      choose: async (_c, _s, _g, history) => {
        calls += 1;
        if (calls === 1) return decision("BLOCKED");
        expect(history.some((h) => h.action === "AUTO_SCROLL_SCAN")).toBe(true);
        return decision("DONE");
      },
    });
    expect(result.status).toBe("done");
    expect(driver.acts.filter((a) => a.action.kind === "scroll")).toHaveLength(3);
    expect(result.scrolls).toBe(3);
    expect(driver.observes).toBeGreaterThanOrEqual(4);
  });

  it("DONE check 不满足时继续循环，把失败原因给下一轮；满足才 done 并附页面证据", async () => {
    const driver = new V2Driver([snap()]);
    const notes: Array<string | undefined> = [];
    let calls = 0;
    const result = await runJevLoop({
      runtime,
      assistantId: "assistant",
      driver,
      decision: baseDecision,
      goal: "确认文本",
      choose: async (_c, _s, _g, history) => {
        calls += 1;
        notes.push(history.find((h) => h.action === "CHECK_FAILED")?.note);
        if (calls === 1) return decision("DONE", { check: { type: "text_contains", value: "不存在" } });
        return decision("DONE", { check: { type: "url_contains", value: "example.com" } });
      },
    });
    expect(result.status).toBe("done");
    expect(calls).toBe(2);
    expect(result.steps).toHaveLength(0);
    expect(notes[1]).toContain("DONE check failed");
    const text = formatJevResult(result);
    expect(text).toContain("页面证据");
    expect(text).toContain("最终 URL：https://example.com/");
    expect(text).toContain("可见文本节选：Page text");
  });

  it("blocked 原因分类与诊断信息", async () => {
    const allDisabled = new V2Driver([snap({
      actions: [{ id: "e1", kind: "click", label: "Submit", node: 1, disabled: true }],
    })]);
    const disabledResult = await runJevLoop({
      runtime,
      assistantId: "assistant",
      driver: allDisabled,
      decision: baseDecision,
      goal: "提交",
      choose: async () => decision("BLOCKED"),
    });
    expect(disabledResult.code).toBe("all_disabled");
    expect(disabledResult.diagnostics).toContain("禁用=1");

    const allCovered = new V2Driver([snap({
      actions: [{ id: "e1", kind: "click", label: "Submit", node: 1, covered: true }],
    })]);
    const coveredResult = await runJevLoop({
      runtime,
      assistantId: "assistant",
      driver: allCovered,
      decision: baseDecision,
      goal: "提交",
      choose: async () => decision("BLOCKED"),
    });
    expect(coveredResult.code).toBe("all_covered");

    const empty = new V2Driver([snap({ actions: [] })]);
    const emptyResult = await runJevLoop({
      runtime,
      assistantId: "assistant",
      driver: empty,
      decision: baseDecision,
      goal: "提交",
      choose: async () => decision("BLOCKED"),
    });
    expect(emptyResult.code).toBe("no_actions");
  });

  it("交接文本每步含 latency/动作耗时/outcome/confidence，末尾含总耗时与统计", async () => {
    let clock = 0;
    const driver = new V2Driver([snap()], (i) => snap({
      url: `https://example.com/${i}`,
      fingerprint: `fp${i}`,
      actions: [{ id: "e1", kind: "click", label: "搜索", node: 1, in_viewport: true }],
    }));
    let calls = 0;
    const result = await runJevLoop({
      runtime,
      assistantId: "assistant",
      driver,
      decision: baseDecision,
      goal: "搜索",
      now: () => { clock += 10; return clock; },
      choose: async () => {
        calls += 1;
        return calls === 1
          ? decision("e1", { latency_ms: 42, confidence: 0.8, probabilities: { e1: 0.8 } })
          : decision("DONE");
      },
    });
    expect(result.status).toBe("done");
    const text = formatJevResult(result);
    expect(text).toContain("1. 搜索 (click)");
    expect(text).toContain("结果 navigated");
    expect(text).toContain("latency 42ms");
    expect(text).toContain("动作");
    expect(text).toContain("confidence 0.80 (p 0.80)");
    expect(text).toContain("总耗时");
    expect(text).toContain("步数 1");
    expect(text).toContain("页面变化 1 次");
    expect(text).toContain("滚动 0 次");
  });
});
