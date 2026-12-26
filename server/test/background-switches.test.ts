// 后台功能开关（票 358）：旧设置怎么补、关掉以后每个功能在调用模型之前就停下、后台调用的用量记在哪里。
// 不碰真实模型和网络：model 调用用 makeHob 的假模型数次数，用量看 system/background-usage.jsonl。
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage, fauxText, type Model } from "@earendil-works/pi-ai";
import { backgroundSettings, DEFAULT_BACKGROUND } from "../../shared/background.ts";
import { lookOf } from "../../shared/look.ts";
import type { Assistant, BackgroundSettings, Job } from "../../shared/types.ts";
import { assistantTodos } from "../src/config.ts";
import { createApp } from "../src/http.ts";
import { RouterManager } from "../src/router.ts";
import { assistantJobResultEvent, sedimentHint } from "../src/jobs.ts";
import { defaultSettings, SettingsStore } from "../src/settings.ts";
import { writeTodos } from "../src/todos.ts";
import { makeHob, text, waitFor, type TestHob } from "./helpers.ts";
import { existsSync, readFileSync, rmSync, writeFileSync } from "./stored-files.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function addAssistant(hob: TestHob, id: string, name: string, extra: Partial<Assistant> = {}): Assistant {
  const assistant: Assistant = {
    id,
    name,
    duty: "整理资料",
    sprite: "page",
    primary: false,
    pinned: false,
    hidden: false,
    notify: true,
    createdAt: "2026-10-01T00:00:00.000Z",
    ...extra,
  };
  hob.runtime.store.saveAssistant(assistant);
  return assistant;
}

function withBackground(hob: TestHob, background: Partial<BackgroundSettings>): void {
  const revision = hob.runtime.settings.get().revision;
  hob.runtime.settings.patch(revision, { general: { background: { ...backgroundSettings(hob.runtime.settings.settings.general), ...background } } });
}

function doneJob(assistantId: string): Job {
  return {
    id: "t-1",
    assistantId,
    title: "整理周报",
    instruction: "整理周报",
    status: "done",
    createdAt: "2026-11-05T00:00:00.000Z",
    stats: { reads: 1, commands: 0, edits: 0 },
    activity: [],
  };
}

/** 后台用量文件里的行（没有文件就是空）。 */
function backgroundUsageLines(hob: TestHob): { source: string; assistantId: string; model: string; input: number }[] {
  const file = join(hob.home, "system", "background-usage.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { source: string; assistantId: string; model: string; input: number });
}

async function signIn(app: ReturnType<typeof createApp>): Promise<string> {
  const response = await app.request("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "test" }),
  });
  expect(response.status).toBe(200);
  return response.headers.get("set-cookie")?.split(";")[0] ?? "";
}

