import { describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, type Model } from "@earendil-works/pi-ai";
import type { HomeSuggestion } from "../../shared/types.ts";
import { assistantTodos } from "../src/config.ts";
import { HOME_SUGGESTIONS_SYSTEM_PROMPT } from "../src/follow-up.ts";
import { generateHomeSuggestions, homeMaterial, HomeSuggestionsService, parseHomeSuggestions } from "../src/home-suggestions.ts";
import { RouterManager } from "../src/router.ts";
import { writeTodos } from "../src/todos.ts";
import { makeHob, text, waitFor } from "./helpers.ts";
import { existsSync, readFileSync } from "./stored-files.ts";

describe("推荐提问落盘", () => {
  it("生成后写进 system/suggestions.json，重启读回来；用户发消息照样清掉并写回文件", async () => {
    const hob = makeHob({}, { followUpSuggestions: true });
    try {
      hob.faux.setResponses([text("好的，提纲在文件里。"), text('["提纲先给我看", "再短一点"]')]);
      await hob.runtime.router.send("hob", { text: "把周报提纲整理一下" });
      await waitFor(() => (hob.runtime.router.suggestionsFor("hob")?.length ?? 0) > 0);
      const file = join(hob.home, "system/suggestions.json");
      expect(existsSync(file)).toBe(true);
      expect(JSON.parse(readFileSync(file, "utf8")).items).toEqual({ hob: ["提纲先给我看", "再短一点"] });

      // 新的一次启动读的就是这份文件（和 Router 构造函数同一条路）
      const restarted = new RouterManager(hob.runtime);
      expect(restarted.suggestionsFor("hob")).toEqual(["提纲先给我看", "再短一点"]);

      // 用户发了消息：内存里清掉，文件里也不留
      hob.faux.setResponses([text("好"), text("[]")]);
      await hob.runtime.router.send("hob", { text: "继续" });
      expect(hob.runtime.router.suggestionsFor("hob")).toBeUndefined();
      expect(JSON.parse(readFileSync(file, "utf8")).items.hob).toBeUndefined();
    } finally {
      hob.close();
    }
  });
});

describe("首页推荐的材料", () => {
  it("清单和最近对话都没有可说的：不出材料，也不调模型", async () => {
    const hob = makeHob({}, { followUpSuggestions: true });
    try {
      expect(homeMaterial(hob.runtime)).toBeUndefined();
      await hob.runtime.homeSuggestions.refresh();
      expect(hob.faux.state.callCount).toBe(0);
      expect(hob.runtime.homeSuggestions.items()).toEqual([]);
    } finally {
      hob.close();
    }
  });

  it("待办带上属于哪个助手和哪个对话", () => {
    const hob = makeHob({}, { followUpSuggestions: true });
    try {
      writeTodos(assistantTodos(hob.home, "hob"), [{ text: "写周报初稿", status: "todo" }]);
      const material = homeMaterial(hob.runtime)!;
      expect(material.text).toContain("## 手上正在发生的事");
      expect(material.text).toContain("- [hob] 你的单聊：写周报初稿");
      expect(material.assistantIds).toEqual(["hob"]);
    } finally {
      hob.close();
    }
  });
});

describe("首页推荐的生成", () => {
  it("用推荐提问同一个模型和新的首页提示词，只留下材料里出现过的助手、限长、去重、最多四条", async () => {
    const model = { api: "openai-completions", provider: "fake", id: "mini", contextWindow: 1000 } as Model<any>;
    const completeSimple = vi.fn(async (_model: Model<any>, context: { systemPrompt?: string; messages: { role: string; content: string }[] }, options?: Record<string, unknown>) => {
      expect(context.systemPrompt).toBe(HOME_SUGGESTIONS_SYSTEM_PROMPT);
      expect(context.messages.at(-1)?.content).toContain("用户最近说的是：「周报初稿写完没有」");
      expect(options?.reasoning).toBe("off");
      return fauxAssistantMessage([fauxText(JSON.stringify([
        { assistantId: "page", text: "周报初稿先给我看看" },
        { assistantId: "ghost", text: "这个助手不在材料里" },
        { assistantId: "page", text: "周报初稿先给我看看" },
        { assistantId: "page", text: "这是一句明显太长太长的推荐，长到按钮上放不下" },
        { assistantId: "server", text: "备份校验的结果发我" },
      ]))]);
    });
    const material = { text: "## 手上正在发生的事", fingerprint: "fp", assistantIds: ["page", "server"], latestUser: "周报初稿写完没有" };
    await expect(generateHomeSuggestions({ completeSimple }, model, material)).resolves.toEqual([
      { assistantId: "page", text: "周报初稿先给我看看" },
      { assistantId: "server", text: "备份校验的结果发我" },
    ]);
    expect(completeSimple).toHaveBeenCalledOnce();
  });

  it("回复里没有合法数组、或者模型报错：当没有推荐", () => {
    expect(parseHomeSuggestions("没有数组", ["page"])).toEqual([]);
    expect(parseHomeSuggestions('[{"assistantId":"page"}]', ["page"])).toEqual([]);
  });

  it("首页胶囊比对话里的宽：五个英文词的推荐还在，超过 17 个汉字才丢", () => {
    expect(parseHomeSuggestions('[{"assistantId":"page","text":"What soil mix should we use?"}]', ["page"])).toEqual([
      { assistantId: "page", text: "What soil mix should we use?" },
    ]);
    expect(parseHomeSuggestions(`[{"assistantId":"page","text":"${"这是一句特别长长到按钮上放不下的推荐"}"}]`, ["page"])).toEqual([]);
  });
});

