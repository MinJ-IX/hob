import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  JEV_DEFAULT_ENDPOINT_URL,
  JEV_DEFAULT_MODEL,
  defaultJevSettings,
  jevDecisionEndpoint,
  jevTextEndpoint,
  normalizeJevSettings,
} from "../../shared/jev.ts";
import {
  JEV_KEY_SECRET,
  JEV_TEXT_KEY_SECRET,
  JevConfigError,
  jevEnabled,
  jevKey,
  jevSettings,
  jevTextKey,
  jevView,
  saveJevSettings,
} from "../src/jev/config.ts";
import {
  actionSpace,
  chooseJevAction,
  generateJevFieldText,
  type JevDecision,
  type JevHistoryItem,
} from "../src/jev/model.ts";
import { formatJevResult, runJevLoop } from "../src/jev/loop.ts";
import {
  JevActionError,
  JevPageDriver,
  StalePageError,
  type JevAction,
  type JevDriver,
  type JevSnapshot,
} from "../src/jev/snapshot.ts";
import { DesktopToolSession } from "../src/desktop-tools.ts";
import { makeHob } from "./helpers.ts";

function snapshot(overrides: Partial<JevSnapshot> = {}): JevSnapshot {
  return {
    url: "https://example.com/",
    title: "Example",
    w: 1120,
    h: 780,
    text: "Page text",
    scroll: { y: 0, height: 780 },
    actions: [{ id: "e1", kind: "click", label: "搜索", node: 1 }],
    marker: "m1",
    page_key: "k1",
    guards: [],
    omitted_actions: 0,
    fingerprint: "fp1",
    ...overrides,
  };
}

class FakeDriver implements JevDriver {
  observed: JevSnapshot[] = [];
  acts: Array<{ action: JevAction; text?: string }> = [];
  freshCalls = 0;
  closed = false;
  freshResult = true;
  actError: Error | undefined;
  constructor(initial: JevSnapshot[], next?: (index: number, action: JevAction) => JevSnapshot) {
    this.observed = [...initial];
    this.next = next;
  }
  next?: (index: number, action: JevAction) => JevSnapshot;
  private index = 0;
  async observe(): Promise<JevSnapshot> {
    const item = this.observed[Math.min(this.index, this.observed.length - 1)];
    return item;
  }
  async fresh(): Promise<boolean> {
    this.freshCalls += 1;
    return this.freshResult;
  }
  async act(action: JevAction, _snapshot: JevSnapshot, text?: string): Promise<void> {
    if (this.actError) throw this.actError;
    this.acts.push({ action, text });
    this.index += 1;
    if (this.next) this.observed.push(this.next(this.index, action));
  }
  async close(): Promise<void> {
    this.closed = true;
  }
}

function decision(choice: string, operation = "CLICK", target: string | null = "1"): JevDecision {
  return {
    choice,
    operation,
    target,
    confidence: 0.9,
    probabilities: { [choice]: 0.9 },
    operation_probabilities: { [operation]: 0.9 },
    target_probabilities: target ? { [target]: 0.9 } : {},
    target_confidence: target ? 0.9 : null,
    raw_answers: {},
    model: JEV_DEFAULT_MODEL,
    usage: {},
    latency_ms: 1,
    request: {},
  };
}

const fakeRuntime = {} as any;