describe("后台功能的设置", () => {
  it("新设置全部为开；旧设置缺这一节或只有几项时，缺的按开补", () => {
    expect(defaultSettings("Asia/Shanghai").general.background).toEqual(DEFAULT_BACKGROUND);
    expect(backgroundSettings({})).toEqual({ followUp: true, homeSuggestions: true, sedimentHint: true, topicName: true, lookEmblem: true });
    expect(backgroundSettings({ background: { followUp: false } })).toEqual({ followUp: false, homeSuggestions: true, sedimentHint: true, topicName: true, lookEmblem: true });
    expect(backgroundSettings({ background: { topicName: false, lookEmblem: "yes" } as unknown as Partial<BackgroundSettings> })).toMatchObject({ topicName: false, lookEmblem: true });
  });

  it("按节保存，改一项不动其他项；不是布尔就报错", () => {
    const home = mkdtempSync(join(tmpdir(), "hob-background-settings-"));
    try {
      const store = new SettingsStore(home);
      const saved = store.patch(store.get().revision, { general: { background: { followUp: false } } })!;
      expect(backgroundSettings(saved.settings.general)).toMatchObject({ followUp: false, homeSuggestions: true, sedimentHint: true, topicName: true, lookEmblem: true });
      const again = store.patch(store.get().revision, { general: { background: { topicName: false } } })!;
      expect(backgroundSettings(again.settings.general)).toMatchObject({ followUp: false, topicName: false, homeSuggestions: true });
      expect(() => store.patch(store.get().revision, { general: { background: { followUp: "yes" } as unknown as Partial<BackgroundSettings> } })).toThrow(/后台功能的开关/);
      // 重读文件还是这份
      expect(backgroundSettings(new SettingsStore(home).settings.general)).toMatchObject({ followUp: false, topicName: false });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("旧的 suggest: null 落盘迁成开关，模型设置里不再留着 null", () => {
    const home = mkdtempSync(join(tmpdir(), "hob-background-migrate-"));
    try {
      const base = defaultSettings("Asia/Shanghai");
      mkdirSync(join(home, "system"), { recursive: true });
      writeFileSync(
        join(home, "system", "settings.json"),
        JSON.stringify({ revision: 3, settings: { general: { ...base.general }, models: { roster: base.models.roster, conversation: base.models.conversation, work: base.models.work, suggest: null } } }),
      );
      const store = new SettingsStore(home);
      expect(store.settings.models.suggest).toBeUndefined();
      expect(backgroundSettings(store.settings.general)).toMatchObject({ followUp: false, homeSuggestions: false, topicName: false, sedimentHint: true, lookEmblem: true });
      const stored = JSON.parse(readFileSync(join(home, "system", "settings.json"), "utf8")) as { settings: { models: { suggest?: unknown }; general: { background?: BackgroundSettings } } };
      expect(stored.settings.models.suggest).toBeUndefined();
      expect(stored.settings.general.background).toMatchObject({ followUp: false });
      // 再启动一次不会把开关冲回开
      expect(backgroundSettings(new SettingsStore(home).settings.general).followUp).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("关掉以后不调模型", () => {
  it("推荐提问：关掉时一轮结束不再调模型，已经存着的推荐也不再显示", async () => {
    const hob = makeHob({}, { followUpSuggestions: true });
    try {
      withBackground(hob, { followUp: false });
      expect(hob.runtime.router.suggestionsFor("hob")).toBeUndefined();
      await hob.runtime.router.generateSuggestionsFor("hob");
      expect(hob.faux.state.callCount).toBe(0);
      // 文件里以前存的推荐：重启读进来也不显示，并且被清掉
      writeFileSync(join(hob.home, "system", "suggestions.json"), JSON.stringify({ items: { hob: ["继续整理"] } }));
      const restarted = new RouterManager(hob.runtime);
      try {
        expect(restarted.suggestionsFor("hob")).toBeUndefined();
        expect(JSON.parse(readFileSync(join(hob.home, "system", "suggestions.json"), "utf8")).items).toEqual({});
      } finally {
        restarted.disposeAll();
      }
    } finally {
      hob.close();
    }
  });

  it("说明：开着的推荐提问照旧调模型，关掉的只在调用前拦住", async () => {
    const hob = makeHob({}, { followUpSuggestions: true });
    try {
      hob.faux.setResponses([text('["继续整理"]')]);
      expect(hob.runtime.router.suggestionsFor("hob")).toBeUndefined();
      withBackground(hob, { followUp: false });
      await hob.runtime.router.generateSuggestionsFor("hob");
      expect(hob.faux.state.callCount).toBe(0);
      hob.faux.setResponses([text('["继续整理"]')]);
      withBackground(hob, { followUp: true });
      await hob.runtime.router.generateSuggestionsFor("hob");
      expect(hob.faux.state.callCount).toBe(1);
    } finally {
      hob.close();
    }
  });

  it("首页推荐：关掉时 refresh 不调模型，已有的推荐清掉", async () => {
    const hob = makeHob({}, { followUpSuggestions: true });
    try {
      writeTodos(assistantTodos(hob.home, "hob"), [{ text: "写周报初稿", status: "todo" }]);
      hob.faux.setResponses([fauxAssistantMessage([fauxText(JSON.stringify([{ assistantId: "hob", text: "周报初稿先给我看看" }]))])]);
      await hob.runtime.homeSuggestions.refresh();
      expect(hob.faux.state.callCount).toBe(1);
      expect(hob.runtime.homeSuggestions.items()).toHaveLength(1);

      withBackground(hob, { homeSuggestions: false });
      expect(hob.runtime.homeSuggestions.items()).toEqual([]);
      await hob.runtime.homeSuggestions.refresh();
      expect(hob.faux.state.callCount).toBe(1);
    } finally {
      hob.close();
    }
  });

  it("话题自动起名：关掉时新建话题不再为标题调模型", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const aid = "writer";
      addAssistant(hob, aid, "写稿搭子", { topics: { enabledAt: "2026-11-26T00:00:00.000Z" } });
      const piRuntime = await hob.runtime.pi.runtime();
      const naming: string[] = [];
      vi.spyOn(piRuntime, "completeSimple").mockImplementation((async (_model: Model<any>, context: { systemPrompt?: string }) => {
        if (context.systemPrompt?.includes("起一个简短的话题标题")) naming.push("topic");
        return fauxAssistantMessage("已收到");
      }) as typeof piRuntime.completeSimple);

      withBackground(hob, { topicName: false });
      hob.faux.setResponses([text("收到")]);
      await hob.runtime.assistantTopics.create(aid, { text: "整理下个月的搬家步骤" });
      await hob.runtime.router.waitIdle(aid, 10_000, { topicId: hob.runtime.store.assistantTopics(aid)[0]!.id });
      expect(naming).toEqual([]);

      withBackground(hob, { topicName: true });
      hob.faux.setResponses([text("收到")]);
      await hob.runtime.assistantTopics.create(aid, { text: "整理税务申报材料" });
      await waitFor(() => naming.length > 0);
      expect(naming).toEqual(["topic"]);
    } finally {
      hob.close();
    }
  });

  it("头像标志物：后台那次关掉就不调模型；手动换头像的写不受影响", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const aid = "page";
      addAssistant(hob, aid, "写稿搭子");
      hob.runtime.assistantLook.autoWrite = true;
      withBackground(hob, { lookEmblem: false });
      await hob.runtime.assistantLook.writeInBackground(aid);
      expect(hob.faux.state.callCount).toBe(0);
      // 设置页上点的那次是用户自己开口，照常写
      hob.faux.setResponses([fauxAssistantMessage("钢笔")]);
      const written = await hob.runtime.assistantLook.write(aid, { rewrite: true });
      expect(written.ok).toBe(true);
      expect(hob.faux.state.callCount).toBe(1);
      expect(lookOf(hob.runtime.store.assistant(aid)!).emblem).toBe("钢笔");
    } finally {
      hob.close();
    }
  });

  it("任务结束提示沉淀：关掉后结果事件里不再带回顾那句", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const job = doneJob("hob");
      const on = assistantJobResultEvent(hob.home, job, {});
      const off = assistantJobResultEvent(hob.home, job, { sedimentHint: false });
      expect(on).toContain("review_job");
      expect(off).not.toContain("review_job");
      expect(off).toContain("已完成");
      // 直接调 sedimentHint 还是能算出那句（手动回顾用）
      expect(sedimentHint(hob.home, job, [])).toContain("review_job");
    } finally {
      hob.close();
    }
  });

  it("动态：关掉时 runRound 根本不起这一轮，也不写会话", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const revision = hob.runtime.settings.get().revision;
      hob.runtime.settings.patch(revision, { general: { feed: { enabled: false, dailyLimit: 5 } } });
      const assistant = hob.runtime.store.assistant("hob")!;
      await hob.runtime.feed.runRound(assistant);
      expect(hob.faux.state.callCount).toBe(0);
      expect(existsSync(join(hob.home, "assistants", "hob", "feed"))).toBe(false);
      expect(hob.runtime.feed.systemPrompt(assistant)).not.toContain("用户关掉了动态");
    } finally {
      hob.close();
    }
  });
});

