import { createServer } from "node:http";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { setLocale } from "../../shared/i18n.ts";
import { answerCard } from "../src/actions.ts";
import { applyNetworkProxy } from "../src/network-proxy.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { registerAskTool, registerReportTool } from "../src/worker-tools.ts";
import { makeHob } from "./helpers.ts";
import { createApp } from "../src/http.ts";
import { DEFAULT_NO_PROXY } from "../src/network-proxy.ts";
import { existsSync, readFileSync } from "./stored-files.ts";

const outText = (res: { content: Array<{ type: string; text?: string }> }) => res.content.map((c) => c.text ?? "").join("\n");

const servers: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
  applyNetworkProxy("", DEFAULT_NO_PROXY);
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
});

function listen(handler: Parameters<typeof createServer>[0]): Promise<number> {
  const srv = createServer(handler);
  servers.push(srv);
  return new Promise((resolve) => srv.listen(0, "127.0.0.1", () => resolve((srv.address() as { port: number }).port)));
}

async function signIn(app: ReturnType<typeof createApp>): Promise<string> {
  const res = await app.request("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "test" }),
  });
  return res.headers.get("set-cookie")?.split(";")[0] ?? "";
}

describe("主助手设置工具（show_settings / update_settings / request_secret）", () => {
  it("只给主助手一对一主对话，不给其他助手、群和任务", () => {
    const hob = makeHob();
    try {
      hob.runtime.store.saveAssistant({
        id: "ops",
        name: "运维",
        sprite: "f-02-blue",
        duty: "运维",
        models: { conversation: { ref: "hob-faux/faux-1", thinking: "off" }, work: { ref: "hob-faux/faux-1", thinking: "off" } },
        createdAt: new Date().toISOString(),
      });
      const group = hob.runtime.groups.create({ name: "运维群", purpose: "协作", ownerId: "hob", members: ["hob", "ops"] });

      const primaryNames = buildRouterTools(hob.runtime, "hob").map((t) => t.name);
      expect(primaryNames).toEqual(expect.arrayContaining(["show_settings", "update_settings", "request_secret"]));

      const secondaryNames = buildRouterTools(hob.runtime, "ops").map((t) => t.name);
      expect(secondaryNames).not.toContain("show_settings");
      expect(secondaryNames).not.toContain("update_settings");
      expect(secondaryNames).not.toContain("request_secret");

      const groupNames = buildRouterTools(hob.runtime, "hob", { groupId: group.id }).map((t) => t.name);
      expect(groupNames).not.toContain("show_settings");
      expect(groupNames).not.toContain("update_settings");
      expect(groupNames).not.toContain("request_secret");

      const topicNames = buildRouterTools(hob.runtime, "hob", { topicId: "tp-1" }).map((t) => t.name);
      expect(topicNames).not.toContain("show_settings");

      const workerNames = [registerReportTool(hob.runtime, "j-1"), registerAskTool(hob.runtime, "j-1")].map((t) => t.name);
      expect(workerNames).not.toContain("show_settings");
    } finally {
      hob.close();
    }
  });

  it("show_settings 列出全部设置块、查看单块值且不回显密钥", async () => {
    const hob = makeHob();
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);
      await app.request("/api/providers/deepseek", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ kind: "builtin", key: "sk-secret-value-never-show" }),
      });

      const show = buildRouterTools(hob.runtime, "hob").find((t) => t.name === "show_settings")!;
      const allText = outText(await show.execute("c1", {}));
      expect(allText).toContain("general｜通用设置");
      expect(allText).toContain("models｜模型");
      expect(allText).toContain("providers｜服务商");
      expect(allText).toContain("apps｜应用");
      expect(allText).toContain("about｜关于");
      expect(allText).not.toContain("sk-secret-value-never-show");

      const provText = outText(await show.execute("c2", { area: "providers" }));
      expect(provText).toContain("key:deepseek");
      expect(provText).toContain("已配置");
      expect(provText).not.toContain("sk-secret-value-never-show");
    } finally {
      hob.close();
    }
  });

  it("update_settings 与 HTTP 走同一套校验和生效动作：改时区重排定时、改模型释放会话、改代理立即生效", async () => {
    const hob = makeHob({}, { models: [{ id: "faux-1" }, { id: "faux-2" }] });
    try {
      const tools = buildRouterTools(hob.runtime, "hob");
      const update = tools.find((t) => t.name === "update_settings")!;

      // 1. 改时区后定时重排
      const reloadSpy = vi.spyOn(hob.runtime.routines, "reload");
      const routine = hob.runtime.routines.create({
        assistantId: "hob",
        name: "早报",
        instruction: "发早报",
        schedules: ["0 9 * * *"],
      });
      const beforeNext = hob.runtime.routines.nextRuns(routine.id)[0];
      expect(beforeNext).toBeTruthy();
      const tzRes = await update.execute("c1", { area: "general", changes: { timezone: "America/New_York" } });
      expect(tzRes.isError).toBeUndefined();
      expect(reloadSpy).toHaveBeenCalled();
      expect(hob.runtime.settings.settings.general.timezone).toBe("America/New_York");
      const afterNext = hob.runtime.routines.nextRuns(routine.id)[0];
      expect(afterNext).toBeTruthy();
      expect(afterNext).not.toBe(beforeNext);

      // 2. 改模型后会话重开
      const releaseSpy = vi.spyOn(hob.runtime.router, "releaseSessions");
      hob.faux.setResponses([fauxAssistantMessage("ok")]);
      const modelRes = await update.execute("c2", {
        area: "models",
        changes: {
          roster: [{ ref: "hob-faux/faux-1", note: "" }, { ref: "hob-faux/faux-2", note: "" }],
          conversation: { ref: "hob-faux/faux-2", thinking: "off" },
        },
      });
      expect(outText(modelRes)).toContain("已立即生效");
      expect(modelRes.isError).toBeUndefined();
      expect(releaseSpy).toHaveBeenCalled();
      expect(hob.runtime.settings.settings.models.conversation.ref).toBe("hob-faux/faux-2");

      // 3. 改代理后全局 fetch 走代理
      let proxyHits = 0;
      const targetPort = await listen((_req, res) => res.end("target"));
      const proxyPort = await listen((_req, res) => { proxyHits += 1; res.end("proxy"); });
      const proxyRes = await update.execute("c3", {
        area: "general",
        changes: { proxy: `http://127.0.0.1:${proxyPort}`, noProxy: "" },
      });
      expect(proxyRes.isError).toBeUndefined();
      const fetched = await fetch(`http://127.0.0.1:${targetPort}/ping`);
      expect(await fetched.text()).toBe("proxy");
      expect(proxyHits).toBe(1);

      // 和 HTTP 接口报一样的校验错误
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await signIn(app);
      const badTool = await update.execute("c4", { area: "general", changes: { proxy: "socks5://127.0.0.1:1080" } });
      expect(badTool.isError).toBe(true);
      const badHttp = await app.request("/api/settings", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ revision: hob.runtime.settings.get().revision, patch: { general: { proxy: "socks5://127.0.0.1:1080" } } }),
      });
      expect(badHttp.status).toBe(400);
      expect(outText(badTool)).toContain(((await badHttp.json()) as { error: string }).error);
    } finally {
      hob.close();
    }
  });

  it("request_secret 发卡后结束本轮，提交密钥写进 secrets.json 且不出现在会话/事件/返回中，取消也会通知助手", async () => {
    const hob = makeHob();
    try {
      // 起一个假的模型服务商端（只答 /models），供密钥填完后自动测通
      const providerPort = await listen((req, res) => {
        if (req.url === "/v1/models" && req.headers.authorization === "Bearer sk-real-user-key-999") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "demo-chat" }] }));
          return;
        }
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
      });

      const tools = buildRouterTools(hob.runtime, "hob");
      const update = tools.find((t) => t.name === "update_settings")!;
      const requestSecret = tools.find((t) => t.name === "request_secret")!;

      const addRes = await update.execute("c1", {
        area: "providers",
        changes: {
          id: "demo-proxy",
          kind: "custom",
          name: "演示服务商",
          api: "openai-completions",
          baseUrl: `http://127.0.0.1:${providerPort}/v1`,
          models: [{ id: "demo-chat" }],
        },
      });
      expect(addRes.isError).toBeUndefined();
      expect(outText(addRes)).toContain("request_secret");

      const events: unknown[] = [];
      const stopListen = hob.runtime.bus.subscribe((ev) => events.push(ev));
      const answerSpy = vi.spyOn(hob.runtime.router, "answerEvent").mockResolvedValue();

      const reqRes = await requestSecret.execute("c2", {
        area: "providers",
        field: "key:demo-proxy",
        reason: "需要填入服务商的 API Key 才能调用模型。",
      });
      expect((reqRes as { terminate?: boolean }).terminate).toBe(true);
      const card = hob.runtime.store.cards()[0]!;
      expect(card.secret).toEqual({ area: "providers", field: "key:demo-proxy", label: "服务商「演示服务商」的 API Key" });

      // 提交密钥
      const submit = await answerCard(hob.runtime, card.id, {
        action: { tag: "button", kind: "save" },
        button_text: "保存",
        form_value: { secret: "sk-real-user-key-999" },
      });
      expect(submit.status).toBe(200);
      stopListen();

      // 密钥已落盘 secrets.json
      const secretsRaw = readFileSync(join(hob.home, "system", "secrets.json"), "utf8");
      expect(secretsRaw).toContain("sk-real-user-key-999");

      // cards.json、会话文件、事件、发回助手的消息、工具返回里都搜不到密钥明文
      const cardsRaw = readFileSync(join(hob.home, "assistants", "hob", "cards.json"), "utf8");
      expect(cardsRaw).not.toContain("sk-real-user-key-999");
      const sessionsDir = join(hob.home, "assistants", "hob", "sessions");
      if (existsSync(sessionsDir)) {
        for (const f of readdirSync(sessionsDir)) {
          expect(readFileSync(join(sessionsDir, f), "utf8")).not.toContain("sk-real-user-key-999");
        }
      }
      expect(JSON.stringify(events)).not.toContain("sk-real-user-key-999");
      expect(outText(reqRes)).not.toContain("sk-real-user-key-999");
      expect(answerSpy).toHaveBeenCalledTimes(1);
      const replyText = answerSpy.mock.calls[0]![1];
      expect(replyText).toContain("用户已填写并保存");
      expect(replyText).toContain("连通测试通过");
      expect(replyText).not.toContain("sk-real-user-key-999");

      // 再发一张卡测试取消
      const reqCancel = await requestSecret.execute("c3", {
        area: "image",
        field: "apiKey",
        reason: "用于生图",
      });
      expect((reqCancel as { terminate?: boolean }).terminate).toBe(true);
      const card2 = hob.runtime.store.cards().find((c) => c.id !== card.id)!;
      const cancel = await answerCard(hob.runtime, card2.id, {
        action: { tag: "button", kind: "cancel" },
        button_text: "取消",
      });
      expect(cancel.status).toBe(200);
      expect(answerSpy).toHaveBeenCalledTimes(2);
      expect(answerSpy.mock.calls[1]![1]).toContain("取消");
    } finally {
      hob.close();
    }
  });

  it("update_settings writes centered gray notes for 1/2/many items and broadcasts settings event", async () => {
    const hob = makeHob();
    try {
      const busEvents: string[] = [];
      const stopListen = hob.runtime.bus.subscribe((ev) => {
        if (ev.type === "settings") busEvents.push(ev.type);
      });
      const tools = buildRouterTools(hob.runtime, "hob");
      const update = tools.find((t) => t.name === "update_settings")!;

      // 1 项
      const r1 = await update.execute("n1", { area: "appearance", changes: { theme: "dark" } });
      expect(r1.isError).toBeUndefined();
      expect(busEvents).toHaveLength(1);
      // 2 项
      const r2 = await update.execute("n2", { area: "appearance", changes: { theme: "light", avatarBackground: false } });
      expect(r2.isError).toBeUndefined();
      expect(busEvents).toHaveLength(2);
      // 多项超过 24 字：合并成「等 N 项」
      const r3 = await update.execute("n3", {
        area: "general",
        changes: {
          timezone: "America/New_York",
          proxy: "http://127.0.0.1:8080",
          noProxy: "127.0.0.1,localhost",
          aboutYou: { notes: "喜欢喝咖啡" },
        },
      });
      expect(r3.isError).toBeUndefined();
      expect(busEvents).toHaveLength(3);

      // 英文环境下的灰字
      const r4 = await update.execute("n4", { area: "appearance", changes: { theme: "dark", locale: "en" } });
      expect(r4.isError).toBeUndefined();
      const r5 = await update.execute("n5", {
        area: "general",
        changes: {
          timezone: "UTC",
          noProxy: "localhost",
          aboutYou: { notes: "coffee" },
        },
      });
      expect(r5.isError).toBeUndefined();

      const notes = hob.runtime.router.items("hob").items.filter((item) => item.kind === "note");
      expect(notes.map((n) => n.text)).toEqual([
        "设置已修改 · 主题",
        "设置已修改 · 主题、头像彩色圆底",
        "设置已修改 · 时区、网络代理、不走代理的地址、个人信息",
        "Updated settings · theme, interface language",
        "Updated settings · timezone, proxy bypass rules (3 items)",
      ]);
      expect(notes.every((n) => n.kind === "note" && n.icon === "info")).toBe(true);
      stopListen();
    } finally {
      setLocale("zh-CN");
      hob.close();
    }
  });

  it("旧 settings.json 带 general.showPage 时静默忽略不报错，且工具清单不含 show_page", async () => {
    for (const legacyValue of [false, true]) {
      const hob = makeHob({}, { settings: { general: { showPage: legacyValue } as never } });
      try {
        expect("showPage" in hob.runtime.settings.settings.general).toBe(false);
        const tools = buildRouterTools(hob.runtime, "hob");
        expect(tools.some((tool) => tool.name === "show_page")).toBe(false);
        const show = tools.find((tool) => tool.name === "show_settings")!;
        const res = await show.execute("s1", { area: "general" });
        expect(res.isError).toBeUndefined();
        expect(outText(res)).not.toContain("showPage");
        const update = tools.find((tool) => tool.name === "update_settings")!;
        const rejected = await update.execute("u1", { area: "general", changes: { showPage: legacyValue } });
        expect(rejected.isError).toBe(true);
      } finally {
        hob.close();
      }
    }
  });
});