describe("浏览器模型（Jev）设置与端点", () => {
  it("默认关闭、端点与模型可配置，不写死公网地址", () => {
    expect(JEV_DEFAULT_ENDPOINT_URL).toBe("https://tool.startway.cc.cd/v1/systemone");
    expect(JEV_DEFAULT_MODEL).toBe("gemini-decision-1");
    expect(defaultJevSettings()).toEqual({
      enabled: false,
      endpointUrl: JEV_DEFAULT_ENDPOINT_URL,
      model: JEV_DEFAULT_MODEL,
      textEndpointUrl: "",
      textModel: "",
    });
    expect(jevDecisionEndpoint("https://tool.startway.cc.cd")).toBe("https://tool.startway.cc.cd/v1/systemone");
    expect(jevDecisionEndpoint("https://tool.startway.cc.cd/v1beta/decisions")).toBe("https://tool.startway.cc.cd/v1beta/decisions");
    expect(jevDecisionEndpoint("https://tool.startway.cc.cd/v1/decisions")).toBe("https://tool.startway.cc.cd/v1/decisions");
    expect(jevTextEndpoint("https://api.deepseek.com")).toBe("https://api.deepseek.com/v1/chat/completions");
    expect(jevTextEndpoint("https://api.deepseek.com/v1")).toBe("https://api.deepseek.com/v1/chat/completions");
    expect(jevTextEndpoint("https://api.deepseek.com/v1/chat/completions")).toBe("https://api.deepseek.com/v1/chat/completions");
  });

  it("归一化：URL 去查询参数和尾斜杠，文本端点与模型成对生效", () => {
    const normalized = normalizeJevSettings({
      enabled: true,
      endpointUrl: "https://gw.example.com/v1/decisions?x=1#y",
      model: "  gemini-decision-1  ",
      textEndpointUrl: "https://text.example.com/v1/",
      textModel: " deepseek-chat ",
    });
    expect(normalized).toEqual({
      enabled: true,
      endpointUrl: "https://gw.example.com/v1/decisions",
      model: "gemini-decision-1",
      textEndpointUrl: "https://text.example.com/v1",
      textModel: "deepseek-chat",
    });
    expect(normalizeJevSettings({ textEndpointUrl: "https://text.example.com/v1", textModel: "" }).textEndpointUrl).toBe("");
    expect(() => normalizeJevSettings({ endpointUrl: "javascript:alert(1)" })).toThrow("端点 URL 无效");
    expect(() => normalizeJevSettings({ endpointUrl: "not a url" })).toThrow("端点 URL 无效");
    expect(() => normalizeJevSettings({ textEndpointUrl: "ftp://example.com/v1", textModel: "m" })).toThrow("文本模型端点 URL 无效");
  });

  it("配置和密钥分开存：密钥只进 secrets.json（0600），不进 jev.json，版本冲突返回 409", () => {
    const home = mkdtempSync(join(tmpdir(), "hob-jev-"));
    try {
      expect(jevEnabled(home)).toBe(false);
      expect(jevKey(home)).toBe("");
      expect(jevView(home)).toMatchObject({
        revision: 1,
        keyConfigured: false,
        textKeyConfigured: false,
        settings: { enabled: false, endpointUrl: JEV_DEFAULT_ENDPOINT_URL, model: JEV_DEFAULT_MODEL },
      });
      const saved = saveJevSettings(
        home,
        1,
        { enabled: true, endpointUrl: "https://gw.example.com", model: "gemini-decision-1", textEndpointUrl: "", textModel: "" },
        "decision-secret",
        "text-secret",
      );
      expect(saved).toMatchObject({ revision: 2, keyConfigured: true, textKeyConfigured: true });
      expect(jevSettings(home)).toMatchObject({ enabled: true, endpointUrl: "https://gw.example.com", model: "gemini-decision-1" });
      expect(jevKey(home)).toBe("decision-secret");
      expect(jevTextKey(home)).toBe("text-secret");
      const configText = readFileSync(join(home, "system", "jev.json"), "utf8");
      expect(configText).not.toContain("decision-secret");
      expect(configText).not.toContain("text-secret");
      expect(statSync(join(home, "system", "jev.json")).mode & 0o777).toBe(0o600);
      const secrets = JSON.parse(readFileSync(join(home, "system", "secrets.json"), "utf8"));
      expect(secrets[JEV_KEY_SECRET]).toBe("decision-secret");
      expect(secrets[JEV_TEXT_KEY_SECRET]).toBe("text-secret");
      expect(statSync(join(home, "system", "secrets.json")).mode & 0o777).toBe(0o600);
      expect(jevView(home)).toMatchObject({ revision: 2, keyConfigured: true, textKeyConfigured: true });
      // 留空 API Key 不改已存密钥
      saveJevSettings(home, 2, { enabled: false, endpointUrl: "https://gw.example.com", model: "gemini-decision-1", textEndpointUrl: "", textModel: "" }, "", "");
      expect(jevKey(home)).toBe("decision-secret");
      expect(jevTextKey(home)).toBe("text-secret");
      expect(() => saveJevSettings(home, 2, { enabled: false }, undefined)).toThrow(JevConfigError);
      try {
        saveJevSettings(home, 2, { enabled: false }, undefined);
      } catch (error) {
        expect((error as JevConfigError).status).toBe(409);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("Jev 决策协议与 TYPE_TEXT 文本模型", () => {
  it("actionSpace 把同一元素的 click/fill/select 归到同一编号，并保留 select 选项编号", () => {
    const actions: JevAction[] = [
      { id: "e1", kind: "click", label: "搜索", node: 7, role: "button" },
      { id: "e2", kind: "fill", label: "搜索框", node: 8, role: "textbox", value: "" },
      { id: "e3", kind: "select", label: "城市 → 北京", node: 9, role: "combobox", value: "北京" },
      { id: "scroll_down", kind: "scroll", label: "向下滚动" },
    ];
    const space = actionSpace(actions);
    expect(space.elements.map((element) => [element.index, element.label, element.operations])).toEqual([
      ["1", "搜索", ["CLICK"]],
      ["2", "搜索框", ["TYPE_TEXT"]],
      ["3", "城市", ["SELECT"]],
    ]);
    expect(Object.keys(space.targets.CLICK)).toEqual(["1"]);
    expect(Object.keys(space.targets.TYPE_TEXT)).toEqual(["2"]);
    expect(Object.keys(space.targets.SELECT)).toEqual(["3:1"]);
    expect(space.elements[2].options).toEqual([{ index: "3:1", label: "城市 → 北京", value: "北京" }]);
    expect(space.controls.SCROLL_DOWN).toMatchObject({ id: "scroll_down" });
  });

  it("chooseJevAction 用配置的端点和模型发 SystemOne 请求并校验概率", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({
        model: "gemini-decision-1",
        answers: {
          operation: { choice: "CLICK", confidence: 0.7, probabilities: { CLICK: 0.7, DONE: 0.1, BLOCKED: 0.2 } },
          click_target: { choice: "1", confidence: 1, probabilities: { "1": 1 } },
        },
        usage: { total_tokens: 10 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const result = await chooseJevAction(
      { endpointUrl: "https://gw.example.com/v1beta/decisions", apiKey: "secret-key", model: "custom-model", fetchImpl },
      snapshot(),
      "打开搜索",
      [],
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://gw.example.com/v1beta/decisions");
    expect(calls[0].init.headers).toMatchObject({ Authorization: "Bearer secret-key" });
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.model).toBe("custom-model");
    expect(body.questions.operation.criteria).toMatchObject({ DONE: expect.any(String), BLOCKED: expect.any(String) });
    expect(result).toMatchObject({ choice: "e1", operation: "CLICK", target: "1", model: "gemini-decision-1" });
    expect(result.probabilities.e1).toBe(1);
    expect(result.operation_probabilities.CLICK).toBe(0.7);
  });

  it("chooseJevAction 拒绝不合法的概率或选择，不执行任何操作", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({
      answers: {
        operation: { choice: "CLICK", confidence: 0.5, probabilities: { CLICK: 0.5, DONE: 0.1, BLOCKED: 0.1 } },
        click_target: { choice: "1", confidence: 1, probabilities: { "1": 1 } },
      },
    }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
    await expect(chooseJevAction(
      { endpointUrl: "https://gw.example.com/v1/systemone", apiKey: "k", model: "m", fetchImpl },
      snapshot(),
      "goal",
      [],
    )).rejects.toThrow("Invalid TypeSafe response");
  });

  it("TYPE_TEXT 未配独立端点时，按生效助手自己的对话模型选文本模型", async () => {
    const hob = makeHob({}, {
      models: [{ id: "global" }, { id: "asst" }],
      settings: {
        models: {
          roster: [{ ref: "hob-faux/global", note: "" }, { ref: "hob-faux/asst", note: "" }],
          conversation: { ref: "hob-faux/global", thinking: "off" },
          work: { ref: "hob-faux/global", thinking: "off" },
        },
      },
    });
    try {
      await hob.runtime.models.get();
      const assistant = {
        ...hob.runtime.store.assistant("hob")!,
        models: { conversation: { ref: "hob-faux/asst", thinking: "off" as const } },
      };
      const piRuntime = await hob.runtime.pi.runtime();
      let calledModel = "";
      vi.spyOn(piRuntime, "completeSimple").mockImplementation((async (model: any) => {
        calledModel = `${model.provider}/${model.id}`;
        return {
          role: "assistant",
          content: [{ type: "text", text: "{\"text\":\"红烧肉\"}" }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop",
          timestamp: Date.now(),
        };
      }) as any);
      const result = await generateJevFieldText(
        hob.runtime,
        "hob",
        { goal: "搜索红烧肉", field: { label: "搜索框" }, page: { title: "首页", text: "搜索" }, recent_actions: [] },
        undefined,
        assistant,
      );
      expect(calledModel).toBe("hob-faux/asst");
      expect(result.text).toBe("红烧肉");
    } finally {
      hob.close();
    }
  });

  it("TYPE_TEXT 配了独立文本端点就调 OpenAI 兼容 /chat/completions，只接受 {\"text\":\"...\"}", async () => {
    const calls: Array<{ url: string; body: any; auth?: string }> = [];
    const fetchImpl = (async (url: any, init: any) => {
      calls.push({ url: String(url), body: JSON.parse(String(init.body)), auth: init.headers?.Authorization });
      return new Response(JSON.stringify({
        model: "deepseek-chat",
        choices: [{ message: { content: "{\"text\":\"红烧肉\"}" } }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const result = await generateJevFieldText(
      fakeRuntime,
      "assistant",
      { goal: "搜索红烧肉", field: { label: "搜索框" }, page: { title: "首页", text: "搜索" }, recent_actions: [] },
      { endpointUrl: "https://api.deepseek.com", model: "deepseek-chat", apiKey: "text-key", fetchImpl },
    );
    expect(result).toMatchObject({ text: "红烧肉", model: "deepseek-chat" });
    expect(calls[0].url).toBe("https://api.deepseek.com/v1/chat/completions");
    expect(calls[0].auth).toBe("Bearer text-key");
    expect(calls[0].body.model).toBe("deepseek-chat");
    expect(calls[0].body.messages[0].role).toBe("system");
    expect(JSON.parse(calls[0].body.messages[1].content)).toMatchObject({ goal: "搜索红烧肉" });

    const badFetch = (async () => new Response(JSON.stringify({
      choices: [{ message: { content: "{\"text\":\"x\",\"extra\":1}" } }],
    }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
    await expect(generateJevFieldText(
      fakeRuntime,
      "assistant",
      { goal: "g", field: {}, page: { title: "", text: "" }, recent_actions: [] },
      { endpointUrl: "https://api.deepseek.com", model: "m", apiKey: "k", fetchImpl: badFetch },
    )).rejects.toThrow("no valid field value");
    await expect(generateJevFieldText(
      fakeRuntime,
      "assistant",
      { goal: "g", field: {}, page: { title: "", text: "" }, recent_actions: [] },
      { endpointUrl: "https://api.deepseek.com", model: "m", apiKey: "", fetchImpl },
    )).rejects.toThrow("API Key is missing");
  });
});

describe("Jev 工具注册", () => {
  it("通过 DesktopToolSession.make 注册：关闭不出现，开启才出现，并带上生效助手模型视图", async () => {
    const hob = makeHob({}, {
      models: [{ id: "global" }, { id: "asst" }],
      settings: {
        models: {
          roster: [{ ref: "hob-faux/global", note: "" }, { ref: "hob-faux/asst", note: "" }],
          conversation: { ref: "hob-faux/global", thinking: "off" },
          work: { ref: "hob-faux/global", thinking: "off" },
        },
      },
    });
    try {
      await hob.runtime.models.get();
      const assistant = {
        ...hob.runtime.store.assistant("hob")!,
        models: { conversation: { ref: "hob-faux/asst", thinking: "off" as const } },
      };
      const session = new DesktopToolSession(hob.runtime, "hob", false, undefined, true, undefined, undefined, {
        modelAssistant: () => assistant,
      });
      try {
        expect(session.tools().some((tool) => tool.name === "jev_browser")).toBe(false);
        saveJevSettings(hob.home, 1, { ...defaultJevSettings(), enabled: true });
        const tool = session.tools().find((item) => item.name === "jev_browser");
        expect(tool).toBeTruthy();
        expect(tool!.description).toContain("Jev 第一层");
        expect(session.currentModelAssistant()?.models?.conversation?.ref).toBe("hob-faux/asst");
      } finally {
        await session.dispose();
      }
    } finally {
      hob.close();
    }
  });
});

describe("Jev 页面驱动", () => {
  it("导航期 CDP 错误包装成 StalePageError 并重试，非导航错误直接抛出", async () => {
    const info = {
      url: "https://example.com/",
      title: "Example",
      w: 1120,
      h: 780,
      text: "Page text",
      scroll: { y: 0, height: 780 },
      actions: [],
      marker: ["m"],
      page_key: ["k"],
      guards: {},
      omitted_actions: 0,
    };
    let calls = 0;
    const cdp = {
      send: async (method: string) => {
        calls += 1;
        if (method === "Runtime.evaluate") {
          if (calls <= 2) throw new Error("Execution context was destroyed, most likely because of a navigation");
          return { result: { value: info } };
        }
        return {};
      },
      detach: async () => {},
    };
    const driver = new JevPageDriver({} as any, cdp as any);
    const got = await driver.observe();
    expect(got.url).toBe("https://example.com/");
    expect(got.fingerprint).toHaveLength(64);
    expect(calls).toBe(3);

    let boomCalls = 0;
    const boom = {
      send: async () => { boomCalls += 1; throw new Error("boom"); },
      detach: async () => {},
    };
    await expect(new JevPageDriver({} as any, boom as any).observe()).rejects.toThrow("boom");
    expect(boomCalls).toBe(1);
  });
});

describe("Jev 第一层循环与交回主模型", () => {
  it("DONE 后交给主模型核对，并记录步骤", async () => {
    const driver = new FakeDriver([snapshot()]);
    const result = await runJevLoop({
      runtime: fakeRuntime,
      assistantId: "assistant",
      driver,
      decision: { endpointUrl: "https://gw/v1/systemone", apiKey: "k", model: "m" },
      goal: "搜索并打开结果",
      choose: async () => decision("DONE", "DONE", null),
    });
    expect(result.status).toBe("done");
    expect(driver.freshCalls).toBe(1);
    expect(driver.closed).toBe(true);
    const text = formatJevResult(result);
    expect(text).toContain("Jev 第一层已完成目标");
    expect(text).toContain("请主模型核对当前页面");
  });

  it("BLOCKED 时把已做步骤和当前页面交回主模型", async () => {
    const driver = new FakeDriver([snapshot()], (index) => snapshot({ url: `https://example.com/${index}`, title: `Page ${index}`, fingerprint: `fp${index}` }));
    const result = await runJevLoop({
      runtime: fakeRuntime,
      assistantId: "assistant",
      driver,
      decision: { endpointUrl: "https://gw/v1/systemone", apiKey: "k", model: "m" },
      goal: "打开结果",
      choose: async (_config, _snap, _goal, history: JevHistoryItem[]) => history.length === 0 ? decision("e1") : decision("BLOCKED", "BLOCKED", null),
    });
    expect(result.status).toBe("blocked");
    expect(result.steps).toHaveLength(1);
    expect(result.finalUrl).toBe("https://example.com/1");
    const text = formatJevResult(result);
    expect(text).toContain("交回主模型接着处理");
    expect(text).toContain("1. 搜索 (click)");
    expect(text).toContain("当前页面：Page 1 · https://example.com/1");
    expect(text).toContain("不要重复已经成功的步骤");
  });

  it("达到步数上限时停下，已执行步骤交给主模型继续", async () => {
    const driver = new FakeDriver([snapshot()], (index) => snapshot({ url: `https://example.com/${index}`, fingerprint: `fp${index}` }));
    const result = await runJevLoop({
      runtime: fakeRuntime,
      assistantId: "assistant",
      driver,
      decision: { endpointUrl: "https://gw/v1/systemone", apiKey: "k", model: "m" },
      goal: "一直点",
      maxSteps: 2,
      choose: async () => decision("e1"),
    });
    expect(result.status).toBe("max_steps");
    expect(result.steps).toHaveLength(2);
    expect(driver.acts).toHaveLength(2);
    const text = formatJevResult(result);
    expect(text).toContain("达到步数上限");
    expect(text).toContain("2 步");
  });

  it("TYPE_TEXT 调文本小模型并把生成的文本填进动作，失败则交回主模型", async () => {
    const fillAction: JevAction = { id: "e1", kind: "fill", label: "搜索框", node: 2, role: "textbox", value: "" };
    const driver = new FakeDriver([snapshot({ actions: [fillAction] })], (index) => snapshot({ fingerprint: `fp${index}`, url: `https://example.com/${index}` }));
    let generatedContext: unknown;
    let fillCalls = 0;
    const result = await runJevLoop({
      runtime: fakeRuntime,
      assistantId: "assistant",
      driver,
      decision: { endpointUrl: "https://gw/v1/systemone", apiKey: "k", model: "m" },
      goal: "搜索红烧肉",
      choose: async () => (++fillCalls === 1 ? decision("e1", "TYPE_TEXT", "1") : decision("DONE", "DONE", null)),
      generateText: async (_runtime, _assistantId, context) => {
        generatedContext = context;
        return { text: "红烧肉", model: "text-model", latency_ms: 1 };
      },
    });
    expect(result.status).toBe("done");
    expect(driver.acts[0].text).toBe("红烧肉");
    expect(generatedContext).toMatchObject({ goal: "搜索红烧肉", field: { label: "搜索框" } });
    expect(result.steps[0]).toMatchObject({ kind: "fill", text: "红烧肉" });

    const failedDriver = new FakeDriver([snapshot({ actions: [fillAction] })]);
    const failed = await runJevLoop({
      runtime: fakeRuntime,
      assistantId: "assistant",
      driver: failedDriver,
      decision: { endpointUrl: "https://gw/v1/systemone", apiKey: "k", model: "m" },
      goal: "搜索红烧肉",
      choose: async () => decision("e1", "TYPE_TEXT", "1"),
      generateText: async () => { throw new Error("Text helper provider returned HTTP 500; nothing typed."); },
    });
    expect(failed.status).toBe("error");
    expect(failedDriver.acts).toHaveLength(0);
    expect(formatJevResult(failed)).toContain("交回主模型接着处理");
    expect(formatJevResult(failed)).toContain("Text helper provider returned HTTP 500");
  });

  it("决策请求失败/超时也把上下文交回主模型，页面变化过旧会重新观察", async () => {
    const driver = new FakeDriver([snapshot()]);
    const failed = await runJevLoop({
      runtime: fakeRuntime,
      assistantId: "assistant",
      driver,
      decision: { endpointUrl: "https://gw/v1/systemone", apiKey: "k", model: "m" },
      goal: "打开结果",
      choose: async () => { throw new Error("Model connection failed; no action executed."); },
    });
    expect(failed.status).toBe("error");
    expect(failed.reason).toContain("Model connection failed");
    expect(formatJevResult(failed)).toContain("当前页面：Example · https://example.com/");

    const staleDriver = new FakeDriver([snapshot()], (index) => snapshot({ fingerprint: `fp${index}`, url: `https://example.com/${index}` }));
    let first = true;
    staleDriver.actError = new StalePageError("Target changed");
    const origAct = staleDriver.act.bind(staleDriver);
    staleDriver.act = async (action, snap, text) => {
      if (first) {
        first = false;
        staleDriver.actError = undefined;
        throw new StalePageError("Target changed");
      }
      return origAct(action, snap, text);
    };
    let calls = 0;
    const retried = await runJevLoop({
      runtime: fakeRuntime,
      assistantId: "assistant",
      driver: staleDriver,
      decision: { endpointUrl: "https://gw/v1/systemone", apiKey: "k", model: "m" },
      goal: "打开结果",
      choose: async () => {
        calls += 1;
        return calls === 3 ? decision("DONE", "DONE", null) : decision("e1");
      },
    });
    expect(retried.status).toBe("done");
    expect(calls).toBe(3);
    expect(retried.steps).toHaveLength(1);
  });

  it("连续无变化达到上限就停手交回主模型；select 未确认直接报错交回", async () => {
    const driver = new FakeDriver([snapshot({
      actions: [1, 2, 3, 4, 5].map((n) => ({ id: `e${n}`, kind: "click" as const, label: `按钮${n}`, node: n })),
    })]);
    let picks = 0;
    const result = await runJevLoop({
      runtime: fakeRuntime,
      assistantId: "assistant",
      driver,
      decision: { endpointUrl: "https://gw/v1/systemone", apiKey: "k", model: "m" },
      goal: "一直点",
      choose: async () => decision(`e${++picks}`, "CLICK", String(picks)),
    });
    expect(result.status).toBe("blocked");
    expect(result.code).toBe("no_progress");
    expect(result.steps).toHaveLength(5);
    expect(result.steps.every((step) => step.page_changed === false)).toBe(true);

    const selectDriver = new FakeDriver([snapshot({ actions: [{ id: "e1", kind: "select", label: "城市", node: 3, role: "combobox", value: "北京" }] })]);
    selectDriver.actError = new JevActionError("Dropdown execution was not confirmed; inspect before retrying.", "select_unconfirmed");
    const selectFailed = await runJevLoop({
      runtime: fakeRuntime,
      assistantId: "assistant",
      driver: selectDriver,
      decision: { endpointUrl: "https://gw/v1/systemone", apiKey: "k", model: "m" },
      goal: "选城市",
      choose: async () => decision("e1", "SELECT", "1:1"),
    });
    expect(selectFailed.status).toBe("error");
    expect(formatJevResult(selectFailed)).toContain("Dropdown execution was not confirmed");
  });
});
