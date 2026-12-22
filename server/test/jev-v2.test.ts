import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { describe, expect, it } from "vitest";
import {
  actionMarks,
  chooseJevAction,
  JEV_NEXT_ACTION,
  parseJevCheck,
  type JevDecision,
} from "../src/jev/model.ts";
import {
  formatJevResult,
  isInternalUrl,
  JEV_DEFAULT_MAX_NO_PROGRESS,
  runJevLoop,
  type JevLoopOptions,
} from "../src/jev/loop.ts";
import {
  fingerprintSnapshot,
  JEV_SNAPSHOT_SCRIPT,
  JevActionError,
  JevPageDriver,
  StalePageError,
  truncateActions,
  type JevAction,
  type JevDriver,
  type JevSnapshot,
} from "../src/jev/snapshot.ts";
import { resolveJevTimeoutSec } from "../src/jev/tool.ts";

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

  it("scroll 位置真的变化才算进展，不计入连续无变化", async () => {
    const scrollAction: JevAction = { id: "scroll_down", kind: "scroll", label: "Scroll down", delta: 600 };
    const driver = new V2Driver(
      [snap({ scroll: { x: 0, y: 0, height: 4000 }, actions: [scrollAction] })],
      (i) => snap({ scroll: { x: 0, y: i * 600, height: 4000 }, actions: [scrollAction] }),
    );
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

  it("scroll 后 scroll.y 不变算无进展，达到上限以 no_progress 停手", async () => {
    const scrollAction: JevAction = { id: "scroll_down", kind: "scroll", label: "Scroll down", delta: 600 };
    const driver = new V2Driver([snap({ scroll: { x: 0, y: 0, height: 4000 }, actions: [scrollAction] })]);
    const result = await runJevLoop({
      runtime,
      assistantId: "assistant",
      driver,
      decision: baseDecision,
      goal: "被滚动陷阱卡住",
      maxNoProgress: 2,
      choose: async () => decision("scroll_down"),
    });
    expect(result.status).toBe("blocked");
    expect(result.code).toBe("no_progress");
    expect(result.steps).toHaveLength(2);
    expect(result.steps.every((s) => s.outcome === "scroll")).toBe(true);
  });

  it("重复动作防呆：no change 后再选被拒绝且不执行，再选同一 key 以 repeated_action 停手", async () => {
    const driver = new V2Driver([snap()]);
    const notes: Array<string | undefined> = [];
    let calls = 0;
    const result = await runJevLoop({
      runtime,
      assistantId: "assistant",
      driver,
      decision: baseDecision,
      goal: "点",
      maxDecisions: 5,
      choose: async (_c, _s, _g, history) => {
        calls += 1;
        notes.push(history.find((h) => h.action === "REPEATED_ACTION")?.note);
        return decision("e1");
      },
    });
    expect(result.status).toBe("blocked");
    expect(result.code).toBe("repeated_action");
    expect(result.reason).toContain("e1");
    expect(result.reason).toContain("click:1");
    expect(driver.acts).toHaveLength(1);
    expect(result.steps).toHaveLength(1);
    expect(calls).toBe(3);
    expect(result.decisions).toBe(3);
    expect(notes[2]).toContain("already tried");
    expect(notes[2]).toContain("e1");
  });

  it("命中 triedNoChange 后重新观察发现页面异步变化则继续，不警告也不停手", async () => {
    const oldSnap = snap();
    const newSnap = snap({ url: "https://example.com/2", fingerprint: "fp2", title: "Page 2" });
    let observes = 0;
    let acts = 0;
    const driver: JevDriver = {
      async observe() {
        observes += 1;
        return observes <= 2 ? oldSnap : newSnap;
      },
      async fresh() { return true; },
      async act() { acts += 1; },
      async close() {},
    };
    const notes: Array<string | undefined> = [];
    const result = await runJevLoop({
      runtime,
      assistantId: "assistant",
      driver,
      decision: baseDecision,
      goal: "等异步更新",
      choose: async (_c, s, _g, history) => {
        notes.push(history.find((h) => h.action === "REPEATED_ACTION")?.note);
        return s.url.endsWith("/2") ? decision("DONE") : decision("e1");
      },
    });
    expect(result.status).toBe("done");
    expect(result.code).toBe("done");
    expect(acts).toBe(1);
    expect(observes).toBeGreaterThanOrEqual(3);
    expect(result.steps).toHaveLength(1);
    expect(notes.every((note) => note === undefined)).toBe(true);
  });

  it("页面真的变化后清空已试集合，同一 key 可再次执行；不同 key 不受影响", async () => {
    const twoActions: JevAction[] = [
      { id: "e1", kind: "click", label: "A", node: 1, in_viewport: true },
      { id: "e2", kind: "click", label: "B", node: 2, in_viewport: true },
    ];
    const driver = new V2Driver([snap({ actions: twoActions })], (i) => {
      if (i === 1) return snap({ url: "https://example.com/2", fingerprint: "fp2", actions: twoActions });
      return undefined;
    });
    const sequence = ["e1", "e1", "e2", "DONE"];
    let index = 0;
    const result = await runJevLoop({
      runtime,
      assistantId: "assistant",
      driver,
      decision: baseDecision,
      goal: "继续",
      choose: async () => decision(sequence[index++] ?? "DONE"),
    });
    expect(result.status).toBe("done");
    expect(driver.acts.map((a) => a.action.id)).toEqual(["e1", "e1", "e2"]);
    expect(result.steps).toHaveLength(3);
  });

  it("JEV_DEFAULT_MAX_NO_PROGRESS 默认 5 生效", async () => {
    expect(JEV_DEFAULT_MAX_NO_PROGRESS).toBe(5);
    const actions: JevAction[] = [1, 2, 3, 4, 5].map((n) => ({
      id: `e${n}`,
      kind: "click",
      label: `按钮${n}`,
      node: n,
      in_viewport: true,
    }));
    const driver = new V2Driver([snap({ actions })]);
    let picks = 0;
    const result = await runJevLoop({
      runtime,
      assistantId: "assistant",
      driver,
      decision: baseDecision,
      goal: "一直点",
      choose: async () => decision(`e${++picks}`),
    });
    expect(result.status).toBe("blocked");
    expect(result.code).toBe("no_progress");
    expect(result.steps).toHaveLength(5);
  });

  it("recent_actions 带 outcome，提示词明确不得重复 page_changed=false 的操作", async () => {
    expect(JEV_NEXT_ACTION).toContain("Do not repeat");
    expect(JEV_NEXT_ACTION).toContain("page_changed=false");
    expect(JEV_NEXT_ACTION).toContain("rejected");
    const calls: any[] = [];
    const fetchImpl = (async (_url: any, init: any) => {
      calls.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({
        answers: {
          operation: { choice: "DONE", confidence: 1, probabilities: { CLICK: 0, DONE: 1, BLOCKED: 0 } },
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    await chooseJevAction(
      { endpointUrl: "https://gw/v1/systemone", apiKey: "k", model: "m", fetchImpl },
      snap(),
      "goal",
      [{ action: "搜索", kind: "click", page_changed: false, outcome: "no change" }],
    );
    expect(calls[0].state.recent_actions[0]).toMatchObject({
      action: "搜索",
      kind: "click",
      page_changed: false,
      outcome: "no change",
    });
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

    const noProgressDriver = new V2Driver([snap({
      actions: [
        { id: "e1", kind: "click", label: "A", node: 1, in_viewport: true },
        { id: "e2", kind: "click", label: "B", node: 2, in_viewport: true },
      ],
    })]);
    let noProgressPicks = 0;
    const noProgressResult = await runJevLoop({
      runtime,
      assistantId: "assistant",
      driver: noProgressDriver,
      decision: baseDecision,
      goal: "点",
      maxNoProgress: 2,
      choose: async () => decision(++noProgressPicks % 2 === 1 ? "e1" : "e2"),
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

describe("Jev v2 复核修复", () => {
  it("DONE check 解析拒绝空值/缺值，并说明在提示词里", async () => {
    expect(parseJevCheck({ type: "text_contains", value: "Done" })).toEqual({ type: "text_contains", value: "Done" });
    expect(parseJevCheck({ type: "text_contains", value: "" })).toBeUndefined();
    expect(parseJevCheck({ type: "text_contains", value: "   " })).toBeUndefined();
    expect(parseJevCheck({ type: "url_contains" })).toBeUndefined();
    expect(parseJevCheck({ type: "element_exists", value: "" })).toBeUndefined();
    expect(parseJevCheck({ type: "value_equals" })).toBeUndefined();
    expect(parseJevCheck({ type: "value_equals", value: "x", target: "e1" })).toEqual({ type: "value_equals", value: "x", target: "e1" });
    expect(parseJevCheck({ type: "unknown", value: "x" })).toBeUndefined();
    expect(JEV_NEXT_ACTION).toContain("answers.check");
    expect(JEV_NEXT_ACTION).toContain("value_equals");
    expect(JEV_NEXT_ACTION).toContain("element id (e.g. e1)");
    expect(JEV_NEXT_ACTION).not.toContain("e-index");
  });

  it("走真实 chooseJevAction 协议：DONE check 不满足继续循环，满足才 done", async () => {
    let request = 0;
    const fetchImpl = (async (_url: any, init: any) => {
      request += 1;
      const body = JSON.parse(String(init.body));
      expect(body.questions.operation.criteria.DONE).toContain("answers.check");
      expect(body.questions.operation.criteria.DONE).toContain("element id (e.g. e1)");
      expect(body.questions.operation.criteria.DONE).not.toContain("e-index");
      const check = request === 1
        ? { type: "text_contains", value: "不存在的内容" }
        : { type: "text_contains", value: "Page text" };
      return new Response(JSON.stringify({
        answers: {
          operation: { choice: "DONE", confidence: 1, probabilities: { CLICK: 0, DONE: 1, BLOCKED: 0 } },
          check,
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const driver = new V2Driver([snap()]);
    const result = await runJevLoop({
      runtime,
      assistantId: "assistant",
      driver,
      decision: { ...baseDecision, fetchImpl },
      goal: "确认页面文本",
    });
    expect(result.status).toBe("done");
    expect(request).toBe(2);
    expect(result.steps).toHaveLength(0);
  });

  it("指纹基于全页 content_hash，不随截断后的 actions 或滚动改变", () => {
    const a = snap({ content_hash: "full:abc", actions: [{ id: "e1", kind: "click", label: "A", node: 1, in_viewport: true }] });
    const b = snap({ content_hash: "full:abc", actions: [{ id: "e1", kind: "click", label: "B", node: 2, in_viewport: false }] });
    const c = snap({ content_hash: "full:xyz", actions: a.actions });
    expect(fingerprintSnapshot(a)).toBe(fingerprintSnapshot(b));
    expect(fingerprintSnapshot(a)).not.toBe(fingerprintSnapshot(c));
  });

  it("驱动 observe 使用脚本返回的 stats/content_hash，JS 侧截断后仍报告总省略数", async () => {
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
      omitted_actions: 200,
      stats: { total: 500, offscreen: 100, covered: 5, disabled: 3 },
      content_hash: "full:abc",
      actions: [{ kind: "click", label: "Only kept", node: 1, role: "button", in_viewport: true }],
    };
    const cdp = {
      send: async (method: string) => (method === "Runtime.evaluate" ? { result: { value: info } } : {}),
      detach: async () => {},
    };
    const driver = new JevPageDriver({} as any, cdp as any);
    const got = await driver.observe();
    expect(got.stats).toEqual({ total: 500, offscreen: 100, covered: 5, disabled: 3 });
    expect(got.omitted_actions).toBe(499);
    expect(got.content_hash).toBe("full:abc");
  });

  it("resolveTarget 抛 covered/disabled/hidden 时重新 observe 并把原因给模型重选一次", async () => {
    const driver = new V2Driver([snap()], (i) => snap({
      url: `https://example.com/${i}`,
      fingerprint: `fp${i}`,
      actions: [{ id: "e1", kind: "click", label: "搜索", node: 1, in_viewport: true }],
    }));
    let failures = 0;
    const origAct = driver.act.bind(driver);
    driver.act = async (action, s, text) => {
      if (failures === 0) {
        failures += 1;
        throw new JevActionError('Target covered by div "ad"', "covered");
      }
      return origAct(action, s, text);
    };
    const notes: Array<string | undefined> = [];
    let calls = 0;
    const result = await runJevLoop({
      runtime,
      assistantId: "assistant",
      driver,
      decision: baseDecision,
      goal: "搜索",
      choose: async (_c, _s, _g, history) => {
        calls += 1;
        notes.push(history.find((h) => h.action === "INVALID_TARGET")?.note);
        return calls <= 2 ? decision("e1") : decision("DONE");
      },
    });
    expect(result.status).toBe("done");
    expect(result.steps).toHaveLength(1);
    expect(notes[1]).toContain('Target covered by div "ad"');
    expect(driver.observes).toBeGreaterThanOrEqual(3);
  });

  it("执行期 covered/disabled 失败每次只重选一次，动作成功后才重置重选标记", async () => {
    const driver = new V2Driver([snap()]);
    let actAttempts = 0;
    driver.act = async () => {
      actAttempts += 1;
      throw new JevActionError('Target covered by div "ad"', "covered");
    };
    let calls = 0;
    const result = await runJevLoop({
      runtime,
      assistantId: "assistant",
      driver,
      decision: baseDecision,
      goal: "点",
      maxDecisions: 10,
      choose: async () => { calls += 1; return decision("e1"); },
    });
    expect(result.status).toBe("blocked");
    expect(result.code).toBe("all_covered");
    expect(actAttempts).toBe(2);
    expect(calls).toBe(2);
  });

  it("总超时联动：决策与文本请求收到剩余时间，超时后以 budget_time 结束", async () => {
    let clock = 0;
    let decisionTimeout: number | undefined;
    const driver = new V2Driver([snap()]);
    const result = await runJevLoop({
      runtime,
      assistantId: "assistant",
      driver,
      decision: baseDecision,
      goal: "慢决策",
      timeoutSec: 0.05,
      now: () => { clock += 10; return clock; },
      choose: async (config) => {
        decisionTimeout = config.timeoutMs;
        clock += 100;
        return decision("DONE");
      },
    });
    expect(result.code).toBe("budget_time");
    expect(decisionTimeout).toBeGreaterThan(0);
    expect(decisionTimeout!).toBeLessThanOrEqual(50);

    let clock2 = 0;
    let textTimeout: number | undefined;
    const fillAction: JevAction = { id: "e1", kind: "fill", label: "搜索框", node: 1, role: "textbox", value: "" };
    const fillDriver = new V2Driver([snap({ actions: [fillAction] })], (i) => snap({ fingerprint: `fp${i}`, url: `https://example.com/${i}` }));
    let fillCalls = 0;
    const fillResult = await runJevLoop({
      runtime,
      assistantId: "assistant",
      driver: fillDriver,
      decision: baseDecision,
      goal: "填表",
      timeoutSec: 0.2,
      now: () => { clock2 += 1; return clock2; },
      choose: async () => (++fillCalls === 1 ? decision("e1", { operation: "TYPE_TEXT", target: "1" }) : decision("DONE")),
      generateText: async (...args: any[]) => {
        textTimeout = args[5];
        return { text: "红烧肉", model: "m", latency_ms: 1 };
      },
    });
    expect(textTimeout).toBeGreaterThan(0);
    expect(textTimeout!).toBeLessThanOrEqual(200);
    expect(fillResult.status).toBe("done");

    // 文本生成后预算耗尽：不再执行动作
    let clock3 = 0;
    let fillCalls2 = 0;
    const fillDriver2 = new V2Driver([snap({ actions: [fillAction] })], (i) => snap({ fingerprint: `fp${i}`, url: `https://example.com/${i}` }));
    const lateText = await runJevLoop({
      runtime,
      assistantId: "assistant",
      driver: fillDriver2,
      decision: baseDecision,
      goal: "填表",
      timeoutSec: 0.05,
      now: () => clock3,
      choose: async () => (++fillCalls2 === 1 ? decision("e1", { operation: "TYPE_TEXT", target: "1" }) : decision("DONE")),
      generateText: async () => {
        clock3 += 100;
        return { text: "红烧肉", model: "m", latency_ms: 1 };
      },
    });
    expect(lateText.code).toBe("budget_time");
    expect(fillDriver2.acts).toHaveLength(0);

    // 动作执行后预算耗尽：仍记录该步骤并刷新最终页面状态
    let clock4 = 0;
    const lateDriver = new V2Driver([snap()], (i) => snap({ url: `https://example.com/${i}`, fingerprint: `fp${i}` }));
    const origLateAct = lateDriver.act.bind(lateDriver);
    lateDriver.act = async (action, s, text) => {
      await origLateAct(action, s, text);
      clock4 += 200;
    };
    let lateCalls = 0;
    const lateAct = await runJevLoop({
      runtime,
      assistantId: "assistant",
      driver: lateDriver,
      decision: baseDecision,
      goal: "点",
      timeoutSec: 0.1,
      now: () => clock4,
      choose: async () => (++lateCalls === 1 ? decision("e1") : decision("DONE")),
    });
    expect(lateAct.code).toBe("budget_time");
    expect(lateAct.steps).toHaveLength(1);
    expect(lateAct.finalUrl).toBe("https://example.com/1");
  });

  it("页面不可滚动时 BLOCKED 直接结束，不空耗扫描与重问；滚动后位置没变也跳过重问", async () => {
    const notScrollable = new V2Driver([snap({
      scroll: { x: 0, y: 0, height: 780 },
      actions: [{ id: "e1", kind: "click", label: "Hidden", node: 1, in_viewport: false }],
    })]);
    let calls = 0;
    const result = await runJevLoop({
      runtime,
      assistantId: "assistant",
      driver: notScrollable,
      decision: baseDecision,
      goal: "找按钮",
      choose: async () => { calls += 1; return decision("BLOCKED"); },
    });
    expect(result.status).toBe("blocked");
    expect(calls).toBe(1);
    expect(notScrollable.acts).toHaveLength(0);

    const stuck = new V2Driver([snap({
      scroll: { x: 0, y: 0, height: 4000 },
      actions: [{ id: "e1", kind: "click", label: "Hidden", node: 1, in_viewport: false }],
    })]);
    let stuckCalls = 0;
    const stuckResult = await runJevLoop({
      runtime,
      assistantId: "assistant",
      driver: stuck,
      decision: baseDecision,
      goal: "找按钮",
      choose: async () => { stuckCalls += 1; return decision("BLOCKED"); },
    });
    expect(stuckResult.status).toBe("blocked");
    expect(stuckCalls).toBe(1);
    expect(stuck.acts.some((a) => a.action.kind === "scroll")).toBe(true);
  });

  it("staleRetries 有独立上限并在成功一步后重置", async () => {
    const alwaysStale = new V2Driver([snap()]);
    alwaysStale.act = async () => { throw new StalePageError("Page changed"); };
    const failed = await runJevLoop({
      runtime,
      assistantId: "assistant",
      driver: alwaysStale,
      decision: baseDecision,
      goal: "点",
      maxDecisions: 3,
      choose: async () => decision("e1"),
    });
    expect(failed.status).toBe("blocked");
    expect(failed.code).toBe("budget_decisions");
    expect(failed.reason).toContain("连续重试");
  });

  it("timeout_sec 校验并钳制到 10–900 秒", () => {
    expect(resolveJevTimeoutSec(undefined)).toBe(180);
    expect(resolveJevTimeoutSec(10)).toBe(10);
    expect(resolveJevTimeoutSec(5)).toBe(10);
    expect(resolveJevTimeoutSec(9999)).toBe(900);
    expect(resolveJevTimeoutSec(12.9)).toBe(12);
    expect(() => resolveJevTimeoutSec("abc")).toThrow("timeout_sec");
    expect(() => resolveJevTimeoutSec(Number.NaN)).toThrow("timeout_sec");
  });
});

const describeDom = existsSync("/usr/bin/chromium") ? describe : describe.skip;

describeDom("Jev v2 真实 DOM（Chromium）", () => {
  it("composed containment、嵌套 shadowRoot/iframe 遍历、guard 摘要与滚动指纹稳定", async () => {
    const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
    try {
      const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
      await page.setContent(`<!doctype html><html><body style="margin:0;height:3000px">
        <button id="hostbtn" aria-label="IconButton" style="width:120px;height:40px;display:block"><x-icon></x-icon></button>
        <div id="hostA"></div>
        <div style="position:relative;width:120px;height:40px">
          <button id="coveredbtn" aria-label="CoveredButton" style="width:120px;height:40px">Covered</button>
          <div style="position:absolute;inset:0;background:rgba(0,0,0,.1)" id="overlay"></div>
        </div>
        <script>
          customElements.define('x-icon', class extends HTMLElement {
            constructor(){ super(); this.style.display='block'; this.style.width='100%'; this.style.height='100%'; const s=this.attachShadow({mode:'open'}); s.innerHTML='<span style="display:block;width:100%;height:100%"></span>'; }
          });
          const a=document.getElementById('hostA');
          const sa=a.attachShadow({mode:'open'});
          sa.innerHTML='<div id="hostB"></div><iframe id="sf" style="width:300px;height:120px" srcdoc="<button id=iframebtn>InFrame</button><p>FrameText</p>"></iframe>';
          const b=sa.getElementById('hostB');
          const sb=b.attachShadow({mode:'open'});
          sb.innerHTML='<button id="deepbtn" aria-label="DeepButton" style="width:100px;height:30px">Deep</button><span>DeepShadowText</span>';
        </script>
      </body></html>`);
      await page.waitForFunction(() => {
        const a = document.getElementById("hostA") as HTMLElement & { shadowRoot: ShadowRoot | null };
        const f = a.shadowRoot?.getElementById("sf") as HTMLIFrameElement | null;
        return !!f?.contentDocument?.getElementById("iframebtn");
      });
      const info: any = await page.evaluate(JEV_SNAPSHOT_SCRIPT);
      const labels = info.actions.map((a: any) => a.label);
      expect(labels).toContain("IconButton");
      expect(labels).toContain("DeepButton");
      expect(labels).toContain("InFrame");
      expect(labels).toContain("CoveredButton");
      const hostBtn = info.actions.find((a: any) => a.label === "IconButton");
      expect(hostBtn.covered).toBe(false);
      const covered = info.actions.find((a: any) => a.label === "CoveredButton");
      expect(covered.covered).toBe(true);
      expect(info.text).toContain("DeepShadowText");
      expect(info.text).toContain("FrameText");
      // guard 存摘要而不是长文本；marker 是紧凑签名
      const deep = info.actions.find((a: any) => a.label === "DeepButton");
      expect(typeof info.guards[String(deep.node)].at(-1)).toBe("string");
      expect(info.guards[String(deep.node)].at(-1)).toMatch(/^\d+:/);
      expect(JSON.stringify(info.marker).length).toBeLessThan(600);
      expect(typeof info.content_hash).toBe("string");
      // 滚动后 content_hash 不变，TS 指纹不变
      await page.evaluate(() => window.scrollTo(0, 500));
      const info2: any = await page.evaluate(JEV_SNAPSHOT_SCRIPT);
      expect(info2.content_hash).toBe(info.content_hash);
      expect(fingerprintSnapshot({ ...info2, fingerprint: "" })).toBe(fingerprintSnapshot({ ...info, fingerprint: "" }));
      expect(info2.scroll.y).toBe(500);
      // JS 侧最多返回 300 个动作，同时给出全量统计
      await page.evaluate(() => {
        for (let i = 0; i < 420; i += 1) {
          const b = document.createElement("button");
          b.textContent = `Bulk ${i}`;
          b.style.cssText = "display:block;width:60px;height:20px";
          document.body.appendChild(b);
        }
      });
      const info3: any = await page.evaluate(JEV_SNAPSHOT_SCRIPT);
      expect(info3.actions.length).toBeLessThanOrEqual(300);
      expect(info3.stats.total).toBeGreaterThan(420);
      // guards 只为截断后实际返回的动作生成
      const guardKeys = Object.keys(info3.guards);
      const returnedNodes = new Set(info3.actions.map((a: any) => String(a.node)));
      expect(guardKeys.length).toBeLessThanOrEqual(300);
      expect(guardKeys.length).toBeLessThan(info3.stats.total);
      expect(guardKeys.every((k) => returnedNodes.has(k))).toBe(true);
    } finally {
      await browser.close();
    }
  }, 30_000);

  it("新标签页接管：点击 target=_blank 后切到新页并观察新页，旧页不关闭", async () => {
    const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
    try {
      const context = await browser.newContext();
      await context.route("**/*", async (route) => {
        const url = route.request().url();
        if (url.endsWith("/new")) {
          await route.fulfill({
            status: 200,
            contentType: "text/html",
            body: "<!doctype html><html><head><title>New Page</title></head><body><button>NewButton</button><p>new page text</p></body></html>",
          });
        } else {
          await route.fulfill({
            status: 200,
            contentType: "text/html",
            body: '<!doctype html><html><head><title>Old Page</title></head><body><a href="https://example.test/new" target="_blank">Open new tab</a></body></html>',
          });
        }
      });
      const page = await context.newPage();
      await page.goto("https://example.test/old");
      const driver = await JevPageDriver.connect(page);
      try {
        const before = await driver.observe();
        expect(before.url).toBe("https://example.test/old");
        const link = before.actions.find((a) => a.label.includes("Open new tab"));
        expect(link).toBeTruthy();
        await driver.act(link!, before);
        const after = await driver.observe();
        expect(after.url).toBe("https://example.test/new");
        expect(after.title).toBe("New Page");
        expect(after.text).toContain("new page text");
        expect(driver.consumeNewTab()).toBe(true);
        expect(driver.consumeNewTab()).toBe(false);
        expect(page.isClosed()).toBe(false);
        expect(context.pages().length).toBeGreaterThanOrEqual(2);
      } finally {
        await driver.close();
      }
    } finally {
      await browser.close();
    }
  }, 30_000);

  it("慢加载新标签页：完整循环等待并接管新页，不记 no change、不触发 repeated_action", async () => {
    const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
    try {
      const context = await browser.newContext();
      await context.route("**/*", async (route) => {
        const url = route.request().url();
        if (url.endsWith("/new")) {
          await new Promise((resolve) => setTimeout(resolve, 1200));
          await route.fulfill({
            status: 200,
            contentType: "text/html",
            body: "<!doctype html><html><head><title>New Page</title></head><body><button>NewButton</button><p>new page text</p></body></html>",
          });
        } else {
          await route.fulfill({
            status: 200,
            contentType: "text/html",
            body: '<!doctype html><html><head><title>Old Page</title></head><body><a href="https://example.test/new" target="_blank">Open slow new tab</a></body></html>',
          });
        }
      });
      const page = await context.newPage();
      await page.goto("https://example.test/old");
      const driver = await JevPageDriver.connect(page);
      let calls = 0;
      const result = await runJevLoop({
        runtime,
        assistantId: "assistant",
        driver,
        decision: baseDecision,
        goal: "打开慢加载新标签页",
        timeoutSec: 15,
        choose: async (_c, s, _g, history) => {
          calls += 1;
          expect(history.some((h) => h.action === "REPEATED_ACTION")).toBe(false);
          if (calls === 1) {
            expect(s.url).toBe("https://example.test/old");
            const link = s.actions.find((a) => a.label.includes("Open slow new tab"));
            expect(link).toBeTruthy();
            return decision(link!.id);
          }
          expect(s.url).toBe("https://example.test/new");
          return decision("DONE");
        },
      });
      expect(result.status).toBe("done");
      expect(result.code).toBe("done");
      expect(calls).toBe(2);
      expect(result.steps).toHaveLength(1);
      expect(result.steps[0].outcome).toBe("navigated");
      expect(result.steps[0].page_changed).toBe(true);
      expect(result.steps[0].new_tab).toBe(true);
      expect(result.finalUrl).toBe("https://example.test/new");
    } finally {
      await browser.close();
    }
  }, 30_000);
});
