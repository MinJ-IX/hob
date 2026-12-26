import { describe, expect, it, vi } from "vitest";
import { mkdirSync } from "node:fs";
import { SessionLog } from "../src/session-log.ts";
import type { Item, Job } from "../../shared/types.ts";
import { answerApproval, createFromDraft } from "../src/actions.ts";
import { seedModels } from "../src/settings.ts";
import { createRuntime } from "../src/runtime.ts";
import { createApp } from "../src/http.ts";
import { PiHost } from "../src/pi.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { applyDelta, mergeItems } from "../../web/src/merge.ts";
import { call, makeHob, memoryDir, text, waitFor } from "./helpers.ts";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { briefModelError } from "../src/text.ts";
import { setLocale } from "../../shared/i18n.ts";
import { join } from "node:path";
import { fileOf, readFileSync, writeFileSync } from "./stored-files.ts";

/** 模型这一轮收到的系统提示词：pi 把它存成 system 消息的 sections，改了的话再加一条只带 diff 的 system 消息。 */
function systemText(context: {
  messages: ReadonlyArray<{ role: string; content?: unknown; sections?: Record<string, string | null> }>;
}): string {
  const parts: string[] = [];
  for (const message of context.messages) {
    if (message.role !== "system") continue;
    if (message.sections) parts.push(...Object.values(message.sections).filter((part): part is string => !!part));
    else if (typeof message.content === "string") parts.push(message.content);
  }
  return parts.join("\n");
}