describe("关掉开关以后清掉界面上的旧结果", () => {
  it("PUT /api/settings 关掉推荐提问会清掉已生成的推荐并写回文件；关掉首页推荐清空胶囊", async () => {
    const hob = makeHob({}, { followUpSuggestions: true });
    try {
      hob.faux.setResponses([text("好的，提纲在文件里。"), text('["提纲先给我看"]')]);
      await hob.runtime.router.send("hob", { text: "把周报提纲整理一下" });
      await waitFor(() => (hob.runtime.router.suggestionsFor("hob")?.length ?? 0) > 0);

      writeTodos(assistantTodos(hob.home, "hob"), [{ text: "写周报初稿", status: "todo" }]);
      hob.faux.setResponses([fauxAssistantMessage([fauxText(JSON.stringify([{ assistantId: "hob", text: "周报初稿先给我看看" }]))])]);
      await hob.runtime.homeSuggestions.refresh();
      expect(hob.runtime.homeSuggestions.items()).toHaveLength(1);

      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);
      const current = hob.runtime.settings.get();
      const response = await app.request("/api/settings", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ revision: current.revision, patch: { general: { background: { followUp: false, homeSuggestions: false } } } }),
      });
      expect(response.status).toBe(200);
      expect(hob.runtime.router.suggestionsFor("hob")).toBeUndefined();
      expect(JSON.parse(readFileSync(join(hob.home, "system", "suggestions.json"), "utf8")).items.hob).toBeUndefined();
      expect(hob.runtime.homeSuggestions.items()).toEqual([]);
      expect(JSON.parse(readFileSync(join(hob.home, "system", "home-suggestions.json"), "utf8")).items).toEqual([]);
    } finally {
      hob.close();
    }
  });
});