describe("首页推荐的后台生成和落盘", () => {
  it("清单变了才重新生成，没变不再调模型；结果落盘、推给前端，重启后还在", async () => {
    const hob = makeHob({}, { followUpSuggestions: true });
    try {
      const todoPath = assistantTodos(hob.home, "hob");
      writeTodos(todoPath, [{ text: "写周报初稿", status: "todo" }]);
      const events: HomeSuggestion[][] = [];
      const off = hob.runtime.bus.subscribe((event) => {
        if (event.type === "home-suggestions") events.push(event.items);
      });
      try {
        hob.faux.setResponses([text(JSON.stringify([
          { assistantId: "hob", text: "周报初稿先给我看看" },
          { assistantId: "ghost", text: "不该留下" },
        ]))]);
        await hob.runtime.homeSuggestions.refresh();
        expect(hob.faux.state.callCount).toBe(1);
        expect(hob.runtime.homeSuggestions.items()).toEqual([{ assistantId: "hob", text: "周报初稿先给我看看" }]);
        expect(events.at(-1)).toEqual([{ assistantId: "hob", text: "周报初稿先给我看看" }]);
        expect(hob.runtime.router.bootstrap().homeSuggestions).toEqual([{ assistantId: "hob", text: "周报初稿先给我看看" }]);

        // 清单没变：不再调模型
        await hob.runtime.homeSuggestions.refresh();
        expect(hob.faux.state.callCount).toBe(1);

        // 手上的事变了：重新生成
        writeTodos(todoPath, [{ text: "写周报初稿", status: "done" }, { text: "核对引用的数据", status: "doing" }]);
        hob.faux.setResponses([text(JSON.stringify([{ assistantId: "hob", text: "核对结果发我" }]))]);
        await hob.runtime.homeSuggestions.refresh();
        expect(hob.faux.state.callCount).toBe(2);
        expect(hob.runtime.homeSuggestions.items()).toEqual([{ assistantId: "hob", text: "核对结果发我" }]);

        // 同一个数据目录里新启动的服务读回来的是同一份
        expect(new HomeSuggestionsService(hob.runtime).items()).toEqual([{ assistantId: "hob", text: "核对结果发我" }]);
      } finally {
        off();
      }
    } finally {
      hob.close();
    }
  });

  it("用户开口跟一个助手说话：首页上给他的推荐马上拿掉，给别人的留着", async () => {
    const hob = makeHob({}, { followUpSuggestions: true });
    try {
      writeTodos(assistantTodos(hob.home, "hob"), [{ text: "写周报初稿", status: "todo" }]);
      hob.faux.setResponses([text(JSON.stringify([{ assistantId: "hob", text: "周报初稿先给我看看" }]))]);
      await hob.runtime.homeSuggestions.refresh();
      expect(hob.runtime.homeSuggestions.items()).toHaveLength(1);
      hob.faux.setResponses([text("好的"), text("[]")]);
      await hob.runtime.router.send("hob", { text: "周报初稿先给我看看" });
      expect(hob.runtime.homeSuggestions.items()).toEqual([]);
      expect(new HomeSuggestionsService(hob.runtime).items()).toEqual([]);
    } finally {
      hob.close();
    }
  });

  it("手上的事都完了、材料空了：清掉推荐，不调模型", async () => {
    const hob = makeHob({}, { followUpSuggestions: true });
    try {
      const todoPath = assistantTodos(hob.home, "hob");
      writeTodos(todoPath, [{ text: "写周报初稿", status: "todo" }]);
      hob.faux.setResponses([text(JSON.stringify([{ assistantId: "hob", text: "周报初稿先给我看看" }]))]);
      await hob.runtime.homeSuggestions.refresh();
      expect(hob.runtime.homeSuggestions.items()).toHaveLength(1);
      // 待办做完、对话也没有：材料空了
      writeTodos(todoPath, []);
      await hob.runtime.homeSuggestions.refresh();
      expect(hob.faux.state.callCount).toBe(1);
      expect(hob.runtime.homeSuggestions.items()).toEqual([]);
    } finally {
      hob.close();
    }
  });

  it("推荐提问模型关掉时不出首页推荐", async () => {
    const hob = makeHob();
    try {
      writeTodos(assistantTodos(hob.home, "hob"), [{ text: "写周报初稿", status: "todo" }]);
      await hob.runtime.homeSuggestions.refresh();
      expect(hob.faux.state.callCount).toBe(0);
      expect(hob.runtime.homeSuggestions.items()).toEqual([]);
    } finally {
      hob.close();
    }
  });
});