describe("Router", () => {
  it("任务结果接着答完时只推一条完成通知，转交目标回合不推", async () => {
    const hob = makeHob();
    try {
      const push = vi.spyOn(hob.runtime.push, "send").mockResolvedValue({ sent: 1, removed: 0 });
      hob.faux.setResponses([text("已完成，报告已经放好。")]);
      await hob.runtime.router.event("hob", "任务已完成", { workDone: true });
      await hob.runtime.router.waitIdle("hob");
      expect(push).toHaveBeenCalledTimes(1);
      expect(push.mock.calls[0]?.[0]).toMatchObject({ title: "Hob", body: "已完成，报告已经放好。", url: "/?a=hob" });

      hob.faux.setResponses([text("转交中的回复")]);
      await hob.runtime.router.event("hob", "目标助手正在处理", { delegationId: "dg-test", workDone: true });
      await hob.runtime.router.waitIdle("hob");
      expect(push).toHaveBeenCalledTimes(1);
    } finally { hob.close(); }
  });

  it("事件那一轮以 NO_REPLY 收尾：不推完成通知，推送里也不会出现 NO_REPLY", async () => {
    const hob = makeHob();
    try {
      const push = vi.spyOn(hob.runtime.push, "send").mockResolvedValue({ sent: 1, removed: 0 });
      hob.faux.setResponses([text("NO_REPLY")]);
      await hob.runtime.router.event("hob", "任务已完成", { workDone: true });
      await hob.runtime.router.waitIdle("hob");
      hob.faux.setResponses([text("没什么要说的。NO_REPLY")]);
      await hob.runtime.router.event("hob", "又一个任务已完成", { workDone: true });
      await hob.runtime.router.waitIdle("hob");
      expect(push).not.toHaveBeenCalled();
    } finally { hob.close(); }
  });

  it("用户发来的话答完、手上没别的活就推一条完成通知", async () => {
    const hob = makeHob();
    try {
      const push = vi.spyOn(hob.runtime.push, "send").mockResolvedValue({ sent: 1, removed: 0 });
      hob.faux.setResponses([text("路线排好了。")]);
      await hob.runtime.router.send("hob", { text: "帮我排一下周末的路线" });
      await hob.runtime.router.waitIdle("hob");
      expect(push).toHaveBeenCalledTimes(1);
      expect(push.mock.calls[0]?.[0]).toMatchObject({ title: "Hob", body: "路线排好了。" });
    } finally { hob.close(); }
  });

  it("后台维护事件（workDone: false）与本轮派活/出提问卡不重复推送，其他运行中任务不拦截直接答复", async () => {
    const hob = makeHob();
    try {
      const push = vi.spyOn(hob.runtime.push, "send").mockResolvedValue({ sent: 1, removed: 0 });
      // 纯后台维护事件（如任务提问/超时提醒）显式传 workDone: false -> 不推送
      hob.faux.setResponses([text("普通回复。")]);
      await hob.runtime.router.event("hob", "后台提醒", { workDone: false });
      await hob.runtime.router.waitIdle("hob");
      expect(push).not.toHaveBeenCalled();

      // 本轮调 start_job 派活 -> 过渡语不推送
      const activeJob: Job = {
        id: "t-notify-busy",
        assistantId: "hob",
        title: "还在查",
        instruction: "查一下",
        status: "running",
        createdAt: new Date().toISOString(),
        stats: { reads: 0, commands: 0, edits: 0 },
        activity: [],
      };
      vi.spyOn(hob.runtime.jobs, "start").mockResolvedValueOnce(activeJob);
      hob.faux.setResponses([
        call("start_job", { title: "查日志", note: "查一下日志" }),
        text("已派去查。"),
      ]);
      await hob.runtime.router.send("hob", { text: "帮我查日志" });
      await hob.runtime.router.waitIdle("hob");
      expect(push).not.toHaveBeenCalled();

      // 会话里已有另一个 running 任务时：后台普通回流不推中间播报，用户主动提问的直接答复照常推送
      hob.runtime.store.saveJob(activeJob);
      hob.faux.setResponses([text("第一批结果先汇报给你。")]);
      await hob.runtime.router.event("hob", "任务结果已送到", { workDone: true });
      await hob.runtime.router.waitIdle("hob");
      expect(push).not.toHaveBeenCalled();

      hob.faux.setResponses([text("这是给你刚才问题的直接回答。")]);
      await hob.runtime.router.send("hob", { text: "顺便问一下配置在哪" });
      await hob.runtime.router.waitIdle("hob");
      expect(push).toHaveBeenCalledTimes(1);
      expect(push).toHaveBeenLastCalledWith(
        expect.objectContaining({ title: "Hob", body: "这是给你刚才问题的直接回答。" }),
        "assistant:hob",
        expect.anything(),
      );

      // 本轮调 ask_user 出审批卡 -> 仅 pushApproval 推一条，finishTurn 不重复推第二条
      hob.faux.setResponses([
        call("ask_user", { title: "要继续吗？", options: [{ label: "继续" }, { label: "停止" }] }),
      ]);
      await hob.runtime.router.send("hob", { text: "帮我决定一下" });
      await hob.runtime.router.waitIdle("hob");
      expect(push).toHaveBeenCalledTimes(2);
      expect(push).toHaveBeenLastCalledWith(
        expect.objectContaining({ title: "要继续吗？", body: "Hob · 等待你的回答" }),
        "assistant:hob",
        expect.anything(),
      );
    } finally { hob.close(); }
  });

  it("现在块只进模型消息，不进用户气泡或事件展示", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      hob.faux.setResponses([text("收到"), text("知道了")]);
      await hob.runtime.router.send("hob", { text: "你好" });
      await hob.runtime.router.waitIdle("hob");
      await hob.runtime.router.event("hob", "任务完成");
      await waitFor(() => readFileSync(fileOf(hob.runtime.store.routerLog("hob")), "utf8").includes("[hob-event] 任务完成"));
      await hob.runtime.router.waitIdle("hob");
      const entries = readFileSync(fileOf(hob.runtime.store.routerLog("hob")), "utf8").trim().split("\n").map((line) => JSON.parse(line));
      const user = entries.find((entry) => entry.type === "message" && entry.message?.role === "user");
      expect(JSON.stringify(user.message.content)).toContain("【现在】");
      expect(JSON.stringify(user.message.content)).toContain("你好");
      expect(entries.find((entry) => entry.customType === "hob.user").data.text).toBe("你好");
      const event = entries.find((entry) => entry.type === "custom_message" && entry.customType === "hob.event");
      expect(event.content).toMatch(/^【现在】[\s\S]*\n\n\[hob-event\] 任务完成$/);
      expect(event.display).toBe(false);
      expect(hob.runtime.router.items("hob").items.filter((item) => item.kind === "user")).toMatchObject([{ text: "你好" }]);
      expect(JSON.stringify(hob.runtime.router.items("hob"))).not.toContain("【现在】");
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0];
      const response = await app.request("/api/assistants/hob/items", { headers: { cookie } });
      expect(response.status).toBe(200);
      const page = await response.json();
      expect(page.items.filter((item: Item) => item.kind === "user")).toMatchObject([{ text: "你好" }]);
      expect(JSON.stringify(page)).not.toContain("【现在】");
    } finally { hob.close(); }
  });
  it("任务结果事件等会话空闲后再按当前轮次投递", async () => {
    const hob = makeHob();
    let release = () => {};
    try {
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const job: Job = {
        id: "t-lazy-result",
        assistantId: "hob",
        title: "查资料",
        instruction: "查资料",
        status: "stuck",
        summary: "第一轮受阻",
        createdAt: new Date().toISOString(),
        stats: { reads: 0, commands: 0, edits: 0 },
        activity: [],
      };
      hob.runtime.store.saveJob(job);
      hob.faux.setResponses([
        async () => { await gate; return text("先处理用户这句"); },
        text("知道了最新结果"),
      ]);
      await hob.runtime.router.send("hob", { text: "先处理用户这句" });
      await waitFor(() => hob.faux.state.callCount > 0);
      await hob.runtime.router.event("hob", "任务「查资料」（t-lazy-result）第一轮受阻", { job: { id: job.id, round: 0, kind: "result" }, workDone: true });
      hob.runtime.store.saveJob({ ...job, status: "running", summary: undefined, rounds: [{ status: "stuck", summary: "第一轮受阻" }] });
      release();
      await hob.runtime.router.waitIdle("hob");
      const entries = (await hob.runtime.router.ensure("hob")).manager!.getEntries();
      const event = entries.find((entry) => entry.type === "custom_message" && entry.customType === "hob.event" && (entry.details as { job?: { id?: string } } | undefined)?.job?.id === job.id);
      expect(event?.content).toContain("第 1 轮的结果已经被第 2 轮取代，第 2 轮现在：进行中");
      expect(event?.content).not.toContain("第一轮受阻");
    } finally {
      release();
      hob.close();
    }
  });

  it("同一任务排队多条结果事件只投递最新的一条", async () => {
    const hob = makeHob();
    let release = () => {};
    try {
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const job: Job = {
        id: "t-coalesced-result",
        assistantId: "hob",
        title: "连续检查",
        instruction: "连续检查",
        status: "done",
        summary: "第一轮结果",
        createdAt: new Date().toISOString(),
        stats: { reads: 0, commands: 0, edits: 0 },
        activity: [],
      };
      hob.runtime.store.saveJob(job);
      hob.faux.setResponses([
        async () => { await gate; return text("先处理用户这句"); },
        text("收到第二轮结果"),
      ]);
      await hob.runtime.router.send("hob", { text: "先处理用户这句" });
      await waitFor(() => hob.faux.state.callCount > 0);
      await hob.runtime.router.event("hob", "第一轮结果", { job: { id: job.id, round: 0, kind: "result" }, workDone: true });
      await waitFor(() => Boolean((hob.runtime.router as never as { routers: Map<string, { pendingEvents?: unknown[] }> }).routers.get("hob")?.pendingEvents?.length));
      hob.runtime.store.saveJob({ ...job, status: "done", summary: "第二轮结果", rounds: [{ status: "done", summary: "第一轮结果" }] });
      await hob.runtime.router.event("hob", "第二轮结果", { job: { id: job.id, round: 1, kind: "result" }, workDone: true });
      release();
      await hob.runtime.router.waitIdle("hob");
      const entries = (await hob.runtime.router.ensure("hob")).manager!.getEntries();
      const events = entries.filter((entry) => entry.type === "custom_message" && entry.customType === "hob.event" && (entry.details as { job?: { id?: string } } | undefined)?.job?.id === job.id);
      expect(events).toHaveLength(1);
      expect(events[0]?.content).toContain("第二轮结果");
      expect(events[0]?.content).not.toContain("第一轮结果");
    } finally {
      release();
      hob.close();
    }
  });

  it("记忆插件写成功不在对话里出提示行：记下了什么只给模型", async () => {
    const hob = makeHob();
    try {
      hob.faux.setResponses([
        call("memory_write", { section: "Preferences", content: "我不看融资新闻", mode: "append" }),
        text("记下了。"),
      ]);
      await hob.runtime.router.send("hob", { text: "记住：我不看融资新闻" });
      await hob.runtime.router.waitIdle("hob");

      const page = hob.runtime.router.items("hob");
      expect(page.items.map((item) => item.kind)).toEqual(["user", "assistant"]);
      expect(page.items[1]).toMatchObject({ kind: "assistant", text: "记下了。" });
      // 写进了本地记忆文件（本地记忆插件目录，测试里指向临时目录）
      expect(readFileSync(join(memoryDir(), "MEMORY.md"), "utf8")).toContain("我不看融资新闻");
    } finally {
      hob.close();
    }
  });

  it("set_rule 写规则并出 note 条目", async () => {
    const hob = makeHob();
    try {
      hob.faux.setResponses([call("set_rule", { text: "发公众号之前先问我" }), text("好。")]);
      await hob.runtime.router.send("hob", { text: "发公众号之前要问我" });
      await hob.runtime.router.waitIdle("hob");

      expect(hob.runtime.store.rules("hob")).toMatchObject([{ text: "发公众号之前先问我" }]);
      const note = hob.runtime.router.items("hob").items.find((item) => item.kind === "note");
      expect(note).toMatchObject({ icon: "rule", text: "已记入Hob的规则 · 发公众号之前先问我" });
    } finally {
      hob.close();
    }
  });

  it("别的助手的审批只出现在它自己的对话里，不转述到主助手；旧数据里的转述卡也不显示", async () => {
    const hob = makeHob();
    try {
      hob.runtime.store.saveAssistant({
        id: "ops",
        name: "运维",
        duty: "线上和机器",
        sprite: "server",
        primary: false,
        pinned: true,
        hidden: false,
        notify: true,
        createdAt: new Date().toISOString(),
      });
      hob.faux.setResponses([call("ask_user", { title: "加一个 Mac 巡检吗？", options: [{ label: "加" }, { label: "先不加" }] })]);
      await hob.runtime.router.send("ops", { text: "我 mac 的呢" });
      await hob.runtime.router.waitIdle("ops");

      const approval = hob.runtime.store.approvals()[0];
      expect(hob.runtime.router.items("ops").items.some((item) => item.kind === "question" && item.approvalId === approval.id)).toBe(true);
      expect(hob.runtime.router.items("hob").items.some((item) => item.kind === "question")).toBe(false);

      // 旧版本写进主助手对话的转述卡
      await hob.runtime.router.addItem("hob", { kind: "question", approvalId: approval.id, relay: true } as never);
      expect(hob.runtime.router.items("hob").items.some((item) => item.kind === "question")).toBe(false);
    } finally {
      hob.close();
    }
  });

  it("ask_user 出审批卡，选 always 选项写自然句规则并替换已有同类规则", async () => {
    const hob = makeHob();
    try {
      hob.runtime.store.saveRules("hob", [
        { id: "r-old", text: "执行前确认：发公众号", changedAt: "2026-01-01T00:00:00.000Z" },
      ]);
      hob.faux.setResponses([
        call("ask_user", {
          title: "发到公众号吗？",
          detail: "发出去就撤不回了",
          options: [{ label: "发" }, { label: "不发" }],
          remember: "发公众号",
        }),
        text("等你定。"),
      ]);
      await hob.runtime.router.send("hob", { text: "帮我发一篇" });
      await hob.runtime.router.waitIdle("hob");

      const approval = hob.runtime.store.approvals()[0];
      expect(approval).toMatchObject({ status: "pending", source: "router", title: "发到公众号吗？" });
      expect(approval.options.map((option) => option.key)).toEqual(["A", "B", "C"]);

      const question = hob.runtime.router.items("hob").items.find((item) => item.kind === "question");
      expect(question).toMatchObject({ kind: "question", approvalId: approval.id });

      hob.faux.setResponses([text("好，以后直接发。")]);
      const result = await answerApproval(hob.runtime, approval.id, { key: "C" });
      expect(result.status).toBe(200);
      await hob.runtime.router.waitIdle("hob");

      expect(hob.runtime.store.rules("hob")).toMatchObject([{ id: "r-old", text: "发公众号，直接做，不用先问我。" }]);
      expect(hob.runtime.store.rules("hob")).toHaveLength(1);
      const items = hob.runtime.router.items("hob").items;
      expect(items.some((item) => item.kind === "note" && item.text === "已记入Hob的规则 · 发公众号，直接做，不用先问我。")).toBe(true);
      expect(hob.runtime.store.approval(approval.id)).toMatchObject({ status: "answered", chosen: "C" });

      // 已有文字和 remember 相同的规则时，选 always 也原地替换不新加
      hob.runtime.store.saveRules("hob", [
        { id: "r-plain", text: "清理构建缓存", changedAt: "2026-01-01T00:00:00.000Z" },
      ]);
      hob.runtime.store.saveApproval({
        id: "q-plain",
        assistantId: "hob",
        title: "清理吗？",
        options: [
          { key: "A", label: "清理" },
          { key: "B", label: "以后「清理构建缓存」直接执行", always: true },
        ],
        ruleText: "清理构建缓存",
        status: "pending",
        source: "router",
        createdAt: new Date().toISOString(),
      });
      hob.faux.setResponses([text("已清理。")]);
      expect((await answerApproval(hob.runtime, "q-plain", { key: "B" })).status).toBe(200);
      await hob.runtime.router.waitIdle("hob");
      expect(hob.runtime.store.rules("hob")).toMatchObject([{ id: "r-plain", text: "清理构建缓存，直接做，不用先问我。" }]);
      expect(hob.runtime.store.rules("hob")).toHaveLength(1);

      // 已有新写法「X之前，先问我。」和「X，直接做，不用先问我。」时也会原地替换不重复加
      hob.runtime.store.saveRules("hob", [
        { id: "r-new-ask", text: "重启服务之前，先问我。", changedAt: "2026-01-01T00:00:00.000Z" },
      ]);
      hob.runtime.store.saveApproval({
        id: "q-new-ask",
        assistantId: "hob",
        title: "重启吗？",
        options: [{ key: "A", label: "重启" }, { key: "B", label: "以后「重启服务」直接执行", always: true }],
        ruleText: "重启服务",
        status: "pending",
        source: "router",
        createdAt: new Date().toISOString(),
      });
      hob.faux.setResponses([text("已重启。")]);
      expect((await answerApproval(hob.runtime, "q-new-ask", { key: "B" })).status).toBe(200);
      await hob.runtime.router.waitIdle("hob");
      expect(hob.runtime.store.rules("hob")).toMatchObject([{ id: "r-new-ask", text: "重启服务，直接做，不用先问我。" }]);
      expect(hob.runtime.store.rules("hob")).toHaveLength(1);

      // 已有同一条新写法「X，直接做，不用先问我。」时不重复加
      hob.runtime.store.saveApproval({
        id: "q-new-allow-dup",
        assistantId: "hob",
        title: "再次重启吗？",
        options: [{ key: "A", label: "重启" }, { key: "B", label: "以后「重启服务」直接执行", always: true }],
        ruleText: "重启服务",
        status: "pending",
        source: "router",
        createdAt: new Date().toISOString(),
      });
      hob.faux.setResponses([text("好。")]);
      expect((await answerApproval(hob.runtime, "q-new-allow-dup", { key: "B" })).status).toBe(200);
      await hob.runtime.router.waitIdle("hob");
      expect(hob.runtime.store.rules("hob")).toMatchObject([{ id: "r-new-ask", text: "重启服务，直接做，不用先问我。" }]);
      expect(hob.runtime.store.rules("hob")).toHaveLength(1);

      // 英文环境下写入英文自然句并能替换英文「Ask me before X.」
      setLocale("en");
      try {
        hob.runtime.store.saveRules("hob", [
          { id: "r-en", text: "Ask me before deleting temp files.", changedAt: "2026-01-01T00:00:00.000Z" },
        ]);
        hob.runtime.store.saveApproval({
          id: "q-en",
          assistantId: "hob",
          title: "Delete temp files?",
          options: [{ key: "A", label: "Delete" }, { key: "B", label: "Always allow", always: true }],
          ruleText: "deleting temp files",
          status: "pending",
          source: "router",
          createdAt: new Date().toISOString(),
        });
        hob.faux.setResponses([text("Done.")]);
        expect((await answerApproval(hob.runtime, "q-en", { key: "B" })).status).toBe(200);
        await hob.runtime.router.waitIdle("hob");
        expect(hob.runtime.store.rules("hob")).toMatchObject([
          { id: "r-en", text: "Go ahead with deleting temp files without asking me first." },
        ]);
        expect(hob.runtime.store.rules("hob")).toHaveLength(1);
      } finally {
        setLocale("zh-CN");
      }

      // 再答一次 409
      const again = await answerApproval(hob.runtime, approval.id, { key: "A" });
      expect(again.status).toBe(409);
    } finally {
      hob.close();
    }
  });

  it("对话回复结束本助手的 Router 提问，不影响任务提问，即使没有模型", async () => {
    const hob = makeHob();
    try {
      hob.faux.setResponses([call("ask_user", { title: "发吗", options: [{ label: "发" }, { label: "不发" }] })]);
      await hob.runtime.router.send("hob", { text: "帮我发" });
      await hob.runtime.router.waitIdle("hob");
      const approval = hob.runtime.store.approvals()[0];
      const jobApproval = { ...approval, id: "job-question", source: "job" as const, jobId: "job-1" };
      hob.runtime.store.saveApproval(jobApproval);
      const emitted: string[] = [];
      hob.runtime.bus.subscribe((entry) => { if (entry.type === "approval") emitted.push(entry.approval.id); });
      vi.spyOn(hob.runtime.router as unknown as { modelGap: () => Promise<string | undefined> }, "modelGap").mockResolvedValue("没有模型");
      await hob.runtime.router.send("hob", { text: "先别发" });
      expect(hob.runtime.store.approval(approval.id)?.status).toBe("expired");
      expect(hob.runtime.store.approval(jobApproval.id)?.status).toBe("pending");
      expect(emitted).toEqual([approval.id]);
    } finally { hob.close(); }
  });

  it("自己写的一段话作为答案：事件里写清是用户写的，照样进 Router 上下文", async () => {
    const hob = makeHob();
    try {
      hob.faux.setResponses([
        call("ask_user", { title: "发到公众号吗？", options: [{ label: "发" }, { label: "不发" }] }),
        text("等你定。"),
      ]);
      await hob.runtime.router.send("hob", { text: "帮我发一篇" });
      await hob.runtime.router.waitIdle("hob");
      const approval = hob.runtime.store.approvals()[0];

      hob.faux.setResponses([text("明白，等你写完再发。")]);
      expect((await answerApproval(hob.runtime, approval.id, { text: "先别发，等我写完摘要" })).status).toBe(200);
      await hob.runtime.router.waitIdle("hob");

      expect(hob.runtime.store.approval(approval.id)).toMatchObject({
        status: "answered",
        answerText: "先别发，等我写完摘要",
      });
      const session = readFileSync(join(hob.home, "assistants", "hob", "router.jsonl"), "utf8");
      expect(session).toContain("[hob-event] 用户没有选给出的选项，而是回复：先别发，等我写完摘要");
    } finally {
      hob.close();
    }
  });

  it("选了 always 选项之后模型又记了一遍同一条规则，「已记入…的规则」只出一行", async () => {
    const hob = makeHob();
    try {
      hob.faux.setResponses([
        call("ask_user", {
          title: "升级完要重启吗？",
          options: [{ label: "只重启 hapi-hub" }, { label: "暂不重启" }],
          remember: "升级 hapi 后重启 hapi-hub / hapi-runner",
        }),
      ]);
      await hob.runtime.router.send("hob", { text: "刚升级了 hapi" });
      await hob.runtime.router.waitIdle("hob");
      const approval = hob.runtime.store.approvals()[0];
      expect(approval).toMatchObject({ status: "pending" });

      // 答 always 时规则已经写好了；Router 收到答案事件后按模型的实际做法又调了一次 set_rule
      hob.faux.setResponses([
        call("set_rule", { text: "升级 hapi 后重启 hapi-hub / hapi-runner，直接做，不用先问我。" }),
        text("好，以后两个都重启。"),
      ]);
      expect((await answerApproval(hob.runtime, approval.id, { key: "C" })).status).toBe(200);
      await hob.runtime.router.waitIdle("hob");

      const notes = hob.runtime
        .router.items("hob")
        .items.filter((item) => item.kind === "note" && item.text === "已记入Hob的规则 · 升级 hapi 后重启 hapi-hub / hapi-runner，直接做，不用先问我。");
      expect(notes).toHaveLength(1);
      expect(hob.runtime.store.rules("hob")).toMatchObject([
        { text: "升级 hapi 后重启 hapi-hub / hapi-runner，直接做，不用先问我。" },
      ]);
    } finally {
      hob.close();
    }
  });

  it("create_assistant 直接建好助手，草稿卡是已创建的样子", async () => {
    const hob = makeHob();
    try {
      hob.faux.setResponses([
        call("create_assistant", {
          name: "写作",
          duty: "周报和文章",
          dutyLong: "每周写周报，写公众号文章。",
          sprite: "page",
          routines: [{ name: "周报", instruction: "写本周周报", schedule: "0 17 * * 5" }],
          askFirst: ["发公众号", "删除数据前先确认。"],
        }),
        text("建好了。"),
      ]);
      await hob.runtime.router.send("hob", { text: "以后写作的事单独开个助手" });
      await hob.runtime.router.waitIdle("hob");

      const draft = hob.runtime.store.drafts()[0];
      expect(draft).toMatchObject({
        status: "created",
        name: "写作",
        duty: "周报和文章",
        sprite: "page",
        routinesText: "周报 · 每周五 17:00",
      });
      expect(draft).not.toHaveProperty("carry");
      expect(hob.runtime.store.assistant(draft.createdAssistantId!)?.splitFrom).not.toHaveProperty("conversations");
      expect(hob.runtime.store.assistant(draft.createdAssistantId!)).toMatchObject({ name: "写作", dutyLong: "每周写周报，写公众号文章。" });
      expect(hob.runtime.store.rules(draft.createdAssistantId!).map((r) => r.text)).toEqual([
        "发公众号之前，先问我。",
        "删除数据前先确认。",
      ]);
      expect(hob.runtime.router.items("hob").items.some((item) => item.kind === "draft" && item.draftId === draft.id)).toBe(true);
      // 不结束这一轮：建好之后模型还能接着说话
      expect(hob.runtime.router.items("hob").items.some((item) => item.kind === "assistant" && item.text === "建好了。")).toBe(true);
    } finally {
      hob.close();
    }
  });

  it("不刷新时的实时事件和刷新后的条目完全一致（连发三条）", async () => {
    const hob = makeHob();
    try {
      // 前端那套合并逻辑：item 按 id 合并、delta 追加
      let live: Item[] = [];
      hob.runtime.bus.subscribe((event) => {
        if (event.assistantId !== "hob") return;
        if (event.type === "item") live = mergeItems(live, event.item);
        else if (event.type === "delta") live = applyDelta(live, event.itemId, event.text);
      });

      const slow = async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return text("记住了");
      };
      hob.faux.setResponses([slow]);
      await hob.runtime.router.send("hob", { text: "记住：以后说短句" });
      await new Promise((resolve) => setTimeout(resolve, 10));

      // 第二条在上一轮还没出结果时发出去（走 steer），事件顺序会和会话文件顺序不一致
      hob.faux.appendResponses([call("memory_log", { content: "说话用短句" }), text("记好了。")]);
      await hob.runtime.router.send("hob", { text: "以后说话用短句" });
      hob.faux.appendResponses([text("加好了。")]);
      await hob.runtime.router.send("hob", { text: "再说一遍" });
      await hob.runtime.router.waitIdle("hob", 20_000);
      await new Promise((resolve) => setTimeout(resolve, 50));

      const refreshed = hob.runtime.router.items("hob").items;
      expect(live.map((item) => `${item.kind}:${item.id}:${item.at}`)).toEqual(
        refreshed.map((item) => `${item.kind}:${item.id}:${item.at}`),
      );
      expect(live.map((item) => (item.kind === "assistant" ? item.text : ""))).toEqual(
        refreshed.map((item) => (item.kind === "assistant" ? item.text : "")),
      );
    } finally {
      hob.close();
    }
  });

  it("分组：事件触发的回复标 lead，流式占位就带着，和刷新后一致；任务图片先开组时回复接着图片", async () => {
    const hob = makeHob();
    try {
      let live: Item[] = [];
      const placeholders: Item[] = [];
      hob.runtime.bus.subscribe((event) => {
        if (event.assistantId !== "hob") return;
        if (event.type === "item") {
          if (event.item.kind === "assistant" && event.item.streaming) placeholders.push(event.item);
          live = mergeItems(live, event.item);
        } else if (event.type === "delta") live = applyDelta(live, event.itemId, event.text);
      });

      hob.faux.setResponses([text("交给后台了。")]);
      await hob.runtime.router.send("hob", { text: "查一下磁盘" });
      await hob.runtime.router.waitIdle("hob");
      hob.faux.appendResponses([text("查完了：磁盘用了 40%。")]);
      await hob.runtime.router.event("hob", "任务「查磁盘」已完成");
      await hob.runtime.router.waitIdle("hob");
      await hob.runtime.router.addItem("hob", { kind: "file", path: "/tmp/cat.png", name: "cat.png", lead: true });
      hob.faux.appendResponses([text("画好了，就是上面这张。")]);
      await hob.runtime.router.event("hob", "任务「画猫」已完成", { cont: true });
      await hob.runtime.router.waitIdle("hob");
      await new Promise((resolve) => setTimeout(resolve, 50));

      const lead = (item: Item) => `${item.kind}:${item.lead ?? false}`;
      const refreshed = hob.runtime.router.items("hob").items;
      expect(refreshed.map(lead)).toEqual(["user:false", "assistant:false", "assistant:true", "file:true", "assistant:false"]);
      expect(live.map(lead)).toEqual(refreshed.map(lead));
      // 事件那一轮也边写边推：流式占位就带着 lead，和刷新后一致
      expect(placeholders.map((item) => item.lead ?? false)).toEqual([false, true, false]);
    } finally {
      hob.close();
    }
  });

  it("模型连续两次不出字：重试一次后叫停并明说", async () => {
    // 真的等 6 分钟不行，把 Router 的看门狗调短
    const hob = makeHob();
    hob.runtime.router.stallOverrideMs = 60;
    try {
      hob.faux.setResponses([() => new Promise<never>(() => undefined), () => new Promise<never>(() => undefined)]);
      await hob.runtime.router.send("hob", { text: "在吗" });
      await waitFor(() =>
        hob.runtime.router.items("hob").items.some((item) => item.kind === "note" && item.icon === "info"),
      );
      const note = hob.runtime.router
        .items("hob")
        .items.find((item) => item.kind === "note" && item.icon === "info");
      expect(note).toMatchObject({ kind: "note", text: "Hob 无响应，已停止，可重新发送" });
      // 只写这一行，不要再多一条“发生错误”
      expect(hob.runtime.router.items("hob").items.filter((item) => item.kind === "note")).toHaveLength(1);
    } finally {
      hob.close();
    }
  });

  it("模型第一次不出字时自动重试并回复", async () => {
    const hob = makeHob();
    hob.runtime.router.stallOverrideMs = 100;
    try {
      const labels: string[] = [];
      hob.runtime.bus.subscribe(event => { if (event.type === "router-activity" && event.activity) labels.push(event.activity.label); });
      hob.faux.setResponses([() => new Promise<never>(() => undefined), text("继续完成。")]);
      await hob.runtime.router.send("hob", { text: "在吗" });
      await waitFor(() => hob.runtime.router.items("hob").items.some(item => item.kind === "assistant" && item.text === "继续完成。"));
      expect(labels).toContain("模型没有响应，正在重试");
      expect(hob.faux.state.callCount).toBe(2);
      expect(hob.runtime.router.items("hob").items.some(item => item.kind === "note" && item.text.includes("无响应，已停止"))).toBe(false);
    } finally { hob.close(); }
  });

  it("叫停后请求还挂着停不下来：丢掉这份会话，下一条消息照样有回复", async () => {
    const hob = makeHob();
    hob.runtime.router.stallOverrideMs = 60;
    hob.runtime.router.stallReleaseMs = 50;
    try {
      hob.faux.setResponses([text("在。")]);
      await hob.runtime.router.send("hob", { text: "早" });
      await hob.runtime.router.waitIdle("hob");
      // 中断收不了尾：abort 一直不返回，模型那次请求也一直挂着
      const session = (hob.runtime.router as unknown as { routers: Map<string, { session?: { abort: () => Promise<void> } }> }).routers.get("hob")!.session!;
      vi.spyOn(session, "abort").mockImplementation(() => new Promise<void>(() => undefined));
      hob.faux.setResponses([() => new Promise<never>(() => undefined), () => new Promise<never>(() => undefined)]);
      void hob.runtime.router.send("hob", { text: "在吗" });
      await waitFor(() => hob.runtime.router.items("hob").items.some((item) => item.kind === "note" && item.icon === "info"));
      await waitFor(() => !hob.runtime.router.isBusy("hob"));
      hob.faux.setResponses([text("在，刚才卡住了。")]);
      void hob.runtime.router.send("hob", { text: "人呢" });
      await waitFor(() => hob.runtime.router.items("hob").items.some((item) => item.kind === "assistant" && item.text === "在，刚才卡住了。"));
    } finally {
      hob.close();
    }
  });

  it("点停止时请求挂死停不下来：丢掉这份会话，下一条消息照样有回复", async () => {
    const hob = makeHob();
    hob.runtime.router.stallReleaseMs = 50;
    try {
      hob.faux.setResponses([text("在。")]);
      await hob.runtime.router.send("hob", { text: "早" });
      await hob.runtime.router.waitIdle("hob");
      const session = (hob.runtime.router as unknown as { routers: Map<string, { session?: { abort: () => Promise<void> } }> }).routers.get("hob")!.session!;
      vi.spyOn(session, "abort").mockImplementation(() => new Promise<void>(() => undefined));
      hob.faux.setResponses([() => new Promise<never>(() => undefined)]);
      void hob.runtime.router.send("hob", { text: "在吗" });
      await waitFor(() => hob.runtime.router.isBusy("hob"));
      await hob.runtime.router.stop("hob");
      expect(hob.runtime.router.isBusy("hob")).toBe(false);
      hob.faux.setResponses([text("在。")]);
      void hob.runtime.router.send("hob", { text: "人呢" });
      await waitFor(() => hob.runtime.router.items("hob").items.filter((item) => item.kind === "assistant" && item.text === "在。").length === 2);
    } finally {
      hob.close();
    }
  });

  it("新建助手：先写“由 Hob 创建”，再来一条它自己的开场白", async () => {
    const hob = makeHob();
    try {
      hob.faux.setResponses([
        call("create_assistant", {
          name: "写作",
          duty: "周报和文章",
          dutyLong: "每周写周报。",
          sprite: "page",
          routines: [{ name: "周报", instruction: "写周报", schedule: "0 17 * * 5" }],

        }),
        text("建好了。"),
      ]);
      await hob.runtime.router.send("hob", { text: "写作的事单独开个助手" });
      await hob.runtime.router.waitIdle("hob");

      const id = hob.runtime.store.drafts()[0]!.createdAssistantId!;
      const items = hob.runtime.router.items(id).items;
      expect(items.map((item) => item.kind)).toEqual(["note", "assistant"]);
      expect(items[0]).toMatchObject({ kind: "note", icon: "split" });
      expect(items[0].kind === "note" ? items[0].text : "").toContain("由 Hob 创建");
      expect(items[1]).toMatchObject({
        kind: "assistant",
        text: "我是写作，负责周报和文章。\n定时任务：周报 · 每周五 17:00",
      });
      // 开场白与来源说明已立即落盘，释放内存会话后仍可读回
      hob.runtime.router.forget(id);
      expect(hob.runtime.router.items(id).items).toEqual(items);
    } finally {
      hob.close();
    }
  });

  it("未配置模型时创建助手仍落盘开场白，配好模型后从原记录接着聊", async () => {
    const hob = makeHob({}, { memory: "off", settings: { models: seedModels() } });
    try {
      const draft = {
        id: "d-nomodel",
        assistantId: "hob",
        status: "pending" as const,
        name: "周报助手",
        sprite: "page" as const,
        duty: "周报",
        dutyLong: "每周整理周报",
        routines: [],
        routinesText: "",
        askFirst: [],
        createdAt: new Date().toISOString(),
      };
      hob.runtime.store.saveDraft(draft);
      const res = await createFromDraft(hob.runtime, draft.id);
      expect(res.status).toBe(200);
      const id = (res.body as { assistant: { id: string } }).assistant.id;
      hob.runtime.router.forget(id);
      const opening = hob.runtime.router.items(id).items;
      expect(opening).toEqual([
        expect.objectContaining({ kind: "note", icon: "split", text: expect.stringContaining("由 Hob 创建") }),
        expect.objectContaining({ kind: "assistant", text: "我是周报助手，负责周报。" }),
      ]);
      expect(hob.faux.state.callCount).toBe(0);

      // 配好模型后直接发消息，接着原有开场白继续对话
      hob.runtime.settings.patch(hob.runtime.settings.get().revision, { models: seedModels({ conversation: "hob-faux/faux-1" }) });
      hob.faux.setResponses([text("收到，马上写周报")]);
      await hob.runtime.router.send(id, { text: "帮我写本周周报" });
      await hob.runtime.router.waitIdle(id);
      hob.runtime.router.forget(id);
      expect(hob.runtime.router.items(id).items).toEqual([
        ...opening,
        expect.objectContaining({ kind: "user", text: "帮我写本周周报" }),
        expect.objectContaining({ kind: "assistant", text: "收到，马上写周报" }),
      ]);
    } finally {
      hob.close();
    }
  });

  it("卡片类工具返回“本轮到此结束”，草稿 duty 裁到 8 个字", async () => {
    const hob = makeHob();
    try {
      const tools = buildRouterTools(hob.runtime, "hob");
      const run = async (name: string, args: Record<string, unknown>, terminates = true): Promise<string> => {
        const tool = tools.find((item) => item.name === name)!;
        const result = (await tool.execute("tool-call", args)) as {
          content: { type: string; text: string }[];
          terminate?: boolean;
        };
        // ask_user 等卡片工具带 terminate；start_job 不结束本轮
        expect(result.terminate).toBe(terminates ? true : undefined);
        return result.content[0].text;
      };
      hob.faux.setResponses([call("report", { outcome: "done", result: "好了" }), text("好")]);
      hob.faux.appendResponses([text("好")]);

      expect(await run("start_job", { title: "查磁盘", note: "看看磁盘" }, false)).toMatch(/^任务「查磁盘」.*已开始，预计 10 分钟（默认）。$/);
      expect(await run("ask_user", { title: "发吗", options: [{ label: "发" }, { label: "别发" }] })).toContain(
        "问题卡已显示给用户。",
      );
      await hob.runtime.jobs.waitIdle();
    } finally {
      hob.close();
    }
  });

  it("新建助手的 duty 裁到 8 个字，头像只认内置的，建好不结束本轮", async () => {
    const hob = makeHob();
    try {
      const tool = buildRouterTools(hob.runtime, "hob").find((item) => item.name === "create_assistant")!;
      const created = (await tool.execute("tool-call", {
        name: "动态",
        duty: "盯着模型发布和 agent 产品的最新动态",
        dutyLong: "盯模型发布、agent 产品和开源项目，每天挑 6 条。",
        sprite: "bird",
      })) as { terminate?: boolean };
      // 不结束这一轮：建好以后还能接着说话
      expect(created.terminate).toBeUndefined();
      expect(hob.runtime.store.drafts()[0]?.duty).toBe("盯着模型发布和");
      // 模型给的头像只认内置的，不能指到生成的头像文件上
      await tool.execute("tool-call", { name: "旁门", duty: "试试", dutyLong: "试试。", sprite: "img:img-abc123.png" });
      expect(hob.runtime.store.drafts().find((draft) => draft.name === "旁门")?.sprite).toBe("page");
    } finally {
      hob.close();
    }
  });

  it("卡片工具之后结构上结束本轮：模型准备的那句话不会被请求", async () => {
    const hob = makeHob();
    try {
      hob.faux.setResponses([
        call("ask_user", { title: "发吗", options: [{ label: "发" }, { label: "别发" }] }),
        text("问题卡在上面，点一下就好。"),
      ]);
      await hob.runtime.router.send("hob", { text: "帮我发一篇" });
      await hob.runtime.router.waitIdle("hob");
      await new Promise((resolve) => setTimeout(resolve, 50));

      // 只请求了一次：卡片之后没有再问模型
      expect(hob.faux.state.callCount).toBe(1);
      expect(hob.faux.getPendingResponseCount()).toBe(1);
      const items = hob.runtime.router.items("hob").items;
      expect(items.map((item) => item.kind)).toEqual(["user", "question"]);
    } finally {
      hob.close();
    }
  });

  it("改了规则/补充说明，下一轮的系统提示词里就有", async () => {
    const hob = makeHob();
    try {
      const seen: string[] = [];
      hob.faux.setResponses([
        call("set_rule", { text: "执行前确认：发公众号" }),
        text("记下了。"),
        (context) => {
          seen.push(systemText(context));
          return text("好的。");
        },
        text("好的。"),
      ]);
      await hob.runtime.router.send("hob", { text: "发公众号之前要问我" });
      await hob.runtime.router.waitIdle("hob");
      await hob.runtime.router.send("hob", { text: "在吗" });
      await hob.runtime.router.waitIdle("hob");

      expect(seen).toHaveLength(1);
      expect(seen[0]).not.toContain("## 补充说明");
      expect(seen[0]).not.toContain("标题不超过 20 字");
      expect(seen[0]).toContain("执行前确认：发公众号");
    } finally {
      hob.close();
    }
  });

  it("新建助手之后，下一轮的系统提示词里就有它", async () => {
    const hob = makeHob();
    try {
      hob.faux.setResponses([
        call("create_assistant", {
          name: "写作",
          duty: "周报和文章",
          dutyLong: "每周写周报。",
          sprite: "page",
          routines: [],
        }),
        text("建好了。"),
      ]);
      await hob.runtime.router.send("hob", { text: "写作的事单独开个助手" });
      await hob.runtime.router.waitIdle("hob");
      expect(hob.runtime.store.drafts()[0]).toMatchObject({ status: "created" });

      const seen: string[] = [];
      hob.faux.setResponses([
        (context) => {
          seen.push(systemText(context));
          return text("好。");
        },
        text("好。"),
      ]);
      await hob.runtime.router.send("hob", { text: "写作在吗" });
      await hob.runtime.router.waitIdle("hob");

      expect(seen).toHaveLength(1);
      expect(seen[0]).toContain("## 助手");
      expect(seen[0]).toContain("写作");
    } finally {
      hob.close();
    }
  });

  it("事件消息不出用户气泡", async () => {
    const hob = makeHob();
    try {
      hob.faux.setResponses([text("磁盘用了 40%。")]);
      await hob.runtime.router.event("hob", "任务「查磁盘」完成：用了 40%");
      await hob.runtime.router.waitIdle("hob");

      const items = hob.runtime.router.items("hob").items;
      expect(items.map((item) => item.kind)).toEqual(["assistant"]);
      expect(items[0]).toMatchObject({ text: "磁盘用了 40%。" });
    } finally {
      hob.close();
    }
  });

  it("重启后条目推导一致", async () => {
    const hob = makeHob();
    try {
      hob.faux.setResponses([call("memory_write", { section: "Preferences", content: "标题不超过 20 字", mode: "append" }), text("好。")]);
      await hob.runtime.router.send("hob", { text: "记住：标题不超过 20 字" });
      await hob.runtime.router.waitIdle("hob");
      const before = hob.runtime.router.items("hob").items;

      hob.runtime.router.disposeAll();
      const config = hob.runtime.config;
      const pi = new PiHost({ engineDir: join(hob.home, "system", "engine"), modelsPath: null, nativeProviders: [hob.faux.provider] });
      const restarted = createRuntime({ home: hob.home, config, pi });
      try {
        const after = restarted.router.items("hob").items;
        expect(after).toEqual(before);
        expect(after.map((item) => item.id)).toEqual(before.map((item) => item.id));
        expect(join(hob.home, "assistants", "hob", "router.jsonl")).toContain("router.jsonl");
      } finally {
        restarted.router.disposeAll();
      }
    } finally {
      hob.close();
    }
  });

  it("从没标过已读的助手，新回复也算未读", async () => {
    const hob = makeHob();
    try {
      expect(hob.runtime.router.unread("hob")).toBe(0);
      hob.faux.setResponses([text("做完了。")]);
      await hob.runtime.router.event("hob", "任务「查资料」已完成：结果在这里");
      await hob.runtime.router.waitIdle("hob");
      expect(hob.runtime.router.unread("hob")).toBe(1);
    } finally {
      hob.close();
    }
  });

  it("未读数是最后 read 之后的助手条目数", async () => {
    const hob = makeHob();
    try {
      hob.runtime.router.read("hob");
      hob.faux.setResponses([text("第一句。")]);
      await hob.runtime.router.send("hob", { text: "在吗" });
      await hob.runtime.router.waitIdle("hob");
      expect(hob.runtime.router.unread("hob")).toBe(1);
      hob.runtime.router.read("hob");
      expect(hob.runtime.router.unread("hob")).toBe(0);
    } finally {
      hob.close();
    }
  });

  it("手动停止后这一轮报错不算回复失败（Claude 订阅桥把停止报成 error）", async () => {
    const hob = makeHob();
    try {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      hob.faux.setResponses([async () => { await gate; return fauxAssistantMessage([], { stopReason: "error", errorMessage: "This operation was aborted" }); }]);
      const turn = hob.runtime.router.event("hob", "任务「查资料」已停止。\n你叫停了");
      await waitFor(() => hob.runtime.router.bootstrap().assistants[0].activity?.state === "thinking");
      // 假模型收到停止会自己报 aborted；这里让停止不传到模型，模拟订阅桥停下后回一条 error
      (hob.runtime.router as never as { routers: Map<string, { session: { abort: () => Promise<void> } }> }).routers.get("hob")!.session.abort = async () => {};
      await hob.runtime.router.stop("hob");
      release();
      await turn;
      await hob.runtime.router.waitIdle("hob");
      expect(hob.runtime.router.items("hob").items.filter((item) => item.kind === "note")).toEqual([]);
    } finally {
      hob.close();
    }
  });

  it("模型出错（限流等）不再悄无声息：对话里补一行未能回复", async () => {
    const hob = makeHob();
    try {
      const push = vi.spyOn(hob.runtime.push, "send").mockResolvedValue({ sent: 1, removed: 0 });
      const session = (await hob.runtime.router.ensure("hob")).session!;
      session.setAutoRetryEnabled(false);
      hob.faux.setResponses([
        fauxAssistantMessage([], {
          stopReason: "error",
          errorMessage: 'my-proxy API error (400): {"message":"request exceeds client API key limits","type":"rate_limit_error"}',
        }),
      ]);
      await hob.runtime.router.event("hob", "任务「查资料」已完成：结果在这里");
      await hob.runtime.router.waitIdle("hob");
      const notes = hob.runtime.router.items("hob").items.filter((item) => item.kind === "note");
      expect(notes.at(-1)).toMatchObject({ kind: "note", text: expect.stringMatching(/^未能回复：faux-1 调用失败（模型服务返回 400：request exceeds client API key limits）。可重新发送。$/) });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(push).toHaveBeenCalledWith(expect.objectContaining({ title: "Hob", body: expect.stringContaining("执行失败") }), "assistant:hob", expect.anything());
    } finally {
      hob.close();
    }
  });

  it("单聊模型错误只显示失败说明，清除流式错误气泡", async () => {
    const hob = makeHob();
    try {
      hob.faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage([fauxText("API Error: ECONNRESET")], { stopReason: "error", errorMessage: "ECONNRESET" })));
      const events: Item[] = [];
      const off = hob.runtime.bus.subscribe((event) => { if (event.type === "item" && event.assistantId === "hob") events.push(event.item); });
      await hob.runtime.router.event("hob", "任务结束");
      await hob.runtime.router.waitIdle("hob");
      off();
      const items = hob.runtime.router.items("hob").items;
      expect(items.some((item) => item.kind === "note" && item.text.includes("未能回复"))).toBe(true);
      expect(items.some((item) => item.kind === "assistant" && item.text.includes("ECONNRESET"))).toBe(false);
      expect(mergeItems([], events).some((item) => item.kind === "assistant" && item.text.includes("ECONNRESET"))).toBe(false);
    } finally { hob.close(); }
  });

  it("断流前已经写出来的正文照常留着，下面补一行未能回复", async () => {
    const hob = makeHob();
    try {
      hob.faux.setResponses([fauxAssistantMessage([fauxText("我先查一下订阅列表")], { stopReason: "aborted", errorMessage: "stream ended before a terminal response event" })]);
      await hob.runtime.router.event("hob", "任务结束");
      await hob.runtime.router.waitIdle("hob");
      const items = hob.runtime.router.items("hob").items;
      expect(items.some((item) => item.kind === "assistant" && item.text === "我先查一下订阅列表")).toBe(true);
      expect(items.some((item) => item.kind === "note" && item.text.includes("未能回复"))).toBe(true);
    } finally { hob.close(); }
  });

  it("briefModelError 压成一句", () => {
    expect(briefModelError(undefined)).toBe("模型服务出错");
    expect(briefModelError("socket hang up")).toBe("socket hang up");
    expect(briefModelError('my-proxy API error (429): {"message":"request exceeds client API key limits","type":"rate_limit_error"}')).toBe(
      "模型服务返回 429：request exceeds client API key limits",
    );
  });

  it("openSession 只读一遍既有会话，且在 memory.onSessionOpen 前恢复 compactEpoch", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const file = fileOf(hob.runtime.store.routerLog("hob"));
      mkdirSync(join(hob.home, "assistants", "hob"), { recursive: true });
      writeFileSync(
        file,
        [
          JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-11-01T00:00:00.000Z", cwd: hob.home }),
          JSON.stringify({ type: "compaction", id: "c1", parentId: null, timestamp: "2026-11-01T00:01:00.000Z", summary: "s1", firstKeptEntryId: "c1", tokensBefore: 1000 }),
          JSON.stringify({ type: "compaction", id: "c2", parentId: "c1", timestamp: "2026-11-01T00:02:00.000Z", summary: "s2", firstKeptEntryId: "c2", tokensBefore: 1000 }),
        ].join("\n") + "\n",
      );

      let seenSessionId = "";
      vi.spyOn(hob.runtime.memory, "onSessionOpen").mockImplementation(async (ctx) => {
        seenSessionId = ctx.sessionId;
        return undefined;
      });
      const smOpen = vi.spyOn(SessionLog.prototype, "open");
      const state = await hob.runtime.router.ensure("hob");
      expect(seenSessionId).toBe("hob:dm:hob:e2");
      expect(state.compactEpoch).toBe(2);
      expect(smOpen.mock.contexts.filter((log) => fileOf(log as SessionLog) === file)).toHaveLength(1);
    } finally {
      hob.close();
    }
  });
});