describe("后台调用的用量", () => {
  it("推荐提问、首页推荐、话题起名、头像标志物各记一行，带来源和助手", async () => {
    const hob = makeHob({}, { followUpSuggestions: true });
    try {
      // 推荐提问
      hob.faux.setResponses([text('["继续整理"]')]);
      await hob.runtime.router.generateSuggestionsFor("hob");
      expect(backgroundUsageLines(hob).at(-1)).toMatchObject({ source: "follow-up", assistantId: "hob", model: "faux-1" });
      expect(backgroundUsageLines(hob).at(-1)!.input).toBeGreaterThan(0);

      // 首页推荐
      writeTodos(assistantTodos(hob.home, "hob"), [{ text: "写周报初稿", status: "todo" }]);
      hob.faux.setResponses([fauxAssistantMessage([fauxText(JSON.stringify([{ assistantId: "hob", text: "周报初稿先给我看看" }]))])]);
      await hob.runtime.homeSuggestions.refresh();
      expect(backgroundUsageLines(hob).some((line) => line.source === "home")).toBe(true);

      // 话题起名
      const aid = "writer";
      addAssistant(hob, aid, "写稿搭子", { topics: { enabledAt: "2026-11-26T00:00:00.000Z" } });
      // 两条调用谁先谁后不一定：按系统提示词决定。
      hob.faux.setResponses([
        (context) => context.systemPrompt?.includes("起一个简短的话题标题") ? fauxAssistantMessage("下个月搬家") : text("收到"),
      ]);
      const created = await hob.runtime.assistantTopics.create(aid, { text: "整理下个月的搬家步骤" });
      await waitFor(() => backgroundUsageLines(hob).some((line) => line.source === "topic-name"));
      expect(backgroundUsageLines(hob).find((line) => line.source === "topic-name")).toMatchObject({ assistantId: aid });
      expect(created.topic.id).toBeTruthy();

      // 头像标志物：预设头像自带标志物，rewrite 才调模型
      hob.faux.setResponses([fauxAssistantMessage("钢笔")]);
      const page = await hob.runtime.assistantLook.write(aid, { rewrite: true });
      expect(page.ok).toBe(true);
      expect(backgroundUsageLines(hob).some((line) => line.source === "look" && line.assistantId === aid)).toBe(true);

      // 消耗页看得到这些来源
      const view = await hob.runtime.usage.view();
      const sources = new Set(view.rows.map((row) => row.source));
      for (const source of ["follow-up", "home", "topic-name", "look"]) expect(sources.has(source as never)).toBe(true);
      expect(view.assistants.some((assistant) => assistant.id === "hob")).toBe(true);
    } finally {
      hob.close();
    }
  });

  it("动态的会话算动态，主动联系的那一轮从主对话里分出来", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const feedFile = join(hob.home, "assistants", "hob", "feed", "2026-11-06T00-00-00-000Z.jsonl");
      mkdirSync(join(hob.home, "assistants", "hob", "feed"), { recursive: true });
      writeFileSync(feedFile, `${JSON.stringify({
        type: "message",
        timestamp: "2026-11-06T01:00:00.000Z",
        message: { role: "assistant", provider: "hob-faux", model: "faux-1", timestamp: Date.parse("2026-11-06T01:00:00.000Z"), content: [], usage: { input: 500, output: 50, cacheRead: 0, cacheWrite: 0 } },
      })}\n`);
      const routerFile = join(hob.home, "assistants", "hob", "router.jsonl");
      writeFileSync(routerFile, [
        // 主动看一眼的那一轮：事件带 proactive 标记，后面的 assistant 消息算主动联系
        JSON.stringify({ type: "custom_message", customType: "hob.event", details: { proactive: true }, content: "[hob-event] 主动看一眼" }),
        JSON.stringify({ type: "message", timestamp: "2026-11-06T02:00:00.000Z", message: { role: "assistant", provider: "hob-faux", model: "faux-1", timestamp: Date.parse("2026-11-06T02:00:00.000Z"), content: [], usage: { input: 700, output: 70, cacheRead: 0, cacheWrite: 0 } } }),
        // 用户说话以后回到对话
        JSON.stringify({ type: "custom", customType: "hob.user", data: { text: "继续" } }),
        JSON.stringify({ type: "message", timestamp: "2026-11-06T03:00:00.000Z", message: { role: "assistant", provider: "hob-faux", model: "faux-1", timestamp: Date.parse("2026-11-06T03:00:00.000Z"), content: [], usage: { input: 300, output: 30, cacheRead: 0, cacheWrite: 0 } } }),
      ].join("\n") + "\n");

      const view = await hob.runtime.usage.view();
      const bySource = Object.fromEntries(view.rows.map((row) => [row.source, row.input]));
      expect(bySource).toMatchObject({ feed: 500, proactive: 700, chat: 300 });
    } finally {
      hob.close();
    }
  });
});

describe("推荐提问的模型和开关分开", () => {
  it("模型设置只挑用哪个模型；关掉开关以后即使有模型也不调", async () => {
    const hob = makeHob({}, { followUpSuggestions: true, settings: { models: { suggest: { ref: "hob-faux/faux-1", thinking: "off" } } } });
    try {
      expect(hob.runtime.settings.settings.models.suggest).toEqual({ ref: "hob-faux/faux-1", thinking: "off" });
      withBackground(hob, { followUp: false });
      hob.faux.setResponses([text('["继续整理"]')]);
      await hob.runtime.router.generateSuggestionsFor("hob");
      expect(hob.faux.state.callCount).toBe(0);
    } finally {
      hob.close();
    }
  });
});
